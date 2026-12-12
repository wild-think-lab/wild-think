---
title: 从源码到可执行文件：预编译、编译、链接（手把手）
module: 基础篇
summary: 从"undefined reference to 到底是谁没给"讲起，先讲清四个阶段各产出什么，再动手用 -E/-S/-c 逐个阶段观察产物、看 ELF 段与符号表、写静态库与动态库并两种方式链接，最后故意造一个找不到符号与一个符号冲突，用 nm/ldd/objdump 定位。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7/8+/Rocky 用 `dnf groupinstall "Development Tools"`（CentOS 7 是 `yum`），Ubuntu/Debian 用 `apt install build-essential`；`binutils`（`nm`/`ldd`/`objdump`/`readelf`）随 Development Tools 一起装，单独装用 `yum/dnf/apt install binutils`。**glibc 版本差异**：CentOS 7 是 glibc 2.17，在新系统编的二进制拿到它上面跑会报 `GLIBC_2.28 not found`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 来自 | 用途 |
| --- | --- | --- |
| `gcc` | Development Tools | 编译 |
| `nm` | binutils | 看符号 |
| `ldd` | glibc-common/binutils | 看动态依赖 |
| `objdump` / `readelf` | binutils | 看段与 ELF |
| `ar` | binutils | 打静态库 |

```bash
gcc --version | head -1; nm --version | head -1; ldd --version | head -1
mkdir -p ~/c-lab/build && cd ~/c-lab/build
# 预期：三个版本号
```

## 一、先弄懂：四个阶段与两类库

### 四个阶段

| 阶段 | 命令 | 输入 → 输出 | 做什么 |
| --- | --- | --- | --- |
| 预处理 | `gcc -E` | `.c` → `.i` | 展开宏、`#include`、去注释 |
| 编译 | `gcc -S` | `.i` → `.s` | 生成汇编 |
| 汇编 | `gcc -c` | `.s` → `.o` | 生成目标文件（ELF） |
| 链接 | `gcc` | `.o` + 库 → 可执行 | 合并段、解析符号、重定位 |

### 静态库与动态库

| 维度 | 静态库 `.a` | 动态库 `.so` |
| --- | --- | --- |
| 打包时机 | 链接期拷进可执行 | 运行时加载 |
| 体积 | 大 | 小 |
| 升级 | 需重新链接 | 换 `.so` 即可 |
| 依赖问题 | 无 | 可能 `not found` |
| 命令 | `ar rcs` | `gcc -shared -fPIC` |

### 符号的三种状态

| 状态 | `nm` 标记 | 含义 |
| --- | --- | --- |
| 已定义（全局） | `T`/`D`/`B` | 本文件提供 |
| 未定义 | `U` | 等别人给 |
| 本地 | `t`/`d`/`b` | `static`，外部看不到 |

**`undefined reference` 的本质**：链接器收集完所有 `.o` 和库，仍有 `U` 没被填上。

## 二、动手 A：逐个阶段看产物

### 第 1 步：准备两个文件

```bash
cat > mathx.h <<'EOF'
#ifndef MATHX_H
#define MATHX_H
int add(int a, int b);
int mul(int a, int b);
#endif
EOF

cat > mathx.c <<'EOF'
#include "mathx.h"
int add(int a, int b) { return a + b; }
int mul(int a, int b) { return a * b; }
EOF

cat > main.c <<'EOF'
#include <stdio.h>
#include "mathx.h"
int main(void) {
    printf("add=%d mul=%d\n", add(2, 3), mul(4, 5));
    return 0;
}
EOF
ls
# 预期：mathx.h mathx.c main.c
```

### 第 2 步：预处理（只看展开结果）

```bash
gcc -E main.c -o main.i
wc -l main.i
grep -c "stdio.h" main.i
grep -n "int add(int a, int b);" main.i | head -2
# 预期：main.i 上千行（头文件全展开）；能搜到 mathx.h 里的声明
```

**`#include` 就是文本粘贴**：`.i` 里没有任何 `#include` 语句了。

### 第 3 步：编译成汇编

```bash
gcc -S -O0 main.c -o main.s
head -20 main.s
grep -n "call" main.s | head -5
# 预期：能看到 .globl main、call add、call mul
```

### 第 4 步：汇编成目标文件并看符号

```bash
gcc -c -O0 main.c -o main.o
gcc -c -O0 mathx.c -o mathx.o

file main.o
nm main.o
# 预期：ELF relocatable；nm 里 U add、U mul、U printf，T main
```

| `nm` 输出 | 含义 |
| --- | --- |
| `U add` | 本文件需要 add，但没定义 |
| `T main` | 本文件定义了 main |

### 第 5 步：链接

```bash
gcc main.o mathx.o -o app
./app
# 预期：add=5 mul=20
```

**这四步就是 `gcc main.c mathx.c -o app` 的全过程**，中间产物只是被自动清理了。

## 三、动手 B：静态库与动态库

### 第 1 步：静态库

```bash
ar rcs libmathx.a mathx.o
ar t libmathx.a

gcc main.o -L. -lmathx -o app_static
./app_static
ldd app_static | grep -i mathx || echo "无 mathx 动态依赖（已静态链接）"
# 预期：libmathx.a 里有 mathx.o；app_static 能跑；无动态依赖
```

**`-L.` 指定库目录，`-lmathx` 找 `libmathx.a`**：顺序很重要，库要放在使用它的 `.o` 之后。

### 第 2 步：动态库

```bash
gcc -shared -fPIC mathx.c -o libmathx.so
ls -l libmathx.so

gcc main.o -L. -lmathx -o app_dyn
ldd app_dyn | grep mathx || echo "未链接到动态库"
# 预期：libmathx.so 存在；ldd 显示 not found 或路径
```

### 第 3 步：让运行时找到 `.so`

```bash
./app_dyn; echo "退出码=$?"
# 预期：可能报 error while loading shared libraries: libmathx.so

LD_LIBRARY_PATH=. ./app_dyn
# 预期：add=5 mul=20
```

```bash
# 方法二：写进 rpath（推荐，不依赖环境变量）
gcc main.o -L. -lmathx -Wl,-rpath,'$ORIGIN' -o app_dyn2
./app_dyn2
readelf -d app_dyn2 | grep -i runpath
# 预期：能直接跑；RUNPATH 含 $ORIGIN
```

**`$ORIGIN` 表示"可执行文件所在目录"**，部署时最省心。

| 找 `.so` 的顺序 | 位置 |
| --- | --- |
| 1 | `DT_RPATH`（可执行内） |
| 2 | `LD_LIBRARY_PATH` |
| 3 | `/etc/ld.so.cache`（`ldconfig` 生成） |
| 4 | `/lib`、`/usr/lib` |

### 第 4 步：永久注册到系统

```bash
sudo cp libmathx.so /usr/local/lib/
echo "/usr/local/lib" | sudo tee /etc/ld.so.conf.d/mathx.conf
sudo ldconfig
ldconfig -p | grep mathx
./app_dyn
# 预期：ldconfig 列出 libmathx.so；app_dyn 能跑
```

## 四、动手 C：三类链接错误的复现与定位

### 第 1 步：`undefined reference`

```bash
cat > miss.c <<'EOF'
#include <stdio.h>
int not_exist(int);
int main(void) { printf("%d\n", not_exist(1)); return 0; }
EOF

gcc miss.c -o miss 2>&1 | head -4
# 预期：undefined reference to `not_exist'
```

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `undefined reference to 'x'` | 没给实现 | 补 `.o`/库 |
| `undefined reference to 'pow'` | 没加 `-lm` | 加 `-lm` |
| `undefined reference to 'pthread_create'` | 没加 `-lpthread` | 加 `-pthread` |
| 库加在 `.o` 前面 | 链接顺序错 | 库放最后 |

### 第 2 步：重复定义

```bash
cat > dup1.c <<'EOF'
int value(void) { return 1; }
EOF
cat > dup2.c <<'EOF'
int value(void) { return 2; }
EOF
cat > dupmain.c <<'EOF'
#include <stdio.h>
int value(void);
int main(void) { printf("%d\n", value()); return 0; }
EOF

gcc dupmain.c dup1.c dup2.c -o dup 2>&1 | head -4
# 预期：multiple definition of `value'
```

**修法**：函数加 `static`（只本文件可见），或用不同名字，或用 `__attribute__((weak))`（谨慎）。

### 第 3 步：`GLIBC 版本不够`（跨发行版部署经典坑）

```bash
objdump -T /bin/ls | grep -o 'GLIBC_[0-9.]*' | sort -u | tail -3
# 预期：列出二进制要求的最低 glibc 符号版本（如 GLIBC_2.34）
```

| 场景 | 现象 | 处置 |
| --- | --- | --- |
| 新系统编的拿到 CentOS 7 跑 | `version 'GLIBC_2.28' not found` | 在目标系统编，或用 Alpine/musl 静态链，或容器化 |
| CentOS 7 编的拿到新系统跑 | 一般可跑（向下兼容） | — |

**最稳的做法**：在最低版本的目标系统上编译，或者 `CGO_ENABLED=0` 的 Go、静态链接的 C（`-static`）。

### 第 4 步：看一眼 ELF 里都有什么

```bash
readelf -h app | head -12
readelf -S app | grep -E '\.(text|data|bss|rodata)'
readelf -d app | grep NEEDED
# 预期：ELF64、入口地址；四个段；NEEDED 列出 libc.so.6（及 libmathx.so）
```

| 段 | 内容 |
| --- | --- |
| `.text` | 代码 |
| `.rodata` | 字符串常量 |
| `.data` | 已初始化全局 |
| `.bss` | 未初始化全局 |
| `.dynamic` | 动态链接信息 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `undefined reference` | 缺实现/缺库/顺序错 | `nm` 找 `U` |
| `multiple definition` | 头文件里定义函数/变量 | 头文件只放声明 |
| `libxxx.so: cannot open` | 运行时找不到 | `ldd` + `LD_LIBRARY_PATH` |
| `GLIBC_x.yy not found` | 编译机版本高 | 在低版本系统编 |
| 二进制巨大 | 静态链接 + 未 strip | `-static` 换动态，`strip` 去符号 |
| 改了 `.so` 不生效 | 被 rpath/缓存固定 | `ldconfig`、查 `readelf -d` |
| `-lm` 忘了 | 数学库单独 | 加 `-lm` |

## 六、五个坑

1. **头文件里写函数体**
   现象：多个 `.c` 包含它 → 重复定义。
   怎么避免：头文件只放声明 + `extern`。

2. **库放在 `.o` 之前**
   现象：`undefined reference` 明明库给了。
   怎么避免：`gcc main.o -lmylib`。

3. **`-fPIC` 漏了**
   现象：链接 `.so` 报 `relocation R_X86_64_32 against ...`。
   怎么避免：动态库一律加 `-fPIC`。

4. **靠 `LD_LIBRARY_PATH` 上线**
   现象：换个 shell 就不行。
   怎么避免：写 `rpath` 或 `ldconfig`。

5. **在开发机编好直接拷到老服务器**
   现象：`GLIBC` 版本不够。
   怎么避免：目标系统编 / 静态链 / 容器。

## 七、本章要点与练习

**要点**

- 四阶段：预处理 → 编译 → 汇编 → 链接，各有独立产物；
- `.a` 在链接期拷入，`.so` 在运行期加载；
- `nm` 的 `U` 就是"还缺什么"的清单；
- `-l` 顺序：使用者在前，库在后；
- 跨发行版部署先看 glibc 版本。

**练习**

1. 对 `main.c` 依次产出 `.i`/`.s`/`.o`，用 `nm` 说明 `U add` 何时被填上。
2. 打 `libmathx.a` 与 `libmathx.so`，分别链接并 `ldd` 对比。
3. 用 `-Wl,-rpath,'$ORIGIN'` 让 `app_dyn2` 免环境变量运行。
4. 复现 `multiple definition`，用 `static` 修好。
5. 用 `objdump -T` 读出 `/bin/ls` 需要的最高 glibc 版本。
