---
title: C 语言的核心：内存、指针与未定义行为（手把手）
module: 基础篇
summary: 从"指针到底是什么、为什么会段错误"讲起，先讲清栈/堆/静态区与指针的四件事（取值、取址、算术、类型），再动手编译运行、打印地址、做指针运算、踩空指针与越界，最后用 gdb 与 Valgrind 把每一次崩溃定位到行。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum groupinstall "Development Tools"`（gcc 4.8，`-std=c11` 部分特性要加 devtoolset），CentOS 8+/Rocky 用 `dnf groupinstall "Development Tools"`（gcc 8+），Ubuntu/Debian 用 `apt install build-essential`。`gdb` 分别是 `yum install gdb` / `dnf install gdb` / `apt install gdb`；Valgrind 分别是 `yum install valgrind` / `dnf install valgrind` / `apt install valgrind`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| gcc | 4.8+（建议 8+） | 编译 |
| gdb | 任意 | 调试 |
| Valgrind | 可选 | 内存检查 |
| 内存 | ≥ 512MB | |

```bash
gcc --version | head -1
gdb --version 2>/dev/null | head -1 || echo "无 gdb"
valgrind --version 2>/dev/null || echo "无 valgrind（可后装）"
mkdir -p ~/c-lab && cd ~/c-lab
# 预期：gcc 版本；gdb 版本或提示；目录建好
```

### 第 0 步：装齐工具

```bash
# 按发行版选一条
sudo dnf groupinstall -y "Development Tools" 2>/dev/null || sudo apt install -y build-essential
sudo dnf install -y gdb valgrind 2>/dev/null || sudo apt install -y gdb valgrind
gcc -dumpversion
# 预期：4.8 以上（CentOS 7 是 4.8.5）
```

**CentOS 7 上 `-std=c17` 报错**：gcc 4.8 只认到 `c11`，本章示例统一用 `-std=c11`。

## 一、先弄懂：内存分五段，指针只做四件事

### 进程内存布局

| 区 | 放什么 | 谁分配 | 生命周期 |
| --- | --- | --- | --- |
| 栈 | 局部变量、参数、返回地址 | 编译器 | 函数进出 |
| 堆 | `malloc` 出来的 | 手动 | 到 `free` |
| .bss | 未初始化全局/静态 | 加载器 | 全程 |
| .data | 已初始化全局/静态 | 加载器 | 全程 |
| .rodata | 字符串字面量、常量 | 加载器 | 全程（只读） |

**典型段错误来源**：往 `.rodata` 写、解引用空指针、栈越界、`free` 后又用。

### 指针只做四件事

| 操作 | 写法 | 含义 |
| --- | --- | --- |
| 取址 | `&x` | 得到变量地址 |
| 解引用 | `*p` | 读写该地址的值 |
| 算术 | `p + 1` | 前进 `sizeof(*p)` 字节 |
| 比较 | `p == NULL` | 判空 |

**指针类型决定步长**：`char*` 加 1 走 1 字节，`int*` 加 1 走 4 字节。

### 未定义行为（UB）为什么可怕

```c
int a[3];
a[3] = 1;          // 越界写：UB
int *p = NULL;
*p = 1;            // 空指针解引用：UB，通常段错误
free(p); free(p);  // 双重释放：UB
```

**UB 不等于"一定崩溃"**：可能静默改坏别的变量，也可能在换编译器/优化级别后突然崩——所以必须用工具查。

## 二、动手 A：编译、运行、看地址

### 第 1 步：第一个指针程序

```bash
cat > p1.c <<'EOF'
#include <stdio.h>

int main(void) {
    int x = 42;
    int *p = &x;

    printf("x 的值      = %d\n", x);
    printf("x 的地址    = %p\n", (void *)&x);
    printf("p 里存的东西= %p\n", (void *)p);
    printf("*p 的值     = %d\n", *p);
    printf("sizeof(int) = %zu\n", sizeof(int));
    printf("sizeof(int*)= %zu\n", sizeof(int *));

    *p = 100;                 // 通过指针改原变量
    printf("改完后 x    = %d\n", x);

    int **pp = &p;
    printf("**pp        = %d\n", **pp);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 p1.c -o p1 && ./p1
# 预期：x=42；两个地址相同；*p=42；sizeof(int)=4；改完 x=100；**pp=100
```

**`-Wall -Wextra` 必须加**：不加编译器会放过大量可疑代码。

### 第 2 步：指针算术与数组退化

```bash
cat > p2.c <<'EOF'
#include <stdio.h>

int main(void) {
    int a[5] = {10, 20, 30, 40, 50};
    int *p = a;              // 数组名退化为首元素地址

    printf("a      = %p\n", (void *)a);
    printf("&a[0]  = %p\n", (void *)&a[0]);
    printf("a+1    = %p（差 %ld 字节）\n", (void *)(a + 1), (long)((char *)(a + 1) - (char *)a));

    for (int i = 0; i < 5; i++) {
        printf("a[%d]=%d  *(p+%d)=%d\n", i, a[i], i, *(p + i));
    }

    char s[] = "abc";
    char *q = s;
    printf("q+1    = %p（差 %ld 字节）\n", (void *)(q + 1), (long)((q + 1) - q));

    printf("元素个数 = %zu\n", sizeof(a) / sizeof(a[0]));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 p2.c -o p2 && ./p2
# 预期：a 与 &a[0] 相同；a+1 差 4 字节；q+1 差 1 字节；元素个数=5
```

**`sizeof(a)/sizeof(a[0])` 只在数组所在作用域有效**：传进函数后 `a` 退化成指针，`sizeof(a)` 变成 8。

### 第 3 步：踩一次空指针，看它怎么崩

```bash
cat > crash.c <<'EOF'
#include <stdio.h>

int main(void) {
    int *p = NULL;
    printf("准备解引用空指针\n");
    fflush(stdout);
    printf("%d\n", *p);   // 这里崩
    printf("这行不会执行\n");
    return 0;
}
EOF

gcc -std=c11 -g -O0 crash.c -o crash
./crash; echo "退出码=$?"
# 预期：打印"准备解引用空指针"，然后 Segmentation fault，退出码 139
```

**退出码 139 = 128 + 11（SIGSEGV）**，记住这个数字，排查脚本里很常见。

## 三、动手 B：用 gdb 把崩溃定位到行

### 第 1 步：编译带调试信息并进 gdb

```bash
gcc -std=c11 -g -O0 crash.c -o crash
gdb -q ./crash <<'EOF'
run
bt
frame 0
print p
print *p
info locals
quit
EOF
# 预期：SIGSEGV 停在 printf 那行；bt 显示 main；p 打印 (int *) 0x0
```

### 第 2 步：一个"不会崩但已越界"的例子

```bash
cat > ub1.c <<'EOF'
#include <stdio.h>

int main(void) {
    int a[3] = {1, 2, 3};
    int secret = 0xdead;

    a[3] = 999;                  // 越界：写到 secret 上（布局相关）
    printf("secret = 0x%x\n", secret);
    printf("a[3]    = %d\n", a[3]);
    return 0;
}
EOF

gcc -std=c11 -g -O0 -fstack-protector-strong ub1.c -o ub1
./ub1; echo "退出码=$?"
# 预期：可能打印被改的 secret，也可能 stack smashing detected 后 abort（退出码 134）
```

**同一个越界在不同编译选项下表现不同**——这正是 UB 的特征，也是"本地好好的、线上一上线就崩"的根因。

### 第 3 步：用 gdb 观察栈帧与变量地址

```bash
gcc -std=c11 -g -O0 ub1.c -o ub1
gdb -q ./ub1 <<'EOF'
break main
run
next 4
print &a[0]
print &a[2]
print &secret
print (char*)&secret - (char*)&a[0]
continue
quit
EOF
# 预期：能算出 a 与 secret 的地址差；越界位置与 secret 是否相邻一目了然
```

## 四、动手 C：堆内存与 Valgrind 查漏

### 第 1 步：malloc / free 正确姿势

```bash
cat > heap.c <<'EOF'
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    size_t n = 5;
    int *p = malloc(n * sizeof(int));
    if (p == NULL) {                     // 必须判空
        fprintf(stderr, "malloc 失败\n");
        return 1;
    }
    for (size_t i = 0; i < n; i++) p[i] = (int)(i + 1) * 10;

    for (size_t i = 0; i < n; i++) printf("%d ", p[i]);
    printf("\n");

    // 扩容：realloc 一定要用临时变量接
    int *q = realloc(p, 10 * sizeof(int));
    if (q == NULL) { free(p); return 1; }
    p = q;
    for (size_t i = n; i < 10; i++) p[i] = (int)(i + 1) * 10;

    char *s = strdup("水冰月");
    printf("%s 长度=%zu\n", s, strlen(s));
    free(s);

    free(p);
    p = NULL;                            // 防悬空指针
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 heap.c -o heap && ./heap
# 预期：10 20 30 40 50 / 水冰月 长度=9
```

**`realloc` 直接用 `p = realloc(p, ...)` 是经典错误**：失败时原指针丢失，内存泄漏。

### 第 2 步：故意泄漏与越界，让 Valgrind 抓

```bash
cat > bad.c <<'EOF'
#include <stdio.h>
#include <stdlib.h>

int main(void) {
    int *p = malloc(4 * sizeof(int));
    p[4] = 1;                  // 越界写
    printf("p[4]=%d\n", p[4]);

    int *q = malloc(8 * sizeof(int));
    (void)q;                   // 泄漏：没有 free

    printf("done\n");
    return 0;
}
EOF

gcc -std=c11 -g -O0 bad.c -o bad && ./bad
# 预期：能跑完（不一定崩）
```

```bash
valgrind --leak-check=full --show-leak-kinds=all ./bad 2>&1 | grep -E "Invalid write|definitely lost|ERROR SUMMARY" 
# 预期：Invalid write of size 4；definitely lost: 32 bytes；ERROR SUMMARY: 2 errors
```

| Valgrind 关键词 | 含义 | 处置 |
| --- | --- | --- |
| `Invalid write/read` | 越界 | 检查下标与分配大小 |
| `definitely lost` | 泄漏 | 补 `free` |
| `uninitialised value` | 用了未初始化内存 | 初始化 |
| `Invalid free` | 重复释放/野指针 | 释放后置 NULL |

### 第 3 步：AddressSanitizer（比 Valgrind 快，编译期插桩）

```bash
gcc -std=c11 -g -O1 -fsanitize=address,undefined bad.c -o bad_asan
./bad_asan 2>&1 | head -12
# 预期：ERROR: AddressSanitizer: heap-buffer-overflow，并给出分配与写入的调用栈
```

**ASan 报错比 Valgrind 更直观**（直接指到行），但需要重编译；生产排查用 Valgrind，开发自测用 ASan。

### 第 4 步：一个"释放后使用"的完整复现

```bash
cat > uaf.c <<'EOF'
#include <stdio.h>
#include <stdlib.h>

int main(void) {
    int *p = malloc(sizeof(int));
    *p = 7;
    free(p);
    printf("%d\n", *p);        // UAF
    return 0;
}
EOF

gcc -std=c11 -g -O0 -fsanitize=address uaf.c -o uaf
./uaf 2>&1 | head -8
# 预期：AddressSanitizer: heap-use-after-free
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Segmentation fault`（139） | 空指针/越界/写只读段 | `gdb` + `bt` |
| `stack smashing detected`（134） | 栈缓冲区溢出 | ASan/Valgrind |
| 结果随优化级别变化 | 触发了 UB | 降 `-O0` 复现 + ASan |
| 程序跑久了内存涨 | 泄漏 | `valgrind --leak-check=full` |
| `double free` | 释放后未置 NULL | 释放即置空 |
| 指针加法结果不对 | 忘了按类型步长 | `sizeof(*p)` |
| `sizeof(arr)` 变成 8 | 数组退化为指针 | 传长度参数 |

## 六、五个坑

1. **不判 `malloc` 返回值**
   现象：内存紧张时直接段错误。
   怎么避免：每次都判 NULL。

2. **`realloc` 覆盖原指针**
   现象：失败即泄漏。
   怎么避免：临时变量接。

3. **释放后不置 NULL**
   现象：后续误用成 UAF。
   怎么避免：`free(p); p = NULL;`。

4. **把字符串字面量当地址写**
   现象：`char *s = "abc"; s[0]='x';` 崩在 `.rodata`。
   怎么避免：用 `char s[]`。

5. **只测 `-O0` 就算通过**
   现象：开 `-O2` 行为变了。
   怎么避免：至少两档优化都跑一次 + ASan。

## 七、本章要点与练习

**要点**

- 内存五段：栈/堆/bss/data/rodata，崩溃先想是哪一段；
- 指针四件事：取址、解引用、算术、判空；步长由类型决定；
- UB 的本质是"编译器不保证"，必须靠工具查；
- 退出码 139 是 SIGSEGV，134 常见于栈保护；
- 堆内存三铁律：判空、`realloc` 用临时变量、释放置 NULL。

**练习**

1. 编译 `p1.c` 打印 `x` 与 `p` 的地址，确认相同。
2. 用 `p2.c` 打印 `a+1` 与 `&a[0]` 的字节差，解释为什么是 4。
3. 让 `crash.c` 崩掉，用 gdb 打出 `bt` 与 `p`。
4. 用 Valgrind 跑 `bad.c`，抄下 `definitely lost` 字节数并修好它。
5. 用 `-fsanitize=address` 复现 `uaf.c`，说明 ASan 报告里的三个关键行。
