---
title: 第 24 章 · 部署 Harbor 镜像仓库与镜像治理
module: 进阶篇
summary: 部署 Harbor 配 HTTPS，建项目与机器人账号，打通复制、扫描、GC、配额与备份。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂它是什么

Harbor 是带权限、扫描、复制与治理的私有镜像仓库，在原生 registry 之上加了项目隔离、机器人账号、保留策略与垃圾回收。本章讲 Harbor 组件与端口、`harbor.yml` 关键项、登录与 insecure-registry、项目与机器人账号权限、保留策略与垃圾回收，以及复制到远端与镜像签名入口。

### Harbor 组件与端口

核心组件：core 提供 Web 与 API，registry 存镜像层，database 存元数据，redis 做缓存与任务队列，jobservice 跑复制与扫描任务。Web/API 端口 80/443，registry 由 core 代理。部署以 compose 起一套容器，数据落 `data_volume` 目录，升级与备份围绕该目录。

### harbor.yml 关键项

`harbor.yml` 定部署基线：`hostname` 是仓库访问域名或 IP，`data_volume` 是镜像与元数据落盘目录，`https` 配证书与端口，`http` 可临时用于测试。改完执行 `install.sh` 或 `prepare` 重新生成配置。hostname 与客户端 `docker login`、镜像 tag 前缀必须一致。

### 登录与 insecure-registry

客户端 `docker login <hostname>` 用项目账号或机器人账号登录。自签证书或 HTTP 仓库需在 daemon 配 `insecure-registries`，否则客户端拒绝连接；正式环境用受信证书走 HTTPS，不长期依赖 insecure。登录凭证按项目隔离，不共用管理员账号推业务镜像。

### 项目与机器人账号

项目是权限与可见性边界：私有项目需授权才能拉取，公开项目可匿名拉。机器人账号（robot account）为 CI/CD 推送生成专用凭证，限定项目与动作（push/pull），过期可轮换，不把个人管理员密码写进流水线。成员角色按开发、维护、访客区分。

### 保留策略与垃圾回收

保留策略按规则清理旧镜像（按天数、标签数、是否打标签），减少冗余层。垃圾回收（GC）删除无引用的层释放磁盘；GC 期间 registry 需暂停写入或按维护窗口执行。先跑保留策略清标签，再 GC 收层；配额限制项目占用容量，防止单项目写满。

### 复制与签名入口

复制（replication）把项目镜像同步到远端仓库或另一套 Harbor，用于多地域容灾与分发。镜像签名在项目与策略层配置入口，配合扫描结果决定准入。备份围绕 data_volume 与 database，不在本章展开快照流程。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| Harbor core | 提供 Web 界面与 API 的核心组件 |
| data_volume | 镜像层与元数据落盘的宿主目录 |
| insecure-registry | 客户端允许连接非受信/HTTP 仓库的配置 |
| 机器人账号 | 为 CI 推送生成的限定项目与动作的专用凭证 |
| 保留策略 | 按规则清理旧镜像标签与版本 |
| 垃圾回收 GC | 删除无引用镜像层释放磁盘的任务 |
| 复制 | 把项目镜像同步到远端仓库的策略 |

合格仓库部署与裸 registry 的差别在域名证书一致、凭证按项目收窄、策略清旧、GC 收层、复制可容灾：

- 合格：HTTPS 与 hostname 一致，机器人账号推 CI，保留策略清旧，维护窗口 GC，配额与复制就位。
- 不合格：长期 insecure 连接，管理员密码进流水线，不清理旧镜像，GC 与配额缺失，磁盘被层写满。

**底线：hostname 与登录/tag 前缀一致；正式走受信 HTTPS；CI 用机器人账号；先保留策略清标签再 GC 收层；配项目配额；复制用于多地域分发。**

## 二、动手：从离线安装到 push 一个镜像

1. 准备 harbor.yml 关键项：

```yaml
hostname: harbor.internal.example.com
data_volume: /data/harbor
https:
  port: 443
  certificate: /etc/harbor/ssl/harbor.crt
  private_key: /etc/harbor/ssl/harbor.key
```

执行 `./install.sh` 生成并启动 compose 组件。

2. 客户端登录仓库：

```bash
docker login harbor.internal.example.com
# 预期：Login Succeeded；自签证书需先导入受信或配 insecure-registries
```

镜像 tag 前缀与 hostname 一致：`harbor.internal.example.com/app/web:v1`。

3. 建项目并生成机器人账号：

在 Web 项目里新建私有项目，生成机器人账号，限定 push 权限与有效期；流水线用该账号登录推送，不写管理员密码。

4. 配置保留策略并跑垃圾回收：

```bash
# 保留策略：在项目策略页按天数/标签数清理旧版本
# GC：在维护窗口触发垃圾回收，删除无引用层
docker-compose -f docker-compose.yml stop registry
./garbage-collect.sh
docker-compose -f docker-compose.yml start registry
```

GC 前确认保留策略已清掉待删标签；配额在项目设置里限制容量。

5. 推送并核对复制与签名入口：

```bash
docker push harbor.internal.example.com/app/web:v1
# 预期：项目仓库出现该镜像；复制策略把它同步到远端，签名/扫描在项目策略配置
```

6. 核对项目配额、账号权限与复制目标：

私有项目设容量配额，机器人账号只授推送或拉取，复制策略填对远端地址与凭证。

```bash
# Web 项目设置：配额限制存储容量；机器人账号勾选 push/pull 与有效期
# 复制规则：源项目 -> 远端 Harbor，方向为推送，失败重试可配
```

复制任务在 jobservice 执行，失败看任务日志核对远端连通与凭证；签名在项目策略层开启，配合扫描结果决定镜像准入。备份围绕 data_volume 与 database 定期做，不在本章展开快照流程。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| docker login 被拒绝证书错误 | 自签证书未受信或未配 insecure | 导入受信证书，或临时配 insecure-registries |
| push 报 repository 不存在 | 项目未建或 tag 前缀与 hostname 不符 | 核对项目名、hostname 与镜像 tag 前缀 |
| 机器人账号推不上去 | 账号未授 push 权限或已过期 | 核对机器人账号项目、动作与有效期 |
| 磁盘被镜像层占满 | 无保留策略与 GC，配额未设 | 配保留策略清旧标签，维护窗口 GC，设项目配额 |
| GC 后层仍占用 | 保留标签仍引用该层 | 先确认待删镜像无引用，再跑 GC |
| 远端仓库收不到镜像 | 复制策略或目标地址/凭证错 | 查 replication 任务状态、远端地址与凭证 |
| 客户端访问域名解析不到 | hostname 与实际访问地址不一致 | 统一 DNS、/etc/hosts 与 harbor.yml hostname |

## 四、五个坑

1. **长期用 insecure-registry 跑生产**
   现象：连接不加密，凭证与镜像可被中间人截获。
   原因：自签或 HTTP 图省事一直放开。
   怎么避免：正式环境部署受信证书走 HTTPS，insecure 仅限测试。

2. **管理员密码写进 CI 流水线**
   现象：凭证泄露后可动所有项目。
   原因：没建专用机器人账号。
   怎么避免：按项目生成机器人账号，限定 push/pull 与有效期，定期轮换。

3. **只堆镜像不清旧版本**
   现象：项目塞满历史 tag，冗余层占满磁盘。
   原因：缺保留策略与配额。
   怎么避免：按天数/标签数配保留策略，设项目配额，定期 GC。

4. **在业务高峰直接跑 GC**
   现象：registry 暂停写入，推送与拉取受影响。
   原因：GC 需要停 registry，未选维护窗口。
   怎么避免：低峰窗口执行，先停 registry 再 GC，完成后启动。

5. **hostname 与客户端 tag 前缀不一致**
   现象：push 到错误地址或解析失败。
   原因：部署域名、登录地址、镜像 tag 前缀各写各的。
   怎么避免：三处统一为同一 hostname，DNS 与 hosts 对齐。

## 五、检查清单

```text
[ ] 说得出 core/registry/database/redis/jobservice 职责与主要端口
[ ] 会配 harbor.yml 的 hostname、data_volume 与 https 证书
[ ] 理解 docker login 地址与镜像 tag 前缀必须一致
[ ] 知道自签/HTTP 仓库的 insecure-registries 配置与正式替代
[ ] 会建私有项目并生成限定动作与有效期的机器人账号
[ ] 理解保留策略清理旧标签、GC 回收无引用层的先后关系
[ ] 会在维护窗口执行 GC，并配项目容量配额
[ ] 理解复制策略用于多地域同步与容灾分发
[ ] 知道镜像签名与扫描在项目策略层配置入口
[ ] 在练习目录保留 harbor.yml、登录与推送命令示例
```
