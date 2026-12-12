---
title: 性能与 ABI：内联、虚表、对象布局与跨库兼容（手把手）
module: 工程篇
summary: 从"改了一行结构体，调用方没重编就崩了"讲起，先讲清 ABI 到底包含什么、对象布局与虚表长什么样，再动手用 offsetof/sizeof 验证布局、用虚函数观察虚表指针、用 perf 看内联是否发生、故意制造一次 ABI 不兼容并用 -fabi-version 与版本化符号收口。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 的 g++ 4.8.5 与 CentOS 8+/Rocky 的 g++ 8–11、Ubuntu 22.04 的 g++ 11 **ABI 不完全相同**（`std::string` 的 COW 到 SSO 变化、`_GLIBCXX_USE_CXX11_ABI` 开关），跨发行版分发二进制必须注意；`perf` 是 `yum/dnf install perf` / `apt install linux-perf`（CentOS 7 需 `yum install perf`），容器内常不可用。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 说明 |
| --- | --- |
| g++ | 4.8+（推荐 8+） |
| `nm -C` / `c++filt` | 看符号 |
| `perf`（可选） | 看内联/热点 |
| `objdump` | 看汇编 |

```bash
g++ --version | head -1
nm --version | head -1
perf --version 2>/dev/null || echo "无 perf（可选，可后装）"
mkdir -p ~/cpp-lab/abi && cd ~/cpp-lab/abi
# 预期：版本号；perf 或提示
```

## 一、先弄懂：ABI 包含什么、虚表怎么工作

### ABI 的五个组成部分

| 组成 | 变化会导致 |
| --- | --- |
| 类型布局（字段偏移、大小、对齐） | 读写错位 |
| 名字修饰（mangling） | 链接找不到符号 |
| 调用约定（参数传递、返回值） | 栈错乱 |
| 异常传播机制 | 跨库 catch 失败 |
| 标准库实现（`std::string` 布局等） | 跨编译器崩溃 |

**API 是"能不能编译过"，ABI 是"能不能在运行时对接"**。

### 对象布局与虚表

```cpp
struct Base { int a; virtual void f(); };
struct Derived : Base { int b; void f() override; };
```

| 内存布局（典型 Itanium ABI） |
| --- |
| `Derived` 起始 8 字节：vptr（指向 Derived 的虚表） |
| 偏移 8：`Base::a` |
| 偏移 12：`Derived::b` |
| 大小 16（对齐到 8） |

**虚表里放什么**：按声明顺序的函数指针（析构、`f` 等），`Derived` 的虚表指向 `Derived::f`。

### 内联的三个真相

| 真相 | 说明 |
| --- | --- |
| `inline` 只是"允许多处定义" | 不保证真的内联 |
| `-O2` 下小函数会自动内联 | 不需要写 `inline` |
| 跨编译单元内联需要 LTO | 否则只能在本 TU 内联 |

## 二、动手 A：验证对象布局

### 第 1 步：三个类的大小与偏移

```bash
cat > layout.cpp <<'EOF'
#include <cstddef>
#include <cstdio>

struct A { int a; int b; };                      // 8
struct B { char c; int i; };                     // 8（3 字节填充）
struct C { int i; char c; };                     // 8（尾部填充）

struct Base {
    int a;
    virtual void f() { printf("Base::f\n"); }
    virtual ~Base() {}
};

struct Derived : Base {
    int b;
    void f() override { printf("Derived::f\n"); }
};

int main() {
    printf("A=%zu B=%zu C=%zu\n", sizeof(A), sizeof(B), sizeof(C));
    printf("B.i 偏移=%zu C.c 偏移=%zu\n", offsetof(B, i), offsetof(C, c));
    printf("Base=%zu Derived=%zu\n", sizeof(Base), sizeof(Derived));
    printf("Derived.b 偏移=%zu（前 8 字节是 vptr）\n", offsetof(Derived, b));
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -O0 layout.cpp -o layout && ./layout
# 预期：A=8 B=8 C=8；B.i=4 C.c=4；Base=16 Derived=24；Derived.b=16
```

**`Base` 是 16 字节**：8 字节 vptr + 4 字节 `a` + 4 字节尾部填充。

### 第 2 步：看虚表指针确实在开头

```bash
cat > vptr.cpp <<'EOF'
#include <cstdint>
#include <cstdio>

struct Base {
    int a = 1;
    virtual void f() { printf("Base::f\n"); }
    virtual ~Base() {}
};
struct Derived : Base {
    int b = 2;
    void f() override { printf("Derived::f\n"); }
};

int main() {
    Base bo; Derived dob;
    Base* p = &dob;

    // 读前 8 字节当作 vptr（仅用于观察，不要在产品代码里这么做）
    void** vptr_derived = *reinterpret_cast<void***>(&dob);
    void** vptr_base    = *reinterpret_cast<void***>(&bo);
    printf("Base vptr=%p Derived vptr=%p（不同=虚表已替换）\n", (void*)vptr_base, (void*)vptr_derived);

    p->f();                       // 通过 vptr 调到 Derived::f
    printf("sizeof(Base)=%zu sizeof(Derived)=%zu\n", sizeof(Base), sizeof(Derived));
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -O0 -fno-strict-aliasing vptr.cpp -o vptr && ./vptr
# 预期：两个 vptr 不同；输出 Derived::f；大小 16 / 24
```

**这是 UB 的观察手法**：只用于理解，生产代码不要这么写。

### 第 3 步：虚函数的调用开销

```bash
cat > vcall.cpp <<'EOF'
#include <chrono>
#include <cstdio>

struct Base { virtual int calc(int x) const = 0; virtual ~Base() {} };
struct Add : Base { int n; explicit Add(int v) : n(v) {} int calc(int x) const override { return x + n; } };
struct NonVirt { int n; explicit NonVirt(int v) : n(v) {} int calc(int x) const { return x + n; } };

static const int N = 100000000;

int main() {
    Base* p = new Add(3);
    NonVirt nv(3);

    auto t0 = std::chrono::steady_clock::now();
    long s = 0;
    for (int i = 0; i < N; i++) s += p->calc(i);
    auto t1 = std::chrono::steady_clock::now();

    long s2 = 0;
    for (int i = 0; i < N; i++) s2 += nv.calc(i);
    auto t2 = std::chrono::steady_clock::now();

    printf("虚函数 %.1f ms（s=%ld）\n", std::chrono::duration<double, std::milli>(t1 - t0).count(), s);
    printf("非虚   %.1f ms（s=%ld）\n", std::chrono::duration<double, std::milli>(t2 - t1).count(), s2);
    delete p;
    return 0;
}
EOF
g++ -std=c++14 -O2 vcall.cpp -o vcall && ./vcall
# 预期：虚函数略慢（常被内联优化，差距可能很小，1e8 次约几十 ms 差）
```

**虚函数不是性能杀手**：真正的代价是"阻止内联"和"缓存不友好"，不是那一次间接跳转本身。

## 三、动手 B：内联与 LTO

### 第 1 步：跨编译单元为什么没内联

```bash
cat > lib.cpp <<'EOF'
int add(int a, int b) { return a + b; }
EOF
cat > main_noinline.cpp <<'EOF'
#include <cstdio>
int add(int a, int b);
int main() { printf("%d\n", add(2, 3)); return 0; }
EOF

g++ -std=c++14 -O2 -c lib.cpp -o lib.o
g++ -std=c++14 -O2 main_noinline.cpp lib.o -o no_lto
objdump -d no_lto | grep -A3 "<main>:" | head -6
# 预期：main 里有 call ... <add>（跨 TU 未内联）
```

### 第 2 步：开 LTO 后内联

```bash
g++ -std=c++14 -O2 -flto main_noinline.cpp lib.cpp -o with_lto
objdump -d with_lto | grep -A3 "<main>:" | head -6
# 预期：main 里只剩 mov/lea 或直接常量 5，没有 call add
```

| 手段 | 作用范围 |
| --- | --- |
| `inline` 关键字 | 允许重复定义，不保证内联 |
| `-O2` | 同一 TU 内启发式内联 |
| `-flto` | 跨 TU 内联 |
| `__attribute__((always_inline))` | 强制（慎用） |

### 第 3 步：用 perf 看热点（有 perf 时）

```bash
perf stat -e cycles,instructions ./vcall 2>&1 | tail -8 || echo "perf 不可用（容器常见），跳过"
# 预期：能给出 cycles/instructions 统计；不可用则提示
```

### 第 4 步：`std::function` 的类型擦除代价

```bash
cat > stdfunc.cpp <<'EOF'
#include <chrono>
#include <cstdio>
#include <functional>

static int add(int a, int b) { return a + b; }

int main() {
    const long N = 30000000;

    auto t0 = std::chrono::steady_clock::now();
    long s = 0;
    for (long i = 0; i < N; i++) s += add((int)i, 1);
    auto t1 = std::chrono::steady_clock::now();

    std::function<int(int, int)> f = add;
    long s2 = 0;
    for (long i = 0; i < N; i++) s2 += f((int)i, 1);
    auto t2 = std::chrono::steady_clock::now();

    printf("直接调用 %.1f ms\n", std::chrono::duration<double, std::milli>(t1 - t0).count());
    printf("std::function %.1f ms\n", std::chrono::duration<double, std::milli>(t2 - t1).count());
    return 0;
}
EOF
g++ -std=c++14 -O2 stdfunc.cpp -o stdfunc && ./stdfunc
# 预期：直接调用更快（可能被常量折叠），std::function 有间接调用开销
```

## 四、动手 C：ABI 不兼容的复现与规避

### 第 1 步：改结构体不改调用方 → 数据错位

```bash
mkdir -p abi_demo && cd abi_demo
cat > v1.h <<'EOF'
#pragma once
struct Conf { int a; int b; };
int conf_sum(const Conf& c);
EOF
cat > v1.cpp <<'EOF'
#include "v1.h"
int conf_sum(const Conf& c) { return c.a + c.b; }
EOF

cat > app_v1.cpp <<'EOF'
#include <cstdio>
#include "v1.h"
int main() {
    Conf c{10, 20};
    printf("sum=%d（v1 版 lib）\n", conf_sum(c));
    return 0;
}
EOF

g++ -std=c++14 -O2 -c v1.cpp -o v1.o
g++ -std=c++14 -O2 -c app_v1.cpp -o app_v1.o
g++ app_v1.o v1.o -o app_v1 && ./app_v1
# 预期：sum=30
```

```bash
# 现在"升级"库：结构体插了一个字段，但不重编 app
cat > v2.h <<'EOF'
#pragma once
struct Conf { int a; long long tag; int b; };   // 中间插了 8 字节
int conf_sum(const Conf& c);
EOF
cat > v2.cpp <<'EOF'
#include "v2.h"
int conf_sum(const Conf& c) { return c.a + c.b; }
EOF
g++ -std=c++14 -O2 -c v2.cpp -o v2.o
g++ app_v1.o v2.o -o app_mixed
./app_mixed; echo "退出码=$?"
# 预期：读到的 b 已经错位（值不对或负数/随机）——这就是 ABI 破坏
```

### 第 2 步：规避手段一——不透明指针（pimpl）

```bash
cat > pimpl.h <<'EOF'
#pragma once
class Engine {
public:
    Engine();
    ~Engine();
    int run(int x);
private:
    struct Impl;              // 只前置声明
    Impl* impl_;              // 大小固定为指针
};
EOF
cat > pimpl.cpp <<'EOF'
#include "pimpl.h"

struct Engine::Impl {
    int base = 10;
    int extra[16] = {0};      // 内部随便改，外部不受影响
};

Engine::Engine() : impl_(new Impl()) {}
Engine::~Engine() { delete impl_; }
int Engine::run(int x) { return x + impl_->base; }
EOF
cat > use_pimpl.cpp <<'EOF'
#include <cstdio>
#include "pimpl.h"
int main() {
    Engine e;
    printf("run(5)=%d sizeof(Engine)=%zu（只有一个指针）\n", e.run(5), sizeof(Engine));
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O2 pimpl.cpp use_pimpl.cpp -o use_pimpl && ./use_pimpl
# 预期：run(5)=15；sizeof(Engine)=8
```

**pimpl 的价值**：内部布局随便改，外部只依赖指针大小。

### 第 3 步：规避手段二——C 接口边界

```bash
cat > c_api.h <<'EOF'
#ifndef C_API_H
#define C_API_H
#ifdef __cplusplus
extern "C" {
#endif

typedef struct EngineHandle EngineHandle;    /* 不透明 */
EngineHandle* engine_create(void);
void          engine_destroy(EngineHandle*);
int           engine_run(EngineHandle*, int x, int* out_err);

#ifdef __cplusplus
}
#endif
#endif
EOF

cat > c_api.cpp <<'EOF'
#include "c_api.h"
#include <new>

struct EngineHandle { int base = 10; };

extern "C" EngineHandle* engine_create(void) {
    try { return new EngineHandle(); } catch (...) { return nullptr; }
}
extern "C" void engine_destroy(EngineHandle* h) { delete h; }
extern "C" int engine_run(EngineHandle* h, int x, int* out_err) {
    if (!h) { if (out_err) *out_err = 1; return 0; }
    if (out_err) *out_err = 0;
    return x + h->base;
}
EOF

cat > use_c.cpp <<'EOF'
#include <cstdio>
#include "c_api.h"
int main() {
    EngineHandle* h = engine_create();
    int err = 0;
    int v = engine_run(h, 5, &err);
    printf("v=%d err=%d\n", v, err);
    engine_destroy(h);
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -O2 -c c_api.cpp -o c_api.o
g++ -std=c++14 -Wall -Wextra -O2 use_c.cpp c_api.o -o use_c && ./use_c
# 预期：v=15 err=0
```

**C 边界是跨语言/跨编译器最稳的方式**：异常不出边界，布局由头文件固定。

### 第 4 步：看符号修饰（mangling）与版本化

```bash
cat > mang.cpp <<'EOF'
namespace user { struct Conf { int a; }; int sum(const Conf&); }
namespace user { int sum(const Conf& c) { return c.a; } }
int main() { user::Conf c{1}; return user::sum(c) == 1 ? 0 : 1; }
EOF
g++ -std=c++14 -O0 -c mang.cpp -o mang.o
nm mang.o | grep -i sum
nm -C mang.o | grep -i sum
# 预期：能看到 _ZN4user3sumERKNS_4ConfE 之类的修饰名，-C 后还原成可读签名
```

| 手段 | 说明 |
| --- | --- |
| 版本化命名空间 `namespace v1` | 新旧并存 |
| 符号版本脚本（`.map`） | 控制导出符号 |
| 语义化版本 + `SONAME` | 动态库升级约定 |
| pimpl / C 边界 | 隔离布局变化 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 升级库后读到乱值 | 结构体布局变了 | `sizeof`/`offsetof` 对比 |
| `undefined symbol` | mangling 变化/未导出 | `nm -C`、`--version-script` |
| 跨发行版崩溃 | `std::string` ABI 不同 | `_GLIBCXX_USE_CXX11_ABI` |
| 内联没生效 | 跨 TU | 开 LTO |
| 虚函数调用很慢 | 缓存不友好 + 无法内联 | 用 `final`/去虚化 |
| `sizeof` 比字段和大 | 填充/vptr | `offsetof` |
| 动态库升级后段错误 | ABI 破坏 | `SONAME` + pimpl |

## 六、五个坑

1. **改结构体字段顺序就发新版**
   现象：老调用方崩。
   怎么避免：pimpl 或 C 接口，字段只追加不改。

2. **跨编译器传 STL 对象**
   现象：`std::string` 布局不同崩。
   怎么避免：边界只用 C 类型。

3. **以为 `inline` 一定内联**
   现象：性能没提升。
   怎么避免：看汇编/开 LTO。

4. **虚函数满天飞**
   现象：无法内联、缓存差。
   怎么避免：叶节点用 `final`，热路径去虚化。

5. **异常穿过 C 边界**
   现象：未定义行为。
   怎么避免：边界 `catch(...)` 转错误码。

## 七、本章要点与练习

**要点**

- ABI = 布局 + 名字 + 调用约定 + 异常机制 + 标准库实现；
- 有虚函数就有 vptr，放对象开头；
- `inline` 不保证内联，跨 TU 要 LTO；
- 跨库稳定首选 pimpl 与 C 接口；
- 结构体只追加、不改不删，版本化命名空间兜底。

**练习**

1. 用 `offsetof` 打印 `B`/`C`/`Derived` 的关键偏移，解释每处填充。
2. 跑 `vptr`，说明为什么两个 vptr 不同、`p->f()` 调到哪个实现。
3. 对比 `no_lto` 与 `with_lto` 的 `main` 汇编，指出 `call add` 是否消失。
4. 复现 `app_mixed` 的数据错位，再用 pimpl 重写一版验证不受影响。
5. 用 `nm -C` 查看 `user::sum` 的修饰名，解释 `-C` 前后的差别。
