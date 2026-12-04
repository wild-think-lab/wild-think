---
title: Grafana Loki 速查
description: 部署形态、LogQL 语法、标签设计、保留策略与常见排障。
summary: 从 promtail 采集到 LogQL 查询：标签设计、流选择与行过滤、指标聚合、保留策略与高基数排障。
group: 监控与日志
order: 4
tags: [Loki, 日志, Grafana]
---

### 组件与采集配置

```
loki       ：服务端（存储 + 查询）
promtail   ：采集代理（读日志 → 推给 loki）
grafana    ：查询界面（数据源指向 loki）
```

```yaml
server:
  http_listen_port: 9080
  grpc_listen_port: 0

positions:
  filename: /tmp/positions.yaml

clients:
- url: http://loki:3100/loki/api/v1/push

scrape_configs:
- job_name: system
  static_configs:
  - targets: [localhost]
    labels:
      job: syslog
      __path__: /var/log/*.log

  pipeline_stages:
  - regex:
      expression: '^(?P<ts>\S+) (?P<host>\S+) (?P<msg>.*)$'
  - timestamp:
      source: ts
      format: RFC3339
  - labels:
      host:
```

K8s Pod 采集用 `kubernetes_sd_configs` 发现 Pod，再把元标签 relabel 成业务标签：

```yaml
- job_name: pods
  kubernetes_sd_configs:
  - role: pod
  relabel_configs:
  - source_labels: [__meta_kubernetes_pod_label_app]
    target_label: app
  - source_labels: [__meta_kubernetes_namespace]
    target_label: namespace
  - source_labels: [__meta_kubernetes_pod_name]
    target_label: pod
```

`__path__` 指向容器日志挂载目录；位置文件 `positions` 记录读取偏移，重启 promtail 后从断点继续，不会重复推送。

### 标签设计（最重要）

```
✅ 低基数：app、namespace、env、level、job
❌ 高基数：request_id、user_id、ip、trace_id
```

Loki 以"标签组合"为流（stream）单位；高基数标签会让流数爆炸，内存与索引被打爆。高基数字段不要进标签，放日志内容里用行过滤搜索：

```logql
{app="api"} |= "trace_id=abc123"
```

### LogQL 查询

**① 流选择（必须先写）**

```logql
{app="api", env="prod"}
{namespace="prod"} |= "error"
```

**② 行过滤**

```
|= "text"      包含
!= "text"      不包含
|~ "regex"     匹配正则
!~ "regex"     不匹配
```

**③ 解析与过滤**

```logql
{app="api"} | json | level="error"
{app="api"} | logfmt | dur_ms > 1000
{app="api"} | pattern `<_> level=<level> msg=<msg>`
{app="api"} | regexp `(?P<code>\d{3})`
```

`| json` 解析行内 JSON 并提取字段，是最常用的结构化方式。

### 常用组合

```logql
# ① 查某 trace 的全链路：按 trace_id 在内容里搜
{namespace="prod"} |= "abc123"

# ② 错误率：错误日志速率 / 总日志速率
sum(rate({app="api"} |= "level=error" [1m]))
/ sum(rate({app="api"}[1m]))

# ③ 慢请求：解析出耗时字段后筛选，再重排输出
{app="order-api"} | json | duration_ms > 500
  | line_format "{{.ts}} {{.msg}} {{.duration_ms}}"

# ④ 按服务分组统计错误，Top 5 错误消息
sum by (service) (rate({namespace="prod"} | json | level="error" [5m]))
topk(5, sum by (msg) (count_over_time({app="api"} | json | level="error" [1h])))

# ⑤ 排除健康检查噪音，最近 10 分钟错误按时间倒序
{app="api"} != "/healthz" |= "error" | json | level="ERROR"
```

```bash
# ⑤ 高基数排查：看 ingester 上的流数量
curl -s localhost:3100/metrics | grep loki_ingester_streams
```

### 输出怎么读

- **流数量（streams）**：`loki_ingester_streams` 持续上涨且基数很大，基本可判定标签里混进了高基数字段；正常应随服务/实例数有界。
- **`rate` vs `count_over_time`**：`rate` 是每秒速率，适合画曲线；`count_over_time` 是区间内总数，适合 Top-N 排名。
- **时间戳不对**：`timestamp` stage 没配、格式或时区错，日志会落到错误时间窗，导致"查不到"；先核对正则提取的 `ts` 与 `format`。
- **查不到日志**：最常见是标签写错（app/namespace 与实际推送不一致），其次才是时间范围或采集路径问题。
- **`line_format`**：用模板重排输出字段，只影响展示不改数据；解析出的字段名在模板里用 `{{.字段名}}` 引用。
- **时间窗别贪大**：Loki 是读日志块而非倒排索引，跨多天且无标签收敛的查询会扫大量块；先定服务标签，再收窄时间范围。

### 保留与存储

```yaml
limits_config:
  retention_period: 720h    # 30 天

compactor:
  working_directory: /loki/compactor
  retention_enabled: true
  delete_request_store: filesystem
```

3.x 起 retention 由 compactor 负责，不再用 `table_manager`。分层保留可按选择器配不同期限：prod 长、dev 短。存储后端单机用 filesystem，生产推荐 S3/OSS 对象存储，日志块直接落对象存储是 Loki 成本低的关键。

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 查不到日志 | 流选择标签是否写对 | 标签写错最常见，其次是时间范围 |
| 内存/索引被打爆 | `loki_ingester_streams` | 高基数标签进了标签集，要移到内容过滤 |
| 日志时间对不上 | timestamp stage 与时区 | 时间戳格式/时区没对齐，落到错误窗口 |
| 查询超时 | 时间范围与 `|=` 位置 | 范围太大或先全量扫再过滤，性能差 |
| 磁盘只增不减 | compactor 与 retention 配置 | 保留策略没开 compactor，旧块没被清理 |

### 五个坑

1. **高基数标签最致命**：把 `request_id`/`user_id`/`trace_id` 当标签会让流数随请求量爆炸；这些字段只能留在日志正文里用 `|=` 搜。
2. **多行日志没合并**：堆栈被拆成多行分别推送，检索时看不到完整上下文；需要在 pipeline 里配多行合并规则。
3. **过滤顺序影响性能**：`|=` 应尽早写在流选择之后，先缩小范围再解析；放最后等于先全量扫描再过滤。
4. **retention 没开 compactor**：只配 `retention_period` 不启用 compactor，旧块不会自动删，磁盘只涨不降。
5. **时间戳格式/时区错位**：正则提取的时间与 `format` 不匹配，或日志本身带时区未处理，日志会落到错误时间窗，表现为"有日志但查不到"。
