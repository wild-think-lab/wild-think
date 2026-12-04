---
title: 第 4 章 · 配置与密钥：ConfigMap 与 Secret 的正确用法
module: 入门篇
summary: 掌握配置三种挂法，分清环境变量与文件挂载的更新差异，理解密钥只是编码不是加密。
minutes: 30
---

## 一、先弄懂它是什么

把应用想成上台的演员：ConfigMap 是手里的台词本，演出中可以换；Secret 是保险柜里的钥匙，只能近身取用。台词本和钥匙都不能缝进戏服（镜像）里。ConfigMap 存非敏感配置项，Secret 存密码、令牌这类敏感凭据，二者都在 Pod 启动时被引用进容器。Secret 默认只做 Base64 编码、不是加密存储；真正的机密要配合权限收敛与外部密钥管理。

### ConfigMap 与 Secret 的分工

ConfigMap 存放非敏感键值配置，可作为环境变量或文件挂进 Pod。Secret 存放敏感凭据，数据以 Base64 编码存储，读取时再解码。配置外置后镜像保持环境无关。

### 三种挂法与适用场景

env 单个引用：把 ConfigMap 或 Secret 的某个 key 注入为指定环境变量。envFrom 整体注入：把整个对象的全部 key 注入为容器环境变量。volume 挂载：把 ConfigMap/Secret 当作目录挂进容器，每个 key 成为目录里的一个文件。少量开关用环境变量，YAML/JSON 这类结构化配置挂文件更稳。env 与 envFrom 出现同名键时，以 env 显式定义为准。

### 环境变量与文件挂载的更新差异

新手最常问改了配置为什么不生效，关键区别在环境变量只在启动时注入，挂载文件内容会被同步但进程不一定重读。环境变量启动那一刻注入，之后改 ConfigMap 不会回写运行中的进程，变更必须走重启。kubelet 会把挂载文件同步进容器，但应用进程要自己监听变化或重读；需要热更新的应用要么监听文件变化，要么接配置中心。subPath 单文件挂载的内容不会随 ConfigMap 同步。

### Secret 只是编码不是加密

Base64 是可逆编码，不是加密；拿到编码串就能解出原文。能读 etcd、能 get secret 的人都能解出明文，只靠 Secret 存最高敏密钥不够。加固靠 RBAC 按命名空间收敛权限、开 etcd 静态加密，高敏密钥放外部密钥管理系统。

### 不可变配置与引用更新时机

immutable 标记对象不可变更；设为 true 后改内容必须删掉重建，常用于防误改。改 immutable 对象时报无法更新，确认是否保留旧值，变更只能删除重建，不在原对象上硬改。配置对象更新后，已运行 Pod 的引用何时生效取决于挂法：环境变量等重启，文件挂载等 kubelet 同步加进程重读。

### 私有仓库拉取凭据

私有仓库的拉取凭据单独建一类 docker-registry Secret，在 Pod 模板的 imagePullSecrets 字段填上该 Secret 名即可引用。它与普通凭据 Secret 分类型管理，拉取失败返回 401/403 时先核对该凭据是否存在、字段是否填对。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| ConfigMap | 存放非敏感键值配置的对象，可作环境变量或文件挂进 Pod |
| Secret | 存放敏感凭据的对象，数据 Base64 编码，读取时再解码 |
| env / envFrom | 把单个 key 或整个对象全部 key 注入为容器环境变量 |
| volume 挂载 | 把对象当作目录挂进容器，每个 key 成为目录里一个文件 |
| Base64 | 可逆编码不是加密，拿到编码串就能解出原文 |
| RBAC | 基于角色访问控制，决定谁能 get、create、delete 集群对象 |
| immutable | 标记对象不可变更，设 true 后改内容必须删掉重建 |

合格配置管理与凭据打进镜像的差别在外置、挂法匹配、更新行为清楚、权限收敛：

- 合格：配置外置，开关用环境变量结构化配置挂文件，环境变量变更走重启，Secret 配 RBAC 与 etcd 加密，高敏走外部密钥系统。
- 不合格：配置密钥打进镜像，以为 Secret 是保险箱，subPath 挂文件指望热更新，环境变量改完不重启等生效，地址写 localhost。

**底线：配置与密钥不进镜像；env/envFrom/volume 按场景选；环境变量启动注入不自动更新；文件挂载同步内容但进程需重读；Secret 编码不是加密；加固靠 RBAC、etcd 加密与外部密钥；防误改用 immutable。**

## 二、动手：配 ConfigMap 的三种挂法并观察更新行为

1. 确认前提：配置对象是否已存在：

动手前先看命名空间有没有同名 ConfigMap、Secret，避免覆盖已有配置。

```bash
kubectl get configmap,secret -n default
# 预期：列出已有配置对象；空列表说明当前命名空间还没有配置
```

2. apply ConfigMap 看清两种数据形态：

少量简单值用 key-value，结构化配置用整块文件；先把对象建出来再谈怎么挂。

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: app-config
  namespace: default
data:
  LOG_LEVEL: "info"
  app.yaml: |
    server:
      port: 8080
    db:
      max_open: 20
```

```bash
kubectl apply -f app-config.yaml
# 预期：configmap/app-config created；get cm app-config -o yaml 核对 data 段两个键
```

3. 三种挂法：env 单个引用、envFrom 整体注入、volume 挂文件：

少量开关用环境变量，YAML/JSON 结构化配置挂文件更稳。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
  namespace: default
spec:
  replicas: 2
  selector:
    matchLabels:
      app: order-api
  template:
    metadata:
      labels:
        app: order-api
    spec:
      containers:
      - name: api
        image: registry.example.com/order-api:1.4.2
        ports:
        - containerPort: 8080
        env:
        - name: LOG_LEVEL
          valueFrom:
            configMapKeyRef:
              name: app-config
              key: LOG_LEVEL
        envFrom:
        - configMapRef:
            name: app-config
        volumeMounts:
        - name: cfg
          mountPath: /etc/app
      volumes:
      - name: cfg
        configMap:
          name: app-config
```

```bash
kubectl apply -f order-api-config.yaml
# 预期：deployment updated；容器内 /etc/app 目录下出现 app.yaml
kubectl exec Pod名 -- ls /etc/app
# 预期：列出 app.yaml；env 与 envFrom 同名键时以 env 显式定义为准
```

4. 改一次配置对比两种挂法生效差异：

```bash
kubectl edit configmap app-config
# 预期：把 LOG_LEVEL 改成 debug 后保存退出
kubectl exec Pod名 -- printenv LOG_LEVEL
# 预期：仍是旧值 info；环境变量启动注入，改完必须重启 Pod 才更新
kubectl exec Pod名 -- cat /etc/app/app.yaml
# 预期：稍等片刻文件内容变新版；kubelet 同步文件，进程要自己重读
kubectl rollout restart deploy/order-api
# 预期：滚动重启后环境变量拿到新值；热更新要应用支持或接配置中心
```

subPath 单文件挂载的文件不会随 ConfigMap 更新同步，排障先排除这种写法。

5. 创建 Secret 验证它只是编码，再收紧权限：

```bash
kubectl create secret generic order-secret \
  --from-literal=db-password='s3cret-pass' \
  -n default
# 预期：secret/order-secret created
kubectl get secret order-secret -o jsonpath='{.data.db-password}'
# 预期：打印一串 Base64 编码串
kubectl get secret order-secret -o jsonpath='{.data.db-password}' | base64 -d
# 预期：解码出原文 s3cret-pass，说明编码不等于加密
```

加固方向见一节：RBAC 收敛权限、etcd 静态加密、高敏密钥走外部密钥管理。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改完 ConfigMap 环境变量还是旧值 | 环境变量启动时注入，未重启 Pod | printenv 核对，rollout restart 后再看新 Pod |
| 挂载文件已是新版应用行为没变 | 进程没监听文件变化或没重读配置 | 确认应用是否支持热加载，不支持就重启或接配置中心 |
| 容器里 /etc/app 目录是空的 | volume 名称或 configMap 名写错 | 核对 volumes 与 volumeMounts 的 name，describe pod 查挂载事件 |
| subPath 挂载文件一直是旧内容 | subPath 不随 ConfigMap 更新同步 | 去掉 subPath 整目录挂载，或用重启保证拿到新版 |
| Secret 串被一眼读出原文 | Secret 只是 Base64 编码未做加密 | 核对 RBAC 权限与 etcd 加密，高敏密钥改用外部密钥系统 |
| 镜像拉取失败返回 401/403 | 私有仓库凭据缺失或写错 | 核对 imagePullSecret 与 docker-server，describe pod 看拉取事件 |
| 改 immutable 对象时报无法更新 | 对象已标记不可变更 | 确认是否保留旧值，变更只能删除重建，不在原对象硬改 |

## 四、五个坑

1. **把配置和密钥打进镜像**
   现象：换环境要重新打包，凭据泄露后还要追着所有镜像清理。
   原因：镜像层可被 history 和拉取者看到，写死密码等于公开。
   怎么避免：配置外置到 ConfigMap/Secret，镜像保持环境无关。

2. **以为 Secret 是加密保险箱**
   现象：能读 etcd、能 get secret 的人都能解出明文。
   原因：Secret 默认只是 Base64 编码。
   怎么避免：配合 RBAC 收敛、etcd 加密或外部密钥管理，最高敏密钥不裸存。

3. **用 subPath 挂单个文件又指望热更新**
   现象：改完配置容器里看到的还是旧版。
   原因：subPath 挂载文件不跟随 ConfigMap 同步。
   怎么避免：需要文件随配置更新就整目录挂载，确定不更新再考虑 subPath。

4. **环境变量改完不重启就等热更新**
   现象：配置明明改了行为照旧，反复浪费时间。
   原因：环境变量启动那一刻注入，之后改 ConfigMap 不回写运行中进程。
   怎么避免：环境变量方式变更必须走重启。

5. **连接地址写 localhost 或硬编码本机**
   现象：本地跑得好、上集群连不上数据库。
   原因：容器里 localhost 指容器自己，连不到别的 Pod。
   怎么避免：跨服务访问用 Service 名，不写容器本地回环。

## 五、检查清单

```text
[ ] 会创建 ConfigMap，能区分 key-value 与整块文件两种数据形态
[ ] 知道 env、envFrom、volume 三种挂法各自适用场景
[ ] 能说清环境变量注入不随配置自动更新，文件挂载同步内容但进程需自行重读
[ ] 会用 rollout restart 让环境变量拿到新值，热更新要应用支持或接配置中心
[ ] 理解 Secret 只是 Base64 编码不是加密，会解码验证原文
[ ] 知道 Secret 加固靠 RBAC 权限收敛、etcd 加密与外部密钥管理组合
[ ] 知道私有仓库凭据建 docker-registry Secret，通过 imagePullSecrets 引用
[ ] 会用 immutable 标记防误改对象，变更走删除重建
[ ] 跨服务连接用 Service 名，不在配置里写 localhost 或本机地址
[ ] 练习目录保留 ConfigMap 与 Secret 的 YAML 副本
```
