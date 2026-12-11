---
title: 数组、字符串与结构体：C 的三种数据形状
module: 入门篇
summary: 数组为什么会退化成指针、字符串为什么总要 +1、结构体为什么有内存对齐，三件事讲透再去写代码。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「c」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**C 不帮你做边界检查，类型与内存布局都由你自己负责。** 这一章讲数组传参退化成指针、字符串以 `\0` 结尾、结构体对齐与 `offsetof`，以及指针与数组的常见混淆；编译与调试流程在 C 入门那一章，这里不展开。

```
数组   连续内存，长度在定义时确定，sizeof 得整块大小
指针   存一个地址，sizeof 得机器字长，不关心指向内容的长度
字符串 字符数组 + 末尾 '\0'，处理时按终止符判断结束
结构体 字段按对齐规则排列，字段之间可能有填充
```

这解释了三件事：把数组传给函数后，函数内 `sizeof` 拿不到原数组长度；`strlen` 遇到没有 `\0` 的数组会越界；结构体大小不等于各字段宽度之和。

### 数组退化与 sizeof

```c
int a[10] = {0};
sizeof(a);            // 40（10 * sizeof(int)）

void f(int p[]) {
    sizeof(p);        // 8（指针，64 位机器），不是 40
}
```

数组作为函数参数时退化成指向首元素的指针，长度信息丢失；需要长度就显式再传一个 `size_t len`。

### 字符串边界

```
strcpy  不检查目标容量，溢出即栈破坏
strncpy 不一定补 '\0'，目标剩余空间要显式写终止符
snprintf 按给定长度写，超出截断并返回应写长度
```

```c
char buf[8];
strncpy(buf, src, sizeof(buf) - 1);
buf[sizeof(buf) - 1] = '\0';   // 必须补终止符
```

判据：缓冲区长度减一留给终止符；`snprintf` 的返回值大于等于容量时，说明发生了截断。

### 结构体对齐与 offsetof

编译器按字段对齐规则排列字段，保证每个字段落在其自然对齐边界上，未填满处插入填充字节：

```c
struct S {
    char  c;    // 偏移 0
    int   n;    // 偏移 4（前面填充 3 字节）
    char  d;    // 偏移 8
};              // 整体大小对齐到最大成员：12
```

`offsetof(struct, field)` 取字段在结构体内的偏移；字段按宽度从大到小排列可减少填充。判据：结构体大小比字段宽度之和大，差额就是填充。

### 指针与数组的混淆

```
a[i]      等价于 *(a + i)，按元素步长移动
指针 + 1  移动一个元素宽度，不是加 1 字节
数组名取地址 &a 得到整个数组的指针，步长是整个数组
```

一维数组与首元素指针在大多数表达式里可互换；二维数组是"数组的数组"，不能退化成二级指针传给需要 `int **` 的函数。

一套合格的 C 数据理解与一套不合格的，差别在退化、边界、对齐三件事能对上实际布局：

- 合格：传参带长度，字符串留终止符，结构体对齐有数，指针步长按元素宽度。
- 不合格：函数内 sizeof 取长度，strcpy 不看容量，结构体大小想当然，二维数组当二级指针传。

**底线：数组长度显式传；缓冲区留终止符；结构体大小看对齐；指针运算按元素步长；编译开 -Wall -Wextra。**

## 二、动手：用编译器看退化、告警与对齐

1. 写一段覆盖数组退化、字符串截断与结构体对齐的示例：

```c
// shape.c
#include <stdio.h>
#include <string.h>
#include <stddef.h>

static int arr_size(int p[]) { return (int)sizeof(p); }

struct S {
    char c;
    int  n;
    char d;
};

int main(void) {
    int a[10] = {0};
    printf("sizeof array = %zu\n", sizeof(a));
    printf("sizeof param = %d\n", arr_size(a));

    char buf[8];
    int need = snprintf(buf, sizeof(buf), "hello world");
    printf("need=%d buf=%s\n", need, buf);

    printf("size=%zu off.c=%zu off.n=%zu off.d=%zu\n",
           sizeof(struct S),
           offsetof(struct S, c),
           offsetof(struct S, n),
           offsetof(struct S, d));
    return 0;
}
```

2. 用严格告警编译，对照输出：

```
$ gcc -Wall -Wextra -o shape shape.c
$ ./shape
sizeof array = 40
sizeof param = 8
need=12 buf=hello w
size=12 off.c=0 off.n=4 off.d=8
```

预期：`sizeof array=40`，函数参数里 `sizeof param=8`（指针）；`snprintf` 返回 12 表示需要 12 字节，buf 被截断为 7 字符；结构体 12 字节，`n` 偏移 4，前面有 3 字节填充。

3. 故意写一个越界拷贝，观察编译告警：

```c
// warn.c
#include <string.h>
void f(char *dst, const char *src) {
    strcpy(dst, src);
}
```

```
$ gcc -Wall -Wextra -c warn.c
warn.c: In function 'f':
warn.c:3:5: warning: 'strcpy' does not check buffer lengths
```

预期：编译器或静态检查提示 `strcpy` 无边界检查；替换为 `strncpy`/`snprintf` 并显式补终止符。

**演练要求**：函数传参带长度；缓冲区留终止符；snprintf 截断看返回值；结构体对齐用 offsetof 核对；指针步长按元素宽度；编译全程开 -Wall -Wextra。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 函数内 sizeof 得到很小的值 | 数组已退化为指针 | 是否另传了长度参数 |
| 字符串输出乱码或越界 | 缺少 '\0' 终止符 | 目标缓冲是否显式补终止符 |
| snprintf 后内容被截断 | 目标容量不足 | 返回值与容量对比 |
| 结构体大小大于字段宽度之和 | 对齐填充 | offsetof 各字段偏移 |
| 二维数组传给 int** 报错 | 数组与二级指针不兼容 | 函数签名与数组层级 |
| 指针加减后地址跳度过大 | 按字节误算而非元素步长 | 指针类型与 sizeof(元素) |
| strcpy 告警或运行时崩溃 | 目标容量不足 | 源串长度与目标缓冲大小 |
| 未初始化结构体被打印 | 填充字节不确定 | 是否逐字段初始化 |

## 四、五个坑

1. **函数内用 sizeof 取数组长度**
   现象：函数里 `sizeof(p)` 只有 8，按它遍历越界。
   原因：数组传参退化成指针，长度信息丢失。
   怎么避免：长度作为 `size_t` 参数显式传入。

2. **strncpy 后忘记补 '\0'**
   现象：长串拷贝后字符串带随机尾部字符。
   原因：源串不填满目标时 strncpy 不补终止符。
   怎么避免：目标末尾强制写 `'\0'`，优先用 snprintf。

3. **结构体大小按字段宽度之和想当然**
   现象：按紧凑布局分配内存，访问字段偏移错位。
   原因：对齐填充未计入。
   怎么避免：用 offsetof 核对偏移，字段按宽度排序减少填充。

4. **把二维数组当二级指针传**
   现象：编译报错或运行时访问错乱。
   原因：二维数组内存连续，与 int** 的间接寻址结构不同。
   怎么避免：函数参数写明第一维或用指向数组的指针。

5. **指针运算按字节加减**
   现象：地址移动一个字节而非一个元素，访问错位。
   原因：忽略指针类型决定步长。
   怎么避免：指针 + n 按元素宽度移动，需要字节级用 char* 并显式乘 sizeof。

## 五、检查清单

```
[ ] 数组传参同时传入长度
[ ] 缓冲区长度减一留给 '\0'
[ ] 字符串操作优先 snprintf/strncpy 并补终止符
[ ] snprintf 截断时检查返回值
[ ] 结构体大小用 offsetof 核对偏移与填充
[ ] 字段按宽度排序以减少填充
[ ] 指针运算按元素步长理解
[ ] 二维数组与二级指针不混传
[ ] 编译全程开启 -Wall -Wextra
[ ] 未初始化内存不直接读取或打印
```
