---
title: 第 21 章 · 部署对象存储：MinIO 单机与分布式（手把手）
module: 实战篇
summary: 从"图片和备份文件太多了，本地磁盘放不下"讲起，先讲清对象存储与文件系统的差别，再给三条安装路线（二进制 / Docker / 包管理器）任选其一，一步步起单机实例、用 mc 走通建桶上传下载、配 systemd 托管、接 nginx 域名与 HTTPS，最后上四节点分布式集群并验证纠删码。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`（**glibc 2.17，只能用 MinIO 的老版本二进制**，新版需要 glibc 2.28+），CentOS 8+/Rocky 用 `dnf`，Ubuntu 22.04 用 `apt`。**Docker 也不是必装**——下面路线 A 完全不需要 Docker。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 你需要先准备好的（逐项确认，缺哪项先补哪项）

| 项目 | 最低要求 | 怎么确认 | 不满足怎么办 |
| --- | --- | --- | --- |
| 操作系统 | Rocky 9 / Ubuntu 22.04 / CentOS 7 | `cat /etc/os-release` | CentOS 7 见下方"版本坑" |
| 内存 | 2GB（分布式 4GB+） | `free -h` | 加内存或减小测试规模 |
| 磁盘 | 单机 20GB 空闲，分布式每节点一块数据盘 | `df -h` | 挂新盘或先用目录模拟 |
| 权限 | root 或 sudo | `sudo -v` | 找管理员开权限 |
| 端口 | 9000（S3 API）、9001（控制台）空闲 | `ss -lntp \| grep -E '9000\|9001'` | 换端口 |
| 网络 | 能访问下载源（或已有安装包） | `curl -I https://dl.min.io` | 离线包见路线 A 备注 |
| 时间同步 | 集群必须一致 | `timedatectl` | 见第 30 章 |

```bash
cat /etc/os-release | head -2
free -h | head -2
df -h / | tail -1
ss -lntp | grep -E ':(9000|9001)' || echo "端口空闲"
# 预期：系统名与版本、内存、根分区可用空间、端口空闲
```

### CentOS 7 的版本坑（先看，别踩）

```bash
ldd --version | head -1
# 预期：ldd (GNU libc) 2.17 (CentOS 7) / 2.34 (Rocky 9) / 2.35 (Ubuntu 22.04)
```

- glibc ≥ 2.28：可以装最新版 MinIO；
- glibc 2.17（CentOS 7）：装 `RELEASE.2023-xx` 之前的老版本，或**用 Docker 跑新版**，或**升级系统**（推荐）。

## 一、先弄懂：对象存储和文件系统不是一回事

| 维度 | 文件系统（ext4/NFS） | 对象存储（S3/MinIO） |
| --- | --- | --- |
| 访问方式 | 路径、随机读写、可改 | HTTP API、整对象读写、**不可改只能覆盖** |
| 目录 | 真实层级 | 只是 key 前缀的"假目录" |
| 适合 | 数据库、频繁改的文件 | 图片、视频、备份、日志归档 |
| 扩容 | 加盘/加机器复杂 | 加节点水平扩展 |
| 一致性 | 强 | MinIO 默认强一致（读后写一致） |

**关键认知**：对象存储里"改名"= 复制 + 删除，"追加"= 重写整个对象。所以别拿它当数据库盘用。

### 本章要用的三个名词

| 名词 | 含义 | 类比 |
| --- | --- | --- |
| Bucket（桶） | 顶层容器，全局唯一 | 磁盘分区 |
| Object（对象） | 一个 key + 数据 + 元数据 | 文件 |
| mc | MinIO 官方客户端 | `aws s3` 的轻量替代 |

### 部署形态怎么选

| 形态 | 节点 | 冗余 | 适用 |
| --- | --- | --- | --- |
| 单机单盘 | 1 | 无 | 学习、临时验证 |
| 单机多盘 | 1 | 纠删码（盘级） | 小生产 |
| 分布式 | 4+ | 纠删码（跨节点） | 正式生产 |

**本章顺序**：单机单盘验证链路 → systemd 托管 → 域名与 HTTPS → 分布式。

## 二、动手 A：起单机实例（三条路线，选一条）

### 路线 A：二进制（不依赖 Docker，最通用）

**第 1 步：下载**

```bash
mkdir -p ~/minio-dl && cd ~/minio-dl
curl -fL -o minio https://dl.min.io/server/minio/release/linux-amd64/minio \
  || echo "下载失败，见下方离线方案"
chmod +x minio
./minio --version | head -2
# 预期：minio version RELEASE.2024-xx-xx（CentOS 7 若报 GLIBC 错误，见版本坑）
```

```bash
# 同时下载客户端 mc
curl -fL -o mc https://dl.min.io/client/mc/release/linux-amd64/mc && chmod +x mc
./mc --version | head -1
```

**离线方案**：在能上网的机器下载同版本 `minio`/`mc`，用 `scp` 传到目标机，后续步骤一样。

**第 2 步：装到系统路径并建数据目录**

```bash
sudo install -m 0755 minio /usr/local/bin/minio
sudo install -m 0755 mc /usr/local/bin/mc
sudo mkdir -p /data/minio
sudo useradd -r -s /sbin/nologin minio-user 2>/dev/null || true
sudo chown -R minio-user:minio-user /data/minio
id minio-user
# 预期：uid=... (minio-user)
```

**Ubuntu 上组名可能不同**：`chown minio-user:minio-user` 报 `invalid group` 时用 `sudo chgrp nogroup /data/minio`。

**第 3 步：直接前台起一次（验证能跑）**

```bash
sudo -u minio-user MINIO_ROOT_USER=admin MINIO_ROOT_PASSWORD='ChangeMe-2026' \
  /usr/local/bin/minio server /data/minio --address ":9000" --console-address ":9001"
# 预期：
#   API: http://...:9000  http://127.0.0.1:9000
#   WebUI: http://...:9001  http://127.0.0.1:9001
#   然后开始打印 "Status: 1 Online, 0 Offline"
```

**密码硬性要求**：`MINIO_ROOT_PASSWORD` 至少 8 位，且不能等于用户名，否则启动直接报错：
`ERROR Unable to initialize backend: minimum password length is 8`。

按 `Ctrl+C` 停掉，改用 systemd 托管（第 4 步）。

**第 4 步：写成 systemd 服务**

```bash
sudo tee /etc/default/minio >/dev/null <<'EOF'
MINIO_ROOT_USER=admin
MINIO_ROOT_PASSWORD=ChangeMe-2026
MINIO_VOLUMES="/data/minio"
MINIO_OPTS="--address :9000 --console-address :9001"
EOF

sudo tee /etc/systemd/system/minio.service >/dev/null <<'EOF'
[Unit]
Description=MinIO Object Storage
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
User=minio-user
Group=minio-user
EnvironmentFile=/etc/default/minio
ExecStartPre=/bin/bash -c "test -d ${MINIO_VOLUMES}"
ExecStart=/usr/local/bin/minio server $MINIO_VOLUMES $MINIO_OPTS
Restart=always
RestartSec=5
LimitNOFILE=65536
TimeoutStopSec=30

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now minio
systemctl is-active minio; systemctl is-enabled minio
# 预期：active / enabled
```

```bash
sudo journalctl -u minio -n 15 --no-pager | grep -E "API:|WebUI:|Status:"
# 预期：能看到 9000 与 9001 两行，以及 Status: 1 Online
```

**Ubuntu 若组名不同**：把 `Group=minio-user` 改为 `Group=nogroup`，或先 `sudo groupadd minio-user` 再 `usermod -aG`。

**第 5 步：健康检查（先 curl，再上客户端）**

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9000/minio/health/live
# 预期：200

ss -lntp | grep -E ':(9000|9001)'
# 预期：两行 LISTEN

sudo journalctl -u minio -n 5 --no-pager | tail -3
# 预期：无 ERROR
```

**顺序很重要**：服务起来先确认进程在监听、健康端点返回 200，再去连客户端，能省掉一半排查时间。

### 路线 B：Docker（会 Docker 才选这条）

**第 1 步：确认 Docker 可用**

```bash
docker version --format '{{.Server.Version}}'
# 预期：24.x / 25.x；报错说明 Docker 没装，先看 Docker 课程第 2 章
```

**不会 Docker 或没有 Docker**：直接用路线 A，功能完全一样，不影响后续任何实验。

**第 2 步：起容器**

```bash
docker volume create minio-data

docker run -d --name minio \
  -p 9000:9000 -p 9001:9001 \
  -e MINIO_ROOT_USER=admin \
  -e MINIO_ROOT_PASSWORD='ChangeMe-2026' \
  -v minio-data:/data \
  --restart always \
  quay.io/minio/minio server /data --console-address ":9001"
# 预期：一串容器 ID

docker ps --filter name=minio --format '{{.Status}}'
# 预期：Up xx seconds

curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9000/minio/health/live
# 预期：200
```

**拉不到镜像**：换 `minio/minio:latest`（Docker Hub），或配镜像加速，或改路线 A。

### 路线 C：包管理器（部分发行版有）

```bash
# Rocky / CentOS（需 EPEL 或官方源）
sudo dnf install -y minio 2>/dev/null || echo "源里没有，改用路线 A"
# Ubuntu
sudo apt install -y minio 2>/dev/null || echo "源里没有，改用路线 A"

systemctl status minio --no-pager | head -5
# 预期：active (running)；没有就回路线 A
```

**包管理器版本通常偏旧**，生产建议路线 A 固定版本。

## 三、动手 B：用 mc 走通建桶、上传、下载

### 第 1 步：配别名（不要每次输密钥）

```bash
mc alias set local http://127.0.0.1:9000 admin 'ChangeMe-2026'
# 预期：Added `local` successfully.

mc alias list local | grep -E "URL|Access"
# 预期：URL http://127.0.0.1:9000 / AccessKey admin
```

**别名的意义**：后续命令只写 `local/bucket`，不在命令行暴露长期密钥（`ps` 里能看到命令行参数）。

### 第 2 步：建桶

```bash
mc mb local/demo-bucket
# 预期：Bucket created successfully `local/demo-bucket`.

mc ls local
# 预期：一行 demo-bucket

mc mb local/demo-bucket 2>&1 | tail -1
# 预期：mc: <ERROR> Unable to make bucket `local/demo-bucket`. The bucket already exists.
```

**桶名规则**：3–63 字符、小写字母数字与连字符、不能有下划线、不能以连字符开头结尾。

### 第 3 步：上传、列、下载、删

```bash
cd ~/minio-dl
printf 'hello minio\n' > photo.txt
mc cp photo.txt local/demo-bucket/photos/photo.txt
# 预期：.../photo.txt: 12 B / 12 B  ▓▓▓▓▓▓ 100.00%

mc ls local/demo-bucket/photos/
# 预期：[date]    12B STANDARD photo.txt

mc stat local/demo-bucket/photos/photo.txt | head -8
# 预期：Name/Size/ETag/Content-Type/LastModified

mc cp local/demo-bucket/photos/photo.txt ./downloaded.txt
diff photo.txt downloaded.txt && echo "内容一致"
# 预期：内容一致

mc rm local/demo-bucket/photos/photo.txt
mc ls local/demo-bucket/photos/
# 预期：无输出（已删）
```

**"假目录"的实际表现**：`photos/` 从来没有被创建过，它只是 key 的前缀。`mc ls local/demo-bucket` 会显示 `photos/`。

### 第 4 步：常用运维动作

```bash
# 递归上传一个目录
mkdir -p up && echo a > up/a.txt && echo b > up/b.txt
mc cp --recursive up/ local/demo-bucket/up/
mc ls -r local/demo-bucket
# 预期：两行 up/a.txt up/b.txt

# 桶策略：设为可匿名读（谨慎，仅测试）
mc anonymous set download local/demo-bucket
curl -s http://127.0.0.1:9000/demo-bucket/up/a.txt
# 预期：a
mc anonymous set none local/demo-bucket

# 打镜像到另一个桶
mc mirror local/demo-bucket local/demo-bucket2 2>/dev/null || (mc mb local/demo-bucket2 && mc mirror local/demo-bucket local/demo-bucket2)
mc ls -r local/demo-bucket2 | head -3
# 预期：内容与源桶一致
```

| 命令 | 用途 |
| --- | --- |
| `mc admin info local` | 集群/节点状态 |
| `mc admin user add` | 建子账号 |
| `mc admin policy attach` | 授权 |
| `mc du local/bucket` | 容量统计 |
| `mc mirror --watch` | 持续同步（备份常用） |

## 四、动手 C：域名、HTTPS 与分布式

### 第 1 步：nginx 反代 + 大文件

```bash
sudo dnf install -y nginx 2>/dev/null || sudo apt install -y nginx
sudo tee /etc/nginx/conf.d/minio.conf >/dev/null <<'EOF'
server {
    listen 80;
    server_name s3.demo.local;

    client_max_body_size 0;          # 不限上传大小（对象存储要传大文件）
    proxy_buffering off;
    proxy_request_buffering off;

    location / {
        proxy_pass http://127.0.0.1:9000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

server {
    listen 80;
    server_name console.demo.local;

    location / {
        proxy_pass http://127.0.0.1:9001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
EOF

sudo nginx -t && sudo systemctl reload nginx
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: s3.demo.local' http://127.0.0.1/minio/health/live
# 预期：200
```

**控制台必须支持 WebSocket**：少了 `Upgrade` 两行，页面能开但一直转圈。

### 第 2 步：自签证书走 HTTPS

```bash
sudo mkdir -p /etc/minio/certs && cd /etc/minio/certs
sudo openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout private.key -out public.crt \
  -subj "/CN=s3.demo.local"
sudo chown -R minio-user:minio-user /etc/minio/certs
sudo chmod 600 private.key

# 让 nginx 用这张证书（片段）
sudo tee /etc/nginx/conf.d/minio-tls.conf >/dev/null <<'EOF'
server {
    listen 443 ssl;
    server_name s3.demo.local;
    ssl_certificate     /etc/minio/certs/public.crt;
    ssl_certificate_key /etc/minio/certs/private.key;
    client_max_body_size 0;
    location / {
        proxy_pass http://127.0.0.1:9000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
    }
}
EOF
sudo nginx -t && sudo systemctl reload nginx
curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1/minio/health/live
# 预期：200（-k 忽略自签校验）
```

```bash
mc alias set tls https://s3.demo.local admin 'ChangeMe-2026' --insecure
mc ls tls
# 预期：能列出桶（--insecure 仅测试环境）
```

### 第 3 步：四节点分布式（纠删码）

> 4 个节点，每个节点一块数据盘，节点 IP 用 `10.0.0.11..14`（按你的环境替换）。**分布式要求节点时间一致、磁盘为独立空盘**。

**每个节点都执行**

```bash
sudo mkdir -p /data/minio
sudo chown -R minio-user:minio-user /data/minio
sudo tee /etc/default/minio >/dev/null <<'EOF'
MINIO_ROOT_USER=admin
MINIO_ROOT_PASSWORD=ChangeMe-2026
MINIO_VOLUMES="http://10.0.0.11:9000/data/minio http://10.0.0.12:9000/data/minio http://10.0.0.13:9000/data/minio http://10.0.0.14:9000/data/minio"
MINIO_OPTS="--address :9000 --console-address :9001"
EOF
sudo systemctl restart minio
```

```bash
mc admin info local
# 预期：4 nodes online，能看每节点容量与状态

mc mb local/prod-bucket
mc cp photo.txt local/prod-bucket/
mc admin heal -r local/prod-bucket --dry-run 2>/dev/null | head -5
# 预期：输出扫描结果，无错误
```

**纠删码要点**

| 概念 | 说明 |
| --- | --- |
| EC:N | 每对象切成 N 份，其中 M 份校验 |
| 4 节点 4 盘 | 默认 EC:2，可容忍 2 盘同时坏 |
| 可用容量 | 约为裸容量的一半（EC:2 时） |
| 修复 | 换盘后自动 heal，`mc admin heal` 可手动触发 |

**别拿 4 节点当"4 倍容量"**：纠删码是拿空间换冗余。

### 第 4 步：验收清单（一条条打勾）

```bash
mc admin info local | grep -E "Uptime|Online|Offline"
curl -s -o /dev/null -w 'health=%{http_code}\n' http://127.0.0.1:9000/minio/health/live
mc ls local
systemctl is-active minio
ls -l /data/minio | head -3
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 启动报 `minimum password length is 8` | 密码太短 | 换 ≥8 位密码 |
| 启动报 `GLIBC_2.28 not found` | CentOS 7 glibc 太旧 | 换老版本 / Docker |
| `Unable to initialize backend` | 数据目录不存在或无权限 | `ls -ld /data/minio` |
| 9000 端口连不上 | 没起/防火墙 | `ss -lntp`、`firewall-cmd --list-ports` |
| 控制台白屏转圈 | nginx 缺 WebSocket 头 | 加 `Upgrade`/`Connection` |
| `mc` 报 `Access Denied` | 密钥错/别名错 | `mc alias list` |
| 上传大文件 413 | nginx `client_max_body_size` | 设为 0 |
| 分布式报 `drive is not empty` | 盘里已有数据 | 清空或用新盘 |
| 4 节点只显示 1 | VOLUMES 写了本机 | 检查 `/etc/default/minio` |
| heal 后仍不一致 | 盘离线未回 | `mc admin info` 看 offline |

## 六、五个坑

1. **以为必须装 Docker**
   现象：卡在装 Docker 上，实验做不下去。
   怎么避免：路线 A 二进制不需要任何容器。

2. **CentOS 7 直接下最新版**
   现象：`GLIBC_2.28 not found`。
   怎么避免：先 `ldd --version`，2.17 就用老版本或 Docker。

3. **密码用 `minioadmin` 还短**
   现象：启动直接失败。
   怎么避免：≥8 位且不等于用户名。

4. **把对象存储当数据库盘**
   现象：频繁改一个文件，流量暴涨。
   怎么避免：只存整对象，改写走"新对象 + 换引用"。

5. **反代漏了 WebSocket**
   现象：控制台打不开。
   怎么避免：控制台 server 块加 `Upgrade`/`Connection "upgrade"`。

## 七、本章要点与练习

**要点**

- 对象存储按 key 存整对象，目录是前缀，不是真目录；
- 三条安装路线，二进制最通用，Docker 是可选不是必须；
- 服务起来先 `curl /minio/health/live` 再上客户端；
- systemd 托管要用 `Type=notify` + `EnvironmentFile`；
- 分布式靠纠删码，4 节点可容 2 盘坏，容量约为一半。

**练习**

1. 用路线 A 起单机，`curl` 健康端点返回 200。
2. 用 mc 建桶、上传、下载、比对内容一致。
3. 把桶设为匿名可读，用 `curl` 直接取对象，然后改回来。
4. 配 nginx 反代，用 Host 头访问 API 与控制台各一次。
5. 起 4 节点分布式，停掉一个节点后验证仍可读写，再启动并 heal。
