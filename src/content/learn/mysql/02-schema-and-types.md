---
title: 第 2 章 · 建表与数据类型：一开始就别挖坑（手把手建第一张表）
module: 入门篇
summary: 从"一张表要有哪几列"讲起，逐列做类型选择（金额、时间、字符串、主键），动手建表并验证，最后列六类最常见的设计坑。
minutes: 75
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

## 一、先弄懂：一张表就是"列定义 + 约束"

```sql
CREATE TABLE orders (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT UNSIGNED NOT NULL,
  amount      DECIMAL(12,2)   NOT NULL,
  status      TINYINT         NOT NULL DEFAULT 0,
  remark      VARCHAR(255)    NOT NULL DEFAULT '',
  created_at  DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

三部分：

1. **列类型**：存什么、占多少、范围多大；
2. **约束**：`NOT NULL`、`DEFAULT`、`PRIMARY KEY`、`UNIQUE`；
3. **索引与引擎**：`KEY`、`ENGINE=InnoDB`。

**引擎只用 InnoDB**。MyISAM 不支持事务、崩溃后可能丢数据、只有表锁，除了极老系统没有理由再用。

## 二、先弄懂：五类字段怎么选

| 类型 | 用在 | 不要用在 | 注意 |
| --- | --- | --- | --- |
| `TINYINT/SMALLINT/INT/BIGINT` | ID、状态、计数 | 金额 | 明确 `UNSIGNED`，ID 用 `BIGINT` |
| `DECIMAL(p,s)` | **金额、精确小数** | 不要用 `FLOAT/DOUBLE` | `DECIMAL(12,2)` = 10 位整数 + 2 位小数 |
| `VARCHAR(n)` | 变长文本 | 不要盲目 `VARCHAR(255)` 到底 | n 是字符数，不是字节 |
| `DATETIME` / `TIMESTAMP` | 时间 | 不要用字符串存时间 | `TIMESTAMP` 受时区影响且范围到 2038 |
| `TEXT/JSON` | 长文本、结构化扩展 | 不要用来存要精确查询的字段 | JSON 查询需函数索引 |

**金额必须 DECIMAL**：`FLOAT` 存 `0.1` 会变成 `0.10000000149`，累加必出错。

**时间选 `DATETIME`**：`TIMESTAMP` 会自动转时区，跨时区应用容易差 8 小时；范围到 2038 年也是隐患。

## 三、动手 A：建库建表

### 第 1 步：建库

```sql
CREATE DATABASE shop CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE shop;
```

### 第 2 步：建用户表

```sql
CREATE TABLE users (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name       VARCHAR(64)  NOT NULL,
  email      VARCHAR(128) NOT NULL,
  age        TINYINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

### 第 3 步：建订单表（带外键）

```sql
CREATE TABLE orders (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id    BIGINT UNSIGNED NOT NULL,
  amount     DECIMAL(12,2) NOT NULL,
  status     TINYINT NOT NULL DEFAULT 0 COMMENT '0待付 1已付 2已取消',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_user_created (user_id, created_at),
  CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

### 第 4 步：验证结构

```sql
SHOW TABLES;
DESC orders;
SHOW CREATE TABLE orders\G
SHOW INDEX FROM orders;
```

`DESC` 看列与类型，`SHOW CREATE TABLE` 看真实建表语句（含字符集与引擎），`SHOW INDEX` 看索引顺序。

## 四、动手 B：插数据验证类型行为

```sql
INSERT INTO users (name,email,age) VALUES ('小红','hong@example.com',20);
INSERT INTO orders (user_id,amount,status) VALUES (1,99.90,0);
SELECT * FROM orders;
# 预期：amount 显示 99.90，不会变成 99.899999
```

验证几个"坑"：

```sql
-- 1 超长被截断或报错（严格模式报错，非严格模式截断）
INSERT INTO users (name,email) VALUES (REPEAT('a',100),'x@example.com');
# 预期：ERROR 1406 Data too long for column 'name'

-- 2 金额精度
SELECT CAST(0.1 AS DOUBLE)+CAST(0.2 AS DOUBLE) = 0.3;  -- 0
SELECT 0.1+0.2;                                        -- DECIMAL 场景下为 0.3

-- 3 NULL 与默认值
INSERT INTO users (name,email) VALUES ('小刚','gang@example.com');
SELECT id,name,age FROM users WHERE name='小刚';
# 预期：age 为 NULL
```

## 五、动手 C：改表（生产上要谨慎）

```sql
ALTER TABLE users ADD COLUMN phone VARCHAR(20) NULL AFTER email;
ALTER TABLE users MODIFY COLUMN name VARCHAR(128) NOT NULL;
-- 加索引
ALTER TABLE orders ADD KEY idx_status_created (status, created_at);
```

**红线**：大表 `ALTER` 可能锁表数分钟到数小时。生产用 `pt-online-schema-change` 或 `gh-ost`，或低峰操作并提前评估。

## 六、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 金额累加出现 `0.30000000004` | 用了 FLOAT/DOUBLE | 改 `DECIMAL` |
| 中文/emoji 报 `Incorrect string value` | 库表不是 utf8mb4 | 改字符集（`utf8mb4`） |
| 时间差 8 小时 | `TIMESTAMP` + 时区 | 改 `DATETIME` 并统一应用时区 |
| 邮箱重复插入成功 | 没加唯一索引 | `UNIQUE KEY` |
| `Data too long` | VARCHAR 长度不够 | 评估真实长度后调整 |
| 时间范围到 2038 溢出 | `TIMESTAMP` | 改 `DATETIME` |

## 七、常见坑（六个）

1. **金额用 FLOAT/DOUBLE**
   现象：对账差几分钱。
   怎么避免：一律 `DECIMAL`。

2. **主键用 `INT`**
   现象：几年后自增溢出。
   怎么避免：`BIGINT UNSIGNED`。

3. **`VARCHAR(255)` 到底**
   现象：索引变长、内存浪费。
   怎么避免：按真实长度给（邮箱 128、手机号 20）。

4. **用字符串存时间**
   现象：排序、范围查询、时区全出问题。
   怎么避免：`DATETIME`。

5. **过度使用外键**
   现象：高并发写入被锁放大。
   怎么避免：核心一致性用外键，高并发互联网表可用应用层保证。

6. **状态用字符串**
   现象：占空间、比较慢。
   怎么避免：`TINYINT` + `COMMENT` 写清含义。

## 八、本章要点与练习

**要点**

- 建表三件套：列类型、约束、索引与引擎。
- 引擎只用 InnoDB；字符集只用 utf8mb4。
- 金额 `DECIMAL`、时间 `DATETIME`、主键 `BIGINT UNSIGNED`。
- 唯一性用唯一索引保证，别靠应用判断。
- 大表 `ALTER` 必须评估锁表时间。

**练习**

1. 建 `shop` 库与 `users`/`orders` 两张表，用 `SHOW CREATE TABLE` 记录完整语句。
2. 故意把金额列改成 `FLOAT`，插入 0.1 与 0.2 后求和，观察误差。
3. 造一次 `Data too long` 与一次 utf8mb4 缺字报错，写出修复 SQL。
4. 给 `orders` 加 `(status, created_at)` 复合索引，用 `EXPLAIN` 看是否命中。
