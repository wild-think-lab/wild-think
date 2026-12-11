---
title: 高性能 IO 模型：select、poll、epoll 与 reactor
module: 进阶篇
summary: 讲透 select/poll/epoll 结构差异与 LT/ET 触发，给出 reactor 事件循环骨架。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「c」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

epoll 不是更快的 select，而是换了一种通知模型：把每次把关注集合拷进内核，换成内核记住关注集合、只回报就绪项。理解这一层，才看得懂为什么连接数上来后 select/poll 会退化，而 epoll 能扛住更大并发量。这一章讲四层 IO 语义、select/poll/epoll 结构差异、LT/ET 触发方式与 reactor 事件循环骨架。系统调用与文件描述符基础在对应章节，这里聚焦多路复用模型。

### 四层 IO 语义先分清

| 语义 | 行为 | 适用场景 |
| --- | --- | --- |
| 阻塞 IO | fd 没数据就睡死在调用上 | 单连接、简单程序 |
| 非阻塞 IO | 没数据立刻返回 -1/EAGAIN | 配合多路复用轮询 |
| 多路复用 | 先问内核哪些 fd 就绪，再碰对应 fd | 一个线程管多个连接 |
| 异步 IO | 提交请求后内核完成 IO，再通知结果 | 高吞吐任务式读写 |

多路复用本身不是异步：`epoll_wait` 返回就绪后，读写仍可能阻塞；要彻底不阻塞，fd 必须设非阻塞，并在循环里读到 `EAGAIN` 为止。

### select 的上限与 O(n) 复制

```
select 流程:
  用户态构造 fd_set 位图（受 FD_SETSIZE 限制，常见 1024）
  每次调用把整套位图拷进内核
  内核遍历所有关注 fd，标出就绪项
  返回后用户逐个 FD_ISSET 检查，找出谁就绪
```

两个代价：位图容量有上限；每次调用都要拷贝并遍历整个关注集合，连接数越多，单次调用的线性开销越大。

### poll 的改进与仍要遍历

`poll` 用 `pollfd` 数组代替位图，去掉了固定的 fd 上限；但每次调用仍要把数组拷进内核，返回后依然逐个遍历找就绪项，复杂度仍是关注集合规模的线性函数。

### epoll：红黑树加 ready list

```
epoll 实例（内核）
  ├─ 关注集合：红黑树按 fd 挂载，epoll_ctl 增删改
  └─ 就绪链表：有数据的 fd 挂进来，epoll_wait 只返回这部分
```

`epoll_wait` 不再遍历全部关注 fd，只取出就绪链上的项；关注集合常驻内核，不需要每次重复拷贝。这是它在大并发下与 select/poll 的本质差别。

### LT 与 ET：两种触发方式

| 对比 | LT（水平触发） | ET（边缘触发） |
| --- | --- | --- |
| 何时上报 | fd 上还有数据就一直报 | 状态变化瞬间报一次 |
| 未读完的后果 | 下次 wait 仍会再报 | 剩余数据不再通知，可能卡住 |
| fd 阻塞属性 | 可配合阻塞 | 必须配非阻塞 |
| 读法 | 读一次即可 | 必须循环读到 EAGAIN |

ET 下如果没把缓冲区读空，事件只在状态翻转时报一次，剩下的数据躺在内核缓冲里不再触发通知，程序就像卡死；所以 ET 必须非阻塞加读到 `EAGAIN` 为止。LT 写法容错高，是默认选择；ET 减少事件重复唤醒，适合追求低唤醒次数的网络框架。

### reactor 事件循环骨架

reactor 把等待就绪和处理就绪放在一个循环里：注册 fd 与对应回调，阻塞等待就绪，按 fd 分发到读或写回调，处理完回到等待。

```
┌──────────────────────────────────────┐
│ 事件循环 reactor loop                  │
│  ① 注册 fd → 回调映射表                │
│  ② epoll_wait 等待就绪                │
│  ③ 按就绪 fd 分发到 read/write 回调    │
│  ④ 回到 ②                            │
└──────────────────────────────────────┘
```

reactor 回调只做非阻塞处理，耗时操作如磁盘写、远程调用要移出事件循环，避免拖慢整体等待。注册与注销写事件要按队列积压动态调整，避免可写条件持续成立导致空转。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 阻塞 IO | 无数据时睡在调用上等待 |
| 非阻塞 IO | 无数据立刻返回 EAGAIN |
| 多路复用 | 先问内核哪些 fd 就绪再处理 |
| select | 位图集合，有上限且每次遍历拷贝 |
| poll | 数组集合，去上限但仍线性遍历 |
| epoll | 红黑树关注集加就绪链表，只返就绪项 |
| LT | 水平触发，有数据就一直报 |
| ET | 边缘触发，状态变化时报一次 |

合格 IO 设计与误用多路复用的差别在语义分层、fd 非阻塞、触发方式配对、写事件动态注册、回调不阻塞：

- 合格：模型分层清楚，多路复用 fd 全非阻塞读至 EAGAIN，ET 配非阻塞读空缓冲，写事件按积压注册，回调耗时移出循环。
- 不合格：把 epoll 当异步，ET 只读一次，ET 配阻塞 fd，大并发仍用 select，EPOLLOUT 一直挂着空转。

**底线：多路复用不是异步，就绪后读写仍可能阻塞；select/poll 每次拷贝遍历集合，epoll 关注集常驻内核只返就绪；LT 容错高，ET 必须非阻塞且读空缓冲；写事件按队列积压动态注册；reactor 回调不阻塞事件循环。**

## 二、动手：写一个 epoll LT 与 ET 对比的最小服务端

1. 准备对比程序：

```c
// epoll_demo.c
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/epoll.h>

static void set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static void run_mode(int edge) {
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) < 0) {
        perror("socketpair"); exit(1);
    }
    set_nonblocking(pair[0]);

    int epfd = epoll_create1(0);
    if (epfd < 0) { perror("epoll_create1"); exit(1); }

    struct epoll_event ev;
    ev.events = EPOLLIN | (edge ? EPOLLET : 0);
    ev.data.fd = pair[0];
    epoll_ctl(epfd, EPOLL_CTL_ADD, pair[0], &ev);

    const char *msg = "abcd";
    write(pair[1], msg, 4);

    char ch;
    int got = 0;
    for (int round = 0; round < 3; round++) {
        struct epoll_event out;
        int n = epoll_wait(epfd, &out, 1, 500);
        if (n <= 0) {
            printf("%s: round %d 无就绪事件（超时）\n",
                   edge ? "ET" : "LT", round);
            continue;
        }
        ssize_t r = read(pair[0], &ch, 1);
        if (r > 0) {
            got++;
            printf("%s: round %d 读到 '%c'\n", edge ? "ET" : "LT", round, ch);
        }
    }
    printf("%s: 共读到 %d 字节（对方写了 4 字节）\n\n", edge ? "ET" : "LT", got);
    close(pair[0]); close(pair[1]); close(epfd);
}

int main(void) {
    run_mode(1);   // ET：不读空，后续事件不再来
    run_mode(0);   // LT：只要还有数据就一直报
    return 0;
}
```

2. 编译运行：

```bash
gcc -Wall -Wextra -g -o epoll_demo epoll_demo.c
./epoll_demo
```

3. 观察两种触发差异：

```text
预期：ET 段只读回开头 1 字节，后两轮超时，剩余 3 字节躺缓冲里
LT 段缓冲还有字节，每轮 epoll_wait 都返回就绪
```

4. ET 读法改成循环读空：

```text
把单次 read 改成循环读到 EAGAIN，即可一次取完缓冲
预期：ET 模式下剩余字节也被取走，不再遗留
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| ET 下有数据却不再被唤醒 | 没读空缓冲，边缘事件只报一次 | 是否循环读到 EAGAIN，fd 是否非阻塞 |
| 连接数一上来 select 就慢 | 集合每次拷贝并线性遍历 | 规模是否超 select 适用区间，评估 epoll |
| epoll_wait 返回后 read 卡住 | fd 仍是阻塞模式等待剩余数据 | 关注 fd 是否设了 O_NONBLOCK |
| ET 下读到一半阻塞住 | 对端还在写，阻塞 fd 卡在剩余数据 | 改非阻塞并循环读至 EAGAIN |
| epoll_ctl 返回 EEXIST/ENOENT | 重复添加或删除不存在项 | 检查 ADD/MOD/DEL 状态与 fd 生命周期 |
| 大量空闲连接被反复唤醒 | 用 LT 且未及时清空读写缓冲 | 评估切 ET，或核对缓冲是否读空 |
| 写事件一直就绪导致空转 | 可写条件持续满足，没关注高水位 | 写回调按队列状态注册注销 EPOLLOUT |

## 四、五个坑

1. **以为 epoll 是异步 IO**
   现象：就绪后读写仍然阻塞。
   原因：把多路复用当成异步，省掉了非阻塞与读空循环。
   怎么避免：fd 设非阻塞，读写循环到 EAGAIN 为止。

2. **ET 下只读一次**
   现象：没读空的数据再也不通知，程序像卡住。
   原因：边缘触发只在状态变化时报一次。
   怎么避免：ET 读路径循环 drain 到缓冲为空。

3. **ET 配阻塞 fd**
   现象：剩余数据让 read 睡死。
   原因：ET 要求非阻塞，阻塞模式会卡在剩余数据上。
   怎么避免：ET 必须搭配非阻塞 fd。

4. **连接数增长后仍用 select**
   现象：位图上限与线性遍历成为瓶颈。
   原因：大并发场景仍用 select。
   怎么避免：连接规模上来后换 epoll，关注集合常驻内核。

5. **EPOLLOUT 一直挂着**
   现象：可写几乎总是成立，事件循环被空转唤醒。
   原因：写事件未按队列积压动态注销。
   怎么避免：只在写队列有积压时注册写事件，写完注销。

## 五、检查清单

```
[ ] 明确当前模型属于阻塞、非阻塞、多路复用、异步中的哪一层
[ ] 多路复用关注的 fd 都设非阻塞，读写循环到 EAGAIN 为止
[ ] 使用 ET 前确认读路径能一次 drain 到缓冲为空
[ ] epoll_ctl 的 ADD/MOD/DEL 与 fd 生命周期一一对应，无重复添加
[ ] 写事件按队列积压动态注册注销，避免 EPOLLOUT 空转
[ ] reactor 回调只做非阻塞处理，耗时操作移出事件循环
[ ] 对比 LT/ET 时在同一 socketpair 条件下观察就绪次数差异
[ ] 知道 select 有 FD_SETSIZE 上限且每次线性遍历
[ ] 理解 poll 去了上限但仍要遍历整个数组
[ ] 有练习目录，敢写最小 epoll 服务端并对照两种触发
```
