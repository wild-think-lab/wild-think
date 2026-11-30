---
title: 日志采集：从应用日志到可查询
module: 熟练篇
summary: 结构化日志、采集链路（文件 → 采集器 → 存储）、多行日志与字段约定，五个"日志有了却查不到"的原因。
minutes: 45
---

## 一、先弄懂它是什么

**日志链路 = "把分散在各机器上的文本，变成能按字段检索的结构化数据"。**

```
应用写日志（文件/stdout）
  → 采集器（Promtail / Filebeat / Fluent Bit）
  → 汇聚（可选 Kafka，用于削峰和解耦）
  → 存储与索引（Loki / OpenSearch / ClickHouse）
  → 查询界面（Grafana / Kibana）
```

**核心判断：日志的价值在"事后定位"，所以字段结构比内容长短更重要。**

### 两条主流路线，本质区别在"索不索引正文"

| 路线 | 代表 | 索引什么 | 代价 | 适合 |
| --- | --- | --- | --- | --- |
| 全文索引 | Elasticsearch / OpenSearch | 每个词都建倒排 | 存储膨胀、写入重 | 复杂检索、聚合分析 |
| 标签 + 块存储 | Loki | 只索引标签，正文压缩存块 | 写入轻、存储省 | 量大，按服务/时间筛完再看 |

**判据**：要"搜关键词 + 正则 + 聚合统计" → 全文索引；要"按服务、按 trace id 定位那几行" → Loki 更省。

### 采集器在做什么（三件事）

```
① 发现：tail 哪些文件 / 读容器 stdout
② 解析：把一行文本切成字段（正则 / JSON / logfmt）
③ 打标：加 host、app、env、namespace 等标签，变成可检索维度
```

**最容易漏的是第 ③ 步**：不打标签，日志就是一堆无法定位的文本。

### 为什么"日志有了却查不到"

```
① 多行日志被拆成多行（Java 堆栈每行一条）→ 需要 multiline 规则
② 时间戳用的是写入时间，不是日志内时间 → 时区/解析错
③ 标签基数爆炸（把 user_id 当标签）→ 索引与存储被打爆
④ stdout 缓冲：应用写进缓冲区，采集器读不到 → 需要行缓冲
⑤ 容器重启后日志路径变化 → 用 stdout 收集，别绑文件路径
```

**判据**："查不到"先确认日志进没进存储（看采集器自身指标），而不是先改查询语句。

### 结构化日志的最低字段集

```
timestamp  时间（带时区）
level      info/warn/error
service    服务名
trace_id   链路 id（与追踪打通的关键）
msg        人读的消息
业务字段     order_id / uid 等，注意别做高基数标签
```

### 边界

```
日志适合：精确定位、审计留痕、异常上下文
日志不适合：趋势统计、频率聚合（那是指标的活）
把日志当指标用 → 存储成本失控
```

### 先决定日志格式

```
① 结构化（JSON）：一条日志一个 JSON 行
② 字段固定：ts / level / service / trace_id / msg
③ 异常堆栈放一个字段（多行合并）
```

**"日志是给人看的散文"** → 机器无法聚合与告警。

### 采集链路

```
应用 → stdout/文件 → 采集器（Filebeat/Vector/Promtail）
     → 缓冲 → 存储（Loki / ES / ClickHouse）→ 查询 UI
```

**关键**：采集器要能"记住读到哪了"（position 文件），否则重启丢一段。

### 结构化示例

```json
{"ts":"2026-11-27T10:00:01Z","level":"error","service":"order",
 "trace_id":"a1b2","msg":"create order failed","err":"timeout","ms":1203}
```

```python
# Python 侧
import json, logging
class JsonFormatter(logging.Formatter):
    def format(self, r):
        return json.dumps({"ts": self.formatTime(r), "level": r.levelname,
                           "service": "order", "msg": r.getMessage()},
                          ensure_ascii=False)
```

### 多行日志（Java 堆栈）

```
不合并 → 一个异常变成 30 条"孤立"日志，查不到根因
```

```yaml
# Filebeat
multiline:
  pattern: '^\s+(at |Caused by)'
  negate: true
  match: after
```

**新方案**：应用直接输出 JSON（堆栈一个字段），比正则更可靠。

### 字段约定（跨服务统一）

```yaml
必需：ts, level, service, msg
强烈建议：trace_id, request_id, user_id(脱敏), http_status, duration_ms
禁止：把整个请求体/密码打进日志
```

**"每个服务字段名不同"** → 无法跨服务串联一次请求。

### 采样与成本

```
① 高频正常日志：采样（如 1/10）
② 错误日志：全量
③ 保留期：热 7 天 / 温 30 天 / 冷 半年
```

**"所有日志永久保留"** → 存储成本失控。

### 五个"日志有了却查不到"

**① 时区错位**

```
应用写 UTC、查询按本地时间 → 差 8 小时
```

**② trace_id 没透传**

```
网关生成了，但没往下游传 → 串不起来
```

**③ 多行被拆**

```
一条异常几十条，关键词命中率低
```

**④ 采集器丢尾**

```
进程被杀未 flush / position 文件损坏
```

**⑤ 字段类型不一致**

```
status 有时字符串有时数字 → 聚合出错
```

### 检查清单

```
□ 日志是结构化（JSON）
□ 字段命名跨服务统一
□ 有 trace_id 且全链路透传
□ 多行合并（或直接 JSON）
□ 采集器有缓冲与 position
□ 有保留期与采样策略
□ 敏感字段脱敏
□ 有"错误日志突增"告警
□ 时区统一（建议 UTC 存储）
□ 有日志量监控（防爆量）
```
