---
title: 调试与内存检测：gdb、Sanitizer 与 core dump（手把手）
module: 工程篇
summary: 从"线上崩了只留一句 Segmentation fault"讲起，先讲清调试符号、栈回溯、core dump 三件基础设施，再动手用 gdb 断点/单步/看变量/改值、用 bt 定位崩溃行、开 core dump 现场还原、用 ASan/UBSan/Valgrind 三件套分别抓越界、UB 与泄漏，最后写一个能复现的最小崩溃用例并定位到根因。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7/8+/Rocky 用 `yum`/`dnf install gdb`，Ubuntu/Debian 用 `apt install gdb`；Valgrind 是 `yum/dnf install valgrind` / `apt install valgrind`；`-fsanitize=address` 需要 gcc 4.8+（CentOS 7 的 4.8.5 支持 ASan，但 UBSan 部分检查较弱）。**core dump 的路径由 `kernel.core_pattern` 决定**，容器里常被设为 `|/bin/false`（禁写），本章给出改法。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 用途 |
| --- | --- |
| gcc（`-g`） | 调试符号 |
| gdb | 交互调试 |
| valgrind | 内存检查（可选） |
| `ulimit -c` | 允许 core |

```bash
gcc --version | head -1
gdb --version | head -1
valgrind --version 2>/dev/null || echo "无 valgrind（可后装）"
ulimit -c
mkdir -p ~/c-lab/dbg && cd ~/c-lab/dbg
# 预期：版本；ulimit -c 通常为 0（需改）
```

## 一、先弄懂：三类信息决定能不能查

### 调试三件套

| 信息 | 由谁提供 | 缺了会怎样 |
| --- | --- | --- |
| 调试符号（行号/变量名） | `gcc -g` | gdb 只显示地址 |
| 栈回溯 | 符号 + 帧指针/CFI | 看不到调用链 |
| core 文件 | `ulimit -c` + `core_pattern` | 现场丢失，只能猜 |

### 三种工具的分工

| 工具 | 抓什么 | 代价 |
| --- | --- | --- |
| gdb + core | 崩溃现场（寄存器、栈、变量） | 需复现或留 core |
| ASan/UBSan | 越界、UAF、UB（运行期插桩） | 需重编译，2–3 倍慢 |
| Valgrind | 泄漏、非法读写 | 不需重编译，20 倍慢 |

**开发用 ASan，线上排查用 core + gdb，历史代码审计用 Valgrind**。

### 优化级别与调试的冲突

| 编译选项 | 能否准确单步 | 变量可见 |
| --- | --- | --- |
| `-O0 -g` | 能 | 能 |
| `-O2 -g` | 常跳行 | 变量可能被优化掉 |

**排查期一律 `-O0 -g` 复现**，再回 `-O2` 验证。

## 二、动手 A：gdb 基础六板斧

### 第 1 步：造一个会在深处崩的程序

```bash
cat > crash.c <<'EOF'
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    int id;
    char name[16];
} Item;

static int parse_count(const char* s) {
    return atoi(s);
}

static Item* build(int n) {
    Item* arr = malloc((size_t)n * sizeof(Item));
    for (int i = 0; i <= n; i++) {          // 注意 <=：越界一格
        arr[i].id = i;
        snprintf(arr[i].name, sizeof(arr[i].name), "item-%d", i);
    }
    return arr;
}

int main(int argc, char** argv) {
    int n = (argc > 1) ? parse_count(argv[1]) : 3;
    printf("n=%d\n", n);
    Item* items = build(n);
    printf("first=%s last=%s\n", items[0].name, items[n].name);
    free(items);
    return 0;
}
EOF

gcc -std=c11 -g -O0 -fsanitize=address crash.c -o crash_asan
./crash_asan 3 2>&1 | head -10
# 预期：AddressSanitizer: heap-buffer-overflow，指向 build 里 arr[i].id 那行
```

### 第 2 步：用 gdb 走一遍

```bash
gcc -std=c11 -g -O0 crash.c -o crash
gdb -q ./crash <<'EOF'
break build
run 3
info args
next
next
print n
print arr
print arr[3]
finish
bt
quit
EOF
# 预期：停在 build(n=3)；arr 有 3 个元素（0..2）；arr[3] 已越界；bt 显示 main → build
```

### 第 3 步：六板斧速查

| 命令 | 作用 |
| --- | --- |
| `gdb ./prog` | 载入程序 |
| `break file:line` / `break func` | 断点 |
| `run [args]` | 启动 |
| `next` / `step` | 单步（跳过/进入函数） |
| `print expr` / `p *ptr@3` | 看值/看数组前三项 |
| `bt` / `frame N` | 栈回溯/切帧 |
| `info locals` / `info args` | 局部变量/参数 |
| `watch var` | 变量被改时断 |
| `set var x=1` | 运行期改值 |

```bash
gdb -q ./crash <<'EOF'
break main
run 2
next
next
set var n = 0
print n
continue
quit
EOF
# 预期：把 n 改成 0 后程序正常跑完（证明问题就是越界）
```

## 三、动手 B：core dump 现场还原

### 第 1 步：打开 core

```bash
ulimit -c unlimited
cat /proc/sys/kernel/core_pattern
sudo sysctl -w kernel.core_pattern=/tmp/core.%e.%p.%t
cat /proc/sys/kernel/core_pattern
# 预期：core_pattern 变成 /tmp/core.%e.%p.%t
```

| 占位符 | 含义 |
| --- | --- |
| `%e` | 可执行名 |
| `%p` | pid |
| `%t` | 时间戳 |
| `%h` | 主机名 |

**容器里 `core_pattern` 常为 `|/bin/false`**：这时无法生成 core，需要 `--privileged` 或改宿主设置。

### 第 2 步：制造一次真实崩溃并分析

```bash
cat > segv.c <<'EOF'
#include <stdio.h>

static void deep(int depth, int* p) {
    if (depth == 3) {
        *p = 42;            // p 为 NULL → 段错误
        return;
    }
    deep(depth + 1, p);
}

int main(void) {
    printf("准备崩\n");
    fflush(stdout);
    deep(0, NULL);
    return 0;
}
EOF

gcc -std=c11 -g -O0 segv.c -o segv
./segv; echo "退出码=$?"
ls /tmp/core.* 2>/dev/null | tail -2
# 预期：Segmentation fault、退出码 139；/tmp 下出现 core.segv.<pid>.<ts>
```

```bash
CORE=$(ls -t /tmp/core.segv.* 2>/dev/null | head -1)
echo "core=$CORE"
gdb -q ./segv "$CORE" <<'EOF'
bt
frame 3
info args
info locals
print p
quit
EOF
# 预期：bt 显示 deep(3) → deep(2) → deep(1) → deep(0) → main；p = 0x0
```

### 第 3 步：没有 core 时的替代

| 手段 | 命令 | 说明 |
| --- | --- | --- |
| 实时挂载 | `gdb -p <pid>` | 进程还在时 |
| 信号触发 | `gcore <pid>` | 主动 dump |
| 内核日志 | `dmesg \| tail` | 看 `segfault at` 地址 |
| `catchsegv` | 部分系统 | 老工具 |

```bash
dmesg 2>/dev/null | tail -3 || echo "无权限看 dmesg（需 root 或 sudo）"
# 预期：能看到 segfault at 0 ip ... sp ... error 6 in segv
```

## 四、动手 C：三件套各抓一类问题

### 第 1 步：ASan 抓越界 + UAF

```bash
cat > asan_demo.c <<'EOF'
#include <stdio.h>
#include <stdlib.h>

int main(void) {
    int* a = malloc(3 * sizeof(int));
    a[3] = 7;                         // 越界写
    printf("a[3]=%d\n", a[3]);
    free(a);
    printf("free 后读: %d\n", a[2]);   // UAF
    return 0;
}
EOF

gcc -std=c11 -g -O1 -fsanitize=address asan_demo.c -o asan_demo
./asan_demo 2>&1 | head -14
# 预期：先报 heap-buffer-overflow（含分配栈与写栈），修掉后再报 heap-use-after-free
```

### 第 2 步：UBSan 抓未定义行为

```bash
cat > ub_demo.c <<'EOF'
#include <stdio.h>

int main(void) {
    int x = 2147483647;
    x = x + 1;                        // 有符号溢出：UB
    printf("x=%d\n", x);

    int a[2] = {1, 2};
    int i = 5;
    printf("a[%d]=%d\n", i, a[i]);    // 越界读
    return 0;
}
EOF

gcc -std=c11 -g -O0 -fsanitize=undefined,address ub_demo.c -o ub_demo
./ub_demo 2>&1 | head -12
# 预期：runtime error: signed integer overflow；随后 stack-buffer-overflow
```

### 第 3 步：Valgrind 抓泄漏（不用重编译）

```bash
cat > leak_demo.c <<'EOF'
#include <stdlib.h>
#include <string.h>

int main(void) {
    char* p = malloc(64);
    strcpy(p, "水冰月");
    char* q = malloc(32);              // 未释放
    (void)q;
    free(p);
    return 0;
}
EOF

gcc -std=c11 -g -O0 leak_demo.c -o leak_demo
valgrind --leak-check=full --show-leak-kinds=all ./leak_demo 2>&1 | grep -E "definitely lost|indirectly lost|ERROR SUMMARY|by 0x" | head -6
# 预期：definitely lost: 32 bytes；ERROR SUMMARY: 1 errors
```

| 工具 | 典型输出 | 处置 |
| --- | --- | --- |
| ASan | `heap-buffer-overflow` | 看分配栈的 size |
| ASan | `heap-use-after-free` | 查释放点 |
| UBSan | `signed integer overflow` | 换无符号或用更大类型 |
| Valgrind | `definitely lost` | 补 `free` |
| Valgrind | `Invalid read of size 4` | 查下标/生命周期 |

### 第 4 步：把"最小可复现"写成脚本

```bash
cat > repro.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
SRC="${1:-crash.c}"
gcc -std=c11 -g -O0 -Wall -Wextra "$SRC" -o /tmp/repro_plain || exit 1
gcc -std=c11 -g -O1 -fsanitize=address,undefined "$SRC" -o /tmp/repro_asan || exit 1
echo "== plain =="
/tmp/repro_plain 3; echo "exit=$?"
echo "== asan =="
/tmp/repro_asan 3 2>&1 | head -8
EOF
chmod +x repro.sh
./repro.sh crash.c
# 预期：plain 可能崩；asan 明确报 heap-buffer-overflow
```

**排障标准动作**：先缩小到最小输入 → 用 ASan 复现 → 读分配栈与写栈 → 改 → 再跑一遍确认干净。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| gdb 只显示地址无行号 | 没 `-g` 或 strip 过 | 重编 `-O0 -g` |
| `No symbol table` | 二进制被 strip | `file`/`readelf -S` |
| 不生成 core | `ulimit -c 0` 或 pattern 为 false | `ulimit -c`、`core_pattern` |
| `-O2` 下变量显示 optimized out | 被优化 | 改 `-O0` 复现 |
| ASan 报错但定位到库 | 越界写发生在别处 | 看"allocated by"栈 |
| Valgrind 极慢 | 正常（20 倍） | 缩小输入 |
| `SIGBUS` 而非 SEGV | 非对齐访问/文件被截断 | 查 `mmap` 与 `pack` |

## 六、五个坑

1. **生产二进制 strip 掉符号**
   现象：core 拿回来也看不懂。
   怎么避免：留一份带符号的二进制（同 build id）。

2. **只在 `-O2` 下调**
   现象：单步乱跳、变量看不到。
   怎么避免：`-O0 -g` 复现。

3. **`ulimit -c 0` 还指望有 core**
   现象：崩溃后什么都没有。
   怎么避免：部署脚本里显式打开。

4. **ASan 与 Valgrind 一起用**
   现象：互相冲突、结果错乱。
   怎么避免：分开跑。

5. **以为"没崩就是没问题"**
   现象：越界静默改坏别的变量。
   怎么避免：CI 里常态跑 ASan/UBSan。

## 七、本章要点与练习

**要点**

- 调试三件套：`-g` 符号、栈回溯、core；
- gdb 六板斧：break/run/next/print/bt/info；
- 有 core 就能还原现场，无 core 靠 `dmesg` 与 `gcore`；
- ASan 抓越界/UAF，UBSan 抓 UB，Valgrind 抓泄漏；
- 排查统一 `-O0 -g`，上线保留带符号二进制。

**练习**

1. 用 gdb 在 `build` 下断点，`p arr[3]` 证明越界。
2. 打开 core dump，崩一次后用 `gdb ./segv core` 打出 `bt`。
3. 用 ASan 跑 `asan_demo`，分别抄下 overflow 与 UAF 的首行报告。
4. 用 UBSan 抓有符号溢出，改成 `int64_t` 后确认消失。
5. 用 `repro.sh` 跑一个你手上的崩溃，缩到最小可复现。
