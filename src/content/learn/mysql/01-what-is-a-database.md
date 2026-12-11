---
title: 第 1 章 · 数据库是什么，怎么第一次连上它（手把手）
module: 入门篇
summary: 先分清服务端、客户端、SQL 三件事，再一步一步装 MySQL 8、改初始密码、建库建用户、用三种客户端连上去，最后按监听与认证两条线排查连不上。
minutes: 70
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

## 一、先弄懂：数据库不是"一个软件"，是三层

| 层 | 是什么 | 例子 |
| --- | --- | --- |
| 服务端（server） | 常驻进程，管数据文件与连接 | `mysqld`，监听 3306 |
| 存储 | 数据落在磁盘上 | `/var/lib/mysql` |
| 客户端（client） | 发命令的工具/程序 | `mysql` 命令行、应用里的驱动 |

**SQL 是语言，不是软件**。你写的 `SELECT` 通过客户端发给服务端，服务端执行后返回结果。所以"连不上数据库"和"SQL 写错"是两类完全不同的故障。

**连接串**（应用里最常见）拆开看：

```
mysql://app:pass@10.0.0.10:3306/shop?charset=utf8mb4
        │    │     │          │    │
      用户  密码  主机        端口  库名
```

四个参数任一错都连不上，且报错文案不同 —— 这是排障的抓手。

## 二、动手 A：装 MySQL 8（两种系统都写）

### Rocky / RHEL 9

```bash
sudo dnf install -y mysql-server
sudo systemctl enable --now mysqld
systemctl is-active mysqld
# 预期：active
sudo mysql -uroot -e "SELECT VERSION();"
# 预期：8.0.x
```

### Ubuntu 22.04/24.04

```bash
sudo apt update
sudo apt install -y mysql-server
sudo systemctl enable --now mysql
systemctl is-active mysql
# 预期：active
sudo mysql -e "SELECT VERSION();"
# 预期：8.0.x
```

**Ubuntu 的 root 默认走 `auth_socket`**（用系统 root 身份直接登，不要密码），所以 `sudo mysql` 能进、`mysql -uroot -p` 反而失败。这是新手第一个困惑点。

## 三、动手 B：初始化安全设置

### 第 1 步：设 root 密码并清理匿名用户

```bash
sudo mysql_secure_installation
# 依次回答：
# VALIDATE PASSWORD COMPONENT?  N（实验环境）
# Change the root password?     Y，输入强密码
# Remove anonymous users?       Y
# Disallow root login remotely? Y
# Remove test database?         Y
# Reload privilege tables?      Y
```

### 第 2 步：验证登录方式

```bash
mysql -uroot -p -e "SELECT user,host,plugin FROM mysql.user;"
# 预期：root@localhost 的 plugin 是 caching_sha2_password
```

`root@localhost` 只允许本机登录，远程必须建独立账号 —— 这是正确的默认姿态。

## 四、动手 C：建库、建用户、授权（生产写法）

```sql
CREATE DATABASE shop
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

CREATE USER 'app'@'10.0.0.%' IDENTIFIED BY 'Str0ng!Passw0rd';
GRANT SELECT, INSERT, UPDATE, DELETE ON shop.* TO 'app'@'10.0.0.%';
FLUSH PRIVILEGES;
```

```bash
mysql -uroot -p -e "SHOW DATABASES; SELECT user,host FROM mysql.user;"
# 预期：有 shop 库；app@10.0.0.%
```

三条原则：

1. **字符集一律 utf8mb4**，不要用 `utf8`（MySQL 的 `utf8` 只有 3 字节，存不了 emoji）；
2. **账号带来源网段**，不要 `'app'@'%'`；
3. **只授必要的库和权限**，不要 `ALL ON *.*`。

## 五、动手 D：三种客户端连一次

### 1 本机命令行

```bash
mysql -uapp -p -h 127.0.0.1 -P 3306 shop -e "SELECT DATABASE(), USER();"
# 预期：shop  app@localhost（或 app@127.0.0.1）
```

### 2 远程命令行

```bash
mysql -uapp -p -h 10.0.0.10 -P 3306 shop -e "SELECT 1;"
# 预期：1
```

远程失败先看服务端是否只监听本地：

```bash
sudo ss -ltnp | grep 3306
# 预期：0.0.0.0:3306 或 *:3306；若是 127.0.0.1:3306 则外部连不上
grep -E '^(bind-address|mysqlx-bind-address)' /etc/mysql/mysql.conf.d/mysqld.cnf 2>/dev/null \
  || grep -E '^bind-address' /etc/my.cnf.d/mysql-server.cnf
```

### 3 图形客户端 / 应用驱动

连接信息就四项：主机、端口、用户、库名；SSL 在测试环境可先 `--ssl-mode=DISABLED`，生产必须开。

## 六、判据表：连不上怎么查

| 报错 | 含义 | 处理 |
| --- | --- | --- |
| `Can't connect ... (111)` | 端口没人监听/被防火墙拦 | `ss -ltnp`、`firewall-cmd --list-all` |
| `Access denied for user` | 账号密码或来源主机不匹配 | 查 `mysql.user` 的 host 字段 |
| `Unknown database` | 库名错或没建 | `SHOW DATABASES` |
| `Host ... is not allowed` | 账号 host 限制 | 建对应网段账号 |
| `Authentication plugin ... cannot be loaded` | 客户端太老不认 `caching_sha2_password` | 升级客户端或改插件 |
| `Too many connections` | 连接池过大/未释放 | 查 `max_connections` 与应用池配置 |

## 七、五个坑

1. **用 root 跑应用**
   现象：一处注入即全库沦陷。
   怎么避免：每应用独立账号，最小权限。

2. **`bind-address=127.0.0.1` 却指望远程连**
   现象：本机通、远程 111。
   怎么避免：改监听地址并只对可信网段开放。

3. **用 `utf8` 建库**
   现象：emoji 报 `Incorrect string value`。
   怎么避免：`utf8mb4` + `utf8mb4_0900_ai_ci`。

4. **改完密码忘了 `FLUSH PRIVILEGES`**
   现象：授权不生效。
   怎么避免：`GRANT/CREATE USER` 后执行一次。

5. **生产直接 `mysql_secure_installation` 全 Y**
   现象：远程运维账号被一刀切禁掉。
   怎么避免：先确认有哪些账号依赖远程登录。

## 八、本章要点与练习

**要点**

- 数据库 = 服务端 + 存储 + 客户端；SQL 只是语言。
- 连接串四要素：主机、端口、用户、库名。
- Ubuntu 的 root 走 `auth_socket`，`sudo mysql` 才能进。
- 建库统一 utf8mb4；账号带网段、最小权限。
- 连不上先分两类：监听/防火墙，还是认证/授权。

**练习**

1. 装好 MySQL 8，建 `shop` 库与 `app` 账号，用三种客户端各连一次并截图记录。
2. 故意把 `bind-address` 改成 127.0.0.1，验证远程 111 报错，再改回。
3. 建一个只有 `SELECT` 权限的只读账号，验证它 `INSERT` 会被拒。
4. 用 `SELECT user,host,plugin FROM mysql.user` 画出你环境的账号-来源矩阵。
