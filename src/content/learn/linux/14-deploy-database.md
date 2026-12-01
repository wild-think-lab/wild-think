---
title: 第 14 章 · 部署数据库服务：装、初始化与加固
module: 熟练篇
summary: 装好并初始化数据库，建库授权、定字符集、走通备份恢复，完成加固并分清两类连接报错。
minutes: 50
---

## 一、先弄懂它是什么

把数据库想成公司档案室：文件按表格归档上架，每次借阅都要登记账号与权限，定期复印存档；管理员不会把档案室钥匙交给所有人，更不会把钥匙挂在门外。

一句话定义：关系型数据库是按表结构存数据、用 SQL 查询、用事务保证一致性的后台服务。边界：本章覆盖单机装库、初始化、账号授权、加固与备份恢复，不涉及主从复制、高可用集群与慢查询调优。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 服务守护进程 | 由 systemctl 管理的后台进程，enable 设开机自启，now 立即启动 |
| 初始化 | 首次启动前生成数据目录、系统表与临时 root 密码的过程 |
| bind-address | 服务监听的网卡地址；127.0.0.1 只允许本机，放开到通配地址则监听所有网卡 |
| Unix socket | 本机进程间通信用的文件路径，不走 TCP 端口，本机连接默认走它 |
| GRANT 授权 | 给指定用户在指定库表上授予 SELECT/INSERT 等权限的 SQL 语句 |
| utf8mb4 | MySQL 字符集，能完整存下包括 emoji 在内的所有 Unicode 字符 |
| mysqldump | 把库结构与数据导出成 SQL 文本文件的逻辑备份工具 |
| 匿名用户 | 安装后默认存在、无需密码即可连接的空账号，必须删除 |

## 二、动手：把数据库从装到能连、能备份

**Step 1｜安装服务并开机自启**

为什么：先装服务包，`enable --now` 让它开机自启并立即起来；装完确认 3306 在监听，而不是只看到包安装成功。

```bash
# Debian/Ubuntu（MariaDB）
sudo apt-get update
sudo apt-get install -y mariadb-server

# RHEL/CentOS（MySQL 社区版需先配官方源，示例用系统包）
sudo dnf install -y mysql-server

sudo systemctl enable --now mysqld
# 若装的是 mariadb，服务名为 mariadb：sudo systemctl enable --now mariadb
# 预期：active (running)；下面能看到 3306 端口在监听
systemctl status mysqld
ss -lntp | grep 3306
```

偏差排查：服务起不来先看 `journalctl -u mysqld -n 50`；3306 被占用先 `ss -lntp | grep 3306` 找出占用进程；系统源版本偏旧时，生产环境按官方源装明确版本。

**Step 2｜初始化并跑加固向导**

为什么：全新实例带着临时 root 密码、匿名用户、test 库等默认项；安全初始化向导逐项收紧，这是上线前必须走的一步。

```bash
# 若用 mysqld --initialize 初始化，临时密码写在日志里
sudo grep 'temporary password' /var/log/mysqld.log
# 预期：输出一行形如 root@localhost: 临时密码；没有输出说明实例已被初始化过
```

```bash
sudo mysql_secure_installation
# 预期：向导依次提示设置 root 密码、删除匿名用户、禁止 root 远程登录、删除 test 库、刷新权限，全部按提示确认
```

加固要点：root 只允许本机登录，删除匿名用户，业务一律用独立的最小权限账号；不要为了图省事保留默认空账号。

**Step 3｜看懂监听方式：bind-address 与 socket 的区别**

为什么：本机连接默认走 Unix socket 文件，不走 TCP；跨机连接才走 `bind-address` 监听的 TCP 端口。两者配错，会出现"本机能连、远程不能连"或反过来的现象。

```conf
# /etc/my.cnf.d/mysql-server.cnf 或 /etc/mysql/mariadb.conf.d/50-server.cnf
[mysqld]
bind-address = 127.0.0.1
# 只允许本机时保持 127.0.0.1；需要被应用服务器连接时，再改为可达应用网段的地址
socket = /var/lib/mysql/mysql.sock
```

```bash
mysql -u root -p
# 预期：本机通过 socket 进入；跨机测试形如 mysql -h 198.51.100.10 -u app -p
```

偏差排查：报错 `Can't connect` 属于网络或服务问题（端口没听、防火墙拦、socket 路径错）；报错 `Access denied` 属于认证问题（密码错、账号来源主机不符、权限未刷新）。这两类不能混在一起排查。

**Step 4｜建库、建用户、授权，按最小权限给业务账号**

为什么：业务账号只给业务库的必要权限，不用 root 跑应用；语句顺序固定为建库 → 建用户 → 授权 → 刷新权限。

```sql
CREATE DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;
CREATE USER 'app'@'192.0.2.%' IDENTIFIED BY '<强密码>';
GRANT SELECT, INSERT, UPDATE, DELETE ON app.* TO 'app'@'192.0.2.%';
FLUSH PRIVILEGES;
-- 预期：三条语句无报错；下面语句能看到授权清单
SHOW GRANTS FOR 'app'@'192.0.2.%';
```

```bash
mysql -u app -p -e 'USE app; SELECT 1;'
# 预期：返回 1，说明账号能连且对 app 库有权限
```

偏差排查：建库字符集不是 utf8mb4，存中文或 emoji 会乱码；授权范围给成 `*.*` 或 ALL 属于过度授权，必须收回。

**Step 5｜备份与恢复走完整一条链路**

为什么：装完库就配备份，而且备份必须演练过恢复才算数；只做备份不验证恢复，等于没有备份。

```bash
# 备份：--single-transaction 避免长时间锁表，-B 连带建库语句
sudo mysqldump --single-transaction -B app | gzip > /backup/app-$(date +%F).sql.gz
# 预期：/backup 下生成带日期的压缩文件，大小非 0
ls -lh /backup/
```

```bash
# 恢复：先解压再导入到目标实例
gunzip -c /backup/app-$(date +%F).sql.gz | mysql -u root -p
# 预期：导入无报错；进库查表名与行数，与备份前核对
```

偏差排查：备份文件为空，多为备份账号缺读权限或库名写错；恢复后中文乱码，多为连接字符集没设成 utf8mb4；恢复后表不存在，先核对导入的目标实例与库名是否一致。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的原因，右边是先查的命令或检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Can't connect to MySQL server` | 服务没起、3306 未监听或被防火墙拦 | `systemctl status mysqld`、`ss -lntp \| grep 3306`、查防火墙规则 |
| `Access denied for user` | 密码错、账号授权的来源主机不符或权限未刷新 | 核对 `CREATE USER` 的主机段，执行 `FLUSH PRIVILEGES`，用本机账号试连 |
| 远程连不上，本机 socket 能进 | bind-address 仍是 127.0.0.1，或防火墙没放 3306 | 查配置 `bind-address` 与监听地址，核对防火墙 3306 规则 |
| 存中文出现问号或乱码 | 建库/表字符集不是 utf8mb4 | `SHOW CREATE DATABASE app;` 核对字符集，新库按 utf8mb4 重建 |
| 备份文件大小为 0 | 备份账号缺读权限或库名写错 | 用有读权限的账号重跑，核对 `app` 库名与备份路径 |
| 恢复后表不存在 | 导入时连错实例或库名不一致 | 核对目标实例与库名，`gunzip -c` 先看 SQL 内的 `CREATE DATABASE` |
| root 能远程登录成功 | 初始化时没禁 root 远程，账号授权过宽 | 重跑 `mysql_secure_installation` 收紧，业务一律用专用最小权限账号 |
| 数据目录在系统盘且磁盘告急 | 数据盘未独立规划，binlog 与数据挤占系统盘 | 核对 `datadir` 挂载点与剩余空间，规划独立数据盘 |

## 四、五个坑

1. **把 Access denied 和 Can't connect 当成同一类问题**：前者是认证层拒绝，密码、主机段、权限不对；后者是网络或服务层不通，进程没起、端口没听、防火墙拦。混在一起排查会一直在错的方向上打转。后果是真正的连接问题被当成密码问题反复改密码，服务始终连不上。先按报错文字归类，再分别查认证与网络。
2. **应用配置直接用 root 账号连库**：root 拥有全库权限，应用一旦被注入或配置泄露，攻击者拿到的是整库控制权。后果是单表越权、删库改库都不受限制。必须为每个业务建独立账号，只授予对应库的 SELECT/INSERT/UPDATE/DELETE，不给 ALL、不给 `*.*`。
3. **建库时用默认字符集，事后才发现中文乱码**：默认字符集可能是 latin1，建表后再改字符集，历史数据已经按旧编码存下，转换容易丢字节。后果是中文与 emoji 在页面上变成问号或乱码。建库第一条语句就要写 `CHARACTER SET utf8mb4`，从源头定死。
4. **只做备份，从不演练恢复**：备份脚本跑通不等于能恢复；导出中断、文件损坏、账号权限不足、恢复版本不匹配，这些问题只有真恢复一次才暴露。后果是故障发生时才发现备份用不了，数据已经丢失。备份落地后定期在测试实例上跑一遍恢复，核对表与行数。
5. **改了 bind-address 却不放行防火墙，或反过来把库裸挂公网**：把监听地址放开到所有网卡却只想着"能连上就行"，3306 直接暴露在公网，是数据库被扫库的最常见入口。后果是弱密码账号被爆破，数据被拖走或勒索。对外只允许应用网段来源，防火墙按网段放行，公网侧不暴露 3306。

## 五、检查清单

```text
[ ] 能用 apt 或 dnf 装上 MySQL/MariaDB，enable --now 后 3306 在监听，服务状态 active
[ ] 跑过 mysql_secure_installation：root 密码已设、匿名用户已删、root 禁远程、test 库已清
[ ] 说清 bind-address 管 TCP 监听、socket 管本机连接，两类连接方式各自的入口
[ ] 建库用 utf8mb4 字符集，业务账号按库表最小权限 GRANT，执行过 FLUSH PRIVILEGES
[ ] 能区分 Access denied（认证问题）与 Can't connect（网络/服务问题）的排查方向
[ ] mysqldump 备份链路可跑通，压缩文件非 0，并在测试实例演练过一次恢复
[ ] 数据库不裸挂公网，3306 只对应用网段放行，业务不使用 root 直连
[ ] 核对过数据目录位置与磁盘剩余空间，关键库表名、行数与备份前一致
```
