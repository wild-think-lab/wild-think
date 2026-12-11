---
title: 第 12 章 · 容量与分库分表：什么时候才该分（手把手）
module: 进阶篇
summary: 先用数据算出单库到底能扛多少、还剩多少空间，再判断该优化、归档、读写分离还是分片；真要分就给两种可落地的分片方案、路由查询与跨片聚合写法，最后列出分片后的运维清单。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；MySQL 安装包名不同（`mysql-server` 在 Rocky 是 `mysqld` 服务名）。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| MySQL | 8.0+（第 5–11 章同一实例） | 用来算容量 |
| 数据 | `shop` 库（第 8 章） | 不够就造 100 万行 |
| Python | 3.10+ 或 bash | 做分片路由演示 |
| 权限 | root | 建库建表 |

```bash
mysql -uroot -p -e "SELECT VERSION(), @@innodb_page_size/1024 AS page_kb;"
# 预期：8.0.x | 16
```

## 一、先弄懂：容量问题的四种解法，分片是最后一个

遇到"库越来越慢/越来越大"，**先排除前三种，再考虑分片**：

| 解法 | 解决什么 | 代价 |
| --- | --- | --- |
| 索引与 SQL 优化 | 单表百万级慢查询 | 低 |
| 归档冷数据 | 表行数无上限增长 | 低 |
| 读写分离 | 读多写少的压力 | 中（延迟问题） |
| **分库分表** | 单机写入/存储到顶 | 高（跨片查询、事务、运维） |

**分片是不可逆的架构升级**：一旦分了，join、事务、分页、统计、唯一约束全部要重写。

### 单库到底能扛多少（用来判断"该不该分"）

| 维度 | 经验上限 | 说明 |
| --- | --- | --- |
| 单表行数 | 千万级（InnoDB，有主键） | 超过后 DDL、备份变慢 |
| 单表大小 | 50–100 GB | 备份/恢复窗口变长 |
| 单库 QPS | 数千–数万（看硬件） | 写为主时更低 |
| 单库连接 | 数百–数千 | 与内存强相关 |

**这些是量级参考，不是红线**：真正决定的是"你的备份窗口、DDL 时间、恢复 RTO 还能不能接受"。

### 分片的两个维度

```
垂直分库：按业务拆（订单库、用户库、商品库）→ 优先做
水平分表：同一张表按规则拆成 N 份（order_0..order_3）→ 最后做
```

**先垂直，再水平**：垂直拆分几乎不影响业务逻辑，水平拆分要改所有 SQL。

## 二、动手 A：先算出真实容量

### 第 1 步：看库和表的大小

```bash
mysql -uroot -p -e "
SELECT table_schema, table_name,
       table_rows,
       ROUND(data_length/1024/1024,1) AS data_mb,
       ROUND(index_length/1024/1024,1) AS idx_mb,
       ROUND((data_length+index_length)/1024/1024,1) AS total_mb
FROM information_schema.tables
WHERE table_schema NOT IN ('mysql','sys','performance_schema','information_schema')
ORDER BY (data_length+index_length) DESC LIMIT 10;"
# 预期：列出最大的 10 张表
```

**`table_rows` 是估算值**（InnoDB 采样），要精确就用 `COUNT(*)`。

### 第 2 步：算出单行平均大小与增长率

```bash
mysql -uroot -p -e "
SELECT COUNT(*) AS rows_now,
       ROUND((data_length+index_length)/COUNT(*),0) AS bytes_per_row
FROM information_schema.tables t
JOIN (SELECT COUNT(*) c FROM shop.account) x
WHERE t.table_schema='shop' AND t.table_name='account';"
# 预期：行数与每行字节数
```

更实用的算法：**看磁盘增长趋势**

```bash
df -h /var/lib/mysql
sleep 60
df -h /var/lib/mysql
# 对比两分钟的增量，按业务峰值外推
```

### 第 3 步：算"还能撑多久"

```text
当前库大小 S = 120 GB
每日增长 g = 2 GB/天（按峰值日志算）
磁盘剩余 R = 300 GB
安全水位 70% → 可用 0.7×420 - 120 = 174 GB
可撑天数 = 174 / 2 ≈ 87 天
```

```bash
# 用 SQL 直接算（把 420 换成你的盘容量）
mysql -uroot -p -e "
SELECT ROUND(SUM(data_length+index_length)/1024/1024/1024,1) AS db_gb
FROM information_schema.tables
WHERE table_schema='shop';"
```

**结论要以"天"为单位**，而不是"看起来还行"。少于 90 天就必须行动。

### 第 4 步：判断瓶颈在 CPU、IO 还是锁

```bash
mysql -uroot -p -e "SHOW GLOBAL STATUS LIKE 'Innodb_row_lock_time_avg';"
# 预期：毫秒数；很大说明是锁不是容量

iostat -x 1 3 2>/dev/null | tail -10
# 预期：%util 接近 100 说明 IO 到顶
```

| 指标 | 到顶表现 | 该做什么 |
| --- | --- | --- |
| CPU | `top` 里 mysqld 长期 90%+ | 优化 SQL / 加从库 |
| IO | `%util` 100、await 高 | 换 SSD / 分库 |
| 锁 | `row_lock_time_avg` 高 | 拆事务 / 调索引 |
| 连接 | `Threads_connected` 打满 | 连接池 / 分库 |

## 三、动手 B：三种"不分片"的解法先做到位

### 第 1 步：归档冷数据

```bash
# 建归档表（同结构）
mysql -uroot -p <<'SQL'
USE shop;
CREATE TABLE IF NOT EXISTS account_archive LIKE account;
SQL
```

```bash
# 分批搬迁（每次 1000 行，避免长事务）
mysql -uroot -p <<'SQL'
USE shop;
INSERT INTO account_archive
SELECT * FROM account WHERE updated_at < DATE_SUB(NOW(), INTERVAL 180 DAY) LIMIT 1000;
SQL
# 预期：Query OK, N rows affected
```

```bash
mysql -uroot -p -e "USE shop; DELETE a FROM account a JOIN account_archive b ON a.id=b.id LIMIT 1000;"
# 预期：分批删除，避免锁表与长事务
```

**顺序必须是"先插归档，再删原表"**：反过来会丢数据。归档前务必做一次全备（第 8 章）。

### 第 2 步：读写分离（第 7 章已有主从）

```text
写 → 主库
读 → 从库（可容忍延迟的查询）
强一致读 → 主库（下单后立即查订单）
```

**判断延迟是否可接受**：

```bash
mysql -uroot -p -e "SHOW REPLICA STATUS\G" | grep Seconds_Behind
# 预期：0 或个位数秒
```

### 第 3 步：只查需要的列 + 覆盖索引

```bash
mysql -uroot -p -e "USE shop; EXPLAIN SELECT id,name FROM account WHERE name='A'\G"
# 预期：Extra 里出现 Using index（覆盖索引，不回表）
```

**这一条常常能把单表撑到几千万行还够用**，成本最低。

## 四、动手 C：真要分片时怎么做

### 第 1 步：选分片键（决定一切）

| 候选键 | 优点 | 缺点 |
| --- | --- | --- |
| 用户 ID | 同一用户数据同片，查询集中 | 大客户造成热点 |
| 订单 ID（雪花） | 分布均匀 | 按用户查要跨片 |
| 时间 | 归档方便 | 最新数据全打一片（热点） |

**分片键的选择标准**：**最高频的查询条件**就是分片键。订单系统 90% 查询带用户 ID，就用用户 ID。

### 第 2 步：路由逻辑（取模 vs 范围）

```python
# shard.py —— 两种路由的对比演示
def by_mod(uid: int, n: int = 4) -> int:
    return uid % n

def by_range(uid: int, n: int = 4) -> int:
    return min(uid // (1000 // n), n - 1)

for uid in (1, 7, 1001, 2500, 3999):
    print(uid, "mod->", by_mod(uid), "range->", by_range(uid))
```

```bash
python3 shard.py
# 预期：每个 uid 对应的两个分片号
```

| 方式 | 优点 | 缺点 |
| --- | --- | --- |
| 取模 | 均匀 | 扩容要重分布（4→5 几乎全动） |
| 范围 | 扩容方便 | 易热点 |
| 一致性哈希 | 扩容只动一部分 | 实现复杂 |
| 预分片（1024 逻辑片） | 扩容平滑 | 需要映射表 |

**生产推荐"预分片"**：先按 1024 个逻辑片取模，再把这些逻辑片映射到物理库，扩容时只搬逻辑片。

### 第 3 步：建物理分表并写路由层

```bash
for i in 0 1 2 3; do
  mysql -uroot -p -e "CREATE DATABASE IF NOT EXISTS shop_$i;
  CREATE TABLE IF NOT EXISTS shop_$i.account LIKE shop.account;"
done
mysql -uroot -p -e "SHOW DATABASES LIKE 'shop_%';"
# 预期：shop_0..shop_3
```

```python
# route.py —— 写入与查询都走同一套路由
import pymysql

SHARDS = [f"shop_{i}" for i in range(4)]

def shard_of(uid: int) -> str:
    return SHARDS[uid % len(SHARDS)]

def insert_account(conn_factory, uid: int, name: str, balance: float) -> None:
    db = shard_of(uid)
    with conn_factory(db) as conn, conn.cursor() as cur:
        cur.execute(
            f"INSERT INTO {db}.account (id, name, balance) VALUES (%s,%s,%s)",
            (uid, name, balance),
        )

def get_account(conn_factory, uid: int):
    db = shard_of(uid)
    with conn_factory(db) as conn, conn.cursor() as cur:
        cur.execute(f"SELECT * FROM {db}.account WHERE id=%s", (uid,))
        return cur.fetchone()
```

**要点：写入和查询必须用同一个 `shard_of`**，两处逻辑不一致就会"写进去查不到"。

### 第 4 步：跨片查询与聚合

```python
# 按名字查（不带分片键）→ 必须扫全部分片
def find_by_name(conn_factory, name: str):
    out = []
    for db in SHARDS:
        with conn_factory(db) as conn, conn.cursor() as cur:
            cur.execute(f"SELECT * FROM {db}.account WHERE name=%s", (name,))
            out.extend(cur.fetchall())
    return out

# 全局计数（不能 SELECT COUNT(*) 一次搞定）
def total_count(conn_factory) -> int:
    return sum(
        (lambda: (lambda conn, cur: (cur.execute(f"SELECT COUNT(*) FROM {db}.account"),
                                     cur.fetchone()[0])[1])(*[conn, conn.cursor()]))()
        for db in SHARDS
    )
```

**跨片聚合的三条路**：应用层汇总（简单）、中间件（ShardingSphere）、把结果同步到 OLAP/ES 做查询。

**分页跨片是最难的**：`LIMIT 20 OFFSET 100000` 要在每个分片都取 100020 条再归并，性能会崩。方案：改成"按游标翻页"（`WHERE id > last_id ORDER BY id LIMIT 20`）。

### 第 5 步：分片后的运维清单

```text
[ ] 备份：每个分片单独备份，且要能"分片级恢复"
[ ] 监控：分片间行数/大小偏差超过 20% 要告警（热点）
[ ] DDL：一次改 N 个库，需要自动化脚本（gh-ost/pt-osc）
[ ] 全局唯一 ID：改用雪花/UUID，不能靠 AUTO_INCREMENT
[ ] 事务：跨片事务改最终一致（本地消息表 / TCC）
[ ] 扩容：预分片映射表 + 搬迁工具，演练过再上线
[ ] 报表：走从库或数仓，不要直连分片做聚合
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 表越来越大但查询还快 | 只是存储问题 | 归档 + 分区，不必分片 |
| 单表千万级变慢 | 缺索引/深分页 | `EXPLAIN`、改游标分页 |
| 写入瓶颈明显 | 单库写上限 | 先看锁与 IO，再谈分片 |
| 分片后查不到刚写的数据 | 路由函数不一致 | 核对写读同一 `shard_of` |
| 分片间数据倾斜 | 分片键选得不好 | 统计各片行数 |
| 扩容后大量数据要搬 | 用了取模 | 改预分片映射 |
| 跨片分页极慢 | `OFFSET` 深翻 | 改游标翻页 |
| 全局 ID 冲突 | 各片自增 | 雪花 ID / 号段服务 |

## 六、五个坑

1. **一上来就分库分表**
   现象：复杂度暴涨，问题没解决。
   怎么避免：先优化、归档、读写分离，用数据证明单库到顶。

2. **分片键选成时间**
   现象：最新数据全在一片，热点依旧。
   怎么避免：用最高频查询条件（通常是用户/租户 ID）。

3. **取模分片直接上生产**
   现象：4 扩到 5 时几乎全量搬迁。
   怎么避免：预分片（1024 逻辑片）+ 映射表。

4. **跨片 join 硬查**
   现象：一次查询打 4 个库再内存 join，延迟爆炸。
   怎么避免：冗余字段、宽表、或同步到 OLAP。

5. **分片后忘了改全局 ID**
   现象：不同分片出现相同主键，业务错乱。
   怎么避免：雪花 ID 或号段服务。

## 七、本章要点与练习

**要点**

- 分片是最后一招：优化 → 归档 → 读写分离 → 分片；
- 用"还能撑多少天"做决策，不用"感觉还行"；
- 分片键 = 最高频查询条件；
- 预分片比取模更适合会扩容的系统；
- 分片后 join、事务、分页、全局 ID、备份全部要重新设计。

**练习**

1. 用 `information_schema` 算出你库里最大表的行数与每行字节数。
2. 按"每日增长 2GB、剩余 300GB"算出可撑天数，并写出告警阈值。
3. 做一次分批归档：把 180 天前的数据搬到归档表，记录耗时。
4. 用 `shard.py` 对比取模与范围路由，说明 4→5 扩容时要搬多少数据。
5. 用 `route.py` 的写法插入 10 条数据，再分别用"按 id 查"和"按 name 查"验证结果差异。
