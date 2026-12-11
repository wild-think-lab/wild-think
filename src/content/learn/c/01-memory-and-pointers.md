---
title: C 语言的核心：内存、指针与未定义行为
module: 入门篇
summary: 先把"变量在哪、指针是什么、为什么 free 之后还会崩"讲透，再动手用 gdb 与 valgrind 看见内存的真实样子。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「c」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**C 是一门"你几乎能看见内存"的语言**：没有 GC、没有边界检查、没有隐式装箱。它给你两样东西——地址和类型——其余全靠自己守规矩。这一章讲栈与堆、malloc/free 配对、悬垂与二次释放，以及用工具当场定位；数组退化、字符串边界与结构体对齐在数据形状那一章，这里不展开。

```
变量 = 一块内存 + 一个类型（决定多大、怎么解释里面的位）
指针 = 一个整数（地址）+ 指向类型（决定解引用读多少字节）
```

C 的内存 bug 三类，都不是单纯逻辑错：

```
① 越界：写了不属于你的内存
② 悬垂：指向的内存已释放或已出作用域
③ 类型错配：把 int 当 float 解释（未定义行为）
```

### 内存分区

```
高地址
┌──────────────┐
│   栈 stack    │ 局部变量、调用帧，自动回收，几 MB，向下增长
├──────────────┤
│   ↓ 空闲 ↓    │
├──────────────┤
│   ↑ 堆 heap ↑ │ malloc 申请，手动 free，向上增长
├──────────────┤
│  BSS / Data   │ 未初始化与已初始化全局静态
├──────────────┤
│  Text         │ 机器码，只读
└──────────────┘
低地址
```

这张图解释了所有"为什么"：局部数组太大栈溢出；malloc 的指针出函数还能用是因为在堆上；返回局部变量地址是悬垂指针；字符串常量在只读段改不了。

### 栈与堆的配对责任

```
栈：函数进入分配、退出回收，不需要也不能手动 free
堆：malloc/calloc 申请，必须由明确的所有者 free 一次
```

判据：每个堆分配都要能指出谁负责释放；malloc 与 free 必须一一配对，漏 free 是泄漏，多 free 是二次释放。

### 指针的三种值状态

```
有效指针 → 指向你拥有的内存
NULL     → 明确不指向任何东西，解引用即崩但可判断
野指针   → 未初始化或已释放，值不确定，最危险，可能"还能用"
```

野指针比 NULL 更可怕：NULL 必崩、能定位；野指针有时正常、有时改坏别人数据，故障点离现场很远。

### 悬垂指针与二次释放

```
use-after-free：free 之后继续读/写原指针
double free：同一块堆内存 free 两次
返回栈地址：函数返回后栈帧被复用，内容是垃圾
```

判据：释放后要么把指针置 NULL 并判空，要么重构所有权；不要留一个"看起来还能用"的旧指针。

### 未定义行为（UB）

越界访问、有符号整数溢出、解引用 NULL、free 两次、读未初始化变量、序列点之间多次修改同一变量，都属 UB。UB 的可怕之处：编译器假设 UB 不会发生并据此优化。`-O2` 下能跑、`-O0` 下崩（或反过来）就是 UB 典型表现，别去调优化等级，去修代码。

### 工具链

```
gcc -Wall -Wextra -Werror -fsanitize=address,undefined
valgrind --leak-check=full
gdb（bt / frame / p / x）
```

`-fsanitize=address` 性价比最高：在越界、悬垂、二次释放发生的那一刻报错并给调用栈；valgrind 适合查泄漏与未初始化读取，速度慢但覆盖全。

一套合格的 C 内存理解与一套不合格的，差别在分区清楚、配对有数、工具能定位：

- 合格：栈堆分工明确，malloc 有唯一所有者，释放后置 NULL，调试期开 ASan/UBSan。
- 不合格：返回局部数组地址，free 后继续用，忽略 malloc 返回值，UB 靠换优化等级碰运气。

**底线：堆分配有唯一所有者；free 配对一次；释放后置 NULL 判空；不在栈上放 MB 级数组；调试期开 sanitizer；UB 必须修掉。**

## 二、动手：让内存问题当场暴露

1. 写一段覆盖悬垂读与二次释放的示例：

```c
// demo.c
#include <stdio.h>  /* printf 观察悬垂读 */
#include <stdlib.h>

int *make_array(int n) {
    int *p = malloc(n * sizeof(int));
    return p;          /* 堆内存，函数返回后仍有效 */
}

int main(void) {
    int *a = make_array(4);
    for (int i = 0; i < 4; i++) a[i] = i;
    free(a);
    printf("%d\n", a[0]);   /* 悬垂读 */
    free(a);                /* 二次释放 */
    return 0;
}
```

2. 带地址消毒编译并运行：

```
$ gcc -g -fsanitize=address,undefined -o demo demo.c
$ ./demo
ERROR: AddressSanitizer: heap-use-after-free on address 0x602000000010
    at 0x... in main demo.c:12
freed by thread T0 here:
    at 0x... in main demo.c:11
```

预期：ASan 在悬垂读那一刻报 `heap-use-after-free`，并给出分配与释放调用栈；紧接着二次释放会再报 `double-free`。这就是"free 之后还崩"的直接答案。

3. 用 valgrind 查泄漏与未初始化读取：

```
$ valgrind --leak-check=full ./demo
==12345== Invalid read of size 4
==12345==    at 0x... in main demo.c:12
==12345== 4 bytes in 1 blocks are definitely lost in loss record 1
```

预期：报告无效读与确定泄漏块，给出分配位置；对照每个 malloc 是否有对应 free。

4. 核对栈空间与大数组：

```
$ ulimit -s
8192
```

预期：栈默认约 8MB；函数里放 MB 级局部数组会 SIGSEGV，这类数据应改堆分配。

**演练要求**：栈堆分工说得清；每个 malloc 能指出 free 所有者；释放后置 NULL 判空；ASan 复现悬垂与二次释放；valgrind 查过泄漏；大数组走堆分配。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 段错误，栈顶在主函数外 | 越界或悬垂写 | ASan 报告与 gdb bt |
| 程序偶尔算错、位置飘忽 | 野指针或未初始化 | valgrind 与 -Wall 警告 |
| 只在 -O2 崩 | 未定义行为 | UBSan 定位 UB 点 |
| 退出码 139 / 134 | 内存错误或二次释放 | ASan 与 MALLOC_CHECK_ |
| 内存持续上涨 | malloc 未配对 free | valgrind --leak-check=full |
| 大数组一进函数就崩 | 栈空间不足 | ulimit -s 与是否应堆分配 |
| 释放后内容偶发正常 | 悬垂指针被复用 | 释放后是否置 NULL |
| 解引用 NULL 崩溃 | 未判空直接访问 | 指针来源与判空逻辑 |

## 四、五个坑

1. **返回局部数组地址**
   现象：函数返回后读到的是垃圾值。
   原因：栈帧退出后被复用，地址已悬垂。
   怎么避免：堆分配由调用方释放，或由调用方传入缓冲。

2. **free 后继续使用原指针**
   现象：有时正常、有时改坏相邻数据。
   原因：悬垂指针指向已释放堆块。
   怎么避免：释放后置 NULL，使用前判空，理清所有权。

3. **同一块内存 free 两次**
   现象：堆元数据破坏，崩溃位置飘忽。
   原因：所有权不清，两条路径各 free 一次。
   怎么避免：单一所有者释放，free 后置 NULL，避免重复路径。

4. **忽略 malloc 返回 NULL**
   现象：内存紧张时直接崩在解引用上。
   原因：未检查分配是否成功。
   怎么避免：malloc/calloc 后判空，失败走错误处理。

5. **在栈上放大数组**
   现象：进函数即 SIGSEGV。
   原因：局部数组占栈空间，超过栈上限。
   怎么避免：大缓冲改堆分配，栈上只放小局部变量。

## 五、检查清单

```
[ ] 编译带 -Wall -Wextra，警告当错误看
[ ] 调试期开启 -fsanitize=address,undefined
[ ] 每个 malloc 有唯一所有者并能指出谁 free
[ ] 释放后置 NULL，解引用前判空
[ ] 不返回局部变量或数组地址
[ ] 不在函数里放 MB 级局部数组
[ ] 字符串与内存操作带显式长度
[ ] malloc/calloc 检查返回值
[ ] valgrind 复查泄漏与未初始化读取
[ ] 未定义行为在源头修掉，不靠优化等级规避
```
