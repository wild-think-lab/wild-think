---
title: 第 12 章 · 主机安全加固：从能用到敢放公网
module: 熟练篇
summary: 加固 SSH、账号、防火墙与 SELinux，清点服务、补丁与审计，避开锁门外的坑。
minutes: 50
---

## 一、先弄懂它是什么

把主机想成一间房子：加固就是换牢门锁、给门卫定规矩、清点每扇没关好的窗户、定期翻看出入登记。它不是把所有门都焊死，而是在业务还能正常进出的前提下，把无关入口封掉、把闯入的成本抬高。

一句话定义：主机加固是按基线收紧账号、SSH、防火墙、访问控制与补丁状态，缩小攻击面。边界：本章只做单机基线配置，不替代漏洞扫描和入侵检测体系；加固也不是一次性动作，需要定期复核。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 攻击面 | 一台机器上所有能被外部摸到的入口：端口、账号、服务、可登录途径 |
| 密钥登录 | 用密钥对（私钥/公钥）代替密码登录 SSH，私钥留在本机，公钥放服务器 |
| sudo | 普通用户临时以管理员身份执行命令的机制，规则写在 sudoers 里 |
| wheel 组 | 约定俗成的管理员用户组，加入该组才允许使用 sudo |
| 默认拒绝（drop） | 防火墙策略先丢掉所有未明确放行的流量，再逐条开放必要服务 |
| SELinux 三态 | Enforcing 强制拦截、Permissive 只记录不拦截、Disabled 完全关闭 |
| AVC 拒绝 | SELinux 拦截动作在审计日志里留下的记录，形如 avc denied |
| 审计（auditd） | 记录登录、权限变更等关键事件的守护进程，规则用 `auditctl` 查看 |
| 补丁 | 修复已知漏洞的软件更新；内核补丁通常需要重启才能生效 |

## 二、动手：按先保命再收紧的顺序加固

**Step 1｜加固前先备份，并保留一个可用会话**

为什么：所有配置改动都可能把远程连接断掉；手里必须留一条没退出的会话当退路，再开始改。

```bash
sudo cp /etc/ssh/sshd_config /etc/ssh/sshd_config.bak
# 预期：配置文件多一份备份，出问题可直接拷回；当前已登录的会话先不要关闭
sudo cp -a /etc/sudoers.d /etc/sudoers.d.bak 2>/dev/null || true
```

**Step 2｜清点账号，收紧 sudo 范围**

为什么：空密码账号和"人人都是 root"都会让审计失去意义；先把能登录、能提权的人查清楚。

```bash
sudo awk -F: '($2==""){print $1}' /etc/shadow
# 预期：输出空密码账号名；没有输出才正常，命中的账号要立刻设密码或禁用
sudo visudo
# 预期：打开 sudoers 编辑器；只保留 %wheel ALL=(ALL) ALL 这类受限制的提权规则
```

**Step 3｜加固 SSH：密钥优先、禁 root、限尝试次数**

为什么：SSH 是公网最常被扫到的入口，先确认密钥能登录，再关密码登录。

```conf
# /etc/ssh/sshd_config
PermitRootLogin no
PasswordAuthentication no
PubkeyAuthentication yes
MaxAuthTries 3
ClientAliveInterval 300
Port 2222
AllowUsers deploy
```

```bash
sudo sshd -t
# 预期：无任何输出表示语法通过；有报错先按行号修，不要 reload
sudo systemctl reload sshd
# 预期：reload 后新配置生效；不要退出当前会话，另开一个新会话用密钥验证登录
```

验证顺序固定：先在新会话确认密钥能进，再关密码登录；换了端口，防火墙也要同步放行新端口。

**Step 4｜防火墙切到默认拒绝，只放行必要服务**

为什么：先收紧默认策略，再逐条开口子，比"默认全开再关端口"安全得多；管理端口必须最先放行。

```bash
sudo firewall-cmd --permanent --add-service=ssh
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --permanent --add-service=https
sudo firewall-cmd --set-default-zone=drop
sudo firewall-cmd --reload
# 预期：reload 后 list-all 只列出 ssh、http、https，默认区域为 drop
sudo firewall-cmd --list-all
```

顺序不能反：先 `drop` 再加规则会立刻断掉当前 SSH；Ubuntu 系对应 `ufw`，先 `ufw allow 2222/tcp` 再 `ufw enable`。

**Step 5｜查看 SELinux 状态，精确放行而不是整体关闭**

为什么：SELinux 拦截服务时，图省事 `setenforce 0` 等于把这层防护拆掉；先看三态和审计记录，再做精确调整。

```bash
getenforce
# 预期：Enforcing 为强制，Permissive 为只记录，Disabled 为关闭
sestatus
# 预期：列出当前模式与策略类型
sudo ausearch -m avc -ts recent
# 预期：最近的 avc denied 记录；按记录用 semanage 或 setsebool 精确放行
```

排障阶段可以临时切 Permissive 观察，确认服务行为后再回到 Enforcing；不要长期停在关闭状态。

**Step 6｜清点服务、打补丁、查审计记录**

为什么：装完系统默认开着的每个服务都是潜在入口；补丁和登录记录是事后发现问题的依据。

```bash
ss -lntp
# 预期：列出所有在监听的端口与进程，对照业务清单，多余的服务关掉
systemctl list-unit-files --state=enabled
# 预期：开机自启的服务清单，逐项确认是否必要
last -n 20
# 预期：最近成功登录记录；lastb -n 20 看失败登录尝试
sudo auditctl -l
# 预期：当前生效的审计规则；关键文件与提权动作应在监控范围内
```

补丁策略：安全更新优先装，内核更新需要重启并安排窗口，保留旧内核以便回滚；先评估影响再批量上，不要无脑全量升级。

## 三、判据表

这张表左边是真实现象，中间是最可能的原因，右边是先查的命令或检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `sshd -t` 报配置行号错误 | sshd_config 语法或选项写错 | 按报错行号改配置，改完再跑一次 `sshd -t`，通过后才 reload |
| 改完 SSH，新会话登录不进来 | 密钥没装好，或新端口没在防火墙放行 | 保留旧会话；核对 `~/.ssh/authorized_keys` 与防火墙端口规则 |
| `sudo` 突然全部不可用 | sudoers 被手改且语法错误 | 必须用 `visudo` 编辑；通过控制台或单用户模式恢复备份 |
| 服务访问被拒，审计里有 avc denied | SELinux 拦截了服务的访问 | `ausearch -m avc -ts recent`，按记录做上下文或布尔值放行 |
| 防火墙一改，当前 SSH 就断开 | 先设 drop 却没先放行管理端口 | 从控制台或本地登录回退，先放行 22 或自定义端口再收紧 |
| `/etc/shadow` 里查到空密码账号 | 账号未设密码，可被直接登录 | 立即 `passwd 账号` 设密码，或 `usermod -L` 锁定 |
| 端口清单里出现不认识的监听服务 | 服务最小化没做，默认服务残留 | `ss -lntp` 对照 enabled 清单，停用并禁用多余服务 |
| 登录记录里有大量失败尝试 | 正在被暴力扫描 | 核对 MaxAuthTries 与 fail2ban 类规则，确认来源网段 |

## 四、五个坑

1. **改 SSH 之前没先测密钥**：先关掉密码登录、再去配密钥，等于把唯一的进门方式拆掉。后果是新会话直接进不来，只能靠控制台救回。正确顺序是：密钥登录成功验证过，再 `PasswordAuthentication no`。
2. **防火墙先切 drop、没先放行管理端口**：默认拒绝生效的瞬间，未放行的 SSH 流量被丢掉，当前会话随后断开。后果是远程无法再操作，只能进云控制台或接本地终端。永远先 `add-service=ssh`（或自定义端口），再设默认拒绝。
3. **直接手改 sudoers，语法错了没人校验**：`visudo` 的价值就是保存时做语法检查；用普通编辑器改坏后，所有 sudo 命令立刻失败。后果是普通账号无法提权，连修复都做不了。改动一律走 `visudo`，并先备份原文件。
4. **用 `setenforce 0` 代替排障**：服务被 SELinux 拦住时，整体切到 Permissive 或关闭确实能临时跑起来，但防护层同时消失。后果是后续被越权访问也没有拦截记录。应先用 avc 记录定位具体拦截点，用 `semanage`、`setsebool` 精确放行，再回到 Enforcing。
5. **禁了 root 登录，却只有 root 手里有密钥**：`PermitRootLogin no` 之后 root 不能再登录，若普通运维账号还没配好密钥，就没有任何能进系统的身份。后果是被锁在门外。先建好非 root 账号、把它加入 wheel 组并验证密钥登录，最后再关 root。

## 五、检查清单

```text
[ ] 加固前备份了 sshd_config 与 sudoers 相关文件，并保留了一个未退出的会话
[ ] 能列出空密码账号并处理掉，sudo 规则只授权 wheel 组，改动走 visudo
[ ] SSH 已禁 root 登录、关闭密码登录、启用密钥登录，MaxAuthTries 已收紧
[ ] 改完配置先用 sshd -t 校验，通过后才 reload，并用新会话验证登录
[ ] 防火墙默认拒绝，只放行 ssh、http、https 等必要服务，管理端口最先放行
[ ] 知道 SELinux 三态含义，getenforce 与 sestatus 能读出当前模式
[ ] 遇到 avc 拒绝会先查审计记录，用精确放行而不是整体 setenforce 0
[ ] 用 ss -lntp 和 enabled 清单清点过服务，多余监听已停用禁用
[ ] 安全更新有计划地安装，内核更新预留重启窗口并保留旧内核回滚；会查 last、lastb 与 auditctl -l
```
