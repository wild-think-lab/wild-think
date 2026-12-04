---
title: curl 与 jq 速查
summary: 调接口、耗时分解、代理与上传下载、响应头查看，配 jq 提取 JSON 字段，附分段判读、组合套路和常见踩坑。
group: 开发工具
order: 11
tags: [curl, jq, HTTP, 调试]
---

### 基础命令

```bash
curl -s https://api.example.com/health                 # 静默取响应体
curl -i https://api.example.com/health                 # 带响应头一起输出
curl -v https://api.example.com/health                 # 全过程，含 TLS 与重定向
curl -sS -o /dev/null -w '%{http_code}\n' https://example.com/   # 只看状态码
```

`-sS` 静默正常输出但保留错误提示；只写 `-s` 时连接失败也一声不吭，脚本里很难排查。命令行调试先 `-v` 看清握手与跳转，脚本里用 `-sS` 保留报错。

### 请求方法、头与认证

```bash
curl -X POST https://api/x -H 'Content-Type: application/json' -d '{"a":1}'
curl -X POST https://api/x --data-binary @body.json    # 原样发送文件体
curl -X PUT https://api/x -F 'file=@./a.png' -F 'name=demo'   # multipart 表单
curl -X DELETE https://api/x/1
curl -G https://api/x --data-urlencode 'q=中文 空格'  # GET 带参数并编码
curl -H 'Authorization: Bearer $TOKEN' https://api/x
curl -u user:pass https://api/x                        # Basic 认证
curl --cookie 'sid=abc' https://api/x
curl -A 'healthcheck/1.0' https://api/x
```

`-d` 默认 `Content-Type: application/x-www-form-urlencoded`；发 JSON 必须手动带头。`--data-binary` 保留文件原样，不做表单编码，适合提交 JSON 体。

### 常用组合

```bash
# ① 先看状态码，判断成败落在哪一层
curl -sS -o /dev/null -w 'code=%{http_code}\n' https://example.com/

# ② 再看耗时分解，定位慢在连接还是处理
curl -o /dev/null -s -w 'dns:%{time_namelookup} conn:%{time_connect} tls:%{time_appconnect} ttfb:%{time_starttransfer} total:%{time_total}\n' https://example.com/

# ③ 最后看响应体，用 jq 拆出字段
curl -s https://api/x | jq '.data.items[] | {id, name, status}'

# ④ 大文件断点续传与限速
curl -C - -O https://example.com/big.iso
curl --limit-rate 1M -O https://example.com/big.iso

# ⑤ 绕过 DNS 打到指定机器，或走代理验证
curl --resolve api.example.com:443:10.0.0.5 https://api.example.com/
curl -x http://127.0.0.1:7890 https://example.com

# ⑥ 取 token 后分页拉取，去重存 ID
TOKEN=$(curl -s -X POST https://auth/token -d 'grant_type=client_credentials' | jq -r '.access_token')
for p in 1 2 3; do curl -s "https://api/x?page=$p" | jq -r '.data[].id'; done | sort -u > ids.txt
```

### 输出怎么读

- `time_namelookup` 到 DNS 结束；`time_connect` 到 TCP 握手完成；`time_appconnect` 到 TLS 握手完成；`time_starttransfer` 是首字节到达（TTFB）；`time_total` 全部结束。
- 各段差值定位：`conn-dns` 大是 TCP 建连慢（网络/防火墙），`tls-conn` 大是握手慢（证书链大、OCSP），`ttfb-tls` 大是服务端处理慢，`total-ttfb` 大是响应传输慢（体大、带宽）。
- `http_code` 是最终响应码；`-L` 跟随重定向时注意中间跳的状态码与最终地址。
- jq 输出不带 `-r` 时字符串带引号，接 shell 变量要 `-r`；结果为 `null`/`false` 时配合 `-e` 让退出码非零，便于脚本判断。
- `--resolve` 只改本机解析映射，不改 DNS 与 hosts；验证灰度节点时用它定点打某台机器。

### 下载、上传与代理

```bash
curl -O https://example.com/file.tar.gz                # 用远端文件名保存
curl -o out.bin https://example.com/file               # 指定本地名
curl -T ./file https://upload.example.com/             # PUT 上传
curl -x http://127.0.0.1:7890 https://example.com
curl --socks5-hostname 127.0.0.1:1080 https://example.com
export https_proxy=http://127.0.0.1:7890
```

`socks5` 由本机解析 DNS 再交给代理；`socks5h`（`--socks5-hostname`）由代理解析域名，避免本地 DNS 污染。环境变量 `http_proxy`/`https_proxy` 对支持代理的请求自动生效，临时走代理可用 `-x` 覆盖。

### jq 常用提取

```bash
curl -s https://api/x | jq                              # 格式化 JSON
curl -s https://api/x | jq '.data.items[0]'             # 取首项
curl -s https://api/x | jq -r '.items[].name'           # 去引号逐行输出
curl -s https://api/x | jq '.items | length'            # 数组长度
curl -s https://api/x | jq '[.items[] | select(.status=="active")]'
curl -s https://api/x | jq 'sort_by(.created_at) | last'
curl -s https://api/x | jq '{total: (.items|length), first: .items[0].name}'
jq -n --arg name demo '{name: $name, ts: now}'         # 变量注入，避免拼引号
```

| 参数 | 作用 |
| --- | --- |
| `-r` | 输出原始字符串，去掉引号 |
| `-c` | 紧凑一行输出 |
| `-e` | 结果 false/null 时退出码 1 |
| `--arg k v` | 传入字符串变量 |
| `-S` | 按 key 排序 |

### 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 中文乱码 | 响应未解压/编码识别错 | 加 `--compressed`，jq 保持 UTF-8 |
| SSL certificate problem | 内网自签未信任 | 用 `--cacert`，不要裸 `-k` |
| Empty reply from server | 后端崩或协议不匹配 | 核对端口，HTTP 别打 HTTPS 端口 |
| 上传大文件超时 | 握手/超时设置过短 | 调 `--expect100-timeout` 与 `--max-time` |
| 分页拉不全 | 分页参数或游标错 | 核对返回 total 与每页条数 |

### 五个坑

1. **`-s` 把错误也吞了**：只 `-s` 时连接失败没有任何提示；脚本里用 `-sS`，至少保留 stderr 错误，避免误以为请求成功。
2. **混淆 socks5 与 socks5h**：本地解析 DNS 可能被污染；需要代理解析域名时用 `socks5h`/`--socks5-hostname`。
3. **内网自签一律 `-k`**：跳过证书校验会失去中间人防护；正确做法是 `--cacert` 指定自签根证书，`-k` 仅用于临时调试。
4. **JSON 请求忘带头**：`-d` 默认表单编码，服务端按 JSON 解析会报错；发 JSON 显式加 `Content-Type: application/json`。
5. **jq 输出带引号直接进 shell**：字符串不 `-r` 会把引号一起带进变量；数组/对象取值前先判空，避免 `null` 参与后续计算。
