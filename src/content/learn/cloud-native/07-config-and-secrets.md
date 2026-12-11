---
title: 第 7 章 · 配置与密钥：别把密码写进镜像
module: 熟练篇
summary: 分清挂载与环境变量两种注入的更新差别，认清密钥只是编码，掌握轮换与配置不生效排查。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「cloud-native」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

把配置想成租房合同里可替换的条款：应用主体是房子，环境相关的地址、开关、密钥是条款，换城市只换条款，不重新盖房子。镜像里写死数据库地址或密码，等于把条款砌进墙里，换环境只能重新构建镜像，密钥还会随镜像层永久留下。本章讲配置从镜像里拆出来的三种来源、ConfigMap 挂载后的同步与重读、Secret 的真实保护强度、外部密钥方案、不可变配置与滚动更新触发，以及镜像历史层里残留密钥的清理。配置与密钥分开看待：配置可以明文进版本库，密钥必须走独立渠道，两者都不能进镜像构建上下文。

### 配置三来源取舍

配置进入运行环境主要有三条路。环境变量适合少量、启动即读的开关与地址，容器里通过 env 注入，改起来直接但变更要重启进程。配置文件适合多段、结构化参数，以挂载文件方式进容器，应用按文件读取。外部配置中心适合多服务共享、动态推送、需要审计与回滚的配置，应用运行时拉取或监听变更。取舍看变更频率与规模：简单单机用 env 或挂载文件，多服务动态配置才上配置中心；别把一大段结构化配置硬塞成环境变量，也别为单服务引入整套配置中心。

### ConfigMap 挂载与同步

ConfigMap 存非密配置，可以用环境变量引用，也可以挂载成文件。挂载进容器的目录里，每个键是一个文件；ConfigMap 更新后，kubelet 会在一段时间内把新值同步进挂载文件，subPath 单文件挂载与普通目录挂载的同步行为不同，subPath 更新不会自动刷新。很多应用只在启动时读一次配置，文件变了进程并不重读，需要发信号或重启生效；是否动态生效取决于应用自身的配置加载机制。挂载路径写错、键名与应用期望的文件名对不上，表现为读不到配置或读到空文件。

### Secret 只是 Base64

Secret 和 ConfigMap 结构相近，值以 Base64 编码存放，但编码不是加密：拿到 Secret 内容的人解码即可得到明文。集群内有权限读 Secret 的账号能看到值，etcd 里默认仍是可解码存储，Secret 不提供机密性保护。密钥、口令、证书不要用明文写进镜像、源码或普通 ConfigMap；Secret 只能降低误扩散，不能替代加密存储与访问控制。传输链路、etcd 静态加密、RBAC 最小权限要另外配置，才谈得上保护密钥。

### 外部密钥管理

把 Secret 真正托管到外部系统是生产做法。Vault 等密钥管理系统签发短期凭据，应用按周期换取，不用落长期静态密钥。Sealed Secrets 把加密后的密文存进集群，只有控制器私钥能解开，便于把密文随 Git 流转。外部 secret 驱动把外部密钥源同步成集群 Secret，密钥本体留在外部，集群只放引用与同步结果。选型看团队是否已有密钥平台：短期高价值凭据用 Vault，需要 GitOps 流转用 Sealed Secrets，外部已有凭据库用外部驱动。无论哪种，都要管住谁能读生成的 Secret。

### immutable 与滚动更新触发

ConfigMap 或 Secret 可以标记 `immutable: true`，之后内容不可修改，只能整体新建替换，适合不希望被误改的基线配置。普通配置更新后，挂载文件会同步，但已经运行的 Pod 不一定重读；要让变更稳定生效，通常触发滚动更新重新创建 Pod。镜像标签固定时，仅改配置不会自动拉新镜像；配置变更与镜像发布要分开验证。改完 Secret 后若仍用旧值，先确认 Pod 是否重建、应用是否重读，而不是误以为挂载没生效。

### 镜像历史层残留密钥

密钥写进 Dockerfile、构建上下文或历史提交时，密钥会进入镜像分层：即使后续层删掉文件，旧层里仍能取出。重新构建并不能擦掉历史层，仓库里拉到的旧镜像 tag 仍带着残留。清理要从源头断：把密钥移到运行时注入，从构建上下文与源码历史里移除，轮换已泄露的密钥，旧镜像 tag 从仓库删除或标记不可用。只改最新 Dockerfile 而不轮换密码，泄露面依然存在。

## 二、动手：把配置和密钥从镜像里拆出来

1. 区分参数，分别用环境变量与挂载文件注入：

启动即读的开关走 env，结构化参数走文件；两类都不放进镜像。

```yaml
apiVersion: v1
kind: ConfigMap
metadata: { name: app-config, namespace: default }
data:
  app.properties: |
    server.port=8080
    cache.ttl=300
```

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: app, namespace: default }
spec:
  replicas: 1
  selector: { matchLabels: { app: app } }
  template:
    metadata: { labels: { app: app } }
    spec:
      containers:
      - name: app
        image: registry.example.com/app:v1
        env: [{ name: APP_ENV, value: prod }]
        volumeMounts: [{ name: cfg, mountPath: /etc/app }]
      volumes:
      - name: cfg
        configMap: { name: app-config }
```

```bash
kubectl get configmap app-config -o yaml
kubectl exec deploy/app -- cat /etc/app/app.properties
# 预期：容器内读到配置文件；env 在 exec 环境中可见
```

挂载目录下键名即文件名；应用只在启动读一次时，改 ConfigMap 后要重启 Pod 才生效。

2. 用 Secret 存凭据，核对它只是编码而非加密：

口令与证书进 Secret，不在镜像或源码里写明文。

```bash
kubectl create secret generic db-pass \
  --from-literal=password='Strong-2026' -n default
kubectl get secret db-pass -o jsonpath='{.data.password}' | base64 -d
# 预期：解码即得明文；这说明 Secret 不是加密存储
```

```yaml
      env: [{ name: DB_PASSWORD, valueFrom: { secretKeyRef: { name: db-pass, key: password } } }]
```

读 Secret 的权限靠 RBAC 收紧；etcd 静态加密与链路加密另行开启，不能把 Secret 当成保险箱。

3. 接入外部密钥方案，让长期密码不下发到集群：

已有密钥库用外部驱动同步，需要 GitOps 流转用 Sealed Secrets，高价值短期凭据用 Vault 换取。

```bash
# 外部 secret 驱动把远端密钥源同步为本地 Secret，集群只保留引用
kubectl get secret -n default
# 预期：本地 Secret 由控制器生成；轮换在远端执行，集群跟随同步
```

方案落地前先确认控制器权限：谁能读生成的 Secret、凭据多久轮换一次、短期令牌如何回收，再谈接入业务。

4. 标记不可变配置，并用滚动更新让变更生效：

基线配置加 immutable 防误改；配置变更需要稳定生效时触发重建。

```yaml
data: { app.properties: "server.port=8080\ncache.ttl=300\n" }
immutable: true
```

```bash
kubectl rollout restart deploy/app
kubectl rollout status deploy/app
# 预期：Pod 重建后新配置生效；改 ConfigMap 但不重启，进程可能仍读旧值
```

事后排查镜像历史层：检查 Dockerfile 与构建上下文是否含密钥，git 历史与旧镜像 tag 是否残留；泄露过的口令必须轮换，只删最新文件不够。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 容器读不到配置文件 | 挂载路径或键名与应用期望不符 | 进容器查 /etc/app 目录键名，核对 volumeMounts 路径 |
| 改了 ConfigMap 进程仍用旧值 | 应用只启动读一次，未重读或未重启 | 看应用加载时机，rollout restart 后再验证 |
| subPath 挂载更新不刷新 | subPath 不跟随 ConfigMap 同步 | 改回目录挂载，或重建 Pod 生效 |
| Secret 值被普通账号读到 | RBAC 过宽，Secret 本身不加密 | 查角色绑定，收紧读权限，确认 etcd 加密 |
| 配置更新后未生效 | 未触发滚动重建，或镜像 tag 固定 | rollout status 看 Pod 是否重建，核对挂载来源 |
| 旧镜像仍能解出密码 | 密钥进过历史层，旧 tag 未清 | 查构建上下文与 git 历史，轮换口令并删旧 tag |
| 外部凭据未同步到集群 | 外部 secret 控制器异常或引用错 | 查控制器日志与远端引用，核对生成的 Secret |

## 四、五个坑

1. **把密码写进镜像或源码**
   现象：镜像构建后密码随层保留，仓库旧 tag 仍能取出。
   原因：密钥在构建阶段进入 Dockerfile、上下文或提交历史。
   怎么避免：密钥运行时注入，构建上下文不放凭据，泄露即轮换并清理旧层与旧 tag。

2. **以为 Secret 是加密保险箱**
   现象：拿到 Secret 的账号解码后直接看到明文口令。
   原因：Secret 只做 Base64 编码，集群内可读者即可解码。
   怎么避免：按明文凭据对待，配合 RBAC 最小权限、etcd 静态加密与外部密钥系统。

3. **把大段结构化配置塞成环境变量**
   现象：变量臃肿难维护，分段配置拼字符串易错。
   原因：选错注入方式，文件类参数被拆成大量 env。
   怎么避免：少量开关用 env，结构化参数挂载文件，共享动态配置上配置中心。

4. **改完配置不重启就当已生效**
   现象：挂载文件已变，但运行进程仍按旧配置跑。
   原因：应用启动时读一次，不监听配置文件变更。
   怎么避免：确认应用是否支持热加载，不支持就滚动重建 Pod，并以运行态验证为准。

5. **只删最新文件以为清掉了残留**
   现象：历史镜像层与旧提交里仍能找回密钥。
   原因：镜像分层不可变，旧层不会因新层删除而消失。
   怎么避免：从源码与历史移除，轮换已泄露密钥，清理旧镜像 tag，必要时重建仓库历史。

## 五、检查清单

1. [ ] 能说清 env、挂载文件、外部配置中心三种来源的取舍
2. [ ] 会写 ConfigMap 并以环境变量或文件两种方式挂载进容器
3. [ ] 知道挂载目录键名即文件名，分清目录挂载与 subPath 的同步差异
4. [ ] 理解 Secret 只是 Base64 编码，不把它当加密保险箱
5. [ ] 会用 RBAC 收紧 Secret 读取权限，确认 etcd 静态加密状态
6. [ ] 认识 Vault、Sealed Secrets、外部 secret 驱动的定位与适用场景
7. [ ] 会用 immutable 锁定基线配置，理解其只能整体替换
8. [ ] 配置变更后会用 rollout restart 触发重建并验证生效
9. [ ] 能排查镜像历史层残留密钥，知道泄露口令必须轮换
10. [ ] 能区分配置与密钥的存放渠道，两者都不进镜像构建上下文
