---
title: 实验：Alertmanager 告警链路，从规则触发到收到通知
description: 走通规则校验、Alertmanager 路由与 webhook 通知，amtool 造告警，分段定位触发到落地的链路。
date: 2024-11-18
tags: [实验, Prometheus, 告警, Alertmanager]
---

### 起因：CPU 飙满了，值班群里却一条通知都没有

一次演练故意把节点 CPU 打高，Prometheus 界面上规则已经变红，通知渠道却安安静静。链路拆开看：规则触发、Alertmanager 接收、分组路由、webhook 发出，任何一环断掉都会表现为"没收到通知"。这个实验把整条链路搭一遍，并练会分段定位断在哪一环。

### 准备：规则目录与 Alertmanager 组件

实验环境一台机器跑 Prometheus，同一台起 Alertmanager，另外准备一个本地 webhook 接收服务（可以是几行 Python 或 Node 的 HTTP 服务，打印收到的 JSON）。规则文件统一放在 `/etc/prometheus/rules/`，Prometheus 配置里通过 `rule_files` 引入。

```text
Prometheus 2.x 以上，Alertmanager 0.2x 以上
规则目录：/etc/prometheus/rules/
通知目标：127.0.0.1:9099 的本地 webhook
端口：9090 Prometheus，9093 Alertmanager，9099 webhook
```

### 操作一：写告警规则并用 promtool 校验

规则文件按组写，每条规则有 `alert` 名称、`expr` 表达式、`for` 持续时长和标签。`for` 表示指标满足条件持续多久才进入触发状态，避免瞬时抖动就报。

```yaml
groups:
  - name: node-alerts
    rules:
      - alert: HighCpuUsage
        expr: 100 - (avg by(instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100) > 80
        for: 2m
        labels:
          severity: warning
        annotations:
          summary: "CPU 使用率超过 80%"
          instance: "{{ $labels.instance }}"
```

保存后先做静态校验，再 reload Prometheus：

```bash
promtool check rules /etc/prometheus/rules/node.yml
curl -s -X POST http://127.0.0.1:9090/-/reload
```

怎么验证生效：`promtool` 退出码为 0 且列出规则名；Prometheus 规则页面能看到 `HighCpuUsage`。

### 操作二：Alertmanager 的 route 与 receiver

Alertmanager 配置分两部分：`route` 决定告警怎么分组、按标签路由到哪个 receiver；`receiver` 定义通知渠道。这里用 webhook 作为接收方，URL 指向本地服务。

```yaml
route:
  receiver: webhook-default
  group_by: ['alertname', 'severity']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h

receivers:
  - name: webhook-default
    webhook_configs:
      - url: 'http://127.0.0.1:9099/hook'
```

`group_wait` 是第一批告警到达后等待多久再发，用来合并同组告警；`group_interval` 是同组新告警的发送间隔；`repeat_interval` 是已发告警重复提醒的周期。配置改完加载，确认 Alertmanager 读到新配置。

### 操作三：手动造一条告警并验证通知落地

等真实指标触发要花时间，实验用 `amtool` 直接向 Alertmanager 塞一条告警，先验证后半段链路：

```bash
amtool alert add HighCpuUsage \
  instance=192.168.56.10:9100 severity=warning \
  summary="CPU 使用率超过 80%"
```

然后看 Alertmanager 里告警状态，再查本地 webhook 服务日志：

```bash
amtool alerts
curl -s http://127.0.0.1:9093/api/v2/alerts | head -c 500
```

webhook 收到 POST 请求、body 里带告警标签和注解，说明 Alertmanager 到通知渠道这一段是通的。怎么验证生效：webhook 服务控制台打印出告警名与实例标签。

### 验证：延迟叠加与分段定位

端到端延迟由几段相加：规则侧 `for` 时长（条件持续多久触发）、Alertmanager `group_wait`（成组等待）、再加通知渠道自身耗时。调长 `for` 可以压抖动，但告警会变慢；调短 `group_wait` 合并效果变差。

| 链路环节 | 正常表现 | 断了怎么查 |
| --- | --- | --- |
| Prometheus 规则触发 | 规则页面出现处于 firing 的告警 | 先 `promtool` 校验表达式，再看指标是否真的满足 |
| Alertmanager 接收 | `amtool alerts` 能看到告警 | 检查 Prometheus 的 Alertmanager 地址配置与 9093 连通性 |
| 路由分组 | 告警按 `group_by` 落到对应 receiver | 核对标签是否匹配 route 的匹配规则 |
| webhook 发出 | 接收服务收到 POST 与 JSON | 看 9099 服务日志、网络策略与 URL 拼写 |

分段验证的顺序就是从上到下：先确认规则 firing，再确认 AM 收到，再确认路由命中，最后确认 webhook 落地。哪一环缺了数据，问题就锁在那一环到上一环之间。

### 本章要点

- 告警规则写在 `rules/*.yml`，上线前用 `promtool check rules` 做静态校验
- `for` 过滤瞬时抖动，`group_wait` 合并同组告警，两段时长叠加成端到端延迟
- `route` 按标签分组并指向 `receiver`，webhook 地址和分组策略在配置里成对出现
- 用 `amtool alert add` 手动造告警，可在不等真实指标的情况下验证后半段链路
- 排障按规则触发、AM 接收、路由命中、通知落地分段查，缺数据的位置就是断点
