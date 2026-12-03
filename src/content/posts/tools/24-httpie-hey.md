---
title: httpie 与 hey：接口调试与压测的轻量组合
description: httpie 语法与会话复用、hey 并发参数与结果读法，压测前要确认的事项，以及压测数字被误读成容量结论。
date: 2026-02-11
tags: [工具, API, 性能]
---

### 起因：联调时命令拼三行还漏引号，上线前又缺一轮基准压测

联调时同事用一长串 curl 拼 JSON、写 Basic Auth、带 cookie，命令翻三行还漏引号；上线前又要给登录接口做基准压测。这篇把两个轻量工具放一起：httpie 管调试时写得快、看得清，hey 管短时发多少请求、延迟分布如何，两者定位不同，组合使用更顺手。

### httpie 的语法：方法、查询参数与凭据写在一行

httpie（命令 `http`）的核心思路是把 HTTP 请求表达成类 REST 的命令行参数：方法在前，URL 在后，`key==value` 是查询字符串，`key=value` 是 JSON 或表单字段，`Header:value` 直接带请求头。

```bash
# GET 带查询参数
http GET https://api.example.com/v1/users page==1 size==20

# Basic Auth
http GET https://api.example.com/v1/orders -a deploy:Secret123

# JSON POST（默认 --json）
http POST https://api.example.com/v1/users name:=alice role:=admin

# 表单提交（--form）
http --form POST https://api.example.com/login username=alice password=Secret123
```

值后面用 `:=` 表示传 JSON 原生类型（数字、布尔、数组），`=` 传字符串。响应默认带语法高亮，请求头和响应头分段显示，比裸 curl 输出容易读。复杂认证（Bearer Token）用 `Authorization:Bearer xxx` 直接写头，或配合会话复用。

### 会话与重复请求：把登录态存下来

调试需要先登录再带 cookie 调接口时，`--session` 把 cookie 和常用头存到本地会话文件，后续请求自动带上，避免每次手写 `-b`、`-c` 重复读写 cookie jar。

```bash
# 登录并保存会话
http --session shop POST https://api.example.com/login username=alice password=Secret123

# 后续请求复用会话
http --session shop GET https://api.example.com/v1/orders
```

httpie 与 curl 的取舍：脚本化、跨环境批量执行时 curl 仍然更稳，参数成熟、依赖少；交互式调试、接口探索阶段，httpie 的可读性和默认行为明显省事。两者不互相替代，写排障脚本时用 curl，日常联调用 httpie。遇到需要固定复现的请求，把命令存成会话文件，团队共享时不要把凭据留在命令行历史里。

### hey 的并发模型：参数与结果字段

hey 是 Go 写的轻量压测工具，按固定并发 goroutine 循环发请求，适合快速做基准探测。常用参数如下：

```bash
# 总共发 2000 个请求，20 并发，POST JSON
hey -n 2000 -c 20 -m POST \
  -H "Content-Type: application/json" \
  -d '{"sku":"A1","qty":2}' \
  https://api.example.com/v1/cart
```

| 参数 | 含义 | 使用注意 |
| --- | --- | --- |
| `-n` | 请求总个数 | 与 `-z` 二选一；定时长模式下总数不固定 |
| `-c` | 并发数 | 模拟连接数，不是真实用户数，按目标服务承受能力设定 |
| `-z` | 压测持续时长 | 适合观察一段时间内的稳定性，结束后再统计分布 |
| `-m` | 请求方法 | GET/POST 等，带 body 时配合 `-d` 与 `-H` |

输出里重点看 Requests/sec（吞吐）、延迟分布（p50、p90、p99、平均）、状态码分布（2xx/4xx/5xx 各多少）。延迟分位比平均值有价值：平均值被快请求拉低时，p99 才反映长尾。

### 压测前必须确认的三件事

一是目标环境：压测流量打到生产还是隔离测试环境，生产压测必须和业务方书面确认窗口、限流范围和回滚方案。二是数据隔离：接口写入订单、库存、优惠券等业务数据时，准备独立测试账号和可清理的测试库，压测后核对脏数据。三是限流与配额：确认网关、应用、数据库各层的限流阈值，压测触发限流后 429 占比升高，吞吐曲线反而不代表服务真实能力。

### 常见误读：把 hey 的数字当成容量结论

第一，Requests/sec 是在给定并发和机器配置下测出来的，不等于系统额定容量；换并发、换网络、换数据量都会变。第二，延迟分布是压测客户端到目标服务的链路延迟，包含本机、网络和对端排队，不能直接当作用户侧体验。第三，状态码全 200 不代表业务成功，要核对业务响应码和落库结果。第四，单接口压测看不到下游依赖瓶颈，数据库、缓存、消息队列在并发上来后的表现要结合监控一起看。hey 的结果用于横向对比和定位瓶颈，正式容量规划仍要按阶梯加压、覆盖关键链路并观察资源水位。

### 本章要点

- httpie 用 `key==value` 表达查询参数、`key=value` 表达字段、`Header:value` 表达请求头，交互式调试比 curl 更易读
- `--session` 复用登录态与 cookie，脚本化批量场景仍优先选 curl，两者按使用场景分工
- hey 的 `-n` 总数、`-c` 并发、`-z` 时长、`-m` 方法要分清，结果重点看吞吐、p90/p99 延迟和状态码分布
- 压测前确认目标环境、数据隔离与限流配额，避免污染生产数据或把限流结果误当服务能力
- hey 数字只反映给定条件下的表现，单接口压测看不到下游瓶颈，容量结论要结合阶梯加压与监控水位
