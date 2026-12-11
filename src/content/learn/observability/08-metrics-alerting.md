---
title: SLI / SLO 与错误预算：把“该不该告警”变成可算的
module: 进阶篇
summary: 选 SLI、定 SLO、算错误预算，用燃尽率多窗告警把该不该叫醒人变成可计算的规则。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「observability」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

体检报告里不会只写"身体还行"，而是给血压、心率、血糖一个参考区间，再看指标离区间多远。服务稳定性也一样：先选可测量的指标，定出目标区间，再算出允许出多少错，告警就从"感觉不对"变成算术题。这一章讲阈值告警的失效场景、多窗燃尽率、抖动抑制、路由分组与责任归属；指标类型与抓取在指标地基那一章，这里不展开。

### SLI、SLO、错误预算

```
SLI：能从指标算出的比例，如成功请求占比、延迟达标占比
SLO：给 SLI 定的目标值，如三十天内成功率不低于 99.9%
错误预算：SLO 之外允许不达标的额度 = 总请求量 × 不达标比例
燃尽率：当前错误率相对允许错误率的倍数，越高烧得越快
```

SLI 必须能从现有指标直接算出，算不出先补埋点。SLO 对照两周基线定略紧目标，只覆盖三到五个核心接口。

### 阈值告警的失效场景

```
固定阈值对小流量服务误报：几台请求的偶发错误就越线
对大流量服务漏报：绝对数阈值掩盖比例恶化
单点抖动即触发：没有持续时间，瞬时毛刺就叫醒人
指标维度缺失：没按接口/实例拆分，看不到是哪一部分坏
```

判据：纯阈值适合大盘健康度；核心链路该不该叫醒人，应走 SLO 燃尽率而不是固定错误数。

### 多窗口燃尽率写法

短窗口抓突发高燃尽，长窗口确认不是抖动，两个窗口同时越线才升级；长窗口低燃尽先记待观察。

```promql
# 可用性错误率（5m 短窗 / 1h 长窗各算一次）
sum(rate(http_requests_total{status=~"5.."}[5m]))
  / sum(rate(http_requests_total[5m]))
```

燃尽率 = 当前错误率 / 允许错误率（1 - SLO）；14.4 倍表示预算短时间内烧光，需立即介入。

### for 与 keep_firing_for 抑制抖动

```
for：表达式连续满足多久才触发，过滤瞬时毛刺
keep_firing_for：触发后持续多久才解除，防止边界上下抖动反复跳变
```

判据：`for` 挡开始阶段的抖动，`keep_firing_for` 挡结束阶段的抖动；两者配合避免告警反复开关。

### Alertmanager 路由与分组

```
group_by：按 service/severity 把同类告警聚成一组，避免刷屏
route：按标签路由到不同值班组（P0 电话、P1 工单、低优先级邮件）
inhibit：上游故障触发时抑制其衍生告警，避免连锁轰炸
```

### 告警到人的责任归属

每条告警要有明确接收人与处置角色：哪个服务、谁值班、升级路径、未确认多久升级到上级。判据：告警面板上每条都能指到负责人；只写"请相关人员处理"等于没有归属。

一套合格的告警体系与一套不合格的，差别在 SLI 可算、多窗确认、抖动抑制、路由到人：

- 合格：SLI 从指标算出，SLO 对照基线，燃尽率双窗越线，for/keep_firing_for 抑抖动，按服务分组路由，每条告警有负责人与升级路径。
- 不合格：固定错误数阈值，单窗毛刺即报，告警不分组刷屏，衍生告警不抑制，无值班归属，预算耗尽照常发版。

**底线：SLI 能 PromQL 直算；核心链路走燃尽率不靠固定阈值；短窗长窗同时越线；for 与 keep_firing_for 压抖动；分组路由按标签；每条告警指到负责人与升级路径。**

## 二、动手：把 SLI、SLO 和预算告警配出来

1. 算可用性与延迟 SLI：

```promql
# 可用性：成功比例
1 - sum(rate(http_requests_total{status=~"5.."}[5m]))
    / sum(rate(http_requests_total[5m]))

# 延迟达标：0.3s 内请求占比
sum(rate(http_request_duration_seconds_bucket{le="0.3"}[5m]))
  / sum(rate(http_request_duration_seconds_bucket[5m]))
```

预期：返回 0 到 1 之间数值，接近 1 为健康；曲线能区分突发与持续。

2. 配多窗燃尽规则，双窗同时越线才升级：

```yaml
groups:
  - name: slo-burn-rate
    rules:
      - alert: HighBurnRate5m
        expr: |
          (sum(rate(http_requests_total{status=~"5.."}[5m]))
            / sum(rate(http_requests_total[5m]))) / 0.001 > 14.4
        for: 2m
        labels: { severity: critical }
      - alert: HighBurnRate1h
        expr: |
          (sum(rate(http_requests_total{status=~"5.."}[1h]))
            / sum(rate(http_requests_total[1h]))) / 0.001 > 14.4
        for: 10m
        labels: { severity: critical }
```

预期：突发错误短窗先触发，长窗确认后升级；偶发抖动只在短窗出现，不误报。

3. 配抖动抑制与 Alertmanager 路由分组：

```yaml
route:
  group_by: [service, severity]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 3h
  routes:
    - match: { severity: critical }
      receiver: oncall-phone
    - match: { severity: warning }
      receiver: oncall-ticket
```

预期：同类告警聚成一组推送；critical 走电话、warning 走工单；上游故障时衍生告警被抑制。

4. 跟踪预算消耗与责任归属：按窗口统计已失败请求对照预算；每条告警标注服务、值班组、升级路径。预期：能读出已用预算比例；告警触发后有人接、有人跟到关闭。

**演练要求**：SLI 用 PromQL 直算；燃尽规则双窗；for 与 keep_firing_for 压住边界抖动；Alertmanager 按服务分组路由；每条告警有负责人与升级路径；预算耗尽联动变更收紧。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| SLI 曲线无法计算 | 缺成功/失败埋点 | 请求总量与状态码标签是否齐全 |
| 小流量偶发错误被叫醒 | 固定错误数阈值对小服务误报 | 是否应改比例/燃尽率口径 |
| 大流量比例恶化未告警 | 绝对数阈值掩盖比例下降 | 阈值口径是否按比例 |
| 告警一闪而过反复跳变 | 缺 for 与持续解除抑制 | 规则 for 与 keep_firing_for |
| 同类告警刷屏轰炸 | 未分组按服务聚合 | Alertmanager group_by 配置 |
| 衍生告警连锁上报 | 缺 inhibit 抑制规则 | 上游与下游告警标签关系 |
| 告警触发无人认领 | 无值班归属与升级路径 | 每条告警的 receiver 与 owner |
| 预算一直充足却有投诉 | 只盯可用性漏了延迟 | 延迟达标 SLI 是否单独计算 |

## 四、五个坑

1. **把 SLO 写成 100% 可用**
   现象：目标永远达不到，团队对 SLO 失去信任。
   原因：没有错误预算概念，承诺工程上无法保证的数字。
   怎么避免：按基线定略紧目标，明确滚动窗口与允许失败额度。

2. **SLI 选了无法计算的指标**
   现象：SLO 写在文档里，实际算不出当前值。
   原因：指标无埋点或口径依赖人工统计。
   怎么避免：先确认 PromQL 能直算 SLI，再定 SLO。

3. **只用单窗口高燃尽告警**
   现象：偶发抖动就叫醒人，告警疲劳很快出现。
   原因：无长窗确认，突发与持续故障混在一起。
   怎么避免：短窗抓突发、长窗做确认，双窗同时越线才升级。

4. **阈值不按维度拆分**
   现象：大盘正常，某个接口或实例已坏却没告警。
   原因：告警没按 service/instance/接口标签拆分。
   怎么避免：核心指标按维度分组告警，定位到具体服务实例。

5. **告警无归属、耗尽照常发版**
   现象：告警响了没人接，预算耗尽新变更继续叠加。
   原因：未接值班流程与变更流程。
   怎么避免：每条告警指到负责人与升级路径，预算低于阈值收紧变更。

## 五、检查清单

```
[ ] 核心接口清单明确，SLO 只覆盖三到五个链路
[ ] 每个 SLI 能用现有指标 PromQL 直算
[ ] SLO 对照两周基线设定，标注滚动窗口
[ ] 错误预算按请求量与不达标比例计算并核对
[ ] 燃尽规则配短长两窗，双窗同时越线才升级
[ ] for 与 keep_firing_for 抑制边界抖动
[ ] Alertmanager 按 service/severity 分组路由
[ ] 衍生告警配 inhibit 抑制，避免连锁轰炸
[ ] 每条告警有负责人、值班组与升级路径
[ ] 预算接近耗尽自动收紧非必要变更
```
