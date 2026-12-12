---
title: 系统调用与文件 IO：C 与内核的边界（手把手）
module: 基础篇
summary: 从"printf 为什么比 write 快"讲起，先讲清用户态/内核态切换与缓冲区的代价，再动手用 open/read/write/lseek 完成一次完整文件读写、对比 stdio 与裸 syscall 的 syscall 次数、做一次大文件拷贝的两种实现、用 strace 观察每次系统调用，最后讲 EINTR/EAGAIN 与短读短写的正确重试。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7/8+/Rocky 用 `yum`/`dnf groupinstall "Development Tools"` 并 `install strace`，Ubuntu/Debian 用 `apt install build-essential strace`；**`strace` 在容器里可能因 seccomp 受限**，本机跑最稳。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 用途 |
| --- | --- |
| gcc | 编译 |
| strace | 看系统调用 |
| `dd` | 造测试数据 |
| 磁盘 | 500MB 空闲（造测试数据用，可调小） |

```bash
gcc --version | head -1
strace -V | head -1
mkdir -p ~/c-lab/io && cd ~/c-lab/io
# 预期：gcc 与 strace 版本；目录建好
```

## 一、先弄懂：一次 `write` 到底发生了什么

### 用户态与内核态的切换

```
你的代码 → 调 write() → 陷入内核（软中断/系统调用指令）→ 内核写页缓存 → 返回用户态
```

| 层 | 谁提供 | 特点 |
| --- | --- | --- |
| 系统调用 | 内核 | 无缓冲，单位是字节，次数多就慢 |
| stdio（`fread`/`printf`） | glibc | 有用户态缓冲，攒够 4KB/8KB 再 `write` 一次 |

**为什么 `printf` 快**：它在用户态攒数据，一次系统调用写一大块；直接 `write` 每字节一次就是灾难。

### 五个核心系统调用

| 调用 | 作用 | 关键参数 |
| --- | --- | --- |
| `open` | 打开文件拿 fd | `O_RDONLY`/`O_CREAT`/`O_TRUNC`/`O_APPEND` |
| `read` | 读 | 返回实际字节数，0 = EOF |
| `write` | 写 | 返回实际写入字节数，可能小于请求 |
| `lseek` | 移动偏移 | `SEEK_SET/CUR/END` |
| `close` | 关 fd | 必须检查返回值（NFS 上会失败） |

### 短读短写与 EINTR

| 情况 | 表现 | 正确做法 |
| --- | --- | --- |
| 短读 | `read` 返回 < 请求 | 循环直到读到 0 |
| 短写 | `write` 返回 < 请求 | 循环写剩余部分 |
| `EINTR` | 被信号打断，返回 -1 | 判断 `errno==EINTR` 后重试 |
| `EAGAIN` | 非阻塞 fd 暂无数据 | 稍后重试（本章不涉及非阻塞） |

## 二、动手 A：用裸系统调用读写文件

### 第 1 步：写一个文件

```bash
cat > w1.c <<'EOF'
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(void) {
    int fd = open("demo.txt", O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        fprintf(stderr, "open 失败: %s\n", strerror(errno));
        return 1;
    }

    const char *msg = "水冰月 20\n水野亚美 21\n";
    size_t total = strlen(msg), off = 0;
    while (off < total) {
        ssize_t n = write(fd, msg + off, total - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            fprintf(stderr, "write 失败: %s\n", strerror(errno));
            close(fd);
            return 1;
        }
        off += (size_t)n;
    }

    if (close(fd) != 0) {
        fprintf(stderr, "close 失败: %s\n", strerror(errno));
        return 1;
    }
    printf("写入 %zu 字节\n", total);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 w1.c -o w1 && ./w1
cat demo.txt
# 预期：写入 18 字节左右；文件两行中文
```

### 第 2 步：读回来并正确处理短读

```bash
cat > r1.c <<'EOF'
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>

int main(void) {
    int fd = open("demo.txt", O_RDONLY);
    if (fd < 0) { perror("open"); return 1; }

    char buf[8];
    size_t total = 0;
    for (;;) {
        ssize_t n = read(fd, buf, sizeof(buf) - 1);
        if (n < 0) {
            if (errno == EINTR) continue;
            perror("read");
            close(fd);
            return 1;
        }
        if (n == 0) break;
        buf[n] = '\0';
        total += (size_t)n;
        printf("[chunk %zd] %s\n", n, buf);
    }
    close(fd);
    printf("总字节 = %zu\n", total);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 r1.c -o r1 && ./r1
# 预期：按 7 字节一块打印多行（可能把中文切半，出现乱码块——正好说明按字节读）
```

**中文被切成半截是正常的**：`read` 只保证字节数，不保证 UTF-8 字符边界。

### 第 3 步：`lseek` 与文件大小

```bash
cat > size.c <<'EOF'
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>

int main(void) {
    int fd = open("demo.txt", O_RDONLY);
    if (fd < 0) { perror("open"); return 1; }

    off_t end = lseek(fd, 0, SEEK_END);
    printf("文件大小 = %lld 字节\n", (long long)end);

    lseek(fd, 0, SEEK_SET);
    char buf[16] = {0};
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    printf("前 %zd 字节: %s\n", n, buf);

    close(fd);
    return 0;
}
EOF
gcc -std=c11 -Wall -Wextra -g -O0 size.c -o size && ./size
# 预期：文件大小与实际一致；打印开头内容
```

## 三、动手 B：stdio 与裸 syscall 的差距

### 第 1 步：造 200MB 测试数据

```bash
dd if=/dev/zero of=big.bin bs=1M count=200 status=none
ls -lh big.bin | awk '{print $5}'
# 预期：200M
```

### 第 2 步：两种拷贝实现

```bash
cat > copy_sys.c <<'EOF'
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 3) { fprintf(stderr, "用法: %s src dst\n", argv[0]); return 2; }
    int in = open(argv[1], O_RDONLY);
    if (in < 0) { perror("open src"); return 1; }
    int out = open(argv[2], O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (out < 0) { perror("open dst"); close(in); return 1; }

    char buf[64 * 1024];
    for (;;) {
        ssize_t n = read(in, buf, sizeof(buf));
        if (n < 0) { perror("read"); return 1; }
        if (n == 0) break;
        ssize_t off = 0;
        while (off < n) {
            ssize_t w = write(out, buf + off, (size_t)(n - off));
            if (w < 0) { perror("write"); return 1; }
            off += w;
        }
    }
    close(in);
    close(out);
    return 0;
}
EOF

cat > copy_stdio.c <<'EOF'
#include <stdio.h>

int main(int argc, char **argv) {
    if (argc != 3) { fprintf(stderr, "用法: %s src dst\n", argv[0]); return 2; }
    FILE *in = fopen(argv[1], "rb");
    if (!in) { perror("fopen src"); return 1; }
    FILE *out = fopen(argv[2], "wb");
    if (!out) { perror("fopen dst"); fclose(in); return 1; }

    char buf[64 * 1024];
    size_t n;
    while ((n = fread(buf, 1, sizeof(buf), in)) > 0) {
        if (fwrite(buf, 1, n, out) != n) { perror("fwrite"); return 1; }
    }
    fclose(in);
    fclose(out);
    return 0;
}
EOF

gcc -std=c11 -O2 copy_sys.c -o copy_sys
gcc -std=c11 -O2 copy_stdio.c -o copy_stdio
echo built
# 预期：built
```

### 第 3 步：比时间与系统调用次数

```bash
time ./copy_sys big.bin out1.bin
time ./copy_stdio big.bin out2.bin
cmp big.bin out1.bin && cmp big.bin out2.bin && echo "内容一致"
# 预期：两者时间接近（都用 64KB 块），内容一致
```

```bash
strace -c -f ./copy_sys big.bin out3.bin 2>&1 | grep -E "read|write" | head -5
strace -c -f ./copy_stdio big.bin out4.bin 2>&1 | grep -E "read|write" | head -5
# 预期：两者 read/write 调用次数相当（约 200M/64K≈3200 次），因为都用了大缓冲
```

**关键结论**：真正决定快慢的是**块大小**，不是 stdio 还是 syscall。把块改成 1 字节再试：

```bash
sed 's/64 \* 1024/1/' copy_sys.c > copy1.c && gcc -std=c11 -O2 copy1.c -o copy1
timeout 60 time ./copy1 big.bin out5.bin; echo "退出码=$?"
# 预期：明显慢很多，或 60 秒超时（1 字节一块 = 2 亿次系统调用）
rm -f out5.bin big.bin out1.bin out2.bin out3.bin out4.bin
```

## 四、动手 C：strace 观察 + 零拷贝与内存映射

### 第 1 步：用 strace 看一次真实写入

```bash
cat > tiny.c <<'EOF'
#include <fcntl.h>
#include <unistd.h>
int main(void) {
    int fd = open("/tmp/tiny.txt", O_WRONLY | O_CREAT | O_TRUNC, 0644);
    write(fd, "abc", 3);
    write(fd, "def", 3);
    close(fd);
    return 0;
}
EOF
gcc -std=c11 -g tiny.c -o tiny
strace -e trace=openat,write,close ./tiny 2>&1 | head -8
# 预期：openat(...)=3；write(3,"abc",3)=3；write(3,"def",3)=3；close(3)=0
```

| strace 行 | 解读 |
| --- | --- |
| `= 3` | 返回 fd 3 |
| `= -1 ENOENT` | 文件不存在 |
| `= -1 EINTR` | 被信号打断，应重试 |
| `<unfinished ...>` | 调用被阻塞，多线程常见 |

### 第 2 步：`mmap` 读文件（不走 read）

```bash
cat > mm.c <<'EOF'
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

int main(void) {
    int fd = open("demo.txt", O_RDONLY);
    if (fd < 0) { perror("open"); return 1; }

    struct stat st;
    if (fstat(fd, &st) != 0) { perror("fstat"); return 1; }

    char *p = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
    if (p == MAP_FAILED) { perror("mmap"); return 1; }

    printf("大小=%lld 首字节=%d\n", (long long)st.st_size, p[0]);
    printf("内容:\n%.*s", (int)st.st_size, p);

    munmap(p, (size_t)st.st_size);
    close(fd);
    return 0;
}
EOF
gcc -std=c11 -Wall -Wextra -g -O0 mm.c -o mm && ./mm
# 预期：打印文件大小与完整内容
```

**`mmap` 的优势**：大文件随机访问不用自己管缓冲；**代价**：文件被改会 `SIGBUS`，不适合边写边读。

### 第 3 步：`O_APPEND` 的原子性

```bash
cat > append.c <<'EOF'
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(void) {
    int fd = open("log.txt", O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) { perror("open"); return 1; }
    for (int i = 0; i < 3; i++) {
        char line[64];
        int n = snprintf(line, sizeof(line), "第 %d 行 from %d\n", i, getpid());
        if (write(fd, line, (size_t)n) != n) { perror("write"); return 1; }
    }
    close(fd);
    return 0;
}
EOF
gcc -std=c11 -Wall -Wextra -g -O0 append.c -o append
./append && ./append && cat log.txt
# 预期：6 行，两次运行内容不交错（多进程写日志要用 O_APPEND）
rm -f log.txt
```

**不用 `O_APPEND` 而手动 `lseek` 再 `write`**：多进程下会互相覆盖。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `open` 返回 -1 `ENOENT` | 路径错/目录不存在 | `strace` |
| `read` 返回 0 但不是空文件 | 已到 EOF | `lseek` 位置 |
| 写文件大小比预期小 | 短写没循环 | 检查 `write` 返回值 |
| 程序偶发失败 `EINTR` | 被信号打断 | 判 `errno` 重试 |
| 拷贝慢到无法接受 | 块太小 | 用 64KB~1MB |
| 多进程日志串行错乱 | 没有 `O_APPEND` | 加 `O_APPEND` |
| `SIGBUS` 崩 | `mmap` 文件被截断 | 改用 `read` |

## 六、五个坑

1. **`write` 不检查返回值**
   现象：磁盘满时静默丢数据。
   怎么避免：循环短写 + 报错。

2. **`close` 不检查**
   现象：NFS 上写入失败被吞。
   怎么避免：`if (close(fd) != 0)` 处理。

3. **`EINTR` 当致命错误**
   现象：有定时器/信号时随机失败。
   怎么避免：`if (errno == EINTR) continue;`。

4. **忘了 `O_TRUNC`**
   现象：新内容比旧内容短，尾部残留旧数据。
   怎么避免：覆盖写一定加 `O_TRUNC`。

5. **用 1 字节缓冲做 IO**
   现象：CPU 全耗在系统调用。
   怎么避免：块 ≥ 4KB，文件拷贝用 64KB 起。

## 七、本章要点与练习

**要点**

- syscall 无缓冲，stdio 有用户态缓冲；性能主要看块大小；
- 五个核心调用：`open/read/write/lseek/close`；
- 短读短写与 `EINTR` 必须循环处理；
- `mmap` 适合只读大文件随机访问；
- 多进程追加日志必须 `O_APPEND`。

**练习**

1. 用 `w1.c` 写一个文件，再用 `r1.c` 按 7 字节读出，解释中文乱码原因。
2. 造 200MB 文件，用 64KB 与 1 字节两种块各拷一次，比较 `time` 与 `strace -c` 次数。
3. 用 `strace -e trace=openat,write,close` 跟一遍 `tiny.c`，抄下 fd 编号。
4. 用 `mmap` 打印 `demo.txt` 全部内容，并说明为什么不能边写边读。
5. 起两个进程同时用 `O_APPEND` 各写 100 行，确认无交错。
