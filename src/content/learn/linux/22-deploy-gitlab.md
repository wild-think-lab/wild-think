---
title: 第 22 章 · 部署 GitLab CE：从安装到能跑流水线
module: 进阶篇
summary: GitLab CE 部署：配外部地址、注册 Runner 跑通流水线，讲清备份与逐级升级。
minutes: 60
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

把 GitLab CE 想成代码仓库加 CI 机房：仓库存源码与版本历史，内置流水线 Runner 跑构建部署，旁边连着数据库、缓存与邮件服务。CE 以 omnibus 包把多组件打包安装，改配置后用 reconfigure 生效。本章讲安装到跑通第一条流水线、排障命令、备份恢复与内存紧张时的组件裁剪，流水线设计与权限模型另有章节。

一句话定义：本章讲 `gitlab.rb` 的 `external_url` 与 `gitlab-ctl reconfigure`、组件与端口、Runner 注册与 `config.toml` 并发、`gitlab-ctl status/tail` 排障、`gitlab-backup create` 与恢复前置、内存不够时 puma/sidekiq 调小。边界：不讲高可用集群、邮件域名 DKIM 配置与企业版功能。

### 组件构成与资源占用

GitLab CE 内置 Web 前端（Puma）、后台任务（Sidekiq）、PostgreSQL 数据库、Redis 缓存、Gitaly 仓库服务、Workhorse 与邮件组件。组件多、内存占用高，单机部署要按官方最低配置预留；小内存机器必须裁剪后台并发与 Worker 数，否则安装后服务起不稳。各组件由 omnibus 统一管理，日常通过 `gitlab-ctl` 控制，不单独装系统服务。

### external_url 与 reconfigure

`gitlab.rb` 是唯一配置入口，`external_url` 定义浏览器访问的对外地址，影响克隆地址、回调与证书路径。改完配置必须跑 `gitlab-ctl reconfigure`，它按配置重新生成组件设置并重启相关服务；只改文件不 reconfigure 不生效。`external_url` 用域名或可达 IP，端口非 80/443 时在地址里写明；地址变更后克隆 URL 与集成回调要同步核对。

### 内置服务与端口

Web 服务走 80/443，Git 协议走 SSH 22（或自定义端口），PostgreSQL、Redis 主要在本机回环监听。对外暴露的主要是 Web 与 SSH；数据库与缓存不应对外开放。`gitlab-ctl status` 列各组件运行状态，端口冲突会让对应服务起不来。改端口要同时改 `gitlab.rb` 与防火墙，避免 Web 起在非预期地址。

### Runner 注册与并发配置

Runner 是独立执行器，注册时拿到 GitLab 提供的 token，绑定到实例或项目。Runner 的 `config.toml` 配并发 `concurrent`（同时跑多少作业）、执行器类型（shell/docker）与标签。并发按机器 CPU/内存设，不是越大越好；资源不足时并发过高会把 Runner 机器打满。标签区分任务类型，流水线按标签选 Runner；注册后在 GitLab 界面确认 Runner 在线、未被锁定。

### 排障命令与日志位置

`gitlab-ctl status` 看组件健康；`gitlab-ctl tail` 实时跟踪综合日志，`tail <service>` 看单个组件日志。Web 500、流水线卡住、注册失败分别查 Puma、Sidekiq 与 Runner 日志。日志在 `/var/log/gitlab/<组件>` 下；数据库连接错误看 PostgreSQL 与 Redis 状态。排障先 status 定位异常组件，再 tail 对应日志，不要整台机器盲目重启。

### 备份恢复与资源裁剪

备份用 `gitlab-backup create` 导出仓库、数据库与上传物；配置文件 `gitlab.rb` 与密钥（secrets）要单独备份，否则恢复后凭据与二要素解不开。恢复需要先装好同版本 GitLab、还原配置与密钥，再导入备份。内存紧张时调小 Puma Worker 数与 Sidekiq 并发/进程数，关闭不用的组件（如 Mattermost、Prometheus 内嵌项），用 `gitlab-ctl reconfigure` 生效；裁剪后观察状态与流水线能否正常跑。

## 二、动手：从安装到跑通第一条流水线

1. 配置 external_url 并 reconfigure：

编辑 omnibus 配置，写对外地址，重新生成组件设置。

```ruby
# /etc/gitlab/gitlab.rb 片段
external_url 'https://gitlab.example.com'
```

```bash
sudo gitlab-ctl reconfigure
# 预期：组件按配置生成并重启；首次安装耗时较长
sudo gitlab-ctl status
# 预期：各组件 run 状态；有 down 的先看对应日志
```

地址含非标准端口时写进 external_url；变更后核对克隆地址与回调。

2. 核对服务与端口：

确认 Web 与 SSH 对外，数据库缓存留在回环。

```bash
sudo gitlab-ctl status
ss -ltnp | grep -E ':80|:443|:22'
# 预期：Web 与 SSH 端口在听；PostgreSQL/Redis 不对外暴露
```

3. 注册 Runner 并配并发：

在 GitLab 生成注册 token，Runner 注册后改 config.toml 并发。

```bash
# 注册（token 来自 GitLab 界面）
sudo gitlab-runner register
# 按提示填实例地址、token、执行器类型与标签
```

```toml
# /etc/gitlab-runner/config.toml 片段
concurrent = 2
[[runners]]
  name = "ci-runner"
  executor = "docker"
  tags = ["docker"]
```

```bash
sudo gitlab-runner restart
# 预期：Runner 在线；并发按机器资源设定，标签与流水线匹配
```

4. 跑通第一条流水线：

仓库内放 `.gitlab-ci.yml`，推送后观察作业在 Runner 上执行。

```yaml
# .gitlab-ci.yml 片段
stages: [build]
build:
  stage: build
  tags: [docker]
  script:
    - echo "ci pipeline ok"
```

```bash
# GitLab 界面查看流水线与作业日志
sudo gitlab-ctl tail sidekiq
# 预期：作业排队与执行记录可见；卡住查 Runner 与后台日志
```

5. 备份与内存裁剪：

先导出备份并单独留存配置密钥；内存不足时调小 Worker 与并发。

```bash
sudo gitlab-backup create
# 预期：备份包存于 /var/opt/gitlab/backups
# 另备份 /etc/gitlab/gitlab.rb 与 secrets 文件
```

```ruby
# gitlab.rb 裁剪片段（内存紧张时）
puma['worker_processes'] = 2
sidekiq['concurrency'] = 5
```

```bash
sudo gitlab-ctl reconfigure
# 预期：裁剪生效，status 各组件稳定
```

恢复前置：同版本 GitLab、配置与密钥先还原，再导入备份包。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改了配置不生效 | 未跑 reconfigure | 核对 gitlab.rb 后执行 `gitlab-ctl reconfigure` |
| Web 500 或页面报错 | Puma/数据库/缓存组件异常 | status 定位组件，tail 对应日志 |
| 流水线作业一直排队 | Runner 离线、标签不匹配或并发打满 | 查 Runner 在线状态、config.toml 标签与 concurrent |
| 克隆地址不对 | external_url 与实际访问地址不一致 | 核对 external_url 与克隆 URL 生成规则 |
| 注册 Runner 失败 | token 错或实例地址不通 | 核对 token 与网络，Runner 日志看注册报错 |
| 备份恢复后凭据解不开 | 未单独备份 secrets 密钥 | 核对配置与密钥还原，备份包含数据库与仓库 |
| 小内存机器服务起不稳 | 后台并发与 Worker 过高 | 调小 puma worker 与 sidekiq 并发，reconfigure 生效 |

## 四、五个坑

1. **改 gitlab.rb 不跑 reconfigure**
   现象：配置看起来改了，行为没有变化。
   原因：组件设置需 reconfigure 重新生成。
   怎么避免：每次改配置后执行 `gitlab-ctl reconfigure` 再验证。

2. **Runner 并发按最大值开**
   现象：Runner 机器被作业打满，构建超时或 OOM。
   原因：并发未结合 CPU/内存，任务争抢资源。
   怎么避免：concurrent 按资源设定，标签隔离任务类型。

3. **只备份数据库不存密钥**
   现象：恢复后二要素、集成凭据解不开。
   原因：secrets 未随配置单独备份。
   怎么避免：备份包之外单独留存 gitlab.rb 与 secrets，恢复先还原密钥。

4. **数据库/缓存端口对外暴露**
   现象：内部组件可被外部直接访问，扩大攻击面。
   原因：端口绑定到 0.0.0.0 或防火墙放行。
   怎么避免：PostgreSQL/Redis 留回环，对外只开 Web 与 SSH。

5. **排障直接整台重启**
   现象：组件问题被掩盖，日志线索丢失，故障反复。
   原因：没用 status/tail 先定位异常组件。
   怎么避免：先 status 定位，再 tail 单组件日志，按组件处置。

## 五、检查清单

```text
[ ] external_url 配置正确，克隆地址与集成回调核对过
[ ] 改配置后执行 reconfigure，status 各组件 run
[ ] Web 与 SSH 对外，数据库、缓存留在回环不对外
[ ] Runner 注册成功并在线，标签与流水线任务匹配
[ ] config.toml 并发按机器 CPU/内存设定
[ ] 第一条 .gitlab-ci.yml 作业在 Runner 上跑通
[ ] gitlab-backup create 导出仓库、数据库与上传物
[ ] gitlab.rb 与 secrets 密钥单独备份，恢复前置明确
[ ] 内存紧张时调小 puma worker 与 sidekiq 并发并生效
[ ] 排障先 status 定位组件，再 tail 对应日志，不盲目重启整机
```
