---
title: 高性能 IO 模型：select、poll、epoll 与 reactor（手把手）
module: 进阶篇
summary: 从"一万个连接用多线程就崩了"讲起，先讲清阻塞/非阻塞/IO 多路复用的差别与 epoll 的两种触发模式，再动手写 select、poll、epoll 三个能同时处理多连接的 echo 服务、用 nc 并发验证、对比三者开销，最后把 epoll 封装成单线程 reactor 并把信号与定时器接进去。
minutes: 145
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7/8+/Rocky 用 `yum`/`dnf groupinstall "Development Tools"` + `dnf install nc`（netcat，CentOS 7 是 `yum install nc`，也可用 `nmap-ncat`），Ubuntu/Debian 用 `apt install build-essential netcat-openbsd`。**epoll 是 Linux 专有**，macOS/BSD 用 kqueue，本章代码只能在 Linux 跑（含 WSL2）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 说明 |
| --- | --- |
| gcc | 编译 |
| nc | 并发客户端 |
| `ulimit -n` | fd 上限（测万连接要调） |
| strace | 看 epoll_wait |

```bash
gcc --version | head -1
nc -h 2>&1 | head -1 || echo "无 nc（需安装）"
ulimit -n
mkdir -p ~/c-lab/io2 && cd ~/c-lab/io2
# 预期：gcc 版本；nc 版本；fd 上限（常为 1024）
```

## 一、先弄懂：五种 IO 模型与两种触发

### 五种模型

| 模型 | 阻塞点 | 并发能力 | 代表 |
| --- | --- | --- | --- |
| 阻塞 IO | `read` 等数据 | 每连接一线程 | 教科书示例 |
| 非阻塞 IO | 轮询 `read` | 空转烧 CPU | 不单独使用 |
| IO 多路复用 | `select/poll/epoll` | 单线程管万连接 | nginx/redis |
| 信号驱动 | `SIGIO` | 少用 | — |
| 异步 IO（io_uring/AIO） | 完成时通知 | 最高 | 新项目 |

### select / poll / epoll 的差别

| 维度 | select | poll | epoll |
| --- | --- | --- | --- |
| fd 上限 | `FD_SETSIZE`（默认 1024） | 无硬限 | 无硬限 |
| 每次调用开销 | O(n) 复制 + 遍历 | O(n) 遍历 | O(1) 就绪列表 |
| 数据结构 | 位图 | 数组 | 红黑树 + 就绪链表 |
| 触发模式 | 仅水平 | 仅水平 | 水平 + 边缘 |
| 跨平台 | 都有 | 都有 | Linux 专有 |

### 水平触发 vs 边缘触发

| 模式 | 行为 | 风险 |
| --- | --- | --- |
| 水平（LT，默认） | 只要还有数据就一直通知 | 简单，稍低效 |
| 边缘（ET，`EPOLLET`） | 只在状态变化时通知一次 | **必须循环读到 `EAGAIN`**，否则丢数据 |

**ET 的硬要求**：fd 必须设为非阻塞，且一次事件里读干净。

## 二、动手 A：select 版 echo（看清上限）

### 第 1 步：代码

```bash
cat > sel.c <<'EOF'
#include <arpa/inet.h>
#include <stdio.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>

#define PORT 9001
#define MAXC 64

int main(void) {
    int srv = socket(AF_INET, SOCK_STREAM, 0);
    int on = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));

    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    a.sin_port = htons(PORT);
    if (bind(srv, (struct sockaddr*)&a, sizeof(a)) != 0) { perror("bind"); return 1; }
    listen(srv, 16);

    int cli[MAXC];
    for (int i = 0; i < MAXC; i++) cli[i] = -1;
    printf("select echo on %d\n", PORT);

    for (;;) {
        fd_set rd;
        FD_ZERO(&rd);
        FD_SET(srv, &rd);
        int maxfd = srv;
        for (int i = 0; i < MAXC; i++) {
            if (cli[i] >= 0) { FD_SET(cli[i], &rd); if (cli[i] > maxfd) maxfd = cli[i]; }
        }

        if (select(maxfd + 1, &rd, NULL, NULL, NULL) < 0) { perror("select"); break; }

        if (FD_ISSET(srv, &rd)) {
            int c = accept(srv, NULL, NULL);
            if (c >= 0) {
                for (int i = 0; i < MAXC; i++) if (cli[i] < 0) { cli[i] = c; break; }
                printf("accept fd=%d\n", c);
            }
        }

        for (int i = 0; i < MAXC; i++) {
            if (cli[i] < 0 || !FD_ISSET(cli[i], &rd)) continue;
            char buf[1024];
            ssize_t n = read(cli[i], buf, sizeof(buf));
            if (n <= 0) { close(cli[i]); cli[i] = -1; continue; }
            write(cli[i], buf, (size_t)n);        // echo
        }
    }
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O2 sel.c -o sel && ./sel &
sleep 1
printf 'hello\n' | nc -q1 127.0.0.1 9001
# 预期：服务端打印 "select echo on 9001" 与 accept fd；客户端收到 hello
```

**`FD_SETSIZE` 是 1024**：要超必须改宏 + 重编 libc 视角的位图，非常麻烦——这就是 select 的硬伤。

## 三、动手 B：poll 版（去掉 1024 限制）

### 第 1 步：代码

```bash
cat > pol.c <<'EOF'
#include <arpa/inet.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#define PORT 9002
#define MAXC 1024

int main(void) {
    int srv = socket(AF_INET, SOCK_STREAM, 0);
    int on = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));

    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    a.sin_port = htons(PORT);
    if (bind(srv, (struct sockaddr*)&a, sizeof(a)) != 0) { perror("bind"); return 1; }
    listen(srv, 128);

    struct pollfd* pf = calloc(MAXC + 1, sizeof(*pf));
    int nf = 1;
    pf[0].fd = srv;
    pf[0].events = POLLIN;
    printf("poll echo on %d\n", PORT);

    for (;;) {
        int r = poll(pf, (nfds_t)nf, -1);
        if (r < 0) { perror("poll"); break; }

        if (pf[0].revents & POLLIN) {
            int c = accept(srv, NULL, NULL);
            if (c >= 0 && nf <= MAXC) {
                pf[nf].fd = c;
                pf[nf].events = POLLIN;
                nf++;
                printf("accept fd=%d nf=%d\n", c, nf);
            }
        }

        for (int i = 1; i < nf; i++) {
            if (!(pf[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
            char buf[1024];
            ssize_t n = read(pf[i].fd, buf, sizeof(buf));
            if (n <= 0) {
                close(pf[i].fd);
                pf[i] = pf[nf - 1];               // 尾部覆盖，快速删除
                nf--;
                i--;
                continue;
            }
            write(pf[i].fd, buf, (size_t)n);
        }
    }
    free(pf);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O2 pol.c -o pol && ./pol &
sleep 1
printf 'world\n' | nc -q1 127.0.0.1 9002
# 预期：服务端 accept；客户端收到 world
```

**poll 每次都要遍历全部 fd**：10000 连接时每次 `poll` 扫 10000 项，空转成本很高。

## 四、动手 C：epoll 与 reactor

### 第 1 步：epoll 边缘触发版 echo

```bash
cat > ep.c <<'EOF'
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unistd.h>

#define PORT 9003
#define MAXEV 1024

static void set_nonblock(int fd) {
    int fl = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

static void add_fd(int ep, int fd) {
    struct epoll_event ev = {0};
    ev.events = EPOLLIN | EPOLLET;      // 边缘触发
    ev.data.fd = fd;
    epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev);
}

int main(void) {
    int srv = socket(AF_INET, SOCK_STREAM, 0);
    int on = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));

    struct sockaddr_in a = {0};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    a.sin_port = htons(PORT);
    if (bind(srv, (struct sockaddr*)&a, sizeof(a)) != 0) { perror("bind"); return 1; }
    listen(srv, 512);
    set_nonblock(srv);

    int ep = epoll_create1(0);
    if (ep < 0) { perror("epoll_create1"); return 1; }
    add_fd(ep, srv);

    struct epoll_event evs[MAXEV];
    printf("epoll(ET) echo on %d, epfd=%d\n", PORT, ep);

    for (;;) {
        int n = epoll_wait(ep, evs, MAXEV, -1);
        if (n < 0) { if (errno == EINTR) continue; perror("epoll_wait"); break; }

        for (int i = 0; i < n; i++) {
            int fd = evs[i].data.fd;

            if (fd == srv) {
                for (;;) {
                    int c = accept(srv, NULL, NULL);
                    if (c < 0) {
                        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                        perror("accept"); break;
                    }
                    set_nonblock(c);
                    add_fd(ep, c);
                }
                continue;
            }

            // 客户端：ET 模式必须一次读到 EAGAIN
            for (;;) {
                char buf[4096];
                ssize_t r = read(fd, buf, sizeof(buf));
                if (r > 0) {
                    ssize_t off = 0;
                    while (off < r) {
                        ssize_t w = write(fd, buf + off, (size_t)(r - off));
                        if (w <= 0) break;
                        off += w;
                    }
                    continue;
                }
                if (r == 0) {                    // 对端关闭
                    epoll_ctl(ep, EPOLL_CTL_DEL, fd, NULL);
                    close(fd);
                    break;
                }
                if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                if (errno == EINTR) continue;
                epoll_ctl(ep, EPOLL_CTL_DEL, fd, NULL);
                close(fd);
                break;
            }
        }
    }
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O2 ep.c -o ep && ./ep &
sleep 1
printf 'epoll\n' | nc -q1 127.0.0.1 9003
# 预期：服务端打印 epfd；客户端收到 epoll
```

### 第 2 步：并发验证 200 个连接

```bash
ulimit -n 4096 2>/dev/null
for i in $(seq 1 200); do (printf "c$i\n" | nc -q1 127.0.0.1 9003 > /dev/null) & done; wait
echo "200 个连接完成"
ss -tn state established '( sport = :9003 )' | wc -l
# 预期：200 个连接全部完成；服务端无错误输出
```

### 第 3 步：对比三者的系统调用开销

```bash
strace -c -f -p $(pgrep -f "./ep" | head -1) 2>&1 &
SPID=$!
sleep 1
for i in $(seq 1 50); do (printf "x\n" | nc -q1 127.0.0.1 9003 > /dev/null) & done; wait
sleep 1
kill -INT $SPID 2>/dev/null
sleep 1
# 预期：epoll_wait 调用次数远少于连接数（不像 select/poll 每次都扫全表）
```

| 模型 | 万连接每次调用成本 | 实践中 |
| --- | --- | --- |
| select | 复制 1024 位图 + 扫 1024 | 上限硬 |
| poll | 扫 n 项 | 1 万连接时 CPU 明显 |
| epoll | 只处理就绪项 | 生产标配 |

### 第 4 步：把定时器与信号接进 reactor

```bash
cat > reactor.c <<'EOF'
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>
#include <unistd.h>

static void set_nonblock(int fd) {
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL, 0) | O_NONBLOCK);
}

int main(void) {
    // 1) 信号 → fd
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, SIGINT);
    sigaddset(&mask, SIGTERM);
    sigprocmask(SIG_BLOCK, &mask, NULL);
    int sfd = signalfd(-1, &mask, SFD_NONBLOCK);
    if (sfd < 0) { perror("signalfd"); return 1; }

    // 2) 定时器 → fd
    int tfd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK);
    struct itimerspec its = {0};
    its.it_value.tv_sec = 1;
    its.it_interval.tv_sec = 1;
    timerfd_settime(tfd, 0, &its, NULL);

    int ep = epoll_create1(0);
    struct epoll_event ev = {0};
    ev.events = EPOLLIN;
    ev.data.fd = sfd; epoll_ctl(ep, EPOLL_CTL_ADD, sfd, &ev);
    ev.data.fd = tfd; epoll_ctl(ep, EPOLL_CTL_ADD, tfd, &ev);

    set_nonblock(sfd); set_nonblock(tfd);
    printf("reactor 启动，pid=%d（Ctrl+C 退出，每秒一次 tick）\n", getpid());

    int ticks = 0, running = 1;
    while (running) {
        struct epoll_event evs[8];
        int n = epoll_wait(ep, evs, 8, -1);
        if (n < 0) { if (errno == EINTR) continue; perror("epoll_wait"); break; }
        for (int i = 0; i < n; i++) {
            int fd = evs[i].data.fd;
            if (fd == tfd) {
                uint64_t exp;
                if (read(tfd, &exp, sizeof(exp)) == (ssize_t)sizeof(exp)) {
                    printf("tick %d\n", ++ticks);
                }
                continue;
            }
            if (fd == sfd) {
                struct signalfd_siginfo si;
                if (read(sfd, &si, sizeof(si)) == (ssize_t)sizeof(si)) {
                    printf("收到信号 %u，准备退出\n", si.ssi_signo);
                    running = 0;
                }
            }
        }
    }
    close(sfd); close(tfd); close(ep);
    printf("退出，tick 共 %d 次\n", ticks);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O2 reactor.c -o reactor
./reactor &
sleep 3.2
kill -INT %1
sleep 1
# 预期：打印 tick 1/2/3；收到信号 2；退出并汇总 tick 次数
```

**这是现代事件循环的骨架**：网络 fd、定时器 fd、信号 fd 统一进 `epoll`，一个循环处理全部事件。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `select` 超 1024 fd 崩 | `FD_SETSIZE` 限制 | 换 poll/epoll |
| ET 模式丢数据 | 没读到 `EAGAIN` | 循环读 |
| ET 模式 CPU 100% | fd 没设非阻塞 | `fcntl O_NONBLOCK` |
| `accept` 返回 `EMFILE` | fd 用尽 | 调 `ulimit -n` + 连接上限 |
| `epoll_wait` 一直返回 | 事件没被消费（LT） | 读到 EAGAIN 或改 ET |
| `bind: Address already in use` | 没 `SO_REUSEADDR` | 加选项 |
| 关闭连接后仍通知 | 没 `EPOLL_CTL_DEL` | 关闭前删除 |

## 六、五个坑

1. **ET 模式不循环读**
   现象：数据只收到一部分。
   怎么避免：循环到 `EAGAIN`。

2. **忘了 `O_NONBLOCK`**
   现象：ET 下一个 `read` 就阻塞住整个循环。
   怎么避免：注册前设非阻塞。

3. **`accept` 只接一个**
   现象：高并发下连接堆积。
   怎么避免：循环 `accept` 到 `EAGAIN`。

4. **fd 关闭后没从 epoll 删**
   现象：通知已关闭 fd，读到错误。
   怎么避免：`EPOLL_CTL_DEL` + `close`。

5. **多线程共享一个 epoll**
   现象：惊群/顺序错乱。
   怎么避免：一个线程一个 epoll，或明确 accept 分发。

## 七、本章要点与练习

**要点**

- 阻塞 IO 靠线程堆并发，多路复用靠事件；
- select 有 1024 硬限，poll 无硬限但仍 O(n)；
- epoll 只处理就绪 fd，是 Linux 生产标配；
- ET 必须非阻塞 + 读到 `EAGAIN`；
- 定时器与信号都能变成 fd 进同一个循环。

**练习**

1. 分别跑 `sel`/`pol`/`ep`，用 `nc` 各发一条消息验证 echo。
2. 把 `sel` 的连接上限从 64 改成 2000，观察是否还能正常工作并解释原因。
3. 把 `ep.c` 的 `EPOLLET` 去掉（改 LT），观察行为差异。
4. 用 200 个并发连接压 `ep`，再用 `strace -c` 比较 `epoll_wait` 与 `poll` 的调用成本。
5. 给 `reactor.c` 加一个"每 5 秒打印连接数"的定时任务（用第二个 timerfd）。
