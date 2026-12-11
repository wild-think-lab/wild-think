---
title: 第 15 章 · 部署缓存与消息：Redis 与 RabbitMQ 从装到能连（手把手）
module: 熟练篇
summary: 一步一步装 Redis 与 RabbitMQ：改监听与密码、加内存上限、建 vhost 与账号、开管理台，每步都有验证命令。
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

## 一、先弄懂：缓存和消息队列分别在解决什么

**Redis 是"前台桌上的便签本"**。数据库查一次要几十毫秒，把结果写在便签上，下次直接看便签，一毫秒就拿到。代价是：便签随时可能被撕掉（内存有限、进程重启），所以**缓存里的东西丢了必须能重建**——这是设计缓存的第一条铁律。

**RabbitMQ 是"收发室的信筐"**。下单成功后要给用户发短信、给仓库发通知，这些事不该卡着下单接口做，于是把"要发短信"写成一张纸条丢进信筐，专门的工人慢慢处理。纸条不能丢，所以 RabbitMQ 默认会把消息落盘。

两者最容易混的地方：

| | Redis | RabbitMQ |
| --- | --- | --- |
| 主要用途 | 缓存、计数、分布式锁、轻量队列 | 可靠消息、任务分发、削峰 |
| 数据在哪 | 内存为主（可选落盘） | 磁盘为主（内存做加速） |
| 默认端口 | 6379 | 5672（AMQP）、15672（管理台） |
| 认证方式 | `requirepass` 一个密码 | 用户 + vhost + 权限三元组 |
| 小白第一坑 | 绑 0.0.0.0 且无密码被挖矿 | 权限授到 `/` 却连自己的 vhost |

## 二、动手 A：Redis 装到能读写

> 环境：Rocky Linux 9 / CentOS Stream 9。Ubuntu 把 `dnf` 换 `apt`，包名 `redis-server`，配置文件在 `/etc/redis/redis.conf`。

### 第 1 步：安装并启动

```bash
dnf install -y redis
# 预期：Complete!
systemctl enable --now redis
systemctl status redis --no-pager
# 预期：Active: active (running)
redis-cli ping
# 预期：PONG
```

`redis-cli ping` 返回 PONG，说明"装好了、进程活着、本机能连"。这三件事一次验证完，后面再谈配置。

### 第 2 步：先看清它现在监听在哪、有没有密码

**这一步决定你的机器会不会在几小时内被挖矿**。Redis 未授权访问是最经典的入侵入口。

```bash
ss -ltnp | grep 6379
# 预期（安全）：127.0.0.1:6379
# 危险信号：*:6379 或 0.0.0.0:6379 且没有密码
grep -E '^(bind|protected-mode|requirepass)' /etc/redis/redis.conf
# 预期：bind 127.0.0.1 -::1 ; protected-mode yes ; requirepass 为空或已设置
```

### 第 3 步：设密码、锁监听、加内存上限

```bash
cp /etc/redis/redis.conf /etc/redis/redis.conf.bak
# 改三项（用你喜欢的编辑器，sed 只是示例）
sed -i 's/^# requirepass .*/requirepass ChangeMe_2026/' /etc/redis/redis.conf
sed -i 's/^bind .*/bind 127.0.0.1/' /etc/redis/redis.conf
cat >> /etc/redis/redis.conf <<'EOF'
maxmemory 512mb
maxmemory-policy allkeys-lru
EOF
systemctl restart redis
redis-cli -a 'ChangeMe_2026' ping
# 预期：PONG（会提示 "Using a password ... warning"，属正常）
redis-cli ping
# 预期：NOAUTH Authentication required —— 这说明密码生效了
```

`maxmemory` + `allkeys-lru` 的意义：内存写满时按"最久没用"淘汰，而不是让写入直接失败。**不设上限的 Redis 会把机器内存吃光，触发系统 OOM 杀掉别的进程**。

### 第 4 步：验证读写与过期

```bash
redis-cli -a 'ChangeMe_2026' set site "wild-think" EX 60
# 预期：OK
redis-cli -a 'ChangeMe_2026' get site
# 预期："wild-think"
redis-cli -a 'ChangeMe_2026' ttl site
# 预期：0 < 数字 <= 60，倒计时中
redis-cli -a 'ChangeMe_2026' info memory | grep -E 'used_memory_human|maxmemory_human'
# 预期：used_memory 远小于 maxmemory
```

### 第 5 步：决定持久化（缓存可以不要，队列建议要）

```bash
grep -E '^(appendonly|save )' /etc/redis/redis.conf
# 默认：save 3600 1 300 100 60 10000（RDB 快照），appendonly no
```

选择建议：

- 纯缓存：保持 RDB 或不持久化都行，丢了从数据库重建。
- 当队列/存会话：开 AOF，`appendonly yes`，并设 `appendfsync everysec`。重启后数据基本不丢，代价是磁盘写入增加。

```bash
sed -i 's/^appendonly no/appendonly yes/' /etc/redis/redis.conf
systemctl restart redis
redis-cli -a 'ChangeMe_2026' config get appendonly
# 预期：appendonly yes
```

### 第 6 步：修文件句柄上限（高并发必踩）

```bash
systemctl show redis -p LimitNOFILE
# 预期：LimitNOFILE=1024 或类似小值 —— 连接一多就报 "Too many open files"
mkdir -p /etc/systemd/system/redis.service.d
cat > /etc/systemd/system/redis.service.d/limit.conf <<'EOF'
[Service]
LimitNOFILE=65535
EOF
systemctl daemon-reload && systemctl restart redis
systemctl show redis -p LimitNOFILE
# 预期：LimitNOFILE=65535
```

### 第 7 步：确认真能对外（只有必要时）

应用在另一台机器才需要放开。**顺序永远是：改 bind → 设密码 → 再放行防火墙**，三步顺序错了就是给攻击者开门。

```bash
# 1) 改监听（可只绑内网网卡）
sed -i 's/^bind .*/bind 127.0.0.1 10.0.0.10/' /etc/redis/redis.conf
systemctl restart redis
# 2) 只放行应用 IP
firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="10.0.0.11/32" port port="6379" protocol="tcp" accept'
firewall-cmd --reload
# 3) 从应用机验证
redis-cli -h 10.0.0.10 -a 'ChangeMe_2026' ping
# 预期：PONG
```

## 三、动手 B：RabbitMQ 装到能收发

### 第 1 步：安装（会带 Erlang 依赖）

```bash
dnf install -y rabbitmq-server
# 预期：Complete!，同时装上 erlang
systemctl enable --now rabbitmq-server
systemctl status rabbitmq-server --no-pager
# 预期：Active: active (running)
rabbitmqctl status | head -20
# 预期：能看到 RabbitMQ version、Erlang 版本、Listeners（5672、25672）
```

### 第 2 步：建用户、vhost、授权（RabbitMQ 的三件套）

```bash
rabbitmqctl add_user app 'ChangeMe_2026'
rabbitmqctl add_vhost /app
rabbitmqctl set_permissions -p /app app ".*" ".*" ".*"
rabbitmqctl set_user_tags app administrator
rabbitmqctl list_users
rabbitmqctl list_vhosts
# 预期：用户 app 存在、vhost /app 存在
```

**权限三个参数的含义**（写错就 `ACCESS_REFUSED`）：分别是 configure（建/删队列）、write（发消息）、read（消费消息）的正则，`".*"` 表示全允许。生产上建议收窄到具体前缀，例如 `"^app\..*"`。

### 第 3 步：开管理台（可选但强烈建议）

```bash
rabbitmq-plugins enable rabbitmq_management
systemctl restart rabbitmq-server
ss -ltnp | grep 15672
# 预期：0.0.0.0:15672 或 127.0.0.1:15672
```

浏览器打开 `http://服务器IP:15672`，用 `app / ChangeMe_2026` 登录，能看到 Queues、Connections 页面。**管理台不要对公网开放**，只给办公网或跳板机：

```bash
firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="10.0.0.0/24" port port="15672" protocol="tcp" accept'
firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="10.0.0.11/32" port port="5672" protocol="tcp" accept'
firewall-cmd --reload
```

### 第 4 步：端到端验证一条消息

```bash
# 建一个队列
rabbitmqadmin -H 127.0.0.1 -u app -p 'ChangeMe_2026' -V /app declare queue name=demo durable=true
# 若提示 rabbitmqadmin 不存在，用管理台页面 Add queue，效果相同
# 发一条
rabbitmqadmin -H 127.0.0.1 -u app -p 'ChangeMe_2026' -V /app publish exchange=amq.default routing_key=demo payload='hello'
rabbitmqctl list_queues -p /app name messages
# 预期：demo  1
# 取一条
rabbitmqadmin -H 127.0.0.1 -u app -p 'ChangeMe_2026' -V /app get queue=demo ackmode=ack_requeue_false
# 预期：打印 payload hello
rabbitmqctl list_queues -p /app name messages
# 预期：demo  0
```

队列消息数从 1 变 0，说明"发得进、取得出"，链路就通了。

### 第 5 步：调 Erlang 与句柄（连接一多就崩的根源）

```bash
rabbitmqctl eval 'erlang:system_info(process_limit).'
# 预期：1048576
systemctl show rabbitmq-server -p LimitNOFILE
# 若很小，用 override 提到 65535，做法同 Redis 第 6 步（目录换 rabbitmq-server.service.d）
```

RabbitMQ 每个连接至少两个 Erlang 进程，几千连接就要几万进程；句柄与进程上限都要给够。

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Redis `NOAUTH Authentication required` | 设了密码但客户端没带 | 客户端补 `-a` 或配置 `password` |
| Redis `Connection refused` | 服务没起 / 绑了 127.0.0.1 却从外部连 | `systemctl status redis`、`ss -ltnp \| grep 6379`、bind 配置 |
| Redis `OOM command not allowed` | 达到 `maxmemory` 且淘汰策略是 `noeviction` | `info memory`、`config get maxmemory-policy` |
| Redis 突然变慢、CPU 100% | 有大 key / `keys *` / 未授权被挖矿 | `slowlog get 10`、`info commandstats`、`ps aux` |
| RabbitMQ 连上就 `ACCESS_REFUSED` | vhost 不对或权限未授权 | `rabbitmqctl list_permissions -p /app` |
| RabbitMQ `connection refused 5672` | 服务没起 / 防火墙未放行 | `rabbitmqctl status`、`ss -ltnp \| grep 5672` |
| 队列 messages 只涨不降 | 消费者没起、消费报错反复重入、prefetch 太大 | 管理台 Consumers 数、消费端日志 |
| 集群节点起不来，报 cookie | Erlang cookie 不一致 | `/var/lib/rabbitmq/.erlang.cookie` 是否一致 |

## 五、五个坑

1. **Redis 绑 0.0.0.0 且不设密码**
   现象：几小时后机器 CPU 打满，出现陌生进程与定时任务。
   原因：6379 对公网开放且无认证，被自动化脚本扫到。
   怎么避免：先 `bind 127.0.0.1` + `requirepass`，确认后再放行防火墙，且只放应用 IP。

2. **不设 `maxmemory`**
   现象：Redis 越长越大，最后系统 OOM 把 MySQL 杀了。
   原因：内存无上限，淘汰策略没配。
   怎么避免：`maxmemory` + 明确淘汰策略，并监控 `used_memory`。

3. **把缓存当数据库用**
   现象：Redis 重启后大量数据"消失"，业务报错。
   原因：关键数据只存在内存里。
   怎么避免：缓存必须能重建；确需持久化就开 AOF 并定期 RDB 备份。

4. **RabbitMQ 只建用户不建 vhost**
   现象：账号密码都对，客户端 `ACCESS_REFUSED`。
   原因：连的 vhost（默认 `/`）没给这个用户授权。
   怎么避免：`add_vhost` + `set_permissions -p <vhost>`，客户端显式指定 vhost。

5. **管理台 15672 直接对公网**
   现象：日志里一堆陌生 IP 尝试登录。
   原因：图方便把端口全放开。
   怎么避免：15672 只给内网/跳板机；对外只暴露业务端口。

## 六、本章要点与练习

**要点**

- Redis 是内存缓存，先锁监听、设密码、限内存，再谈对外。
- `maxmemory` 与淘汰策略必须配，否则迟早 OOM。
- 缓存数据必须可重建；要持久化就开 AOF。
- RabbitMQ 的访问控制是"用户 + vhost + 三类权限"，缺一不可。
- 验证一律端到端：`ping` → `set/get` → 发一条消息 → 队列数归零。

**练习**

1. 给 Redis 设 `maxmemory 64mb`，用脚本灌 10 万个小 key，观察 `info memory` 与淘汰计数 `evicted_keys`。
2. 建一个 vhost `/demo`、用户 `demo`，故意不授权就连接，记录报错原文，再授权后重试。
3. 用管理台页面手动 publish 一条消息到 `demo` 队列，再用 `get` 取走，确认 `messages` 从 1 变 0。
