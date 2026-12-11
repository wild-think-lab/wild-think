---
title: 第 8 章 · 备份与恢复演练：恢复到能跑才算数（手把手）
module: 熟练篇
summary: 走一遍真实事故流程：全备 + binlog 记录位点、模拟误删、重放 binlog 到删除前一秒、四项核对、切流与回滚，再把备份策略写成可执行的 cron。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| MySQL | 8.0+，开启 binlog | `log_bin=ON`，`binlog_format=ROW` |
| 库 | `shop` + `account` 表（第 5、6 章） | 没有就按下面命令建 |
| 磁盘 | 5 GB 空闲 | 备份 + binlog + 恢复副本 |
| 权限 | root | 需要 `RELOAD, REPLICATION CLIENT, LOCK TABLES` |

```bash
mysql -uroot -p -e "SELECT @@log_bin, @@binlog_format, @@datadir;"
# 预期：1 | ROW | /var/lib/mysql/
```

**binlog 没开**：在 `my.cnf` 的 `[mysqld]` 下加 `log_bin=mysql-bin`、`binlog_format=ROW`，重启 MySQL。生产改这个要停机窗口，先确认。

**MySQL 没装：**

```bash
# Ubuntu / Debian
sudo apt install -y mysql-server && sudo systemctl enable --now mysql
# Rocky / Alma 9
sudo dnf install -y mysql-server && sudo systemctl enable --now mysqld
# 或 Docker
docker run -d --name mysql8 -e MYSQL_ROOT_PASSWORD='ChangeMe-2026' -p 3306:3306 mysql:8.0
```

### 本章和上一章的区别

第 6 章讲"怎么备份"，本章讲"**怎么在事故里恢复并切流**"——顺序、核对、回滚，一步错就二次事故。

## 一、先弄懂：恢复的目标不是"有数据"，是"能跑"

一次合格的恢复要同时满足：

1. **数据对**：关键表行数、金额合计、最新订单与业务方对得上；
2. **能连**：应用连接串指过来就能读写，不是只有 root 能进；
3. **没副作用**：自增 ID、触发器、存储过程、用户权限都在；
4. **可回滚**：切流后发现问题，能切回旧库。

### 全备 + binlog 的时间轴

```
T0 全备（记下 binlog 位点）
T1 正常写入（binlog 累积）
T2 误删（DROP TABLE / DELETE）
T3 恢复：全备 → 重放 T0~T2前一条 COMMIT → 数据回到 T2 之前
```

**T2 之后的写入会丢**，这是必然的。业务上要接受"回到误删前一刻"，而不是"不丢任何数据"。

### 恢复的三种粒度

| 粒度 | 手段 | 适用 |
| --- | --- | --- |
| 全实例 | 全备 + binlog 重放 | 主机损坏、误删库 |
| 单库 | `mysqldump --databases shop` | 只坏了一个库 |
| 单表 | `--tables` 或从全备里抽表段 | 误删一张表 |

### 恢复到哪台机器

**绝不直接覆盖生产**。恢复顺序：

```
新机器/新实例恢复 → 核对 → 应用切流 → 旧库保留只读观察 → 确认后下线
```

## 二、动手 A：备份与"事故"准备

### 第 1 步：造基础数据

```bash
mysql -uroot -p <<'SQL'
CREATE DATABASE IF NOT EXISTS shop;
USE shop;
CREATE TABLE IF NOT EXISTS account (
  id BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(50) NOT NULL,
  balance DECIMAL(12,2) NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;
INSERT INTO account (name, balance) VALUES ('A',1000.00),('B',1000.00),('C',500.00);
SELECT COUNT(*), SUM(balance) FROM account;
SQL
# 预期：3 | 2500.00
```

### 第 2 步：全备并记录位点

```bash
mkdir -p /backup/mysql
mysqldump -uroot -p \
  --single-transaction --routines --triggers --events \
  --source-data=2 --databases shop \
  > /backup/mysql/full-$(date +%F-%H%M).sql
```

```bash
grep -m1 'SOURCE_LOG_FILE' /backup/mysql/full-*.sql
# 预期：-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='mysql-bin.000003', SOURCE_LOG_POS=157;

ls -lh /backup/mysql/
# 预期：full-....sql 存在，几十 KB
```

**把位点抄进变更记录**：文件名 + POS + 备份时间，恢复时全靠它。

### 第 3 步：模拟正常业务写入

```bash
mysql -uroot -p <<'SQL'
USE shop;
INSERT INTO account (name, balance) VALUES ('D', 800.00);
UPDATE account SET balance = balance - 100 WHERE name = 'A';
SELECT COUNT(*), SUM(balance) FROM account;
SQL
# 预期：4 | 3200.00
```

### 第 4 步：记录"事故前"快照（对账基准）

```bash
mysql -uroot -p -e "USE shop; SELECT * FROM account ORDER BY id;" | tee /tmp/before-disaster.txt
# 记录 4 行数据与余额，恢复后逐行比对
```

### 第 5 步：制造事故

```bash
mysql -uroot -p -e "USE shop; DROP TABLE account;"
mysql -uroot -p -e "USE shop; SHOW TABLES;"
# 预期：空 —— account 没了

date '+%F %T'   # 记下误删时间，比如 2026-12-11 23:30:00
```

## 三、动手 B：恢复到误删前一秒

### 第 1 步：先恢复到临时实例，别动生产

```bash
# 用 Docker 起一个临时实例，端口 3309
docker run -d --name mysql-restore \
  -e MYSQL_ROOT_PASSWORD='ChangeMe-2026' \
  -p 3309:3306 mysql:8.0

sleep 15
docker exec mysql-restore mysql -uroot -p'ChangeMe-2026' -e "SELECT VERSION();"
# 预期：8.0.x
```

### 第 2 步：导入全备

```bash
docker exec -i mysql-restore mysql -uroot -p'ChangeMe-2026' < /backup/mysql/full-2026-12-11-2320.sql
# 预期：无输出即成功

docker exec mysql-restore mysql -uroot -p'ChangeMe-2026' -e "USE shop; SELECT COUNT(*), SUM(balance) FROM account;"
# 预期：3 | 2500.00 —— 这是 T0 的状态
```

### 第 3 步：重放 binlog 到误删前

先确认 binlog 还在主机上：

```bash
ls -lh /var/lib/mysql/mysql-bin.*
# 预期：mysql-bin.000003 等文件存在
```

导出 T0 之后到误删前的 binlog：

```bash
mysqlbinlog \
  --start-position=157 \
  --stop-datetime="2026-12-11 23:29:59" \
  /var/lib/mysql/mysql-bin.000003 \
  > /tmp/replay.sql

grep -c "INSERT INTO\|UPDATE" /tmp/replay.sql
# 预期：大于 0，说明抓到了业务写入
```

```bash
docker exec -i mysql-restore mysql -uroot -p'ChangeMe-2026' < /tmp/replay.sql
# 预期：无输出

docker exec mysql-restore mysql -uroot -p'ChangeMe-2026' -e "USE shop; SELECT COUNT(*), SUM(balance) FROM account;"
# 预期：4 | 3200.00 —— 回到事故前
```

**`--stop-datetime` 要早于误删时间 1 秒**。如果误删与正常写入在同一秒，改用 `--stop-position` 精确定位到 DROP 前的 GTID/position。

**用了 GTID 的库**，`mysqlbinlog` 要加 `--skip-gtids` 或按 GTID 集合过滤，否则重放会报 GTID 已存在。

### 第 4 步：四项核对

```bash
# 1. 行数与金额
docker exec mysql-restore mysql -uroot -p'ChangeMe-2026' -e \
  "USE shop; SELECT COUNT(*) AS rows_cnt, SUM(balance) AS total FROM account;"
# 预期：4 | 3200.00

# 2. 逐行比对
docker exec mysql-restore mysql -uroot -p'ChangeMe-2026' -e \
  "USE shop; SELECT * FROM account ORDER BY id;" > /tmp/after-restore.txt
diff /tmp/before-disaster.txt /tmp/after-restore.txt && echo "逐行一致"
# 预期：逐行一致

# 3. 结构与索引
docker exec mysql-restore mysql -uroot -p'ChangeMe-2026' -e "USE shop; SHOW CREATE TABLE account\G" | head -20
# 预期：主键、AUTO_INCREMENT、updated_at 的 ON UPDATE 都在

# 4. 自增位点
docker exec mysql-restore mysql -uroot -p'ChangeMe-2026' -e \
  "USE shop; INSERT INTO account (name,balance) VALUES ('tmp',1); SELECT LAST_INSERT_ID(); DELETE FROM account WHERE name='tmp';"
# 预期：自增 ID 接在最大值之后，不是从 1 重来
```

**四项里最容易漏的是第 4 项**：自增位点没恢复对，应用插入会撞主键。

### 第 5 步：切流与回滚预案

演练环境里模拟切流：

```bash
# 1. 应用侧改连接串指到 3309（临时实例）
# 2. 确认应用读写正常
# 3. 旧库设为只读，防止双写
mysql -uroot -p -e "SET GLOBAL super_read_only=ON;"

# 4. 观察 30 分钟，无异常再下线旧库
```

**回滚预案**：切流前把旧库连接串备份一份；一旦新库异常，改回连接串并 `SET GLOBAL super_read_only=OFF`。

## 四、动手 C：把备份做成可执行的策略

### 第 1 步：备份脚本

```bash
sudo tee /usr/local/bin/mysql-backup.sh >/dev/null <<'EOF'
#!/bin/bash
set -euo pipefail

BACKUP_DIR=/backup/mysql
DATE=$(date +%F-%H%M)
KEEP_DAYS=7

mkdir -p "$BACKUP_DIR"

mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" \
  --single-transaction --routines --triggers --events \
  --source-data=2 --databases shop \
  | gzip > "$BACKUP_DIR/full-$DATE.sql.gz"

# 校验：能解压且包含 CREATE TABLE
gzip -t "$BACKUP_DIR/full-$DATE.sql.gz"
zcat "$BACKUP_DIR/full-$DATE.sql.gz" | grep -q "CREATE TABLE" || { echo "备份校验失败"; exit 1; }

# 清理过期
find "$BACKUP_DIR" -name 'full-*.sql.gz' -mtime +$KEEP_DAYS -delete

echo "backup ok: $BACKUP_DIR/full-$DATE.sql.gz"
EOF

sudo chmod +x /usr/local/bin/mysql-backup.sh
```

```bash
sudo MYSQL_ROOT_PASSWORD='你的密码' /usr/local/bin/mysql-backup.sh
# 预期：backup ok: /backup/mysql/full-....sql.gz
```

### 第 2 步：定时任务

```bash
sudo tee /etc/cron.d/mysql-backup >/dev/null <<'EOF'
# 每天 2:10 全备
10 2 * * * root MYSQL_ROOT_PASSWORD='你的密码' /usr/local/bin/mysql-backup.sh >> /var/log/mysql-backup.log 2>&1
EOF

sudo systemctl restart crond 2>/dev/null || sudo systemctl restart cron
```

```bash
tail -5 /var/log/mysql-backup.log
# 预期：backup ok: ...
```

**密码不要硬编码在 cron 里**：生产用 `~/.my.cnf`（权限 600）或 `/etc/mysql/backup.cnf`，脚本里 `--defaults-extra-file=`。

### 第 3 步：保留策略

| 备份类型 | 频率 | 保留 | 存哪 |
| --- | --- | --- | --- |
| 全备 | 每天 | 7 天 | 本地 + 异地 |
| binlog | 持续 | ≥ 14 天 | 与数据盘分离 |
| 月备 | 每月 1 号 | 12 个月 | 对象存储/冷备 |
| 恢复演练 | 每月 | 记录归档 | 独立实例 |

**3-2-1 原则**：3 份副本、2 种介质、1 份异地。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 备份文件 0 字节 | 密码错但错误被 `>` 吞掉 | 去掉重定向先看屏幕 |
| `gzip -t` 失败 | 备份中途磁盘满 | `df -h`，检查 dump 退出码 |
| 恢复报 `Table already exists` | 目标库已有数据 | 用空实例恢复，或加 `--add-drop-table` |
| 恢复后行数少 | binlog 起点/终点不对 | 核对 `SOURCE_LOG_POS` 与 `--stop-datetime` |
| 重放报 GTID 已存在 | 没加 `--skip-gtids` | 加参数或按 GTID 过滤 |
| 应用连上但写入报主键冲突 | 自增位点没恢复 | `SHOW TABLE STATUS` 看 Auto_increment |
| 恢复后无法登录业务账号 | 用户权限不在 `--databases` 范围 | 单独备份 `mysql` 库或重建用户 |
| 切流后两边都在写 | 旧库没设只读 | `super_read_only=ON` |

## 六、五个坑

1. **直接在生产上恢复**
   现象：恢复一半失败，生产也停了。
   原因：把"演练"和"救火"混在一起。
   怎么避免：永远先恢复到临时实例，核对后再切流。

2. **只记全备时间，不记 binlog 位点**
   现象：binlog 重放起点错，数据多一段或少一段。
   原因：`--source-data=2` 没看，或看了没存。
   怎么避免：位点写进变更记录，和备份包放一起。

3. **恢复后不核对自增 ID**
   现象：应用插入撞主键，报 `Duplicate entry`。
   原因：只看了行数，没看 `AUTO_INCREMENT`。
   怎么避免：恢复后插一条再删，确认 ID 接续。

4. **备份和 binlog 放同一块盘**
   现象：磁盘坏，两样一起没。
   原因：没做异地/异盘。
   怎么避免：binlog 与备份分盘，重要库再传一份到对象存储。

5. **从不演练**
   现象：真出事翻文档，发现命令早变了。
   原因：备份策略只写在文档里，没跑通。
   怎么避免：每月固定一次恢复演练，记录耗时与踩坑。

## 七、本章要点与练习

**要点**

- 备份只有恢复成功才算数，恢复目标是"数据对 + 能连 + 无副作用 + 可回滚"；
- 全备记位点，binlog 重放到事故前一秒；
- 永远先恢复到临时实例，核对四项后再切流；
- 旧库切流前设 `super_read_only`，防双写；
- 备份 3-2-1，binlog 保留 ≥ 14 天，每月演练。

**练习**

1. 按本章流程完整走一遍：全备 → 写入 → 删表 → 临时实例恢复 → 四项核对。
2. 把 `--stop-datetime` 故意设晚 1 分钟（包含 DROP），观察恢复结果，理解为什么要早 1 秒。
3. 用 `--tables account` 只恢复单表，验证其它表不受影响。
4. 把备份脚本改成读 `~/.my.cnf`，确认 cron 里不出现明文密码。
5. 记录一次完整恢复的总耗时（从起临时实例到核对通过），估算 RTO。
