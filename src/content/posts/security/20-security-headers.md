---
title: 安全响应头：五个 header 挡住一大半低级攻击
description: 五个安全响应头各防什么，Nginx 头继承坑、HSTS preload 风险与 curl 在线工具验证。
date: 2024-06-06
tags: [安全,Web安全,HTTP]
---

### 起因：上线评审才发现响应头几乎是空的

有一类低级攻击不靠复杂漏洞，利用浏览器默认行为得手：协议降级、类型嗅探、iframe 嵌套点击劫持、Referer 泄露参数、随意调用定位麦克风。响应头是成本最低的防线，改几行配置就能收掉大部分攻击面。本文讲五个头防什么、Nginx 继承陷阱、HSTS preload 风险与验证；CSP 渐进上线在专文展开。

### 五个头分别防什么

**HSTS（Strict-Transport-Security）**：告诉浏览器后续一段时间内只用 HTTPS 访问本站，防止首次访问被降级到 HTTP。`max-age` 设记住秒数，`includeSubDomains` 覆盖子域。**X-Content-Type-Options: nosniff**：禁止浏览器猜测响应内容类型，防止上传的伪装文件被当成脚本执行，是最便宜也最该配的一个。**X-Frame-Options 或 CSP frame-ancestors**：限制谁能把本站页面嵌进 iframe，防点击劫持；现代写法用 `frame-ancestors` 指定可信来源，粒度更细。**Referrer-Policy**：控制跳转时 Referer 携带多少信息，推荐 `strict-origin-when-cross-origin`，同源发全路径、跨源只带来源。**Permissions-Policy**：关闭页面用不到的浏览器能力（定位、麦克风、摄像头、剪贴板等），缩小被滥用面。

各头防御层次不同：HSTS 与 Referrer-Policy 保护传输与来源信息，nosniff 与 frame-ancestors 约束浏览器解析与嵌入行为，Permissions-Policy 收窄设备与 API 权限。它们之间不互相替代，配置时按页面是否需要嵌入、是否调用设备逐项取舍；内部管理后台通常不需要定位与摄像头，可直接全部关闭。

```nginx
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "geolocation=(), microphone=(), camera=()" always;
```

| 响应头 | 主要防护 | 配置要点 |
| --- | --- | --- |
| HSTS | 协议降级、强制 HTTPS | 先小 max-age 验证，子域全支持 HTTPS 再 include |
| nosniff | 内容类型嗅探 | 始终加，值固定 nosniff |
| frame-ancestors | 点击劫持 iframe 嵌套 | 列可信来源，无需嵌入用 none |
| Referrer-Policy | Referer 泄露参数 | 跨源只发 origin，避免全路径外泄 |
| Permissions-Policy | 浏览器能力滥用 | 逐项关闭未使用的设备与 API |

### HSTS 的 preload 风险与上线节奏

HSTS 配 `preload` 后可申请加入浏览器预置列表，用户首次访问也强制 HTTPS；但这是不可逆程度较高的操作：一旦入列，后续即便撤掉响应头，浏览器端仍按预置策略走，且所有子域必须长期支持 HTTPS，某个子域还是 HTTP 会被直接打死。上线节奏建议先用较小的 `max-age`（如 300）观察一段时间，确认主域与子域 HTTPS 都正常、证书续期可靠，再逐步调大；preload 只在域名 HTTPS 基础设施成熟、长期不打算回退时才考虑。HSTS 只应在 HTTPS 响应上下发，HTTP 端口返回的 HSTS 不被浏览器采纳。

### Nginx add_header 的继承坑

Nginx 的 `add_header` 不会层层叠加：父级 server 配了多个头，子级 location 一旦写了自己的 `add_header`，父级那些头在该 location 下全部失效，只剩子级写的那几个。常见现象是首页响应头齐全，某个静态资源或 API location 下安全头集体丢失。规避方式：把公共头抽成 snippet 文件，各 server/location 统一 `include`；或子 location 把需要的头写全；用 headers-more 模块的 `more_set_headers` 可在追加语义下统一管理。改完要分别请求首页、静态资源、API 路径核对，不能只看一个页面。

```nginx
# /etc/nginx/snippets/security-headers.conf
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;

server {
    include /etc/nginx/snippets/security-headers.conf;
    location /api/ {
        # 若此处再写 add_header，上面 include 的头会失效，需一并补齐
    }
}
```

### 验证：curl 看头与在线评级

配置落地后用 `curl -I` 或 `curl -sI` 看响应头实际返回，逐条核对名称与值；注意分别请求 HTTP 跳转与 HTTPS 最终响应。在线工具 securityheaders.com 与 Mozilla Observatory 会按头齐全度评级并提示缺失项，适合上线前整体扫一遍。验证时关注两个易漏点：头是否只在部分 location 出现；HSTS 是否真的只由 HTTPS 返回。评级不是唯一目标，但头缺失、值写错、继承失效这类问题能被一次扫出。

跨域资源还要配合 CORP、COOP 等隔离策略，但那属于高安全场景的额外配置，普通站点先把这五个基础头配齐。响应头改动随 Nginx reload 生效，改动后回归一次首页、静态资源与 API 路径；证书与子域 HTTPS 状态变化时，回头复查 HSTS 的 max-age 与 includeSubDomains 是否仍合适。

```bash
curl -sI https://example.com | grep -iE "strict-transport|x-content|x-frame|referrer|permissions-policy"
```

### 落地检查清单

按域名梳理哪些子域支持 HTTPS，再决定 HSTS 的 max-age 与 includeSubDomains；nosniff 全站开启；不需要被嵌入的页面用 frame-ancestors 限制；Referrer-Policy 选跨源脱敏策略；Permissions-Policy 按业务关闭定位、麦克风、摄像头等未用能力。公共头抽到 snippet 统一 include，避免子 location 覆盖；curl 与在线工具各验一遍，后续新增页面或 location 时回归检查响应头，防止新路由把旧头丢掉。

### 本章要点

- HSTS 防协议降级，nosniff 防类型嗅探，frame-ancestors 防点击劫持，Referrer-Policy 防参数泄露，Permissions-Policy 收窄设备能力。
- HSTS 先小 max-age 验证子域 HTTPS，preload 不可逆程度高，基础设施成熟后再考虑。
- Nginx add_header 不叠加，子 location 写头会覆盖父级，用 snippet include 统一管理。
- curl -sI 逐条核对实际响应头，在线工具补全评级，首页与各 location 分别验证。
- 公共头集中维护，新增路由时回归检查，避免局部页面安全头丢失。
