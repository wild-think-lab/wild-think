---
title: Nginx 静态资源服务：缓存头、压缩与 Range
description: 静态资源服务：缓存头与协商缓存、压缩取舍、sendfile 边界、Range 分段续传与热加载校验。
date: 2023-01-23
tags: [Nginx,前端,缓存,存储]
---

### 起因：静态页面与资源加载慢，缓存头和压缩都没配齐

前端打包后的 JS、CSS、图片放在 Nginx 上提供，用户反馈首屏慢、刷新重复下载。检查发现响应没有缓存头，浏览器每次回源；文本资源未压缩，传输体积偏大；大文件下载不支持分段，中断只能重来。静态服务优化集中在：缓存头与协商缓存、文本压缩选择、高效发送文件的内核参数、Range 分段，以及变更后的校验与热加载。这些是低风险高收益的基础配置，配错会直接影响加载速度与更新及时性。

### 缓存头与协商缓存

缓存分强缓存与协商缓存。`expires` 与 `Cache-Control: max-age` 设置强缓存有效期，有效期内浏览器直接用本地副本，不发请求；文件带内容哈希命名时可以给长缓存，文件名一变 URL 即变，不会读到旧版本。不带哈希的 HTML 入口文件缓存时间要短，保证更新能及时生效。协商缓存通过 `ETag` 或 `Last-Modified` 让浏览器带条件请求，资源未变返回 304，变了才返回新内容。

```nginx
# 静态资源缓存示例
location ~* \.(js|css|png|jpg|svg|woff2)$ {
    expires 30d;
    add_header Cache-Control "public, immutable";
    add_header ETag on;
}

# HTML 入口短缓存，便于及时更新
location = /index.html {
    expires 5m;
    add_header Cache-Control "no-cache";
}
```

判读要点：强缓存过长又不加哈希，发版后用户仍用旧资源；`no-cache` 不是不缓存，而是每次都要协商校验。`ETag` 基于文件校验，`Last-Modified` 看修改时间，两者配合减少重复传输。缓存策略要区分带哈希的静态资产与入口 HTML，前者长缓存，后者短缓存或协商。响应头用 `curl -I` 核对实际下发值，确认 `Cache-Control`、`ETag` 是否生效。

### gzip 与 brotli 的取舍

文本类资源（JS、CSS、HTML、SVG）压缩后体积明显下降，是传输优化重点。gzip 兼容性好、几乎所有浏览器与代理都支持；brotli 压缩率更高，文本压缩后体积更小，但需要 Nginx 编译对应模块并确认浏览器与中间链路支持。静态文件可在发布时预压缩，服务端按请求头选择返回压缩版本。图片、视频等已压缩格式不再重复压缩，压缩收益有限反而浪费 CPU。

```nginx
# gzip 压缩配置
gzip on;
gzip_comp_level 5;
gzip_types text/css application/javascript image/svg+xml text/html;
gzip_min_length 1k;

# brotli 需模块支持，按 Accept-Encoding 返回
brotli on;
brotli_types text/css application/javascript image/svg+xml;
```

取舍建议：兼容性优先用 gzip；带宽敏感、现代浏览器为主的场景上 brotli 获得更高压缩比。压缩级别权衡 CPU 与体积，级别过高增加压缩耗时，静态资源在发布期预压缩更划算。核对压缩是否生效看响应 `Content-Encoding` 头；中间有 CDN 或代理时，确认透传了压缩头，避免重复压缩或解压后再压。

### sendfile 与 tcp_nopush

`sendfile` 让内核直接在内核态发送文件，减少用户态与内核态之间的数据拷贝，是静态文件高效发送的基础参数。`tcp_nopush` 在发送时合并数据包，配合 `sendfile` 优化 TCP 帧封装，减少小包。这两个参数通常在 http 或 server 块开启，对本地静态文件服务收益明显；反向代理到上游时作用不同，不必照搬。

```nginx
# 高效文件发送参数
sendfile on;
tcp_nopush on;
tcp_nodelay on;
```

判读：`sendfile` 开启后磁盘文件不经用户态缓冲往返；大文件发送关注磁盘 IO 与网卡带宽，而不是 CPU。参数冲突较少，但要注意发送大文件时的连接超时与缓冲设置。静态服务压测对比开启前后的吞吐与延迟，确认内核发送路径生效；磁盘与带宽是瓶颈时，调文件参数收益有限。

### Range 分段与断点续传

大文件下载支持 Range 请求后，客户端可按字节区间分段获取，中断后续传已下载部分，不必从头再来。Nginx 静态文件默认支持 Range，响应包含 `Accept-Ranges: bytes`，请求带 `Range` 头时返回 206 与对应区间内容。分段下载还能并行拉取加速大文件；配置上确认未关闭文件分段，代理层正确透传 Range 头与 206 状态。

```bash
# 验证 Range 支持：请求前 1024 字节
curl -I -H "Range: bytes=0-1024" http://host/bigfile.zip

# 期望：Accept-Ranges: bytes，状态 206，Content-Range 标明区间
```

常见问题：代理或应用层把 Range 头剥掉，导致分段失效；大文件被缓冲到代理再转发，失去分段与流式优势。提供下载服务时，确认 `Content-Disposition` 与文件类型正确，避免浏览器内联打开或类型错乱。断点续传体验依赖客户端实现，服务端保证区间响应正确即可。

### 配置校验与热加载

改 Nginx 配置后先做语法检查再重载，避免线上配置错误导致服务不可用。`nginx -t` 校验语法与配置引用，通过后用 `nginx -s reload` 热加载，在不断开在途连接的情况下应用新配置。重载后核对响应头、压缩与 Range 行为是否符合预期；配置文件纳入版本管理，变更留记录，出现问题可快速回滚到上一版。

```bash
# 校验配置语法
nginx -t

# 平滑重载，不断开现有连接
nginx -s reload

# 重载后验证缓存头与压缩
curl -I http://host/app.js
```

排障顺序：资源没更新先查缓存策略与哈希命名；压缩没生效查 `Content-Encoding` 与中间代理；分段失效查 Range 头透传。配置变更避免直接 reload 未校验文件；多实例部署时各节点配置同步发布。静态服务优化以加载速度和更新及时性为目标，缓存、压缩、发送参数与分段互相配合，而不是孤立开启某一项。

| 优化项 | 配置手段 | 验证方式 |
| --- | --- | --- |
| 强缓存 | expires、Cache-Control、哈希长缓存 | curl -I 看缓存头 |
| 协商缓存 | ETag / Last-Modified 条件请求 | 304 与校验头核对 |
| 文本压缩 | gzip / brotli 按类型与级别 | Content-Encoding 头 |
| 文件发送 | sendfile、tcp_nopush | 吞吐延迟对比 |
| 分段续传 | Range 区间、206 响应 | 区间请求与 Content-Range |
| 变更生效 | nginx -t 校验后 reload | 重载后行为复核 |

静态资源服务的稳定性同样重要：目录权限、文件类型限制、访问日志与错误日志配置完整；对外暴露的静态目录不放置敏感文件。把缓存、压缩、发送与分段配置固化进模板，新站点复用，避免每个项目重新摸索参数。

### 本章要点

- 带哈希的静态资产给长缓存，HTML 入口短缓存或协商；`no-cache` 仍需校验，强缓存过长会发版后残留旧资源
- 文本资源用 gzip 保兼容，现代场景用 brotli 提压缩比；已压缩的图片视频不再重复压缩，级别权衡 CPU 与体积
- `sendfile` 内核态直发减少拷贝，`tcp_nopush` 合并数据包，配合优化静态文件发送路径
- Range 支持分段下载与断点续传，确认代理透传 Range 头与 206 响应，大文件避免被整体缓冲
- 配置先 `nginx -t` 校验再 `reload` 热加载，变更纳入版本管理，重载后核对缓存、压缩与分段行为
- 优化以加载速度与更新及时性为目标，各参数配合使用；静态目录权限、类型限制与日志一并配置完整
