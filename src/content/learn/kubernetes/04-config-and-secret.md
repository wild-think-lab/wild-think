---
title: 第 4 章 · 配置与密钥：ConfigMap 与 Secret 的正确用法
module: 入门篇
summary: 掌握配置三种挂法，分清环境变量与文件挂载的更新差异，理解密钥只是编码不是加密。
minutes: 30
---

## 一、先弄懂它是什么

把应用想成一名上台的演员：ConfigMap 是手里的台词本，演出中可以换；Secret 是保险柜里的钥匙，只能近身取用。台词本和钥匙都不能缝进戏服（镜像）里，否则换场次就要重做一套衣服。

一句话定义：ConfigMap 存非敏感的配置项，Secret 存密码、令牌这类敏感凭据；二者都在 Pod 启动时被引用进容器。边界：Secret 默认只做 Base64 编码、不是加密存储，它不是保险柜；真正的机密要配合权限收敛与外部密钥管理。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| ConfigMap | 存放非敏感键值配置的对象，可作为环境变量或文件挂进 Pod |
| Secret | 存放敏感凭据的对象，数据以 Base64 编码存储，读取时再解码 |
| env / envFrom | 把单个 key 或整个对象的全部 key 注入为容器环境变量 |
| volume 挂载 | 把 ConfigMap/Secret 当作目录挂进容器，每个 key 成为目录里的一个文件 |
| Base64 | 一种可逆编码，不是加密；拿到编码串就能解出原文 |
| RBAC | 基于角色的访问控制，决定谁能 get、create、delete 集群里的对象 |
| immutable | 标记对象不可变更；设为 true 后改内容必须删掉重建，常用于防误改 |

## 二、动手：配 ConfigMap 的三种挂法并观察更新行为

**Step 1｜确认前提：配置对象是否已存在**

为什么：动手前先看命名空间里有没有同名 ConfigMap、Secret，避免覆盖已有配置。

```bash
kubectl get configmap,secret -n default
# 预期：列出已有配置对象；空列表说明当前命名空间还没有配置；资源类型找不到先确认集群可连通
```

**Step 2｜apply ConfigMap，看清两种数据形态**

为什么：少量简单值用 key-value，结构化配置用整块文件；先把对象建出来，再谈怎么挂。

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
# 预期：configmap/app-config created；get cm app-config -o yaml 可核对 data 段两个键
```

**Step 3｜三种挂法：env 单个引用、envFrom 整体注入、volume 挂文件**

为什么：三种挂法适用场景不同；少量开关用环境变量，YAML/JSON 这类结构化配置挂文件更稳。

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
# 预期：deployment.apps/order-api updated；容器内 /etc/app 目录下出现 app.yaml
kubectl exec Pod名 -- ls /etc/app
# 预期：列出 app.yaml；env 与 envFrom 出现同名键时，以 env 显式定义为准
```

**Step 4｜改一次配置，对比两种挂法的生效差异**

为什么：新手最常问"改了配置为什么不生效"；关键区别在环境变量只在启动时注入，挂载文件内容会被同步但进程不一定重读。

```bash
kubectl edit configmap app-config
# 预期：把 LOG_LEVEL 改成 debug 后保存退出
kubectl exec Pod名 -- printenv LOG_LEVEL
# 预期：仍是旧值 info；环境变量在容器启动时注入，改完必须重启 Pod 才更新
kubectl exec Pod名 -- cat /etc/app/app.yaml
# 预期：稍等片刻后文件内容变为新版；kubelet 会把挂载文件同步进容器，但应用进程要自己监听变化或重读
kubectl rollout restart deploy/order-api
# 预期：滚动重启后环境变量拿到新值；需要热更新的应用要么监听文件变化，要么接配置中心
```

用 `subPath` 单文件挂载时，文件内容不会随 ConfigMap 更新同步，排障时先排除这种写法。

**Step 5｜创建 Secret 并验证它只是编码，再收紧权限**

为什么：Secret 的安全边界必须讲清；先亲眼看到 Base64 可以被解码，再谈怎么加固。

```bash
kubectl create secret generic order-secret \
  --from-literal=db-password='s3cret-pass' \
  -n default
# 预期：secret/order-secret created
kubectl get secret order-secret -o jsonpath='{.data.db-password}'
# 预期：打印一串 Base64 编码串
kubectl get secret order-secret -o jsonpath='{.data.db-password}' | base64 -d
# 预期：解码出原文 s3cret-pass；说明编码不等于加密
```

加固方向：用 RBAC 只给必要账号 `get secret` 权限并按命名空间隔离；在集群层面开启 etcd 静态加密；高敏密钥放到外部密钥管理系统，由组件同步成 Secret。需要防误改的配置可在对象里设 `immutable: true`，之后变更只能删了重建。

私有仓库的拉取凭据单独建一类 docker-registry Secret，在 Pod 模板的 `spec.template.spec.imagePullSecrets` 字段填上该 Secret 名即可引用。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改完 ConfigMap，环境变量还是旧值 | 环境变量启动时注入，未重启 Pod | `printenv` 核对；`rollout restart` 后再看新 Pod |
| 挂载文件已是新版，应用行为没变 | 进程没监听文件变化或没重读配置 | 确认应用是否支持热加载；不支持就重启或接配置中心 |
| 容器里 `/etc/app` 目录是空的 | volume 名称或 configMap 名写错 | 核对 volumes 与 volumeMounts 的 name；`describe pod` 查挂载事件 |
| `subPath` 挂载的文件一直是旧内容 | subPath 不随 ConfigMap 更新同步 | 去掉 subPath 整目录挂载，或用重启保证拿到新版 |
| Secret 串被一眼读出原文 | Secret 只是 Base64 编码，未做加密 | 核对 RBAC 权限与 etcd 加密；高敏密钥改用外部密钥系统 |
| 镜像拉取失败、返回 401/403 | 私有仓库凭据缺失或写错 | 核对 imagePullSecret 与 `--docker-server`；`describe pod` 看拉取事件 |
| 改 immutable 对象时报无法更新 | 对象已标记不可变更 | 确认是否需要保留旧值；变更只能删除重建，不要在原对象上硬改 |

## 四、五个坑

1. **把配置和密钥打进镜像**：镜像层可以被 `history` 和拉取者看到，写死在镜像里的密码等于公开。后果是换环境要重新打包，凭据泄露后还要追着所有镜像清理。配置外置到 ConfigMap/Secret，镜像保持环境无关。
2. **以为 Secret 是加密保险箱**：Secret 默认只是 Base64 编码，能读 etcd、能 `get secret` 的人都能解出明文。只靠 Secret 存最高敏密钥是不够的，必须配合 RBAC 收敛、etcd 加密或外部密钥管理。
3. **用 subPath 挂单个文件又指望热更新**：subPath 挂载的文件不会跟随 ConfigMap 同步，改完配置容器里看到的还是旧版。需要文件随配置更新就整目录挂载；确定不更新再考虑 subPath。
4. **环境变量改完不重启就等热更新**：环境变量在容器启动那一刻注入，之后改 ConfigMap 不会回写运行中的进程。误以为会自动生效，会在"配置明明改了、行为照旧"上反复浪费时间；环境变量方式的变更必须走重启。
5. **连接地址写 localhost 或硬编码本机**：容器里的 `localhost` 指容器自己，连不到别的 Pod；跨服务访问要用 Service 名（如 `mysql.default.svc.cluster.local`）。这条在"本地跑得好、上集群连不上数据库"的问题里出现频率极高。

## 五、检查清单

```text
[ ] 会创建 ConfigMap，能区分 key-value 与整块文件两种数据形态
[ ] 知道 env、envFrom、volume 三种挂法各自适用的场景
[ ] 能说清环境变量注入不会随配置自动更新，文件挂载会同步内容但进程需自行重读
[ ] 会用 rollout restart 让环境变量拿到新值，并知道热更新要应用支持或接配置中心
[ ] 理解 Secret 只是 Base64 编码不是加密，会解码验证原文
[ ] 知道 Secret 加固要靠 RBAC 权限收敛、etcd 加密与外部密钥管理组合
[ ] 知道私有仓库凭据要建 docker-registry Secret，并通过 imagePullSecrets 引用
[ ] 会用 immutable 标记防误改对象，并在练习目录保留 ConfigMap 与 Secret 的 YAML 副本
```
