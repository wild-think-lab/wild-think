---
title: Nginx 配置的模块化：include、map 与 snippet 怎么组织
description: 按站点、上游、公共 snippet 拆分 Nginx 配置，讲清 include 覆盖规则、map 路由与灰度、upstream 复用及配置校验灰度发布。
date: 2024-02-18
tags: [Nginx,部署,配置管理]
---

### 起因：十三个站点的超时参数各写各的，改一处要翻十三份配置

站点越接越多之后，配置散在十几个 server 块里：同样的上游连接设置、同样的请求头转发，在每份配置里抄了一遍。某次要统一调整 keepalive 参数，运维翻了十三份文件逐个改，其中一份漏改，线上行为出现差异。这一篇讲怎么把 Nginx 配置按站点、上游、公共片段拆开组织，用 include、map 和 snippet 消除重复；缓冲调优、超时链与 502/504 排查另有专篇，不在此重复。

### 目录怎么拆：站点、上游、公共片段

模块化的第一步是把配置按职责分层。主配置只保留全局参数，站点定义放 `conf.d` 或 `sites-enabled`，上游池单独存放，跨站点复用的公共片段放 `snippets`：

| 片段类型 | 存放位置 | 复用内容 |
| --- | --- | --- |
| 站点定义 | conf.d/*.conf | server 块、域名、location 路由 |
| 上游池 | conf.d/upstreams.conf | upstream 定义与连接池参数 |
| 公共 snippet | snippets/*.conf | 请求头、代理参数、通用日志格式 |

一个上游被多个站点复用时，定义只写一份，各站点 `include` 引用，避免同一池在不同文件里写出不同的服务器列表。片段命名按用途起清楚，`proxy-common.conf`、`upstream-api.conf` 这类名字一看就知道内容，比 `common.conf`、`test.conf` 好用。目录结构建议在仓库里固化成模板，新建站点时从模板复制，而不是照着老站点抄一份再改；模板里只放必须按站点填写的域名和上游，公共部分引用 snippet。站点文件按业务线或环境分目录，避免 `conf.d` 里堆几十个文件找不到归属。

### include 顺序与覆盖规则

`include` 不是简单拼接，要清楚加载顺序与覆盖规则：主配置先加载全局段，再按目录顺序 include 站点与上游；同名指令在不同位置重复定义时，以最终生效位置为准，Nginx 对重复定义的处理随指令类型不同，靠"后写覆盖"记忆很容易出错。稳妥做法是同一指令只在一处定义，公共参数收进 snippet，站点块只写自己的差异。

```nginx
# nginx.conf 主体
include /etc/nginx/conf.d/upstreams.conf;
include /etc/nginx/conf.d/*.conf;

# snippets/proxy-common.conf
proxy_http_version 1.1;
proxy_set_header Connection "";
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

新增站点时先确认要复用哪些公共片段，再在站点块里写差异；不要为了一个站点的特殊需求去改公共 snippet，否则会波及所有引用方。

### map 做变量路由与灰度标记

`map` 适合把"按某个请求特征派生变量"的逻辑集中起来，比如按域名、按请求头、按灰度标记选择上游或返回不同行为，而不是在每个 location 里写一堆判断：

```nginx
map $http_x_canary $upstream_target {
    default  backend_stable;
    "1"      backend_canary;
}

server {
    location / {
        proxy_pass http://$upstream_target;
    }
}
```

灰度标记、环境路由这类规则集中在 map 里，调整时只改一处；map 的默认值必须显式给出，未匹配到的请求落到 default，避免变量为空导致代理到错误上游。map 派生的变量可以再接一层判断做限流、记录日志，复杂规则同样集中定义，不要散落在各 server 块里。

### upstream 复用与 keepalive

上游池复用的前提是连接池参数也跟着复用：keepalive 空闲连接数、keepalive_timeout、keepalive_requests 在 upstream 块里统一配置。引用该池的站点只需 `proxy_pass` 到池名，不必各自重复连接参数。复用带来的收益是后端 TIME_WAIT 减少；要注意 keepalive 生效需要 HTTP/1.1 并清空 Connection 头，这两项写在公共 snippet 里一次配齐。同一上游在不同站点配置不同的 keepalive 参数，本身就是需要消除的重复定义。

### 校验与灰度发布配置

配置改动上线前先做语法与生效校验：

```bash
nginx -t
nginx -T | grep -n "proxy_pass\|map "
```

`nginx -t` 只查语法，`nginx -T` 导出合并后的完整配置，用来确认 include 都加载到、重复定义没有打架。配置变更建议先在单台或灰度实例 reload 观察，再滚动到全部实例；回滚就是切回上一份配置文件后 reload，因此改动前要保留旧文件。模块化之后，重复定义导致的行为漂移会明显减少：每个参数只有一份出处，diff 配置时也能一眼看出站点间的真实差异。

### 本章要点

- 配置按站点、上游池、公共 snippet 分层，上游定义只写一份供多站点引用
- include 顺序与覆盖规则要清楚，同一指令只在一处定义，差异留在站点块
- map 集中处理按请求特征派生的路由与灰度变量，必须显式配置 default
- keepalive 连接池参数随 upstream 复用，HTTP/1.1 与 Connection 清空放公共片段
- 上线前 nginx -t 加 nginx -T 核对合并结果，配置先灰度 reload 再滚动全量