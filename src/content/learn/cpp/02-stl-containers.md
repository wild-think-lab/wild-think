---
title: STL 容器与迭代器：选对容器就赢一半
module: 熟练篇
summary: vector 为什么扩容会失效引用、map 为什么有序、unordered_map 为什么快但怕哈希攻击，先讲清结构再谈用法。
minutes: 55
---

## 一、先弄懂它是什么

**STL 容器就是"用不同数据结构实现的一组箱子"，选择依据是访问模式，不是"听说哪个快"。**

| 容器 | 底层结构 | 查找 | 插入/删除 | 内存 | 典型场景 |
| --- | --- | --- | --- | --- | --- |
| `vector` | 连续数组 | 下标 O(1)，查找 O(n) | 尾部均摊 O(1)，中间 O(n) | 紧凑、缓存友好 | 顺序遍历、栈、批量数据 |
| `deque` | 分段连续 | 下标 O(1)（两段间接） | 头尾 O(1) | 稍大 | 双端队列 |
| `list` | 双向链表 | O(n) | 已知位置 O(1) | 每节点两次指针 | 频繁中间插入 |
| `map` | 红黑树 | O(log n) | O(log n) | 每节点有颜色/指针 | 需要有序遍历、范围查询 |
| `unordered_map` | 哈希表 | 均摊 O(1)，最坏 O(n) | 均摊 O(1) | 桶 + 链/开地址 | 纯查表、无顺序要求 |
| `set` / `unordered_set` | 同上，仅键 | 同上 | 同上 | 同上 | 去重、存在性判断 |

**判据**：

```
要"按 key 有序遍历 / 找区间" → map / set
要"纯查表、不在乎顺序"       → unordered_map / unordered_set
数据量小（< 100）            → vector 线性扫往往比 map 更快（缓存友好）
```

### vector 的三个关键事实

```
① 容量 capacity ≥ 大小 size；扩容通常 1.5~2 倍，重新分配 + 搬移全部元素
② 扩容后所有迭代器、指针、引用全部失效 → 这是最经典的踩坑
③ reserve(n) 预留容量，避免多次搬移；shrink_to_fit 只是请求，不保证
```

```cpp
std::vector<int> v;
v.reserve(1000);
for (int i = 0; i < 1000; ++i) v.push_back(i);   // 不再扩容，无搬移
```

### map 与 unordered_map 的本质差别

```
map：红黑树，有序，O(log n)，节点分散在堆上（缓存不友好）
unordered_map：桶数组 + 链/开地址，无序，均摊 O(1)，最坏退化 O(n)（哈希碰撞）
```

**哈希攻击**：构造大量同哈希键，把 O(1) 打成 O(n)，这是真实存在的拒绝服务面。所以不可信输入做 key 时要有防护（限长、加盐哈希）。

### 迭代器失效规则（必须记）

```
vector：插入/删除导致扩容或位置变化 → 之后所有迭代器失效
deque：中间插入删除 → 全部失效；两端插入 → 迭代器失效但引用可能仍有效
list/map/set：只有被删除元素的迭代器失效，其它仍有效
```

**正确删除写法**：

```cpp
for (auto it = v.begin(); it != v.end(); ) {
    if (*it % 2 == 0) it = v.erase(it);   // erase 返回下一个有效迭代器
    else ++it;
}
```

### 算法与容器的配合

```cpp
#include <algorithm>
std::sort(v.begin(), v.end());                     // 随机访问容器才能用
std::find(v.begin(), v.end(), 42);                 // 线性
std::lower_bound(v.begin(), v.end(), 42);          // 需已排序，O(log n)
std::accumulate(v.begin(), v.end(), 0);            // <numeric>
```

## 二、动手：看见扩容、失效与性能差

```cpp
// containers.cpp
#include <vector>
#include <map>
#include <unordered_map>
#include <iostream>
#include <chrono>

int main() {
    std::vector<int> v;
    std::cout << "cap0=" << v.capacity() << " size0=" << v.size() << "\n";
    for (int i = 0; i < 20; ++i) {
        v.push_back(i);
        std::cout << i << ": cap=" << v.capacity() << " size=" << v.size() << "\n";
    }

    auto t1 = std::chrono::steady_clock::now();
    std::map<int,int> m; for (int i=0;i<200000;i++) m[i]=i;
    auto t2 = std::chrono::steady_clock::now();
    std::unordered_map<int,int> um; for (int i=0;i<200000;i++) um[i]=i;
    auto t3 = std::chrono::steady_clock::now();
    std::cout << "map insert ms=" << std::chrono::duration_cast<std::chrono::milliseconds>(t2-t1).count()
              << " unordered ms=" << std::chrono::duration_cast<std::chrono::milliseconds>(t3-t2).count() << "\n";
}
```

```bash
g++ -std=c++17 -O2 -Wall -o containers containers.cpp && ./containers
```

**观察点**：capacity 在 1→2→4→8→16→32 跳变（说明扩容是倍增而非逐个）；`map` 插入明显慢于 `unordered_map`（树 vs 哈希 + 缓存局部性）。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 循环里 `push_back` 后崩溃 | 扩容导致迭代器/引用失效 | 迭代器失效规则、改用下标 |
| 内存占用是数据的 2 倍 | 扩容后容量未回落 | `capacity()`、`shrink_to_fit` |
| `unordered_map` 偶发变慢 | 哈希碰撞/负载因子过高 | `load_factor()`、`reserve` |
| 遍历 map 顺序与插入顺序不同 | map 按 key 排序，非插入序 | 需要插入序用 `vector<pair>` |
| 删除元素后遍历出错 | erase 后旧迭代器失效 | 用 `it = erase(it)` 写法 |
| 大量小数据用 map 反而慢 | 节点分配与缓存不友好 | 换 `vector` + 二分 |

## 四、五个坑

1. **在范围 for 里增删元素**：`for (auto& x : v) v.push_back(...)` 直接 UB。
2. **保存 vector 元素的指针/引用不放**：扩容后全部悬垂。
3. **`operator[]` 不做越界检查**：用 `at()` 学习期，用 `[]` 但自己保证。
4. **`unordered_map` 用字符串 key 不 reserve**：反复 rehash，性能抖。
5. **把 `map` 当有序数组用还频繁遍历**：树遍历的缓存开销很大。

## 五、检查清单

```
[ ] 按访问模式选容器，写下选择理由
[ ] 已知规模先用 reserve 预留容量
[ ] 删除一律用"erase 返回值"续迭代
[ ] 不长期保存 vector 元素地址
[ ] 不可信 key 有长度/哈希防护
[ ] 热点路径用 benchmark 验证，不靠直觉
```
