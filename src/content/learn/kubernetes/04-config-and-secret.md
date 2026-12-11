---
title: 第 4 章 · 配置与密钥：ConfigMap 与 Secret 怎么用才不踩坑（手把手）
module: 入门篇
summary: 从"配置为什么不能写进镜像"讲起，动手做环境变量、整目录挂载、单文件挂载三种用法，讲清热更新差异与 Secret 并不加密的事实。
minutes: 70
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

## 一、先弄懂：为什么配置要拿出来

同一份镜像要跑测试、预发、生产三个环境。如果配置（数据库地址、日志级别）写死在镜像里，就只能构建三个镜像 —— 这就是反模式。

k8s 给两个对象：

| 对象 | 存什么 | 编码 | 谁能读 |
| --- | --- | --- | --- |
| ConfigMap | 非敏感配置 | 明文 | 有 RBAC 权限的人都能读 |
| Secret | 密码、token、证书 | **base64 编码** | 同样受 RBAC 控制，但**base64 不是加密** |

**必须记住的两条**：

1. `kubectl get secret -o yaml` 里看到的是 base64，`base64 -d` 一下就出明文。Secret 的安全性来自 **RBAC + etcd 静态加密 + 不落盘到镜像**，不是来自编码。
2. Secret 默认**不做 etcd 加密**，除非集群显式配了 `EncryptionConfiguration`。

## 二、动手 A：ConfigMap 的三种用法

### 第 1 步：创建

```bash
kubectl create configmap app-config \
  --from-literal=LOG_LEVEL=info \
  --from-literal=APP_MODE=prod
kubectl create configmap nginx-conf --from-file=./default.conf
kubectl get cm app-config -o yaml
# 预期：data 下两个键值
```

### 第 2 步：用法一 —— 单个环境变量

```yaml
env:
  - name: LOG_LEVEL
    valueFrom:
      configMapKeyRef:
        name: app-config
        key: LOG_LEVEL
```

### 第 3 步：用法二 —— 整批注入（envFrom）

```yaml
envFrom:
  - configMapRef:
      name: app-config
```

```bash
kubectl exec deploy/web -- printenv | grep -E 'LOG_LEVEL|APP_MODE'
# 预期：两行都在
```

**坑**：`envFrom` 会把所有键都变成环境变量，键名不合法（带点、带横线）会被跳过，且不报错。

### 第 4 步：用法三 —— 挂成文件（推荐给配置文件）

```yaml
volumes:
  - name: conf
    configMap:
      name: nginx-conf
containers:
  - name: web
    image: nginx:1.27-alpine
    volumeMounts:
      - name: conf
        mountPath: /etc/nginx/conf.d/default.conf
        subPath: default.conf
```

```bash
kubectl exec deploy/web -- cat /etc/nginx/conf.d/default.conf | head -3
# 预期：你放进去的配置内容
```

`subPath` 用于**单文件挂载**；不加 `subPath` 会把整个目录覆盖掉（这是新手最容易搞挂 nginx 的地方）。

## 三、动手 B：更新行为差异（关键认知）

| 注入方式 | 更新 ConfigMap 后 Pod 会变吗 | 需要重启吗 |
| --- | --- | --- |
| 环境变量（env / envFrom） | **不会** | 必须重启 Pod |
| 目录挂载（不带 subPath） | 会，kubelet 定期同步（约 1 分钟） | 应用需自己重读或 reload |
| 单文件 subPath 挂载 | **不会** | 必须重建 Pod |

```bash
# 验证环境变量不热更
kubectl create configmap app-config --from-literal=LOG_LEVEL=debug --dry-run=client -o yaml | kubectl apply -f -
kubectl exec deploy/web -- printenv LOG_LEVEL
# 预期：仍是 info
kubectl rollout restart deploy/web
kubectl exec deploy/web -- printenv LOG_LEVEL
# 预期：debug
```

**这是"改了配置没生效"的头号原因**，记住这张表能省很多时间。

## 四、动手 C：Secret 的正确姿势

### 第 1 步：创建

```bash
kubectl create secret generic db-secret \
  --from-literal=password='S3cure!Pass' \
  --from-literal=username=app
kubectl get secret db-secret -o jsonpath='{.data.password}' | base64 -d; echo
# 预期：S3cure!Pass —— 证明只是编码
```

### 第 2 步：挂成文件（比环境变量安全）

```yaml
volumes:
  - name: sec
    secret:
      secretName: db-secret
containers:
  - name: app
    volumeMounts:
      - name: sec
        mountPath: /run/secrets/db
        readOnly: true
```

```bash
kubectl exec deploy/app -- ls -l /run/secrets/db
# 预期：username password 两个文件
```

**为什么文件比环境变量好**：环境变量会出现在 `ps e`、崩溃转储、日志里；文件可以精确控制权限。

### 第 3 步：TLS 证书用专用类型

```bash
kubectl create secret tls site-tls --cert=tls.crt --key=tls.key
kubectl get secret site-tls -o jsonpath='{.type}'; echo
# 预期：kubernetes.io/tls
```

## 五、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 改 ConfigMap 后配置没变 | 用了 env 或 subPath | `rollout restart` |
| 挂载后目录里其他文件消失 | 没加 `subPath`，整目录被覆盖 | 加 `subPath` 或换挂载目录 |
| Pod 报 `CreateContainerConfigError` | 引用的 ConfigMap/Secret 不存在 | `describe pod` 看缺哪个 |
| Secret 中文/二进制乱码 | 未 `--from-file` 或编码错 | 用 `--from-file` 或 base64 正确编码 |
| 任意命名空间都能读 Secret | RBAC 过宽 | 收窄 Role 到具体 secret 名 |

## 六、五个坑

1. **把 Secret 提交进 Git**
   现象：密钥泄漏且难轮换。
   怎么避免：用 Sealed Secrets / External Secrets / SOPS，Git 里只放密文。

2. **以为 base64 是加密**
   现象：把密钥当安全存着。
   怎么避免：按"明文对待"，靠 RBAC 与 etcd 加密保护。

3. **配置写进镜像再改镜像 tag**
   现象：一个配置变更触发整条构建。
   怎么避免：配置一律外置。

4. **`envFrom` 后同名键冲突**
   现象：值不是预期的那个。
   怎么避免：显式 `env` 覆盖，或分开命名。

5. **Secret 更新后 Pod 不重启**
   现象：旧密码还在用。
   怎么避免：文件挂载 + 应用重读，或 `rollout restart`。

## 七、本章要点与练习

**要点**

- ConfigMap 存明文配置，Secret 存敏感信息但只是 base64。
- 三种注入：单键 env、批量 envFrom、文件挂载（单文件用 subPath）。
- 热更新差异：目录挂载会同步，env 与 subPath 必须重启。
- Secret 优先文件挂载，权限可控。
- 密钥不进 Git，靠外部密钥管理。

**练习**

1. 用三种方式各注入一次配置，验证 `printenv` 与 `cat` 的结果。
2. 改 ConfigMap 后观察三种方式的行为差异，写下结论。
3. 造一个 `CreateContainerConfigError`，用 `describe` 定位缺失的键。
4. 把 Secret base64 解出来，确认"编码≠加密"，并写出你所在环境的 RBAC 收敛方案。
