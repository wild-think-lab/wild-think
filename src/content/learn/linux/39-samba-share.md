---
title: 第 39 章 · Samba 文件共享：让 Windows 也能挂你的目录（手把手）
module: 进阶篇
summary: 先弄懂 SMB/CIFS 是谁在说话、445 端口走什么，再一步一步装 Samba、建共享账号、写 smb.conf、打 SELinux 标签、放行防火墙，最后用 smbclient 和 mount.cifs 双向验证；把"能读不能写""Windows 连不上""密码明明对却拒绝"这几类坑逐个拆开。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：Samba 是系统包，装完就是两个后台服务（`smb`、`nmb`），没有任何容器依赖。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y samba samba-client cifs-utils` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y samba samba-client cifs-utils` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y samba smbclient cifs-utils` | 推荐 |
| 源码编译 | 不推荐 | Samba 依赖多、SELinux 策略不认，纯自找麻烦 |

装完先确认包在不在、服务叫什么名字：

```bash
rpm -q samba 2>/dev/null || dpkg -l | grep -E '^ii\s+samba\s'
systemctl list-unit-files | grep -E '^smb\.service|^smbd\.service'
# 预期：RHEL 系包名 samba、unit 叫 smb.service（smbd 是二进制名）；
#       Debian 系装的是 samba 包，unit 也叫 smbd.service
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 主配置 | `/etc/samba/smb.conf` | 同左 | 同左 |
| 服务名 | `smb` + `nmb` | `smb`（`nmb` 可选） | `smbd` + `nmbd` |
| 加共享密码 | `smbpasswd -a 用户` | `smbpasswd -a 用户` | `smbpasswd -a 用户`（或 `pdbedit -a`） |
| 防火墙 | `firewall-cmd --add-service=samba` | 同左 | `ufw allow samba` 或放 445/tcp |
| 强制访问控制 | SELinux（targeted） | SELinux | AppArmor（`smbd` 的 profile） |
| 协议下限 | 默认允许 SMB1 | 默认禁用 SMB1 | 默认禁用 SMB1 |

> **EOL 坑**：CentOS 7 的 Samba 是 4.10，`smb.conf` 里还留着 `[global]` 的 `server min protocol` 默认较低，老 Windows 7 能连但勒索软件也能连；Rocky 9 / Ubuntu 22.04 起默认 `server min protocol = SMB2_10`，老设备连不上要显式降级——**先问清对面是什么系统，再决定降不降**，不要一上来就放开 SMB1。另外 CentOS 7 的 `smb.service` 依赖 `network.target` 而非 `network-online.target`，多网卡开机可能抢跑失败，重启一次服务即可。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`，本章机器名假设为 `watcher-srv` |
| 一个系统用户 | 本章用 `mizuno`（化名，美少女战士里的水野亚美） |
| 一个共享目录 | `/srv/share/watcher` |
| 客户端 | 本机 `smbclient`；有 Windows 机器更好，没有就用 `mount.cifs` |

```bash
hostname; id mizuno 2>/dev/null || echo "用户 mizuno 还不存在"
sudo ss -lntp | grep -E ':445|:139' || echo "445/139 还没人监听（正常，装完才起）"
# 预期：打印主机名；用户不存在时给出提示；端口为空说明没有旧 Samba 在跑
```

## 一、先弄懂：SMB 到底是谁在跟谁说话

### 一句话定位

```text
Samba = 在 Linux 上实现 SMB/CIFS 协议的服务端
SMB   = Windows 原生的"文件和打印共享"协议，现在 Linux/macOS 也原生支持
CIFS  = SMB 的旧名字（Common Internet File System），Linux 挂载时仍常用这个词
```

所以本章不是"给 Linux 装个网盘"，而是**让你的 Linux 目录被 Windows 资源管理器直接打开**。

### 端口与进程

| 端口 | 协议 | 干什么 | 能不能关 |
| --- | --- | --- | --- |
| 445/tcp | SMB over TCP | 真正的文件传输，现代 Windows 只走这个 | 不能 |
| 139/tcp | NetBIOS over TCP | 老式"网上邻居"浏览 | 现代环境可关 |
| 137-138/udp | NetBIOS 名称/数据报 | 靠主机名找机器（`nmb` 服务） | 用 IP 访问时可关 |

结论：**只开 445 就能用 IP 访问**；要"网上邻居里能看到机器名"才需要 `nmb` 与 137-139。

### 两层权限，缺一不可

```text
第一层：Samba 自己 —— 共享定义里 valid users / write list / read only
第二层：Linux 文件系统 —— 目录属主、属组、rwx
再叠一层：SELinux 标签（RHEL 系）或 AppArmor（Debian 系）
```

新手 90% 的"能读不能写"卡在第二层或第三层：`smb.conf` 写了 `writable = yes`，但目录是 `root:root 755`，或者 SELinux 标签是 `default_t` 而不是 `samba_share_t`。

### 账号是"两套密码"

| 账号 | 存在哪 | 干什么 |
| --- | --- | --- |
| Linux 系统用户 | `/etc/passwd` | 决定文件属主，决定能不能 `su` 登录 |
| Samba 用户 | `passdb.tdb` | 决定网络登录时密码对不对 |

系统里**必须先有这个用户**，再用 `smbpasswd -a` 给它配一个 Samba 密码。两套密码可以不同，这是新手最容易搞混的点。

## 二、动手 A：把共享搭起来并用本机验证

### 第 1 步：建系统用户（不给登录 shell）

```bash
sudo useradd -M -s /sbin/nologin mizuno
sudo groupadd -f watcher
sudo usermod -aG watcher mizuno
id mizuno
# 预期：uid/gid 正常，groups 里有 watcher；shell 是 /sbin/nologin（不能 SSH 登录，只能走 Samba）
```

`-M` 不建家目录（共享目录我们单独指定），`-s /sbin/nologin` 是安全基线：这个账号只用来映射共享，不该有 shell。

### 第 2 步：配 Samba 密码

```bash
sudo smbpasswd -a mizuno
# 交互输入两遍密码，本章示例用 Watcher#2026
sudo pdbedit -L
# 预期：列出 mizuno:1001:（uid 随系统），说明 Samba 账号库已有这条记录
```

如果报 `Failed to add entry for user mizuno`，就是系统用户没建成或 uid 冲突，回第 1 步。

### 第 3 步：建共享目录并设对权限

```bash
sudo mkdir -p /srv/share/watcher
sudo chown -R mizuno:watcher /srv/share/watcher
sudo chmod 2770 /srv/share/watcher
ls -ld /srv/share/watcher
# 预期：drwxrws---  mizuno watcher —— 2 是 setgid，目录里新建文件自动归 watcher 组
```

为什么是 `2770` 而不是 `777`：`777` 让任何本地用户都能改共享内容，Samba 再严也白搭。`2770` 保证"只有 mizuno 和 watcher 组能进"。

### 第 4 步：写共享定义（先备份原文件）

```bash
sudo cp -a /etc/samba/smb.conf /etc/samba/smb.conf.bak.$(date +%F)
sudo tee -a /etc/samba/smb.conf >/dev/null <<'EOF'

[watcher]
   comment = Watcher 共享目录
   path = /srv/share/watcher
   browseable = yes
   read only = no
   valid users = @watcher
   force group = watcher
   create mask = 0660
   directory mask = 2770
EOF
sudo testparm -s 2>&1 | tail -15
# 预期：打印解析后的配置，最后一行 "Loaded services file OK."，
#       并且能看到 [watcher] 段与 path、valid users；有任何语法错会直接报行号
```

`testparm` 是 Samba 的自检器：**改完必跑**，它不通过就别重启服务，否则服务起不来还看不出原因。

### 第 5 步：放行防火墙 + 打 SELinux 标签

```bash
# 防火墙（RHEL 系）
sudo firewall-cmd --permanent --add-service=samba && sudo firewall-cmd --reload
sudo firewall-cmd --list-services
# 预期：列表里出现 samba（等价于放行 445/tcp、139/tcp、137-138/udp）

# SELinux（RHEL 系；Debian/Ubuntu 没有这条，跳过）
getenforce
sudo semanage fcontext -a -t samba_share_t "/srv/share/watcher(/.*)?"
sudo restorecon -Rv /srv/share/watcher
ls -Zd /srv/share/watcher
# 预期：getenforce 输出 Enforcing；ls -Zd 显示 ...:samba_share_t:...（不再是 default_t）
```

> Debian/Ubuntu 侧对应的是 AppArmor：`sudo aa-status | grep smbd`，若 profile 为 enforce 且拒绝访问，用 `sudo aa-complain /usr/sbin/smbd` 临时放宽验证，确认无误后再决定是否加本地规则。

### 第 6 步：启动服务并看它真的在听

```bash
sudo systemctl enable --now smb
sudo systemctl enable --now nmb 2>/dev/null || true   # Debian 上是 nmbd
systemctl is-active smb 2>/dev/null || systemctl is-active smbd
sudo ss -lntp | grep -E ':445|:139'
# 预期：active；445 由 smbd 监听，139 也在（若开了 nmb）
```

`enable --now` 一次搞定"开机自启 + 立刻启动"。若 `is-active` 是 `failed`，立刻 `journalctl -u smb -n 30 --no-pager`，绝大多数是 `testparm` 没跑出来的配置错或端口被占。

### 第 7 步：本机用 smbclient 走一遍真实协议

```bash
smbclient -L //127.0.0.1 -U mizuno%'Watcher#2026'
# 预期：列出 Sharename 列表，其中有 watcher，类型 Disk

echo "hello from mizuno" > /tmp/probe.txt
smbclient //127.0.0.1/watcher -U mizuno%'Watcher#2026' -c 'put /tmp/probe.txt probe.txt; ls'
# 预期：put 成功提示，ls 里能看到 probe.txt 与其大小
```

注意 `-U 用户%密码` 用 `%` 分隔，密码含 `#` 这类字符要整体用单引号包住，否则被 shell 吃掉。

### 第 8 步：当成网络盘挂到本地目录

```bash
sudo mkdir -p /mnt/watcher
sudo mount -t cifs //127.0.0.1/watcher /mnt/watcher \
  -o username=mizuno,password='Watcher#2026',vers=3.0,uid=$(id -u mizuno),gid=$(id -g watcher)
mount | grep watcher
echo "written via cifs" | sudo tee /mnt/watcher/from-cifs.txt
ls -l /mnt/watcher
# 预期：mount 输出含 //127.0.0.1/watcher on /mnt/watcher type cifs；
#       文件写入成功且属主是 mizuno（因为挂了 uid/gid 选项）
```

`vers=3.0` 是兼容性最好的现代版本；连老设备才降到 `vers=2.1` 或 `1.0`（有风险，慎用）。

## 三、动手 B：写进 fstab，并做一次故障复现

### 第 9 步：凭据文件 + fstab（重启不掉盘）

```bash
sudo tee /etc/samba/watcher.cred >/dev/null <<'EOF'
username=mizuno
password=Watcher#2026
EOF
sudo chmod 600 /etc/samba/watcher.cred
echo '//127.0.0.1/watcher /mnt/watcher cifs credentials=/etc/samba/watcher.cred,vers=3.0,uid=1001,gid=1001,_netdev 0 0' | sudo tee -a /etc/fstab
sudo umount /mnt/watcher && sudo mount -a && mount | grep -c watcher
# 预期：先卸载再 mount -a 后仍能挂上，计数为 1
```

凭据文件权限必须是 `600`：`mount.cifs` 会拒绝读别人的密码文件，而 `644` 等于把密码公开。

### 第 10 步：故意制造"能读不能写"再修好

```bash
sudo chmod 755 /srv/share/watcher          # 故意去掉组写权限
smbclient //127.0.0.1/watcher -U mizuno%'Watcher#2026' -c 'put /tmp/probe.txt probe2.txt'
# 预期：报 NT_STATUS_ACCESS_DENIED（这就是新手最常见的现象）
sudo chmod 2770 /srv/share/watcher
smbclient //127.0.0.1/watcher -U mizuno%'Watcher#2026' -c 'put /tmp/probe.txt probe2.txt; ls'
# 预期：这次成功，probe2.txt 出现在列表里
```

再制造一次 SELinux 拒绝（RHEL 系）：

```bash
sudo chcon -t default_t /srv/share/watcher/probe2.txt
sudo cat /srv/share/watcher/probe2.txt >/dev/null   # 本地读没事
smbclient //127.0.0.1/watcher -U mizuno%'Watcher#2026' -c 'get probe2.txt /tmp/x.txt'
# 预期：NT_STATUS_ACCESS_DENIED，而本地 cat 正常 —— 这就是"标签不对"的典型特征
sudo restorecon -v /srv/share/watcher/probe2.txt
sudo ausearch -m avc -ts recent 2>/dev/null | tail -5
# 预期：restorecon 把标签改回 samba_share_t；ausearch 能看到刚才那条 avc denied 记录
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 配置语法 | `testparm -s` | `Loaded services file OK.` |
| 服务在跑 | `systemctl is-active smb`（Debian `smbd`） | `active` |
| 端口在听 | `ss -lntp \| grep 445` | 有 smbd 进程 |
| 共享可见 | `smbclient -L //127.0.0.1 -U mizuno%…` | 列表含 `watcher` |
| 能写 | `smbclient … -c 'put …'` | 无 ACCESS_DENIED |
| 能挂载 | `mount -t cifs …` | `mount` 输出含 watcher |
| 开机自动挂 | 重启后 `mount \| grep watcher` | 仍挂着 |
| SELinux 放行 | `ls -Zd /srv/share/watcher` | 标签为 `samba_share_t` |

## 五、五个坑（现象 → 原因 → 处置）

1. **Windows 提示"无法访问，你可能没有权限"**
   现象：Linux 本地一切正常，Windows 连不上或提示凭据错误。
   原因：Windows 会先尝试用当前登录账号做 NTLM 认证；或对面机器要求 SMB1 而服务端已禁用。
   处置：Windows 命令行 `net use \\IP\watcher /user:mizuno *` 强制指定账号；协议不匹配时在 `[global]` 显式写 `server min protocol = SMB2`（不要直接回到 SMB1）。

2. **能读能列，就是写不进去**
   现象：`ls` 正常，`put` 报 `NT_STATUS_ACCESS_DENIED`。
   原因：目录权限不是 `2770`、或 SELinux 标签是 `default_t`、或 `smb.conf` 里漏了 `read only = no`。
   处置：三处一起查——`ls -ld`、`ls -Zd`、`testparm -s | grep -A8 watcher`，再用 `ausearch -m avc -ts recent` 定位是不是 SELinux。

3. **密码明明对，却一直认证失败**
   现象：`smbpasswd -a` 设过密码，客户端仍报 `NT_STATUS_LOGON_FAILURE`。
   原因：只建了系统用户没建 Samba 用户；或改过系统密码以为 Samba 密码跟着变（不会）。
   处置：`pdbedit -L` 看有没有记录；没有就 `smbpasswd -a`；改密码用 `smbpasswd 用户`（不加 `-a`）。

4. **公网/云主机上 445 完全不通**
   现象：本机 smbclient 成功，外部机器超时。
   原因：云厂商安全组默认封 445（历史上被蠕虫打怕了）。
   处置：**优先走 VPN/内网**；确需暴露时至少加 `hosts allow = 10.0.0.0/8` 白名单，并确保 `server min protocol = SMB2_10`。

5. **挂载后 root 也删不掉文件、或属主全变 nobody**
   现象：`/mnt/watcher` 里文件属主显示 `nobody`，写入被拒。
   原因：挂载时没传 `uid/gid`（CIFS 不认 Linux uid），或服务端 `force user` 把身份改了。
   处置：挂载加 `uid=<本地用户>,gid=<本地组>,file_mode=0660,dir_mode=2770`；服务端确认没有意外的 `force user = nobody`。

## 六、本章要点与练习

要点：

- SMB 用 445 就够；`nmb` 只为"网上邻居"服务。
- 权限是三层叠加：Samba 共享定义 → Linux 文件权限 → SELinux/AppArmor 标签。
- 账号是两套：系统用户决定属主，`smbpasswd` 决定网络密码。
- 改完配置永远先 `testparm -s`，再 `systemctl restart smb`。

练习：

1. 把 `/srv/share/watcher` 再拆一个只读共享 `[watcher-pub]`（`read only = yes`），验证 mizuno 能读不能写。
2. 用 `smbstatus` 观察一次真实连接，说清输出的 PID、用户、锁分别代表什么。
3. 在 Debian/Ubuntu 上重复第 5 步，用 `aa-status` 与 `/var/log/syslog` 里的 `apparmor="DENIED"` 记录替代 SELinux 的排查路径。
4. 想清楚：为什么生产环境不该把 445 直接暴露到公网？把你的理由写成 3 条。
