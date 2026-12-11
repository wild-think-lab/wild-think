---
title: 第 5 章 · 事务与锁：并发下怎么不写坏数据（手把手）
module: 熟练篇
summary: 从建一张账户表开始，逐步跑通转账事务、回滚、两种隔离级别差异、锁等待定位、死锁复现与间隙锁，每步给预期与原话报错。
minutes: 90
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 机器与账号

本章**必须开两个客户端会话**（一个持有事务，一个等锁），只用一个窗口做不出来。

| 项目 | 要求 |
| --- | --- |
| MySQL | 8.0 及以上（`SELECT VERSION()` 确认） |
| 库 | `shop`（第 1、2 章已建；没有就 `CREATE DATABASE shop;`） |
| 权限 | root 或具备建表、`PROCESS`、`KILL` 权限的账号 |
| 工具 | 两个终端各自 `mysql -uroot -p shop`，或一个用 DBeaver |

**还没装 MySQL？两条路，二选一：**

路线 A 裸机：

```bash
# Ubuntu / Debian
sudo apt install -y mysql-server
sudo systemctl enable --now mysql

# Rocky / Alma 9
sudo dnf install -y mysql-server
sudo systemctl enable --now mysqld

# 验证（两种系统都一样）
mysql -uroot -p -e "SELECT VERSION();"
# 预期：8.0.x 或 8.4.x
```

路线 B Docker：

```bash
docker run -d --name mysql8 \
  -e MYSQL_ROOT_PASSWORD='ChangeMe-2026' \
  -p 3306:3306 mysql:8.0

docker exec -it mysql8 mysql -uroot -p'ChangeMe-2026' -e "SELECT VERSION();"
# 预期：8.0.x
```

后面所有 SQL 两种方式完全一样，只是"怎么进客户端"不同。

### 先确认三个开关

```sql
SELECT @@transaction_isolation, @@innodb_lock_wait_timeout, @@autocommit;
-- 预期：REPEATABLE-READ | 50 | 1
```

如果 `autocommit` 是 0，先 `SET autocommit = 1;`，否则你敲的每条 UPDATE 都在隐式事务里，实验现象会乱。

## 一、先弄懂：事务和锁各自解决什么

两个人同时改一张存折：你扣 100、他加 100，各改各的，最后可能只记住一笔。**事务**给一组操作划边界——要么全生效，要么全撤销；**锁**让改同一行的人排队，不互相踩。

### ACID 四项，各自靠什么撑着

| 特性 | 含义 | 靠什么实现 | 最容易误解的点 |
| --- | --- | --- | --- |
| 原子性 A | 一组操作不可拆分 | undo log 回滚 | 以为 `BEGIN` 就自动原子——不提交照样占锁 |
| 一致性 C | 约束与业务规则不被破坏 | 约束 + **你的代码** | 数据库只能保证约束，余额不能为负得自己校验 |
| 隔离性 I | 并发事务互相可见的程度 | MVCC + 锁 | 隔离级别调高不等于业务就对 |
| 持久性 D | 提交后断电不丢 | redo log + 刷盘 | `innodb_flush_log_at_trx_commit=1` 才是真持久 |

### 行锁、间隙锁、临键锁

- **行锁（record lock）**：改哪行锁哪行，别人改同一行要排队；
- **间隙锁（gap lock）**：锁住两条索引记录之间的"空隙"，防止别人往这个范围插新行。**只在 REPEATABLE READ 下出现**，READ COMMITTED 下基本没有；
- **临键锁（next-key lock）**：行锁 + 它前面的间隙，InnoDB 在 RR 下的默认加锁单位。

**这条最关键**：InnoDB 锁的是**索引记录**。`WHERE` 条件没走索引，扫描经过的每一行都会被锁——看起来就像"锁表"。

### MVCC 与四种隔离级别

快照读（普通 `SELECT`）靠版本链读历史版本，不加锁、不阻塞写。四种级别：

| 级别 | 脏读 | 不可重复读 | 幻读 | 一句话 |
| --- | --- | --- | --- | --- |
| READ UNCOMMITTED | 会 | 会 | 会 | 几乎不用 |
| READ COMMITTED | 不会 | 会 | 会 | 每次 SELECT 建新快照（Oracle/PG 默认） |
| REPEATABLE READ | 不会 | 不会 | InnoDB 基本避免 | MySQL 默认，第一次读建快照 |
| SERIALIZABLE | 不会 | 不会 | 不会 | 读也加锁，并发最差 |

### 两个报错码，背下来

- **1205 `Lock wait timeout exceeded`**：等锁超过 `innodb_lock_wait_timeout`（默认 50 秒）。九成是有人开了事务忘了提交。
- **1213 `Deadlock found`**：两个事务各持一把锁又等对方，InnoDB 主动回滚代价小的那个。**这是可重试错误，不是灾难**。

## 二、动手 A：建表、转账、回滚

### 第 1 步：建账户表

```sql
USE shop;

DROP TABLE IF EXISTS account;
CREATE TABLE account (
  id      BIGINT UNSIGNED PRIMARY KEY,
  name    VARCHAR(50)  NOT NULL,
  balance DECIMAL(12,2) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO account (id, name, balance) VALUES
  (1,'A',1000.00), (2,'B',1000.00), (3,'C',500.00), (5,'E',200.00);

SELECT * FROM account;
-- 预期：4 行，A=1000.00 B=1000.00 C=500.00 E=200.00
```

**金额列必须 `DECIMAL`**。用 `FLOAT/DOUBLE` 会出现 0.1+0.2≠0.3，对账永远对不平。

### 第 2 步：一次正确的转账

```sql
START TRANSACTION;

UPDATE account SET balance = balance - 100 WHERE id = 1;
-- 预期：Query OK, 1 row affected；Rows matched: 1  Changed: 1

UPDATE account SET balance = balance + 100 WHERE id = 2;
-- 预期：Query OK, 1 row affected

COMMIT;

SELECT * FROM account WHERE id IN (1,2);
-- 预期：A=900.00，B=1100.00
```

**注意 `Rows matched`**：如果显示 `Rows matched: 0`，说明 `id=1` 不存在，钱不会扣，但你也不会收到错误——这就是"静默失败"。

### 第 3 步：验证回滚

```sql
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1;
SELECT balance FROM account WHERE id = 1;
-- 预期：800.00（事务内能看见自己的改动）

ROLLBACK;

SELECT balance FROM account WHERE id = 1;
-- 预期：900.00 —— 回到事务前
```

**另一件事要看清**：在 `ROLLBACK` 之前，开第二个会话执行 `UPDATE ... WHERE id=1`，它会**卡住**。这说明回滚不等于没发生过，未提交的改动一直持着锁。

## 三、动手 B：隔离级别到底差在哪

### 第 1 步：复现"不可重复读"

**会话一**：

```sql
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;
START TRANSACTION;
SELECT balance FROM account WHERE id = 1;
-- 预期：900.00
```

**会话二**（另开一个终端）：

```sql
UPDATE account SET balance = balance + 50 WHERE id = 1;
-- 预期：立即成功，不阻塞（会话一是快照读，不加锁）
```

**会话一**再读：

```sql
SELECT balance FROM account WHERE id = 1;
-- 预期：950.00 —— 同一事务内两次读结果不同，这就是"不可重复读"
COMMIT;
```

### 第 2 步：换 REPEATABLE READ，同样的操作

```sql
-- 会话一
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
START TRANSACTION;
SELECT balance FROM account WHERE id = 1;
-- 记下这个值，比如 950.00

-- 会话二
UPDATE account SET balance = balance + 50 WHERE id = 1;

-- 会话一
SELECT balance FROM account WHERE id = 1;
-- 预期：仍是 950.00 —— 快照没变
COMMIT;
SELECT balance FROM account WHERE id = 1;
-- 预期：1000.00 —— 提交后才看到新值
```

**这就是"可重复读"**：事务内第一次 SELECT 建快照，之后一直读这个快照。

### 第 3 步：复现幻读被间隙锁挡住

```sql
-- 会话一（RR）
START TRANSACTION;
SELECT * FROM account WHERE id BETWEEN 3 AND 5 FOR UPDATE;
-- 预期：锁住 id=3 与 id=5 之间的范围（含间隙）

-- 会话二
INSERT INTO account (id, name, balance) VALUES (4, 'D', 300.00);
-- 预期：卡住！超过 innodb_lock_wait_timeout 后报 ERROR 1205
```

会话二 `ROLLBACK` 或等超时后，会话一 `COMMIT`，再让会话二插入就能成功。**插入被"看不见的行"挡住**，就是间隙锁。

## 四、动手 C：锁等待定位与死锁

### 第 1 步：把等待时间调短，方便观察

```sql
SET SESSION innodb_lock_wait_timeout = 5;
-- 只在当前会话生效，练习够用
```

### 第 2 步：制造锁等待

**会话一**：

```sql
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1;
-- 不要提交
```

**会话二**：

```sql
UPDATE account SET balance = balance + 100 WHERE id = 1;
-- 等 5 秒后预期：ERROR 1205 (HY000): Lock wait timeout exceeded; try restarting transaction
```

### 第 3 步：查出谁在挡着

**会话三**（root 权限）：

```sql
SELECT id, user, db, command, time, state, LEFT(info,60) AS sql_head
FROM information_schema.processlist
WHERE command <> 'Sleep' ORDER BY time DESC;
-- 预期：会话二的 state = 'Waiting for row lock'，time 持续增长
```

```sql
SELECT
  r.REQUESTING_ENGINE_TRANSACTION_ID AS waiter,
  r.BLOCKING_ENGINE_TRANSACTION_ID  AS blocker,
  r.REQUESTING_THREAD_ID, r.BLOCKING_THREAD_ID
FROM performance_schema.data_lock_waits r;
-- 预期：一行，blocker 就是会话一的事务 id
```

```sql
SELECT trx_id, trx_state, trx_started,
       TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS held_sec,
       LEFT(trx_query,60) AS sql_head
FROM information_schema.innodb_trx
ORDER BY trx_started;
-- 预期：最早开始的那个就是持锁不放的会话一
```

找到后先判断：是业务卡住（比如在事务里调了外部接口），还是忘了提交。前者修代码，后者 `KILL <thread_id>` 或让它 `COMMIT`。

```sql
-- 确认是僵尸事务再杀，别误杀正常业务
KILL 12345;
```

### 第 4 步：复现死锁

两个会话**交叉**加锁：

```sql
-- 会话一
START TRANSACTION;
UPDATE account SET balance = balance - 10 WHERE id = 1;

-- 会话二
START TRANSACTION;
UPDATE account SET balance = balance - 10 WHERE id = 2;

-- 会话一：现在去要 id=2 → 卡住
UPDATE account SET balance = balance - 10 WHERE id = 2;

-- 会话二：现在去要 id=1 → 循环成立
UPDATE account SET balance = balance - 10 WHERE id = 1;
-- 预期：其中一个会话立即收到 ERROR 1213 (40001): Deadlock found when trying to get lock; try restarting transaction
```

谁被回滚是随机的，被回滚的那个 `ROLLBACK` 后重试即可。

### 第 5 步：读死锁日志

```bash
mysql -uroot -p -e "SHOW ENGINE INNODB STATUS\G" | sed -n '/LATEST DETECTED DEADLOCK/,/^---/p'
```

关键看三段：

```text
*** (1) TRANSACTION:            <- 事务一持有什么锁
*** (1) WAITING FOR THIS LOCK TO BE GRANTED:   <- 它在等什么
*** (2) TRANSACTION:            <- 事务二
*** (2) HOLDS THE LOCK(S):      <- 它持有什么
*** WE ROLL BACK TRANSACTION (2) <- InnoDB 选择回滚谁
```

读懂"持有什么 / 等什么"的交叉关系，就知道该统一加锁顺序。

### 第 6 步：验证"没索引就锁一大片"

`account.name` 上没有索引，看它锁多少行：

```sql
-- 会话一
START TRANSACTION;
UPDATE account SET balance = balance + 1 WHERE name = 'A';
-- 预期：1 row affected，但锁的范围远不止 1 行

-- 会话二
UPDATE account SET balance = balance + 1 WHERE id = 2;
-- 预期：卡住！id=2 明明是另一行，也被挡住了
```

```sql
-- 会话三：看锁了多少条记录
SELECT INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_DATA, COUNT(*) AS cnt
FROM performance_schema.data_locks
GROUP BY INDEX_NAME, LOCK_TYPE, LOCK_MODE, LOCK_DATA;
-- 预期：INDEX_NAME 为 GEN_CLUST_INDEX 或 PRIMARY，LOCK_MODE 里出现 X 与 next-key lock，行数接近全表
```

```sql
-- 会话一
ROLLBACK;
```

**修法**：`ALTER TABLE account ADD INDEX idx_name (name);`，再重复一遍，`data_locks` 里的行数会明显变少。

## 五、判据表

| 现象 | 最可能原因 | 先跑什么 |
| --- | --- | --- |
| `ERROR 1205` | 别的事务持锁不提交 | `processlist` 找 `Waiting for row lock`，再查 `data_lock_waits` |
| `ERROR 1213` | 交叉加锁成环 | `SHOW ENGINE INNODB STATUS` 的死锁段 |
| 两个普通 INSERT 互相卡 | RR 下间隙锁锁住插入范围 | `data_locks` 看是否有 gap/next-key 锁 |
| 同一事务两次读结果不同 | 隔离级别是 READ COMMITTED | `SELECT @@transaction_isolation` |
| 更新一行却卡住别的行 | 条件没走索引，扫描行全被锁 | `EXPLAIN` 看 type/key，再看 `data_locks` |
| 提交后断电数据丢 | `innodb_flush_log_at_trx_commit` 不是 1 | `SELECT @@innodb_flush_log_at_trx_commit` |
| 事务里 `SELECT` 也卡 | 用了 `FOR UPDATE`/`LOCK IN SHARE MODE` | 检查语句是否显式加锁 |
| 建表后金额对不上 | 列用了 FLOAT/DOUBLE | 改 `DECIMAL(12,2)` 并重算 |

## 六、五个坑

1. **多条写操作散在事务外**
   现象：扣了钱没到账，账对不平。
   原因：两条 UPDATE 各自自动提交，中间失败无法回滚。
   怎么避免：要么都成的一组写操作包进 `START TRANSACTION … COMMIT`，提交前校验影响行数。

2. **事务里夹外部调用**
   现象：一个接口超时，全表排队。
   原因：`BEGIN` 后调 HTTP、等人工、跑大查询，锁一直不释放。
   怎么避免：事务里只放数据库写；外部调用挪到事务外，用补偿或消息保证最终一致。

3. **加锁顺序各行其是**
   现象：压测时偶发 1213。
   原因：一个流程先改 id=1 再改 id=2，另一个反过来。
   怎么避免：多行更新统一按主键升序；批量任务按 id 分页。

4. **以为锁的是"行"**
   现象：改一行，别的行也卡；并发一上来就超时。
   原因：锁的是索引记录，无索引条件会锁扫描路径上的所有行。
   怎么避免：WHERE 列必须有索引，上线前 `EXPLAIN` 确认 `key` 不为 NULL。

5. **死锁不重试**
   现象：偶发并发变成用户看到的报错。
   原因：把 1213 当致命错误。
   怎么避免：捕获 1205/1213，指数退避重试 2–3 次；仍失败再报业务错。

## 七、本章要点与练习

**要点**

- 事务边界靠 `START TRANSACTION`/`COMMIT`/`ROLLBACK`，不是靠"写完就自动对"；
- ACID 里一致性有一半在代码，数据库只保约束；
- InnoDB 锁索引记录：RR 有间隙锁，RC 基本没有；无索引 = 近似锁表；
- 1205 先找 blocker，1213 读死锁段，两者都可重试；
- 金额用 `DECIMAL`，事务要短，加锁顺序要固定。

**练习**

1. 把 `innodb_lock_wait_timeout` 调到 3 秒，重复锁等待实验，记录完整报错原文。
2. 用 `data_locks` 对比 `WHERE id=2` 与 `WHERE name='A'` 两种更新的锁行数。
3. 给 `name` 加索引后重跑第 6 步，确认 `data_locks` 行数下降。
4. 制造一次死锁，把 `LATEST DETECTED DEADLOCK` 段抄下来，标出"持有/等待"两列。
5. 把隔离级别改成 `SERIALIZABLE`，重复第 3 章实验，观察普通 `SELECT` 是否开始阻塞。
