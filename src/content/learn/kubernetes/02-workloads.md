---
title: 第 2 章 · Pod 与工作负载：为什么不是"直接跑容器"（手把手）
module: 入门篇
summary: 先弄懂 Pod 为什么要包一层、三种控制器各管什么，再动手做副本、滚动更新、回滚和 StatefulSet 稳定标识。
minutes: 70
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **集群**：有一个能用的集群（本地 kind / minikube，或云上托管 K8s），`kubectl get nodes` 能看到 `Ready`
- **kubectl**：已配置好 context，`kubectl config current-context` 有输出
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/) 已用 kind 起过集群

**还没有集群？** 两种方式：

- **本机（推荐练习）**：装 Docker 后 `kind create cluster --name lab`，5 分钟起一个。
- **云上**：用云厂商托管 K8s，把 kubeconfig 放到 `~/.kube/config`。

> 本章命令在 kind 单节点集群上验证；多节点集群的差异会在小节里注明。

## 一、先弄懂：Pod 与容器的关系

**Pod 是最小调度单元，一个 Pod 里可以有多个容器，它们共享网络命名空间和存储卷**：

- 共享同一个 IP 和一个端口空间 → 同 Pod 内容器用 `localhost` 互访；
- 共享挂载的卷；
- 一起被调度到同一节点，一起生一起死。

**为什么要包这一层？** 因为真实应用常有"主容器 + 辅助容器"：

| 模式 | 辅助容器做什么 | 例子 |
| --- | --- | --- |
| sidecar | 增强主容器（代理、日志收集） | istio-proxy、fluent-bit |
| initContainer | 主容器启动**前**跑完就退出 | 等数据库就绪、拉配置、改权限 |
| ambassador | 代理对外访问 | 本地代理连外部服务 |

`initContainer` 的语义要记死：**按顺序串行执行，全部成功才启动主容器；失败则按 restartPolicy 重试。**

## 二、先弄懂：三种控制器

| 控制器 | 管什么 | 适用 | 关键特性 |
| --- | --- | --- | --- |
| Deployment | 无状态副本 | Web、API | 滚动更新、回滚、扩缩 |
| StatefulSet | 有状态副本 | 数据库、消息队列 | 稳定网络标识、有序启停、专属 PVC |
| DaemonSet | 每节点一份 | 日志采集、网络插件 | 节点增减自动跟随 |
| Job / CronJob | 跑完即止 | 批处理、定时任务 | 成功即完成 |

**选择口诀**：能无状态就别用 StatefulSet；要在每个节点都跑就用 DaemonSet；一次性的用 Job。

## 三、动手 A：Deployment 三副本

### 第 1 步：写清单

```bash
mkdir -p ~/k8s-lab && cd ~/k8s-lab
cat > deploy.yaml <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: nginx:1.27-alpine
          ports:
            - containerPort: 80
          resources:
            requests: { cpu: "50m", memory: "64Mi" }
            limits:   { cpu: "200m", memory: "128Mi" }
EOF
kubectl apply -f deploy.yaml
# 预期：deployment.apps/web created
kubectl rollout status deploy/web
# 预期：deployment "web" successfully rolled out
kubectl get pods -l app=web -o wide
# 预期：3 个 Pod，Running，分布在不同节点（kind 单节点则同节点）
```

### 第 2 步：看清三层关系

```bash
kubectl get deploy,rs,pod -l app=web
# 预期：Deployment web → ReplicaSet web-xxxxxxxx → 3 个 Pod
```

**这三层必须分清**：Deployment 管版本，ReplicaSet 管副本数，Pod 干活。每次改镜像会新建一个 ReplicaSet，旧的留着以便回滚。

### 第 3 步：扩容与缩容

```bash
kubectl scale deploy/web --replicas=5
kubectl get pod -l app=web --no-headers | wc -l
# 预期：5
kubectl scale deploy/web --replicas=2
# 预期：很快降到 2
```

真实环境更推荐改 YAML 里的 `replicas` 再 apply，避免"集群里的值和文件不一致"。

## 四、动手 B：滚动更新与回滚

### 第 1 步：改镜像触发滚动

```bash
kubectl set image deploy/web web=nginx:1.28-alpine
kubectl rollout status deploy/web
# 预期：Waiting for deployment ... rollout 完成后 successfully rolled out
kubectl rollout history deploy/web
# 预期：REVISION 1、2 两条
```

滚动过程中旧 Pod 逐渐减少、新 Pod 逐渐就绪，**服务不中断**（前提是探针配好、副本 ≥2）。

### 第 2 步：回滚

```bash
kubectl rollout undo deploy/web
kubectl rollout status deploy/web
kubectl get deploy web -o jsonpath='{.spec.template.spec.containers[0].image}'; echo
# 预期：nginx:1.27-alpine
```

**注意**：`undo` 默认回上一个版本，`--to-revision=1` 可指定；回滚本身也是一次新的滚动发布。

### 第 3 步：暂停与恢复（灰度小技巧）

```bash
kubectl rollout pause deploy/web
kubectl set image deploy/web web=nginx:1.28-alpine
kubectl get pods -l app=web   # 预期：还没变
kubectl rollout resume deploy/web
kubectl rollout status deploy/web
```

## 五、动手 C：StatefulSet 的"稳定"到底稳在哪

```yaml
apiVersion: v1
kind: Service
metadata:
  name: db-headless
spec:
  clusterIP: None
  selector: { app: db }
  ports: [{ port: 3306 }]
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
spec:
  serviceName: db-headless
  replicas: 2
  selector:
    matchLabels: { app: db }
  template:
    metadata:
      labels: { app: db }
    spec:
      containers:
        - name: mysql
          image: mysql:8.0
          env:
            - name: MYSQL_ROOT_PASSWORD
              valueFrom:
                secretKeyRef: { name: db-secret, key: root }
```

```bash
kubectl create secret generic db-secret --from-literal=root=change-me
kubectl apply -f sts.yaml
kubectl get pod -l app=db -w
# 预期：db-0 先 Running 且 Ready，db-1 才开始创建
kubectl get pvc
# 预期：每个副本一个 PVC（需先有 StorageClass 或手动 PV）
```

三条"稳定"：

1. **名字稳定**：`db-0`、`db-1`，重启后名字不变；
2. **网络稳定**：配合 headless Service，`db-0.db-headless` 可解析；
3. **存储稳定**：每个序号绑定自己的 PVC，重建后还挂原来那块。

## 六、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 滚动更新卡住不结束 | 新 Pod 一直没 Ready | `describe` 看探针；`rollout undo` 先回滚 |
| 副本数不到期望 | 资源不足/污点/亲和性 | `describe pod` 看 Events |
| StatefulSet 只起了 db-0 | db-0 未 Ready，按序等待 | 先修 db-0，别急着扩 |
| PVC 一直 Pending | 没有可用 PV 或 StorageClass | `describe pvc` 看 Provisioning 事件 |
| DaemonSet 少一个节点 | 该节点有污点或不可调度 | `describe ds` 看 desired/current |
| `kubectl scale` 后又变回去 | 有 HPA 或 GitOps 在覆盖 | 检查 HPA 与同步源 |

## 七、五个坑

1. **改 Deployment 的 selector**
   现象：apply 报 `selector is immutable`。
   怎么避免：selector 一旦创建不可改，改标签就删了重建。

2. **没有探针就上线**
   现象：滚动更新把流量打到还没起来的 Pod。
   怎么避免：readinessProbe 必备。

3. **用 StatefulSet 跑无状态服务**
   现象：扩缩慢、PVC 一堆。
   怎么避免：无状态一律 Deployment。

4. **直接 `kubectl edit` 改线上**
   现象：文件和集群不一致，下次 apply 覆盖回去。
   怎么避免：改文件 + apply，Git 作唯一来源。

5. **回滚后忘记查实际镜像**
   现象：以为回滚了其实没有。
   怎么避免：`jsonpath` 打出 image 确认。

## 八、本章要点与练习

**要点**

- Pod 是多容器共享网络与卷的最小单元；initContainer 串行前置，sidecar 并行增强。
- Deployment → ReplicaSet → Pod 三层，改镜像产生新 RS 以便回滚。
- 滚动更新与回滚都是声明式操作，undo 也是一次发布。
- StatefulSet 的稳定 = 名字 + 网络标识 + 专属 PVC，代价是有序启动。
- DaemonSet 每节点一份，Job 跑完即止。

**练习**

1. 用 Deployment 起 3 副本，改镜像、看 RS 变化、`undo` 回滚，逐步记录。
2. 写一个带 initContainer 的 Pod，让 init 容器等一个 Service 可解析后再启动主容器。
3. 用 StatefulSet + headless Service 起两个副本，验证 `db-0.db-headless` 可解析、名字重启不变。
