---
title: 第 7 章 · 复制与高可用：主从搭建到切换（手把手）
module: 熟练篇
summary: 用两个 MySQL 实例从零搭主从：配 server-id、建复制账号、一致性备份、CHANGE REPLICATION SOURCE、验证同步，再讲延迟来源与手动切换。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

主从至少要**两个 MySQL 实例**。下面用 Docker 起两个最省事，没有 Docker 就用两台虚拟机。

| 方案 | 需要 | 适合 |
| --- | --- | --- |
| A 同机两个容器（本章按这条写） | Docker、4 GB 内存 | 单机练习 |
| B 两台虚拟机 / 云主机 | 各装 MySQL 8.0 | 更接近生产 |

```bash
docker version
docker run --rm hello-world
# 预期：Hello from Docker!
```

**没装 Docker：**

```bash
# Ubuntu / Debian
sudo apt install -y docker.io && sudo systemctl enable --now docker

# Rocky / Alma 9
sudo dnf install -y docker-ce && sudo systemctl enable --now docker
```

- **前置章节**：[第 1 章](/wild-think/learn/mysql/01-what-is-a-database/)（装 MySQL）、[第 6 章](/wild-think/learn/mysql/06-backup-and-slow-query/)（备份，本章用它做初始同步）。
- **端口**：3307 给主、3308 给从，别和本机 3306 冲突。

## 一、先弄懂：复制到底在复制什么

主库把每个改动写进 **binlog**，从库的 **IO 线程**把 binlog 拉过来写到本地 **relay log**，**SQL 线程**再重放。三个线程，缺一不可。

```
主库: 业务写 → binlog
              │  (IO 线程拉取)
从库: relay log → (SQL 线程重放) → 从库数据
```

### 三个线程与两个关键状态

| 线程 | 在哪 | 挂了的表现 |
| --- | --- | --- |
| Binlog Dump | 主库 | 从库 `Replica_IO_Running: No`，主库 `SHOW PROCESSLIST` 看不到 dump 线程 |
| Replica IO | 从库 | 拉不到 binlog，通常是网络/账号/位点问题 |
| Replica SQL | 从库 | 拉到了但重放失败，`Last_SQL_Error` 有具体报错 |

```sql
SHOW REPLICA STATUS\G
```

只看四个字段就够判断：

- `Replica_IO_Running: Yes`
- `Replica_SQL_Running: Yes`
- `Seconds_Behind_Source`
- `Last_IO_Error` / `Last_SQL_Error`

### 复制格式：ROW 是默认也是推荐

- **STATEMENT**：记 SQL 原文，`NOW()`、`UUID()` 在从库重放会不一致；
- **ROW**：记每一行的前后值，最安全，日志量大；
- **MIXED**：自动切换。

MySQL 8 默认 `ROW`，**别改回 STATEMENT**。

### GTID 与传统位点

- **传统位点**：`SOURCE_LOG_FILE` + `SOURCE_LOG_POS`，位点错一位就不同步；
- **GTID**：每个事务有全局唯一 ID，从库自动找位置，切换不用算位点。

生产建议开 GTID；本章先用传统位点讲清原理，最后给 GTID 差异。

### 延迟从哪来

1. **大事务**：一次删 100 万行，从库要重放很久；
2. **从库回放能力不足**：主库并发高，从库追不上（MySQL 8 支持并行复制缓解）；
3. **从库资源不足**：磁盘慢、CPU 被大查询占住。

## 二、动手 A：起两个实例并配主库

### 第 1 步：建网络、起两个容器

```bash
docker network create mysql-repl

docker run -d --name mysql-a --network mysql-repl \
  -e MYSQL_ROOT_PASSWORD='ChangeMe-2026' \
  -p 3307:3306 \
  mysql:8.0 \
  --server-id=1 --log-bin=mysql-bin --binlog-format=ROW

docker run -d --name mysql-b --network mysql-repl \
  -e MYSQL_ROOT_PASSWORD='ChangeMe-2026' \
  -p 3308:3306 \
  mysql:8.0 \
  --server-id=2 --log-bin=mysql-bin --binlog-format=ROW

docker ps
# 预期：mysql-a、mysql-b 都是 Up
```

```bash
sleep 10
docker exec -it mysql-a mysql -uroot -p'ChangeMe-2026' -e \
  "SELECT @@server_id, @@log_bin, @@binlog_format;"
# 预期：1 | 1 | ROW

docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' -e "SELECT @@server_id;"
# 预期：2
```

**`server-id` 必须不同**，相同会导致复制起不来。

### 第 2 步：主库建库建表造数据

```bash
docker exec -it mysql-a mysql -uroot -p'ChangeMe-2026' <<'SQL'
CREATE DATABASE IF NOT EXISTS shop;
USE shop;
CREATE TABLE IF NOT EXISTS account (
  id BIGINT UNSIGNED PRIMARY KEY,
  name VARCHAR(50) NOT NULL,
  balance DECIMAL(12,2) NOT NULL DEFAULT 0
) ENGINE=InnoDB;
INSERT INTO account VALUES (1,'A',1000.00),(2,'B',1000.00);
SELECT * FROM account;
SQL
# 预期：2 行数据
```

### 第 3 步：建复制账号

```bash
docker exec -it mysql-a mysql -uroot -p'ChangeMe-2026' <<'SQL'
CREATE USER 'repl'@'%' IDENTIFIED WITH caching_sha2_password BY 'Repl-2026';
GRANT REPLICATION SLAVE ON *.* TO 'repl'@'%';
FLUSH PRIVILEGES;
SELECT user, host, plugin FROM mysql.user WHERE user='repl';
SQL
# 预期：repl | % | caching_sha2_password
```

**为什么用 `caching_sha2_password`**：MySQL 8 默认插件，要求加密连接；从库不是 TLS 时就要加 `GET_SOURCE_PUBLIC_KEY=1`（第 5 步写）。

### 第 4 步：做一致性备份并记位点

```bash
docker exec mysql-a sh -c \
  'mysqldump -uroot -pChangeMe-2026 --single-transaction --source-data=2 --databases shop' \
  > /tmp/shop-initial.sql

head -30 /tmp/shop-initial.sql | grep -E 'SOURCE_LOG_FILE'
# 预期：-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='mysql-bin.000003', SOURCE_LOG_POS=157;
```

记下这两个值。MySQL 8.0.23 之前是 `--master-data=2` 与 `CHANGE MASTER TO`，新版改成 `source` 系列。

### 第 5 步：从库导入并配置复制

```bash
docker exec -i mysql-b mysql -uroot -p'ChangeMe-2026' < /tmp/shop-initial.sql
docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' -e "USE shop; SELECT COUNT(*) FROM account;"
# 预期：2
```

```bash
docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' <<'SQL'
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='mysql-a',
  SOURCE_PORT=3306,
  SOURCE_USER='repl',
  SOURCE_PASSWORD='Repl-2026',
  SOURCE_LOG_FILE='mysql-bin.000003',
  SOURCE_LOG_POS=157,
  GET_SOURCE_PUBLIC_KEY=1;

START REPLICA;
SQL
# 预期：两条 Query OK
```

把文件名与位点换成你备份头里的实际值。

### 第 6 步：验证复制状态

```bash
docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' -e "SHOW REPLICA STATUS\G" \
  | grep -E 'Replica_IO_Running|Replica_SQL_Running|Seconds_Behind_Source|Last_IO_Error|Last_SQL_Error'
# 预期：
# Replica_IO_Running: Yes
# Replica_SQL_Running: Yes
# Seconds_Behind_Source: 0
# Last_IO_Error:
# Last_SQL_Error:
```

**出了错怎么办**：

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `Authentication requires secure connection` | 没加 `GET_SOURCE_PUBLIC_KEY=1` | 重跑 `CHANGE ... GET_SOURCE_PUBLIC_KEY=1` |
| `Can't connect to MySQL server` | 容器网络不通 | `docker exec mysql-b ping mysql-a` |
| `Access denied for user 'repl'` | 密码错 / host 不是 `%` | 主库核对 `mysql.user` |
| `Could not find first log file` | 位点/文件名错，binlog 被清 | 重做备份取新位点 |
| `Duplicate entry`（SQL 线程） | 从库已有冲突数据 | 清库重导，别急着跳过事务 |
| `Table doesn't exist` | 备份没包含该表 | 确认 `--databases shop` |

### 第 7 步：验证"写主读从"

```bash
docker exec -it mysql-a mysql -uroot -p'ChangeMe-2026' -e \
  "USE shop; UPDATE account SET balance=balance-100 WHERE id=1; SELECT * FROM account WHERE id=1;"
# 预期：900.00

sleep 1
docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' -e \
  "USE shop; SELECT * FROM account WHERE id=1;"
# 预期：900.00

docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' -e \
  "USE shop; UPDATE account SET balance=0 WHERE id=1;"
# 预期：ERROR 1290 (HY000): running with the --read-only option
```

**`read_only` 对 root 无效**，彻底防写要 `SET GLOBAL super_read_only=ON;`。

## 三、动手 B：延迟观察与手动切换

### 第 1 步：制造一次延迟

```bash
docker exec -it mysql-a mysql -uroot -p'ChangeMe-2026' <<'SQL'
USE shop;
SET SESSION cte_max_recursion_depth = 300000;
INSERT INTO account (id, name, balance)
WITH RECURSIVE seq AS (SELECT 1000 AS n UNION ALL SELECT n+1 FROM seq WHERE n < 200000)
SELECT n, CONCAT('u', n), 0 FROM seq;
SQL

docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' -e "SHOW REPLICA STATUS\G" \
  | grep -E 'Seconds_Behind_Source|Replica_SQL_Running'
# 预期：Seconds_Behind_Source 从 0 涨到几十秒，再回落
```

生产上用 `pt-heartbeat` 测真实延迟：`Seconds_Behind_Source` 在大事务下可能显示 0 但实际没追完（它按事件时间戳算）。

### 第 2 步：手动切换（演练）

```bash
# 1. 确认追平
docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' -e "SHOW REPLICA STATUS\G" | grep Seconds_Behind_Source
# 预期：0

# 2. 从库停止复制、清配置、解除只读
docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' <<'SQL'
STOP REPLICA;
RESET REPLICA ALL;
SET GLOBAL read_only = OFF;
SET GLOBAL super_read_only = OFF;
SQL

# 3. 验证新主可写
docker exec -it mysql-b mysql -uroot -p'ChangeMe-2026' -e \
  "USE shop; INSERT INTO account VALUES (9999,'new',1); SELECT * FROM account WHERE id=9999;"
# 预期：写入成功
```

**切换后必须做**：

1. 应用连接串指向新主（或改 VIP/代理）；
2. 旧主恢复后作为新主的从库重新加入（反向复制）；
3. 检查脑裂：旧主若还活着且可写，数据会分叉。

**生产别手工切**：用 MHA、Orchestrator、InnoDB Cluster 或云托管高可用组，手工只适合演练。

### 第 3 步：GTID 模式（生产推荐）

```ini
# my.cnf
gtid_mode = ON
enforce_gtid_consistency = ON
```

```sql
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='mysql-a',
  SOURCE_USER='repl',
  SOURCE_PASSWORD='Repl-2026',
  SOURCE_AUTO_POSITION=1;
```

好处：切换不用算位点。代价：少数非事务性语句受限（如旧版本 `CREATE TABLE ... SELECT`）。

## 四、判据表

| 现象 | 最可能原因 | 先跑什么 |
| --- | --- | --- |
| `Replica_IO_Running: Connecting` | 网络不通 / 账号密码错 | `docker exec mysql-b ping mysql-a`，核对 `mysql.user` |
| `Replica_IO_Running: No` + 1236 | 位点过期 / binlog 被清 | 重做初始同步取新位点 |
| `Replica_SQL_Running: No` + 1062 | 从库有冲突数据 | 清库重导 |
| `Seconds_Behind_Source` 持续增大 | 大事务 / 从库资源不足 | `SHOW PROCESSLIST` 看 SQL 线程 |
| 主库写、从库看不到 | SQL 线程停了 | `SHOW REPLICA STATUS` 的 `Last_SQL_Error` |
| 从库能写 | `read_only` 没开 / 用 root 写 | 开 `super_read_only=ON` |
| 切换后数据不一致 | 脑裂 | 停旧主写入，`pt-table-checksum` 比对 |
| 主库无 dump 线程 | 从库没连上 | 先解决 IO 线程 |

## 五、五个坑

1. **两台 `server-id` 相同**
   现象：复制起不来，错误日志报 server id 冲突。
   原因：拓扑靠 server-id 区分实例。
   怎么避免：唯一，且写进配置文件而不是启动参数。

2. **不做初始一致性备份直接 CHANGE**
   现象：`Duplicate entry` 或数据缺口。
   原因：从库起点与主库不一致。
   怎么避免：`mysqldump --single-transaction --source-data=2` 做基线，导完再配复制。

3. **用 root 当复制账号**
   现象：从库被拿下 = 主库也被拿下。
   原因：权限过大。
   怎么避免：单独 `repl` 账号，只给 `REPLICATION SLAVE`。

4. **以为 `Seconds_Behind_Source=0` 就是没延迟**
   现象：切过去发现少了最后几秒数据。
   原因：大事务下该值不准。
   怎么避免：用 `pt-heartbeat` 或 `WAIT_FOR_EXECUTED_GTID_SET` 判断真实追平。

5. **手工切换不检查旧主**
   现象：切换后两边都在写，数据分叉。
   原因：旧主恢复后自动可写。
   怎么避免：切换流程强制 `super_read_only=ON` 锁旧主，确认后再反向重建复制。

## 六、本章要点与练习

**要点**

- 复制三线程：主库 dump、从库 IO、从库 SQL；
- `server-id` 唯一、`binlog_format=ROW`、初始同步用一致性备份；
- MySQL 8 新语法：`CHANGE REPLICATION SOURCE TO` / `SHOW REPLICA STATUS`；
- `caching_sha2_password` 非 TLS 场景要 `GET_SOURCE_PUBLIC_KEY=1`；
- 延迟看大事务与从库资源，切换要防脑裂。

**练习**

1. 把 `server-id` 故意改成相同，重启从库，记录报错原文。
2. 主库执行 `DELETE` 10 万行，观察 `Seconds_Behind_Source` 曲线。
3. `STOP REPLICA SQL_THREAD` 后主库写入，再启动，观察追平过程。
4. 完成一次手动切换，并把旧主作为从库重新加入。
5. 开启 GTID，用 `SOURCE_AUTO_POSITION=1` 重建复制，对比与传统位点的差异。
