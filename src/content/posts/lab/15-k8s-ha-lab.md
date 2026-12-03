---
title: 实验报告：三节点 K8s 高可用集群从零搭建
description: 目的/环境/原理/步骤/验证/注意/总结/附录，含 etcd 三副本与 apiserver 负载均衡。
date: 2025-07-20
tags: [实验,Kubernetes,高可用]
---

### 目标：搭一套三节点高可用控制面，杀掉一台后集群仍可读写

单 control-plane 集群控制面或 etcd 宕机后 API 即不可用，业务虽继续跑却无法扩缩容排障。本实验在三台 Rocky 9 上用 kubeadm 搭堆叠 etcd + 多 apiserver 高可用控制面，完成三节点部署并验证杀掉一台后仍可读写。

### 实验环境与原理

| 主机 | IP | 角色 |
| --- | --- | --- |
| k8s-m1 | 10.0.2.11 | control-plane + etcd |
| k8s-m2 | 10.0.2.12 | control-plane + etcd |
| k8s-m3 | 10.0.2.13 | control-plane + etcd |
| vip | 10.0.2.10 | apiserver 负载均衡 VIP |

**规格**：4C8G，Rocky 9，kubeadm 1.29。

**原理**：etcd 三副本 Raft 容忍一台故障；apiserver 无状态多实例加 VIP/LB；controller-manager/scheduler 靠 leader election 同时只一个干活。

### 实验步骤

**1）前置（三台都做）**

```bash
swapoff -a
sed -i '/swap/s/^/#/' /etc/fstab

cat > /etc/modules-load.d/k8s.conf <<'EOF'
overlay
br_netfilter
EOF
modprobe overlay; modprobe br_netfilter

cat > /etc/sysctl.d/k8s.conf <<'EOF'
net.bridge.bridge-nf-call-iptables = 1
net.bridge.bridge-nf-call-ip6tables = 1
net.ipv4.ip_forward = 1
EOF
sysctl -p /etc/sysctl.d/k8s.conf

timedatectl set-ntp true
```

**2）装容器运行时（containerd）**

```bash
dnf install -y containerd
mkdir -p /etc/containerd
containerd config default > /etc/containerd/config.toml
sed -i 's/SystemdCgroup = false/SystemdCgroup = true/' /etc/containerd/config.toml
systemctl enable --now containerd
```

**3）装 kubeadm/kubelet/kubectl**

```bash
cat > /etc/yum.repos.d/kubernetes.repo <<'EOF'
[kubernetes]
name=Kubernetes
baseurl=https://pkgs.k8s.io/core:/stable:/v1.29/rpm/
enabled=1
gpgcheck=1
gpgkey=https://pkgs.k8s.io/core:/stable:/v1.29/rpm/repodata/repomd.xml.key
EOF
dnf install -y kubelet kubeadm kubectl --disableexcludes=kubernetes
systemctl enable kubelet
```

**4）第一台 init（带 HA 参数）**

```bash
kubeadm init \
  --control-plane-endpoint "10.0.2.10:6443" \
  --upload-certs \
  --pod-network-cidr 10.244.0.0/16 \
  --apiserver-advertise-address 10.0.2.11
```

**输出里会有两条关键命令**：

```
kubeadm join 10.0.2.10:6443 --token ... --discovery-token-ca-cert-hash ...
kubeadm join 10.0.2.10:6443 --token ... --control-plane --certificate-key ...
```

**5）其余两台加入**

```bash
kubeadm join 10.0.2.10:6443 --token <t> --discovery-token-ca-cert-hash <h> \
  --control-plane --certificate-key <k>
```

**6）装 CNI**

```bash
kubectl apply -f https://github.com/flannel-io/flannel/releases/latest/download/kube-flannel.yml
kubectl get nodes -w
```

**7）VIP 负载均衡（haproxy + keepalived）**

```conf
# /etc/haproxy/haproxy.cfg
frontend apiserver
  bind *:6443
  mode tcp
  default_backend apiservers
backend apiservers
  mode tcp
  server m1 10.0.2.11:6443 check
  server m2 10.0.2.12:6443 check
  server m3 10.0.2.13:6443 check
```

**"VIP 是单点"** → keepalived 做 VIP 漂移（本实验用单 VIP 简化）。

### 验证：杀掉一台后集群仍可用

**1）集群状态**

```bash
kubectl get nodes -o wide
kubectl get --raw /healthz
etcdctl --endpoints=https://10.0.2.11:2379,https://10.0.2.12:2379,https://10.0.2.13:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key endpoint status -w table
```

**2）高可用验证（关键）**

```bash
# 关掉 m1
ssh k8s-m1 'systemctl stop kubelet'
# 集群仍可读写
kubectl get nodes
kubectl create ns ha-test
kubectl -n ha-test run nginx --image=nginx
```

**关掉一台后 `kubectl` 仍可用** 即 apiserver/etcd 够用；etcd 应为 3 成员、1 leader、2 follower。

### 注意事项与常见报错

要点：三节点最小容忍一台故障；VIP 必须 keepalived 管理；证书要规划更新；join token 24 小时过期，过期重生成。

```bash
kubeadm token create --print-join-command
kubeadm init phase upload-certs --upload-certs     # 重新生成 certificate-key
```

| 报错 | 原因 | 处理 |
| --- | --- | --- |
| `[ERROR Swap]` | 没关 swap | swapoff -a 并注释 fstab 中 swap 行 |
| `br_netfilter not loaded` | 模块未加载 | modprobe 并写入 modules-load.d |
| `cri-dockerd` 相关 | 用了 docker 没装 shim | 改用 containerd，或补齐 cri-dockerd |
| join 超时 | VIP/端口不通，或 token 过期 | 查 6443 连通性，过期重建 token |
| `etcd cluster not healthy` | 时间不同步/证书过期 | 校对 NTP，检查证书有效期 |

### 本章要点

- 高可用兜住三单点：etcd 三副本、apiserver 多实例加 VIP/LB、controller-manager/scheduler 靠 leader election
- 堆叠 etcd 三副本 Raft 容忍一台故障
- VIP 必须 keepalived 漂移，否则成单点
- 验证 HA 要杀掉一台控制面，确认 kubectl 仍可读写
- join token 24 小时过期，证书要更新；报错先查 swap、模块、时间与端口
