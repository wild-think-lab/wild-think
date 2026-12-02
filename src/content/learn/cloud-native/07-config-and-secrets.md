---
title: 第 7 章 · 配置与密钥：别把密码写进镜像
module: 熟练篇
summary: 分清挂载与环境变量两种注入的更新差别，认清密钥只是编码，掌握轮换与配置不生效排查。
minutes: 45
---

## 一、先弄懂它是什么

把集群里的配置想成餐厅的两样东西：菜单贴在墙上（ConfigMap），客人和后厨照着做；保险柜钥匙（Secret）单独保管，只交给需要开门的人。菜谱写进菜谱（镜像）后改不动，所以口味参数、数据库地址这类东西要外置到墙上和保险柜里，换菜时不必重新印菜谱。

一句话定义：ConfigMap 存放非敏感的键值配置，Secret 存放口令、证书这类敏感信息，二者都通过挂载卷或环境变量进入容器。边界：它们都不负责权限审计与加密存储，Secret 只是把值做了 base64 编码；真正的加密密钥管理要交给外部密钥系统。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| ConfigMap | 集群里存非敏感配置的对象，按键值对或文件形式提供给 Pod |
| Secret | 存敏感信息的对象，值以 base64 编码存放，不等于加密 |
| base64 | 一种可逆编码，任何人拿到值都能解码出原文 |
| 环境变量注入 | 把配置项写成容器的环境变量，进程启动时读取一次 |
| 挂载卷注入 | 把 ConfigMap 或 Secret 挂成容器内文件，文件内容随对象更新 |
| envFrom | 一次性把整个 ConfigMap 或 Secret 的所有键值灌成环境变量 |
| subPath | 只把卷里的单个文件挂进容器，避免目录覆盖镜像内文件 |
| 外部密钥管理 | 口令存放在集群之外的密钥系统，集群只在运行时拉取 |
| 轮换 | 更换口令或证书的动作，要求应用能重新读取新值 |
| checksum 注解 | 在 Pod 模板里记录配置内容摘要，配置变化时触发滚动更新 |

## 二、动手：把配置和密钥从镜像里拆出来

**Step 1｜先看清现有 Pod 是怎么拿到配置的**

为什么：注入方式决定了改配置后多久生效，动手前先分清眼前是挂载卷还是环境变量。

```bash
kubectl get configmap -n app
# 预期：列出命名空间内的 ConfigMap 名称与键数量
kubectl get secret -n app
# 预期：列出 Secret 名称与类型；DATA 列是键数量，看不到原文
kubectl describe deployment order-api -n app | grep -A6 "Environment\|Mounts"
# 预期：看到 env、envFrom 或 volumeMounts 段，判断注入方式
```

偏差排查：describe 里既没有 env 也没有 volumeMounts，说明配置被写进了镜像或启动命令，先把这部分外置出来再谈更新。

**Step 2｜用挂载卷方式提供配置，观察更新延迟**

为什么：挂成文件后，kubelet 会把 ConfigMap 内容同步进 Pod，文件更新有延迟，且应用必须重新读文件才会用上新值。

```yaml
# config-order-api.yaml
apiVersion: v1
kind: ConfigMap
metadata: { name: order-api-config, namespace: app }
data:
  app.conf: |
    log_level: info
    timeout_seconds: 3
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: order-api, namespace: app }
spec:
  replicas: 2
  selector: { matchLabels: { app: order-api } }
  template:
    metadata: { labels: { app: order-api } }
    spec:
      containers:
      - name: order-api
        image: registry.example.com/order-api:1.0
        volumeMounts:
        - { name: cfg, mountPath: /etc/order-api, readOnly: true }
      volumes:
      - name: cfg
        configMap: { name: order-api-config }
```

```bash
kubectl apply -f config-order-api.yaml
kubectl exec -n app deploy/order-api -- cat /etc/order-api/app.conf
# 预期：容器内文件内容与 ConfigMap 的 app.conf 一致
```

偏差排查：目录挂载会用卷内容覆盖镜像里 `/etc/order-api` 下原有文件；只想替换单个文件时，在 volumeMounts 里加 `subPath: app.conf`。更新 ConfigMap 后文件通常在数秒内同步，但进程若启动时读一次就缓存，必须 reload 或重启才生效。

**Step 3｜对比环境变量注入的更新行为**

为什么：环境变量在容器启动时定型，改 ConfigMap 不会改变已运行容器的环境变量，这是两种注入最容易被忽略的差别。

```yaml
# env-order-api.yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: order-api, namespace: app }
spec:
  template:
    spec:
      containers:
      - name: order-api
        image: registry.example.com/order-api:1.0
        envFrom:
        - configMapRef: { name: order-api-config }
```

```bash
kubectl apply -f env-order-api.yaml
kubectl exec -n app deploy/order-api -- printenv LOG_LEVEL
# 预期：打印启动时读取的环境变量值；改完 ConfigMap 后这个值不会自动变
```

偏差排查：已运行 Pod 的环境变量不随 ConfigMap 更新，必须滚动重启才会刷新；若 Deployment 里同时写了 `env` 与 `envFrom`，显式 `env` 会覆盖同名的 envFrom 项，排查时先核对这个优先级。

**Step 4｜创建 Secret、解码核对，并接外部密钥**

为什么：Secret 的值是 base64 编码，任何人能读到 Secret 就能解码，敏感口令不应长期留在集群对象或 Git 里；外部密钥系统负责真实值保管与轮换。

```bash
kubectl create secret generic db-password -n app --from-literal=password='change-me-2026'
# 预期：创建成功；describe 里 password 显示为 base64 串
kubectl get secret db-password -n app -o jsonpath='{.data.password}' | base64 -d
# 预期：打印出原文 change-me-2026，证明编码可逆、不是加密
```

```yaml
# external-db-password.yaml
# external-secrets.io 是 External Secrets Operator 的 API 组，不是网址
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata: { name: db-password, namespace: app }
spec:
  refreshInterval: 1h
  secretStoreRef: { name: vault-backend, kind: SecretStore }
  target: { name: db-password, creationPolicy: Owner }
  data:
  - secretKey: password
    remoteRef: { key: secret/app/db, property: password }
```

偏差排查：外部密钥拉取失败时，先看 SecretStore 连接与授权；轮换后按 `refreshInterval` 重新拉取，应用侧要支持重读口令，否则新值不会被使用。

**Step 5｜故意改一次配置，走一遍"没生效"的排查顺序**

为什么：配置不生效往往不是配置本身错，而是注入方式、覆盖优先级或应用缓存问题，按顺序排除最快。

```bash
kubectl edit configmap order-api-config -n app
# 预期：保存后对象内容已更新
kubectl rollout restart deployment/order-api -n app
# 预期：触发滚动；新 Pod 启动后再进容器核对文件与环境变量
```

偏差排查：改完仍读旧值，依次核对：Pod 模板是否因配置变化触发滚动、挂载是否被目录覆盖、env 是否覆盖 envFrom、应用是否缓存了启动配置、外部密钥是否已刷新。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改了 ConfigMap，容器内文件还是旧内容 | 应用启动时读一次并缓存，未 reload 也未重启 | 进容器看文件是否已更新；再确认进程是否重新读取配置 |
| 环境变量改了，已运行 Pod 里仍是旧值 | 环境变量在容器启动时定型，不会随 ConfigMap 刷新 | `kubectl rollout restart` 后核对新 Pod 的 printenv |
| 挂载目录下镜像原有文件不见了 | 目录挂载覆盖了镜像内同名目录 | 检查 volumeMounts 是否需要改用 subPath 单文件挂载 |
| Secret 里的口令被当成安全存储 | Secret 仅 base64 编码，可读即可解码 | 核对该口令是否已接入外部密钥系统；检查版本库历史是否有明文 |
| envFrom 的配置项没生效 | 同名 env 显式覆盖了 envFrom 项 | describe Deployment 的 Environment 段，对比 env 与 envFrom 键名 |
| 外部密钥刷新后应用仍用旧口令 | 应用未重读，或 refreshInterval 未到 | 看 ExternalSecret 事件；核对应用是否支持凭据热重载 |
| Pod 启动读不到配置文件 | 键名与挂载路径不一致，或 ConfigMap 未创建 | exec 进容器看挂载点文件；`get configmap` 核对键名 |

## 四、五个坑

1. **以为 Secret 是加密存储**：Secret 的值只是 base64 编码，编码完全可逆，能读取 Secret 的人解码就拿到原文。错了会怎样：把生产口令裸 base64 提交进版本库，历史里就留了一份可还原的口令，泄露面比明文小不了多少。敏感值要放外部密钥系统，版本库里只保留加密后的 Sealed Secret。
2. **以为改完 ConfigMap Pod 就立刻用上新配置**：挂载文件有同步延迟，环境变量更是启动时定型，应用还可能启动时缓存。错了会怎样：发版后观察到旧配置仍在跑，误判为发布失败反复重启。先分清注入方式，文件型走 reload 或重启，环境变量型必须滚动刷新。
3. **用目录挂载把镜像内文件盖掉**：卷挂到某个目录时，该目录下镜像自带文件会被卷内容整体覆盖。错了会怎样：镜像里预置的默认配置、证书或静态文件凭空消失，进程启动报错。只替换单个文件时用 subPath，整目录提供配置时确认目录内文件清单。
4. **把 Secret YAML 提交进版本库**：base64 不是脱敏，仓库里的编码串随时可被还原。错了会怎样：即使后续删掉文件，历史仍保留旧口令，轮换前整个记录都要按泄露处理。密钥用外部密钥或 Sealed Secret 进仓库，部署仓库不存真实值。
5. **忽视 env 与 envFrom 的覆盖优先级**：显式 `env` 项同名时压过 envFrom 灌入的值。错了会怎样：以为改 ConfigMap 就能调参，实际生效的是 Deployment 里写死的旧值，排查方向全错。核对 Environment 段时逐键对比来源，变更记录里写清每个配置项由谁提供。

## 五、检查清单

```text
[ ] 能分清挂载卷注入与环境变量注入在更新行为上的差别
[ ] 会创建 ConfigMap 并挂成文件，知道目录覆盖与 subPath 的边界
[ ] 会用 envFrom 灌入配置，知道显式 env 会覆盖同名项
[ ] 能说清 Secret 只是 base64 编码、可逆解码，不等于加密
[ ] 会用 base64 -d 解码核对 Secret 值，知道不能把裸 Secret 提交版本库
[ ] 了解外部密钥系统与轮换流程，知道应用要支持重读新凭据
[ ] 改配置后能按五个原因逐项排查未生效问题
[ ] 练习目录里保留一份挂载型与一份 env 型的 Deployment 副本，敢改配置复现差异
```
