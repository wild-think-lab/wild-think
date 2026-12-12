---
title: 第 20 章 · 集群排障案例集：十个高频故障（手把手）
module: 高阶篇
summary: 十个真实高频故障，每个都按"现象 → 一分钟定位命令 → 根因 → 处置 → 防复发"走一遍，并给出可复现的造故障步骤，练完能独立处理 pod 起不来、Service 不通、节点 NotReady、PVC 挂不上等场景。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**crictl/ctr 的安装包名也不同**，CentOS 7 老源可能没有。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 |
| --- | --- |
| 集群 | kind 或 kubeadm 单节点即可 |
| 工具 | `kubectl`、`crictl`（或 `docker`）、`etcdctl`（可选） |
| 命名空间 | 统一用 `ts`（troubleshoot） |

```bash
kubectl create ns ts --dry-run=client -o yaml | kubectl apply -f -
kubectl get ns ts
# 预期：ts Active

kubectl -n ts create deploy probe --image=nginx:1.25-alpine --replicas=1
kubectl -n ts rollout status deploy/probe --timeout=120s
# 预期：successfully rolled out —— 基线正常，后面逐个造故障
```

## 一、先弄懂：排障的固定五问

| 问 | 命令 | 用来排除 |
| --- | --- | --- |
| 对象存在吗？ | `kubectl -n ts get <kind>` | 建错 ns/名字 |
| 调度了吗？ | `kubectl -n ts describe pod` 看 Events | 资源/污点/亲和 |
| 容器起了吗？ | `get pod` STATUS/RESTARTS | 镜像/配置/退出码 |
| 网络通吗？ | `get endpoints`、`exec curl` | Service/CNI/DNS |
| 存储挂上了吗？ | `describe pvc`、`get pv` | StorageClass/权限 |

**先看 Events，再看日志**：Events 告诉你"系统做了什么"，日志告诉你"应用做了什么"。

## 二、动手 A：Pod 层五个故障

### 案例 1：ImagePullBackOff

**造故障**

```bash
kubectl -n ts run bad --image=nginx:no-such-tag
sleep 20
kubectl -n ts get pod bad
# 预期：STATUS=ImagePullBackOff 或 ErrImagePull
```

**定位**

```bash
kubectl -n ts describe pod bad | tail -12
# 预期：Failed to pull image ... manifest unknown / unauthorized
```

**根因与处置**

| Event 关键词 | 根因 | 处置 |
| --- | --- | --- |
| `manifest unknown` | tag 错 | 换正确 tag |
| `unauthorized` | 私仓无凭据 | 建 `imagePullSecret` |
| `no such host` | DNS/网络 | 检查节点 DNS |
| `i/o timeout` | 拉不到外网 | 配镜像加速或离线导入 |

**防复发**：CI 里校验镜像 tag 存在；私仓统一 Secret。

### 案例 2：CrashLoopBackOff 与退出码

**造故障**

```bash
kubectl -n ts run crash --image=busybox:1.36 --restart=Always -- sh -c 'echo boom; exit 1'
sleep 20
kubectl -n ts get pod crash
# 预期：CrashLoopBackOff，RESTARTS 递增
```

```bash
kubectl -n ts logs crash --previous
# 预期：boom
kubectl -n ts get pod crash -o jsonpath='{.status.containerStatuses[0].lastState.terminated.exitCode}{"\n"}'
# 预期：1
```

| 退出码 | 含义 |
| --- | --- |
| 0 | 正常退出（长驻服务算异常） |
| 1 | 应用自身错误 |
| 126 | 命令不可执行（权限） |
| 127 | 命令不存在 |
| 137 | 被 SIGKILL（OOM 或超时） |
| 143 | 被 SIGTERM（优雅停止） |

**137 先查 OOM**：`kubectl describe pod` 里看 `OOMKilled`，再看 limits 是否过小。

### 案例 3：Pending —— 调度不上去

**造故障**

```bash
kubectl -n ts run huge --image=nginx:1.25-alpine \
  --overrides='{"spec":{"containers":[{"name":"huge","image":"nginx:1.25-alpine","resources":{"requests":{"cpu":"64","memory":"64Gi"}}}]}}'
sleep 15
kubectl -n ts get pod huge
# 预期：Pending
```

```bash
kubectl -n ts describe pod huge | grep -A3 Events
# 预期：0/N nodes are available: Insufficient cpu/memory
kubectl describe node | grep -A5 "Allocated resources" | head -8
```

| Events 关键词 | 根因 |
| --- | --- |
| `Insufficient cpu/memory` | 请求过大 |
| `node(s) had taint` | 污点未容忍 |
| `didn't match Pod's node affinity` | 亲和写错 |
| `persistentvolumeclaim not found` | PVC 不存在 |
| `exceeded quota` | 命名空间配额 |

### 案例 4：Running 但 0/1 READY

**造故障（探针指向不存在的路径）**

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata: { name: notready, namespace: ts }
spec:
  containers:
    - name: c
      image: nginx:1.25-alpine
      readinessProbe:
        httpGet: { path: /nope, port: 80 }
        periodSeconds: 3
EOF
sleep 15
kubectl -n ts get pod notready
# 预期：Running 但 READY 0/1
```

```bash
kubectl -n ts describe pod notready | grep -A5 "Readiness probe failed"
# 预期：HTTP probe failed with statuscode: 404
```

**处置**：改探针路径或加一个健康检查端点。**readiness 失败不会重启容器，只会摘流量**，这点要分清。

### 案例 5：节点 NotReady

**定位（kind 环境看容器状态）**

```bash
kubectl get nodes
kubectl describe node $(kubectl get nodes -o name | head -1 | cut -d/ -f2) | grep -A5 Conditions
# 预期：Ready=True 时正常；NotReady 时看 Message

docker ps -a | grep kind-control-plane
# 预期：容器 Up；若 Exited 说明节点容器挂了
```

| 检查项 | 命令 |
| --- | --- |
| kubelet 状态 | `systemctl status kubelet`（kubeadm 环境） |
| 容器运行时 | `systemctl status containerd` |
| 磁盘压力 | `df -h /var/lib/kubelet` |
| 压力条件 | `describe node` 里 DiskPressure/MemoryPressure |

**DiskPressure 常见**：镜像与日志堆积，`crictl rmi --prune` + 清理 `/var/log/pods`。

## 三、动手 B：网络与存储五个故障

### 案例 6：Service 不通（selector 不匹配）

**造故障**

```bash
kubectl -n ts expose deploy probe --name=svc-bad --port=80 --target-port=80
kubectl -n ts patch svc svc-bad -p '{"spec":{"selector":{"app":"wrong"}}}'
kubectl -n ts get endpoints svc-bad
# 预期：ENDPOINTS 为空
```

```bash
kubectl -n ts get pod -l app=wrong
# 预期：No resources found —— 确认是标签错
kubectl -n ts patch svc svc-bad -p '{"spec":{"selector":{"app":"probe"}}}'
kubectl -n ts get endpoints svc-bad
# 预期：出现 pod IP:80
```

**判据**：Endpoints 为空 = 标签/端口选不中；Endpoints 有值但不通 = 网络策略或 CNI。

### 案例 7：DNS 解析失败

```bash
kubectl -n ts run dnstest --rm -it --image=busybox:1.36 --restart=Never -- \
  nslookup probe.ts.svc.cluster.local
# 预期：正常时返回 pod IP；失败时 "can't resolve"
```

| 现象 | 根因 | 处置 |
| --- | --- | --- |
| `can't resolve` | CoreDNS 挂了 | `kubectl -n kube-system get pod -l k8s-app=kube-dns` |
| 解析到错 IP | Service 重建后缓存 | 重启客户端 |
| 只有跨 ns 失败 | 用了短名 | 用 `svc.ns.svc.cluster.local` |
| 全部超时 | 节点 iptables/conntrack 满 | `conntrack -S`、调大 nf_conntrack |

### 案例 8：跨节点不通（CNI）

```bash
kubectl get pod -A -o wide | awk '{print $1,$2,$4,$7}' | head -12
# 预期：同节点能通、跨节点不通 → CNI 路由问题

kubectl -n ts exec probe-xxx -- ping -c2 <另一节点pod IP>
# 预期：跨节点 100% loss 时查 CNI pod 日志
kubectl -n kube-system logs -l k8s-app=calico-node --tail=20 2>/dev/null | tail -20
```

**kind 环境常见**：`docker network` 或宿主机防火墙拦了封装包（VXLAN/IPIP）。

### 案例 9：PVC 一直 Pending

**造故障（用一个不存在的 StorageClass）**

```bash
kubectl -n ts apply -f - <<'EOF'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: pvc-bad, namespace: ts }
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: no-such-sc
  resources: { requests: { storage: 1Gi } }
EOF
sleep 10
kubectl -n ts get pvc pvc-bad
# 预期：Pending
```

```bash
kubectl -n ts describe pvc pvc-bad | tail -6
# 预期：storageclass.storage.k8s.io "no-such-sc" not found
kubectl get sc
# 预期：列出可用 StorageClass（kind 默认 standard）
```

| 现象 | 根因 |
| --- | --- |
| `not found` | StorageClass 名错 |
| `no persistent volumes available` | 无动态供给且无 PV |
| `WaitForFirstConsumer` | 等 pod 调度后才绑定（正常） |
| `FailedMount`/`Multi-Attach` | RWO 卷被别处占用 |

### 案例 10：节点磁盘/资源耗尽引发连锁

```bash
kubectl describe node | grep -E "DiskPressure|MemoryPressure"
docker system df 2>/dev/null || crictl images | wc -l
# 预期：能看到镜像与容器占用

# 清理（谨慎，先确认无用镜像）
# docker image prune -a -f
# crictl rmi --prune
```

| 资源 | 典型占用 | 清理 |
| --- | --- | --- |
| 镜像 | 历史 tag 堆积 | `crictl rmi --prune` |
| 容器日志 | `/var/log/pods` | 配 logrotate 或 `--container-log-max-size` |
| emptyDir | 临时文件 | 删 pod 或配 sizeLimit |
| etcd | 事件过多 | `kubectl delete events --all` |

## 四、动手 C：把排障变成一页流程

### 第 1 步：写一个巡检脚本

```bash
cat > k8scheck.sh <<'EOF'
#!/usr/bin/env bash
set -uo pipefail
NS=${1:-default}
echo "== 节点 =="
kubectl get nodes -o wide | sed 's/^/  /'
echo "== 非 Running pod =="
kubectl -n "$NS" get pod --field-selector=status.phase!=Running -o wide 2>/dev/null | sed 's/^/  /'
echo "== 高重启 pod =="
kubectl -n "$NS" get pod -o json | awk -F'"' '/"restartCount"/{print $0}' | head -5
echo "== 空 endpoints =="
kubectl -n "$NS" get endpoints -o wide | awk 'NR==1 || $2=="<none>"' | sed 's/^/  /'
echo "== Pending PVC =="
kubectl -n "$NS" get pvc --field-selector=status.phase!=Bound 2>/dev/null | sed 's/^/  /'
echo "== 最近异常事件 =="
kubectl -n "$NS" get events --sort-by=.lastTimestamp 2>/dev/null | tail -8 | sed 's/^/  /'
EOF
chmod +x k8scheck.sh
./k8scheck.sh ts
# 预期：六段输出，把刚才造的故障都列出来
```

### 第 2 步：对照故障清单清理现场

```bash
kubectl -n ts delete pod bad crash huge notready --ignore-not-found
kubectl -n ts delete svc svc-bad --ignore-not-found
kubectl -n ts delete pvc pvc-bad --ignore-not-found
./k8scheck.sh ts
# 预期：非 Running pod 与空 endpoints 基本清空
```

## 五、判据表

| 现象 | 第一命令 | 关键线索 |
| --- | --- | --- |
| ImagePullBackOff | `describe pod` | Failed to pull image 后原因 |
| CrashLoopBackOff | `logs --previous` | 退出码与最后一行 |
| Pending | `describe pod` Events | Insufficient / taint / affinity |
| 0/1 READY | `describe pod` | probe failed 状态码 |
| NotReady 节点 | `describe node` | Conditions Message |
| Service 502 | `get endpoints` | 空 = 选不中 |
| DNS 失败 | `nslookup` in pod | 能否解析 svc 全名 |
| 跨节点不通 | ping 对比同节点 | CNI 日志 |
| PVC Pending | `describe pvc` | StorageClass / 供给模式 |
| 节点压力 | `describe node` | DiskPressure/MemoryPressure |

## 六、五个坑

1. **只看 STATUS 不看 Events**
   现象：猜半天不知道为啥。
   怎么避免：describe 的 Events 永远第一个看。

2. **把 readiness 失败当崩溃**
   现象：以为要重启，实际只是没流量。
   怎么避免：分清 liveness（杀）与 readiness（摘）。

3. **Endpoints 空着就去查网络**
   现象：白折腾 CNI。
   怎么避免：先确认 selector 与 targetPort。

4. **exit 137 直接当 OOM**
   现象：其实可能是被驱赶或超时。
   怎么避免：看 `lastState` 与 `reason`。

5. **磁盘满了只删 pod**
   现象：删了又满。
   怎么避免：清镜像、限日志、查 emptyDir。

## 七、本章要点与练习

**要点**

- 五问顺序：对象 → 调度 → 容器 → 网络 → 存储；
- Events 说系统做了什么，日志说应用做了什么；
- 退出码是定位 CrashLoop 的钥匙（126/127/137/143）；
- Endpoints 为空是从 Service 出发的第一判据；
- 排障要沉淀成脚本和判据表。

**练习**

1. 复现 ImagePullBackOff 三种原因（tag 错、无凭据、DNS 不通）。
2. 造一个 exit 137 的 OOM，用 `describe` 与 `lastState` 证明。
3. 造 Pending 的两种原因（资源不足、污点），各写出对应 Event。
4. 让 Service 的 Endpoints 为空再修好，记录两步命令。
5. 用 `k8scheck.sh` 对真实命名空间做一次巡检并截图存档。
