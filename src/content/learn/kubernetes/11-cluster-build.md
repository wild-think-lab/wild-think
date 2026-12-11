---
title: 第 11 章 · 自己装一个集群：kubeadm 从零到可用（手把手）
module: 熟练篇
summary: 两台空机器，从关 swap、装 containerd、配内核参数开始，逐步 kubeadm init、装 Flannel、join worker，每步给预期输出与初始化失败的排查路径。
minutes: 110
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 机器要求（两台）

本章从"空机器"装起，**不能用 kind**，必须两台真实/虚拟 Linux。

| 节点 | 配置 | 说明 |
| --- | --- | --- |
| master（控制面） | 2 核 2 GB 起，推荐 2C4G | 2G 能跑，但装完 CNI 后偏紧 |
| worker | 2 核 2 GB | 只跑业务 Pod |
| 网络 | 两机能互通，master 能出网 | 拉镜像、装包都要网 |

```bash
hostnamectl   # 两台分别设 master / worker
ip -br a      # 记下 master 的 IP，比如 10.0.0.10
ping -c 2 <另一台IP>
# 预期：能通，丢包 0%
```

**没有两台机器？** 用虚拟机开两台（VirtualBox/VMware 都行），网络选"桥接"或"NAT + 端口转发"，确保两机能互 ping。云主机记得安全组放行内网互通。

- **系统**：Ubuntu 22.04 / Debian 12，或 Rocky 9 / Alma 9。**CentOS 7 不建议**：内核太旧，kubeadm 从 1.25 起对 cgroup 与内核参数要求更高。
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/)（概念）、[第 10 章](/wild-think/learn/kubernetes/10-rbac-security/)（装完要配权限）。

## 一、先弄懂：kubeadm 到底装了什么

`kubeadm` 不是"一键装 K8s 的魔法"，它只做三件事：

1. **生成证书与配置**：CA、apiserver、etcd、kubelet 的证书，全部落到 `/etc/kubernetes/pki`；
2. **起静态 Pod**：apiserver、controller-manager、scheduler、etcd 由 kubelet 以静态 Pod 方式拉起；
3. **生成 join 命令**：让 worker 用 token 加入。

它**不装**：容器运行时（containerd）、CNI 网络插件、Ingress、监控。这些要自己补——所以"init 成功但节点 NotReady"是正常现象，装完 CNI 才 Ready。

### 集群里各组件的位置

| 组件 | 跑在哪 | 作用 |
| --- | --- | --- |
| etcd | master（静态 Pod） | 存所有集群状态 |
| kube-apiserver | master（静态 Pod） | 唯一入口，所有请求走它 |
| kube-controller-manager | master（静态 Pod） | 控制器循环 |
| kube-scheduler | master（静态 Pod） | 决定 Pod 调度到哪 |
| kubelet | 每个节点（systemd 服务） | 管本节点容器 |
| containerd | 每个节点（systemd 服务） | 真正跑容器 |
| kube-proxy / CNI | 每个节点（DaemonSet/Pod） | 网络与转发 |

**关键认知**：kubelet 是 systemd 服务，不是 Pod；apiserver 是 Pod，但由 kubelet 拉起（静态 Pod）。这两层别混。

### 三个前置条件，少一个都起不来

- **swap 必须关**：kubelet 默认拒绝在开着 swap 的机器上启动；
- **cgroup driver 必须一致**：containerd 用 `systemd`，kubelet 也要 `systemd`；
- **br_netfilter 与 ip_forward**：不开的话 Pod 跨节点不通、Service 转发失效。

## 二、动手 A：两台机器都做的基础配置

以下命令**两台机器都要执行**。

### 第 1 步：关 swap、设主机名、同步时间

```bash
# 关 swap（临时 + 永久）
sudo swapoff -a
sudo sed -i '/\sswap\s/s/^/#/' /etc/fstab
free -h
# 预期：Swap 行 total 0B

# 主机名（master 上）
sudo hostnamectl set-hostname master
# worker 上
sudo hostnamectl set-hostname worker
```

```bash
# 时间同步（Ubuntu）
sudo apt install -y chrony && sudo systemctl enable --now chrony
# Rocky
sudo dnf install -y chrony && sudo systemctl enable --now chronyd

chronyc tracking | head -3
# 预期：Leap status : Normal
```

### 第 2 步：内核模块与 sysctl

```bash
cat <<EOF | sudo tee /etc/modules-load.d/k8s.conf
overlay
br_netfilter
EOF

sudo modprobe overlay
sudo modprobe br_netfilter

cat <<EOF | sudo tee /etc/sysctl.d/k8s.conf
net.bridge.bridge-nf-call-iptables  = 1
net.bridge.bridge-nf-call-ip6tables = 1
net.ipv4.ip_forward                 = 1
EOF

sudo sysctl --system
# 预期：最后几行显示上述三个参数被写入

sysctl net.ipv4.ip_forward
# 预期：net.ipv4.ip_forward = 1

lsmod | grep -E 'overlay|br_netfilter'
# 预期：两个模块都在
```

### 第 3 步：装并配置 containerd

```bash
# Ubuntu / Debian
sudo apt install -y containerd

# Rocky / Alma 9
sudo dnf install -y containerd

sudo mkdir -p /etc/containerd
containerd config default | sudo tee /etc/containerd/config.toml >/dev/null

# 关键两处：SystemdCgroup 改 true，sandbox 镜像换成国内可达的（可选）
sudo sed -i 's/SystemdCgroup = false/SystemdCgroup = true/' /etc/containerd/config.toml
grep SystemdCgroup /etc/containerd/config.toml
# 预期：SystemdCgroup = true

sudo systemctl enable --now containerd
sudo systemctl status containerd --no-pager | head -5
# 预期：active (running)
```

**为什么必须改 `SystemdCgroup`**：kubelet 默认用 systemd 管理 cgroup，containerd 默认用 cgroupfs，两者不一致会导致 kubelet 起不来、Pod 反复重启。

### 第 4 步：装 kubelet / kubeadm / kubectl

```bash
# Ubuntu / Debian
sudo apt install -y apt-transport-https ca-certificates curl gpg
sudo mkdir -p /etc/apt/keyrings
curl -fsSL https://pkgs.k8s.io/core:/stable:/v1.29/deb/Release.key \
  | sudo gpg --dearmor -o /etc/apt/keyrings/kubernetes-apt-keyring.gpg
echo 'deb [signed-by=/etc/apt/keyrings/kubernetes-apt-keyring.gpg] https://pkgs.k8s.io/core:/stable:/v1.29/deb/ /' \
  | sudo tee /etc/apt/sources.list.d/kubernetes.list
sudo apt update
sudo apt install -y kubelet kubeadm kubectl
sudo apt-mark hold kubelet kubeadm kubectl
```

```bash
# Rocky / Alma 9
cat <<EOF | sudo tee /etc/yum.repos.d/kubernetes.repo
[kubernetes]
name=Kubernetes
baseurl=https://pkgs.k8s.io/core:/stable:/v1.29/rpm/
enabled=1
gpgcheck=1
gpgkey=https://pkgs.k8s.io/core:/stable:/v1.29/rpm/repodata/repomd.xml.key
exclude=kubelet kubeadm kubectl cri-tools kubernetes-cni
EOF

sudo setenforce 0
sudo sed -i 's/^SELINUX=enforcing$/SELINUX=permissive/' /etc/selinux/config

sudo dnf install -y kubelet kubeadm kubectl --disableexcludes=kubernetes
sudo systemctl enable --now kubelet
```

```bash
kubeadm version
# 预期：kubeadm version: &version.Info{Major:"1", Minor:"29", ...}
kubelet --version
# 预期：Kubernetes v1.29.x
```

**版本必须三个一致**（kubelet / kubeadm / kubectl）。不一致时 `kubeadm init` 会警告甚至失败。

## 三、动手 B：初始化控制面

### 第 1 步：预检

```bash
# 只在 master 上
sudo kubeadm init --dry-run
```

重点看输出末尾：`[preflight] All checks passed`。若报错：

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `[ERROR Swap]: running with swap on is not supported` | swap 没关 | `swapoff -a` 并注释 fstab |
| `[ERROR FileContent--proc-sys-net-bridge...]` | br_netfilter 没开 | 回到第 2 步 |
| `[ERROR Port-6443] Port 6443 is in use` | 有旧的 apiserver / 别的服务占用 | `ss -ltnp \| grep 6443` 找到并停掉 |
| `[ERROR CRI]: container runtime is not running` | containerd 没起 | `systemctl status containerd` |

### 第 2 步：正式 init

```bash
sudo kubeadm init \
  --apiserver-advertise-address=10.0.0.10 \
  --pod-network-cidr=10.244.0.0/16 \
  --kubernetes-version=v1.29.0
```

```text
预期最后几行：
Your Kubernetes control-plane has initialized successfully!

To start using your cluster, you need to run the following as a regular user:

  mkdir -p $HOME/.kube
  sudo cp -i /etc/kubernetes/admin.conf $HOME/.kube/config
  sudo chown $(id -u):$(id -g) $HOME/.kube/config

Then you can join any number of worker nodes by running the following on each as root:

kubeadm join 10.0.0.10:6443 --token xxxxxx.xxxxxxxx \
        --discovery-token-ca-cert-hash sha256:xxxx
```

**把最后那条 `kubeadm join` 整条复制下来存好**，token 默认 24 小时过期。

### 第 3 步：配 kubeconfig

```bash
mkdir -p $HOME/.kube
sudo cp -i /etc/kubernetes/admin.conf $HOME/.kube/config
sudo chown $(id -u):$(id -g) $HOME/.kube/config

kubectl get nodes
# 预期：master   NotReady   control-plane   1m
```

**`NotReady` 是正常的**——还没装 CNI。

```bash
kubectl get pods -n kube-system
# 预期：etcd、kube-apiserver、kube-controller-manager、kube-scheduler 是 Running
#       coredns 是 Pending（等 CNI）
```

### 第 4 步：装 Flannel

```bash
kubectl apply -f https://github.com/flannel-io/flannel/releases/latest/download/kube-flannel.yml
# 预期：namespace/kube-flannel created，多个资源 created

kubectl get pods -n kube-flannel
# 预期：kube-flannel-ds-xxxx   1/1   Running
```

如果拉不到镜像，先手动拉：

```bash
docker pull docker.io/flannel/flannel:v0.24.0
docker pull docker.io/flannel/flannel-cni-plugin:v1.4.0-flannel1
# containerd 用 crictl：
# sudo crictl pull docker.io/flannel/flannel:v0.24.0
```

```bash
kubectl get nodes
# 预期：master   Ready   control-plane   3m
kubectl get pods -n kube-system
# 预期：coredns 变成 Running
```

**master 默认不可调度**，实验单机可以打掉污点：

```bash
kubectl taint nodes master node-role.kubernetes.io/control-plane:NoSchedule-
```

## 四、动手 C：加入 worker 并验证

### 第 1 步：在 worker 上执行 join

```bash
# 在 worker 上，粘贴 init 输出的那条命令
sudo kubeadm join 10.0.0.10:6443 --token xxxxxx.xxxxxxxx \
  --discovery-token-ca-cert-hash sha256:xxxx
```

```text
预期最后一行：
This node has joined the cluster
```

**join 失败怎么办**：

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `connection refused` | master 6443 不通 / 防火墙 | 放行 6443、10250、8472/UDP |
| `x509: certificate has expired` | token 过期 | master 上 `kubeadm token create --print-join-command` 重新生成 |
| `[ERROR CRI]: container runtime is not running` | worker 的 containerd 没起 | `systemctl enable --now containerd` |
| `[ERROR Swap]` | worker 没关 swap | 回到第二节第 1 步 |
| `port 10250 is in use` | 有旧 kubelet | `systemctl stop kubelet`，清理后重试 |

### 第 2 步：验证集群

```bash
kubectl get nodes -o wide
# 预期：master、worker 都 Ready，INTERNAL-IP 正确

kubectl get pods -A
# 预期：kube-system 与 kube-flannel 下所有 Pod Running
```

### 第 3 步：跑一个跨节点验证的 Deployment

```bash
kubectl create deployment web --image=nginx:1.25-alpine --replicas=2
kubectl scale deployment web --replicas=4

kubectl get pods -o wide
# 预期：4 个 Pod 分布在 master 与 worker 上（去掉污点后）

kubectl expose deployment web --port=80 --type=NodePort
kubectl get svc web
# 预期：PORT(S) 80:3xxxx/TCP，记下 NodePort
```

```bash
# 在另一台机器上访问（IP 换成节点 IP，端口换成 NodePort）
curl -sS -o /dev/null -w '%{http_code}\n' http://10.0.0.11:3xxxx
# 预期：200
```

### 第 4 步：证书与节点维护

```bash
# 看证书到期时间
sudo kubeadm certs check-expiration
# 预期：列出 apiserver、etcd 等证书的 RESIDUAL TIME

# 续期（升级前必做）
sudo kubeadm certs renew all

# 看 join token
kubeadm token list
# 预期：TOKEN  TTL  EXPIRES  ...
```

**升级顺序**（了解即可，别在实验集群练）：先升 master 的 kubeadm → `kubeadm upgrade plan` → `kubeadm upgrade apply` → 升 kubelet/kubectl → 再逐台升 worker（先 drain）。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `kubeadm init` 报 swap | swap 没关 | `free -h`、`/etc/fstab` |
| 节点一直 NotReady | CNI 没装 / Pod 没起 | `kubectl get pods -n kube-flannel` |
| coredns 一直 Pending | 同上，等 CNI | `kubectl describe pod -n kube-system coredns-xxx` |
| kubelet 反复重启 | cgroup driver 不一致 | `journalctl -u kubelet -n 50`，查 `SystemdCgroup` |
| join 报 token 过期 | 超过 24 小时 | `kubeadm token create --print-join-command` |
| Pod 跨节点不通 | 8472/UDP 被防火墙拦 | 放行 VXLAN 端口，`ip route` 看路由 |
| `kubectl` 报 `connection refused` | kubeconfig 没配 / apiserver 没起 | `ls ~/.kube/config`，`crictl ps` 看 apiserver |
| 节点磁盘压力驱逐 Pod | 镜像与日志占满 | `df -h`，`crictl rmi --prune` |

## 六、五个坑

1. **不关 swap 直接 init**
   现象：kubelet 起不来，`journalctl` 里全是 `running with swap on is not supported`。
   原因：kubelet 的硬性检查。
   怎么避免：`swapoff -a` + 注释 fstab，重启后再确认。

2. **containerd 与 kubelet 的 cgroup 不一致**
   现象：init 成功，但 kubelet 一直 CrashLoop，节点 NotReady。
   原因：containerd 用 cgroupfs、kubelet 用 systemd。
   怎么避免：`SystemdCgroup = true`，改完 `systemctl restart containerd`。

3. **init 完就以为集群好了**
   现象：节点 NotReady，coredns Pending，以为装失败。
   原因：kubeadm 不装 CNI。
   怎么避免：init 后立刻装 Flannel/Calico，再 `get nodes`。

4. **token 存太久导致 join 失败**
   现象：第二天加节点报 `token expired`。
   原因：默认 TTL 24 小时。
   怎么避免：加节点前 `kubeadm token create --print-join-command` 现取。

5. **master 上跑满业务**
   现象：控制面被业务 Pod 拖垮，apiserver 超时。
   原因：打掉污点后又没做资源预留。
   怎么避免：实验可以，生产保留污点；至少给 kube-system 配 requests/limits。

## 七、本章要点与练习

**要点**

- kubeadm 只装控制面与证书，CNI 与运行时自己补；
- 三个前置：关 swap、cgroup 一致、br_netfilter + ip_forward；
- 版本三件套必须一致（kubelet/kubeadm/kubectl）；
- init 后 NotReady 正常，装完 CNI 才 Ready；
- join token 24 小时过期，现用现取。

**练习**

1. 从零重装一遍，记录从 `kubeadm init` 到节点 Ready 的总耗时。
2. 故意不装 CNI，观察 coredns 的 Pending 事件，再装上验证恢复。
3. 把 `SystemdCgroup` 改回 false，重启后观察 kubelet 报错，再改回来。
4. 用 `kubectl taint` 恢复 master 的 NoSchedule，验证新 Pod 不再调度上去。
5. 跑 `kubeadm certs check-expiration`，记录所有证书到期时间。
