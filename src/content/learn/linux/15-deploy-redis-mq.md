---
title: 第 15 章 · 部署缓存与消息：Redis 与 RabbitMQ
module: 熟练篇
summary: 装好缓存与消息服务，改对四项配置、选好持久化，连通验证并定位连不上与写满问题。
minutes: 50
---

## 一、先弄懂它是什么

Redis 做缓存与轻量消息，RabbitMQ 做可靠队列；两者都是装好后要先收窄监听、加认证、调文件句柄，再做连通验证。本章讲 Redis 安装与 `redis.conf` 关键项、认证方式，RabbitMQ 用 `rabbitmqctl` 建 vhost/用户/权限、管理插件端口，两套 systemd 单元的 `LimitNOFILE`，以及装完的连通自测。

### Redis 安装与配置关键项

包安装或编译后，`redis.conf` 四项决定暴露面与持久化：`bind` 限定监听网卡，`protected-mode` 开保护模式拒绝外部无认证访问，`appendonly` 开 AOF 持久化，`maxmemory` 设内存上限并配淘汰策略。端口默认 6379，生产不裸奔在公网。改配置后重启生效。

### 认证：requirepass 与 ACL

低版本用 `requirepass` 设全局密码；新版本用 ACL 按用户分配命令与键空间权限，比单密码更细。连接带密码或 ACL 用户，命令 `AUTH` 验证。未设密码又监听内网外地址，会被扫描写入脏数据。

### RabbitMQ 部署与 vhost/用户/权限

RabbitMQ 以 vhost 隔离环境，用户按 vhost 授权。`rabbitmqctl add_vhost` 建虚拟主机，`add_user` 建用户并设密码，`set_permissions` 配读写配置正则。队列与交换机建在 vhost 内，应用凭证只授权所属 vhost，不给全局管理员。

### 管理插件与端口

`rabbitmq-plugins enable rabbitmq_management` 开 Web 管理界面，默认 15672；AMQP 协议端口 5672。管理界面用专属账号登录，不与应用凭证混用。端口在防火墙与安全组里按需放开，管理口不对公网。

### systemd 单元与 LimitNOFILE

长连接服务打开的文件描述符多，systemd 单元里设 `LimitNOFILE` 抬高句柄上限，避免 `Too many open files`。单元指定运行用户、配置路径与重启策略，`daemon-reload` 后 enable 启动。Redis 与 RabbitMQ 各一套单元，句柄上限按连接规模调。

### 连通性自测

装完先本机自测：Redis `redis-cli -a` 连接后 `PING` 回 `PONG`；RabbitMQ 用客户端或管理界面建队列发一条消息消费掉。连不上先看监听地址、防火墙、认证与端口，写满再看内存上限与磁盘水位。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| bind | 限定 Redis 监听的网卡地址 |
| protected-mode | 无密码且对外监听时拒绝外部访问的保护开关 |
| appendonly | Redis AOF 持久化开关，记录写命令 |
| maxmemory | Redis 内存上限，配合淘汰策略 |
| vhost | RabbitMQ 内隔离环境的虚拟主机 |
| rabbitmqctl | 管理用户、vhost 与权限的命令行工具 |
| LimitNOFILE | systemd 单元设置进程文件描述符上限 |

合格部署与裸装就用的差别在监听收窄、认证到位、句柄够高、自测闭环：

- 合格：bind 内网、保护模式开、配密码/ACL，RabbitMQ 按 vhost 授权，句柄抬高，PING 与收发自测通过。
- 不合格：监听 0.0.0.0 无密码，用全局管理员，句柄默认偏低，装完没做连通验证。

**底线：Redis 收窄 bind 与保护模式，设密码或 ACL；RabbitMQ 建 vhost 按用户授权；管理口单独账号；systemd 抬 LimitNOFILE；先本机 PING/收发自测再上线。**

## 二、动手：把缓存与消息服务跑起来并连上

1. 调整 redis.conf 关键项：

```
bind 127.0.0.1 10.0.0.5
protected-mode yes
appendonly yes
maxmemory 2gb
maxmemory-policy allkeys-lru
```

`bind` 只列内网网卡，`maxmemory` 按实例内存规划，淘汰策略按缓存用途选。

2. 配置认证并验证连接：

```
requirepass '强密码'
```

```bash
redis-cli -a '强密码' PING
# 预期：返回 PONG；认证失败会报 NOAUTH
```

用 ACL 时创建受限用户并限定可访问的键前缀。

3. 建 RabbitMQ vhost、用户与权限：

```bash
rabbitmqctl add_vhost /app
rabbitmqctl add_user app '强密码'
rabbitmqctl set_permissions -p /app app '.*' '.*' '.*'
# 预期：用户仅在 /app vhost 内获得配置、写、读权限
```

4. 开管理插件并核对端口：

```bash
rabbitmq-plugins enable rabbitmq_management
# 管理界面 15672，AMQP 5672
ss -ltnp | grep -E '5672|15672'
```

5. systemd 单元抬高文件句柄：

```
[Service]
User=redis
LimitNOFILE=65535
Restart=on-failure
```

RabbitMQ 单元同样设 `LimitNOFILE`；`daemon-reload` 后重启，用 `systemctl status` 确认常驻。最后做 RabbitMQ 收发自测：管理界面或客户端在 `/app` 建队列，发一条能被消费即通过。

6. 核对持久化、淘汰策略与队列连通：

```bash
redis-cli -a '强密码' INFO persistence | grep -E 'aof_enabled|loading'
# 预期：aof_enabled 按规划为 1，loading 为 0；内存到顶按 maxmemory-policy 淘汰
rabbitmqctl list_queues -p /app name messages consumers
# 预期：列出 /app 下队列、积压消息数与消费者数量
```

缓存用途可关 RDB/AOF 换性能，持久用途开 AOF 并定时备份；`maxmemory` 不设上限会吃光主机内存。RabbitMQ 队列有积压无消费者时，先查应用连接与 vhost 权限，再看是否消息只进不出。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| redis-cli 远程连不上 | bind 未含对方网卡或防火墙拦截 | 查 bind 地址、ss 监听与防火墙端口 |
| Redis 返回 NOAUTH | 未带密码或 ACL 无权限 | 核对 AUTH 密码与 ACL 用户、键空间权限 |
| 内存到顶后写不进 | maxmemory 未配淘汰策略或策略不当 | 看 maxmemory 与 policy，按缓存用途选 LRU |
| RabbitMQ 用户操作不了队列 | vhost 权限未授到对应虚拟主机 | 核对 set_permissions 的 vhost 与读写配置正则 |
| 管理界面打不开 | 插件未开或 15672 未放通 | 查 rabbitmq_management 插件与监听、防火墙 |
| 连接报 Too many open files | 句柄上限偏低 | 单元内抬 LimitNOFILE 后重启服务 |
| 队列消息堆积不消费 | 消费者未连或权限/ vhost 错 | 看管理界面队列消费者与连接凭证 |

## 四、五个坑

1. **Redis 监听外网又不设密码**
   现象：被扫描写入脏数据或被当作挖矿缓存。
   原因：bind 0.0.0.0 且 protected-mode 未配认证。
   怎么避免：bind 内网网卡，开保护模式，设 requirepass 或 ACL。

2. **RabbitMQ 用全局管理员给应用**
   现象：凭证泄露后可动所有 vhost 与队列。
   原因：没按 vhost 最小授权。
   怎么避免：建独立 vhost，应用用户只授该 vhost 的读写配置权限。

3. **文件句柄用默认上限**
   现象：连接上来后偶发 Too many open files。
   原因：systemd 未抬高 LimitNOFILE。
   怎么避免：Redis 与 RabbitMQ 单元都设合理句柄上限后重启。

4. **只装服务不做连通自测**
   现象：上线后才发现认证、端口或权限不通。
   原因：装完没在本机验证。
   怎么避免：Redis PING 回 PONG，RabbitMQ 发一条并消费成功再交付。

5. **持久化与内存策略随手配**
   现象：重启丢数据或内存到顶淘汰异常。
   原因：appendonly 与 maxmemory 策略未按用途选。
   怎么避免：先定缓存还是持久用途，再选 AOF 与淘汰策略并记录。

## 五、检查清单

```text
[ ] 会用包或编译方式装 Redis，看懂 bind/protected-mode/appendonly/maxmemory
[ ] 会配 requirepass，理解 ACL 按用户与键空间收窄权限
[ ] 会用 rabbitmqctl 建 vhost、用户并 set_permissions 授权
[ ] 知道管理插件端口 15672 与 AMQP 端口 5672，管理口不公开
[ ] 会在 systemd 单元设 LimitNOFILE 并 daemon-reload 重启
[ ] 能做 Redis PING 与 RabbitMQ 收发自测
[ ] 理解未授权对外暴露 Redis 的风险与收窄手段
[ ] 能按缓存用途选 maxmemory 淘汰策略与持久化方式
[ ] 分得清应用凭证与管理界面账号，不混用全局管理员
[ ] 在练习目录保留 redis.conf、rabbitmqctl 与 systemd 片段
```
