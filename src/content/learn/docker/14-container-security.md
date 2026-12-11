---
title: 第 14 章 · 容器安全加固：从 root 到最小权限（手把手）
module: 进阶篇
summary: 先理解 root 与 Capability 的风险，再按非 root 运行、收敛能力、只读根、no-new-privileges、扫描镜像五步逐项加固，每步验证。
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

## 一、先弄懂：容器里的 root 有多危险

容器不是虚拟机，**共享宿主机内核**。所以容器里的 root 一旦逃逸或挂载了宿主目录，后果就是宿主机 root。

三个必须理解的概念：

| 概念 | 白话解释 | 风险 |
| --- | --- | --- |
| Capability | 把 root 的超级权限切成几十份 | 默认给 14 项，含 `CAP_NET_RAW`、`CAP_CHOWN` 等 |
| `--privileged` | 几乎给全部能力 + 访问所有设备 | 等同宿主机 root，**生产禁用** |
| user namespace | 容器内 root 映射到宿主普通用户 | 默认未启用，需 dockerd 配置 |

**先看自己现在的容器有多松：**

```bash
docker run --rm alpine sh -c 'id'
# 预期：uid=0(root) —— 默认就是 root
docker run --rm alpine sh -c 'cat /proc/1/status | grep CapEff'
# 预期：CapEff 一大串十六进制，说明能力没收敛
```

## 二、动手 A：非 root 运行

### 第 1 步：Dockerfile 里建用户

```dockerfile
FROM nginx:1.27-alpine
RUN addgroup -S app && adduser -S -G app app \
 && chown -R app:app /var/cache/nginx /var/run /usr/share/nginx/html
USER app
```

```bash
docker build -t web:nonroot .
docker run -d --name nonroot -p 8095:8080 web:nonroot
docker exec nonroot id
# 预期：uid=100(app) gid=101(app)
```

**坑**：nginx 默认监听 80，非 root 不能绑 <1024 端口。要么改监听 8080，要么给 `CAP_NET_BIND_SERVICE`。推荐改端口。

### 第 2 步：运行时再兜一层

```bash
docker run --rm --user 1000:1000 alpine id
# 预期：uid=1000 gid=1000
```

镜像里没声明 USER 时，运行时用 `--user` 强制，是最后一道保险。

## 三、动手 B：收敛能力

```bash
docker run -d --name capdrop \
  --cap-drop=ALL --cap-add=NET_BIND_SERVICE \
  -p 8096:80 nginx:alpine
docker exec capdrop sh -c 'grep CapEff /proc/1/status'
# 预期：CapEff 变成很小的值（只剩 NET_BIND_SERVICE 对应位）
```

原则：**先 `--cap-drop=ALL`，按需 `--cap-add` 一项一项加**。ping 需要 `NET_RAW`，改文件属主需要 `CHOWN` —— 用到才加。

验证某项能力是否真的没了：

```bash
docker run --rm --cap-drop=ALL alpine sh -c 'ping -c1 127.0.0.1' 
# 预期：Operation not permitted（缺少 NET_RAW）
```

## 四、动手 C：只读根 + 禁止提权

```bash
docker run -d --name ro \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --tmpfs /var/cache/nginx:rw,size=32m \
  --tmpfs /var/run:rw,size=8m \
  --security-opt no-new-privileges:true \
  -p 8097:80 nginx:alpine
docker exec ro sh -c 'touch /test 2>&1'
# 预期：Read-only file system
docker exec ro sh -c 'touch /tmp/ok && echo ok'
# 预期：ok
```

**关键**：只读根必须给需要写的路径挂 tmpfs，否则应用起不来。这就是为什么先看日志报什么"无法写入"。

`no-new-privileges` 阻止 setuid 程序提权，成本为零，建议全量开启。

## 五、动手 D：扫描镜像

```bash
# 用 trivy（一次性容器跑，不污染本机）
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
  aquasec/trivy:latest image --severity HIGH,CRITICAL web:nonroot
# 预期：列出漏洞清单；无高危则显示 0
```

判据：**HIGH/CRITICAL 必须清零再上线**；MEDIUM 可排期；扫描结果要跟镜像 digest 绑定存档。

## 六、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 非 root 后 nginx 起不来 | 监听 80 端口无权限 | 改 8080 或加 `NET_BIND_SERVICE` |
| 只读根后应用崩溃 | 需要写日志/缓存目录 | 对应路径挂 tmpfs |
| `--privileged` "为了省事" | 惯性问题 | 一律改成 cap-add 精确授权 |
| 扫描全绿但仍有风险 | 只看 CVE，不看配置 | 同时做 cap/root/只读检查 |
| 容器内能 ping 外网 | 默认有 `NET_RAW` | `--cap-drop=ALL` 后按需加 |

## 七、五个坑

1. **只改 Dockerfile 的 USER，运行时不校验**
   现象：以为非 root，实际以 root 跑。
   怎么避免：`docker exec <c> id` 作为验收项。

2. **为了挂载设备用 `--privileged`**
   现象：容器可读写宿主磁盘。
   怎么避免：只加 `--device`，不要全开。

3. **只读根不给 tmpfs**
   现象：反复重启，日志报 permission denied。
   怎么避免：先跑一遍看报错路径，再逐一挂载。

4. **secret 用环境变量传**
   现象：`docker inspect` 直接能看到。
   怎么避免：secrets 文件挂载（见第 13 章）。

5. **扫描只在 CI 跑，不看结果**
   现象：高危漏洞带病上线。
   怎么避免：HIGH/CRITICAL 设为流水线门禁。

## 八、本章要点与练习

**要点**

- 容器共享宿主内核，容器 root 的风险接近宿主 root。
- 加固五步：非 root、cap-drop ALL、只读根 + tmpfs、no-new-privileges、镜像扫描。
- `--privileged` 生产禁用。
- 非 root 监听 <1024 端口要改端口或精确加能力。
- 扫描结果与 digest 一起存档。

**练习**

1. 把一个 root 运行的镜像改成非 root，记录需要改的目录权限。
2. 用 `--cap-drop=ALL` 起一个服务，逐个加回能力直到能跑，列清单。
3. 开启只读根，用日志找出所有需写路径并挂 tmpfs。
4. 跑一次 trivy，把 HIGH 项列出并给出修复方案。
