---
title: 前端安全：CSP、点击劫持与依赖风险
module: 进阶篇
summary: CSP 白名单与 nonce/hash 的工作边界、点击劫持防御、第三方供应链与 SRI，以及 CORS 的真实定位。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「frontend」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

前端安全发生在浏览器侧：页面会加载第三方脚本、被其他站点嵌套、从接口取数据，这些环节各有风险面。这一章讲内容安全策略 CSP、点击劫持防御、第三方依赖与 SRI、CORS 的真实定位。后端 API 鉴权与注入在安全基础章节，这里只讲浏览器能控制的部分。

### CSP 在限制什么

CSP 通过响应头或 meta 声明页面允许加载哪些来源的脚本、样式、图片等。浏览器按策略拦截不合规资源，降低注入脚本执行的机会。CSP 是浏览器侧的一道限制策略，不替代服务端输入校验；它收紧默认放行的执行环境。

### 白名单、nonce 与 hash

```
白名单：按来源域名允许脚本加载
nonce：每次响应生成一次性随机值，脚本标签带同名值才放行
hash：对内联脚本内容算哈希，匹配才执行
```

纯域名白名单粒度粗；nonce 与 hash 用于放行特定内联脚本，而不是整体放开内联执行。CSP 先以 Report-Only 模式观察违规，再逐步收紧，避免直接拦掉正常功能。

### 点击劫持与防御

点击劫持是把目标页面嵌进透明或伪装的 iframe，诱导用户点到本想点的按钮。防御从页面侧声明不允许被嵌套：`frame-ancestors` 指令限制哪些来源可嵌入；旧浏览器靠 `X-Frame-Options`。被嵌页面自己加防御，配合服务端下发策略头。

### 第三方依赖与供应链

页面引入第三方脚本、组件库、统计代码，都等于信任对方代码。供应链风险包括依赖被投毒、版本含漏洞、停更失修。做法：固定版本、锁定来源、评估引入必要性；关键静态资源用 SRI 校验完整性。

### SRI 完整性校验

SRI 给引入的静态资源声明内容哈希，浏览器下载后比对，哈希不符就拒绝执行。它防止第三方资源被篡改或替换；只对同源或支持 CORS 的资源有效。SRI 与版本锁定配合，降低供应链篡改风险。

### CORS 的真实定位

CORS 是浏览器的跨源读取限制：服务端通过响应头声明哪些来源可读响应，浏览器据此放行或拦截。CORS 不是服务端鉴权，也不能阻止请求发出，只控制浏览器是否把响应交给页面。理解这一点，就不会把 CORS 当成访问控制手段。

### 前端安全的边界

前端措施能提高门槛、缩小风险面，但敏感操作的最终判断必须在服务端。前端隐藏、校验、策略都可被绕过；浏览器侧加固与服务端鉴权配合，不能互相替代。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| CSP | 限制页面可加载资源来源的策略 |
| nonce | 一次性随机值，放行特定内联脚本 |
| hash | 内联脚本内容哈希匹配放行 |
| 点击劫持 | 用嵌套 iframe 诱导误点 |
| frame-ancestors | 限制页面被哪些来源嵌入 |
| SRI | 静态资源内容完整性校验 |
| 供应链 | 第三方依赖与脚本的风险链路 |
| CORS | 浏览器跨源读取响应的限制机制 |

合格前端加固与堆安全头的差别在策略理解边界、nonce/hash 用对、点击劫持防御到位、依赖可控、CORS 定位清楚：

- 合格：CSP 先 Report-Only 再收紧，nonce/hash 精准放行，frame-ancestors 防嵌套，依赖锁版本配 SRI，明白 CORS 只管浏览器读取。
- 不合格：CSP 整体放开内联，不防嵌套，随意引第三方脚本，把 CORS 当鉴权，以为前端加固就够。

**底线：CSP 用白名单/nonce/hash 收紧资源来源；frame-ancestors 防点击劫持；第三方依赖锁版本、评必要、配 SRI；CORS 是浏览器读取限制不是鉴权；前端加固不替代服务端校验。**

## 二、动手：先 Report-Only 再收紧 CSP，并演示 frame-ancestors 拒绝被嵌

1. 先以仅报告模式下发 CSP：

```http
Content-Security-Policy-Report-Only: default-src 'self'; script-src 'self' https://cdn.example.com
# 预期：只上报违规不拦截，收集被拦的资源来源后再转强制模式
```

2. 收紧后强制 CSP：

```http
Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-abc123'
```

```html
<script nonce="abc123">
  // 带匹配 nonce 的内联脚本才被放行
</script>
```

3. 拒绝被嵌套：

```http
Content-Security-Policy: frame-ancestors 'none'
# 预期：页面不被任何站点 iframe 嵌入；按需改为允许指定来源
```

4. 给第三方资源加 SRI：

```html
<script src="https://cdn.example.com/lib.js"
        integrity="sha256-哈希值"
        crossorigin="anonymous"></script>
# 预期：下载内容哈希不符则拒绝执行；注意资源需支持跨源
```

5. 核对 CORS 响应头：

```http
Access-Control-Allow-Origin: https://app.example.com
# 预期：服务端声明可读响应的来源；浏览器据此放行读取，请求是否发出不受此头阻止
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 脚本被 CSP 拦截 | 来源或内联未被策略允许 | 核对 script-src 白名单、nonce 或 hash |
| 内联脚本整段被放行 | CSP 放开了 unsafe-inline | 改用 nonce 或 hash 精准放行 |
| 页面可被别人 iframe 嵌套 | 未配置 frame-ancestors | 加 frame-ancestors 限制嵌入来源 |
| 第三方脚本加载失败 | SRI 哈希不匹配 | 核对资源内容与哈希，更新完整性值 |
| 依赖爆出漏洞 | 引入的第三方版本失修 | 锁定版本，评估替换或升级 |
| 浏览器读不到跨源响应 | CORS 未声明允许来源 | 核对服务端 CORS 响应头 |
| 误以为 CORS 挡住了请求 | 混淆读取限制与请求拦截 | 理解 CORS 只控制浏览器读取响应 |
| 前端隐藏了敏感入口 | 前端措施被绕过 | 敏感操作回到服务端做鉴权 |

## 四、五个坑

1. **CSP 直接整体放开内联**
   现象：为兼容旧脚本允许 unsafe-inline。
   原因：未用 nonce/hash 精准放行。
   怎么避免：内联脚本按 nonce 或 hash 放行，先 Report-Only 观察再收紧。

2. **不防点击劫持**
   现象：页面被嵌入第三方页面诱导误操作。
   原因：缺嵌入限制策略。
   怎么避免：用 frame-ancestors 限定可嵌入来源，必要时配合 X-Frame-Options。

3. **随意引入第三方脚本**
   现象：供应链投毒或漏洞波及本站。
   原因：未评估必要性与版本。
   怎么避免：固定版本、减少第三方、关键资源配 SRI 校验。

4. **把 CORS 当访问控制**
   现象：以为配了 CORS 就挡住了未授权访问。
   原因：误解 CORS 是浏览器读取限制。
   怎么避免：CORS 只决定浏览器能否读响应，鉴权在服务端做。

5. **以为前端加固就足够**
   现象：前端校验与隐藏被绕过，后台受攻击。
   原因：把浏览器侧措施当最终防线。
   怎么避免：前端提高门槛，敏感判断与校验放到服务端。

## 五、检查清单

```
[ ] 说得出 CSP 限制页面资源加载来源的作用
[ ] 理解白名单、nonce、hash 三种放行方式的差别
[ ] 知道先 Report-Only 观察再转强制 CSP
[ ] 理解点击劫持的嵌套诱导原理
[ ] 会用 frame-ancestors 限制页面被嵌入
[ ] 知道第三方依赖的供应链风险面
[ ] 会用 SRI 校验静态资源完整性
[ ] 理解 CORS 是浏览器跨源读取限制而非鉴权
[ ] 分得清前端加固与服务端校验的边界
[ ] 有练习目录，敢写一条 CSP 与 frame-ancestors 策略并核对放行范围
```
