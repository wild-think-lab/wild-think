---
title: 并发与线程：std::thread、锁与内存序（手把手）
module: 进阶篇
summary: 从"两个线程加同一个计数器结果变少"讲起，先讲清线程生命周期、四种锁与原子操作的语义，再动手用 std::thread 起线程并 join、复现数据竞争并用 mutex/atomic 修好、用条件变量做生产者消费者、用 once_flag 安全初始化，最后用 -fsanitize=thread 抓一次真实竞态并理解内存序的三个档位。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 的 g++ 4.8.5 支持 `std::thread`/`std::mutex`/`std::atomic`，但**不支持 `std::shared_mutex`（C++17）与 `std::jthread`（C++20）**，本章主线用 C++14 可跑；CentOS 8+/Rocky `dnf install gcc-c++`（g++ 8+，C++17 可用），Ubuntu/Debian `apt install g++`。**TSan**（`-fsanitize=thread`）需要 gcc 4.8+，能跑。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 说明 |
| --- | --- |
| g++ | 4.8+（`-std=c++14`） |
| `-pthread` | 老系统必须 |
| TSan | `-fsanitize=thread` |
| 核数 | ≥ 2（看竞态必须多核） |

```bash
g++ --version | head -1
nproc
mkdir -p ~/cpp-lab/conc && cd ~/cpp-lab/conc
# 预期：g++ 版本；核数（≥2）
```

## 一、先弄懂：线程、锁、内存序

### 四种同步原语

| 原语 | 用途 | 开销 |
| --- | --- | --- |
| `std::thread` | 起线程 | 创建较重（毫秒级） |
| `std::mutex` | 互斥保护临界区 | 无竞争时几十 ns |
| `std::atomic<T>` | 单变量原子读写 | 比 mutex 快 |
| `std::condition_variable` | 等待条件成立 | 需配 mutex |

### 三个必须记住的规则

| 规则 | 违反后果 |
| --- | --- |
| 每个 `thread` 必须 `join` 或 `detach` | 析构时 `std::terminate` |
| 共享可变数据必须同步 | 数据竞争 = UB |
| 锁的顺序全局一致 | 死锁 |

### 内存序三档

| 内存序 | 保证 | 用在哪 |
| --- | --- | --- |
| `memory_order_relaxed` | 只保证原子性 | 计数器 |
| `memory_order_acquire/release` | 建立 happens-before | 标志位 + 数据 |
| `memory_order_seq_cst`（默认） | 全局单一顺序 | 不确定就用它 |

**默认 `seq_cst` 最安全**：只在压测证明是瓶颈时才降级。

## 二、动手 A：起线程与 join

### 第 1 步：最小线程

```bash
cat > t1.cpp <<'EOF'
#include <cstdio>
#include <thread>
#include <vector>

static void work(int id) {
    printf("线程 %d 运行，id=%lu\n", id, (unsigned long)std::this_thread::get_id());
}

int main() {
    std::vector<std::thread> ts;
    for (int i = 0; i < 4; i++) ts.emplace_back(work, i);
    for (auto& t : ts) t.join();          // 必须 join
    printf("全部完成\n");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -pthread t1.cpp -o t1 && ./t1
# 预期：四行"线程 N 运行"，顺序不固定；最后"全部完成"
```

### 第 2 步：忘记 join 会发生什么

```bash
cat > t2.cpp <<'EOF'
#include <cstdio>
#include <thread>

int main() {
    std::thread t([]{ printf("子线程\n"); });
    printf("main 直接返回（未 join）\n");
    return 0;      // t 析构时 joinable → std::terminate
}
EOF
g++ -std=c++14 -Wall -Wextra -g -O0 -pthread t2.cpp -o t2
./t2; echo "退出码=$?"
# 预期：可能打印子线程与 main，随后 terminate called ... 退出码 134（abort）
```

**RAII 版**：用 `jthread`（C++20）或在析构里 `join`——后者是 C++14 的标准做法。

### 第 3 步：一个会 join 的守卫

```bash
cat > guard.cpp <<'EOF'
#include <cstdio>
#include <thread>
#include <utility>

class ThreadGuard {
public:
    explicit ThreadGuard(std::thread&& t) : t_(std::move(t)) {}
    ~ThreadGuard() { if (t_.joinable()) t_.join(); }
    ThreadGuard(const ThreadGuard&) = delete;
    ThreadGuard& operator=(const ThreadGuard&) = delete;
private:
    std::thread t_;
};

int main() {
    ThreadGuard g(std::thread([]{ printf("子线程跑完\n"); }));
    printf("main 结束前自动 join\n");
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -g -O0 -pthread guard.cpp -o guard && ./guard
# 预期：子线程跑完 → main 结束前自动 join，无 terminate
```

## 三、动手 B：数据竞争与修复

### 第 1 步：复现竞态

```bash
cat > race.cpp <<'EOF'
#include <cstdio>
#include <thread>
#include <vector>

static long counter = 0;

int main() {
    std::vector<std::thread> ts;
    for (int i = 0; i < 4; i++) {
        ts.emplace_back([]{ for (int k = 0; k < 1000000; k++) counter++; });
    }
    for (auto& t : ts) t.join();
    printf("counter=%ld 期望=4000000\n", counter);
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -pthread race.cpp -o race
for i in 1 2 3; do ./race; done
# 预期：三次都小于 4000000 且互不相同
```

### 第 2 步：mutex 修好

```bash
cat > fix_mutex.cpp <<'EOF'
#include <chrono>
#include <cstdio>
#include <mutex>
#include <thread>
#include <vector>

static long counter = 0;
static std::mutex mu;

int main() {
    auto t0 = std::chrono::steady_clock::now();
    std::vector<std::thread> ts;
    for (int i = 0; i < 4; i++) {
        ts.emplace_back([]{ for (int k = 0; k < 1000000; k++) { std::lock_guard<std::mutex> g(mu); counter++; } });
    }
    for (auto& t : ts) t.join();
    auto t1 = std::chrono::steady_clock::now();
    printf("counter=%ld 耗时=%.0fms\n", counter,
           std::chrono::duration<double, std::milli>(t1 - t0).count());
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O2 -pthread fix_mutex.cpp -o fix_mutex && ./fix_mutex
# 预期：counter=4000000；耗时明显（锁竞争）
```

### 第 3 步：atomic 更快

```bash
cat > fix_atomic.cpp <<'EOF'
#include <atomic>
#include <chrono>
#include <cstdio>
#include <thread>
#include <vector>

static std::atomic<long> counter{0};

int main() {
    auto t0 = std::chrono::steady_clock::now();
    std::vector<std::thread> ts;
    for (int i = 0; i < 4; i++) {
        ts.emplace_back([]{ for (int k = 0; k < 1000000; k++) counter.fetch_add(1, std::memory_order_relaxed); });
    }
    for (auto& t : ts) t.join();
    auto t1 = std::chrono::steady_clock::now();
    printf("counter=%ld 耗时=%.0fms\n", counter.load(),
           std::chrono::duration<double, std::milli>(t1 - t0).count());
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O2 -pthread fix_atomic.cpp -o fix_atomic && ./fix_atomic
# 预期：counter=4000000；比 mutex 版快
```

| 方案 | 正确 | 相对速度 |
| --- | --- | --- |
| 裸 `counter++` | ✗ | 最快但错 |
| `mutex` + `lock_guard` | ✓ | 慢 |
| `atomic` + `relaxed` | ✓ | 快 |
| `atomic` + `seq_cst` | ✓ | 中 |

### 第 4 步：用 TSan 抓竞态（比肉眼看结果可靠）

```bash
g++ -std=c++14 -g -O1 -pthread -fsanitize=thread race.cpp -o race_tsan
./race_tsan 2>&1 | head -18
# 预期：WARNING: ThreadSanitizer: data race，并给出两处冲突读写的栈
```

**TSan 能抓到"结果看起来对"的竞态**：这是它比"多跑几次看数字"强的地方。

## 四、动手 C：条件变量与一次性初始化

### 第 1 步：生产者消费者

```bash
cat > pc.cpp <<'EOF'
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <mutex>
#include <queue>
#include <thread>
#include <vector>

template <typename T>
class BoundedQueue {
public:
    explicit BoundedQueue(size_t cap) : cap_(cap) {}

    void push(T v) {
        std::unique_lock<std::mutex> lk(mu_);
        not_full_.wait(lk, [this]{ return q_.size() < cap_ || closed_; });
        if (closed_) return;
        q_.push(std::move(v));
        not_empty_.notify_one();
    }

    bool pop(T& out) {
        std::unique_lock<std::mutex> lk(mu_);
        not_empty_.wait(lk, [this]{ return !q_.empty() || closed_; });
        if (q_.empty()) return false;            // closed 且空
        out = std::move(q_.front());
        q_.pop();
        not_full_.notify_one();
        return true;
    }

    void close() {
        std::lock_guard<std::mutex> g(mu_);
        closed_ = true;
        not_empty_.notify_all();
        not_full_.notify_all();
    }

private:
    std::mutex mu_;
    std::condition_variable not_empty_, not_full_;
    std::queue<T> q_;
    size_t cap_;
    bool closed_ = false;
};

int main() {
    BoundedQueue<int> q(8);

    std::thread prod([&]{
        for (int i = 1; i <= 20; i++) {
            q.push(i);
            printf("生产 %d\n", i);
        }
        q.close();
    });

    std::thread cons([&]{
        int v;
        long sum = 0;
        while (q.pop(v)) sum += v;
        printf("消费完毕，总和=%ld（期望 210）\n", sum);
    });

    prod.join();
    cons.join();
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -O2 -pthread pc.cpp -o pc && ./pc | tail -4
# 预期：若干"生产 N"；最后"消费完毕，总和=210"
```

**`wait` 必须带谓词**：防止虚假唤醒；`notify_one` 在锁内或锁外都可，但要在修改状态之后。

### 第 2 步：`call_once` 安全初始化

```bash
cat > once.cpp <<'EOF'
#include <cstdio>
#include <mutex>
#include <thread>
#include <vector>

static std::once_flag g_flag;
static int g_config = 0;

static void load_config() {
    printf("  初始化配置（只会执行一次）\n");
    g_config = 42;
}

static void worker(int id) {
    std::call_once(g_flag, load_config);
    printf("线程 %d 看到 config=%d\n", id, g_config);
}

int main() {
    std::vector<std::thread> ts;
    for (int i = 0; i < 6; i++) ts.emplace_back(worker, i);
    for (auto& t : ts) t.join();
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O2 -pthread once.cpp -o once && ./once
# 预期：只打印一次"初始化配置"；六个线程都看到 42
```

### 第 3 步：`scoped_lock` 同时锁多个（防死锁）

```bash
cat > deadlock.cpp <<'EOF'
#include <cstdio>
#include <mutex>
#include <thread>

static std::mutex m1, m2;

static void transfer_bad(std::mutex& a, std::mutex& b, int id) {
    std::lock_guard<std::mutex> g1(a);
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
    std::lock_guard<std::mutex> g2(b);     // 若两线程顺序相反 → 死锁
    printf("线程 %d 完成（bad）\n", id);
}

static void transfer_good(int id) {
    std::lock(m1, m2);                      // 同时锁，内部按地址排序
    std::lock_guard<std::mutex> g1(m1, std::adopt_lock);
    std::lock_guard<std::mutex> g2(m2, std::adopt_lock);
    printf("线程 %d 完成（good）\n", id);
}

int main() {
    std::thread a([]{ transfer_bad(m1, m2, 1); });
    std::thread b([]{ transfer_bad(m2, m1, 2); });
    a.join(); b.join();
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O2 -pthread deadlock.cpp -o deadlock
timeout 5 ./deadlock; echo "退出码=$?"
# 预期：卡住，5 秒后被 timeout 杀掉（退出码 124）——这就是死锁
```

```bash
# 把 main 换成 good 版本再跑
sed -i 's|transfer_bad(m1, m2, 1)|transfer_good(1)|; s|transfer_bad(m2, m1, 2)|transfer_good(2)|' deadlock.cpp
sed -i '1i #include <chrono>' deadlock.cpp
g++ -std=c++14 -Wall -Wextra -O2 -pthread deadlock.cpp -o deadlock2
timeout 5 ./deadlock2; echo "退出码=$?"
# 预期：正常完成，退出码 0
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `terminate called without an active exception` | thread 未 join/detach | 加守卫 |
| 计数偏小 | 数据竞争 | TSan |
| 程序偶发卡死 | 死锁 | 统一锁顺序/`std::lock` |
| CPU 100% 空转 | 忙等代替条件变量 | 用 `condition_variable` |
| 读到旧值 | 缺 `acquire/release` | 提内存序或加锁 |
| 初始化跑多次 | 用 bool 手工判断 | `call_once` |
| TSan 报 `data race` 但结果对 | 隐性竞态 | 必须修 |

## 六、五个坑

1. **thread 对象析构时还 joinable**
   现象：`terminate`。
   怎么避免：守卫类或 `jthread`。

2. **`condition_variable::wait` 不带谓词**
   现象：虚假唤醒后处理空数据。
   怎么避免：`wait(lk, pred)`。

3. **两把锁顺序不一致**
   现象：死锁。
   怎么避免：`std::lock` 或固定顺序。

4. **在锁内做长时间 IO**
   现象：其他线程全卡。
   怎么避免：拷出数据再出锁。

5. **无脑 `memory_order_relaxed`**
   现象：看不到别的线程写的值。
   怎么避免：涉及"数据 + 标志"用 `acquire/release`。

## 七、本章要点与练习

**要点**

- 线程必须 join（用守卫或 `jthread`）；
- 共享写必须 mutex 或 atomic；
- `condition_variable` 必须配谓词；
- 多锁用 `std::lock` 防死锁；
- 默认 `seq_cst`，压测后再降级。

**练习**

1. 跑 `race` 三次记录三个不同结果，再用 `fix_atomic` 稳定 400 万。
2. 用 `-fsanitize=thread` 跑 `race`，抄下 TSan 报告里两处冲突的栈。
3. 把 `pc` 的容量改成 1，观察生产者被阻塞的行为。
4. 用 `once` 验证初始化只执行一次，把 `call_once` 换成 bool 判断再跑一次。
5. 让 `deadlock` 卡住，用 `gdb -p` 附加并 `thread apply all bt` 看两线程各持哪把锁。
