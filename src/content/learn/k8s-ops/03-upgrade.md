---
title: 集群升级不回滚：版本约束、API 清理与逐台漂移（手把手）
module: 入门篇
summary: 从"点了一次升级，第二天一半 Pod 起不来"讲起，先讲清版本偏差规则、弃用 API 为什么会让旧清单失效，再动手做一次可回退的升级演练：快照 etcd、扫描弃用 API、逐台 drain、升级后逐项验收。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：kubeadm 集群与 k3s 的升级命令完全不同，下表分开写。**本章可以在 kind 上演练**（不碰你真实集群）。

| 系统 | kubeadm 集群 | k3s |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf` 源按小版本升级 kubeadm/kubelet | `curl -sfL https://get.k3s.io \| INSTALL_K3S_VERSION=v1.30.x sh -` |
| Rocky 8 / Alma 8 | 同上 | 同上 |
| CentOS 7 | 仅到 k8s 1.21 左右（EOL 限制） | k3s 可用较新版本 |
| Ubuntu / Debian | `apt-mark hold` 控版本 | 同上 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一个可拆的集群 | kind/k3s 演练，别在生产练手 |
| etcdctl 或 k3s 快照 | 回退的底牌 |
| 弃用 API 扫描工具 | `kubectl deprecations` 或 `pluto` |

```bash
kubectl version 2>/dev/null | head -3
kubectl get nodes -o wide
mkdir -p ~/cn-lab/upgrade && cd ~/cn-lab/upgrade
# 预期：能看到 server/client 版本与节点
```

## 一、先弄懂：升级的三条硬规则

### 版本偏差

| 组件 | 允许偏差 |
| --- | --- |
| kubelet vs apiserver | 最多落后 3 个小版本 |
| kubectl vs apiserver | ±1 个小版本 |
| 控制面组件之间 | 同版本 |

**推论**：不能从 1.24 直接跳 1.30，要一个小版本一个小版本走。

### 弃用 API 是最大的坑

```text
1.22 移除 extensions/v1beta1 Ingress
1.25 移除 autoscaling/v2beta1
1.26 移除 flowcontrol v1beta1
1.29 移除 flowcontrol v1beta2
```

| 后果 | 表现 |
| --- | --- |
| 旧清单 apply 失败 | `no matches for kind` |
| 已有对象读不出来 | 控制器报错、Ingress 失效 |
| Helm release 升级失败 | 渲染出的 apiVersion 不存在 |

### 升级顺序

```text
etcd 快照 → 控制面（逐个）→ 工作节点（逐台 drain）→ 插件/CRD → 业务验证
```

## 二、动手 A：升级前的三道检查

### 第 1 步：快照（没有快照不许升级）

```bash
# k3s
sudo k3s etcd-snapshot save --name pre-upgrade 2>/dev/null && \
sudo ls -lh /var/lib/rancher/k3s/server/db/snapshots | tail -3
# kubeadm + 外部 etcd
# ETCDCTL_API=3 etcdctl --endpoints=https://127.0.0.1:2379 \
#   --cacert=/etc/kubernetes/pki/etcd/ca.crt \
#   --cert=/etc/kubernetes/pki/etcd/server.crt \
#   --key=/etc/kubernetes/pki/etcd/server.key \
#   snapshot save /backup/etcd-$(date +%F).db
echo "快照完成后再往下走"
# 预期：快照文件存在（大小 > 1MB）
```

### 第 2 步：扫描弃用 API

```bash
kubectl get --raw /metrics 2>/dev/null | grep apiserver_requested_deprecated_apis | head -3 || echo "无指标时用下面的清单扫描"
for api in extensions/v1beta1 networking.k8s.io/v1beta1 autoscaling/v2beta1 autoscaling/v2beta2 policy/v1beta1; do
  n=$(kubectl get ing,deploy,hpa,pdb -A -o json 2>/dev/null | grep -c "$api" || true)
  echo "$api 命中: $n"
done
kubectl api-resources | grep -E 'ingress|horizontalpodautoscaler|poddisruptionbudget'
# 预期：能看出是否仍在用旧 apiVersion
```

### 第 3 步：确认插件兼容

| 组件 | 要查什么 |
| --- | --- |
| CNI（Calico/Flannel） | 支持的目标 k8s 版本 |
| Ingress Controller | 对应版本矩阵 |
| CSI 存储 | 版本矩阵 |
| ArgoCD/Operator | 版本矩阵 |

```bash
kubectl get pods -A | grep -Ei 'calico|flannel|ingress|csi|argocd' | head -6
# 预期：列出需要核对兼容性的组件
```

## 三、动手 B：逐台升级（k3s 演练版）

### 第 1 步：升级控制面

```bash
# k3s 单节点：直接换二进制/版本并重启
curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=v1.30.4+k3s1 sh - 2>/dev/null || echo "无网时跳过实际安装，只走流程"
sudo systemctl restart k3s 2>/dev/null || true
kubectl get nodes
kubectl version 2>/dev/null | grep Server
# 预期：Server 版本变成目标版本，节点 Ready
```

**kubeadm 的关键命令顺序**（了解即可）：

```bash
# sudo kubeadm upgrade plan
# sudo kubeadm upgrade apply v1.30.4
# sudo kubeadm upgrade node           # 每个控制面节点
# sudo systemctl restart kubelet
```

### 第 2 步：逐台 drain 工作节点

```bash
NODE=$(kubectl get nodes --no-headers | awk '$3=="Ready"{print $1}' | tail -1)
kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=120s
kubectl get pods -A -o wide | awk -v n="$NODE" '$8==n' | head -3
# 预期：该节点上业务 Pod 已迁移（DaemonSet 与本地存储 Pod 例外）
```

```bash
# 升级节点组件后恢复调度
kubectl uncordon "$NODE"
kubectl get nodes
# 预期：节点回到 Ready/SchedulingDisabled 消失
```

### 第 3 步：验证"业务没受影响"

| 验证项 | 命令 | 判据 |
| --- | --- | --- |
| 节点 | `get nodes` | 全部 Ready，版本一致 |
| 系统 Pod | `get pods -n kube-system` | 全 Running |
| 业务 | `get pods -A` | 无 CrashLoop |
| 入口 | `curl` 域名 | 200 |
| 存储 | 挂载一个 PVC 写文件 | 可读写 |
| 调度 | 起一个新 Pod | 能调度 |

```bash
kubectl run smoke --image=nginx:1.27-alpine --restart=Never
kubectl wait --for=condition=Ready pod/smoke --timeout=120s
kubectl delete pod smoke
# 预期：新 Pod 能正常调度启动
```

## 四、动手 C：升级失败怎么退

### 第 1 步：判断"能退"还是"只能修"

| 情况 | 处置 |
| --- | --- |
| 控制面起不来但 etcd 正常 | 回退二进制 + 恢复快照 |
| etcd 数据损坏 | 从快照恢复 |
| 业务 Pod 起不来（API 弃用） | 改清单，不回退集群 |
| 单节点升级后不 Ready | 先看 kubelet 日志，再决定 |

### 第 2 步：看日志定位

```bash
sudo journalctl -u k3s -n 60 --no-pager | grep -Ei 'error|fail' | tail -8
sudo journalctl -u kubelet -n 40 --no-pager 2>/dev/null | tail -8
# 预期：能看到具体报错（证书、端口、CRI、版本偏差）
```

### 第 3 步：恢复快照（k3s）

```bash
# 停止服务 → 恢复 → 启动
# sudo systemctl stop k3s
# sudo k3s server --cluster-reset --cluster-reset-restore-path=/var/lib/rancher/k3s/server/db/snapshots/pre-upgrade
# sudo systemctl start k3s
echo "恢复命令已注释，演练时按需执行（会覆盖当前状态）"
# 预期：知道命令与顺序即可
```

| 备份项 | 频率 |
| --- | --- |
| etcd 快照 | 每日 + 升级前 |
| 证书目录 | 变更前 |
| CRD/清单仓库 | 已有 Git |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 升级后 Ingress 全 404 | 旧 apiVersion 对象读不出 | 控制器日志 + `api-resources` |
| kubelet 起不来 | 版本偏差 > 3 | `journalctl -u kubelet` |
| 节点 NotReady | CNI 未就绪 | `get pods -n kube-system` |
| drain 卡住 | PDB/本地存储 | `get pdb` + Pod 的 emptyDir |
| 升级后调度失败 | 节点污点未清 | `describe node` Taints |
| 证书过期报错 | 升级跨度过大 | `kubeadm certs check-expiration` |

## 六、五个坑

1. **跳过 etcd 快照**
   现象：出问题无路可退。
   怎么避免：升级前强制快照。

2. **跨多个小版本直升**
   现象：组件不兼容，控制面起不来。
   怎么避免：一个小版本一步。

3. **不扫弃用 API**
   现象：升级后一半资源消失。
   怎么避免：升级前扫 + 改清单。

4. **一次 drain 所有节点**
   现象：容量归零，业务中断。
   怎么避免：逐台，配合 PDB。

5. **升级后不验证就收工**
   现象：第二天才发现入口不通。
   怎么避免：按验收清单逐项过。

## 七、本章要点与练习

**要点**

- 版本偏差有硬限制，不能跳版本；
- 弃用 API 是升级事故第一来源；
- 顺序：快照 → 控制面 → 工作节点 → 插件 → 验收；
- drain 要逐台，且受 PDB 保护；
- 能回退的前提是快照存在且验证过。

**练习**

1. 在 kind 上把集群从 1.29 升到 1.30，记录每一步耗时。
2. 用 `kubectl get --raw /metrics` 找出仍被调用的弃用 API。
3. 故意用一个 `extensions/v1beta1` 的 Ingress 清单，观察 apply 报错。
4. 执行一次 k3s 快照并列出快照文件。
5. 写一份升级前检查清单（≥ 8 项）。
