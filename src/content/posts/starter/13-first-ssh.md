---
title: 第一次连远程：SSH 密钥、端口与别把自己锁在门外
description: 从生成密钥、装公钥、写 config 到关闭密码登录的完整顺序，附改端口和关密码时最容易把自己锁在门外的几种做法。
date: 2023-12-25
tags: [入门, SSH, 安全, Linux]
---

### 起因：密码改完，第二次就进不去了

云主机开出来，控制台给了 root 密码，`ssh root@203.0.113.10` 一次进去，觉得挺简单。于是照着教程把 `/etc/ssh/sshd_config` 里的 `PasswordAuthentication` 改成 `no`，`systemctl restart sshd`，退出。再连，屏幕上只有一句 `Permission denied (publickey)`——公钥还没配。

这次卡住的原因不是哪个参数写错，而是**顺序反了**：先把唯一的入口关掉，再想装新的入口。改远程访问配置的第一原则是每改一步都留一条已验证的退路，而不是一次改到位。

### 先分清四样东西

```text
客户端私钥   ~/.ssh/id_lab            本地保存，绝不外传，权限 600
客户端公钥   ~/.ssh/id_lab.pub        可以随便给出去
服务端清单   ~/.ssh/authorized_keys   允许登录的公钥，目录 700、文件 600
服务端配置   /etc/ssh/sshd_config     端口、认证方式、能否 root 登录
```

私钥权限松了（组或其他用户可读），ssh 会以 `bad permissions` 直接拒绝使用，看起来像"密钥没配对"，其实是文件权限问题。

### 生成密钥并装到服务器

```bash
ssh-keygen -t ed25519 -C "ops@laptop" -f ~/.ssh/id_lab
ssh-copy-id -i ~/.ssh/id_lab.pub -p 22 ops@203.0.113.10
```

- `-t ed25519` 是现在推荐的密钥类型，短、快、不需要选位数；老系统不支持时退回 `-t rsa -b 4096`。
- `-f` 指定文件名，避免覆盖已有的 `id_ed25519`，以后多台机器可以一机一把。
- `-C` 只是注释，出现在服务器 `authorized_keys` 行尾，方便认出"这是谁的密钥"。

客户端没有 `ssh-copy-id`（部分 Windows 环境）时手工装：把 `.pub` 的内容整行追加到服务器 `~/.ssh/authorized_keys`，再确认 `chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys`。

装完先验证，且要验证"不提密码就能出结果"：

```bash
ssh -i ~/.ssh/id_lab -p 22 ops@203.0.113.10 'id; hostname'
```

### 把长命令收进 config

每次敲一长串地址、端口、密钥路径容易出错，收进 `~/.ssh/config` 之后一个别名就够：

```text
Host lab
    HostName 203.0.113.10
    Port 22
    User ops
    IdentityFile ~/.ssh/id_lab
    ServerAliveInterval 30
    ServerAliveCountMax 3
```

之后 `ssh lab` 等价于上面那一整串。`ServerAliveInterval 30` 让客户端定期发心跳，避免 NAT 或云网关因为空闲把会话掐掉；`ServerAliveCountMax 3` 表示连续三次没有回应才断开。config 文件本身也要 `chmod 600`，否则同样会被拒。

顺带一个好用的：多台机器用同一个跳板机时，`Host *` 段里写 `User ops`、`ServerAliveInterval 30` 这类共性项，具体机器再单独覆盖，避免每台重复。

### 改端口与关密码：顺序决定会不会锁死

第一步，先把网络层放通新端口，别先动 sshd。云主机要在安全组入方向放通，本机防火墙也要放：

```bash
# RHEL / CentOS 系
sudo firewall-cmd --permanent --add-port=2222/tcp
sudo firewall-cmd --reload
# Ubuntu / Debian 系
sudo ufw allow 2222/tcp
```

第二步，改 `sshd_config` 时**仍然保留密码登录**：

```text
Port 2222
PubkeyAuthentication yes
PasswordAuthentication yes
PermitRootLogin no
```

`PermitRootLogin no` 要求日常用普通账号登录再 `sudo`，这条可以早点改，因为它不影响已装好的密钥登录。改完先做语法检查，再 `reload`：

```bash
sudo sshd -t                  # 配置有语法错误会直接报出行号
sudo systemctl reload sshd    # Debian/Ubuntu 上服务名常为 ssh
```

`reload` 不会掐断已建立的会话，`restart` 会。远程改 sshd，只要条件允许就用 `reload`，并且**保留当前这个已登录的窗口不要退**。

第三步，另开一个终端用新端口验证：

```bash
ssh -p 2222 -i ~/.ssh/id_lab ops@203.0.113.10 'echo ok'
```

看到 `ok`，再把 `PasswordAuthentication` 改成 `no`，同样 `sshd -t` + `reload` + 另开窗口验证。两次修改、两次验证，任何一步失败都还有回退余地。

### 判断表：这些动作什么时候能做

| 情形 | 该怎么做 | 不该怎么做 |
| --- | --- | --- |
| 第一次登录云主机 | 先用控制台或密码进去，立刻装公钥验证 | 上来就改 sshd 参数 |
| 想换 SSH 端口 | 安全组和防火墙先放通，再改 sshd | 先改 sshd、后放通网络 |
| 想关密码登录 | 先确认密钥能登，留着已登录会话 | 关完就退出，只留一个入口 |
| root 直登 | `PermitRootLogin no`，普通账号 + sudo | 图省事长期开 root 密码登录 |
| 多人共用一台机器 | 一人一把密钥，各自一行进清单 | 全组共用一个密钥文件 |
| 怀疑私钥泄露 | 从 `authorized_keys` 删掉对应公钥并重生成 | 只改密码，密钥继续用 |

### 锁在门外的四个常见原因

- **忘了安全组**：改完端口连不上，表现为 `Connection timed out`，看着像服务器宕机，实际是包没放行。
- **`authorized_keys` 权限太松**：组或其他用户可写时，sshd 默认拒绝使用该文件，日志里是 `Authentication refused: bad ownership or modes`。
- **家目录换了位置**：SELinux 开启时把 `.ssh` 放到 `/data` 下，标签不对就读不到；先用 `ls -Z ~/.ssh` 看上下文再决定怎么修，别急着关 SELinux。
- **大小写搞混**：`scp` 的端口参数是 `-P`，`ssh` 的是 `-p`。传文件时写成小写，会一直连默认 22 端口然后超时。

### 本章要点

- 私钥留本地、公钥给服务器，权限 600 / 700 不对时 ssh 直接拒绝
- 改远程访问的顺序是：新方式先能用，旧方式后关闭
- 换端口先放通安全组与防火墙，`sshd -t` 检查后再 `reload`
- `reload` 不断已有会话，是远程改 sshd 时唯一稳妥的重载方式
- 每改一步另开终端验证，不要拿当前唯一会话去赌
