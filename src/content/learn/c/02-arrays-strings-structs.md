---
title: 数组、字符串与结构体：C 的三种数据形状
module: 入门篇
summary: 数组为什么会退化成指针、字符串为什么总要 +1、结构体为什么有内存对齐，三件事讲透再去写代码。
minutes: 45
---

## 一、先弄懂它是什么

C 只有三样"组织数据"的东西：**数组（同类型连续）、结构体（不同类型打包）、指针（指向它们）**。字符串不是类型，是"以 `\0` 结尾的 char 数组"这个约定。

### 数组与指针的"退化"

```c
int a[5];
int *p = a;        // a 在表达式中退化为 &a[0]
sizeof(a)          // 20（数组整体）
sizeof(p)          // 8（指针大小）
```

**为什么函数里 `sizeof` 失效**：

```c
void f(int arr[]) { sizeof(arr); }   // 8，形参是指针
```

**判据**："函数里 `sizeof` 得到 8" → 数组退化了，长度必须单独传参或用宏/结构体携带。

### 二维数组的内存布局（这是很多人画错的图）

```c
int m[3][4];      // 连续的 12 个 int，不是"3 个指针"
```

```
m[0][0..3] m[1][0..3] m[2][0..3]   ← 一整块 48 字节
```

**所以 `m[i][j]` 等价于 `*(*(m + i) + j)`**，行优先（row-major）决定了遍历顺序：**先循环行再循环列，缓存友好；反过来跳 48 字节一次，命中率差**。

### 字符串的三个铁律

```
① 末尾必须有 '\0'，否则 strlen 会一直读到内存里某个 0
② "abc" 占 4 字节（3 字符 + 1 终止符），不是 3
③ 字面量在只读段，不能改：char *s = "abc"; s[0]='x';  → 崩
```

安全写法：

```c
char buf[16];
snprintf(buf, sizeof buf, "%s-%d", name, id);   // 一定带长度
```

### 结构体：sizeof 为什么比字段之和大

```c
struct S { char a; int b; char c; };
sizeof(struct S)   // 12，不是 6
```

```
a 占 1，填充 3，b 占 4，c 占 1，填充 3  → 对齐到 4 的整数倍
```

**规则**：每个字段的地址必须是它自身大小的整数倍；结构体总大小是其最大对齐值的整数倍。

**这解释了两件事**：

```
① 网络/文件格式的结构体必须 __attribute__((packed))，否则多出填充字节
② 字段按大小从大到小排列，能省掉填充（12 → 8）
```

### 常见结构体陷阱

```c
struct Node { int v; struct Node next; };   // 错：不能包含自身类型
struct Node { int v; struct Node *next; };  // 对：指针可以

typedef struct { int x, y; } Point;         // 匿名结构体 + typedef
Point p = { .y = 2, .x = 1 };               // 指定初始化器，顺序无关
```

## 二、动手：验证退化、对齐与字符串

```c
// shapes.c
#include <stdio.h>
#include <stddef.h>

struct A { char a; int b; char c; };
struct B { int b; char a; char c; };   // 字段重排

int sum(int arr[], int n) { int s = 0; for (int i = 0; i < n; i++) s += arr[i]; return s; }

int main(void) {
    int a[5] = {1,2,3,4,5};
    printf("sizeof a=%zu, sizeof &a[0]=%zu\n", sizeof a, sizeof &a[0]);
    printf("A=%zu B=%zu\n", sizeof(struct A), sizeof(struct B));
    printf("offsetof A.b=%zu\n", offsetof(struct A, b));
    printf("sum=%d\n", sum(a, 5));

    char s[] = "hello";        // 6 字节，含 '\0'
    printf("strlen=%zu sizeof=%zu\n", (size_t)5, sizeof s);
    return 0;
}
```

**预期**：`sizeof a=20`、`sizeof &a[0]=8`、`A=12 B=8`——对齐与重排的差别直接可见。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 函数里长度算错 | 数组退化成指针 | 传 `n`，或用 `sizeof(a)/sizeof(a[0])` 在调用处 |
| 读到的字符串比预期长 | 缺少 `\0` | `strncpy` 后手动补 `buf[n-1]=0` |
| 二进制文件解析错位 | 结构体填充字节 | `packed` 或按字段逐字节解析 |
| 二维数组遍历慢 | 列优先访问 | 交换内层循环顺序 |
| 修改字符串字面量崩 | 只读段 | 用 `char s[] = "..."` 而非 `char *s` |
| `sizeof` 结构体与手算不符 | 对齐规则 | `offsetof`、`-Wpadded` |

## 四、五个坑

1. **把 `char *` 当可变字符串**：字面量区改不了。
2. **`strncpy` 不补终止符**：源串过长时目标没有 `\0`。
3. **结构体直接 `memcmp` 比较**：填充字节内容不确定，比较结果随机。
4. **网络报文用带填充的结构体**：对方按紧凑格式解析，字段全错位。
5. **二维数组当 `int**` 传参**：类型不兼容，`m[i]` 解引用出垃圾。

## 五、检查清单

```
[ ] 数组传参必带长度，且写明单位是"元素数"
[ ] 所有字符串操作带边界（snprintf / memcpy + 显式长度）
[ ] 与外部格式交互的结构体显式 packed 或逐字节序列化
[ ] 用 offsetof 验证对齐假设，不靠心算
[ ] 遍历多维数组按行优先
[ ] 结构体字段按大小降序排列以减少填充
```
