---
title: 并发与线程：std::thread、锁与内存序
module: 进阶篇
summary: 线程封装、互斥锁与条件变量语义、死锁破法、atomic 内存序与数据竞争边界，讲透再写并发代码。
minutes: 55
---

## 一、先弄懂它是什么

**std::thread 是对操作系统线程的薄封装，它只负责"执行单元"，不负责"共享数据安全"。**

```
std::thread  ←→  pthread_t（POSIX）/ CreateThread（Windows）
join()        ←→  pthread_join
detach()      ←→  pthread_detach
joinable()    ←→  判断线程句柄是否仍关联到执行单元
```

std::thread 本身不携带任何同步原语；多个线程访问同一可变状态，安全责任在程序员手里。**未 join 且未 detach 的线程对象在析构时会直接调用 std::terminate**，这是并发代码最常见的崩溃来源之一。线程函数返回值通过返回值通道或共享变量取回，线程间的通知则要靠锁、条件变量或原子操作。

### 三种锁的语义与代价

| 类型 | 语义 | 适用场景 | 代价与限制 |
| --- | --- | --- | --- |
| `std::mutex` | 排他锁，同一时刻只有一个持有者 | 默认选择 | 非公平、不可递归重入 |
| `std::recursive_mutex` | 同一线程可重复加锁，计数配对释放 | 递归或回调路径同一线程重入 | 比 mutex 慢，多数场景应先重构设计 |
| `std::shared_mutex`（C++17） | 读共享、写排他 | 多读少写的缓存、配置表 | 写者优先由实现决定，不能当 mutex 用 |

**判据**：同一线程内函数 A 调 B，B 又回调 A 并再次拿同一把 `std::mutex`，就会自死锁；这时先评估能否重构掉重入，确需重入才换 `recursive_mutex`。锁的持有时间应尽量短，临界区内不做 IO、不等待外部条件。

### 条件变量为什么必须配谓词循环

```
wait(lock) 做三件事：
  ① 释放锁，阻塞等待
  ② 被唤醒后重新拿到锁
  ③ 回到调用处继续判断条件（谓词）
```

条件变量的唤醒有两类来源：**显式 notify** 与 **虚假唤醒（spurious wakeup）**；即便被 notify，被唤醒时条件也可能已被别的线程抢走。所以等待代码必须写成循环，而不是 if：

```cpp
std::unique_lock<std::mutex> lk(m);
while (!ready()) {        // 不能写成 if
    cv.wait(lk);
}
```

**边界**：`cv.wait` 只在持有锁时调用；`notify` 可以在不持锁时调用，但顺序上必须保证共享状态写完再通知。漏掉谓词循环的后果是偶发顺序错乱，往往在压测或多机环境下才暴露，单机小样本复现不出来。

### 死锁的四个必要条件

```
① 互斥        资源不可被同时占用
② 持有并等待  拿着已有资源再申请新资源
③ 不可剥夺    资源只能由持有者主动释放
④ 循环等待    线程之间形成等待环
```

四个条件同时成立才会死锁，破坏任意一个即可破局：

| 破法 | 做法 | 代价与限制 |
| --- | --- | --- |
| 统一锁定顺序 | 全局给锁编号，所有线程按升序拿锁 | 需要梳理全部加锁路径 |
| 超时尝试 | `try_lock_for` 失败后回退、释放、稍后重试 | 退出与重试路径要写全 |
| 作用域锁 | `std::scoped_lock` 一次性原子锁住多把 | 只在能同时给出所有锁时有效 |
| 缩小临界区 | 把不共享的操作挪到锁外 | 属于设计取舍 |

### atomic 与六种内存序

`std::atomic` 解决两件事：**避免数据竞争造成的撕裂读写**，**通过内存序约束编译器与 CPU 的重排**。

| memory_order | 约束什么 | 典型用途 |
| --- | --- | --- |
| `relaxed` | 只保证原子性，不约束顺序 | 计数器、引用计数 |
| `consume` | 依赖序（实践中很少直接用） | 通常被 acquire 替代 |
| `acquire` | 读侧：之后的读写不得重排到该读之前 | 拿到对象前的发布点 |
| `release` | 写侧：之前的读写不得重排到该写之后 | 发布对象 |
| `acq_rel` | 同时具备读侧 acquire 与写侧 release | 读改写操作 |
| `seq_cst` | 顺序一致，额外要求全程序单一总序 | 默认值，保守安全 |

**happens-before** 是内存序的核心概念：一个线程的写对另一线程可见，必须存在 happens-before 关系。编译器可能为优化调换指令，CPU 的乱序执行与缓存一致性也会让观测顺序偏离源码；内存序就是告诉两者"哪些移动被禁止"。默认 `seq_cst` 最安全，但在高争用路径上会牺牲部分并发度。

### 数据竞争是未定义行为

**判据**：两个并发线程对同一内存位置至少一个写、且没有 happens-before 排序，即构成数据竞争；标准把它列为未定义行为——结果可能是偶发脏值、段错误，或优化后代码行为完全偏离源码。静态分析与 TSan 只能抓到出现过的竞争，没抓到不代表不存在。

**边界陈述**：

- 只读不写的并发访问不需要锁；一旦有写，就必须有排序手段。
- `volatile` 不解决并发，它只阻止编译器把缓存读优化掉，不提供原子性与内存序。
- 跨线程传递非原子对象，必须借助锁或 release/acquire 链建立排序关系。
- 线程局部状态用 `thread_local`，不要和全局共享变量混用生命周期。

## 二、动手：有界阻塞队列、死锁对照与 TSan 对比

```cpp
// conc.cpp：有界阻塞队列 + 原子计数 + 死锁对照函数
#include <iostream>
#include <thread>
#include <mutex>
#include <condition_variable>
#include <atomic>
#include <functional>
#include <chrono>

constexpr int CAP = 4;

class BoundedQueue {
public:
    void push(int v) {
        std::unique_lock<std::mutex> lk(m_);
        while (size_ == CAP) full_.wait(lk);
        buf_[tail_] = v;
        tail_ = (tail_ + 1) % CAP;
        ++size_;
        empty_.notify_one();
    }
    int pop() {
        std::unique_lock<std::mutex> lk(m_);
        while (size_ == 0) empty_.wait(lk);
        int v = buf_[head_];
        head_ = (head_ + 1) % CAP;
        --size_;
        full_.notify_one();
        return v;
    }
private:
    int buf_[CAP]{};
    int head_ = 0, tail_ = 0, size_ = 0;
    std::mutex m_;
    std::condition_variable full_, empty_;
};

// 反面示例：两线程按相反顺序拿锁，易形成循环等待
void crossLockBad(std::mutex& a, std::mutex& b) {
    std::lock_guard<std::mutex> ga(a);
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
    std::lock_guard<std::mutex> gb(b);
}

// 正面示例：scoped_lock 同时上锁，不存在加锁顺序环
void crossLockGood(std::mutex& a, std::mutex& b) {
    std::scoped_lock lk(a, b);
}

int main() {
    BoundedQueue q;
    std::atomic<int> produced{0}, consumed{0};

    std::thread prod([&] {
        for (int i = 0; i < 20; ++i) { q.push(i); produced.fetch_add(1); }
    });
    std::thread cons([&] {
        for (int i = 0; i < 20; ++i) { q.pop(); consumed.fetch_add(1); }
    });
    prod.join();
    cons.join();
    std::cout << "produced=" << produced << " consumed=" << consumed << "\n";

    std::mutex m1, m2;
    std::thread t3(crossLockGood, std::ref(m1), std::ref(m2));
    std::thread t4(crossLockGood, std::ref(m1), std::ref(m2));
    t3.join();
    t4.join();
    std::cout << "good-lock joined\n";
}
```

编译与运行：

```bash
g++ -std=c++17 -Wall -pthread -o conc conc.cpp && ./conc
g++ -std=c++17 -Wall -pthread -fsanitize=thread -g -o conc_tsan conc.cpp && ./conc_tsan
```

**观察点**：正常输出 `produced=20 consumed=20`；若把 main 里的 `crossLockGood` 换成 `crossLockBad`，程序大概率卡在 join 处不再退出；TSan 版本若存在未加锁共享，会在报告里给出 `data race` 栈与读写位置。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 退出时 terminate 报错 | 线程对象析构前既未 join 也未 detach | 逐个核对 std::thread 的生命周期 |
| 偶发数据错乱，压测才挂 | 漏锁或存在数据竞争 | 用 TSan 跑一遍，排查共享可变状态 |
| 程序随机卡住不动 | 死锁或 cv 谓词循环缺失 | 看卡在 join 还是 wait，核对加锁顺序 |
| 唤醒后条件已变、拿到脏状态 | wait 用 if 而不是 while | 检查等待处是否为谓词循环 |
| 同一线程再次加锁自死锁 | 误用 std::mutex 做递归重入 | 先评估重构，必要时换 recursive_mutex |
| TSan 报 race 但源码看着没问题 | 临时指针或容器别名绕过了锁 | 追该内存位置的所有读写路径 |

## 四、五个坑

1. **把 std::thread 当协程用**：线程创建与切换成本远高于用户态协程，阻塞队列里堆线程只会放大争用。
2. **wait 后不回谓词判断**：虚假唤醒与条件被抢都会让代码在不满足条件时继续往下走。
3. **多把锁按相反顺序申请**：循环等待一旦形成就是死锁，统一编号或用 scoped_lock 破局。
4. **用 volatile 代替 atomic**：连编译器屏障都不全，更没有内存序，热路径上照样撕裂读写。
5. **线程函数捕获主线程局部变量地址**：主线程局部对象先析构，子线程悬空读；应值拷贝或延长生命周期。

## 五、检查清单

```text
[ ] 每个线程对象退出路径明确：join 或 detach
[ ] 共享可变状态都有锁保护，读多写少才考虑 shared_mutex
[ ] 所有 cv.wait 都包在 while 谓词循环里
[ ] 多锁路径有统一顺序，优先使用 scoped_lock
[ ] 计数器用 atomic，内存序按需选择而非全用 seq_cst
[ ] 用 TSan 跑过并发路径，确认无 data race 报告
```
