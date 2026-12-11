---
title: 从 C 到 C++：引用、类与 RAII
module: 入门篇
summary: 引用和指针差在哪、构造函数与析构函数到底谁调用、为什么 RAII 是 C++ 最重要的设计，讲透再写第一个类。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cpp」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**C++ 相对 C 的第一次跃迁：把"手动管理"变成"对象生命周期自动管理"，核心机制叫 RAII。** 这一章讲引用与指针、构造析构顺序、拷贝与移动、`unique_ptr` 的 RAII 价值与 Rule of Five；C 的内存分区与指针在 C 内存那一章，这里不展开。

```
RAII = Resource Acquisition Is Initialization
资源在构造时获取，在析构时释放；析构由作用域结束自动触发
```

```
C  ：malloc → 用 → 每个 return 分支前 free（漏一处就泄漏）
C++：File f("x"); → 用 → 出作用域自动 close（异常路径也安全）
```

这是"为什么 C++ 适合写复杂系统"的真正原因：不是有类，而是有确定的析构时机。

### 引用 vs 指针

| 维度 | 引用 `T&` | 指针 `T*` |
| --- | --- | --- |
| 能否为空 | 不能，必须绑定对象 | 可以，nullptr |
| 能否改指向 | 不能，绑定后终身 | 能 |
| 语法 | 像对象本身 | 需要 `*` `->` |
| 典型用途 | 函数参数、避免拷贝 | 可空、可重绑定、数组遍历 |

```cpp
void inc(int& x) { ++x; }          // 调用 inc(a)，无拷贝、不能传空
void inc(int* x) { if (x) ++*x; }  // 调用 inc(&a)，可传 nullptr
```

判据：参数不允许为空用引用；可能没有或需要换指向用指针。

### 构造与析构顺序

```
构造：先按声明顺序构造基类，再构造成员，最后执行构造函数体
析构：与构造严格相反——先函数体，再成员逆序，最后基类
栈对象出作用域自动析构；堆对象 delete 时析构
```

成员初始化列表才是真初始化，函数体里是赋值；const 成员与引用成员必须在初始化列表里绑定。

### 拷贝与移动

```
拷贝：T b = a; 调拷贝构造，默认逐成员拷贝；持有裸指针会双重释放
赋值：b = a; 调拷贝赋值
移动：把资源所有权转走，源对象置空，避免深拷贝
```

持有资源的类，默认逐成员拷贝会让两个对象指向同一块内存。移动语义用 `T(T&&)` 与 `std::move`，转移堆资源而不复制。

### Rule of Five

一个类需要自定义析构时，通常五个都要明确：析构、拷贝构造、拷贝赋值、移动构造、移动赋值。不需要拷贝就 `= delete`，需要值语义就成对实现拷贝与移动。

```cpp
class Buffer {
public:
    Buffer(size_t n) : data_(new int[n]) {}
    ~Buffer() { delete[] data_; }
    Buffer(const Buffer&) = delete;
    Buffer& operator=(const Buffer&) = delete;
    Buffer(Buffer&&) noexcept = default;
    Buffer& operator=(Buffer&&) noexcept = default;
private:
    int* data_;
};
```

### unique_ptr 的 RAII 价值

```cpp
void f() {
    Widget w;                              // 栈：出作用域自动析构
    Widget* p = new Widget;                // 堆：必须 delete，否则泄漏
    auto sp = std::make_unique<Widget>();  // 堆但所有权明确，出作用域自动 delete
}
```

`unique_ptr` 独占所有权，不可拷贝、可移动；出作用域自动 `delete`，异常路径也安全。现代 C++ 第一条纪律：能用栈对象或智能指针，就不要裸 `new`。

### const 的位置

```cpp
const int* p;        // 指向的内容不能改
int* const p;        // 指针本身不能改
const int* const p;  // 都不能改
int f() const;       // 成员函数不修改对象状态
```

一套合格的 C++ 入门理解与一套不合格的，差别在生命周期清楚、拷贝移动有数、所有权明确：

- 合格：资源走 RAII，构造析构顺序清楚，持有资源的类成对处理五法则，独占所有权用 unique_ptr。
- 不合格：裸 new 不配对 delete，默认拷贝持有指针的类，返回局部对象引用，成员在函数体里赋值。

**底线：资源用 RAII 包装；构造析构顺序相反；持有资源成对实现五法则；独占用 unique_ptr；只读参数用 const T&；成员进初始化列表。**

## 二、动手：看见构造与析构的调用顺序

1. 写一段带追踪的示例，覆盖正常与异常路径：

```cpp
// raii.cpp
#include <iostream>
#include <string>
#include <stdexcept>

struct Tracer {
    std::string name;
    explicit Tracer(std::string n) : name(std::move(n)) { std::cout << "ctor " << name << "\n"; }
    ~Tracer() { std::cout << "dtor " << name << "\n"; }
};

void may_throw(bool fail) {
    Tracer inner("inner");
    if (fail) throw std::runtime_error("boom");
    std::cout << "after inner\n";
}

int main() {
    Tracer a("a");
    try { may_throw(true); } catch (const std::exception& e) { std::cout << "caught " << e.what() << "\n"; }
    std::cout << "main end\n";
}
```

2. 编译运行，对照析构顺序：

```
$ g++ -std=c++17 -Wall -Wextra -o raii raii.cpp && ./raii
ctor a
ctor inner
dtor inner
caught boom
main end
dtor a
```

预期：`ctor a` → `ctor inner` → 异常路径下 `dtor inner` 仍执行 → `caught boom` → `main end` → `dtor a`。析构与构造逆序，异常也不例外，这就是 RAII 的价值。

3. 验证 Rule of Five 被编译器检查：把上面 `Buffer` 的拷贝声明保留，尝试拷贝：

```cpp
Buffer a(10);
Buffer b = a;   // 编译期错误
```

```
$ g++ -std=c++17 -Wall -Wextra -o buf buf.cpp
error: use of deleted function 'Buffer::Buffer(const Buffer&)'
```

预期：拷贝构造被 `= delete` 后，编译期即报错，不会等到运行时双重释放；需要值语义时再成对实现拷贝与移动。

4. 用 `unique_ptr` 管理堆对象，确认无需手写 delete：

```cpp
auto sp = std::make_unique<Tracer>("heap");
// 出作用域自动析构，无需 delete sp.get()
```

预期：离开作用域打印 `dtor heap`；函数提前返回或抛异常，析构同样触发。

**演练要求**：构造析构顺序能从输出对上；拷贝与移动语义分得清；持有资源的类五法则明确；unique_ptr 独占所有权；只读参数用 const T&；成员进初始化列表。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 退出时崩在析构 | 对象析构后又被使用或双重释放 | 拷贝语义与 delete 位置 |
| 内存只涨不降 | 裸 new 没配对 delete | valgrind 与 ASan 报告 |
| 传参后原对象被改 | 用了非 const 引用 | 参数签名是否 const T& |
| 编译报 no matching constructor | explicit 阻止隐式转换 | 是否应显式构造调用 |
| 部分成员是垃圾值 | 成员没进初始化列表 | 构造函数初始化列表 |
| 两个对象释放同一块内存 | 默认逐成员拷贝持有指针 | 五法则是否成对实现 |
| 移动后源对象被继续使用 | 移动后未置空/未识别所有权转移 | 移动构造与赋值实现 |
| 头文件改动引发重编译混乱 | 头文件暴露实现细节 | 声明与定义分离、前置声明 |

## 四、五个坑

1. **构造函数里申请裸资源且可能失败**
   现象：构造抛异常时析构不执行，资源泄漏。
   原因：裸指针资源不在 RAII 管理内。
   怎么避免：资源用智能指针或 RAII 成员持有，构造失败由成员析构兜底。

2. **默认拷贝持有指针的类**
   现象：两个对象指向同一块内存，析构时双重释放。
   原因：默认拷贝逐成员复制地址。
   怎么避免：成对实现拷贝/移动，或删除拷贝，明确所有权语义。

3. **裸 new 后 delete 不置空**
   现象：delete 后留下悬垂指针，后续误用。
   原因：所有权靠手工维护。
   怎么避免：用 unique_ptr/shared_ptr 替代裸指针，删除裸 new。

4. **返回局部对象的引用**
   现象：引用绑定到已析构的局部对象，悬垂。
   原因：局部对象出作用域销毁。
   怎么避免：返回值或 `const T&` 只绑定参数/成员，不返回局部引用。

5. **头文件里 using namespace std**
   现象：污染所有包含者，名字冲突。
   原因：头文件把命名空间扩散到下游。
   怎么避免：头文件用全限定名，using namespace 只放实现文件。

## 五、检查清单

```
[ ] 资源一律用 RAII 包装（智能指针、容器、文件流）
[ ] 构造析构顺序与逆序说得清
[ ] 成员在初始化列表初始化，不在函数体赋值
[ ] 管理资源的类成对实现或删除五法则
[ ] 独占所有权用 unique_ptr，不裸 new
[ ] 单参数构造函数加 explicit
[ ] 只读参数用 const T&
[ ] 移动后不再使用源对象
[ ] 头文件不进 using namespace
[ ] 编译带 -Wall -Wextra 并处理告警
```
