---
title: 第 37 章 · 自建 CA 与 TLS 证书：给内网服务上 HTTPS（手把手，openssl 全流程）
module: 进阶篇
summary: 讲清 CA、CSR、SAN、证书链与有效期，再一步一步建一个内网根 CA、签一张带 SAN 的服务证书、挂到 HTTPS 服务上，用 curl 验证成功与失败两种结果；最后给出证书过期、主机名不匹配、链不全三类报错的判读办法。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker、不需要公网域名、不用花钱买证书**：全部用 `openssl` 在本机生成，HTTPS 服务用 Python 起。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y openssl openssl-libs` | 推荐（一般已自带） |
| yum（CentOS 7） | `sudo yum install -y openssl` | 已 EOL；openssl 1.0.2 |
| apt（Ubuntu/Debian） | `sudo apt install -y openssl` | 推荐；22.04 是 3.0 |
| 可选：看证书 | `openssl s_client -connect host:443` | 排障必备，随 openssl 自带 |

### 四发行版差异（openssl 版本差异会直接影响命令）

| 项目 | CentOS 7 | Rocky 9 | Ubuntu 22.04 | Debian 12 |
| --- | --- | --- | --- | --- |
| openssl 版本 | 1.0.2k | 3.0.x | 3.0.x | 3.0.x |
| `-addext` 参数 | ❌ 不支持 | ✅ | ✅ | ✅ |
| 默认配置文件 | `/etc/pki/tls/openssl.cnf` | 同左 | `/etc/ssl/openssl.cnf` | 同左 |
| 系统信任库 | `/etc/pki/ca-trust/source/anchors/` + `update-ca-trust` | 同左 | `/usr/local/share/ca-certificates/` + `update-ca-certificates` | 同 Ubuntu |
| SHA-1 签名 | 仍可用（但浏览器拒绝） | 默认拒绝 | 默认拒绝 | 默认拒绝 |

> **EOL 坑**：CentOS 7 的 openssl 1.0.2 **没有** `-addext`，`openssl req -x509 -addext ...` 会报 `unknown option`。本章给出的写法用 `-extfile`，四个发行版都能跑；如果你在 1.1.1+ 上想省事，才能用 `-addext`。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| openssl | 命令行 |
| Python 3 | 起 HTTPS 服务 |
| 一个内网名字 | 本章用 `www.watcher.lan` |

```bash
openssl version
# 预期：OpenSSL 1.0.2k（CentOS 7）或 3.0.x
```

## 一、先弄懂：证书是"CA 给公钥签的字"

### 四个角色

| 名词 | 是什么 | 谁生成 |
| --- | --- | --- |
| 私钥（key） | 只有自己有的密钥 | 你自己 |
| CSR | 带着公钥和域名信息的"申请表" | 你自己 |
| 证书（crt） | CA 用自己私钥对 CSR 签名后的产物 | CA 签发 |
| 根证书（CA crt） | 大家预先信任的那张 | CA 自己 |

### 浏览器/客户端校验的三件事

```text
1 链：这张证书是不是由我信任的 CA 签的（一层层往上到根）
2 名：我访问的域名/IP 在不在证书的 SAN 里
3 期：现在时间在 notBefore ~ notAfter 之间
三者缺一，curl 就报错；报错文案能直接告诉你是哪一条
```

### SAN 是"这张证书对哪些名字有效"

| 写法 | 覆盖 | 注意 |
| --- | --- | --- |
| `DNS:www.watcher.lan` | 该域名 | 现代客户端只看 SAN，不看 CN |
| `DNS:*.watcher.lan` | 一级通配 | 不覆盖 `a.b.watcher.lan` |
| `IP:10.10.0.10` | 直接用 IP 访问 | 用 IP 访问时必须写 |

## 二、动手 A：建一个内网根 CA

### 第 1 步：建目录与 CA 私钥

```bash
mkdir -p ~/pki/ca ~/pki/server && cd ~/pki
openssl genrsa -out ca/ca.key 4096
chmod 600 ca/ca.key
ls -l ca/ca.key
# 预期：-rw------- 1 ... 4096 位私钥
```

### 第 2 步：自签根证书（十年有效，只签不签业务）

```bash
cat > ca/ca.ext <<'EXT'
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
EXT
openssl req -x509 -new -key ca/ca.key -sha256 -days 3650 \
  -subj "/C=CN/O=Watcher Lab/CN=Watcher Lab Root CA" \
  -extfile ca/ca.ext -out ca/ca.crt
openssl x509 -in ca/ca.crt -noout -subject -dates -ext basicConstraints
# 预期：subject=...CN=Watcher Lab Root CA；CA:TRUE
```

> 根 CA 的私钥**应该离线保存**。本章为了练手放在同一目录，生产上建议放在不联网的机器或 HSM 里，签完就拔。

### 第 3 步：验证它是"能签证书的 CA"

```bash
openssl x509 -in ca/ca.crt -noout -text | grep -A1 "Basic Constraints"
# 预期：CA:TRUE
```

## 三、动手 B：签一张带 SAN 的服务证书

### 第 1 步：生成服务私钥与 CSR

```bash
openssl genrsa -out server/server.key 2048
openssl req -new -key server/server.key \
  -subj "/C=CN/O=Watcher Lab/CN=www.watcher.lan" \
  -out server/server.csr
openssl req -in server/server.csr -noout -subject
# 预期：subject=...CN=www.watcher.lan
```

### 第 2 步：写扩展文件（SAN 就写在这里）

```bash
cat > server/ext.cnf <<'EXT'
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:www.watcher.lan,DNS:localhost,IP:10.10.0.10,IP:127.0.0.1
EXT
cat server/ext.cnf
# 预期：含 subjectAltName 一行，有 4 个名字
```

> 把 `127.0.0.1` 与 `localhost` 也放进去，是为了本机能直接用 `curl https://127.0.0.1` 验证；真实环境只写业务域名与真实 IP。

### 第 3 步：用 CA 签名（有效期 397 天）

```bash
openssl x509 -req -in server/server.csr \
  -CA ca/ca.crt -CAkey ca/ca.key -CAcreateserial \
  -days 397 -sha256 -extfile server/ext.cnf \
  -out server/server.crt
openssl verify -CAfile ca/ca.crt server/server.crt
# 预期：server/server.crt: OK
```

| 参数 | 作用 |
| --- | --- |
| `-CAcreateserial` | 生成 `ca/ca.srl` 记录序列号 |
| `-days 397` | 浏览器对服务证书的最长信任期约 398 天 |
| `-extfile` | 把 SAN 等扩展打进证书（1.0.2 也能用） |

### 第 4 步：检查 SAN 与有效期

```bash
openssl x509 -in server/server.crt -noout -text | grep -A1 "Subject Alternative Name"
openssl x509 -in server/server.crt -noout -dates
openssl x509 -in server/server.crt -noout -checkend 2592000 && echo "30 天内不过期"
# 预期：SAN 里 4 个名字；notAfter 在一年内；打印“30 天内不过期”
```

## 四、动手 C：挂到 HTTPS 上并验证成败

### 第 1 步：起一个 HTTPS 服务

```bash
cat > server/tls_server.py <<'PY'
import http.server, ssl, os

os.chdir(os.path.expanduser('~/pki/server'))
httpd = http.server.HTTPServer(('0.0.0.0', 8443), http.server.SimpleHTTPRequestHandler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain('server.crt', 'server.key')
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
print('https on 8443')
httpd.serve_forever()
PY
nohup python3 server/tls_server.py >/tmp/tls.log 2>&1 &
sleep 1
cat /tmp/tls.log
# 预期：https on 8443
```

### 第 2 步：带 CA 验证（应成功）

```bash
curl -sS --cacert ca/ca.crt https://127.0.0.1:8443/ -o /dev/null -w 'ok=%{http_code}\n'
# 预期：ok=200
```

### 第 3 步：不带 CA 验证（应失败，看报错文案）

```bash
curl -sS https://127.0.0.1:8443/ -o /dev/null -w '%{http_code}\n' 2>&1 | tail -2
# 预期：SSL certificate problem: self-signed certificate in certificate chain（或 unable to get local issuer certificate）
```

| 报错 | 含义 | 处理 |
| --- | --- | --- |
| `unable to get local issuer certificate` | 客户端不信任你的 CA | 把 `ca.crt` 装进信任库，或用 `--cacert` |
| `self-signed certificate in certificate chain` | 链里出现自签根 | 同上 |
| `certificate has expired` | 过期 | 重新签发 |
| `Hostname mismatch` / `no alternative certificate subject name` | SAN 没有这个名 | 把名字加进 SAN 重签 |
| `unable to verify the first certificate` | 只发了叶子证书，没发中间证书 | 服务端要配 `ssl_certificate` 拼链 |

### 第 4 步：把自建 CA 装进系统信任库（可选，但生产内网常做）

```bash
# RHEL 系
sudo cp ca/ca.crt /etc/pki/ca-trust/source/anchors/watcher-ca.crt
sudo update-ca-trust extract 2>/dev/null || sudo update-ca-trust
# Debian 系
# sudo cp ca/ca.crt /usr/local/share/ca-certificates/watcher-ca.crt && sudo update-ca-certificates
curl -sS https://127.0.0.1:8443/ -o /dev/null -w 'trusted=%{http_code}\n'
# 预期：trusted=200（不再需要 --cacert）
```

### 第 5 步：挂到 nginx（可选，生产最常见）

```bash
# 装了 nginx 的话（Rocky: dnf install -y nginx；Ubuntu: apt install -y nginx）
sudo tee /etc/nginx/conf.d/watcher-tls.conf >/dev/null <<'NGX'
server {
    listen 443 ssl;
    server_name www.watcher.lan;
    ssl_certificate     /home/USER/pki/server/server.crt;
    ssl_certificate_key /home/USER/pki/server/server.key;
    location / { root /usr/share/nginx/html; index index.html; }
}
NGX
# 把 USER 换成你的用户名，并确保 nginx 用户能读私钥（更稳的做法是拷到 /etc/nginx/ssl 并 chown root:root 600）
sudo nginx -t
# 预期：syntax is ok / test is successful
```

> nginx 直接读家目录里的私钥常被 SELinux 或权限挡住；生产上统一放 `/etc/nginx/ssl/`，属主 root、权限 600，并在 SELinux 下用 `restorecon -Rv /etc/nginx/ssl`。

### 第 6 步：清理

```bash
pkill -f tls_server.py
echo cleaned
# 预期：cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `unable to get local issuer certificate` | 客户端缺 CA | `--cacert` 或装信任库 |
| `certificate has expired` | 过期 | `openssl x509 -enddate` |
| 主机名不匹配 | SAN 里没这个名字 | `-text \| grep -A1 "Subject Alternative Name"` |
| 只在部分客户端失败 | 客户端太老，只认 CN | 补 SAN，别只靠 CN |
| 握手失败但证书正常 | 私钥与证书不配对 | 比对 modulus：`openssl x509 -noout -modulus` 与 `openssl rsa -noout -modulus` |
| 服务起不来 | 私钥权限太开/太紧 | 私钥 600，属主是运行用户 |
| 浏览器提示链不完整 | 只配了叶子证书 | 把中间证书拼进 `ssl_certificate` |

## 六、五个坑

1. **只写 CN 不写 SAN**
   现象：老客户端能开，Chrome/新版 curl 直接拒绝。
   怎么避免：SAN 必写，CN 只是兼容。

2. **在 CentOS 7 上用 `-addext`**
   现象：`unknown option -addext`。
   怎么避免：用 `-extfile`，四家通用。

3. **私钥权限给 644**
   现象：服务能起，但等于把钥匙公开。
   怎么避免：`chmod 600`，属主为运行用户。

4. **根 CA 私钥放在业务机上**
   现象：一台机器被拿下，全内网证书可被伪造。
   怎么避免：CA 私钥离线，只在签发时用。

5. **签 10 年有效期**
   现象：浏览器不信任，且私钥泄露后无法快速止损。
   怎么避免：服务证书 ≤397 天，配自动续期。

## 七、本章要点与练习

**要点**

- 证书 = CA 对公钥的签名；客户端校验链、名、期三件事；
- SAN 决定"对哪些名字有效"，现代客户端不看 CN；
- CentOS 7 的 openssl 1.0.2 不支持 `-addext`，统一用 `-extfile`；
- `openssl verify` 与 `-text | grep SAN` 是最快的自检；
- 服务证书别签太长，根 CA 私钥必须离线。

**练习**

1. 建根 CA，用 `openssl x509 -text` 确认 `CA:TRUE`。
2. 签一张含 `DNS:www.watcher.lan` 与 `IP:127.0.0.1` 的服务证书，`openssl verify` 通过。
3. 起 HTTPS 服务，分别用带/不带 `--cacert` 的 curl 验证，抄下两条报错文案。
4. 故意把 SAN 里的 IP 去掉，用 IP 访问，观察 `no alternative certificate subject name`。
5. 把 CA 装进系统信任库，再验证一次不带 `--cacert` 也能通。
