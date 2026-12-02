---
title: CSP 落地：nonce、上报与渐进上线
description: 用 nonce 与 strict-dynamic 收窄脚本来源，先上报观察再强制，讲上报指令差别与第三方取舍。
date: 2023-11-21
tags: [安全, 前端, 加固, 合规]
---

### 起因：页面要接统计脚本，又不敢把内联全放开

一个站点准备接第三方统计和客服挂件，前端里还有不少历史遗留的内联脚本。直接放开脚本来源，等于把站点脚本执行权交出去；一刀切禁掉内联，页面当场报错。站内已有响应头篇列过安全相关的五个 header，这一篇不重复那张清单，只讲 CSP 这一条策略怎么从观察走到强制，以及 nonce、上报端点、第三方脚本分别怎么处理。

CSP（Content-Security-Policy）由响应头下发，浏览器按指令判断哪些脚本、对象、嵌套框可以加载。它的价值不是一条策略写死，而是分阶段上线：先只记录违规不拦截，把真实使用情况摸清，再逐步收窄，最后强制。

### 指令分层：default-src 兜底，其余按类型收紧

`default-src` 是所有资源类型的兜底来源；没被单独覆盖的指令都继承它。常用指令各管一类资源：

```nginx
# 强制模式下的策略骨架（先在 Report-Only 下观察）
add_header Content-Security-Policy "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'" always;
```

- `script-src`：控制可执行脚本的来源，是 CSP 最关键的一条。
- `object-src`：控制 `<object>`、`<embed>`、`<applet>` 这类插件资源，现代站点通常直接 `'none'`。
- `frame-ancestors`：控制谁能把本站页面嵌进 iframe，替代旧式的帧头方案；它只约束别人嵌本站，不约束本站嵌别人。
- `object-src 'none'` 与 `frame-ancestors 'none'` 属于收窄收益高、误杀风险低的两项，适合先上。

`default-src` 不要留空，也不要写成通配；兜底一旦宽松，单条指令漏配就等于放开。

### nonce 与 strict-dynamic：不再靠域名白名单放行脚本

内联脚本要被允许，常见两种做法：给它 `unsafe-inline`，或者用一次性 nonce。nonce 由服务端每次请求生成一段随机 base64，写进响应头和内联标签的 `nonce` 属性；浏览器只放行带当前 nonce 的内联脚本。

```html
<script nonce="YWJjMTIzNHZhbHVl" src="/app.js"></script>
```

配合 `'strict-dynamic'`：被 nonce 放行的脚本可以进一步加载它自己引入的脚本，这条信任链向下传递。一旦启用 strict-dynamic，脚本白名单里的域名来源对动态加载基本不再起放行作用，放行依据是"由已授权脚本拉起"，而不是域名名单。这样做的好处是新增依赖不用反复改头；代价是要确认入口脚本确实来自自己控制的页面。

### 先上报后强制：Report-Only 与两个上报指令

上线第一步不下发强制策略，而是用 `Content-Security-Policy-Report-Only`。浏览器照常加载页面，只把违规行为上报，不拦截；先攒一段时间报表，看真实页面到底引用了哪些来源。

上报地址有两个相关指令，容易混：`report-to` 是 CSP Level 3 的结构化上报机制，配合端点组声明使用；`report-uri` 是旧指令，直接给一个上报 URL，目前浏览器仍普遍兼容。稳妥做法是两个都写，`report-to` 走新机制，`report-uri` 兜底：

```nginx
add_header Content-Security-Policy-Report-Only "default-src 'self'; script-src 'nonce-<base64>' 'strict-dynamic'; object-src 'none'; frame-ancestors 'none'; report-to csp-endpoint; report-uri /csp-violation-report" always;
```

上报端点要能接收浏览器发来的违规 JSON，记录被拦截的指令、被拦资源地址、页面路径。观察期内区分两类报表：一类是真有问题的来源，一类是页面自身遗漏的合法引用；后者先补 nonce 或补指令，前者才是风险。

### 渐进上线顺序与第三方脚本取舍

上线节奏建议分三段：先只开 Report-Only，跑一到两个版本周期，把报表里的合法引用补齐；再在强制模式下收窄 `object-src`、`frame-ancestors` 这类低风险指令；最后才收紧 `script-src`。第三方脚本（统计、广告、客服挂件）是主要取舍点：它们由外部域名提供，一旦被投毒或劫持，在本站上下文里同样有执行权。能换成自家打包的就不引外链；必须引的，用 strict-dynamic 让信任链跟着入口脚本走，而不是把第三方域名长期写进白名单。

`unsafe-inline` 必须拿掉。它直接告诉浏览器不校验内联来源，等于把 CSP 对内联脚本的约束架空；即便配合 nonce，规范上浏览器也会因存在 nonce 或 strict-dynamic 而忽略 unsafe-inline 的放行作用，留着它只会让人误判策略宽度。怎么验证生效：DevTools 控制台不再出现违规提示，上报端点收不到未解释的报表，再把头从 Report-Only 换成强制模式；强制后保留一个版本周期观察，出现误杀能快速回退到上报模式。

### 判断表：CSP 条目怎么定

| 资源类型 | 推荐口径 | 别这么用 |
| --- | --- | --- |
| 插件类 object/embed | `object-src 'none'` | 为兼容旧插件留插件域名 |
| 页面被嵌套 | `frame-ancestors 'none'` 或限定自家域 | 留通配允许任意站点嵌入 |
| 本站内联脚本 | 按请求生成 nonce 放行 | 长期挂 `unsafe-inline` 图省事 |
| 依赖链较深的脚本 | strict-dynamic 沿信任链传递 | 把一长串第三方域名写进白名单 |
| 观察阶段 | Report-Only 先收报表 | 第一天就上强制策略 |
| 第三方统计挂件 | 优先自家打包，必须外链再受控放行 | 引外链且把它域名永久白名单 |

### 本章要点

- `default-src` 兜底，`script-src` 管脚本，`object-src 'none'` 与 `frame-ancestors` 是先收窄的低风险项
- nonce 按请求生成、写进标签属性，配合 strict-dynamic 沿信任链放行脚本，放行依据不再是域名名单
- 上线先 `Content-Security-Policy-Report-Only` 只上报不拦截，`report-to` 走新机制、`report-uri` 旧指令兜底，两个都写
- 节奏是先补合法引用、再收窄低风险指令、最后收紧脚本源；第三方脚本能打包就不引外链
- unsafe-inline 架空对内联脚本的约束，必须移除；nonce/strict-dynamic 存在时浏览器也会忽略它的放行作用
