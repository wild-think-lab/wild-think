---
title: Nginx 静态资源服务：缓存头、压缩与 Range
description: 讲清缓存头与协商缓存的差别、gzip/brotli 常见漏配、sendfile 边界、Range 分段与 CDN 取舍。
date: 2023-01-23
tags: [Nginx, 静态资源, 缓存, 压缩]
---

### 起因：发版后老用户打开页面还是旧的 JS

某次前端发版，新版脚本已经上传，测试环境怎么刷都是新的，线上却有一批用户长期停留在旧页面。抓包看响应头，旧文件返回的缓存头过期时间很长，浏览器根本没回源，自然拿不到新文件。问题不在文件本身，而在静态资源的缓存策略没有按"内容是否变"来设计。这篇谈 Nginx 直接对外提供静态文件时，缓存头、压缩和分段请求这几件事怎么配。

### expires 与 Cache-Control 的差别

`expires` 是响应头里写一个具体的过期时间点，浏览器在这个时间之前不再回源；`Cache-Control: max-age` 写的是相对秒数，优先级高于 `expires`，时间计算以响应到达时间为准。两者属于强缓存：命中强缓存时浏览器连请求都不发，直接用本地副本。

文件内容会变的资源（比如入口 `index.html`）不能强缓存，否则更新推不下去；带内容哈希的文件名（`app.a1b2c3.js`）内容不变，才适合长缓存。协商缓存用 `ETag`（文件内容指纹）或 `Last-Modified`，浏览器下回源带上 `If-None-Match`，服务端比对一致就返回 304，不带正文。

```nginx
location ~* \.(?:js|css|png|jpg|svg|woff2)$ {
    expires 30d;
    add_header Cache-Control "public, immutable";
    etag on;
}

location = /index.html {
    expires -1;
    add_header Cache-Control "no-cache";
}
```

`no-cache` 不是不缓存，而是每次用之前必须回源协商；`no-store` 才是完全不留存。怎么验证生效：对哈希资源第二次访问应直接命中磁盘缓存、无请求；对 HTML 访问应每次带 `If-None-Match` 并拿到 200 或 304。

### gzip 与 brotli 的常见漏配

gzip 在传输前压缩文本资源，减少网络字节数。默认 `gzip_types` 只含 `text/html`，`text/css`、`application/javascript`、`application/json` 常常漏掉，需要显式补上。brotli 压缩率通常更好，但要求 Nginx 编译时带上对应模块，且客户端在 `Accept-Encoding` 里声明支持。压缩只对文本有意义，图片、视频、字体二进制再压一遍收益很小，反而吃 CPU。

```nginx
gzip on;
gzip_comp_level 5;
gzip_min_length 1k;
gzip_types text/css application/javascript application/json image/svg+xml text/plain;

brotli on;
brotli_comp_level 5;
brotli_types text/css application/javascript application/json image/svg+xml;
```

怎么验证生效：抓包看响应头 `Content-Encoding`，文本资源应出现 `gzip` 或 `br`；未在类型表里的文件不被压缩。压缩级别是 CPU 与体积的折中，别拉满。

### sendfile、tcp_nopush 与 open_file_cache 的边界

`sendfile on` 让内核直接在磁盘文件与套接字之间传数据，减少用户态拷贝，静态文件服务基本都该开。`tcp_nopush on` 在 `sendfile` 前提下把数据包攒到 MSS 再发，配合大文件传输避免小包。`open_file_cache` 缓存文件的打开句柄、大小和修改时间元信息，减少频繁打开文件的系统调用；它缓存的不是文件正文，别当成内容缓存用。

```nginx
sendfile on;
tcp_nopush on;
open_file_cache max=10000 inactive=20s;
open_file_cache_valid 30s;
open_file_cache_min_uses 2;
```

怎么验证生效：高并发下用 `open_file_cache` 相关状态项看命中与未命中比例；若文件更新后元信息异常，先调小 `open_file_cache_valid` 再排查。

### Range 请求与视频拖动

播放器拖动进度条时，请求带 `Range: bytes=起始-结束`，服务端按段返回 206 Partial Content。静态文件模块默认支持 Range，前提是没在响应里把正文整体缓冲改写。视频、大 PDF 这类长资源必须支持分段，否则用户每次拖动都要从头下载一遍。

### 静态资源要不要走 CDN

| 资源类型 | 推荐配置 | 别这么配 |
| --- | --- | --- |
| 带哈希的 JS/CSS/图片 | 内网直连，多地区访问或源站带宽紧张时走 CDN，长缓存 | HTML 入口文件也长缓存 |
| 视频、大下载包 | 公网分发走 CDN，服务端支持分段响应 | 源站直接扛拖拽分段流量 |
| 入口 HTML | 直连并禁止强缓存，每次回源协商 | CDN 节点长时间缓存 HTML |
| 接口数据 | 不走静态文件缓存 | 把 POST 接口当静态文件缓存 |

CDN 解决的是就近访问与源站减压，不改变缓存头的判断原则：不可变资源长缓存，可变资源每次协商。怎么验证生效：回源抓包确认 CDN 节点遵守了源站的 `Cache-Control`，HTML 没有被边缘节点钉死。

### 本章要点

- `expires` 写时间点、`max-age` 写相对秒数，后者优先；强缓存不回源，协商缓存靠 ETag/Last-Modified 比对
- HTML 每次回源协商，哈希文件名资源才配长缓存，`no-cache` 不等于 `no-store`
- gzip_types 默认只压 HTML，CSS/JS/JSON 要显式补；brotli 依赖模块，只压文本
- sendfile 减少拷贝，open_file_cache 只缓存句柄元信息，不要当成正文缓存
- Range 支持分段拖动，长资源必须具备；CDN 只做就近分发，缓存策略仍按可变性划分
