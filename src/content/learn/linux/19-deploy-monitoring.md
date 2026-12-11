---
title: 第 19 章 · 监控与日志：Prometheus 最小链路 + logrotate（手把手）
module: 熟练篇
summary: 从建用户、解包、写 systemd 单元开始，一步一步把 node_exporter → Prometheus → 告警规则 → Alertmanager 跑通，再配 logrotate 防日志写满。
minutes: 85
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

## 一、先弄懂：监控到底在监控什么

**一句话**：监控就是"有人替你每 15 秒看一眼机器，不对劲就喊你"。

**最小链路四个角色**（缺一个就看不到告警）：

| 角色 | 干什么 | 本章用谁 |
| --- | --- | --- |
| 采集器 | 把指标变成 HTTP 页面上的数字 | node_exporter（9100 端口） |
| 存储 + 抓取 | 定时去拉、存起来、能查询 | Prometheus（9090 端口） |
| 规则引擎 | 判断"up == 0 持续 2 分钟"就产生告警 | Prometheus 自带 rules |
| 通知 | 去重、分组、发到邮箱/IM | Alertmanager（9093 端口） |

**两个必须理解的概念**：

- **拉模型（pull）**：Prometheus 主动去采集器拉数据，而不是采集器推。所以"采集器挂了"本身就是一条指标 `up == 0`，这是它比推模型更可靠的地方。
- **时间序列**：一条数据 = 指标名 + 标签 + 时间戳 + 值。标签乱加会导致"基数爆炸"，把内存吃光。

**日志这边**：`logrotate` 是"给日志按天切段、压缩、只留 N 份"的工具。它不解决"日志太多"，只解决"日志无限长把磁盘写满"。

## 二、动手 A：node_exporter（采集端）

### 第 1 步：建专用用户与目录

```bash
useradd --no-create-home --shell /sbin/nologin prometheus
mkdir -p /etc/prometheus /var/lib/prometheus /var/log/prometheus
chown -R prometheus:prometheus /etc/prometheus /var/lib/prometheus /var/log/prometheus
```

监控组件不要用 root 跑：它监听端口、读系统指标，权限已经足够，没必要给全机权限。

### 第 2 步：下载解包（版本号按实际最新替换）

```bash
cd /tmp
curl -LO https://github.com/prometheus/node_exporter/releases/download/v1.8.2/node_exporter-1.8.2.linux-amd64.tar.gz
tar -xzf node_exporter-1.8.2.linux-amd64.tar.gz
install -m 755 node_exporter-1.8.2.linux-amd64/node_exporter /usr/local/bin/
node_exporter --version
# 预期：node_exporter, version 1.8.2
```

GitHub 下载慢时，可换成公司内网镜像或先在本机下好再 `scp` 上去；**别用来源不明的二进制**。

### 第 3 步：写 systemd 单元

```bash
cat > /etc/systemd/system/node_exporter.service <<'EOF'
[Unit]
Description=node_exporter
After=network-online.target

[Service]
User=prometheus
Group=prometheus
ExecStart=/usr/local/bin/node_exporter --web.listen-address=:9100
Restart=always
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now node_exporter
systemctl status node_exporter --no-pager | head -5
# 预期：active (running)
curl -s http://127.0.0.1:9100/metrics | head -5
# 预期：以 # HELP 开头的指标文本
```

### 第 4 步：只让 Prometheus 访问 9100

```bash
firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="10.0.0.10/32" port port="9100" protocol="tcp" accept'
firewall-cmd --reload
```

9100 暴露的是整机指标（进程、磁盘、网络），不该对办公网随便开放。

## 三、动手 B：Prometheus（抓取 + 存储 + 规则）

### 第 1 步：解包并写主配置

```bash
cd /tmp
curl -LO https://github.com/prometheus/prometheus/releases/download/v2.53.0/prometheus-2.53.0.linux-amd64.tar.gz
tar -xzf prometheus-2.53.0.linux-amd64.tar.gz
install -m 755 prometheus-2.53.0.linux-amd64/prometheus /usr/local/bin/
install -m 755 prometheus-2.53.0.linux-amd64/promtool /usr/local/bin/
install -m 644 prometheus-2.53.0.linux-amd64/prometheus.yml /etc/prometheus/prometheus.yml
```

把 `/etc/prometheus/prometheus.yml` 改成：

```yaml
global:
  scrape_interval: 15s
  evaluation_interval: 15s

rule_files:
  - /etc/prometheus/rules/*.yml

alerting:
  alertmanagers:
    - static_configs:
        - targets: ['127.0.0.1:9093']

scrape_configs:
  - job_name: 'prometheus'
    static_configs:
      - targets: ['127.0.0.1:9090']
  - job_name: 'node'
    static_configs:
      - targets: ['10.0.0.10:9100']
```

`scrape_interval` 15 秒是常见折中：太密会让存储涨得快，太疏会让告警迟钝。

### 第 2 步：校验配置再启动

```bash
promtool check config /etc/prometheus/prometheus.yml
# 预期：SUCCESS: ... found 0 errors
cat > /etc/systemd/system/prometheus.service <<'EOF'
[Unit]
Description=prometheus
After=network-online.target

[Service]
User=prometheus
Group=prometheus
ExecStart=/usr/local/bin/prometheus \
  --config.file=/etc/prometheus/prometheus.yml \
  --storage.tsdb.path=/var/lib/prometheus \
  --storage.tsdb.retention.time=15d \
  --web.listen-address=127.0.0.1:9090
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now prometheus
```

`--web.listen-address=127.0.0.1:9090`：Prometheus 的 Web 界面没有认证，**默认只绑本机**，要看就用 SSH 隧道或前置 Nginx 加认证。

### 第 3 步：验证"抓到了"

```bash
curl -s http://127.0.0.1:9090/-/healthy
# 预期：Prometheus Server is Healthy.
curl -s 'http://127.0.0.1:9090/api/v1/query?query=up' | grep -o '"value":\[[^]]*\]'
# 预期：两条结果，值都是 "1"（1 = 目标在线）
```

值出现 `0` 说明 Prometheus 连不上采集器：先 `curl http://10.0.0.10:9100/metrics` 从 Prometheus 机器测一遍。

### 第 4 步：写一条告警规则

```bash
mkdir -p /etc/prometheus/rules
cat > /etc/prometheus/rules/node.yml <<'EOF'
groups:
  - name: node-basic
    rules:
      - alert: InstanceDown
        expr: up == 0
        for: 2m
        labels:
          severity: critical
        annotations:
          summary: "实例 {{ $labels.instance }} 已下线"
          description: "已持续 2 分钟无法抓取，检查进程与 9100 端口。"
      - alert: DiskWillFill
        expr: (node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay"}) < 0.15
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.mountpoint }} 剩余空间低于 15%"
EOF
promtool check rules /etc/prometheus/rules/node.yml
# 预期：SUCCESS: 2 rules found
systemctl reload prometheus
# 若 reload 未生效，用 systemctl restart prometheus
```

`for: 2m` 是防抖：瞬时抖动不告警，持续两分钟才报，避免半夜被一次网络重传叫醒。

### 第 5 步：Alertmanager 接住告警

```bash
cd /tmp
curl -LO https://github.com/prometheus/alertmanager/releases/download/v0.27.0/alertmanager-0.27.0.linux-amd64.tar.gz
tar -xzf alertmanager-0.27.0.linux-amd64.tar.gz
install -m 755 alertmanager-0.27.0.linux-amd64/alertmanager /usr/local/bin/
install -m 755 alertmanager-0.27.0.linux-amd64/amtool /usr/local/bin/
mkdir -p /etc/alertmanager /var/lib/alertmanager
chown -R prometheus:prometheus /etc/alertmanager /var/lib/alertmanager
cat > /etc/alertmanager/alertmanager.yml <<'EOF'
route:
  receiver: 'default'
  group_by: ['alertname']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h

receivers:
  - name: 'default'
    webhook_configs:
      - url: 'http://10.0.0.30:8060/alert'
EOF
amtool check-config /etc/alertmanager/alertmanager.yml
# 预期：SUCCESS
```

`webhook` 先指向任意一个能收 POST 的地址（没有就先起个 `python3 -m http.server` 之外的小服务，或临时留空只验证配置）。`group_wait` 30 秒是为了把同一批告警合并成一条，别让手机响十次。

```bash
cat > /etc/systemd/system/alertmanager.service <<'EOF'
[Unit]
Description=alertmanager
After=network-online.target
[Service]
User=prometheus
Group=prometheus
ExecStart=/usr/local/bin/alertmanager --config.file=/etc/alertmanager/alertmanager.yml --storage.path=/var/lib/alertmanager --web.listen-address=127.0.0.1:9093
Restart=always
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now alertmanager
curl -s http://127.0.0.1:9093/-/healthy
# 预期：OK
```

### 第 6 步：制造一次真告警

```bash
systemctl stop node_exporter
sleep 150
curl -s http://127.0.0.1:9090/api/v1/alerts | head -20
# 预期：出现 InstanceDown，state 为 firing
systemctl start node_exporter
```

亲眼看它从 `pending` 变 `firing`，再恢复成 `inactive`，你才算真的会配告警。

## 四、动手 C：logrotate 防日志写满磁盘

### 第 1 步：写一条轮转规则

```bash
cat > /etc/logrotate.d/demo <<'EOF'
/var/log/demo/*.log {
    daily
    rotate 7
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
}
EOF
```

逐项：`daily` 每天切、`rotate 7` 留 7 份、`compress` 压旧文件、`delaycompress` 最新一份先不压（正在写）、`missingok` 文件不存在不报错、`notifempty` 空文件不切、`copytruncate` 复制后清空原文件（适合不会自己重开日志的程序）。

### 第 2 步：先调试，别直接等凌晨

```bash
logrotate -d /etc/logrotate.d/demo
# 预期：打印 "considering log /var/log/demo/xxx.log" 等决策过程，不实际执行
logrotate -f /etc/logrotate.d/demo
# 预期：立即执行一次，目录里出现 .1 文件
ls -l /var/log/demo
```

### 第 3 步：确认系统定时器在跑

```bash
systemctl list-timers logrotate.timer --no-pager
# 预期：NEXT 显示下一次执行时间；没有就 systemctl enable --now logrotate.timer
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `up == 0` | 采集器没起 / 9100 未放行 / 目标地址错 | `systemctl status node_exporter`、`curl 目标:9100/metrics` |
| Prometheus 启动即退 | 配置语法错、数据目录权限不对 | `journalctl -u prometheus -n 50`、`promtool check config` |
| 查询有数据但告警不触发 | 规则文件没被 `rule_files` 匹配、`for` 未到 | `/api/v1/rules`、`promtool check rules` |
| 告警 firing 但收不到通知 | Alertmanager 地址错、webhook 不可达 | `/api/v1/alertmanagers`、Alertmanager 日志 |
| 磁盘被监控数据吃满 | retention 太长 / 抓取目标太多 | `du -sh /var/lib/prometheus`、`--storage.tsdb.retention.time` |
| 日志没轮转 | logrotate 规则路径不匹配、timer 没跑 | `logrotate -d` 输出、`systemctl list-timers` |
| 轮转后程序还在写旧句柄 | 用了 `copytruncate` 但程序自己会重开日志 | 改用 `create` + `postrotate` 发信号 |
| 指标基数爆炸、内存飙升 | 标签里放了 IP/URL 等无限值 | `/api/v1/status/tsdb`、检查 relabel 配置 |

## 六、五个坑

1. **把 9090/9100 对公网开放**
   现象：监控数据被人随便看，甚至被写入垃圾指标。
   原因：Prometheus 无认证。
   怎么避免：只绑 127.0.0.1，外部通过 SSH 隧道或带认证的反代访问。

2. **告警没有 `for`**
   现象：网络抖一下就半夜响铃，最后大家都把告警静音。
   怎么避免：所有告警都设 `for`，按业务容忍度定 2–10 分钟。

3. **只配采集不配保留期**
   现象：跑三个月磁盘满，Prometheus 自己挂掉。
   怎么避免：显式 `--storage.tsdb.retention.time=15d`，并监控它自己。

4. **logrotate 用 `copytruncate` 却不理解代价**
   现象：切分瞬间可能丢几行日志；或程序句柄错乱。
   怎么避免：能重开日志的程序用 `create` + `postrotate kill -HUP`；不能重开的才用 `copytruncate`。

5. **只监控机器，不监控"业务能不能用"**
   现象：CPU、内存全绿，用户却打不开页面。
   怎么避免：加黑盒探针（HTTP 状态码、证书到期、接口耗时），机器指标只是第一层。

## 七、本章要点与练习

**要点**

- 链路四角色：exporter → Prometheus → 规则 → Alertmanager，缺一环就没有通知。
- 拉模型让 `up == 0` 天然成为"目标挂了"的指标。
- 所有配置先 `promtool` / `amtool` 校验，再 reload。
- 告警要有 `for` 防抖，通知要分组去重。
- 日志轮转用 `logrotate -d` 先调试，再交给 timer。

**练习**

1. 把 `scrape_interval` 改成 60s，观察 `up` 的变化延迟，说明为什么告警不能设得太灵敏。
2. 给 `DiskWillFill` 加一条 `node_filesystem_*` 的标签过滤，只监控 `/` 与 `/data`。
3. 给 `/var/log/demo` 配 7 天轮转，用 `logrotate -f` 连续执行两次，确认 `.1`、`.2.gz` 的生成顺序。
