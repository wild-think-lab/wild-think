---
title: Alertmanager 速查
summary: 路由分组、抑制静默、模板与高可用，interval 与 inhibit 生效条件，告警噪音治理。
group: 监控与日志
order: 3
tags: [Alertmanager, Prometheus, 告警]
---

### 告警路径与基础配置

```
Prometheus rule 触发 → alertmanager → route 匹配 → group 分组 → silence/inhibit → receiver
```

理解这条路径，才能判断"为什么没收到"：规则没触发、没匹配路由、被静默/抑制、还是接收器发失败。

```yaml
global:
  resolve_timeout: 5m
  smtp_smarthost: 'smtp.example.com:587'
  smtp_from: 'alerts@example.com'
  smtp_auth_username: 'alerts@example.com'
  smtp_auth_password: 'xxx'

route:
  receiver: 'default'
  group_by: ['alertname', 'cluster', 'service']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h

receivers:
- name: 'default'
  email_configs:
  - to: 'oncall@example.com'
```

### 路由树与分组

```yaml
route:
  receiver: default
  routes:
  - matchers: ['severity="critical"']
    receiver: pager
    group_wait: 10s
    repeat_interval: 1h
    routes:
    - matchers: ['service="payment"']
      receiver: payment-team
  - matchers: ['severity=~"info|warning"']
    receiver: slack-low
```

路由规则：`matchers` 用 `=` / `!=` / `=~` / `!~`；从根往下匹配，默认第一个匹配的 route 生效，写了 `continue: true` 才继续匹配兄弟节点（一条告警同时发多渠道）。

分组按"根因维度"：按 instance 分把一个节点的问题一起发，按 service 分把一个服务的问题一起发；不要按 `instance + alertname` 分，会拆出大量小分组造成告警风暴。

### 常用组合

```bash
# ① 维护窗口静默：先加静默，结束后过期
amtool silence add alertname="HighCPU" --duration=2h --comment="known issue"
amtool silence query
amtool silence expire <id>

# ② 抑制配置：同主机 NodeDown 时压住资源类告警
#    见下方 inhibit_rules 片段

# ③ 通知失败排查：看日志、失败计数、再发测试告警
journalctl -u alertmanager -n 100
curl -s localhost:9093/api/v2/status | jq '.data'
amtool alert add alertname=Test severity=critical --annotation=description=test

# ④ 统计告警量，按 alertname 排 Top10 找噪音
curl -s localhost:9093/api/v2/alerts \
  | jq -r '.[].labels.alertname' | sort | uniq -c | sort -rn | head
```

```yaml
# inhibit_rules：equal 里的标签必须两边都相等才抑制
inhibit_rules:
- source_matchers: ['alertname="NodeDown"']
  target_matchers: ['alertname=~"HighCPU|HighMemory|DiskFull"']
  equal: ['instance']
```

### 输出怎么读

- **三个 interval**：`group_wait` 新告警攒一批等多久再发；`group_interval` 同组并入新告警后多久再发；`repeat_interval` 持续未恢复多久重复提醒。`group_wait` 太短一条一发成风暴；`repeat_interval` 太短骚扰，太长真出事没人管。
- **inhibit 生效条件**：source 告警与 target 告警在 `equal` 列出的标签上取值必须相等；`equal` 写错或两边缺标签，抑制就不生效。常用抑制对：NodeDown 抑制该节点资源告警，ServiceDown 抑制该服务延迟/错误率告警，ClusterDown 抑制集群内全部告警。
- **通知失败计数**：status 接口里 `notifications.failed` 持续增长，按 SMTP 认证、webhook 有效性、出口网络、模板字段四段排查。
- **静默 vs 抑制**：静默是人为临时屏蔽（维护窗口），抑制是规则自动屏蔽（告警间依赖关系）。
- **告警预算**：每人每天收到的有效告警应控制在个位数；超过这个量人会开始忽略告警，等于监控失效。治理顺序是先删噪音规则、再用抑制合并同根因、给每条保留告警补 runbook。
- **`send_resolved`**：接收器打开后告警恢复也会通知；只发 firing 会让值班以为问题还在持续，恢复通知是闭环的一部分。

### 模板与高可用

```yaml
receivers:
- name: slack
  slack_configs:
  - api_url: 'https://hooks.slack.com/...'
    channel: '#alerts'
    title: '{{ .Status | toUpper }} {{ .CommonLabels.alertname }}'
    text: |
      {{ range .Alerts }}
      *{{ .Annotations.summary }}*
      {{ .Annotations.description }}
      实例: {{ .Labels.instance }}
      {{ end }}
```

模板常用变量：`.Status`、`.CommonLabels`、`.CommonAnnotations`、`.Alerts`、`.ExternalURL`（回到 Alertmanager 的链接）。邮件接收器记得开 `send_resolved: true`，恢复也要通知。

高可用集群：

```bash
alertmanager \
  --cluster.listen-address=0.0.0.0:9094 \
  --cluster.peer=am2:9094 --cluster.peer=am3:9094
```

集群同步静默与通知状态避免双发，单点挂掉另一台接管；Prometheus 要把所有 Alertmanager 实例都配上。

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 告警没收到 | 规则触发 → route 匹配 → silence/inhibit | 逐层定位，别直接怀疑接收器 |
| 同根因刷屏 | `group_by` 与 inhibit_rules | 分组维度太碎或缺抑制规则 |
| 通知一直失败 | status 的 `notifications.failed` | 认证/webhook/网络/模板字段四段排查 |
| 重复提醒太频 | `repeat_interval` | 调长到业务可接受的重复周期 |
| 双实例双发 | Prometheus 与集群对等配置 | 集群未正确组网或只配了单实例 |

### 五个坑

1. **`equal` 标签写错抑制失效**：source 与 target 缺该标签或取值不一致时不会抑制；配完要用测试告警验证，不能只看配置写对。
2. **静默当成长期方案**：维护窗口结束应及时 expire；长期挂静默会把真实告警一起压住，等于监控失明。
3. **模板引用了不存在的字段**：`.Annotations.xxx` 或 `.Labels.xxx` 字段缺失会渲染报错，导致整条通知发不出去；模板字段要对应规则实际标注。
4. **critical 走低噪渠道**：电话/短信 pager 只留给 critical，warning/info 进 Slack/邮件；渠道错配会让真正紧急的告警被淹没。
5. **告警无 runbook**：收到也不知道做什么的告警是噪音；要么补处置手册链接，要么删掉。告警疲劳比漏告警更常见。
