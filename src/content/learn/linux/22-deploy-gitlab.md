---
title: 第 22 章 · 部署 GitLab CE：从装包到跑通第一条流水线（手把手）
module: 进阶篇
summary: 从内存与端口的硬性前置讲起，按发行版分别装 GitLab CE，注册 Runner、写第一条 .gitlab-ci.yml，每步给预期输出与报错处置，最后做备份与内存裁剪。
minutes: 90
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 机器要求（不满足就别开始）

GitLab 是"全家桶"，装完自带 PostgreSQL、Redis、Puma、Sidekiq、Gitaly 六七个组件，**不是 Nginx 那种轻量服务**。

| 项目 | 最低 | 舒服 | 说明 |
| --- | --- | --- | --- |
| 内存 | 4 GB + 4 GB swap | 8 GB | 4 GB 无 swap 时 reconfigure 大概率被 OOM 杀掉 |
| CPU | 2 核 | 4 核 | Puma 与 Sidekiq 都吃核 |
| 磁盘 | 20 GB | 40 GB | 备份、镜像缓存很占地方 |
| 端口 | 80、443、22 空闲 | 同左 | 80 被 Nginx 占了必须换端口 |

先确认这三项：

```bash
free -h
# 预期：Mem 行 total ≥ 3.7Gi；Swap 行不为 0（没有就照下面加）

nproc
df -h /
ss -ltnp | grep -E ':80|:443|:22'
# 预期：80/443 没有别的进程占着；22 是 sshd 属正常
```

**内存不够先加 swap**（4 GB 机器必做，8 GB 可跳过）：

```bash
sudo fallocate -l 4G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
# 预期：Swap 行 total 4.0Gi
```

### 系统与前置章节

- **系统**：Ubuntu 20.04+/Debian 11+，或 Rocky/Alma/CentOS Stream 8+。**CentOS 7 装不了新版 GitLab**，官方要求 RHEL 8 以上，见下面"安装路线"。
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）、第 13 章（Nginx 与反向代理，理解 80 端口怎么被占）。
- **域名可选**：实验直接用 IP，浏览器会提示证书问题——只要走 HTTP 就没有。

**三条安装路线，选一条**：

- **路线 A（裸机官方源，本章主线）**：用 `apt`/`dnf` 装 omnibus 包，`systemctl` 管理。
- **路线 B（Docker）**：已有 Docker 的人用一条 `docker run` 起，省去装包依赖。容器里没有 systemd，`gitlab-ctl` 命令要改成 `docker exec`。
- **路线 C（CentOS 7 老机器）**：只能装 16.x 旧版本，且源要手工加，功能与新版有差异；**建议直接换 Rocky 9**，别在 EOL 系统上搭新服务。

## 一、先弄懂：GitLab 到底是什么

一句话：**GitLab CE 是"代码仓库 + 网页 + CI 执行调度"打包在一起的一台机器**。你在网页上 push 代码，它存进 Gitaly；你写一个 `.gitlab-ci.yml`，它把任务派给 Runner 去跑。

### 六个组件各管什么

| 组件 | 干什么 | 挂了会怎样 |
| --- | --- | --- |
| Puma | 网页与 API | 浏览器 502 |
| Sidekiq | 后台任务（发邮件、跑流水线调度） | 页面能开但流水线不动 |
| PostgreSQL | 存用户、项目、issue | 登录失败、500 |
| Redis | 缓存与队列 | 页面变慢、后台任务堆积 |
| Gitaly | 真正存 git 仓库 | 克隆/推送失败 |
| Workhorse | 前置代理，转发大文件上传 | 上传卡住、413 |

这六个都在同一个包里，由 `gitlab-ctl` 统一管，**不要**单独 `systemctl restart postgresql`。

### external_url 是唯一对外身份

`/etc/gitlab/gitlab.rb` 里只有一行最关键：

```ruby
external_url 'http://10.0.0.20'
```

它决定三件事：网页访问地址、`git clone` 显示的地址、邮件里的链接。**写错了克隆地址就是错的**，后面所有 CI 配置都跟着错。改完必须 `gitlab-ctl reconfigure`，只改文件不生效。

### reconfigure 在做什么

它读 `gitlab.rb` → 生成各组件配置 → 重启受影响的服务。首次安装要 3–10 分钟，**卡住不动是正常的**，别 Ctrl+C。看到 `gitlab Reconfigured!` 才算完。

### Runner 是另一台机器上的"工人"

GitLab 本体只负责**派活**，真正执行 `npm build`、`docker build` 的是 Runner。Runner 通过 token 注册进来，自己在 `/etc/gitlab-runner/config.toml` 里配并发（`concurrent`）和执行器（shell/docker）。

**关键认知**：Runner 可以装在同一台机器，也可以装在别的机器。同一台机器上跑，构建会跟 GitLab 抢内存，4 GB 机器很容易 OOM。

## 二、动手 A：装 GitLab CE

### 第 1 步：按发行版装包

**Ubuntu 22.04 / Debian 12（路线 A）**

```bash
sudo apt update
sudo apt install -y curl openssh-server ca-certificates tzdata perl
curl -sS https://packages.gitlab.com/install/repositories/gitlab/gitlab-ce/script.deb.sh | sudo bash
# 预期：最后一行 "The repository is setup! You can now install packages."
```

```bash
sudo EXTERNAL_URL="http://10.0.0.20" apt install -y gitlab-ce
# 把 10.0.0.20 换成你机器的 IP；装的过程中会自动跑一次 reconfigure
```

**Rocky 9 / Alma 9 / CentOS Stream 8+（路线 A）**

```bash
sudo dnf install -y curl policycoreutils openssh-server perl
sudo dnf install -y postfix
sudo systemctl enable --now postfix

curl -sS https://packages.gitlab.com/install/repositories/gitlab/gitlab-ce/script.rpm.sh | sudo bash
sudo EXTERNAL_URL="http://10.0.0.20" dnf install -y gitlab-ce
```

**CentOS 7（路线 C，仅实验）**

```bash
sudo yum install -y curl policycoreutils-python openssh-server
curl -sS https://packages.gitlab.com/install/repositories/gitlab/gitlab-ce/script.rpm.sh | sudo bash
# 新版包在 CentOS 7 上装不上（glibc 太旧），要指定 16.x 版本：
sudo EXTERNAL_URL="http://10.0.0.20" yum install -y gitlab-ce-16.11.10
```

装不上就说明版本不兼容，**别硬凑**，换 Rocky 9 或走 Docker 路线。

**Docker 路线（B）**

```bash
sudo mkdir -p /srv/gitlab/{config,logs,data}
sudo docker run -d --name gitlab --restart always \
  --hostname gitlab.lab \
  -p 80:80 -p 443:443 -p 2222:22 \
  -v /srv/gitlab/config:/etc/gitlab \
  -v /srv/gitlab/logs:/var/log/gitlab \
  -v /srv/gitlab/data:/var/opt/gitlab \
  -e GITLAB_OMNIBUS_CONFIG="external_url 'http://10.0.0.20'; gitlab_rails['gitlab_shell_ssh_port']=2222;" \
  gitlab/gitlab-ce:latest
sudo docker logs -f gitlab
# 预期：几分钟后出现 "gitlab Reconfigured!"
```

容器路线注意：SSH 克隆端口是 2222，不是 22，`git clone` 要写 `ssh://git@10.0.0.20:2222/...`。

### 第 2 步：确认服务起全了

```bash
sudo gitlab-ctl status
# 预期：run: gitaly / gitlab-workhorse / logrotate / nginx / postgresql /
#       puma / redis / sidekiq 全部是 run
```

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://10.0.0.20/
# 预期：302（跳登录页），不是 502
```

**出了错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `down: puma`，浏览器 502 | 内存不够，Puma 被 OOM | `free -h` 看 swap；加 swap 或调小 worker（见第五节） |
| `down: nginx`，`ss` 显示 80 被占 | 宿主机已有 Nginx/Apache | 改 `nginx['listen_port']=8080` 后 reconfigure |
| reconfigure 卡在 `ruby_block` 很久 | 首次编译与数据库迁移，正常 | 等，最多 10 分钟；同时另开终端 `tail -f /var/log/gitlab/reconfigure/*.log` |
| `apt install` 报依赖冲突 | 系统里已有旧版 gitlab | `apt remove gitlab-ce` 后重装，数据在 `/var/opt/gitlab` 不会丢 |

### 第 3 步：拿初始密码登录

```bash
sudo cat /etc/gitlab/initial_root_password
# 预期：Password: 一串 24 位随机字符
```

浏览器打开 `http://10.0.0.20`，用户名 `root`，粘贴上面的密码。**这个文件 24 小时后自动删除**，登录后立刻改密码并记进密码管理器。

```bash
sudo gitlab-ctl status | grep -c '^run'
# 预期：8（八个组件都 run）
```

## 三、动手 B：注册 Runner 并跑通第一条流水线

### 第 1 步：装 Runner

Ubuntu：

```bash
curl -L "https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.deb.sh" | sudo bash
sudo apt install -y gitlab-runner
```

Rocky / CentOS：

```bash
curl -L "https://packages.gitlab.com/install/repositories/runner/gitlab-runner/script.rpm.sh" | sudo bash
sudo dnf install -y gitlab-runner
```

```bash
gitlab-runner --version
# 预期：Version: 17.x.x
```

### 第 2 步：拿注册 token

网页：**Admin Area → CI/CD → Runners → New instance runner**，选 Linux + Docker 执行器，复制 token（只显示一次）。

**注意**：老教程里的 `registration token` 在 GitLab 16 之后已被"认证 token"取代，找不到那个字段不是你的问题。

### 第 3 步：注册

```bash
sudo gitlab-runner register \
  --url "http://10.0.0.20/" \
  --token "<粘贴 token>" \
  --executor "docker" \
  --docker-image "alpine:latest" \
  --description "lab-runner" \
  --tag-list "docker,lab"
# 预期：Runner registered successfully.
```

```bash
sudo gitlab-runner list
# 预期：lab-runner  ConfigFile=/etc/gitlab-runner/config.toml
```

回到网页 Runners 页面，状态应从"Never contacted"变成绿点 **Online**（约 30 秒）。

**出了错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `ERROR: Registering runner... forbidden (403)` | token 错或已过期 | 重新生成 token，注意别带空格 |
| 一直 `Never contacted` | Runner 连不到 GitLab 地址 | 在 Runner 机器上 `curl http://10.0.0.20/` 测通；容器内跑要加 `--network host` |
| `docker: command not found` | 执行器选 docker 但没装 Docker | 装 Docker，或先用 `--executor shell` 跑通 |

### 第 4 步：写第一条 `.gitlab-ci.yml`

网页新建项目 `demo`，本地：

```bash
mkdir -p ~/demo && cd ~/demo
git init -b main
cat > .gitlab-ci.yml <<'EOF'
stages: [build, test]

build:
  stage: build
  tags: [docker]
  script:
    - echo "building..."
    - uname -a

test:
  stage: test
  tags: [docker]
  script:
    - echo "test ok"
EOF
```

```bash
git add . && git commit -m "first pipeline"
git remote add origin http://10.0.0.20/root/demo.git
git push -u origin main
# 输入 root 用户名与刚才改的密码
```

```bash
# 预期：网页 Build → Pipelines 出现 running → passed，两个作业各几十秒
```

**出了错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 作业一直 `pending`，提示 no runner | `tags` 与 Runner 标签不匹配 | 改 yml 里的 `tags: [docker]`，或给 Runner 加同名标签 |
| `fatal: unable to access ... 502` | GitLab 还没起稳 | `gitlab-ctl status` 确认 puma run 再推 |
| 作业失败 `permission denied /var/run/docker.sock` | docker 执行器未挂 socket | 实验可 `--docker-volumes /var/run/docker.sock:/var/run/docker.sock`，生产别这么干 |

## 四、动手 C：备份、恢复与内存裁剪

### 第 1 步：完整备份

GitLab 的备份分两半，**只备一半等于没备**：

```bash
sudo gitlab-backup create
# 预期：末尾 "Backup ... is done"，包在 /var/opt/gitlab/backups/*.tar
```

```bash
sudo gitlab-ctl backup-etc
# 预期：生成 /etc/gitlab/config_backup/gitlab_config_*.tar.gz
# 这里面是 gitlab.rb 与 secrets（数据库密码、二要素密钥），恢复时必须先还原它
```

```bash
sudo ls -lh /var/opt/gitlab/backups/ | tail -2
sudo ls -lh /etc/gitlab/config_backup/ | tail -2
```

顺手把两个包拷到别的机器：`scp` 到你的备份服务器或对象存储，**不要和 GitLab 放同一块盘**。

### 第 2 步：恢复的顺序（先记住，别等出事再查）

1. 装**同版本** GitLab（版本号必须一致）；
2. 先还原 `/etc/gitlab/gitlab.rb` 与 secrets，`gitlab-ctl reconfigure`；
3. 停服务：`gitlab-ctl stop puma && gitlab-ctl stop sidekiq`；
4. 把备份包放进 `/var/opt/gitlab/backups/`，`chown git:git`；
5. `gitlab-backup restore BACKUP=<时间戳>`，按提示输两次 `yes`；
6. `gitlab-ctl reconfigure && gitlab-ctl restart`。

顺序错在"先还原配置后还原数据"或反过来，都会导致用户登录不上。

### 第 3 步：内存紧张时裁剪

4 GB 机器装完经常 502，把并发调小：

```ruby
# /etc/gitlab/gitlab.rb 追加
puma['worker_processes'] = 2
puma['per_worker_max_memory_mb'] = 800
sidekiq['concurrency'] = 5
prometheus_monitoring['enable'] = false
```

```bash
sudo gitlab-ctl reconfigure
sudo gitlab-ctl restart
free -h
# 预期：used 从 3.8Gi 降到 2.5Gi 左右，swap 不再持续增长
```

`prometheus_monitoring` 关掉会失去内置监控面板，实验环境可关，生产换成外部 Prometheus。

## 五、判据表

| 现象 | 最可能原因 | 先跑什么 |
| --- | --- | --- |
| 浏览器 502 | Puma 没起或被杀 | `gitlab-ctl status`，`free -h` |
| 页面能开但流水线不动 | Sidekiq 挂了 | `gitlab-ctl status`，`gitlab-ctl tail sidekiq` |
| 克隆地址是 `gitlab.example.com` | `external_url` 没改 | 改 `gitlab.rb` 后 reconfigure |
| 登录报 500 | PostgreSQL 未就绪 | `gitlab-ctl tail postgresql` |
| Runner 显示 Never contacted | 网络不通或 token 失效 | Runner 机上 `curl <gitlab地址>` |
| 作业 pending 不跑 | 标签不匹配 | 对比 yml `tags` 与 Runner 标签 |
| 装包时报 glibc 版本过低 | 系统太旧（CentOS 7） | 换 Rocky 9 或用 16.x 旧包 |
| 备份恢复后登不进 | secrets 没还原 | 先还原 `gitlab_config_*.tar.gz` |

## 六、五个坑

1. **4 GB 内存不加 swap 就装**
   现象：reconfigure 跑到一半 Puma 反复重启，最后 502。
   原因：编译与迁移阶段内存峰值超过物理内存。
   怎么避免：装之前 `free -h` 确认 swap ≥ 4 GB。

2. **改了 `gitlab.rb` 不 reconfigure**
   现象：配置看着改了，访问地址还是旧的。
   原因：omnibus 只认 reconfigure 生成的结果。
   怎么避免：每次改完 `gitlab-ctl reconfigure`，再 `gitlab-ctl status`。

3. **把 GitLab 装在 80 端口已被 Nginx 占用的机器**
   现象：`down: nginx`，reconfigure 报 `Address already in use`。
   原因：omnibus 自带 Nginx 要独占 80。
   怎么避免：要么卸掉宿主机 Nginx，要么 `nginx['listen_port'] = 8080`。

4. **只备份 `/var/opt/gitlab/backups`**
   现象：换机恢复后所有用户登不进、二要素失效。
   原因：secrets 与 `gitlab.rb` 不在数据包里。
   怎么避免：`gitlab-ctl backup-etc` 一起备，两包分开放。

5. **Runner 与 GitLab 挤在同一台 4 GB 机器**
   现象：一跑流水线 GitLab 就 502，构建也超时。
   原因：Puma、Sidekiq、构建容器三方抢内存。
   怎么避免：实验可以接受；一旦要真用，把 Runner 挪到另一台机器，或改用 shell 执行器省容器开销。

## 七、本章要点与练习

**要点**

- GitLab = 六组件全家桶，资源门槛是硬约束，先看内存再谈安装；
- `external_url` 决定一切对外地址，改完必须 reconfigure；
- Runner 是独立角色，`tags` 与 `concurrent` 是最常出错的两个配置；
- 备份 = 数据包 + 配置密钥包，恢复顺序是先配置后数据；
- 502 先看内存与 Puma，pending 先看标签，克隆地址错先看 external_url。

**练习**

1. 把 `external_url` 改成 `http://gitlab.lab`，在本机 hosts 里加解析，确认克隆地址跟着变。
2. 故意把 `.gitlab-ci.yml` 的 `tags` 写成 `[nope]`，观察作业 pending，再改回来。
3. 给 Runner 加第二个标签 `shell`，写一个只用 shell 执行器的作业并跑通。
4. 做一次完整备份 → 删掉一个测试项目 → 按恢复顺序还原，确认项目回来。
5. 在 4 GB 机器上把 `puma['worker_processes']` 从 2 改成 1，对比 `free -h` 与页面响应速度。
