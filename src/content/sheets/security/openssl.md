---
title: OpenSSL 与证书速查
summary: 生成密钥与 CSR、自签与 CA 签发、检查有效期与证书链、格式转换，附不受信任原因判读和版本、信任库踩坑。
group: 安全
order: 2
tags: [openssl, 证书, tls]
---

### 生成密钥与 CSR

```bash
openssl genrsa -out app.key 2048                          # RSA 2048 私钥
openssl ecparam -genkey -name prime256v1 -out app.key     # ECC 密钥，更短更快
openssl req -new -key app.key -out app.csr                 # 交互式生成 CSR
openssl req -new -key app.key -out app.csr \
  -subj "/CN=app.example.com/O=Example"                    # 非交互填主题
openssl req -new -key app.key -out app.csr \
  -subj "/CN=app.example.com" \
  -addext "subjectAltName=DNS:app.example.com,DNS:www.app.example.com,IP:10.0.0.10"
```

现代浏览器只认 SAN（subjectAltName），CN 已不再被当作域名匹配依据；多域名、多 IP 都要在 SAN 里列全。私钥生成后权限收到 600，不要提交进版本库。

### 自签与 CA 签发

```bash
# 一条命令出自签证书（含 SAN），用于内网/测试
openssl req -x509 -newkey rsa:2048 -nodes -keyout self.key -out self.crt \
  -days 365 -subj "/CN=internal.example.com" \
  -addext "subjectAltName=DNS:internal.example.com,IP:10.0.0.10"

# 自建 CA，再用 CA 给多台内网机器签发
openssl genrsa -out ca.key 4096
openssl req -x509 -new -key ca.key -days 3650 -out ca.crt -subj "/CN=My Internal CA"
openssl x509 -req -in app.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out app.crt -days 365 -extfile <(printf "subjectAltName=DNS:app.example.com")
```

内网多台机器建议走自建 CA：客户端只信任 CA 根证书，业务证书可随时签发续期；测试临时用自签即可，不要把自签业务证书当成长期方案。

### 检查证书与链

```bash
openssl x509 -in app.crt -noout -text                      # 完整证书内容
openssl x509 -in app.crt -noout -subject -issuer -dates    # 主题、签发者、有效期
openssl s_client -connect example.com:443 -servername example.com -showcerts </dev/null
echo | openssl s_client -connect example.com:443 2>/dev/null \
  | openssl x509 -noout -dates                              # 只看有效期
openssl verify -CAfile ca.crt app.crt                      # 校验证书链
```

`-servername` 发 SNI，虚拟主机场景必须带上，否则拿到默认站点证书。`s_client -showcerts` 列出服务端实际下发的整条链，缺哪一级一目了然。

### 格式转换

```bash
openssl x509 -in cert.pem -outform DER -out cert.der       # PEM → DER
openssl x509 -inform DER -in cert.der -out cert.pem         # DER → PEM
openssl pkcs12 -in cert.pfx -out cert.pem -nodes           # PFX/P12 拆出证书
openssl pkcs12 -in cert.pfx -nocerts -nodes -out key.pem   # 拆出私钥
openssl pkcs12 -export -out cert.pfx -inkey app.key -in app.crt -certfile ca.crt
openssl rsa -in app.key -pubout -out app.pub                # 从私钥提公钥
```

PEM 是文本（`-----BEGIN ...-----`），DER 是二进制；Windows 导出多用 PFX/P12，中间件常要求 PEM。转换时 `-nodes` 表示不加密私钥，生产导出后要重新设口令或妥善保管。

### 常用组合

```bash
# ① 签发一条完整内网链：CA 根 → 业务 CSR → 业务证书
openssl x509 -req -in app.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out app.crt -days 365 -extfile san.txt

# ② 远端排障：先看下发链，再看有效期与 SAN
openssl s_client -connect example.com:443 -servername example.com -showcerts </dev/null
openssl x509 -in app.crt -noout -subject -ext subjectAltName

# ③ 核对私钥与证书是否配对：比 modulus 的 hash 是否一致
openssl x509 -noout -modulus -in app.crt | openssl md5
openssl rsa  -noout -modulus -in app.key | openssl md5

# ④ 压缩包对称加密与解密
openssl enc -aes-256-cbc -salt -pbkdf2 -in file.tar -out file.tar.enc
openssl enc -d -aes-256-cbc -pbkdf2 -in file.tar.enc -out file.tar

# ⑤ 生成随机口令与文件摘要
openssl rand -base64 24
openssl dgst -sha256 file
```

### 输出怎么读

- `subject` 是证书主体，`issuer` 是签发者；链上业务证书的 issuer 应等于上一级中间证书的 subject，逐级回溯到根 CA。
- `notBefore` / `notAfter` 是生效与到期时间；未到 `notBefore` 报“尚未生效”，超过 `notAfter` 报过期。
- `subjectAltName` 列出可匹配的域名与 IP；访问域名不在其中即为主机名不匹配。
- `openssl verify` 返回 `OK` 表示链校验通过；报 `unable to verify the first certificate` 通常是缺中间证书。
- 私钥与证书配对：两边 modulus 的 md5（或 sha256）一致才是一对；不一致说明换错了私钥或证书。

### 不受信任原因与信任库

| 报错 | 原因 | 处理 |
| --- | --- | --- |
| `unable to verify the first certificate` | 缺中间证书 | 服务端配 fullchain（域证书 + 中间） |
| `certificate has expired` | 证书过期 | 续期并检查自动续期 |
| `certificate is not yet valid` | 客户端时间不对 | 校对 NTP 时间同步 |
| `self signed certificate` | 自签且未入信任 | 把根 CA 加进客户端信任库 |
| `hostname mismatch` | SAN 缺该域名 | 重签含该域名的证书 |

```bash
# Debian/Ubuntu 加入系统信任库
cp ca.crt /usr/local/share/ca-certificates/myca.crt
update-ca-certificates
# RHEL/CentOS
cp ca.crt /etc/pki/ca-trust/source/anchors/
update-ca-trust
# Java 用独立 cacerts，系统 CA 更新对它无效
keytool -importcert -alias myca -file ca.crt -keystore $JAVA_HOME/lib/security/cacerts
```

服务端配置应使用 fullchain：域名证书在前、中间证书紧随其后；浏览器有时能自动补全中间证书，但 Java、curl 和部分客户端不会，缺链直接报不信任。

### 五个坑

1. **`-CAcreateserial` 的版本差异**：OpenSSL 1.0.2 与 3.x 在序列号文件生成与默认行为上有差别，跨版本签发时若 serial 文件缺失或权限异常会签失败；必要时用 `-CAserial` 指定序列号文件，版本细节以官方文档为准。
2. **Java 不读系统信任库**：Java 应用用自己的 `cacerts`，更新系统 CA 后 Java 仍报不信任；必须用 `keytool` 把根 CA 导进对应 JRE 的信任库。
3. **只配域名证书没配中间证书**：服务端 `ssl_certificate` 指向单张域证书，缺中间证书；要配 fullchain，否则严格客户端报 `unable to verify the first certificate`。
4. **只填 CN 不填 SAN**：老脚本把域名写进 CN，现代浏览器与客户端不再用 CN 匹配；多域名必须进 SAN，否则访问时主机名不匹配。
5. **私钥权限与口令疏忽**：私钥应 600 权限且不入 Git；PFX 导出用了 `-nodes` 要妥善保管，对称加密务必带 `-pbkdf2` 派生口令，不要用旧式弱摘要。
