---
title: 第 10 章 · 从单机到编排：Compose 之后往哪走（手把手判断）
module: 熟练篇
summary: 先列出单机 Compose 的四个天花板，再用三条命令量出你的真实规模，最后给 Compose→K8s 的对照表与最小迁移步骤。
minutes: 55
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

## 一、先弄懂：编排到底在替你做什么

**一句话**：Compose 管"一台机器上的几个容器"，编排管"一群机器上的几百个容器"——它多了四件事：**调度（放哪台）、自愈（挂了重起、换机器）、扩缩（3 个变 10 个）、发布（不中断地换版本）**。

**单机 Compose 的四个天花板**：

| 天花板 | 具体表现 | 到这一步就该换 |
| --- | --- | --- |
| 单点 | 机器挂了，全部服务一起挂 | 业务不能接受整机故障 |
| 不能横向扩 | `--scale` 只能在同机加副本，端口还抢 | 单机 CPU/内存到 70% 以上 |
| 没有自愈到别的机器 | 容器挂了只能在本机重启 | 需要"节点故障自动迁移" |
| 发布靠手 | `up -d` 会短暂中断，回滚靠 tag | 需要滚动/灰度、可回滚 |

**先量化，再决定**。三条命令看清现状：

```bash
docker stats --no-stream
# 看单机 CPU/内存是否长期 >70%
docker ps --format '{{.Names}}' | wc -l
# 容器数量；超过 20–30 个，单机管理成本明显上升
uptime
# load average 持续高于核数，说明该扩了
```

## 二、动手：Compose → K8s 的概念对照

先建立映射，别一上来背 API：

| Compose | Kubernetes | 说明 |
| --- | --- | --- |
| `services.web` | `Deployment` + `Pod` | Deployment 管副本，Pod 是最小运行单元 |
| `ports: 8080:80` | `Service`（ClusterIP/NodePort）+ `Ingress` | Service 给稳定虚拟 IP，Ingress 管七层域名 |
| `volumes:` | `PersistentVolumeClaim` | 存储要声明容量与访问模式 |
| `.env` | `ConfigMap` / `Secret` | 配置与密钥分开 |
| `healthcheck` | `readinessProbe` / `livenessProbe` | 前者决定是否接流量，后者决定是否重启 |
| `depends_on` | 无直接对应 | 用探针 + 重试替代，不要指望启动顺序 |
| `deploy.resources.limits` | `resources.requests/limits` | requests 影响调度，limits 影响上限 |

**最容易踩的认知差**：Compose 的 `depends_on` 在 K8s 里没有对等物。K8s 假设"任何依赖随时可能不在"，所以应用必须自己重试。

## 三、动手：把一份 Compose 转成 K8s 清单

### 第 1 步：先装工具（实验机）

```bash
# kompose 能把 compose 文件转成基础 manifest，适合起步参考
curl -L https://github.com/kubernetes/kompose/releases/latest/download/kompose-linux-amd64 -o /usr/local/bin/kompose
chmod +x /usr/local/bin/kompose
kompose version
# 预期：打印版本号
```

### 第 2 步：转换并检查

```bash
mkdir -p ~/k8s-lab && cd ~/k8s-lab
cp ~/compose-lab/compose.yaml .
kompose convert
# 预期：生成 web-deployment.yaml、web-service.yaml、cache-deployment.yaml 等
ls
```

**注意**：kompose 只做机械转换，`depends_on`、健康检查、资源限制经常需要手工补。把它当"草稿生成器"，不要当"迁移工具"。

### 第 3 步：手工补齐四件事

```yaml
# 以 web 为例，至少要补
spec:
  replicas: 2
  template:
    spec:
      containers:
        - name: web
          image: 10.0.0.10:5000/app/web:v1
          ports: [{ containerPort: 80 }]
          resources:
            requests: { cpu: "100m", memory: "128Mi" }
            limits:   { cpu: "500m", memory: "256Mi" }
          readinessProbe:
            httpGet: { path: /, port: 80 }
            initialDelaySeconds: 5
          livenessProbe:
            httpGet: { path: /, port: 80 }
            initialDelaySeconds: 20
```

四件事：副本数、资源 requests/limits、readiness、liveness。**没有 requests，调度器就是瞎的；没有 readiness，流量会打到还没起来的 Pod。**

### 第 4 步：验证清单（不集群也能查）

```bash
# 有 kubectl 时
kubectl apply --dry-run=client -f web-deployment.yaml
# 预期：deployment.apps/web created (dry run)
```

## 四、判据表：到底该选哪个

| 你的情况 | 建议 | 原因 |
| --- | --- | --- |
| 单机、日活低、团队 1–2 人 | 继续 Compose | 运维成本最低 |
| 2–3 台机器、要简单扩缩 | Docker Swarm 或云托管容器 | 学习曲线平缓 |
| 多团队、要 RBAC/灰度/生态 | Kubernetes | 生态完整，但要有专人 |
| 已经在云上、不想管节点 | 托管 K8s（ACK/TKE/EKS） | 控制面托管，省心 |
| 只是定时任务/批处理 | 直接 cron + 容器 | 不需要编排 |

**不要为了"技术先进"上 K8s**：一个 3 人团队维护自建 K8s，通常会把 30% 精力花在集群本身。

## 五、五个坑

1. **把 `depends_on` 直接翻译成启动顺序**
   现象：迁移后应用启动即崩。
   怎么避免：应用侧重试 + 探针，K8s 里没有"等它就绪"的启动顺序。

2. **不写 requests 就上线**
   现象：调度不均，某节点被压死。
   怎么避免：requests 按实测 P95 设，limits 留 1.5–2 倍余量。

3. **把 Compose 的 `latest` 搬过去**
   现象：滚动更新时新旧节点镜像不一致。
   怎么避免：用 digest 或语义化 tag。

4. **以为 kompose 转完就能跑**
   现象：缺探针、缺资源、缺 Secret。
   怎么避免：转换后按本章第 3 步逐项补齐。

5. **自建 K8s 却不做备份与升级预案**
   现象：etcd 坏了整个集群起不来。
   怎么避免：etcd 定期快照，升级先在测试集群演练。

## 六、本章要点与练习

**要点**

- 编排多出四件事：调度、自愈、扩缩、发布。
- 换之前先量化：CPU/内存、容器数、load。
- Compose 与 K8s 的映射要背下来：service→Deployment+Service、healthcheck→两种探针。
- K8s 没有 depends_on，靠重试与探针。
- kompose 只生成草稿，探针/资源/密钥必须手工补。

**练习**

1. 用 `docker stats` 与 `uptime` 给你的实验机做一次"是否需要编排"的判断，写出依据。
2. 用 kompose 转换第 5 章的 compose 文件，列出它漏掉的四项并补上。
3. 画一张你自己的服务从 Compose 迁到 K8s 的分步计划（镜像仓库 → 清单 → 探针 → 发布）。
