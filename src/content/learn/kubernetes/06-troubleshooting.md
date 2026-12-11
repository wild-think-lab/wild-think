---
title: 第 6 章 · 排障五步法：Pod 起不来怎么查（手把手十个故障）
module: 入门篇
summary: 固定"状态→事件→日志→进容器→查下层"五步，配十个可真实现场的故障单，每个给命令、预期输出与修复动作。
minutes: 80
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

## 一、先弄懂：Pod 的状态就是线索

| 状态 | 含义 | 下一步 |
| --- | --- | --- |
| `Pending` | 没被调度或卷没准备好 | `describe` 看 Events |
| `ContainerCreating` | 正在拉镜像/挂卷/建网络 | 等，超过 2 分钟就查 |
| `Running` 但 `READY 0/1` | 进程在但探针没过 | `describe` 看探针失败 |
| `CrashLoopBackOff` | 反复崩溃，k8s 在退避重试 | `logs --previous` |
| `ImagePullBackOff` / `ErrImagePull` | 镜像拉不到 | 核对地址/认证/网络 |
| `Terminating` 卡住 | finalizer 或卷卸载卡住 | `describe`、`get pod -o yaml` |
| `Evicted` | 节点资源不足被驱逐 | `describe` 看 reason |

**看懂 RESTARTS 和 AGE** 同样重要：`RESTARTS 12 (3m ago)` 说明它一直在崩，`AGE 2d` 说明不是刚发布引起。

## 二、五步法（顺序固定）

```bash
# 1 状态
kubectl get pod <pod> -o wide
# 2 事件
kubectl describe pod <pod> | sed -n '/Events/,$p'
# 3 日志（当前 + 上一次崩溃）
kubectl logs <pod> --tail=50
kubectl logs <pod> --previous --tail=50
# 4 进容器（如果还能进）
kubectl exec -it <pod> -- sh
# 5 查下层：节点、卷、网络、配额
kubectl get node <node>
kubectl get events --sort-by=.lastTimestamp | tail -20
```

**第 5 步经常被跳过**，但很多"Pod 问题"其实是节点 NotReady、PVC 没绑、配额满了。

## 三、十个故障现场

### 现场 1：镜像名写错

```bash
kubectl run t1 --image=nginx:ngix-typo
kubectl get pod t1
# 预期：ImagePullBackOff
kubectl describe pod t1 | grep -A3 Events
# 预期：Failed to pull image ... not found
```

修：改回正确 tag，`kubectl delete pod t1` 重建。

### 现场 2：私有仓库要认证

```bash
kubectl create secret docker-registry regcred \
  --docker-server=10.0.0.10:5000 \
  --docker-username=admin --docker-password='***'
```

```yaml
spec:
  imagePullSecrets:
    - name: regcred
```

`describe` 里会显示 `401 Unauthorized` 或 `no basic auth credentials`。

### 现场 3：资源不足调度不上

```bash
kubectl describe pod big | grep -A5 Events
# 预期：0/1 nodes are available: Insufficient cpu
kubectl describe node | grep -A6 "Allocated resources"
```

修：降 requests、加节点、或腾出资源。

### 现场 4：节点有污点

```bash
kubectl describe node <node> | grep Taints
# 预期：node-role.kubernetes.io/control-plane:NoSchedule
```

修：加 toleration，或调度到工作节点。

### 现场 5：探针把健康 Pod 判死

```bash
kubectl describe pod web | grep -A5 Liveness
# 预期：Liveness probe failed: Get http://...: connection refused
kubectl logs web --previous | tail
```

修：`initialDelaySeconds` 太短、探针路径不存在、探针端口写错。

### 现场 6：容器启动即退出

```bash
kubectl logs web --previous
# 预期：应用自己的报错，如 missing env、permission denied
```

`Exit Code 1` 应用错；`137` 被 kill（OOM）；`143` 收到 SIGTERM。

### 现场 7：OOMKilled

```bash
kubectl describe pod web | grep -i -A2 "Last State"
# 预期：Reason: OOMKilled, Exit Code: 137
kubectl top pod web
```

修：调高 limits（注意 limits 与 requests 的差距）、排查内存泄漏。

### 现场 8：挂载失败

```bash
kubectl describe pod db-0 | grep -A5 FailedMount
# 预期：Unable to attach or mount volumes ... timeout
kubectl get pvc
# 预期：Pending 或 Bound 到不可用节点
```

### 现场 9：配置引用不存在

```bash
kubectl describe pod app | grep -A3 Events
# 预期：CreateContainerConfigError / secret "db-secret" not found
kubectl get secret
```

### 现场 10：Service 通但 Pod 没响应

```bash
kubectl get endpoints <svc>
# 预期：空 → selector 不匹配或 Pod 未 Ready
kubectl run t --rm -it --image=busybox:1.36 --restart=Never -- wget -qO- http://<svc>
```

## 四、动手：一次性拿到"全景"

```bash
# 该命名空间所有资源与事件
kubectl get all
kubectl get events --sort-by=.lastTimestamp | tail -30
# Pod 详情里的关键段
kubectl get pod <pod> -o jsonpath='{.status.phase}{"\n"}{.status.containerStatuses[*].state}{"\n"}'
# 节点状况
kubectl get nodes -o wide
kubectl describe node <node> | sed -n '/Conditions/,$p' | head -20
```

## 五、判据表

| 报错关键词 | 原因 | 修复 |
| --- | --- | --- |
| `ErrImagePull` / `ImagePullBackOff` | 镜像地址/认证/网络 | 改 tag、加 imagePullSecret |
| `Insufficient cpu/memory` | 资源不足 | 降 requests、扩节点 |
| `had taint ... that the pod didn't tolerate` | 污点 | 加 toleration |
| `CreateContainerConfigError` | ConfigMap/Secret 缺 | 补对象或改引用 |
| `FailedMount` | 卷挂不上 | 查 PVC/PV 与节点 |
| `OOMKilled` | 超内存限制 | 调 limits、查泄漏 |
| `Liveness probe failed` | 探针配置错 | 调延迟/路径/端口 |
| `CrashLoopBackOff` | 应用启动失败 | `logs --previous` |
| `Evicted` | 节点压力 | 查磁盘/内存、调 requests |
| `Terminating` 卡住 | finalizer | 查 `metadata.finalizers` |

## 六、五个坑

1. **只看 `get pod` 不看 `describe`**
   现象：不知道为什么 Pending。
   怎么避免：Events 段是排障的第一手证据。

2. **忘记 `--previous`**
   现象：崩溃循环中 `logs` 是空的。
   怎么避免：崩溃过的容器一定要看上一次。

3. **把 `CrashLoopBackOff` 当网络问题**
   现象：改了一堆网络配置没用。
   怎么避免：先看退出码与日志。

4. **探针当"健康装饰"**
   现象：探针配错导致不停重启。
   怎么避免：`start_period`/`initialDelaySeconds` 给足，路径用真实业务接口。

5. **不看 events 时间线**
   现象：多次变更后不知道哪次引起的。
   怎么避免：`get events --sort-by=.lastTimestamp` 对着发布时间看。

## 七、本章要点与练习

**要点**

- 状态即线索：Pending/ContainerCreating/CrashLoop/ImagePull 各有对应原因。
- 五步：状态 → 事件 → 日志（含 `--previous`）→ 进容器 → 查节点/卷/配额。
- 退出码 1 应用错、137 被杀、143 SIGTERM。
- Service 不通先看 Endpoints 是否为空。
- events 带时间排序，能对上变更时间线。

**练习**

1. 复现"镜像名写错"和"Secret 缺失"两个故障，各用五步法写一份排障记录。
2. 造一个 OOMKilled：给容器设 `limits.memory=32Mi` 并跑内存分配程序，确认退出码 137。
3. 用 `kubectl get events --sort-by=.lastTimestamp` 复盘一次滚动发布的全过程。
