---
title: STL 容器与迭代器：选对容器就赢一半（手把手）
module: 基础篇
summary: 从"为什么往 vector 中间插 10 万条慢到卡死"讲起，先讲清三大容器族（顺序/关联/哈希）的复杂度与适用场景，再动手测 vector 与 list 的首插尾插、用 map 与 unordered_map 跑同一批数据比速度、踩一次迭代器失效、用 erase-remove 正确删元素，最后给出"按需求选容器"的决策表与三条铁律。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 是 g++ 4.8.5（`-std=c++14` 已够用），CentOS 8+/Rocky `dnf install gcc-c++`，Ubuntu/Debian `apt install g++`；`unordered_map` 在 4.8 上可用，但 `std::string_view`（C++17）不可用，本章不用它。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 要求 |
| --- | --- |
| g++ | 4.8+ |
| `time` | 计时 |
| 内存 | ≥ 1GB（100 万条测试） |

```bash
g++ --version | head -1
mkdir -p ~/cpp-lab/stl && cd ~/cpp-lab/stl
# 预期：g++ 版本；目录建好
```

## 一、先弄懂：三类容器的复杂度

### 容器族谱

| 族 | 代表 | 底层 | 随机访问 | 首尾插 | 中间插 | 查找 |
| --- | --- | --- | --- | --- | --- | --- |
| 顺序 | `vector` | 连续数组 | O(1) | 尾 O(1)、首 O(n) | O(n) | O(n) |
| 顺序 | `deque` | 分块数组 | O(1) | 首尾 O(1) | O(n) | O(n) |
| 顺序 | `list` | 双向链表 | 不支持 | 任意位置 O(1)（已有迭代器） | O(1) | O(n) |
| 关联 | `map`/`set` | 红黑树 | 不支持（有序遍历） | — | O(log n) | O(log n) |
| 哈希 | `unordered_map`/`set` | 哈希表 | 不支持 | — | 平均 O(1) | 平均 O(1) |

### 三条选型铁律

| 场景 | 选 |
| --- | --- |
| 默认就 `vector` | 连续内存、缓存友好，90% 场景最快 |
| 需要按键查找 | `unordered_map`（无需有序）/ `map`（需要有序遍历） |
| 频繁头尾增删 | `deque`；**不要**默认 `list` |

**`list` 常被高估**：每个节点单独分配，缓存不友好；实测中间插 10 万条，`vector` 常常还更快。

### 迭代器失效规则

| 容器 | 哪种操作会让迭代器失效 |
| --- | --- |
| `vector` | 扩容（push_back、insert、resize）→ 全部失效 |
| `deque` | 首尾插入 → 迭代器失效但引用可能仍有效 |
| `list`/`map`/`set` | 只有删除被删元素才失效 |
| `unordered_map` | rehash 时全部失效 |

**`v.push_back` 在循环里持有 `it`**：扩容后 `it` 指向已释放内存，必须用下标或重新获取。

## 二、动手 A：vector vs list 的真实差距

### 第 1 步：尾部追加 100 万

```bash
cat > bench_tail.cpp <<'EOF'
#include <chrono>
#include <cstdio>
#include <list>
#include <vector>

template <typename C>
static double tail_push(int n) {
    C c;
    auto t0 = std::chrono::steady_clock::now();
    for (int i = 0; i < n; i++) c.push_back(i);
    auto t1 = std::chrono::steady_clock::now();
    return std::chrono::duration<double, std::milli>(t1 - t0).count();
}

int main() {
    const int N = 1000000;
    printf("vector 尾插 %d 条: %.2f ms\n", N, tail_push<std::vector<int>>(N));
    printf("list   尾插 %d 条: %.2f ms\n", N, tail_push<std::list<int>>(N));
    return 0;
}
EOF

g++ -std=c++14 -O2 bench_tail.cpp -o bench_tail && ./bench_tail
# 预期：vector 明显更快（通常快 3–10 倍）
```

### 第 2 步：头部插入 5 万（差距更夸张）

```bash
cat > bench_head.cpp <<'EOF'
#include <chrono>
#include <cstdio>
#include <deque>
#include <list>
#include <vector>

template <typename C>
static double head_insert(int n) {
    C c;
    auto t0 = std::chrono::steady_clock::now();
    for (int i = 0; i < n; i++) c.insert(c.begin(), i);
    auto t1 = std::chrono::steady_clock::now();
    return std::chrono::duration<double, std::milli>(t1 - t0).count();
}

int main() {
    const int N = 50000;
    printf("vector 头插 %d 条: %.1f ms\n", N, head_insert<std::vector<int>>(N));
    printf("deque  头插 %d 条: %.1f ms\n", N, head_insert<std::deque<int>>(N));
    printf("list   头插 %d 条: %.1f ms\n", N, head_insert<std::list<int>>(N));
    return 0;
}
EOF

g++ -std=c++14 -O2 bench_head.cpp -o bench_head && ./bench_head
# 预期：vector 慢得多（数量级差），deque 与 list 都很快，deque 通常不慢于 list
```

### 第 3 步：遍历求和（缓存友好性）

```bash
cat > bench_iter.cpp <<'EOF'
#include <chrono>
#include <cstdio>
#include <list>
#include <numeric>
#include <vector>

template <typename C>
static double sum_all(C& c) {
    auto t0 = std::chrono::steady_clock::now();
    long long s = 0;
    for (auto v : c) s += v;
    auto t1 = std::chrono::steady_clock::now();
    if (s == 42) printf("");   // 防优化掉
    return std::chrono::duration<double, std::milli>(t1 - t0).count();
}

int main() {
    const int N = 1000000;
    std::vector<int> v(N);
    std::iota(v.begin(), v.end(), 0);
    std::list<int> l(v.begin(), v.end());
    printf("vector 遍历: %.2f ms\n", sum_all(v));
    printf("list   遍历: %.2f ms\n", sum_all(l));
    return 0;
}
EOF

g++ -std=c++14 -O2 bench_iter.cpp -o bench_iter && ./bench_iter
# 预期：vector 快数倍（连续内存命中缓存）
```

**结论**：默认 `vector`；要头尾两端操作用 `deque`；真正需要"任意位置已知迭代器 O(1) 删除"才用 `list`。

## 三、动手 B：map 与 unordered_map

### 第 1 步：同一批数据比插入与查找

```bash
cat > bench_map.cpp <<'EOF'
#include <chrono>
#include <cstdio>
#include <map>
#include <random>
#include <string>
#include <unordered_map>
#include <vector>

static std::vector<int> make_keys(int n) {
    std::mt19937 rng(42);
    std::vector<int> ks;
    ks.reserve(n);
    for (int i = 0; i < n; i++) ks.push_back((int)(rng() % 10000000));
    return ks;
}

template <typename M>
static void run(const char* name, const std::vector<int>& ks) {
    M m;
    auto t0 = std::chrono::steady_clock::now();
    for (int k : ks) m[k] = k * 2;
    auto t1 = std::chrono::steady_clock::now();

    long long hit = 0;
    for (int k : ks) {
        auto it = m.find(k);
        if (it != m.end()) hit += it->second;
    }
    auto t2 = std::chrono::steady_clock::now();

    printf("%-14s 插入 %6.1f ms  查找 %6.1f ms  命中=%lld size=%zu\n",
           name,
           std::chrono::duration<double, std::milli>(t1 - t0).count(),
           std::chrono::duration<double, std::milli>(t2 - t1).count(),
           hit, m.size());
}

int main() {
    auto ks = make_keys(200000);
    run<std::map<int, int>>("map", ks);
    run<std::unordered_map<int, int>>("unordered_map", ks);
    return 0;
}
EOF

g++ -std=c++14 -O2 bench_map.cpp -o bench_map && ./bench_map
# 预期：unordered_map 插入与查找都更快（通常 2–5 倍）
```

### 第 2 步：什么时候必须用 map

```bash
cat > ordered.cpp <<'EOF'
#include <cstdio>
#include <map>
#include <string>

int main() {
    std::map<std::string, int> score{{"水冰月", 95}, {"水野亚美", 98}, {"火野丽", 90}};

    // 1) 有序遍历（unordered_map 做不到）
    for (const auto& kv : score) printf("%s=%d\n", kv.first.c_str(), kv.second);

    // 2) 范围查询：[a, c)
    auto lo = score.lower_bound("水");
    printf("第一个不小于'水'的键: %s\n", lo->first.c_str());

    // 3) 前驱后继
    auto it = score.find("水野亚美");
    if (it != score.end() && std::next(it) != score.end()) {
        printf("水野亚美的下一个: %s\n", std::next(it)->first.c_str());
    }
    return 0;
}
EOF

g++ -std=c++14 -O2 ordered.cpp -o ordered && ./ordered
# 预期：按字典序输出三行；能取到 lower_bound 与后继
```

**需要"排序遍历、范围查询、前驱后继"→ `map`**；只要"按键取值"→ `unordered_map`。

### 第 3 步：自定义 key 的哈希

```bash
cat > customkey.cpp <<'EOF'
#include <cstdio>
#include <string>
#include <unordered_map>

struct UserKey {
    int id;
    std::string region;
    bool operator==(const UserKey& o) const { return id == o.id && region == o.region; }
};

struct UserKeyHash {
    size_t operator()(const UserKey& k) const {
        // 简单组合；生产可用 absl::Hash 或 boost::hash_combine
        return std::hash<int>()(k.id) ^ (std::hash<std::string>()(k.region) << 1);
    }
};

int main() {
    std::unordered_map<UserKey, int, UserKeyHash> m;
    m[{1, "cn-north"}] = 100;
    m[{2, "cn-east"}]  = 200;

    printf("size=%zu hit=%d\n", m.size(), m[{1, "cn-north"}]);
    return 0;
}
EOF

g++ -std=c++14 -O2 customkey.cpp -o customkey && ./customkey
# 预期：size=2 hit=100
```

**自定义 key 必须同时提供 `==` 与 hash**；否则编译报"no matching function"。

## 四、动手 C：迭代器失效与正确删除

### 第 1 步：复现 vector 迭代器失效

```bash
cat > invalid.cpp <<'EOF'
#include <cstdio>
#include <vector>

int main() {
    std::vector<int> v = {1, 2, 3};
    auto it = v.begin();
    printf("it 指向 %d\n", *it);

    for (int i = 0; i < 100; i++) v.push_back(i);   // 触发扩容，it 失效
    printf("扩容后 size=%zu capacity=%zu\n", v.size(), v.capacity());
    printf("继续用 it（UB）：%d\n", *it);            // 危险
    return 0;
}
EOF

g++ -std=c++14 -g -O0 -fsanitize=address invalid.cpp -o invalid
./invalid 2>&1 | head -12
# 预期：ASan 报 heap-use-after-free 或打印错误值（说明 it 已失效）
```

### 第 2 步：erase-remove 正确删除

```bash
cat > erase.cpp <<'EOF'
#include <algorithm>
#include <cstdio>
#include <vector>

static void dump(const char* tag, const std::vector<int>& v) {
    printf("%s:", tag);
    for (int x : v) printf(" %d", x);
    printf(" (size=%zu)\n", v.size());
}

int main() {
    std::vector<int> v = {1, 2, 3, 2, 4, 2, 5};
    dump("原始", v);

    // 错：边遍历边 erase
    // for (auto it = v.begin(); it != v.end(); ++it) if (*it == 2) v.erase(it);

    // 对：erase-remove（C++20 起可用 std::erase）
    v.erase(std::remove(v.begin(), v.end(), 2), v.end());
    dump("删掉所有 2", v);

    // 按条件删
    v.erase(std::remove_if(v.begin(), v.end(), [](int x) { return x % 2 == 0; }), v.end());
    dump("删掉所有偶数", v);
    return 0;
}
EOF

g++ -std=c++14 -O0 -Wall -Wextra erase.cpp -o erase && ./erase
# 预期：原始 7 个；删 2 后 4 个；删偶数后只剩奇数
```

### 第 3 步：边遍历边删的正确写法

```bash
cat > erase_loop.cpp <<'EOF'
#include <cstdio>
#include <map>
#include <vector>

int main() {
    // 1) map：可以 erase(it++)，但 C++11 起用返回值更清晰
    std::map<int, int> m{{1, 10}, {2, 20}, {3, 30}, {4, 40}};
    for (auto it = m.begin(); it != m.end();) {
        if (it->first % 2 == 0) it = m.erase(it);
        else ++it;
    }
    printf("map 剩余: ");
    for (auto& kv : m) printf("%d ", kv.first);
    printf("\n");

    // 2) vector：用下标 + 双指针（稳定 O(n)）
    std::vector<int> v{1, 2, 3, 4, 5, 6};
    size_t w = 0;
    for (size_t r = 0; r < v.size(); r++) {
        if (v[r] % 2 == 1) v[w++] = v[r];
    }
    v.resize(w);
    printf("vector 剩余: ");
    for (int x : v) printf("%d ", x);
    printf("\n");
    return 0;
}
EOF

g++ -std=c++14 -O2 erase_loop.cpp -o erase_loop && ./erase_loop
# 预期：map 剩 1 3；vector 剩 1 3 5
```

| 容器 | 正确删除方式 |
| --- | --- |
| `vector`/`deque` | `erase-remove` 或双指针压缩 |
| `list` | `l.erase(it++)` 或 `it = l.erase(it)` |
| `map`/`set` | `it = m.erase(it)` |
| `unordered_map` | 同上（注意 rehash） |

### 第 4 步：reserve 省掉反复扩容

```bash
cat > reserve.cpp <<'EOF'
#include <chrono>
#include <cstdio>
#include <vector>

int main() {
    const int N = 3000000;

    auto t0 = std::chrono::steady_clock::now();
    std::vector<int> a;
    for (int i = 0; i < N; i++) a.push_back(i);
    auto t1 = std::chrono::steady_clock::now();

    std::vector<int> b;
    b.reserve(N);
    for (int i = 0; i < N; i++) b.push_back(i);
    auto t2 = std::chrono::steady_clock::now();

    printf("不 reserve: %.1f ms (cap=%zu)\n",
           std::chrono::duration<double, std::milli>(t1 - t0).count(), a.capacity());
    printf("  reserve: %.1f ms (cap=%zu)\n",
           std::chrono::duration<double, std::milli>(t2 - t1).count(), b.capacity());
    return 0;
}
EOF

g++ -std=c++14 -O2 reserve.cpp -o reserve && ./reserve
# 预期：reserve 版本更快；不 reserve 的 capacity 是 2 的幂（约 4M）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 往 `vector` 中间插很慢 | O(n) 搬移 | 换 `list`/`deque` 或改结构 |
| 循环里 `push_back` 后数据错乱 | 迭代器失效 | 改下标或 reserve |
| `map` 查找慢 | O(log n) + cache miss | 换 `unordered_map` |
| `unordered_map` 超慢 | 哈希冲突/未 reserve | 好哈希 + reserve |
| 删元素后崩 | 边遍历边 erase | 用返回值 |
| 内存占用翻倍 | 扩容 + 未 shrink | `reserve`/`shrink_to_fit` |
| 自定义 key 编译错 | 缺 hash 或 `==` | 补仿函数 |

## 六、五个坑

1. **循环里保存 `begin()` 后 `push_back`**
   现象：UB，随机崩溃。
   怎么避免：先 `reserve`，或用下标。

2. **默认用 `list`**
   现象：比 `vector` 更慢更占内存。
   怎么避免：先测再用。

3. **`unordered_map` 不 reserve**
   现象：反复 rehash。
   怎么避免：已知规模就 `reserve`。

4. **`map::operator[]` 无意插入**
   现象：`m[k]` 读取时也插入默认值。
   怎么避免：只读用 `find`/`at`。

5. **`erase` 后继续用旧迭代器**
   现象：崩溃或死循环。
   怎么避免：用 `it = c.erase(it)`。

## 七、本章要点与练习

**要点**

- 默认 `vector`；头尾两端用 `deque`；`list` 只在特定场景；
- 按键查找：无需有序用 `unordered_map`，需有序/范围用 `map`；
- 迭代器失效规则按容器不同，`vector` 扩容最危险；
- 删除元素用 `erase-remove` 或 `it = erase(it)`；
- 已知规模就 `reserve`。

**练习**

1. 跑 `bench_tail`/`bench_head`/`bench_iter`，记录三组数字并解释。
2. 用 `map` 与 `unordered_map` 各存 20 万条，比较插入与查找时间。
3. 复现 `invalid.cpp` 的 UAF，用 ASan 报告指到行。
4. 用 `erase-remove` 删掉 vector 里所有能被 3 整除的数。
5. 给 `vector` 加 `reserve(3000000)` 前后各跑一次，比较耗时与 capacity。
