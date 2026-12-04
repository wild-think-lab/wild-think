---
title: Prometheus + Grafana 最小可用栈（含抓取与告警配置）
description: 最小监控栈搭建：exporter 部署目标判读，采集配置标签改写，数据源面板，告警路由分组，保留期磁盘规划。
date: 2022-02-21
tags: [监控,Prometheus,实验]
---

### 起因：从零搭一套能用的监控，四件套各干什么

想给几台线上机器搭最小监控，常卡在从哪下手：采什么、存哪、怎么看、告警发给谁。栈分四件：exporter 在被监控机暴露指标，Prometheus 拉取存储查询，Grafana 画图，Alertmanager 分组去重通知。Prometheus 为拉模型，服务端主动抓目标。本篇聚焦装栈配置：exporter 部署、目标判读、采集配置标签、数据源面板、告警路由、保留期与磁盘；查询与规则写法另行展开。

### 组件分工与拉模型

先分清各组件职责，避免把监控逻辑放错位置。exporter 负责在被监控主机上把主机指标暴露成 HTTP 接口；Prometheus 按配置周期抓取这些接口，时序数据存本地库；Grafana 作为独立前端，连 Prometheus 数据源画图；Alertmanager 接收 Prometheus 发来的告警，做分组、去重、抑制后再推通知渠道。

| 组件 | 职责 | 常见误配 |
| --- | --- | --- |
| node_exporter | 被监控机暴露 CPU、内存、磁盘、网络指标 | 9100 未放通，或用高权账户运行 |
| Prometheus | 抓取、存储指标，加载规则与告警 | 采集间隔过短，规则路径写错未校验 |
| Grafana | 连数据源画面板与仪表盘 | 数据源指向错误实例，只会抄大盘 |
| Alertmanager | 告警分组、去重、抑制与通知 | 缺分组与重复间隔，抖动刷大量通知 |

拉模型意味着目标可达性本身就是监控项：Prometheus 抓不到某台 exporter，`up` 指标会反映出来。新增主机的流程是先部署 exporter 并放行端口，再把目标加进抓取配置，而不是先在 Grafana 建面板。各组件可独立部署，最小实验阶段同机跑通，生产再拆分。

### exporter 部署与 targets 状态判读

node_exporter 以专用用户运行，systemd 托管自动拉起，默认暴露 9100 端口的 `/metrics`。部署后先在本机 curl 确认指标能取到，再在 Prometheus 配置里加入目标。

```bash
# 本机确认 exporter 已暴露指标
curl -s localhost:9100/metrics | head
```

Prometheus 界面的 Targets 页面列出每个抓取任务的目标与状态。状态为 UP 表示抓取成功；DOWN 要从网络可达性、端口放通、进程是否存活、路径是否正确逐项排查。 targets 判读先看是单台 DOWN 还是整任务 DOWN：单台多为该机进程或防火墙问题，整任务 DOWN 多为配置写错或 Prometheus 到网段不通。抓取失败次数与最近错误信息在目标详情里查看，定位是连接拒绝还是超时。

多台主机部署 exporter 时，统一用相同的 systemd 单元与专用账户，版本保持一致，避免个别机器采集项缺失。被监控机到 Prometheus 的方向要放通，注意是 Prometheus 主动连 exporter 端口，而不是 exporter 外推。采集端口只对监控网段开放，不直接暴露公网。主机名或实例标签在部署时固定，便于后续面板按机器区分；换机器时标签保持连续，历史曲线才不会断。exporter 自身资源占用很低，但批量部署后仍要纳入监控，避免采集端本身故障无人知晓。

### 抓取配置与标签改写

`prometheus.yml` 的 `scrape_configs` 定义抓哪些目标、多久抓一次、怎么打标签。静态配置直接列目标地址；规模大后用服务发现自动列出。relabel 在抓取前后改写标签，用于规整实例名、剥离不需要的标签或按环境分组。

```yaml
global:
  scrape_interval: 15s
  evaluation_interval: 15s
scrape_configs:
  - job_name: "node"
    static_configs:
      - targets: ["localhost:9100", "10.0.0.5:9100"]
    relabel_configs:
      - source_labels: [instance]
        target_label: host
```

全局抓取间隔决定采集粒度，间隔越细数据量越大。relabel 只做标签规整，不在这里计算指标。改完配置先用 `promtool check config` 校验语法，再重启或 reload，避免配置错误导致服务起不来。任务名、实例标签保持稳定，后续面板与告警按标签引用，频繁改标签会让历史曲线断档。多环境目标分组靠标签区分，而不是建多套重复配置。

### Grafana 数据源与第一个面板

Grafana 本身不存指标，要先加 Prometheus 数据源，填 Prometheus 地址并测试连通。数据源通了之后再建面板，面板里选对应数据源，写查询表达式选可视化类型。

最小面板先做三个基础格子：CPU、内存、磁盘剩余，验证从数据源到画图的链路完整。可以导入现成 exporter 大盘快速看到全貌，但建议自己搭一版精简面板，清楚每个查询取的是什么指标、按什么维度聚合。面板变量按实例或环境过滤，便于一台台查看。数据源地址、访问方式与默认数据源设置核对清楚，避免面板指向错误实例。仪表盘建好后保存并授权给团队使用。

### Alertmanager 路由最小配置

Prometheus 负责产生告警实例，Alertmanager 负责怎么发。路由配置按标签把告警分组，等待窗口攒一批再发，设置重复提醒间隔，避免一次抖动刷出大量通知。

```yaml
route:
  group_by: ["alertname", "instance"]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  receiver: "webhook"
```

`group_by` 决定哪些告警合并成一组；`group_wait` 是分组后首次等待时间，`group_interval` 是同组更新间隔，`repeat_interval` 是未恢复告警重复提醒周期。最小配置先接一个通知接收器，跑通报文格式，再按严重级别分路由与抑制规则。Prometheus 侧配置 Alertmanager 地址，告警才能推送过去。分组与重复间隔是防告警风暴的关键，缺失时同类故障会产生重复刷屏。

### 保留期与磁盘容量

时序数据本地存储有保留期，超过保留期的旧数据自动清理。保留期长短按排查需要与磁盘预算定：短期故障排查保留几天到两周即可，长期趋势分析才需要更长周期。磁盘占用与采集间隔、序列数量、保留期正相关，采集越密、目标越多、保留越久，占用越大。

```yaml
# prometheus.yml 或启动参数中的保留与存储位置
global:
  scrape_interval: 15s
# 启动参数：--storage.tsdb.retention.time=15d --storage.tsdb.path=/var/lib/prometheus
```

规划磁盘时按单序列样本大小、抓取间隔、目标数量与保留期估算预留空间，并留余量给压缩与块写入。本地存储适合近期热数据，长期归档另接远端存储。定期查看 TSDB 块大小与磁盘水位，避免写满影响抓取与查询。保留期调整后确认旧数据清理符合预期，不要在磁盘接近满时才延长保留。

### 本章要点

- 栈分 exporter 采集、Prometheus 抓取存储、Grafana 画图、Alertmanager 通知；Prometheus 是拉模型，目标可达性本身受监控
- exporter 专用用户运行并托管，先本机确认指标可取，再在 Targets 页面判读 UP/DOWN 并按单台或整任务定位
- scrape_configs 定义目标、间隔与 relabel 标签规整；改配置先 promtool 校验，标签保持稳定便于面板引用
- Grafana 先加数据源测连通，再建精简面板理解查询；可导入大盘参考，但要清楚每个指标来源
- Alertmanager 路由按标签分组，配 group_wait、group_interval、repeat_interval 防告警风暴，先打通接收器再细分路由
- 保留期按排查需要与磁盘预算定，占用随采集间隔、序列数与保留期增长，本地只存近期热数据并预留磁盘余量
