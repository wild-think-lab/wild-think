---
title: 异常安全与错误码：保证级别与 noexcept（手把手）
module: 工程篇
summary: 从"抛异常后内存泄漏、日志重复写"讲起，先讲清四个异常安全保证级别与 RAII 的关系，再动手写一个"基本保证"的类、用 copy-and-swap 升级到强保证、让析构函数与移动构造正确 noexcept、在异常与错误码之间做一次完整对比，最后用 try/catch 顺序与 terminate 场景验证边界。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 的 g++ 4.8.5 支持异常与 `noexcept`（C++11），但 `std::error_code`/`std::system_error` 需要 `<system_error>`（4.8 已支持）；CentOS 8+/Rocky `dnf install gcc-c++`，Ubuntu/Debian `apt install g++`。**若你的目标平台禁用异常**（如部分嵌入式/内核态），本章第 5 节的错误码路线就是主线。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 工具 | 说明 |
| --- | --- |
| g++ | 4.8+ |
| `-fno-exceptions` | 验证禁用异常的场景（可选） |

```bash
g++ --version | head -1
mkdir -p ~/cpp-lab/except && cd ~/cpp-lab/except
# 预期：g++ 版本
```

## 一、先弄懂：四个保证级别

### 异常安全保证

| 级别 | 含义 | 例子 |
| --- | --- | --- |
| 不保证（none） | 抛异常后对象可能坏掉 | 手写 `new[]` 中间抛 |
| 基本保证（basic） | 不泄漏、对象仍可析构 | 大多数标准容器 |
| 强保证（strong） | 要么全成功，要么回到调用前 | `copy-and-swap`、`vector::push_back` |
| 不抛保证（nothrow） | 承诺不抛 | 析构、`swap`、移动构造 |

### 三个必须知道的规则

| 规则 | 原因 |
| --- | --- |
| 析构函数不要抛异常 | 栈展开中二次异常 → `terminate` |
| 移动构造/`swap` 标 `noexcept` | 否则容器扩容退化为拷贝 |
| 捕获按 `const&` | 避免切片与多余拷贝 |

### 异常 vs 错误码

| 维度 | 异常 | 错误码 |
| --- | --- | --- |
| 传播 | 自动向上 | 每层手动检查 |
| 性能（无异常时） | 近零成本（零成本模型） | 一次分支 |
| 性能（抛出时） | 较贵（栈展开） | 便宜 |
| 可读性 | 主流程干净 | 到处 `if (err)` |
| 禁用场景 | 需 `-fno-exceptions` 平台 | 唯一选择 |

**经验**：业务层用异常表达"不该发生"，边界层（IO/网络）用错误码表达"预期会失败"。

## 二、动手 A：先写一个不安全的类

### 第 1 步：抛异常后泄漏

```bash
cat > bad.cpp <<'EOF'
#include <cstdio>
#include <cstring>
#include <stdexcept>

class Holder {
public:
    explicit Holder(size_t n) : data_(new char[n]), size_(n) {}
    ~Holder() { delete[] data_; printf("  [dtor] 释放\n"); }

    void fill(const char* s) {
        if (!s) throw std::invalid_argument("空指针");
        std::strncpy(data_, s, size_ - 1);
        data_[size_ - 1] = '\0';
    }
private:
    char*  data_;
    size_t size_;
};

int main() {
    Holder h(16);
    h.fill("水冰月");
    printf("正常路径完成\n");

    try {
        Holder h2(8);
        h2.fill(nullptr);          // 抛异常
        printf("这行不执行\n");
    } catch (const std::exception& e) {
        printf("捕获: %s\n", e.what());
    }
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address bad.cpp -o bad && ./bad
# 预期：正常路径；捕获 invalid_argument；无泄漏（因为 dtor 会被调）——本例其实安全，因为用的是类成员
```

**关键认知**：只要资源由**对象成员**持有，异常也能正确释放。真正泄漏的是**裸 `new` 在函数体内**：

```bash
cat > leak2.cpp <<'EOF'
#include <cstdio>
#include <cstring>
#include <stdexcept>

static void risky(const char* s) {
    char* buf = new char[64];           // 裸资源
    if (!s) {
        delete[] buf;                   // 少写这行就漏
        throw std::invalid_argument("空指针");
    }
    std::strcpy(buf, s);
    delete[] buf;
}

int main() {
    try { risky(nullptr); } catch (const std::exception& e) { printf("捕获: %s\n", e.what()); }
    return 0;
}
EOF
g++ -std=c++14 -g -O0 -fsanitize=address leak2.cpp -o leak2
# 把 delete[] 注释掉再跑，即可看到 LeakSanitizer 报告
sed 's|        delete\[\] buf;                   // 少写这行就漏||' leak2.cpp > leak2_nodel.cpp
g++ -std=c++14 -g -O0 -fsanitize=address leak2_nodel.cpp -o leak2_nodel
./leak2_nodel 2>&1 | tail -6
# 预期：LeakSanitizer: detected memory leaks，64 字节
```

### 第 2 步：RAII 修掉（把裸资源变成员）

```bash
cat > good1.cpp <<'EOF'
#include <cstdio>
#include <cstring>
#include <memory>
#include <stdexcept>

static void risky(const char* s) {
    auto buf = std::make_unique<char[]>(64);    // 成员化
    if (!s) throw std::invalid_argument("空指针");
    std::strcpy(buf.get(), s);
    printf("处理: %s\n", buf.get());
}

int main() {
    try { risky(nullptr); } catch (const std::exception& e) { printf("捕获: %s\n", e.what()); }
    risky("水冰月");
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -g -O0 -fsanitize=address good1.cpp -o good1 && ./good1
# 预期：捕获: 空指针；处理: 水冰月；无泄漏
```

## 三、动手 B：从"基本保证"升级到"强保证"

### 第 1 步：会破坏原值的 set 操作

```bash
cat > basic.cpp <<'EOF'
#include <cstdio>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>

class Config {
public:
    explicit Config(std::vector<std::string> v) : items_(std::move(v)) {}

    // 弱写法：先清空再逐个 push，中间抛异常就丢了原数据
    void reset_bad(const std::vector<std::string>& in) {
        items_.clear();
        for (const auto& s : in) {
            if (s.empty()) throw std::invalid_argument("空项");
            items_.push_back(s);
        }
    }

    void dump(const char* tag) const {
        printf("%s (%zu):", tag, items_.size());
        for (const auto& s : items_) printf(" %s", s.c_str());
        printf("\n");
    }

private:
    std::vector<std::string> items_;
};

int main() {
    Config c({"a", "b", "c"});
    c.dump("初始");
    try {
        c.reset_bad({"x", "", "z"});     // 中途抛异常
    } catch (const std::exception& e) {
        printf("捕获: %s\n", e.what());
    }
    c.dump("异常后（原数据已丢）");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 basic.cpp -o basic && ./basic
# 预期：初始 a b c；捕获 空项；异常后只剩 x —— 数据部分丢失，只满足"基本保证"
```

### 第 2 步：copy-and-swap 达到强保证

```bash
cat > strong.cpp <<'EOF'
#include <cstdio>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

class Config {
public:
    explicit Config(std::vector<std::string> v) : items_(std::move(v)) {}

    void reset_strong(const std::vector<std::string>& in) {
        std::vector<std::string> tmp;             // 先在临时对象上做
        tmp.reserve(in.size());
        for (const auto& s : in) {
            if (s.empty()) throw std::invalid_argument("空项");
            tmp.push_back(s);
        }
        items_.swap(tmp);                        // 全部成功才交换，swap 不抛
    }

    void dump(const char* tag) const {
        printf("%s (%zu):", tag, items_.size());
        for (const auto& s : items_) printf(" %s", s.c_str());
        printf("\n");
    }

private:
    std::vector<std::string> items_;
};

int main() {
    Config c({"a", "b", "c"});
    c.dump("初始");
    try { c.reset_strong({"x", "", "z"}); }
    catch (const std::exception& e) { printf("捕获: %s\n", e.what()); }
    c.dump("异常后（应仍是原数据）");

    c.reset_strong({"x", "y"});
    c.dump("成功替换后");
    return 0;
}
EOF

g++ -std=c++14 -Wall -Wextra -g -O0 strong.cpp -o strong && ./strong
# 预期：异常后仍是 a b c（强保证）；成功替换后 x y
```

| 写法 | 异常后的状态 | 保证级别 |
| --- | --- | --- |
| 先清空再追加 | 半截数据 | 基本 |
| 先建临时再 swap | 完全不变 | 强 |
| 全程不抛（`noexcept`） | 不可能失败 | 不抛 |

### 第 3 步：swap 与移动必须 noexcept

```bash
cat > noexcept.cpp <<'EOF'
#include <cstdio>
#include <utility>
#include <vector>

class Buf {
public:
    explicit Buf(size_t n) : data_(new char[n]()), size_(n) { printf("  ctor(%zu)\n", n); }
    Buf(const Buf& o) : data_(new char[o.size_]()), size_(o.size_) { printf("  copy\n"); }
    Buf(Buf&& o) noexcept : data_(o.data_), size_(o.size_) { o.data_ = nullptr; o.size_ = 0; printf("  move\n"); }
    ~Buf() { delete[] data_; }
    void swap(Buf& o) noexcept { std::swap(data_, o.data_); std::swap(size_, o.size_); }
    size_t size() const { return size_; }
private:
    char* data_;
    size_t size_;
};

int main() {
    printf("is_nothrow_move_constructible=%d\n", (int)std::is_nothrow_move_constructible<Buf>::value);
    std::vector<Buf> v;
    v.reserve(1);
    v.emplace_back(64);
    v.emplace_back(128);     // 扩容：有 noexcept 移动就用 move
    printf("v[0].size=%zu\n", v[0].size());
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O0 noexcept.cpp -o noexcept && ./noexcept
# 预期：is_nothrow_move_constructible=1；扩容时打印 move 而非 copy
```

## 四、动手 C：异常与错误码的完整对照

### 第 1 步：异常版

```bash
cat > api_exc.cpp <<'EOF'
#include <cstdio>
#include <stdexcept>
#include <string>

struct NotFound : std::runtime_error {
    explicit NotFound(const std::string& what) : std::runtime_error(what) {}
};
struct Invalid : std::invalid_argument {
    explicit Invalid(const std::string& what) : std::invalid_argument(what) {}
};

static int get_user_age(int id) {
    if (id <= 0) throw Invalid("id 必须为正");
    if (id == 404) throw NotFound("用户不存在");
    return 20 + id;
}

int main() {
    int cases[] = {1, 404, 0};
    for (int id : cases) {
        try {
            printf("id=%d age=%d\n", id, get_user_age(id));
        } catch (const NotFound& e) {
            printf("id=%d 未找到: %s\n", id, e.what());
        } catch (const Invalid& e) {
            printf("id=%d 参数错: %s\n", id, e.what());
        } catch (const std::exception& e) {        // 兜底必须最后
            printf("id=%d 其他: %s\n", id, e.what());
        }
    }
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O0 api_exc.cpp -o api_exc && ./api_exc
# 预期：age=21；未找到；参数错
```

**catch 顺序必须从具体到宽泛**：把 `std::exception` 放前面会吞掉所有具体类型。

### 第 2 步：错误码版

```bash
cat > api_ec.cpp <<'EOF'
#include <cstdio>
#include <string>
#include <system_error>

enum class Err {
    Ok = 0,
    Invalid = 1,
    NotFound = 2,
};

struct ErrCat : std::error_category {
    const char* name() const noexcept override { return "user"; }
    std::string message(int ev) const override {
        switch (static_cast<Err>(ev)) {
            case Err::Ok: return "成功";
            case Err::Invalid: return "参数不合法";
            case Err::NotFound: return "用户不存在";
        }
        return "未知";
    }
};

static const std::error_category& user_cat() { static ErrCat c; return c; }
static std::error_code make_err(Err e) { return {static_cast<int>(e), user_cat()}; }

static int get_user_age(int id, std::error_code& ec) {
    if (id <= 0) { ec = make_err(Err::Invalid); return 0; }
    if (id == 404) { ec = make_err(Err::NotFound); return 0; }
    ec.clear();
    return 20 + id;
}

int main() {
    int cases[] = {1, 404, 0};
    for (int id : cases) {
        std::error_code ec;
        int age = get_user_age(id, ec);
        if (ec) printf("id=%d 失败: %s (%s)\n", id, ec.message().c_str(), ec.category().name());
        else   printf("id=%d age=%d\n", id, age);
    }
    return 0;
}
EOF
g++ -std=c++14 -Wall -Wextra -O0 api_ec.cpp -o api_ec && ./api_ec
# 预期：age=21；失败: 用户不存在 (user)；失败: 参数不合法 (user)
```

| 场景 | 推荐 |
| --- | --- |
| 内存不足、逻辑错误 | 异常 |
| 文件不存在、网络超时 | 错误码 |
| 库边界（跨 ABI） | 错误码（避免异常穿边界） |
| 构造函数失败 | 异常（无法返回码） |

### 第 3 步：析构里抛异常 → terminate

```bash
cat > dtor_throw.cpp <<'EOF'
#include <cstdio>
#include <stdexcept>

struct Bad {
    ~Bad() noexcept(false) {           // 强行允许抛
        throw std::runtime_error("析构抛异常");
    }
};

int main() {
    try {
        Bad b;
    } catch (const std::exception& e) {
        printf("捕获: %s\n", e.what());
    }
    return 0;
}
EOF
g++ -std=c++14 -g -O0 dtor_throw.cpp -o dtor_throw
./dtor_throw; echo "退出码=$?"
# 预期：若在栈展开中抛 → terminate（134）；本例单层 try 可能正常捕获，属"危险但侥幸"
```

**正确写法**：析构里 `try { ... } catch (...) { /* 记录并吞掉 */ }`。

### 第 4 步：验证 `-fno-exceptions`

```bash
cat > noexc.cpp <<'EOF'
#include <cstdio>
#include <new>

int main() {
    int* p = new (std::nothrow) int[8];
    if (!p) { printf("分配失败（不抛异常）\n"); return 1; }
    printf("分配成功\n");
    delete[] p;
    return 0;
}
EOF
g++ -std=c++14 -fno-exceptions -Wall -O0 noexc.cpp -o noexc && ./noexc
# 预期：分配成功
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 异常后数据半截 | 先清后写 | 改 copy-and-swap |
| LeakSanitizer 报泄漏 | 裸 `new` 在抛点前 | 改 RAII |
| `terminate called` | 析构中抛异常/线程未 join | 查 `noexcept` |
| 容器扩容变慢 | 移动非 `noexcept` | 加标注 |
| catch 分支不生效 | 顺序错（宽泛在前） | 具体在前 |
| 异常穿过 C 接口崩溃 | 跨 ABI | 边界处 catch 全部 |
| 错误码被忽略 | 调用方没检查 | 用 `[[nodiscard]]` |

## 六、五个坑

1. **析构函数抛异常**
   现象：栈展开时 `terminate`。
   怎么避免：析构 `noexcept`，内部吞。

2. **catch 写 `catch (std::exception e)`（值传递）**
   现象：切片，丢失派生信息。
   怎么避免：`const&`。

3. **构造函数里泄漏半成品**
   现象：构造抛异常时已分配资源丢失。
   怎么避免：成员用 RAII 类型。

4. **`noexcept` 标在会抛的函数上**
   现象：直接 `terminate`，无栈展开。
   怎么避免：只在真不抛时标。

5. **异常穿出 `extern "C"` 边界**
   现象：未定义行为/崩溃。
   怎么避免：边界内 `try/catch(...)` 转错误码。

## 七、本章要点与练习

**要点**

- 四个保证级别：none / basic / strong / nothrow；
- 资源交给成员，异常也能释放；
- 强保证用 copy-and-swap，`swap` 与移动要 `noexcept`；
- 析构不抛，catch 用 `const&`，顺序具体在前；
- 业务用异常、边界用错误码。

**练习**

1. 把 `leak2.cpp` 的 `delete[]` 注释掉，用 ASan 看到 64 字节泄漏，再改成 `unique_ptr`。
2. 跑 `basic` 与 `strong`，说明两者异常后数据的差别。
3. 用 `is_nothrow_move_constructible` 打印自定义类型的值。
4. 把 `api_exc` 的 catch 顺序改成宽泛在前，观察具体分支失效。
5. 用 `-fno-exceptions` 编译 `noexc.cpp`，并解释为什么构造函数失败只能用异常。
