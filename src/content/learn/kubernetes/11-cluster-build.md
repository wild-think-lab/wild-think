---
title: 第 11 章 · 自己装一个集群：kubeadm 从零到可用
module: 熟练篇
summary: kubeadm 初始化、加节点、装 CNI，含升级、回滚与初始化失败排查。
minutes: 55
---

## 一、先弄懂它是什么

装集群像搭脚手架：先把地基和水电打好（前置条件），立主控楼（控制面），再拉工人进场（工作节点），最后接通厂区道路（CNI）；每一步不满足，后面都起不来。脚手架没验收完就上料，出问题分不清是哪一段塌了。

一句话定义：kubeadm 是官方提供的集群引导工具，负责初始化控制面、生成证书与 kubeconfig、产出加节点命令；装好后日常运维用 kubectl 与各节点上的 kubelet。边界：本章覆盖 kubeadm 引导、加节点与版本升级流程；etcd 深度备份恢复在第 12 章，容器运行时细节在容器章节。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| kubeadm | 集群引导工具，init 初始化控制面、join 加节点、upgrade 升级版本 |
| kubelet | 跑在每个节点上的代理进程，负责容器运行与节点健康上报 |
| control-plane | 控制面节点，跑 apiserver、etcd、scheduler、controller-manager |
| admin.conf | 控制面生成的管理员 kubeconfig，拷到 ~/.kube/config 后才能用 kubectl |
| CNI | 容器网络插件，装完 Pod 之间才互通；没装节点一直 NotReady |
| drain | 驱逐命令，把节点上 Pod 腾空并标记不可调度，升级前必做 |
| join 命令 | kubeadm init 或 token 生成的命令，工作节点执行后加入集群 |
| 版本偏差策略 | kubelet 版本不能高于 apiserver，跨小版本不允许跳级升级 |

## 二、动手：用 kubeadm 装出一个可用集群

**Step 1｜前置条件六项：swap、模块、sysctl、时间、主机名、端口**

为什么：这些不满足，init 会在中途失败或节点 NotReady；先在所有节点上统一处理。

```bash
# 关闭 swap 并写进 fstab 注释，防止重启后又挂上
swapoff -a
sed -i '/swap/s/^/#/' /etc/fstab
# 加载内核模块并持久化
modprobe overlay
modprobe br_netfilter
cat > /etc/modules-load.d/k8s.conf <<'EOF'
overlay
br_netfilter
EOF
# 转发与网桥 iptables 设置
cat > /etc/sysctl.d/k8s.conf <<'EOF'
net.bridge.bridge-nf-call-iptables=1
net.bridge.bridge-nf-call-ip6tables=1
net.ipv4.ip_forward=1
EOF
sysctl --system
timedatectl
# 预期：NTP 同步开启、时间正确；时间偏差大会导致证书校验失败
hostnamectl set-hostname k8s-node-1
# 预期：每台节点主机名唯一；hosts 或 DNS 能互相解析
```

偏差排查：`sysctl: cannot stat` 提示桥接参数找不到，先确认 br_netfilter 模块已加载；端口不通先查防火墙与安全组，6443、10250、2379–2380、CNI 隧道端口要放通。

**Step 2｜装容器运行时与 kubeadm/kubelet/kubectl**

为什么：kubeadm 只做引导，节点上必须有容器运行时；三件套版本要对齐并锁版本，防止包管理器自动升级跳版本。

```bash
apt-get install -y containerd
containerd config default > /etc/containerd/config.toml
sed -i 's/SystemdCgroup = false/SystemdCgroup = true/' /etc/containerd/config.toml
systemctl restart containerd
# 预期：containerd 启动；SystemdCgroup 必须为 true，否则 cgroup 驱动与 kubelet 不一致

apt-get install -y kubelet kubeadm kubectl
apt-mark hold kubelet kubeadm kubectl
# 预期：三件套装好并被锁定，后续包升级不会自动带动它们
```

偏差排查：`SystemdCgroup` 没改时节点资源限制异常、NotReady；cgroup 驱动运行时与 kubelet 不一致是常见根因。

**Step 3｜init 控制面，读懂关键输出**

为什么：init 最后打印的 join 命令、admin.conf 路径与证书目录是后面加节点和排查的依据，必须先留存。

```bash
kubeadm config images list
# 预期：列出本版本需要的镜像清单；离线环境先按清单准备镜像
kubeadm init --control-plane-endpoint "k8s-api.example.com:6443" --pod-network-cidr 192.0.2.0/24 --upload-certs
# 预期：初始化完成；输出末尾给出 join 命令、admin.conf 路径与证书目录 /etc/kubernetes/pki
mkdir -p $HOME/.kube
cp /etc/kubernetes/admin.conf $HOME/.kube/config
chmod 600 $HOME/.kube/config
# 预期：kubectl 能连控制面；没有这一步本机命令会报找不到 kubeconfig
```

偏差排查：init 中途失败先看输出的最后一条错误；残留环境要先 `kubeadm reset` 再清理 CNI 与网络配置后重来。

**Step 4｜装 CNI，把节点从 NotReady 拉到 Ready**

为什么：控制面起来后节点仍是 NotReady，因为没有网络插件给 Pod 分配地址；CNI 装好、Pod 网段路由生效后节点才 Ready。

```bash
kubectl apply -f cni.yml
# 预期：插件清单应用成功；cni.yml 为本地 CNI 清单，练习时按所选插件准备
kubectl get nodes
# 预期：控制面节点从 NotReady 变 Ready；还 NotReady 就进下面排查
kubectl get pods -n kube-system
# 预期：CNI 插件与 CoreDNS 都 Running；CoreDNS 在网络就绪前一直 Pending 属正常
```

偏差排查：节点 NotReady 时 `kubectl describe node <名>` 看 Conditions 与事件；查 kubelet 日志 `journalctl -u kubelet`；CNI Pod 起不来先回 Step 1 的模块与转发设置。

**Step 5｜生成 join 命令，加工作节点**

为什么：join 命令带 token 与控制面地址，工作节点执行后上报 kubelet 状态并加入集群；token 有有效期，过期可重新生成。

```bash
# 在控制面执行，打印完整 join 命令
kubeadm token create --print-join-command
# 预期：输出形如 kubeadm join 192.0.2.10:6443 --token <令牌> --discovery-token-ca-cert-hash <哈希>
# 在新工作节点上粘贴上一步输出执行
kubeadm join 192.0.2.10:6443 --token <令牌> --discovery-token-ca-cert-hash <哈希>
# 预期：工作节点加入成功；回到控制面 get nodes 能看到新节点
```

偏差排查：join 卡住多半是 6443 不通或 token 过期；控制面重生成令牌，核对节点到控制面网络与时间同步。单节点练习想跑业务 Pod，可临时去掉控制面污点。

**Step 6｜升级集群：plan、控制面先升、drain 后升 kubelet**

为什么：升级必须先升控制面再逐节点升 kubelet；跨小版本不允许跳级，节点腾空后再维护，避免业务 Pod 被原地打断。

```bash
# 先看可升级版本与差异，不执行变更
kubeadm upgrade plan
# 预期：列出当前版本与可升级版本；确认没有跨小版本跳级后再 apply

# 控制面节点执行升级
kubeadm upgrade apply v1.30.x
# 预期：控制面组件升级完成；控制面全部升完再动工作节点
# 升级某工作节点前先腾空
kubectl drain <节点名> --ignore-daemonsets
# 预期：节点上业务 Pod 被疏散到其它节点，节点标记不可调度
apt-get install -y kubelet kubeadm
apt-mark hold kubelet
systemctl restart kubelet
kubectl uncordon <节点名>
# 预期：kubelet 升到对应版本后重新可调度；版本不得高于 apiserver
```

偏差排查：升级失败先回退——升级前有 etcd 快照时按第 12 章流程恢复；组件损坏可重装 kubelet 与 kubeadm 包并恢复配置，不要在节点上硬改 apiserver 数据。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `kubectl` 报找不到 kubeconfig | 没拷 admin.conf 到 ~/.kube/config | `ls ~/.kube/config`；重新 cp /etc/kubernetes/admin.conf |
| 节点长期 NotReady | CNI 未装好、kubelet 异常或 cgroup 驱动不一致 | `kubectl describe node` 看 Conditions；`journalctl -u kubelet` |
| init 报证书校验失败 | 节点时间不同步 | `timedatectl`；对齐 NTP 后重试 |
| join 命令卡住超时 | 6443 不通、token 过期或控制面端点不可达 | 节点上测到 192.0.2.10:6443 连通；控制面重新生成 token |
| kubelet 启动失败 | 运行时与 kubelet cgroup 驱动不一致 | 查 containerd SystemdCgroup 与 kubelet cgroupDriver 设置 |
| 升级 plan 提示版本跳级 | 当前版本与目标版本跨小版本，不允许直跳 | 按版本顺序先升中间小版本，再升到目标 |
| drain 后 Pod 仍留在节点 | DaemonSet 未忽略或 PDB 阻止驱逐 | 加 --ignore-daemonsets；核对 PodDisruptionBudget 配置 |

## 四、五个坑

1. **前置条件没统一就 init**：swap 没关、模块没加载、转发没开、时间不同步，init 要么中途报错，要么节点 NotReady 还查不出明确根因。所有节点先按 Step 1 处理一遍，再开始引导。
2. **不装 CNI 就以为集群坏了**：控制面起完节点 NotReady 是正常状态，Pod 网段没插件就没有地址。先看 kube-system 里 CNI Pod 是否 Running，再怀疑 kubelet 或硬件问题。
3. **工作节点和控制面一起乱升**：kubelet 版本高于 apiserver、跨小版本跳级都不被允许；正确顺序是 plan 确认路径、控制面先升、逐节点 drain 后升 kubelet 再 uncordon。
4. **升级前不腾空节点直接重启 kubelet**：业务 Pod 被原地打断，有状态服务可能丢连接；drain 把 Pod 疏散到健康节点、忽略 DaemonSet 后再维护，升完再恢复调度。
5. **init 失败残留环境反复重试**：上次初始化留下的证书、网络配置和状态目录会让第二次 init 直接冲突。先 `kubeadm reset`，清理残留 CNI 配置与状态目录，再从干净节点重来。

## 五、检查清单

```text
[ ] 会逐项确认 swap、内核模块、sysctl、时间同步、主机名与端口六项前置条件
[ ] 装好 containerd 并确认 SystemdCgroup=true，三件套锁版本不自动升级
[ ] 会跑 kubeadm config images list 准备镜像，init 后留存 join 命令与证书目录
[ ] 能从 init 输出找到 admin.conf 路径并拷成 ~/.kube/config
[ ] 装好 CNI 后会用 get nodes 与 kube-system Pod 判断节点是否真正 Ready
[ ] 会用 kubeadm token create --print-join-command 生成并执行 join
[ ] 会按 plan → 控制面 apply → drain → 升 kubelet → uncordon 的顺序升级
[ ] 知道升级前要备 etcd 快照，失败可按快照恢复或重装组件回退
```
