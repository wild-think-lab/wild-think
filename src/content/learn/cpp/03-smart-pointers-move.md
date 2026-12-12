---
title: 智能指针与移动语义：现代 C++ 的资源纪律（手把手）
module: 基础篇
summary: 从"new 了却忘了 delete、两个指针删同一块"讲起，先讲清三种智能指针的所有权语义与 make_* 为什么更好，再动手用 unique_ptr/shared_ptr/weak_ptr 各解决一个问题、用引用计数观察生命周期、打破循环引用、写出支持移动的类型，最后用 ASan 与自定义删除器收口。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 的 g++ 4.8.5 支持 `unique_ptr`/`shared_ptr`/`make_unique`（`make_unique` 是 C++14，OK），但**不支持 `std::make_unique` 以外的 C++17 特性**；CentOS 8+/Rocky `dnf install gcc-c++`，Ubuntu/Debian `apt install g++`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 要求 |
| --- | --- |
| g++ | 4.8+（`-std=c++14`） |
| ASan | g++ 自带 |
| 内存 | ≥ 512MB |

```bash
g++ --version | head -1
mkdir -p ~/cpp-lab/smart && cd ~/cpp-lab/smart
# 预期：g++ 版本；目录建好
```

## 一、先弄懂：三种指针管三种所有权

### 所有权语义

| 指针 | 所有权 | 拷贝 | 适用 |
| --- | --- | --- | --- |
| `unique_ptr<T>` | 独占 | 不可拷贝，可移动 | 默认选择 |
| `shared_ptr<T>` | 共享（引用计数） | 可拷贝，计数 +1 | 多方共同持有 |
| `weak_ptr<T>` | 不持有 | 可拷贝，不增计数 | 打破循环、观察者 |
| 裸指针 `T*` | 不拥有 | — | 仅"借用"，不负责释放 |

### 为什么用 `make_unique` / `make_shared`

| 写法 | 问题 |
| --- | --- |
| `std::shared_ptr<T>(new T)` | 两次分配（对象 + 控制块），异常时不安全 |
| `std::make_shared<T>()` | 一次分配，异常安全，更快 |
| `std::unique_ptr<T>(new T)` | 可用，但 `make_unique` 更简洁 |

**唯一的例外**：需要自定义删除器时不能用 `make_shared`。

### 引用计数的代价

```cpp
auto a = std::make_shared<int>(1);  // count = 1
auto b = a;                          // count = 2
```
计数是**原子操作**：多线程安全但比 `unique_ptr` 慢；不需要共享就别用 `shared_ptr`。

## 二、动手 A：unique_ptr 独占

### 第 1 步：基本用法与所有权转移

```bash
cat > u1.cpp <<'EOF'
#include <cstdio>
#include <memory>
#include <string>
#include <utility>

struct User {
    std::string name;
    explicit User(std::string n) : name(std::move(n)) { printf("构造 %s\n", name.c_str()); }
    ~User() { printf("析构 %s\n", name.c_str()); }
};

static std::unique_ptr<User> make_user(const char* n) {
    return std::make_unique<User>(n);          // 返回值自动移动
}

int main() {
    auto p = make_user("水冰月");
    printf("p=%s\n", p->name.c_str());

    // 转移所有权：p 变空
    auto q = std::move(p);
    printf("p 是否为空: %s\n", p ? "否" : "是");
    printf("q=%s\n", q->name.c_str());

    // 释放：reset 或离开作用域
    q.reset();
    printf("reset 后 q 为空: %s\n", q ? "否" : "是");
    printf("main 结束\n");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address u1.cpp -o u1 && ./u1
# 预期：构造 水冰月；p 是否为空: 是；reset 后析构 水冰月；无泄漏
```

### 第 2 步：容器里放 unique_ptr

```bash
cat > u2.cpp <<'EOF'
#include <cstdio>
#include <memory>
#include <vector>

struct Task {
    int id;
    explicit Task(int i) : id(i) {}
    ~Task() { printf("任务 %d 完成\n", id); }
};

int main() {
    std::vector<std::unique_ptr<Task>> tasks;
    for (int i = 1; i <= 3; i++) tasks.push_back(std::make_unique<Task>(i));

    for (auto& t : tasks) printf("处理任务 %d\n", t->id);

    tasks.clear();          // 三个任务全部析构
    printf("清空后 size=%zu\n", tasks.size());
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address u2.cpp -o u2 && ./u2
# 预期：处理 1/2/3；任务 1/2/3 完成；清空后 size=0
```

### 第 3 步：自定义删除器（管非内存资源）

```bash
cat > u3.cpp <<'EOF'
#include <cstdio>
#include <memory>

int main() {
    // 用 unique_ptr 管 FILE*，离开作用域自动 fclose
    std::unique_ptr<FILE, int (*)(FILE*)> fp(std::fopen("/tmp/u3.txt", "w"), std::fclose);
    if (!fp) { printf("打开失败\n"); return 1; }
    std::fputs("hello\n", fp.get());
    printf("写入完成\n");
    // 不用手动 fclose
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address u3.cpp -o u3 && ./u3
cat /tmp/u3.txt; rm -f /tmp/u3.txt
# 预期：写入完成；文件内容 hello
```

**这把"任意资源"都变成 RAII**：文件、socket、锁、mmap 都能这么包。

## 三、动手 B：shared_ptr 与 weak_ptr

### 第 1 步：引用计数

```bash
cat > s1.cpp <<'EOF'
#include <cstdio>
#include <memory>

struct Res {
    ~Res() { printf("Res 析构\n"); }
};

int main() {
    auto a = std::make_shared<Res>();
    printf("count=%ld\n", a.use_count());

    {
        auto b = a;
        printf("b 存在时 count=%ld\n", a.use_count());
        auto c = b;
        printf("c 也存在时 count=%ld\n", a.use_count());
    }
    printf("b/c 释放后 count=%ld\n", a.use_count());
    a.reset();
    printf("a reset 后 count=%ld\n", a.use_count());
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address s1.cpp -o s1 && ./s1
# 预期：1 → 2 → 3 → 1；a reset 后打印 Res 析构，count=0
```

### 第 2 步：循环引用（内存泄漏经典）

```bash
cat > cyc1.cpp <<'EOF'
#include <cstdio>
#include <memory>

struct Node {
    std::string name;
    std::shared_ptr<Node> peer;
    explicit Node(std::string n) : name(std::move(n)) {}
    ~Node() { printf("Node %s 析构\n", name.c_str()); }
};

int main() {
    auto a = std::make_shared<Node>("水冰月");
    auto b = std::make_shared<Node>("火野丽");
    a->peer = b;
    b->peer = a;
    printf("a count=%ld b count=%ld\n", a.use_count(), b.use_count());
    printf("main 结束（若没打印析构就是泄漏）\n");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address cyc1.cpp -o cyc1
./cyc1 2>&1 | tail -12
# 预期：count 都是 2；最后 LeakSanitizer 报 2 处泄漏
```

### 第 3 步：用 weak_ptr 打破

```bash
cat > cyc2.cpp <<'EOF'
#include <cstdio>
#include <memory>
#include <string>

struct Node {
    std::string name;
    std::weak_ptr<Node> peer;          // 改成 weak
    explicit Node(std::string n) : name(std::move(n)) {}
    ~Node() { printf("Node %s 析构\n", name.c_str()); }
};

int main() {
    auto a = std::make_shared<Node>("水冰月");
    auto b = std::make_shared<Node>("火野丽");
    a->peer = b;
    b->peer = a;
    printf("a count=%ld b count=%ld\n", a.use_count(), b.use_count());

    if (auto p = a->peer.lock()) {
        printf("从 a 找到 peer=%s\n", p->name.c_str());
    }
    printf("main 结束\n");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address cyc2.cpp -o cyc2 && ./cyc2
# 预期：count 都是 1；能 lock 到 peer；结束打印两个析构；无泄漏
```

**`weak_ptr` 必须 `lock()` 后才能用**：直接解引用是编译错误，因为它不保证对象还活着。

### 第 4 步：观察者模式（weak 的标准用法）

```bash
cat > observer.cpp <<'EOF'
#include <cstdio>
#include <memory>
#include <vector>

struct Subject;

struct Observer {
    const char* name;
    explicit Observer(const char* n) : name(n) {}
    void on_change(int v) const { printf("%s 收到 %d\n", name, v); }
};

struct Subject {
    std::vector<std::weak_ptr<Observer>> subs;
    void subscribe(const std::shared_ptr<Observer>& o) { subs.push_back(o); }
    void fire(int v) {
        for (auto it = subs.begin(); it != subs.end();) {
            if (auto o = it->lock()) { o->on_change(v); ++it; }
            else it = subs.erase(it);      // 已销毁，顺手清理
        }
    }
};

int main() {
    Subject s;
    auto o1 = std::make_shared<Observer>("水冰月");
    {
        auto o2 = std::make_shared<Observer>("水野亚美");
        s.subscribe(o1);
        s.subscribe(o2);
        s.fire(1);
    }   // o2 销毁
    printf("o2 销毁后再 fire：\n");
    s.fire(2);
    printf("订阅数=%zu\n", s.subs.size());
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 observer.cpp -o observer && ./observer
# 预期：第一次两个都收到；第二次只有水冰月；订阅数=1
```

## 四、动手 C：把"可移动类型"写对

### 第 1 步：一个完整的可移动 Buffer

```bash
cat > mv.cpp <<'EOF'
#include <cstdio>
#include <cstring>
#include <utility>
#include <vector>

class Buf {
public:
    explicit Buf(size_t n) : data_(new char[n]()), size_(n) {
        printf("  ctor(%zu)\n", n);
    }
    Buf(const Buf& o) : data_(new char[o.size_]()), size_(o.size_) {
        std::memcpy(data_, o.data_, size_);
        printf("  copy(%zu)\n", size_);
    }
    Buf(Buf&& o) noexcept : data_(o.data_), size_(o.size_) {
        o.data_ = nullptr;
        o.size_ = 0;
        printf("  move(%zu)\n", size_);
    }
    Buf& operator=(const Buf& o) {
        if (this != &o) { Buf tmp(o); swap(tmp); }
        printf("  copy-assign\n");
        return *this;
    }
    Buf& operator=(Buf&& o) noexcept {
        if (this != &o) {
            delete[] data_;
            data_ = o.data_; size_ = o.size_;
            o.data_ = nullptr; o.size_ = 0;
        }
        printf("  move-assign\n");
        return *this;
    }
    ~Buf() { delete[] data_; }

    void swap(Buf& o) noexcept { std::swap(data_, o.data_); std::swap(size_, o.size_); }
    size_t size() const { return size_; }

private:
    char* data_;
    size_t size_;
};

int main() {
    printf("放入 vector（触发扩容）\n");
    std::vector<Buf> v;
    v.reserve(1);
    v.push_back(Buf(1024));   // 移动
    v.push_back(Buf(2048));   // 扩容：因为没有 noexcept 会走拷贝，有则走移动
    printf("v[0].size=%zu\n", v[0].size());
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address mv.cpp -o mv && ./mv
# 预期：能看到 move(...) 而不是 copy（因为移动构造标了 noexcept）
```

### 第 2 步：去掉 noexcept 看区别

```bash
sed 's/Buf(Buf&& o) noexcept/Buf(Buf\&\& o)/' mv.cpp > mv_nonx.cpp
g++ -std=c++14 -Wall -Wextra -O0 mv_nonx.cpp -o mv_nonx && ./mv_nonx
# 预期：扩容时出现 copy 而不是 move（vector 不敢用可能抛异常的移动）
```

**这就是"移动构造必须 `noexcept`"的实际后果**。

### 第 3 步：shared_ptr 的代价（多线程原子计数）

```bash
cat > cost.cpp <<'EOF'
#include <chrono>
#include <cstdio>
#include <memory>
#include <vector>

int main() {
    const int N = 1000000;
    {
        auto t0 = std::chrono::steady_clock::now();
        std::vector<std::unique_ptr<int>> v;
        v.reserve(N);
        for (int i = 0; i < N; i++) v.push_back(std::make_unique<int>(i));
        auto t1 = std::chrono::steady_clock::now();
        printf("unique_ptr: %.1f ms\n", std::chrono::duration<double, std::milli>(t1 - t0).count());
    }
    {
        auto t0 = std::chrono::steady_clock::now();
        std::vector<std::shared_ptr<int>> v;
        v.reserve(N);
        for (int i = 0; i < N; i++) v.push_back(std::make_shared<int>(i));
        auto t1 = std::chrono::steady_clock::now();
        printf("shared_ptr: %.1f ms\n", std::chrono::duration<double, std::milli>(t1 - t0).count());
    }
    return 0;
}
EOF

g++ -std=c++14 -O2 cost.cpp -o cost && ./cost
# 预期：shared_ptr 明显更慢（通常 1.5–3 倍）
```

| 选择 | 依据 |
| --- | --- |
| 默认 `unique_ptr` | 零额外开销 |
| 多方共享、生命周期不确定 | `shared_ptr` |
| 需要观察但不持有 | `weak_ptr` |
| 只是借用、不负责释放 | 裸指针或 `T&` |

### 第 4 步：`shared_ptr` 误用检测

```bash
cat > bad_shared.cpp <<'EOF'
#include <cstdio>
#include <memory>

struct A {
    ~A() { printf("A 析构\n"); }
};

int main() {
    A* raw = new A();
    std::shared_ptr<A> p1(raw);
    std::shared_ptr<A> p2(raw);     // 两个独立控制块 → 双重释放
    printf("p1=%ld p2=%ld\n", p1.use_count(), p2.use_count());
    return 0;
}
EOF

g++ -std=c++14 -g -O0 -fsanitize=address bad_shared.cpp -o bad_shared
./bad_shared 2>&1 | head -14
# 预期：use_count 都是 1；随后 ASan 报 double-free
```

**正确写法**：只在 `new` 处包一次，之后全部拷贝同一个 `shared_ptr`。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `double-free` | 同一裸指针包了两次 `shared_ptr` | 只包一次 |
| 对象永不析构 | 循环引用 | 改 `weak_ptr` |
| `bad_weak_ptr` | 没经 `shared_ptr` 构造就 `weak_from_this` | 用 `enable_shared_from_this` |
| vector 扩容慢 | 移动构造非 `noexcept` | 加 `noexcept` |
| 程序退出卡住 | 析构里有阻塞 | 别在析构做重活 |
| `use_count` 一直涨 | 忘记 `reset` 或容器未清 | 检查持有链 |
| 删除器没调用 | 用 `p.release()` 放弃了所有权 | 确认语义 |

## 六、五个坑

1. **`std::shared_ptr<T>(new T)`**
   现象：两次分配 + 异常泄漏。
   怎么避免：`std::make_shared<T>()`。

2. **同一个裸指针包两次**
   现象：double free。
   怎么避免：包一次后只用拷贝。

3. **父子互相 `shared_ptr`**
   现象：循环引用，永不释放。
   怎么避免：一端用 `weak_ptr`。

4. **移动构造不标 `noexcept`**
   现象：容器扩容退化为拷贝。
   怎么避免：加 `noexcept`。

5. **析构里做重活/抛异常**
   现象：退出慢、`terminate`。
   怎么避免：析构只做释放。

## 七、本章要点与练习

**要点**

- 默认 `unique_ptr`，共享才 `shared_ptr`，观察用 `weak_ptr`；
- 一律 `make_unique`/`make_shared`，不要先 `new` 再包；
- 循环引用用 `weak_ptr` 打破；
- 移动构造/赋值标 `noexcept` 并置空源；
- 裸指针只用于"借用"，不负责释放。

**练习**

1. 用 `unique_ptr` 管一个 `FILE*`，写文件后不手动 `fclose`。
2. 复现循环引用泄漏，改成 `weak_ptr` 后再跑，确认析构被调用。
3. 去掉移动构造的 `noexcept`，对比 vector 扩容输出。
4. 写一个观察者，订阅者在作用域结束时自动从列表里消失。
5. 用 `use_count()` 打印一段代码里计数的变化轨迹，解释每一步。
