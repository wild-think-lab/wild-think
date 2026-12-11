---
title: 并发与线程：std::thread、锁与内存序
module: 进阶篇
summary: 线程封装、互斥锁与条件变量语义、死锁破法、atomic 内存序与数据竞争边界，讲透再写并发代码。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cpp」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

并发程序的难点不在起线程，而在共享状态的同步：谁先谁后、什么时候等、内存改动对其他线程怎么可见。C++ 标准库提供线程封装、互斥锁、条件变量与原子类型，内存序则决定原子操作之外的普通读写如何被排序。本章讲 `std::thread`/`jthread`、锁 RAII、条件变量、`atomic` 内存序与数据竞争排查；信号安全与 fork 并发见 C 语言并发章节。

### std::thread 与 jthread：join 还是 detach

`std::thread` 代表一个执行线程，构造后即开始跑；析构前必须 `join()` 等待结束，或显式 `detach()` 脱离，否则析构时终止程序。`jthread`（C++20）是可自动 join 的线程，析构时先请求停止再等待，退出更安全。线程对象与实际线程是两回事：detach 后线程继续跑，但句柄不再可控。

### 互斥锁 RAII：lock_guard、unique_lock、scoped_lock

裸 `lock/unlock` 容易在异常路径漏解锁。`lock_guard` 在构造时加锁、析构时解锁，覆盖最常见的互斥场景；`unique_lock` 支持延迟加锁、手动解锁与条件变量配合；`scoped_lock` 同时持有多个锁并按避免死锁的顺序加锁。临界区尽量短，只保护共享数据，不在锁内做 IO 或长时间计算。

### 条件变量与虚假唤醒

`condition_variable` 配合互斥锁等待某个条件成立；等待方用谓词循环判断，避免虚假唤醒——被唤醒后条件未必满足，要重新检查。通知方改变条件后再 `notify_one/all`。等待必须持有锁，谓词在锁内复核，防止"通知已发、等待方没挂住"的竞态。

### atomic 与六种内存序

`std::atomic` 保证同一对象上的操作不被数据竞争分割。`memory_order` 控制跨普通读写的排序：relaxed 只保证原子性不排序；acquire/release 一对保证 release 前的写对 acquire 后可见；acq_rel 两侧都约束；seq_cst 提供全局一致顺序，默认最稳妥但代价最高。单变量计数器用 relaxed 即可，跨变量可见性才需要 acquire/release。

### 数据竞争与 TSan

两个线程并发访问同一内存，至少一个是写，且没有同步顺序，就是数据竞争，行为未定义。编译器与 CPU 的重排会让现象难以复现。`-fsanitize=thread`（TSan）在编译期插桩，运行时报告数据竞争与锁误用，是并发问题的主要排查工具；它有性能开销，用于测试与 CI。

### 死锁与破法

两个线程互相持有对方需要的锁就会死锁。破法：所有线程按同一固定顺序申请锁；用 `scoped_lock` 一次持多锁；减小临界区；避免持锁调用回调。死锁一旦发生不会自愈，只能靠约定顺序与 RAII 锁预防。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| std::thread | 线程句柄，构造即运行，析构前必须 join 或 detach |
| jthread | C++20 可自动 join 的线程，析构先请求停止再等待 |
| lock_guard | 构造加锁、析构解锁的互斥锁 RAII 包装 |
| unique_lock | 可延迟加锁、手动解锁，配合条件变量使用 |
| condition_variable | 等待条件成立的同步原语，谓词循环防虚假唤醒 |
| memory_order | 控制原子操作之外普通读写排序的策略 |
| 数据竞争 | 并发无同步地读写同一内存且至少一方写，行为未定义 |

合格并发代码与随手起线程的差别在同步明确、锁粒度合理、内存序匹配与竞争可测：

- 合格：线程 join/退出路径清楚，临界区短，条件谓词复核，内存序够用即止，TSan 跑过无竞争。
- 不合格：线程漏 join，裸 lock/unlock，条件变量不查谓词，乱用 seq_cst，数据竞争靠猜。

**底线：线程必须 join 或 detach；锁用 RAII、临界区从短；条件变量谓词循环；内存序按可见性需要选；数据竞争用 TSan 定位；加锁全局按同一顺序。**

## 二、动手：有界阻塞队列、死锁对照与 TSan 对比

1. 起两个线程，看清 join 与 detach 的差别：

线程析构前不 join 也不 detach 会终止程序，jthread 析构自动等待。

```cpp
#include <thread>
#include <iostream>
void worker() { std::cout << "work\n"; }
int main() {
  std::thread t(worker);
  t.join();            // 等待线程结束；detach 则脱离句柄
  std::jthread jt(worker); // 析构时先请求停止再自动 join
}
```

线程对象复制被禁；传递线程用 `std::move`。

2. 用互斥锁保护一个共享计数器：

锁只包共享数据，临界区尽量短。

```cpp
#include <mutex>
std::mutex m;
int counter = 0;
void add() {
  std::lock_guard<std::mutex> g(m);
  ++counter;          // 构造加锁，析构解锁，异常路径也不漏
}
```

`unique_lock` 需要延迟锁或配合条件变量时再用；多把锁交给 `scoped_lock`。

3. 写一个有界阻塞队列，用条件变量防虚假唤醒：

生产者放满等待空位，消费者取空等待数据，谓词在循环里复核。

```cpp
#include <queue>
#include <mutex>
#include <condition_variable>
std::queue<int> q;
std::mutex m;
std::condition_variable cv;
const int CAP = 8;
void push(int v) {
  std::unique_lock<std::mutex> lk(m);
  cv.wait(lk, []{ return (int)q.size() < CAP; });
  q.push(v); cv.notify_one();
}
int pop() {
  std::unique_lock<std::mutex> lk(m);
  cv.wait(lk, []{ return !q.empty(); });
  int v = q.front(); q.pop(); cv.notify_one(); return v;
}
```

谓词循环保证被虚假唤醒后重新检查条件，不会在队列空时取数。

4. 用 atomic 做计数器，选够用的内存序：

单变量计数用 relaxed，跨变量可见性才上 acquire/release。

```cpp
#include <atomic>
std::atomic<int> done{0};
void worker() {
  // 完成工作后
  done.fetch_add(1, std::memory_order_relaxed);
}
```

需要让工作内存对其他线程可见时，发布用 release、订阅用 acquire；不要默认全用 seq_cst。

5. 用 TSan 抓数据竞争：

编译加线程 sanitizer，运行测试用例，竞争点会被定位。

```bash
g++ -fsanitize=thread -g -O0 app.cpp -o app
./app
# 预期：报告 data race 位置与访问线程；无输出说明未检出竞争
```

TSan 有性能开销，留在测试与 CI；修完竞争再跑一遍确认报告清零。

6. 用 scoped_lock 同时持两把锁，避免顺序死锁：

两个线程都要拿锁 A 和 B，按固定顺序申请仍可能出错；`scoped_lock` 一次性持有多把锁，内部按避免死锁的顺序加锁。

```cpp
#include <mutex>
std::mutex ma, mb;
void transfer() {
  std::scoped_lock lk(ma, mb);  // 同时持两锁，无需手写加锁顺序
  /* 临界区操作两个共享对象 */
}
```

单锁场景用 `lock_guard` 即可；只有一把锁被多处共享、需要手动解锁或配合条件变量时才上 `unique_lock`。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 程序在析构线程时终止 | 线程未 join 也未 detach | 核对每个 std::thread 的退出路径，join 或 detach |
| 计数器结果偏小 | 共享变量没加锁，++ 被并发打断 | 查临界区是否用互斥锁保护共享数据 |
| 条件变量唤醒后越界取数 | 等待方没查谓词，虚假唤醒直接继续 | 把条件判断放进 wait 谓词循环复核 |
| 偶发读到旧值 | 内存序太弱，跨变量写未发布 | 核对发布/订阅是否用 release/acquire 配对 |
| TSan 报 data race | 并发无同步读写同一内存 | 按报告定位共享变量，补锁或改 atomic |
| 两个线程卡死不动 | 互相持有对方需要的锁 | 核对加锁顺序，改用 scoped_lock 统一加锁 |
| 加锁后性能明显下降 | 临界区过大或锁粒度过粗 | 缩短临界区，拆分共享数据，避免持锁 IO |

## 四、五个坑

1. **线程漏 join 或 detach**
   现象：析构线程时程序直接终止，线程句柄失控。
   原因：std::thread 析构前既没等待也没脱离。
   怎么避免：明确 join 路径，能换 jthread 就让析构自动等待。

2. **裸 lock/unlock 异常路径漏解锁**
   现象：抛异常后锁一直占着，后续线程阻塞。
   原因：手动解锁覆盖不到异常退出路径。
   怎么避免：用 lock_guard/unique_lock RAII，析构保证解锁。

3. **条件变量不查谓词，被虚假唤醒坑**
   现象：队列空时取数或放满后继续放。
   原因：wait 后没复核条件就往下走。
   怎么避免：等待条件写成谓词循环，唤醒后重新判断。

4. **内存序乱用，默认全 seq_cst**
   现象：要么偶发可见性问题，要么无必要的排序开销。
   原因：不区分单变量计数与跨变量可见性需求。
   怎么避免：relaxed 做计数，release/acquire 保证跨变量可见性。

5. **数据竞争靠猜，不上 TSan**
   现象：偶发崩溃、脏值难以复现，改了还是犯。
   原因：没有在带竞争检测的环境跑过。
   怎么避免：测试与 CI 开 TSan，按报告修竞争再复测清零。

## 五、检查清单

```text
[ ] 会用 std::thread 起线程并在退出路径 join，知道 jthread 自动等待
[ ] 理解 detach 后句柄脱离、线程继续跑的后果
[ ] 会用 lock_guard/unique_lock/scoped_lock，临界区保持简短
[ ] 能用 condition_variable 写阻塞队列，谓词循环防虚假唤醒
[ ] 说得出 relaxed、acquire、release、acq_rel、seq_cst 各自保证什么
[ ] 知道单变量计数用 relaxed，跨变量可见性用 release/acquire
[ ] 理解数据竞争的定义，能用 -fsanitize=thread 定位竞争
[ ] 掌握死锁成因，会按固定加锁顺序与 scoped_lock 预防
[ ] 能区分锁保护的是共享数据，不在锁内做长时间 IO
[ ] 在练习目录保留队列与计数器示例，附 TSan 编译命令
```
