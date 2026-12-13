---
title: 监控与日志：集群侧到底要盯什么（手把手）
module: 熟练篇
summary: 从"监控大盘全绿，用户已经在投诉"讲起，先讲清集群侧必须盯的四类对象与阈值，再动手装一个能用的采集链路，把节点、Pod、控制面、事件四类信号收上来，并验证"故意造故障时大盘真的会红"。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：主路线用 k3s 自带的 metrics + `kubectl` 事件；完整 Prometheus 栈需要 4GB 内存，资源紧张时只做第 A/B 节。

| 系统 | 方案 | 资源 |
| --- | --- | --- |
| k3s | 自带 metrics-server、可加 ServiceMonitor | 2G |
| kind | 需装 metrics-server | 2G |
| Prometheus 栈 | helm 或 yaml | 4G+ |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| metrics-server | `kubectl top` 可用 |
| 一个能造故障的应用 | 下面会给 |

```bash
kubectl top pods -A 2>/dev/null | head -3 || echo "metrics 未就绪"
mkdir -p ~/cn-lab/monitor && cd ~/cn-lab/monitor
# 预期：能看到用量
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：四类对象与阈值

### 四类监控对象

| 对象 | 关键指标 | 阈值示例 |
| --- | --- | --- |
| 节点 | CPU/内存/磁盘/负载 | CPU > 80% 10min |
| Pod | 重启数/就绪数/资源 | 重启 > 3 |
| 控制面 | apiserver 延迟/etcd fsync | P99 > 1s |
| 事件 | 驱逐/失败调度/拉镜像失败 | 出现即告警 |

### 四个"必须告警"的信号

```text
1. 节点 NotReady（最短 30s 内要知道）
2. Pod 重启次数增长（CrashLoop 早期）
3. 磁盘可用 < 15%（拖久了整节点崩）
4. 调度失败（Pending 持续 > 5min）
```

### 事件与日志的分工

| 数据 | 保留 | 用途 |
| --- | --- | --- |
| 事件（Events） | 默认 1 小时 | 近期故障 |
| 容器日志 | 取决于采集 | 应用报错 |
| 审计日志 | 按合规 | 追责 |

### 五个"装了却看不见"的原因

| 原因 | 表现 |
| --- | --- |
| 只看资源不看业务 | CPU 正常但 5xx 很高 |
| 阈值太宽 | 一直不触发 |
| 没有事件采集 | 驱逐/调度失败看不到 |
| 日志没结构化 | 搜不到关键字 |
| 告警没有路由 | 发了没人看 |

## 二、动手 A：把四类信号收上来

### 第 1 步：节点与 Pod 指标

```bash
kubectl top nodes
kubectl top pods -A --sort-by=memory | head -5
kubectl get --raw /api/v1/nodes/$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')/proxy/stats/summary 2>/dev/null | head -c 200; echo
# 预期：节点/Pod 用量；最后一条能拿到 kubelet summary（部分环境 403 属正常）
```

### 第 2 步：事件采集（最容易被忽略）

```bash
cat > events.sh <<'SH'
#!/usr/bin/env bash
# 持续把事件落到文件，按严重程度过滤
kubectl get events -A -w -o custom-columns=\
TIME:.lastTimestamp,NS:.metadata.namespace,TYPE:.type,REASON:.reason,OBJ:.involvedObject.name,MSG:.message \
  --no-headers | grep -E 'Warning|Failed|Evicted|Unhealthy' | tee -a events.log
SH
chmod +x events.sh
timeout 15 ./events.sh > /dev/null 2>&1 &
sleep 2
kubectl run evtest --image=nginx:bad-tag --restart=Never
sleep 10
tail -3 events.log 2>/dev/null || echo "暂无 Warning 事件"
kubectl delete pod evtest 2>/dev/null
# 预期：events.log 里出现 Failed/ErrImagePull
```

### 第 3 步：日志按结构化输出

```bash
cat > app-log.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: structured, labels: {app: structured}}
spec:
  containers:
    - name: c
      image: busybox:1.36
      command: ["sh", "-c"]
      args:
        - |
          i=0
          while true; do
            echo "{\"ts\":\"$(date -Iseconds)\",\"level\":\"info\",\"msg\":\"tick\",\"i\":$i}"
            i=$((i+1)); sleep 2
          done
YAML
kubectl apply -f app-log.yaml
sleep 6
kubectl logs structured --tail=2
# 预期：每行是合法 JSON（便于检索与聚合）
kubectl delete pod structured
```

| 日志格式 | 检索难度 |
| --- | --- |
| 纯文本 | 靠正则，易漏 |
| JSON | 按字段过滤 |
| 带 trace_id | 可跨服务串 |

### 第 4 步：把阈值写成检查脚本

```bash
cat > check.py <<'PY'
import json, subprocess, sys

def sh(c): return subprocess.run(c, shell=True, capture_output=True, text=True).stdout
nodes = json.loads(sh("kubectl get nodes -o json"))
bad = []
for n in nodes['items']:
    name = n['metadata']['name']
    for c in n['status'].get('conditions', []):
        if c['type'] in ('Ready','MemoryPressure','DiskPressure') and \
           ((c['type']=='Ready' and c['status']!='True') or (c['type']!='Ready' and c['status']=='True')):
            bad.append(f'{name}: {c["type"]}={c["status"]}')

pods = json.loads(sh("kubectl get pods -A -o json"))
restart = []
for p in pods['items']:
    for cs in p['status'].get('containerStatuses', []) or []:
        if cs.get('restartCount', 0) >= 3:
            restart.append(f'{p["metadata"]["namespace"]}/{p["metadata"]["name"]} restarts={cs["restartCount"]}')

print('节点异常:', bad or '无')
print('重启过多:', restart[:5] or '无')
sys.exit(1 if (bad or restart) else 0)
PY
python3 check.py; echo "退出码=$?"
# 预期：无异常时退出码 0；有异常时 1（可直接接告警）
```

## 三、动手 B：故意造故障，验证"能看见"

### 第 1 步：造 CrashLoop 并确认能发现

```bash
kubectl run cl --image=busybox:1.36 --restart=Always -- sh -c 'exit 1'
sleep 40
python3 check.py; echo "退出码=$?"
kubectl get pod cl -o jsonpath='{.status.containerStatuses[0].restartCount}'; echo
# 预期：check.py 报出重启过多，退出码 1
kubectl delete pod cl
```

### 第 2 步：造 Pending 并确认能发现

```bash
kubectl run big --image=nginx:1.27-alpine --restart=Never \
  --overrides='{"spec":{"containers":[{"name":"c","image":"nginx:1.27-alpine","resources":{"requests":{"cpu":"64"}}}]}}'
sleep 15
kubectl get pod big
kubectl get events --field-selector reason=FailedScheduling | tail -2
kubectl delete pod big
# 预期：Pending + FailedScheduling 事件
```

### 第 3 步：磁盘水位检查

```bash
df -h / | tail -1
df -h /var/lib 2>/dev/null | tail -1 || true
# 预期：Use% 低于 80%；超过就该清理镜像与日志
```

| 清理对象 | 命令 |
| --- | --- |
| 无用镜像 | `crictl rmi --prune` |
| 已退出容器 | `crictl rm $(crictl ps -a -q --state exited)` |
| 旧日志 | 配 logrotate 或 kubelet 的 `container-log-max-size` |

## 四、动手 C：Prometheus 栈（选做）

### 第 1 步：最小安装

```bash
kubectl create namespace monitoring --dry-run=client -o yaml | kubectl apply -f -
# 用 helm（有 helm 时）：
# helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
# helm install kps prometheus-community/kube-prometheus-stack -n monitoring --set grafana.adminPassword=Lab-Pass-2026!
echo "无 helm 时跳过；k3s 也可用其自带 metrics 完成本章其余实验"
# 预期：打印安装方式
```

### 第 2 步：三条最有用的 PromQL

| 目的 | 查询 |
| --- | --- |
| 节点 CPU 使用率 | `100 - avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m]))*100` |
| Pod 重启增长 | `increase(kube_pod_container_status_restarts_total[1h]) > 0` |
| 磁盘可用 | `node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"} < 0.15` |

```bash
cat > promql.md <<'MD'
# 三条起步查询
1. 节点 CPU：100 - avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m]))*100
2. 重启增长：increase(kube_pod_container_status_restarts_total[1h]) > 0
3. 磁盘不足：node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"} < 0.15
MD
head -4 promql.md
# 预期：查询清单可复制
```

### 第 3 步：告警路由最小配置

| 级别 | 条件 | 路由 |
| --- | --- | --- |
| P0 | 节点 NotReady / 磁盘 < 5% | 电话 |
| P1 | 重启增长 / Pending > 5min | 群 |
| P2 | 水位 > 80% | 日报 |

```bash
echo "告警三问：谁收？多久响应？多久升级？答不上就别上线。"
# 预期：打印三问
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 大盘全绿但业务慢 | 只有资源指标 | 加业务指标 |
| 告警从不触发 | 阈值太宽/无数据 | 查指标是否在采 |
| 找不到驱逐原因 | 没采事件 | `get events` / 事件采集 |
| `kubectl top` 空 | metrics-server | kube-system |
| 磁盘突然满 | 镜像/日志堆积 | `df` + `crictl images` |
| 告警发错人 | 无路由分级 | Alertmanager 配置 |

## 六、五个坑

1. **只监控机器不监控对象**
   现象：节点正常，Pod 全 CrashLoop。
   怎么避免：四类对象都盯。

2. **事件不落盘**
   现象：一小时后什么都查不到。
   怎么避免：事件采集到日志系统。

3. **日志全是纯文本**
   现象：排障靠肉眼 grep。
   怎么避免：JSON + trace_id。

4. **告警阈值照抄**
   现象：天天误报，最后没人看。
   怎么避免：按自己基线调。

5. **不做容量趋势**
   现象：突然满盘。
   怎么避免：周度趋势 + 预测。

## 七、本章要点与练习

**要点**

- 四类对象：节点、Pod、控制面、事件；
- 四个必告警信号：NotReady、重启增长、磁盘不足、Pending；
- 事件是短期排障的关键，必须采集；
- 日志结构化才可检索；
- 告警要分级与路由。

**练习**

1. 把 `check.py` 改成输出 JSON，便于接告警。
2. 造一个 `DiskPressure`（写满临时盘）并观察节点状态。
3. 给 `events.sh` 加时间戳与命名空间过滤。
4. 用 `crictl images` 找出最大的三个镜像。
5. 写三条告警规则（PromQL）并说明阈值依据。
