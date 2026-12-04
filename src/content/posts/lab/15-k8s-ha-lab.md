---
title: 实验报告：三节点 K8s 高可用集群从零搭建
description: 三节点高可用控制面实验：负载入口与虚拟 IP、初始化与加入主控、副本健康检查、拔节点验证可用与回归。
date: 2025-07-20
tags: [实验,Kubernetes,高可用]
---

### 起因：搭一套三节点高可用控制面，杀掉一台后集群仍可读写

本实验在三台机器搭高可用控制面：入口用 keepalived 维护虚拟 IP，HAProxy 把 API 流量轮询到三个 apiserver；用 kubeadm 起首个 master，再把另两节点以 control-plane 加入；最后查 etcd 三副本健康，拔一个 master 验证 VIP 漂移、API 仍可访问、业务不受影响。报告按环境原理、搭建步骤、验证和注意事项记录，命令为示例，实际版本以安装文档为准。

### 环境与原理：VIP 与多控制面

高可用控制面的关键是不让某个 apiserver 成为单点。三台机器都跑 apiserver，前面用负载均衡统一入口；keepalived 在多台入口机器间漂移一个 VIP，某台入口失效时 VIP 切到其余节点。kubelet 和组件都连 VIP 对应的入口，而不是写死某台 master 的地址。etcd 也组成三副本，保证控制面状态多数派可用。

| 角色 | 组件 | 实验职责 |
| --- | --- | --- |
| 控制面节点 | apiserver、controller、scheduler、etcd | 三副本对等 |
| 入口负载 | HAProxy、keepalived | 代理 API、维护 VIP |
| 工作节点 | kubelet、kube-proxy | 跑业务 Pod |
| 集群客户端 | kubeconfig、kubectl | 连接 VIP 入口访问 API |

实验前确认三台机器时间同步、主机名解析、容器运行时和内核参数就绪，端口在各节点间互通。VIP 要和网段兼容，且不与已分配地址冲突。理解多数派原则：三副本 etcd 允许一台故障，剩余两票仍能达成一致性；两台故障才会丢失多数派。下面步骤先搭入口负载，再初始化控制面。

### keepalived + HAProxy 搭入口负载

每台 master 上部署 HAProxy 监听本地代理端口，后端指向三台 apiserver 的 6443；keepalived 绑定 VIP，通过优先级和健康检查决定 VIP 在哪台。HAProxy 只转发 API 流量，不代理业务 Ingress。keepalived 配置里写明虚拟 IP、网卡、优先级和检测脚本，主节点优先级高，故障时备节点接管。

```text
# HAProxy 后端指向三个 apiserver（示例）
# backend k8s_api
#  server master1 10.0.0.11:6443 check
#  server master2 10.0.0.12:6443 check
#  server master3 10.0.0.13:6443 check

# keepalived VIP（示例）
# virtual_ipaddress = 10.0.0.100/24
# 每台设不同 priority，配 track_script 检测 haproxy 存活
```

入口装好后先验证：从任意节点通过 VIP 访问健康端点，确认 HAProxy 能把请求转到后端 apiserver（此时首个 apiserver 尚未就绪，可先验证负载配置）。keepalived 通告依赖组播或单播，云环境可能需要调整通告方式。VIP 漂移要在实验里手动验证一次，确认能在节点间切换。入口负载稳定后，再用 kubeadm 初始化首个控制面。

### kubeadm init 首个控制面

在第一台 master 上 `kubeadm init`，用 `--control-plane-endpoint` 指向 VIP 而不是单台机器，这样后续组件都访问统一入口。`--upload-certs` 把证书上传到集群，供加入控制面节点时复用。初始化完成后按提示配置 kubeconfig，并记录加入命令：一个普通 worker 加入命令，一个带 `--control-plane` 的 master 加入命令。

```bash
# 首个控制面初始化（示例）
kubeadm init \
  --control-plane-endpoint "10.0.0.100:6443" \
  --upload-certs \
  --pod-network-cidr=10.244.0.0/16
# 配置 kubectl（示例）
# mkdir -p $HOME/.kube && cp /etc/kubernetes/admin.conf $HOME/.kube/config
```

初始化期间注意容器镜像版本和 CNI 插件部署：网络插件装好前节点会处于 NotReady。`control-plane-endpoint` 必须填 VIP，否则加入的 master 和组件会写死第一台地址，失去高可用意义。上传证书的密钥和加入 token 有时效，过期需重新生成。记录 init 输出里的 join 命令和证书密钥，下一步直接使用。

### 加入另外两个 master

在第二、第三台节点上执行 control-plane 加入命令，`--control-plane` 让它们同样部署控制面组件并加入 etcd 集群。加入前确认这两台也装了容器运行时、内核参数和 kubeadm。加入过程会从首节点拉取证书、加入 etcd、启动本地 apiserver 和控制面组件。完成后三台都成为对等控制面节点。

```bash
# 加入控制面（示例，命令来自 init 输出）
kubeadm join 10.0.0.100:6443 \
  --token <token> \
  --discovery-token-ca-cert-hash <hash> \
  --control-plane \
  --certificate-key <key>
```

加入失败常见于时间不同步、端口不通、令牌过期或容器镜像拉不下来。逐个节点加入，等前一个就绪再继续下一个，避免同时改动控制面。加入后在任意节点 `kubectl get nodes` 看三台 master 是否都 Ready。控制面组件分布在三台上，apiserver 由前面的 HAProxy 统一代理。工作节点后续用普通 join 命令加入即可，本实验聚焦控制面高可用。

### etcd 健康检查与节点回归

控制面起来后先查 etcd 成员和健康状态，确认三副本都在、成员列表完整。再用 `kubectl get nodes -o wide` 核对节点角色、状态和内网 IP，用组件 Pod 状态看控制面组件是否都运行。etcd 健康是控制面高可用的根基，成员缺失或通信异常要先处理再做故障演练。

```bash
# etcd 成员与健康（示例，按实际端点和证书路径）
# etcdctl member list --endpoints=https://127.0.0.1:2379 \
#   --cacert=... --cert=... --key=...
# etcdctl endpoint health --endpoints=...
# 节点与网络信息回归
kubectl get nodes -o wide
```

`endpoint health` 三个端点都应返回 healthy；`member list` 看到三个成员 ID 和对应地址。节点 NotReady 多为 CNI 未就绪或容器运行时问题，先看节点事件和组件日志。核对 VIP 仍能访问 apiserver，组件 kubeconfig 指向入口地址。把三节点状态、etcd 成员和 VIP 地址记录为演练前基线，拔节点后与此对照。

### 拔一个 master 验证 VIP 与 API 可用

故障演练选一台 master 关停或断开其入口，观察 keepalived 是否把 VIP 漂到备用节点，HAProxy 自动剔掉失效后端；从客户端通过 VIP 访问 API，确认仍能返回。再看剩余两台控制面是否正常、已有业务 Pod 是否继续运行、新 Pod 能否调度。验证完成后恢复被拔节点，确认它重新加入集群、etcd 成员回到三副本。

```text
# 演练观察点（示例）
# 1. VIP 漂移到哪台，keepalived 状态
# 2. HAProxy 剔除失效后端，API 经 VIP 仍可访问
# 3. 剩余控制面组件与 etcd 多数派正常
# 4. 业务 Pod 未中断，恢复后集群回到三副本
```

演练时不要一次拔掉两台，否则 etcd 失去多数派。观察期间记录切换耗时和是否有短暂连接中断，API 客户端应能重连。恢复节点后核对它的 etcd 成员、apiserver 和控制面组件重新就绪，避免遗留单成员状态。把演练现象和基线对比，确认高可用真正生效，而不是入口只配了单点。

实验结束按流程重置节点：清空已加入的集群状态、卸载 CNI 残留、释放 VIP 和测试端口，避免下次实验读到旧配置。记录每步命令、输出和遇到的报错，便于复现。生产环境还需考虑控制面节点规格、etcd 备份、入口冗余和证书轮换，本实验只验证高可用搭建与故障切换链路。

```bash
# 节点重置（示例）
# kubeadm reset
# 清理残留网络配置与容器，释放 VIP
```

注意事项：三台节点时间必须同步，否则证书和 etcd 通信会异常；kubeadm 版本与容器运行时、CNI 要兼容；VIP 地址提前规划；加入令牌和证书密钥及时效；故障演练遵守单次单节点原则。实验报告保留基线截图、命令输出和切换记录，作为后续生产部署的对照参考。

### 本章要点

- 三节点对等跑 apiserver，HAProxy 代理 API，keepalived 漂移 VIP，组件统一连入口而非单台 master
- `kubeadm init` 用 `--control-plane-endpoint` 指向 VIP，`--upload-certs` 供 control-plane 节点复用证书
- 另外两台用 `--control-plane` 加入，逐个就绪后再继续，失败先查时间、端口、令牌和镜像
- etcd 三副本用 member list 与 endpoint health 核对，`kubectl get nodes -o wide` 回归角色、状态与内网 IP
- 单台 master 故障时观察 VIP 漂移、后端剔除、API 经 VIP 可用和业务不中断，恢复后回到三副本
- 实验后 kubeadm reset 清残留并释放 VIP，生产另需 etcd 备份、入口冗余与证书轮换
