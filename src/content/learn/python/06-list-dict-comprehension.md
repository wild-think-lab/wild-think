---
title: 第 6 章 · 列表、字典与推导式（手把手）
module: 熟练篇
summary: 用一台"服务器清单"贯穿全章：列表增删查改与切片、字典统计与合并、集合去重，再把 for 循环改写成推导式并用生成器省内存。
minutes: 70
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

- **Python 3.10+**：`python3 -V`
- **工作目录**：`mkdir -p ~/py-lab && cd ~/py-lab`
- **上一章的函数**：本章会用到 `def` 与 `return`

**没装 Python：**

```bash
# Ubuntu / Debian
sudo apt update && sudo apt install -y python3 python3-venv

# Rocky / Alma 9
sudo dnf install -y python3.12

# 建虚拟环境（三种系统一致）
cd ~/py-lab && python3 -m venv .venv && source .venv/bin/activate
python -V
# 预期：Python 3.10+
```

Windows：`py -3 -m venv .venv`，`.venv\Scripts\activate`，命令里 `python3` 换成 `python`。

本章所有例子都能在交互式里跑，但建议写成文件，方便改。

## 一、先弄懂：三种容器各存什么

| 容器 | 写法 | 有序 | 可重复 | 可变 | 典型用途 |
| --- | --- | --- | --- | --- | --- |
| 列表 list | `[1, 2, 2]` | 是 | 是 | 是 | 有顺序的一批数据 |
| 字典 dict | `{"a": 1}` | 3.7+ 保持插入序 | 键不可重复 | 是 | 按名字查值 |
| 集合 set | `{1, 2}` | 否 | 否 | 是 | 去重、交并差 |
| 元组 tuple | `(1, 2)` | 是 | 是 | **否** | 不可变的一组值 |

一句话：**按位置取用列表，按名字取用字典，只关心"有没有"用集合，要求不可修改用元组**。

### 列表的关键操作

```python
srv.append(x)        # 末尾加一个
srv.extend([a, b])   # 末尾加一批
srv.insert(0, x)     # 指定位置插入
srv.remove(x)        # 按值删（不存在会报错）
srv.pop()            # 弹出末尾（可给索引）
srv[1:3]             # 切片，左闭右开
srv[::-1]            # 反转
srv.sort(key=...)    # 原地排序，返回 None
sorted(srv)          # 返回新列表
```

**最容易忘的**：`sort()` 原地改、返回 `None`；`sorted()` 返回新列表。写 `x = lst.sort()` 会得到 `None`。

### 字典的关键操作

```python
d["k"]                 # 取，键不存在报 KeyError
d.get("k", 默认值)      # 安全取
d["k"] = v             # 增/改
d.setdefault("k", [])  # 不存在才写入（做分组常用）
d.items()              # (键, 值) 对
d | d2                 # 3.9+ 合并字典
{**d, **d2}            # 老写法合并
```

### 推导式是什么

把 `for + if + append` 三行压成一行：

```python
result = [表达式 for 变量 in 可迭代对象 if 条件]
```

- `[...]` 列表推导、`{k: v ...}` 字典推导、`{x ...}` 集合推导；
- `(...)` 是**生成器表达式**，不立刻算，省内存。

**什么时候不该用**：循环体有副作用（打印、写文件、发请求）、嵌套超过两层、条件太长。可读性优先。

## 二、动手 A：用列表管理服务器清单

### 第 1 步：增删查改与切片

```bash
cd ~/py-lab
cat > list_basic.py <<'EOF'
servers = ["web-01", "web-02", "db-01"]
print("初始:", servers)

servers.append("cache-01")
servers.insert(0, "lb-01")
print("加完:", servers)

servers.remove("web-02")
print("删 web-02:", servers)

print("前两个:", servers[:2])
print("最后两个:", servers[-2:])
print("反转:", servers[::-1])

print("长度:", len(servers))
print("db-01 在不在:", "db-01" in servers)
EOF
python3 list_basic.py
# 预期：
# 初始: ['web-01', 'web-02', 'db-01']
# 加完: ['lb-01', 'web-01', 'web-02', 'db-01', 'cache-01']
# 删 web-02: ['lb-01', 'web-01', 'db-01', 'cache-01']
# 前两个: ['lb-01', 'web-01']
# 最后两个: ['db-01', 'cache-01']
# 反转: ['cache-01', 'db-01', 'web-01', 'lb-01']
# 长度: 4
# db-01 在不在: True
```

### 第 2 步：排序的两种写法，看清 `None`

```bash
cat > list_sort.py <<'EOF'
rows = [
    {"name": "web-01", "cpu": 35},
    {"name": "db-01",  "cpu": 82},
    {"name": "cache-01", "cpu": 12},
]

by_cpu = sorted(rows, key=lambda r: r["cpu"], reverse=True)
print("sorted 返回新列表:")
for r in by_cpu:
    print(" ", r["name"], r["cpu"])

ret = rows.sort(key=lambda r: r["cpu"])
print("rows.sort() 的返回值:", ret)
print("rows 已被原地排序:", [r["name"] for r in rows])
EOF
python3 list_sort.py
# 预期：
# sorted 返回新列表:
#   db-01 82
#   web-01 35
#   cache-01 12
# rows.sort() 的返回值: None
# rows 已被原地排序: ['cache-01', 'web-01', 'db-01']
```

### 第 3 步：遍历时删元素的坑

```bash
cat > list_remove_bug.py <<'EOF'
nums = [1, 2, 3, 4, 5, 6]

# 错误写法：边遍历边删，索引会错位
bad = nums.copy()
for n in bad:
    if n % 2 == 0:
        bad.remove(n)
print("错误结果:", bad)     # [1, 3, 5]? 不一定

# 正确写法一：推导式生成新列表
good1 = [n for n in nums if n % 2 != 0]
print("推导式:", good1)

# 正确写法二：倒序删
good2 = nums.copy()
for i in range(len(good2) - 1, -1, -1):
    if good2[i] % 2 == 0:
        good2.pop(i)
print("倒序删:", good2)
EOF
python3 list_remove_bug.py
# 预期：
# 错误结果: [1, 3, 5] 或 [1, 3, 6]（视元素而定，这就是 bug）
# 推导式: [1, 3, 5]
# 倒序删: [1, 3, 5]
```

**结论**：遍历时不要改列表长度。要筛就用推导式生成新列表。

## 三、动手 B：用字典做统计与分组

### 第 1 步：计数与安全取值

```bash
cat > dict_count.py <<'EOF'
logs = ["web-01", "db-01", "web-01", "cache-01", "web-01", "db-01"]

count = {}
for host in logs:
    count[host] = count.get(host, 0) + 1
print("手工计数:", count)

from collections import Counter
print("Counter  :", Counter(logs))
print("最常见  :", Counter(logs).most_common(1))

# 安全取值
print("不存在的键:", count.get("nope"))
print("带默认值  :", count.get("nope", 0))
EOF
python3 dict_count.py
# 预期：
# 手工计数: {'web-01': 3, 'db-01': 2, 'cache-01': 1}
# Counter  : Counter({'web-01': 3, 'db-01': 2, 'cache-01': 1})
# 最常见  : [('web-01', 3)]
# 不存在的键: None
# 带默认值  : 0
```

直接 `count["nope"]` 会抛 `KeyError`，这是新手最常见的崩溃点。

### 第 2 步：按字段分组

```bash
cat > dict_group.py <<'EOF'
hosts = [
    {"name": "web-01", "role": "web",  "cpu": 35},
    {"name": "web-02", "role": "web",  "cpu": 41},
    {"name": "db-01",  "role": "db",   "cpu": 82},
    {"name": "cache-01", "role": "cache", "cpu": 12},
]

groups = {}
for h in hosts:
    groups.setdefault(h["role"], []).append(h["name"])

for role, names in groups.items():
    print(f"{role}: {names}")
EOF
python3 dict_group.py
# 预期：
# web: ['web-01', 'web-02']
# db: ['db-01']
# cache: ['cache-01']
```

`setdefault(key, [])` 的意思是"键不存在就写入空列表，然后返回这个列表"，比 `if key not in d` 少三行。

### 第 3 步：合并与遍历

```bash
cat > dict_merge.py <<'EOF'
base = {"env": "prod", "region": "cn-north"}
override = {"env": "staging", "debug": True}

merged = {**base, **override}     # 后者覆盖前者
print("合并:", merged)

print("键:", list(merged.keys()))
print("值:", list(merged.values()))
for k, v in merged.items():
    print(f"  {k} = {v}")
EOF
python3 dict_merge.py
# 预期：
# 合并: {'env': 'staging', 'region': 'cn-north', 'debug': True}
# 键: ['env', 'region', 'debug']
# 值: ['staging', 'cn-north', True]
#   env = staging
#   region = cn-north
#   debug = True
```

Python 3.9+ 也可以用 `base | override`，效果一样。

## 四、动手 C：从 for 循环改写成推导式

### 第 1 步：列表推导（带条件）

```bash
cat > comp_list.py <<'EOF'
hosts = [
    {"name": "web-01", "cpu": 35},
    {"name": "web-02", "cpu": 91},
    {"name": "db-01",  "cpu": 82},
    {"name": "cache-01", "cpu": 12},
]

# 传统写法
hot_old = []
for h in hosts:
    if h["cpu"] > 80:
        hot_old.append(h["name"])

# 推导式
hot_new = [h["name"] for h in hosts if h["cpu"] > 80]

print("传统:", hot_old)
print("推导:", hot_new)
EOF
python3 comp_list.py
# 预期：
# 传统: ['web-02', 'db-01']
# 推导: ['web-02', 'db-01']
```

### 第 2 步：字典推导与集合推导

```bash
cat > comp_dict_set.py <<'EOF'
hosts = [
    {"name": "web-01", "cpu": 35},
    {"name": "web-02", "cpu": 91},
    {"name": "db-01",  "cpu": 82},
]

cpu_map = {h["name"]: h["cpu"] for h in hosts}
print("名字->CPU:", cpu_map)

names_upper = {h["name"].upper() for h in hosts}
print("大写集合:", names_upper)

# 集合天然去重
roles = ["web", "db", "web", "cache", "db"]
print("去重:", set(roles))
EOF
python3 comp_dict_set.py
# 预期：
# 名字->CPU: {'web-01': 35, 'web-02': 91, 'db-01': 82}
# 大写集合: {'WEB-01', 'WEB-02', 'DB-01'}（顺序不保证）
# 去重: {'web', 'db', 'cache'}
```

### 第 3 步：嵌套推导与生成器

```bash
cat > comp_nested.py <<'EOF'
matrix = [[1, 2, 3], [4, 5, 6]]

# 展平（两层 for，读法：先外层后内层）
flat = [x for row in matrix for x in row]
print("展平:", flat)

# 转置（用 zip 更清楚）
T = [list(col) for col in zip(*matrix)]
print("转置:", T)

# 生成器：不占内存，只能遍历一次
gen = (x * x for x in range(5))
print("生成器对象:", gen)
print("第一次遍历:", list(gen))
print("第二次遍历:", list(gen))   # 空了
EOF
python3 comp_nested.py
# 预期：
# 展平: [1, 2, 3, 4, 5, 6]
# 转置: [[1, 4], [2, 5], [3, 6]]
# 生成器对象: <generator object ...>
# 第一次遍历: [0, 1, 4, 9, 16]
# 第二次遍历: []
```

**生成器只能消费一次**，这是最常见的坑。要多次用就 `list(...)` 落地。

### 第 4 步：对比内存（为什么大文件要用生成器）

```bash
cat > gen_memory.py <<'EOF'
import sys

lst = [i for i in range(1000000)]
gen = (i for i in range(1000000))

print("列表字节:", sys.getsizeof(lst))
print("生成器字节:", sys.getsizeof(gen))
print("列表总和:", sum(lst))
print("生成器总和:", sum(gen))
EOF
python3 gen_memory.py
# 预期：
# 列表字节: 8000056 左右
# 生成器字节: 200 左右
# 列表总和: 499999500000
# 生成器总和: 499999500000
```

处理日志文件时，`sum(1 for line in f if "ERROR" in line)` 就是生成器，不会把整个文件读进内存。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `KeyError: 'xxx'` | 字典直接取值但键不存在 | 改 `d.get(k, 默认值)` 或先 `in` 判断 |
| `IndexError: list index out of range` | 索引越界 / 空列表取 `[0]` | 先判 `if lst:`，或 `lst[:1]` |
| 遍历删元素结果不对 | 边遍历边改长度 | 用推导式生成新列表，或倒序删 |
| `x = lst.sort()` 得到 None | `sort()` 原地排序返回 None | 用 `sorted(lst)` |
| 两个列表改一个另一个也变 | 赋值只是引用，没复制 | 用 `lst.copy()` / `list(lst)` / `copy.deepcopy` |
| 集合输出顺序每次不同 | set 无序 | 需要顺序就用 `sorted(set)` |
| 推导式报 `NameError` | 变量作用域写错 | 检查 `for` 变量名与表达式 |
| 生成器第二次遍历为空 | 生成器只能消费一次 | 需要多次用就 `list(gen)` |
| 推导式一行写太长看不懂 | 嵌套过深 | 退回普通 for 循环，可读性优先 |

## 六、五个坑

1. **赋值当复制**
   现象：改了 `b`，`a` 也跟着变。
   原因：`b = a` 只是同一个列表的另一个名字。
   怎么避免：浅拷贝 `b = a.copy()`；嵌套结构用 `copy.deepcopy(a)`。

2. **遍历时删元素**
   现象：明明该删的没删掉，或删多了。
   原因：删除后索引前移，遍历跳过元素。
   怎么避免：推导式筛出新列表，或 `for i in reversed(range(len(lst)))`。

3. **`sort()` 当 `sorted()` 用**
   现象：变量变成 `None`，后面全报错。
   原因：`list.sort()` 原地排序、返回 `None`。
   怎么避免：要新列表用 `sorted()`，要原地改才用 `.sort()`。

4. **默认参数用 `[]`/`{}`**
   现象：多次调用数据累积（第 5 章已踩过）。
   原因：可变默认值共享。
   怎么避免：默认 `None`，函数内创建。

5. **所有地方都上推导式**
   现象：一行 120 字符，三个月后自己都看不懂。
   原因：把嵌套循环、复杂条件硬塞进一行。
   怎么避免：超过一层 `for` 或两个 `if` 就拆回普通循环，或抽成函数。

## 七、本章要点与练习

**要点**

- 列表按位置、字典按名字、集合去重、元组不可变；
- `sort()` 原地返回 None，`sorted()` 返回新列表；
- 遍历不改长度，筛选用推导式生成新列表；
- `get()`/`setdefault()` 是字典防崩的两个工具；
- 生成器省内存但只能消费一次。

**练习**

1. 有一份 `["web-01","db-01","web-01",...]` 的日志，用 `Counter` 统计每台机器出现次数并打印 Top 3。
2. 把 10 个主机字典按 `role` 分组，输出形如 `{"web": [...], "db": [...]}`。
3. 用列表推导筛出 CPU > 80 的主机名，再用字典推导生成 `{名字: CPU}`。
4. 用生成器读取一个 100 MB 的日志文件，统计含 `ERROR` 的行数，观察内存占用。
5. 故意写一个"遍历时 remove"的 bug，记录错误结果，再用两种正确写法修好。
