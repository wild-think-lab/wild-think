---
title: 系统调用与文件 IO：C 与内核的边界
module: 进阶篇
summary: 文件描述符是什么、缓冲为什么会丢数据、read 返回 0 意味着什么，讲清这套语义再写一个能上线的日志写入器。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「c」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**C 标准库的 `fopen/fread` 是"用户态缓冲层"，`open/read/write` 是"系统调用"。两者不是同一层东西。**

```
你的程序 → stdio 缓冲（4KB/8KB）→ write() 系统调用 → 内核页缓存 → 磁盘
```

这解释了"数据没落盘"和"日志丢最后几行"：`printf` 的数据可能还在 stdio 缓冲里，进程被 `kill -9` 就永远丢了；`fflush` 把 stdio 缓冲推给内核，`fsync` 才保证落盘。这一章讲系统调用返回值、短读写循环、缓冲分层与调用序列观测；内存指针对照在内存那一章，编译链接在编译那一章，这里不展开。

### 文件描述符（fd）是什么

```
fd 是进程内一张表的下标，指向内核的"打开文件描述"
0/1/2 = stdin/stdout/stderr，进程启动时就有
同一文件可被打开多次 → 多个 fd、多个偏移
fork 后子进程共享偏移（指向同一个打开文件描述）
```

判据：`open` 返回 `-1` 而不是抛异常；`errno` 才是错误原因（`EACCES`、`ENOENT`、`EMFILE`）。

### 系统调用的返回值语义

| 调用 | 返回 | 必须注意 |
| --- | --- | --- |
| `read(fd, buf, n)` | 实际读到字节数；0 表示 EOF；-1 表示错误 | 可能短读，循环读满 |
| `write(fd, buf, n)` | 实际写入字节数 | 也可能短写，循环写完 |
| `open(path, flags, mode)` | fd 或 -1 | `O_CREAT` 必须配 `mode` |
| `close(fd)` | 0/-1 | 关闭后 fd 可能被复用，别再用 |
| `fsync(fd)` | 0/-1 | 只保证这个文件的数据落盘 |

短读短写是新手最容易忽略的语义：管道、socket、大文件都可能只处理一部分，一次调用返回的字节数小于请求数是正常情况，必须循环到处理完。

### 用户态缓冲与 fsync 时机

```
应用缓冲：你自己写的 buf
stdio 缓冲：FILE* 内部缓冲
内核页缓存：write 返回即进缓存，不代表落盘
```

```
fflush(fp)  → 把 stdio 缓冲推到内核
fsync(fd)   → 要求内核把该文件数据写盘
O_DIRECT    → 绕过页缓存，数据库自己管缓存时才用
```

判据：普通日志靠批量写入与操作系统回写即可；关键事务记录、计费日志才需要每条或每组 `fsync`，频繁 fsync 会拖慢写入吞吐。

### 阻塞、非阻塞与 EINTR

```
阻塞 fd：read 没数据就睡，直到有数据
非阻塞 fd（O_NONBLOCK）：没数据立刻返回 -1/EAGAIN
EINTR：被信号打断，必须重试，不是错误
```

正确写法：

```c
ssize_t n;
do { n = read(fd, buf, len); } while (n < 0 && errno == EINTR);
```

### 用 strace 看真实调用序列

`strace` 跟踪进程发出的系统调用与返回值，能看清一次写入到底走了哪些调用、哪一步返回 -1。

```
strace -f -e trace=open,read,write,close,fsync ./logwriter
# 预期：按顺序打印 open(...)、write(...) 返回字节数、close(...)；报错行带 errno 名称
```

判据：程序行为和预期不符时，先看 strace 里调用是否发出、返回值是多少，而不是先猜业务逻辑。

一套合格的系统调用 IO 写法与一套不合格的，差别在返回值都检查、短读写循环、缓冲分层清楚：

- 合格：每个调用查 -1 与 errno，read/write 循环处理短读写，EINTR 重试，关键日志按时机 fsync，strace 能核对调用序列。
- 不合格：只写一次 write 就当写完，忽略 errno，以为 write 成功就落盘，close 后继续用 fd，不处理 EINTR。

**底线：open/read/write/close 都查返回值与 errno；短读短写必须循环；EINTR 重试；分清 stdio 缓冲、页缓存与 fsync；关键记录按时机落盘；strace 核对真实调用。**

## 二、动手：写一个不丢数据的日志写入器

1. 写带短写循环与错误处理的写入器：

```c
// logwriter.c
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <time.h>

static int write_all(int fd, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        off += (size_t)n;
    }
    return 0;
}

int main(void) {
    int fd = open("/var/log/demo.log", O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) { perror("open"); return 1; }

    char line[256];
    time_t now = time(NULL);
    struct tm tm; localtime_r(&now, &tm);
    int n = snprintf(line, sizeof line,
        "%04d-%02d-%02d %02d:%02d:%02d hello\n",
        tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday,
        tm.tm_hour, tm.tm_min, tm.tm_sec);
    if (n < 0 || (size_t)n >= sizeof line) { close(fd); return 1; }

    if (write_all(fd, line, (size_t)n) < 0) perror("write");
    if (fsync(fd) < 0) perror("fsync");
    close(fd);
    return 0;
}
```

2. 编译运行并查看结果：

```bash
gcc -Wall -Wextra -o logwriter logwriter.c
sudo ./logwriter && cat /var/log/demo.log
# 预期：文件里出现带时间戳的一行日志
```

3. 用 strace 跟踪调用序列：

```bash
strace -f -e trace=open,read,write,close,fsync sudo ./logwriter
# 预期：依次看到 open 拿到 fd、write 返回写入字节数、fsync、close
```

观察点：去掉 `fsync` 再用 `kill -9` 打断进程，重启后日志可能缺失——这就是"写成功 ≠ 落盘"。write 返回正值只代表数据进了内核页缓存。

**演练要求**：open 检查 -1 与 errno；write_all 循环处理短写；EINTR 重试；关键记录调 fsync；每个 open 对应 close；能用 strace 核对调用序列与返回值。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志最后几行丢失 | stdio 缓冲未 flush 或未 fsync | setvbuf、fflush、fsync 调用位置 |
| `open` 返回 -1，errno=24 | 打开文件过多（EMFILE） | ulimit -n、fd 泄漏（lsof -p） |
| 读到一半就停 | 短读没循环 | 是否 while 读满缓冲区 |
| 写入偶发失败 errno=4 | 被信号打断（EINTR） | 重试逻辑是否覆盖 EINTR |
| 文件"写成功"但断电后为空 | 只写了页缓存 | 是否需要 fsync 或 O_SYNC |
| CPU 卡在 read | 阻塞读空管道或对端不写 | strace -p、/proc/<pid>/fd |
| strace 里 write 返回 -1/EAGAIN | 非阻塞 fd 暂无空间 | 是否缺重试或等待可读可写 |
| close 后写进别的文件 | fd 号被新打开文件复用 | 关闭后是否还持有旧 fd |

## 四、五个坑

1. **只写一次 write 就当写完**
   现象：大包或管道上只处理了一部分数据。
   原因：忽略短写语义，一次调用返回字节数可能小于请求数。
   怎么避免：用 write_all 循环到全部写完，按返回值推进偏移。

2. **`printf` 当日志**
   现象：没有时间戳、没有级别，还被缓冲。
   原因：stdio 输出受缓冲影响，进程被 kill -9 时数据留在缓冲。
   怎么避免：日志走显式写入器，带时间戳级别，关键记录按时机 flush/fsync。

3. **close 后继续用 fd**
   现象：fd 号被新打开文件复用，写进别人的文件。
   原因：关闭后 fd 进入可复用池，旧句柄失效。
   怎么避免：关闭后不再引用该 fd，错误路径上同样 close。

4. **忘记处理 EINTR**
   现象：信号一多就随机失败。
   原因：被信号打断的调用返回 -1/EINTR，被当成真错误。
   怎么避免：read/write 循环里先判断 EINTR 重试，其它 errno 才返回失败。

5. **以为 write 成功就安全**
   现象：掉电后关键数据丢失。
   原因：write 只保证进页缓存，未要求落盘。
   怎么避免：关键事务记录调用 fsync；评估吞吐代价，普通批量日志不必每条 fsync。

## 五、检查清单

```
[ ] 所有 read/write 都是循环处理短读写
[ ] 每个 open 检查 -1 并读 errno 分支
[ ] errno 分支覆盖 EINTR / EAGAIN / EMFILE
[ ] EINTR 走重试，不当作失败退出
[ ] 关键日志按时机 fsync，知道它只保证单个文件
[ ] 每个 open 都有对应 close，含错误路径
[ ] 用 lsof / /proc/<pid>/fd 定期查 fd 泄漏
[ ] 会用 strace 跟踪 open/read/write/close/fsync 序列
[ ] 分清 stdio 缓冲、页缓存与落盘三层
[ ] 大文件 IO 评估是否需要 mmap / O_DIRECT
```
