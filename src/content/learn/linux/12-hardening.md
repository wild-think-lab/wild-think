---
title: 第 12 章 · 主机安全加固：从能用到敢放公网
module: 熟练篇
summary: 加固 SSH、账号、防火墙与 SELinux，清点服务、补丁与审计，避开锁门外的坑。
minutes: 50
---

## 一、先弄懂它是什么

把主机想成一间房子：加固就是换牢门锁、给门卫定规矩、清点每扇没关好的窗户、定期翻看出入登记。它不是把所有门都焊死，而是在业务还能正常进出的前提下，把无关入口封掉、把闯入的成本抬高。主机加固是按基线收紧账号、SSH、防火墙、访问控制与补丁状态，缩小攻击面。本章只做单机基线配置，不替代漏洞扫描和入侵检测体系；加固也不是一次性动作，需要定期复核。

### 攻击面与加固顺序

攻击面是一台机器上所有能被外部摸到的入口：端口、账号、服务、可登录途径。加固顺序先保命再收紧：备份配置并保留可用会话，再清点账号与提权，然后收 SSH、防火墙、SELinux，最后清点服务补丁与审计。先把自己锁在门外的风险排在所有配置改动之前。

### 账号与 sudo 收紧

空密码账号和人人都是 root 都会让审计失去意义；先把能登录、能提权的人查清楚。sudo 是普通用户临时以管理员身份执行命令的机制，规则写在 sudoers 里。wheel 组是约定俗成的管理员用户组，加入该组才允许使用 sudo。改动一律走 visudo，保存时做语法检查；用普通编辑器改坏后所有 sudo 命令立刻失败。

### SSH 加固要点

密钥登录是用密钥对即私钥公钥代替密码登录 SSH，私钥留在本机，公钥放服务器。SSH 是公网最常被扫到的入口：禁 root、密钥优先、限尝试次数、限用户与端口。验证顺序固定：先在新会话确认密钥能进，再关密码登录；换了端口，防火墙也要同步放行新端口。改完配置先 sshd -t 校验，通过后才 reload，另开新会话验证登录。

### 防火墙默认拒绝

默认拒绝 drop 是防火墙策略先丢掉所有未明确放行的流量，再逐条开放必要服务。先收紧默认策略再逐条开口子，比默认全开再关端口安全得多；管理端口必须最先放行。顺序不能反：先 drop 再加规则会立刻断掉当前 SSH。

### SELinux 三态与精确放行

SELinux 三态：Enforcing 强制拦截、Permissive 只记录不拦截、Disabled 完全关闭。AVC 拒绝是 SELinux 拦截动作在审计日志里留下的记录，形如 avc denied。服务被 SELinux 拦住时，图省事 setenforce 0 等于把这层防护拆掉；先看三态和审计记录，再用 semanage 或 setsebool 精确放行。排障阶段可临时切 Permissive 观察，确认服务行为后再回到 Enforcing，不要长期停在关闭状态。

### 服务清点、补丁与审计

装完系统默认开着的每个服务都是潜在入口；补丁和登录记录是事后发现问题的依据。审计 auditd 记录登录、权限变更等关键事件，规则用 auditctl 查看。补丁是修复已知漏洞的软件更新，内核补丁通常需要重启才能生效。安全更新优先装，内核更新安排窗口并保留旧内核以便回滚；先评估影响再批量上，不无脑全量升级。

### 加固的复核与边界

加固不是一次性动作，需要定期复核：账号是否新增、监听端口是否变化、补丁是否积累、审计规则是否覆盖关键路径。本章是单机实操清单，漏洞扫描、入侵检测、集中日志另有体系；基线框架在安全基线章节展开，这里落到具体命令与顺序。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 攻击面 | 外部能摸到的端口、账号、服务、登录途径 |
| 密钥登录 | 密钥对代替密码，私钥本机公钥放服务器 |
| sudo | 普通用户临时提权，规则写 sudoers |
| wheel 组 | 约定管理员组，加入才允许 sudo |
| 默认拒绝 drop | 先丢所有未放行流量，再逐条开放 |
| SELinux 三态 | Enforcing、Permissive、Disabled |
| AVC 拒绝 | SELinux 拦截在审计日志的记录 |
| auditd | 记录登录、权限变更关键事件的守护进程 |
| 补丁 | 修复已知漏洞的软件更新，内核补丁需重启 |

合格加固与把自己锁门外的差别在备份退路、账号收紧、SSH 验证顺序、防火墙先后、SELinux 精确放行：

- 合格：备份配置保留会话，空密码账号清零，sudo 走 visudo 限 wheel，密钥验证后再关密码，防火墙先放行管理端口再 drop，SELinux 按 avc 精确放行，清点服务补丁审计。
- 不合格：改 SSH 前没测密钥，防火墙先 drop 没放行端口，手改 sudoers 不校验，setenforce 0 代替排障，禁 root 却只有 root 有密钥。

**底线：加固前备份并保留可用会话；账号空密码清零、sudo 走 visudo 限组；SSH 先验证密钥再关密码禁 root；防火墙先放行管理端口再默认拒绝；SELinux 查 avc 精确放行不整体关闭；清点监听服务与自启项，补丁留回滚窗口；审计覆盖登录与提权关键动作，定期复核。**

## 二、动手：按先保命再收紧的顺序加固

1. 加固前备份并保留可用会话：

```bash
sudo cp /etc/ssh/sshd_config /etc/ssh/sshd_config.bak
sudo cp -a /etc/sudoers.d /etc/sudoers.d.bak 2>/dev/null || true
# 预期：配置多一份备份；当前已登录会话先不要关闭
```

2. 清点账号，收紧 sudo 范围：

```bash
sudo awk -F: '($2==""){print $1}' /etc/shadow
sudo visudo
# 预期：空密码账号立即设密码或禁用；sudo 只保留受限制提权规则
```

3. 加固 SSH：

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
sudo systemctl reload sshd
# 预期：sshd -t 无输出语法通过；另开新会话用密钥验证登录，不退出当前会话
```

4. 防火墙默认拒绝，只放行必要服务：

```bash
sudo firewall-cmd --permanent --add-service=ssh
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --permanent --add-service=https
sudo firewall-cmd --set-default-zone=drop
sudo firewall-cmd --reload
sudo firewall-cmd --list-all
# 预期：list-all 只列出 ssh、http、https，默认区域为 drop
```

5. 查看 SELinux 状态并精确放行：

```bash
getenforce
sestatus
sudo ausearch -m avc -ts recent
# 预期：读出三态与策略；按 avc 记录用 semanage 或 setsebool 精确放行
```

6. 清点服务、打补丁、查审计：

```bash
ss -lntp
systemctl list-unit-files --state=enabled
last -n 20
lastb -n 20
sudo auditctl -l
# 预期：监听端口与进程、自启清单、成功失败登录、审计规则逐项可见
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| sshd -t 报配置行号错误 | sshd_config 语法或选项写错 | 按报错行号改，改完再跑 sshd -t，通过后才 reload |
| 改完 SSH 新会话登录不进来 | 密钥没装好，或新端口没在防火墙放行 | 保留旧会话，核对 authorized_keys 与防火墙端口规则 |
| sudo 突然全部不可用 | sudoers 被手改且语法错误 | 必须用 visudo 编辑，控制台或单用户模式恢复备份 |
| 服务访问被拒审计有 avc denied | SELinux 拦截了服务访问 | ausearch 看 avc 记录，做上下文或布尔值精确放行 |
| 防火墙一改当前 SSH 就断开 | 先设 drop 却没先放行管理端口 | 控制台或本地登录回退，先放行端口再收紧 |
| shadow 里查到空密码账号 | 账号未设密码可被直接登录 | 立即 passwd 设密码，或 usermod -L 锁定 |
| 端口清单出现不认识的监听服务 | 服务最小化没做，默认服务残留 | ss -lntp 对照 enabled 清单，停用禁用多余服务 |
| 登录记录有大量失败尝试 | 正在被暴力扫描 | 核对 MaxAuthTries 与 fail2ban 规则，确认来源网段 |

## 四、五个坑

1. **改 SSH 之前没先测密钥**
   现象：新会话直接进不来，只能靠控制台救回。
   原因：先关密码登录再去配密钥，唯一进门方式被拆掉。
   怎么避免：密钥登录成功验证过，再设 PasswordAuthentication no。

2. **防火墙先切 drop、没先放行管理端口**
   现象：默认拒绝生效瞬间 SSH 被丢掉，当前会话断开，远程无法操作。
   原因：默认拒绝先于放行规则生效。
   怎么避免：永远先 add-service ssh 或自定义端口，再设默认拒绝。

3. **直接手改 sudoers，语法错了没人校验**
   现象：所有 sudo 命令立刻失败，普通账号无法提权。
   原因：用普通编辑器改坏，未走 visudo 语法检查。
   怎么避免：改动一律走 visudo，并先备份原文件。

4. **用 setenforce 0 代替排障**
   现象：防护层同时消失，后续越权访问也没有拦截记录。
   原因：服务被拦就整体切 Permissive 或关闭。
   怎么避免：先按 avc 记录定位拦截点，semanage 或 setsebool 精确放行，再回到 Enforcing。

5. **禁了 root 登录，却只有 root 手里有密钥**
   现象：被锁在门外，没有任何能进系统的身份。
   原因：PermitRootLogin no 后 root 不能登录，普通账号密钥未配好。
   怎么避免：先建非 root 账号加入 wheel 组并验证密钥登录，最后再关 root。

## 五、检查清单

```
[ ] 加固前备份 sshd_config 与 sudoers 文件，并保留一个未退出会话
[ ] 能列出空密码账号并处理掉，sudo 规则只授权 wheel 组，改动走 visudo
[ ] SSH 已禁 root、关密码登录、启用密钥登录，MaxAuthTries 已收紧
[ ] 改完配置先用 sshd -t 校验，通过后才 reload，新会话验证登录
[ ] 防火墙默认拒绝，只放行 ssh、http、https 等必要服务，管理端口最先放行
[ ] 知道 SELinux 三态含义，getenforce 与 sestatus 能读出当前模式
[ ] 遇到 avc 拒绝先查审计记录，精确放行而不是整体 setenforce 0
[ ] 用 ss -lntp 和 enabled 清单清点服务，多余监听已停用禁用
[ ] 安全更新有计划安装，内核更新预留重启窗口并保留旧内核回滚
[ ] 会查 last、lastb 与 auditctl -l，关键登录提权动作在审计范围内
```
