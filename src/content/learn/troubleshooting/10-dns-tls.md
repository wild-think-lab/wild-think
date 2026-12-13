---
title: DNS 与 TLS 排障：解析、证书、握手失败（手把手）
module: 进阶篇
summary: 从"偶发 3 秒超时，重试就好了"讲起，先讲清 DNS 五段解析链路与 TLS 握手六个阶段，再动手复现四类问题：解析失败/慢、证书过期、域名不匹配、握手被中间设备打断，每类给一条命令与判据。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：`dig` 在 `bind-utils`（RHEL 系）或 `dnsutils`（Debian 系）；`openssl` 各发行版自带；自签证书实验不需要外网。

| 系统 | dig | openssl |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y bind-utils` | 自带 |
| CentOS 7 | `yum install -y bind-utils` | 自带 |
| Ubuntu | `apt install -y dnsutils` | 自带 |
| Debian 12 | `apt install -y dnsutils` | 自带 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux | 实验 |
| Python 3.9+ | 起 HTTPS 服务 |
| 端口 | 8901 |

```bash
dig -v 2>/dev/null | head -1 || echo "无 dig"; openssl version
mkdir -p ~/cn-lab/ts10 && cd ~/cn-lab/ts10
# 预期：dig/openssl 可用
```

## 一、先弄懂：两条链路

### DNS 五段

| 段 | 查什么 |
| --- | --- |
| 1 本机 hosts | `/etc/hosts` 优先 |
| 2 本机缓存 | systemd-resolved/nscd |
| 3 resolv.conf | 用哪个 DNS |
| 4 上游递归 | 能否返回 |
| 5 搜索域 | 短名拼接 |

### TLS 六阶段

| 阶段 | 失败表现 |
| --- | --- |
| TCP 连接 | connection refused/timeout |
| ClientHello | 无响应 |
| ServerHello + 证书 | 证书错误 |
| 校验链 | unknown CA |
| 密钥交换 | handshake failure |
| 应用数据 | 421/400（SNI 错） |

### 两个高频结论

```text
偶发 3 秒/5 秒超时，重试就好 → 多半是 DNS 超时（默认 5s×2 次）
能连但报证书错误 → 先看有效期，再看域名，再看链
```

## 二、动手 A：DNS 解析

### 第 1 步：看清解析顺序

```bash
cat /etc/nsswitch.conf | grep hosts
cat /etc/resolv.conf 2>/dev/null | head -5
getent hosts localhost
getent hosts $(hostname) 2>/dev/null | head -2
# 预期：hosts 优先；能看到 DNS 服务器与搜索域
```

| 现象 | 结论 |
| --- | --- |
| hosts 里有记录 | 不会走 DNS |
| 搜索域多个 | 短名可能多次查询 |
| 无 nameserver | 解析必失败 |

### 第 2 步：用 dig 逐段验证

```bash
dig +short localhost 2>/dev/null || echo "dig 无输出"
dig +stats example.com 2>/dev/null | grep -E 'Query time|SERVER|status' || echo "无外网，跳过"
dig +trace example.com 2>/dev/null | head -8 || echo "无外网，跳过 trace"
# 预期：能看到 Query time、SERVER、status: NOERROR
```

| 字段 | 判读 |
| --- | --- |
| `status: NXDOMAIN` | 域名不存在 |
| `status: SERVFAIL` | 上游故障 |
| `Query time` 高 | DNS 慢 |
| `SERVER` 非预期 | 配错 DNS |

### 第 3 步：复现"解析慢导致 3 秒超时"

```bash
cat > dnsdelay.py <<'PY'
import socket, time

# 模拟：DNS 超时 5s 两次 → 应用侧看到 ~10s（这里用 1.5s 演示）
def resolve(host, timeout):
    t0 = time.time()
    try:
        socket.setdefaulttimeout(timeout)
        socket.gethostbyname(host)
        return 'OK', time.time() - t0
    except OSError as e:
        return f'FAIL({e.__class__.__name__})', time.time() - t0

for host in ('localhost', 'no-such-host-abc.invalid'):
    st, dt = resolve(host, 1.0)
    print(f'{host:<32}{st:<18}{dt:.2f}s')
PY
python3 dnsdelay.py
# 预期：不存在域名耗时接近超时时间
```

| 处置 | 说明 |
| --- | --- |
| 应用侧 DNS 缓存 | 减少查询 |
| 缩短超时 + 重试 | 降低单次影响 |
| 配置 search 域精简 | 减少无效查询 |
| 用 IP 或服务发现 | 绕开 DNS 抖动 |

## 三、动手 B：证书与握手

### 第 1 步：起一个自签 HTTPS 服务

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem \
  -days 1 -subj "/CN=localhost" 2>/dev/null
openssl x509 -in cert.pem -noout -subject -dates -ext subjectAltName 2>/dev/null
# 预期：CN=localhost；有效期 1 天；无 SAN（正好用于演示"域名不匹配"）
```

```bash
cat > https_srv.py <<'PY'
import ssl
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'ok'
        self.send_response(200); self.send_header('Content-Length', '2')
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

srv = HTTPServer(('0.0.0.0', 8901), H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain('cert.pem', 'key.pem')
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
print('HTTPS on 8901')
srv.serve_forever()
PY
python3 https_srv.py & sleep 1
curl -sS -o /dev/null -w '%{http_code}\n' https://localhost:8901/ 2>&1 | head -3
# 预期：报 self-signed certificate（未被信任）
```

### 第 2 步：三种报错分别对应什么

```bash
echo "--- 自签不受信 ---"
curl -sS https://localhost:8901/ 2>&1 | head -2
echo "--- 用 -k 跳过校验（仅测试） ---"
curl -sk -o /dev/null -w '%{http_code}\n' https://localhost:8901/
echo "--- 用 IP 访问（域名不匹配） ---"
curl -sSk https://127.0.0.1:8901/ 2>&1 | head -2
# 预期：第一种报 self-signed；第二种 200；第三种 -k 时通过，不加 -k 会报 hostname mismatch
```

| 报错关键词 | 原因 |
| --- | --- |
| `self-signed certificate` | 自签/未装 CA |
| `certificate has expired` | 过期 |
| `does not match` | SAN/CN 不含该域名 |
| `unable to get local issuer` | 中间证书缺失 |
| `handshake failure` | 协议/套件不匹配 |

### 第 3 步：逐层验证证书链

```bash
echo | openssl s_client -connect 127.0.0.1:8901 -servername localhost 2>/dev/null | \
  openssl x509 -noout -subject -issuer -dates
echo | openssl s_client -connect 127.0.0.1:8901 -servername localhost 2>&1 | \
  grep -E 'Verify return code|Verification' | head -3
# 预期：subject/issuer 相同（自签）；Verify return code: 18 (self-signed certificate)
```

| 检查 | 命令 |
| --- | --- |
| 有效期 | `openssl x509 -noout -dates` |
| SAN 列表 | `openssl x509 -noout -ext subjectAltName` |
| 链完整性 | `s_client -showcerts` |
| 协议支持 | `s_client -tls1_2` |

### 第 4 步：修复证书的三个动作

```bash
# 1 生成带 SAN 的证书（现代客户端只看 SAN，不看 CN）
openssl req -x509 -newkey rsa:2048 -nodes -keyout key2.pem -out cert2.pem -days 1 \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" 2>/dev/null
openssl x509 -in cert2.pem -noout -ext subjectAltName 2>/dev/null
# 预期：包含 DNS:localhost 与 IP:127.0.0.1
```

| 动作 | 说明 |
| --- | --- |
| 补 SAN | 现代浏览器/客户端必需 |
| 装 CA 到信任库 | 内网自签场景 |
| 补中间证书 | 链不完整最常见 |

```bash
echo "信任库位置：RHEL 系 /etc/pki/ca-trust/source/anchors + update-ca-trust；Debian 系 /usr/local/share/ca-certificates + update-ca-certificates"
# 预期：打印两系差异
```

## 四、动手 C：偶发超时的排查法

### 第 1 步：用时间戳判断"卡在哪一段"

```bash
cat > timing.py <<'PY'
import socket, ssl, time

def probe(host, port, tls=False):
    t0 = time.time()
    try:
        s = socket.create_connection((host, port), timeout=3)
        t_conn = time.time() - t0
        if tls:
            ctx = ssl.create_default_context()
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
            s = ctx.wrap_socket(s, server_hostname=host)
        t_tls = time.time() - t0
        s.close()
        return {'conn': round(t_conn*1000), 'tls': round(t_tls*1000)}
    except Exception as e:
        return {'error': type(e).__name__, 'at': round((time.time()-t0)*1000)}

print('HTTP :', probe('127.0.0.1', 8901))
print('HTTPS:', probe('127.0.0.1', 8901, tls=True))
PY
python3 timing.py
# 预期：conn 小、tls 略大；若连接阶段就失败，说明 TCP/端口层
```

| 卡在哪 | 段 |
| --- | --- |
| conn 耗时长 | TCP/网络/端口 |
| conn 快 tls 慢 | 握手/证书 |
| 都快要 3s | 可能是 DNS 或重试 |

### 第 2 步：用 curl 的分段计时

```bash
curl -sk -o /dev/null -w 'dns=%{time_namelookup} conn=%{time_connect} tls=%{time_appconnect} total=%{time_total}\n' https://localhost:8901/
# 预期：四个时间点能看出瓶颈段（tls 减去 conn 即握手耗时）
```

| 差值 | 含义 |
| --- | --- |
| `time_connect - time_namelookup` | TCP 握手 |
| `time_appconnect - time_connect` | TLS 握手 |
| `time_total - time_appconnect` | 服务处理 |

### 第 3 步：常见组合结论

| 组合 | 结论 |
| --- | --- |
| 偶发 3s/5s | DNS 超时 |
| 首次慢后续快 | 连接未复用/冷启动 |
| 全部慢 | 网络 RTT 或带宽 |
| 部分客户端失败 | SNI/证书链/协议版本 |
| 握手失败但浏览器正常 | 客户端 TLS 版本低 |

```bash
cat > matrix.py <<'PY'
rows = [
    ('偶发 3s 或 5s 超时', 'DNS 超时（5s×2）'),
    ('首次慢、后续正常', '连接池未预热'),
    ('某客户端报 handshake failure', 'TLS 版本/套件不匹配'),
    ('浏览器正常、程序报错', '未装 CA 或缺中间证书'),
    ('换网络就好', 'MTU/中间设备'),
]
for s, c in rows:
    print(f'{s:<30}{c}')
PY
python3 matrix.py
# 预期：五条速查
```

### 第 4 步：清理

```bash
pkill -f https_srv.py; rm -f key.pem cert.pem key2.pem cert2.pem
# 预期：无残留进程
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| NXDOMAIN | 域名拼错/不存在 | `dig +short` |
| SERVFAIL | 上游 DNS 故障 | `dig +trace` |
| 偶发 3s 超时 | DNS 超时 | `time_namelookup` |
| 证书过期 | 未续期 | `-dates` |
| 域名不匹配 | SAN 缺域名 | `-ext subjectAltName` |
| 链不完整 | 缺中间证书 | `s_client -showcerts` |
| 握手失败 | 协议/套件 | `-tls1_2` 测试 |

## 六、五个坑

1. **只改 hosts 不查 DNS**
   现象：换机器又坏。
   怎么避免：查 resolv.conf 与上游。

2. **用 CN 代替 SAN**
   现象：新客户端不认。
   怎么避免：必须配 SAN。

3. **只装叶子证书**
   现象：部分客户端链校验失败。
   怎么避免：补中间证书。

4. **用 `-k` 绕过就当修好**
   现象：生产照旧失败。
   怎么避免：修信任链。

5. **忽略时间偏差**
   现象：证书"未生效"。
   怎么避免：校时（chrony/ntp）。

## 七、本章要点与练习

**要点**

- DNS 五段：hosts → 缓存 → resolv → 上游 → 搜索域；
- 偶发 3s/5s 超时优先怀疑 DNS；
- TLS 六阶段，报错关键词直接定位阶段；
- 现代客户端只认 SAN，不认 CN；
- `curl -w` 的分段计时是最省事的定位法。

**练习**

1. 用 `dig +trace` 观察一次完整解析路径。
2. 生成一个 1 天后过期的证书，用 `-dates` 验证。
3. 造一个"只含 CN 不含 SAN"的证书，观察现代客户端报错。
4. 用 `curl -w` 分别测 HTTP 与 HTTPS 的分段耗时。
5. 写出你环境里"证书到期"的三步应急流程。
