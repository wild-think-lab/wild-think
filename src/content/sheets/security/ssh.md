---
title: SSH 安全与运维速查
summary: 密钥生成安装、sshd 加固、跳板与端口转发、config 别名、批量免交互与审计，附连不上排查与权限五个坑。
group: 安全
order: 8
tags: [SSH, 安全加固, 运维]
---

### 基础命令

```bash
ssh-keygen -t ed25519 -a 100 -C "wang@laptop-2026" -f ~/.ssh/id_ed25519
# 兼容老系统的 RSA（4096 位）
ssh-keygen -t rsa -b 4096 -o -a 100 -f ~/.ssh/id_rsa
```

`-a 100` 是 KDF 轮数，能显著提高离线暴力破解成本；不要用默认的 RSA 2048。优先选 ed25519，密钥短、性能好，只有老系统不支持时再退到 RSA 4096。

```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub user@host
# 没装 ssh-copy-id 时手动追加
cat ~/.ssh/id_ed25519.pub | ssh user@host 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'
```

权限错了 sshd 会静默拒绝：`~/.ssh` 必须 700，`authorized_keys` 必须 600，家目录不能被 group 或 world 写。这些权限比密钥本身更常见地导致登录失败。

### 常用组合

```bash
# ① 连不上：从 TCP 到认证到会话逐层定位
ssh -vvv user@host                    # 看卡在哪一步
nc -vz host 22                        # 端口通不通
ls -ld ~ ~/.ssh ~/.ssh/authorized_keys
journalctl -u sshd -n 50

# ② 跳板机访问内网主机
ssh -J bastion deploy@10.0.0.21
# 本地转发：把远端数据库拉到本地
ssh -L 13306:127.0.0.1:3306 deploy@db-host

# ③ 批量免交互巡检
for h in web1 web2 web3; do ssh -o BatchMode=yes "$h" 'systemctl is-active nginx'; done

# ④ 传输文件：增量同步先 dry-run 看会删什么
rsync -avz --dry-run ./dist/ deploy@host:/opt/app/
rsync -avz --delete ./dist/ deploy@host:/opt/app/

# ⑤ 断线保持会话
tmux new -s work
tmux attach -t work
```

### 输出怎么读

`ssh -vvv` 按阶段输出调试：先建 TCP 连接，再协商密钥算法，然后认证，最后开会话。卡在 `Connecting to ... port 22` 是网络或防火墙；卡在 `Authenticating` 是密钥或账号问题；认证通过但会话起不来，再看服务端日志和磁盘。

`Too many authentication failures` 通常是本地加载了太多密钥，ssh 逐个尝试很快用尽服务端次数；加 `-o IdentitiesOnly=yes` 指定本次用哪把钥匙。服务端日志里 `Authentication refused: bad ownership or modes` 直接点名是权限问题，`No space left on device` 会让写 `.ssh` 失败而登录被拒。

```bash
who; last -n 20                              # 当前登录与历史登录
journalctl -u sshd | grep -c 'Failed password'   # 失败尝试计数
ss -lntp | grep sshd                         # 监听端口是否被改
```

最后一条常被忘：有人把 22 改成 2222，记录和脚本里还写着 22，自然连不上；先核对实际监听端口。

### sshd 加固基线

```ini
# /etc/ssh/sshd_config.d/99-hardening.conf
Port 22
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
MaxAuthTries 3
LoginGraceTime 20
ClientAliveInterval 300
ClientAliveCountMax 2
AllowUsers deploy ops
X11Forwarding no
AllowAgentForwarding no
PermitEmptyPasswords no
UseDNS no
```

改完先别重启 sshd：开另一个已连接的窗口验证新配置能登录，再 `systemctl reload sshd`，这是最容易把自己锁在门外的一步。`UseDNS no` 避免登录时反向解析卡几十秒；`MaxAuthTries` 限制单次连接的尝试次数，配合防爆破。

### config 与端口转发

```sshconfig
Host prod-web
    HostName 203.0.113.10
    User deploy
    Port 2222
    IdentityFile ~/.ssh/id_ed25519
    ServerAliveInterval 30
    ServerAliveCountMax 3
    StrictHostKeyChecking accept-new

Host *.corp.local
    User ops
    ProxyJump bastion
```

`ProxyJump` 替代老式 `ProxyCommand`，跳板场景一行配置搞定。`StrictHostKeyChecking accept-new` 兼顾安全与自动化：首次连接自动记录指纹，之后变更会告警。

```bash
ssh -R 8080:127.0.0.1:80 deploy@public-host   # 远端转发：本地服务暴露到远端
ssh -D 1080 -N deploy@bastion                 # 动态转发，SOCKS5 代理
```

`-N` 不执行远程命令，纯转发时必加；后台常驻配 `-f`。远端转发要确认网关允许端口绑定，`GatewayPorts` 控制是否对外暴露。

### 多账号与会话审计

```bash
ssh-agent bash -c 'ssh-add ~/.ssh/id_ed25519; ssh host "uptime"'
sftp deploy@host
scp -r ./dist deploy@host:/opt/app/
```

多台机器用不同密钥时，在 config 里按 `Host` 分别指定 `IdentityFile`，配合 `IdentitiesOnly yes` 避免一把钥匙试遍所有主机。`ssh-agent` 缓存已解锁私钥，避免每次输入口令；离开工位时可以 `ssh-add -D` 清空缓存。

合规场景要留会话记录：sshd 可配 `ForceCommand` 调用审计脚本包一层 shell；轻量做法是在用户侧用 `script -f /var/log/session/$(date +%s).log` 记录输入输出。审计日志要单独存放并限制权限，防止登录后自行抹除记录。

```ini
# sshd 里开启会话记录
ForceCommand /usr/local/bin/log-session.sh
```

日常巡检先看 `last` 的历史登录和失败计数，发现陌生来源或大量 `Failed password` 要核对是否被爆破；`AllowUsers` 白名单只放需要登录的账号，数据库、缓存等服务端口不对公网暴露。

### 五个坑

1. **改 sshd 后直接断开当前会话**：新配置写错会把自己锁在门外；保留已登录窗口，另开验证可登录后再 reload，重要机器先备份原配置。
2. **`.ssh` 与密钥权限过宽**：目录 755、文件 644 都会被 sshd 拒绝，且日志常只给模糊提示；按 700/600 核对家目录、`.ssh` 和 `authorized_keys`。
3. **脚本里没加 BatchMode**：需要密码时非交互脚本会挂在等输入，CI 表现为超时；批量场景固定 `-o BatchMode=yes`，失败直接报错退出。
4. **转发用了错的绑定地址**：本地转发默认绑回环，想被其他机器访问要加绑定地址；`-R` 对外暴露还要服务端开 `GatewayPorts`，否则只在远端回环可达。
5. **主机指纹变更误信**：中间人或重装后指纹变化，`accept-new` 只对首次放行；指纹不匹配时先核实再接受，不要习惯性清空 `known_hosts`。
