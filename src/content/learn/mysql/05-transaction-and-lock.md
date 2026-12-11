---
title: 第 5 章 · 事务与锁：并发下怎么不写坏数据
module: 熟练篇
summary: 用转账讲清事务特性与行锁、间隙锁，会查锁等待、复现死锁并规避，理解隔离级别的可见后果。
minutes: 40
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

想象两个人同时在一张存折上改余额：你扣 100、他加 100，若各改各的，最后余额可能只记住其中一笔。事务就是给一组操作圈出一个边界：边界里的扣钱、加钱要么都生效，要么都撤销；锁则保证同一时刻改动同一行的人排队走，不互相踩。事务是一组不可分割的数据库操作，靠 redo/undo 日志和锁实现 ACID；InnoDB 在索引记录上加行锁，为防止间隙插入还会加间隙锁。它不替你保证业务规则正确，金额对不对一半还要靠代码里的校验。

### ACID 四项各靠什么实现

原子性：事务内操作不可拆分，失败可整体回滚，由 undo log 支撑。一致性：事务前后数据库满足约束与业务规则，C 有一半要靠应用代码。隔离性：并发事务之间互相可见的程度，由 MVCC 快照读与锁共同实现。持久性：提交后即使断电也不丢，由 redo log 与刷盘策略保证。四条里一致性最容易被误解：数据库保证约束不破，但余额不能为负、转账要扣对方向这类业务规则，仍要代码校验。

### 行锁、间隙锁与临键锁

行锁改动某一行时锁住该行记录，别的会话改同一行需要排队。间隙锁在索引记录之间的间隙上锁，防止别的事务插入造成幻读，只在 InnoDB 可重复读隔离级别下出现，锁的是范围而不是具体某一行。临键锁是行锁加间隙锁的组合，锁住记录及其前面的间隙。两个不冲突的插入也可能互相等待，多半是间隙锁锁住了插入范围。

### MVCC 与四种隔离级别

MVCC 多版本并发控制，快照读靠版本链读历史版本，不阻塞写。隔离级别控制可见性分四档：读未提交、读提交、可重复读、串行化。读提交每次语句读新快照，同一事务内两次读同一行结果可能不同；可重复读事务内首次读建立快照，后续读一致；串行化读写都加锁，并发最低。隔离级别越高，一致性越强，并发吞吐越低。

### 锁等待与排查路径

锁等待超时是等锁超过 innodb_lock_wait_timeout 秒后报错 1205。九成锁等待是有人开了事务很久没提交。排查先看 PROCESSLIST 的 State 是否 Waiting for row lock，再查 data_lock_waits 看等待请求与阻塞请求对应关系，顺着 blocker 找到持锁事务，最后从 innodb_trx 看最先开始的事务。找到持锁会话后，先确认它是否卡死，再决定 KILL 还是等它提交。

### 死锁的形成与规避

死锁是两个会话各持一把锁又等对方释放，形成循环等待；InnoDB 会自动回滚代价较小的那个事务。规避四种写法：事务尽量短，不在事务里调外部接口；多表更新统一按主键升序加锁，顺序固定；大范围更新分批按 id 切，缩小持锁范围；应用层捕获 1205、1213 错误，退避后重试 2–3 次。死锁不是灾难，把 1213 当可重试冲突处理即可。

### 索引决定锁的范围

InnoDB 行锁锁的是索引记录，条件没走索引时，扫描路径上经过的记录都会被加锁，接近锁表。WHERE 条件务必带索引，并发问题和性能问题在这里是同一件事。更新无索引条件锁了大片行，先 EXPLAIN 确认条件列有索引，再看锁范围。金额列必须用 DECIMAL，不要沿用浮点。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 事务 | BEGIN 到 COMMIT/ROLLBACK 之间一组操作，要么全成要么全回滚 |
| ACID | 原子性、一致性、隔离性、持久性四个事务特性合称 |
| 行锁 | 改动某一行时锁住该行记录，别的会话改同一行需排队 |
| 间隙锁 | 索引记录之间间隙上锁，防止插入造成幻读 |
| MVCC | 多版本并发控制，快照读靠版本链读历史版本不阻塞写 |
| 隔离级别 | 控制可见性四档：读未提交、读提交、可重复读、串行化 |
| 锁等待超时 | 等锁超过 innodb_lock_wait_timeout 秒后报错 1205 |
| 死锁 | 两个会话各持一把锁又等对方释放，形成循环等待 |

合格并发事务与踩坑写法的差别在事务边界、持锁时长、加锁顺序与索引：

- 合格：一组写操作包进同一事务，事务短无外部调用，多行按主键升序加锁，条件带索引，应用层重试死锁。
- 不合格：写操作散在事务外，事务里夹慢操作，加锁顺序各行其是，条件无索引锁大片行，死锁后不重试直接报错。

**底线：要么都成要么都不成的写操作进同一事务；事务只放必要数据库写；多行加锁顺序固定；条件带索引缩小锁范围；1205/1213 可退避重试；隔离级别按可见后果选择。**

## 二、动手：在账户表上复现转账、锁等待与死锁

1. 建账户表并造两条余额数据：

演示用 account 表建起来，两个账户各有初始余额，后面转账与锁实验都在这上面做。

```sql
USE shop;
CREATE TABLE IF NOT EXISTS account (
  id      BIGINT UNSIGNED PRIMARY KEY,
  name    VARCHAR(50)  NOT NULL,
  balance DECIMAL(12,2) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO account (id, name, balance) VALUES (1, 'A', 1000.00), (2, 'B', 1000.00);
-- 预期：SELECT * 看到 2 行，余额各为 1000.00
```

表已存在且余额对不上先 DROP TABLE account 重建；金额列必须 DECIMAL，不要沿用浮点。

2. 把转账放进一个事务跑通：

两个 UPDATE 必须包在同一事务，中间任何一步失败都能 ROLLBACK 撤销，不会扣了钱没到账。

```sql
-- 会话一
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1;
UPDATE account SET balance = balance + 100 WHERE id = 2;
COMMIT;
-- 预期：提交后 A 为 900.00，B 为 1100.00，两次改动同时生效
```

第一条成功、第二条因断电或报错中断，没有事务兜底钱就凭空消失；事务里不要夹外部接口调用或人工等待，否则锁一直挂着。

3. 复现锁等待并定位持有者：

会话一先开事务改 id=1 不提交，会话二再改同一行就排队等锁；用 PROCESSLIST 与锁等待视图找到谁占着锁。

```sql
-- 会话一：持锁不提交
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1;

-- 会话二：改同一行进入等待
UPDATE account SET balance = balance + 100 WHERE id = 1;
-- 预期：等待超过 innodb_lock_wait_timeout 秒后报 ERROR 1205
```

```sql
SHOW PROCESSLIST;
-- 预期：会话二那一行 State 写着 Waiting for row lock，Time 持续增长
SELECT * FROM performance_schema.data_lock_waits\G;
-- 预期：看到等待请求与阻塞请求对应关系，顺着 blocker 找到会话一
SELECT trx_id, trx_state, trx_started, trx_query
FROM information_schema.innodb_trx ORDER BY trx_started LIMIT 5;
-- 预期：最先开始的事务就是长时间持锁的会话一
```

innodb_lock_wait_timeout 默认 50 秒，练习时可 SET GLOBAL 调短观察；找到持锁会话先确认是否卡死，再决定 KILL 还是等提交。

4. 复现死锁并按规避写法改：

两个会话交叉更新两行，各持一把索引记录锁再去等对方手里的锁，循环等待触发死锁。

```sql
-- 会话一
START TRANSACTION;
UPDATE account SET balance = balance - 10 WHERE id = 1;
-- 会话二
START TRANSACTION;
UPDATE account SET balance = balance - 10 WHERE id = 2;
-- 会话一：再去改 id=2，等会话二释放
UPDATE account SET balance = balance - 10 WHERE id = 2;
-- 会话二：再去改 id=1，循环等待成立，死锁触发
UPDATE account SET balance = balance - 10 WHERE id = 1;
-- 预期：其中一个会话收到 ERROR 1213，另一个继续
```

```bash
mysql -e "SHOW ENGINE INNODB STATUS\G" | sed -n '/LATEST DETECTED DEADLOCK/,/---/p'
# 预期：死锁段列出两个事务各持什么锁、等什么锁
```

规避写法：短事务、固定加锁顺序、分批更新、应用层捕获 1205/1213 退避重试 2–3 次。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| ERROR 1205 Lock wait timeout exceeded | 别的事务持着该行锁迟迟不提交 | PROCESSLIST 看 Waiting for row lock，再查 data_lock_waits 找阻塞者 |
| ERROR 1213 Deadlock found | 两个事务交叉加锁形成循环等待 | INNODB STATUS 的 LATEST DETECTED DEADLOCK 段 |
| 两个普通插入互相卡住 | 可重复读下间隙锁锁住插入范围 | 看锁类型是否为 gap 锁，评估是否降到 READ COMMITTED |
| 事务提交后断电数据丢了 | redo log 刷盘策略未开持久化 | 核对 innodb_flush_log_at_trx_commit 是否为 1 |
| 同一事务内两次读同一行结果不同 | 隔离级别 READ COMMITTED，每次读新快照 | SELECT @@transaction_isolation 核对当前级别 |
| 更新无索引条件锁了大片行 | 条件没走索引，扫描路径上行都被加锁 | EXPLAIN 确认条件列有索引，再看锁范围 |

## 四、五个坑

1. **多条写操作散在事务外**
   现象：中途失败就钱账不平。
   原因：扣钱、加钱分两次独立提交，没有统一边界。
   怎么避免：要求要么都成要么都不成的一组写操作包进同一事务，提交前在事务内核对余额与行数。

2. **事务里夹慢操作**
   现象：后面会话排队堵成一片。
   原因：BEGIN 之后调外部接口、等人工确认、跑大查询，事务一直不提交，行锁间隙锁全挂着。
   怎么避免：事务只放必要数据库写操作，外部调用挪到事务外。

3. **加锁顺序各行其是**
   现象：最容易形成死锁。
   原因：两个流程一个先改 id=1 再改 id=2，另一个反过来。
   怎么避免：多表多行更新统一按主键升序加锁，顺序对齐后大半循环等待消失。

4. **以为锁住的是行**
   现象：并发问题和性能问题同时出现。
   原因：行锁锁的是索引记录，条件没走索引时扫描路径记录都被加锁，接近锁表。
   怎么避免：WHERE 条件务必带索引，先 EXPLAIN 再上线。

5. **死锁后不重试直接报错**
   现象：偶发并发变成用户可见失败。
   原因：把 1213 当致命错误，不做退避重试。
   怎么避免：应用把 1213 当可重试冲突，退避后重跑 2–3 次，避免死循环。

## 五、检查清单

```text
[ ] 能把一次转账两条 UPDATE 包进事务，说清 COMMIT 与 ROLLBACK 各做什么
[ ] 能说出 ACID 四项各自靠什么实现，并知道一致性有一半要靠代码
[ ] 分得清行锁与间隙锁，知道间隙锁在可重复读下会锁范围
[ ] 锁等待时能用 PROCESSLIST 的 State 判断在等锁，并查 data_lock_waits 找阻塞者
[ ] 知道 innodb_lock_wait_timeout 作用，能在练习时调短观察 1205 报错
[ ] 能复现一次死锁，读懂死锁段里的持锁与等待关系
[ ] 能列出四种规避写法：短事务、固定加锁顺序、分批更新、应用层重试
[ ] 知道当前隔离级别，能说清 READ COMMITTED 与 REPEATABLE READ 可见后果差别
[ ] 金额列使用 DECIMAL，不沿用浮点类型
[ ] 事务内不夹外部接口调用与人工等待，持锁范围尽量小
```
