---
title: 智能指针与移动语义：现代 C++ 的资源纪律
module: 熟练篇
summary: unique_ptr 和 shared_ptr 各自解决什么、为什么循环引用会泄漏、std::move 到底搬走了什么，讲清再写代码。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cpp」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

裸 new 出来的对象，忘记 delete 就泄漏，异常提前返回也会跳过释放。智能指针把资源生命周期交给对象析构来管：指针离开作用域时自动释放内存。这一章讲两种所有权模型、循环引用怎么破、移动语义到底搬了什么，以及创建对象的推荐写法；类与 RAII 的基础在前面那一章。

### unique_ptr：独占所有权

`unique_ptr` 独占所指对象，同一时刻只有一个 unique_ptr 拥有它；不能拷贝，只能移动把所有权交出去。它零额外开销，表达"这块资源归我管"的语义。函数要把对象交出去，就返回 unique_ptr 或用移动转移；需要共享再考虑 shared_ptr。

### shared_ptr：共享与引用计数

`shared_ptr` 内部维护引用计数，多个指针共享同一对象；计数归零时释放对象。适合所有权不唯一、多处共同持有的场景。代价是计数维护有开销，控制块单独分配；拷贝 shared_ptr 会增加计数，离开作用域减计数。不要把同一裸指针交给两个 shared_ptr，否则计数各自独立，会重复释放。

### weak_ptr：打破循环引用

两个对象互相用 shared_ptr 持有对方，计数永远不归零，形成循环引用泄漏。`weak_ptr` 是不增加计数的弱引用，需要用时 `lock()` 提升为 shared_ptr，对象已销毁则为空。父子、互相回调这类关系，一方用 weak_ptr 断开环。

### 移动构造与 std::move 的真实效果

`std::move` 不搬任何数据，它只是把对象标记为可被移动；真正搬运由移动构造函数或移动赋值完成，通常是偷取内部指针、把源对象置空。移动避免深拷贝大对象。对基本类型 move 没有额外收益；源对象被移动后处于有效但未指定状态，不要再使用。

### make_shared 与裸 new 的差别

`make_shared<T>(...)` 一次分配对象与控制块，计数与对象在同一块内存，缓存友好、少一次分配；`shared_ptr<T>(new T(...))` 对象与控制块分两次分配。优先用 make_shared；需要自定义删除器或对象与控制块生命周期分离时才用裸 new 构造。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 所有权 | 谁负责释放这块资源 |
| unique_ptr | 独占持有，不可拷贝只能移动 |
| shared_ptr | 共享持有，引用计数归零释放 |
| 引用计数 | 记录共享指针个数，归零时析构对象 |
| weak_ptr | 弱引用不增计数，lock 后临时提升 |
| 循环引用 | 双方强引用互持，计数不归零泄漏 |
| 移动语义 | 偷取内部资源而非深拷贝 |
| make_shared | 一次分配对象与控制块的推荐写法 |

合格资源纪律与凑出来的，差别在所有权清晰、共享才用计数、环用 weak 断开、移动不深拷贝：

- 合格：独占用 unique_ptr，共享用 shared_ptr，环用 weak_ptr，大对象移动转移，对象用 make_shared 创建。
- 不合格：裸 new 手动 delete，同一裸指针交两个 shared_ptr，互相 shared 成环，大对象到处深拷贝。

**底线：独占 unique、共享 shared、破环 weak；std::move 只是标记可移动；源对象移动后别再用；优先 make_shared。**

## 二、动手：看见泄漏与循环引用

1. 用 unique_ptr 独占并转移所有权：

```cpp
#include <memory>
#include <iostream>

std::unique_ptr<int> make() {
    auto p = std::make_unique<int>(42);
    return p;  // 移动交出所有权
}

int main() {
    auto a = make();
    // auto b = a;  // 错误：unique_ptr 不可拷贝
    std::cout << *a << "\n";
}
// 预期：所有权随返回值移动，离开作用域自动释放；拷贝会编译报错
```

想拷贝独占指针就是语义错误；需要共享再换成 shared_ptr。

2. 用 shared_ptr 看引用计数：

```cpp
auto sp = std::make_shared<Node>();
std::cout << sp.use_count() << "\n";  // 1
auto copy = sp;
std::cout << sp.use_count() << "\n";  // 2
// 离开作用域计数递减，归零析构
```

拷贝增加计数，离开作用域减少；计数长期不降说明有地方一直持有。

3. 复现并打破循环引用：

```cpp
struct Node {
    std::shared_ptr<Node> other;
    std::weak_ptr<Node> weak;
};

auto a = std::make_shared<Node>();
auto b = std::make_shared<Node>();
a->other = b;
b->weak = a;  // 一方用 weak_ptr，不增加 a 的计数
// 预期：weak 一侧不形成环，作用域结束后对象能正常释放
```

双方都用 shared_ptr 互持会泄漏；把其中一方改成 weak_ptr，需要访问时 lock 提升。

4. 看移动如何偷资源：

```cpp
std::vector<int> big(1000, 1);
std::vector<int> moved = std::move(big);
// 预期：moved 接管内部数组，big 置空，不拷贝 1000 个元素
```

移动后不要再读 `big`；它处于有效但未指定状态。

5. 对比创建方式：

```cpp
auto p1 = std::make_shared<Thing>(args);        // 对象与控制块一次分配
std::shared_ptr<Thing> p2(new Thing(args));    // 两次分配，一般不推荐
```

无特殊删除器需求时优先 make_shared；裸 new 构造 shared_ptr 只在需要自定义删除器等场景使用。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 对象用完内存不释放 | 双方 shared_ptr 互持成环 | 查互相持有关系，一方改 weak_ptr |
| 编译报 unique_ptr 不可拷贝 | 试图复制独占指针 | 用 std::move 转移所有权，或改 shared_ptr |
| 重复释放或堆损坏 | 同一裸指针交给多个 shared_ptr | 始终用智能指针持有，不再手动包裸指针 |
| use_count 一直不降 | 某处长期持有 shared_ptr | 查找缓存、容器或回调里未释放的引用 |
| 移动后源对象读到空值 | 移动后又使用了被偷资源的源对象 | 移动后不再访问源对象 |
| 大对象传参发生深拷贝 | 按值传大容器未用移动或引用 | 优先传引用，返回时移动转移 |
| shared_ptr 分配次数偏多 | 用裸 new 构造，对象与控制块分开 | 改用 make_shared 一次分配 |
| weak_ptr 提升为空 | 所指对象已销毁 | lock 前先判断是否有效，不假设对象存活 |

## 四、五个坑

1. **两个 shared_ptr 互持成环**
   现象：对象离开作用域后计数不归零，内存持续增长。
   原因：双方强引用对方，互相拖住不肯析构。
   怎么避免：父子或回调关系一方用 weak_ptr，访问前 lock 提升并判空。

2. **同一裸指针包两个 shared_ptr**
   现象：析构时重复释放，堆损坏崩溃。
   原因：两个 shared_ptr 各自维护独立计数，都认为自己负责释放。
   怎么避免：对象从一开始就交给智能指针管理，不把裸指针反复包装。

3. **拷贝独占的 unique_ptr**
   现象：编译报错，提示删除了拷贝构造。
   原因：unique_ptr 语义是独占，禁止拷贝。
   怎么避免：用 std::move 转移所有权，确需共享再换 shared_ptr。

4. **移动后继续使用源对象**
   现象：move 之后读源容器得到空或未定义值。
   原因：内部资源已被偷走，源对象处于未指定状态。
   怎么避免：移动后不再访问源对象，需要保留就先拷贝。

5. **大对象到处按值拷贝**
   现象：传参返回时频繁深拷贝，性能差。
   原因：没利用移动语义，也没传引用。
   怎么避免：需要修改传引用，所有权转移用移动，大容器避免按值传。

## 五、检查清单

```
[ ] 说得出 unique_ptr 独占、shared_ptr 共享的所有权差别
[ ] 知道 unique_ptr 不可拷贝，只能 std::move 转移
[ ] 理解 shared_ptr 引用计数增减与归零析构
[ ] 认得循环引用成因，会用 weak_ptr 断开并 lock 提升
[ ] 知道 weak_ptr 不增加计数，提升前要判空
[ ] 理解 std::move 只是标记可移动，真正搬运靠移动构造
[ ] 知道移动后源对象不可再使用
[ ] 会用 make_shared 创建对象，理解它与裸 new 的分配差别
[ ] 不会把同一裸指针交给多个 shared_ptr
[ ] 有练习目录，敢写一对互持对象观察泄漏再改成 weak_ptr
```
