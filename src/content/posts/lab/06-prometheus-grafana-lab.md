---
title: 实验报告：Prometheus + Grafana + node_exporter 全家桶
description: 按执行、期望、失败排查的体例，部署主机采集器、配抓取与告警、接可视化看板和告警路由，停采验证告警触发与恢复。
date: 2022-07-18
tags: [监控,Prometheus,实验]
---

### 起因：把采集、存储、展示、告警跑成一个可验证的闭环

组件都装了却不知道每步该看到什么，是监控栈搭不起来的常见原因。本实验在监控机和被监控机上，按执行命令、期望输出、失败看哪里的体例，依次部署 node_exporter、配 Prometheus 抓取与规则、接 Alertmanager、Grafana 加数据源并导入看板，最后停采集器验证告警触发与恢复。本篇只写步骤与验证点，参数解释另篇；先确认时钟同步、端口未占用。

### 部署 node_exporter：执行、期望与失败排查

被监控机上下载二进制、建专用用户、装到 `/usr/local/bin`，再用 systemd 单元托管，监听 9100 端口。执行安装命令后，启动服务并访问本机 metrics 端点，期望能看到一堆 `node_` 开头的指标文本；拿不到输出就先查进程状态、端口监听和防火墙。

```bash
useradd --no-create-home --shell /usr/sbin/nologin node_exporter
curl -LO https://github.com/prometheus/node_exporter/releases/download/v1.9.0/node_exporter-1.9.0.linux-amd64.tar.gz
tar xf node_exporter-1.9.0.linux-amd64.tar.gz
install -m 0755 node_exporter-1.9.0.linux-amd64/node_exporter /usr/local/bin/
systemctl daemon-reload && systemctl enable --now node_exporter
curl -s localhost:9100/metrics | head -5
```

```ini
# /etc/systemd/system/node_exporter.service
[Unit]
Description=Node Exporter
After=network.target

[Service]
User=node_exporter
ExecStart=/usr/local/bin/node_exporter --collector.systemd --collector.processes --web.listen-address=:9100
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

期望：`curl localhost:9100/metrics` 返回 200 和指标文本，systemd 状态为 active。失败时看哪里：进程没起来查单元日志；端口不通用 `ss -lntp` 确认监听地址；端点非 200 检查监听参数和防火墙。`--collector.systemd` 能采到服务单元状态，对"机器还在但服务挂了"的判断有用。前置先跑 `timedatectl` 确认时钟同步，时间偏差过大会导致抓取和图表异常。

### Prometheus 抓取配置与规则校验

监控机上解压 Prometheus，建数据目录和专用用户，在 `prometheus.yml` 里配全局抓取间隔、规则文件、Alertmanager 地址和各抓取任务。被监控机 node_exporter 作为一个 job，demo 服务作为另一个 job。改完配置先用官方校验工具分别检查配置与规则语法，再启动或 reload。

```yaml
global:
  scrape_interval: 15s
  evaluation_interval: 15s

rule_files:
  - rules/*.yml

alerting:
  alertmanagers:
  - static_configs:
    - targets: ['127.0.0.1:9093']

scrape_configs:
  - job_name: node
    static_configs:
      - targets: ['192.168.1.31:9100']
        labels: { env: lab }
  - job_name: demo-api
    metrics_path: /metrics
    static_configs:
      - targets: ['192.168.1.31:8080']
```

```yaml
# /opt/prometheus/rules/node.yml
groups:
- name: node
  rules:
  - alert: HostDown
    expr: up{job="node"} == 0
    for: 2m
    labels: { severity: page }
    annotations:
      summary: "主机 {{ $labels.instance }} 失联"
```

```bash
promtool check config /opt/prometheus/prometheus.yml
promtool check rules /opt/prometheus/rules/node.yml
```

期望：两条校验都报成功，无语法和类型错误；启动后 targets 页面对应实例为 UP。失败时看哪里：校验报错按提示改缩进或表达式；target DOWN 先测端口连通和 metrics 路径，再查时间同步。带 `--web.enable-lifecycle` 启动后，改配置可 `curl -X POST localhost:9090/-/reload` 热加载，不必重启进程。

### Alertmanager 最小路由

Alertmanager 负责把 Prometheus 发来的告警分组、等待、重复发送和去重。最小配置定义一个默认 receiver，按告警名和实例分组，设置分组等待、分组间隔和重复间隔，实验环境用 webhook 接一个本地接收器把告警打进日志，生产再换企业微信、飞书或邮件通道。

```yaml
# /etc/alertmanager/alertmanager.yml
route:
  receiver: default
  group_by: [alertname, instance]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h

receivers:
- name: default
  webhook_configs:
  - url: http://127.0.0.1:8060/hook
    send_resolved: true
```

期望：Prometheus 规则触发后，告警能推到 Alertmanager 并被接收器收到，恢复时能收到 resolved 通知。失败时看哪里：Alertmanager 地址在 Prometheus 配置里是否可达，webhook 端口是否监听，路由 receiver 名称是否对得上。分组和重复间隔只影响通知节奏，不决定告警是否产生。

### Grafana 数据源与看板导入

Grafana 可用容器启动，开放 3000 端口。登录后添加 Prometheus 类型数据源，地址指向监控机的 9090；再导入 node_exporter 官方看板。自建业务面板时写 PromQL 查询请求量、P99 延迟、错误率和可用性。

```promql
sum by (path) (rate(http_requests_total[5m]))
histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))
node_load1
```

期望：数据源测试通过，导入的看板能出主机 CPU、内存、磁盘曲线；控制台查 `node_load1` 有非空结果。失败时看哪里：容器里的 Grafana 访问宿主机不能写 localhost，要用宿主机 IP 或容器到宿主的别名；图为空先核对时间范围和时区，再确认数据源地址可达。导入看板后选对节点实例变量，避免多个实例混在一起。

### 故障注入验证与排障

闭环最后一步故意制造故障：停掉 node_exporter，等规则 `for` 时长过后看告警是否触发，再重新启动验证告警恢复。把每个验证项、命令和期望结果对应起来，判断监控栈是否真正可用，而不只是组件在跑。

| 验证项 | 操作方法 | 期望结果 |
| --- | --- | --- |
| 抓取正常 | 查 targets 接口或页面 | 各实例 target 为 UP |
| 指标有值 | 控制台查 `node_load1` | 返回序列且有曲线 |
| 规则生效 | Alerts 页面查看 | 规则处于 Pending 或 Firing |
| 告警触发 | 停掉 node_exporter 等待 | 2 分钟后 Alertmanager 收到告警 |
| 告警恢复 | 重新启动采集器 | 收到 resolved 通知 |

```bash
systemctl stop node_exporter
sleep 130
curl -s localhost:9093/api/v2/alerts | jq '.[].labels.alertname'
```

常见排障：target DOWN 先 `nc -vz` 测端口、`curl` 看 metrics 路径、`timedatectl` 对时钟；图为空查数据源地址、时间范围和时区；告警不触发检查 `for` 是否过长、`expr` 是否恒为假、路由是否匹配。Prometheus 内存随序列基数增长，高基数指标会拖垮存储，不要把 user_id、request_id 这类高基 Cardinality 值放进 label。

### 本章要点

- 实验体例按执行命令、期望输出、失败看哪里推进，每步可独立验证
- node_exporter 用二进制加 systemd 托管，端点返回指标文本即正常，失败查进程、端口、路径和时钟
- Prometheus 配抓取任务和规则，上线前分别校验配置文件与规则文件语法，热加载靠 reload 接口
- Alertmanager 负责分组、等待和重复通知，最小配置接一个 webhook 接收器，生产再换正式通道
- Grafana 加 Prometheus 数据源并导入 node_exporter 看板，容器内访问宿主机用 IP 或宿主别名
- 停采集器验证告警触发与恢复，排障依次查端口、路径、时钟、表达式和路由，控制 label 基数避免内存上涨
