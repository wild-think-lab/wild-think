---
title: 模板与泛型：实例化、SFINAE 与 concepts（手把手）
module: 进阶篇
summary: 从"写了一个函数模板，链接时报 undefined reference"讲起，先讲清模板是在编译期"套模板生成代码"、为什么实现要放头文件，再动手写函数模板与类模板、用特化处理边界、用 enable_if 做条件启用、用 C++20 concepts 把报错变清楚，最后看实例化产物与编译时间代价。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同（这条最要紧）**：CentOS 7 的 g++ 4.8.5 **只支持 C++11**，`if constexpr`（C++17）与 `concepts`（C++20）都不可用；CentOS 8+/Rocky 8+ 的 g++ 8–11 支持 C++17，**concepts 需要 g++ 10+**；Ubuntu 22.04 的 g++ 11 支持 C++20 concepts，Debian 11 的 g++ 10.2 也够。本章主线用 **C++14 的 `enable_if`** 保证到处能跑，concepts 单独作为"版本够就能跑"的可选节。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 说明 |
| --- | --- |
| g++ | 4.8+（concepts 需 10+） |
| `c++filt` | 解 mangle 名（binutils） |

```bash
g++ --version | head -1
g++ -dM -E -x c++ /dev/null | grep __cplusplus
mkdir -p ~/cpp-lab/tpl && cd ~/cpp-lab/tpl
# 预期：g++ 版本；__cplusplus 值（C++14 为 201402L）
```

### 装法与发行版差异（编译器与构建工具）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装编译器 | `yum install -y gcc-c++ make` | `dnf install -y gcc-c++ make` | `apt install -y g++ make` | `apt install -y g++ make` |
| 默认版本 | gcc 4.8（C++17 不支持） | gcc 8 / 11 | gcc 11 / 12 | gcc 12 |
| 装 cmake | `yum install -y cmake3`（命令叫 `cmake3`） | `dnf install -y cmake` | `apt install -y cmake` | `apt install -y cmake` |

> **EOL 坑**：CentOS 7 的 gcc 4.8 加 `-std=c++17` 会直接报错；要用现代 C++ 得装 `devtoolset-11` 并 `scl enable devtoolset-11 bash`。Rocky 9 与 Ubuntu 22.04 默认就够。

## 一、先弄懂：模板是编译期代码生成

### 模板的三个事实

| 事实 | 后果 |
| --- | --- |
| 模板本身不生成代码 | 只有被"实例化"才产出机器码 |
| 实例化发生在使用处 | 所以实现必须对使用者可见 → 放头文件 |
| 每个类型一份实例 | 代码膨胀、编译变慢 |

**`undefined reference` 的根因**：模板声明在 `.h`，实现写在 `.cpp`，别的编译单元实例化时看不到实现。

### 三种常见写法

| 写法 | 用途 | C++ 版本 |
| --- | --- | --- |
| 函数模板 | 通用算法 | C++98 |
| 类模板 | 容器、策略 | C++98 |
| 变量模板 | 常量表 | C++14 |
| `enable_if` / SFINAE | 条件启用重载 | C++11 |
| `if constexpr` | 编译期分支 | C++17 |
| `concepts` | 约束模板参数 | C++20 |

### SFINAE 一句话

> 替换失败不是错误（Substitution Failure Is Not An Error）：模板参数替换不成立时，这个重载就静默退出候选集，而不是编译报错。

**它既是"条件启用"的机制，也是"报错难懂"的根源**——concepts 就是为了让报错变清楚。

## 二、动手 A：函数模板与"实现放哪"

### 第 1 步：先复现 undefined reference

```bash
cat > maxi.h <<'EOF'
#pragma once
template <typename T>
T maxi(T a, T b);
EOF

cat > maxi.cpp <<'EOF'
#include "maxi.h"
template <typename T>
T maxi(T a, T b) { return a < b ? b : a; }
EOF

cat > main1.cpp <<'EOF'
#include <cstdio>
#include "maxi.h"
int main() { printf("%d\n", maxi(3, 5)); return 0; }
EOF

g++ -std=c++14 -Wall -Wextra -c maxi.cpp -o maxi.o
g++ -std=c++14 -Wall -Wextra main1.cpp maxi.o -o main1 2>&1 | head -4
# 预期：undefined reference to `int maxi<int>(int, int)'
```

### 第 2 步：修法一——实现进头文件（最常用）

```bash
cat > maxi.h <<'EOF'
#pragma once
template <typename T>
T maxi(T a, T b) { return a < b ? b : a; }
EOF
g++ -std=c++14 -Wall -Wextra main1.cpp -o main1 && ./main1
# 预期：5
```

### 第 3 步：修法二——显式实例化（想藏实现时用）

```bash
cat > maxi2.h <<'EOF'
#pragma once
template <typename T>
T maxi2(T a, T b);
EOF
cat > maxi2.cpp <<'EOF'
#include "maxi2.h"
template <typename T>
T maxi2(T a, T b) { return a < b ? b : a; }
template int maxi2<int>(int, int);          // 显式实例化
template double maxi2<double>(double, double);
EOF
cat > main2.cpp <<'EOF'
#include <cstdio>
#include "maxi2.h"
int main() { printf("%d %.2f\n", maxi2(3, 5), maxi2(1.5, 0.5)); return 0; }
EOF
g++ -std=c++14 -Wall -Wextra main2.cpp maxi2.cpp -o main2 && ./main2
# 预期：5 1.50
```

| 修法 | 优点 | 缺点 |
| --- | --- | --- |
| 实现放头 | 任意类型可用 | 编译慢、暴露实现 |
| 显式实例化 | 隐藏实现、编译快 | 只支持列出的类型 |

### 第 4 步：看实例化产物

```bash
g++ -std=c++14 -O0 -c main1.cpp -o main1.o
nm -C main1.o | grep -i maxi
c++filt _Z4maxiIiET_S0_S0_
# 预期：能看到 int maxi<int>(int, int) 的符号
```

## 三、动手 B：类模板与特化

### 第 1 步：一个泛型栈

```bash
cat > stack.hpp <<'EOF'
#pragma once
#include <cstddef>
#include <stdexcept>
#include <vector>

template <typename T>
class Stack {
public:
    void push(const T& v) { data_.push_back(v); }
    T pop() {
        if (data_.empty()) throw std::out_of_range("empty");
        T v = data_.back();
        data_.pop_back();
        return v;
    }
    bool empty() const { return data_.empty(); }
    size_t size() const { return data_.size(); }
private:
    std::vector<T> data_;
};
EOF

cat > use_stack.cpp <<'EOF'
#include <cstdio>
#include <string>
#include "stack.hpp"

int main() {
    Stack<int> s;
    s.push(1); s.push(2); s.push(3);
    printf("size=%zu top=%d\n", s.size(), s.pop());
    printf("after pop size=%zu\n", s.size());

    Stack<std::string> ss;
    ss.push("水冰月"); ss.push("水野亚美");
    printf("str top=%s\n", ss.pop().c_str());

    Stack<int> empty;
    try { empty.pop(); } catch (const std::exception& e) { printf("异常: %s\n", e.what()); }
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O0 use_stack.cpp -o use_stack && ./use_stack
# 预期：size=3 top=3；after pop size=2；str top=水野亚美；异常: empty
```

### 第 2 步：全特化与偏特化

```bash
cat > spec.cpp <<'EOF'
#include <cstdio>
#include <cstring>

template <typename T>
struct TypeName { static const char* get() { return "未知"; } };

template <> struct TypeName<int>    { static const char* get() { return "int"; } };
template <> struct TypeName<double> { static const char* get() { return "double"; } };

// 偏特化：指针
template <typename T>
struct TypeName<T*> { static const char* get() { return "指针"; } };

// 偏特化：常量指针
template <typename T>
struct TypeName<const T*> { static const char* get() { return "常量指针"; } };

int main() {
    printf("%s %s %s %s\n",
           TypeName<int>::get(),
           TypeName<double>::get(),
           TypeName<int*>::get(),
           TypeName<const int*>::get());
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O0 spec.cpp -o spec && ./spec
# 预期：int double 指针 常量指针
```

| 特化类型 | 写法 | 说明 |
| --- | --- | --- |
| 全特化 | `template <> struct X<int>` | 完全确定 |
| 偏特化 | `template <typename T> struct X<T*>` | 部分确定（只有类模板支持） |
| 函数模板 | 只能全特化 | 不支持偏特化 |

### 第 3 步：编译期计算（`constexpr`）

```bash
cat > ce.cpp <<'EOF'
#include <cstdio>

template <int N>
struct Fact { static const long value = N * Fact<N - 1>::value; };

template <>
struct Fact<0> { static const long value = 1; };

constexpr long fact(int n) { return n <= 1 ? 1 : n * fact(n - 1); }

int main() {
    printf("模板: 10! = %ld\n", Fact<10>::value);
    printf("constexpr: 10! = %ld\n", fact(10));
    static_assert(Fact<5>::value == 120, "5! 应为 120");
    static_assert(fact(6) == 720, "6! 应为 720");
    printf("static_assert 通过\n");
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O0 ce.cpp -o ce && ./ce
# 预期：两者都是 3628800；static_assert 通过
```

## 四、动手 C：条件启用（enable_if → concepts）

### 第 1 步：enable_if 做"只接受整数"

```bash
cat > sfinae.cpp <<'EOF'
#include <cstdio>
#include <type_traits>

// 只对整数类型启用
template <typename T>
typename std::enable_if<std::is_integral<T>::value, T>::type
twice(T v) { return v * 2; }

// 只对浮点类型启用
template <typename T>
typename std::enable_if<std::is_floating_point<T>::value, T>::type
twice(T v) { return v + v; }

int main() {
    printf("int: %d\n", twice(21));
    printf("double: %.2f\n", twice(1.5));
    // twice("abc");   // 两个重载都不匹配 → 报错（信息很长）
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O0 sfinae.cpp -o sfinae && ./sfinae
# 预期：int: 42；double: 3.00
```

```bash
# 看错误信息有多长
cat > sfinae_err.cpp <<'EOF'
#include "sfinae.cpp"
int main() { auto x = twice("abc"); (void)x; return 0; }
EOF
g++ -std=c++14 -Wall -Wextra -O0 sfinae_err.cpp -o /tmp/x 2>&1 | head -12
# 预期：一大段 "no matching function" + enable_if 相关模板名——这就是 SFINAE 报错难读
```

### 第 2 步：C++17 `if constexpr` 替代重载

```bash
cat > ifce.cpp <<'EOF'
#include <cstdio>
#include <type_traits>

template <typename T>
T describe(T v) {
    if constexpr (std::is_integral<T>::value) {
        return v * 2;                       // 只有整数走这里
    } else {
        return v + v;                       // 浮点走这里
    }
}

int main() {
    printf("%d %.1f\n", describe(21), describe(1.5));
    return 0;
}
EOF
g++ -std=c++17 -Wall -Wextra -O0 ifce.cpp -o ifce && ./ifce
# 预期：42 3.0
```

### 第 3 步：C++20 concepts（版本够就跑）

```bash
cat > concepts.cpp <<'EOF'
#include <concepts>
#include <cstdio>
#include <string>

template <typename T>
concept Numeric = std::integral<T> || std::floating_point<T>;

template <Numeric T>
T twice(T v) { return v + v; }

template <typename T>
concept Named = requires(T t) {
    { t.name() } -> std::convertible_to<std::string>;
};

struct User {
    std::string n;
    std::string name() const { return n; }
};

template <Named T>
void hello(const T& t) { std::printf("你好 %s\n", t.name().c_str()); }

int main() {
    std::printf("%d %.1f\n", twice(21), twice(1.5));
    hello(User{"水冰月"});
    return 0;
}
EOF
g++ -std=c++20 -Wall -Wextra -O0 concepts.cpp -o concepts 2>&1 | head -5 && ./concepts
# 预期：42 3.0；你好 水冰月
# 若 g++ < 10：报 "concept" 相关语法错误 → 改用第 1 步 enable_if 版本
```

```bash
# concepts 的报错比 SFINAE 清楚得多
cat > concepts_err.cpp <<'EOF'
#include "concepts.cpp"
int main() { auto x = twice("abc"); (void)x; return 0; }
EOF
g++ -std=c++20 -Wall -Wextra -O0 concepts_err.cpp -o /tmp/y 2>&1 | head -8
# 预期：直接指出 "const char* 不满足 Numeric" —— 一眼看懂
```

| 方案 | 可读性 | 报错质量 | 版本 |
| --- | --- | --- | --- |
| `enable_if` | 差 | 极差 | C++11 |
| `if constexpr` | 中 | 中 | C++17 |
| `concepts` | 好 | 好 | C++20 |

### 第 4 步：量一下模板的编译代价

```bash
cat > heavy.cpp <<'EOF'
#include <cstdio>
#include <vector>
#include <map>
#include <string>
#include <algorithm>

template <typename T>
T sum(const std::vector<T>& v) { T s{}; for (auto& x : v) s += x; return s; }

int main() {
    std::vector<int> a{1,2,3};
    std::vector<long> b{1,2,3};
    std::vector<double> c{1,2,3};
    std::map<std::string,int> m{{"a",1}};
    std::sort(a.begin(), a.end());
    printf("%d %ld %.1f %zu\n", sum(a), sum(b), sum(c), m.size());
    return 0;
}
EOF
/usr/bin/time -f "编译耗时 %e 秒" g++ -std=c++14 -O0 heavy.cpp -o heavy 2>&1 | tail -1
./heavy
# 预期：能打印编译耗时；三类各自实例化一份 sum
```

**模板越多、类型越多，编译越慢**：这也是"用 `std::function` 换掉模板"在接口边界上常见的原因。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `undefined reference` 到模板 | 实现不在头文件 | 移进 `.h` 或显式实例化 |
| 报错几十行模板栈 | SFINAE 失败 | 用概念/`static_assert` 提前报 |
| 重载都不匹配 | 约束太严 | 逐条放开试 |
| 编译极慢 | 实例化爆炸 | 减少类型组合、非模板接口 |
| 二义性调用 | 两个重载同样匹配 | 加 `enable_if` 区分 |
| `concept` 语法报错 | g++ < 10 | 降级到 C++17/14 写法 |
| 偏特化函数模板 | 不支持 | 改类模板或重载 |

## 六、五个坑

1. **模板实现写 `.cpp`**
   现象：链接期 `undefined reference`。
   怎么避免：实现放头，或显式实例化。

2. **靠 SFINAE 做业务分支**
   现象：报错不可读、维护成本高。
   怎么避免：优先 `if constexpr`/concepts。

3. **对函数模板做偏特化**
   现象：编译报错。
   怎么避免：改成重载或类模板。

4. **`static_assert` 写在错误位置**
   现象：报错指向无关行。
   怎么避免：紧跟模板声明处。

5. **滥用模板导出接口**
   现象：使用者编译变慢、ABI 脆弱。
   怎么避免：边界用具体类型或类型擦除。

## 七、本章要点与练习

**要点**

- 模板是编译期代码生成，实例化在使用处；
- 实现要么进头文件，要么显式实例化；
- 特化分全特化/偏特化，函数模板只能全特化；
- `enable_if` 老、`if constexpr` 中、`concepts` 新；
- 模板越多编译越慢，接口边界要克制。

**练习**

1. 复现 `undefined reference` 到 `maxi<int>`，再用两种修法各修一次。
2. 给 `Stack<T>` 加 `top()` 不弹栈的接口，并写一个 `Stack<std::string>` 用例。
3. 用 `TypeName` 打印 `int`、`double`、`int*`、`const int*` 四种名字。
4. 用 `enable_if` 与 concepts 各写一遍 `twice`，比较报错行数。
5. 用 `/usr/bin/time` 比较 `heavy.cpp` 与"三个具体函数"版本的编译耗时。
