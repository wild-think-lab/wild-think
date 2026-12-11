---
title: 第 9 章 · 参数调优：先看瓶颈，再动参数（手把手）
module: 进阶篇
summary: 从"调优不是抄参数表"讲起，先取基线指标，再依次动缓冲池、刷盘、连接、临时表与排序，每改一项都给对比方法，最后写成一个可回滚的调参流程。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| MySQL | 8.0+，能改配置文件 | 会重启服务 |
| 内存 | ≥ 4 GB（本章示例按 4G 机器调） | 缓冲池取值按内存算 |
| 压测工具 | `sysbench` 1.0+ | 有对比才有结论 |
| 监控 | 能读 `SHOW GLOBAL STATUS` | 本章用 SQL 取基线 |

```bash
mysql -uroot -p -e "SELECT VERSION(), @@innodb_buffer_pool_size/1024/1024 AS bp_mb;"
# 预期：8.0.x | 128（默认 128MB，明显偏小）
```

**装 sysbench：**

```bash
# Rocky / Alma
sudo dnf install -y sysbench
# Ubuntu / Debian
sudo apt update && sudo apt install -y sysbench
# 装不上就用源码或 Docker
docker run --rm --network host severalnines/sysbench sysbench --version
```

## 一、先弄懂：调优的因果链

参数不是独立的，改动一定沿着这条链传导：

```
内存分配 → 缓存命中率 → 磁盘 IO → 响应时间 → 并发能力
```

**调优的第一步不是改参数，而是回答"瓶颈在哪"**：

| 瓶颈 | 特征 | 该动的方向 |
| --- | --- | --- |
| 内存不足 | 缓冲池命中率低、读磁盘多 | `innodb_buffer_pool_size` |
| 磁盘慢 | `iostat` 高 await、日志等待 | 刷盘策略、换 SSD |
| CPU 打满 | `top` 中 mysqld 100% | 慢 SQL、索引、并行度 |
| 连接不够 | `Too many connections` | `max_connections` + 连接池 |
| 锁等待 | `innodb_row_lock_time` 高 | 事务粒度、索引、隔离级别 |

**先定位再动手**：给缓冲池加到 8G 却卡在慢 SQL 上，等于白改还增加 OOM 风险。

### 只看三个基线指标就够开工

```sql
-- 1. 缓冲池命中率（目标 > 99%）
SELECT
  ROUND(100 * (1 - v_reads.VARIABLE_VALUE / v_requests.VARIABLE_VALUE), 2) AS hit_pct
FROM (SELECT VARIABLE_VALUE FROM performance_schema.global_status
      WHERE VARIABLE_NAME='Innodb_buffer_pool_reads') v_reads,
     (SELECT VARIABLE_VALUE FROM performance_schema.global_status
      WHERE VARIABLE_NAME='Innodb_buffer_pool_read_requests') v_requests;

-- 2. 每秒落盘次数（写压力）
SHOW GLOBAL STATUS LIKE 'Innodb_data_fsyncs';

-- 3. 连接使用率
SHOW GLOBAL STATUS LIKE 'Threads_connected';
SHOW VARIABLES LIKE 'max_connections';
```

## 二、动手 A：取基线（不改任何参数）

### 第 1 步：准备压测数据

```bash
mysql -uroot -p -e "CREATE DATABASE IF NOT EXISTS bench;"
sysbench --db-driver=mysql --mysql-user=root --mysql-password='你的密码' \
  --mysql-db=bench --table-size=200000 --tables=4 \
  /usr/share/sysbench/oltp_read_write.lua prepare
# 预期：4 tables, 200000 records each
```

**路径不同**：Ubuntu 的 lua 在 `/usr/share/sysbench/`，Rocky 在 `/usr/share/sysbench/`，源码装在 `/usr/local/share/sysbench/`。

### 第 2 步：跑 60 秒基线

```bash
sysbench --db-driver=mysql --mysql-user=root --mysql-password='你的密码' \
  --mysql-db=bench --table-size=200000 --tables=4 --threads=8 --time=60 \
  --report-interval=10 /usr/share/sysbench/oltp_read_write.lua run \
  | tee /tmp/baseline.txt
```

关注三行：

```
SQL statistics:
    queries performed:  read: xxx  write: xxx  other: xxx  total: xxx
    transactions:       xxx (xxx per sec.)
Latency (ms):
        95th percentile: xx.xx
```

**把 `transactions per sec` 和 `95th percentile` 抄下来**，这是后面每次改动的对比基准。

### 第 3 步：采集改动前快照

```bash
mysql -uroot -p -e "
SHOW GLOBAL VARIABLES WHERE Variable_name IN
('innodb_buffer_pool_size','innodb_flush_log_at_trx_commit','sync_binlog',
 'max_connections','tmp_table_size','sort_buffer_size','innodb_log_file_size',
 'innodb_io_capacity','innodb_flush_method');
" | tee /tmp/vars-before.txt
```

**没有这份快照就无法回滚**，改参数前必须存。

## 三、动手 B：逐项调，每项都做对比

### 第 1 步：缓冲池（收益最大的一项）

```bash
sudo tee /etc/mysql/conf.d/99-tuning.cnf >/dev/null <<'EOF'
[mysqld]
innodb_buffer_pool_size = 2G
innodb_buffer_pool_instances = 2
EOF
```

Ubuntu 配置目录 `/etc/mysql/mysql.conf.d/`，Rocky 用 `/etc/my.cnf.d/`，按你的发行版放对位置。

**MySQL 8.0 支持在线改**（不用重启）：

```bash
mysql -uroot -p -e "SET GLOBAL innodb_buffer_pool_size = 2147483648;"
mysql -uroot -p -e "SELECT @@innodb_buffer_pool_size/1024/1024 AS mb;"
# 预期：2048
```

**跑一遍压测对比：**

```bash
sysbench --db-driver=mysql --mysql-user=root --mysql-password='你的密码' \
  --mysql-db=bench --table-size=200000 --tables=4 --threads=8 --time=60 \
  /usr/share/sysbench/oltp_read_write.lua run | grep -E "transactions:|95th"
# 与 /tmp/baseline.txt 对比：TPS 提升多少、P95 降了多少
```

经验值：**专用库给物理内存的 50%–70%**，与系统其它服务共存时降到 40%。

### 第 2 步：刷盘策略（可靠性 vs 性能）

```sql
-- 默认最安全
innodb_flush_log_at_trx_commit = 1   -- 每次提交刷盘，不丢数据
-- 折中（崩溃可能丢 1 秒）
innodb_flush_log_at_trx_commit = 2   -- 提交写 OS cache，每秒刷盘
sync_binlog = 1                       -- 每次提交同步 binlog
```

```bash
mysql -uroot -p -e "SET GLOBAL innodb_flush_log_at_trx_commit=2;"
# 再压测对比
```

**这是一条不能随便动的线**：改成 2 意味着断电可能丢最近 1 秒事务。金融/订单场景保持 1，日志类可考虑 2。

| 组合 | 丢数据风险 | 性能 |
| --- | --- | --- |
| `1 + sync_binlog=1` | 几乎为 0 | 最慢 |
| `2 + sync_binlog=1` | ≤1 秒 | 中等 |
| `2 + sync_binlog=0` | ≤1 秒 + binlog 落后 | 快 |
| `0 + 0` | 可能丢更多 | 最快，不建议生产 |

### 第 3 步：连接数与连接池（最容易被误调）

```sql
SHOW GLOBAL STATUS LIKE 'Max_used_connections';
SHOW VARIABLES LIKE 'max_connections';
```

如果 `Max_used_connections` 远小于 `max_connections`，**不要加 max_connections**——真正的瓶颈可能在应用连接池太小，或者慢 SQL 占着连接不放。

```bash
mysql -uroot -p -e "SET GLOBAL max_connections=500;"
mysql -uroot -p -e "SHOW VARIABLES LIKE 'max_connections';"
# 预期：500
```

**每个连接约占 256KB–1MB 内存**，500 连接最坏要吃 500MB，缓冲池要相应留出空间。

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `Too many connections` | 连接耗尽 | 先查 `SHOW PROCESSLIST` 有无堆积，再谈加数 |
| 连接数高但 QPS 低 | 慢 SQL 占连接 | 优化 SQL/索引，加连接没用 |
| 连接数周期性飙升 | 应用没复用连接 | 上连接池（HikariCP 等） |

### 第 4 步：临时表与排序

```sql
SHOW GLOBAL STATUS LIKE 'Created_tmp_disk_tables';
SHOW GLOBAL STATUS LIKE 'Created_tmp_tables';
```

磁盘临时表占比高（`disk/total > 25%`）说明 `tmp_table_size` + `max_heap_table_size` 太小，或有大字段/大 GROUP BY。

```bash
mysql -uroot -p -e "
SET GLOBAL tmp_table_size = 67108864;
SET GLOBAL max_heap_table_size = 67108864;
"
```

**两个必须一起改**，实际生效值取二者较小者。

排序缓冲同理：`sort_buffer_size` 是**每连接**分配，设成 64M × 500 连接 = 32G，会直接 OOM。建议 2–4M，靠索引避免排序才是正解。

### 第 5 步：确认改动是否真的落在配置里

```bash
mysql -uroot -p -e "SHOW VARIABLES LIKE 'innodb_buffer_pool_size';"
# 预期：2147483648（临时改的，重启会回到配置文件值）

sudo systemctl restart mysql 2>/dev/null || sudo systemctl restart mysqld
mysql -uroot -p -e "SHOW VARIABLES LIKE 'innodb_buffer_pool_size';"
# 预期：仍是 2147483648（说明配置文件生效了）
```

**`SET GLOBAL` 重启即失效**，一定要同时写进配置文件，否则下次重启"打回原形"。

## 四、动手 C：写成可回滚的调参流程

### 第 1 步：变更单模板

```text
变更项：innodb_buffer_pool_size 128M → 2G
理由：命中率 92%，读磁盘多；机器 4G，按 50% 给
风险：内存占用上升，需确认无其它大内存进程
回滚：把 99-tuning.cnf 里该行改回 128M，重启
验证：压测 TPS 与 P95 对比 baseline.txt；命中率 > 99%
窗口：低峰期，观察 30 分钟
```

### 第 2 步：变更后核对清单

```bash
# 1. 参数生效
mysql -uroot -p -e "SHOW VARIABLES LIKE 'innodb_buffer_pool_size';"
# 2. 没有错误日志
sudo tail -50 /var/log/mysql/error.log 2>/dev/null || sudo tail -50 /var/log/mysqld.log
# 3. 命中率
#    重跑第一章那段 SQL，看 hit_pct 是否 > 99
# 4. 业务可用
mysql -uroot -p -e "SELECT 1;" >/dev/null && echo "db ok"
```

### 第 3 步：回滚演练

```bash
sudo cp /tmp/vars-before.txt /tmp/rollback-ref.txt
sudo rm -f /etc/mysql/conf.d/99-tuning.cnf
sudo systemctl restart mysql 2>/dev/null || sudo systemctl restart mysqld
mysql -uroot -p -e "SHOW VARIABLES LIKE 'innodb_buffer_pool_size';"
# 预期：回到 134217728（128M）
```

**能回滚才算调完**，只会上不会下的变更迟早出事。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 命中率 < 95% | 缓冲池太小 / 全表扫 | 加大缓冲池，同时查慢 SQL |
| 命中率高但慢 | SQL 或锁问题 | 慢日志、`innodb_row_lock_time` |
| `Too many connections` | 连接耗尽 | `SHOW PROCESSLIST` 有无 Sleep 堆积 |
| 重启后参数变了 | 只用了 `SET GLOBAL` | 写进配置文件 |
| 改了没效果 | 变量是只读或需重启 | `SHOW VARIABLES` 对比生效值 |
| 内存暴涨/OOM | `sort_buffer_size` 按连接乘 | 调小，靠索引 |
| 磁盘临时表多 | `tmp_table_size` 太小 | 两个参数一起加到 64M |
| 写入抖动 | `innodb_io_capacity` 与盘不匹配 | SSD 设 2000+，机械盘 200 |

## 六、五个坑

1. **抄网上的参数表**
   现象：8G 机器套了 32G 机器的配置，直接起不来。
   原因：参数与内存、盘型强相关。
   怎么避免：按本机内存算，每次只改一项并压测对比。

2. **只 `SET GLOBAL` 不写配置**
   现象：重启后性能回落。
   原因：动态变量不持久。
   怎么避免：动态改 + 配置文件同步落盘。

3. **`sort_buffer_size` 设成几百兆**
   现象：并发一上来 OOM，MySQL 被 kill。
   原因：该参数是每连接分配。
   怎么避免：2–4M，靠索引消除排序。

4. **为了性能把 `flush_log_at_trx_commit` 改 0**
   现象：压测很漂亮，断电丢一片订单。
   原因：牺牲了持久性。
   怎么避免：按业务选，订单/支付保持 1。

5. **不取基线就改**
   现象：改完说不清有没有变好，也没法回滚。
   原因：没有 before/after。
   怎么避免：改前存变量快照 + 压测数据。

## 七、本章要点与练习

**要点**

- 调优顺序：定位瓶颈 → 取基线 → 单项改 → 压测对比 → 落配置 → 能回滚；
- 缓冲池按物理内存 50%–70%，命中率目标 > 99%；
- `innodb_flush_log_at_trx_commit` 是可靠性开关，不是性能开关；
- `max_connections` 不够先看连接是否被慢 SQL 占住；
- `sort_buffer_size` 按连接乘，最容易造成 OOM。

**练习**

1. 用本章方法给本机做一次完整调优，记录 TPS 与 P95 变化。
2. 把 `innodb_flush_log_at_trx_commit` 在 1 和 2 之间切换，压测对比并解释差异。
3. 制造 500 并发连接触发 `Too many connections`，再用 `PROCESSLIST` 定位原因。
4. 构造一个磁盘临时表查询，调大 `tmp_table_size` 后对比 `Created_tmp_disk_tables`。
5. 写一份完整变更单，包含回滚步骤，并实际演练一次回滚。
