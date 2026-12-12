---
title: 从 C 到 C++：引用、类与 RAII（手把手）
module: 基础篇
summary: 从"C 里 malloc 完忘了 free"讲起，先讲清引用与指针的差别、类把数据和行为绑在一起、RAII 为什么能把"释放"变成编译器负责，再动手写一个会泄漏的 C 风格结构、逐步改成 RAII 类、验证拷贝构造与析构顺序、用移动构造省一次拷贝，最后用 ASan 与 -fsanitize 验证零泄漏。
minutes: 135
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 自带 g++ 4.8.5，**不支持 C++17 的部分特性**（`std::optional` 等），本章示例按 **C++14** 编写可跑，若想用 C++17 需装 devtoolset；CentOS 8+/Rocky `dnf install gcc-c++`（g++ 8+，支持 C++17），Ubuntu/Debian `apt install g++`（9+）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 要求 | 说明 |
| --- | --- | --- |
| g++ | 4.8+（建议 8+） | 本章用 `-std=c++14` |
| AddressSanitizer | g++ 自带 | 查泄漏 |

```bash
g++ --version | head -1
mkdir -p ~/cpp-lab && cd ~/cpp-lab
echo 'int main(){return 0;}' > t.cpp && g++ -std=c++14 t.cpp -o t && ./t && echo "C++14 可用"
# 预期：g++ 版本；C++14 可用
```

## 一、先弄懂：引用、类、RAII 三件事

### 引用不是指针

| 维度 | 指针 `T*` | 引用 `T&` |
| --- | --- | --- |
| 能否为空 | 能 | 不能（必须绑定对象） |
| 能否改指向 | 能 | 不能 |
| 语法 | `*p`/`p->` | 跟普通变量一样 |
| 常见用途 | 可选参数、数组遍历 | 输出参数、避免拷贝 |

**函数参数选择**：只读大对象用 `const T&`，要改写用 `T&`，可选可空用 `T*`。

### 类 = 数据 + 行为 + 不变量

```cpp
class Buffer {
public:
    explicit Buffer(size_t n) : data_(new char[n]), size_(n) {}
    ~Buffer() { delete[] data_; }
private:
    char*  data_;
    size_t size_;
};
```

**构造函数建立不变量，析构函数收拾残局**：两者成对出现，就是 RAII 的雏形。

### RAII 一句话

> 把资源交给对象，对象在构造时获取，在析构时释放；只要对象离开作用域，资源一定被释放。

| 资源 | RAII 包装 |
| --- | --- |
| 堆内存 | `std::vector`、`std::string`、`unique_ptr` |
| 文件 | `std::ifstream`/`ofstream` |
| 锁 | `std::lock_guard` |
| socket | 自定义 `Socket` 类 |

**为什么比手写 free 强**：任何 `return`、异常、提前 `break` 都会触发析构，不会漏。

## 二、动手 A：先写一个会泄漏的 C 风格版本

### 第 1 步：问题代码

```bash
cat > leak.cpp <<'EOF'
#include <cstdio>
#include <cstring>

struct Buf {
    char* data;
    size_t size;
};

static Buf* buf_new(size_t n) {
    Buf* b = (Buf*)malloc(sizeof(Buf));
    b->data = (char*)malloc(n);
    b->size = n;
    return b;
}

static void buf_free(Buf* b) {
    free(b->data);
    free(b);
}

int main() {
    Buf* a = buf_new(16);
    strcpy(a->data, "水冰月");
    printf("a=%s size=%zu\n", a->data, a->size);

    if (a->size > 0) {
        // 早退：忘记 free
        printf("提前返回\n");
        return 0;
    }
    buf_free(a);
    return 0;
}
EOF

g++ -std=c++14 -g -O0 -fsanitize=address leak.cpp -o leak
./leak 2>&1 | tail -12
# 预期：先打印 a=... 与"提前返回"，随后 ASan 报 LeakSanitizer: detected memory leaks（两处）
```

**这就是 C 风格的问题**：资源释放靠"记得"，一有分支就漏。

## 三、动手 B：改成 RAII 类

### 第 1 步：最小 RAII 骨架

```bash
cat > raii1.cpp <<'EOF'
#include <cstdio>
#include <cstring>
#include <utility>

class Buf {
public:
    explicit Buf(size_t n) : data_(new char[n]()), size_(n) {
        printf("[ctor] size=%zu\n", size_);
    }
    ~Buf() {
        printf("[dtor] size=%zu\n", size_);
        delete[] data_;
    }

    Buf(const Buf&) = delete;            // 先禁拷贝，避免 double free
    Buf& operator=(const Buf&) = delete;

    char* data() { return data_; }
    size_t size() const { return size_; }

private:
    char*  data_;
    size_t size_;
};

int main() {
    {
        Buf b(16);
        strcpy(b.data(), "水冰月");
        printf("内容=%s\n", b.data());
    }   // 离开作用域自动析构
    printf("已离开作用域\n");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address raii1.cpp -o raii1
./raii1
# 预期：[ctor]；内容=水冰月；[dtor]；已离开作用域；无泄漏报告
```

**`Buf(const Buf&) = delete`** 是关键：默认拷贝会让两个对象持有同一块内存，析构两次就崩。

### 第 2 步：实现正确的深拷贝

```bash
cat > raii2.cpp <<'EOF'
#include <cstdio>
#include <cstring>
#include <algorithm>

class Buf {
public:
    explicit Buf(size_t n) : data_(new char[n]()), size_(n) {}

    Buf(const Buf& other) : data_(new char[other.size_]()), size_(other.size_) {
        std::memcpy(data_, other.data_, size_);      // 深拷贝
        printf("[copy ctor] size=%zu\n", size_);
    }

    Buf& operator=(const Buf& other) {
        printf("[copy assign]\n");
        if (this == &other) return *this;            // 自赋值保护
        Buf tmp(other);                              // copy-and-swap：异常安全
        swap(tmp);
        return *this;
    }

    ~Buf() { delete[] data_; }

    void swap(Buf& o) noexcept {
        std::swap(data_, o.data_);
        std::swap(size_, o.size_);
    }

    char* data() { return data_; }
    const char* data() const { return data_; }
    size_t size() const { return size_; }

private:
    char*  data_;
    size_t size_;
};

int main() {
    Buf a(8);
    std::strcpy(a.data(), "abc");
    Buf b = a;                        // 拷贝构造
    printf("b=%s\n", b.data());

    Buf c(4);
    c = a;                            // 拷贝赋值
    printf("c=%s\n", c.data());

    c = c;                            // 自赋值
    printf("自赋值后 c=%s\n", c.data());
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address raii2.cpp -o raii2
./raii2
# 预期：b=abc；[copy assign]；c=abc；自赋值安全；退出时无泄漏、无 double free
```

### 第 3 步：验证析构顺序（栈上逆序）

```bash
cat > order.cpp <<'EOF'
#include <cstdio>

struct T {
    const char* name;
    explicit T(const char* n) : name(n) { printf("构造 %s\n", name); }
    ~T() { printf("析构 %s\n", name); }
};

int main() {
    T a("a");
    {
        T b("b");
        T c("c");
    }
    T d("d");
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O0 order.cpp -o order && ./order
# 预期：构造 a b c 析构 c b 构造 d 析构 d a（后构造先析构，逆序）
```

## 四、动手 C：移动语义省一次拷贝

### 第 1 步：看清拷贝的代价

```bash
cat > copycost.cpp <<'EOF'
#include <cstdio>
#include <cstring>

class Big {
public:
    explicit Big(size_t n) : data_(new char[n]()), size_(n) {}
    Big(const Big& o) : data_(new char[o.size_]()), size_(o.size_) {
        std::memcpy(data_, o.data_, size_);
        printf("  [copy] %zu 字节\n", size_);
    }
    Big& operator=(const Big&) = default;   // 演示用，不细究
    ~Big() { delete[] data_; }
    size_t size() const { return size_; }
private:
    char*  data_;
    size_t size_;
};

static Big make(size_t n) {
    Big b(n);
    return b;             // 有移动构造时这里不拷贝
}

int main() {
    printf("构造 b1\n");
    Big b1(1024);
    printf("复制 b2\n");
    Big b2 = b1;
    printf("从函数返回\n");
    Big b3 = make(1024);
    printf("完成\n");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -O0 -fno-elide-constructors copycost.cpp -o copycost_nrvo
./copycost_nrvo
# 预期：复制 b2 时出现 [copy]；从函数返回也会 copy（关了 RVO 才看得到）
```

**`-fno-elide-constructors` 关掉编译器优化**：否则返回值优化会让你看不到拷贝，误以为没成本。

### 第 2 步：加移动构造

```bash
cat > move.cpp <<'EOF'
#include <cstdio>
#include <cstring>
#include <utility>

class Big {
public:
    explicit Big(size_t n) : data_(new char[n]()), size_(n) {}

    Big(const Big& o) : data_(new char[o.size_]()), size_(o.size_) {
        std::memcpy(data_, o.data_, size_);
        printf("  [copy] %zu 字节\n", size_);
    }

    Big(Big&& o) noexcept : data_(o.data_), size_(o.size_) {
        o.data_ = nullptr;      // 关键：把源置空
        o.size_ = 0;
        printf("  [move] %zu 字节（零拷贝）\n", size_);
    }

    Big& operator=(Big&& o) noexcept {
        if (this != &o) {
            delete[] data_;
            data_ = o.data_;
            size_ = o.size_;
            o.data_ = nullptr;
            o.size_ = 0;
        }
        printf("  [move assign]\n");
        return *this;
    }

    ~Big() { delete[] data_; }
    size_t size() const { return size_; }

private:
    char*  data_;
    size_t size_;
};

int main() {
    Big b1(1024);
    printf("拷贝\n");
    Big b2 = b1;
    printf("移动\n");
    Big b3 = std::move(b1);
    printf("移动后 b1.size=%zu b3.size=%zu\n", b1.size(), b3.size());
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address move.cpp -o move && ./move
# 预期：拷贝出现 [copy]；移动出现 [move]；b1.size=0（被掏空）；无泄漏
```

| 规则 | 说明 |
| --- | --- |
| 移动构造必须 `noexcept` | 否则 `vector` 扩容不敢用它 |
| 移动后源对象要"可析构" | 置空指针，`delete nullptr` 是安全的 |
| `std::move` 只是类型转换 | 它本身不移动任何东西 |

### 第 3 步：用标准库 RAII 替掉手写

```bash
cat > stdraii.cpp <<'EOF'
#include <cstdio>
#include <fstream>
#include <memory>
#include <string>
#include <vector>

struct User {
    std::string name;
    int age;
};

int main() {
    // 1) vector 自动管内存
    std::vector<User> users{{"水冰月", 20}, {"水野亚美", 21}};
    users.push_back({"火野丽", 19});
    printf("users=%zu\n", users.size());

    // 2) unique_ptr 独占
    auto p = std::make_unique<User>(User{"木野真琴", 23});
    printf("ptr=%s\n", p->name.c_str());

    // 3) 文件自动关闭（即使提前 return）
    {
        std::ofstream out("/tmp/raii.txt");
        out << "hello raii\n";
    }   // 析构即 flush + close

    std::ifstream in("/tmp/raii.txt");
    std::string line;
    while (std::getline(in, line)) printf("读到: %s\n", line.c_str());

    printf("离开 main，一切自动释放\n");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address stdraii.cpp -o stdraii && ./stdraii
# 预期：users=3；ptr=木野真琴；读到 hello raii；无泄漏
rm -f /tmp/raii.txt
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `double free` | 默认拷贝 + 裸指针 | 禁拷贝或写深拷贝 |
| `LeakSanitizer: detected` | 早退路径没释放 | 改 RAII |
| 自赋值后数据丢失 | `operator=` 没判 `this == &other` | 加自赋值保护 |
| `vector` 扩容很慢 | 移动构造非 `noexcept` | 加 `noexcept` |
| 移动后源对象崩 | 移动后仍使用源 | 移动后不再用 |
| `pure virtual called` | 构造/析构里调虚函数 | 别在构造析构调虚函数 |
| 析构没执行 | 对象是 `new` 出来且没 `delete` | 用栈对象或智能指针 |

## 六、五个坑

1. **写了析构却不处理拷贝**
   现象：两个对象 double free。
   怎么避免：删除拷贝，或用 `unique_ptr` 管内存。

2. **`operator=` 不判自赋值**
   现象：`a = a` 把自己的内存先删了。
   怎么避免：`if (this == &other) return *this;`。

3. **移动构造漏置空源**
   现象：源析构时把已转移的内存删了。
   怎么避免：`o.data_ = nullptr;`。

4. **`std::move` 后继续用源**
   现象：拿到空对象，行为未定义。
   怎么避免：移动即视为"已失效"。

5. **析构里抛异常**
   现象：栈展开时二次异常 → `terminate`。
   怎么避免：析构函数 `noexcept`，内部吞掉错误。

## 七、本章要点与练习

**要点**

- 引用不为空、不可改绑；参数选择看"是否可空/是否要改"；
- 类用构造建立不变量，用析构释放资源；
- RAII 让资源跟着作用域走，异常与早退都不漏；
- 拷贝要深拷贝或禁用；移动要 `noexcept` 且置空源；
- 首选标准库容器与智能指针，手写 RAII 只在必要时。

**练习**

1. 用 ASan 跑 `leak.cpp`，抄下两处泄漏的分配栈。
2. 把 `Buf` 的拷贝构造删掉，编译 `Buf b = a;` 并记录报错。
3. 实现深拷贝，验证 `a = a` 不崩。
4. 用 `-fno-elide-constructors` 对比加/不加移动构造的输出差异。
5. 用 `std::vector<User>` 与 `std::unique_ptr` 各写一遍"创建 3 个用户并打印"，全程不写 `delete`。
