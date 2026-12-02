---
title: CORS 落地：预检、Cookie 与多域名的那些坑
description: 讲清简单请求与预检请求差别、凭证模式下来源不能通配、跨站 Cookie 属性要求与多域名回显处理。
date: 2024-09-26
tags: [前端, 后端, API, 安全]
---

### 起因：跨域带 Cookie 的接口，浏览器预检直接拦掉

前端页面在一个域名下，接口跑在另一个域名下，不带凭证时接口能调通；一旦请求里带上 Cookie，浏览器就报跨域错误。这类问题不是接口权限问题，而是浏览器的同源策略在拦截响应。这一篇只讲 CORS 在落地时的具体规则与坑：哪些请求会触发预检、凭证模式下响应头怎么配、多域名白名单怎么回显，以及网关和业务层重复设置头会造成什么冲突。

### 简单请求与预检：OPTIONS 与请求头

跨域请求分两类。满足简单请求条件的（方法为 GET/POST/HEAD，头字段属于白名单集合，不含自定义头），浏览器直接发出，服务端在响应里回 `Access-Control-Allow-Origin`。不满足的请求，浏览器先发一个 `OPTIONS` 预检请求，带上 `Access-Control-Request-Method` 和 `Access-Control-Request-Headers`，询问服务端是否允许真实请求；预检通过后才发真实请求。

排查时先在浏览器网络面板看有没有 `OPTIONS` 请求及其状态码：预检失败表现为真实请求没发出，失败原因写在控制台。预检处理要在业务路由之前完成，OPTIONS 不进业务逻辑。怎么验证生效：构造一个带自定义头的接口请求，面板里先出现 OPTIONS 预检，预检响应允许后真实请求发出；简单请求直接进入真实请求阶段。

### Allow-Origin 与 credentials：不能用通配

带凭证（Cookie、授权头）的请求，响应必须满足两个条件：`Access-Control-Allow-Credentials` 为 `true`，并且 `Access-Control-Allow-Origin` 是具体的来源域名，不能是 `*`。规范里通配符 `*` 与凭证模式互斥，浏览器会拒绝这类响应。

错误与正确配置的对照：

```nginx
# 错误：带凭证时 Allow-Origin 不能用通配
add_header Access-Control-Allow-Origin "*";
add_header Access-Control-Allow-Credentials "true";

# 正确：回显具体来源域名
add_header Access-Control-Allow-Origin "https://app.example.com";
add_header Access-Control-Allow-Credentials "true";
```

服务端要从请求的 `Origin` 头判断是否在白名单内，命中才回显该来源；不在名单内不返回允许头。怎么验证生效：浏览器控制台无凭证相关拦截，响应头里 Allow-Origin 是具体域名而非 `*`，`Allow-Credentials` 为 `true`。

### Cookie 与 SameSite=None; Secure

跨站带 Cookie 时，Cookie 自身属性也要配合。`SameSite=None` 才允许跨站发送，且必须同时带 `Secure`，即只在 HTTPS 下传输；缺任一条件浏览器都不会把 Cookie 带上。这与 CORS 是两层约束：CORS 决定响应是否被浏览器读取，Cookie 属性决定凭证是否被浏览器发出。

后端下发 Cookie 的示例口径：

```javascript
response.setHeader(
  'Set-Cookie',
  'session=abc123; Path=/; SameSite=None; Secure; HttpOnly'
);
```

本地 HTTP 调试时注意：`SameSite=None; Secure` 的 Cookie 在非 HTTPS 下不会被保存，本地联调需要用 HTTPS 环境或单独的开发 Cookie 配置。怎么验证生效：请求发出时请求头里携带了 Cookie，响应下发的 Cookie 属性包含 `SameSite=None; Secure`，浏览器应用存储中 Cookie 状态正常。

### 多域名白名单回显与 Vary: Origin

一个后端可能服务多个前端域名。做法是维护来源白名单，请求 `Origin` 命中名单后，把该 Origin 原样回显到 `Access-Control-Allow-Origin`，而不是写死单一域名。回显时必须配合 `Vary: Origin`：缓存层按来源区分缓存内容，否则不同域名命中同一份缓存响应，会把 A 域名的允许头发给 B 域名。

| 来源情形 | 响应处理 | 不该做的事 |
| --- | --- | --- |
| 请求 Origin 在白名单内 | 回显该 Origin，带允许凭证头 | 回显 `*` 或写死其他域名 |
| 请求 Origin 不在名单内 | 不返回 CORS 允许头 | 为方便调试放行全部来源 |
| 多域名共用后端 | 配 `Vary: Origin` 区分缓存 | 不带 Vary 让缓存串域名 |
| 预检请求 | 放行方法与头字段，不进业务 | OPTIONS 被业务路由 404 |
| 带凭证请求 | 凭证头与具体 Origin 同时满足 | 只配 Allow-Credentials 不核对来源 |

怎么验证生效：分别用两个白名单域名发请求，响应 Allow-Origin 与各自 Origin 对应，缓存响应随 Origin 区分，非白名单来源拿不到允许头。

### 预检缓存与网关、业务层的头冲突

预检结果可以被浏览器缓存，`Access-Control-Max-Age` 给出缓存秒数，缓存期内同一接口不再重复发 OPTIONS。设这个值要权衡：过长的预检缓存会在后端策略调整后延迟生效，过短则预检请求频繁。

头冲突是落地时常见问题：网关层统一加了 CORS 头，业务框架又重复设置一次，响应里出现两个 `Access-Control-Allow-Origin`，浏览器视为非法。统一口径：CORS 头在网关或业务层只在一处设置，另一处关闭；上线前检查响应头不重复、不打架。

```nginx
add_header Access-Control-Max-Age "600";
add_header Vary "Origin";
```

怎么验证生效：预检响应带 `Access-Control-Max-Age`，二次访问同接口不再重复预检；响应头中各 CORS 字段只出现一次，网关与业务层没有重复追加。

### 本章要点

- 不满足简单请求条件的跨域调用先发 OPTIONS 预检，带 `Access-Control-Request-Method`/`Headers`，预检要在业务路由前处理
- 带凭证时 Allow-Origin 必须是具体域名，通配 `*` 与 `Allow-Credentials: true` 互斥
- 跨站 Cookie 要 `SameSite=None; Secure`，这是浏览器发凭证的前提，与 CORS 读取响应是两层约束
- 多域名按白名单回显 Origin 并配 `Vary: Origin`，避免缓存把允许头串给其他域名
- `Access-Control-Max-Age` 控制预检缓存时长；CORS 头只能一处设置，网关与业务层重复追加会导致响应非法
