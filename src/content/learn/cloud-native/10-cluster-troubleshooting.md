---
title: 第 10 章 · 集群侧排障：Pod 起不来与"都正常但业务不通"
module: 进阶篇
summary: 按工作负载状态机对照根因，走通服务到入口的链路定位，掌握排障看不出时的四种补充手段。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cloud-native」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把集群排障想成看病分诊：先看病人挂在哪一科（Pod 处于什么状态），再按科室逐项查，而上来就翻内部器官。Pod 起不来有固定的几类根因；服务"都正常却不通"要沿网络链路逐层验证；控制面与节点异常则看组件状态与日志位置。本章讲分类方法与定位路径，十个具体案例另有章节展开。

一句话定义：本章覆盖 Pod 起不来的五类分诊、Service 到 Endpoints 再到 DNS 的链路验证、apiserver/etcd/scheduler 控制面异常表现与日志位置、节点 NotReady 三查，以及排障卡住时的补充手段。边界：不重复案例集，不讲容器运行时底层崩溃修复。

### 排障先归类状态再下钻

拿到现象先 `kubectl get pods` 看状态列：Pending、ContainerCreating、CrashLoopBackOff、Running 不接流量、ImagePullBackOff 各对应不同根因方向。状态决定第一步查什么，避免在错误方向上翻日志。归类后再 `describe` 看 Events、`logs` 看输出、`get -o wide` 看调度节点。同一工作负载多个 Pod 时，先看是全部异常还是个别异常：全部异常多为配置或控制面问题，个别异常多为节点或实例问题。

### Pod 起不来的五类分诊

第一类 Pending：调度不上去，查资源余量、亲和规则、配额与节点污点。第二类镜像问题：ImagePullBackOff 或 ErrImagePull，查仓库地址、tag、节点拉取凭证与网络。第三类退出码：CrashLoopBackOff，读退出码与启动日志，区分配置错误、依赖未就绪、代码 panic。第四类探针失败：容器在跑但就绪/存活探针不过，被摘除或重启。第五类权限与挂载：RBAC 拒绝、ConfigMap/Secret 不存在、卷挂载失败，Events 里会写明确原因。五类互不重叠，按 Events 提示对号入座最快。

### Service→Endpoints→DNS 三层链路

Pod Running 不代表服务可达。第一层 Service：选路标签是否与 Pod 标签匹配；第二层 Endpoints：是否有就绪 Pod 加入，Endpoint 条目为空通常是标签错或探针不过；第三层 DNS：集群内域名能否解析，解析失败查 CoreDNS 状态与上游配置。验证顺序：先 `get endpoints` 看有没有后端，再进 Pod `nslookup` 或 `curl` 域名，最后核对 Service 选择器。三层中任一层断掉，外部表现都是"连接被拒或超时"，单看 Pod 状态看不出来。

### 控制面组件异常的表现

apiserver 异常：kubectl 命令超时或拒绝，组件间调用失败，日志在 apiserver 容器或节点静态 Pod 日志。etcd 异常：集群状态无法持久化，写操作报错或超时，要看 etcd 健康接口与磁盘空间，磁盘满是常见诱因。scheduler 异常：新 Pod 一直 Pending，即便节点有空闲也不调度。控制面组件多以静态 Pod 或 Deployment 运行，状态用 `kubectl get pods -n kube-system` 与组件日志核对；apiserver 不可用时节点本地 kubelet 仍维持已有 Pod，但新调度与变更无法下发。

### 节点 NotReady 三查

节点 NotReady 先查三件事：kubelet 是否在跑、容器运行时是否正常、节点与控制面网络是否连通。`kubectl describe node` 看 Conditions 与事件，`journalctl -u kubelet` 读 kubelet 日志，核对运行时（containerd 或 docker）状态与节点磁盘压力。NotReady 上的 Pod 会被标记或驱逐；节点网络不通时，kubelet 心跳上报失败，控制面判其失联。磁盘 inode 或空间耗尽、运行时卡死是常见隐蔽原因，不能只看主进程存在就认为节点健康。

### 排障看不出时的补充手段

状态与日志都不明确时，换补充视角：看 Events 时间线还原先后顺序；对比同命名空间正常服务的配置找差异；进 Pod 用 `curl`/`nslookup`/`ps` 直连下游验证；核对网络策略、节点防火墙与安全组是否拦了流量。必要时临时加详细日志或抓包，但验证完记得撤回。排障记录现象、假设与验证结果，避免反复在同一假设上打转。

## 二、动手：从状态归类走到链路定位

1. 归类 Pod 状态并读 Events：

先看状态列，再 describe 取 Events，按五类方向分诊。

```bash
kubectl get pods -A
kubectl describe pod <pod> -n app
# 预期：Events 写清调度、拉镜像、挂载、探针或权限的具体原因
```

全部异常先怀疑配置与控制面；个别异常先看节点与实例。Events 为空再查 kubelet 日志。

2. 按五类对号入座：

Pending 查资源与亲和，镜像失败查仓库凭证，退出码查启动日志，探针失败查健康检查，权限挂载查对象是否存在。

```bash
kubectl logs <pod> -n app --previous
# 预期：上次崩溃的栈或报错；CrashLoopBackOff 必看 --previous
kubectl get pvc,configmap,secret -n app
# 预期：核对被引用的卷与配置对象是否存在
```

退出码 1 多为配置或代码错误，137 多为被 OOM 杀；权限拒绝在 Events 与 API 日志里可查。

3. 验证 Service 到 Endpoints：

先看选择器与标签是否匹配，再看就绪后端是否加入 Endpoints。

```bash
kubectl get svc -n app -o wide
kubectl get endpoints -n app
# 预期：Endpoints 有后端 IP；为空先核对 Service 选择器与 Pod 标签
```

```bash
kubectl get pods --show-labels
# 预期：Pod 标签与 Service selector 对照，探针不过的 Pod 不会进 Endpoints
```

4. 验证集群 DNS 解析：

进运行中的 Pod 解析服务域名，定位是 DNS 层还是后端层问题。

```bash
kubectl exec -it <pod> -n app -- nslookup order-api.app.svc.cluster.local
# 预期：解析出 Endpoints 地址；解析失败查 CoreDNS 与上游转发
kubectl get pods -n kube-system -l k8s-app=kube-dns
```

解析正常仍不通，回到 Endpoints 与网络策略；解析失败先修 DNS。

5. 查控制面组件与节点状态：

控制面异常看 kube-system 组件与日志；节点 NotReady 按 kubelet、运行时、网络三查。

```bash
kubectl get pods -n kube-system
kubectl describe node <node>
# 预期：Conditions 与事件标出 NotReady 原因
journalctl -u kubelet --no-pager | tail -50
```

etcd 写失败先查磁盘空间；scheduler 缺失会让空闲节点上的 Pod 持续 Pending。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pod 一直 Pending | 资源不足、亲和不满足或配额打满 | describe Pod Events，查节点余量、污点与 ResourceQuota |
| ImagePullBackOff | 仓库地址/tag 错，或缺拉取凭证 | 核对镜像名、tag 与节点 imagePullSecrets |
| CrashLoopBackOff 反复重启 | 启动配置错、依赖未就绪或代码 panic | `logs --previous` 读退出栈，核对配置与依赖顺序 |
| Running 但不进 Endpoints | 标签不匹配或就绪探针失败 | 对照 selector 与 Pod 标签，读 readiness 探针结果 |
| 域名解析失败 | CoreDNS 异常或上游转发配置错 | 查 kube-dns Pod 状态，exec 进 Pod 复测 nslookup |
| 节点 NotReady | kubelet/运行时异常，或心跳网络不通 | describe node Conditions，journalctl 查 kubelet |
| 新 Pod 不调度但节点有空 | scheduler 异常或未就绪 | 查 kube-system scheduler Pod 与组件日志 |

## 四、五个坑

1. **拿到现象直接翻业务日志**
   现象：在错误方向上找半天，真正原因在调度或网络层。
   原因：没先归类 Pod 状态，跳过分诊直接下钻。
   怎么避免：先 get 看状态列，describe 读 Events，再决定查哪一类。

2. **把 Running 当成服务可达**
   现象：Pod 在跑，外部连接仍被拒或超时。
   原因：只看进程状态，没验证 Endpoints 与 DNS 链路。
   怎么避免：按 Service→Endpoints→DNS 三层逐层验证。

3. **CrashLoopBackOff 不看 --previous**
   现象：只看当前日志，崩溃现场已被覆盖。
   原因：重启后新进程日志不含上次崩溃栈。
   怎么避免：必看 `logs --previous`，结合退出码定位。

4. **节点 NotReady 只看 kubelet 进程**
   现象：进程在跑但节点仍失联，问题在运行时或心跳网络。
   原因：把主进程存在等同于节点健康。
   怎么避免：按 kubelet、容器运行时、节点网络三查，核对磁盘压力。

5. **忽略网络策略与安全组拦截**
   现象：Pod、Service、DNS 都正常，跨网段流量仍不通。
   原因：策略或防火墙在链路上默默丢包。
   怎么避免：链路验证后再查 NetworkPolicy、节点防火墙与安全组规则。

## 五、检查清单

```text
[ ] 排障先归类 Pod 状态，再 describe 读 Events 按五类分诊
[ ] 能区分 Pending、镜像失败、退出码、探针失败、权限挂载五类根因方向
[ ] CrashLoopBackOff 记得看 --previous 日志与退出码
[ ] 验证 Service 选择器与 Pod 标签是否匹配
[ ] 检查 Endpoints 是否有就绪后端，空列表先查标签与探针
[ ] 进 Pod 用 nslookup 验证集群域名解析，定位 DNS 层问题
[ ] 控制面异常会查 kube-system 的 apiserver、etcd、scheduler 状态
[ ] 节点 NotReady 按 kubelet、运行时、心跳网络顺序排查
[ ] 知道 etcd 写失败先看磁盘空间，scheduler 缺失导致空闲不调度
[ ] 链路正常仍不通时，补查网络策略、防火墙与安全组拦截
```
