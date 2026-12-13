---
title: 第 36 章 · 文件传输服务：vsftpd 与"只开 SFTP"的安全做法（手把手）
module: 进阶篇
summary: 讲清 FTP 的控制连接与数据连接、主动与被动模式的差别，再一步一步配一个只能在自己目录里活动、被动端口固定的 vsftpd；最后给一套"根本不装 FTP、只用 SSH 自带 SFTP"的方案，把 chroot 与权限的坑逐个踩一遍。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：直接装系统包；SFTP 方案甚至不用装任何东西（sshd 自带）。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y vsftpd lftp` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y vsftpd lftp` | 已 EOL，源要换 vault |
| apt（Ubuntu/Debian） | `sudo apt update && sudo apt install -y vsftpd lftp` | 推荐 |
| 只要 SFTP | 什么都不装，用 `sftp` 客户端（OpenSSH 自带） | 最安全 |

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 配置路径 | `/etc/vsftpd/vsftpd.conf` | 同左 | `/etc/vsftpd.conf` |
| 用户列表文件 | `/etc/vsftpd/user_list`、`ftpusers` | 同左 | 无（用 `userlist_file` 自建） |
| 服务名 | `vsftpd` | `vsftpd` | `vsftpd` |
| SELinux | 开启，要放行家目录访问 | 开启 | AppArmor |
| 防火墙 | `firewall-cmd --add-service=ftp` | 同左 | `ufw allow 21/tcp` + 被动端口段 |

> **EOL 坑**：CentOS 7 的 vsftpd 是 3.0.2，配置项与新版一致，但 SELinux 策略更严：本地用户被 chroot 到家目录后默认**读不到**内容，要 `setsebool -P ftpd_full_access 1` 或给目录打 `public_content_rw_t` 标签。Ubuntu 的 vsftpd 默认允许匿名且 `write_enable=YES` 部分版本，装完必须先看配置再启动。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo` |
| 一个测试用户 | 本章用 `mizuno`（化名） |
| 客户端 | 本机 `lftp`/`curl` 即可 |

```bash
systemctl is-active vsftpd 2>/dev/null || echo "vsftpd 未运行"; ssh -V 2>&1 | head -1
# 预期：打印状态与 SSH 版本（SFTP 走它）
```

## 一、先弄懂：FTP 为什么要开两个连接

### 控制连接与数据连接

```text
控制连接：客户端 → 服务器 21 端口，一直开着，传命令（USER/PASS/LIST/RETR）
数据连接：每次传文件/列目录，临时开一条，端口由"模式"决定
```

| 模式 | 谁发起数据连接 | 问题 | 结论 |
| --- | --- | --- | --- |
| 主动（PORT） | 服务器连客户端 | 客户端在 NAT/防火墙后就连不上 | 少用 |
| 被动（PASV） | 客户端连服务器 | 服务器要开一段高位端口 | **默认用它，且必须固定端口段** |

### 所以生产上必须做两件事

| 事情 | 配置 | 不做会怎样 |
| --- | --- | --- |
| 固定被动端口段 | `pasv_min_port=30000`、`pasv_max_port=30100` | 防火墙要开 1024–65535，等于没防 |
| 告知外网地址 | `pasv_address=<公网IP>` | 返回内网 IP，客户端连不上 |

### SFTP 不是 FTP

| 对比 | FTP | SFTP |
| --- | --- | --- |
| 加密 | 明文（FTPS 才加密） | 全程 SSH 加密 |
| 端口 | 21 + 数据端口段 | 只要 22 |
| 依赖 | vsftpd | sshd（已有） |
| 结论 | 老系统兼容才用 | **新项目优先** |

## 二、动手 A：配一个"关在自家目录"的 vsftpd

### 第 1 步：建用户与目录

```bash
sudo useradd -m -s /bin/bash mizuno
echo 'mizuno:Watcher#2026' | sudo chpasswd
sudo mkdir -p /home/mizuno/upload
sudo chown -R mizuno:mizuno /home/mizuno
sudo chmod 755 /home/mizuno
# 预期：无输出
id mizuno
# 预期：uid=1001(mizuno) gid=1001(mizuno) ... /home/mizuno
```

> 为什么 `/home/mizuno` 必须是 755：chroot 后这个目录变成用户的"/"，**不能给写权限**，否则 vsftpd 直接拒绝登录（`500 OOPS: vsftpd: refusing to run with writable root inside chroot`）。可写的子目录放在它下面。

### 第 2 步：写配置

```bash
sudo cp /etc/vsftpd/vsftpd.conf /etc/vsftpd/vsftpd.conf.bak 2>/dev/null || sudo cp /etc/vsftpd.conf /etc/vsftpd.conf.bak
sudo tee -a /etc/vsftpd/vsftpd.conf >/dev/null <<'CONF'

# ---- 本章追加 ----
anonymous_enable=NO
local_enable=YES
write_enable=YES
local_umask=022
chroot_local_user=YES
allow_writeable_chroot=NO
pasv_enable=YES
pasv_min_port=30000
pasv_max_port=30100
use_localtime=YES
xferlog_enable=YES
CONF
grep -E "chroot|pasv_|anonymous" /etc/vsftpd/vsftpd.conf
# 预期：能看到上面几行
```

> 如果配置里已有同名项（如 `anonymous_enable=YES`），**后写的生效**，但更稳的做法是把旧行注释掉再追加，避免不同版本解析顺序差异。

### 第 3 步：启动并放行端口

```bash
sudo systemctl enable --now vsftpd
sudo ss -lntp | grep -E ':21|:3000'
# Rocky/CentOS：
sudo firewall-cmd --permanent --add-port=21/tcp
sudo firewall-cmd --permanent --add-port=30000-30100/tcp
sudo firewall-cmd --reload
# Ubuntu：sudo ufw allow 21/tcp && sudo ufw allow 30000:30100/tcp
sudo systemctl status vsftpd --no-pager | head -5
# 预期：active (running)
```

### 第 4 步：用 lftp 验证上传下载与 chroot

```bash
cd /tmp && echo "hello-watcher" > up.txt
lftp -u mizuno,'Watcher#2026' -e "set ftp:passive-mode on; cd upload; put up.txt; ls; bye" 127.0.0.1
# 预期：上传成功，ls 里能看到 up.txt
lftp -u mizuno,'Watcher#2026' -e "cd /etc; ls; bye" 127.0.0.1
# 预期：cd 失败或仍停在自家目录 —— 证明 chroot 生效
```

### 第 5 步：看传输日志

```bash
sudo tail -5 /var/log/xferlog 2>/dev/null || sudo journalctl -u vsftpd -n 5 --no-pager
# 预期：能看到 put/上传记录与文件名
```

## 三、动手 B：不装 FTP，只开 SFTP

### 第 1 步：建一个只能 SFTP 的用户组

```bash
sudo groupadd -f sftponly
sudo useradd -m -G sftponly -s /usr/sbin/nologin kino
echo 'kino:Watcher#2026' | sudo chpasswd
sudo mkdir -p /home/kino/files
sudo chown root:root /home/kino
sudo chmod 755 /home/kino
sudo chown kino:sftponly /home/kino/files
sudo chmod 755 /home/kino/files
# 预期：无输出
```

> `ChrootDirectory` 的硬性要求：**目录及其所有上级必须属于 root 且不可被组/其他写**。写成 `kino:kino` 就会登录失败，报 `bad ownership or modes for chroot directory`。

### 第 2 步：改 sshd 配置

```bash
sudo tee /etc/ssh/sshd_config.d/50-sftp-only.conf >/dev/null <<'CONF'
Match Group sftponly
    ChrootDirectory /home/%u
    ForceCommand internal-sftp
    AllowTcpForwarding no
    X11Forwarding no
    PasswordAuthentication yes
CONF
sudo sshd -t && echo "sshd conf ok"
# 预期：sshd conf ok
```

| 项 | 作用 |
| --- | --- |
| `Match Group sftponly` | 只对组成员生效，不影响别人 |
| `ChrootDirectory` | 锁在自家目录 |
| `ForceCommand internal-sftp` | 只能 SFTP，不能拿 shell |
| `AllowTcpForwarding no` | 不能当跳板 |

> CentOS 7 的 sshd 不支持 `sshd_config.d/*.conf`（7.4 才引入），要把这段 append 到 `/etc/ssh/sshd_config` 末尾，再 `sudo sshd -t`。

### 第 3 步：验证"能传文件、进不了 shell"

```bash
sudo systemctl reload sshd
echo "sftp-test" > /tmp/s.txt
sftp -o StrictHostKeyChecking=no kino@127.0.0.1 <<'EOF'
put /tmp/s.txt /files/s.txt
ls /files
bye
EOF
# 预期：上传成功，ls 能看到 s.txt
ssh -o StrictHostKeyChecking=no kino@127.0.0.1 'id' 2>&1 | tail -1
# 预期：This service allows sftp connections only.（拿不到 shell）
```

### 第 4 步：两种方案对比

| 项 | vsftpd | SFTP-only |
| --- | --- | --- |
| 端口 | 21 + 30000–30100 | 22 |
| 加密 | 明文（要 FTPS 才有） | 天然加密 |
| 配置复杂度 | 中 | 低 |
| shell 风险 | 无（FTP 协议） | 用 `ForceCommand` 堵住 |
| 建议 | 老设备/老客户端兼容 | 新项目一律选它 |

## 四、动手 C：限速、限并发与关掉匿名

### 第 1 步：给 vsftpd 加限速

```bash
sudo tee -a /etc/vsftpd/vsftpd.conf >/dev/null <<'CONF'
local_max_rate=1048576
max_clients=20
max_per_ip=3
CONF
sudo systemctl restart vsftpd
lftp -u mizuno,'Watcher#2026' -e "cd upload; put /tmp/up.txt; bye" 127.0.0.1
# 预期：能传，但速度被限制在 1MB/s 左右
```

| 参数 | 含义 | 建议 |
| --- | --- | --- |
| `local_max_rate` | 每用户字节/秒 | 按带宽给 |
| `max_clients` | 全局并发 | 防打满 |
| `max_per_ip` | 单 IP 并发 | 防单机刷 |

### 第 2 步：确认匿名真的关了

```bash
grep -n "anonymous_enable" /etc/vsftpd/vsftpd.conf | tail -1
curl -s ftp://127.0.0.1/ --max-time 3 || echo "匿名已关闭（预期失败）"
# 预期：anonymous_enable=NO；匿名访问失败
```

### 第 3 步：清理实验

```bash
sudo systemctl disable --now vsftpd
sudo userdel -r mizuno 2>/dev/null; sudo userdel -r kino 2>/dev/null
sudo rm -f /etc/ssh/sshd_config.d/50-sftp-only.conf
sudo systemctl reload sshd
echo cleaned
# 预期：cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `500 OOPS: cannot change directory` | 家目录不存在或权限不对 | `ls -ld /home/<user>` |
| `refusing to run with writable root inside chroot` | chroot 根目录可写 | 改成 755 且属主 root |
| 能登录但列不出目录 | SELinux 拦了家目录 | `setsebool -P ftpd_full_access 1` |
| 登录成功但传不了文件 | 被动端口段没放行 | `firewall-cmd --list-ports` |
| 客户端卡在 `Entering Passive Mode` | `pasv_address` 是内网 IP | 配公网地址或做端口映射 |
| SFTP 报 `bad ownership or modes` | chroot 目录属主不是 root | `ls -ld` 逐级查 |
| SFTP 能登录但进不了 shell | 正常（`ForceCommand internal-sftp`） | 无需处理 |

## 六、五个坑

1. **chroot 根目录给成可写**
   现象：登录直接被拒。
   怎么避免：根目录 755 + root 所有，可写目录放子目录。

2. **被动模式不固定端口**
   现象：防火墙要全开，等于没防。
   怎么避免：`pasv_min_port/pasv_max_port` 固定一段。

3. **忘了 SELinux**
   现象：CentOS 上一切配置都对，就是列不出文件。
   怎么避免：先 `getenforce`，再看 `ausearch -m avc -ts recent`。

4. **SFTP 用户还能开 shell**
   现象：给了 SFTP 账号等于给了登录权限。
   怎么避免：`ForceCommand internal-sftp` + `-s nologin`。

5. **拿 FTP 传敏感数据**
   现象：账号密码明文过网。
   怎么避免：能 SFTP 就别开 FTP；必须 FTP 就上 FTPS。

## 七、本章要点与练习

**要点**

- FTP 有控制连接与数据连接，被动模式必须固定端口段；
- chroot 根目录要 root 所有且不可写，可写目录放子目录；
- SFTP 是 SSH 子系统，不装任何服务就能用；
- `Match Group` + `ChrootDirectory` + `ForceCommand internal-sftp` 是"只给传输不给 shell"的标准组合；
- CentOS 系要额外处理 SELinux，否则配置对也不通。

**练习**

1. 建用户 `mizuno`，配 chroot 的 vsftpd，用 lftp 上传一个文件。
2. 把家目录改成 777，观察报错并改回来。
3. 用 `pasv_min_port/max_port` 固定端口段，再配防火墙只开这一段。
4. 建 `sftponly` 组，让 `kino` 只能 SFTP，验证 `ssh kino@host id` 被拒。
5. 给 vsftpd 加 1MB/s 限速，用 lftp 传 10MB 文件计时验证。
