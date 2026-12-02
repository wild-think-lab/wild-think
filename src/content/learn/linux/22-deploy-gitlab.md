---
title: 第 22 章 · 部署 GitLab CE：从安装到能跑流水线
module: 进阶篇
summary: GitLab CE 部署：配外部地址、注册 Runner 跑通流水线，讲清备份与逐级升级。
minutes: 60
---

## 一、先弄懂它是什么

把 GitLab 想成公司里的研发资料室加评审台：代码仓库是档案柜，Merge Request 是送审流程，内置流水线是门口的质检线，谁交了什么、谁批了什么、哪一步构建过，全部在一个地方留痕。

一句话定义：GitLab CE 是一体化研发协作平台，把代码托管、评审协作与 CI/CD 收在同一套系统里，权限与审计有单一事实来源。边界：本章只讲单机 omnibus 部署、Runner 注册与一条流水线跑通，不讲高可用集群、镜像仓库与 Pages 的深度配置；Runner 之外的独立 CI 服务端本体不在本章重复。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| omnibus | GitLab 官方打包方式，把应用、数据库、缓存等组件装进一个安装包，统一由 gitlab-ctl 管理 |
| external_url | 配置在 gitlab.rb 里的对外身份地址，决定 clone 链接、邮件与回调里的域名 |
| reconfigure | `gitlab-ctl reconfigure`：按 gitlab.rb 渲染配置并拉起所有组件，改配置后必须跑一次 |
| Runner | 流水线执行器，负责拉取代码、按脚本执行构建测试；可以和 GitLab 主服务分机部署 |
| executor | Runner 的执行方式，docker 用容器跑每条作业，shell 直接在 Runner 宿主上跑 |
| `.gitlab-ci.yml` | 仓库根目录的流水线定义文件，写阶段、作业与脚本，推送后触发一次 Pipeline |
| Sidekiq | 后台异步任务进程，负责流水线调度、邮件、备份等；它挂了流水线不会自动跑 |
| Gitaly | Git 仓库读写的 RPC 服务，clone/push 卡住多先查它 |
| gitlab-secrets.json | 存放加密密钥的文件，2FA、CI 变量、集成凭据都靠它解密，丢了无法恢复 |

要先认清资源门槛：GitLab 是 Rails 单体加常驻后台进程，再带 PostgreSQL、Redis、Gitaly，4 核 8G 只是能启动，8 核 16G 加 SSD 才是能用；内存不够必须先加 swap 兜底，否则容易被 OOM 杀掉。

## 二、动手：从安装到跑通第一条流水线

**Step 1｜确认前提：内存、swap、磁盘与端口先查清**

为什么：GitLab 吃内存是架构决定的，不是配置没优化；先把资源和端口核对清楚，避免装完整天 502。80、443、SSH 端口（22 或改用 2222）不能和已有服务冲突。

```bash
free -h
# 预期：可用内存接近 8G 以上更稳；内存不足先配 swap 再继续
sudo swapon --show
# 预期：能看到 swap 分区或文件；没有 swap 时先建交换文件兜底
df -h /var/opt/gitlab
# 预期：GitLab 数据目录所在盘剩余空间充足，建议独立挂 SSD
ss -lntu | grep -E ':80|:443|:2222'
# 预期：无输出，相关端口没被别的服务占住
```

偏差排查：内存只有 2G~4G 还硬装，puma 与 Sidekiq 会反复起不来；swap 不够先加交换文件，不要先调小组件内存去硬扛。

**Step 2｜装 omnibus 包，挂出三个持久化目录并首次 reconfigure**

为什么：配置、日志、数据三个默认目录必须保留并纳入备份，升级和迁移全靠它们；包在本机已下载，按发行版安装后先跑一次 reconfigure 让组件初始化完成。

```bash
# RHEL/CentOS：本机已下载 gitlab-ce 的 rpm 包；Debian/Ubuntu 换成 apt install -y ./xxx.deb
sudo dnf install -y gitlab-ce-<版本>.rpm
# 预期：安装完成；配置在 /etc/gitlab、日志在 /var/log/gitlab、数据在 /var/opt/gitlab
sudo gitlab-ctl reconfigure
# 预期：输出配置过程，结尾 components are ready；首次初始化耗时较长，耐心等
sudo gitlab-ctl status
# 预期：各组件标 running；有组件 down 先看其日志，不要急着重复 reconfigure
```

偏差排查：reconfigure 中途报错，先读报错段落在哪一步；磁盘空间不足、共享内存过小都会中断；`--shm-size` 类共享内存不够时组件会异常退出，按报错调大。

**Step 3｜改 external_url 与备份路径，再 reconfigure 让地址生效**

为什么：`external_url` 是这套系统的对外身份，页面显示的 clone 地址、邮件链接、回调域名都来自它；改错了或改完不 reconfigure，clone 地址就会是错的。SSH 主机与端口要和实际访问一致。

```ruby
# /etc/gitlab/gitlab.rb
external_url 'http://gitlab.example.com'
gitlab_rails['gitlab_ssh_host'] = 'gitlab.example.com'
gitlab_rails['gitlab_shell_ssh_port'] = 22
gitlab_rails['backup_path'] = '/var/opt/gitlab/backups'
gitlab_rails['backup_keep_time'] = 604800
```

```bash
sudo gitlab-ctl reconfigure
# 预期：重新渲染配置无报错；页面仓库地址显示 gitlab.example.com，与实际访问一致
```

偏差排查：clone 地址里出现的是主机名或旧域名，说明 external_url 没改对或没跑 reconfigure；SSH 端口对外不是 22 时，`gitlab_shell_ssh_port` 必须同步改成实际端口，否则用户按页面给的地址连不上。

**Step 4｜注册 Runner，写最小流水线并跑绿一条作业**

为什么：GitLab 主服务只负责调度，真正执行构建测试的是 Runner；先在项目设置里拿到认证令牌，注册时打上 tag，再在仓库根目录写一条最小流水线，推送后看作业从 pending 变 passed。Runner 与主服务建议分机部署，隔离风险。

```bash
# Runner 已在本机或独立机器安装；注册按提示填：GitLab 地址 http://gitlab.example.com、
# 项目 Runners 页拿到的认证令牌、executor 选 docker、默认镜像 alpine:3.20、tag 标 linux
sudo gitlab-runner register
sudo gitlab-runner status
# 预期：Runner 在线，项目 Runners 页面显示绿色可用
```

```yaml
# 仓库根目录 .gitlab-ci.yml
stages:
  - test

hello job:
  stage: test
  tags:
    - linux
  script:
    - echo "pipeline ok"
```

```bash
git add .gitlab-ci.yml
git commit -m "add minimal pipeline"
git push origin main
# 预期：项目 Pipelines 页面出现一条流水线，hello job 由带 linux tag 的 Runner 执行，结果 passed
```

偏差排查：作业一直 pending，先看 Runner 是否在线、job 的 tag 是否和 Runner 注册标签一致；executor 选 docker 时 Runner 宿主要能拉到基础镜像；镜像别用浮动 tag 当生产写法，固定明确版本。

**Step 5｜做备份与恢复演练，记下升级顺序**

为什么：GitLab 的备份不是复制数据目录，必须用 `gitlab-backup create` 生成一致性快照；而且备份包只含数据库、仓库与制品，配置目录里的加密密钥要单独打包，丢了 2FA 和 CI 变量全部解不开。恢复必须同版本，升级只能逐级小版本走。

```bash
sudo gitlab-backup create
# 预期：在 backup_path 生成 <时间戳>_<版本>_<哈希>.tar 备份包
sudo tar -czf gitlab-config-$(date +%F).tar.gz /etc/gitlab
# 预期：配置目录打包留存，里面包含 gitlab.rb 与 gitlab-secrets.json

# 恢复顺序（版本必须与备份时一致）：
sudo gitlab-ctl stop puma
sudo gitlab-ctl stop sidekiq
sudo gitlab-backup restore BACKUP=<时间戳>
# 先把同批次的 /etc/gitlab/gitlab.rb 与 gitlab-secrets.json 还原回去
sudo gitlab-ctl reconfigure
sudo gitlab-ctl restart
```

升级路径：先完整备份 → 逐级小版本升级，不跨大版本跳 → reconfigure → 逐项验证 clone、push、流水线。

偏差排查：恢复后 2FA 登录不上、CI 变量解不开，多半是 secrets 文件没还原；备份包恢复必须在同版本 GitLab 上做，跨版本恢复数据库迁移会失败。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 浏览器打开站点返回 502 | puma 未起或 PostgreSQL 不可用 | `gitlab-ctl status`，`gitlab-ctl tail postgresql` |
| clone / push 卡住很久不返回 | Gitaly 异常，或数据盘写满 | `gitlab-ctl status gitaly`，`df -h /var/opt/gitlab` |
| 流水线作业一直 pending 不跑 | 没有在线 Runner，或 job tag 与 Runner 标签不匹配 | 项目 Runners 页看 Runner 状态与 tags，核对 `.gitlab-ci.yml` 的 tags |
| 大仓库 push 返回 413 | 反向代理 body 上限太小 | 反代放大 `client_max_body_size`，核对 external_url 与代理透传头 |
| 克隆地址里的域名或端口不对 | external_url 或 SSH host/port 没配，或改完没 reconfigure | 查 `/etc/gitlab/gitlab.rb`，改完跑 `gitlab-ctl reconfigure` |
| 恢复备份后 2FA、CI 变量失效 | 只还原了备份包，gitlab-secrets.json 没一起还原 | 核对 `/etc/gitlab/gitlab-secrets.json` 是否来自同批次备份 |
| 页面变只读，push 全部失败 | 磁盘写满触发只读维护模式 | `df -h` 找满的目录，清理后重启服务解除只读 |

## 四、五个坑

1. **内存不足硬上 2C4G**：觉得先装上再说，资源不够靠调参数省。后果是 puma 与 Sidekiq 反复被 OOM 杀掉，站点整天 502、流水线调度不动，体验极差；GitLab 4 核 8G 只是能启动，推荐 8 核 16G 加 SSD，内存不够先加 swap，再考虑换 Gitea 这类轻量方案。
2. **external_url 改了却不 reconfigure**：手改 gitlab.rb 里的域名就以为生效，忘了渲染配置。后果是页面 clone 链接、邮件链接、回调域名仍是旧值，用户按页面地址根本连不上；改完 external_url 与 SSH 端口必须跑 `gitlab-ctl reconfigure` 并核对显示地址。
3. **只备备份包，不打包 /etc/gitlab**：跑了 `gitlab-backup create` 就认为备份完整，配置目录没人管。后果是恢复后 `gitlab-secrets.json` 缺失，2FA、CI 变量、第三方集成密钥全部解不开，等于半套系统报废；每次备份必须把 `/etc/gitlab`（含 gitlab.rb 与 secrets）单独打包留存。
4. **Runner 挂生产宿主、共享 docker.sock**：为了省事把 Runner 和生产服务放一台机器，还把 docker.sock 挂给 Runner。后果是流水线作业拿到宿主 root 级权限，一条恶意或出错的 job 就能波及生产；Runner 应隔离机器，executor 用容器并按最小权限配，不与生产混跑。
5. **跨大版本直接升级**：攒了几个版本一次性升到最新，跳过中间版本。后果是数据库迁移跨版本失败，GitLab 起不来，回滚成本极高；升级必须先完整备份，按小版本逐级升，每级 reconfigure 后验证 clone、push 与流水线再继续。

## 五、检查清单

```text
[ ] 资源达标：内存接近 8G 以上（推荐 16G），swap 已配，数据盘独立且有水位告警
[ ] /etc/gitlab、/var/log/gitlab、/var/opt/gitlab 三个默认目录保留并纳入备份，status 各组件 running
[ ] external_url 与 SSH host/port 和实际访问一致，改完跑过 reconfigure，clone 地址显示正确
[ ] 能用 502、push 卡住、流水线 pending 三类现象分别定位到 puma/数据库、Gitaly、Runner
[ ] Runner 注册成功并打了 tag，项目 Runners 页面在线，最小 .gitlab-ci.yml 流水线跑绿
[ ] 备份含 gitlab-backup 备份包，且 /etc/gitlab（gitlab.rb、gitlab-secrets.json）单独打包
[ ] 做过同版本恢复演练，确认 2FA 与 CI 变量还原后仍可用
[ ] 升级路线明确：先备份、逐级小版本、每级验证 clone/push/流水线，Runner 与生产隔离
```
