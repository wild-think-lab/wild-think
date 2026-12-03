---
title: 监控系统自身的可观测性：Prometheus 挂了谁来告警
description: Prometheus 自身健康与抓取失败归因、告警组件独立部署、心跳兜底告警、慢规则和磁盘写满前兆怎么看。
date: 2026-05-21
tags: [监控, 可观测, 告警]
---

### 起因：业务成片报错，值班先收到用户反馈，监控面板却停在半小时前

一次夜间故障，业务接口成片报错，值班先接到用户反馈，翻监控才发现 Prometheus 已停了一阵：面板数据停在半小时前，规则没评估，告警一条没发。监控自己成了盲区——它盯着业务，却没人盯着它。这篇讲监控链路自身怎么被观测：健康指标、抓取失败归因、告警组件独立、心跳兜底、慢规则与写满前兆。

### Prometheus 自身健康：先看哪几组指标

Prometheus 暴露给自己的指标分几类：抓取状态、规则评估、存储写入。先确认进程在不在、数据还在不在追加，再看规则有没有按时算。

```promql
# 抓取状态：1 正常，0 失败
up{job=~".+"}

# 单次抓取耗时与超时对比
scrape_duration_seconds

# 规则组上次评估耗时与评估时间戳
prometheus_rule_group_last_duration_seconds
prometheus_rule_group_last_evaluation_timestamp_seconds

# TSDB 当前 head 序列数与追加样本速率
prometheus_tsdb_head_series
rate(prometheus_tsdb_head_samples_appended_total[5m])
```

`up` 全 0 不一定是 Prometheus 自己挂了，可能是目标或网络问题；判断 Prometheus 自身存活，看进程、端口 `/metrics` 端点和 head 样本是否还在追加。规则评估滞后看 `last_evaluation_timestamp_seconds` 与当前时间的差值，评估耗时看 `last_duration_seconds` 是否逼近规则组间隔。

### 抓取失败的三种原因：目标挂、网络断、响应超时

`up == 0` 只是结果，归因要分三类，处置方向完全不同。

| 现象 | 指标或排查动作 | 归因方向 |
| --- | --- | --- |
| 连接被拒、无监听进程 | 从 Prometheus 所在机器 curl 目标端口，查进程是否存活 | 目标进程挂了或未监听端口 |
| 握手超时、路径不可达 | up==0 且无响应，核对防火墙、安全组、网络策略 | 网络不通或访问策略被拦 |
| 响应慢导致超时 | scrape_duration_seconds 接近 scrape_timeout，样本量偏大 | 端点阻塞、目标负载高或返回指标过多 |

排查顺序：先在 Prometheus 所在节点用 `curl -s -m 5 <target>/metrics` 验证连通性；连接被拒归目标进程，超时不可达归网络，能连上但慢归目标性能。三类问题不要混在"抓取失败"一条告警里，否则值班无法直接动手。

### Alertmanager 是另一条腿：不能和被监控系统绑死

告警发送链路必须独立于被监控业务。常见错误是 Prometheus、Alertmanager、消息 webhook 部署在同一机房、同一网络分区，甚至共用业务的消息队列；一旦机房断电或网络分区，监控和业务一起断，告警通道也发不出去。

```bash
# 查看 Alertmanager 当前告警
amtool alerts -o table

# 校验配置文件是否合法
amtool check-config /etc/alertmanager/alertmanager.yml

# 通知发送失败计数：alertmanager_notifications_failed_total
```

部署上建议多副本 Alertmanager，配置与凭据独立维护；AM 自身的接收数、发送失败计数也要被另一套监控采集。告警出口（IM 机器人、短信网关、电话通道）至少留一条与主监控不共依赖的路径。Prometheus 宕机时规则不再评估，但只要 AM 还活着、上游有别的来源喂告警，通道仍能送出。

### watchdog 心跳告警：监控全断时的兜底

最隐蔽的故障是监控链路整体不可用：Prometheus 停了、规则没算、AM 也没人喂数据，主监控体系自己发不出"我挂了"。兜底办法是一条永远触发的 watchdog 规则，配合独立的外部心跳服务。

```yaml
groups:
  - name: watchdog
    rules:
      - alert: Watchdog
        expr: vector(1)
        labels:
          severity: critical
        annotations:
          summary: "Watchdog 心跳：外部心跳服务应持续收到本告警"
```

外部心跳服务定期检查这条 Watchdog 告警是否到达；连续若干个周期没收到，就走独立通道（电话、短信或另一套 IM）通知值班。这条告警本身不对应业务故障，存在的意义是证明"监控链路还活着"；演练时可以临时停掉 Prometheus，确认心跳缺失能触发兜底通知。

### 慢规则、存储写满前兆与值班发现路径

规则组变慢有明确前兆：`last_duration_seconds` 持续逼近评估间隔，`last_evaluation_timestamp_seconds` 与当前时间差拉大。慢规则会让告警评估排队、故障发现延迟，常见原因是规则里写了高基数查询、大范围 `rate()`，或缺少预聚合承接。定位时按规则组看耗时排行，先拆最慢的那条表达式。

存储侧前兆：`prometheus_tsdb_head_series` 持续上涨、样本追加速率异常、磁盘可用空间下降、compaction 排队。这里只列前兆指标，保留期、降采样与容量估算另见站内保留与降采样专题。值班发现"监控自己挂了"的直接信号是：面板数据时间戳停更、大面积 `up==0` 却无人收到通知、告警长时间静默；出现这些情况先确认监控进程与 AM 通道，再依赖 watchdog 心跳和外部拨测判断是局部失败还是整体断链。

### 本章要点

- Prometheus 自监控分抓取状态、规则评估、存储写入三组指标，先看进程存活与样本追加，再看规则是否按时评估
- 抓取失败分目标进程挂、网络不通、响应超时三类，归因动作不同，告警不能笼统合并成一条
- Alertmanager 与告警出口要独立部署、不与业务共机房共依赖，自身接收与发送失败指标也要被采集
- watchdog 是一条恒触发规则，由外部心跳服务检测是否到达，心跳缺失时走独立通道叫人，兜住监控全断
- 慢规则看评估耗时与时间戳滞后，存储写满看序列数、追加速率与磁盘前兆；面板停更、告警静默是监控自身故障的直接信号
