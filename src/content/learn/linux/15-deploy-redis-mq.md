---
title: 第 15 章 · 部署缓存与消息：Redis 与 RabbitMQ
module: 熟练篇
summary: 装好缓存与消息服务，改对四项配置、选好持久化，连通验证并定位连不上与写满问题。
minutes: 50
---

## 一、先弄懂它是什么

这里其实是两类完全不同的东西，放在一章讲是因为它们常一起出现：Redis 像前台的便签板，随手记、翻得快，但断电会丢；RabbitMQ 像前台的任务传递窗口，订单先放进窗口，后面的人按自己的节奏取走处理，互不阻塞。

一句话定义：Redis 是内存型键值数据服务，做缓存、计数、排行榜与分布式锁；RabbitMQ 是消息中间件，做任务分发、异步解耦与削峰。边界：本章只讲单机部署与最小可用配置，不涉及 Redis 主从哨兵、RabbitMQ 镜像队列与多副本集群。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| bind | 服务监听的网卡地址，默认 127.0.0.1 只允许本机连接 |
| protected-mode | 保护模式：对外监听且无密码时拒绝外部连接的兜底开关 |
| requirepass | Redis 连接后必须提供的访问密码 |
| maxmemory | Redis 允许使用的内存上限；不设会持续吃光整机内存 |
| maxmemory-policy | 内存写满后的淘汰策略，如 allkeys-lru 删最久未访问的键 |
| RDB | 定时快照持久化，恢复快但宕机可能丢失最近一段数据 |
| AOF | 追加命令日志持久化，更安全但文件更大、重放更慢 |
| vhost | RabbitMQ 的虚拟主机隔离段，不同业务的队列互不干扰 |
| amqp:// | RabbitMQ 连接串协议，消息端口默认 5672，管理台端口 15672 |

## 二、动手：把缓存与消息服务跑起来并连上

**Step 1｜安装 Redis 并交给 systemd 托管**

为什么：先装服务包并启用开机自启，再用 `ping` 验证进程能应答；systemd 托管才能开机自启、崩溃拉起、日志进 journal。

```bash
# Debian/Ubuntu
sudo apt-get update
sudo apt-get install -y redis-server

# RHEL/CentOS
sudo dnf install -y redis

sudo systemctl enable --now redis
# 预期：active (running)；redis-cli ping 返回 PONG
redis-cli ping
```

偏差排查：报 `Could not connect` 说明服务没起、端口被拦或端口被占；先 `systemctl status redis` 看状态，再 `ss -lntp | grep 6379` 确认监听。系统源版本偏旧时，生产按官方源或镜像装明确版本。

**Step 2｜改四个关键配置并验证连通**

为什么：默认配置只适合本机练习；对外提供服务前，bind、保护模式、密码、内存上限这四项必须定下来，否则就是最常见的被扫描入口。

```conf
# /etc/redis/redis.conf（RHEL 系可能在 /etc/redis.conf）
bind 127.0.0.1
protected-mode yes
requirepass <强密码>
maxmemory 2gb
maxmemory-policy allkeys-lru
```

四项分工：`bind` 限制监听网卡；`protected-mode yes` 在对外监听且无密码时兜底拒绝外部连接；`requirepass` 设访问密码；`maxmemory` 加 `maxmemory-policy` 限定内存上限与写满后的淘汰方式。

```bash
sudo systemctl restart redis
redis-cli -h 127.0.0.1 -a '<强密码>' ping
# 预期：返回 PONG；不带密码访问应被拒绝，返回 NOAUTH
redis-cli -h 127.0.0.1 INFO memory | grep used_memory_human
# 预期：读出当前已用内存，并能对照 maxmemory 与淘汰策略是否生效
```

偏差排查：返回 `NOAUTH` 是没带密码或密码错；能连但写入被拒，多为 `maxmemory` 写满且策略是 noeviction，不再淘汰任何键。

**Step 3｜按业务容忍度选 RDB 与 AOF**

为什么：纯缓存丢一点可以接受；当存储用就必须开持久化。RDB 与 AOF 的取舍取决于宕机能容忍丢多少数据，而不是哪个更时髦。

```conf
appendonly yes
appendfsync everysec
save 900 1
```

RDB 是定时快照：文件小、恢复快，宕机可能丢最近一次快照后的数据；AOF 是追加命令日志：更安全，文件更大、重启重放更慢；两者可混合使用。缓存场景可关持久化，存储场景必须开 AOF 或混合持久化。

**Step 4｜安装 RabbitMQ，配齐用户、vhost、权限三件套**

为什么：消息服务先起来，再按业务建 vhost 隔离，建专用用户并授予该 vhost 的权限；所有人共用 guest 无法按业务隔离与审计。

```bash
# Debian/Ubuntu
sudo apt-get update
sudo apt-get install -y rabbitmq-server

# RHEL 系需先装 Erlang 与 RabbitMQ 包
sudo systemctl enable --now rabbitmq-server
# 预期：active (running)；rabbitmqctl status 能读到节点信息
```

```bash
sudo rabbitmqctl add_vhost app
sudo rabbitmqctl add_user app '<强密码>'
sudo rabbitmqctl set_permissions -p app app ".*" ".*" ".*"
sudo rabbitmqctl set_user_tags app monitoring
# 预期：vhost、用户、权限三条命令均无报错；下面能列出 app 这个 vhost
sudo rabbitmqctl list_vhosts
```

**Step 5｜开管理台，核对消息端口与连接串**

为什么：管理台方便看队列与堆积，应用连接走的是另一个端口；两个端口不能混为一谈。

```bash
sudo rabbitmq-plugins enable rabbitmq_management
# 预期：插件启用成功；浏览器访问 http://127.0.0.1:15672 能进管理台登录页
```

应用连接串形如 `amqp://app:<强密码>@127.0.0.1:5672/app`：5672 是消息端口，15672 只是管理台。默认 guest 账号只能本机登录，生产必须建专用账号并绑定到自己的 vhost。

```bash
sudo rabbitmqctl list_queues name messages messages_unacknowledged consumers
# 预期：列出队列名、总消息数、未确认数与消费者数；没有消费者的队列会持续堆积
```

偏差排查：应用连不上 5672，先查服务状态与防火墙；队列只增不减，看 consumers 是否为 0 或消费者处理太慢。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的原因，右边是先查的命令或检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `redis-cli` 报 `Could not connect` | Redis 没起、端口未听或防火墙拦截 | `systemctl status redis`，`ss -lntp \| grep 6379` |
| 返回 `NOAUTH Authentication required` | 连接未带密码或密码错误 | 用 `redis-cli -h 127.0.0.1 -a '<密码>'` 重连，核对 requirepass |
| 写入报 OOM 或直接拒绝写 | maxmemory 写满且策略为 noeviction | `INFO memory` 看 used_memory 与 maxmemory-policy，清理大 key 或调上限 |
| RabbitMQ 应用连不上 5672 | 服务没起、5672 被拦或 vhost/账号错 | `systemctl status rabbitmq-server`，核对连接串的 vhost 与端口 |
| 管理台 15672 打不开 | management 插件未启用 | `rabbitmq-plugins list`，未启用则 `rabbitmq-plugins enable rabbitmq_management` |
| 队列只增不减 | 消费者挂掉、太慢或 prefetch 过大 | `list_queues` 看 messages 与 consumers，查消费者日志 |
| 消息进了 exchange 却没到队列 | 未按 routing key 绑定到队列 | 管理台或 `rabbitmqctl` 核对 binding 与 routing_key |
| Redis 出现陌生 key 与异常写入 | 无密码且对外暴露，被扫描利用 | 立刻加 requirepass、收紧 bind 与防火墙，审计现存 key 与配置 |

## 四、五个坑

1. **Redis 空密码挂在公网上**：默认没设密码，又把 `bind` 改成对外监听，等于把键值库的钥匙挂在门外。后果是被扫描写入恶意 key、被当成挖矿跳板，数据也可能被清空。必须设 `requirepass`，`bind` 只放本机或内网网段，公网不暴露 6379。
2. **不设 maxmemory，靠系统内存兜底**：Redis 把数据全放内存，不设上限就会一直吃整机内存，直到把系统内存压垮，连带拖死同机其它服务。后果是整机 OOM，Redis 与应用一起被内核杀掉。必须设 `maxmemory` 并配淘汰策略，缓存场景用 allkeys-lru 之类可淘汰策略。
3. **混淆 RDB 与 AOF 的丢失窗口**：以为开了持久化就绝对不丢数据，其实 RDB 两次快照之间宕机仍会丢数据；反过来当纯缓存用还开着 AOF，文件持续增大拖慢重启。后果是该保的数据丢了，或不该保的占满磁盘。先定业务容忍度，再选 RDB、AOF 或混合持久化。
4. **所有业务共用 guest，不建 vhost**：多个团队、多个应用共用同一个默认 vhost 与账号，队列、权限、日志混在一起，出了堆积或误删无法按业务隔离。后果是权限过宽、故障互相牵连。按业务建 vhost，专用账号只授自己 vhost 的权限。
5. **把 15672 管理台端口当成应用消息端口**：应用连接串写 15672，或拿管理台端口去收发消息，自然连不上；反过来只开 5672 又找管理台页面，也会以为服务没装。后果是排障方向全错。记住 5672 走 amqp 连接串，15672 只是浏览器管理台。

## 五、检查清单

```text
[ ] Redis 由 systemd 托管，enable --now 后 active，redis-cli ping 返回 PONG
[ ] 四个关键项已改：bind 限制网段、protected-mode yes、requirepass 设强密码、maxmemory 配淘汰策略
[ ] 用 redis-cli -h 127.0.0.1 -a 带密码连通，INFO memory 能读出已用内存与上限
[ ] 按业务容忍度选了 RDB/AOF/混合持久化，说清各自的丢失窗口与文件代价
[ ] RabbitMQ 已建 vhost、专用用户与对应权限，list_vhosts 能看到业务 vhost
[ ] rabbitmq_management 插件已启用，15672 管理台可登录，应用连接串走 5672 的 amqp://
[ ] 会用 list_queues 看消息数、未确认数与消费者数，能判断队列是否在堆积
[ ] 知道连不上、NOAUTH、内存写满三类现象各自的排查入口，Redis 不裸奔公网
```
