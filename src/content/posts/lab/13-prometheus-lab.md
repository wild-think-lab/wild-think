---
title: 实验：Alertmanager 告警链路，从规则触发到收到通知
description: 告警链路实验：规则校验、for 与抑制规则、路由与 webhook，amtool 触发验证通知到人。
date: 2024-11-18
tags: [实验,Prometheus,告警]
---

### 起因：规则触发了，却没人收到通知，链路哪段断了

配置了一条 Prometheus 告警规则，指标已越界，值班群却始终没收到通知。从规则触发到通知到人要经过好几段：规则计算、进入告警状态、发送给 Alertmanager、路由分组、抑制去重、最终经 webhook 或邮件送达。任何一段配置错误或中断，表现都是"没收到通知"。本篇按实验方式走通整条链路：先写规则并校验语法，理解 `for` 与保持窗口，再配路由与抑制，最后用工具主动触发验证通知是否到人。

### 规则文件与 promtool check rules

告警规则写在 YAML 规则文件里，每组规则含 `alert` 名称、`expr` 表达式、`for` 时长与标签注解。改动规则后先用 `promtool check rules` 校验语法与表达式，避免带着配置错误重载。规则加载进 Prometheus 后，可在规则页面查看每条告警的当前状态：inactive、pending、firing。实验时先用一条易触发的表达式（如实例 up 或自定义测试指标），观察状态流转，再换成真实业务规则。

```yaml
# rules/demo-alert.yml 片段
groups:
  - name: demo
    rules:
      - alert: InstanceDown
        expr: up == 0
        for: 1m
        labels:
          severity: critical
        annotations:
          summary: "实例 {{ $labels.instance }} 已下线"
```

```bash
# 校验规则文件语法
promtool check rules rules/demo-alert.yml

# 重载 Prometheus 配置（按部署方式）
# curl -X POST http://localhost:9090/-/reload
```

校验要点：表达式能被 prometheus 解析、标签注解字段完整、`for` 时长合理。规则页面状态一直 pending，检查 `for` 是否过长或表达式未持续满足；状态 firing 但 Alertmanager 无告警，查规则与 Alertmanager 的对接配置。

实验阶段建议先造一条可控的测试指标或使用 `up == 0` 这类易触发表达式，观察状态从 inactive 到 pending 再到 firing 的完整流转，确认规则计算与 `for` 窗口符合预期，再替换成真实业务告警。规则文件改动后重新校验并重载，避免把语法错误带进生产。每条告警的标签（severity、服务、环境）要规范，后续 Alertmanager 路由与抑制都依赖这些标签匹配，标签缺失会导致告警落不到正确渠道。

### for 与 keep_firing_for

`for` 是告警持续满足表达式多久后才进入 firing，用于过滤瞬时抖动，避免短暂波动就发通知。`keep_firing_for` 是告警在表达式不再满足后仍保持 firing 的时间窗口，防止指标反复抖动导致通知频繁弹出与恢复。两者一个管"多久才报"，一个管"好了之后还报多久"。实验时观察：指标越界后先 pending，经过 `for` 变 firing；指标恢复后，在保持窗口内仍显示 firing，超时后转为 resolved。

```yaml
# for 与保持窗口示例
- alert: HighErrorRate
  expr: rate(http_requests_total{status=~"5.."}[5m]) > 0.1
  for: 2m
  keep_firing_for: 5m
  labels:
    severity: warning
```

配置判断：抖动频繁的场景拉长 `for`，减少误报；需要快速响应的硬故障缩短 `for`。`keep_firing_for` 不宜过长，否则恢复通知延迟；也不宜为零，否则边界抖动反复通知。规则页面与 Alertmanager 告警列表对照查看状态时间，验证两个窗口是否按预期生效。

### Alertmanager 路由与 inhibit_rules

Alertmanager 接收告警后按路由树分发：`route` 按标签匹配分组、接收人（receiver）与分组等待时间；`inhibit_rules` 配置抑制关系，例如高级别告警存在时抑制同服务的低级别告警，避免通知轰炸。路由配置包含根路由、子路由匹配规则、分组标签与静默/抑制。告警经分组后合并发送，抑制规则按标签条件匹配生效。

```yaml
# alertmanager.yml 片段
route:
  receiver: default
  group_by: ['alertname', 'severity']
  routes:
    - matchers:
        - severity="critical"
      receiver: oncall-webhook

inhibit_rules:
  - source_matchers: [severity="critical"]
    target_matchers: [severity="warning"]
    equal: ['alertname']
```

配置校验：`amtool check-config` 检查 Alertmanager 配置语法。路由判读：告警落到哪个 receiver，看标签是否匹配对应路由；通知重复或缺失，检查分组标签与匹配条件。抑制规则要限定 `equal` 标签范围，避免误压制需要送达的告警。

### 用 amtool 或 curl 触发验证

链路验证不能只等真实故障，要主动触发。`amtool` 可查询 Alertmanager 当前告警、路由与 silences，也可手动添加测试告警；或直接用 curl 向 Alertmanager API 发送一条测试告警。触发后观察：告警是否进入、路由到哪个 receiver、是否被抑制、通知渠道是否收到。测试告警打完标签便于事后清理。

```bash
# 查看 Alertmanager 当前告警
amtool alerts

# 手动添加一条测试告警
amtool add alert --alertname=TestNotify --severity=warning --annotation=summary="链路测试"

# 或通过 API 发送测试告警
# curl -X POST http://localhost:9093/api/v2/alerts -d @test-alert.json
```

验证要点：amtool 能看到告警，说明已到 Alertmanager；看不到，查 Prometheus 发送对接；看到但对应渠道没消息，查 receiver webhook/邮件配置与网络。测试告警及时静默或删除，避免污染通知。

### 通知到人的链路确认

最终验收标准是值班人真的在约定渠道收到通知。链路各段分别确认：规则表达式可触发、`for` 后进入 firing、告警送达 Alertmanager、路由命中正确 receiver、抑制规则不误压、webhook/邮件/ IM 通道可达且消息内容完整。记录每段验证结果，形成告警链路检查清单。实验结束把测试规则与测试告警清理，保留真实规则与路由配置。

| 链路段 | 验证方式 | 常见中断点 |
| --- | --- | --- |
| 规则计算 | 规则页面看 pending/firing | 表达式不满足、for 过长 |
| 送达 AM | amtool alerts 查看 | Prometheus 未对接 AM |
| 路由分组 | amtool 看 receiver | 标签不匹配路由 |
| 抑制去重 | 核对 inhibit 规则 | 条件过宽误压制 |
| 通知到人 | 实际渠道收消息 | webhook 不通、权限/模板错 |

后续在真实小故障时复核链路：告警从触发到收到通知的延迟、分组与抑制是否符合预期。告警配置改动后重新跑一遍触发验证，确保改动没有打断下游通知。监控 Alertmanager 自身送达失败与重试指标，发现通知积压及时介入。

### 本章要点

- 规则文件先过 `promtool check rules` 校验，规则页面观察 inactive/pending/firing 状态流转
- `for` 控制持续多久才报，过滤抖动；`keep_firing_for` 控制恢复后保持 firing 的窗口，避免反复通知
- Alertmanager 路由按标签分组分发到 receiver，`inhibit_rules` 按条件抑制低级别告警，用 `amtool check-config` 校验
- 用 `amtool add` 或 curl API 主动触发测试告警，分段确认到达、路由、抑制与送达
- 最终验收以值班人在约定渠道收到完整消息为准，测试告警事后清理
- 改动后重跑触发验证，监控 AM 送达失败与重试，形成链路检查清单
