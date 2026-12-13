---
title: 备份恢复与集群灾难演练（手把手）
module: 进阶篇
summary: 从"以为有备份，真出事时发现只备份了 YAML，数据没了"讲起，先讲清集群要备的四样东西与会话式恢复顺序，再动手做一次完整演练：备份 etcd、备份资源清单、删掉一个命名空间、按顺序恢复并验证业务回来。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：k3s 用 `k3s etcd-snapshot`；kind 无法直接快照 etcd（用清单备份演练）。**演练请在可销毁的集群上做**。

| 系统 | etcd 快照 | 说明 |
| --- | --- | --- |
| k3s | `k3s etcd-snapshot save` | 内置 |
| kubeadm | `etcdctl snapshot save` | 需证书 |
| kind | 不支持（临时集群） | 只做资源备份演练 |
| 云托管 | 控制台备份 | 建议开启 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 可销毁集群 | 演练会删资源 |
| 一个测试命名空间 | 下面会给 |
| 备份目录 | `/tmp/backup` |

```bash
kubectl get nodes
mkdir -p /tmp/backup && cd /tmp/backup
# 预期：节点 Ready
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：要备的四样东西

| 对象 | 内容 | 丢了会怎样 |
| --- | --- | --- |
| etcd | 全部 API 对象 | 集群"失忆" |
| PV 数据 | 业务数据 | 数据没了 |
| 外部依赖 | 镜像、Secret 源、证书 | 恢复后起不来 |
| 配置与清单 | Git 里的 YAML/Helm | 能重建结构 |

### 恢复顺序

```text
1 恢复 etcd（集群骨架）
2 恢复 PV/PVC 数据
3 恢复 Secret/ConfigMap（若不在 etcd 快照里）
4 恢复工作负载
5 验证入口与业务
```

### 三类最坏情况

| 情况 | 处置 |
| --- | --- |
| 单节点故障 | 换节点，Pod 重建 |
| etcd 数据损坏 | 从快照恢复 |
| 整个集群没了 | 新建集群 + 恢复数据 + 重新部署 |

### 备份三问

| 问题 | 判据 |
| --- | --- |
| 备份在哪 | 异地/对象存储，不能同盘 |
| 多久一次 | 关键系统每日 + 变更前 |
| 验证过吗 | 每季度真恢复一次 |

## 二、动手 A：备份

### 第 1 步：备份 etcd（k3s）

```bash
sudo k3s etcd-snapshot save --name drill-$(date +%Y%m%d-%H%M) 2>/dev/null || echo "kind 环境跳过"
sudo ls -lh /var/lib/rancher/k3s/server/db/snapshots 2>/dev/null | tail -3
# 预期：出现 drill-*.zip，大小 > 1MB
```

### 第 2 步：备份资源清单（所有集群都适用）

```bash
cat > backup.sh <<'SH'
#!/usr/bin/env bash
set -euo pipefail
OUT="backup-$(date +%Y%m%d-%H%M)"
mkdir -p "$OUT"
for r in deployments statefulsets daemonsets services ingresses configmaps secrets pvc serviceaccounts; do
  kubectl get "$r" -A -o yaml > "$OUT/$r.yaml" 2>/dev/null || true
done
kubectl get pv -o yaml > "$OUT/pv.yaml" 2>/dev/null || true
kubectl get crd -o yaml > "$OUT/crds.yaml" 2>/dev/null || true
tar czf "$OUT.tgz" "$OUT" && rm -rf "$OUT"
echo "已生成 $OUT.tgz"
SH
chmod +x backup.sh && ./backup.sh
ls -lh backup-*.tgz | tail -1
# 预期：生成一个几 MB 的压缩包
```

### 第 3 步：验证备份"能被读出来"

```bash
tar tzf backup-*.tgz | head -6
tar xzf backup-*.tgz && ls backup-*/ | head -5
grep -c 'kind: Deployment' backup-*/deployments.yaml 2>/dev/null || echo "无 Deployment 或格式不同"
# 预期：能看到各类清单文件（备份可用性的最低验证）
```

## 三、动手 B：删掉一个命名空间再恢复

### 第 1 步：造一个有内容的命名空间

```bash
kubectl create namespace drill --dry-run=client -o yaml | kubectl apply -f -
kubectl -n drill create deployment web --image=nginx:1.27-alpine --replicas=2
kubectl -n drill expose deploy web --port=80
kubectl -n drill create configmap cfg --from-literal=k=v
kubectl -n drill rollout status deploy/web --timeout=120s
kubectl -n drill get all,cm
# 预期：2 个 Pod + Service + ConfigMap
```

### 第 2 步：备份这个 ns 并"误删"

```bash
mkdir -p ns-backup
for r in deployment service configmap; do
  kubectl -n drill get "$r" -o yaml > "ns-backup/$r.yaml"; done
ls ns-backup
kubectl delete namespace drill --wait=true
kubectl get ns | grep drill || echo "命名空间已删除"
# 预期：ns 消失，业务不可访问
```

### 第 3 步：按顺序恢复

```bash
kubectl create namespace drill
# 清理清单里的运行态字段（resourceVersion/uid/status）
python3 - <<'PY'
import re, pathlib
for p in pathlib.Path('ns-backup').glob('*.yaml'):
    t = p.read_text(encoding='utf-8')
    t = re.sub(r'\n\s+(resourceVersion|uid|creationTimestamp|selfLink):.*', '', t)
    t = re.sub(r'\nstatus:.*', '', t, flags=re.S)
    p.write_text(t, encoding='utf-8')
print('清理完成')
PY
for f in configmap service deployment; do kubectl apply -f ns-backup/$f.yaml; done
kubectl -n drill get all,cm
# 预期：ConfigMap、Service、Deployment 都回来，Pod 重新拉起
```

```bash
kubectl -n drill rollout status deploy/web --timeout=180s
kubectl -n drill get ep web
# 预期：Endpoints 有地址，业务恢复
```

| 恢复顺序 | 原因 |
| --- | --- |
| 命名空间 | 先有容器 |
| ConfigMap/Secret | 工作负载依赖 |
| Service | 提供入口 |
| Deployment | 最后起 Pod |

### 第 4 步：恢复后必做的五项验证

| 验证 | 命令 | 判据 |
| --- | --- | --- |
| Pod 就绪 | `get pods` | Ready |
| 入口 | `curl` | 200 |
| 配置 | `exec cat` | 内容正确 |
| 数据 | 挂载卷读文件 | 一致 |
| 权限 | `auth can-i` | 与备份前一致 |

```bash
kubectl -n drill run check --rm -it --image=busybox:1.36 --restart=Never -- wget -qO- --timeout=3 http://web | head -2
# 预期：返回 nginx 页面
```

## 四、动手 C：Velero 与演练制度

### 第 1 步：Velero 能做什么、不能做什么

| 能做 | 不能做 |
| --- | --- |
| 备份/恢复 K8s 对象 | 备份 etcd 本身 |
| 备份 PV（需快照或 Restic） | 替代数据库逻辑备份 |
| 跨集群迁移 | 恢复被删的云盘（无快照时） |
| 定时备份 | 保证应用一致性（需配合停写） |

```bash
echo "Velero 的价值：把'对象 + 卷'打包成可搬走的备份单元"
# 预期：打印定位
```

### 第 2 步：演练设计（每季度一次）

| 环节 | 内容 |
| --- | --- |
| 场景 | 删命名空间 / 删 PVC / 整集群重建 |
| 目标 | RTO（多久恢复）、RPO（丢多少数据） |
| 步骤 | 见上面恢复顺序 |
| 记录 | 实际耗时 vs 目标 |
| 改进 | 补自动化、补文档 |

```bash
cat > drill.md <<'MD'
# 灾难演练记录（2026-12）
- 场景：误删 drill 命名空间
- 备份：清单 tgz（2.1MB）+ etcd 快照
- 恢复耗时：6 分 40 秒（目标 < 15 分钟）
- 数据丢失：无（无状态服务）
- 问题：恢复脚本没清理 resourceVersion，首次 apply 报错
- 改进：脚本加清理步骤
MD
head -7 drill.md
# 预期：演练记录可复用
```

### 第 3 步：RTO/RPO 目标

| 系统级别 | RTO | RPO |
| --- | --- | --- |
| 核心交易 | < 30 分钟 | < 1 分钟 |
| 内部系统 | < 4 小时 | < 1 小时 |
| 报表/分析 | < 1 天 | < 1 天 |

```bash
echo "没有 RTO/RPO 的备份等于没有备份——你不知道够不够用。"
# 预期：打印原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 恢复后 Pod 起不来 | 缺 Secret/ConfigMap | `describe pod` |
| apply 报 resourceVersion 冲突 | 清单未清理 | 备份脚本 |
| 数据没回来 | 只备份了对象没备份卷 | PV 快照 |
| 恢复很慢 | 手工逐条 | 脚本化/Velero |
| 恢复后权限不对 | RBAC 未备份 | `auth can-i` |

## 六、五个坑

1. **只备份 YAML 不备份数据**
   现象：恢复了结构，业务数据没了。
   怎么避免：对象 + 卷 + 数据库逻辑备份。

2. **备份和集群在同一块盘**
   现象：盘坏了备份一起没。
   怎么避免：异地/对象存储。

3. **从不验证恢复**
   现象：真出事才发现备份损坏。
   怎么避免：季度演练。

4. **恢复顺序错**
   现象：Deployment 先起，缺配置 CrashLoop。
   怎么避免：ns → 配置 → Service → 工作负载。

5. **没有 RTO/RPO**
   现象：不知道恢复够不够快。
   怎么避免：先定目标再设计。

## 七、本章要点与练习

**要点**

- 要备四样：etcd、卷数据、外部依赖、清单；
- 恢复有顺序，配置要先于工作负载；
- 备份必须异地，且必须演练过；
- Velero 补的是"对象 + 卷"的可搬移性；
- RTO/RPO 是备份设计的前提。

**练习**

1. 用 `backup.sh` 备一次，再删一个 ConfigMap，从备份里恢复。
2. 把 `ns-backup` 的清理脚本写成可复用函数。
3. 记录一次"删 ns → 恢复"的完整耗时。
4. 给核心服务写 RTO/RPO 目标并说明依据。
5. 列出你所在环境的"备份盲区"三项。
