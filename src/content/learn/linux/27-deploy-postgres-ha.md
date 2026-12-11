---
title: 第 27 章 · 部署 PostgreSQL 高可用集群（Patroni + etcd）（手把手）
module: 进阶篇
summary: 从"数据库单点会怎样"讲起，三台机器装 PG16 与 etcd、写 Patroni 配置、接 HAProxy 读写分离，最后演练主库宕机自动切换、原主回归降级，并把备份接上。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 机器 | **3 台**（2C4G、40G 盘） | `pg1/pg2/pg3`，角色可互换 |
| PostgreSQL | 16 | 三台版本必须一致 |
| etcd | 3.5 | 三台各一个，组成集群 |
| Patroni | 3.2+ | 负责选主与切换 |
| HAProxy | 任意 2.x | **可放第 4 台或其中一台** |

### 三台统一准备（每台都做）

```bash
sudo hostnamectl set-hostname pg1     # pg2/pg3 各自改
sudo tee -a /etc/hosts <<'EOF'
192.168.56.21 pg1
192.168.56.22 pg2
192.168.56.23 pg3
EOF

sudo systemctl disable --now firewalld 2>/dev/null
sudo systemctl disable --now ufw 2>/dev/null
sudo setenforce 0 2>/dev/null || true
```

**生产环境请改成放行端口**：5432（PG）、2379/2380（etcd）、8008（Patroni API）、5000/5001（HAProxy 读写）。

### 装 PostgreSQL 16（每台）

```bash
# Rocky / Alma 9：先把 PGDG 源加进来，系统自带的 13 太旧
sudo dnf install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm
sudo dnf -qy module disable postgresql
sudo dnf install -y postgresql16-server postgresql16-contrib

# Ubuntu 22.04：系统源自带 14，要 16 需加 PGDG
sudo apt install -y curl ca-certificates
sudo install -d /usr/share/postgresql-common/pgdg
sudo curl -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc -fL https://www.postgresql.org/media/keys/ACCC4CF8.asc
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list
sudo apt update && sudo apt install -y postgresql-16
```

**系统自带的 PG 不要用**：Debian/Ubuntu 自带 14/15，与 Patroni 3.2 的兼容性和插件版本容易对不上。**CentOS 7 不建议**：glibc 太旧，PG16 官方已不提供 EL7 包，请换 Rocky 9 或 Ubuntu 22.04。

```bash
psql --version
# 预期：psql (PostgreSQL) 16.x
```

**先别启动 PG 服务**：Patroni 要接管数据目录，手工初始化的库会和它冲突。

```bash
sudo systemctl stop postgresql-16 2>/dev/null
sudo systemctl disable postgresql-16 2>/dev/null
sudo systemctl stop postgresql 2>/dev/null
sudo systemctl disable postgresql 2>/dev/null

# 清掉自动创建的数据目录，交给 Patroni 初始化
sudo rm -rf /var/lib/pgsql/16/data 2>/dev/null
sudo rm -rf /var/lib/postgresql/16/main 2>/dev/null
```

## 一、先弄懂：高可用到底在解决什么

单机 PostgreSQL 的三个致命点：**机器挂了库就没了、磁盘坏了数据没了、主库写满没法扩**。

高可用要解决的是"**主库不可用时，多久能恢复写入**"，指标是两个：

| 指标 | 含义 | 目标 |
| --- | --- | --- |
| RTO | 恢复服务所需时间 | 分钟级（自动切换 < 60s） |
| RPO | 可能丢多少数据 | 0（同步复制）或秒级（异步） |

### 三个组件各干什么

```
        ┌──────── HAProxy ────────┐
        │ 5000 写 → 主库          │
        │ 5001 读 → 所有库        │
        └───────────┬─────────────┘
                    │
     ┌──────────────┼──────────────┐
     ▼              ▼              ▼
   pg1            pg2            pg3       ← PostgreSQL + Patroni（每台一个）
     │              │              │
     └──── etcd 集群（3 节点选主仲裁）────┘
```

| 组件 | 职责 | 挂了会怎样 |
| --- | --- | --- |
| etcd | 存集群状态、做分布式锁 | 无仲裁，Patroni 拒绝切换（**保护数据，不是故障**） |
| Patroni | 监控 PG、选主、promote/demote | 单台挂不影响集群，全靠 etcd 仲裁 |
| HAProxy | 把流量导向主库/从库 | 应用连不上，但数据安全 |

**关键认知**：切换不是"最快的赢"，而是"拿到 etcd 锁的赢"。etcd 挂了 Patroni 会进入只读保护，这是设计如此。

### 同步复制 vs 异步复制

| 模式 | RPO | 风险 |
| --- | --- | --- |
| 异步 | 可能丢最后若干事务 | 主库挂了从库可能缺数据 |
| 同步（`synchronous_mode: true`） | 0 | 从库慢会拖慢主库写入 |

本章用**同步模式**，`synchronous_node_count: 1`（至少 1 个从库确认）。

## 二、动手 A：装 etcd 三节点（每台）

### 第 1 步：装 etcd

```bash
# Rocky / Alma
sudo dnf install -y epel-release && sudo dnf install -y etcd
# Ubuntu / Debian
sudo apt update && sudo apt install -y etcd-server etcd-client

etcd --version | head -2
# 预期：etcd Version: 3.5.x
```

**Ubuntu 装的是 `etcd` 不是 `etcd-server`** 时以 `apt search etcd` 结果为准；如果源里没有，用官方二进制包解压到 `/usr/local/bin`。

### 第 2 步：配置（以 pg1 为例）

```bash
sudo mkdir -p /var/lib/etcd
sudo tee /etc/etcd/etcd.conf >/dev/null <<'EOF'
ETCD_NAME="pg1"
ETCD_DATA_DIR="/var/lib/etcd"
ETCD_LISTEN_PEER_URLS="http://192.168.56.21:2380"
ETCD_LISTEN_CLIENT_URLS="http://192.168.56.21:2379,http://127.0.0.1:2379"
ETCD_INITIAL_ADVERTISE_PEER_URLS="http://192.168.56.21:2380"
ETCD_ADVERTISE_CLIENT_URLS="http://192.168.56.21:2379"
ETCD_INITIAL_CLUSTER="pg1=http://192.168.56.21:2380,pg2=http://192.168.56.22:2380,pg3=http://192.168.56.23:2380"
ETCD_INITIAL_CLUSTER_STATE="new"
ETCD_INITIAL_CLUSTER_TOKEN="patroni-cluster"
EOF
```

pg2/pg3 把 `ETCD_NAME` 与四处 IP 换成自己的。

### 第 3 步：启动并验证

```bash
sudo systemctl enable --now etcd
sudo systemctl status etcd --no-pager | head -3
# 预期：active (running)
```

三台都起来后：

```bash
ETCDCTL_API=3 etcdctl --endpoints=http://192.168.56.21:2379,http://192.168.56.22:2379,http://192.168.56.23:2379 member list
# 预期：3 行，started true
```

```bash
ETCDCTL_API=3 etcdctl --endpoints=http://192.168.56.21:2379 endpoint health --cluster
# 预期：三个 endpoint 都 healthy: true
```

**只有 1 个 member 或 cluster state 一直不健康**：各台 `ETCD_INITIAL_CLUSTER` 不一致，或端口没通。

## 三、动手 B：装 Patroni 并拉起一主两从

### 第 1 步：装 Patroni

```bash
# Rocky / Alma
sudo dnf install -y python3-pip
sudo pip3 install --upgrade pip
sudo pip3 install patroni[etcd3] psycopg2-binary
# Ubuntu
sudo apt install -y python3-pip
sudo pip3 install --break-system-packages patroni[etcd3] psycopg2-binary

patroni --version
# 预期：3.2.x 或更高
```

**Ubuntu 23+ 的 `--break-system-packages`**：这里装的是系统级服务（不是项目依赖），可接受；更规范的做法是建独立 venv 并用 systemd 指向它。

### 第 2 步：写 Patroni 配置（每台相同，只有 `name` 不同）

```bash
sudo mkdir -p /etc/patroni /var/lib/patroni
sudo tee /etc/patroni/patroni.yml >/dev/null <<'EOF'
scope: pg-cluster
namespace: /service/
name: pg1

restapi:
  listen: 192.168.56.21:8008
  connect_address: 192.168.56.21:8008

etcd3:
  hosts: 192.168.56.21:2379,192.168.56.22:2379,192.168.56.23:2379

bootstrap:
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    maximum_lag_on_failover: 1048576
    synchronous_mode: true
    synchronous_node_count: 1
    postgresql:
      use_pg_rewind: true
      parameters:
        max_connections: 200
        shared_buffers: 512MB
        wal_level: replica
        max_wal_senders: 10
        max_replication_slots: 10
        hot_standby: "on"
  initdb:
    - encoding: UTF8
    - data-checksums
  pg_hba:
    - host replication replicator 192.168.56.0/24 md5
    - host all all 192.168.56.0/24 md5

postgresql:
  listen: 192.168.56.21:5432
  connect_address: 192.168.56.21:5432
  data_dir: /var/lib/patroni/data
  bin_dir: /usr/pgsql-16/bin
  authentication:
    replication:
      username: replicator
      password: ChangeMe-2026
    superuser:
      username: postgres
      password: ChangeMe-2026
  parameters:
    unix_socket_directories: /var/run/postgresql

tags:
  nofailover: false
  noloadbalance: false
  clonefrom: false
EOF
```

pg2/pg3 改三处：`name:`、`restapi` 的两个地址、`postgresql` 的两个地址。

**`bin_dir` 路径因发行版而异**，这个必须改对，不然 Patroni 找不到 `postgres`：

| 发行版 | `bin_dir` |
| --- | --- |
| Rocky/Alma PGDG | `/usr/pgsql-16/bin` |
| Ubuntu/Debian | `/usr/lib/postgresql/16/bin` |
| 源码编译 | `/usr/local/pgsql/bin` |

```bash
# 确认路径对不对
ls /usr/pgsql-16/bin/postgres 2>/dev/null || ls /usr/lib/postgresql/16/bin/postgres
# 预期：打印存在的那个路径
```

### 第 3 步：权限与 systemd

```bash
sudo chown -R postgres:postgres /var/lib/patroni /etc/patroni

sudo tee /etc/systemd/system/patroni.service >/dev/null <<'EOF'
[Unit]
Description=Patroni PostgreSQL HA
After=network.target etcd.service
Wants=etcd.service

[Service]
Type=simple
User=postgres
Group=postgres
ExecStart=/usr/local/bin/patroni /etc/patroni/patroni.yml
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
```

**`ExecStart` 路径**：`which patroni` 确认，`pip3 install` 通常装在 `/usr/local/bin/patroni`。

```bash
sudo mkdir -p /var/run/postgresql && sudo chown postgres:postgres /var/run/postgresql
```

### 第 4 步：先起一台（它会初始化主库）

```bash
sudo systemctl enable --now patroni
sleep 30
sudo journalctl -u patroni -n 40 --no-pager | grep -Ei "leader|promoted|initialized"
# 预期：出现 "I am the leader" 或 "promoted"
```

```bash
patronictl -c /etc/patroni/patroni.yml list
# 预期：pg1 | Leader | running
```

**卡在 `starting` 不 promoted**：看日志里 etcd 连接是否失败、`data_dir` 权限是否对、`bin_dir` 是否错。

### 第 5 步：再起另外两台（自动 clone 主库）

```bash
# pg2、pg3 各自执行
sudo systemctl enable --now patroni
sleep 60

patronictl -c /etc/patroni/patroni.yml list
# 预期：
# +-----+----------+------------+--------+---------+
# | pg1 | Leader   | running    | 192...  |         |
# | pg2 | Replica  | streaming  | 192...  |         |
# | pg3 | Replica  | streaming  | 192...  |         |
```

**从库一直 `creating replica`**：复制用户密码不一致，或 `pg_hba` 没放行网段。

## 四、动手 C：HAProxy 读写分离 + 切换演练

### 第 1 步：HAProxy 配置

```bash
sudo dnf install -y haproxy 2>/dev/null || sudo apt install -y haproxy

sudo tee /etc/haproxy/haproxy.cfg >/dev/null <<'EOF'
global
    maxconn 1000

defaults
    mode tcp
    timeout connect 5s
    timeout client  300s
    timeout server  300s

listen stats
    bind *:7000
    mode http
    stats enable
    stats uri /

# 写：只指向主库（Patroni 会给从库打上 noloadbalance/role 标签）
listen pg_write
    bind *:5000
    option httpchk OPTIONS /primary
    http-check expect status 200
    default-server inter 3s fall 3 rise 2
    server pg1 192.168.56.21:5432 check port 8008
    server pg2 192.168.56.22:5432 check port 8008
    server pg3 192.168.56.23:5432 check port 8008

# 读：主从都指
listen pg_read
    bind *:5001
    option httpchk OPTIONS /replica
    http-check expect status 200
    default-server inter 3s fall 3 rise 2
    server pg1 192.168.56.21:5432 check port 8008
    server pg2 192.168.56.22:5432 check port 8008
    server pg3 192.168.56.23:5432 check port 8008
EOF

sudo systemctl enable --now haproxy
```

**核心是 `/primary` 与 `/replica` 两个健康检查路径**：Patroni 的 REST API 会按当前角色返回 200，HAProxy 据此只把写流量打到主库。

```bash
curl -s http://192.168.56.21:8008/primary -o /dev/null -w '%{http_code}\n'
# 预期：200（在主库上）；在从库上访问应返回 503
```

### 第 2 步：通过 HAProxy 验证读写

```bash
psql -h 192.168.56.21 -p 5000 -U postgres -c "CREATE TABLE IF NOT EXISTS demo(id int primary key, v text);"
# 预期：CREATE TABLE

psql -h 192.168.56.21 -p 5000 -U postgres -c "INSERT INTO demo VALUES (1,'a') RETURNING id;"
# 预期：1

psql -h 192.168.56.21 -p 5001 -U postgres -c "SELECT count(*) FROM demo;"
# 预期：1（从库能读到）
```

**5000 连不上 / 一直重连**：所有节点的 8008 都没返回 200，检查 Patroni 是否 running。

### 第 3 步：演练自动切换

```bash
patronictl -c /etc/patroni/patroni.yml list
# 记下当前 Leader 是谁
```

**方式一：模拟主库宕机**

```bash
# 在主库那台执行
sudo systemctl stop patroni
```

```bash
# 在任意一台观察，30–60 秒内应看到新 Leader
watch -n 3 'patronictl -c /etc/patroni/patroni.yml list'
# 预期：原 Replica 变成 Leader，状态 running
```

```bash
# 验证写还能进
psql -h 192.168.56.21 -p 5000 -U postgres -c "INSERT INTO demo VALUES (2,'b') RETURNING id;"
# 预期：2
```

**方式二：手动计划内切换（更常用）**

```bash
patronictl -c /etc/patroni/patroni.yml switchover --candidate pg2 --force
# 预期：交互确认后，pg2 变 Leader，pg1 变 Replica
```

### 第 4 步：原主回归

```bash
# 在原主库那台重新启动
sudo systemctl start patroni
sleep 40
patronictl -c /etc/patroni/patroni.yml list
# 预期：原主以 Replica 身份回归，state 是 streaming
```

**原主启动后想抢回 Leader**：Patroni 会用 `pg_rewind` 把原主回滚到分叉点再跟随，这正是 `use_pg_rewind: true` 的作用。看到 `rewind` 字样属正常。

### 第 5 步：接上备份

```bash
# 在主库执行一次逻辑备份
PGPASSWORD='ChangeMe-2026' pg_dump -h 192.168.56.21 -p 5000 -U postgres -Fc -d postgres -f /tmp/pg-$(date +%F).dump
ls -lh /tmp/pg-*.dump
# 预期：文件存在，几 MB

# 恢复验证（建个新库导进去）
PGPASSWORD='ChangeMe-2026' createdb -h 192.168.56.21 -p 5000 -U postgres restore_test
PGPASSWORD='ChangeMe-2026' pg_restore -h 192.168.56.21 -p 5000 -U postgres -d restore_test /tmp/pg-*.dump
PGPASSWORD='ChangeMe-2026' psql -h 192.168.56.21 -p 5000 -U postgres -d restore_test -c "SELECT count(*) FROM demo;"
# 预期：2
```

**高可用不等于备份**：切换能救"机器挂了"，但救不了"误删表"。两条线都要有。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `patronictl list` 报连不上 | etcd 不通或 `namespace` 不一致 | `etcdctl endpoint health` |
| 一直 `starting` | `bin_dir` 错 / `data_dir` 权限 | `journalctl -u patroni` |
| 从库 `creating replica` 卡住 | 复制密码或 `pg_hba` 不对 | 主库 `pg_stat_replication` |
| 切换后应用连不上 | HAProxy 健康检查未生效 | `curl :8008/primary` 状态码 |
| 两边都能写（脑裂） | etcd 分区后各自认为自己是主 | 检查 etcd 集群是否健康 |
| 写入变慢 | 同步复制等待从库 | `pg_stat_replication` 的 `sync_state` |
| 原主回归失败 | `pg_rewind` 缺权限或未开 | 日志里搜 `rewind` |
| `pg_basebackup` 失败 | 复制槽满 / 磁盘不足 | `max_replication_slots`、`df -h` |

## 六、五个坑

1. **让系统自带 PG 先跑起来**
   现象：Patroni 启动报数据目录已存在/版本不符。
   怎么避免：装完先 stop + disable，并清空默认 data 目录。

2. **`bin_dir` 用默认值**
   现象：日志报 `postgres binary not found`。
   怎么避免：按发行版填对路径，先 `ls` 确认存在。

3. **etcd 只起一台**
   现象：Patroni 起来了但永远无法选主/切换。
   怎么避免：三台 etcd 都起，`member list` 确认 3 个 started。

4. **以为切换就万事大吉**
   现象：误删表后照样无法恢复。
   怎么避免：高可用 + 定期备份 + 恢复演练，三件套缺一不可。

5. **同步复制没设超时**
   现象：一个从库卡住，主库写入全堵。
   怎么避免：`synchronous_node_count: 1`，并监控 `pg_stat_replication` 的延迟。

## 七、本章要点与练习

**要点**

- etcd 是仲裁者，Patroni 是执行者，HAProxy 是流量入口，三者职责不同；
- 切换靠 etcd 锁，不是靠"谁快"；etcd 挂了 Patroni 进入保护态；
- `/primary`、`/replica` 两个健康检查端点是读写分离的关键；
- 原主回归靠 `pg_rewind` 回滚分叉；
- 高可用 ≠ 备份，必须两条线都有。

**练习**

1. 完成三节点部署，`patronictl list` 看到一主两从。
2. 用 `switchover` 做主从切换，记录耗时并验证写入不中断。
3. 直接 `systemctl stop patroni` 模拟宕机，观察自动切换与 HAProxy 流量迁移。
4. 停掉一台 etcd，观察集群是否仍能工作；再停第二台，观察 Patroni 行为。
5. 写一个 cron 每天 `pg_dump` 并保留 7 天，实际演练一次恢复。
