---
title: 集群日常维护：节点轮换、内核与运行时（手把手）
module: 进阶篇
summary: 从"每月打补丁，每次都要停业务半小时"讲起，先讲清 cordon/drain/uncordon 的边界与"维护窗口内怎么保证容量"，再动手把一台节点完整走一遍维护流程（隔离、驱逐、换内核/升级运行时、回归），并验证业务全程零中断。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：内核与容器运行时升级命令按发行版分开写；集群版本升级见[第 3 章](/wild-think/learn/k8s-ops/03-upgrade/)，本章只讲节点维护。

| 系统 | 内核/包管理 | 运行时 |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf update kernel` + 重启 | containerd（dnf） |
| Rocky 8 / Alma 8 | 同上 | containerd |
| CentOS 7 | `yum update kernel`（3.10 老内核，注意兼容） | docker/containerd |
| Ubuntu 22.04/24.04 | `apt upgrade linux-image-generic` | containerd |
| Debian 12 | 同上 | containerd |
| k3s | 自带 containerd，随 k3s 版本 | `systemctl restart k3s` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| ≥ 2 节点集群 | 才能真正"挪走再维护" |
| 多副本应用 + PDB | 保证容量 |
| 维护窗口 | 变更前通知 |

```bash
kubectl get nodes -o wide
kubectl get pdb -A 2>/dev/null | head -3
mkdir -p ~/cn-lab/maint && cd ~/cn-lab/maint
# 预期：≥ 2 节点；有 PDB 更好
```

## 一、先弄懂：三个动作的边界

| 动作 | 效果 | 会驱逐吗 |
| --- | --- | --- |
| cordon | 标记不可调度 | 不会 |
| drain | cordon + 驱逐 | 会（受 PDB） |
| uncordon | 恢复可调度 | 不会 |

### drain 会被什么挡住

| 挡住的原因 | 处理 |
| --- | --- |
| PDB 不允许 | 等或临时调整 |
| DaemonSet Pod | `--ignore-daemonsets` |
| emptyDir 数据 | `--delete-emptydir-data`（会丢） |
| 本地存储 Pod | 迁移或接受中断 |
| 裸 Pod | 需手动处理 |

### 维护窗口的容量算式

```text
维护 1 台时可用容量 = 总容量 - 该节点容量
要求：剩余容量 ≥ 峰值 × 1.2
不满足 → 分批/夜间/临时加节点
```

## 二、动手 A：业务零中断地维护一台节点

### 第 1 步：准备业务与保护

```bash
kubectl create deployment web --image=nginx:1.27-alpine --replicas=4
kubectl expose deploy web --port=80 --name=web
cat > pdb.yaml <<'YAML'
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: {name: web}
spec:
  minAvailable: 3
  selector: {matchLabels: {app: web}}
YAML
kubectl apply -f pdb.yaml
kubectl rollout status deploy/web --timeout=180s
kubectl get pods -l app=web -o wide --no-headers | awk '{print $1, $7}'
# 预期：4 个 Pod 分布在节点上
```

### 第 2 步：起压测，然后维护

```bash
cat > load.py <<'PY'
import sys, time, urllib.request
url, dur = sys.argv[1], float(sys.argv[2])
ok = err = 0
end = time.time() + dur
while time.time() < end:
    try:
        urllib.request.urlopen(url, timeout=2).read(); ok += 1
    except Exception:
        err += 1
    time.sleep(0.05)
print(f'成功 {ok} 失败 {err}')
PY
kubectl port-forward svc/web 30090:80 > pf.log 2>&1 &
sleep 3
python3 load.py http://127.0.0.1:30090 60 > load.out 2>&1 &
LOAD=$!
sleep 2

NODE=$(kubectl get nodes --no-headers | awk '$3=="Ready"{print $1}' | tail -1)
echo "维护节点: $NODE"
kubectl cordon "$NODE"
kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=180s
kubectl get pods -l app=web -o wide --no-headers | awk '{print $1, $7}'
wait $LOAD
cat load.out
# 预期：失败 0；Pod 全部迁到另一节点（4 个 Pod 挤一台，PDB 保证不少于 3）
```

### 第 3 步：模拟"节点组件升级"并回归

```bash
# 在节点上执行（kind 用 docker exec，k3s 用 ssh）
# 内核/运行时升级示例：
#   Rocky:  sudo dnf update -y kernel && sudo reboot
#   Ubuntu: sudo apt update && sudo apt upgrade -y linux-image-generic && sudo reboot
#   k3s:    curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=v1.30.4+k3s1 sh -
echo "维护动作执行完，重启/恢复节点后回来"
# 预期：节点重启
```

```bash
kubectl get nodes
kubectl uncordon "$NODE"
kubectl get nodes
kubectl get pods -l app=web -o wide --no-headers | awk '{print $1, $7}'
# 预期：节点 Ready 且可调度；Pod 逐步回到两台（不会自动均衡，除非触发滚动）
```

### 第 4 步：验证业务没受影响

| 验证 | 命令 | 判据 |
| --- | --- | --- |
| 入口 | `curl` | 200 |
| 副本 | `get deploy` | ready=4 |
| 事件 | `get events` | 无 Failed |
| 重启 | `get pods` | 0 |

```bash
kubectl get deploy web
kubectl get events --sort-by=.lastTimestamp | tail -3
# 预期：ready 4/4，无异常事件
```

## 三、动手 B：维护时的四个真实问题

### 第 1 步：Pod 挤在一台（容量风险）

```bash
kubectl get pods -l app=web -o wide --no-headers | awk '{print $7}' | sort | uniq -c
# 预期：全部在一台（维护刚结束时的典型状态）
kubectl rollout restart deploy/web
kubectl rollout status deploy/web --timeout=180s
kubectl get pods -l app=web -o wide --no-headers | awk '{print $7}' | sort | uniq -c
# 预期：滚动后重新分散
```

### 第 2 步：drain 卡住

```bash
kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=30s 2>&1 | tail -5
# 预期：若 PDB 不允许会提示 "Cannot evict pod as it would violate the pod's disruption budget"
kubectl uncordon "$NODE" 2>/dev/null
# 预期：恢复调度
```

| 卡住原因 | 处置 |
| --- | --- |
| PDB | 临时放宽或等副本补齐 |
| 本地卷 | 先备份再删 |
| 终止卡住 | 查 finalizer |

### 第 3 步：内核升级后的兼容检查

| 检查 | 命令 |
| --- | --- |
| 内核版本 | `uname -r` |
| 模块 | `lsmod | grep br_netfilter` |
| 网络 | Pod 跨节点 ping |
| 存储 | 挂载读写 |
| 运行时 | `crictl info` |

```bash
uname -r
lsmod | grep -E 'br_netfilter|overlay' | head -3
# 预期：内核已更新；关键模块仍在
```

### 第 4 步：维护记录模板

```bash
cat > maint.md <<'MD'
# 节点维护记录
- 节点：worker-2
- 窗口：2026-12-13 02:00–02:40
- 动作：内核 5.14.0-427 → 5.14.0-503，重启
- 前置：cordon → drain（PDB minAvailable=3 通过）
- 影响：0 次 5xx（压测 60s，0 失败）
- 回归：节点 Ready、Pod 4/4、入口 200
- 遗留：维护后 Pod 集中在一台，已 rollout restart 打散
MD
head -8 maint.md
# 预期：模板可复用
```

## 四、动手 C：节点替换与批量维护

### 第 1 步：不可修复节点的替换流程

```text
1 cordon + drain（能 drain 就 drain）
2 从集群移除：kubectl delete node <name>
3 新节点加入（k3s: agent 脚本；kubeadm: join）
4 打标签/污点与原节点一致
5 验证调度与网络
```

```bash
echo "替换节点前，先确认：新节点内核/运行时/CNI 版本与原集群一致"
# 预期：打印要点
```

### 第 2 步：批量维护的顺序

| 顺序 | 原因 |
| --- | --- |
| 先工作节点，后控制面 | 控制面最后动 |
| 一次一台 | 保容量 |
| 每台验证后再下一台 | 早发现 |
| 控制面逐台 | etcd 多数派不能同时丢 |

```bash
kubectl get nodes -o custom-columns=NAME:.metadata.name,ROLE:.metadata.labels.node-role\\.kubernetes\\.io/control-plane,READY:.status.conditions[-1].type
# 预期：能区分控制面与工作节点
```

### 第 3 步：维护窗口的沟通清单

| 项 | 内容 |
| --- | --- |
| 提前通知 | 至少 24 小时 |
| 影响面 | 哪些服务、是否降级 |
| 回滚点 | 快照/上一个版本 |
| 值守 | 谁在窗口内在线 |

```bash
echo "维护不是技术动作，是一次小型的变更管理：通知、窗口、回滚、值守，四件都要有。"
# 预期：打印原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| drain 卡住 | PDB/本地卷/finalizer | 报错原文 |
| 维护后 Pod 集中 | 调度不回填 | `rollout restart` |
| 节点重启后 NotReady | CNI/运行时未起 | `journalctl -u k3s` |
| 业务短暂 502 | 无 PDB/容量不足 | PDB + 副本数 |
| 内核升级后网络异常 | 模块缺失/MTU | `lsmod` + ping |
| 新节点调度不上 | 标签/污点不一致 | `describe node` |

## 六、五个坑

1. **直接 drain 生产唯一副本**
   现象：业务中断。
   怎么避免：先看副本与 PDB。

2. **忘了 uncordon**
   现象：节点永远不接新 Pod。
   怎么避免：维护脚本最后一步固定 uncordon。

3. **同时维护两台**
   现象：容量不足，Pod Pending。
   怎么避免：一次一台。

4. **内核升级不验证模块**
   现象：网络/存储异常。
   怎么避免：升级后跑五项检查。

5. **不做记录**
   现象：下次重复踩坑。
   怎么避免：维护记录模板。

## 七、本章要点与练习

**要点**

- cordon 只停调度，drain 才驱逐，uncordon 恢复；
- drain 的三大阻碍：PDB、DaemonSet、本地存储；
- 维护前算容量，维护后打散；
- 内核/运行时升级后要验证网络、存储、运行时；
- 维护是变更管理，不只是技术动作。

**练习**

1. 把 PDB 改成 `minAvailable: 4`，执行 drain 并记录拒绝信息。
2. 维护后不用 `rollout restart`，观察 Pod 分布是否恢复。
3. 记录一次内核升级前后的 `uname -r`。
4. 写一个脚本：cordon → drain → 等待 → uncordon。
5. 写一份维护窗口通知模板（含影响面与回滚点）。
