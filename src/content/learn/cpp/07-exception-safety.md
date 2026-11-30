---
title: 异常安全与错误码：保证级别与 noexcept
module: 进阶篇
summary: 三级异常保证、副本交换强保证、构造抛异常后果、noexcept 如何影响扩容时的移动与拷贝选择。
minutes: 55
---

## 一、先弄懂它是什么

**异常安全保证描述的是"抛异常后对象和程序处于什么状态"，而不是"代码里写没写 try"。**

一段代码抛不抛异常是事实，抛出之后留下什么状态才是异常安全要回答的问题。同一段操作，同样没有 try，不同实现可能给用户留下完全不同的承诺级别。

### 三级异常保证

| 级别 | 含义 | 典型实现 |
| --- | --- | --- |
| 不抛（nothrow） | 承诺不抛异常 | 析构、swap、标了 noexcept 的函数 |
| 基本保证 | 对象仍有效、资源不泄漏，值未指定 | 操作后回滚到内部一致状态 |
| 强保证 | 要么成功，要么回滚到调用前状态，无副作用 | copy-and-swap |

**判据**：如果一个操作中途失败，调用方还能继续使用这个对象，只是内容不确定，属于基本保证；如果调用方要求"失败就当没发生过"，那就必须强保证。

### copy-and-swap 如何拿到强保证

```
① 在本地副本上构造 / 修改，失败就地销毁副本，原对象不动
② 副本就绪后，用 swap 把副本提交给原对象
③ swap 通常是 noexcept，提交步骤不引入新异常
```

强保证的关键是"改动先落在副本上"：任何构造、解析、校验失败都只毁掉副本，原对象始终完好；最后一步交换是轻量、不抛的操作。直接在原对象上边改边提交，中途失败就只能停在半完成状态，给不出强保证。

### 构造函数抛异常的后果

```
构造函数抛出 → 对象不存在，析构函数不会对该对象执行
已构造的基类子对象与成员 → 各自按逆序析构
未完成构造的部分 → 不会留下需要你手动清理的指针
```

**边界**：不要指望在构造函数抛异常后靠自己写的析构收尾——那个对象从一开始就没成功存在。资源获取应交给 RAII 成员，构造失败时成员析构链会自动回收；把裸指针与手动释放写进构造函数，恰恰会在这条路径上泄漏。

### noexcept 如何影响容器扩容

`std::vector` 扩容要把旧元素搬到新缓冲。标准库为守住强保证做了一条规则：**移动构造不是 noexcept 时，扩容退回拷贝；只有移动构造标了 noexcept，才允许用 move。**

```
move 是 noexcept  →  扩容用 move，旧对象被移空
move 缺 noexcept →  扩容怕移动中途抛异常留下半完成状态，退回 copy
```

这也是移动构造/移动赋值一定要标 `noexcept` 的直接原因：缺一个标注，热点容器扩容就从 move 退化成 copy，性能掉一档。析构函数在 C++11 起默认隐式 noexcept；普通成员函数是否标 noexcept，要按"会不会在不该抛的路径上被调用"判断。

### 错误码与异常的取舍

| 场景 | 倾向错误码 | 倾向异常 |
| --- | --- | --- |
| 热路径 / 高频调用 | 检查返回值，避免展开成本 | 流程清晰、失败少见 |
| 嵌入式 / 资源受限 | 无运行时展开，栈可控 | — |
| 跨 C ABI 边界 | 异常不能穿过 C 边界 | — |
| 业务流程复杂、分支多 | 错误层层上抛会漏检 | 异常自动绕过正常路径 |
| 库接口设计 | 错误码必须在 API 层文档化 | 可集中在边界转换为错误码 |

**判据**：异常适合"正常流程与失败流程分离"；错误码适合"失败是常态、调用方必须当场处理"。跨模块边界时常见做法是：内部用异常，边界统一翻译成错误码或状态对象。

### ABI 与 -fno-exceptions 的限制

关闭异常后（`-fno-exceptions`），`throw` 会直接终止程序，栈展开不可用；异常类型在不同 ABI 上不兼容（Itanium 与 MSVC 的展开机制不同），跨库传递异常对象要格外谨慎。**边界陈述**：

- 析构函数不要抛异常，否则栈展开途中二次抛异常会直接终止。
- `noexcept` 是编译期承诺，违反承诺触发 `std::terminate`，不是可恢复错误。
- 错误码路径要防漏检：返回值被忽略比异常被漏 catch 更隐蔽。
- 把异常限制在模块内部，跨库接口不要依赖异常类型传播。

## 二、动手：观察 noexcept 缺失导致扩容退回拷贝

```cpp
// exc_safety.cpp（C++17）
#include <iostream>
#include <vector>
#include <string>

static long g_copies = 0, g_moves = 0;

struct Good {
    std::string name;
    explicit Good(std::string n) : name(std::move(n)) {}
    Good(const Good& o) : name(o.name) { ++g_copies; }
    Good(Good&& o) noexcept : name(std::move(o.name)) { ++g_moves; }
};

struct Bad {
    std::string name;
    explicit Bad(std::string n) : name(std::move(n)) {}
    Bad(const Bad& o) : name(o.name) { ++g_copies; }
    Bad(Bad&& o) : name(std::move(o.name)) { ++g_moves; }  // 缺 noexcept
};

int main() {
    g_copies = g_moves = 0;
    std::vector<Good> v;
    v.reserve(1);
    v.emplace_back("a");
    v.emplace_back("b");   // 扩容：move 为 noexcept → 走 move
    std::cout << "Good: copies=" << g_copies << " moves=" << g_moves << "\n";

    g_copies = g_moves = 0;
    std::vector<Bad> w;
    w.reserve(1);
    w.emplace_back("a");
    w.emplace_back("b");  // 扩容：move 非 noexcept → 退回 copy
    std::cout << "Bad:  copies=" << g_copies << " moves=" << g_moves << "\n";
}
```

编译与运行：

```bash
g++ -std=c++17 -Wall -o exc_safety exc_safety.cpp && ./exc_safety
```

**观察点**：`Good` 行 `moves` 上升、`copies` 为 0；`Bad` 行 `copies` 上升——移动构造缺 `noexcept` 时，标准库为守住强保证把扩容退回了拷贝。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 扩容后性能骤降 | 移动构造非 noexcept，容器退回拷贝 | 给 move ctor / move assign 加 noexcept |
| 构造失败后对象状态悬空 | 构造里手动管资源，析构未被调用 | 资源改成 RAII 成员，删掉裸指针释放 |
| 栈展开途中程序终止 | 析构函数或 noexcept 函数里抛了异常 | 查抛异常路径上的析构与 noexcept 标注 |
| 接口错误被悄悄忽略 | 返回值错误码没有强制检查 | 包装结果类型或加编译期检查 |
| 跨库调用崩溃在异常边界 | 异常类型穿过不兼容 ABI | 边界统一转错误码，不传异常对象 |
| 改了 copy 后强保证失效 | 直接在原对象上边改边提交 | 按 copy-and-swap 先改副本再交换 |

## 四、五个坑

1. **在析构函数里抛异常**：栈展开途中二次抛异常直接 terminate，析构只做回收不做业务失败处理。
2. **移动构造忘标 noexcept**：容器扩容退回拷贝，热点路径性能掉一档，还不容易从报错看出来。
3. **指望构造函数抛异常后自己收尾**：对象从未存在，析构不会执行；资源必须靠成员 RAII 回收。
4. **把异常当正常返回值用**：高频路径靠异常传"没找到"之类常态结果，展开成本不可忽视。
5. **在 `-fno-exceptions` 构建里保留 throw**：编译期不报错，运行到抛点直接终止程序。

## 五、检查清单

```text
[ ] 析构函数不抛异常，普通 noexcept 承诺与实际实现一致
[ ] 移动构造与移动赋值标了 noexcept
[ ] 需要强保证的操作按 copy-and-swap 落地
[ ] 构造函数不裸管资源，失败路径由成员析构回收
[ ] 跨库接口以错误码或状态对象返回，不传异常类型
[ ] 明确哪些路径用异常、哪些路径用错误码，并在边界统一转换
```
