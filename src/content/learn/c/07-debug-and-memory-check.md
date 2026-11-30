---
title: 调试与内存检测：gdb、Sanitizer 与 core dump
module: 进阶篇
summary: 符号与栈回溯原理、优化对调试的影响、core 生成条件，以及 ASan/UBSan/valgrind 各自的能力边界。
minutes: 55
---

## 一、先弄懂它是什么

**调试工具分两层：一层让你"看见"运行中的程序（符号、断点、栈回溯），一层让错误在发生现场就被拦住（Sanitizer、valgrind）。** 两者互补：前者定位流程与状态，后者把内存与未定义行为的边界错误直接报出来。

### 符号、帧指针与 backtrace 原理

二进制默认只有机器码，函数名、变量名、行号、类型这些信息存在符号表和调试信息里。`gdb` 回溯调用栈，靠的是栈帧链：每个栈帧保存返回地址与上一帧的帧指针，逐层往上拼出调用链；优化环境下帧指针可能被省略，调试器就改依 DWARF 里的调用帧信息（CFI）展开。

```
栈（高地址 → 低地址）
┌──────────────┐
│ main 帧      │ 返回地址、上一帧指针
├──────────────┤
│ func_b 帧    │ 返回地址、上一帧指针
├──────────────┤
│ func_a 帧    │ 返回地址、上一帧指针  ← 出错现场
└──────────────┘
```

`backtrace`（`bt`）打印的就是这条链；哪一帧是出错点、哪一帧是调用入口，看帧里的函数与行号。

### -g 与 -O2 对调试信息的影响

`-g` 把调试信息写进二进制；优化等级则决定机器码长什么样，两者要一起看：

| 编译选项 | 代码形态 | 调试体验 |
| --- | --- | --- |
| `-O0 -g` | 接近源码，变量在栈上 | 局部变量可读，栈帧完整，适合定位 |
| `-Og -g` | 轻度优化，保留可调试性 | 日常调试常用，少量变量被折叠 |
| `-O2 -g` | 内联、变量进寄存器、帧指针省略 | 局部变量可能读不到、行号跳变，回溯失真 |
| `-O2`（无 `-g`） | 纯机器码 | 只有地址，符号信息缺失 |

**判据**：线上崩溃对不到源码行号，先确认发布包是否带调试信息、是否开了过高优化；复现问题时用 `-O0 -g` 或 `-Og -g` 重新构建一份调试版，不要直接在高优化发行版上猜变量值。

### core dump 的生成条件

core dump 是进程崩溃时内存与寄存器的快照，事后可用 gdb 打开复盘。它不是默认就一定生成，要同时满足几个条件：

```
① 资源限额允许：ulimit -c unlimited（当前 shell 的 core 文件大小上限）
② 内核配置允许：/proc/sys/kernel/core_pattern 决定快照写到哪、怎么命名
③ 崩溃信号触发：段错误、总线错误等默认终止进程的信号
④ 目录可写、权限满足；容器/受限环境常被关掉
```

**边界**：core_pattern 可能配置成管道交给外部程序处理，这时磁盘上不一定有文件；不同发行版默认策略不同，排查时以当前系统实际配置为准。`gdb ./程序 core` 即可载入快照做事后回溯。

### ASan 的 redzone 与 quarantine

地址 sanitizer（ASan）在每次堆分配周围铺一块被"毒化"的红区（redzone），越界读写红区时立刻拦截；释放的块先进入隔离区（quarantine）延迟回收，挂着的悬垂指针一旦访问到这块被隔离的内存，也会被抓到。

```
分配块:  [  用户数据  ][ redzone ][ redzone ]
释放后:  块进入 quarantine，标记不可再访问 → UAF 访问即报错
```

| 检测能力 | ASan | UBSan | valgrind |
| --- | --- | --- | --- |
| 堆越界读写 | 能 | 不能 | 能 |
| 释放后使用（UAF） | 能 | 不能 | 能 |
| 栈/全局越界 | 能（部分） | 不能 | 栈有限 |
| 未初始化读 | 不负责（MSan 管） | 不能 | 能 |
| 整数溢出、越界下标等 UB | 不能 | 能 | 不能 |
| 数据竞争 | 不负责（TSan 管） | 不能 | 不能 |
| 运行代价 | 中等，需编译接入 | 小 | 很高，二进制插桩 |

**判据**：ASan 是编译期插桩，跑的是带 sanitizer 的构建；valgrind 不需要重编译但速度慢、覆盖范围有限。三者抓到的问题互不替代：内存错误找 ASan/valgrind，未定义行为找 UBSan，竞争找 TSan，未初始化找 MSan。

## 二、动手：造一次越界写和一次 UAF，分别用 gdb 与 ASan 定位

下面程序故意制造两处问题：堆缓冲区越界写，以及释放后再写悬垂指针。

```c
// memcheck.c
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void leaky_write(void) {
    char *buf = (char *)malloc(16);
    if (buf == NULL) { perror("malloc"); return; }
    strcpy(buf, "0123456789abcdef");   // 写满 16，未越界
    buf[16] = '\0';                    // 越界写第 17 字节（heap-buffer-overflow）
    free(buf);

    buf[0] = 'x';                      // 释放后使用（use-after-free）
    free(buf);                         // 二次释放
}

int main(void) {
    leaky_write();
    printf("done\n");
    return 0;
}
```

先用普通调试版构建，用 gdb 在函数内下断点、看回溯：

```bash
gcc -g -O0 -o memcheck memcheck.c
gdb ./memcheck
# gdb 内：break leaky_write → run → next → backtrace → 查看出错帧
```

再用 ASan 构建，让 sanitizer 在出错现场直接报出越界位置：

```bash
gcc -g -O1 -fsanitize=address -fno-omit-frame-pointer -o memcheck_asan memcheck.c
./memcheck_asan
```

**观察点**：gdb 下用 `backtrace` 看出错停在哪一帧、对应哪一行；ASan 报告里盯 `heap-buffer-overflow` 与 `use-after-free` 的分配栈、释放栈和访问栈，三处栈会分别指出谁申请、谁释放、谁又访问。

core dump 路径（在允许生成 core 的环境里）：

```bash
ulimit -c unlimited
./memcheck              # 崩溃后按 core_pattern 生成快照
gdb ./memcheck core     # 载入快照事后回溯
```

**观察点**：若崩溃目录下没有 core 文件，先查 `ulimit -c` 是否为 0、`core_pattern` 是否被改成管道或关闭。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| gdb 里局部变量显示优化掉或读不到 | `-O2` 把变量折叠进寄存器、省略帧指针 | 用 `-O0 -g` / `-Og -g` 重建调试版 |
| 崩溃对不上源码行号 | 发布包缺调试信息，或行号被优化重排 | 二进制是否带 `-g`，源码与构建是否同版本 |
| 崩溃后磁盘上找不到 core | ulimit -c 为 0，或 core_pattern 指向管道/关闭 | `ulimit -c`、`/proc/sys/kernel/core_pattern` |
| ASan 报 heap-buffer-overflow | 堆块旁红区被越界写入 | 报告里的分配栈与越界访问栈 |
| ASan 报 use-after-free | 悬垂指针写到已进 quarantine 的块 | 释放栈与再次访问栈，找指针复制/缓存 |
| 整数溢出没被 ASan 报 | ASan 不负责 UB，需 UBSan | 换 `-fsanitize=undefined` 构建 |
| valgrind 跑得极慢 | 二进制插桩逐条跟踪 | 先用 ASan 跑日常回归，valgrind 只做定点排查 |

## 四、五个坑

1. **在 `-O2` 发行版上直接猜变量值**：变量可能已进寄存器，读到的是陈旧值；定位问题先建调试版。
2. **以为崩溃一定留下 core**：限额、内核配置、容器权限任一不满足就没有快照；提前确认生成条件。
3. **把 ASan 当全量检测**：未初始化读、数据竞争、整数溢出不在它职责内，需要对应 sanitizer。
4. **只看报错的那一行**：UAF 的根因常在释放栈或指针被缓存的地方；分配、释放、访问三处栈要一起对。
5. **线上全程开 valgrind**：插桩代价很高，只在复现阶段定点跑；日常回归用编译接入的 sanitizer。

## 五、检查清单

```text
[ ] 调试构建带 -g，复现问题优先用 -O0 或 -Og
[ ] 发布与调试两套构建分开，不依赖发行版二进制回溯局部变量
[ ] 排查 core 前确认 ulimit -c 与 core_pattern 配置
[ ] 内存越界/UAF 用 ASan 复现，并记录分配、释放、访问三处栈
[ ] 整数溢出等未定义行为接入 UBSan，未初始化读另由 MSan 覆盖
[ ] valgrind 仅用于定点慢查，不阻塞日常回归
[ ] 清理测试代码里的二次 free 与悬垂指针写操作
```
