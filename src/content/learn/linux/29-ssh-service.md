---
title: 第 29 章 · SSH 服务：从密码登录改成密钥登录（手把手，别把自己锁在门外）
module: 进阶篇
summary: 一步一步生成密钥、上传公钥、验证密钥登录成功，再关密码、禁 root、限用户、调超时；附"改完连不上"的救回办法。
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

## 一、先弄懂：SSH 到底在验什么

**一句话**：SSH 是"远程进机房的门"。密码登录 = 你报口令，门卫核对；密钥登录 = 你手里有一把钥匙，门上有对应的锁，插进去对得上就开。

**为什么必须换密钥**：

- 密码会被爆破。公网 22 端口每天被扫几万次，弱口令撑不过一小时。
- 密钥登录下，服务器只存"公钥"，私钥永远在你本机，服务器被拖库也拿不到能登录的东西。
- 密钥可以配口令（passphrase），等于"钥匙 + 密码"双因子。

**三个文件先认清**：

| 文件 | 在哪 | 作用 |
| --- | --- | --- |
| `~/.ssh/id_ed25519` | 你的电脑 | 私钥，**绝不能外传**，权限必须 600 |
| `~/.ssh/id_ed25519.pub` | 你的电脑 | 公钥，可以随便给 |
| `~/.ssh/authorized_keys` | 服务器对应用户的家目录 | 允许登录的公钥清单 |

**一条铁律**：**先把密钥登录验证成功，再关密码登录**。顺序反了，你就被锁在门外，只能去云控制台开 VNC 救。

## 二、动手：一步一步换密钥

### 第 1 步：在你自己的电脑上生成密钥

```bash
# Windows PowerShell / macOS / Linux 都一样
ssh-keygen -t ed25519 -C "wild-think@home" -f ~/.ssh/id_ed25519_wt
# 会问 passphrase：建议设一个，至少别空
# 预期：生成 id_ed25519_wt 与 id_ed25519_wt.pub 两个文件
```

```bash
# Windows 上看权限（Linux/macOS 用 ls -l ~/.ssh/）
icacls $env:USERPROFILE\.ssh\id_ed25519_wt
# 预期：只有你自己的账号有读权限；多出来的用户要移除
```

### 第 2 步：把公钥传到服务器

```bash
ssh-copy-id -i ~/.ssh/id_ed25519_wt.pub root@10.0.0.10
# Windows 没有 ssh-copy-id 时，用一行命令替代：
type $env:USERPROFILE\.ssh\id_ed25519_wt.pub | ssh root@10.0.0.10 "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
# 预期：提示输入一次密码，之后显示 "Number of key(s) added: 1"
```

服务器上核对：

```bash
ls -ld ~/.ssh && ls -l ~/.ssh/authorized_keys
# 预期：drwx------ .ssh ；-rw------- authorized_keys
wc -l ~/.ssh/authorized_keys
# 预期：1（或已有行数 +1）
```

**权限不对是密钥登录失败的头号原因**：家目录不能 group/other 可写，`.ssh` 必须 700，`authorized_keys` 必须 600，否则 sshd 直接忽略这个文件且日志只写一句 `Authentication refused: bad ownership or modes`。

### 第 3 步：验证密钥登录（关键一步，别跳）

```bash
ssh -i ~/.ssh/id_ed25519_wt root@10.0.0.10
# 预期：不再问密码，直接进；若问 passphrase 说明密钥口令生效，属正常
```

**必须新开一个终端窗口**保持这条连接不断，后面的改动都在这个窗口里做。这就是你的"安全绳"。

### 第 4 步：备份 sshd 配置并逐项收紧

```bash
cp /etc/ssh/sshd_config /etc/ssh/sshd_config.bak.$(date +%F)
grep -vE '^\s*#|^\s*$' /etc/ssh/sshd_config | head -30
# 预期：看到当前的 Port、PermitRootLogin、PasswordAuthentication 等有效行
```

按需修改（`/etc/ssh/sshd_config`）：

```text
Port 22                          # 改端口能少扫，但不是安全措施，别当护身符
PermitRootLogin prohibit-password  # root 只允许密钥，禁止密码
PasswordAuthentication no          # 关密码登录（确认第 3 步成功后再改）
KbdInteractiveAuthentication no
PubkeyAuthentication yes
MaxAuthTries 3
LoginGraceTime 20
ClientAliveInterval 300
ClientAliveCountMax 2
AllowUsers deploy root            # 只允许这两个账号登录
```

逐项为什么：

- `PermitRootLogin prohibit-password`：保留 root 密钥登录，但拒绝 root 密码。
- `PasswordAuthentication no`：这一步才真正断了爆破路径。
- `MaxAuthTries 3`：三次失败即断，拖慢爆破。
- `ClientAliveInterval/CountMax`：闲置连接 10 分钟自动断，防止会话被劫持挂着。
- `AllowUsers`：白名单，比黑名单可靠。

### 第 5 步：先校验语法，再重载

```bash
sshd -t
# 预期：无输出即语法正确；有错会指到行号，改完再测
systemctl reload sshd
# 预期：无输出
systemctl status sshd --no-pager | head -5
# 预期：active (running)
```

### 第 6 步：用第二个窗口验证"新规则下还能进"

```bash
ssh -i ~/.ssh/id_ed25519_wt deploy@10.0.0.10
# 预期：能进
ssh deploy@10.0.0.10
# 预期：Permission denied (publickey) —— 说明密码登录确实关了
```

两条都符合预期，才算改对了。任何一条不对，先在还开着的旧窗口里 `cp /etc/ssh/sshd_config.bak.* /etc/ssh/sshd_config && systemctl reload sshd` 回滚。

### 第 7 步：防火墙与云安全组同步

```bash
firewall-cmd --list-services
# 预期：含 ssh
firewall-cmd --permanent --add-service=ssh && firewall-cmd --reload
# 改了端口的，改成：--permanent --add-port=2222/tcp，并 --remove-service=ssh
```

云主机还要在控制台安全组放行新端口，否则改完端口立刻失联。

### 第 8 步：登录审计（知道自己被谁敲过门）

```bash
lastb | head
# 预期：失败的登录尝试，公网机器通常一大片陌生 IP
journalctl -u sshd --since "1 hour ago" | grep -i "failed\|invalid" | tail -20
```

看到成片爆破，正确做法是：关密码登录（本章）、只放行可信来源 IP、必要时上 fail2ban 之类自动封禁。**不要**只改端口就以为安全了。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 一直提示输密码，密钥无效 | 公钥没进 `authorized_keys` 或权限不对 | `ls -l ~/.ssh`、`journalctl -u sshd \| grep -i refused` |
| `Permission denied (publickey)` | 客户端没带对私钥、服务器关了密码 | `ssh -vvv` 看实际尝试的密钥 |
| 改完配置直接连不上 | 语法错导致 sshd 没起来 | 旧会话里 `sshd -t`、`systemctl status sshd` |
| `Connection refused` | sshd 没运行 / 端口改了没放行 | `ss -ltnp \| grep sshd`、防火墙、安全组 |
| `Too many authentication failures` | 客户端把太多密钥都试了一遍 | `ssh -i 指定密钥 -o IdentitiesOnly=yes` |
| 登录后被立刻断开 | `AllowUsers` 没包含该账号 / shell 是 nologin | `grep AllowUsers`、`getent passwd 用户名` |
| 云主机彻底失联 | 防火墙/安全组把 22 关了 | 控制台 VNC 登录救回 |

## 四、五个坑

1. **先关密码再传公钥**
   现象：改完 reload，新连接全部拒绝，人进不去。
   原因：顺序反了，服务器上没有可用公钥。
   怎么避免：永远"先验证密钥能进 → 再关密码"，并保留一个已登录会话。

2. **`authorized_keys` 权限 644**
   现象：公钥内容明明对，就是不让进。
   原因：sshd 认为文件可被他人改写，拒绝使用。
   怎么避免：`.ssh` 700、`authorized_keys` 600、家目录不可 group 写。

3. **以为改端口就等于安全**
   现象：换到 2222 后仍被扫、仍被爆破。
   原因：扫描器会全端口扫；端口只是降噪。
   怎么避免：密钥 + 关密码 + 来源 IP 白名单，端口只当辅助。

4. **root 直接开放密码登录**
   现象：日志里 root 爆破记录不断。
   原因：`PermitRootLogin yes` + 密码认证。
   怎么避免：`prohibit-password`，日常用普通账号 + sudo。

5. **改了配置忘记 `sshd -t`**
   现象：reload 后服务起不来，重启机器后彻底失联。
   原因：语法错误让 sshd 无法启动。
   怎么避免：`sshd -t && systemctl reload sshd` 作为固定动作；改前备份。

## 五、本章要点与练习

**要点**

- SSH = 门，密码是口令、密钥是钥匙；上线机器必须走密钥。
- 顺序不可反：先验证密钥登录成功，再关 `PasswordAuthentication`。
- 权限三件套：家目录不可他人写、`.ssh` 700、`authorized_keys` 600。
- 改配置固定动作：备份 → `sshd -t` → `reload` → 新窗口验证。
- 改端口只是降噪，真正的安全在关密码、限用户、限来源。

**练习**

1. 给自己机器建一个 `deploy` 账号，完成"密钥登录 + 禁密码 + AllowUsers 仅 deploy"的改造，全程保留一个旧会话。
2. 故意把 `authorized_keys` 改成 644，观察失败日志，再从 `journalctl -u sshd` 里找出那句 `bad ownership or modes`。
3. 用 `lastb` 统计一天内的失败登录次数与来源 IP 前五名，写一句你会怎么处置。
