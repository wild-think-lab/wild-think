---
title: 联调与调试：CORS、代理、抓包三件事
module: 进阶篇
summary: 跨域到底是谁拦的、预检请求什么时候触发、Cookie 为什么带不过去，以及怎么把一次失败请求看到底。
minutes: 50
---

## 一、先弄懂它是什么

**CORS 不是"服务器拒绝你"，而是"浏览器阻止你读取响应"。**

```
请求其实发出去了，服务器也返回了 → 浏览器检查响应头里有没有 Access-Control-Allow-Origin
没有 → 把响应丢掉，报 CORS error（控制台里显示的就是这个）
```

**这解释了两个常见困惑**：

```
① Postman/curl 能通，浏览器不通 → 因为只有浏览器执行同源策略
② 服务器日志里有请求，但前端报错 → 请求到达了，只是响应被浏览器拦下
```

### 同源的定义

```
同源 = 协议 + 域名 + 端口 三者完全相同
http://a.com:80 与 https://a.com:443 不同源（协议、端口都不同）
```

**跨域的四种解法**：

| 方案 | 适用 | 代价 |
| --- | --- | --- |
| 服务端加 CORS 头 | 前后端都能改 | 需要正确处理凭据与预检 |
| 开发代理（Vite `server.proxy`） | 仅本地开发 | 生产仍需服务端方案 |
| 同域部署（后端反代前端） | 生产常用 | 需要网关配置 |
| JSONP | 已过时 | 只支持 GET |

### 预检请求何时触发

```
"简单请求"（GET/HEAD/POST + 少数 Content-Type）→ 直接发
其余（PUT/DELETE、自定义头、application/json）→ 先发 OPTIONS 预检
```

**判据**：Network 里出现 `OPTIONS` 且 4xx → 服务端没处理预检，或者 `Access-Control-Allow-*` 不全。

### 带 Cookie 的三个条件

```
① 前端：fetch(url, { credentials: 'include' })
② 服务端：Access-Control-Allow-Credentials: true
③ 服务端：Access-Control-Allow-Origin 必须是具体域名（不能是 *）
```

**另外**：跨站 Cookie 还要 `SameSite=None; Secure`，且必须是 HTTPS。

### 代理为什么能"绕过"跨域

```
浏览器请求的是同源的 /api → 开发服务器把请求转发到后端
浏览器只看"我请求的是同源地址"，转发发生在服务端，不涉及同源策略
```

## 二、动手：Vite 代理 + 服务端 CORS

```js
// vite.config.js
export default defineConfig({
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
```

```js
// 前端：统一走相对路径，环境变量只决定"是否加前缀"
const base = import.meta.env.VITE_API_BASE || '/api';
fetch(`${base}/users`, { credentials: 'include' });
```

```go
// 服务端（Go 示例）：正确的最小 CORS
w.Header().Set("Access-Control-Allow-Origin", "https://app.example.com")
w.Header().Set("Access-Control-Allow-Credentials", "true")
w.Header().Set("Vary", "Origin")
if r.Method == http.MethodOptions {
    w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE")
    w.Header().Set("Access-Control-Allow-Headers", "Content-Type,Authorization")
    w.Header().Set("Access-Control-Max-Age", "600")
    w.WriteHeader(http.StatusNoContent)
    return
}
```

```bash
curl -i -X OPTIONS http://127.0.0.1:8080/users -H 'Origin: https://app.example.com' -H 'Access-Control-Request-Method: POST'
```

**观察点**：`Vary: Origin` 必须有，否则 CDN 会把 A 站点的 CORS 头缓存给 B 站点；预检响应必须是 204/200 且无 body。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `No 'Access-Control-Allow-Origin'` | 服务端未返回该头 | 响应头、是否命中 OPTIONS |
| 预检 4xx | 未处理 OPTIONS | 路由/中间件顺序 |
| Cookie 带不过去 | 缺 `credentials` 或 `Allow-Origin: *` | 三条件逐条核对 |
| 代理生效但线上 404 | 生产未配反代 | 网关路由 |
| 请求 200 但前端拿不到数据 | 响应被浏览器拦截 | 控制台 CORS 提示 |
| 偶发 CORS（部分用户） | CDN 缓存了错误 Vary | `Vary: Origin` |

## 四、五个坑

1. **`Allow-Origin: *` 又带 credentials**：浏览器直接拒绝，二者不可共存。
2. **只在 `if` 分支里设置 CORS 头**：错误响应没有头，前端只能看到 CORS error 而非真实错误。
3. **把预检当普通请求处理**：`OPTIONS` 走到业务逻辑，返回 401。
4. **生产仍用开发代理地址**：`localhost` 打到自己机器。
5. **`SameSite` 未设**：跨站请求 Cookie 直接不发。

## 五、检查清单

```
[ ] 前端统一用相对路径 + 环境变量前缀
[ ] 开发用代理，生产用反代同域
[ ] 服务端 CORS 头在"所有响应"上都设置
[ ] 预检单独处理，返回 204
[ ] 带 Cookie 时三条件齐全 + HTTPS
[ ] 加 `Vary: Origin` 防缓存污染
```
