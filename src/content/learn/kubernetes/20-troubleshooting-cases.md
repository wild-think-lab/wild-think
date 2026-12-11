---
title: 第 20 章 · 集群排障案例集：十个高频故障
module: 进阶篇
summary: 按十个不重复故障维度，逐案走现象、查什么、根因与修法，建立可复用的排障路径。
minutes: 50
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

把集群故障想成门诊分诊：先看病人挂在哪一科（工作负载、网络、存储、节点、证书），再取一项关键证据（事件、状态、退出码、端点），最后对因处置，而不是上来就重启、删 Pod。本章是十张案例卡，每张按「现象 → 一条关键取证命令 → 根因 → 处置」写，覆盖调度、镜像、崩溃、内存、探针、服务发现、入口、存储、节点与证书十类高频故障。分层诊断路径与验证方法另有章节，本篇只做可对照的案例卡：遇到同类现象先翻到对应条目，取证命令跑一遍，再按根因处置。案例里的命令在自己集群替换命名空间、Pod 名与服务名使用。

### 排障先分层取证

故障先归到层：Pod 调度与运行、镜像与启动、资源限额、探针、服务与网络、存储、节点、证书准入。每层取证对象不同，跨层乱查会漏掉真因。先确定报错停在哪一层，再集中取该层证据；不要一看到 Pod 异常就删，删除会丢掉退出码与事件。记录现象出现的时间、最近变更（镜像、配置、节点、证书），多数故障与最近一次发布或节点变动相关。

### 状态与事件优先

`kubectl get` 看整体状态与重启次数，`describe` 读 Events 是最直接的线索：调度失败、拉镜像失败、探针失败、卷挂载失败都会在事件里写明原因。事件有时间顺序，最新的一条往往就是当前卡点。事件被清除后再看 Pod 状态、容器状态与日志。先读事件再进容器，能少走很多弯路；反复重启时重点看上一个容器的退出原因，而不是只看当前还在跑的实例。

### 资源与退出码

容器退出码区分故障类型：0 正常退出，非零多为应用错误，137 多为被 OOM 杀掉或强杀，139 段错误，143 是收到终止信号。CrashLoopBackOff 说明反复崩溃，要看上一个容器的日志与退出码。内存超 limits 会被内核回收，CPU 限额导致的是限流变慢，不一定退出。资源问题先看 requests、limits 与实际占用，再回到应用查泄漏。

### 网络与端点

Service 选不到 Pod，先看标签选择器与 Pod 标签是否匹配，再看端点列表是否就绪。探针未通过的 Pod 不会进入端点。ClusterIP 不通还要查 CNI 是否正常、节点间网络是否打通。Ingress 404 区分是入口控制器没路由、后端服务没端点，还是路径与 IngressClass 不匹配。逐段从入口、Service、端点到 Pod 内端口验证。

### 存储与节点

PVC Pending 查绑定事件、存储类与容量；节点 NotReady 看节点条件、运行时与网络插件状态。本地盘与节点亲和会限制 Pod 可调度的节点。存储故障先确认卷是否绑定、是否可挂载，再看后端存储与节点状态。节点异常先隔离再处理，避免新 Pod 继续落到坏节点。

### 证书与准入

证书过期或不被信任时，Webhook、API 访问、镜像拉取会接连报错；准入 Webhook 故障会卡住 Pod 创建。核对证书有效期、CA 信任链与 Webhook 配置，证书问题按轮换流程处理，不要靠跳过校验长期掩盖。入口与内部链路的证书要分别检查。

## 二、动手：十个案例逐个定位与处置

1. **Pod 一直 Pending，没有可用节点**
   取证：`kubectl describe pod <pod>` 看 Events 的调度失败原因。
   根因：资源 requests 超出节点余量、节点亲和或污点不匹配，或可调度节点不足。
   处置：核对 requests 与节点可分配量，调小请求或扩节点，修正亲和与污点容忍，再观察重新调度。

2. **拉镜像报 401 / 403**
   取证：`kubectl describe pod <pod>` 看拉取事件的认证错误。
   根因：私有仓库未配 imagePullSecret，账号无拉取权限，或镜像地址 tag 写错。
   处置：在命名空间创建对应仓库的拉取凭据并挂到 Pod 模板，核对地址 tag 与账号权限。

3. **CrashLoopBackOff，反复重启**
   取证：`kubectl logs <pod> --previous` 看上一个容器日志与退出码。
   根因：启动配置错误、依赖连不上、应用启动即抛异常，或命令参数不对。
   处置：按上一容器日志定位异常点，修正配置或依赖连通性，修复前不要只靠重启掩盖。

4. **容器状态 OOMKilled，退出码 137**
   取证：`kubectl describe pod <pod>` 看 Last State 与 OOMKilled 标记，结合监控看内存峰值。
   根因：内存超过 limits 被内核回收，或存在内存泄漏、堆外预留不足。
   处置：核对 limits 与实际占用，排查泄漏，按需要调大限额并给堆外预留余量。

5. **就绪探针失败，Pod 被反复摘流**
   取证：`kubectl describe pod <pod>` 看探针失败事件，`kubectl logs` 读启动日志。
   根因：探针端口路径写错、应用启动慢未配 start_period，或依赖未就绪导致健康检查不通过。
   处置：核对探针端口与路径，调大初始延迟与周期，确认依赖就绪后再判定健康。

6. **Service 有 ClusterIP 但选不到 Pod**
   取证：先看端点列表是否为空，再核对 Pod 标签与选择器。

```bash
kubectl get endpoints <svc>
kubectl get pods -l app=<x>
```

   根因：标签选择器与 Pod 标签不匹配，或后端 Pod 未通过就绪探针。
   处置：对齐选择器与标签，确认后端就绪进入端点，再从集群内测试连通。

7. **Ingress 访问返回 404**
   取证：核对后端与 IngressClass，再读路由事件。

```bash
kubectl get ingress
kubectl describe ingress <ing>
```

   根因：控制器未就绪、IngressClass 不匹配、路径规则错，或后端服务无端点。
   处置：核对控制器与 class，检查路径与后端 Service、端点，逐段从入口打到 Pod 端口。

8. **PVC 一直 Pending**
   取证：读绑定 Events，列出可用存储类。

```bash
kubectl describe pvc <pvc>
kubectl get storageclass
```

   根因：存储类名错、容量不足、访问模式不匹配，或没有可用 PV 与动态供给驱动。
   处置：核对类名与访问模式，确认存储驱动正常供给，容量不足时调整申请或扩容后端。

9. **节点状态 NotReady**
   取证：`kubectl describe node <node>` 看 Conditions 与未就绪原因。
   根因：节点运行时异常、kubelet 掉线、CNI 插件故障、资源耗尽或系统磁盘满。
   处置：先隔离节点，登主机查运行时、容器网络与磁盘，恢复后再取消接纳。

10. **证书过期或 Webhook 拒绝请求**
    取证：查证书有效期与 Webhook 配置，`kubectl get validatingwebhookconfiguration`。
    根因：证书到期、CA 信任链不匹配，或准入 Webhook 后端不可用。
    处置：按流程轮换证书并更新信任链，修复或临时停用故障 Webhook，验证 Pod 能正常创建。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pending 调度不出去 | 资源不足、亲和污点不匹配 | describe pod 看调度 Events 与 requests |
| 镜像拉取 401/403 | 缺拉取凭据或权限、地址 tag 错 | describe pod 拉取事件，核对 secret 与地址 |
| CrashLoopBackOff | 启动异常或依赖不通 | logs --previous 看退出码与上一容器日志 |
| 退出码 137 | 超内存被回收或被强杀 | describe 看 OOMKilled，对照内存峰值 |
| Pod 反复被摘流 | 探针配置错或启动慢 | 探针事件与端口路径，start_period 设置 |
| Service 无端点 | 选择器不符或后端未就绪 | get endpoints，对齐标签与就绪状态 |
| Ingress 404 | class/路径错或后端无端点 | describe ingress，逐段验后端与控制器 |
| PVC Pending | 类名、容量、模式或驱动问题 | describe pvc 事件，get storageclass |
| 节点 NotReady | kubelet/CNI/磁盘/运行时故障 | describe node Conditions，登主机核查 |
| Webhook 卡住创建 | 证书过期或后端不可用 | 证书有效期与 Webhook 配置、后端状态 |

## 四、五个坑

1. **不看事件直接删 Pod**
   现象：退出码与崩溃日志随旧容器消失，真因无从查起。
   原因：把重启当成处置，没先取事件与上一容器日志。
   怎么避免：先 describe 读事件、logs --previous 取证据，确认根因再处置。

2. **把 137 一律当应用崩溃**
   现象：反复调应用代码，内存问题仍在复发。
   原因：没区分 OOM 回收与普通异常退出。
   怎么避免：按退出码与 OOMKilled 标记归类，先核限额与内存峰值再查泄漏。

3. **只看 Service 有 IP 不看端点**
   现象：ClusterIP 存在但请求打不到后端。
   原因：忽略端点是否就绪，选择器或探针问题没暴露。
   怎么避免：排网络先查 endpoints，标签与就绪状态逐项对齐。

4. **坏节点不隔离继续落新 Pod**
   现象：新调度上来的 Pod 接连异常，故障扩散。
   原因：NotReady 节点未先驱逐与隔离。
   怎么避免：节点异常先 cordon 并排空，修好后再恢复接纳。

5. **用跳过校验掩盖证书问题**
   现象：链路暂时通了，到期后故障集中爆发。
   原因：不信任链未修复，临时关闭校验长期保留。
   怎么避免：按轮换流程更新证书与 CA，保留到期监控，不长期禁用校验。

## 五、检查清单

1. [ ] 能把故障先分层到调度、运行、资源、网络、存储、节点、证书某一类
2. [ ] 习惯先 get 看状态、describe 读事件，再进容器取日志
3. [ ] 认识常见退出码：0、137、139、143 各自含义
4. [ ] 会用 logs --previous 取崩溃前一容器日志与退出码
5. [ ] 能区分 OOM 回收与 CPU 限流，限额内存峰值一起看
6. [ ] 排 Service 先查 endpoints，再核对标签选择器与就绪状态
7. [ ] 排 Ingress 会核对控制器、IngressClass、路径与后端端点
8. [ ] 排 PVC 会读绑定事件，核对存储类、容量与访问模式
9. [ ] 节点 NotReady 会先隔离驱逐，再登主机查运行时、网络与磁盘
10. [ ] 能按有效期与信任链排查证书，按流程轮换而非跳过校验
