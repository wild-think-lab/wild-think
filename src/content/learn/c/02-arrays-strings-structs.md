---
title: 数组、字符串与结构体：C 的三种数据形状（手把手）
module: 基础篇
summary: 从"为什么 sizeof 在函数里不对了"讲起，先讲清数组退化、C 字符串的 NUL 约定与结构体对齐填充，再动手写安全字符串函数、用结构体造一个小通讯录、验证 sizeof 与偏移、踩一次溢出与一次漏 NUL，最后用 offsetof 与 ASan 收口。
minutes: 125
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 `yum groupinstall "Development Tools"`（gcc 4.8.5），CentOS 8+/Rocky `dnf groupinstall "Development Tools"`，Ubuntu/Debian `apt install build-essential`；`strlcpy` 在 glibc 里不存在（BSD 才有），本章自写安全拷贝，**任何发行版都能跑**。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| gcc | 4.8+ |
| gdb | 可选 |
| ASan | gcc 自带 |

```bash
gcc --version | head -1
mkdir -p ~/c-lab/str && cd ~/c-lab/str
# 预期：gcc 版本；目录建好
```

## 一、先弄懂：三种数据形状的规则

### 数组的两条铁律

| 规则 | 说明 | 后果 |
| --- | --- | --- |
| 数组名在表达式中退化为首元素地址 | 传参后只得到指针 | 函数里 `sizeof` 不再是整块大小 |
| 编译器**不检查**下标 | `a[100]` 照样编译 | 越界是 UB |

```c
void f(int a[10]) { printf("%zu\n", sizeof(a)); }  // 打印 8，不是 40
```

### C 字符串的三条约定

| 约定 | 说明 |
| --- | --- |
| 以 `\0` 结尾 | 所有 `str*` 函数靠它找结尾 |
| 容量 = 字符数 + 1 | `"abc"` 占 4 字节 |
| 越界写不会报错 | 只会悄悄破坏后面内存 |

**忘了 `\0` 的后果**：`strlen` 越过缓冲区继续数，直到撞到随机 0，轻则长度错，重则段错误。

### 结构体的对齐与填充

```c
struct A { char c; int i; };       // sizeof = 8，不是 5
struct B { int i; char c; };       // sizeof = 8
struct C { char a; char b; int i; };// sizeof = 8
```

| 规则 | 说明 |
| --- | --- |
| 每个成员按自身对齐要求放 | `int` 要 4 字节对齐 |
| 结构体总大小按最大对齐补齐 | 便于数组连续访问 |
| `#pragma pack(1)` 可取消对齐 | 省空间但可能慢、可能非对齐访问崩 |

**字段顺序影响大小**：`char,int,char` 比 `int,char,char` 更占空间。

## 二、动手 A：数组与 sizeof 的真相

### 第 1 步：验证退化

```bash
cat > arr.c <<'EOF'
#include <stdio.h>

static void byPointer(int *a) {
    printf("[函数内] sizeof(a) = %zu（指针大小）\n", sizeof(a));
}

static void byArray(int a[10]) {
    printf("[形参数组] sizeof(a) = %zu（还是指针）\n", sizeof(a));
}

int main(void) {
    int a[10] = {0};
    printf("[main] sizeof(a)   = %zu\n", sizeof(a));
    printf("[main] 元素个数     = %zu\n", sizeof(a) / sizeof(a[0]));
    byPointer(a);
    byArray(a);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 arr.c -o arr && ./arr
# 预期：main 40 / 10；两个函数内都是 8
```

### 第 2 步：正确传数组长度的两种写法

```bash
cat > arr2.c <<'EOF'
#include <stdio.h>

// 写法一：显式传长度（最通用）
static int sum_n(const int *a, size_t n) {
    int s = 0;
    for (size_t i = 0; i < n; i++) s += a[i];
    return s;
}

// 写法二：宏（仅限数组还在作用域时）
#define ARRAY_LEN(a) (sizeof(a) / sizeof((a)[0]))

int main(void) {
    int a[] = {1, 2, 3, 4, 5};
    printf("sum_n = %d\n", sum_n(a, ARRAY_LEN(a)));
    printf("ARRAY_LEN = %zu\n", ARRAY_LEN(a));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 arr2.c -o arr2 && ./arr2
# 预期：sum_n = 15；ARRAY_LEN = 5
```

**`ARRAY_LEN` 传指针进去会算错**：宏没法区分数组和指针，这是它唯一的陷阱。

## 三、动手 B：字符串的正确姿势

### 第 1 步：看清 NUL 与容量

```bash
cat > str1.c <<'EOF'
#include <stdio.h>
#include <string.h>

int main(void) {
    char s1[] = "abc";        // 4 字节：a b c \0
    char s2[8] = "abc";       // 8 字节，后 5 个为 0
    const char *s3 = "abc";   // 指向只读区

    printf("sizeof(s1)=%zu strlen(s1)=%zu\n", sizeof(s1), strlen(s1));
    printf("sizeof(s2)=%zu strlen(s2)=%zu\n", sizeof(s2), strlen(s2));
    printf("s3 内容=%s 长度=%zu\n", s3, strlen(s3));

    for (int i = 0; i < 4; i++) printf("s1[%d]=%d\n", i, s1[i]);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 str1.c -o str1 && ./str1
# 预期：sizeof 4/8；strlen 都 3；s1[3]=0
```

### 第 2 步：自写安全拷贝与拼接

```bash
cat > safe.c <<'EOF'
#include <stdio.h>
#include <string.h>

// 返回实际写入的字符数（不含 NUL），总是保证 NUL 结尾
static size_t safe_copy(char *dst, size_t cap, const char *src) {
    if (cap == 0) return 0;
    size_t i = 0;
    while (i + 1 < cap && src[i] != '\0') {
        dst[i] = src[i];
        i++;
    }
    dst[i] = '\0';
    return i;
}

// 追加：从已有结尾继续写
static size_t safe_append(char *dst, size_t cap, const char *src) {
    size_t used = strlen(dst);
    if (used >= cap) return used;
    return used + safe_copy(dst + used, cap - used, src);
}

int main(void) {
    char buf[16];

    size_t n = safe_copy(buf, sizeof(buf), "水冰月");
    printf("copy: [%s] n=%zu len=%zu\n", buf, n, strlen(buf));

    safe_copy(buf, sizeof(buf), "0123456789");
    printf("截断: [%s] len=%zu\n", buf, strlen(buf));

    safe_copy(buf, sizeof(buf), "abc");
    safe_append(buf, sizeof(buf), "-def");
    safe_append(buf, sizeof(buf), "-ghi-jkl-mno");   // 超长被截
    printf("append: [%s] len=%zu\n", buf, strlen(buf));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 safe.c -o safe && ./safe
# 预期：copy 正常；截断后 len=15（留了 NUL）；append 内容被截但始终 NUL 结尾
```

**为什么不直接用 `strncpy`**：`strncpy` 在源超长时不补 NUL，是无数线上 bug 的源头。

### 第 3 步：故意漏 NUL，看它怎么坏

```bash
cat > nonul.c <<'EOF'
#include <stdio.h>
#include <string.h>

int main(void) {
    char dst[4];
    strncpy(dst, "abcdef", sizeof(dst));   // 只有 4 字节，无 NUL
    printf("strlen=%zu\n", strlen(dst));   // 越界读
    printf("内容=%s\n", dst);
    return 0;
}
EOF

gcc -std=c11 -g -O0 -fsanitize=address nonul.c -o nonul
./nonul 2>&1 | head -8
# 预期：ASan 报 heap/stack-buffer-overflow 或 strlen 读取越界
```

## 四、动手 C：结构体、对齐与一个小通讯录

### 第 1 步：sizeof 与偏移

```bash
cat > st1.c <<'EOF'
#include <stdio.h>
#include <stddef.h>

struct A { char c; int i; };
struct B { int i; char c; };
struct C { char a; char b; int i; };
struct D { char a; int i; char b; };

int main(void) {
    printf("A=%zu B=%zu C=%zu D=%zu\n", sizeof(struct A), sizeof(struct B), sizeof(struct C), sizeof(struct D));
    printf("A.i 偏移=%zu D.i 偏移=%zu D.b 偏移=%zu\n",
           offsetof(struct A, i), offsetof(struct D, i), offsetof(struct D, b));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 st1.c -o st1 && ./st1
# 预期：A=8 B=8 C=8 D=12；D.i=4 D.b=8
```

**重排字段就能省空间**：把大的放前面、小的聚一起。

### 第 2 步：通讯录（定长数组版）

```bash
cat > contacts.c <<'EOF'
#include <stdio.h>
#include <string.h>

#define NAME_CAP 32
#define PHONE_CAP 20
#define MAX_CONTACTS 8

typedef struct {
    char name[NAME_CAP];
    char phone[PHONE_CAP];
    int  age;
} Contact;

typedef struct {
    Contact items[MAX_CONTACTS];
    size_t  count;
} Book;

static int book_add(Book *b, const char *name, const char *phone, int age) {
    if (b->count >= MAX_CONTACTS) return -1;
    Contact *c = &b->items[b->count];
    snprintf(c->name, NAME_CAP, "%s", name);       // snprintf 一定补 NUL
    snprintf(c->phone, PHONE_CAP, "%s", phone);
    c->age = age;
    b->count++;
    return 0;
}

static const Contact *book_find(const Book *b, const char *name) {
    for (size_t i = 0; i < b->count; i++) {
        if (strcmp(b->items[i].name, name) == 0) return &b->items[i];
    }
    return NULL;
}

static void book_dump(const Book *b) {
    printf("共 %zu 条\n", b->count);
    for (size_t i = 0; i < b->count; i++) {
        const Contact *c = &b->items[i];
        printf("  [%zu] %-16s %-13s %d\n", i, c->name, c->phone, c->age);
    }
}

int main(void) {
    Book b = {0};
    book_add(&b, "水冰月", "13800000001", 20);
    book_add(&b, "水野亚美", "13800000002", 21);
    book_add(&b, "火野丽", "13800000003", 19);
    book_dump(&b);

    const Contact *hit = book_find(&b, "水野亚美");
    printf("查找: %s\n", hit ? hit->phone : "未找到");
    printf("未命中: %s\n", book_find(&b, "木野真琴") ? "找到" : "未找到");

    for (int i = 0; i < 10; i++) book_add(&b, "爱野美奈子", "13900000000", 22);
    printf("溢出后条数 = %zu（上限 %d）\n", b.count, MAX_CONTACTS);
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 contacts.c -o contacts && ./contacts
# 预期：3 条列表；查找命中 13800000002；未命中；溢出后条数 8
```

**`snprintf(dst, cap, "%s", src)` 是 C 里最稳的字符串拷贝**：总补 NUL，超长自动截断。

### 第 3 步：结构体传参——值传还是指针

```bash
cat > pass.c <<'EOF'
#include <stdio.h>
#include <string.h>

typedef struct { char name[32]; int age; } P;

static void byValue(P p) { p.age = 99; }              // 改的是副本
static void byPtr(P *p)   { p->age = 99; }            // 改的是原对象

int main(void) {
    P a = {"水冰月", 20};
    P b = a;                                           // 整块拷贝
    byValue(a);
    printf("byValue 后 a.age = %d\n", a.age);
    byPtr(&b);
    printf("byPtr   后 b.age = %d\n", b.age);
    printf("sizeof(P) = %zu\n", sizeof(P));
    return 0;
}
EOF

gcc -std=c11 -Wall -Wextra -g -O0 pass.c -o pass && ./pass
# 预期：byValue 后 20；byPtr 后 99；sizeof(P)=36 或 40（视对齐）
```

**大结构体一律传指针**：值传会整块拷贝，几十字节还好，几 KB 就明显拖慢。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 函数里 `sizeof` 只有 8 | 数组退化成指针 | 显式传长度 |
| `strlen` 结果离谱 | 缺 NUL | 用 `snprintf`/自写拷贝 |
| 输出末尾有乱码 | 无终止符 | 同上 |
| `sizeof(struct)` 比字段和大 | 对齐填充 | `offsetof` 验证 |
| 结构体赋值后原对象被改 | 以为传引用 | 确认是否 `&` |
| 通讯录写满后崩 | 没判 `count < MAX` | 加边界检查 |
| ASan 报 stack-buffer-overflow | 栈上缓冲区写越界 | 看分配的 cap |

## 六、五个坑

1. **`strncpy` 不补 NUL**
   现象：后续 `strlen` 越界读。
   怎么避免：`snprintf` 或自写。

2. **把 `sizeof` 当运行时长度**
   现象：函数里永远 8。
   怎么避免：长度随指针一起传。

3. **忘了数组 0 下标**
   现象：循环写成 `for (i=1; i<=n; i++)`。
   怎么避免：一律 `i=0; i<n`。

4. **结构体字段乱序**
   现象：多占 30% 内存。
   怎么避免：大类型在前，`offsetof` 自查。

5. **字符串字面量当可写缓冲**
   现象：写入即崩。
   怎么避免：`char buf[N]` 而非 `char *buf = "..."`。

## 七、本章要点与练习

**要点**

- 数组传参必退化，长度必须显式传；
- C 字符串靠 `\0`，拷贝一律 `snprintf`；
- 结构体有对齐填充，字段顺序影响 `sizeof`；
- 结构体传参：只读传 `const T*`，要改传 `T*`；
- 定长数组必须做上限检查。

**练习**

1. 运行 `arr.c`，解释为什么函数里 `sizeof` 是 8。
2. 用 `safe_copy`/`safe_append` 拼一个 15 字节内刚好放下的字符串。
3. 复现 `nonul.c` 的越界，用 ASan 报告定位到行。
4. 用 `offsetof` 打印 `struct D` 三个字段偏移，解释 D 为什么是 12。
5. 给通讯录加 `book_del`，删除后保持 `count` 与数据连续。
