---
title: 并发与信号：fork、线程与异步信号安全（手把手）
module: 进阶篇
summary: 从"Ctrl+C 关不掉子进程、信号处理里 printf 卡死"讲起，先讲清进程与线程的本质差别、信号的送达与处理时机，再动手 fork 一个子进程并正确回收、用 pthread 起线程跑共享计数（先错后加锁）、写一个 async-signal-safe 的信号处理函数、用管道把信号变成事件，最后做一次"父死子活"的清理。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7/8+/Rocky 用 `yum`/`dnf groupinstall "Development Tools"`，Ubuntu/Debian 用 `apt install build-essential`。**线程库**：glibc 2.34+（Rocky 9、Ubuntu 22.04）已把 pthread 并入 libc，`-lpthread` 可省；CentOS 7（glibc 2.17）必须加 `-pthread`。`strace` 分别是 `yum/dnf/apt install strace`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 说明 |
| --- | --- |
| gcc | 编译 |
| `-pthread` | 老系统必须 |
| strace | 看 fork/clone |
| pstree | 看进程树（`yum/dnf/apt install psmisc`） |

```bash
gcc --version | head -1
strace -V | head -1
pstree --version 2>/dev/null | head -1 || echo "无 pstree（可后装 psmisc）"
mkdir -p ~/c-lab/conc && cd ~/c-lab/conc
# 预期：gcc/strace 版本；pstree 版本或提示
```

## 一、先弄懂：进程、线程、信号

### 进程 vs 线程

| 维度 | 进程（fork） | 线程（pthread） |
| --- | --- | --- |
| 地址空间 | 独立（写时复制） | 共享 |
| 创建代价 | 较重 | 轻 |
| 崩溃影响 | 只死自己 | 整进程死 |
| 通信 | 管道/socket/共享内存 | 直接读写变量 + 锁 |
| 隔离性 | 强 | 弱 |

**`fork` 后子进程是父进程的完整副本**（COW），文件描述符会继承——这也是"父进程关掉 fd，子进程还在写"的原因。

### 信号的三件事

| 概念 | 说明 |
| --- | --- |
| 送达（pending） | 内核把信号标记为待处理 |
| 投递（deliver） | 在某个时刻打断进程执行 |
| 处理 | 默认动作（终止/忽略/停止）或自定义 handler |

**关键**：handler 在**任意两条指令之间**执行，所以里面能做的事极少。

### 异步信号安全（async-signal-safe）

| 可以调用 | 不能调用 |
| --- | --- |
| `write`、`_exit`、`signal`、`sigaction` | `printf`、`malloc`、`free`、`pthread_mutex_lock` |
| 读写 `volatile sig_atomic_t` | `strtok`、`syslog`（部分实现） |

**原因**：handler 可能打断 `malloc` 内部，再调 `malloc` 就死锁。**标准做法**：handler 只置标志位或 `write` 一个字节，主循环处理。

## 二、动手 A：fork 与正确回收

### 第 1 步：最小 fork

```bash
cat > f1.c <<'EOF'
#include <stdio.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void) {
    printf("fork 之前 pid=%d\n", getpid());
    fflush(stdout);                 // 关键：否则缓冲区被复制，输出两次

    pid_t pid = fork();
    if (pid < 0) { perror("fork"); return 1; }

    if (pid == 0) {
        printf("[子] pid=%d ppid=%d\n", getpid(), getppid());   // 子进程
        _exit(7);                    // 用 _exit，不刷父进程缓冲
    }

    int status = 0;
    pid_t w = waitpid(pid, &status, 0);
    printf("[父] 回收 pid=%d\n", w);
    if (WIFEXITED(status)) printf("[父] 子进程退出码=%d\n", WEXITSTATUS(status));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 f1.c -o f1 && ./f1
# 预期：fork 之前；[子]；[父] 回收；退出码=7
```

**不 `fflush` 会打印两次"fork 之前"**：`printf` 缓冲在 fork 时被完整复制到子进程。

### 第 2 步：忘了 wait 会怎样（僵尸进程）

```bash
cat > zombie.c <<'EOF'
#include <stdio.h>
#include <unistd.h>

int main(void) {
    pid_t pid = fork();
    if (pid == 0) { _exit(0); }
    printf("父进程睡 30 秒，子进程已成僵尸，pid=%d\n", pid);
    sleep(30);                       // 期间用 ps 看 Z 状态
    return 0;
}
EOF
gcc -std=c11 -Wall -Wextra -g -O0 zombie.c -o zombie
./zombie &
sleep 2
ps -o pid,ppid,stat,comm --ppid $! 2>/dev/null || ps -ef | grep -c "[z]ombie"
pstree -p $! 2>/dev/null || echo "（用 ps 看 STAT 列出现 Z）"
kill %1 2>/dev/null
# 预期：能看到 STAT=Z（僵尸）的子进程，父进程退出后由 init 收养清理
```

**僵尸不占 CPU 但占 PID 表**：长期不 wait 会把 `pid_max` 耗光。

### 第 3 步：用 strace 看 fork 到底做了什么

```bash
strace -f -e trace=clone,wait4,exit_group ./f1 2>&1 | head -12
# 预期：clone(...)=<子 pid>；wait4(...) 返回子 pid；子进程 exit_group(7)
```

| strace 行 | 解读 |
| --- | --- |
| `clone(child_stack=NULL, ...)` | fork 在 Linux 上就是 clone |
| `wait4(pid, ...)` | 回收 |
| `exit_group(7)` | 子进程带退出码 7 结束 |

## 三、动手 B：线程与共享计数

### 第 1 步：先写错的版本（无锁）

```bash
cat > t_bad.c <<'EOF'
#include <pthread.h>
#include <stdio.h>

static long counter = 0;

static void* worker(void* arg) {
    (void)arg;
    for (int i = 0; i < 1000000; i++) counter++;   // 非原子
    return NULL;
}

int main(void) {
    pthread_t t[4];
    for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, worker, NULL);
    for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);
    printf("counter=%ld（期望 4000000）\n", counter);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 -pthread t_bad.c -o t_bad
for i in 1 2 3; do ./t_bad; done
# 预期：三次结果都小于 4000000 且互不相同（竞态）
```

### 第 2 步：加锁修好

```bash
cat > t_lock.c <<'EOF'
#include <pthread.h>
#include <stdio.h>

static long counter = 0;
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;

static void* worker(void* arg) {
    (void)arg;
    for (int i = 0; i < 1000000; i++) {
        pthread_mutex_lock(&mu);
        counter++;
        pthread_mutex_unlock(&mu);
    }
    return NULL;
}

int main(void) {
    pthread_t t[4];
    for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, worker, NULL);
    for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);
    printf("counter=%ld\n", counter);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 -pthread t_lock.c -o t_lock && ./t_lock
# 预期：稳定输出 4000000
```

### 第 3 步：用原子操作更快

```bash
cat > t_atomic.c <<'EOF'
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <time.h>

static atomic_long counter = 0;

static void* worker(void* arg) {
    (void)arg;
    for (int i = 0; i < 1000000; i++) counter++;    // 原子自增
    return NULL;
}

int main(void) {
    struct timespec a, b;
    clock_gettime(CLOCK_MONOTONIC, &a);

    pthread_t t[4];
    for (int i = 0; i < 4; i++) pthread_create(&t[i], NULL, worker, NULL);
    for (int i = 0; i < 4; i++) pthread_join(t[i], NULL);

    clock_gettime(CLOCK_MONOTONIC, &b);
    double ms = (b.tv_sec - a.tv_sec) * 1000.0 + (b.tv_nsec - a.tv_nsec) / 1e6;
    printf("counter=%ld 耗时=%.0fms\n", atomic_load(&counter), ms);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 -pthread t_atomic.c -o t_atomic && ./t_atomic
# 预期：counter=4000000；比加锁版更快（通常快数倍）
```

| 方案 | 正确性 | 性能 | 适用 |
| --- | --- | --- | --- |
| 裸 `++` | 错 | 最快但错 | 绝不 |
| `pthread_mutex` | 对 | 慢 | 临界区复杂 |
| `atomic_*` | 对 | 快 | 单变量计数/标志 |

## 四、动手 C：信号处理与"父死子活"

### 第 1 步：async-signal-safe 的写法

```bash
cat > sig1.c <<'EOF'
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static volatile sig_atomic_t g_stop = 0;

static void on_sigint(int sig) {
    (void)sig;
    g_stop = 1;                                  // 只做这一件事
    const char msg[] = "\n[handler] 收到 SIGINT\n";
    write(STDOUT_FILENO, msg, sizeof(msg) - 1);   // write 是安全的
}

int main(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sigint;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    if (sigaction(SIGINT, &sa, NULL) != 0) { perror("sigaction"); return 1; }

    printf("pid=%d，按 Ctrl+C 试试（信号处理里不调 printf）\n", getpid());
    while (!g_stop) {
        pause();                                  // 等信号，不忙等
    }
    printf("主循环退出，清理资源\n");
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 sig1.c -o sig1
./sig1 &
sleep 1
kill -INT %1
sleep 1
# 预期：打印 pid；收到信号后打印 handler 行；再打印"主循环退出"
```

### 第 2 步：反例——handler 里调 printf

```bash
cat > sig_bad.c <<'EOF'
#include <signal.h>
#include <stdio.h>
#include <unistd.h>

static void on_sig(int sig) {
    printf("handler 里 printf（不安全）\n");   // 可能死锁/缓冲区撕裂
    (void)sig;
}

int main(void) {
    signal(SIGUSR1, on_sig);
    printf("pid=%d\n", getpid());
    fflush(stdout);
    for (;;) pause();
}
EOF
gcc -std=c11 -g -O0 sig_bad.c -o sig_bad
./sig_bad &
sleep 1
for i in 1 2 3; do kill -USR1 %1; done
sleep 1
kill %1 2>/dev/null; kill -9 %1 2>/dev/null
# 预期：可能输出正常，也可能卡死/乱码——这就是"不一定崩但危险"
```

### 第 3 步：用管道把信号变成事件（推荐架构）

```bash
cat > sig_pipe.c <<'EOF'
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int g_pipe[2] = {-1, -1};

static void on_sig(int sig) {
    unsigned char b = (unsigned char)sig;
    ssize_t n = write(g_pipe[1], &b, 1);   // 只写一个字节，安全
    (void)n;
}

int main(void) {
    if (pipe(g_pipe) != 0) { perror("pipe"); return 1; }
    fcntl(g_pipe[0], F_SETFL, O_NONBLOCK);
    fcntl(g_pipe[1], F_SETFL, O_NONBLOCK);

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sig;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = SA_RESTART;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);

    printf("pid=%d，主循环用 poll 等事件\n", getpid());
    int running = 1;
    while (running) {
        struct pollfd p = { .fd = g_pipe[0], .events = POLLIN };
        int r = poll(&p, 1, 3000);
        if (r < 0) { if (errno == EINTR) continue; perror("poll"); break; }
        if (r == 0) { printf("3 秒无事件，继续等\n"); continue; }

        unsigned char b;
        while (read(g_pipe[0], &b, 1) == 1) {
            printf("事件：收到信号 %d\n", b);
            if (b == SIGINT || b == SIGTERM) running = 0;
        }
    }
    printf("优雅退出\n");
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 sig_pipe.c -o sig_pipe
./sig_pipe &
sleep 1
kill -TERM %1
sleep 1
# 预期：3 秒无事件 → 收到信号 15 → 优雅退出
```

**这就是生产级主循环**：信号只负责"叫醒"，所有业务在正常上下文处理。

### 第 4 步：父死子活与进程组

```bash
cat > group.c <<'EOF'
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

int main(void) {
    pid_t pid = fork();
    if (pid < 0) { perror("fork"); return 1; }
    if (pid == 0) {
        // 子进程：独立进程组，收到 SIGTERM 时优雅退出
        setpgid(0, 0);
        signal(SIGTERM, SIG_DFL);
        for (int i = 0; i < 10; i++) { printf("[子] 第 %d 秒\n", i + 1); sleep(1); }
        _exit(0);
    }

    setpgid(pid, pid);        // 父也调一次，避免竞态
    printf("[父] 子 pid=%d，3 秒后发 SIGTERM\n", pid);
    sleep(3);
    kill(-pid, SIGTERM);      // 负 pid = 整个进程组
    int st = 0;
    waitpid(pid, &st, 0);
    printf("[父] 子已退出，signaled=%d sig=%d\n", WIFSIGNALED(st), WTERMSIG(st));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 group.c -o group && ./group
# 预期：子打印 1–3 秒，父发 SIGTERM，子被信号终止（sig=15）
```

| 发送目标 | 写法 | 含义 |
| --- | --- | --- |
| 单进程 | `kill(pid, sig)` | 只发一个 |
| 进程组 | `kill(-pgid, sig)` | 组内全部 |
| 自己 | `raise(sig)` | 等同 `kill(getpid())` |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 输出打印两次 | fork 前未 `fflush` | 加 `fflush(stdout)` |
| 子进程变成 `Z` | 父未 `wait` | 加 `waitpid` |
| 计数少了 | 竞态 | 加锁或 atomic |
| 程序偶发卡死 | handler 里调非安全函数 | 改标志位/写管道 |
| `EINTR` 导致 IO 失败 | 信号打断 | `SA_RESTART` 或重试 |
| 子进程退不掉 | 信号发错进程组 | 用 `kill(-pid)` |
| `pthread_create` undefined | 没加 `-pthread` | 补编译选项 |

## 六、五个坑

1. **handler 里 `printf`/`malloc`**
   现象：偶发死锁。
   怎么避免：只置 `sig_atomic_t` 或 `write`。

2. **忘了 `wait`**
   现象：僵尸堆积。
   怎么避免：`waitpid` 或 `SIGCHLD` 处理。

3. **多线程下用 `signal()`**
   现象：处理函数行为不确定。
   怎么避免：`sigaction` + 指定掩码。

4. **共享计数不加锁**
   现象：结果随机偏小。
   怎么避免：mutex 或 atomic。

5. **`fork` 后在子进程里调 `printf` 再 `_exit`**
   现象：缓冲重复输出。
   怎么避免：`fflush` 后 fork，或子进程用 `_exit`。

## 七、本章要点与练习

**要点**

- 进程隔离强、线程共享多；fork 是 COW 副本；
- 必须 `wait` 回收，否则僵尸；
- handler 只能调 async-signal-safe 函数；
- 生产用"信号 → 管道 → 主循环"模式；
- 多线程计数用 mutex 或 `atomic_*`。

**练习**

1. 跑 `f1`，去掉 `fflush` 观察输出重复。
2. 用 `zombie` 配合 `ps` 看 `STAT=Z`，再改成 wait 版本。
3. 跑 `t_bad` 三次记录三个不同结果，再用 `t_lock` 稳定到 4000000。
4. 用 `sig_pipe` 验证 `SIGTERM` 能优雅退出并打印事件。
5. 用 `group` 观察 `kill(-pid)` 与 `kill(pid)` 的区别。
