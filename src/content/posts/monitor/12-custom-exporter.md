---
title: Alertmanager 的抑制与静默：同一次故障只响一条
description: 抑制规则的 equal 匹配、静默的到期与责任人、分组四参数，以及误压真故障的典型错法。
date: 2024-05-26
tags: [监控, Alertmanager, 告警, 抑制]
---

### 起因：一次机房断电，值班手机上响了 47 条告警

凌晨两点，一台核心交换机掉电，机房里十几台机器先后断连。值班手机在四分钟内震了四十七次：node_exporter 的 up 告警、主机磁盘告警、服务进程告警、依赖它的上游服务告警，一条接一条地进来。人还没分清哪台是根因，通知渠道已经被刷屏，真正要紧的机房供电异常反而被淹在里面。这一篇不重复告警阈值怎么定、告警怎么分级，只讲 Alertmanager 里两件事：抑制（inhibit）让同一次故障只响一条主干告警，静默（silence）把预期内的告警临时压住；以及分组参数怎么配，写错了会把真故障一起吞掉。

### 抑制规则：source 触发之后压住 target

抑制的思路是：当一条代表根因的告警（source）触发时，所有受它牵连、症状相似的告警（target）先不发通知，避免次生告警刷屏。规则写在 Alertmanager 配置里，核心是 source、target 和 equal 三个字段。

```yaml
inhibit_rules:
  - source_matchers:
      - alertname = "InstanceDown"
    target_matchers:
      - alertname =~ "NodeFilesystemAlmostOutOfSpace|ServiceProcessMissing"
    equal:
      - instance
      - job
```

- `source_matchers` 选哪条告警是根因告警；`target_matchers` 选哪些告警可以被压住。
- `equal` 是对齐维度：只有 source 和 target 在这些标签上取值相同，抑制才生效。上例里同一台 `instance`、同一个 `job` 上的磁盘和进程告警，才会被这台机器的宕机告警压住；别的机器上同名告警不受影响。
- 只写 source/target 不写 equal，等于跨实例一刀切：一台机器宕机，把整个 job 下所有机器的同类告警全压住，这是最常见的事故来源。

怎么验证生效：在测试环境同时触发 source 和 target 两条告警，`amtool alert query` 看 target 的状态是否被标记为 inhibited；再换一台不同 instance 触发同名 target，确认它没有被压住。

### 静默：临时压住预期内的告警

静默和抑制是两回事：抑制是配置驱动、自动生效；静默是人在某次变更、维护窗口里手动压住一段时间的告警。`amtool silence add` 一条命令就能建，必须同时写到期时间、匹配条件和责任人。

```bash
amtool silence add alertname="InstanceDown" instance="app-01" \
  --duration 30m \
  --comment "晚间更换机房网线，期间预期短暂断连" \
  --author "oncall-zhang"
```

- `--duration` 给静默一个明确的到期点，到期自动解除；不写到期时间的静默最危险，变更做完忘了取消，这条告警可能哑半年。
- `--comment` 写原因，`--author` 写责任人，接手的人看到静默记录才知道是谁、为什么压的，也知道出问题找谁。
- 临时静默到期后要回头确认：如果一次维护需要反复延期，要么告警该下线，要么系统状态长期异常没人管。

怎么验证生效：`amtool silence list` 能看到刚建的静默及其到期时间；在静默期内触发匹配告警，通知渠道收不到；到期后再触发，告警恢复推送。

### 分组四参数：同一次故障发几条、隔多久重提

告警进 Alertmanager 后先分组（grouping），再按组发通知。四个参数各管一件事，配在一起决定同一次故障响几条、隔多久再提醒。

```yaml
route:
  group_by: ['alertname', 'cluster']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 3h
```

- `group_by`：按哪些标签把告警归到一组。归一组的告警合并成一条通知发出，而不是各自单发。
- `group_wait`：一组里第一条告警到达后，先等这么久，凑齐同组其它告警再发，避免一条告警分好几次通知。
- `group_interval`：一组已有告警发出后，该组新增告警要隔多久才补一条通知，控制同组内的增量推送频率。
- `repeat_interval`：一条告警一直没恢复，隔多久重提一次，提醒值班人这事还挂着；设太短等于刷屏，设太长故障会被遗忘。

怎么验证生效：同一组触发两条告警，观察第一条通知是否在 group_wait 后发出、两条合并在一条通知里；长时间不恢复的告警按 repeat_interval 节奏重复推送。

### 三种把真故障一起吞掉的典型错法

抑制和静默配错，最严重的后果不是噪音没压住，而是真故障不响。下面按情形列清楚什么判断是对的、什么写法会出事：

| 情形 | 正确判断 | 别这么用 |
| --- | --- | --- |
| 实例宕机连带压住磁盘、进程告警 | 按 instance、job 对齐，只压同一台机器的次生告警 | 不写 equal，把整个 job 下所有机器的告警一起压住 |
| 变更窗口前临时压告警 | 写清到期时间、原因、责任人，窗口结束复核 | 静默不设到期，或只写先压一下不留记录 |
| 根因告警本身误触发 | 先修根因告警的规则，再让抑制生效 | 把抑制规则放宽到所有同类告警，让抑制代替告警治理 |
| 上游服务抖动引发下游批量告警 | 按上下游标签对齐，压下游牵连告警 | 用拉长 repeat_interval 代替抑制，下游告警照样逐条响 |

怎么验证生效：对照上表逐类构造场景，确认误压场景下 target 仍然推送通知，而不是被规则悄悄吃掉。

### 本章要点

- 抑制靠 source/target/equal 三要素，equal 决定按什么维度对齐，不写 equal 就会跨实例误压
- 静默必须带到期时间、原因、责任人，到期自动解除，长期静默要进定期复核
- group_by 定分组维度，group_wait 凑首条通知，group_interval 控增量推送，repeat_interval 控未恢复告警的重提节奏
- 抑制只压同源次生告警，根因告警本身要先治理，不能用放宽抑制代替修规则
- 配完抑制和静默都要在测试环境双向验证：该压的压住了，不该压的仍然能响
