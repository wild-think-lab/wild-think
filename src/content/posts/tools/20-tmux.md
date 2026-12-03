---
title: 远程开发与容器内终端：code-server、devcontainer 与端口转发
description: 比较 Remote-SSH、code-server 与 devcontainer 三种远程开发形态的差别，覆盖 systemd 托管、反代鉴权、devcontainer.json 关键字段、端口转发安全边界与环境持久化。
date: 2025-09-29
tags: [工具,后端,部署]
---

### 起因：本地装一套依赖花了三天，换台机器再来一遍

后端项目经常要跑数据库、消息队列、多个语言工具链，本地装环境的成本越来越高：依赖版本冲突、操作系统差异、新人入职照文档踩一遍坑。远程开发把环境挪到一台固定的机器或容器里，代码、依赖、运行进程都在远端，本地只留一个编辑器界面。这条路有三种主流形态，适用场景并不相同，混在一起选往往会配出一堆端口和权限问题。

### 三种形态：Remote-SSH、code-server、devcontainer 的分工

VS Code Remote-SSH 是最朴素的形态：本地编辑器通过 SSH 连上一台远端机器，扩展跑在远端，文件系统也是远端的。适合直接在开发机或虚拟机上写代码。code-server 是把 VS Code 服务端跑在远端，浏览器直接访问，不需要本地装编辑器，适合只能用浏览器的场景。devcontainer 则是把开发环境装进容器，编辑器通过 Remote 协议挂进容器，依赖随镜像定义，容器重建后环境可复现。

| 形态（环境所在） | 适合场景 | 主要风险 |
| --- | --- | --- |
| Remote-SSH（远端整机/虚拟机） | 长期使用的开发机，要访问整机资源 | 环境随机器累积，难以复现 |
| code-server（远端服务进程） | 浏览器办公、跨设备接入 | 鉴权与反代必须配牢 |
| devcontainer（容器内） | 项目依赖固化、多人一致、可重建 | 持久化边界要提前规划 |

### code-server 部署：systemd、配置与反代鉴权

code-server 不要直接裸跑在公网端口上。用 systemd 托管进程，配置文件在 `~/.config/code-server/config.yaml`，里面设置访问密码或对接鉴权；前面再放一层 Nginx 反代，只暴露 HTTPS 端口。

```ini
# /etc/systemd/system/code-server.service
[Service]
User=dev
WorkingDirectory=/home/dev
ExecStart=/usr/bin/code-server --bind-addr 127.0.0.1:8080
Restart=on-failure
```

```nginx
# Nginx 反代骨架：只反代本机 8080，TLS 在网关层终结
server {
  listen 443 ssl;
  server_name ide.example.com;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
  }
}
```

`--bind-addr` 绑回环地址，外部只能经反代访问；密码强度、是否允许匿名访问以 code-server 配置项为准。浏览器接入前先确认反代支持 WebSocket 升级，否则编辑器界面会断连。

### devcontainer.json 关键字段

devcontainer 的定义文件放在项目 `.devcontainer/devcontainer.json`，团队成员打开项目即按同一份配置起环境。常用字段包括：

```json
{
  "name": "backend-dev",
  "image": "mcr.microsoft.com/devcontainers/go:1.22",
  "features": {
    "ghcr.io/devcontainers/features/docker-in-docker:2": {}
  },
  "mounts": [
    "source=go-mod-cache,target=/go/pkg/mod,type=volume"
  ],
  "forwardPorts": [8080, 5432],
  "remoteUser": "vscode"
}
```

`image` 指定基础镜像，也可以换成 `dockerFile` 字段用自建 Dockerfile；`features` 追加常用工具；`mounts` 声明持久化卷；`forwardPorts` 是开发期要转发到本地的端口；`remoteUser` 指定容器内运行身份。字段清单以对应版本的 devcontainer 规范为准，不同版本支持的字段有差异。

### 端口转发与安全边界

开发容器里跑着 Web 服务、数据库，端口转发默认只到本地回环，不要图省事把容器端口直接绑到 `0.0.0.0` 再挂到公网。常见错误是为了从另一台机器访问，把 8080 暴露到节点所有网卡，等于把调试接口、数据库管理面板敞开。

- 开发期服务走 `forwardPorts` 或编辑器端口转发，本地访问 `127.0.0.1` 对应端口。
- 需要共享给同事临时访问时，走带鉴权的反代或 VPN 网段，不直接暴露容器端口。
- 数据库、缓存只监听容器内网，不做端口转发；调试需要时临时开，用完关。
- 反代到 code-server 的站点必须有鉴权，匿名访问等于把开发机交给任何能访问到地址的人。

### 持久化：容器重建后什么会丢

容器是可重建的，写在容器层的依赖、缓存、本地配置在重建后都会丢。需要保留的内容分两类：项目代码本来就挂载在仓库目录里；语言依赖缓存、构建产物这类大目录用命名卷挂出去，避免每次重建重新下载。

```json
"mounts": [
  "source=go-mod,target=/go/pkg/mod,type=volume",
  "source=npm-cache,target=/home/vscode/.npm,type=volume"
]
```

源码、配置进 Git；工具链和系统软件进镜像定义；缓存和可复现的产物进卷。反过来，如果把"只有这台容器里有"的手工改动当成环境的一部分，容器一删就找不回来。

### 本章要点

- Remote-SSH、code-server、devcontainer 分别对应整机开发、浏览器接入、容器化环境，选型先看环境要不要可复现
- code-server 用 systemd 托管、绑回环、Nginx 反代加 TLS 与鉴权，不要把端口裸奔到公网
- devcontainer.json 的 `image`/`dockerFile`、`features`、`mounts`、`forwardPorts`、`remoteUser` 是核心字段，版本差异以官方规范为准
- 端口转发默认走本地回环，数据库与调试接口不直接对外，临时共享走鉴权反代或 VPN
- 容器层改动重建即丢：代码进 Git，工具链进镜像，缓存进命名卷
- 持久化边界要在环境搭建前定好，否则容器重建一次就要补一轮手工配置
