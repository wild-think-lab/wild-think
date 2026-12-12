---
title: 第 3 章 · 增删改查：把 SQL 写对，而不是写多（手把手）
module: 基础篇
summary: 从一张"学生选课"小表讲起，按建表 → 插入 → 查询 → 更新 → 删除顺序一步步来，每条 SQL 都给预期输出，再讲 WHERE 与 NULL 的坑、事务包裹批量写、以及最容易出事的 UPDATE/DELETE 安全习惯。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 装 MySQL 5.7/8.0 都要先换源（自带 mariadb），CentOS 8+/Rocky 用 `dnf install mysql-server`（实际是 MySQL 8 或 MariaDB），Ubuntu 22.04 用 `apt install mysql-server`。**命令也不同**：CentOS 7 用 `systemctl start mysqld`，Ubuntu 用 `systemctl start mysql`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| MySQL/MariaDB | 5.7 / 8.0 / MariaDB 10.x | 第 2 章已装 |
| 客户端 | `mysql` 命令行 | |
| 权限 | root 或建库权限的账号 | |

### 第 0 步：连上并确认版本

```bash
mysql -uroot -p -e "SELECT VERSION();"
# 预期：8.0.x 或 5.7.x 或 10.x-MariaDB

mysql -uroot -p -e "SHOW DATABASES;"
# 预期：information_schema / mysql / performance_schema / sys
```

**`mysql -uroot -p` 提示输密码**：如果报 `Access denied`，用 `sudo mysql`（Ubuntu 默认 socket 认证）或查第 2 章初始化密码。

**建一个练习库**

```bash
mysql -uroot -p <<'SQL'
CREATE DATABASE IF NOT EXISTS lab DEFAULT CHARSET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
SQL
# 预期：无输出即成功；MySQL 5.7 请把 collate 改为 utf8mb4_general_ci

mysql -uroot -p -e "SHOW CREATE DATABASE lab\G"
# 预期：能看到 CHARACTER SET utf8mb4
```

## 一、先弄懂：CRUD 四条命令与"读多写少"的现实

| 命令 | 作用 | 风险等级 |
| --- | --- | --- |
| `INSERT` | 写入新行 | 低（但批量写会锁） |
| `SELECT` | 查询 | 低（但全表扫会拖垮） |
| `UPDATE` | 改已有行 | **高**（漏 WHERE 改全表） |
| `DELETE` | 删行 | **高**（漏 WHERE 删全表） |

### SQL 的执行顺序（写 SQL 的人必须知道）

```
FROM → WHERE → GROUP BY → HAVING → SELECT → ORDER BY → LIMIT
```

**这意味着 `SELECT` 里起的别名不能用在 `WHERE`**，但能用在 `ORDER BY`。

### 关于 NULL 的三条铁律

| 表达式 | 结果 |
| --- | --- |
| `NULL = NULL` | 不是 TRUE，是 UNKNOWN |
| `col = NULL` | 永远不成立，必须用 `col IS NULL` |
| `COUNT(col)` | 跳过 NULL；`COUNT(*)` 不跳 |

## 二、动手 A：建表与插入

### 第 1 步：建三张表

```bash
mysql -uroot -p lab <<'SQL'
CREATE TABLE student (
  id      INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name    VARCHAR(32) NOT NULL,
  age     TINYINT UNSIGNED NULL,
  city    VARCHAR(32) DEFAULT '未知',
  created DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE course (
  id     INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  title  VARCHAR(64) NOT NULL,
  credit TINYINT UNSIGNED NOT NULL DEFAULT 2
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE enroll (
  student_id INT UNSIGNED NOT NULL,
  course_id  INT UNSIGNED NOT NULL,
  score      DECIMAL(5,2) NULL,
  PRIMARY KEY (student_id, course_id),
  KEY idx_course (course_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
SQL

mysql -uroot -p lab -e "SHOW TABLES;"
# 预期：course enroll student
```

**`PRIMARY KEY (student_id, course_id)` 是联合主键**：同一人同一课只能有一条，天然防重复选课。

### 第 2 步：单行插入与自增

```bash
mysql -uroot -p lab <<'SQL'
INSERT INTO student (name, age, city) VALUES ('水冰月', 20, '东京');
SELECT LAST_INSERT_ID() AS new_id;
SQL
# 预期：new_id = 1

mysql -uroot -p lab -e "SELECT * FROM student\G"
# 预期：一条记录，created 已自动填充
```

### 第 3 步：批量插入（一条语句多行）

```bash
mysql -uroot -p lab <<'SQL'
INSERT INTO student (name, age, city) VALUES
  ('水野亚美', 21, '东京'),
  ('火野丽',   19, '京都'),
  ('木野真琴', NULL, NULL),
  ('爱野美奈子', 22, '大阪');

INSERT INTO course (title, credit) VALUES
  ('Linux 基础', 3), ('数据库原理', 4), ('网络入门', 2);

INSERT INTO enroll (student_id, course_id, score) VALUES
  (1,1,88.5),(1,2,91.0),
  (2,1,95.0),(2,3,87.0),
  (3,1,72.0),
  (4,2,NULL);
SQL

mysql -uroot -p lab -e "SELECT COUNT(*) AS students FROM student; SELECT COUNT(*) AS enrolls FROM enroll;"
# 预期：students=5，enrolls=6
```

**批量插入比逐条快一个数量级**：减少网络往返与事务开销。

### 第 4 步：插入冲突的三种处理

```bash
# ① 直接报错（默认）
mysql -uroot -p lab -e "INSERT INTO enroll VALUES (1,1,60);" 2>&1 | tail -1
# 预期：ERROR 1062 (23000): Duplicate entry '1-1' for key 'PRIMARY'

# ② 忽略
mysql -uroot -p lab -e "INSERT IGNORE INTO enroll VALUES (1,1,60); SELECT ROW_COUNT();"
# 预期：ROW_COUNT()=0

# ③ 冲突则更新
mysql -uroot -p lab -e "INSERT INTO enroll VALUES (1,1,60) ON DUPLICATE KEY UPDATE score=VALUES(score); SELECT score FROM enroll WHERE student_id=1 AND course_id=1;"
# 预期：score=60.00
```

**MySQL 8.0.20+ 推荐 `AS new` 写法**：`ON DUPLICATE KEY UPDATE score=new.score`（`VALUES()` 已标记废弃）。

## 三、动手 B：查询（SELECT 的正确姿势）

### 第 1 步：基本查询与列裁剪

```bash
mysql -uroot -p lab -e "SELECT id, name FROM student ORDER BY id;"
# 预期：5 行 id/name

mysql -uroot -p lab -e "SELECT * FROM student LIMIT 2 OFFSET 1;"
# 预期：第 2、3 行
```

**生产禁止 `SELECT *`**：多传无用列、破坏覆盖索引。

### 第 2 步：WHERE 的各种条件

```bash
mysql -uroot -p lab <<'SQL'
SELECT name FROM student WHERE age > 19;
SELECT name FROM student WHERE age IS NULL;
SELECT name FROM student WHERE city IN ('东京','京都') ORDER BY name;
SELECT name FROM student WHERE name LIKE '水%';
SELECT name FROM student WHERE age BETWEEN 20 AND 21;
SQL
# 预期：分别 3 行 / 1 行 / 3 行 / 2 行 / 2 行
```

**`LIKE '%水%'` 前导通配符无法用索引**，这是慢查询常见来源。

### 第 3 步：聚合与分组

```bash
mysql -uroot -p lab <<'SQL'
SELECT city, COUNT(*) AS cnt, AVG(age) AS avg_age
FROM student GROUP BY city ORDER BY cnt DESC;

SELECT course_id, COUNT(*) AS people, AVG(score) AS avg_score
FROM enroll WHERE score IS NOT NULL GROUP BY course_id;
SQL
# 预期：第一组 city 分组统计；第二组每课人数与平均分（NULL 被排除）
```

```bash
mysql -uroot -p lab -e "
SELECT course_id, COUNT(*) c FROM enroll GROUP BY course_id HAVING c >= 2;"
# 预期：课程 1（3 人）、课程 2（2 人）
```

**`WHERE` 过滤行，`HAVING` 过滤分组**，别混。

### 第 4 步：JOIN 把三张表连起来

```bash
mysql -uroot -p lab <<'SQL'
SELECT s.name, c.title, e.score
FROM enroll e
JOIN student s ON s.id = e.student_id
JOIN course  c ON c.id = e.course_id
ORDER BY s.name, c.title;
SQL
# 预期：6 行，含 score 为 NULL 的（INNER JOIN 仍保留，因 enroll 有行）
```

```bash
# 反查：谁一门课都没选
mysql -uroot -p lab -e "
SELECT s.name FROM student s
LEFT JOIN enroll e ON e.student_id = s.id
WHERE e.student_id IS NULL;"
# 预期：爱野美奈子（学生 5 未选课）
```

**`LEFT JOIN ... WHERE 右表 IS NULL`** 是标准"找孤儿记录"写法。

### 第 5 步：子查询与去重

```bash
mysql -uroot -p lab <<'SQL'
SELECT name FROM student
WHERE id IN (SELECT student_id FROM enroll WHERE score > 90);

SELECT DISTINCT city FROM student ORDER BY city;
SQL
# 预期：水冰月、水野亚美（>90）；城市去重 3 行（含 NULL 的显示为空）
```

## 四、动手 C：更新、删除与事务安全

### 第 1 步：UPDATE 前先 SELECT 确认范围

```bash
# ① 先用同条件 SELECT 看会命中谁
mysql -uroot -p lab -e "SELECT id,name,age FROM student WHERE city='东京';"
# 预期：2 行

# ② 再更新
mysql -uroot -p lab -e "UPDATE student SET city='东京都' WHERE city='东京'; SELECT ROW_COUNT();"
# 预期：ROW_COUNT()=2
```

**铁律：UPDATE/DELETE 前把 WHERE 拿去做一次 SELECT**，命中条数与预期一致才执行。

### 第 2 步：用 LIMIT 给误操作上保险

```bash
mysql -uroot -p lab -e "UPDATE student SET age=age+1 WHERE age IS NOT NULL LIMIT 2; SELECT id,age FROM student ORDER BY id;"
# 预期：只有两行 age 增加
```

**`LIMIT` 只适合手工修数据**，业务 SQL 不要用它做分页更新。

### 第 3 步：事务包裹多条写

```bash
mysql -uroot -p lab <<'SQL'
START TRANSACTION;
UPDATE enroll SET score = score + 1 WHERE course_id = 1;
SELECT ROW_COUNT() AS updated;
ROLLBACK;

SELECT course_id, score FROM enroll WHERE course_id=1;
SQL
# 预期：updated=3，回滚后分数与原值一致
```

```bash
mysql -uroot -p lab <<'SQL'
START TRANSACTION;
UPDATE enroll SET score = score + 1 WHERE course_id = 1;
COMMIT;
SELECT course_id, score FROM enroll WHERE course_id=1;
SQL
# 预期：分数已 +1
```

**autocommit=1 时每条语句自带事务**；多条要么显式 `START TRANSACTION`，要么整批失败。

### 第 4 步：DELETE 与"软删除"对比

```bash
mysql -uroot -p lab <<'SQL'
DELETE FROM enroll WHERE student_id = 5;
SELECT ROW_COUNT() AS deleted;
SQL
# 预期：deleted=0（该学生本来没选课）

mysql -uroot -p lab <<'SQL'
DELETE FROM enroll WHERE score IS NULL;
SELECT ROW_COUNT() AS deleted;
SQL
# 预期：deleted=1
```

| 方案 | 适用 | 代价 |
| --- | --- | --- |
| 物理 DELETE | 日志/临时数据 | 不可恢复 |
| 软删除（`deleted_at`） | 业务数据 | 查询都要带条件 |
| 归档表 | 历史数据 | 多一张表 |

### 第 5 步：清空表三种方式

| 语句 | 能否回滚 | 自增是否重置 | 速度 |
| --- | --- | --- | --- |
| `DELETE FROM t` | 能 | 否 | 慢（逐行） |
| `TRUNCATE TABLE t` | **不能** | 是 | 快 |
| `DROP TABLE t` | 不能 | — | 最快 |

```bash
mysql -uroot -p lab -e "CREATE TABLE tmp_demo(id INT PRIMARY KEY AUTO_INCREMENT, v INT); INSERT INTO tmp_demo(v) VALUES (1),(2); TRUNCATE TABLE tmp_demo; SELECT COUNT(*) FROM tmp_demo;"
# 预期：0
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Duplicate entry` | 主键/唯一键冲突 | `SHOW CREATE TABLE` |
| `Cannot add or update a child row` | 外键约束 | 先插主表 |
| `Data too long for column` | 字段长度不够 | `DESC t` |
| 中文变问号 | 字符集不是 utf8mb4 | `SHOW VARIABLES LIKE 'character_set%'` |
| 查询慢 | 无索引/前导通配符/`SELECT *` | `EXPLAIN` |
| UPDATE 影响 0 行 | WHERE 匹配不到（含 NULL 陷阱） | 用同条件 SELECT |
| 分组结果缺行 | NULL 被 GROUP BY 单独成组 | `IS NULL` 单独统计 |
| JOIN 后行数变多 | 一对多未去重 | 加 `DISTINCT` 或先聚合 |

## 六、五个坑

1. **UPDATE/DELETE 不写 WHERE**
   现象：全表被改。
   怎么避免：先 SELECT 验证、再开事务、必要时加 LIMIT。

2. **用 `= NULL` 判断空**
   现象：永远查不到。
   怎么避免：`IS NULL` / `IS NOT NULL`。

3. **`SELECT *` + 大表**
   现象：网络与内存被拖爆。
   怎么避免：只取需要的列。

4. **`LIKE '%关键字%'` 走全表**
   现象：数据一大就慢。
   怎么避免：前缀匹配 `'关键字%'`，或用全文索引。

5. **以为 autocommit=0**
   现象：以为改了没生效，其实没提交。
   怎么避免：`SELECT @@autocommit;` 确认。

## 七、本章要点与练习

**要点**

- CRUD 四条，写操作两高（UPDATE/DELETE）；
- SQL 执行顺序决定别名能否用于 WHERE；
- NULL 用 `IS NULL`，`COUNT(col)` 跳 NULL；
- 批量插入、`INSERT ... ON DUPLICATE KEY UPDATE` 是常用形态；
- 写操作前先 SELECT、必要时用事务与 LIMIT 兜底。

**练习**

1. 建本章三张表并插入 5 名学生、3 门课、6 条选课。
2. 查出每门课的平均分与选课人数，按人数降序。
3. 查出没有选任何课的学生（LEFT JOIN + IS NULL）。
4. 用事务做一次批量加分并回滚，证明数据未变。
5. 用 `EXPLAIN` 对比 `LIKE '水%'` 与 `LIKE '%水%'` 的执行计划差异。
