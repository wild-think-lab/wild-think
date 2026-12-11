---
title: 第 6 章 · 备份与慢查询：让数据库能被救、能被优化
module: 熟练篇
summary: 分清逻辑备份与物理备份的选型边界，打开慢日志聚合慢 SQL，按优先级逐条治理。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **MySQL 8.0+**：已按 [第 1 章](/wild-think/learn/mysql/01-what-is-a-database/) 装好，`mysql -uroot -p -e "SELECT VERSION();"` 有输出
- **库表**：已建 `shop` 库（第 1、2 章）
- **权限**：能建库建表（root 或有 DDL 权限的账号）

**还没装？两条路**：

- **路线 A（裸机）**：`sudo dnf install -y mysql-server` 或 `sudo apt install -y mysql-server`，然后 `systemctl enable --now mysqld`。
- **路线 B（Docker）**：`docker run -d --name mysql8 -e MYSQL_ROOT_PASSWORD=*** -p 3306:3306 mysql:8.0`，再用 `docker exec -it mysql8 mysql -uroot -p` 进入。

> 两种方式 SQL 完全一样，只是"怎么进到客户端"不同。

## 一、先弄懂它是什么

想象仓库留底：逻辑备份像是把每件货物抄成一份文字清单，谁都能读、能挑出单件带走，但抄一遍和照单复归都慢；物理备份像是整间仓库连货架原样封存，搬走和复原都快，但换个尺寸的货架就对不上。数据库备份就是给当前数据复制一份留底，好在误删、损坏或换机时能救回来；慢查询治理则是把跑得太慢的语句找出来，逐条压到可接受范围。本章只讲备份怎么选、慢 SQL 怎么发现并排优先级；完整恢复演练剧本在备份恢复章节，EXPLAIN 各字段含义在索引章节。

### 逻辑备份与物理备份

逻辑备份用 mysqldump 把数据导成 DDL 与 INSERT 文本，可读、可跨版本，导出导入都慢。物理备份直接拷贝数据文件如 xtrabackup，快、恢复快，但要求实例版本与环境一致。库在几个 G 以内、需要单表挑出来恢复、要跨版本迁移，用逻辑备份；大库、恢复时间要求紧、全量窗口短，用物理备份加 binlog。两种手段不是永久二选一，按库大小和恢复时间目标定。

### 一致性快照与单事务

一致性是备份那一刻所有表处于同一个事务视图内，不会截到写到一半的订单。--single-transaction 在 InnoDB 上靠事务视图取一致快照，正常不锁表。导出期间业务写入明显卡顿，先查表里是否有 MyISAM 引擎表，单事务快照对 MyISAM 不生效。

### binlog 与时间点恢复

binlog 记录每次数据变更的日志，时间点恢复靠它把全备之后的改动重放一遍。PITR 是先回全备，再重放 binlog 到出事前一秒。全备只能回到备份那一刻，备份之后的改动靠 binlog 补齐；规划备份时先确认 log_bin 已开启，binlog 保留天数覆盖备份周期的两倍以上。

### 物理备份的 prepare 阶段

物理备份拷贝期间的新改动由 redo 日志补齐，--prepare 阶段回放这些日志才能得到一致快照；它对环境版本敏感，不能像文本文件那样随便换个版本实例导入。--prepare 不能省：跳过这步直接恢复，数据相当于断电那一刻的状态，可能不一致。

### 慢查询日志与阈值

慢查询日志把执行时间超过阈值的语句写入日志文件，供事后聚合分析。阈值 long_query_time 是判定为慢查询的秒数线，语句超过这条线才被记录。先开日志、设秒数线，再确认变量真的生效，避免开了但日志不写。先不开 log_queries_not_using_indexes，否则日志被大量没走索引的小语句灌满。

### 慢语句聚合与治理优先级

聚合是把相同模板的慢语句归并成一类，按总耗时或次数排序，而不是逐条看原文。判断顺序：先治单次耗时长、处在核心业务链路上的语句，而不是次数最多的那条；拿到具体 SQL 后回到索引章节用 EXPLAIN 看 type 与 rows。次数最多的往往是被调用上万次的小查询，每次只慢几十毫秒；真正拖垮链路的可能是一天几次、每次几秒的报表语句。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 逻辑备份 | mysqldump 导成 DDL 与 INSERT 文本，可读跨版本但慢 |
| 物理备份 | 直接拷数据文件，快但要求版本环境一致 |
| binlog | 记录变更日志，时间点恢复靠重放它 |
| 一致性 | 备份时刻所有表处于同一事务视图 |
| 单事务快照 | single-transaction 靠事务视图取一致快照 |
| 慢查询日志 | 超阈值语句写入日志供分析 |
| 阈值 | 判定慢查询的秒数线 long_query_time |
| 聚合 | 相同模板归并成类，按总耗时或次数排序 |
| PITR | 先回全备再重放 binlog 到出事前一秒 |

合格备份与慢查询治理与留底不全的差别在备份选型、一致性、binlog 前提、prepare 流程、聚合排序：

- 合格：按库大小与 RTO 选逻辑或物理备份，单事务取一致快照，binlog 覆盖备份周期，物理备份先 prepare，慢日志按阈值记录后聚合排核心链路长语句。
- 不合格：只做全量不留 binlog，物理备份拷走不 prepare，慢日志一上来记未走索引语句，按次数决定先治哪条，备份和生产同盘同机。

**底线：逻辑备份可读可跨版本但慢，物理备份快但版本环境一致；InnoDB 用单事务取一致快照；binlog 是时间点恢复前提，保留覆盖备份周期；物理备份必须先 prepare；慢日志先按耗时阈值记录，聚合后优先治核心链路单次长语句；备份落到独立磁盘与异地副本并校验可读。**

## 二、动手：做一次选型对照备份，并把慢 SQL 找出来

1. 确认实例能连、备份目录存在：

```bash
mysql -h 127.0.0.1 -uroot -p -e "SELECT VERSION();"
mkdir -p /backup
ls -ld /backup
# 预期：返回版本号；目录存在且可写
```

2. 用 mysqldump 做逻辑备份：

```bash
mysqldump -h 127.0.0.1 -uroot -p \
  --single-transaction --routines --triggers \
  --master-data=2 shop > /backup/shop-$(date +%F).sql
ls -lh /backup/shop-$(date +%F).sql
# 预期：生成非空 .sql，文件头注释写着 binlog 文件名与位点
```

3. 用 xtrabackup 做物理备份对照：

```bash
xtrabackup --backup --target-dir=/backup/full --user=root --password=***
xtrabackup --prepare --target-dir=/backup/full
# 预期：两次均 completed OK；prepare 回放 redo 得到一致快照，不能省略
```

4. 打开慢查询日志并设阈值：

```sql
SET GLOBAL slow_query_log = ON;
SET GLOBAL long_query_time = 1;
SHOW VARIABLES LIKE 'slow_query_log%';
-- 预期：slow_query_log 为 ON，日志文件指向具体路径
```

5. 聚合慢日志排优先级：

```bash
mysqldumpslow -s t -t 10 /var/log/mysql/slow.log
# 预期：按总耗时列出 10 类慢语句模板，每类带次数与平均耗时
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 备份文件是 0 字节 | 磁盘满或导出中途失败，脚本却返回成功 | ls -lh 看大小，重跑回看命令行 stderr |
| mysqldump 导出时业务写入卡住 | 未用单事务，或表里有 MyISAM 表 | SHOW TABLE STATUS 核对引擎与导出参数 |
| xtrabackup 报权限不足 | 备份账号缺 RELOAD、LOCK TABLES 等权限 | 查看账号授权与命令输出报错行 |
| 慢日志看不到明明很慢的 SQL | 阈值设过高，或日志根本没打开 | 核对 long_query_time 与 slow_query_log 变量 |
| mysqldumpslow 输出为空 | 日志路径写错，或阈值内没有超时语句 | 核对日志路径，再跑一条可复现慢语句 |
| 慢 SQL 加索引仍无改善 | 瓶颈在锁等待或磁盘 IO，不在找行速度 | SHOW PROCESSLIST 看 State，查 buffer pool 命中率 |
| 物理备份恢复后报页损坏 | 落地后未做 prepare 就拷回启动 | 重新 prepare 回放 redo，验证快照能起库 |

## 四、五个坑

1. **只做全量备份不留 binlog**
   现象：备份之后的改动全都丢，做不到时间点恢复。
   原因：全备只能回到备份那一刻，无 binlog 不能重放后续变更。
   怎么避免：确认 log_bin 开启，binlog 保留天数覆盖备份周期两倍以上。

2. **物理备份拷走却没做 prepare**
   现象：直接拷回数据目录启动可能报页损坏。
   原因：备份目录文件处于不一致状态，未落盘改动未补齐。
   怎么避免：落地后先 --prepare，并在恢复演练中验证快照能起库。

3. **慢日志一上来就记录未走索引语句**
   现象：真正慢的语句被大量小查询淹没。
   原因：log_queries_not_using_indexes 把很快的小查询也写进日志。
   怎么避免：先只按耗时阈值记录，定位到某类业务再单独开这个选项。

4. **按出现次数决定先治哪条 SQL**
   现象：优先处理小查询，核心链路长语句被拖后。
   原因：次数最多的多是每次几十毫秒的小查询。
   怎么避免：把单次耗时与业务链路位置纳入排序，优先核心链路长语句。

5. **备份和生产放同一块盘、同一台机**
   现象：磁盘故障或主机掉电同时带走数据和备份。
   原因：留底与原数据没有物理隔离。
   怎么避免：备份至少落另一块磁盘，重要库留异地或离线副本并定期校验可读可恢复。

## 五、检查清单

```
[ ] 能说清逻辑备份与物理备份各自快慢、可读性与版本限制
[ ] 会用 mysqldump 带 single-transaction 导出 shop 库，看懂文件头位点
[ ] 知道 xtrabackup backup 与 prepare 两步各做什么、哪步不能省
[ ] 能按库大小与恢复时间目标判断选逻辑还是物理备份
[ ] 会打开 slow_query_log、设置 long_query_time，并核对日志路径
[ ] 能用 mysqldumpslow 按总耗时聚合 Top 慢语句，说出先治哪条及理由
[ ] 知道 binlog 是时间点恢复前提，保留天数覆盖备份周期
[ ] 有练习备份目录，敢反复导出、删表、走恢复流程演练
[ ] 知道 MyISAM 表下单事务快照不生效，导出卡顿先核对引擎
[ ] 理解物理备份对版本环境敏感，不能随便换版本实例导入
```
