---
title: 并发与信号：fork、线程与异步信号安全
module: 进阶篇
summary: 从内核视角分清进程与线程共享什么，讲透信号为何是中断、handler 里能调什么函数，以及把信号转成 IO 事件。
minutes: 55
---

## 一、先弄懂它是什么

**进程与线程的差别，不在"能不能并发"，而在内核里到底共享哪些内核对象。** 两者都能调度执行，但一个线程组内的线程共享地址空间，而 `fork` 出来的进程拿到的是一份被复制的私有视图。

```
内核视角（task_struct）
┌─────────────────────┬──────────────────────┐
│ 同一进程的多个线程    │ fork 出的子进程       │
│ mm_struct（地址空间）│ mm_struct 写时复制    │
│ fd 表               │ fd 表被拷贝一份       │
│ 全局变量/堆          │ 私有 COW 副本         │
│ 栈各自私有           │ 栈各自私有            │
└─────────────────────┴──────────────────────┘
```

### fork 到底复制了什么

`fork` 不急于整份拷贝内存，而是复制页表，物理页标记为写时复制（COW）：只读页（代码段）父子共享物理页，某一方要写时才复制那一页。

```
fork 之后子进程得到：
  · 一份页表（COW，写时才复制物理页）
  · 一份 fd 表的拷贝——但每个 fd 指向同一个 open file description，读写偏移父子共享
  · 一份信号处理函数表的拷贝
  · 从 fork 返回点继续执行（子进程拿到 0，父进程拿到子进程 pid）
```

**判据**：`fork` 之后子进程里只有调用 `fork` 的那个线程，父进程其他线程被直接丢弃；那些线程持有的锁可能停留在被占用状态，所以多线程程序里 `fork` 后立刻 `exec` 才安全，在子进程里继续跑复杂逻辑很容易踩残留锁。

### 线程与进程的共享矩阵

| 内核对象 | 同进程线程之间 | fork 父子进程之间 |
| --- | --- | --- |
| 代码段 | 共享 | 物理只读页共享，私有映射 |
| 堆、全局变量 | 共享 | COW 私有副本，写后隔离 |
| fd 表 | 共享 | 表被拷贝，open 描述偏移仍共享 |
| 信号处理函数 | 共享 | 拷贝一份 |
| 栈 | 各自私有 | 各自私有 |
| 信号掩码 / 待处理信号 | 线程维度 | 进程与线程两层 |

### 信号是"中断"，不是"回调"

**信号在执行流上打断当前上下文，handler 跑在被打断的那一瞬间，而不是一个独立、干净的线程里。**

```
主流程:  …… → 正在执行指令 / 正卡在系统调用
                    │ 信号到达
                    ▼
              执行 handler（复用当前栈、当前上下文）
                    │ handler 返回
                    ▼
              从断点继续（或按 SA_RESTART 决定是否重启系统调用）
```

这带来三条硬边界：

```
① handler 可能在 malloc 正持有堆锁时被打断 → 再调 malloc 就是自相死锁
② handler 打断的地方可能正改 errno → 函数返回前要保存恢复 errno
③ 默认情况下，handler 执行期间同一种信号被阻塞；别的信号仍可能嵌套打断它
```

### 为什么 handler 里只能调异步信号安全函数

可重入的核心是：函数不依赖一个"调用到一半可能被改坏"的全局状态。`malloc/free` 依赖堆元数据和堆锁，`printf`/stdio 依赖内部缓冲和锁，`exit` 还会跑清理逻辑——它们都不可重入，进了 handler 就是未定义行为。

| 函数类别 | 例子 | 能否在 handler 里调 |
| --- | --- | --- |
| 系统调用级 | `write`、`_exit`、`sigaction`、`sigprocmask`、`_setjmp` | 可以（async-signal-safe） |
| 堆管理 | `malloc`、`free`、`realloc` | 不行，堆状态不可重入 |
| stdio | `printf`、`fprintf`、`malloc` 封装 | 不行，缓冲与锁不可重入 |
| 进程退出 | `exit` | 不行，走清理路径；要退出用 `_exit` |

**判据**：async-signal-safe 只保证"在信号上下文可重入"，不等于线程安全；反过来线程安全的函数（内部加了锁）也未必能在 handler 里调，因为锁可能正是被打断时持有的那一把。

### volatile 与 sig_atomic_t 各解决什么

handler 和主流程之间通信最常见的就是一个标志位，这里两个关键字各管一件事：

```
volatile       → 告诉编译器：这个变量每次都要真实读写内存，别缓存到寄存器、别优化掉
sig_atomic_t   → 类型保证对它的读和写是原子的，不会被读到/写到一半
```

正确的标志位写法是两者配合：`volatile sig_atomic_t flag = 0;`。**边界**：`volatile` 不保证原子，也不保证多处理器上的内存顺序；计数器、累加值不要靠 `volatile` 保证一致性，那是锁或原子操作的活。

### 把信号变成 IO 事件：自管道 / eventfd

handler 里只做最轻的事（置标志、往管道写一个字节），真正的处理放到主循环的 IO 多路复用里。自管道思路：建一对管道，handler 往写端写一个字节，主循环用 `poll`/`epoll` 监听读端，信号就被归并成一个可读事件。

```
信号到达 → handler 写一字节到管道写端 → 读端变可读 → 主循环读到后处理
```

`eventfd` 是同类机制的专用形式，内部是一个 64 位计数器；具体可用接口以当前系统的 man 手册为准。

## 二、动手：写一个 handler 只置标志、主循环轮询的信号示例

下面程序注册 `SIGUSR1`，handler 只置标志并往自管道写一字节；`write` 一律走可重试封装，被信号打断（`EINTR`）就重来。

```c
// sigdemo.c
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <signal.h>
#include <errno.h>
#include <poll.h>
#include <string.h>

static int self_pipe[2] = {-1, -1};
static volatile sig_atomic_t got_flag = 0;

static void on_usr1(int sig) {
    int saved = errno;                 // 保存被打断时的 errno
    got_flag = 1;
    char byte = (char)sig;
    if (write(self_pipe[1], &byte, 1) < 0) {
        // handler 内不做日志、不 malloc，写失败就放弃
    }
    errno = saved;                     // 恢复 errno
}

static ssize_t write_retry(int fd, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;   // 被信号打断，重试
            return -1;
        }
        off += (size_t)n;
    }
    return (ssize_t)off;
}

int main(void) {
    if (pipe(self_pipe) < 0) { perror("pipe"); return 1; }

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_usr1;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    if (sigaction(SIGUSR1, &sa, NULL) < 0) { perror("sigaction"); return 1; }

    struct pollfd pfd;
    pfd.fd = self_pipe[0];
    pfd.events = POLLIN;

    for (int round = 0; round < 5; round++) {
        int r = poll(&pfd, 1, 1000);
        if (r < 0) {
            if (errno == EINTR) continue;
            perror("poll"); return 1;
        }
        if (r > 0 && (pfd.revents & POLLIN)) {
            char byte;
            if (read(self_pipe[0], &byte, 1) > 0) {
                if (got_flag) {
                    write_retry(STDOUT_FILENO, "got signal via pipe\n", 20);
                    got_flag = 0;
                }
            }
        } else {
            write_retry(STDOUT_FILENO, "waiting...\n", 11);
        }
    }
    close(self_pipe[0]);
    close(self_pipe[1]);
    return 0;
}
```

```bash
gcc -Wall -Wextra -g -o sigdemo sigdemo.c
./sigdemo &            # 记下输出里的 pid
kill -USR1 进程号       # 另一个终端发送信号
```

**观察点**：发送信号后，主循环打印的是 `got signal via pipe`，而不是在 handler 里直接打印；把 handler 改成直接 `printf` 再跑一次，观察信号密集时输出错乱——这就是不可重入的表现。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 信号一来程序就死锁 | handler 里调了 malloc/printf，撞上堆锁或 stdio 锁 | handler 内调用是否都在 async-signal-safe 名单 |
| 信号偶尔让系统调用返回 -1，errno=4 | 被信号打断（EINTR），没重试 | read/write/poll 是否有 EINTR 重试循环 |
| handler 里改了全局标志，主循环读不到 | 变量没加 volatile，被优化进寄存器 | 标志位类型是否为 `volatile sig_atomic_t` |
| 多线程 fork 子进程莫名卡住 | 子进程继承了其他线程持有的残留锁 | fork 后是否立刻 exec，有无在子进程跑复杂逻辑 |
| 信号处理完 errno 变成意外值 | handler 中途改了 errno 没恢复 | handler 入口是否保存、出口是否恢复 errno |
| 同一份信号反复丢失 | handler 只置标志但没有队列，多次到达被合并 | 是否需要自管道/eventfd 计数 |

## 四、五个坑

1. **把信号当普通回调写**：在 handler 里打日志、分配内存、跑清理逻辑，等于在任意中断点重入不可重入函数。
2. **标志位只写 `int` 不加 volatile**：优化后主循环一直读寄存器里的旧值，信号来了也不响应。
3. **`exit` 当安全退出**：handler 里调 `exit` 会走 stdio 清理路径，要立即退出应使用 `_exit`。
4. **多线程程序 fork 后继续执行业务**：只有调 fork 的线程存活，其他线程的锁状态残留在子进程里，极易死锁。
5. **靠 handler 直接做复杂响应**：handler 只该置标志或写一字节，耗时处理放回主循环，用自管道/eventfd 接进多路复用。

## 五、检查清单

```text
[ ] handler 内只调用 async-signal-safe 函数，无 malloc/printf/exit
[ ] 跨 handler 与主流程的标志位声明为 volatile sig_atomic_t
[ ] handler 入口保存 errno，出口恢复 errno
[ ] 所有可能被打断的系统调用都处理 EINTR 并重试
[ ] fork 后的子进程要么立刻 exec，要么只做异步信号安全的事
[ ] 信号归并到自管道/eventfd，主循环在 poll/epoll 里统一分发
[ ] 多线程程序里复核 fork 残留锁的风险
```
