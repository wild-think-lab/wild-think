---
title: 前端安全：CSP、点击劫持与依赖风险
module: 进阶篇
summary: CSP 白名单与 nonce/hash 的工作边界、点击劫持防御、第三方供应链与 SRI，以及 CORS 的真实定位。
minutes: 55
---

## 一、先弄懂它是什么

**前端安全不是"把访客挡在页面外"，而是限制当前页面上下文能加载、执行、嵌入哪些来源与内容。**

多数防线落在响应头与依赖供应链上：CSP 管页面能取哪些脚本样式，`frame-ancestors` 管谁能把本页嵌进框架，SRI 管第三方资源内容是否被篡改，依赖审计管住安装时引入的代码。

### CSP 的工作方式

`Content-Security-Policy` 响应头本质是一份白名单：`default-src` 兜底，`script-src`、`style-src`、`img-src` 等分指令细化某类资源。未被列出的来源默认不放行。

```
来源放行方式
  域名白名单：列出允许的具体来源
  nonce：每次请求生成随机值，内联脚本带上才放行
  hash：对内联脚本内容算哈希，匹配才放行
报告模式
  Report-Only：只收集违规上报，不拦截，先摸清现状
  强制模式：违规直接拒绝加载或执行
```

**判据**：内联脚本在 CSP 下默认被挡；要放行必须配 nonce 或内容 hash，`'unsafe-inline'` 一开，脚本注入的主要防线就被削弱。

### CSP 能挡什么，挡不住什么

| 边界 | 说明 |
| --- | --- |
| 能缓解 | 未授权来源的脚本加载、危险内联脚本执行 |
| 挡不住 | 已被白名单放行的合法第三方脚本作恶 |
| 挡不住 | 服务端把恶意内容写进了合法来源 |
| 不能替代 | 输出转义与模板编码——XSS 根因仍在数据出口 |

**判据**：CSP 是纵深防御的一层，不是 XSS 的根治；根上要做输出转义，CSP 负责在出口漏了时降低被利用的后果。

### 常用 CSP 指令对照

| 指令 | 管什么 | 典型取值 |
| --- | --- | --- |
| `default-src` | 未单独列出的资源兜底 | `'self'` |
| `script-src` | 可执行脚本的来源 | `'self'`、nonce 或 hash |
| `style-src` | 样式与内联样式来源 | `'self'`，按需谨慎放行 |
| `img-src` | 图片与图标来源 | `'self'`、`data:`、占位域 |
| `connect-src` | `fetch` / XHR / WebSocket 目标 | 具体后端占位域 |
| `frame-ancestors` | 谁能把本页嵌进框架 | `'none'` 或具体来源 |

**判据**：指令只约束对应类型的资源；`script-src` 管不到图片，`img-src` 也放不了脚本。漏配某类资源时，回退到 `default-src` 兜底，不要把每个指令都写成最宽松的值。

**报告通道**：Report-Only 与强制模式都可以把违规发到上报地址；先在报告里看清楚违规来源、被挡资源类型与发生页面，再决定白名单补哪一条，而不是看到报错就整体放宽。

### 点击劫持与框架边界

恶意页面把目标站嵌进透明框架，诱导用户在不知情下点击。防御手段分两层：

| 手段 | 粒度 | 局限 |
| --- | --- | --- |
| `X-Frame-Options` | `DENY` / `SAMEORIGIN` | 粗，不能列出多个具体来源 |
| `frame-ancestors` | 可列允许嵌入的具体来源 | 较新写法，旧浏览器兼容另议 |

**方向别搞反**：`frame-ancestors` 控制"谁能嵌我"；`frame-src` 控制"我能嵌谁"。两者作用对象相反，配错方向起不到防御作用。

### 第三方依赖与供应链风险

```
供应链：npm 包被劫持、发布带恶意代码的新版本
安装脚本：postinstall 在 npm install 时自动执行，能跑本机命令
缓解：lockfile 锁定版本、最小化直接依赖、定期审计、审查安装脚本
```

**判据**：只锁版本不审 transitive 依赖仍有风险；新加依赖先看维护状态、安装脚本与依赖树，再决定是否引入。

### 子资源完整性 SRI

给第三方 CDN 上的脚本与样式附带 `integrity` 哈希，浏览器下载后校验内容与哈希一致才执行；内容被篡改或替换，直接拒绝加载。`crossorigin` 属性按资源类型配齐，否则校验可能不生效。

### CORS 与同源策略的边界

```
同源策略：限制脚本跨源读取响应，但请求本身仍会发出
CORS：浏览器对跨源读取的放行规则，不是访问控制
鉴权：真正的授权必须在服务端校验身份，不能靠 CORS 头
```

**判据**：`Access-Control-Allow-Origin` 不能防盗刷——非浏览器客户端可以无视浏览器规则直接发请求；把它当鉴权手段是最常见的误判。

## 二、动手：先 Report-Only 再收紧 CSP，并演示 frame-ancestors 拒绝被嵌

实验依赖：静态本地服务即可，下面的响应头用本地开发服务（如 Vite 自定义中间件或任意本地服务）下发；地址一律使用文档保留段与占位域名，不指向真实公网站点。

```text
# 阶段一：Report-Only，只收集不拦截，先观察哪些来源会违规
Content-Security-Policy-Report-Only: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; report-uri /csp-report

# 阶段二：违规清零后切强制模式，内联脚本改用 nonce
Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-random-per-request'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'
```

```text
# 只允许同源嵌入，拒绝其他任何站点把本页套进框架
Content-Security-Policy: frame-ancestors 'self'
X-Frame-Options: SAMEORIGIN
```

第三方脚本走 SRI 校验时，链接上附带算好的哈希：

```text
integrity="sha256-<base64-digest>" crossorigin="anonymous"
```

依赖审计在项目根目录执行：

```bash
npm audit
npm ls <package-name>
```

**观察点**：Report-Only 下页面照常运行，控制台只出现违规上报而不拦截；切到强制模式后，未列来源的脚本被拒绝执行；`frame-ancestors 'none'` 时本页在框架内显示为拒绝嵌入；`npm audit` 列出的高危条目要回溯到具体包与锁文件版本。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 控制台报拒绝执行内联脚本 | CSP 挡住了 `inline` 脚本 | 是否配 nonce/hash，或去掉内联 |
| 第三方脚本加载被拒 | `script-src` 未列该来源 | 白名单条目与实际请求域名 |
| 页面被套进他人站点仍可点击 | 未设框架防御头 | `frame-ancestors` / `X-Frame-Options` |
| 安装依赖时执行了陌生命令 | 包带 `postinstall` 脚本 | 包脚本、锁文件、依赖来源 |
| CDN 资源被替换后仍被执行 | 缺少 SRI 校验 | `integrity` 哈希与 `crossorigin` |
| 以为 CORS 头能防止刷接口 | 把浏览器放行当鉴权 | 服务端是否独立校验身份 |
| 收紧 CSP 后页面大面积报错 | 一开始就上强制模式 | 缺 Report-Only 收集阶段 |

## 四、五个坑

1. **CSP 一开始就全量强制**：误拦合法内联与第三方资源导致业务崩，先 Report-Only 跑一轮收集违规。
2. **内联脚本靠 `'unsafe-inline'` 放行**：脚本注入的主要防线被绕过，改用 nonce 或 hash。
3. **把 CORS 头当访问控制**：非浏览器客户端照发请求，敏感操作必须服务端鉴权。
4. **依赖不锁版本、不审计**：供应链投毒随安装进入项目，用 lockfile 固定并定期跑审计。
5. **信任第三方 CDN 不校验内容**：资源被篡改即被执行，关键第三方资源带 SRI 哈希。

## 五、检查清单

```text
[ ] 先 Report-Only 收集违规清单，清零后再切强制 CSP
[ ] 内联脚本用 nonce 或内容 hash，避免启用 unsafe-inline
[ ] frame-ancestors 明确拒绝嵌入或限定可嵌入来源
[ ] 直接依赖最小化，lockfile 锁定版本并定期审计
[ ] 关键第三方脚本与样式附带 SRI 哈希
[ ] 敏感操作在服务端鉴权，不依赖 CORS 或前端限制
[ ] 安装前审查依赖的 postinstall 脚本与维护状态
```
