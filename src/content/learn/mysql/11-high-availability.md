---
title: 第 11 章 · 高可用架构：主从切换与组复制（手把手）
module: 进阶篇
summary: 先分清高可用的四种做法，再一步步做半同步、计划内切换、故障自动切换（MHA 思路）与组复制，每步都给验证命令和脑裂防护。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| MySQL | 8.0.27+，**3 台** | 组复制最少 3 台 |
| 已有主从 | 第 7 章的 1 主 1 从 | 本章在它基础上加高可用 |
| GTID | `gtid_mode=ON` | 组复制强制要求 |
| 时间同步 | chrony 已配（第 30 章） | 时间漂移影响共识 |

```bash
mysql -uroot -p -e "SELECT @@gtid_mode, @@enforce_gtid_consistency, @@server_id, @@server_uuid;"
# 预期：ON | ON | 1 | 一串 uuid
```

**GTID 没开**：在 `my.cnf` 加 `gtid_mode=ON`、`enforce_gtid_consistency=ON`，**必须重启**，且要先确认线上没有匿名事务（`SHOW BINARY LOGS` 里 `Previous_gtid_set` 为空的老 binlog 会有问题）。

```bash
mysql -uroot -p -e "SHOW REPLICA STATUS\G" | grep -E "Running:|Behind"
# 预期：两个 Yes，延迟 0
```

## 一、先弄懂：高可用有四种层次

| 方案 | 原理 | RTO | 复杂度 | 适用 |
| --- | --- | --- | --- | --- |
| 手工切换 | 人登上去 promote | 分钟–小时 | 低 | 小业务、非核心 |
| 半同步 + 脚本/MHA | 监测 + 自动 promote | 10–60 秒 | 中 | 大多数自建场景 |
| 组复制（MGR） | Paxos 共识，多主/单主 | 秒级 | 高 | 要求强一致 |
| 云托管 | 厂商负责 | 秒–分钟 | 最低 | 不想自运维 |

**本章按"半同步 → 手工切换 → 自动切换 → 组复制"的顺序做，因为后者建立在前者认知上。**

### 半同步到底丢了什么

```
异步：主库提交即返回 ← 主库宕机时，未传给从库的事务丢失
半同步：至少 N 个从库 ACK 才返回 ← 只丢"已 ACK 但未落盘"的极小窗口
全同步：所有从库 ACK ← 最安全，最慢，一个从库卡住就写不进
```

MySQL 8 用 `rpl_semi_sync_source` 插件（旧名 `semisync_master`），参数名也换成了 `source/sink`。

### 切换的核心动作（无论谁做）

```
1. 确认原主真的不可用（避免误切）
2. 选一个数据最新的从库（比较 GTID）
3. 让该从库停止复制、提升为主
4. 其它从库改指向新主
5. 客户端/中间件切换连接
6. 原主回归时降级为从
```

**第 1 步最容易出事**：网络抖动就切，会导致双主写入。所以必须有"确认机制"（多探针、仲裁节点）。

## 二、动手 A：配半同步复制

### 第 1 步：装插件（主从都要）

```bash
mysql -uroot -p -e "INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so';" 2>/dev/null || true
mysql -uroot -p -e "INSTALL PLUGIN rpl_semi_sync_replica SONAME 'semisync_replica.so';" 2>/dev/null || true
```

```bash
mysql -uroot -p -e "SHOW PLUGINS" | grep -i semisync
# 预期：rpl_semi_sync_source / rpl_semi_sync_replica 状态 ACTIVE
```

**`INSTALL PLUGIN` 报 already installed 属正常**（重复执行），报 `Can't open shared library` 说明插件文件不在 `plugin_dir`。

### 第 2 步：主库开启

```bash
mysql -uroot -p <<'SQL'
SET GLOBAL rpl_semi_sync_source_enabled = 1;
SET GLOBAL rpl_semi_sync_source_timeout = 1000;  -- 毫秒
SET GLOBAL rpl_semi_sync_source_wait_for_replica_count = 1;
SQL
```

```bash
mysql -uroot -p -e "SHOW STATUS LIKE 'Rpl_semi_sync_source_status';"
# 预期：ON
```

### 第 3 步：从库开启

```bash
mysql -uroot -p <<'SQL'
SET GLOBAL rpl_semi_sync_replica_enabled = 1;
STOP REPLICA IO_THREAD;
START REPLICA IO_THREAD;
SQL
```

```bash
mysql -uroot -p -e "SHOW STATUS LIKE 'Rpl_semi_sync_replica_status';"
# 预期：ON
```

### 第 4 步：验证真的生效

```bash
mysql -uroot -p -e "SHOW STATUS LIKE 'Rpl_semi_sync_source_yes_tx'; SHOW STATUS LIKE 'Rpl_semi_sync_source_no_tx';"
# 预期：yes_tx 随写入增长；no_tx 应该很小
```

```bash
mysql -uroot -p -e "CREATE DATABASE IF NOT EXISTS ha_test; USE ha_test; CREATE TABLE t(id INT PRIMARY KEY); INSERT INTO t VALUES (1);"
mysql -uroot -p -e "SHOW STATUS LIKE 'Rpl_semi_sync_source_yes_tx';"
# 预期：计数 +1（说明这次提交等到了从库 ACK）
```

**`no_tx` 一直涨**：从库没开半同步插件，或从库延迟高导致超时降级为异步。

### 第 5 步：落配置（重启不失效）

```bash
sudo tee /etc/mysql/conf.d/99-semisync.cnf >/dev/null <<'EOF'
[mysqld]
plugin-load-add = semisync_source.so
rpl_semi_sync_source_enabled = 1
rpl_semi_sync_source_timeout = 1000
rpl_semi_sync_source_wait_for_replica_count = 1
EOF
```

从库对应换成 `semisync_replica.so` 与 `rpl_semi_sync_replica_enabled`。**配置文件位置按发行版**：Rocky 用 `/etc/my.cnf.d/`。

## 三、动手 B：切换（先手工，再脚本）

### 第 1 步：切换前的检查清单

```bash
# 主库
mysql -uroot -p -e "SHOW MASTER STATUS\G"
# 记下 File 与 Position

# 从库
mysql -uroot -p -e "SHOW REPLICA STATUS\G" | grep -E "Running:|Exec_Master_Log_Pos|Retrieved_Gtid_Set|Executed_Gtid_Set|Seconds_Behind"
# 要求：两个 Yes，延迟 0，Executed 与 Retrieved 一致
```

**延迟不为 0 就别切**，否则会丢数据。

### 第 2 步：计划内切换（可回滚）

```bash
# 1. 主库设为只读（阻断新写入）
mysql -uroot -p -e "SET GLOBAL super_read_only=ON;"

# 2. 等从库追上
mysql -uroot -p -e "SHOW REPLICA STATUS\G" | grep -E "Seconds_Behind|Executed_Gtid_Set"
# 直到 Seconds_Behind=0 且 GTID 集合与主库一致

# 3. 从库停止复制并提升
mysql -uroot -p <<'SQL'
STOP REPLICA;
RESET REPLICA ALL;
SET GLOBAL super_read_only=OFF;
SET GLOBAL read_only=OFF;
SQL

# 4. 验证新主可写
mysql -uroot -p -e "CREATE DATABASE IF NOT EXISTS switch_test; USE switch_test; CREATE TABLE t(id INT PRIMARY KEY); INSERT INTO t VALUES (1); SELECT * FROM t;"
# 预期：能写入并读回
```

**顺序不能反**：先只读再等追平再提升。反过来会造成双写或丢事务。

### 第 3 步：其它从库改指向新主

```bash
mysql -uroot -p <<'SQL'
STOP REPLICA;
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='<新主IP>', SOURCE_PORT=3306,
  SOURCE_USER='repl', SOURCE_PASSWORD='ChangeMe-2026',
  SOURCE_AUTO_POSITION=1;
START REPLICA;
SQL

mysql -uroot -p -e "SHOW REPLICA STATUS\G" | grep -E "Running:|Source_Host"
# 预期：两个 Yes，Source_Host 是新主
```

### 第 4 步：原主回归（降级为从）

```bash
# 在原主执行
mysql -uroot -p <<'SQL'
STOP REPLICA;
RESET REPLICA ALL;
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='<新主IP>', SOURCE_PORT=3306,
  SOURCE_USER='repl', SOURCE_PASSWORD='ChangeMe-2026',
  SOURCE_AUTO_POSITION=1;
START REPLICA;
SQL
```

**原主比新主多数据**（切换前有未同步事务）：`START REPLICA` 会报 GTID 冲突。处置：用 `mysqldump`/clone 重建原主，别硬 `skip`，硬跳会造成数据分叉。

### 第 5 步：写成脚本 + 加脑裂防护

```bash
sudo tee /usr/local/bin/mysql-failover.sh >/dev/null <<'EOF'
#!/bin/bash
set -euo pipefail

PRIMARY=$1
CANDIDATE=$2
PASS='ChangeMe-2026'

# 1. 确认原主真的不可用（三次探测，避免网络抖动误切）
for i in 1 2 3; do
  if mysqladmin -h "$PRIMARY" -uroot -p"$PASS" ping >/dev/null 2>&1; then
    echo "primary $PRIMARY still alive, abort"; exit 1
  fi
  sleep 3
done

# 2. 候选从库必须复制健康且延迟为 0
LAG=$(mysql -h "$CANDIDATE" -uroot -p"$PASS" -N -e \
  "SHOW REPLICA STATUS\G" | awk '/Seconds_Behind_Source/{print $2}')
[ "$LAG" = "0" ] || { echo "candidate lag=$LAG, abort"; exit 1; }

# 3. 提升
mysql -h "$CANDIDATE" -uroot -p"$PASS" <<'SQL'
STOP REPLICA;
RESET REPLICA ALL;
SET GLOBAL super_read_only=OFF;
SET GLOBAL read_only=OFF;
SQL

echo "promoted $CANDIDATE"
EOF

sudo chmod +x /usr/local/bin/mysql-failover.sh
```

**三次探测 + 延迟 0 双条件是防脑裂的最小要求**。生产还应加仲裁（第 3 台独立节点投票），否则分区时两边都可能自作主张。

## 四、动手 C：组复制（MGR）

### 第 1 步：三台统一配置

```bash
sudo tee /etc/mysql/conf.d/99-mgr.cnf >/dev/null <<'EOF'
[mysqld]
server_id = 11          # 三台分别 11/12/13
gtid_mode = ON
enforce_gtid_consistency = ON
binlog_checksum = NONE
log_replica_updates = ON
binlog_format = ROW

plugin-load-add = group_replication.so
group_replication_group_name = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
group_replication_start_on_boot = OFF
group_replication_local_address = "192.168.56.31:33061"
group_replication_group_seeds = "192.168.56.31:33061,192.168.56.32:33061,192.168.56.33:33061"
group_replication_single_primary_mode = ON
group_replication_enforce_update_everywhere_checks = OFF
EOF
```

**`group_replication_local_address` 用 33061 单独端口**，别和 3306 混用。三台的 IP 各自不同。

`group_replication_group_name` 必须是一个合法 UUID，三台**完全一致**。

重启三台：

```bash
sudo systemctl restart mysql 2>/dev/null || sudo systemctl restart mysqld
mysql -uroot -p -e "SELECT @@server_id, @@gtid_mode;"
# 预期：11/12/13，ON
```

### 第 2 步：第一台引导

```bash
mysql -uroot -p <<'SQL'
SET SQL_LOG_BIN=0;
CREATE USER 'repl'@'%' IDENTIFIED BY 'ChangeMe-2026';
GRANT REPLICATION SLAVE ON *.* TO 'repl'@'%';
GRANT BACKUP_ADMIN ON *.* TO 'repl'@'%';
GRANT GROUP_REPLICATION_STREAM ON *.* TO 'repl'@'%';
SET SQL_LOG_BIN=1;

CHANGE REPLICATION SOURCE TO
  SOURCE_USER='repl', SOURCE_PASSWORD='ChangeMe-2026'
  FOR CHANNEL 'group_replication_recovery';

INSTALL PLUGIN group_replication SONAME 'group_replication.so';
SET GLOBAL group_replication_bootstrap_group=ON;
START GROUP_REPLICATION;
SET GLOBAL group_replication_bootstrap_group=OFF;
SQL
```

```bash
mysql -uroot -p -e "SELECT MEMBER_HOST, MEMBER_STATE, MEMBER_ROLE FROM performance_schema.replication_group_members;"
# 预期：只有本机，MEMBER_STATE=ONLINE，ROLE=PRIMARY
```

**`bootstrap_group=ON` 只能在一台上做一次**，重复做会导致脑裂（两台各自认为自己是引导者）。

### 第 3 步：另两台加入

```bash
mysql -uroot -p <<'SQL'
CHANGE REPLICATION SOURCE TO
  SOURCE_USER='repl', SOURCE_PASSWORD='ChangeMe-2026'
  FOR CHANNEL 'group_replication_recovery';
INSTALL PLUGIN group_replication SONAME 'group_replication.so';
START GROUP_REPLICATION;
SQL
# 预期：Query OK，复制开始拉全量数据
```

```bash
mysql -uroot -p -e "SELECT MEMBER_HOST, MEMBER_STATE, MEMBER_ROLE FROM performance_schema.replication_group_members;"
# 预期：三行，全部 ONLINE，一个 PRIMARY 两个 SECONDARY
```

**卡在 `RECOVERING`**：数据量大的克隆需要时间；`ERROR` 就看 `performance_schema.replication_group_member_stats` 与错误日志。

### 第 4 步：验证单主模式

```bash
# 在 SECONDARY 上尝试写
mysql -h 192.168.56.32 -uroot -p -e "CREATE DATABASE should_fail;"
# 预期：ERROR 1290 (HY000): The MySQL server is running with the --super-read-only option
```

```bash
# 在主库写，从库能读
mysql -h 192.168.56.31 -uroot -p -e "CREATE DATABASE mgr_test;"
sleep 2
mysql -h 192.168.56.32 -uroot -p -e "SHOW DATABASES;" | grep mgr_test
# 预期：mgr_test 已同步
```

### 第 5 步：自动选主演练

```bash
# 在主库上停掉
sudo systemctl stop mysql
sleep 30

mysql -h 192.168.56.32 -uroot -p -e "SELECT MEMBER_HOST, MEMBER_STATE, MEMBER_ROLE FROM performance_schema.replication_group_members;"
# 预期：两台 ONLINE，其中一个变成 PRIMARY

mysql -h 192.168.56.32 -uroot -p -e "CREATE DATABASE after_failover;"
# 预期：可写（新主已提升）
```

**注意**：3 节点集群容忍 1 台故障；**只剩 1 台时组复制会阻塞写入**（凑不齐多数派），这是保护而非 bug。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Rpl_semi_sync_source_status: OFF` | 插件没装/没启 | `SHOW PLUGINS` |
| `no_tx` 持续增长 | 从库慢或未开半同步 | 从库 `replica_status` |
| 切换后写入报只读 | 忘了关 `super_read_only` | `SELECT @@super_read_only` |
| 原主回归 GTID 冲突 | 分叉数据 | 重建原主，别 skip |
| MGR 卡 `RECOVERING` | 全量克隆中 / 网络 | `member_stats`、错误日志 |
| MGR 全部 `ERROR` | 配置不一致（UUID/端口） | 三台配置逐字比对 |
| 只剩 1 台无法写 | 缺多数派 | 属正常，恢复第 2 台 |
| 双主写入 | 误开多主或脑裂 | `single_primary_mode`、仲裁 |

## 六、五个坑

1. **半同步开了但没落配置**
   现象：重启后回到异步，切换丢数据。
   怎么避免：`plugin-load-add` + `*_enabled=1` 都写进 my.cnf。

2. **一抖动就切**
   现象：双主写入，数据分叉。
   怎么避免：多次探测 + 延迟 0 + 仲裁，缺一不切。

3. **切换忘关 `super_read_only`**
   现象：新主起来了但应用写不进，报 1290。
   怎么避免：切换脚本里固定包含关闭只读的三条语句。

4. **原主直接 `START REPLICA` 硬跟**
   现象：GTID 冲突，用 `skip` 硬跳后数据永久不一致。
   怎么避免：重建原主（clone/dump），别跳过事务。

5. **MGR 在多台上执行 `bootstrap_group`**
   现象：两个独立组，脑裂。
   怎么避免：只在一台做一次，做完立刻设回 OFF。

## 七、本章要点与练习

**要点**

- 高可用四层：手工 → 半同步+脚本 → 组复制 → 云托管，按需选；
- 半同步缩小丢失窗口，不等于零丢失；
- 切换六步：确认不可用 → 选最新从库 → 提升 → 改指向 → 切流 → 原主降级；
- `super_read_only` 是防双写的第一道闸；
- MGR 需要 3 台凑多数派，1 台故障可容忍，只剩 1 台会阻塞写。

**练习**

1. 配好半同步，用 `yes_tx/no_tx` 计数验证生效。
2. 完成一次计划内切换，记录从"设只读到应用可写"的耗时。
3. 用脚本模拟宕机切换，加入"三次探测"后测试网络抖动时不会误切。
4. 搭 3 节点 MGR，验证单主只读与自动选主。
5. 停掉两台 MGR 节点，观察剩余节点为何拒绝写入，并解释多数派。
