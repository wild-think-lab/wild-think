---
title: 网络与存储排障：Pod 不通、PVC 挂不上（手把手）
module: 入门篇
summary: 从"同一个 Service，有的 Pod 能通有的不通"讲起，先讲清 Pod 网络的五层（DNS/Service/Endpoint/CNI/MTU），再动手用一套命令把 MTU 不一致、跨节点不通、PVC Pending、挂载卡住四类问题逐个复现并修好。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：k3s 默认 Flannel + local-path 存储，足够做完本章；kind 需要装 local-path 或用 emptyDir 演示。

| 系统 | 集群 | 存储 |
| --- | --- | --- |
| Rocky / Alma / Ubuntu / Debian | k3s（含 flannel + local-path） | 自带 |
| CentOS 7 | k3s | 自带 |
| kind | 需 `local-path-provisioner` | 或改用 hostPath |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| busybox / nicolaka-netshoot | 网络排查工具箱 |
| 一个 PVC | 下面会给 |

```bash
kubectl get nodes
kubectl get sc 2>/dev/null || echo "无 StorageClass"
mkdir -p ~/cn-lab/netstor && cd ~/cn-lab/netstor
# 预期：节点 Ready；k3s 会显示 local-path
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：五层网络与四类存储问题

### Pod 网络的五层

```text
1 DNS：svc.ns.svc.cluster.local 能不能解析
2 Service：ClusterIP 是否被正确 DNAT
3 Endpoints：有没有后端地址
4 CNI：跨节点 Pod IP 是否可达
5 MTU：大包是否被丢（能 ping 不能传文件）
```

| 层 | 典型命令 | 判据 |
| --- | --- | --- |
| DNS | `nslookup` | 返回 ClusterIP |
| Service | `curl ClusterIP` | 有响应 |
| Endpoints | `get ep` | 地址非空 |
| CNI | Pod 间 `ping` | 通 |
| MTU | `ping -s 1400 -M do` | 不分片能通 |

### 存储的四类问题

| 问题 | 表现 |
| --- | --- |
| PVC Pending | 没有可用 PV/SC 不匹配 |
| 挂载超时 | NFS/iSCSI 后端不可达 |
| 只读挂载 | 被其他节点占用（RWO） |
| 数据丢失 | 用了 emptyDir / 节点本地盘 |

### 访问模式

| 模式 | 含义 |
| --- | --- |
| RWO | 单节点读写 |
| ROX | 多节点只读 |
| RWX | 多节点读写（需 NFS/CephFS） |

## 二、动手 A：网络五层逐层验

### 第 1 步：起两个客户端和服务端

```bash
kubectl create deployment srv --image=nginx:1.27-alpine --replicas=2
kubectl expose deploy srv --port=80 --name=srv
kubectl run c1 --image=nicolaka/netshoot --restart=Never -- sleep 3600
kubectl wait --for=condition=Ready pod/c1 --timeout=180s
kubectl get pods -o wide | grep -E 'srv|c1'
# 预期：srv 两个 Pod 有 Pod IP；c1 就绪
```

### 第 2 步：按五层顺序验

```bash
echo "== 1 DNS =="
kubectl exec c1 -- nslookup srv.default.svc.cluster.local | tail -4
echo "== 2 Service =="
kubectl exec c1 -- curl -s -o /dev/null -w '%{http_code}\n' http://srv
echo "== 3 Endpoints =="
kubectl get ep srv
echo "== 4 Pod 直连 =="
IP=$(kubectl get pod -l app=srv -o jsonpath='{.items[0].status.podIP}')
kubectl exec c1 -- curl -s -o /dev/null -w "%{http_code}\n" "http://$IP"
# 预期：全 200；三层都有输出
```

### 第 3 步：复现 MTU 问题

```bash
kubectl exec c1 -- ping -c 2 -s 1400 -M do srv
# 预期：正常集群可通；若不通，说明 MTU 配置有问题（见下）
kubectl exec c1 -- ip link show eth0 | head -2
kubectl get nodes -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.status.nodeInfo.kubeletVersion}{"\n"}{end}'
# 预期：能看到 Pod 内 MTU 与节点网卡 MTU 的差异（flannel 通常 1450）
```

| 现象 | 判据 |
| --- | --- |
| 小包通、大包不通 | MTU 不匹配（隧道封装少 50 字节） |
| TLS 握手卡住 | 典型 MTU 症状 |
| 只有跨节点失败 | CNI/路由/防火墙 |

### 第 4 步：抓一次包看真相

```bash
kubectl exec c1 -- sh -c 'timeout 3 tcpdump -i any -c 5 port 80 2>/dev/null' &
sleep 1
kubectl exec c1 -- curl -s http://srv -o /dev/null
wait
# 预期：能看到 SYN/SYN-ACK（或只有 SYN → 说明被拦）
```

## 三、动手 B：PVC 从 Pending 到挂上

### 第 1 步：申请一个 PVC

```bash
cat > pvc.yaml <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: data}
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests: {storage: 1Gi}
YAML
kubectl apply -f pvc.yaml
kubectl get pvc data
# 预期：k3s 上很快 Bound（local-path 自动供给）
```

### 第 2 步：复现 Pending 的四种原因

```bash
# 原因 1：storageClassName 写错
kubectl patch pvc data --type=merge -p '{"spec":{"storageClassName":"not-exist"}}' 2>/dev/null || \
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: bad-sc}
spec:
  storageClassName: not-exist
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 1Gi}}
YAML
kubectl get pvc bad-sc
kubectl describe pvc bad-sc | grep -A3 Events | head -4
# 预期：Pending；事件里提示 storageclass not found
```

```bash
# 原因 2：请求容量超过可用
cat > big-pvc.yaml <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: too-large}
spec:
  accessModes: [ReadWriteOnce]
  resources: {requests: {storage: 500Gi}}
YAML
kubectl apply -f big-pvc.yaml
kubectl get pvc too-large
# 预期：Pending（容量不足时不会绑定）
```

```bash
# 原因 3：访问模式不支持（RWO 被要求 RWX）
cat > rwx.yaml <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: want-rwx}
spec:
  accessModes: [ReadWriteMany]
  resources: {requests: {storage: 1Gi}}
YAML
kubectl apply -f rwx.yaml
kubectl get pvc want-rwx
kubectl describe pvc want-rwx | grep -A2 Events | head -3
# 预期：Pending（local-path 不支持 RWX）
```

```bash
# 原因 4：Pod 用了不存在的 PVC 名
cat > pod-badpvc.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: uses-missing}
spec:
  containers: [{name: c, image: nginx:1.27-alpine}]
  volumes:
    - name: v
      persistentVolumeClaim: {claimName: no-such-pvc}
YAML
kubectl apply -f pod-badpvc.yaml
sleep 8
kubectl get pod uses-missing
kubectl describe pod uses-missing | grep -A2 Events | head -4
# 预期：Pending；事件显示 persistentvolumeclaim "no-such-pvc" not found
```

### 第 3 步：挂上并验证读写

```bash
cat > pod-ok.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: writer}
spec:
  containers:
    - name: c
      image: busybox:1.36
      command: ["sh", "-c", "echo hello > /data/a.txt && sleep 3600"]
      volumeMounts: [{name: v, mountPath: /data}]
  volumes:
    - name: v
      persistentVolumeClaim: {claimName: data}
YAML
kubectl apply -f pod-ok.yaml
kubectl wait --for=condition=Ready pod/writer --timeout=120s
kubectl exec writer -- cat /data/a.txt
kubectl get pv | head -3
# 预期：输出 hello；PV 状态 Bound
```

| 检查 | 命令 |
| --- | --- |
| 绑定关系 | `get pvc` + `get pv` |
| 实际挂载点 | `describe pod` 的 Mounts |
| 写入权限 | `exec ... touch` |

## 四、动手 C：NFS 卡住与扩容

### 第 1 步：NFS 挂载超时的表现

| 现象 | 原因 |
| --- | --- |
| Pod ContainerCreating 很久 | NFS 不可达 |
| `df` 卡住 | 硬挂载（hard mount） |
| 删除 Pod 卡 Terminating | 卸载阻塞 |

```bash
kubectl get pod -o json | python3 -c "
import json,sys
d=json.load(sys.stdin)
for p in d['items']:
    for v in p['spec'].get('volumes',[]):
        if 'nfs' in v: print(p['metadata']['name'], v['nfs'])
" 2>/dev/null | head -3
# 预期：列出使用 NFS 的 Pod（没有则为空）
```

### 第 2 步：扩容 PVC（SC 支持时）

```bash
kubectl patch pvc data -p '{"spec":{"resources":{"requests":{"storage":"2Gi"}}}}'
kubectl get pvc data
kubectl describe pvc data | grep -i -A2 'resize\|condition' | head -6
# 预期：local-path 不支持扩容 → 报错或条件里提示；支持扩容的 SC 会显示 FileSystemResizePending
```

### 第 3 步：存储选型与数据安全

| 场景 | 建议 |
| --- | --- |
| 单节点测试 | local-path |
| 多节点共享读 | NFS/CephFS |
| 数据库 | 云盘/本地 SSD + 反亲和 |
| 备份 | 快照 + 异地 |

```bash
echo "铁律：StatefulSet 必须配 volumeClaimTemplates，且存储类要能跨节点漂移。"
# 预期：打印铁律
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| DNS 解析失败 | 跨 ns 短名/CoreDNS | `nslookup` 全名 |
| Service 502/超时 | Endpoints 为空 | `get ep` |
| 小包通大包不通 | MTU | `ping -M do` |
| 只有跨节点失败 | CNI/防火墙 | 节点间 Pod IP ping |
| PVC Pending | SC/容量/模式 | `describe pvc` 事件 |
| 挂载卡住 | NFS 不可达 | 后端可达性 |
| 多副本抢盘 | RWO | 改 RWX 或单副本 |

## 六、五个坑

1. **用短名跨 namespace**
   现象：解析失败。
   怎么避免：全名 `svc.ns.svc.cluster.local`。

2. **忽略 MTU**
   现象：HTTP 小请求正常，上传大文件失败。
   怎么避免：核对 Pod 与节点 MTU。

3. **RWO 给多副本用**
   现象：第二个 Pod 挂不上。
   怎么避免：单副本或用 RWX。

4. **PVC 容量拍脑袋**
   现象：跑一段时间写满。
   怎么避免：按增长率预留 + 监控。

5. **用 emptyDir 存业务数据**
   现象：Pod 重建数据全丢。
   怎么避免：PVC。

## 七、本章要点与练习

**要点**

- 网络按 DNS → Service → Endpoints → CNI → MTU 五层查；
- MTU 问题的典型症状是"小包通、大包不通"；
- PVC Pending 九成是 SC 名、容量、访问模式三类；
- RWO 不能多节点同时写；
- 存储选型先看是否需要跨节点共享。

**练习**

1. 把 `srv` 的 Service `targetPort` 改错，复现 502 并修回。
2. 用 `ping -s 1472 -M do` 找出真实 MTU 上限。
3. 造一个 `ReadWriteMany` 的 PVC，记录失败事件原文。
4. 把一个 Pod 的 PVC 换成不存在的名字，观察 Pending 事件。
5. 写出"PVC Pending"的四步排查顺序。
