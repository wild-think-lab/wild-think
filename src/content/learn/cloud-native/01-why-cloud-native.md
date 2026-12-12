---
title: 云原生到底在解决什么问题（手把手）
module: 入门篇
summary: 从"上线要手工改配置、挂一台机器就得半夜爬起来"讲起，先讲清弹性、自愈、标准化交付、可观测四项能力分别对应什么痛点，再动手用一个最小集群把"删掉容器它会自己回来、改个副本数它就扩容"亲手演示一遍。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章要起一个单节点集群。**没有 Docker 也能做**——用 k3s 原生安装（第 1 步给出的 B 路线）。

| 系统 | 路线 A：Docker + kind | 路线 B：k3s（免 Docker） |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y docker-ce`（官方仓库） | `curl -sfL https://get.k3s.io \| sh -` |
| Rocky 8 / Alma 8 | 同上（先把 `podman` 卸载或别混用） | 同上 |
| CentOS 7 | **Docker CE 装不上**（glibc 2.17 太老）→ 必须走 B | `curl -sfL https://get.k3s.io \| sh -` |
| Ubuntu 22.04/24.04 | `apt install -y docker.io` 或官方源 | 同上 |
| Debian 12 | `apt install -y docker.io` | 同上 |
| 资源要求 | 2 核 4G 起 | 2 核 2G 起 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 2 核 4GB | 单节点集群最低 |
| 20GB 磁盘 | 镜像 + 数据 |
| 能联网 | 拉镜像 |

```bash
# 先确认走哪条路线
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  echo "路线 A 可用：docker 已就绪"
else
  echo "Docker 不可用 → 走路线 B（k3s）"
fi
free -h | head -2; nproc
# 预期：打印路线判断 + 内存/核数
mkdir -p ~/cn-lab && cd ~/cn-lab
```

## 一、先弄懂：四项能力对应四个痛点

### 痛点 → 能力

| 传统痛点 | 云原生能力 | 具体手段 |
| --- | --- | --- |
| 流量涨了要买机器、装环境 | 弹性 | 副本数/自动扩缩容 |
| 进程挂了等人重启 | 自愈 | 探针 + 重启策略 |
| 每台机器环境都不一样 | 标准化交付 | 镜像 |
| 出问题只能 `tail -f` | 可观测 | 指标/日志/追踪 |

### 一个 Pod 的一生

```text
镜像拉取 → 创建容器 → 启动探针 → 就绪探针通过 → 接流量
   ↓ 挂了
容器退出 → 按 restartPolicy 重启（自愈）
   ↓ 整台节点挂了
控制器在其他节点重建 Pod（调度）
```

### 哪些场景不该上

| 场景 | 原因 |
| --- | --- |
| 单机小工具、月活几百 | 复杂度远超收益 |
| 强状态、强本地盘 | 迁移成本高 |
| 团队没人会 k8s | 出事没人救 |
| 有合规要求必须物理隔离 | 另说 |

## 二、动手 A：起一个最小集群

### 第 1 步：路线 A（Docker + kind）

```bash
docker version --format '{{.Server.Version}}'
# 预期：输出 24.x / 25.x 等版本号

# kind：单二进制，直接下
curl -Lo ./kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64
chmod +x ./kind
sudo mv ./kind /usr/local/bin/kind
kind version
# 预期：kind v0.23.0

kind create cluster --name lab --wait 120s
kubectl get nodes
# 预期：lab-control-plane   Ready
```

### 第 2 步：路线 B（k3s，不需要 Docker）

```bash
curl -sfL https://get.k3s.io | INSTALL_K3S_EXEC="--disable traefik" sh -
sudo systemctl status k3s --no-pager | head -5
sudo k3s kubectl get nodes
mkdir -p ~/.kube && sudo cp /etc/rancher/k3s/k3s.yaml ~/.kube/config && sudo chown $USER ~/.kube/config
kubectl get nodes
# 预期：单节点 Ready（k3s 自带 containerd，无需 Docker）
```

**CentOS 7 注意**：内核 3.10 需要 `--disable-agent`? 不需要，但要确认 `br_netfilter`：

```bash
sudo modprobe br_netfilter
lsmod | grep br_netfilter
# 预期：有输出（k3s 安装脚本也会自己检查并提示）
```

### 第 3 步：确认集群真的能跑东西

```bash
kubectl run hello --image=nginx:1.27-alpine --port=80
kubectl wait --for=condition=Ready pod/hello --timeout=120s
kubectl get pod hello -o wide
kubectl get pod hello -o jsonpath='{.status.podIP}'; echo
# 预期：Running；打印出 Pod IP
```

| 对象 | 作用 |
| --- | --- |
| Node | 一台机器 |
| Pod | 最小调度单位（1..N 个容器） |
| Deployment | 管副本数与滚动更新 |
| Service | 给 Pod 一个稳定入口 |

## 三、动手 B：亲眼看"自愈"和"弹性"

### 第 1 步：删掉 Pod，看它自己回来（自愈）

```bash
kubectl create deployment web --image=nginx:1.27-alpine --replicas=2
kubectl wait --for=condition=Available deploy/web --timeout=120s
kubectl get pods -l app=web
# 预期：2 个 Running

POD=$(kubectl get pods -l app=web -o jsonpath='{.items[0].metadata.name}')
echo "删除 $POD"
kubectl delete pod $POD
sleep 8
kubectl get pods -l app=web
# 预期：仍是 2 个（新 Pod 名字不同）—— 这就是控制器在"补齐副本数"
```

### 第 2 步：改副本数，看它扩容（弹性）

```bash
kubectl scale deploy/web --replicas=5
kubectl rollout status deploy/web --timeout=90s
kubectl get pods -l app=web --no-headers | wc -l
# 预期：5

kubectl scale deploy/web --replicas=1
sleep 5
kubectl get pods -l app=web --no-headers | wc -l
# 预期：1（缩容是"删多余的"，不是"改小容器"）
```

### 第 3 步：滚动更新与回滚（标准化交付）

```bash
kubectl set image deploy/web nginx=nginx:1.26-alpine
kubectl rollout status deploy/web --timeout=120s
kubectl get deploy web -o jsonpath='{.spec.template.spec.containers[0].image}'; echo
# 预期：nginx:1.26-alpine

kubectl rollout undo deploy/web
kubectl rollout status deploy/web --timeout=120s
kubectl get deploy web -o jsonpath='{.spec.template.spec.containers[0].image}'; echo
# 预期：回到 nginx:1.27-alpine
```

| 能力 | 命令证据 |
| --- | --- |
| 自愈 | `delete pod` 后副本数不变 |
| 弹性 | `scale` 后 Pod 数变化 |
| 版本管理 | `set image` + `rollout undo` |
| 声明式 | 改 YAML → `apply`，系统自己收敛 |

### 第 4 步：用声明式 YAML 重做一遍（生产写法）

```bash
cat > web.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-yaml
spec:
  replicas: 2
  selector:
    matchLabels: {app: web-yaml}
  template:
    metadata:
      labels: {app: web-yaml}
    spec:
      containers:
        - name: nginx
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
          resources:
            requests: {cpu: 50m, memory: 64Mi}
            limits: {cpu: 200m, memory: 128Mi}
---
apiVersion: v1
kind: Service
metadata:
  name: web-yaml
spec:
  selector: {app: web-yaml}
  ports: [{port: 80, targetPort: 80}]
YAML
kubectl apply -f web.yaml
kubectl rollout status deploy/web-yaml --timeout=120s
kubectl get svc web-yaml
# 预期：deployment 与 service 创建成功
```

## 四、动手 C：把"可观测"这一步补上

### 第 1 步：看容器日志与事件

```bash
kubectl logs -l app=web-yaml --tail=5
kubectl get events --sort-by=.lastTimestamp | tail -5
# 预期：能看到 nginx 访问日志与最近的调度/拉镜像事件
```

### 第 2 步：故意制造故障并读事件

```bash
kubectl run broken --image=nginx:not-exist-tag --restart=Never
sleep 10
kubectl describe pod broken | grep -A3 -E 'Events|Failed' | head -12
kubectl get pod broken
# 预期：ImagePullBackOff / ErrImagePull；事件里有 "Failed to pull image"
```

| 状态 | 含义 | 先看 |
| --- | --- | --- |
| Pending | 没调度上 | `describe` 的 Events |
| ImagePullBackOff | 拉不到镜像 | 镜像名/tag/仓库权限 |
| CrashLoopBackOff | 起来就退出 | `logs --previous` |
| Running 但没流量 | 就绪探针没过 | `describe` 的 Readiness |

### 第 3 步：对照"传统部署"的差别

| 动作 | 传统 | 云原生 |
| --- | --- | --- |
| 扩容 | 买机器 + 装环境 + 改 nginx | `kubectl scale` |
| 挂进程 | 人肉重启 | 自动重启 |
| 回滚 | 找上一版包 | `rollout undo` |
| 排障 | 登机器 `tail` | `logs`/`describe`/事件 |

```bash
echo "结论：云原生把'运维动作'变成了'声明期望状态'，控制器负责收敛。"
# 预期：打印结论
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod 一直 Pending | 资源不足/污点/亲和 | `describe` Events |
| 删了 Pod 没重建 | 不是控制器管的（裸 Pod） | 是否 Deployment |
| 扩缩容后流量没变 | Service selector 不匹配 | `kubectl get ep` |
| 滚动更新卡住 | 新版本起不来 | `rollout status` + `logs` |
| 集群起不来（CentOS 7） | 内核/防火墙 | `journalctl -u k3s` |
| `kubectl` 连不上 | kubeconfig 没配 | `KUBECONFIG` 环境变量 |

## 六、五个坑

1. **直接 `kubectl run` 裸 Pod**
   现象：删了就没了，没有自愈。
   怎么避免：生产只用 Deployment/StatefulSet。

2. **忘了设 resources**
   现象：一个 Pod 把节点吃满，其他 Pod 被驱逐。
   怎么避免：requests/limits 必填。

3. **CentOS 7 硬装 Docker CE**
   现象：`yum install docker-ce` 报依赖冲突。
   怎么避免：走 k3s 或升系统。

4. **Service 选不到 Pod**
   现象：`Endpoints` 为空。
   怎么避免：核对 `selector` 与 Pod `labels`。

5. **把"能跑"当"上好生产"**
   现象：没探针、没资源限制、没日志采集。
   怎么避免：上生产前过一遍检查清单。

## 七、本章要点与练习

**要点**

- 云原生四项能力：弹性、自愈、标准化交付、可观测；
- 声明式 + 控制器 = 期望状态收敛；
- 自愈只对"控制器管理的对象"生效；
- CentOS 7 上 Docker CE 装不上，k3s 是可行替代；
- 不该上的场景要敢说"不上"。

**练习**

1. 把 `web.yaml` 的 `replicas` 改成 3，`apply` 后确认 Pod 数。
2. 给 Deployment 加 `livenessProbe`（httpGet /），故意让它失败并观察重启。
3. 用 `kubectl get ep` 验证 Service 是否正确选中 Pod。
4. 在 k3s 上执行 `kubectl top nodes`（需 metrics-server），记录是否需要额外安装。
5. 用三句话向非技术同事解释"自愈"。
