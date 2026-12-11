---
title: 第 11 章 · 自己装一个集群：kubeadm 从零到可用
module: 熟练篇
summary: kubeadm 初始化、加节点、装 CNI，含升级、回滚与初始化失败排查。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **集群**：有一个能用的集群（本地 kind / minikube，或云上托管 K8s），`kubectl get nodes` 能看到 `Ready`
- **kubectl**：已配置好 context，`kubectl config current-context` 有输出
- **前置章节**：[第 1 章](/wild-think/learn/kubernetes/01-what-is-kubernetes/) 已用 kind 起过集群

**还没有集群？** 两种方式：

- **本机（推荐练习）**：装 Docker 后 `kind create cluster --name lab`，5 分钟起一个。
- **云上**：用云厂商托管 K8s，把 kubeconfig 放到 `~/.kube/config`。

> 本章命令在 kind 单节点集群上验证；多节点集群的差异会在小节里注明。

## 一、先弄懂它是什么

把装集群想成搭一套共享工作台：控制平面是调度与台账中心，工作节点是干活的工位，网络插件负责工位之间互相喊话，kubeadm 是把这些部件按标准组装起来的工具。从零到可用，要先把每台机器的基础环境收拾干净，再初始化控制平面、装网络、加入工作节点，最后按五项验收确认真的能用。本章讲 kubeadm init 的前置条件、容器运行时配置、Pod 网段与 CNI 选择、join 令牌、kubeconfig 与权限，以及装完必验的节点、CoreDNS、CNI、DNS 解析、Pod 通信。生产高可用控制平面另有章节，这里聚焦单控制平面集群跑通。

### 集群组件与 kubeadm 角色

控制平面跑 kube-apiserver、etcd、kube-controller-manager、kube-scheduler；工作节点跑 kubelet、容器运行时与 kube-proxy。kubeadm 负责初始化控制平面、生成证书与令牌、输出加入命令，不替代 CNI 网络插件，也不安装运行时本身。`kubeadm init` 拉起控制平面组件，`kubeadm join` 用令牌把节点加入集群。组件版本要与 kubeadm 版本匹配，节点间时间同步、主机名解析与端口互通是前置条件。

### 前置：swap 与内核参数

Kubernetes 默认要求关闭 swap：kubelet 在开启 swap 的节点上可能异常或拒绝启动，先临时停用并在 fstab 里注释掉 swap 条目。内核参数按容器网络要求开启：桥接网桥过滤、转发，加载对应模块，配置持久化加载。时间用 chrony 或 systemd-timesyncd 同步，证书与调度依赖正确时间。主机名唯一且可互相解析，防火墙放行 apiserver、节点通信与 CNI 所需端口。基础环境没收拾干净，init 或节点加入会在中途报错。

### 容器运行时与 cgroup 驱动

每台节点先装容器运行时，本批以 containerd 为例。kubelet 与运行时的 cgroup 驱动要一致，推荐 systemd 驱动；containerd 配置 `SystemdCgroup = true`，与 kubelet 配置对齐。驱动不一致会导致容器生命周期管理异常，节点 NotReady。运行时先能拉取基础镜像，再谈 kubelet 接入。镜像仓库地址、沙箱镜像版本按发行版文档核对，版本错配会拉不到 pause 镜像。

### init 参数与 CNI 网段

`kubeadm init` 指定 `--apiserver-advertise-address` 与 `--pod-network-cidr`，Pod 网段要与所选 CNI 默认网段一致，否则插件与集群网段冲突。CNI 在 init 之后安装：常用插件各有默认网段与模式，先选定插件再回填对应 cidr。控制平面组件镜像版本由 kubeadm 拉取，离线环境要预先导入镜像。init 成功后会输出 join 命令与管理员 kubeconfig 位置；网段与 CNI 不匹配，Pod 会一直起不来或跨节点不通。

### join 令牌与节点加入

控制平面 init 输出的 join 命令带令牌与哈希，工作节点执行后加入集群。令牌有时效，过期可在控制平面用 `kubeadm token create` 重新生成；加入时还要核对 CA 证书哈希。节点加入后先在控制平面看节点状态，NotReady 多半是运行时、cgroup 驱动或 CNI 未就绪。多控制平面高可用加入另有参数，本批工作节点用标准 join。

### kubeconfig 与装完验收五项

init 完成后 admin kubeconfig 放在 `/etc/kubernetes/admin.conf`，复制到用户 `.kube/config` 即可用 kubectl 访问集群；权限按集群角色控制，不把 admin 配置到处分发。装完必验五项：节点都 Ready、CoreDNS 副本运行、CNI 插件就绪、Pod 域名能解析、跨节点 Pod 能互通。五项全过才算可用；缺一项继续排查，不要急于部署业务。

## 二、动手：用 kubeadm 装出一个可用集群

1. 节点前置：关 swap、配内核参数与时间同步：

所有工作节点与控制平面先做同一套基础准备。

```bash
swapoff -a
# 并在 /etc/fstab 注释 swap 条目
cat <<EOF >/etc/sysctl.d/k8s.conf
net.bridge.bridge-nf-call-iptables=1
net.bridge.bridge-nf-call-ip6tables=1
net.ipv4.ip_forward=1
EOF
sysctl --system
timedatectl set-ntp true
```

主机名唯一、节点间可解析；防火墙按文档放行端口，时间不同步会让证书校验异常。

2. 装 containerd 并对齐 systemd cgroup 驱动：

运行时先自检验能拉镜像，cgroup 驱动与 kubelet 保持一致。

```toml
# containerd config.toml 中 SystemdCgroup = true
[plugins."io.containerd.grpc.v1.cri"]
  SystemdCgroup = true
```

```bash
systemctl enable --now containerd
# 预期：运行时活跃；再核对 pause 镜像与仓库配置
```

驱动不一致时节点 NotReady，回到 containerd 与 kubelet 的 cgroup 配置逐项对齐。

3. 初始化控制平面并选定 CNI 网段：

按所选 CNI 默认网段填 pod-network-cidr，init 后先装网络插件。

```bash
kubeadm init \
  --apiserver-advertise-address=10.0.0.10 \
  --pod-network-cidr=10.244.0.0/16
```

```bash
mkdir -p $HOME/.kube
sudo cp -i /etc/kubernetes/admin.conf $HOME/.kube/config
sudo chown $(id -u):$(id -g) $HOME/.kube/config
# 预期：kubectl 可访问集群；随后按文档装选定的 CNI 插件
```

init 失败先看日志里是镜像拉取、端口占用还是前置参数问题；CNI 未装前节点处于 NotReady 属正常。

4. 工作节点 join，并完成五项验收：

用 init 输出的命令加入；令牌过期就重新生成，加入后逐项验收。

```bash
# 控制平面：过期令牌重新生成
kubeadm token create --print-join-command
# 工作节点：执行输出的 join 命令
kubectl get nodes
# 预期：节点加入；状态转为 Ready 在 CNI 就绪后
```

```bash
kubectl get pods -n kube-system
# 预期：CoreDNS 与 CNI 插件运行；再起测试 Pod 验 DNS 与跨节点通信
```

验收五项：节点 Ready、CoreDNS 运行、CNI 就绪、Pod 能解析域名、跨节点 Pod 互通；任一项不通过回到对应层排查。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| kubelet 起不来或节点 NotReady | swap 未关、cgroup 驱动不一致 | 查 swap 状态、containerd SystemdCgroup 与 kubelet 配置 |
| init 中途拉不到镜像 | 仓库地址、pause 镜像版本或网络问题 | 看 init 日志，核对镜像仓库与沙箱镜像版本 |
| Pod 跨节点不通 | CNI 未装或网段与 pod-network-cidr 不符 | 查 CNI 插件状态，核对插件默认网段 |
| 工作节点 join 报令牌无效 | 令牌过期或 CA 哈希不符 | 控制平面重新 create token，核对 join 参数 |
| kubectl 无法访问 API | kubeconfig 未复制或权限不对 | 核对 admin.conf 路径与 .kube/config 属主 |
| CoreDNS Pending | 节点资源不足或 CNI 未就绪 | 看节点可分配量与 kube-system 插件状态 |
| 证书时间校验失败 | 节点时间未同步 | timedatectl 核对时间与时区，开启 NTP |

## 四、五个坑

1. **忘了关 swap 就装 kubelet**
   现象：kubelet 启动异常，节点反复 NotReady。
   原因：容器运行时与调度依赖关闭 swap，临时停用还没改 fstab。
   怎么避免：swapoff 并注释 fstab 条目，重启后仍保持关闭再装组件。

2. **运行时与 kubelet cgroup 驱动不一致**
   现象：容器生命周期异常，节点状态不稳。
   原因：一边 systemd 驱动，另一边 cgroupfs 驱动。
   怎么避免：两边统一为 systemd，改完重启运行时与 kubelet 核对。

3. **pod-network-cidr 与 CNI 默认网段冲突**
   现象：Pod 起不来或跨节点网络不通。
   原因：先选了插件却填错网段，两套网络地址打架。
   怎么避免：先定 CNI 插件，按其默认网段回填 init 参数。

4. **节点加入后不看五项验收就部署业务**
   现象：业务上线后 DNS 或 Pod 通信接连出问题。
   原因：CoreDNS、CNI、跨节点互通尚未验证。
   怎么避免：按节点、CoreDNS、CNI、DNS、Pod 通信五项逐项验收通过再上业务。

5. **admin kubeconfig 随意分发**
   现象：普通账号拿到集群全权访问凭据。
   原因：把 admin.conf 当作普通配置到处拷贝。
   怎么避免：kubectl 配置按需复制，用户权限走角色绑定，admin 配置受控保管。

## 五、检查清单

1. [ ] 能说清控制平面与工作节点各自跑哪些组件
2. [ ] 会在所有节点关 swap、配内核转发参数并开启时间同步
3. [ ] 装 containerd 并把 SystemdCgroup 与 kubelet cgroup 驱动对齐
4. [ ] 知道 --pod-network-cidr 要与所选 CNI 默认网段一致
5. [ ] init 后能复制 admin.conf 为 kubeconfig 并使用 kubectl
6. [ ] 会用 kubeadm token create 重新生成过期 join 命令
7. [ ] 工作节点 join 后能在控制平面看到并转为 Ready
8. [ ] 装完核对节点 Ready、CoreDNS 运行、CNI 插件就绪
9. [ ] 验证过 Pod 域名解析与跨节点 Pod 通信
10. [ ] 能按验收五项判断集群是否真正可用，而非仅组件在跑
