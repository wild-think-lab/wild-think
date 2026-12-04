---
title: 第 13 章 · 部署 Web 服务：Nginx 从装到能对外
module: 熟练篇
summary: 装好 Nginx，跑通静态站点与反向代理，讲清配置包含、校验重载与 502/403 排查。
minutes: 50
---

## 一、先弄懂它是什么

把 Nginx 想成门店前台：静态资料直接从货架取给客人，动态请求转交给后厨（后端服务），前台按地址与路径决定交给谁。配置按"全局 worker 设定 → 站点 server 块 → 路径 location"三层组织，改完先校验再重载，避免把语法错误带进线上。

一句话定义：本章讲官方源与编译两条安装路径、`nginx.conf` 的 `user`/`worker`/`include` 结构、`server` 与 `location` 匹配顺序、静态站点与 `try_files`、`systemctl` 托管与 `nginx -t` 热加载，以及对外可达的五层检查。边界：不讲 Lua 扩展、性能压测调参与多站点证书自动化。

### 两条安装路径取舍

官方源安装走包管理器，版本受仓库约束，依赖与服务托管由包管理处理，升级卸载干净，适合大多数业务。编译安装从源码加模块与编译参数，版本与功能可控，但要自己维护升级、依赖与 systemd 单元。取舍看需求：只是反代与静态站点，官方源足够；需要第三方模块、特定版本或裁剪编译选项才上编译。编译路径把二进制、配置与日志路径规划清楚，避免和包管理器安装的实例混在一台机器上。

### nginx.conf 的三层结构

主配置顶层是全局设定：`user` 指定 worker 运行用户，`worker_processes` 设工作进程数，`include` 把站点配置目录引入主文件。`events` 块管连接模型，`http` 块放 MIME、日志、gzip 与各 `server` 站点。站点独立写在 conf.d 目录，主文件用 include 收拢，避免把所有站点堆在一个长配置里。worker 数量一般按 CPU 核数设定；运行用户权限要能读到站点文件、能绑监听端口。

### server 与 location 匹配顺序

一个 `server` 块对应一个域名与端口组合，按 `listen` 与 `server_name` 匹配请求。`location` 匹配分前缀、精确匹配与正则：精确 `=` 优先，其次最长前缀，最后按顺序匹配正则。同名路径下静态文件优先于反代规则。匹配顺序记错会导致请求落到错误的 location，调试时用默认站点日志看实际命中的规则，不要凭配置位置猜。

### 静态站点与 try_files

静态站点把 root 指向文件目录，浏览器路径拼到 root 下找文件。`try_files` 按顺序找文件，找不到再落到指定 location 或回退页；单页应用常用 `try_files $uri $uri/ /index.html` 把前端路由交回入口文件。文件权限、目录遍历权限与 root 路径是 403 的常见来源；后端接口路径与静态路径在 location 上分开，避免静态规则吞掉动态请求。

### 服务托管与热加载

Nginx 由 systemd 托管，`nginx -t` 只校验配置语法与文件存在性，通过后 `systemctl reload` 热加载，不断开已有连接；修改进程数、监听端口这类需要重建 worker 的变更，reload 才生效。配置校验失败不要 reload，先修语法。改配置后在服务端本机 `curl` 验证站点，再从外部访问；日志级别与错误路径先确认，方便排 502、403。

### 对外可达的五层检查

请求从外部到后端要穿过五层：监听端口是否在听、防火墙是否放行、SELinux/权限是否允许读文件与连后端、反代 upstream 是否可达、DNS 是否把域名解析到本机。任一层断掉，外部表现都是打不开或 502。排查从本机监听开始，逐层向外：先 `ss` 看端口，再防火墙与权限，再 upstream 连通性，最后 DNS 解析与域名指向，不要跳过中间层直接怀疑后端。

## 二、动手：把 Nginx 从装到能对外跑通

1. 安装并确认版本：

官方源安装后核对版本与编译模块，编译路径则确认二进制路径与服务单元。

```bash
nginx -v
# 预期：打印版本号；命令找不到先确认安装路径或 PATH
systemctl status nginx
# 预期：服务处于 enabled/running，单元文件由包管理或自建提供
```

编译安装要把 `/usr/local/nginx/sbin/nginx` 写入 PATH 或建软链，并提供对应 systemd 单元。

2. 写静态站点 server 块与 try_files：

站点配置放 conf.d，root 指向站点目录，前端路由用 try_files 回退入口。

```nginx
# /etc/nginx/conf.d/site.conf
server {
  listen 80;
  server_name site.example.com;
  root /var/www/site;
  index index.html;

  location / {
    try_files $uri $uri/ /index.html;
  }
}
```

```bash
nginx -t
# 预期：syntax ok；报错按行号修 root 与路径
systemctl reload nginx
curl -H "Host: site.example.com" http://127.0.0.1/
# 预期：返回入口页面；403 先查目录权限与 root 路径
```

3. 配反向代理 location：

动态路径转交后端，带上原始 Host 与客户端信息，upstream 写后端地址。

```nginx
location /api/ {
  proxy_pass http://127.0.0.1:8080/;
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

```bash
nginx -t && systemctl reload nginx
curl -H "Host: site.example.com" http://127.0.0.1/api/health
# 预期：回后端健康检查结果；502 先看后端是否在 8080 监听
```

`proxy_pass` 末尾带不带斜杠会改变路径拼接；反代前确认后端端口、协议与允许的来源地址。

4. 校验重载与服务托管：

改配置先走 `nginx -t`，通过再 reload；服务开机自启由 systemd 管理。

```bash
nginx -t
systemctl reload nginx
systemctl enable nginx
# 预期：重载不中断现有连接；enable 保证开机拉起
```

进程数或监听端口变更后 reload 重建 worker；配置里的注释与 include 目录也要纳入校验。

5. 五层对外可达排查：

从监听、防火墙、SELinux、反代、DNS 逐层核对外部链路。

```bash
ss -ltnp | grep ':80'
# 预期：80 端口在听，进程为 nginx
firewall-cmd --list-ports
# 预期：80/443 已放行；SELinux 状态用 getenforce 核对
curl -I http://site.example.com
# 预期：外部域名访问；解析不到先查 DNS A 记录指向
```

502 多在反代层：后端没起、端口错或被 SELinux 拦；403 多在静态层：目录权限或 root 路径不对。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 重载后配置不生效 | 改的文件未被 include，或校验失败未重载 | 主配置 include 目录，`nginx -t` 输出与实际命中站点 |
| 静态页面 403 | root 路径错或目录/文件权限不足 | 核对 root 拼接路径，检查目录读与遍历权限 |
| 前端路由刷新 404 | 缺 try_files 回退，子路径找不到文件 | location 加 `try_files $uri $uri/ /index.html` |
| 反代 502 | 后端未监听、端口错或被策略拦截 | 本机连后端端口，核对 upstream 地址与 SELinux |
| 路径被静态规则吞掉 | location 匹配顺序先命中静态前缀 | 按 =、最长前缀、正则顺序核对 location 写法 |
| 外部域名打不开 | DNS 未指向或防火墙未放行 | 查 A 记录、80/443 放行与监听地址 |
| 编译与包管理实例冲突 | 两套安装混在同一台机器 | 区分二进制、配置与日志路径，避免端口与进程混淆 |

## 四、五个坑

1. **不校验就 reload 带语法错误**
   现象：配置写错后重载失败，站点按旧配置或直接不可用。
   原因：跳过 `nginx -t`，把未经验证的配置推上线。
   怎么避免：每次改配置先 `nginx -t`，通过后再 `systemctl reload`。

2. **把所有站点堆在主配置里**
   现象：配置文件过长，改一个站点牵一发动全身。
   原因：没用 conf.d 分站点与 include 收拢。
   怎么避免：站点独立写文件，主文件只留全局设定与 include。

3. **proxy_pass 斜杠写法随意**
   现象：转发后路径多一截或少一截，后端 404。
   原因：`proxy_pass` 末尾斜杠改变了 location 路径替换规则。
   怎么避免：按需要的拼接方式写斜杠，改完用本机 curl 核对实际路径。

4. **静态目录权限过严导致 403**
   现象：文件存在但浏览器无权限访问。
   原因：worker 用户读不到文件或目录无遍历权限。
   怎么避免：按运行用户核对目录与文件权限，必要时调整属主属组。

5. **排障跳过中间层直接怀疑后端**
   现象：监听、防火墙或 DNS 问题被当成后端故障反复重启。
   原因：没有按五层顺序逐层排除。
   怎么避免：从端口监听、防火墙、权限、反代到 DNS 逐层验证。

## 五、检查清单

```text
[ ] 安装路径明确，版本与编译模块核对过，包管理与编译实例不混装
[ ] nginx.conf 顶层 user、worker_processes 与 include 配置目录正确
[ ] 站点独立写在 conf.d，server_name 与 listen 匹配请求
[ ] location 匹配顺序清楚，静态与动态路径规则分开
[ ] 静态站点 root 与权限正确，前端路由配了 try_files 回退
[ ] 反代带齐 Host、X-Real-IP、X-Forwarded-For 与 Proto 头
[ ] 每次改配置先 nginx -t，通过后 reload，服务由 systemd 托管
[ ] 80/443 监听、防火墙放行与 SELinux 状态核对过
[ ] 外部域名 DNS 指向正确，本机 curl 与外部访问都验证过
[ ] 502 先查后端连通性，403 先查目录权限与 root 路径
```
