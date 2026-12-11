---
title: 联调与调试：CORS、代理、抓包三件事
module: 进阶篇
summary: 跨域到底是谁拦的、预检请求什么时候触发、Cookie 为什么带不过去，以及怎么把一次失败请求看到底。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「frontend」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

**CORS 不是"服务器拒绝你"，而是"浏览器阻止你读取响应"。**

```
请求其实发出去了，服务器也返回了 → 浏览器检查响应头里有没有 Access-Control-Allow-Origin
没有 → 把响应丢掉，控制台报 CORS error
```

这解释了两个常见困惑：Postman/curl 能通、浏览器不通，是因为只有浏览器执行同源策略；服务器日志里有请求但前端报错，说明请求到达了，只是响应被浏览器拦下。

### 同源的定义

```
同源 = 协议 + 域名 + 端口 三者完全相同
http://a.com:80 与 https://a.com:443 不同源（协议、端口都不同）
```

跨域四种解法：

| 方案 | 适用 | 代价 |
| --- | --- | --- |
| 服务端加 CORS 头 | 前后端都能改 | 需正确处理凭据与预检 |
| 开发代理（Vite proxy） | 仅本地开发 | 生产仍需服务端方案 |
| 同域部署（后端反代前端） | 生产常用 | 需要网关配置 |
| JSONP | 已过时 | 只支持 GET |

### 预检报文逐行解读

非简单请求先发到 `OPTIONS`，浏览器靠响应头判断能否继续：

```
OPTIONS /users HTTP/1.1
Origin: https://portal.demo.local
Access-Control-Request-Method: POST
Access-Control-Request-Headers: content-type,authorization
```

```
HTTP/1.1 204
Access-Control-Allow-Origin: https://portal.demo.local
Access-Control-Allow-Methods: GET,POST,PUT,DELETE
Access-Control-Allow-Headers: Content-Type,Authorization
Access-Control-Max-Age: 7200
Vary: Origin
```

判据：`Request-Method` 必须出现在 `Allow-Methods`；`Request-Headers` 必须出现在 `Allow-Headers`；来源必须被 `Allow-Origin` 接受。

### 四种典型报错原文

```
① No 'Access-Control-Allow-Origin' header is present on the requested resource
② Request header field authorization is not allowed by Access-Control-Allow-Headers
③ Method POST is not allowed by Access-Control-Allow-Methods
④ The value of the 'Access-Control-Allow-Origin' header must not be '*' when credentials mode is 'include'
```

判据：报错原文点名哪个头或方法不被允许，就先核对对应响应头，不笼统怀疑网络。

### 凭据模式禁止通配

```
① 前端：fetch(url, { credentials: 'include' })
② 服务端：Access-Control-Allow-Credentials: true
③ 服务端：Allow-Origin 必须是具体域名，不能是 *
```

通配 `*` 与凭据模式浏览器直接拒绝；跨站 Cookie 还要 `SameSite=None; Secure` 且必须 HTTPS。

### 代理为什么能绕开跨域

浏览器请求同源的 `/api`，开发服务器转发到后端；浏览器只看请求的是同源地址，转发发生在服务端，不涉及同源策略。

一套合格的 CORS 调试与一套不合格的，差别在分清拦截方、逐头对照、凭据条件齐：

- 合格：判断是浏览器拦响应还是服务端拒请求，预检逐头对照，凭据三条件齐全，`Vary: Origin` 防缓存污染。
- 不合格：curl 能通就怪浏览器，通配加凭据，错误响应没带头，OPTIONS 走进业务逻辑。

**底线：CORS 是浏览器读响应受限；预检逐头对照；凭据模式 Origin 不用 *；错误响应也要带头；加 Vary: Origin。**

## 二、动手：Vite 代理 + 服务端 CORS

1. Vite 开发代理：

```js
// vite.config.js
const cfg = defineConfig({
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ''),
      },
    },
  },
});
export default cfg;
```

前端统一走相对路径，环境变量只决定是否加前缀：

```js
const base = import.meta.env.VITE_API_BASE || '/api';
fetch(`${base}/users`, { credentials: 'include' });
```

2. 服务端最小 CORS 配置（Go 示例）：

```go
w.Header().Set("Access-Control-Allow-Origin", "https://portal.demo.local")
w.Header().Set("Access-Control-Allow-Credentials", "true")
w.Header().Set("Vary", "Origin")
if r.Method == http.MethodOptions {
    w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE")
    w.Header().Set("Access-Control-Allow-Headers", "Content-Type,Authorization")
    w.Header().Set("Access-Control-Max-Age", "7200")
    w.WriteHeader(http.StatusNoContent)
    return
}
```

3. 用 curl 带 Origin 复现预检，与 DevTools Network 对照：

```
$ curl -i -X OPTIONS http://127.0.0.1:8080/users \
  -H 'Origin: https://portal.demo.local' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: authorization'
HTTP/1.1 204
Access-Control-Allow-Origin: https://portal.demo.local
Access-Control-Allow-Headers: Authorization
```

预期：预检返回 204，方法与头都被允许；缺哪个头，对照上面四类报错原文定位。DevTools Network 里看 `OPTIONS` 的响应头与浏览器控制台 CORS 提示，二者一致即定位到服务端配置。

**演练要求**：能分清是浏览器拦响应还是服务端拒请求；预检报文逐头对照；凭据三条件齐全；错误响应也带 CORS 头；加 `Vary: Origin`；curl 与 DevTools 结果能对上。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 缺 Allow-Origin 报错 | 服务端未返回该头 | 响应头与是否命中 OPTIONS |
| 预检 4xx | 未处理 OPTIONS 路由 | 路由与中间件顺序 |
| authorization 头不被允许 | Allow-Headers 未含该头 | 预检 Allow-Headers 配置 |
| POST 方法不被允许 | Allow-Methods 未含 POST | 预检 Allow-Methods 配置 |
| Cookie 带不过去 | 缺 credentials 或 Origin 写成 * | 凭据三条件逐条核对 |
| 偶发 CORS（部分用户） | CDN 缓存了错误 Vary | 是否带 Vary: Origin |
| 请求 200 但前端拿不到数据 | 响应被浏览器拦截 | 控制台 CORS 提示 |
| 代理生效但线上 404 | 生产未配反代 | 网关路由与前缀 |

## 四、五个坑

1. **Allow-Origin: * 又带 credentials**
   现象：浏览器直接拒绝，报凭据模式不能用通配。
   原因：通配来源与携带 Cookie 不可共存。
   怎么避免：凭据模式下 Origin 回显具体白名单域名。

2. **只在成功分支设 CORS 头**
   现象：错误响应没有头，前端只看到 CORS error 而非真实错误。
   原因：中间件没在所有响应上统一加头。
   怎么避免：CORS 头在最外层中间件统一设置，错误路径也带上。

3. **把预检当普通请求处理**
   现象：OPTIONS 走进业务逻辑，返回 401。
   原因：预检未被单独短路处理。
   怎么避免：OPTIONS 在 CORS 中间件直接返回 204，不进业务。

4. **生产仍用开发代理地址**
   现象：请求打到 localhost 自己机器。
   原因：环境变量未切换，生产缺反代。
   怎么避免：生产走同域反代，环境变量按构建注入。

5. **跨站 Cookie 没设 SameSite**
   现象：凭据请求不带 Cookie。
   原因：SameSite 默认策略拦截跨站 Cookie。
   怎么避免：跨站设 `SameSite=None; Secure`，站点必须 HTTPS。

## 五、检查清单

```
[ ] 前端统一相对路径 + 环境变量前缀
[ ] 开发用代理，生产用反代同域
[ ] 服务端 CORS 头在所有响应上设置
[ ] 预检单独处理返回 204
[ ] Allow-Methods/Headers 覆盖实际请求
[ ] 带 Cookie 三条件齐全且走 HTTPS
[ ] 凭据模式 Origin 为具体域名，不用 *
[ ] 加 Vary: Origin 防缓存污染
[ ] 报错原文能对应到具体缺失的头
[ ] curl 与 DevTools Network 结果可对照
```
