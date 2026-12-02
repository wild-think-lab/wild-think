---
title: Nginx upstream 健康检查：max_fails 与 proxy_next_upstream 怎么配
description: 上游失败的被动判定参数怎么配，主动健康检查开源版缺什么；重试条件、尝试次数与非幂等请求的风险边界。
date: 2024-04-08
tags: [Nginx, 高可用, 排障, 网络]
---

### 起因：某台上游已经半死，Nginx 还在往它发请求

一台上游进程还在、端口还听着，但处理逻辑已经卡住，请求发过去要么超时要么回 502。Nginx 一段时间内仍把流量分给这台机器，用户侧表现就是接口时好时坏。这类问题先分清两件事：上游不可用的判定由 upstream 的被动计数负责，请求失败后要不要换一台重试由 `proxy_next_upstream` 负责。前面文章讲过反向代理常见坑、配置调优与一次完整 502 追凶，这一篇只把健康判定与重试这两个参数讲透。

### 被动判定：max_fails 与 fail_timeout 的口径

开源 Nginx 对上游只有被动健康检查：不主动探测，靠实际请求的失败计数把某台服务器临时标记为不可用。

```nginx
upstream backend {
    server 10.0.0.11:8080 max_fails=2 fail_timeout=10s;
    server 10.0.0.12:8080 max_fails=2 fail_timeout=10s;
    server 10.0.0.13:8080 max_fails=2 fail_timeout=10s;
}

server {
    location /api/ {
        proxy_pass http://backend;
    }
}
```

两个参数的口径：`max_fails` 是在 `fail_timeout` 时间窗口内允许的连续失败次数，达到后该服务器在这个窗口内被视为不可用，流量分给其余节点；窗口过后重新试探。`fail_timeout` 同时承担两个含义：计数统计窗口，以及被标记不可用后的冷却时长。`max_fails=0` 表示不做失败计数，服务器永远不会因为被动判定下线，不建议在多节点上游里这么配。

被动判定的盲区是：进程活着、端口通，但内部卡死、响应极慢的节点，只要还没产生达到阈值的失败，流量就会继续进来。怎么验证生效：人为停掉一台上游的服务进程，观察 `max_fails` 次失败后该节点不再被选中；过了 `fail_timeout` 窗口才会再次被试探。

### 主动健康检查：开源版缺什么，补什么要付什么代价

被动检查依赖真实流量暴露问题，流量小的节点可能很久探不出故障；主动健康检查则由 Nginx 周期性向上游发探测请求，根据探测结果提前摘除节点。这里要把事实说清楚：开源版 Nginx 官方包不内置主动健康检查能力。要补这条路，常见两种方式：

| 方案 | 形态 | 代价与边界 |
| --- | --- | --- |
| 第三方模块 nginx_upstream_check_module | 编译进 Nginx，按 interval 发探测请求 | 需要重新编译打包，模块与 Nginx 版本要对齐 |
| Nginx Plus 商业版 | 内置 active health check，配置指令直接可用 | 商业授权成本，探测路径与返回码要按业务约定 |

在没有主动探测的条件下，替代做法是让上游进程在自身不健康时主动拒绝（比如健康接口返回 503），让被动计数尽快把它摘掉；或者在上游前再架一层带健康检查的负载均衡。不要把开源版的被动参数当成主动探测来宣传。怎么验证生效：配好探测后，停掉上游能在探测间隔内被摘除；恢复后探测通过，节点重新进入负载列表。

### 失败后重试：proxy_next_upstream 与 tries

请求打到第一台上游失败后，要不要换一台再试，由 `proxy_next_upstream` 决定：

```nginx
location /api/ {
    proxy_pass http://backend;
    proxy_next_upstream error timeout http_502 http_503 http_504;
    proxy_next_upstream_tries 2;
    proxy_connect_timeout 1s;
    proxy_read_timeout 3s;
}
```

`proxy_next_upstream` 列出哪些情况可以换下一台：`error` 是连接出错，`timeout` 是收发超时，后面可以加具体状态码如 `http_502`、`http_503`、`http_504`。`proxy_next_upstream_tries` 限制最多尝试几台上游，避免一次请求在多个节点间反复打转。重试是在上游列表内换节点，不是对同一台节点重复发请求；当前节点已经把响应头发给客户端之后，就不能再换，否则会把两套响应混在一起。

怎么验证生效：只让第一台返回 502，日志里能看到请求被转到第二台；`tries` 设为 2 时，不会在三台上游上连续重试。

### 幂等风险与日志验证

重试最大的坑在非幂等请求。默认情况下，Nginx 不会对非幂等方法（如 POST）做上游重试；如果在指令里加了 `non_idempotent`，POST、PUT 这类请求也可能被转到另一台节点重复执行，下游扣库存、下单、扣款这类动作就可能重复发生。写接口要么保持默认不重试，要么先确认下游业务键幂等，再谈放开。

判定重试到底发生了没有，靠日志变量而不是猜：

```nginx
log_format upstream '$remote_addr $request_method $uri '
                     'status=$status upstream_addr=$upstream_addr '
                     'upstream_status=$upstream_status';
```

`$upstream_status` 记录上游返回的状态，一次请求经过多台节点时会按尝试顺序列出多个状态码；`$upstream_addr` 列出实际尝试过的上游地址。对照这两个变量，能看出请求是单机失败还是被重试到了第二台。怎么验证生效：一条触发重试的请求，日志里 `upstream_status` 出现多个状态码且 `upstream_addr` 对应两个节点；写接口日志确认没有对同一业务键重复提交。

### 本章要点

- 开源 Nginx 只有被动健康检查：`max_fails` 次失败在 `fail_timeout` 窗口内达到，节点被临时摘除。
- 主动周期探测不在开源版能力内，要第三方模块编译或商业版，替代方案是上游自报健康再加被动摘除。
- `proxy_next_upstream` 决定哪些失败状态可以换节点，`proxy_next_upstream_tries` 限制尝试台数，防止请求在节点间打转。
- 响应头发出后不能再换上游；默认不对 POST 等非幂等方法重试，加 `non_idempotent` 前必须确认下游幂等。
- 用 `$upstream_addr` 与 `$upstream_status` 打日志，重试行为以日志为准而不是凭印象判断。
