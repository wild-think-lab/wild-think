---
title: 用 kind 与 k3d 搭本地实验集群：比 kubeadm 快在哪
description: kubeadm 初始化配置，CNI 前后节点状态，kubeconfig 授权，reset 清理边界与搭拆残留坑。
date: 2023-03-19
tags: [Kubernetes,实验,工具]
---

### 起因：反复搭拆集群后残留网络与证书，节点起不来

练习组网与组件时，容器化单节点工具不够贴近生产形态，于是用 kubeadm 在虚机搭两节点实验集群。第一次搭完能跑，重置重来后节点一直 NotReady，旧网桥、残留规则与证书没清干净；普通用户跑 kubectl 又被拒。本篇按落地顺序讲 init 配置、CNI 前后状态差异、kubeconfig 授权、reset 清理边界与搭拆残留坑。轻量工具取舍另文讨论。

### kubeadm init 最小配置片段

`kubeadm init` 可以命令行带参数，实验集群更适合用配置文件固化版本、网段与控制面端点。一份最小配置包含 apiServer 版本、控制面端点、服务与 Pod 网段：

```yaml
# kubeadm-config.yaml
apiVersion: kubeadm.k8s.io/v1beta3
kind: InitConfiguration
localAPIEndpoint:
  advertiseAddress: 10.0.0.11
  bindPort: 6443
---
apiVersion: kubeadm.k8s.io/v1beta3
kind: ClusterConfiguration
kubernetesVersion: v1.29.0
controlPlaneEndpoint: 10.0.0.11:6443
networking:
  serviceSubnet: 10.96.0.0/12
  podSubnet: 10.244.0.0/16
```

执行 `kubeadm init --config kubeadm-config.yaml`。初始化结束输出 join 命令与 admin kubeconfig 位置；版本要与本机安装的 kubelet、kubeadm 一致，版本错配会在初始化阶段报组件校验错误。Pod 网段要和后续 CNI 插件默认网段对齐，否则容器路由不通。控制面端点在单节点实验里指向本机 IP，多控制面才需要负载均衡地址。初始化前核对容器运行时已就绪、端口 6443 与相关组件端口未被占用。工作节点加入用 init 结束输出的 join 命令，带 token 与证书哈希；token 有有效期，过期后用 `kubeadm token create` 重新生成。加入前节点装好容器运行时、kubelet 与 kubeadm，并关闭交换分区，节点名要能被解析。单控制面故障时集群不可用，实验拓扑下接受这一限制。

### 装 CNI 前后节点状态差异

init 完成后节点默认处于 NotReady，原因是还没装容器网络插件（CNI）。观察状态变化是判断网络是否就位的直接依据：

```
$ kubectl get nodes
NAME      STATUS     ROLES    AGE   VERSION
node-01   NotReady   control-plane   10s   v1.29.0

$ kubectl apply -f https://raw.githubusercontent.com/flannel-io/flannel/master/Documentation/kube-flannel.yml
$ kubectl get nodes -w
# CNI Pod 起来后节点由 NotReady 转为 Ready
```

| 阶段 | 命令 | 预期状态 |
| --- | --- | --- |
| init 刚完成 | kubectl get nodes | NotReady，系统组件运行中 |
| CNI 拉起后 | kubectl get nodes -w | 节点转为 Ready |
| kubeconfig 授权后 | kubectl get nodes | 普通用户可访问 |
| reset 清理后 | kubectl get nodes | 集群状态清空，待重建 |

装 CNI 前 `kubectl get pods -A` 能看到控制面组件在跑，但节点 Ready 条件缺失；CNI DaemonSet 在各节点拉起后，节点网络就绪，状态转 Ready。如果装完仍 NotReady，查 CNI Pod 是否 CrashLoopBackOff、节点上容器运行时与网桥是否正常，而不是反复 init。Pod 网段冲突、节点主机名解析失败是 CNI 起不来的常见原因。这一阶段只看节点与系统 Pod 状态，业务 Pod 调度要等网络 Ready 后再验证。

### kubeconfig 交给普通用户

init 生成的 admin 配置在 `/etc/kubernetes/admin.conf`，属 root，普通用户无法直接读。把配置复制到用户家目录并收紧权限，让普通用户用 kubectl 操作集群：

```
$ mkdir -p $HOME/.kube
$ sudo cp -i /etc/kubernetes/admin.conf $HOME/.kube/config
$ sudo chown $(id -u):$(id -g) $HOME/.kube/config
$ kubectl get nodes
```

权限上 `.kube/config` 不应 group/other 可读，里面含认证凭据。多用户或多集群时用 `KUBECONFIG` 环境变量合并多个配置文件，用 `kubectl config use-context` 切换上下文，不要把 admin 凭据到处复制。普通用户权限边界由 RBAC 控制，拿到 kubeconfig 只是能访问 apiserver，具体能操作什么仍受角色绑定限制。实验节点若以 root 直接操作，也要养成切回普通用户验证的习惯，避免把 root 权限当成集群默认权限。

### kubeadm reset 的清理边界

`kubeadm reset` 回退初始化动作，清理控制面证书、配置与本地状态，但它不替你清干净所有残留。执行前先确认节点上没有需要保留的业务数据：

```
$ sudo kubeadm reset -f
$ sudo rm -rf /etc/kubernetes /var/lib/etcd /var/lib/kubelet
$ sudo systemctl restart kubelet
```

reset 主要清 kubeadm 管理的集群状态；CNI 留下的网桥、iptables/nftables 规则、残留路由、本地卷与镜像需要手动核对清理。etcd 数据目录不删干净，重新 init 可能读到旧集群状态。网络残留是二次搭拆最常见的障碍：旧网桥接口、陈旧规则导致新 CNI 无法建立路由。reset 后计划重新 init，要把节点网络回到干净基线，必要时重启节点清空内核规则。

### 反复搭拆的常见坑

第一类是版本残留：kubeadm、kubelet、kubectl 版本不一致，初始化或 join 报版本校验错误；搭拆前先固定软件源与版本。第二类是网络没清：旧网桥、iptables 规则、Pod 网段占用导致新集群 CNI 不通，节点一直 NotReady。第三类是配置目录残留：`/etc/kubernetes`、etcd 数据、kubelet 目录没删，重复 init 读到旧证书或旧成员信息。

第四类是端口与依赖冲突：6443、10250 等端口被旧进程占用，容器运行时状态异常；init 前核对端口与运行时。第五类是节点主机名与解析：节点名重复、DNS 或 `/etc/hosts` 未配置，组件互找不到对方。实验集群搭拆前留一份初始化配置与 join 命令记录，重置后按基线逐项核对；每次只清确定要删的目录，业务数据与卷先备份再 reset。

### 本章要点

- init 用配置文件固化版本、控制面端点与 Pod/服务网段，版本要与 kubelet/kubeadm 一致，网段与 CNI 对齐
- 装 CNI 前节点 NotReady 属正常，CNI DaemonSet 拉起后转 Ready；仍 NotReady 先查 CNI Pod 与节点运行时
- admin.conf 复制到普通用户 .kube/config 并收紧属主权限，多集群用 KUBECONFIG 切换，操作权限仍由 RBAC 限定
- reset 清 kubeadm 管理状态，网桥、iptables 规则、etcd 与 kubelet 目录需手动清理，必要时重启节点回基线
- 反复搭拆先防版本不一致、网络残留、配置目录残留、端口冲突与主机名解析五类问题
