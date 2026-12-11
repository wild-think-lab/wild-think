---
title: 安全与边界：XSS、CSP 与凭证存放
module: 进阶篇
summary: 不可信内容默认是数据，讲清 XSS 形态与汇聚点、转义与 CSP 分工、凭证取舍和 postMessage 校验。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「javascript」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

前端安全的第一原则：任何进入页面的不可信内容，默认是数据，而不是代码。一旦把数据当成可执行结构交给解析器，注入就发生了。不可信输入来自 URL、表单、评论、第三方接口，经过转义、文本化或白名单校验后作为数据渲染到页面；漏转义时危险汇聚点把内容当结构解析，脚本被浏览器解析运行。这一章讲 XSS 形态与汇聚点、转义与 CSP 分工、凭证存放取舍、postMessage 校验与第三方供应链风险，只覆盖浏览器侧；后端 API 鉴权与服务端请求校验在对应安全章节。

### XSS 的三种形态

| 形态 | 进入路径 | 典型环节 |
| --- | --- | --- |
| 存储型 | 恶意内容先存服务端，再被其他用户加载 | 评论、昵称、公告 |
| 反射型 | 恶意内容随请求参数带回，本次页面直接渲染 | 搜索词、回显提示 |
| DOM 型 | 内容只在前端脚本拼接进 DOM，不经过服务端 | 路由参数、本地存储读取 |

三种形态的汇聚点相同：任何把不可信字符串拼成可解析结构的地方。常见危险汇聚点是 innerHTML、outerHTML、document.write、eval、new Function、setTimeout 字符串参数、URL 拼接后的跳转与资源加载。判断标准：这段字符串最终会不会被 HTML 解析器、JS 解析器或 URL 解析器当作结构处理。

### 转义与 CSP 的分工：第一道与兜底

```
第一道：输出转义 / 文本化（渲染前把内容变成纯文本）
兜底：  CSP（内容安全策略）——即使漏转义，也禁止脚本执行与外链加载
```

转义是第一道，按输出上下文即 HTML、属性、JS、URL 做对应编码，让特殊字符失去结构含义。CSP 是兜底，它不替你修复注入点，而是收紧浏览器允许执行的脚本来源与能力，限制注入后的破坏面。两者不能互相替代：只靠 CSP 不放转义，注入面仍在；只靠转义不设 CSP，一处疏漏就直接失守。

### CSP 关键指令怎么收紧

```
default-src  所有资源类型的兜底来源
script-src   脚本来源，单独收紧（覆盖 default-src）
style-src    样式来源
img-src      图片来源
object-src   插件类资源，通常直接设为 none
base-uri     限制 base 标签可改的基准地址
frame-src    允许嵌入的框架来源
```

nonce 每个响应随机生成一次，内联脚本带上对应 nonce 才允许执行；同一 nonce 不能复用给多个页面。strict-dynamic 信任由已加载脚本派生的脚本，配合 nonce 使用，逐步放宽第三方打包脚本。内联脚本、eval 类执行默认被收紧；历史包袱重的站点可以先以 Content-Security-Policy-Report-Only 只报告不拦截，观察后再切换为强制。

### 凭证存放：localStorage 与 HttpOnly Cookie 的取舍

| 存放位置 | JS 是否可读 | 主要风险 | 适用 |
| --- | --- | --- | --- |
| localStorage / sessionStorage | 可读 | 一旦 XSS，凭证被脚本直接读出 | 非敏感的前端状态 |
| HttpOnly Cookie | 不可读 | 防不住 CSRF，需 SameSite 缓解 | 会话凭证、敏感令牌 |

XSS 能读 localStorage：脚本与页面同源，存储内容一览无余；HttpOnly Cookie 对 JS 不可见，XSS 拿不到。CSRF 跨站请求伪造时浏览器会自动带上 Cookie，用 SameSite=Lax 或 Strict 限制跨站携带，敏感写操作再配合校验令牌。Cookie 配套 Secure 只走 HTTPS、Path 缩小作用域、明确过期时间；令牌短有效期、可吊销优先于长期常驻。

### 第三方脚本与供应链风险

页面加载的第三方脚本即统计、广告、客服、标签管理与你的代码同权限，一处被投毒即可影响全站。供应链风险包括依赖版本被劫持、维护者下线、typo-squatting、lock 文件未锁定导致安装版本漂移。落地手段是锁定版本与 lock 文件、定期评审依赖、第三方脚本加完整性校验与最小权限、script-src 只放行必要来源。

### postMessage 的 origin 校验

```
window.addEventListener('message', (event) => {
  ① 先校验 event.origin 是否在白名单内，不在直接返回
  ② 再校验 event.data 的类型与结构
  ③ 最后才处理消息，不向未知来源回传敏感数据
});
```

不校验 origin 等于给任意页面敞开通信口；targetOrigin 用通配符星号发送敏感数据同样危险。消息内容不可信：结构、类型都要判，不能直接取字段渲染。

### 边界与失效条件

CSP 不能替代转义，兜底策略限制破坏面，不消除注入点。SameSite 不防 SSRF，它管跨站浏览器请求，服务端发起的请求另有校验。转义必须按上下文，HTML 上下文的编码套到 JS 或 URL 上下文里会失效。白名单比黑名单可靠：允许明确可信的，其余拒绝；枚举危险字符容易漏。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 存储型 XSS | 恶意内容先存服务端，再被他人加载 |
| 反射型 XSS | 内容随参数带回，本次页面直接渲染 |
| DOM 型 XSS | 前端脚本拼接进 DOM，不经服务端 |
| 汇聚点 | 不可信字符串被拼成可解析结构的位置 |
| 输出转义 | 按上下文编码，使特殊字符失去结构含义 |
| CSP | 收紧脚本来源与能力的兜底策略 |
| HttpOnly | 对 JS 不可见的 Cookie 属性 |
| SameSite | 限制 Cookie 跨站携带的属性 |
| postMessage | 跨窗口通信，入口必须校验来源 |
| 供应链 | 第三方脚本与依赖被投毒或漂移的风险 |

合格前端安全与把数据当代码的差别在汇聚点收口、转义按上下文、CSP 兜底、凭证取舍、来源校验：

- 合格：不可信内容走 textContent 或按上下文转义，CSP 先报告后强制，会话凭证走 HttpOnly Cookie，postMessage 先验 origin 再验结构，依赖锁版本。
- 不合格：innerHTML 拼接输入，CSP 当转义替代，敏感凭证存 localStorage，postMessage 不验 origin，放任内联脚本与 eval。

**底线：不可信内容默认是数据；危险汇聚点不用 innerHTML 拼接；转义按上下文、CSP 做兜底；会话凭证走 HttpOnly Cookie 配 Secure 与 SameSite；postMessage 先验 origin 再验结构；第三方脚本与依赖收紧来源、锁定版本。**

## 二、动手：坏/好两版渲染对比与一条可落地的 CSP

1. 对比坏版与好版渲染：

```js
// render.js
// 坏：innerHTML 拼接，不可信字符串会被当作 HTML 解析
function badRender(el, name) {
  el.innerHTML = `<div>welcome, ${name}</div>`;
}

// 好：textContent 赋值，内容永远按纯文本处理
function goodRender(el, name) {
  const div = document.createElement('div');
  div.textContent = `welcome, ${name}`;
  el.replaceChildren(div);
}
```

2. postMessage 入口先验来源再验结构：

```js
window.addEventListener('message', (event) => {
  if (event.origin !== 'https://app.lab') return;
  if (typeof event.data !== 'object' || event.data === null) return;
  // 结构校验通过后再使用 event.data
});
```

3. 一条可落地的 CSP 响应头：

```text
Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-随机值'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-src 'none'
```

4. 观察两版渲染差异：

```text
把含尖括号与伪事件属性的字符串分别喂给两版
坏版被解析成节点，好版原样显示为文本；DevTools Network 看 CSP 头是否下发
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 页面出现未预期脚本执行 | 漏转义内容进了危险汇聚点 | 查 innerHTML、eval、URL 拼接链路 |
| CSP 报告大量脚本被拦截 | 脚本来源未列入 script-src | 核对 nonce、来源与 strict-dynamic |
| XSS 后会话令牌被读出 | 令牌存在 localStorage | 迁 HttpOnly Cookie，缩短有效期 |
| 跨站请求被自动带上凭证 | SameSite 未设置 | Cookie 补 SameSite=Lax 或 Strict |
| postMessage 收到异常数据 | 未校验 origin 与结构 | 入口先判 event.origin 再判 data |
| 第三方依赖更新后行为异常 | 供应链投毒或版本漂移 | 锁版本、查 lock 文件与变更记录 |
| 转义后仍能注入 | 编码上下文不匹配 | 核对输出上下文 HTML、属性、JS、URL |

## 四、五个坑

1. **把用户输入拼进 innerHTML**
   现象：DOM 型 XSS 最直接的入口，内容被解析成节点。
   原因：用 innerHTML 拼接不可信字符串。
   怎么避免：优先用 textContent，需要节点结构时先转义。

2. **把 CSP 当转义替代品**
   现象：以为设了 CSP 就可以不转义。
   原因：CSP 只限制破坏面，不消除注入点。
   怎么避免：转义做第一道，CSP 做兜底，两者并行。

3. **敏感凭证存 localStorage**
   现象：XSS 一站到底，会话凭证被脚本读出。
   原因：存储内容对同源脚本可读。
   怎么避免：会话凭证走 HttpOnly Cookie，配 Secure 与短有效期。

4. **postMessage 不验 origin 就回数据**
   现象：任意页面可构造消息骗取敏感内容。
   原因：入口未校验来源白名单。
   怎么避免：先验 event.origin 白名单，再校验 data 结构，不向未知来源回传敏感数据。

5. **放任内联脚本与 eval**
   现象：CSP 收紧时兜底失效。
   原因：内联脚本与 eval 类执行未单独规划。
   怎么避免：打包与第三方脚本按 nonce 或 strict-dynamic 规划，移除 eval 与字符串定时器。

## 五、检查清单

```
[ ] 渲染不可信内容一律走 textContent 或模板转义，不用 innerHTML 拼接
[ ] 禁用 eval、new Function 与字符串形式的定时器参数
[ ] 会话凭证放 HttpOnly Cookie，配 Secure 与 SameSite 属性
[ ] 服务端或网关下发 CSP，先 Report-Only 观察再强制
[ ] postMessage 入口先校验 origin 白名单，再校验消息结构
[ ] 第三方脚本只放行必要来源，关键依赖锁定版本与 lock 文件
[ ] 评审时按输出上下文核对转义方式，不靠黑名单枚举危险字符
[ ] 知道 localStorage 对同源脚本可读，不存敏感令牌
[ ] 能分清存储型、反射型、DOM 型 XSS 的进入路径
[ ] 有练习页面，敢把恶意字符串喂给两版渲染对比结果
```
