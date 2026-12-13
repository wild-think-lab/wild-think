---
title: 发布与不中断：滚动、优雅退出与回滚（手把手）
module: 入门篇
summary: 从"每次发版都有几十个 502，用户投诉才被发现"讲起，先讲清滚动更新的参数如何决定"最多少几个、最多少几个"，再动手在持续压测下把一次发版做到零失败，并验证回滚、优雅退出与 PDB 保护各自起了什么作用。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：只需单节点集群（k3s/kind），本章用一个 30 行的 Python 压测脚本验证"零中断"。

| 系统 | 需要 |
| --- | --- |
| Rocky / Alma / CentOS 7 / Ubuntu / Debian | k3s 或 kind；`python3` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| python3 | 压测脚本 |
| 两个 nginx 版本 | 模拟发版 |

```bash
kubectl get nodes
python3 -V
mkdir -p ~/cn-lab/release && cd ~/cn-lab/release
# 预期：节点 Ready；Python 3.9+
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：滚动更新的两个旋钮

### 参数语义

```text
replicas: 4, maxUnavailable: 0, maxSurge: 1
→ 任何时刻可用至少 4，最多存在 5 个
→ 先起 1 个新的，就绪后删 1 个旧的，循环
```

| 组合 | 行为 | 风险 |
| --- | --- | --- |
| `maxUnavailable: 1, maxSurge: 0` | 先删后起 | 峰值容量 -1 |
| `maxUnavailable: 0, maxSurge: 1` | 先起后删 | 峰值资源 +1 |
| 两者都为 0 | 非法 | API 拒绝 |

### 三种发布形态

| 形态 | 流量切换 | 回滚 |
| --- | --- | --- |
| 滚动 | 逐步替换 | `rollout undo` |
| 蓝绿 | selector 秒切 | 改回 selector |
| 金丝雀 | 按比例 | 权重归零 |

### 优雅退出的三件事

```text
1. Pod 被标记 Terminating（同时从 Endpoints 摘除）
2. 执行 preStop（等 LB/iptables 规则生效）
3. 收到 SIGTERM，处理完存量请求再退出
```

**缺任何一步**，就会在切换瞬间出现 502。

### 双版本兼容

| 变更类型 | 是否兼容 |
| --- | --- |
| 加字段 | 兼容 |
| 改字段语义 | 不兼容（要两阶段） |
| 删字段 | 不兼容 |
| 改接口路径 | 不兼容 |

## 二、动手 A：先复现"发版就 502"

### 第 1 步：部署一个"没准备好"的应用

```bash
cat > bad.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: bad}
spec:
  replicas: 4
  strategy:
    rollingUpdate: {maxUnavailable: 2, maxSurge: 0}
  selector: {matchLabels: {app: bad}}
  template:
    metadata: {labels: {app: bad}}
    spec:
      containers:
        - name: c
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
YAML
kubectl apply -f bad.yaml
kubectl expose deploy bad --port=80 --name=bad
kubectl rollout status deploy/bad --timeout=120s
# 预期：4 个 Pod Running
```

### 第 2 步：边压测边发版

```bash
cat > load.py <<'PY'
import sys, time, urllib.request
url, dur = sys.argv[1], float(sys.argv[2])
ok = err = 0
codes = {}
end = time.time() + dur
while time.time() < end:
    try:
        r = urllib.request.urlopen(url, timeout=2)
        ok += 1; codes[r.status] = codes.get(r.status, 0) + 1
    except Exception as e:
        err += 1
        c = getattr(e, 'code', 'ERR: ' + type(e).__name__)
        codes[c] = codes.get(c, 0) + 1
    time.sleep(0.05)
print(f'成功 {ok} 失败 {err} 明细 {codes}')
PY
kubectl port-forward svc/bad 30081:80 > pf.log 2>&1 &
sleep 3
python3 load.py http://127.0.0.1:30081 30 > bad_load.txt 2>&1 &
LOAD=$!
sleep 2
kubectl set image deploy/bad c=nginx:1.26-alpine
kubectl rollout status deploy/bad --timeout=120s
wait $LOAD
cat bad_load.txt
# 预期：失败数明显（maxUnavailable=2 且无 readiness/preStop）
```

## 三、动手 B：改成零中断

### 第 1 步：补齐配置

```bash
cat > good.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: good}
spec:
  replicas: 4
  minReadySeconds: 5
  strategy:
    type: RollingUpdate
    rollingUpdate: {maxUnavailable: 0, maxSurge: 1}
  selector: {matchLabels: {app: good}}
  template:
    metadata: {labels: {app: good}}
    spec:
      terminationGracePeriodSeconds: 30
      containers:
        - name: c
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
          readinessProbe:
            httpGet: {path: /, port: 80}
            periodSeconds: 3
            failureThreshold: 2
          lifecycle:
            preStop:
              exec: {command: ["sh", "-c", "sleep 5"]}
YAML
kubectl apply -f good.yaml
kubectl expose deploy good --port=80 --name=good
kubectl rollout status deploy/good --timeout=180s
# 预期：4 个 Ready
```

### 第 2 步：同样压测下发版

```bash
kubectl port-forward svc/good 30082:80 > pf2.log 2>&1 &
sleep 3
python3 load.py http://127.0.0.1:30082 40 > good_load.txt 2>&1 &
LOAD=$!
sleep 2
kubectl set image deploy/good c=nginx:1.26-alpine
kubectl rollout status deploy/good --timeout=180s
wait $LOAD
cat good_load.txt
# 预期：失败 0（preStop 5 秒 + readiness + maxUnavailable=0）
```

| 配置 | 去掉会怎样 |
| --- | --- |
| readiness | 未就绪就接流量 → 502 |
| preStop | 摘除延迟 → 502 |
| maxUnavailable=0 | 容量骤降 → 超时 |
| minReadySeconds | 刚起就滚下一个 → 抖动 |

### 第 3 步：回滚并核对版本

```bash
kubectl rollout history deploy/good
kubectl rollout undo deploy/good
kubectl rollout status deploy/good --timeout=180s
kubectl get deploy good -o jsonpath='{.spec.template.spec.containers[0].image}'; echo
# 预期：回到 nginx:1.27-alpine
```

```bash
# 回滚到指定版本
kubectl rollout history deploy/good --revision=1
kubectl rollout undo deploy/good --to-revision=1
kubectl rollout status deploy/good --timeout=180s
# 预期：指定 revision 回滚成功（rev 1 不存在时会提示）
```

### 第 4 步：PDB 保护维护窗口

```bash
cat > pdb.yaml <<'YAML'
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: {name: good}
spec:
  minAvailable: 3
  selector: {matchLabels: {app: good}}
YAML
kubectl apply -f pdb.yaml
kubectl get pdb good
kubectl drain $(kubectl get nodes -o jsonpath='{.items[0].metadata.name}') --dry-run=server --ignore-daemonsets --delete-emptydir-data 2>&1 | tail -3
# 预期：dry-run 通过；若 minAvailable=4 则会被拒绝（说明 PDB 生效）
```

## 四、动手 C：发布后报错怎么定位

### 第 1 步：三道断点

| 断点 | 判据 | 命令 |
| --- | --- | --- |
| 新 Pod 没起来 | READY 0/1 | `get pods` + `describe` |
| 起来了但没接流量 | Endpoints 不含新 IP | `get ep -o yaml` |
| 接流量但报错 | 5xx / 日志异常 | `logs` + 压测结果 |

```bash
kubectl get pods -l app=good -o custom-columns=NAME:.metadata.name,READY:.status.containerStatuses[0].ready,RESTARTS:.status.containerStatuses[0].restartCount,AGE:.metadata.creationTimestamp
kubectl get ep good -o jsonpath='{.subsets[*].addresses[*].ip}'; echo
# 预期：READY 全 true；Endpoints 数量 = 副本数
```

### 第 2 步：把"发布窗口"变成流程

| 阶段 | 动作 | 判据 |
| --- | --- | --- |
| 发布前 | `kubectl diff` + 渲染归档 | 差异可 review |
| 发布中 | 观察 5xx/P99/重启数 | 超阈值暂停 |
| 发布后 | 5–10 分钟观察窗 | 无异常再收工 |
| 异常 | 一条命令回滚 | < 1 分钟 |

```bash
cat > release-check.sh <<'SH'
#!/usr/bin/env bash
set -u
D="${1:-good}"
echo "== 副本与就绪 =="
kubectl get deploy "$D" -o jsonpath='{.status.readyReplicas}/{.status.replicas}{"\n"}'
echo "== 重启次数 =="
kubectl get pods -l app="$D" -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.containerStatuses[0].restartCount}{"\n"}{end}'
echo "== 最近事件 =="
kubectl get events --sort-by=.lastTimestamp | tail -4
SH
chmod +x release-check.sh && ./release-check.sh good
# 预期：ready/total 相等、重启 0、无异常事件
```

### 第 3 步：不兼容变更的两阶段发布

| 阶段 | 做法 |
| --- | --- |
| 1 | 先发"兼容新旧"的版本（同时读旧字段/新字段） |
| 2 | 数据迁移完成后再删旧字段 |

```bash
echo "原则：任何'删字段/改语义'都要拆成两次发布，滚动期间两种版本必须能共存。"
# 预期：打印原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 发版瞬间 502 | 无 preStop / 无 readiness | 两项是否配置 |
| 滚动卡住 | 新 Pod 起不来 | `rollout status` + `describe` |
| 回滚后仍异常 | 回滚了错误的对象/镜像 | `rollout history` |
| drain 卡住 | PDB 不允许 | `get pdb` |
| 新版本无流量 | Endpoints 未更新 | `get ep` |
| 版本共存报错 | 不兼容变更 | 改两阶段发布 |

## 六、五个坑

1. **`maxUnavailable` 设 2 以上**
   现象：发版期间容量骤降。
   怎么避免：生产用 0。

2. **没有 readiness**
   现象：容器起来了但进程没准备好就接流量。
   怎么避免：必配 readiness。

3. **preStop 不设**
   现象：iptables 规则还没更新，请求已经打到要退出的 Pod。
   怎么避免：`sleep 3–10`。

4. **PDB 设成 minAvailable = replicas**
   现象：维护永远做不了。
   怎么避免：留 1 个余量。

5. **一次发布改多处**
   现象：出问题不知道哪处导致。
   怎么避免：一次只改一类。

## 七、本章要点与练习

**要点**

- 滚动更新由 `maxUnavailable/maxSurge` 决定容量曲线；
- 零中断三件套：readiness + preStop + `maxUnavailable:0`；
- 回滚要能在 1 分钟内完成，且知道回滚到哪个 revision；
- PDB 保护自愿中断，不能设满；
- 不兼容变更必须两阶段发布。

**练习**

1. 去掉 `preStop` 重跑压测，记录失败数。
2. 把 `minReadySeconds` 改成 0，观察滚动节奏。
3. 用 `--to-revision` 回滚到指定版本。
4. 把 PDB 改成 `minAvailable: 4`，执行 `drain` 并记录拒绝信息。
5. 写一份 10 行的发布检查清单。
