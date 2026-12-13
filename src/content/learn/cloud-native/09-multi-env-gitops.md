---
title: 多环境与多集群：一套配置怎么管好测试、预发、生产（手把手）
module: 进阶篇
summary: 从"测试环境改好的配置，上线时忘了同步"讲起，先讲清目录/分支/独立仓库三种隔离方式的代价、基线加差异层的组织法，再动手用 Kustomize 从一份基线生成三套环境、验证差异只在差异层、并用 diff 做上线前的漂移检查。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：本章用 `kubectl kustomize`（kubectl 自带）与 `git`，**不需要 ArgoCD 也能完整做完**；多集群部分用 kind/k3s 开两个集群（选做）。

| 系统 | kubectl | kustomize |
| --- | --- | --- |
| k3s | 自带 | `kubectl kustomize` 内置 |
| kind | 已有 | 同上 |
| 其他 | 已有 | 同上 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| kubectl | ≥ 1.27（内置 kustomize） |
| git | 记录环境变更 |
| 两个集群（选做） | kind 或 k3s 各一个 |

```bash
kubectl version --client -o yaml 2>/dev/null | grep gitVersion || kubectl version --client
kubectl kustomize --help >/dev/null && echo "kustomize 可用"
mkdir -p ~/cn-lab/multienv && cd ~/cn-lab/multienv
# 预期：客户端版本 + "kustomize 可用"
```

### 装法与发行版差异（kubectl / helm / kind / kustomize）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 kubectl | 官方二进制 | 官方二进制或 `dnf install -y kubectl` | `apt install -y kubectl` 或二进制 | 同 Ubuntu |
| 装 helm | `curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 \| bash` | 同左 | 同左 | 同左 |
| 装 kind | `curl -Lo kind https://kind.sigs.k8s.io/dl/v0.23.0/kind-linux-amd64 && chmod +x kind && sudo mv kind /usr/local/bin/` | 同左 | 同左 | 同左 |
| 装 kustomize | `go install sigs.k8s.io/kustomize/kustomize/v5@latest` 或下载二进制 | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 glibc 是 2.17，新版 `kind` / `istioctl` 需要 glibc ≥2.28，会报 `GLIBC_2.28 not found`；做云原生实验优先用 Rocky 9 或 Ubuntu 22.04。不想装集群就用 `kind create cluster`，一条命令起一个本地集群。

## 一、先弄懂：三种隔离与一层差异

### 环境隔离的三种做法

| 做法 | 隔离强度 | 代价 | 适合 |
| --- | --- | --- | --- |
| 同集群不同 namespace | 弱（共享节点/CRD） | 最低 | 测试/预发 |
| 不同集群 | 强 | 中（要多套集群） | 生产必须 |
| 不同云/区域 | 最强 | 高 | 容灾 |

### 配置管理的三种组织

| 方式 | 优点 | 缺点 |
| --- | --- | --- |
| 目录分环境（overlay） | 差异清晰、可 review | 文件多 |
| 分支分环境 | 直觉 | 合并地狱、易漏 |
| 独立仓库 | 权限隔离 | 同步麻烦 |

**结论**：一份基线 + 每环境一层 overlay，差异只写在 overlay 里。

### Kustomize 的三个概念

```text
base/        公共部分（Deployment、Service）
overlays/dev 差异（副本数、镜像 tag、域名）
overlays/prod
```

| 指令 | 作用 |
| --- | --- |
| `resources` | 引用 base |
| `patches` | 定点改字段 |
| `images` | 换镜像 tag（不动 base） |
| `namePrefix` | 防同名冲突 |
| `namespace` | 统一命名空间 |

## 二、动手 A：一份基线生成三套环境

### 第 1 步：写 base

```bash
mkdir -p base overlays/dev overlays/staging overlays/prod
cat > base/deployment.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec:
  replicas: 1
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec:
      containers:
        - name: web
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
          resources:
            requests: {cpu: 50m, memory: 64Mi}
            limits: {cpu: 200m, memory: 128Mi}
YAML
cat > base/service.yaml <<'YAML'
apiVersion: v1
kind: Service
metadata: {name: web}
spec:
  selector: {app: web}
  ports: [{port: 80, targetPort: 80}]
YAML
cat > base/kustomization.yaml <<'YAML'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - deployment.yaml
  - service.yaml
YAML
kubectl kustomize base | head -20
# 预期：渲染出 Deployment + Service
```

### 第 2 步：写三套 overlay

```bash
# dev：1 副本，镜像用 dev tag，命名空间 dev
cat > overlays/dev/kustomization.yaml <<'YAML'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: dev
resources: [../../base]
namePrefix: dev-
images:
  - name: nginx
    newTag: 1.27-alpine
replicas:
  - {name: web, count: 1}
YAML

# staging：2 副本，加一个环境变量
cat > overlays/staging/kustomization.yaml <<'YAML'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: staging
resources: [../../base]
namePrefix: stg-
replicas:
  - {name: web, count: 2}
patches:
  - target: {kind: Deployment, name: web}
    patch: |-
      - op: add
        path: /spec/template/spec/containers/0/env
        value:
          - {name: ENV, value: staging}
YAML

# prod：4 副本 + 更保守的滚动 + 更高资源
cat > overlays/prod/kustomization.yaml <<'YAML'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: prod
resources: [../../base]
replicas:
  - {name: web, count: 4}
patches:
  - target: {kind: Deployment, name: web}
    patch: |-
      - op: replace
        path: /spec/strategy
        value:
          type: RollingUpdate
          rollingUpdate: {maxUnavailable: 0, maxSurge: 1}
      - op: replace
        path: /spec/template/spec/containers/0/resources
        value:
          requests: {cpu: 200m, memory: 256Mi}
          limits: {cpu: 1000m, memory: 512Mi}
YAML
for e in dev staging prod; do echo "== $e =="; kubectl kustomize overlays/$e | grep -E 'name:|replicas:|image:|namespace:' | head -8; done
# 预期：三套输出的副本数、命名空间、资源各不相同
```

### 第 3 步：验证"差异只在 overlay"

```bash
diff <(kubectl kustomize overlays/dev) <(kubectl kustomize overlays/prod) | head -30
# 预期：diff 里只出现 namespace/副本数/资源/策略，base 的业务定义没变
git init -q . && git add -A && git -c user.name=lab -c user.email=lab@local commit -qm "base + 3 overlays"
git log --oneline
# 预期：一次提交（配置即代码）
```

| 检查 | 结论 |
| --- | --- |
| base 不被修改 | 改环境不改公共定义 |
| 差异可 diff | review 时只看差异 |
| 副本/资源分环境 | 生产与测试配置物理隔离 |

## 三、动手 B：把三套环境真正部署并对比

### 第 1 步：部署 dev 与 staging（同集群不同 namespace）

```bash
kubectl create namespace dev --dry-run=client -o yaml | kubectl apply -f -
kubectl create namespace staging --dry-run=client -o yaml | kubectl apply -f -
kubectl apply -k overlays/dev
kubectl apply -k overlays/staging
kubectl get deploy,svc -n dev
kubectl get deploy,svc -n staging
# 预期：dev 1 副本、staging 2 副本，名字分别带 dev-/stg- 前缀
```

### 第 2 步：用 diff 做上线前检查

```bash
kubectl diff -k overlays/staging | head -20
# 预期：已部署且无变化时返回 0/无输出；改动 overlay 后再跑会显示差异
sed -i 's/count: 2/count: 3/' overlays/staging/kustomization.yaml
kubectl diff -k overlays/staging | grep -E 'replicas|\+|\-' | head -8
sed -i 's/count: 3/count: 2/' overlays/staging/kustomization.yaml
# 预期：能提前看到"要改副本数"，而不是 apply 之后才发现
```

### 第 3 步：镜像升级只改 overlay 一处

```bash
sed -i 's/newTag: 1.27-alpine/newTag: 1.26-alpine/' overlays/dev/kustomization.yaml
kubectl diff -k overlays/dev | grep image | head -4
kubectl apply -k overlays/dev
kubectl -n dev get deploy -o jsonpath='{.items[0].spec.template.spec.containers[0].image}'; echo
# 预期：只有 dev 的镜像变了，base 与 prod 未受影响
```

| 场景 | 改哪里 |
| --- | --- |
| 升镜像 | overlay 的 `images` |
| 调副本 | overlay 的 `replicas` |
| 加环境变量 | overlay 的 `patches` |
| 改公共 label | base |

## 四、动手 C：多集群与 ArgoCD（选做）

### 第 1 步：开第二个集群并切换上下文

```bash
kind create cluster --name prod-like 2>/dev/null || echo "无 kind 则用第二台机器/k3s"
kubectl config get-contexts
kubectl --context kind-prod-like apply -k overlays/prod 2>/dev/null || echo "第二个集群不可用时跳过本步"
# 预期：能看到两个 context；prod overlay 被应用到第二个集群
```

### 第 2 步：ArgoCD 管多集群的思路

| 步骤 | 命令要点 |
| --- | --- |
| 加集群 | `argocd cluster add <context>` |
| 建 Project | 限制可部署的仓库/集群/namespace |
| 建 Application | `repoURL` + `path=overlays/prod` + `destination.server` |
| 开自动同步 | `syncPolicy.automated.selfHeal=true` |

```bash
echo "关键：一个 Application 只对应一个环境目录；不要用同一个 path 部署到两个集群。"
# 预期：打印关键约束
```

### 第 3 步：多环境的四条纪律

| 纪律 | 原因 |
| --- | --- |
| 镜像 tag 不用 latest | 环境间无法追溯 |
| 生产只允许从 Git 变更 | 禁 `kubectl edit` |
| 差异只在 overlay | 避免"测试改好生产没有" |
| 每次发布带 diff 归档 | 出事能对比 |

```bash
kubectl kustomize overlays/prod > /tmp/prod-rendered.yaml && wc -l /tmp/prod-rendered.yaml
# 预期：把渲染结果归档，作为"这次上线的完整清单"
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 生产配置与测试不一致 | 改了 base 没同步/改了 overlay 漏提 | `git log` + diff 渲染结果 |
| apply 报 namespace 不存在 | overlay 指定了未创建的 ns | `kubectl get ns` |
| 名字冲突 | 没加 `namePrefix` | 渲染结果里的 name |
| 改了 overlay 没生效 | 用了 `kubectl apply -f` 而非 `-k` | 命令是否带 `-k` |
| ArgoCD OutOfSync 但不修 | 自动同步关闭 | App 的 syncPolicy |

## 六、五个坑

1. **三个环境各写一份完整 YAML**
   现象：改一处要改三处，必漏。
   怎么避免：base + overlay。

2. **用分支区分环境**
   现象：hotfix 合并到 dev 却忘了 prod。
   怎么避免：目录 overlay。

3. **生产直接 `kubectl edit`**
   现象：下次同步被覆盖，且无人知道改过什么。
   怎么避免：只走 Git。

4. **overlay 里复制粘贴 base 内容**
   现象：base 更新后 overlay 里的旧副本还在。
   怎么避免：只写差异。

5. **`apply -f` 目录**
   现象：kustomize 的 patch/prefix 全失效。
   怎么避免：`apply -k`。

## 七、本章要点与练习

**要点**

- 隔离强度：namespace < 集群 < 区域，生产建议独立集群；
- 一份 base + 三份 overlay，差异只写在 overlay；
- `kubectl diff -k` 是上线前最便宜的安全网；
- 镜像升级只改 overlay 的 `images`；
- ArgoCD 里一个 Application 对应一个环境目录。

**练习**

1. 给 prod overlay 加 `commonLabels: {env: prod}`，验证所有资源都带上。
2. 用 `patchesStrategicMerge` 替代 JSON patch 改副本数，比较可读性。
3. 把 dev 的 namespace 改成 `dev2`，用 `diff` 找出所有受影响字段。
4. 写一条 CI 步骤：渲染 prod 并与线上 `kubectl get -o yaml` 对比。
5. 说明为什么"分支分环境"在小团队也会翻车。
