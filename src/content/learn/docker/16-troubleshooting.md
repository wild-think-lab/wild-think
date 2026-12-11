---
title: 第 16 章 · 容器排障实战：进程、网络、文件系统三条线（手把手）
module: 进阶篇
summary: 按"进程 → 网络 → 文件"固定顺序排障，用 8 个可复现的故障场景练手，每个都给现象、命令、预期输出和修法。
minutes: 80
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Docker**：已按 [第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好，`docker version` 能同时看到 Client 与 Server
- **权限**：能执行 `docker`（在 `docker` 组，或用 `sudo`）
- **磁盘**：至少 10G 可用（镜像与卷会占空间）
- **网络**：能拉取镜像；若在内网，先按第 7 章配好私有仓库

**还没装 Docker？** 两条路：

- **Rocky/RHEL**：`sudo dnf install -y docker-ce` 前需先加 Docker 官方源；或直接用发行版自带 `podman-docker`。
- **Ubuntu**：`sudo apt install -y docker.io`（版本略旧但够用）。

装完执行 `sudo systemctl enable --now docker`，再用 `docker run --rm hello-world` 验证。

## 一、先弄懂：排障要按顺序，不要乱试

容器故障九成落在三个层面，**从上往下查，不要跳**：

1. **进程层**：进程在不在、退出码是多少、是不是被 OOM 杀了；
2. **网络层**：端口有没有听、能不能连通、DNS 解不解析、MTU 合不合适；
3. **文件层**：挂载有没有生效、权限对不对、磁盘满没满。

乱试的代价是：明明进程根本没起来，却去改 nginx 配置，浪费一小时。

## 二、动手 A：进程层

### 场景 1：容器起来就退出

```bash
docker run -d --name t1 alpine sh -c 'echo boom; exit 3'
sleep 2
docker ps -a --filter name=t1 --format '{{.Status}}'
# 预期：Exited (3)
docker logs t1
# 预期：boom
docker inspect t1 --format '{{.State.ExitCode}} {{.State.OOMKilled}}'
# 预期：3 false
```

判据：**退出码 3 = 应用自己退出**；**137 + OOMKilled=true = 被内存杀**；**126/127 = 命令不可执行/找不到**。

### 场景 2：看不到日志

```bash
docker run -d --name t2 nginx:alpine
docker logs t2 | head -3
# 预期：有 nginx 启动日志
# 若应用写文件不写 stdout：
docker exec t2 sh -c 'ls -l /var/log/nginx/'
```

应用把日志写文件时 `docker logs` 是空的，要 `exec tail` 或改配置输出到 stdout。

### 场景 3：进程在但服务不通

```bash
docker exec t2 sh -c 'ss -ltnp 2>/dev/null || netstat -ltnp'
# 预期：0.0.0.0:80 LISTEN
```

如果显示 `127.0.0.1:80`，说明只监听本地，容器外访问不到 —— 改监听地址。

## 三、动手 B：网络层

### 场景 4：端口映射成功但访问被拒

```bash
docker run -d --name t3 -p 8099:80 nginx:alpine
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8099/
# 预期：200
docker port t3
# 预期：80/tcp -> 0.0.0.0:8099
ss -ltnp | grep 8099
# 预期：docker-proxy 监听 8099
```

若 200 但外部访问不通，查宿主防火墙（见 Linux 第 12 章）。

### 场景 5：容器间用名字访问失败

```bash
docker network create labnet
docker run -d --name app1 --network labnet nginx:alpine
docker run --rm --network labnet alpine sh -c 'nslookup app1'
# 预期：解析到 app1 的容器 IP
docker run --rm alpine sh -c 'nslookup app1'
# 预期：解析失败 —— 不在同一网络
```

**容器名解析只在同一自定义网络内有效**，默认 bridge 网络没有内建 DNS。

### 场景 6：能 ping 通 IP，但域名不通

```bash
docker run --rm alpine sh -c 'cat /etc/resolv.conf'
# 预期：nameserver 指向 127.0.0.11（Docker 内建 DNS）
docker run --rm --dns 223.5.5.5 alpine sh -c 'nslookup www.baidu.com'
# 预期：解析成功
```

解析失败常见于：宿主 `/etc/resolv.conf` 被改成不可用的 DNS，或容器用了 `--network host` 但宿主 DNS 有问题。

### 场景 7：大包不通（MTU 问题）

```bash
docker run --rm alpine sh -c 'ping -c2 -s 1400 8.8.8.8'
# 若小包通、大包不通，多为 MTU 不匹配（VPN/overlay 常见）
docker network create --opt com.docker.network.driver.mtu=1400 mtu-net
```

现象特征：**小请求正常、上传大文件卡死或 TLS 握手失败**，这条经验很值钱。

## 四、动手 C：文件层

### 场景 8：挂载目录为空 / 权限拒绝

```bash
mkdir -p ~/mnt-test && echo hello > ~/mnt-test/a.txt
docker run --rm -v ~/mnt-test:/data alpine ls -l /data
# 预期：看到 a.txt

# 权限问题
docker run --rm -v ~/mnt-test:/data --user 1000:1000 alpine \
  sh -c 'echo x > /data/b.txt'
# 预期：Permission denied（宿主目录属主是 root）
```

修法：`chown` 宿主目录给对应用户，或用命名卷由 Docker 管理属主。

```bash
# 磁盘满
df -h /var/lib/docker
docker system df
# 预期：能看到 Images / Volumes / Build Cache 各自占用
```

**红线**：容器里 `rm -rf` 挂载的宿主目录，删的是宿主机真实文件，没有回收站。

## 五、判据表

| 现象 | 最可能原因 | 一条命令定位 |
| --- | --- | --- |
| `Exited (0)` 立刻退出 | 主进程跑完就结束（如 `sh -c echo`） | `docker logs` |
| `Exited (137)` | OOM 或 kill | `inspect .State.OOMKilled` |
| `Exited (127)` | 命令不存在 | 检查 ENTRYPOINT/CMD |
| 容器内 `Connection refused` | 目标没监听该端口 | `ss -ltnp` |
| 容器名解析失败 | 不在同一网络 | `docker network inspect` |
| 小包通大包不通 | MTU | 调 `com.docker.network.driver.mtu` |
| 写入 Permission denied | 宿主目录属主不匹配 | `ls -ln` 对比 uid |

## 六、五个坑

1. **一上来就 `--privileged` 或 `--network host` 试探**
   现象：问题被掩盖，安全隐患留下。
   怎么避免：先按三层顺序定位，再决定是否放宽。

2. **只看 `docker ps` 不看 `-a`**
   现象：找不到退出的容器。
   怎么避免：`ps -a` + `inspect ExitCode`。

3. **把 `docker logs` 当唯一日志源**
   现象：应用写文件时什么都看不到。
   怎么避免：确认日志去向，必要时 `exec tail`。

4. **改完配置不重建容器**
   现象：`restart` 之后改动仍不生效。
   怎么避免：`compose up -d --force-recreate`。

5. **在挂载的宿主目录里做删除实验**
   现象：误删真实数据。
   怎么避免：实验一律用命名卷或 `/tmp` 下的目录。

## 七、本章要点与练习

**要点**

- 排障顺序：进程 → 网络 → 文件。
- 退出码要背：0 正常结束、3 应用退出、126/127 命令问题、137 被杀。
- 容器名解析只在自定义网络内有效。
- 小包通大包不通先想 MTU。
- 挂载目录里的删除是真实的，没有回收站。

**练习**

1. 复现本章八个场景，每个写出"现象 → 命令 → 结论"三行。
2. 造一个 MTU 不匹配的环境，用 `ping -s` 证明并修复。
3. 写一份自己的排障清单（不超过 10 条命令），贴在工位上用。
