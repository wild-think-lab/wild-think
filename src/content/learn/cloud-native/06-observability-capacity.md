---
title: 观测与容量：让集群看得见、算得清（手把手）
module: 熟练篇
summary: 从"集群卡了三天才发现，业务说早就变慢了"讲起，先讲清指标/日志/追踪三层各回答什么问题、容量该用哪四个数算，再动手装上 metrics-server、查出真实的资源水位、按峰值与冗余算出该加几台机器，并识别"碎片与超卖"这两种隐形浪费。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：k3s 自带 metrics-server；kind 需要单独装。

| 系统 | k3s | kind |
| --- | --- | --- |
| Rocky / Alma / CentOS 7 / Ubuntu / Debian | 自带 metrics-server | 需 `kubectl apply -f components.yaml` |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| metrics-server | 看资源用量 |
| 一点压测 | 造出真实水位 |

```bash
kubectl get nodes
kubectl top nodes 2>/dev/null || echo "metrics-server 未就绪"
mkdir -p ~/cn-lab/obs && cd ~/cn-lab/obs
# 预期：能拿到节点资源用量
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：三层观测各回答什么

### 三层分工

| 层 | 回答 | 数据形态 | 成本 |
| --- | --- | --- | --- |
| 指标 Metrics | 有多少/多快 | 时间序列（数字） | 低 |
| 日志 Logs | 发生了什么 | 文本事件 | 中 |
| 追踪 Traces | 慢在哪一跳 | 调用链 | 高 |

**顺序**：先用指标发现异常，再用日志定位原因，最后用追踪找出跨服务瓶颈。

### 观测的四个黄金信号

| 信号 | 指标 | 告警示例 |
| --- | --- | --- |
| 延迟 | P95/P99 | P99 > 500ms 持续 5min |
| 流量 | QPS | 突降 50% |
| 错误 | 5xx 率 | > 0.5% |
| 饱和度 | CPU/内存/连接数 | > 80% 持续 10min |

### 容量的四个数

```text
1. 峰值（不是平均）：过去 30 天的 P95 峰值
2. 单副本承载：压测得出的每副本 QPS
3. 冗余系数：至少 N+1（关键服务 N+2）
4. 增长：按月增长率预留
所需副本 = 峰值QPS / 单副本QPS × 冗余系数 × (1 + 增长率)
```

### 两种隐形浪费

| 浪费 | 表现 | 量化 |
| --- | --- | --- |
| 碎片 | 每台都剩一点，但放不下新 Pod | 节点可分配 - 已分配 |
| 超卖 | requests 之和 > 实际需求 | requests vs 实际使用 |

## 二、动手 A：让集群"看得见"

### 第 1 步：装/确认 metrics-server

```bash
kubectl top nodes 2>/dev/null || {
  kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
  # kind 需要加 --kubelet-insecure-tls
  kubectl -n kube-system patch deploy metrics-server --type=json \
    -p='[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]' 2>/dev/null || true
  kubectl -n kube-system rollout status deploy/metrics-server --timeout=180s
}
kubectl top nodes
kubectl top pods -A --sort-by=cpu | head -5
# 预期：节点 CPU/内存百分比 + 最吃 CPU 的 5 个 Pod
```

### 第 2 步：造一个可观测的应用

```bash
kubectl create deployment stress --image=polinux/stress --replicas=1 -- \
  stress --cpu 1 --vm 1 --vm-bytes 100M --timeout 300s
kubectl wait --for=condition=Available deploy/stress --timeout=120s
sleep 30
kubectl top pod -l app=stress
# 预期：该 Pod CPU 接近 1 核，内存约 100Mi
```

### 第 3 步：用 describe 与事件做"第二层"

```bash
kubectl describe node $(kubectl get nodes -o jsonpath='{.items[0].metadata.name}') | \
  sed -n '/Allocated resources/,/Events/p' | head -12
kubectl get events --sort-by=.lastTimestamp | tail -5
# 预期：节点已分配 requests/limits 汇总 + 最近事件
```

| 命令 | 看什么 |
| --- | --- |
| `kubectl top` | 实际用量（近实时） |
| `describe node` | 已分配 requests（调度视角） |
| `get events` | 调度/驱逐/拉镜像失败 |
| `kubectl get pod -o yaml` | 探针与状态细节 |

## 三、动手 B：算清容量

### 第 1 步：采集四个数（用脚本算，不靠感觉）

```bash
cat > capacity.py <<'PY'
import json, subprocess

def sh(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True).stdout

nodes = json.loads(sh("kubectl get nodes -o json"))
pods = json.loads(sh("kubectl get pods -A -o json"))

alloc_cpu = alloc_mem = 0
cap_cpu = cap_mem = 0
for n in nodes['items']:
    a = n['status']['allocatable']
    def cpu(v):
        return float(v[:-1]) if v.endswith('m') else float(v) * 1000
    def mem(v):
        unit = v[-2:] if v[-2:] in ('Ki','Mi','Gi') else v[-1:]
        num = float(v[:-len(unit)])
        return num * {'Ki':1/1024,'Mi':1,'Gi':1024,'K':1/1024/1024,'M':1/1024,'G':1}[unit]
    cap_cpu += cpu(a['cpu']); cap_mem += mem(a['memory'])

req_cpu = req_mem = 0
for p in pods['items']:
    if p['status'].get('phase') != 'Running':
        continue
    for c in p['spec']['containers']:
        r = (c.get('resources') or {}).get('requests') or {}
        if 'cpu' in r:
            v = r['cpu']; req_cpu += float(v[:-1]) if v.endswith('m') else float(v)*1000
        if 'memory' in r:
            v = r['memory']
            unit = v[-2:] if v[-2:] in ('Ki','Mi','Gi') else v[-1:]
            num = float(v[:-len(unit)])
            req_mem += num * {'Ki':1/1024,'Mi':1,'Gi':1024,'K':1/1024/1024,'M':1/1024,'G':1}[unit]

print(f'可分配 CPU: {cap_cpu:.0f}m  已请求: {req_cpu:.0f}m  水位: {req_cpu/cap_cpu:.1%}')
print(f'可分配内存: {cap_mem:.0f}Mi 已请求: {req_mem:.0f}Mi 水位: {req_mem/cap_mem:.1%}')
print('若水位 > 80% 且实际使用远低于请求 → 超卖/碎片，先调 requests')
PY
python3 capacity.py
# 预期：输出 CPU 与内存的"请求水位"（这是调度视角，不是实际用量）
```

### 第 2 步：按公式算需要几个副本

```bash
cat > replicas.py <<'PY'
peak_qps = 1200          # 过去 30 天 P95 峰值
per_replica = 150        # 压测得到的单副本 QPS
redundancy = 1.5         # N+1，保守取 1.5
growth = 0.2             # 未来 3 个月增长 20%

need = peak_qps / per_replica * redundancy * (1 + growth)
print(f'需要副本数 ≈ {need:.1f} → 取整 {int(-(-need//1))}')
print(f'验证：{int(-(-need//1))} × {per_replica} = {int(-(-need//1))*per_replica} QPS 承载')
PY
python3 replicas.py
# 预期：需要副本数 ≈ 14
```

| 输入 | 怎么拿 |
| --- | --- |
| 峰值 QPS | 监控/网关日志 |
| 单副本 QPS | 压测（wrk/vegeta） |
| 冗余系数 | 关键 2.0，普通 1.5 |
| 增长率 | 业务给的预测 |

### 第 3 步：识别碎片

```bash
kubectl describe node $(kubectl get nodes -o jsonpath='{.items[0].metadata.name}') | \
  grep -A6 'Allocated resources'
kubectl get pods -A -o json | python3 -c "
import json,sys
d=json.load(sys.stdin)
n=0
for p in d['items']:
    if p['status'].get('phase')=='Running' and not (p['spec']['containers'][0].get('resources') or {}).get('requests'):
        n+=1
print('未设 requests 的容器数:', n)
"
# 预期：能看出"很多容器没设 requests"——这就是碎片与超卖的根源
```

## 四、动手 C：一次容量评审

### 第 1 步：写下评审四问

| 问题 | 数据来源 | 结论示例 |
| --- | --- | --- |
| 峰值多少 | 监控 P95 | 1200 QPS |
| 单副本能扛多少 | 压测报告 | 150 QPS |
| 冗余够不够 | 副本数 × 单副本 / 峰值 | 1.75 倍，够 |
| 三个月后呢 | 增长率 | 需要 +3 副本 |

```bash
cat > review.md <<'MD'
# 容量评审（2026-12）
- 服务：订单查询
- 峰值：1200 QPS（P95，近 30 天）
- 单副本：150 QPS（压测，P99 < 300ms）
- 当前副本：8 → 承载 1200 QPS，冗余 1.0（不足）
- 建议：副本 12（冗余 1.5），预留 3 个月增长 → 14
- 触发扩容阈值：CPU 平均 > 60% 持续 10 分钟
- 复核周期：每月
MD
cat review.md
# 预期：一份可执行的评审结论
```

### 第 2 步：把告警阈值落到规则

| 信号 | 阈值 | 动作 |
| --- | --- | --- |
| CPU 平均 | 60% 持续 10 分钟 | HPA 扩容 |
| 内存 | 85% 持续 5 分钟 | 告警（内存不能靠 HPA） |
| 节点 NotReady | 立即 | P0 |
| P99 延迟 | 基线 1.5 倍 | P1 |
| 5xx | 0.5% | P1 |

```bash
cat > hpa.yaml <<'YAML'
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: {name: web}
spec:
  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: web}
  minReplicas: 2
  maxReplicas: 10
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 300
  metrics:
    - type: Resource
      resource: {name: cpu, target: {type: Utilization, averageUtilization: 60}}
YAML
kubectl apply -f hpa.yaml 2>/dev/null || echo "没有 web Deployment 时先创建"
# 预期：HPA 创建（scaleDown 有 5 分钟稳定窗口，防抖）
```

### 第 3 步：观测成本意识

| 项 | 影响 | 优化 |
| --- | --- | --- |
| 指标基数 | 高基数标签打爆存储 | 限制 label 取值 |
| 日志量 | 全量采集很贵 | 分级 + 采样 |
| 追踪采样率 | 100% 采样成本高 | 1%–10% 头部/尾部采样 |
| 保留期 | 越长越贵 | 热 7 天 + 冷 90 天 |

```bash
echo "经验值：指标保留 15 天、日志热 7 天、追踪 1% 采样，能覆盖 90% 的排障场景。"
# 预期：打印经验值
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `kubectl top` 无数据 | metrics-server 未就绪 | `get pods -n kube-system` |
| Pod 一直 Pending 但节点"看起来空" | 碎片/requests 占满 | `describe node` 已分配 |
| 实际 CPU 很低但扩容了 | requests 设太小 | requests vs 实际 |
| HPA 反复震荡 | 没有稳定窗口 | `behavior.scaleDown` |
| 监控卡顿 | 指标基数爆炸 | label 取值数量 |

## 六、五个坑

1. **用平均值算容量**
   现象：大促当天直接打满。
   怎么避免：用 P95/P99 峰值。

2. **忘掉冗余**
   现象：一台节点维护就容量不足。
   怎么避免：N+1 起步。

3. **内存也用 HPA**
   现象：扩了反而 OOM 更多（内存是"用量型"指标）。
   怎么避免：内存靠 Vertical/调参，不靠 HPA。

4. **日志全量采**
   现象：观测成本超过机器成本。
   怎么避免：分级 + 采样 + 保留期。

5. **只看集群不看业务**
   现象：CPU 很闲但用户很慢。
   怎么避免：加业务指标（成功率、P99）。

## 七、本章要点与练习

**要点**

- 指标先发现、日志再定位、追踪找瓶颈；
- 四个黄金信号：延迟、流量、错误、饱和度；
- 容量 = 峰值 / 单副本 × 冗余 × 增长；
- 碎片与超卖是两种隐形浪费，根因是 requests 不准；
- 观测本身有成本，采样与保留期要设计。

**练习**

1. 跑 `capacity.py`，把输出整理成一句话结论。
2. 把 `stress` 的 requests 从"未设"改成 `cpu: 200m`，重跑水位统计。
3. 用 `kubectl top pod --containers` 找出最吃内存的容器。
4. 给 HPA 加 `memory` 指标，解释为什么不推荐。
5. 写一份 10 行的月度容量评审模板。
