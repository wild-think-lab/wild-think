---
title: CORS 落地：预检、Cookie 与多域名的那些坑
description: 跨域落地：简单请求与预检触发条件，允许系列字段语义，带凭证限制，多域名回显与缓存标记，预检缓存与排障读法。
date: 2024-09-26
tags: [前端,后端,API,安全]
---

### 起因：前端调后端跨域报红，不知道是预检没过还是凭证没带

前后端分离后浏览器报跨域错误，接口有时能通、有时被预检拦住，带 Cookie 时怎么配都不对，多域名环境分不清固定来源还是动态回显。本篇讲清简单请求与预检触发条件、Allow 系列字段含义，带凭证限制，多域名回显与 Vary，以及 Max-Age 和 403 排障。同源与网络层先排除，再看响应头。

### 简单请求与预检的触发条件

浏览器把满足条件的请求归为简单请求：方法是 GET、HEAD、POST，头字段限于少数安全名单，`Content-Type` 为表单、纯文本等允许值，不带自定义头与凭证之外的特殊设置。不满足这些条件就先发预检 OPTIONS 请求，询问服务端是否允许实际请求的方法、头与来源，通过后再发真实请求。

```text
简单请求：直接发实际请求，响应头回允许来源
预检请求：先 OPTIONS 问方法/头/来源，通过后再发实际请求
```

判断卡在简单请求还是预检阶段，看浏览器网络面板有没有 OPTIONS 记录。自定义请求头、PUT/DELETE 方法、JSON 内容类型通常都会触发预检。预检失败时真实请求根本没发出，后端日志看不到实际接口调用，这一点常被误判为服务没收到请求。

### Allow 系列字段的语义

`Access-Control-Allow-Origin` 声明允许的来源；`Access-Control-Allow-Methods` 允许的方法；`Access-Control-Allow-Headers` 允许携带的自定义头；`Access-Control-Allow-Credentials` 表示是否允许携带凭证；`Access-Control-Max-Age` 缓存预检结果的秒数。每个字段回答浏览器一个具体问题，缺哪个头就报对应限制。

```http
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Methods: GET, POST, PUT, DELETE
Access-Control-Allow-Headers: Content-Type, Authorization
Access-Control-Allow-Credentials: true
Access-Control-Max-Age: 600
```

| 响应头 | 作用 | 常见错误 |
| --- | --- | --- |
| Allow-Origin | 允许的来源 | 多域名时写死错误来源 |
| Allow-Methods | 允许的方法 | 漏掉实际用到的 PUT |
| Allow-Headers | 允许的自定义头 | 没回显前端带的头 |
| Allow-Credentials | 是否带凭证 | 与通配来源冲突 |
| Max-Age | 预检缓存时长 | 设 0 导致每次重复预检 |

预检返回的允许方法与头要覆盖实际请求用到的集合，漏一个就被浏览器拦下。响应头是服务端或网关加的，前端无法绕过浏览器校验。排障时先看 OPTIONS 与实际请求各自的响应头，对比缺哪一项。

### 带 Cookie：不能用通配，必须开凭证

请求携带 Cookie 或凭证时，前端要设置凭证模式，服务端 `Allow-Credentials` 为 true，且 `Allow-Origin` 不能返回 `*`，必须回显具体来源。通配来源与凭证同时使用会被浏览器拒绝，即使后端返回了也不生效。凭证场景下来源必须一一匹配，不能图省事用星号。

```javascript
// 前端携带凭证
fetch('/api/order', { credentials: 'include' })
```

```http
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Credentials: true
```

跨域 Cookie 还要配合 SameSite、Domain 与安全属性设置，CORS 只解决浏览器跨域放行，不替代 Cookie 自身策略。二级域名、多环境来源分别纳入允许清单，不要把生产来源开到测试环境。凭证相关报错在控制台指向凭证与来源不匹配，先核对这两项。

### 多域名动态回显与 Vary: Origin

允许多个来源时，服务端校验请求 `Origin` 是否在白名单内，命中后把该来源原样回显到 `Allow-Origin`，而不是返回列表或通配。响应带上 `Vary: Origin`，告诉缓存节点不同来源要分别缓存，避免一个来源的响应被复用给另一个来源。白名单校验在服务端完成，不能把校验完全交给浏览器。

```http
Access-Control-Allow-Origin: https://app.example.com
Vary: Origin
Access-Control-Allow-Credentials: true
```

几种做法中，回显固定单来源只适合简单站点；白名单动态回显配合 Vary: Origin 保证缓存安全；返回通配在凭证场景与浏览器冲突被拒，只在无凭证时可用；把来源列表拼进头浏览器不识别，不应使用。

来源缺失的同源请求不强制返回允许头；重定向、二级跳转场景核对最终来源是否仍在白名单。网关、CDN 可能覆盖或丢失响应头，动态回显在最靠近后端的一层处理，并验证缓存层没有改写。新增域名时先加白名单再发布前端入口。

### Max-Age 与预检 403 排障

`Max-Age` 让浏览器在一段时间内缓存预检结果，减少重复 OPTIONS；设得过长，来源或方法变更后旧缓存仍可能影响，调试时可临时设 0。预检返回 403 时，先读 OPTIONS 响应：是来源不在白名单、方法或头没被允许，还是网关鉴权拦截了 OPTIONS 请求。

```bash
# 直接复现预检请求，查看响应头
curl -i -X OPTIONS https://api.example.com/order \
  -H "Origin: https://app.example.com" \
  -H "Access-Control-Request-Method: PUT" \
  -H "Access-Control-Request-Headers: Authorization"
```

排障时按现象对号入座：OPTIONS 返回 403/404 先看网关或路由是否放行预检；真实请求被拦且没有 OPTIONS，多为简单请求来源不匹配；凭证报错查是否用了通配来源或没开 Credentials；多来源串缓存是缺少 Vary: Origin；每次都发 OPTIONS 则是 Max-Age 过短或缓存失效。

OPTIONS 常被鉴权中间件当成需要登录的请求拦下，要让预检匿名通过。排障区分浏览器控制台报错、实际响应头与网络层连通：能 curl 通但浏览器拦，基本是 CORS 头问题；curl 也不通则是网络或服务本身问题。结论落到具体缺失的头或来源，再对应配置修改。

预检请求本身不带业务报文，排查时不要在 OPTIONS 上找业务参数；重点看响应头是否回了正确的来源、方法与头。跨域报错在浏览器控制台给出具体缺失项，按提示对照服务端返回头。网关、负载均衡与 CDN 任一环节都可能改写或移除 CORS 头，逐层确认响应头到达浏览器时仍然完整。

预检缓存时长按变更频率设定，接口频繁调整时缩短 Max-Age，避免旧的允许范围长期驻留浏览器。

来源白名单在服务端统一维护，新增域名走配置发布，不在代码里散落判断。

### 本章要点

- 简单请求直发，自定义头/特殊方法触发 OPTIONS 预检，预检没过真实请求不发出。
- Allow 系列头分别约束来源、方法、头、凭证与缓存，缺哪个浏览器报哪项。
- 带凭证必须回显具体来源并开 Credentials，`*` 与凭证不能共存。
- 多来源白名单校验后动态回显，配 `Vary: Origin` 防止缓存串用。
- Max-Age 控制预检缓存，403 先分清是来源方法头不允许还是网关拦下 OPTIONS。
