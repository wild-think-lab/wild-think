---
title: 第 23 章 · 部署堡垒机：JumpServer 从装到能审计（手把手）
module: 进阶篇
summary: 先算清 4 核 8G 的资源门槛，用官方 installer 一步步装 JumpServer，再录资产、配授权、开双因素、连一次并回放录像，每步给预期与报错处置。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 资源门槛（不够就别装）

JumpServer 自带 PostgreSQL、Redis、Core（Django）、Koko（SSH 网关）、Lion（RDP 网关）、Magnus（数据库代理）等一堆组件，**比 GitLab 更吃资源**。

| 项目 | 最低 | 说明 |
| --- | --- | --- |
| CPU | 4 核 | 2 核能起来，但一连接就卡 |
| 内存 | 8 GB | 4 GB 会在启动 Koko/Lion 时被 OOM |
| 磁盘 | 50 GB | 录像文件很占地方 |
| 端口 | 80、2222、443 空闲 | 2222 是 SSH 网关，客户端要连它 |

```bash
nproc; free -h; df -h /
ss -ltnp | grep -E ':80|:2222|:443'
# 预期：4 核、Mem ≥ 7.5Gi、根分区 ≥ 50G、三个端口都空着
```

不够就先加机器，**别试图裁组件硬上**——堡垒机本身就是"要稳"的东西。

### 系统与依赖

- **系统**：Ubuntu 22.04 / Debian 12，或 Rocky 9 / Alma 9。CentOS 7 官方已不支持新版，别用。
- **时间必须准**：双因素（TOTP）对时间敏感，误差超过 30 秒验证码永远不对。先做[第 30 章](/wild-think/learn/linux/30-time-sync/)的时间同步。
- **前置章节**：第 2 章（机器）、第 6 章（装包）、第 29 章（SSH 服务，理解 22 与 2222 的关系）。

```bash
timedatectl
# 预期：System clock synchronized: yes，NTP service: active
```

## 一、先弄懂：堡垒机到底挡在哪

没有堡垒机时，运维直接用自己电脑 `ssh root@10.0.0.5`，谁在什么时候删了什么，事后查不到。

加了堡垒机之后：

```
你的电脑 ──ssh 2222──> JumpServer(Koko) ──ssh 22──> 目标服务器
                          │
                          └─ 全程录像、命令记录、权限校验
```

四件事被强制了：

1. **入口唯一**：目标机只允许堡垒机 IP 连 22，别人连不上；
2. **身份唯一**：每个人用自己的账号登录堡垒机，不再共用 root；
3. **权限可配**：谁能连哪台机、用哪个系统账号，由"授权"决定；
4. **行为留痕**：SSH 录像、命令日志、文件传输记录都能回放。

### 三个核心概念

| 概念 | 含义 | 例子 |
| --- | --- | --- |
| 资产（Asset） | 被管的目标机器 | 10.0.0.5 这台 web |
| 系统用户（System User） | 连目标机时用的账号 | root / deploy |
| 授权（Permission） | 谁 + 哪些资产 + 哪个系统用户 | 张三 → web 组 → deploy |

**最容易搞混的**：你在堡垒机上的登录账号（如 `zhangsan`）和连目标机用的账号（如 `root`）是两套东西，靠"系统用户"桥接。

### 双因素与命令过滤的边界

- **双因素**：密码 + 手机 TOTP，防密码泄露；
- **命令过滤**：能拦 `rm -rf /` 这类高危命令，但**不是安全边界**——用户可以用 `python -c`、`base64` 绕过。它的定位是"防误操作"，不是"防恶意"。

## 二、动手 A：装 JumpServer

### 第 1 步：拿官方 installer

官方推荐用 installer（内置 Docker 编排，但不用你懂 Docker）：

```bash
sudo mkdir -p /opt/jumpserver && cd /opt/jumpserver

# 版本号去官网发布页拿最新的，这里以 v3.10.x 为例
sudo curl -sSL -o jumpserver-installer.tar.gz \
  https://resource.fit2cloud.com/jumpserver/installer/releases/download/v3.10.10/jumpserver-installer-v3.10.10.tar.gz

sudo tar -xf jumpserver-installer.tar.gz
ls
# 预期：出现 jumpserver-installer-v3.10.10 目录
```

**下载失败/404**：版本号写错了。打开 `https://github.com/jumpserver/installer/releases` 看最新 tag，替换 URL 里的两处版本号。

### 第 2 步：执行安装

```bash
cd /opt/jumpserver/jumpserver-installer-v3.10.10
sudo ./jmsctl.sh install
```

安装过程会问你几件事，按下面选：

| 提示 | 选什么 | 为什么 |
| --- | --- | --- |
| 安装方式 | 在线安装 | 能上网就用在线，省事 |
| 是否使用外部数据库 | 否（n） | 实验环境用内置 PG/Redis |
| 是否使用外部 Redis | 否（n） | 同上 |
| 是否修改端口 | 默认 80 / 2222 | 端口没冲突就别改 |
| 是否启用 IPv6 | 否 | 实验环境不需要 |

```bash
# 预期最后几行：
# [SUCCESS] 安装完成
# 请执行 ./jmsctl.sh start 启动
```

**卡住或报错怎么办**：

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `Cannot connect to the Docker daemon` | installer 依赖 Docker 但没起来 | `sudo systemctl enable --now docker`，再重跑 install |
| 拉镜像超时 `TLS handshake timeout` | 访问 Docker Hub 慢 | 配镜像加速，或改用离线包（官网提供） |
| `port is already allocated` | 80 被 Nginx/Apache 占用 | 先停掉占用进程，或在 installer 里改端口 |
| 内存 4G 报 OOM | 资源不够 | 加内存到 8G，别硬撑 |

### 第 3 步：启动并确认

```bash
sudo ./jmsctl.sh start
# 预期：一串 Container ... Started，最后 "JumpServer 启动完成"

sudo ./jmsctl.sh status
# 预期：core、koko、lion、magnus、postgresql、redis、web 都是 running
```

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1/
# 预期：200 或 302
ss -ltnp | grep -E ':80|:2222'
# 预期：80 与 2222 都在监听
```

### 第 4 步：首次登录并改密

浏览器打开 `http://<你的IP>`，默认账号 **admin / admin**，首次登录强制改密码。

改完做两件事：

1. **系统设置 → 安全设置**：把"密码有效期""登录失败锁定"按需打开；
2. **用户管理 → 用户列表**：确认 admin 的手机号/邮箱（后面配 TOTP 用）。

```bash
# 忘了 admin 密码时，在服务器上重置
sudo ./jmsctl.sh reset_admin_password
```

## 三、动手 B：录入资产、配授权、连一次

### 第 1 步：准备一台被管机器

拿第 2 章那台实验机当目标，先在它上面确认 22 开着、root 可登录（或有个 sudo 用户）：

```bash
# 在目标机上执行
ss -ltnp | grep ':22'
# 预期：sshd 在 0.0.0.0:22 监听
```

**关键**：目标机的防火墙只放行堡垒机 IP，不要对所有人开 22：

```bash
# 目标机是 Rocky/Alma
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="<堡垒机IP>" port port="22" protocol="tcp" accept'
sudo firewall-cmd --reload

# 目标机是 Ubuntu/Debian
sudo ufw allow from <堡垒机IP> to any port 22 proto tcp
sudo ufw enable
```

### 第 2 步：建系统用户

网页：**资产管理 → 系统用户 → 创建**。

| 字段 | 填什么 |
| --- | --- |
| 名称 | `target-root` |
| 登录模式 | 自动登录（密码） |
| 用户名 | `root` |
| 密码 | 目标机的 root 密码 |
| sudo | 需要提权就勾 |

点"测试连接"，返回绿色"成功"再保存。**测试不通**：先确认堡垒机能 `ssh root@目标IP`，网络或密码问题不解决，JumpServer 也连不上。

### 第 3 步：建资产

**资产管理 → 资产列表 → 创建**：

- 主机名：`web-01`
- IP：`10.0.0.5`
- 协议：SSH，端口 22
- 节点：默认 / 自建 `生产组`

保存后点资产右侧"测试连接"，选 `target-root`，**必须显示成功**。

### 第 4 步：建授权

**权限管理 → 资产授权 → 创建**：

- 用户：选 `admin`（或新建一个普通用户 `zhangsan`）
- 资产：选 `web-01`
- 系统用户：选 `target-root`
- 动作：全选（连接、上传、下载、复制粘贴）

```text
预期：授权列表出现一条 "admin → web-01 → target-root"
```

### 第 5 步：从网页连一次

**会话管理 → Web 终端 → 选 web-01 → 连接**。

进去执行：

```bash
hostname
whoami
# 预期：web-01 / root —— 说明链路通了
```

再换本地命令行方式（可选，能验证 2222 网关）：

```bash
# 在你自己电脑上，用堡垒机账号连
ssh -p 2222 zhangsan@<堡垒机IP>
# 输入堡垒机密码 + TOTP，进入后按提示选资产
```

### 第 6 步：开双因素并验证

**用户管理 → 用户 → 编辑 zhangsan → 勾选"启用 MFA"**，然后让 zhangsan 登录，用手机验证器（Google Authenticator / 微软 Authenticator）扫码绑定。

```text
预期：下次登录要求输入 6 位动态码；输错提示"验证码错误"
```

**动态码永远不对**：先 `timedatectl` 看服务器时间，再看手机时间是否自动同步，两边差超过 30 秒必错。

### 第 7 步：回放录像

执行几条命令后退出会话，**会话管理 → 会话记录**，找到刚才那条，点"回放"。

```text
预期：能看到你敲 hostname、whoami 的完整过程，可拖进度条
```

录像默认存在 `/opt/jumpserver/core/data/media/` 下，确认磁盘别被写满：

```bash
du -sh /opt/jumpserver/core/data/media/
df -h /
```

## 四、动手 C：命令过滤与日常运维

### 第 1 步：建一条命令过滤规则

**系统设置 → 安全设置 → 命令过滤**（不同小版本菜单名略有差异，找不到就在"作业中心/命令过滤"里翻）：

- 名称：`禁高危删除`
- 命令：`rm -rf /`、`mkfs`、`dd if=`
- 动作：拒绝并记录

```text
预期：在 Web 终端里敲 `rm -rf /tmp/test` 被拦下并提示"命令被禁止"
```

**必读**：过滤基于字符串匹配，`r''m -rf /`、`python -c "import os;os.system(...)"` 都能绕过。它的作用是防手滑，不是防内鬼。

### 第 2 步：备份与升级

JumpServer 的数据分两块：

```bash
# 配置与数据库
sudo ./jmsctl.sh backup_db
# 预期：生成备份文件，路径在输出里

# 录像等媒体文件（体积大，单独备）
sudo tar -czf /backup/jms-media-$(date +%F).tar.gz /opt/jumpserver/core/data/media/
```

升级用同一套 installer：下载新版本 → `./jmsctl.sh upgrade` → `./jmsctl.sh start`。**升级前先备份**，跨大版本要读官方升级说明。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 网页打不开 | core/web 容器没起 | `./jmsctl.sh status`，`docker logs jms_core` |
| 登录后一片空白 | 静态资源没加载 / 浏览器缓存 | 强制刷新，看浏览器 Console 报错 |
| 资产"测试连接"失败 | 网络不通、密码错、目标机没开 22 | 先在堡垒机上 `ssh root@目标IP` 手测 |
| 2222 连不上 | koko 没起或端口没放行 | `ss -ltnp` 看 2222，防火墙放行 |
| TOTP 一直错 | 服务器/手机时间不同步 | `timedatectl`，重做时间同步 |
| 录像看不到 | 磁盘满或 media 目录权限错 | `df -h`，`docker logs jms_koko` |
| 命令过滤没生效 | 规则没绑定到资产/用户 | 检查规则的适用范围 |
| 装到一半 OOM | 内存不足 8G | 加内存，或换机器 |

## 六、五个坑

1. **2 核 4G 硬装**
   现象：装完能开网页，一连接就 502、容器反复重启。
   原因：Koko/Lion/Core 同时跑，内存不够。
   怎么避免：按 4C8G 准备，这是官方底线，不是建议。

2. **目标机 22 对全网开放**
   现象：装了堡垒机，但绕过它照样能直连。
   原因：防火墙没限制来源。
   怎么避免：目标机 22 只允许堡垒机 IP，其他一律拒绝。

3. **共用 admin 账号**
   现象：出了事查不到是谁。
   原因：所有人都用 admin 登录。
   怎么避免：一人一号，admin 只做管理，日常操作用普通账号 + 授权。

4. **把命令过滤当安全边界**
   现象：以为配了过滤就防住了。
   原因：字符串匹配可被轻易绕过。
   怎么避免：过滤只防误操作；真隔离靠网络策略、最小权限、审计复盘。

5. **只备份数据库不备录像**
   现象：换机恢复后审计记录全丢。
   原因：media 目录是独立的大文件存储。
   怎么避免：数据库备份 + media 目录打包，两样都要，且定期验证能恢复。

## 七、本章要点与练习

**要点**

- 堡垒机的价值是"入口唯一 + 身份唯一 + 权限可配 + 行为留痕"；
- 资产、系统用户、授权是三个必须分清的对象；
- 目标机只放行堡垒机 IP 的 22，否则等于没装；
- 双因素依赖时间同步，命令过滤只防手滑；
- 备份 = 数据库 + 录像，两样都要。

**练习**

1. 新建普通用户 `zhangsan`，只授权 `web-01` 的 `target-root`，验证他看不到其它资产。
2. 给 `zhangsan` 开 MFA，用手机绑定，故意把手机时间调错 1 分钟，观察验证失败。
3. 配一条禁 `shutdown` 的命令过滤，在 Web 终端测试被拦。
4. 从会话记录里导出一次回放，确认能离线播放。
5. 记录一次完整备份的文件大小与耗时，估算 50 台资产时的磁盘需求。
