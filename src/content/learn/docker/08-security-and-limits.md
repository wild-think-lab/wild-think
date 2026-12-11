---
title: 第 8 章 · 容器安全与资源限制：别让容器变成宿主后门（手把手）
module: 熟练篇
summary: 先给容器加内存/CPU/进程上限并亲手触发 OOM，再按非 root、只读根、去能力、禁提权四项把容器收紧，每步都有验证命令。
minutes: 70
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

## 一、先弄懂：容器"轻隔离"意味着什么

**一句话**：容器共用宿主内核，默认以 root 运行、默认可写整个文件系统、默认带一批 Linux 能力。所以"容器里是 root"≈"宿主上的 root"（除非额外做了映射）。

**四个必须收紧的方向**：

| 方向 | 风险 | 对应手段 |
| --- | --- | --- |
| 身份 | 容器内 root 可挂宿主目录、改宿主文件 | `USER` 非 root、`--user` |
| 资源 | 一个容器吃光内存/CPU 拖垮整机 | `--memory`、`--cpus`、`--pids-limit` |
| 文件系统 | 被写入 webshell、改二进制 | `--read-only` + 必要目录挂 tmpfs |
| 内核能力 | 提权、改网络、加载模块 | `--cap-drop ALL` + 按需加、`no-new-privileges` |

## 二、动手 A：资源限制（先让它"疼"一次）

### 第 1 步：不限制时会发生什么

```bash
docker run -d --name hog progrium/stress --vm 1 --vm-bytes 512M --vm-hang 0
docker stats --no-stream hog
# 预期：MEM USAGE 一路涨，接近宿主可用内存
docker rm -f hog
```

生产上这一步会直接触发整机卡死，所以只在实验机做。

### 第 2 步：加内存上限并观察被杀

```bash
docker run -d --name hog2 --memory 128m progrium/stress --vm 1 --vm-bytes 256M --vm-hang 0
sleep 10
docker inspect hog2 --format '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}'
# 预期：exited 137 true —— 被 cgroup 的 OOM 杀掉
docker inspect hog2 --format '{{.HostConfig.Memory}}'
# 预期：134217728（128MB）
```

`ExitCode 137` + `OOMKilled true` 是内存超限的固定组合，排查时先看这两个字段。

### 第 3 步：限制 CPU 与进程数

```bash
docker run -d --name cpu1 --cpus 0.5 progrium/stress --cpu 4
docker stats --no-stream cpu1
# 预期：CPU% 在 50% 左右封顶（--cpus 0.5）
docker run -d --name forkbomb --pids-limit 50 alpine sh -c 'while true; do sleep 1 & done'
sleep 5
docker inspect forkbomb --format '{{.State.Status}} {{.State.ExitCode}}'
# 预期：被限制后进程创建失败、容器退出；日志里能看到 fork: Resource temporarily unavailable
docker rm -f cpu1 forkbomb
```

`--pids-limit` 是防 fork 炸弹最直接的一招，生产上建议所有容器都设（如 200）。

### 第 4 步：加重启策略

```bash
docker run -d --name web9 --restart unless-stopped -p 8087:80 nginx:alpine
docker kill web9
sleep 3
docker ps --filter name=web9
# 预期：又起来了（unless-stopped 会自动重启）
```

`always` 与 `unless-stopped` 的区别：后者在你手动 `stop` 之后不会自己再起，更适合"我停它就得停"的场景。

## 三、动手 B：把容器本身收紧

### 第 1 步：非 root 运行

```bash
docker run -d --name web10 --user 10001:10001 -p 8088:80 nginx:alpine
docker exec web10 id
# 预期：uid=10001 gid=10001 —— 但 nginx 可能因无法写 /var/cache/nginx 而报错
docker logs web10 | tail -3
```

这说明：**换非 root 不只是加参数，镜像里目录属主也要对**。正确做法是在 Dockerfile 里建用户并 chown：

```dockerfile
FROM nginx:alpine
RUN adduser -D -u 10001 appuser && \
    chown -R appuser:appuser /var/cache/nginx /var/run /usr/share/nginx/html
USER appuser
```

### 第 2 步：只读根文件系统

```bash
docker run -d --name web11 -p 8089:80 \
  --read-only --tmpfs /var/cache/nginx --tmpfs /var/run \
  nginx:alpine
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8089
# 预期：200
docker exec web11 sh -c 'touch /hack.txt' 2>&1 | tail -1
# 预期：Read-only file system —— 攻击者写不进 webshell
```

`--read-only` 会让所有写操作失败，所以要给真正需要写的目录挂 `tmpfs`（内存盘，重启即清）。

### 第 3 步：去掉多余的内核能力

```bash
docker run --rm --cap-drop ALL alpine sh -c 'id && echo ok'
# 预期：仍能运行（普通操作不需要额外能力）
docker run --rm --cap-drop ALL alpine sh -c 'mount -t tmpfs none /mnt' 2>&1 | tail -1
# 预期：Operation not permitted —— 没有 CAP_SYS_ADMIN 就挂不了盘
```

默认 Docker 给容器约 14 项能力，绝大多数业务一个都不需要。需要绑定 80 端口的老镜像才要 `--cap-add NET_BIND_SERVICE`。

### 第 4 步：禁止提权

```bash
docker run --rm --security-opt no-new-privileges alpine sh -c 'echo ok'
# 预期：ok
```

`no-new-privileges` 阻止 setuid 程序提权，成本几乎为零，建议默认加上。

### 第 5 步：检查一个容器的完整安全姿态

```bash
docker run -d --name sec-check --memory 256m --cpus 1 --pids-limit 200 \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --user 10001:10001 alpine sleep 3600
docker inspect sec-check --format '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}'
# 预期：逐项打印你设的值，用来核对"以为设了其实没设"
```

### 第 6 步：写进 Compose（别每次手敲）

```yaml
services:
  web:
    image: nginx:alpine
    user: "10001:10001"
    read_only: true
    tmpfs:
      - /var/cache/nginx
      - /var/run
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 256M
    pids_limit: 200
```

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器反复退出，码 137 | 内存超限被 OOM | `inspect` 的 `OOMKilled`、`docker stats` |
| 应用 CPU 跑满但容器只用一半 | `--cpus` 限制生效 | `docker stats` 的 CPU% |
| `Read-only file system` | 开了 `--read-only` 但没挂可写目录 | 补 `--tmpfs` 或挂卷 |
| 非 root 后启动失败 | 镜像内目录属主仍是 root | `docker exec ls -ld /var/cache/nginx` |
| `Operation not permitted` | 能力被 drop | 按需 `--cap-add` |
| 端口 80 绑不上 | 非 root 无法绑 <1024 | `--cap-add NET_BIND_SERVICE` 或容器内换 8080 |
| `fork: Resource temporarily unavailable` | `pids-limit` 太小 | 调整 `--pids-limit` |

## 五、五个坑

1. **以为容器里 root 无害**
   现象：挂载宿主目录后，容器内 root 直接改宿主文件。
   怎么避免：非 root 运行，敏感目录不挂或只读挂。

2. **只设 `-m` 不设 `--memory-swap`**
   现象：内存超了去用 swap，性能雪崩。
   怎么避免：`--memory` 与 `--memory-swap` 一起设（相等即禁用 swap）。

3. **开 `--read-only` 却没给 nginx 缓存目录**
   现象：容器起来就退出。
   怎么避免：先 `docker logs` 看哪个路径写失败，再挂 tmpfs。

4. **为了跑起来就 `--privileged`**
   现象：容器几乎等同宿主 root。
   怎么避免：按需 `--cap-add`，绝不用 privileged。

5. **只在 run 时加限制，没写进 Compose/K8s**
   现象：换台机器重新起，限制全丢。
   怎么避免：限制写进编排文件，作为基线。

## 六、本章要点与练习

**要点**

- 容器默认 root、默认可写、默认带能力，三项都要主动收紧。
- 内存 + swap + pids 三件套一起设；137 与 OOMKilled 是配套线索。
- 非 root 要同时改镜像内目录属主。
- `--read-only` 必须配 tmpfs/卷，否则起不来。
- 安全参数写进 Compose，别靠手敲。

**练习**

1. 用 `--memory 64m` 跑一个 128MB 的内存分配程序，从 `inspect` 取 OOMKilled 与退出码。
2. 把 nginx 改成 `--read-only` + 两个 tmpfs，`curl` 验证 200，并尝试写文件确认被拒。
3. 写一份 compose 基线（非 root、只读根、cap_drop、pids_limit），起服务后逐项用 `inspect` 核对。
