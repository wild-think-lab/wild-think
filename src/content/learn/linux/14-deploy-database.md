---
title: 第 14 章 · 部署数据库：MySQL 8 装、初始化、建库授权与备份（手把手）
module: 熟练篇
summary: 一步一步装 MySQL 8 并初始化、建库建账号、定字符集、放行端口，最后完整走一遍备份与恢复；附 PostgreSQL 对照。
minutes: 80
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂：数据库装完不等于能用

**一句话**：装数据库 = 装一个"记账的仓库"，然后你要做四件事——把门锁好（改密码、删匿名账号）、划出你的货架（建库）、给指定的人钥匙（建账号授权）、定期抄一份账本（备份）。

小白最容易漏的是后两件：装完能用 root 连上就以为结束了，结果应用连不上（没建账号）、中文变问号（字符集不对）、误删数据没备份（没做过恢复演练）。

**几个必须先分清的概念**：

| 概念 | 说明 | 小白常见误解 |
| --- | --- | --- |
| 实例（instance） | 一个 mysqld 进程 + 一份数据目录 | 以为"一个库一个服务"，其实一个实例里可以有很多库 |
| 库（database） | 表的集合，权限按库授予 | 以为库=实例 |
| 账号（user） | `用户名@来源主机`，两者一起才唯一 | 只写用户名，忘了 `@localhost` 和 `@127.0.0.1` 是两个不同账号 |
| 字符集 | 决定中文能不能正确存 | 只在建库时设，忘了表与连接层 |
| 端口 | MySQL 默认 3306 | 以为服务起了就对外开放了，其实还受 `bind-address` 与防火墙两层限制 |

**默认的目录与文件**（Rocky/CentOS 系）：

- 配置文件：`/etc/my.cnf`，以及 `/etc/my.cnf.d/*.cnf`
- 数据目录：`/var/lib/mysql`
- 日志：`/var/log/mysql/mysqld.log`（部分版本是 `/var/log/mysqld.log`）
- 服务名：`mysqld`（Ubuntu 是 `mysql`）

## 二、动手：从装到能备份恢复

> 环境：Rocky Linux 9 / CentOS Stream 9，root 或 sudo。Ubuntu 22.04 用 `apt`，差异单独标注。

### 第 1 步：确认系统与源

```bash
cat /etc/os-release | head -3
# 预期：Rocky Linux 9.x
dnf repolist | head
# 预期：appstream 仓库存在（MySQL 8 从 appstream 装）
```

### 第 2 步：安装 MySQL 8

```bash
dnf install -y mysql-server
# Ubuntu：apt update && apt install -y mysql-server
# 预期：Complete!
mysqld --version
# 预期：/usr/sbin/mysqld  Ver 8.0.x for Linux on x86_64
```

### 第 3 步：启动服务并设置开机自启

```bash
systemctl enable --now mysqld
# Ubuntu：systemctl enable --now mysql
systemctl status mysqld --no-pager
# 预期：Active: active (running)
# 出错怎么办：Job for mysqld.service failed → journalctl -xeu mysqld -n 50，
#              常见原因是数据目录权限不对（chown -R mysql:mysql /var/lib/mysql）或磁盘满
```

### 第 4 步：初始化安全项（改密码、删匿名账号）

```bash
mysql_secure_installation
# 会依次问你：
#   Enter password for user root:      → 新装通常直接回车
#   Change the root password? [Y/n]    → Y，设一个强密码并记下来
#   Remove anonymous users? [Y/n]      → Y（匿名账号是历史遗留风险）
#   Disallow root login remotely? [Y/n]→ Y（root 只允许本机）
#   Remove test database? [Y/n]        → Y
#   Reload privilege tables now? [Y/n] → Y
```

验证能登进去：

```bash
mysql -u root -p -e "SELECT VERSION(), @@port;"
# 预期：8.0.x 和 3306
```

### 第 5 步：确认字符集（中文乱码的根源）

```bash
mysql -u root -p -e "SHOW VARIABLES LIKE 'character_set_%'; SHOW VARIABLES LIKE 'collation_%';"
# 预期：character_set_server = utf8mb4，collation_server = utf8mb4_0900_ai_ci
```

如果不是 utf8mb4（老镜像可能还是 latin1），改配置再重启：

```bash
cat > /etc/my.cnf.d/charset.cnf <<'EOF'
[mysqld]
character-set-server = utf8mb4
collation-server     = utf8mb4_0900_ai_ci
[client]
default-character-set = utf8mb4
EOF
systemctl restart mysqld
mysql -u root -p -e "SHOW VARIABLES LIKE 'character_set_server';"
# 预期：utf8mb4
```

### 第 6 步：建库、建账号、授权（应用连不上的第一原因）

**关键认知**：MySQL 的账号是 `用户名@来源地址`。应用从本机连用 `@127.0.0.1`，从另一台机器连就得建 `@'10.0.0.%'` 这类。写错来源，密码再对也是 1045。

```bash
mysql -u root -p <<'SQL'
CREATE DATABASE app DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER 'app'@'127.0.0.1' IDENTIFIED BY 'ChangeMe_2026';
GRANT ALL PRIVILEGES ON app.* TO 'app'@'127.0.0.1';
FLUSH PRIVILEGES;
SHOW GRANTS FOR 'app'@'127.0.0.1';
SQL
# 预期：最后一条输出 GRANT ALL PRIVILEGES ON `app`.* TO `app`@`127.0.0.1`
```

如果应用在**另一台机器**上，要额外建远程账号并限制网段：

```bash
mysql -u root -p -e "CREATE USER 'app'@'10.0.0.%' IDENTIFIED BY 'ChangeMe_2026'; GRANT ALL PRIVILEGES ON app.* TO 'app'@'10.0.0.%';"
```

用新账号自测（这一步能提前发现 90% 的连接问题）：

```bash
mysql -h 127.0.0.1 -P 3306 -u app -p -e "SHOW TABLES FROM app;"
# 预期：空表列表（Empty set），说明账号与库都对
# 报 1045 → 密码或来源主机不对；报 1044 → 没授权到这个库
```

### 第 7 步：决定要不要对外开放 3306

默认 `bind-address` 决定监听地址，防火墙决定能不能进来——**两层都要看**。

```bash
ss -ltnp | grep 3306
# 预期：127.0.0.1:3306（只监听本机，最安全）或 *:3306（对所有网卡开放）
mysql -u root -p -e "SHOW VARIABLES LIKE 'bind_address';"
```

建议：应用和数据库同机 → 保持 `127.0.0.1`，防火墙不用动。必须远程 → 只放行应用服务器 IP：

```bash
firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="10.0.0.11/32" port port="3306" protocol="tcp" accept'
firewall-cmd --reload
firewall-cmd --list-rich-rules
```

**不要**图省事 `--add-port=3306/tcp` 对全网开放——这是被扫描撞库的头号入口。

### 第 8 步：备份（没做过恢复的备份等于没有备份）

```bash
mkdir -p /backup
mysqldump -u root -p --single-transaction --routines --triggers --events app > /backup/app-$(date +%F).sql
# 预期：文件有内容；ls -lh /backup 能看到几 KB 以上的 .sql
# --single-transaction：InnoDB 不锁表导出；--routines/--triggers/--events：把存储过程、触发器、事件一起带走
```

### 第 9 步：真的恢复一遍（这步不能跳）

```bash
mysql -u root -p -e "CREATE DATABASE app_restore DEFAULT CHARACTER SET utf8mb4;"
mysql -u root -p app_restore < /backup/app-$(date +%F).sql
mysql -u root -p -e "SHOW TABLES FROM app_restore;"
# 预期：和 app 库一致的表清单
```

只有亲手恢复成功过一次，你才知道备份里到底有没有数据、字符集会不会坏、恢复要多久。

### 第 10 步（对照）：PostgreSQL 的差异

```bash
dnf install -y postgresql-server
postgresql-setup --initdb
systemctl enable --now postgresql
sudo -u postgres psql -c "ALTER USER postgres PASSWORD 'ChangeMe_2026';"
sudo -u postgres psql -c "CREATE DATABASE app ENCODING 'UTF8';"
sudo -u postgres psql -c "CREATE USER app WITH PASSWORD 'ChangeMe_2026';"
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE app TO app;"
# 远程访问要改 /var/lib/pgsql/data/postgresql.conf 的 listen_addresses
# 以及 pg_hba.conf 增加一行：host all all 10.0.0.0/24 scram-sha-256
```

PG 与 MySQL 的差别：初始化要单独跑 `postgresql-setup`、认证靠 `pg_hba.conf`（不在 SQL 里）、默认只监听 localhost。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `ERROR 1045 Access denied` | 密码错，或账号的 `@来源` 不匹配 | `SELECT user,host FROM mysql.user;` 对照报错里的 `'app'@'x.x.x.x'` |
| `ERROR 2003 Can't connect` | 服务没起、端口没监听、防火墙拦 | `systemctl status mysqld`、`ss -ltnp \| grep 3306`、`firewall-cmd --list-all` |
| `ERROR 1130 Host not allowed` | 建了账号但没授权该来源网段 | 补 `'app'@'10.0.0.%'` 并授权 |
| 能连但 `1044 Access denied for database` | 账号存在但没授权到这个库 | `SHOW GRANTS FOR ...`，补 `GRANT ... ON app.*` |
| 中文变 `???` 或乱码 | 库/表/连接任一层不是 utf8mb4 | `SHOW CREATE TABLE`、`SHOW VARIABLES LIKE 'character_set%'` |
| 启动失败，日志提 `Permission denied` | 数据目录属主不对（被 root 动过） | `ls -ld /var/lib/mysql`，`chown -R mysql:mysql` |
| 备份文件只有几 KB | 导出时没选库、或库其实是空的 | `mysqldump ... app \| head` 看是否有 CREATE TABLE |
| 磁盘写满导致写不进去 | binlog 或数据增长过快 | `df -h`、`du -sh /var/lib/mysql` |

## 四、五个坑

1. **只建了 `app@localhost`，应用却连 `127.0.0.1`**
   现象：命令行能进，应用 1045。
   原因：`localhost` 走 socket，`127.0.0.1` 走 TCP，是两个账号。
   怎么避免：按应用实际连接方式建账号，建完用 `-h 127.0.0.1` 自测。

2. **给业务账号 `GRANT ALL ON *.*`**
   现象：一个应用被攻破，全实例遭殃。
   原因：图省事给了全局权限。
   怎么避免：只授到具体库，读写与 DDL 按需拆开。

3. **字符集只在建库时设**
   现象：库是 utf8mb4，某张表还是 latin1，字段存中文报错。
   原因：建表时显式指定了别的字符集，或从旧库导入。
   怎么避免：建库时定默认，建表不写字符集；迁移后 `SHOW CREATE TABLE` 抽查。

4. **备份了但从没恢复过**
   现象：真出事发现备份是空的、或恢复后字符集全乱。
   原因：只验证"文件存在"，没验证"能恢复"。
   怎么避免：每月做一次恢复到临时库并抽查行数。

5. **为图方便把 3306 对 0.0.0.0 全网开放**
   现象：日志里大量陌生 IP 撞库，CPU 被拖高。
   原因：安全组/防火墙直接放行端口。
   怎么避免：同机走 127.0.0.1；跨机只放行应用 IP，并上 fail2ban 之类封禁。

## 五、本章要点与练习

**要点**

- 装完要做四件事：改密码删匿名、定字符集、建库建账号、做一次真实恢复。
- 账号是 `用户名@来源`，`localhost` 与 `127.0.0.1` 是两个账号。
- 对外访问受 `bind-address` 与防火墙两层控制，能不开就不开。
- `mysqldump --single-transaction` 是 InnoDB 在线备份的基本盘。
- 报错先看错误码：1045 认证、1044 授权、2003 连不上、1130 来源不允许。

**练习**

1. 建一个 `demo` 库和 `demo@127.0.0.1` 账号，用 `-h 127.0.0.1` 登录并建一张带中文的表，插入中文验证不乱码。
2. 用 `mysqldump` 备份 `demo`，恢复到 `demo_restore`，对比两边 `SELECT COUNT(*)`。
3. 故意把账号写成 `demo@localhost`，用 `-h 127.0.0.1` 登录，观察 1045 报错并把原因写下来。
