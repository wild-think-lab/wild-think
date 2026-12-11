---
title: 并发与信号：fork、线程与异步信号安全
module: 进阶篇
summary: 从内核视角分清进程与线程共享什么，讲透信号为何是中断、handler 里能调什么函数，以及把信号转成 IO 事件。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「c」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

C 语言层面的并发分两条线：`fork` 出的独立进程，和同一进程内的线程；信号则是异步打断进程执行的软中断。本章讲 fork 后父子各自持有什么、`waitpid` 怎么回收僵尸进程、信号处理函数里能安全调用哪些函数，以及用标志位把信号转成主循环事件。C++ 线程封装、锁与内存序见 C++ 并发章节。

### fork 后父子共享什么

`fork` 后子进程得到父进程地址空间的副本（写时复制），打开的文件描述符表被继承，父子指向同一打开文件描述，偏移量共享。互斥锁的状态也被复制：父进程持有的锁，子进程里看起来仍被持有，子进程若再解锁就出错。fork 后子进程应尽快 `exec`，避免在复制来的锁与堆状态上继续跑。

### waitpid 与僵尸、孤儿

子进程退出后若父进程不回收，它变成僵尸进程，PCB 残留占名额；父进程用 `waitpid` 回收退出状态。父进程先于子进程退出，子进程被 init（或 subreaper）收养，成为孤儿继续跑，不会变僵尸。循环 `waitpid(-1, &status, WNOHANG)` 非阻塞回收已退出的子进程。

### 信号是中断，handler 只能调异步信号安全函数

信号随时打断当前指令流，处理函数执行完再回到断点。`printf`、`malloc`、`stdio` 缓冲等不可重入，在 handler 里调用可能破坏全局状态；只有 async-signal-safe 函数可重入，如 `write`、`_exit`、`kill`。handler 不做复杂逻辑，只置标志或记编号，复杂处理留给主循环。

### volatile sig_atomic_t

跨 handler 与主循环共享的标志用 `volatile sig_atomic_t`：`volatile` 防止编译器把它优化进寄存器，`sig_atomic_t` 保证读写是原子的，不会被信号打断成半截。普通全局变量在 handler 里改可能被优化或出现竞争。

### sigaction 与 SA_RESTART

`sigaction` 注册处理函数，可设置掩码、标志。`SA_RESTART` 让被信号打断的系统调用自动重启，否则 `read`/`accept` 等返回 -1 并置 `EINTR`。信号掩码决定 handler 执行期间屏蔽哪些信号，避免同一信号重入打断自己。

### EINTR 重试

系统调用被信号打断会返回 `EINTR`，正确做法是判断 `errno == EINTR` 后重试，而不是当错误退出。阻塞在 `read`/`accept`/`waitpid` 上的调用尤其常见；重试要保留循环条件，不能漏掉真正的错误。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| fork | 创建子进程，地址空间写时复制，fd 表继承 |
| 僵尸进程 | 已退出未被父进程 wait 回收的子进程，PCB 残留 |
| 孤儿进程 | 父进程先退出，被 init 收养继续运行的子进程 |
| async-signal-safe | 可在信号处理函数里安全重入调用的函数 |
| sig_atomic_t | 读写原子的整数类型，配合 volatile 做跨上下文标志 |
| SA_RESTART | 被信号打断的系统调用自动重启的标志 |
| EINTR | 系统调用被信号打断返回的错误号，需重试 |

合格信号处理与在 handler 里乱调函数的差别在安全边界、标志类型、回收闭环与 EINTR 处理：

- 合格：handler 只置标志，用 volatile sig_atomic_t，waitpid 回收子进程，系统调用遇 EINTR 重试。
- 不合格：handler 调 printf/malloc，标志被优化，子进程变僵尸，EINTR 当致命错误退出。

**底线：fork 后子进程尽快 exec；waitpid 回收僵尸；handler 只调 async-signal-safe 函数并置标志；标志用 volatile sig_atomic_t；SA_RESTART 与 EINTR 重试配对处理。**

## 二、动手：写一个 handler 只置标志、主循环轮询的信号示例

1. 注册 SIGINT 处理，只设置标志：

handler 不做日志与清理，复杂逻辑放回主循环。

```c
#include <signal.h>
volatile sig_atomic_t stop = 0;
void on_int(int sig) { stop = 1; }

int main(void) {
  struct sigaction sa = {0};
  sa.sa_handler = on_int;
  sa.sa_flags = SA_RESTART;
  sigaction(SIGINT, &sa, NULL);
  // 主循环检查 stop
}
```

2. 主循环轮询标志，退出前做清理：

信号只改变标志，业务仍在主流程里按顺序处理。

```c
while (!stop) {
  /* 正常工作；被打断后回到循环条件判断 */
}
/* 退出前清理资源 */
```

3. fork 后用 waitpid 回收子进程：

非阻塞循环回收已退出子进程，避免僵尸堆积。

```c
#include <sys/wait.h>
pid_t pid = fork();
if (pid == 0) { _exit(0); }
int status;
while (waitpid(-1, &status, WNOHANG) > 0) { /* 回收退出状态 */ }
```

4. 处理被信号打断的系统调用：

`read`/`accept` 返回 EINTR 时重试，不直接当错误。

```c
ssize_t n;
while ((n = read(fd, buf, sizeof buf)) == -1 && errno == EINTR) {
  continue;  /* 被信号打断，重试 */
}
```

handler 里需要输出时用 `write` 写到固定 fd，不用 `printf`；需要退出用 `_exit`，不走 stdio 缓冲冲刷。

5. 用 sigaction 设掩码与重启标志：

注册时屏蔽同信号重入，`SA_RESTART` 让可重启的系统调用自动续跑；掩码在 `sa_mask` 里列出。

```c
struct sigaction sa = {0};
sa.sa_handler = on_int;
sa.sa_flags = SA_RESTART;
sigemptyset(&sa.sa_mask);
sigaddset(&sa.sa_mask, SIGINT);  /* handler 期间屏蔽 SIGINT */
sigaction(SIGINT, &sa, NULL);
```

分清僵尸与孤儿：子进程退出未回收是僵尸，靠 `waitpid` 收；父进程先退子进程被 init 收养是孤儿，会继续运行。多线程程序里信号送到哪条线程、锁状态如何共享，要结合线程模型单独分析，不在 fork 模型上类推。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 进程列表出现大量僵尸子进程 | 父进程没 waitpid 回收 | 查 waitpid 循环与 WNOHANG，回收退出状态 |
| handler 里调 printf 后偶发崩溃 | printf 不可重入，被信号打断破坏缓冲 | 把输出移出 handler，主循环用 write/printf |
| 标志在主循环里读不到最新值 | 变量未 volatile，被优化进寄存器 | 改用 volatile sig_atomic_t |
| read/accept 偶发返回 -1 | 被信号打断置 EINTR | 判断 errno == EINTR 后重试 |
| 信号处理被同一信号再次打断 | 执行期间未屏蔽自身信号 | 用 sa_mask 屏蔽当前信号 |
| fork 后子进程解锁报错 | 锁状态被复制，父进程持锁进入子进程 | 子进程尽快 exec，不在复制的锁上操作 |
| 子进程父进程都退出后仍在跑 | 子进程成孤儿被 init 收养 | 属正常收养；需退出要在父进程显式通知并回收 |

## 四、五个坑

1. **在 handler 里调 printf、malloc 等不可重入函数**
   现象：偶发崩溃、堆损坏或输出错乱。
   原因：这些函数依赖全局状态，被信号中途打断再入会破坏状态。
   怎么避免：handler 只置标志，输出与分配留在主循环，必要时用 write。

2. **标志用普通全局变量**
   现象：编译器优化后主循环读不到置位，或读写被打断成半截。
   原因：缺 volatile 与原子类型保障。
   怎么避免：跨 handler 与主循环的标志用 volatile sig_atomic_t。

3. **fork 后在子进程继续跑带锁的逻辑**
   现象：解锁断言失败或互斥状态错乱。
   原因：锁状态随地址空间复制，父进程持有的锁在子进程仍被占用。
   怎么避免：fork 后子进程尽快 exec，不操作复制来的锁与堆。

4. **不回收子进程造成僵尸堆积**
   现象：子进程退出后 PCB 残留，名额被占。
   原因：父进程没 waitpid。
   怎么避免：循环 waitpid WNOHANG 回收，记录退出状态。

5. **把 EINTR 当致命错误直接退出**
   现象：阻塞调用偶发失败退出，与信号时序相关。
   原因：被信号打断返回 EINTR 未重试。
   怎么避免：判断 errno == EINTR 后重试，其余错误再按错误处理。

## 五、检查清单

```text
[ ] 说得出 fork 后父子继承的 fd 表与被复制的锁状态
[ ] 会用 waitpid/WNOHANG 回收子进程，分清僵尸与孤儿
[ ] 知道哪些函数 async-signal-safe，handler 里不调 printf/malloc
[ ] 跨上下文标志用 volatile sig_atomic_t
[ ] 会用 sigaction 注册 handler，理解 sa_mask 与 SA_RESTART
[ ] 系统调用遇 EINTR 能正确重试而不是退出
[ ] 理解信号是异步中断，handler 执行完回到断点
[ ] fork 后子进程优先 exec，不在复制状态上继续业务
[ ] 能用"handler 置标志、主循环轮询"的模式写信号处理
[ ] 在练习目录保留信号示例与 waitpid、EINTR 重试片段
```
