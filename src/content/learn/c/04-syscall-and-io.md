---
title: 系统调用与文件 IO：C 与内核的边界
module: 进阶篇
summary: 文件描述符是什么、缓冲为什么会丢数据、read 返回 0 意味着什么，讲清这套语义再写一个能上线的日志写入器。
minutes: 55
---

## 一、先弄懂它是什么

**C 标准库的 `fopen/fread` 是"用户态缓冲层"，`open/read/write` 是"系统调用"。两者不是同一层东西。**

```
你的程序 → stdio 缓冲（4KB/8KB）→ write() 系统调用 → 内核页缓存 → 磁盘
```

**这解释了"数据没落盘"和"日志丢最后几行"**：

```
printf 的数据可能还在 stdio 缓冲里，进程被 kill -9 就永远丢了
fflush 把 stdio 缓冲推给内核，fsync 才保证落盘
```

### 文件描述符（fd）是什么

```
fd 是进程内的一张表的下标，指向内核的"打开文件描述"
0/1/2 = stdin/stdout/stderr（进程启动时就有）
```

```
同一个文件可以被打开多次 → 多个 fd、多个偏移
fork 后子进程共享偏移（因为指向同一个打开文件描述）
```

**判据**：`open` 返回 `-1` 而不是抛异常；`errno` 才是错误原因（`EACCES`、`ENOENT`、`EMFILE`）。

### 系统调用的关键返回值语义

| 调用 | 返回 | 必须注意 |
| --- | --- | --- |
| `read(fd, buf, n)` | 实际读到字节数；0 表示 EOF；-1 表示错误 | **可能短读**，循环读满 |
| `write(fd, buf, n)` | 实际写入字节数 | **也可能短写**，循环写完 |
| `open(path, flags, mode)` | fd 或 -1 | `O_CREAT` 必须配 `mode` |
| `close(fd)` | 0/-1 | 关闭后 fd 可能被复用，别再用 |
| `fsync(fd)` | 0/-1 | 只保证这个文件的数据落盘 |

**"短读短写"是新手最容易忽略的语义**：管道、socket、大文件都可能只处理一部分。

### 缓冲与一致性：三层要分清

```
应用缓冲（你自己写的 buf）
stdio 缓冲（FILE*）
内核页缓存（page cache，write 返回即"进了缓存"，不代表落盘）
```

```
fflush(fp)  → 推到内核
fsync(fd)   → 要求内核写盘
O_DIRECT    → 绕过页缓存（数据库自己管缓存时才用）
```

### 阻塞、非阻塞与 EINTR

```
阻塞 fd：read 没数据就睡，直到有数据
非阻塞 fd（O_NONBLOCK）：没数据立刻返回 -1/ EAGAIN
EINTR：被信号打断，必须重试（不是错误）
```

**正确写法**：

```c
ssize_t n;
do { n = read(fd, buf, len); } while (n < 0 && errno == EINTR);
```

## 二、动手：写一个不丢数据的日志写入器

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
            if (errno == EINTR) continue;      // 被信号打断，重试
            return -1;
        }
        off += (size_t)n;                       // 处理短写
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
    if (fsync(fd) < 0) perror("fsync");        // 关键日志要求落盘
    close(fd);
    return 0;
}
```

```bash
gcc -Wall -Wextra -o logwriter logwriter.c
sudo ./logwriter && cat /var/log/demo.log
```

**观察点**：把 `fsync` 去掉，再用 `kill -9` 打断进程，重启后日志可能缺失——**这就是"写成功 ≠ 落盘"**。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志最后几行丢失 | stdio 缓冲未 flush / 未 fsync | `setvbuf`、`fflush`、`fsync` |
| `open` 返回 -1，errno=24 | 打开文件过多（EMFILE） | `ulimit -n`、fd 泄漏（`lsof -p`） |
| 读到一半就停 | 短读没循环 | 检查是否 while 读满 |
| 写入偶发失败且 errno=4 | 被信号打断（EINTR） | 重试逻辑 |
| CPU 100% 卡在 read | 阻塞读空管道 / 对端不写 | `strace -p`、`/proc/<pid>/fd` |
| 文件"写成功"但断电后为空 | 只写了页缓存 | 需要 `fsync`（或 `O_SYNC`） |

## 四、五个坑

1. **只写一次 `write` 就当写完**：短写在大包/管道上很常见。
2. **`printf` 当日志**：没有时间戳、没有级别、还被缓冲。
3. **`close` 后继续用 fd**：fd 号会被新打开的文件复用，写进别人的文件。
4. **忘记处理 `EINTR`**：信号一多就随机失败。
5. **以为 `write` 成功就安全**：掉电仍可能丢，关键数据必须 `fsync`。

## 五、检查清单

```
[ ] 所有 read/write 都是循环处理短读写
[ ] errno 分支覆盖 EINTR / EAGAIN / EMFILE
[ ] 关键日志调用 fsync，且知道它只保证单个文件
[ ] 每个 open 都有对应 close（含错误路径）
[ ] 用 lsof / /proc/<pid>/fd 定期查 fd 泄漏
[ ] 大文件 IO 评估是否要 mmap / O_DIRECT
```
