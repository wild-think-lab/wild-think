---
title: 从源码到可执行文件：预编译、编译、链接
module: 熟练篇
summary: 为什么 "undefined reference" 和 "duplicate symbol" 是两回事，静态库与动态库差在哪，讲透再动手写 Makefile。
minutes: 55
---

## 一、先弄懂它是什么

**一个 `.c` 文件到能跑的程序，要经过四个阶段**，每个阶段都可能报不同错误：

```
① 预处理 .c → .i     展开 #include、#define、条件编译
② 编译   .i → .s     语法/语义检查，生成汇编
③ 汇编   .s → .o     汇编成机器码 + 符号表（未解析的引用留空）
④ 链接   .o + 库 → 可执行   把符号引用与定义对上，分配地址
```

**这张图能直接解释两类最常见的报错**：

```
undefined reference to `foo`      链接期：声明了（或隐式声明），但没有定义
multiple definition of `foo`      链接期：多个 .o 里都有定义
```

而 `error: 'x' undeclared` 是**编译期**：编译器根本没看到声明。

### 声明与定义：C 的"接口/实现"分离

```c
// foo.h（声明，可被多次包含）
int add(int a, int b);

// foo.c（定义，只能有一处）
int add(int a, int b) { return a + b; }
```

**头文件里不要放函数定义**（除非 `static inline`），否则每个包含它的 `.o` 都生成一份，链接时撞车。

### 头文件的三道防线

```c
#ifndef FOO_H
#define FOO_H
... 内容 ...
#endif
```

或更现代：

```c
#pragma once
```

**为什么必须防重复包含**：`a.h` 与 `b.h` 都包含 `common.h`，不防就重复定义（尤其是 typedef/结构体）。

### 静态库与动态库

| 类型 | 文件 | 什么时候合入 | 优点 | 缺点 |
| --- | --- | --- | --- | --- |
| 静态库 | `.a`（`ar` 打包 `.o`） | 链接时整段复制进可执行 | 部署简单、无依赖 | 体积大、库升级要重新链接 |
| 动态库 | `.so` | 运行时 `ld.so` 加载 | 多进程共享、库可独立升级 | 依赖版本、`LD_LIBRARY_PATH` 问题 |

**判据**：

```
"程序拷到别的机器就 missing libxxx.so" → 动态库依赖没带
"升级库后所有程序行为都变"           → 动态库被共享加载
```

### 链接器在做什么（三件事）

```
① 符号解析：把每个未定义符号找到唯一实现
② 重定位：给代码/数据分配最终地址，改写引用
③ 归档成员选择：静态库只挑"用得到的 .o"链进来（顺序敏感！）
```

**静态库顺序的坑**：`gcc main.o -lfoo -lbar` 从左到右扫描，`foo` 用到 `bar` 的符号时，`bar` 必须在 `foo` 之后——**依赖方写前面**。

### Makefile 在解决什么

```
不用 make：每次全量编译 50 个文件，改一行重编 50 次
用 make  ：按"目标: 依赖"的时间戳判断，只重编受影响的部分
```

最小可用模板：

```make
CC = gcc
CFLAGS = -O2 -Wall -Wextra -MMD -MP
TARGET = app
SRCS = $(wildcard src/*.c)
OBJS = $(SRCS:.c=.o)

$(TARGET): $(OBJS)
	$(CC) $(CFLAGS) -o $@ $^

%.o: %.c
	$(CC) $(CFLAGS) -c $< -o $@

-include $(OBJS:.o=.d)   # 自动追踪头文件依赖

clean:
	rm -f $(OBJS) $(TARGET) $(OBJS:.o=.d)
```

**关键点**：`-MMD -MP` 生成 `.d` 依赖文件，否则"改了头文件不重编"会导致诡异的旧代码行为。

## 二、动手：亲眼看见四个阶段

```bash
gcc -E hello.c -o hello.i     # 预处理（几千行，来自 #include 的标准头）
gcc -S hello.i -o hello.s     # 编译成汇编
gcc -c hello.s -o hello.o     # 汇编成目标文件
gcc hello.o -o hello          # 链接

nm hello.o | head             # 看符号：U=未定义 T=代码段 D=数据段
file hello                    # ELF 64-bit LSB executable, dynamically linked
ldd hello                     # 看依赖的动态库
```

制造并解决两类链接错误：

```bash
# 1) undefined reference
gcc -c a.c -o a.o    # a.c 里调用了 foo() 但没有定义
gcc a.o -o bad       # undefined reference to `foo'

# 2) multiple definition
gcc a.o b.o -o bad2  # 若 a.c 与 b.c 都定义了 foo → multiple definition
```

## 三、判据表

| 报错/现象 | 阶段 | 原因 | 动作 |
| --- | --- | --- | --- |
| `'x' undeclared` | 编译 | 缺头文件/声明 | 补 `#include` 或前置声明 |
| `implicit declaration of function` | 编译 | 没声明就调用（C89 隐式 int） | 补声明，开 `-Werror=implicit-function-declaration` |
| `undefined reference` | 链接 | 缺 `.o`/库/库顺序错 | 检查 `-l` 顺序与库是否存在 |
| `multiple definition` | 链接 | 头文件里放了定义 | 改 `static inline` 或移到 `.c` |
| 程序启动报 `cannot open shared object` | 运行 | `.so` 不在搜索路径 | `ldd`、`-Wl,-rpath`、`LD_LIBRARY_PATH` |
| 改了头文件行为没变 | 构建 | 缺头文件依赖 | `-MMD -MP` + `-include *.d` |

## 四、五个坑

1. **`#include "x.c"`**：把实现当接口包含，多文件时必然重复定义。
2. **静态库顺序颠倒**：`-lbar -lfoo` 时 `foo` 依赖 `bar` 会失败。
3. **只用 `gcc a.c b.c` 不写头文件依赖**：项目一大就出现"改了没生效"。
4. **`-I` 与 `-L` 混淆**：头文件搜索路径 vs 库搜索路径。
5. **发布动态库版本不固定**：`libfoo.so` 被覆盖升级，老程序跟着坏。

## 五、检查清单

```
[ ] 每个模块一对 .h/.c，头文件只有声明
[ ] 头文件有 include guard 或 #pragma once
[ ] Makefile 或 CMake 配了头文件依赖（-MMD -MP）
[ ] 编译开 -Wall -Wextra，CI 里当错误
[ ] 发布前 ldd 检查动态库依赖，固定版本或静态链接
[ ] 库顺序：依赖方在前，被依赖方在后
```
