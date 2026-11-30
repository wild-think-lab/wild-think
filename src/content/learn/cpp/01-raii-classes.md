---
title: 从 C 到 C++：引用、类与 RAII
module: 入门篇
summary: 引用和指针差在哪、构造函数与析构函数到底谁调用、为什么 RAII 是 C++ 最重要的设计，讲透再写第一个类。
minutes: 50
---

## 一、先弄懂它是什么

**C++ 相对 C 的第一次跃迁：把"手动管理"变成"对象生命周期自动管理"，核心机制叫 RAII。**

```
RAII = Resource Acquisition Is Initialization
资源在构造时获取，在析构时释放；析构由作用域结束自动触发
```

```
C  ：malloc → 用 → 每个 return 分支前 free（漏一处就泄漏）
C++：File f("x"); → 用 → 出作用域自动 close（异常路径也安全）
```

**这是"为什么 C++ 更适合写复杂系统"的真正原因**，不是"有类"，而是"有确定析构时机"。

### 引用 vs 指针

| 维度 | 引用 `T&` | 指针 `T*` |
| --- | --- | --- |
| 能否为空 | 不能（必须绑定对象） | 可以（nullptr） |
| 能否改指向 | 不能（绑定后终身） | 能 |
| 语法 | 像对象本身 | 需要 `*` `->` |
| 典型用途 | 函数参数、避免拷贝 | 可空、可重绑定、数组遍历 |

```cpp
void inc(int& x) { ++x; }        // 调用处 inc(a)，无拷贝、不能传空
void inc(int* x) { if (x) ++*x; }// 调用处 inc(&a)，可传 nullptr
```

**判据**："参数不允许为空" → 用引用；"可能没有/需要换指向" → 用指针。

### 类的四件事

```
构造：分配 + 初始化（成员初始化列表才是真初始化，函数体里是赋值）
析构：释放；栈对象出作用域自动调用，堆对象 delete 时调用
拷贝：T b = a; 调拷贝构造（默认逐成员拷贝 → 指针会双重释放）
赋值：b = a;  调拷贝赋值
```

**"三法则"**：只要需要自定义析构/拷贝构造/拷贝赋值中的任何一个，通常三个都要。

### 对象在哪、谁负责销毁

```cpp
void f() {
    Widget w;              // 栈：出作用域自动析构
    Widget* p = new Widget;// 堆：必须 delete，否则泄漏
    auto sp = std::make_unique<Widget>(); // 堆但所有权明确：出作用域自动 delete
}
```

**这就是现代 C++ 的第一条纪律**：能用栈对象/智能指针，就不要裸 `new`。

### const 的三种位置（常被搞混）

```cpp
const int* p;        // 指向的内容不能改
int* const p;        // 指针本身不能改
const int* const p;  // 都不能改
int f() const;       // 成员函数不修改对象状态（可被 const 对象调用）
```

### 头文件与命名空间

```cpp
// widget.h
#pragma once
class Widget {
public:
    explicit Widget(int id);   // explicit 防隐式转换
    ~Widget();
    int id() const;
private:
    int id_;
};
```

**`explicit` 的作用**：阻止 `Widget w = 42;` 这种"悄悄构造"，避免类型转换意外。

## 二、动手：看见构造与析构的调用顺序

```cpp
// raii.cpp
#include <iostream>
#include <string>

struct Tracer {
    std::string name;
    explicit Tracer(std::string n) : name(std::move(n)) { std::cout << "ctor " << name << "\n"; }
    ~Tracer() { std::cout << "dtor " << name << "\n"; }
};

void may_throw(bool fail) {
    Tracer inner("inner");
    if (fail) throw std::runtime_error("boom");   // 异常也要析构
    std::cout << "after inner\n";
}

int main() {
    Tracer a("a");
    try { may_throw(true); } catch (const std::exception& e) { std::cout << "caught " << e.what() << "\n"; }
    std::cout << "main end\n";
}
```

```bash
g++ -std=c++17 -Wall -Wextra -o raii raii.cpp && ./raii
```

**预期**：`ctor a` → `ctor inner` → `dtor inner`（异常路径也执行）→ `caught boom` → `main end` → `dtor a`。

**这就是 RAII 的全部价值**：不管正常返回还是抛异常，资源一定释放。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 程序退出时崩溃在析构 | 对象已析构后又被使用 / 双重释放 | 拷贝语义、`delete` 位置 |
| 内存只涨不降 | 裸 `new` 没配对 `delete` | `valgrind`、ASan |
| 传参后原对象被改 | 用了引用而非 `const T&` | 参数签名 |
| 编译报 "no matching constructor" | `explicit` 阻止了隐式转换 | 显式构造调用 |
| 只改了一个成员，其它是垃圾 | 成员没进初始化列表 | 构造函数的 `: a(..), b(..)` |

## 四、五个坑

1. **在构造函数里申请资源、构造失败**：析构不会执行，资源泄漏 → 用 RAII 成员而非裸指针。
2. **默认拷贝一个持有指针的类**：两个对象指向同一块内存 → 双重释放。
3. **`delete` 后不置空**：悬垂指针；用智能指针替代。
4. **返回局部对象的引用**：悬垂引用，返回 `const T&` 只能是参数或成员。
5. **头文件里 `using namespace std;`**：污染所有包含者，尤其与 `std::size` 冲突。

## 五、检查清单

```
[ ] 资源一律用 RAII 包装（智能指针、容器、文件流）
[ ] 类若管理资源，同时定义析构/拷贝/赋值（或 `= delete`）
[ ] 单参数构造函数加 `explicit`
[ ] 只读参数用 `const T&`
[ ] 成员在初始化列表里初始化，不在函数体里赋值
[ ] 头文件不进 `using namespace`
```
