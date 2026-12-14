---
title: 第 54 章 · 邮件服务：Postfix 发信 + Dovecot 收信（手把手）
module: 进阶篇
summary: 先讲清 SMTP、IMAP、MTA 与 MDA 的分工以及"直投还是中继"的选择，再一步一步装 Postfix 只监听本机、用 Dovecot 提供 Maildir 收信、用 telnet/openssl 手工走一遍 SMTP 会话；然后挂 TLS、加配额、做基础反垃圾，并解释为什么公网 25 端口总是不通。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：Postfix 与 Dovecot 是系统服务；本章先做"内网能收发"，不涉及公网投递资质。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y postfix dovecot telnet` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y postfix dovecot telnet` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y postfix dovecot-imapd dovecot-pop3d telnet` | 推荐 |
| 只发信 | 只装 `postfix` | 应用发通知邮件 |

```bash
postconf mail_version 2>/dev/null; dovecot --version 2>/dev/null
ss -lntp | grep -E ':25|:143|:993' || echo "25/143/993 空闲"
# 预期：打印版本；端口空闲
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| Postfix 主配置 | `/etc/postfix/main.cf` | 同左 | 同左 |
| 服务名 | `postfix` | `postfix` | `postfix` |
| Dovecot 配置 | `/etc/dovecot/dovecot.conf` + `conf.d/` | 同左 | 同左 |
| 邮件目录 | `/var/mail/用户`（mbox）或 `~/Maildir` | 同左 | 同左 |
| 系统日志 | `/var/log/maillog` | 同左 | `/var/log/mail.log` |
| SELinux | `postfix_local_write_mail_spool` | 同左 | AppArmor |
| 防火墙 | `--add-service=smtp` / `imaps` | 同左 | `ufw allow 25,993/tcp` |

> **EOL 坑**：CentOS 7 的 Postfix 是 2.10，`smtpd_tls_security_level` 等参数名与 3.x 一致，但**不支持 `smtpd_tls_protocols` 的新写法**（用 `smtpd_tls_mandatory_protocols`）。Dovecot 2.2 与 2.3 的配置语法差异更大：2.3 起 `ssl_cert`/`ssl_key` 移到 `10-ssl.conf`，照抄 2.2 教程会起不来。Ubuntu 的日志在 `/var/log/mail.log`，`/var/log/maillog` 不存在，排错时别找错文件。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`，本章机器名 `mail.watcher.lan` |
| 两个测试用户 | `mizuno`、`ami`（化名） |
| 证书（可选） | 第 37 章自建 CA 的证书 |

```bash
hostname; postconf -n 2>/dev/null | head -5
getent passwd mizuno ami | cut -d: -f1
# 预期：打印主机名；现有 postfix 非默认配置；确认测试用户是否存在
```

## 一、先弄懂：谁发、谁收、谁存

### 四个角色

| 角色 | 软件 | 端口 | 干什么 |
| --- | --- | --- | --- |
| MTA（发） | Postfix | 25（服务器间）、587（提交） | 接收/转发/投递 |
| MDA（投） | Dovecot LMTP 或 Postfix local | 无 | 把信写进用户邮箱 |
| IMAP/POP3（收） | Dovecot | 143/993、110/995 | 客户端拉信 |
| 客户端 | Thunderbird 等 | — | 读写邮件 |

### 直投还是中继

| 方式 | 做法 | 问题 |
| --- | --- | --- |
| 直投（自己当 MX） | 配好 A/MX/PTR/SPF/DKIM | 云厂商封 25、IP 信誉差、易进垃圾箱 |
| 中继（走第三方） | `relayhost = [smtp.xxx.com]:587` + 认证 | 需要账号，但有信誉保障 |

**结论**：内部通知/告警用"本机 Postfix → 中继"最省事；要做真正邮件系统再考虑直投。

### Maildir 与 mbox

| 格式 | 结构 | 优点 |
| --- | --- | --- |
| mbox | 所有信一个文件 | 简单 |
| Maildir | 每封信一个文件（cur/new/tmp） | 并发安全、易备份 |

Dovecot 推荐 Maildir，配合 IMAP 才不容易锁冲突。

## 二、动手 A：内网收发跑通

### 第 1 步：建测试用户

```bash
sudo useradd -m -s /bin/bash mizuno 2>/dev/null; sudo useradd -m -s /bin/bash ami 2>/dev/null
echo 'mizuno:Watcher#2026' | sudo chpasswd; echo 'ami:Watcher#2026' | sudo chpasswd
getent passwd mizuno ami | cut -d: -f1,6
# 预期：两个用户存在，家目录已建
```

### 第 2 步：基础 main.cf（只监听本机）

```bash
sudo cp -a /etc/postfix/main.cf /etc/postfix/main.cf.bak.$(date +%F)
sudo postconf -e "myhostname = mail.watcher.lan"
sudo postconf -e "mydomain = watcher.lan"
sudo postconf -e "myorigin = \$mydomain"
sudo postconf -e "mydestination = \$myhostname, localhost.\$mydomain, localhost, \$mydomain"
sudo postconf -e "inet_interfaces = loopback-only"
sudo postconf -e "inet_protocols = ipv4"
sudo postconf -e "home_mailbox = Maildir/"
sudo postconf -n | grep -E 'myhostname|inet_interfaces|home_mailbox'
# 预期：配置生效；home_mailbox = Maildir/ 决定投递格式
```

`inet_interfaces = loopback-only` 是安全起点：只让本机应用发信，不对外开 25。

### 第 3 步：起服务并本地发一封

```bash
sudo systemctl enable --now postfix
sudo systemctl is-active postfix
printf 'Subject: hello from watcher\n\nfirst mail\n' | sendmail -v ami 2>&1 | tail -3
sudo ls -R /home/ami/Maildir 2>/dev/null | head -8
# 预期：postfix active；sendmail 输出 status=sent；ami 的 Maildir 下 new/ 里有文件
```

### 第 4 步：配 Dovecot 提供 IMAP

```bash
sudo tee /etc/dovecot/conf.d/99-watcher.conf >/dev/null <<'EOF'
protocols = imap pop3
mail_location = maildir:~/Maildir
ssl = no
disable_plaintext_auth = no
listen = 127.0.0.1
EOF
sudo systemctl enable --now dovecot
sudo doveconf -n 2>/dev/null | grep -E 'mail_location|listen|ssl ='
sudo ss -lntp | grep -E ':143|:110'
# 预期：mail_location 为 maildir:~/Maildir；143/110 在 127.0.0.1 监听
```

> 生产必须 `ssl = yes` 并禁用明文认证；这里先本机验证链路，第 7 步再上 TLS。

### 第 5 步：手工走一遍 IMAP 会话

```bash
printf 'a1 LOGIN ami Watcher#2026\r\na2 LIST "" "*"\r\na3 SELECT INBOX\r\na4 FETCH 1 BODY[]\r\na5 LOGOUT\r\n' | timeout 8 openssl s_client -quiet -connect 127.0.0.1:143 2>/dev/null | head -20 || \
printf 'a1 LOGIN ami Watcher#2026\r\na2 SELECT INBOX\r\na5 LOGOUT\r\n' | timeout 8 nc 127.0.0.1 143 | head -20
# 预期：返回 * OK、LIST 列出 INBOX、SELECT 显示 EXISTS 1、FETCH 返回刚才那封信的内容
```

### 第 6 步：手工走一遍 SMTP 会话

```bash
(printf 'EHLO watcher\r\nMAIL FROM:<mizuno@watcher.lan>\r\nRCPT TO:<ami@watcher.lan>\r\nDATA\r\nSubject: smtp test\r\n\r\nbody via telnet\r\n.\r\nQUIT\r\n'; sleep 2) | timeout 10 nc 127.0.0.1 25 | head -12
# 预期：250/354/250 一串响应，最后 221 Bye；ami 邮箱多一封信
```

这一步能看清 SMTP 是"逐条命令 + 状态码"的协议，比看日志直观。

## 三、动手 B：TLS、配额与反垃圾

### 第 7 步：上 TLS（用第 37 章证书）

```bash
sudo ls /etc/pki/tls/lab 2>/dev/null || echo "先按第 37 章生成 server.crt/server.key"
sudo postconf -e "smtpd_tls_cert_file = /etc/pki/tls/lab/server.crt"
sudo postconf -e "smtpd_tls_key_file = /etc/pki/tls/lab/server.key"
sudo postconf -e "smtpd_tls_security_level = may"
sudo postconf -e "smtpd_tls_protocols = >=TLSv1.2"
sudo systemctl reload postfix
sudo postconf -n | grep tls | head -5
# 预期：TLS 参数写入；reload 成功
```

Dovecot 侧：

```bash
sudo sed -i -e 's/^ssl = no/ssl = yes/' -e '/^listen/a ssl_cert = </etc/pki/tls/lab/server.crt\nssl_key = </etc/pki/tls/lab/server.key' /etc/dovecot/conf.d/99-watcher.conf
sudo systemctl restart dovecot && sudo ss -lntp | grep 993
# 预期：993 端口监听；证书路径正确
```

### 第 8 步：加配额（防止单用户塞满磁盘）

```bash
sudo tee -a /etc/dovecot/conf.d/99-watcher.conf >/dev/null <<'EOF'
mail_plugins = $mail_plugins quota
plugin {
  quota = maildir:User quota
  quota_rule = *:storage=200M
}
EOF
sudo systemctl restart dovecot
sudo doveadm quota get -u ami 2>/dev/null | head -3
# 预期：输出配额表，limit 为 200M
```

### 第 9 步：基础反垃圾与限速

```bash
sudo postconf -e "smtpd_helo_required = yes"
sudo postconf -e "disable_vrfy_command = yes"
sudo postconf -e "smtpd_client_connection_rate_limit = 30"
sudo postconf -e "smtpd_recipient_limit = 50"
sudo systemctl reload postfix
sudo postconf -n | grep -E 'helo_required|vrfy|rate_limit'
# 预期：四项生效；这些是最低成本的"别被人当开放中继刷"
```

检查是否开放中继（最关键的验收）：

```bash
(printf 'EHLO x\r\nMAIL FROM:<a@b.com>\r\nRCPT TO:<victim@example.com>\r\nQUIT\r\n'; sleep 1) | timeout 8 nc 127.0.0.1 25 | grep -E '^5|Relay'
# 预期：出现 554 Relay access denied（说明没开放中继，正确）
```

### 第 10 步：看队列与日志

```bash
mailq | tail -3
sudo tail -5 /var/log/maillog 2>/dev/null || sudo tail -5 /var/log/mail.log
sudo postqueue -p | head -5
# 预期：队列为空或列出待投递；日志里有 to=<ami@…>, status=sent
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 服务在跑 | `systemctl is-active postfix dovecot` | 都 active |
| 本地能投递 | `sendmail` 后看 Maildir | new/ 有文件 |
| IMAP 可读 | 手工会话 SELECT | EXISTS ≥ 1 |
| SMTP 可发 | 手工会话 DATA | 250 Ok |
| 不开中继 | `RCPT TO` 外部域 | 554 Relay denied |
| TLS 生效 | `openssl s_client -connect :993` | 证书链正常 |
| 配额 | `doveadm quota get` | 显示限额 |
| 队列干净 | `mailq` | 无长期堆积 |

## 五、五个坑（现象 → 原因 → 处置）

1. **公网发不出去，日志 `Connection timed out ... port 25`**
   现象：发给外部域一直重试。
   原因：云厂商默认封 25 出站（防垃圾邮件）。
   处置：改用 587 提交 + `relayhost` 认证；或申请解封；不要试图绕过。

2. **被当成开放中继，IP 进了黑名单**
   现象：外部退信说"relay denied"或你的 IP 被 RBL 收录。
   原因：`mydestination`/`relay_domains` 配得太宽，或 `smtpd_recipient_restrictions` 允许任意转发。
   处置：用上面的 `RCPT TO` 测试确认；限制 `mydestination`；加 `reject_unauth_destination`。

3. **Dovecot 起不来：`Fatal: service(imap) access denied` 或证书读不到**
   现象：日志报权限/证书错误。
   原因：证书文件属主不是 root、权限不是 600；或 SELinux 不让读自定义证书路径。
   处置：`chmod 600 server.key`；`semanage fcontext -a -t cert_t "/etc/pki/tls/lab(/.*)?" && restorecon -Rv /etc/pki/tls/lab`。

4. **客户端能登录但看不到信**
   现象：IMAP 登录成功，INBOX 为空。
   原因：`mail_location` 与 Postfix 投递路径不一致（mbox vs Maildir）。
   处置：两边统一 `Maildir/`；检查 `/home/用户/Maildir/new` 是否真有文件；`doveadm mailbox list -u 用户`。

5. **邮件全进垃圾箱（收件方是 Gmail/Outlook）**
   现象：自己发出去的正常，对方收不到或进垃圾箱。
   原因：缺 SPF/DKIM/DMARC、无 PTR、IP 信誉低。
   处置：配 SPF 记录、上 OpenDKIM 签名、设 DMARC；更实际的做法是走成熟中继。

## 六、本章要点与练习

要点：

- Postfix 负责"发/转/投"，Dovecot 负责"存/收"（IMAP/POP3）。
- 内网先 `loopback-only` 起步，别一上来对公网开 25。
- Maildir 比 mbox 更适合 IMAP 与备份。
- 开放中继是头号事故，验收必须用 `RCPT TO` 外部域测出 554。

练习：

1. 用 `swaks` 或 Python `smtplib` 发一封带附件的信，在 IMAP 侧取出验证。
2. 给两个用户设不同配额，塞满一个，观察拒收行为与日志。
3. 配 Postfix 走第三方中继（587 + SASL 认证），验证 `relayhost` 生效。
4. 写一份"告警邮件通道"方案：应用 → 本机 Postfix → 中继，含失败重试与队列监控。
