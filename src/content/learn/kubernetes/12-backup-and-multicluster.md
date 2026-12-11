---
title: 第 12 章 · 备份、恢复与多集群（手把手）
module: 熟练篇
summary: 用 etcdctl 打一次快照、校验、恢复到新目录并真的回滚集群；再用 Velero 备份应用与 PV，最后用 context 管多集群并说清哪些东西不能靠 etcd 恢复。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

本章的 etcd 实操**必须有一个 kubeadm 集群**（kind 的 etcd 在容器里，命令要绕一圈；云托管不给你 etcd 证书）。

| 方案 | 能否做 etcd 备份 | 说明 |
| --- | --- | --- |
| kubeadm 自建集群（推荐） | 能 | 第 11 章刚装的那个 |
| kind | 勉强能 | 要 `docker exec` 进控制面容器 |
| 云托管 K8s | 不能 | 用云厂商的集群备份功能 |

```bash
kubectl get nodes
# 预期：master、worker 都 Ready

# 在 master 上确认 etcd 是静态 Pod
sudo ls /etc/kubernetes/manifests/
# 预期：etcd.yaml、kube-apiserver.yaml 等
```

**没有 kubeadm 集群**：回去做[第 11 章](/wild-think/learn/kubernetes/11-cluster-build/)。本章不做 etcd 备份就没法练"恢复"。

- **前置章节**：第 11 章（建集群）、第 5 章（存储/PVC）。
- **etcdctl 版本**：必须用 `etcdctl` v3 API，且版本与集群 etcd 接近。kubeadm 集群里通常自带 `etcdctl`（在 etcd 镜像里），也可以装：

```bash
# Ubuntu
sudo apt install -y etcd-client
# Rocky
sudo dnf install -y etcd
etcdctl version
# 预期：etcdctl version: 3.5.x
```

## 一、先弄懂：K8s 的备份分三层

| 层 | 备份什么 | 工具 | 恢复后得到 |
| --- | --- | --- | --- |
| 集群状态 | etcd 里的所有对象 | `etcdctl snapshot` | 所有 Deployment/Service/Secret… |
| 应用数据 | PVC 里的文件 | Velero + 快照/restic | 数据库文件、上传目录 |
| 集群外的东西 | 证书、kubeconfig、镜像仓库、DNS | 手工 + 文档 | 否则恢复出来也连不上 |

**最容易忽略的**：etcd 快照里**没有** PV 里的数据，也没有容器镜像。恢复完 etcd，Pod 能调度，但数据库是空的。

### etcd 快照是什么

`etcdctl snapshot save` 是对 etcd 数据目录的一致性快照，包含所有 key-value（即所有 K8s 对象）。它**不是**文件系统备份，不能直接拷 `/var/lib/etcd` 代替（运行中拷贝会不一致）。

### 恢复 etcd 会发生什么

恢复后，集群状态回到快照那一刻：**快照之后创建的资源全部消失**。所以恢复是"回滚"，不是"合并"。

### 多集群靠 context 管

`~/.kube/config` 里可以有多个 cluster/user/context。切换用 `kubectl config use-context`，单条命令临时指定用 `--context`。

## 二、动手 A：etcd 快照、校验与恢复

### 第 1 步：找到 etcd 的证书与端点

```bash
# 在 master 上
sudo grep -E 'listen-client-urls|trusted-ca-file|cert-file|key-file' /etc/kubernetes/manifests/etcd.yaml
# 预期：
# --listen-client-urls=https://127.0.0.1:2379,https://10.0.0.10:2379
# --trusted-ca-file=/etc/kubernetes/pki/etcd/ca.crt
# --cert-file=/etc/kubernetes/pki/etcd/server.crt
# --key-file=/etc/kubernetes/pki/etcd/server.key
```

后面的命令都用这四个路径。

### 第 2 步：打快照

```bash
sudo mkdir -p /backup/etcd
sudo ETCDCTL_API=3 etcdctl \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  snapshot save /backup/etcd/snap-$(date +%F-%H%M).db
# 预期：Snapshot saved at /backup/etcd/snap-....db
```

```bash
sudo ls -lh /backup/etcd/
# 预期：文件大小几百 KB 到几 MB
```

**报错怎么办**：

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `context deadline exceeded` | 端点不通 / 证书错 | 先 `curl -k https://127.0.0.1:2379/health` |
| `permission denied` | 没加 sudo | 读证书需要 root |
| `etcdctl: command not found` | 没装客户端 | 装 etcd-client，或用 `kubectl exec` 进 etcd Pod |

用 Pod 里的 etcdctl 也行：

```bash
kubectl -n kube-system exec etcd-master -- sh -c \
  'ETCDCTL_API=3 etcdctl --cacert=/etc/kubernetes/pki/etcd/ca.crt \
   --cert=/etc/kubernetes/pki/etcd/server.crt \
   --key=/etc/kubernetes/pki/etcd/server.key \
   --endpoints=https://127.0.0.1:2379 snapshot save /var/lib/etcd/snap.db'
# 再从容器里拷出来
kubectl -n kube-system cp etcd-master:/var/lib/etcd/snap.db ./snap.db
```

### 第 3 步：校验快照

```bash
sudo ETCDCTL_API=3 etcdctl snapshot status /backup/etcd/snap-2026-12-11-2300.db -w table
# 预期：HASH、REVISION、TOTAL KEYS、TOTAL SIZE 都有值
```

**恢复前必做**：`snapshot status` 能读出 revision 才说明文件没坏。

### 第 4 步：制造一次"事故"

```bash
kubectl create namespace drill
kubectl create deployment nginx --image=nginx:1.25-alpine -n drill
kubectl get all -n drill
# 预期：deployment/nginx、pod/nginx-xxx 都在
```

现在假设"有人误删了整个命名空间"：

```bash
kubectl delete namespace drill
kubectl get ns
# 预期：drill 消失
```

### 第 5 步：从快照恢复

**恢复要在 etcd 停止的情况下做**，kubeadm 集群的做法：

```bash
# 1. 备份当前 etcd 数据目录（恢复也可能失败，留退路）
sudo mv /var/lib/etcd /var/lib/etcd.bak.$(date +%s)

# 2. 恢复到一个新目录
sudo ETCDCTL_API=3 etcdctl snapshot restore /backup/etcd/snap-2026-12-11-2300.db \
  --data-dir=/var/lib/etcd-restore
# 预期：2026-.. INFO  restore successfully ...

# 3. 挪到 etcd 期望的位置
sudo mv /var/lib/etcd-restore /var/lib/etcd
sudo chown -R root:root /var/lib/etcd

# 4. 让 etcd 重启：临时移走静态 Pod 清单再放回
sudo mv /etc/kubernetes/manifests/etcd.yaml /tmp/
sleep 5
sudo mv /tmp/etcd.yaml /etc/kubernetes/manifests/
```

```bash
# 5. 等 30 秒，验证
kubectl get ns
# 预期：drill 回来了

kubectl get pods -n drill
# 预期：nginx Pod 重新出现（可能还在 ContainerCreating）
```

**kubeadm 官方更稳的做法**是 `kubeadm init --upload-certs` 的恢复流程，但原理相同：停 etcd → restore 到新 data-dir → 指向新目录 → 重启。生产恢复前**一定要看官方文档对应版本**，不同版本 `--data-dir` 与 `initial-cluster` 参数有差异。

### 第 6 步：恢复后核对

```bash
kubectl get nodes
kubectl get pods -A | grep -v Running
# 预期：节点 Ready；没有长期非 Running 的 Pod

kubectl get sa,role,rolebinding -A | wc -l
# 预期：与快照前规模接近
```

**恢复后常见问题**：

- 节点 NotReady：kubelet 证书或 CNI Pod 未起，等 1–2 分钟；
- Service Account token 失效：重建 Pod；
- 镜像拉不到：镜像仓库可能在集群外，恢复了 etcd 也没恢复仓库。

## 三、动手 B：应用与 PV 备份（Velero 思路）

### 第 1 步：理解 Velero 备份什么

- **K8s 对象**：Deployment/Service/ConfigMap/Secret/PVC 声明 → 存到对象存储；
- **PV 数据**：靠云盘快照，或 restic/kopia 逐文件备份（无快照能力的环境）。

**没有对象存储也能练**：Velero 支持 `--provider aws` 指向 MinIO（第 21 章装过）。

```bash
# 安装 CLI（版本按官方 release 页）
curl -LO https://github.com/vmware-tanzu/velero/releases/download/v1.13.0/velero-v1.13.0-linux-amd64.tar.gz
tar -xzf velero-v1.13.0-linux-amd64.tar.gz
sudo mv velero-v1.13.0-linux-amd64/velero /usr/local/bin/
velero version --client-only
# 预期：Client: Version: v1.13.0
```

### 第 2 步：装服务端（以 MinIO 为后端）

```bash
cat > /tmp/credentials-velero <<'EOF'
[default]
aws_access_key_id = admin
aws_secret_access_key = ChangeMe-2026
EOF

velero install \
  --provider aws \
  --plugins velero/velero-plugin-for-aws:v1.9.0 \
  --bucket velero \
  --secret-file /tmp/credentials-velero \
  --use-volume-snapshots=false \
  --backup-location-config region=minio,s3ForcePathStyle="true",s3Url=http://10.0.0.30:9000
# 预期：Velero is installed! 命名空间 velero 下 Pod Running
```

```bash
kubectl get pods -n velero
# 预期：velero-xxxx   1/1   Running
velero backup-location get
# 预期：default   Available
```

### 第 3 步：备份、删除、恢复

```bash
kubectl create namespace demo
kubectl create configmap app-config --from-literal=env=prod -n demo
kubectl create deployment web --image=nginx:1.25-alpine -n demo

velero backup create demo-backup --include-namespaces demo --wait
# 预期：Backup completed with status: Completed

kubectl delete namespace demo
velero restore create --from-backup demo-backup --wait
# 预期：Restore completed with status: Completed

kubectl get all,cm -n demo
# 预期：configmap 与 deployment 都回来了
```

### 第 4 步：备份策略与保留

```bash
# 每天 2 点备份 demo，保留 7 天
velero schedule create demo-daily --schedule="0 2 * * *" --include-namespaces demo --ttl 168h
velero schedule get
# 预期：demo-daily   Enabled
```

## 四、动手 C：多集群管理

### 第 1 步：合并 kubeconfig

```bash
# 把另一个集群的配置合并进来
KUBECONFIG=~/.kube/config:~/kubeconfig-prod kubectl config view --flatten > /tmp/merged
mv /tmp/merged ~/.kube/config

kubectl config get-contexts
# 预期：列出多个 CONTEXT，当前那个前面有 *
```

### 第 2 步：切换与单次指定

```bash
kubectl config use-context kind-lab
kubectl config current-context
# 预期：kind-lab

# 不改全局，只对这一条命令生效
kubectl get nodes --context kind-lab2
```

**危险操作前先确认 context**：`kubectl delete` 打错集群是真实事故。可以在 shell 提示符里显示当前 context：

```bash
kubectl config rename-context <旧名> prod-cn-north   # 起个一眼能懂的名字
```

### 第 3 步：多集群的配置差异怎么管

不要为每个集群复制一份 YAML。常用两种方式：

1. **Kustomize overlay**：`base/` 放公共，`overlays/prod/` 放副本数与镜像 tag；
2. **Helm values**：`values-prod.yaml` 与 `values-dev.yaml` 分文件。

```bash
# Kustomize 示例结构
tree overlays/prod
# overlays/prod/
# ├── kustomization.yaml
# └── patch-replicas.yaml
kubectl apply -k overlays/prod --context prod-cn-north
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `snapshot save` 超时 | 端点/证书错 | `curl -k https://127.0.0.1:2379/health` |
| `snapshot status` 报错 | 文件损坏 / 没写完 | 重新打快照，确认磁盘空间 |
| 恢复后集群起不来 | data-dir 权限 / 参数不对 | `crictl logs` 看 etcd 容器日志 |
| 恢复后资源少了 | 快照时间点比预期早 | `snapshot status` 看 revision 与时间 |
| 恢复后 PV 是空的 | etcd 不含 PV 数据 | 用 Velero/快照单独恢复数据 |
| Velero `backup-location` 不可用 | 对象存储地址/凭据错 | `kubectl logs -n velero deploy/velero` |
| 恢复后 Pod ImagePullBackOff | 镜像仓库在集群外，未恢复 | 先恢复 Harbor/镜像 |
| 改错集群 | context 没确认 | `kubectl config current-context`，给 context 起明确名字 |

## 六、五个坑

1. **直接拷 `/var/lib/etcd` 当备份**
   现象：恢复后数据不一致、etcd 起不来。
   原因：运行中拷贝不是一致性快照。
   怎么避免：只用 `etcdctl snapshot save`。

2. **只备份 etcd，不备份 PV**
   现象：集群恢复了，数据库是空的。
   原因：etcd 只存对象，不存数据。
   怎么避免：PV 用 Velero 或存储快照单独备，恢复顺序是"先 etcd 后数据"。

3. **不校验快照**
   现象：真出事才发现备份文件是 0 字节。
   原因：只 save 不 status。
   怎么避免：每次备份后 `snapshot status`，每月做一次真实恢复演练。

4. **恢复前不备份当前 etcd**
   现象：恢复失败，原集群也没了。
   原因：直接覆盖 `/var/lib/etcd`。
   怎么避免：先 `mv` 成 `.bak.时间戳`，留退路。

5. **多集群共用一个 context 名字**
   现象：`kubectl delete` 打到生产。
   原因：context 名字含糊（如 `kubernetes`、`default`）。
   怎么避免：按"环境-地域"命名，危险操作前 `current-context` 二次确认。

## 七、本章要点与练习

**要点**

- 备份三层：etcd（对象）、PV（数据）、集群外（证书/镜像/DNS）；
- etcd 快照必须 `snapshot status` 校验，恢复是回滚不是合并；
- 恢复前先备份当前 data-dir，恢复后核对节点与工作负载；
- Velero 管对象 + PV，MinIO 也能当后端；
- 多集群用 context，名字要能一眼看出环境。

**练习**

1. 打一次快照，`snapshot status` 记录 revision 与 key 数量。
2. 建一个 namespace → 删掉 → 用快照恢复，记录从恢复到 Pod Running 的耗时。
3. 用 Velero 备份一个带 ConfigMap 的命名空间，删除后恢复，确认 ConfigMap 内容一致。
4. 配一条每天 2 点、保留 7 天的 Velero 定时备份，`velero schedule get` 验证。
5. 把两个集群的 kubeconfig 合并，给 context 改成 `dev-sh` / `prod-bj`，用 `--context` 分别查节点。
