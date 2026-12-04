---
title: 第 6 章 · 排障五步法：从 Pod 起不来到底层网络
module: 入门篇
summary: 按状态、事件、日志、进容器、查下层五步定位 Pod 故障，读懂 Events 与高频报错。
minutes: 35
---

## 一、先弄懂它是什么

Pod 起不来像客人到了门口却没进屋：先看客人停在哪一步（状态），再看门房登记本上写了什么（Events 事件），然后听屋里人说什么（日志），再自己推门进去看（exec 进容器），最后才查楼里的水电网线（节点、网络、存储）。跳步直接改配置，往往是在猜而不是定位。排障五步法是一套固定顺序——状态、事件、日志、进容器、查下层，逐层缩小故障范围；80% 的问题在前三层就能定位。本章教集群内 Pod 与常见链路的排查顺序，不覆盖应用代码级调试；代码逻辑问题仍要回到开发环境打断点。

### 五步法的递进逻辑

五步不是并列清单，而是层层下钻：先看状态确定卡在哪一大类，再读 Events 看系统记录的调度、拉镜像、挂载动作，再看容器日志区分当前与上次崩溃，再进容器验证端口解析挂载，最后才查节点、CNI、DNS 等下层。每一步都把范围缩小一圈；上一步没排除不要跳到下一步，反过来从下层网络开始猜最容易在无关方向耗时间。

### 四类状态分诊

Pending：Pod 已创建但还没被调度到任何节点上，问题在调度层。ImagePullBackOff/ErrImagePull：反复拉取镜像失败后的退避状态，含义是镜像拉不到。CrashLoopBackOff：容器启动即退出、被反复重启的退避状态。Running 但 READY 0/1：容器在跑但就绪探针一直失败，流量被摘除但容器未重启。四类状态词直接对应故障大类，先分清是没调度、拉镜像还是崩溃，再决定往下查什么。

### describe 该看哪几行

describe 输出末尾的 Events 段是信息量最大的一步，记录调度、拉镜像、挂载、重启等系统动作，按时间倒序，先看最后几条。判读要点：Insufficient cpu 指向资源不足；no nodes match node selector 或污点未容忍指向调度规则冲突；persistentvolumeclaim not found 指向 PVC 名写错或未绑定；failed to pull image unauthorized 指向缺拉取密钥；Back-off restarting failed container 指向启动即退出，下一步看日志。Events 段为空，说明问题在更上层 API 校验失败，回去核对 YAML 字段名和取值。

### 日志：当前容器与上一次崩溃

CrashLoopBackOff 的容器重启后，新进程还没输出，当前日志常常是空的；崩溃原因留在上一次进程里，必须用 --previous 取。init 容器要单独指定 -c。日志里找启动失败的第一行错误（配置读不到、连不上数据库、端口被占用），而不是最后一行堆栈；--previous 也为空，说明进程没来得及输出就被杀，回 Events 看。OOMKilled 是容器因内存超过 limits 被内核杀死，终止原因记录在 lastState 里，退出码 137。

### exec 进容器与临时容器

日志正常但业务不通时，要在容器内部确认端口、解析和挂载目录是否符合预期：ss 或读 /proc/net/tcp 看监听，cat /etc/resolv.conf 看 DNS，curl 本机健康端点，ls 卷挂载目录。distroless 类精简镜像没有 shell，exec 直接失败；改用 kubectl debug 临时容器挂进目标命名空间，或在同命名空间起一个调试 Pod，不要为了排障给业务镜像塞一堆工具。

### 跨节点不通的排查顺序

容器内一切正常但业务仍不通，问题在节点资源、CNI 网络插件或 CoreDNS 这一层。先 describe node 看 Allocatable 容量与 DiskPressure、MemoryPressure；再 get events 跨命名空间按时间找驱逐与节点异常；最后看 CoreDNS 日志，解析失败先排除 DNS 再查 CNI。节点出现 Pressure 时 Pod 会被主动驱逐；NotReady 回节点检查 kubelet 与运行时；时间不同步会连带证书校验失败，Pod 起不来。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| Events | describe 末尾事件段，记录调度、拉镜像、挂载、重启，按时间倒序 |
| Pending | Pod 已创建但还没被调度到任何节点 |
| ImagePullBackOff | 反复拉镜像失败后的退避状态，镜像拉不到 |
| CrashLoopBackOff | 容器启动即退出、被反复重启的退避状态 |
| OOMKilled | 内存超 limits 被内核杀死，原因记在 lastState |
| init 容器 | 主容器前先跑的初始化容器，全部成功才起主容器 |
| --previous | logs 参数，读容器上一次崩溃退出前留下的日志 |

合格排障与跳步乱猜的差别在顺序、证据、状态分诊与下层确认：

- 合格：先状态后 Events 再日志，CrashLoop 带 --previous，精简镜像用临时容器，下层问题查节点 CNI DNS。
- 不合格：跳过 Events 翻日志，CrashLoop 盯空当前日志，把 OOM 当程序退出，精简镜像找不到 shell 就卡住。

**底线：五步逐层下钻不跳步；状态词先分诊大类；Events 读最后几条；崩溃日志带 --previous；进容器验证端口解析挂载；下层按节点、CNI、DNS 顺序查。**

## 二、动手：按五步顺序排查一个起不来的 Pod

1. 先看状态，确认卡在哪一层：

状态词直接对应故障大类，先分清没调度、拉镜像还是崩溃，再决定往下查什么。

```bash
kubectl get pods -o wide
# 预期：列出 Pod 状态、所在节点与 Pod IP，先盯住 STATUS 列
```

列表里找不到目标 Pod，先核对命名空间，多数找不到是看错了命名空间。

2. describe 读 Events 段：

调度冲突、镜像拉取、卷绑定这类问题不进容器日志，全部留在 Events 段。

```bash
kubectl describe pod pod名
# 预期：末尾 Events 段列着最近调度、拉镜像、挂载与重启记录，重点读最后几条
```

Events 为空说明问题在更上层 API 校验失败，回去核对 YAML 字段名和取值。

3. 看日志，区分当前与上一次崩溃：

CrashLoop 容器重启后新进程还没输出，当前日志常是空的，崩溃原因留在上次进程。

```bash
kubectl logs pod名 -c 容器名 --tail=200
# 预期：当前容器最近 200 行；init 容器单独指定 -c
kubectl logs pod名 --previous
# 预期：上一次崩溃退出前日志；CrashLoop 排障必须带这个参数
```

找启动失败第一行错误，而不是最后一行堆栈；--previous 也为空，回 Events 看。

4. exec 进容器，验证网络与文件：

日志正常但业务不通时，在容器内部确认端口、解析和挂载目录。

```bash
kubectl exec -it pod名 -- sh
ss -lntp
# 预期：查看端口监听；很多镜像没有 ss，改用 netstat 或读 /proc/net/tcp
cat /etc/resolv.conf
curl -sv http://127.0.0.1:8080/healthz
# 预期：本机自测健康端点；拒绝说明进程没监听，超时说明进程卡住
```

精简镜像没有 shell 时，用临时容器挂进去或起调试 Pod。

```bash
kubectl debug -it pod名 --image=registry.example.com/netshoot --target=容器名
# 预期：拉起调试容器进入其命名空间跑网络工具；也可在同命名空间起临时调试 Pod，退出即删
```

5. 查下层：节点、网络插件与 DNS：

容器内一切正常但业务仍不通，问题在节点资源、CNI 或 CoreDNS。

```bash
kubectl describe node 节点名
# 预期：看 Allocatable 容量、Conditions 的 DiskPressure、MemoryPressure 与节点事件
kubectl get events -A --sort-by=.lastTimestamp | tail -30
# 预期：跨命名空间按时间排最近事件，找驱逐与节点异常记录
kubectl -n kube-system logs -l k8s-app=kube-dns --tail=50
# 预期：CoreDNS 日志；解析失败先排除 DNS 再查 CNI
```

节点出现 Pressure 时 Pod 会被主动驱逐；NotReady 回节点查 kubelet 与运行时；时间不同步连带证书校验失败。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Pending，Events 报 Unschedulable | 资源不足、节点选择或污点不匹配、PVC 未绑定 | describe pod 的 Events，先读最后几条调度原因 |
| ImagePullBackOff / ErrImagePull | 镜像名或 tag 不存在、缺 imagePullSecrets、仓库网络不通 | Events 拉镜像相关行，核对 tag 与 imagePullSecrets |
| CrashLoopBackOff | 启动命令报错、缺环境变量、依赖未就绪、配置读不到 | logs --previous 读上次崩溃日志 |
| Running 但 READY 0/1，容器没重启 | readiness 探针一直失败，流量被摘除但未重启 | describe 读 Readiness 探针事件，容器内 curl 健康端点 |
| 终止原因 OOMKilled，退出码 137 | 内存超 limits.memory 被内核杀掉 | top pod 看用量，核对 limits 并排查内存泄漏 |
| Events 报 persistentvolumeclaim not found | PVC 名写错，或 PVC 还没 Bound | get pvc 核对名字与状态 |
| Pod 之间互相不通 | CNI 插件异常，或 CoreDNS 解析失败 | get pods -n kube-system 看网络插件，容器内 nslookup 测试 |

## 四、五个坑

1. **跳过 Events 直接翻日志**
   现象：Pending、拉镜像失败、调度冲突根本不进容器日志，方向全错。
   原因：没读 Events 就猜配置，问题在系统动作层而非应用层。
   怎么避免：先 describe 看 Events 段最后几条，确认卡在哪一层，再决定要不要翻日志。

2. **CrashLoop 只看当前日志**
   现象：盯着空日志反复猜启动命令。
   原因：容器重启后新进程还没输出，崩溃原因留在上一次进程里。
   怎么避免：必须加 --previous 读上次日志。

3. **把 OOMKilled 当成程序自己退出**
   现象：只重启不修 limits，下次还会被杀。
   原因：退出码 137 通常是被内核 SIGKILL，根因是内存超限或泄漏。
   怎么避免：先看 lastState.terminated.reason 与内存上限，再查 RSS 是否单调上涨。

4. **镜像用 latest 又以为 tag 没问题**
   现象：拉取失败或版本错乱。
   原因：不存在的 tag 或被覆盖的 latest 都会导致 ImagePullBackOff。
   怎么避免：ImagePullBackOff 先去仓库核对真实 tag，生产用不可变版本号。

5. **精简镜像里找不到 shell 就卡住**
   现象：exec 直接失败，排障停在容器边界。
   原因：distroless 镜像没有 sh、ss、netstat。
   怎么避免：用 kubectl debug 临时容器或同命名空间调试 Pod，不给业务镜像塞工具。

## 五、检查清单

```text
[ ] 会用 get pods -o wide 读出状态、所在节点与 Pod IP
[ ] 能在 describe 输出找到 Events 段，按倒序读最后几条事件
[ ] 认识 Pending、ImagePullBackOff、CrashLoopBackOff、OOMKilled 各指向哪一层
[ ] 会用 logs --tail 与 --previous 区分当前日志和上次崩溃日志
[ ] 会用 exec 进容器检查端口监听、解析配置和挂载目录
[ ] 知道精简镜像没有 shell，会用临时容器或调试 Pod 排障
[ ] 会查节点 Pressure、CNI 与 CoreDNS 这类下层问题
[ ] 四类状态分诊清楚：调度、拉镜像、崩溃、就绪探针失败
[ ] 跨节点不通按节点、CNI、DNS 顺序排查，不先猜应用代码
[ ] 排障先记录现象和时间，再按固定五步逐层缩小范围
```
