---
title: 证书与 etcd 运维：一年后突然全集群不可用（手把手）
module: 进阶篇
summary: 从"某天早上 kubectl 全部超时，报 x509 过期"讲起，先讲清集群证书的几套体系与到期规律，再动手查清每张证书的剩余天数、续期一张即将过期的证书、看 etcd 健康指标，并用快照做一次恢复演练。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：kubeadm 用 `kubeadm certs`；k3s 证书自动轮换（但 client 证书与 CA 仍要看）；kind 证书一年有效。

| 系统 | 证书工具 | etcd |
| --- | --- | --- |
| kubeadm | `kubeadm certs check-expiration` / `renew` | 外部或 stacked |
| k3s | 自动轮换，`k3s certificate check` | 内置 |
| kind | 证书在容器内，重建即可 | 内置 |
| 云托管 | 平台管理 | 平台管理 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 集群 | k3s 或 kubeadm |
| openssl | 查看证书有效期 |
| 备份目录 | 快照用 |

```bash
kubectl get nodes
openssl version
mkdir -p ~/cn-lab/certs && cd ~/cn-lab/certs
# 预期：节点 Ready；openssl 可用
```

### 装法与发行版差异（kubectl / helm / kubeadm）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl/helm | 官方二进制：`curl -LO "https://dl.k8s.io/release/$(curl -sL https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"`；helm 用 `get-helm-3` 脚本 | 同左（也可 `dnf install -y kubectl --repo=kubernetes`） | `apt install -y kubectl`（加 pkgs.k8s.io 源）或同左二进制 | 同 Ubuntu |
| 装 kubeadm | `yum install -y kubelet kubeadm kubectl --disableexcludes=kubernetes` | `dnf install -y ...` 同上 | `apt install -y kubelet kubeadm kubectl` | 同 Ubuntu |
| 容器运行时 | `yum install -y containerd.io`（Docker 官方源） | `dnf install -y containerd.io` | `apt install -y containerd.io` | 同 Ubuntu |

> **EOL 坑**：CentOS 7 内核 3.10 跑 k8s 1.28+ 需要升级内核或至少关掉 swap 并调 `net.bridge` 参数；Ubuntu/Debian 也要求 `swapoff -a`。如果只是练命令、不想装集群，用 `kind`（单二进制，四家通用）或 `k3s`（一条脚本）更省事。

## 一、先弄懂：证书体系与到期规律

### 几套证书

| 证书 | 用途 | 默认有效期 |
| --- | --- | --- |
| apiserver 服务端 | kubectl 连它 | 1 年 |
| apiserver → kubelet 客户端 | 访问 kubelet | 1 年 |
| etcd 服务端/peer | etcd 集群通信 | 1 年 |
| front-proxy | 聚合 API | 1 年 |
| SA 签名密钥 | ServiceAccount token | 长期 |

### 过期的表现

| 组件 | 症状 |
| --- | --- |
| apiserver 证书 | `kubectl` 报 `x509: certificate has expired` |
| kubelet 客户端证书 | `kubectl logs/exec` 失败，Pod 正常 |
| etcd 证书 | 控制面起不来，日志 `certificate expired` |
| front-proxy | 聚合 API（metrics）失败 |

### 到期规律

```text
kubeadm 集群：证书 1 年，升级时会自动续
k3s：证书自动轮换（默认到期前 90 天）
自签/手工：最容易忘，必须自己盯
```

### etcd 四个健康指标

| 指标 | 阈值 |
| --- | --- |
| `etcd_server_has_leader` | 必须 1 |
| `etcd_disk_wal_fsync_duration` P99 | < 10ms（SSD） |
| `etcd_disk_backend_commit_duration` P99 | < 25ms |
| db size | < 8GB（默认配额 2GB 可调） |

## 二、动手 A：查清每张证书还剩多久

### 第 1 步：kubeadm 集群

```bash
sudo kubeadm certs check-expiration 2>/dev/null | head -15 || echo "非 kubeadm 集群，用下面 k3s 的方式"
# 预期：列出 CERTIFICATE / EXPIRES / RESIDUAL TIME
```

### 第 2 步：k3s 集群

```bash
sudo k3s certificate check 2>/dev/null | head -10 || echo "旧版 k3s 无此子命令，直接看文件"
sudo ls -l /var/lib/rancher/k3s/server/tls/*.crt 2>/dev/null | head -5
sudo openssl x509 -in /var/lib/rancher/k3s/server/tls/server-ca.crt -noout -enddate 2>/dev/null
# 预期：能看到 CA 到期时间
```

### 第 3 步：通用——扫所有证书的剩余天数

```bash
cat > certscan.py <<'PY'
import subprocess, glob, datetime, sys

paths = []
for pat in ('/etc/kubernetes/pki/**/*.crt',
            '/var/lib/rancher/k3s/server/tls/**/*.crt',
            '/var/lib/kubelet/pki/*.crt'):
    paths += glob.glob(pat, recursive=True)

now = datetime.datetime.now(datetime.timezone.utc)
rows = []
for p in set(paths):
    try:
        out = subprocess.run(['openssl', 'x509', '-in', p, '-noout', '-enddate', '-subject'],
                             capture_output=True, text=True, timeout=5).stdout
        end = [l for l in out.splitlines() if l.startswith('notAfter=')][0].split('=', 1)[1]
        dt = datetime.datetime.strptime(end, '%b %d %H:%M:%S %Y %Z').replace(tzinfo=datetime.timezone.utc)
        rows.append(((dt - now).days, p, dt.date()))
    except Exception:
        continue

rows.sort()
print(f"{'剩余天':>6}  {'到期日':<12} 路径")
for d, p, dt in rows[:12]:
    flag = ' ⚠️' if d < 30 else ''
    print(f"{d:>6}  {str(dt):<12} {p}{flag}")
print(f'共扫描 {len(rows)} 张证书；30 天内到期 {sum(1 for r in rows if r[0] < 30)} 张')
PY
sudo python3 certscan.py
# 预期：按剩余天数升序列出证书；30 天内标 ⚠️
```

| 剩余天数 | 动作 |
| --- | --- |
| > 90 | 正常 |
| 30–90 | 计划续期 |
| < 30 | 本周内续期 |
| < 7 | 立即处理 |

## 三、动手 B：续期与恢复

### 第 1 步：kubeadm 续期

```bash
# 全部续期
# sudo kubeadm certs renew all
# 逐个续期
# sudo kubeadm certs renew apiserver
# 续期后重启控制面组件（static pod 会自动重启）
# sudo systemctl restart kubelet
sudo kubeadm certs check-expiration 2>/dev/null | head -5 || echo "非 kubeadm 环境跳过"
# 预期：RESIDUAL TIME 变回 ~365d
```

### 第 2 步：k3s 续期/轮换

```bash
# k3s 默认自动轮换；需要手动时可重启服务触发
sudo systemctl restart k3s 2>/dev/null || true
sudo k3s certificate check 2>/dev/null | head -5 || echo "重启后由 k3s 自行轮换"
# 预期：服务恢复，证书有效期更新
```

### 第 3 步：客户端证书过期（kubectl 连不上）

| 现象 | 处置 |
| --- | --- |
| 本地 kubeconfig 过期 | 重新签发/复制新配置 |
| 节点 kubelet 证书过期 | 续期后重启 kubelet |
| SA token 失效 | 删除 Pod 重建（投影卷会刷新） |

```bash
kubectl config view --minify -o jsonpath='{.users[0].user.client-certificate}'; echo
openssl x509 -in "$(kubectl config view --minify -o jsonpath='{.users[0].user.client-certificate}')" -noout -enddate 2>/dev/null || echo "证书内嵌在 kubeconfig，用 certscan 思路单独查"
# 预期：能看到客户端证书到期时间
```

### 第 4 步：etcd 健康检查

```bash
# k3s 内置 etcd
sudo k3s etcd-snapshot save --name healthcheck 2>/dev/null && echo "快照成功（说明 etcd 可写）"
# kubeadm + etcdctl
# ETCDCTL_API=3 etcdctl --endpoints=https://127.0.0.1:2379 \
#  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
#  --cert=/etc/kubernetes/pki/etcd/server.crt \
#  --key=/etc/kubernetes/pki/etcd/server.key endpoint health
echo "健康三看：有 leader、fsync 延迟、db 大小"
# 预期：能产出快照/健康输出
```

| 指标 | 查看方式 |
| --- | --- |
| leader | `etcdctl endpoint status -w table` |
| 延迟 | Prometheus `etcd_disk_wal_fsync_duration_seconds` |
| 大小 | `etcdctl endpoint status` 的 DB SIZE |
| 告警 | `etcd_server_has_leader == 0` |

## 四、动手 C：etcd 快照恢复演练

### 第 1 步：快照

```bash
sudo k3s etcd-snapshot save --name drill-cert 2>/dev/null
sudo ls -lh /var/lib/rancher/k3s/server/db/snapshots 2>/dev/null | tail -2
# 预期：快照文件存在（几 MB 到几十 MB）
```

### 第 2 步：恢复（会覆盖当前状态，谨慎）

```bash
cat > restore.md <<'MD'
# k3s etcd 恢复步骤
1 sudo systemctl stop k3s
2 sudo k3s server --cluster-reset --cluster-reset-restore-path=<snapshot>
3 sudo systemctl start k3s
4 kubectl get nodes / get pods -A 验证
5 检查证书与 token 是否仍有效
MD
cat restore.md
# 预期：步骤清晰（演练前确认可销毁）
```

### 第 3 步：恢复后的五项验证

| 验证 | 命令 |
| --- | --- |
| 节点 | `get nodes` |
| 系统组件 | `get pods -n kube-system` |
| 业务 | `get pods -A` |
| RBAC | `auth can-i --list` |
| 存储 | 挂载读写 |

```bash
kubectl get nodes
kubectl get pods -n kube-system | head -5
# 预期：全部恢复 Running
```

### 第 4 步：五个"证书过期导致瘫痪"的原因

| 原因 | 预防 |
| --- | --- |
| 没人监控到期 | 加证书剩余天数告警 |
| 只续了 apiserver | 全部证书一起续 |
| 续期后没重启组件 | 重启 kubelet/静态 Pod |
| kubeconfig 没更新 | 分发新配置 |
| 备份里含过期证书 | 恢复后立即检查 |

```bash
echo "把'证书剩余天数'纳入监控：< 30 天告警，< 7 天升级为 P0。"
# 预期：打印建议
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| kubectl x509 过期 | apiserver/客户端证书 | `kubeadm certs check-expiration` |
| logs/exec 失败但 Pod 正常 | kubelet 客户端证书 | certscan |
| 控制面起不来 | etcd 证书/数据 | `journalctl -u k3s` |
| metrics 不可用 | front-proxy 证书 | 聚合层证书 |
| etcd 慢 | 磁盘 fsync | `etcd_disk_wal_fsync_duration` |
| 恢复后 RBAC 异常 | 快照早于变更 | 对比备份时间 |

## 六、五个坑

1. **以为"证书还早就先不管"**
   现象：某天早上全挂。
   怎么避免：监控剩余天数。

2. **只续 apiserver 证书**
   现象：kubectl 好了，logs 还坏。
   怎么避免：`renew all`。

3. **续期后不重启**
   现象：旧进程还在用旧证书。
   怎么避免：重启 kubelet/静态 Pod。

4. **etcd 盘用机械盘**
   现象：写入延迟高，集群抖动。
   怎么避免：SSD。

5. **快照放同一块盘**
   现象：盘坏一起没。
   怎么避免：异地。

## 七、本章要点与练习

**要点**

- 证书是一年期，必须有到期监控；
- 续期要"全部一起"，且要重启组件；
- kubelet 客户端证书过期只影响 logs/exec，容易被忽略；
- etcd 健康看 leader、fsync、db size；
- 快照要异地、要演练。

**练习**

1. 用 `certscan.py` 扫出你环境里最近到期的一张证书。
2. 记录一次 kubeadm 续期前后的剩余天数。
3. 查一次 etcd db size 并判断是否接近配额。
4. 写一条 PromQL：证书 30 天内到期告警。
5. 写出 etcd 恢复的五步与验证清单。
