---
title: 第 2 章 · 弄一台能随便折腾的机器（手把手，含快照与密钥登录）
module: 入门篇
summary: 三条路选一台练习机，装好后必须做的四件事（更新、快照、密钥、时区），以及连不上时的三步排查。
minutes: 65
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

## 一、先弄懂：为什么练习机必须"能重来"

本章的目标不是装得多漂亮，而是**允许你搞坏**。没有快照，一次误操作就要重装系统，学习成本陡增。

三条路，按条件选：

| 方案 | 需要什么 | 优点 | 缺点 |
| --- | --- | --- | --- |
| 本机虚拟机（VirtualBox/VMware/Hyper-V） | 8G 内存以上 | 有快照、离线可用 | 占资源 |
| 云主机（按量付费） | 一张卡/免费额度 | 随时随地、公网可达 | 要花钱、暴露公网需加固 |
| WSL2（Windows） | Win10+ 开启虚拟化 | 轻量、启动快 | 无完整 systemd（新版可开） |

**建议**：主线用虚拟机（有快照），云主机当"公网环境"练习 SSH 与安全加固。

## 二、动手 A：虚拟机装最小化系统

### 第 1 步：虚拟机配置基线

- CPU 2 核、内存 2G（4G 更舒服）、磁盘 20G；
- 网络模式选 **NAT**（能上网，外部进不来，安全）或"桥接"（同网段可达）；
- 系统选最小化安装（Minimal），**不装图形界面**。

### 第 2 步：安装时只做三件事

1. 分区用自动（学习阶段不要手工分区）；
2. 设置 root 密码 + 建一个普通用户并加入 `wheel`（RHEL）或 `sudo`（Debian）组；
3. 记住 IP：安装完成后登录，`ip -br a` 看一眼。

```bash
ip -br a
# 预期：eth0/ens33 UP 192.168.x.x/24
```

### 第 3 步：立刻拍快照

虚拟机菜单里"快照/克隆" → 命名 `clean-install`。这一步做完，后面任何实验都敢做。

## 三、动手 B：装完必做四件事

### 1 更新系统

```bash
# RHEL 系
sudo dnf update -y
# Debian 系
sudo apt update && sudo apt upgrade -y
```

### 2 装基础工具

```bash
sudo dnf install -y vim curl wget git tar net-tools lsof bash-completion
# 或 sudo apt install -y vim curl wget git tar net-tools lsof bash-completion
```

### 3 校时与设时区

```bash
sudo timedatectl set-timezone Asia/Shanghai
timedatectl
# 预期：Time zone: Asia/Shanghai (CST, +0800)，System clock synchronized: yes
```

时间不对会导致 apt/dnf 报证书错误、日志时间错乱（详见第 30 章）。

### 4 关闭不用的服务（学习机可选）

```bash
systemctl list-unit-files --type=service --state=enabled
# 看清哪些开机自启，不需要的再 disable，不要盲关
```

## 四、动手 C：SSH 密钥登录（比密码安全且省事）

### 第 1 步：本机生成密钥

```bash
ssh-keygen -t ed25519 -C "lab-2026"
# 一路回车，默认生成 ~/.ssh/id_ed25519 与 .pub
ls -l ~/.ssh/id_ed25519*
```

`id_ed25519` 是**私钥，绝不外发**；`.pub` 是公钥，可以随便贴。

### 第 2 步：把公钥送到服务器

```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub user@192.168.1.50
# 预期：输入一次密码后，提示 Number of key(s) added: 1
```

没有 `ssh-copy-id` 时手工来：

```bash
cat ~/.ssh/id_ed25519.pub | ssh user@192.168.1.50 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'
```

### 第 3 步：先验证，再关密码

```bash
ssh -i ~/.ssh/id_ed25519 user@192.168.1.50
# 预期：不输密码直接进
```

**红线**：**验证密钥能登录之后**再改 `/etc/ssh/sshd_config` 关掉密码登录，否则会把自己锁在门外（第 29 章有完整流程与回滚预案）。

## 五、动手 D：连不上时的三步排查

### 第 1 步：网络层

```bash
ping -c2 192.168.1.50
# 不通 → 看虚拟机网络模式、IP 是否正确
```

### 第 2 步：端口层

```bash
nc -zv 192.168.1.50 22
# 或 timeout 3 bash -c 'cat < /dev/null > /dev/tcp/192.168.1.50/22'
# refused → SSH 没起；timeout → 防火墙/安全组
```

### 第 3 步：服务与日志

到控制台（虚拟机窗口/云 VNC）里查：

```bash
systemctl status sshd --no-pager | head -8
sudo ss -ltnp | grep :22
sudo journalctl -u sshd -n 30 --no-pager
```

## 六、判据表

| 现象 | 层 | 处理 |
| --- | --- | --- |
| ping 不通 | 网络 | 检查网卡/NAT/桥接与 IP 段 |
| `Connection refused` | 服务 | 启 sshd、查端口 |
| `Connection timed out` | 防火墙 | 安全组放行 22、`firewall-cmd --list-all` |
| `Permission denied (publickey)` | 认证 | 确认公钥在 `authorized_keys`、权限 600 |
| 登录后立刻断开 | 家目录/Shell 异常 | 查 `/etc/passwd` 的 shell、磁盘是否满 |
| 时间差 8 小时 | 时区 | `timedatectl set-timezone` |

## 七、五个坑

1. **不给练习机拍快照**
   现象：一次误操作重装两小时。
   怎么避免：装完立刻快照，重大实验前再拍一次。

2. **云主机直接开放 22 给 0.0.0.0/0 且用弱密码**
   现象：几小时内就被爆破。
   怎么避免：密钥登录 + 安全组限制来源 IP。

3. **`.ssh` 权限过宽**
   现象：密钥登录始终失败。
   怎么避免：`chmod 700 ~/.ssh`、`chmod 600 authorized_keys`。

4. **先关密码登录，再试密钥**
   现象：锁死自己。
   怎么避免：开两个会话，验证成功再改配置。

5. **系统装完不更新**
   现象：后续装包各种证书/依赖报错。
   怎么避免：装完先 `update`。

## 八、本章要点与练习

**要点**

- 练习机的核心价值是"能重来"，快照优先于任何优化。
- 装完四件事：更新、基础工具、时区校时、盘点自启服务。
- 密钥登录：`ssh-keygen` 生成、`ssh-copy-id` 分发、验证后再关密码。
- 连不上按网络 → 端口 → 服务与日志三步查。
- 云主机必须限制来源 IP。

**练习**

1. 用虚拟机装一台最小化系统，完成四件事并拍快照 `clean-install`。
2. 生成 ed25519 密钥，用 `ssh-copy-id` 配好免密登录，记录耗时。
3. 故意把 `authorized_keys` 改成 644，观察密钥登录失败并修复。
4. 用 `nc -zv` 与 `journalctl -u sshd` 各定位一次连接失败。
