---
title: 智能指针与移动语义：现代 C++ 的资源纪律
module: 熟练篇
summary: unique_ptr 和 shared_ptr 各自解决什么、为什么循环引用会泄漏、std::move 到底搬走了什么，讲清再写代码。
minutes: 55
---

## 一、先弄懂它是什么

**现代 C++ 的资源纪律建立在两条规则上：**

```
① 所有权唯一时：std::unique_ptr（不可拷贝，只能移动）
② 所有权共享时：std::shared_ptr（引用计数，归零释放）
```

**注意"共享"的代价**：引用计数原子操作 + 对象与计数块分离分配 + 循环引用泄漏。**所以 unique_ptr 是默认，shared_ptr 是例外。**

### 三种指针的所有权模型

| 类型 | 所有权 | 开销 | 何时用 |
| --- | --- | --- | --- |
| `T*` / `T&` 裸指针 | 不拥有（观察者） | 0 | 只在函数参数/局部借用 |
| `unique_ptr<T>` | 唯一拥有 | 0（和裸指针同大小） | 默认选择 |
| `shared_ptr<T>` | 共享拥有 | 控制块 + 原子计数 | 确实需要多方共享生命周期 |
| `weak_ptr<T>` | 不拥有，可检测对象是否还活着 | 指向控制块 | 打破 shared_ptr 循环 |

### unique_ptr 的"只能移动"

```cpp
std::unique_ptr<Widget> a = std::make_unique<Widget>(1);
// std::unique_ptr<Widget> b = a;   // 编译错误：拷贝被 delete
std::unique_ptr<Widget> b = std::move(a);  // 移动：a 变空，所有权转给 b
if (!a) { /* a 已不再拥有对象 */ }
```

**这解释了"为什么工厂函数返回 unique_ptr 没问题"**：返回值优化 + 移动语义，不产生拷贝。

### shared_ptr 的引用计数与循环引用

```cpp
struct Node {
    std::shared_ptr<Node> next;   // 双向链表的经典错误
    std::shared_ptr<Node> prev;
};
// a->next = b; b->prev = a;  → 两个计数都至少 1，永远不归零 → 泄漏
```

正确做法：一个方向用 `weak_ptr`。

```cpp
struct Node {
    std::shared_ptr<Node> next;
    std::weak_ptr<Node> prev;     // 不增加计数
};
```

**判据**：`valgrind` 显示"still reachable"但程序结束后对象未析构 → 找循环引用。

### 移动语义到底做了什么

```
移动 = 把资源（指针/缓冲）从源对象"偷"过来，源对象置为有效但空状态
不移动 = 拷贝，深复制资源
```

```cpp
class Buffer {
public:
    Buffer(Buffer&& o) noexcept : data_(o.data_), size_(o.size_) { o.data_=nullptr; o.size_=0; }
    Buffer& operator=(Buffer&& o) noexcept { /* 释放自己、接管 o */ }
private:
    char* data_; size_t size_;
};
```

**`noexcept` 为什么重要**：vector 扩容时若移动构造不是 `noexcept`，标准库会退回拷贝（强异常保证），性能直接掉一个量级。

### std::move 的真实含义

```
std::move(x) 不做任何移动，只是把 x 转成右值引用（允许被移动）
真正搬东西的是移动构造/移动赋值
```

```cpp
std::string s = "hello";
std::string t = std::move(s);   // t 接管缓冲，s 处于"有效但未指定"状态
// 对 s 只能赋值或销毁，不要再读它的内容
```

### make_unique / make_shared 优于 new

```
std::make_unique<T>(args)  → 异常安全、类型只写一次
std::make_shared<T>(args)  → 一次分配（对象 + 控制块），更快
```

例外：需要自定义删除器时用 `unique_ptr<T, Deleter>` 显式构造。

## 二、动手：看见泄漏与循环引用

```cpp
// smart.cpp
#include <memory>
#include <iostream>
#include <string>

struct Node {
    std::string name;
    std::shared_ptr<Node> next;
    std::weak_ptr<Node> prev;
    explicit Node(std::string n) : name(std::move(n)) { std::cout << "ctor " << name << "\n"; }
    ~Node() { std::cout << "dtor " << name << "\n"; }
};

int main() {
    auto a = std::make_shared<Node>("a");
    auto b = std::make_shared<Node>("b");
    a->next = b;
    b->prev = a;                 // weak：不增加计数
    std::cout << "use_count a=" << a.use_count() << " b=" << b.use_count() << "\n";
    a.reset();                   // a 计数归零 → 析构 a
    std::cout << "after reset a\n";
}
```

```bash
g++ -std=c++17 -Wall -o smart smart.cpp && ./smart
```

**观察点**：把 `prev` 改成 `shared_ptr` 再跑一次 → 两个对象都不析构（进程退出前没有任何 `dtor`），这就是循环引用泄漏的现场。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 退出时没有析构日志 | 循环引用（shared_ptr 互指） | 把一侧改 `weak_ptr` |
| `use_count` 一直不降 | 有多处 shared_ptr 副本被持有 | 排查闭包/容器里的副本 |
| unique_ptr 编译报"use of deleted function" | 试图拷贝而非移动 | 改 `std::move` 或传引用 |
| 容器扩容后性能骤降 | 移动构造非 `noexcept` | 给移动构造/赋值加 `noexcept` |
| `std::move` 之后读到空数据 | 移动后源对象状态未定义 | 移后只用赋值/析构 |
| 自定义删除器后内存不释放 | 删除器写错/未调用 | 检查 deleter 实现 |

## 四、五个坑

1. **默认就用 shared_ptr**：原子计数 + 控制块开销，且掩盖所有权设计。
2. **用 `std::move` 传参却没接受右值引用**：白转一场，还是拷贝。
3. **移动后继续读源对象**：内容是"有效但未指定"，读到的可能是空。
4. **在头文件里 `std::move` 返回值**：阻止 NRVO（返回值优化），反而更慢。
5. **shared_ptr 与裸指针混用**：同一对象被两个 shared_ptr 独立管理 → 双重释放。

## 五、检查清单

```
[ ] 默认 unique_ptr，确需共享才 shared_ptr
[ ] 双向关系一侧用 weak_ptr
[ ] 移动构造/移动赋值标 noexcept
[ ] 不在 return 语句里对局部对象用 std::move
[ ] 对象创建统一用 make_unique/make_shared
[ ] 用 ASan/valgrind 验证"退出时全部析构"
```
