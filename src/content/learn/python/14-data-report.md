---
title: 第 14 章 · 数据处理与报表：pandas 的实用姿势（手把手）
module: 进阶篇
summary: 从"用 Excel 拉了一下午报表"讲起，先讲清 DataFrame 的结构与"向量化"思维，再用手把手流程做一份销售报表：读 CSV → 清洗缺失与类型 → 分组聚合 → 透视表 → 排名 → 导出 Excel 多 sheet，最后讲八个最常见的 pandas 陷阱。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 装 Python 3 用 `yum install python3`（3.6，**pandas 只能用 1.x 老版本，`pandas 2.x` 需要 3.8+**），Rocky 9 为 3.9，Ubuntu 22.04 为 3.10；**`openpyxl` 是写 Excel 必需**，pandas 不再自带。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Python | 3.8+ | CentOS 7 用 pandas 1.3 |
| 包 | `pandas`、`openpyxl` | 2.x 与 1.x 写法本章兼容 |

```bash
mkdir -p ~/py-lab/ch14 && cd ~/py-lab/ch14
python3 -m venv .venv && source .venv/bin/activate
pip install --quiet pandas openpyxl
python -c "import pandas as pd; print(pd.__version__)"
# 预期：1.3.x（CentOS 7）或 2.x
```

### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：DataFrame 是"带标签的二维表"

| 概念 | 说明 | 类比 |
| --- | --- | --- |
| `DataFrame` | 二维表，有行索引与列名 | 一张 sheet |
| `Series` | 一列（带索引） | 一列 |
| 索引 index | 行的标识 | 行号/主键 |
| dtype | 每列类型 | 单元格格式 |
| 向量化 | 对整列同时运算 | 不用 for 循环 |

### 向量化 vs 循环（最关键的观念）

```python
# 慢：逐行
for i in range(len(df)):
    df.loc[i, "total"] = df.loc[i, "price"] * df.loc[i, "qty"]

# 快：整列运算（快 10~100 倍）
df["total"] = df["price"] * df["qty"]
```

**pandas 里出现 `for` 遍历行，几乎总是写错了**（除非确实要逐行 IO）。

### 常用对象一览

| 操作 | 代码 |
| --- | --- |
| 选列 | `df["col"]`、`df[["a","b"]]` |
| 按条件筛 | `df[df["x"] > 0]` |
| 排序 | `df.sort_values("x", ascending=False)` |
| 分组聚合 | `df.groupby("k")["v"].sum()` |
| 透视 | `df.pivot_table(...)` |
| 合并 | `df.merge(other, on="k")` |
| 缺失 | `df.isna()`、`df.fillna()` |

## 二、动手 A：造数据并读进来

### 第 1 步：造一份"脏"CSV

```bash
cat > sales.csv <<'EOF'
date,region,rep,product,qty,price
2026-12-01,东京,水冰月,A,3,120.5
2026-12-01,东京,水野亚美,B,2,80
2026-12-02,大阪,火野丽,A,5,120.5
2026-12-02,大阪,火野丽,C,,45
2026-12-03,京都,木野真琴,B,1,80
2026-12-03,东京,水冰月,C,4,45
2026-12-04,东京,爱野美奈子,A,2,120.5
2026-12-04,大阪,火野丽,B,-1,80
2026-12-05,京都,木野真琴,A,6,120.5
2026-12-05,,水冰月,B,3,80
EOF

wc -l sales.csv
# 预期：11 sales.csv（含表头）
```

### 第 2 步：读进来并做第一眼体检

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv")
print(df.shape)          # (10, 6)
print(df.dtypes)
print(df.head(3).to_string(index=False))
print(df.isna().sum())
PY
# 预期：形状、每列类型、前 3 行、每列缺失数（qty 1 个、region 1 个）
```

**`df.head()` 与 `df.dtypes` 是每次读数据必看的两个**：先确认列名对不对、类型对不对。

### 第 3 步：类型与日期转换

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
print(df.dtypes["date"])
print(df["date"].min(), df["date"].max())

# 数值列显式转换（脏数据变 NaN）
df["qty"] = pd.to_numeric(df["qty"], errors="coerce")
print(df["qty"].isna().sum())
PY
# 预期：datetime64[ns] / 2026-12-01 00:00:00 2026-12-05 00:00:00 / 1
```

**`parse_dates` 在读取时就转好**，比读进来再 `to_datetime` 更省事。

## 三、动手 B：清洗

### 第 1 步：处理缺失与异常

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
df["qty"] = pd.to_numeric(df["qty"], errors="coerce")

print("清洗前:", len(df))
print(df[df["qty"].isna() | (df["qty"] < 0) | df["region"].isna()].to_string(index=False))

# 规则：qty 缺失按 0 计（视为未成交），负数视为录入错误 → 丢弃，region 缺失 → 归为"未知"
df["qty"] = df["qty"].fillna(0)
df = df[df["qty"] >= 0].copy()
df["region"] = df["region"].fillna("未知")

print("清洗后:", len(df))
print(df.isna().sum().to_string())
PY
# 预期：清洗前 10；列出 3 条异常；清洗后 9；各列缺失均为 0
```

**`df[...] .copy()` 必须加**：否则后面赋值会触发 `SettingWithCopyWarning`。

### 第 2 步：加派生列

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
df["qty"] = pd.to_numeric(df["qty"], errors="coerce").fillna(0)
df = df[df["qty"] >= 0].copy()
df["region"] = df["region"].fillna("未知")

df["amount"] = df["qty"] * df["price"]
df["weekday"] = df["date"].dt.day_name()
df["is_big"] = df["amount"] >= 300

print(df[["date","region","rep","amount","weekday","is_big"]].head(5).to_string(index=False))
PY
# 预期：5 行，含金额、星期、是否大单
```

**`df["date"].dt` 访问日期属性**：`dt.day`、`dt.month`、`dt.day_name()`。

### 第 3 步：去重与重复值检查

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
print("重复行数:", df.duplicated().sum())

# 造一条重复
df2 = pd.concat([df, df.iloc[[0]]], ignore_index=True)
print("加一条后:", len(df2), "重复:", df2.duplicated().sum())

dedup = df2.drop_duplicates(subset=["date","region","rep","product"], keep="first")
print("按业务键去重后:", len(dedup))
PY
# 预期：0 / 11 重复:1 / 10
```

## 四、动手 C：聚合、透视与导出

### 第 1 步：分组聚合

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
df["qty"] = pd.to_numeric(df["qty"], errors="coerce").fillna(0)
df = df[df["qty"] >= 0].copy()
df["region"] = df["region"].fillna("未知")
df["amount"] = df["qty"] * df["price"]

by_region = (df.groupby("region")
               .agg(orders=("product", "count"),
                    qty=("qty", "sum"),
                    amount=("amount", "sum"),
                    avg_amount=("amount", "mean"))
               .sort_values("amount", ascending=False))
print(by_region.round(1).to_string())
PY
# 预期：4 行区域汇总，金额降序
```

**`agg` 用"新列名=(源列, 函数)"**，比 `agg({"col": "sum"})` 更清晰。

### 第 2 步：多级分组与占比

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
df["qty"] = pd.to_numeric(df["qty"], errors="coerce").fillna(0)
df = df[df["qty"] >= 0].copy()
df["region"] = df["region"].fillna("未知")
df["amount"] = df["qty"] * df["price"]

total = df["amount"].sum()
by_rep = df.groupby(["region","rep"])["amount"].sum().reset_index()
by_rep["pct"] = (by_rep["amount"] / total * 100).round(1)
print(by_rep.sort_values("amount", ascending=False).to_string(index=False))
print("总计:", round(total, 1))
PY
# 预期：按（区域,销售）列出金额与占比，总计
```

### 第 3 步：透视表（二维汇总）

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
df["qty"] = pd.to_numeric(df["qty"], errors="coerce").fillna(0)
df = df[df["qty"] >= 0].copy()
df["region"] = df["region"].fillna("未知")
df["amount"] = df["qty"] * df["price"]

pivot = df.pivot_table(index="region", columns="product",
                       values="amount", aggfunc="sum", fill_value=0)
print(pivot.round(1).to_string())
print()
print("行合计:", pivot.sum(axis=1).round(1).to_dict())
PY
# 预期：区域×产品的金额矩阵，缺的填 0
```

**`pivot_table` = `groupby` 的二维版**，`fill_value=0` 必加，否则到处 NaN。

### 第 4 步：导出 Excel 多 sheet

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
df["qty"] = pd.to_numeric(df["qty"], errors="coerce").fillna(0)
df = df[df["qty"] >= 0].copy()
df["region"] = df["region"].fillna("未知")
df["amount"] = (df["qty"] * df["price"]).round(2)

detail = df[["date","region","rep","product","qty","price","amount"]]
by_region = (df.groupby("region", as_index=False)
               .agg(orders=("product","count"), amount=("amount","sum"))
               .sort_values("amount", ascending=False))
pivot = df.pivot_table(index="region", columns="product",
                       values="amount", aggfunc="sum", fill_value=0).round(2)

with pd.ExcelWriter("report.xlsx", engine="openpyxl") as w:
    detail.to_excel(w, sheet_name="明细", index=False)
    by_region.to_excel(w, sheet_name="区域汇总", index=False)
    pivot.to_excel(w, sheet_name="区域x产品")

print("已生成 report.xlsx")
print(by_region.to_string(index=False))
PY

ls -lh report.xlsx
python3 -c "
import pandas as pd
x = pd.ExcelFile('report.xlsx')
print('sheets:', x.sheet_names)
print(pd.read_excel(x, '区域汇总').to_string(index=False))
"
# 预期：文件存在；sheets 三个；区域汇总能读回
```

**验证导出的正确方式**：读回来检查 sheet 名与行数，不要只看文件存在。

### 第 5 步：TOP N 与阈值标记

```bash
python3 - <<'PY'
import pandas as pd

df = pd.read_csv("sales.csv", parse_dates=["date"])
df["qty"] = pd.to_numeric(df["qty"], errors="coerce").fillna(0)
df = df[df["qty"] >= 0].copy()
df["region"] = df["region"].fillna("未知")
df["amount"] = df["qty"] * df["price"]

top2 = df.nlargest(2, "amount")[["date","rep","product","amount"]]
print("TOP2 单笔:")
print(top2.to_string(index=False))

# 用条件列标记，不用 apply
df["level"] = "普通"
df.loc[df["amount"] >= 300, "level"] = "大单"
df.loc[df["amount"] == 0, "level"] = "未成交"
print(df["level"].value_counts().to_string())
PY
# 预期：TOP2 两行；等级计数
```

**`np.select` 或 `loc` 分层赋值**，比 `apply(lambda)` 快得多。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 数字列变 object | 有脏字符串 | `dtypes`、`pd.to_numeric(errors="coerce")` |
| 日期当字符串比大小 | 没 parse | `parse_dates` 或 `to_datetime` |
| `SettingWithCopyWarning` | 切片上赋值 | `.copy()` |
| 分组后列不见了 | 用了 `as_index` / 多层索引 | `reset_index()` |
| 透视表一堆 NaN | 没 `fill_value` | 加 `fill_value=0` |
| 导 Excel 报错 | 缺 `openpyxl` | `pip install openpyxl` |
| 内存爆 | 读全量/循环拼接 | `usecols`、`chunksize` |
| 求和结果怪 | 有负数/重复 | 先看 `describe()` 与 `duplicated()` |

## 六、五个坑

1. **用 for 遍历行做计算**
   现象：10 万行跑几分钟。
   怎么避免：整列运算，必要时 `np.where`/`loc`。

2. **在切片上赋值**
   现象：改动丢失或警告。
   怎么避免：`.copy()` 后再改。

3. **不检查类型**
   现象：`"1,234"` 当字符串求和变拼接。
   怎么避免：读入后立刻看 `dtypes`。

4. **`fillna(0)` 用在所有列**
   现象：把本该缺失的字符串也填成 0。
   怎么避免：按列指定 `df["qty"].fillna(0)`。

5. **只导出不验证**
   现象：交付的 Excel 表头错行。
   怎么避免：读回 `read_excel` 检查。

## 七、本章要点与练习

**要点**

- DataFrame 是带标签的二维表，索引与列名都可操作；
- 向量化代替 for，速度差一个数量级；
- 读入就看 `shape/dtypes/head/isna`；
- 分组用 `agg(新名=(列, 函数))`，透视用 `pivot_table(fill_value=0)`；
- 导出后读回验证。

**练习**

1. 把 `sales.csv` 读进来，打印形状、类型、缺失统计。
2. 清洗规则改为"qty 缺失按 1 计"，对比总金额变化。
3. 按 `rep` 分组，输出每人订单数、总额、客单价。
4. 做一张"区域×产品"透视表并导出到 Excel 第三个 sheet。
5. 用 `nlargest` 找出金额 TOP3，并给 >=300 的订单打"大单"标记。
