---
title: 数仓建模：维度设计、缓慢变化维与口径一致（手把手）
module: 进阶篇
summary: 从"运营、财务、老板三个口径的 GMV 全不一样"讲起，先讲清 ODS/DWD/DWS/ADS 各层该干什么、星型与雪花怎么选，再动手用 DuckDB 从原始订单建出三层表、实现 SCD2 历史维度、并用一份指标字典把口径钉死。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：主路线用 **DuckDB**（单文件、免服务、CentOS 7 也能装）。想用 MySQL 的，见第 C 节。

| 系统 | 装 DuckDB | 说明 |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `pip install duckdb` | 推荐 |
| Rocky 8 / Alma 8 | `pip install duckdb` | 可用 |
| CentOS 7 | `python3 -m pip install duckdb` | 需先装 python3 |
| Ubuntu / Debian | `apt install -y python3-pip && pip3 install duckdb` | 推荐 |
| Debian 12 | 注意 PEP 668：`pipx` 或 `python3 -m venv` | 见下 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 已有 venv 更好 |
| DuckDB 1.x | 本章唯一依赖 |

```bash
source ~/bd-venv/bin/activate 2>/dev/null || true
python3 -c "import duckdb; print('duckdb', duckdb.__version__)"
# 若报 ModuleNotFoundError：
#   Rocky/Ubuntu: pip install duckdb
#   Debian 12 报 externally-managed-environment: python3 -m venv ~/dw-venv && ~/dw-venv/bin/pip install duckdb
mkdir -p ~/bd-lab/dw && cd ~/bd-lab/dw
# 预期：duckdb 1.x
```

## 一、先弄懂：分层的意义与星的形状

### 四层各干什么

| 层 | 全称 | 存什么 | 谁用 |
| --- | --- | --- | --- |
| ODS | 操作数据层 | 原样贴源，不做业务加工 | 排障、回溯 |
| DWD | 明细数据层 | 一行一事件，清洗+规范化 | 分析师 |
| DWS | 汇总数据层 | 按主题/维度预聚合 | 报表 |
| ADS | 应用数据层 | 直接喂给某个看板 | 应用 |

**为什么不能只有一层**：口径散落在各处 SQL 里，谁改谁错；分层是把"口径"收敛到一个地方。

### 星型 vs 雪花

| 模型 | 结构 | 优点 | 缺点 |
| --- | --- | --- | --- |
| 星型 | 事实表 + 扁平维度 | Join 少、查询快 | 维度有冗余 |
| 雪花 | 维度再规范化 | 省空间 | Join 多、难用 |
| 宽表 | 全打平 | 最快 | 存储大、更新难 |

**结论**：分析型系统优先星型；维度属性高度重复且极大时才拆雪花。

### 事实表的三种粒度

| 类型 | 一行代表 | 例子 |
| --- | --- | --- |
| 事务事实 | 一次业务事件 | 一笔订单 |
| 周期快照 | 某时刻的状态 | 每日库存余额 |
| 累积快照 | 一个流程的全生命周期 | 订单从下单到签收 |

### SCD2 的核心

```text
维度表不只存"现在"，还存"历史"：
user_id | city | start_date | end_date   | is_current
u1      | 太原 | 2026-01-01 | 2026-06-30 | false
u1      | 石家庄 | 2026-07-01 | 9999-12-31 | true
```

**为什么需要**：用户在 3 月下单时在太原，7 月搬到石家庄；按"当前城市"统计 3 月数据就错了。

## 二、动手 A：从 ODS 建到 DWS

### 第 1 步：造源数据（ODS）

```bash
cat > build_ods.py <<'PY'
import duckdb, random
from datetime import date, timedelta

con = duckdb.connect('dw.duckdb')
con.execute("DROP TABLE IF EXISTS ods_orders")
con.execute("""
CREATE TABLE ods_orders (
  order_id VARCHAR, user_id VARCHAR, city VARCHAR,
  amount DOUBLE, status VARCHAR, dt DATE
)""")

random.seed(3)
cities = ['太原', '石家庄', '北京']
rows = []
d0 = date(2026, 11, 1)
for i in range(500):
    d = d0 + timedelta(days=i % 30)
    rows.append((f'o{i}', f'u{i % 50}', random.choice(cities),
                 round(random.uniform(10, 500), 2),
                 random.choices(['paid', 'refund', 'created'], [80, 10, 10])[0], d))

con.executemany("INSERT INTO ods_orders VALUES (?,?,?,?,?,?)", rows)
print('ODS 行数:', con.execute("SELECT count(*) FROM ods_orders").fetchone()[0])
print(con.execute("SELECT * FROM ods_orders LIMIT 3").fetchdf().to_string(index=False))
PY
python3 build_ods.py
# 预期：ODS 行数 500 + 三行样例
```

### 第 2 步：建 DWD（清洗 + 只保留有效订单）

```bash
cat > build_dwd.py <<'PY'
import duckdb
con = duckdb.connect('dw.duckdb')

con.execute("DROP TABLE IF EXISTS dwd_order_detail")
con.execute("""
CREATE TABLE dwd_order_detail AS
SELECT
  order_id,
  user_id,
  city,
  amount,
  status,
  dt,
  date_trunc('month', dt) AS dt_month
FROM ods_orders
WHERE amount > 0                       -- 清洗：非法金额
  AND status IN ('paid', 'refund')     -- 只保留已支付/已退款
""")
print('DWD 行数:', con.execute("SELECT count(*) FROM dwd_order_detail").fetchone()[0])
print('按状态:', con.execute(
    "SELECT status, count(*) c FROM dwd_order_detail GROUP BY 1 ORDER BY 1").fetchall())
PY
python3 build_dwd.py
# 预期：DWD 行数 < 500（去掉 created 与非法金额）
```

### 第 3 步：建 DWS 与 ADS（口径只写一次）

```bash
cat > build_dws.py <<'PY'
import duckdb
con = duckdb.connect('dw.duckdb')

# DWS：城市 × 月 的汇总
con.execute("DROP TABLE IF EXISTS dws_city_month")
con.execute("""
CREATE TABLE dws_city_month AS
SELECT
  city,
  dt_month,
  count(*) FILTER (WHERE status = 'paid')            AS paid_orders,
  sum(amount) FILTER (WHERE status = 'paid')         AS gmv,
  sum(amount) FILTER (WHERE status = 'refund')       AS refund_amt,
  count(DISTINCT user_id)                            AS buyers
FROM dwd_order_detail
GROUP BY city, dt_month
""")

# ADS：给"城市月报"看板的宽表
con.execute("DROP TABLE IF EXISTS ads_city_month_report")
con.execute("""
CREATE TABLE ads_city_month_report AS
SELECT
  city, dt_month, paid_orders, round(gmv, 2) AS gmv,
  round(refund_amt, 2) AS refund_amt,
  buyers,
  round(gmv / NULLIF(paid_orders, 0), 2) AS avg_order_value
FROM dws_city_month
ORDER BY dt_month, city
""")
print(con.execute("SELECT * FROM ads_city_month_report LIMIT 6").fetchdf().to_string(index=False))
PY
python3 build_dws.py
# 预期：城市 × 月 的 GMV、单量、客单价
```

| 层 | 表 | 行数级 |
| --- | --- | --- |
| ODS | `ods_orders` | 原始条数 |
| DWD | `dwd_order_detail` | 有效事件数 |
| DWS | `dws_city_month` | 城市 × 月 |
| ADS | `ads_city_month_report` | 看板一行 |

## 三、动手 B：SCD2 维度与口径字典

### 第 1 步：实现 SCD2（城市变更留历史）

```bash
cat > scd2.py <<'PY'
import duckdb
con = duckdb.connect('dw.duckdb')

con.execute("DROP TABLE IF EXISTS dim_user")
con.execute("""
CREATE TABLE dim_user (
  user_sk INTEGER, user_id VARCHAR, city VARCHAR,
  start_date DATE, end_date DATE, is_current BOOLEAN
)""")

# 初始快照（2026-11-01 全部用户都在"太原"或"北京"）
con.execute("""
INSERT INTO dim_user
SELECT row_number() OVER (ORDER BY user_id), user_id,
       CASE WHEN CAST(substr(user_id,2) AS INT) % 2 = 0 THEN '太原' ELSE '北京' END,
       DATE '2026-11-01', DATE '9999-12-31', TRUE
FROM (SELECT DISTINCT user_id FROM ods_orders)
""")

# 变更：u10 在 2026-11-15 搬到石家庄（关旧开新）
con.execute("""
UPDATE dim_user SET end_date = DATE '2026-11-14', is_current = FALSE
WHERE user_id = 'u10' AND is_current = TRUE
""")
con.execute("""
INSERT INTO dim_user
SELECT (SELECT max(user_sk)+1 FROM dim_user), 'u10', '石家庄',
       DATE '2026-11-15', DATE '9999-12-31', TRUE
""")

print(con.execute("""
SELECT user_id, city, start_date, end_date, is_current
FROM dim_user WHERE user_id = 'u10' ORDER BY start_date
""").fetchdf().to_string(index=False))
PY
python3 scd2.py
# 预期：u10 两行——太原(已关闭) + 石家庄(当前)
```

### 第 2 步：按"下单当时的城市"统计（SCD2 的价值）

```bash
cat > asof_join.py <<'PY'
import duckdb
con = duckdb.connect('dw.duckdb')

q = """
SELECT d.city AS city_at_order, count(*) AS orders, round(sum(f.amount),2) AS amt
FROM dwd_order_detail f
JOIN dim_user d
  ON f.user_id = d.user_id
 AND f.dt BETWEEN d.start_date AND d.end_date
WHERE f.status = 'paid'
GROUP BY 1 ORDER BY amt DESC
"""
print(con.execute(q).fetchdf().to_string(index=False))

q2 = """
SELECT d.city AS city_now, count(*) AS orders
FROM dwd_order_detail f
JOIN dim_user d ON f.user_id = d.user_id AND d.is_current
WHERE f.status = 'paid'
GROUP BY 1 ORDER BY orders DESC
"""
print('\n按当前城市口径（会失真）：')
print(con.execute(q2).fetchdf().to_string(index=False))
PY
python3 asof_join.py
# 预期：两种口径结果不同 —— 这就是"回头看历史会变"的根源
```

| 口径 | Join 条件 | 适用 |
| --- | --- | --- |
| 历史口径 | `dt BETWEEN start_date AND end_date` | 复盘、归因 |
| 当前口径 | `is_current = TRUE` | 现在的用户画像 |

### 第 3 步：写一份指标字典（口径唯一）

```bash
cat > metrics_dict.yaml <<'YAML'
metrics:
  gmv:
    name: 成交总额
    definition: sum(amount) where status='paid'
    source: dwd_order_detail
    excludes: [退款单, 未支付单]
    owner: 数据组
  paid_orders:
    name: 支付单量
    definition: count(*) where status='paid'
    source: dwd_order_detail
  avg_order_value:
    name: 客单价
    definition: gmv / paid_orders
    note: 分母为 0 时返回 NULL，不返回 0
YAML
python3 -c "import sys;print(open('metrics_dict.yaml',encoding='utf-8').read()[:200])"
# 预期：打印前 200 字符
```

**规则**：任何看板/报表引用指标，只能引用字典里的定义，不允许自己写 `sum(amount)`。

## 四、动手 C：换 MySQL 也能做（选做）

### 第 1 步：装库与建表

```bash
# Rocky/RHEL 系
# dnf install -y mysql-server && systemctl enable --now mysqld && mysql_secure_installation
# Ubuntu/Debian
# apt install -y mysql-server && systemctl enable --now mysql

mysql -uroot -p <<'SQL'
CREATE DATABASE IF NOT EXISTS dw DEFAULT CHARSET utf8mb4;
USE dw;
CREATE TABLE IF NOT EXISTS ods_orders (
  order_id VARCHAR(32) PRIMARY KEY, user_id VARCHAR(32), city VARCHAR(32),
  amount DECIMAL(12,2), status VARCHAR(16), dt DATE
);
SELECT COUNT(*) FROM ods_orders;
SQL
# 预期：能连上并返回 0（空表）
```

### 第 2 步：方言差异对照

| 能力 | DuckDB | MySQL 8 | Hive/Spark SQL |
| --- | --- | --- | --- |
| 条件聚合 | `count(*) FILTER (WHERE ...)` | `SUM(CASE WHEN ...)` | `SUM(CASE WHEN ...)` |
| 日期截断 | `date_trunc('month', dt)` | `DATE_FORMAT(dt,'%Y-%m-01')` | `trunc(dt,'MM')` |
| 窗口 | 支持 | 8.0+ 支持 | 支持 |
| 建表即查 | `CREATE TABLE AS SELECT` | 支持 | 支持 |
| 半结构化 | 原生 JSON | JSON 函数 | `get_json_object` |

```bash
echo "口诀：口径写成'业务语言'，落地时按方言翻译；不要反过来用某个引擎的写法定义口径。"
# 预期：打印口诀
```

### 第 3 步：慢变维在 MySQL 里的写法要点

| 步骤 | SQL 要点 |
| --- | --- |
| 关旧 | `UPDATE dim SET end_date=?, is_current=0 WHERE id=? AND is_current=1` |
| 开新 | `INSERT INTO dim (...) VALUES (...)` |
| 幂等 | 加唯一索引 `(user_id, start_date)` 防重复插入 |
| 事务 | 关旧+开新放同一事务 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 三个部门 GMV 不同 | 口径散落各处 | 指标字典是否存在 |
| 历史报表数字变了 | 用了当前维度 join | 是否 as-of join |
| 维度表越来越大 | SCD2 无关闭逻辑 | `is_current` 唯一性 |
| 明细表有重复订单 | 上游重复投递 | 主键 + 去重 |
| 汇总表与明细对不上 | 过滤条件不一致 | 对比 where 子句 |
| 客单价为 0 或异常 | 分母 0 未处理 | `NULLIF` |

## 六、五个坑

1. **只建宽表不分层**
   现象：改一个口径要改十个 SQL。
   怎么避免：ODS→DWD→DWS→ADS，口径只写在 DWS。

2. **用当前维度查历史**
   现象：复盘结论完全相反。
   怎么避免：as-of join（时间区间 join）。

3. **SCD2 忘记关旧记录**
   现象：一个用户两条 `is_current=TRUE`。
   怎么避免：唯一索引 + 事务。

4. **金额用 `DOUBLE`**
   现象：月度汇总差几分。
   怎么避免：`DECIMAL(12,2)`。

5. **指标没有 owner**
   现象：没人敢改也没人负责。
   怎么避免：字典里写 owner 与变更记录。

## 七、本章要点与练习

**要点**

- 分层是为了让口径收敛，不是为了好看；
- 分析场景优先星型，维度冗余换查询简单；
- 事实表先定粒度，再定维度；
- SCD2 解决"历史会变"，靠 start/end + is_current；
- 指标字典是口径唯一的落点。

**练习**

1. 给 `dwd_order_detail` 加一列 `is_refund`，并在 DWS 里算退款率。
2. 把 `dim_user` 的 SCD2 改成"只留最近 3 个版本"，写出清理 SQL。
3. 用 MySQL 方言重写 `dws_city_month` 的条件聚合。
4. 给 `metrics_dict.yaml` 补 `refund_rate`，并说明分母。
5. 解释：为什么"宽表打平"不适合作为唯一模型。
