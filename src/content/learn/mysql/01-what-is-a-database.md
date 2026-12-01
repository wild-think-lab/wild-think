---
title: 第 1 章 · 数据库是什么，怎么连上它
module: 入门篇
summary: 分清数据库服务与 SQL 的关系，读懂连接串参数，连不上时按监听、认证插件排查。
minutes: 30
---

## 一、先弄懂它是什么

想象一间仓库：你自己记账（txt、csv）就是把本子塞在抽屉里，多个人同时翻、受潮损坏、找一笔旧账都得一页页翻。数据库像雇了一个常驻仓库管理员：他守着货架长期不离开，你递给他一张写着要求的纸条（SQL），他负责取货、记账、防止两个人同时改坏、断电后把账补回来。

一句话定义：数据库服务（mysqld）是一个长期在后台运行的程序，真正持有数据、监听端口等待连接；你在终端或图形工具里敲的 SQL 只是交给它的命令文本，本身不存任何数据。它不替你定业务规则，也不替你把数据拆成合理的表结构。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 数据库服务 | 后台常驻的 mysqld 进程，真正持有数据、监听端口等待连接 |
| SQL | 写给数据库的命令语言，建库、查表、改数据都用它表达 |
| 客户端 | 你用来敲 SQL 的工具，命令行 `mysql` 就是最常见的一个 |
| 连接串 | 描述“连到哪台、用谁的身份、进哪个库”的一串参数 |
| host | 服务所在的机器地址，本机练习用 `127.0.0.1` |
| port | 服务监听的端口，MySQL 默认 `3306` |
| user / 密码 | 登录账号与口令，服务按账号授权能做什么 |
| db | 连上后默认进入的数据库名，不写就只登录不进库 |
| charset | 会话字符集，练习统一用 `utf8mb4`，否则中文可能乱码 |
| socket | 本机进程间通信的本地文件，不走网络；连本机时可走它 |
| 认证插件 | 服务端校验密码的方式，插件与客户端版本不匹配也会被拒 |

正文再补一句：**监听地址**指服务把端口绑在哪张网卡上，只绑 `127.0.0.1` 时，别的机器就连不进来。

## 二、动手：连上本机数据库，再读懂一次连不上

**Step 1｜确认服务是否在跑**

先分清“服务没起来”和“命令没连上”是两件事，避免后面把报错归错地方。

```bash
systemctl status mysqld
# 预期：状态为 active (running)；Ubuntu 上服务名是 mysql
```

若显示 inactive 或 failed，先 `sudo systemctl start mysqld`；看到 `Unit not found`，说明服务根本没装在这台机器上。

**Step 2｜用完整连接参数连上**

把 host、port、user 都显式写出来，不用默认值，方便看清每个参数的位置。

```bash
mysql -h 127.0.0.1 -P 3306 -u root -p
# 预期：提示 Enter password，输完出现 mysql> 提示符
```

注意 `-P` 是大写代表端口，小写 `-p` 后面紧跟密码（这里故意不写在命令行里，避免密码留在历史记录）。若报 `Can't connect to local MySQL server through socket`，多半是服务没起或 socket 路径不对；报 `Access denied` 才是账号密码或认证插件的问题。

**Step 3｜连上后查看本机有哪些库**

`SHOW DATABASES` 列出服务当前所有库，用来确认自己真的连到了目标实例。

```sql
SHOW DATABASES;
-- 预期：看到 information_schema、mysql 等系统库，列表至少 3 行
SELECT VERSION();
-- 预期：返回一行版本号，如 8.0.x
```

若连上的库和预期不符，检查连接串里的 host 是否指到了另一台实例；只登录不进库时，用 `USE shop;` 切换。

**Step 4｜故意写错参数，对照三类报错**

连着做两次“连不上”，把报错和原因对上号，以后见到同类红字就能直接分流。

```bash
mysql -h 127.0.0.1 -P 3307 -u root -p
# 预期：Can't connect，端口没监听，先查服务端口与监听地址
mysql -h 192.0.2.10 -u root -p
# 预期：连不上，只监听 127.0.0.1 时外部地址不可达
```

端口对不上先看 `ss -tlnp | grep 3306`；地址不可达再看配置里的 `bind-address`；账号被拒则核对 `mysql.user` 里该账号的 host 范围与认证插件。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Can't connect to local MySQL server through socket` | 服务没启动，或 socket 文件路径与客户端默认路径不一致 | `systemctl status mysqld`，再看 `ls -l /var/lib/mysql/mysql.sock` |
| `Access denied for user 'root'@'localhost'` | 密码错、账号不存在，或该 host 没授权 | `SELECT user,host,plugin FROM mysql.user;` 核对账号与插件 |
| 本机 `127.0.0.1` 能连，另一台机器连不上 | 服务只监听 `127.0.0.1`，外部网卡没绑 | `ss -tlnp \| grep 3306`，再查配置 `bind-address` |
| 监听了外网地址仍连不上 | 防火墙或安全组没放行 3306 | `firewall-cmd --list-ports`，确认端口是否放行 |
| 连上后中文变成问号或乱码 | 会话 charset 不是 utf8mb4 | `SHOW VARIABLES LIKE 'character_set%';`，连接串补 `charset=utf8mb4` |
| 客户端提示认证插件不支持 | 服务端插件与老版本客户端不匹配 | `SELECT user,host,plugin FROM mysql.user;` 看 plugin 列 |

## 四、五个坑

1. **把 SQL 当成数据库本身**：以为在客户端敲的命令会把数据存下来，其实客户端退出后什么都不留；数据只归常驻的 mysqld 进程管。服务没启动时，再熟练的 SQL 也无处提交。
2. **连接参数全靠默认值**：本机默认走 socket、默认进当前用户同名库，换到另一台机器或换账号时，默认值对不上就报连接错误。练习阶段把 host、port、user、db、charset 全部显式写出，出错时一眼能看出差在哪。
3. **密码写在命令行里**：`-p密码` 会把口令留在 shell 历史和进程列表里，别人用 `history` 或进程快照就能看到。统一用 `-p` 回车后交互输入；连接串里的密码也要走配置或环境变量，不要硬编码进脚本。
4. **只监听本机却当远程服务用**：默认 `bind-address=127.0.0.1` 只接受本机连接，应用部署到另一台机器后必然连不上。需要跨机访问时，先改监听地址并放行防火墙，同时把账号 host 范围收到具体网段，不要用 `%` 全开。
5. **root 账号直接给应用用**：root 拥有建库删库的全部权限，应用一旦被注入或写错语句，损失不可逆。按库建专用账号，只授 SELECT、INSERT、UPDATE、DELETE 这类动作，迁移和建表交给单独的账号或脚本。

## 五、检查清单

```text
[ ] 能用 systemctl status 确认 mysqld 在跑，分得清服务问题和客户端问题
[ ] 能写出 mysql -h 127.0.0.1 -P 3306 -u root -p，并说清 -P 与 -p 的区别
[ ] 能说出连接串里 host、port、user、db、charset 各自管什么
[ ] 连上后能用 SHOW DATABASES 列出库、用 SELECT VERSION() 看版本
[ ] 见到 socket 报错会先查服务是否启动，见到 Access denied 会先查账号与插件
[ ] 知道只监听 127.0.0.1 时外部机器连不进来，会用 ss 核对监听地址
[ ] 知道应用要建专用受限账号，不拿 root 直接连业务
[ ] 有自己的练习库（如 shop），敢反复建库授权再收回权限
```
