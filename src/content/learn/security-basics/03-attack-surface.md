---
title: 暴露面收敛：把不用的门都关上（手把手）
module: 入门篇
summary: 从"一台测试机开着 3306，两年没人用"讲起，先讲清暴露面 = 端口 × 可达范围 × 谁能访问，再动手盘点本机监听端口与公网可达性、关掉多余服务、清默认页与弱口令、把防火墙默认策略改成拒绝，最后做账实核对。
minutes: 160
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 需要 root**：防火墙三套（firewalld / ufw / nftables），CentOS 7 与 Rocky 9 用 firewalld，Ubuntu 用 ufw，Debian 12 常见 nftables。**改防火墙前务必确认 SSH 端口已放行，否则会把自己关在门外。**

| 系统 | 防火墙 | 查看状态 |
| --- | --- | --- |
| Rocky 9/8 | firewalld | `firewall-cmd --state` |
| CentOS 7 | firewalld | 同上 |
| Ubuntu | ufw | `ufw status` |
| Debian 12 | nftables（常见） | `nft list ruleset` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| root | 必须 |
| 可回滚的机器 | ⚠️ 云主机请先确认控制台可登 |
| 端口 | 9101（实验用） |

```bash
id -u; ss -ltn | head -5
mkdir -p ~/cn-lab/sec3 && cd ~/cn-lab/sec3
# 预期：root；当前监听端口
```

> ⚠️ **安全护栏**：本章所有防火墙操作都先"放行 SSH"，再改默认策略，并用 `timeout` 自动回滚演练。

### 装法与发行版差异（审计 / 防火墙 / 完整性校验）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 审计 | `yum install -y audit`，`systemctl enable --now auditd` | `dnf install -y audit` | `apt install -y auditd`，`systemctl enable --now auditd` | 同 Ubuntu |
| 防火墙 | firewalld：`firewall-cmd --add-port=8080/tcp --permanent` | firewalld 同上 | ufw：`ufw allow 8080/tcp` | nftables：`nft add rule inet filter input tcp dport 8080 accept` |
| 文件完整性 | `yum install -y aide` | `dnf install -y aide` | `apt install -y aide` | 同 Ubuntu |
| 加固检查 | `yum install -y openscap-scanner` | `dnf install -y openscap-scanner` | `apt install -y libopenscap8` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 的 firewalld 版本较老，`--add-rich-rule` 部分语法不支持；Ubuntu 默认没开 ufw，`ufw status` 显示 `inactive` 时要先 `ufw enable`，否则规则不生效。

## 一、先弄懂：暴露面三要素

### 三要素

| 要素 | 问题 |
| --- | --- |
| 端口 | 开了哪些 |
| 可达范围 | 0.0.0.0 还是 127.0.0.1；有无公网 IP |
| 谁能访问 | 安全组/防火墙/白名单 |

### 收敛顺序

```text
1 盘点（有哪些门）
2 判定（该不该开）
3 关闭（停服务 → 关端口 → 改绑定）
4 加固（默认拒绝 + 白名单）
5 核对（账实一致）
```

### 三条原则

| 原则 | 说明 |
| --- | --- |
| 默认拒绝 | 只放行必要 |
| 最小绑定 | 能 127.0.0.1 就不 0.0.0.0 |
| 内外分离 | 管理口不暴露公网 |

## 二、动手 A：盘清"有哪些门"

### 第 1 步：列出所有监听

```bash
echo "=== TCP 监听 ==="
ss -ltnp | head -20
echo "=== UDP 监听 ==="
ss -lunp | head -10
# 预期：能看到 Local Address 与进程名
```

| Local Address | 含义 |
| --- | --- |
| `127.0.0.1:x` | 仅本机可访问（安全） |
| `0.0.0.0:x` | 所有网卡（需防火墙） |
| `[::]:x` | IPv6 全网卡 |

### 第 2 步：区分"公网可达"与"仅内网"

```bash
IP=$(hostname -I | awk '{print $1}')
echo "本机 IP: $IP"
# 从外部视角确认（在另一台机器执行）：nc -zv <公网IP> <端口>
echo "本机自测（只能证明本机通）:"
curl -s -m 1 -o /dev/null -w "9101 未启动时应失败\n" http://$IP:9101/ || echo "9101 当前不可达（预期）"
# 预期：明确"本机自测 ≠ 公网可达"，公网需从外部验证
```

### 第 3 步：找出"应该关"的服务

| 类型 | 例子 | 处置 |
| --- | --- | --- |
| 测试遗留 | 临时起的 python -m http.server | 停掉 |
| 默认示例 | Tomcat 管理页、Nginx 默认页 | 删除/改配置 |
| 数据库直连 | 3306/6379 对 0.0.0.0 | 改内网/白名单 |
| 调试端口 | 9229、5005 | 关闭 |
| 不必要服务 | telnet、ftp | 卸载 |

```bash
cat > audit_ports.py <<'PY'
import subprocess, re

out = subprocess.run('ss -ltnp', shell=True, capture_output=True, text=True).stdout
rows = []
for line in out.splitlines()[1:]:
    parts = line.split()
    if len(parts) < 4: continue
    local = parts[3]
    proc = parts[-1] if 'users:' in parts[-1] else '-'
    host, _, port = local.rpartition(':')
    public = host in ('0.0.0.0', '*', '[::]', '::')
    rows.append((int(port), host, public, proc))

RISK = {3306: '数据库', 6379: '缓存', 9200: 'ES', 27017: 'Mongo', 2375: 'Docker API', 22: 'SSH'}
print(f"{'端口':<6}{'绑定':<12}{'公网':<6}{'风险'}")
for port, host, public, proc in sorted(rows):
    risk = RISK.get(port, '')
    flag = '⚠️' if public and risk else ''
    print(f'{port:<6}{host:<12}{"是" if public else "否":<6}{risk} {flag}')
PY
python3 audit_ports.py
# 预期：公网绑定的数据库/缓存端口会被标记
```

## 三、动手 B：关掉多余的门

### 第 1 步：先关服务，再关端口

```bash
# 示例：起一个不该对外暴露的 HTTP 服务，再改成仅本机
cat > toy.py <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header('Content-Length','2'); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
HTTPServer(('0.0.0.0', 9101), H).serve_forever()
PY
python3 toy.py & sleep 1
ss -ltn | grep 9101
# 预期：0.0.0.0:9101
```

```bash
pkill -f toy.py; sleep 0.3
sed -i "s/'0.0.0.0'/'127.0.0.1'/" toy.py
python3 toy.py & sleep 1
ss -ltn | grep 9101
# 预期：127.0.0.1:9101（外部不可达）
```

| 手法 | 效果 |
| --- | --- |
| 改绑定地址 | 最彻底（端口不开） |
| 停服务 | 简单直接 |
| 防火墙拦 | 兜底 |

### 第 2 步：关闭不用的系统服务

```bash
# 先看（不要直接 disable 你不认识的服务）
systemctl list-unit-files --state=enabled 2>/dev/null | head -15 || echo "无 systemd"
# 常见可关：telnet.socket、vsftpd、rpcbind（无用即关）
for s in telnet.socket vsftpd rpcbind; do
  systemctl is-enabled $s 2>/dev/null && echo "  ↑ $s 已启用，评估后 systemctl disable --now $s"
done
# 预期：列出已启用服务，并提示可关项
```

### 第 3 步：清默认页与默认口令

| 项 | 检查 |
| --- | --- |
| Nginx/Apache 默认页 | 首页是否还是 "Welcome to nginx" |
| Tomcat manager | 是否可访问、是否默认口令 |
| Redis 无密码 | `redis-cli ping` 是否直接 PONG |
| 数据库空口令 | 是否可用空密码连 |

```bash
# 自查（只在本机做，不要对他人系统执行）
echo "=== 默认页检查 ==="
ls /usr/share/nginx/html/index.html /var/www/html/index.html 2>/dev/null || echo "无常见默认页路径"
echo "=== 弱口令自查清单 ==="
cat > weak_check.md <<'MD'
- [ ] 数据库 root 是否可用空口令/弱口令登录（仅本机自查）
- [ ] Redis 是否 requirepass
- [ ] 管理后台是否默认 admin/admin
- [ ] 示例应用是否还在运行
- [ ] 是否残留 .git / .svn 目录可下载
MD
cat weak_check.md
# 预期：五项自查清单
```

## 四、动手 C：默认拒绝 + 账实核对

### 第 1 步：安全地改防火墙（先放行 SSH）

```bash
SSH_PORT=$(ss -ltnp 2>/dev/null | awk '/sshd/ {print $4}' | head -1 | awk -F: '{print $NF}')
SSH_PORT=${SSH_PORT:-22}
echo "检测到 SSH 端口: $SSH_PORT"

if command -v firewall-cmd >/dev/null && firewall-cmd --state 2>/dev/null | grep -q running; then
  firewall-cmd --permanent --add-port=${SSH_PORT}/tcp >/dev/null
  firewall-cmd --reload >/dev/null
  echo "firewalld: 已确保 ${SSH_PORT}/tcp 放行"
  firewall-cmd --list-all | head -8
elif command -v ufw >/dev/null; then
  ufw allow ${SSH_PORT}/tcp >/dev/null 2>&1
  ufw status | head -6
else
  echo "nftables/iptables 环境，先确认规则再改（见下）"
  nft list ruleset 2>/dev/null | head -10 || iptables -S 2>/dev/null | head -10
fi
# 预期：SSH 端口处于放行状态（务必确认后再继续）
```

> 云主机还有一层**安全组**，主机防火墙放行不等于公网可达；两层都要看。

### 第 2 步：加一条"临时放行 + 自动回滚"的演练

```bash
cat > safe_window.sh <<'SH'
#!/usr/bin/env bash
# 演示：临时放行 9101，60 秒后自动撤销
PORT=9101
if command -v firewall-cmd >/dev/null && firewall-cmd --state 2>/dev/null | grep -q running; then
  firewall-cmd --add-port=${PORT}/tcp >/dev/null && echo "已临时放行 ${PORT}"
  ( sleep 60; firewall-cmd --remove-port=${PORT}/tcp >/dev/null 2>&1; echo "已自动撤销 ${PORT}" ) &
elif command -v ufw >/dev/null; then
  ufw allow ${PORT}/tcp >/dev/null && echo "已临时放行 ${PORT}"
  ( sleep 60; ufw delete allow ${PORT}/tcp >/dev/null 2>&1; echo "已自动撤销 ${PORT}" ) &
else
  echo "无 firewalld/ufw，跳过"
fi
SH
chmod +x safe_window.sh
./safe_window.sh
# 预期：放行并提示 60 秒后撤销（等它撤销）
```

### 第 3 步：账实核对

```bash
cat > reconcile.py <<'PY'
import json, subprocess

# 1 实际：本机监听
out = subprocess.run('ss -ltn', shell=True, capture_output=True, text=True).stdout
actual = set()
for line in out.splitlines()[1:]:
    p = line.split()
    if len(p) >= 4:
        actual.add(int(p[3].rpartition(':')[2]))

# 2 账面：资产清单里的端口（示例）
declared = {22, 80, 443}

print('实际监听:', sorted(actual))
print('账面登记:', sorted(declared))
unknown = sorted(actual - declared)
missing = sorted(declared - actual)
print('未登记端口（需解释或关闭）:', unknown)
print('登记但未监听（需更新台账）:', missing)
PY
python3 reconcile.py
# 预期：列出差异，逐条解释
```

### 第 4 步：收敛后的自检表

| 检查 | 通过标准 |
| --- | --- |
| 公网暴露端口 | 仅 80/443（或按需） |
| 数据库/缓存 | 不绑 0.0.0.0 |
| 管理口 | 仅内网/VPN |
| 默认页/示例 | 已删除 |
| 默认口令 | 已改 |
| 台账 | 与实际一致 |
| 安全组 | 与主机防火墙一致 |

```bash
pkill -f toy.py 2>/dev/null; echo "实验进程已清理"
# 预期：清理完成
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 外部能连数据库 | 绑定 0.0.0.0 + 无防火墙 | `ss -ltnp` |
| 台账对不上 | 无核对机制 | 差异脚本 |
| 改了防火墙连不上 | 先改策略后放 SSH | 云控制台 VNC |
| 默认页被利用 | 未删示例 | 首页内容 |
| 内网横向 | 管理口暴露 | 端口 + 网段 |

## 六、五个坑

1. **先改默认拒绝再放 SSH**
   现象：把自己关在门外。
   怎么避免：先放行再改策略。

2. **只看主机防火墙**
   现象：云安全组还开着。
   怎么避免：两层都查。

3. **用 127.0.0.1 以为安全**
   现象：本机被 SSRF 打穿。
   怎么避免：加上认证与最小权限。

4. **台账一年不更新**
   现象：账实不符。
   怎么避免：月度核对。

5. **删默认页不删示例应用**
   现象：示例漏洞被利用。
   怎么避免：卸载不用的组件。

## 七、本章要点与练习

**要点**

- 暴露面 = 端口 × 可达范围 × 谁能访问；
- 收敛顺序：盘点 → 判定 → 关闭 → 加固 → 核对；
- 能绑 127.0.0.1 就不要 0.0.0.0；
- 改防火墙先放行 SSH，最好带自动回滚；
- 账实核对必须常态化。

**练习**

1. 用 `audit_ports.py` 列出你机器上所有公网绑定端口。
2. 把一个 0.0.0.0 的服务改成 127.0.0.1 并验证外部不可达。
3. 用 `safe_window.sh` 做一次"临时放行 + 自动撤销"演练。
4. 用 `reconcile.py` 找出你环境的未登记端口。
5. 写出你环境下"管理口不暴露公网"的三条做法。
