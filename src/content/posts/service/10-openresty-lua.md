---
title: OpenResty：用 Lua 把 Nginx 变成一台可编程的边缘网关
description: access 与 content 阶段差异，请求变量取值，共享字典限流，JWT 鉴权骨架，调试方式与阻塞红线。
date: 2022-10-03
tags: [Nginx,网关,高可用]
---

### 起因：Nginx 配置表达不了的鉴权、限流与灰度，用 Lua 在边缘可编程实现

纯 Nginx 配置擅长静态转发与缓冲，但按身份鉴权、动态限流、灰度分流、聚合上游这类逻辑需要编程能力。OpenResty 把 Lua 嵌入 Nginx 各处理阶段，可以在请求链路上写判断、计数与转发规则，而不必写原生 Nginx 模块。本篇讲阶段差异、请求取值、共享字典限流、上游鉴权与 JWT 骨架、调试方式与性能红线；场景围绕边缘网关，不展开 Lua 语言基础。

### 阶段模型：access 与 content 的差异

Lua 代码挂在不同 Nginx 处理阶段，时机与职责不同。`access_by_lua_block` 在访问控制阶段执行，适合鉴权、限流、黑名单判断，决定放行还是拒绝；`content_by_lua_block` 在内容生成阶段执行，适合直接响应内容或组织上游调用。阶段顺序固定，access 先于 content，不要在 access 里生成业务响应，也不要把鉴权判断拖到 content 才做。

```nginx
# access 阶段：鉴权与限流
access_by_lua_block {
    local allow = require("auth").check()
    if not allow then
        ngx.exit(ngx.HTTP_FORBIDDEN)
    end
}

# content 阶段：组织响应或转发
content_by_lua_block {
    ngx.say("hello from openresty")
}
```

理解阶段是写对 OpenResty 的前提：rewrite、access、content、log 各有职责，跨阶段共享数据靠上下文或共享字典。同一逻辑放错阶段，可能出现鉴权被绕过、重复执行或响应提前发出。新增 Lua 代码先判断它属于控制决策还是内容生成，再挂到对应阶段。

### 取变量与请求：ngx.var 与 ngx.req

`ngx.var` 读取 Nginx 变量与请求字段，如 `ngx.var.uri`、`ngx.var.http_authorization`、`ngx.var.remote_addr`；`ngx.req` 操作请求体、方法与头。读头注意大小写与命名约定，取请求体要先读取或启用缓冲。变量访问有开销，热路径避免重复读取同一变量，先取到局部变量再用。

```lua
local var = ngx.var
local token = var.http_authorization
local ip = var.remote_addr
local uri = var.uri

ngx.req.read_body()
local body = ngx.req.get_body_data()
```

请求头与参数区分来源：URL 参数、表单、JSON 体分别用对应接口解析。修改请求头转发给上游用 `ngx.req.set_header`，设置响应头用 `ngx.header`。取值阶段要在请求体可读之后，提前读体会拿到空值。日志记录关键判断结果，便于事后追溯放行或拒绝的原因。

### 共享字典做计数限流

`lua_shared_dict` 是 worker 间共享的内存字典，可存计数、开关与缓存。做限流时按标识（IP、用户、接口）在字典里计数，超过阈值拒绝；字典原子操作保证并发计数不丢。共享字典有容量上限，要设淘汰策略，避免热数据把字典占满。计数设置过期时间，区分窗口限流与固定额度。

```nginx
http {
    lua_shared_dict rate_limit 10m;
}

access_by_lua_block {
    local limit = ngx.shared.rate_limit
    local key = "rl:" .. ngx.var.remote_addr
    local count = limit:incr(key, 1, 0, 60)
    if count > 100 then
        ngx.exit(ngx.HTTP_TOO_MANY_REQUESTS)
    end
}
```

限流阈值按接口重要性调整：登录、支付等敏感接口更严，静态接口放宽。字典计数是网关单机视角，多节点全局限流要配合集中存储。定期看字典占用与淘汰情况，key 设计避免无限增长。共享字典也可放配置开关，热更新不必重载 Nginx。

### 上游鉴权与 JWT 校验骨架

边缘鉴权常见两类：调内部鉴权服务确认身份，或本地校验 JWT 签名与声明。JWT 校验用 `resty.jwt` 之类库验签、核对过期时间与受众，不验签直接信任声明是严重漏洞。鉴权结果注入请求头传给上游，上游不再重复校验；失败在 access 阶段直接拒绝，不把未认证请求放过后端。

```lua
local jwt = require("resty.jwt")
local token = ngx.var.http_authorization:gsub("^Bearer ", "")
local ok = jwt:verify("secret", token)
if not ok or jwt:is_expired() then
    ngx.exit(ngx.HTTP_UNAUTHORIZED)
end
ngx.req.set_header("X-User", jwt.payload.sub)
```

密钥管理不走代码硬编码，从环境或配置中心读取；多环境密钥分离。校验顺序：签名有效 → 未过期 → 声明符合要求，任一不过即拒绝。上游信任网关注入的身份头，但要确保外部无法伪造该头直达后端。鉴权失败与放行都记日志，包含标识与失败原因。

### 调试方式与性能红线

调试可用 `resty` 命令行跑 Lua 逻辑做单元验证，不必每次起 Nginx；日志用 `ngx.log` 按级别输出，错误进入 error log。性能红线要牢记：不要在 Lua 里做阻塞系统调用（同步 DNS、本地重计算、长循环），OpenResty 靠事件驱动，阻塞会占住 worker；`ngx.sleep` 是让出事件循环的非阻塞等待，不能当成普通阻塞延时滥用。

```bash
# resty 命令行调试 Lua 片段
resty -e 'local c=require("resty.jwt"); print("ok")'
```

热路径避免频繁创建重对象，复用字典与连接；上游调用走 cosocket 非阻塞接口并设超时。Lua 代码保持短小，复杂逻辑拆模块，按阶段组织。上线前压测观察 worker 占用、延迟与错误率，确认没有阻塞调用拖垮事件循环。OpenResty 是在 Nginx 模型上编程，违背阶段与非阻塞原则会把高性能网关写成瓶颈。

模块拆分按职责：鉴权、限流、灰度、响应组织各自成文件，入口阶段只做调用与判断。共享字典设置容量上限与淘汰，计数 key 带过期，避免长期堆积。调试先在 `resty` 命令行验证纯逻辑，再挂回 Nginx 阶段观察真实请求变量与头。错误处理返回明确状态码与日志，不把 Lua 异常泄漏成上游默认响应；版本发布沿用 Nginx 配置 reload 流程，先在测试环境验证阶段顺序与分支。

| 阶段 | 执行时机 | 适用动作 |
| --- | --- | --- |
| access_by_lua | 访问控制阶段 | 鉴权、限流、黑名单放行拒绝 |
| content_by_lua | 内容生成阶段 | 组织响应、调用上游、生成内容 |
| 共享字典 | worker 间内存共享 | 计数限流、开关、短缓存 |
| 上游鉴权 | 请求进入后端前 | JWT 验签或调鉴权服务，注入身份头 |

### 本章要点

- access 阶段做控制决策，content 阶段生成内容；阶段顺序固定，鉴权不放 content，响应不拖到 access。
- `ngx.var` 取请求变量，`ngx.req` 读体改头，热路径先存局部变量，按来源解析参数与体。
- `lua_shared_dict` 原子计数做窗口限流，设容量与过期，多节点全局限流另用集中存储。
- JWT 必须验签并核对过期与声明，密钥从配置读取，身份头传给上游并防止外部伪造直达。
- `resty` 命令行先验证逻辑，`ngx.log` 分级记录；禁止阻塞系统调用与长循环，`ngx.sleep` 非阻塞不滥用。
- 上游调用走非阻塞 cosocket 并设超时，压测看 worker 占用与延迟，遵循 Nginx 阶段与事件模型。
