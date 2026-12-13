---
title: 成本与容量治理：把钱花在该花的地方（手把手）
module: 进阶篇
summary: 从"账单涨了 40%，但没人说得清花在哪"讲起，先讲清集群成本的四块构成与三个利用率口径，再动手算出一份"谁在浪费"的账单：按命名空间分摊、找出 requests 严重超配的负载、识别空闲节点与僵尸 PVC，并给出可执行的治理动作。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：全部基于 `kubectl` 与 Python 统计，**不需要成本平台**；有云账单时把单价替换成真实值即可。

| 系统 | 需要 |
| --- | --- |
| Rocky / Alma / CentOS 7 / Ubuntu / Debian | 可用的集群 + metrics-server |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 集群 | k3s/kind 均可 |
| metrics-server | 取实际用量 |
| 假设单价 | 1 核·月 100 元、1Gi·月 15 元 |

```bash
kubectl top pods -A 2>/dev/null | head -3
mkdir -p ~/cn-lab/cost && cd ~/cn-lab/cost
# 预期：能取到用量
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：四块成本与三个利用率

### 成本四块

| 块 | 内容 | 优化空间 |
| --- | --- | --- |
| 计算 | 节点 CPU/内存 | requests 不准导致超配 |
| 存储 | PV 容量/IOPS | 僵尸 PVC、超额申请 |
| 网络 | 出网流量/NAT | 跨区调用、镜像拉取 |
| 平台 | 控制面/可观测 | 采样与保留期 |

### 三个利用率

```text
请求率 = requests / allocatable      ← 调度视角（决定要不要加节点）
使用率 = usage / allocatable         ← 真实消耗
配比   = usage / requests            ← 超配程度（<30% 就是浪费）
```

| 组合 | 结论 |
| --- | --- |
| 请求率高、使用率低 | requests 虚高，先调小 |
| 请求率高、使用率高 | 真需要扩容 |
| 请求率低、使用率高 | 超卖风险，调大 requests |

### 六个"看起来忙其实浪费"

| 现象 | 实质 |
| --- | --- |
| CPU 30% 却加不了 Pod | requests 占满 |
| 内存 requests 4Gi 用 300Mi | 按峰值拍脑袋 |
| 大量 Completed Pod | 没配清理 |
| PVC 没人挂 | 僵尸存储 |
| 镜像 2GB | 拉取慢、占盘 |
| 三套环境常开 | 测试环境可缩零 |

## 二、动手 A：算一份"谁在浪费"的账单

### 第 1 步：按命名空间分摊

```bash
cat > charge.py <<'PY'
import json, subprocess
from collections import defaultdict

CPU_PRICE, MEM_PRICE = 100.0, 15.0   # 元/核·月、元/Gi·月

def sh(c): return subprocess.run(c, shell=True, capture_output=True, text=True).stdout
def cpu(v): return float(v[:-1])/1000 if str(v).endswith('m') else float(v)
def mem(v):
    v = str(v); u = v[-2:] if v[-2:] in ('Ki','Mi','Gi') else v[-1:]
    n = float(v[:-len(u)])
    return n * {'Ki':1/1024/1024,'Mi':1/1024,'Gi':1,'K':1/1024/1024/1024,'M':1/1024/1024,'G':1/1024}[u]

pods = json.loads(sh("kubectl get pods -A -o json"))['items']
req = defaultdict(lambda: [0.0, 0.0]); cnt = defaultdict(int)
for p in pods:
    ns = p['metadata']['namespace']
    if p['status'].get('phase') != 'Running': continue
    cnt[ns] += 1
    for c in p['spec']['containers']:
        r = (c.get('resources') or {}).get('requests') or {}
        if 'cpu' in r: req[ns][0] += cpu(r['cpu'])
        if 'memory' in r: req[ns][1] += mem(r['memory'])

rows = []
for ns, (c, m) in req.items():
    cost = c*CPU_PRICE + m*MEM_PRICE
    rows.append((cost, ns, c, m, cnt[ns]))
rows.sort(reverse=True)
print(f"{'命名空间':<20}{'CPU(核)':>8}{'内存(Gi)':>10}{'Pod':>6}{'月成本(元)':>12}")
for cost, ns, c, m, n in rows[:10]:
    print(f"{ns:<20}{c:>8.2f}{m:>10.2f}{n:>6}{cost:>12.0f}")
print(f"合计 requests 成本: {sum(r[0] for r in rows):.0f} 元/月")
PY
python3 charge.py
# 预期：按命名空间列出 requests 折算成本，找出最贵的三个
```

### 第 2 步：找出"超配"的负载

```bash
cat > overprovision.py <<'PY'
import json, subprocess
def sh(c): return subprocess.run(c, shell=True, capture_output=True, text=True).stdout
def cpu(v): return float(v[:-1])/1000 if str(v).endswith('m') else float(v)
def mem(v):
    v=str(v); u=v[-2:] if v[-2:] in ('Ki','Mi','Gi') else v[-1:]
    return float(v[:-len(u)])*{'Ki':1/1024/1024,'Mi':1/1024,'Gi':1,'K':1/1024/1024/1024,'M':1/1024/1024,'G':1/1024}[u]

pods = json.loads(sh("kubectl get pods -A -o json"))['items']
top = json.loads(sh("kubectl top pods -A -o json 2>/dev/null") or '{"items":[]}')['items']
usage = {}
for t in top:
    key = (t['metadata']['namespace'], t['metadata']['name'])
    usage[key] = (cpu(t['containers'][0]['usage']['cpu']), mem(t['containers'][0]['usage']['memory']))

print(f"{'命名空间/Pod':<42}{'req CPU':>9}{'use CPU':>9}{'req Mem':>9}{'use Mem':>9}")
for p in pods:
    if p['status'].get('phase') != 'Running': continue
    key = (p['metadata']['namespace'], p['metadata']['name'])
    if key not in usage: continue
    rc = sum(cpu(((c.get('resources') or {}).get('requests') or {}).get('cpu', 0)) for c in p['spec']['containers'])
    rm = sum(mem(((c.get('resources') or {}).get('requests') or {}).get('memory', 0)) for c in p['spec']['containers'])
    uc, um = usage[key]
    if rc > 0 and (uc / rc < 0.3 or (rm > 0 and um / rm < 0.3)):
        print(f"{key[0]+'/'+key[1]:<42}{rc:>9.2f}{uc:>9.2f}{rm:>9.2f}{um:>9.2f}")
PY
python3 overprovision.py
# 预期：列出 usage/requests < 30% 的 Pod（这些 requests 可以下调）
```

### 第 3 步：找僵尸资源

```bash
echo "== 未挂载的 PVC =="
for p in $(kubectl get pvc -A -o name | cut -d/ -f2-); do
  ns=${p%%/*}
  used=$(kubectl get pods -n "$ns" -o json | grep -c "${p##*/}" || true)
  [ "$used" -eq 0 ] && echo "  $p 未被任何 Pod 使用"
done
echo "== Completed 的 Pod =="
kubectl get pods -A --field-selector=status.phase=Succeeded | head -5
echo "== 空闲节点（requests < 20%）=="
python3 - <<'PY'
import json, subprocess
def sh(c): return subprocess.run(c, shell=True, capture_output=True, text=True).stdout
nodes = json.loads(sh("kubectl get nodes -o json"))['items']
pods = json.loads(sh("kubectl get pods -A -o json --field-selector=status.phase=Running"))['items']
def cpu(v): return float(v[:-1])/1000 if str(v).endswith('m') else float(v)
used = {}
for p in pods:
    n = p['spec'].get('nodeName')
    s = sum(cpu(((c.get('resources') or {}).get('requests') or {}).get('cpu', 0)) for c in p['spec']['containers'])
    used[n] = used.get(n, 0) + s
for nd in nodes:
    name = nd['metadata']['name']; cap = cpu(nd['status']['allocatable']['cpu'])
    r = used.get(name, 0)
    print(f"{name}: {r:.2f}/{cap:.0f} 核 ({r/cap:.0%})")
PY
# 预期：列出僵尸 PVC、已完成 Pod、低负载节点
```

## 三、动手 B：把浪费变成动作

### 第 1 步：下调 requests（要留余量）

```bash
kubectl create deployment tune --image=nginx:1.27-alpine --replicas=1 \
  --dry-run=client -o yaml > tune.yaml
python3 - <<'PY'
import re
t = open('tune.yaml', encoding='utf-8').read()
t = t.replace("      containers:\n      - image: nginx:1.27-alpine",
 "      containers:\n      - image: nginx:1.27-alpine\n        resources:\n          requests: {cpu: 500m, memory: 512Mi}")
open('tune.yaml','w',encoding='utf-8').write(t)
PY
kubectl apply -f tune.yaml
kubectl set resources deploy/tune --requests=cpu=50m,memory=64Mi
kubectl get deploy tune -o jsonpath='{.spec.template.spec.containers[0].resources}'; echo
# 预期：requests 从 500m/512Mi 降到 50m/64Mi，可调度空间变大
```

| 下调依据 | 做法 |
| --- | --- |
| P95 用量 | requests ≈ P95 × 1.2 |
| 突发型 | requests 低 + limits 高 |
| 延迟敏感 | 留 1.5 倍余量 |

### 第 2 步：给测试环境缩零

| 环境 | 策略 |
| --- | --- |
| 生产 | 常开 + HPA |
| 预发 | 工作时间开，夜间缩到 0 |
| 测试 | 按需起（KEDA cron / 手动） |
| Demo | 用完就删 |

```bash
kubectl create namespace demo --dry-run=client -o yaml | kubectl apply -f -
kubectl -n demo create deployment idle --image=nginx:1.27-alpine
kubectl -n demo scale deploy/idle --replicas=0
kubectl -n demo get deploy idle
# 预期：副本 0（夜间/空闲时段的默认做法）
```

### 第 3 步：治理节奏

| 周期 | 动作 |
| --- | --- |
| 每周 | 清理 Completed Pod、无用镜像 |
| 每月 | 复核 requests 与超配清单 |
| 每季度 | 容量评审 + 成本复盘 + 缩容决策 |

```bash
cat > cost-review.md <<'MD'
# 成本评审（2026-12）
- 集群 requests 成本：约 4200 元/月
- 使用率：CPU 18%、内存 34% → 明显超配
- Top 浪费：shop（requests 12 核，使用 2.1 核）
- 动作：把 shop 的 requests 从 4 核降到 1 核（P95 0.8 核 ×1.2）
- 预期节省：约 900 元/月
- 风险：大促前复核，必要时临时上调
MD
head -7 cost-review.md
# 预期：评审结论可执行
```

## 四、动手 C：别把成本优化做成事故

### 第 1 步：三条红线

| 红线 | 原因 |
| --- | --- |
| 不给核心服务降 requests 到 P99 以下 | 会被限流/驱逐 |
| 不删来源不明的 PVC | 可能是唯一数据副本 |
| 不对有状态服务做激进缩容 | 恢复慢、可能丢数据 |

### 第 2 步：变更前的检查

```bash
cat > safe-change.sh <<'SH'
#!/usr/bin/env bash
D="${1:-tune}"
echo "当前 requests/limits:"
kubectl get deploy "$D" -o jsonpath='{.spec.template.spec.containers[0].resources}{"\n"}'
echo "近 1 小时实际用量（usage）:"
kubectl top pod -l app="$D" 2>/dev/null | head -3
echo "近 1 小时重启数:"
kubectl get pods -l app="$D" -o jsonpath='{range .items[*]}{.status.containerStatuses[0].restartCount}{" "}{end}{"\n"}'
SH
chmod +x safe-change.sh && ./safe-change.sh tune
# 预期：变更前有数据支撑
```

### 第 3 步：把成本指标纳入监控

| 指标 | 采集 |
| --- | --- |
| 每 ns requests 成本 | 定时跑 `charge.py` |
| 超配 Pod 数 | `overprovision.py` |
| 僵尸 PVC 数 | 巡检脚本 |
| 镜像总量 | `crictl images` |

```bash
echo "原则：先看使用率，再谈单价；先把 requests 调准，再谈买预留实例。"
# 预期：打印原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 账单涨但负载没涨 | 僵尸资源/超配 | `charge.py` + PVC 巡检 |
| 加不了 Pod | requests 满 | `overprovision.py` |
| 成本降了但频繁 OOM | requests 降过头 | `kubectl top` + 重启数 |
| 存储费用高 | 未清理快照/僵尸卷 | `get pvc,pv` |
| 网络费用高 | 跨区/出网 | 流量监控 |

## 六、五个坑

1. **按峰值拍 requests**
   现象：使用率 10%，钱白花。
   怎么避免：P95 × 1.2。

2. **一上来买预留实例**
   现象：先固化浪费。
   怎么避免：先调准 requests。

3. **删 PVC 前不看引用**
   现象：删掉唯一数据。
   怎么避免：先查 Pod/备份。

4. **对所有环境一视同仁**
   现象：测试环境烧生产级别的钱。
   怎么避免：分环境策略。

5. **优化不看业务**
   现象：省了钱，SLA 掉了。
   怎么避免：红线 + 灰度。

## 七、本章要点与练习

**要点**

- 成本四块：计算、存储、网络、平台；
- 三个利用率：请求率、使用率、配比；
- 超配是最常见的浪费，用 usage/requests 找；
- 僵尸 PVC、Completed Pod、超大镜像是三大隐形支出；
- 优化要留红线，别把成本治理做成事故。

**练习**

1. 跑 `charge.py`，写出成本前三的命名空间与原因。
2. 找一个 usage/requests < 20% 的 Pod 并给出新值。
3. 清理所有 Completed Pod 并记录释放的资源。
4. 给测试环境写一个"夜间缩零"的方案。
5. 写三条成本优化红线。
