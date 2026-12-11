---
title: 从源码到可执行文件：预编译、编译、链接
module: 熟练篇
summary: 为什么 "undefined reference" 和 "duplicate symbol" 是两回事，静态库与动态库差在哪，讲透再动手写 Makefile。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「c」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**一个 `.c` 文件到能跑的程序，要经过四个阶段**，每个阶段报不同错误：

```
① 预处理 .c → .i   展开 #include、#define、条件编译
② 编译   .i → .s   语法语义检查，生成汇编
③ 汇编   .s → .o   汇编成机器码 + 符号表，未解析引用留空
④ 链接   .o + 库 → 可执行  符号引用与定义对上，分配地址
```

这张图能直接解释两类最常见报错：

```
undefined reference to `foo`   链接期：声明了或隐式声明，但没有定义
multiple definition of `foo`  链接期：多个 .o 里都有定义
```

而 `error: 'x' undeclared` 是编译期：编译器根本没看到声明。

### 声明与定义分离

```c
// foo.h 声明，可被多次包含
int add(int a, int b);

// foo.c 定义，只能有一处
int add(int a, int b) { return a + b; }
```

头文件里不要放函数定义（除非 `static inline`），否则每个包含它的 `.o` 都生成一份，链接撞车。

### 三个路径选项的区别

```
-I：头文件搜索目录，编译期找 #include 的 .h
-L：库文件搜索目录，链接期找 -l 指定的库
-l：链接哪个库，去掉 lib 前缀与 .a/.so 后缀
```

判据：编译期找不到头文件查 `-I`；链接期找不到库查 `-L` 与 `-l`；两者报错阶段不同，不能混调。

### 静态库与动态库

| 类型 | 文件 | 什么时候合入 | 优点 | 缺点 |
| --- | --- | --- | --- | --- |
| 静态库 | `.a`（ar 打包 .o） | 链接时整段复制进可执行 | 部署简单无依赖 | 体积大、库升级要重新链接 |
| 动态库 | `.so` | 运行时 ld.so 加载 | 多进程共享、独立升级 | 依赖版本、LD_LIBRARY_PATH 问题 |

### 链接器三件事与顺序坑

```
① 符号解析：把未定义符号找到唯一实现
② 重定位：给代码数据分配最终地址，改写引用
③ 归档成员选择：静态库只挑用得到的 .o 链进来（顺序敏感）
```

静态库从左到右扫描：`gcc main.o -lfoo -lbar`，`foo` 用到 `bar` 的符号时 `bar` 必须在 `foo` 之后，依赖方写前面。

### nm 与 ldd 怎么看

```
nm：看目标文件符号，U=未定义 T=代码段 D=数据段
ldd：看可执行依赖的动态库与搜索结果
```

判据：`nm` 里符号是 U 说明定义在别的 `.o` 或库；`ldd` 出现 `not found` 说明运行时找不到动态库。

### Makefile 解决什么

不用 make：改一行重编全部文件；用 make：按时间戳判断只重编受影响部分。`-MMD -MP` 生成 `.d` 头文件依赖，否则改了头文件不重编，出现诡异旧代码行为。

一套合格的编译链接理解与一套不合格的，差别在阶段分得清、路径选项不混、库顺序对：

- 合格：四阶段产物能逐个查看，编译期/链接期报错分得开，`-I/-L/-l` 按阶段用，静态库顺序正确，nm/ldd 能定位符号与依赖。
- 不合格：报错阶段不分，头文件定义进 .h，`#include "x.c"`，库顺序颠倒，改头文件不重编，动态库版本不固定。

**底线：四阶段逐个看产物；编译期补声明、链接期补库；`-I` 找头 `-L` 找库 `-l` 选库；头文件只放声明；静态库依赖方在前；链接前 nm 看符号、交付前 ldd 查依赖。**

## 二、动手：亲眼看见四个阶段

1. 分步生成各阶段产物：

```bash
gcc -E hello.c -o hello.i    # 预处理，展开标准头
gcc -S hello.i -o hello.s    # 编译成汇编
gcc -c hello.s -o hello.o    # 汇编成目标文件
gcc hello.o -o hello         # 链接成可执行
```

```
$ file hello.o
ELF 64-bit LSB relocatable, x86-64, version 1
$ file hello
ELF 64-bit LSB executable, dynamically linked
```

2. 用 nm 看符号，用 ldd 看动态依赖：

```
$ nm hello.o
                 U puts
0000000000000000 T main
$ ldd hello
linux-vdso.so.1
libc.so.6 => /lib/x86_64-linux-gnu/libc.so.6
```

预期：`U puts` 是未定义符号，定义在 libc；`ldd` 无 `not found`。

3. 复现两类链接错误并读原文：

```bash
# undefined reference：a.o 调用 foo() 但无定义
gcc -c a.c -o a.o
gcc a.o -o bad
# /tmp/ccx.o: In function `main':
# a.c:(.text+0x12): undefined reference to `foo'

# multiple definition：a.o 与 b.o 都定义 foo
gcc -c a.c -o a.o && gcc -c b.c -o b.o
gcc a.o b.o -o bad2
# multiple definition of `foo'; first defined here
```

4. 核对库顺序与搜索路径：把静态库依赖方写在被依赖方前；链接报找不到库时检查 `-L` 目录是否在。

**演练要求**：四阶段产物逐个生成查看；`-I/-L/-l` 用途分清；两类链接错误能读原文定位；nm 认 U/T/D；ldd 查动态依赖；静态库顺序依赖方在前。

## 三、判据表

| 报错/现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `'x' undeclared`（编译期） | 缺头文件或声明 | 补 #include 或前置声明 |
| implicit declaration of function（编译期） | 没声明就调用 | 补声明，开 -Werror=implicit-function-declaration |
| undefined reference（链接期） | 缺 .o/库或库顺序错 | 检查 -l 顺序与库是否存在 |
| multiple definition（链接期） | 头文件里放了定义 | 改 static inline 或移到 .c |
| cannot open shared object（运行期） | .so 不在搜索路径 | ldd、-Wl,-rpath、LD_LIBRARY_PATH |
| 改了头文件行为没变（构建期） | 缺头文件依赖 | -MMD -MP 加 -include *.d |
| 找不到头文件（编译期） | -I 路径未配 | 补头文件搜索目录 |
| 找不到库（链接期） | -L 目录或 -l 名错 | 核对库目录与库名拼写 |

## 四、五个坑

1. **#include "x.c"**
   现象：把实现当接口包含，多文件时必然重复定义。
   原因：.c 里的定义被多个翻译单元各含一份。
   怎么避免：模块拆 .h 声明 + .c 定义，只 include 头文件。

2. **静态库顺序颠倒**
   现象：`-lbar -lfoo` 时 foo 依赖 bar 报 undefined reference。
   原因：链接器从左到右扫描，被依赖库必须在依赖方之后。
   怎么避免：依赖方在前、被依赖方在后；必要时用链接选项循环扫描。

3. **不写头文件依赖**
   现象：项目一大出现"改了没生效"。
   原因：make 只按 .c 时间戳判断，.h 改了不重编。
   怎么避免：配 -MMD -MP 并 include .d 文件。

4. **-I 与 -L 混淆**
   现象：报找不到头文件却去加库目录，或反过来。
   原因：编译期头文件路径与链接期库路径不分。
   怎么避免：按报错阶段判断，-I 找头、-L 找库。

5. **动态库版本不固定**
   现象：libfoo.so 被覆盖升级，老程序跟着坏。
   原因：未锁定 soname 与版本。
   怎么避免：发布固定版本或静态链接，升级走兼容版本号。

## 五、检查清单

```
[ ] 每个模块一对 .h/.c，头文件只有声明
[ ] 头文件有 include guard 或 #pragma once
[ ] -I 配头文件目录，-L/-l 配库目录与库名
[ ] Makefile 配头文件依赖（-MMD -MP）
[ ] 编译开 -Wall -Wextra，CI 当错误
[ ] 静态库顺序依赖方在前，被依赖方在后
[ ] 链接前 nm 核对符号定义位置
[ ] 交付前 ldd 检查动态库依赖无 not found
[ ] 动态库版本固定或按需静态链接
[ ] 不 #include .c 文件
```
