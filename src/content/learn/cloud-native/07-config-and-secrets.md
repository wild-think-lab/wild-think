---
title: 配置与密钥：别把密码写进镜像（手把手）
module: 熟练篇
summary: 从"有人在 Git 里搜到了数据库密码，还是 base64 存的那种"讲起，先讲清 ConfigMap/Secret 两种注入方式的更新差异、Secret 只是编码不是加密，再动手做热更新验证、密钥轮换、以及"改了配置为什么没生效"的排查。
minutes: 140
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：只需集群 + kubectl（k3s 或 kind）。

| 系统 | 需要 |
| --- | --- |
| Rocky / Alma / CentOS 7 / Ubuntu / Debian | k3s 或 kind 集群；`base64`、`openssl` 系统自带 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | 见第 1 章 |
| nginx 等能读配置的镜像 | 下面用 nginx |

```bash
kubectl get nodes
command -v base64 openssl
mkdir -p ~/cn-lab/cfg && cd ~/cn-lab/cfg
# 预期：节点 Ready；base64/openssl 存在
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：三种注入与一个真相

### 注入方式对比

| 方式 | 更新是否自动生效 | 适合 |
| --- | --- | --- |
| env + `configMapKeyRef` | **不会**（要重启 Pod） | 启动参数 |
| volume 挂载 ConfigMap | **会**（几十秒内） | 配置文件 |
| envFrom | 不会 | 批量注入小配置 |

**关键差异**：环境变量在进程启动时就被读进内存，之后改 ConfigMap 不会改变已运行进程。

### Secret 的真相

```text
Secret 的 data 字段只是 base64 编码，不是加密
→ 有 RBAC 权限的人 decode 一下就能看到
→ etcd 里是否加密取决于 EncryptionConfiguration
```

| 做法 | 安全级别 |
| --- | --- |
| 写进镜像 ENV | 极差（镜像泄露即泄露） |
| 写进 Git 明文 | 差 |
| Secret（默认） | 中（base64 + RBAC） |
| etcd 加密 + 严格 RBAC | 较好 |
| 外部 KMS/Vault + CSI | 好 |

### 配置不生效的四个原因

| 原因 | 现象 |
| --- | --- |
| 用了 env 注入 | 改了没反应 |
| 挂载路径写错 | 容器里文件是旧的/不存在 |
| subPath 挂载 | 永不更新 |
| 应用不 reload | 文件新了但进程没重读 |

## 二、动手 A：ConfigMap 两种注入的差别

### 第 1 步：造配置并注入

```bash
cat > app.conf <<'CONF'
server_name = demo
log_level = info
CONF
kubectl create configmap app-conf --from-file=app.conf
kubectl get cm app-conf -o yaml | head -12
# 预期：data 里有 app.conf 的内容
```

```bash
cat > pod-volume.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: cfg-vol}
spec:
  containers:
    - name: c
      image: nginx:1.27-alpine
      volumeMounts:
        - {name: conf, mountPath: /etc/app}
  volumes:
    - name: conf
      configMap: {name: app-conf}
YAML
cat > pod-env.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: cfg-env}
spec:
  containers:
    - name: c
      image: nginx:1.27-alpine
      env:
        - name: LOG_LEVEL
          valueFrom: {configMapKeyRef: {name: app-env, key: log_level}}
YAML
kubectl create configmap app-env --from-literal=log_level=info
kubectl apply -f pod-volume.yaml -f pod-env.yaml
kubectl wait --for=condition=Ready pod/cfg-vol pod/cfg-env --timeout=120s
kubectl exec cfg-vol -- cat /etc/app/app.conf
kubectl exec cfg-env -- printenv LOG_LEVEL
# 预期：volume 里能看到文件；env 里是 info
```

### 第 2 步：改配置，看谁变

```bash
kubectl create configmap app-conf --from-file=app.conf --dry-run=client -o yaml \
  | sed 's/log_level = info/log_level = debug/' > /dev/null  # 仅示意
printf 'server_name = demo\nlog_level = debug\n' > app.conf
kubectl create configmap app-conf --from-file=app.conf --dry-run=client -o yaml | kubectl apply -f -
kubectl create configmap app-env --from-literal=log_level=debug --dry-run=client -o yaml | kubectl apply -f -
sleep 30
echo "--- volume 挂载 ---"
kubectl exec cfg-vol -- cat /etc/app/app.conf
echo "--- 环境变量 ---"
kubectl exec cfg-env -- printenv LOG_LEVEL
# 预期：volume 里已变成 debug；env 里仍是 info（必须重启）
```

| 观察 | 结论 |
| --- | --- |
| volume 内容更新 | kubelet 会同步挂载内容 |
| env 不变 | 进程启动时已固化 |
| 解决 env 的方案 | `rollout restart` 或 checksum 注解触发滚动 |

### 第 3 步：用 checksum 注解触发滚动（生产常用）

```bash
cat > deploy-cfg.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-cfg
spec:
  replicas: 2
  selector: {matchLabels: {app: web-cfg}}
  template:
    metadata:
      labels: {app: web-cfg}
      annotations:
        checksum/config: "PLACEHOLDER"    # CI 里替换成 configmap 的 sha256
    spec:
      containers:
        - name: c
          image: nginx:1.27-alpine
          envFrom: [{configMapRef: {name: app-env}}]
YAML
SUM=$(kubectl get cm app-env -o jsonpath='{.data}' | sha256sum | cut -d' ' -f1)
sed "s/PLACEHOLDER/$SUM/" deploy-cfg.yaml | kubectl apply -f -
kubectl rollout status deploy/web-cfg --timeout=120s
kubectl exec deploy/web-cfg -- printenv LOG_LEVEL
# 预期：debug（注解变了 → 触发滚动 → 新 Pod 读到新值）
```

## 三、动手 B：Secret、轮换与"其实没加密"

### 第 1 步：创建并验证 base64 不是加密

```bash
kubectl create secret generic db --from-literal=password='Lab-Pass-2026!'
kubectl get secret db -o jsonpath='{.data.password}' | base64 -d; echo
# 预期：直接打印出明文 —— 证明 base64 只是编码
```

```bash
kubectl auth can-i get secrets --as=system:serviceaccount:default:default
# 预期：视 RBAC 而定；若为 yes，说明默认 SA 能读所有 secret（要收权）
```

### 第 2 步：以文件方式挂载，避免出现在 env/日志里

```bash
cat > pod-secret.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: with-secret}
spec:
  containers:
    - name: c
      image: nginx:1.27-alpine
      volumeMounts:
        - {name: s, mountPath: /etc/secret, readOnly: true}
  volumes:
    - name: s
      secret:
        secretName: db
        defaultMode: 0400
YAML
kubectl apply -f pod-secret.yaml
kubectl wait --for=condition=Ready pod/with-secret --timeout=120s
kubectl exec with-secret -- ls -l /etc/secret
kubectl exec with-secret -- cat /etc/secret/password; echo
# 预期：权限 400，内容可读（容器内进程可读，但不会进 env/日志）
```

### 第 3 步：轮换（改密码不重建镜像）

```bash
kubectl create secret generic db --from-literal=password='New-Pass-2027!' --dry-run=client -o yaml | kubectl apply -f -
sleep 25
kubectl exec with-secret -- cat /etc/secret/password; echo
# 预期：变成新密码（挂载会同步更新，但应用要自己重读）
```

| 轮换步骤 | 说明 |
| --- | --- |
| 1 生成新密钥 | 新旧并存期 |
| 2 更新 Secret | 挂载自动同步 |
| 3 应用重载 | 发信号或滚动重启 |
| 4 验证 | 用新密钥连一次 |
| 5 废弃旧密钥 | 确认无调用后删除 |

## 四、动手 C：配置不生效的六步排查

### 第 1 步：排查脚本

```bash
cat > diag-cfg.sh <<'SH'
#!/usr/bin/env bash
POD="${1:-cfg-vol}"
echo "== 1. Pod 里的实际文件 =="
kubectl exec "$POD" -- sh -c 'ls -l /etc/app 2>/dev/null || ls -l /etc/secret 2>/dev/null'
echo "== 2. 挂载点来源 =="
kubectl get pod "$POD" -o jsonpath='{range .spec.volumes[*]}{.name}{" -> "}{.configMap.name}{.secret.secretName}{"\n"}{end}'
echo "== 3. ConfigMap/Secret 的当前内容 =="
kubectl get cm,secret
echo "== 4. 是否用了 subPath（永不更新） =="
kubectl get pod "$POD" -o jsonpath='{range .spec.containers[*].volumeMounts[*]}{.name}{" subPath="}{.subPath}{"\n"}{end}'
echo "== 5. 环境变量来源 =="
kubectl exec "$POD" -- printenv | grep -Ei 'log|pass|db' || echo "无相关 env"
echo "== 6. 应用是否 reload =="
kubectl logs "$POD" --tail=5
SH
chmod +x diag-cfg.sh && ./diag-cfg.sh cfg-vol
# 预期：六段输出，能判断"文件对不对/来源对不对/是否 subPath/进程读没读"
```

### 第 2 步：subPath 的坑（必踩）

```bash
cat > pod-subpath.yaml <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: cfg-sub}
spec:
  containers:
    - name: c
      image: nginx:1.27-alpine
      volumeMounts:
        - {name: conf, mountPath: /etc/app/app.conf, subPath: app.conf}
  volumes:
    - name: conf
      configMap: {name: app-conf}
YAML
kubectl apply -f pod-subpath.yaml
kubectl wait --for=condition=Ready pod/cfg-sub --timeout=120s
printf 'server_name = demo\nlog_level = warn\n' > app.conf
kubectl create configmap app-conf --from-file=app.conf --dry-run=client -o yaml | kubectl apply -f -
sleep 30
kubectl exec cfg-sub -- cat /etc/app/app.conf
# 预期：仍是旧内容（subPath 挂载不随 ConfigMap 更新）
```

| 挂载方式 | 会更新 | 备注 |
| --- | --- | --- |
| 目录挂载（mountPath 是目录） | 会 | 推荐 |
| subPath 单文件 | 不会 | 需重启 |
| env / envFrom | 不会 | 需重启 |

### 第 3 步：生产配置清单

| 项 | 要求 |
| --- | --- |
| 密钥 | 不进 Git、不进镜像 |
| 权限 | Secret 只给需要的 SA |
| 挂载 | 目录挂载为主，慎用 subPath |
| 变更 | checksum 注解触发滚动 |
| 轮换 | 有流程、有旧密钥回收 |
| 审计 | 谁读过 Secret 有记录 |

```bash
echo "原则：配置与镜像分离；密钥与配置再分离；能用外部 KMS 就不要裸 Secret。"
# 预期：打印原则
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改 CM 后应用没变 | env 注入或 subPath | `diag-cfg.sh` 第 4 步 |
| 容器里文件不存在 | 挂载路径覆盖了目录 | `ls -l` 挂载点 |
| Secret 读不到 | 名字/命名空间错 | `get secret -n` |
| 权限拒绝 | defaultMode/readOnly | `ls -l` |
| 明文泄露 | Secret 未加密 + RBAC 过宽 | `auth can-i` |

## 六、五个坑

1. **Secret 当加密用**
   现象：`base64 -d` 就出明文。
   怎么避免：etcd 加密 + 外部 KMS。

2. **`envFrom` 注入大量配置**
   现象：改一个键要重启整个服务。
   怎么避免：启动参数用 env，运行配置用文件。

3. **用 subPath 挂单个文件**
   现象：永远不更新。
   怎么避免：挂目录。

4. **把 Secret 打进镜像**
   现象：镜像一泄露全泄露。
   怎么避免：运行时挂载。

5. **忘记 `defaultMode`**
   现象：密钥文件 644，任何进程可读。
   怎么避免：`0400`。

## 七、本章要点与练习

**要点**

- env 注入不热更新，文件挂载热更新，subPath 两者都不占；
- Secret 只是 base64 编码，安全靠 RBAC + etcd 加密 + 外部 KMS；
- 变更配置要能触发滚动（checksum 注解）；
- 密钥轮换是有步骤的流程，不是"改一下"；
- 排查配置问题先看"文件对不对、来源对不对、进程读没读"。

**练习**

1. 把 `pod-volume.yaml` 改成 subPath 挂载，验证不更新。
2. 用 `kubectl auth can-i --list` 看默认 SA 能读什么。
3. 给 `web-cfg` 加 `checksum/secret` 注解并在 Secret 变更时触发滚动。
4. 用 `openssl rand -base64 24` 生成新密码并完整走一遍轮换。
5. 写一条 RBAC：只允许某 SA 读 `default/db` 这一个 Secret。
