---
title: 交付：从 CI 到 GitOps，以及渐进式发布（手把手）
module: 熟练篇
summary: 从"谁能告诉我线上现在跑的是哪个版本"讲起，先讲清 CI 与 CD 的分界、GitOps 的"仓库即真相"怎么工作、金丝雀与蓝绿各自付什么代价，再动手搭一条最小 GitOps 同步环、做一次 20% 金丝雀和一次秒级回滚。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同 / 没有 Docker 也能做**：本章只用 `git` + `kubectl`，**不需要装 ArgoCD**（第 C 节给 ArgoCD 的选做路线）。

| 系统 | git | kubectl |
| --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y git` | 已有 |
| Rocky 8 / Alma 8 | `dnf install -y git` | 已有 |
| CentOS 7 | `yum install -y git` | 已有 |
| Ubuntu / Debian | `apt install -y git` | 已有 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 单节点集群 | k3s 或 kind |
| git | 本地仓库即可 |
| 一个可回滚的应用 | nginx 两版本 |

```bash
git --version && kubectl get nodes
mkdir -p ~/cn-lab/gitops && cd ~/cn-lab/gitops
# 预期：git 版本 + 节点 Ready
```

## 一、先弄懂：CI/CD 与 GitOps 的分工

### 三段流水线

| 段 | 做什么 | 产物 |
| --- | --- | --- |
| CI | 编译、测试、构建镜像 | 镜像 + tag |
| CD（推） | 流水线把新版本推到集群 | 集群状态变更 |
| GitOps（拉） | 集群内的 agent 拉仓库 | 集群状态收敛到仓库 |

### 推 vs 拉

| 模式 | 谁发起 | 凭据在哪 | 漂移检测 |
| --- | --- | --- | --- |
| 推（kubectl apply） | CI | CI 里有集群凭据 | 无 |
| 拉（GitOps） | 集群内 agent | 集群只读仓库 | 有 |

**GitOps 的核心承诺**：仓库是唯一真相；任何手工改都会被拉回。

### 金丝雀 vs 蓝绿

| 维度 | 金丝雀 | 蓝绿 |
| --- | --- | --- |
| 流量切换 | 按比例逐步 | 一次性切 |
| 资源占用 | +少量 | 双倍 |
| 回滚速度 | 改权重 | 改 selector |
| 观察口径 | 新旧对比 | 全量切换后看 |
| 适合 | 高风险变更 | 需要秒级回滚 |

### 发布的退路

```text
发布前必须能回答：
1. 怎么回滚？（一条命令）
2. 回滚要多久？（秒级/分钟级）
3. 怎么判断要回滚？（错误率/延迟阈值）
```

## 二、动手 A：搭一个最小 GitOps 环

### 第 1 步：把期望状态放进仓库

```bash
git init -q repo && cd repo
mkdir -p apps
cat > apps/web.yaml <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: web, labels: {app: web}}
spec:
  replicas: 2
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec:
      containers:
        - name: web
          image: nginx:1.27-alpine
          ports: [{containerPort: 80}]
---
apiVersion: v1
kind: Service
metadata: {name: web}
spec:
  selector: {app: web}
  ports: [{port: 80, targetPort: 80}]
YAML
git add -A && git -c user.name='lab' -c user.email='lab@local' commit -qm "init web"
git log --oneline
# 预期：一条提交记录
```

### 第 2 步：写一个"拉取并收敛"的同步器

```bash
cat > sync.sh <<'SH'
#!/usr/bin/env bash
# 最小 GitOps agent：拉仓库 → diff → apply
set -euo pipefail
REPO_DIR="${1:-.}"
cd "$REPO_DIR"
BEFORE=$(git rev-parse HEAD)
git pull -q --ff-only 2>/dev/null || true
AFTER=$(git rev-parse HEAD)
echo "[sync] $BEFORE -> $AFTER"
kubectl diff -f apps/ >/dev/null 2>&1 && echo "[sync] 无漂移" || {
  echo "[sync] 发现差异，应用变更"
  kubectl apply -f apps/
}
SH
chmod +x sync.sh
cd .. && ./repo/sync.sh repo
# 预期：第一轮差异被应用，Deployment/Service 创建
```

```bash
kubectl get deploy web
./repo/sync.sh repo
# 预期：第二轮输出"无漂移"（幂等）
```

### 第 3 步：演示"漂移检测"（GitOps 的价值）

```bash
kubectl scale deploy web --replicas=5
./repo/sync.sh repo
kubectl get deploy web -o jsonpath='{.spec.replicas}'; echo
# 预期：手工改成 5 后，同步器把副本数拉回 2（仓库是真相）
```

| 能力 | 你刚验证了 |
| --- | --- |
| 仓库即真相 | 手改被回滚 |
| 幂等 | 重复 sync 无变化 |
| 可审计 | `git log` 就是变更史 |
| 可回滚 | `git revert` 即回滚 |

## 三、动手 B：金丝雀与蓝绿

### 第 1 步：金丝雀（按副本比例）

```bash
cd ~/cn-lab/gitops
kubectl create deployment web-canary --image=nginx:1.26-alpine --replicas=1
kubectl label deploy web-canary app=web-canary
kubectl expose deploy web-canary --port=80 --name=svc-canary
kubectl get pods -l app=web -o name | wc -l
kubectl get pods -l app=web-canary -o name | wc -l
# 预期：稳定版 2 个，金丝雀 1 个（约 33% 流量，取决于负载均衡）
```

**真实比例控制**要靠 Ingress 权重，不是靠副本数（副本数只能近似）：

```bash
cat > canary-ing.yaml <<'YAML'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web-canary
  annotations:
    nginx.ingress.kubernetes.io/canary: "true"
    nginx.ingress.kubernetes.io/canary-weight: "20"
spec:
  ingressClassName: nginx
  rules:
    - host: web.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend: {service: {name: svc-canary, port: {number: 80}}}
YAML
kubectl apply -f canary-ing.yaml 2>/dev/null || echo "k3s 用 Traefik 的 weighted IngressRoute，语义等价"
# 预期：20% 流量进金丝雀
```

### 第 2 步：观测判据（决定放量还是回滚）

| 指标 | 阈值示例 | 判定 |
| --- | --- | --- |
| 5xx 率 | > 0.5% 持续 5 分钟 | 回滚 |
| P99 延迟 | > 基线 1.5 倍 | 暂停放量 |
| 业务成功率 | 下降 > 1% | 回滚 |
| 资源 | 金丝雀 CPU 超限 | 查配置 |

```bash
cat > judge.sh <<'SH'
#!/usr/bin/env bash
# 用 kubectl 拿不到业务指标时，至少看重启与就绪
BAD=$(kubectl get pods -l app=web-canary -o jsonpath='{range .items[*]}{.status.containerStatuses[0].restartCount}{"\n"}{end}' | awk '{s+=$1} END{print s+0}')
echo "金丝雀重启次数: $BAD"
[ "$BAD" -gt 0 ] && echo "判定：回滚" || echo "判定：可继续放量"
SH
chmod +x judge.sh && ./judge.sh
# 预期：重启 0 → 可继续放量
```

### 第 3 步：蓝绿（改 selector 秒切）

```bash
kubectl create deployment web-green --image=nginx:1.26-alpine --replicas=2
kubectl label deploy web-green app=web-green
kubectl get pods -l app=web-green
# 预期：green 已就绪（此时没有流量）

kubectl patch svc web -p '{"spec":{"selector":{"app":"web-green"}}}'
kubectl get ep web
# 预期：Endpoints 立刻全变成 green 的地址 —— 一次切换

# 回滚：改回
kubectl patch svc web -p '{"spec":{"selector":{"app":"web"}}}'
kubectl get ep web
# 预期：秒级回到 blue
```

| 步骤 | 蓝绿 | 金丝雀 |
| --- | --- | --- |
| 部署新版本 | 全量起一套 | 起少量 |
| 切流量 | 改 selector | 改权重逐步 |
| 回滚 | 改 selector | 改权重到 0 |
| 资源 | 2 倍 | 1.x 倍 |

### 第 4 步：把发布动作固化成脚本

```bash
cat > release.sh <<'SH'
#!/usr/bin/env bash
set -euo pipefail
IMG="$1"; KIND="${2:-canary}"
echo "[release] 目标镜像 $IMG 方式 $KIND"
if [ "$KIND" = "canary" ]; then
  kubectl set image deploy/web-canary web="$IMG"
  kubectl rollout status deploy/web-canary --timeout=120s
  echo "[release] 金丝雀就绪，观察 10 分钟后决定放量"
else
  kubectl set image deploy/web web="$IMG"
  kubectl rollout status deploy/web --timeout=120s
fi
echo "[release] 回滚命令：kubectl rollout undo deploy/web"
SH
chmod +x release.sh
./release.sh nginx:1.27-alpine canary 2>&1 | tail -3
# 预期：金丝雀镜像被更新，输出回滚命令提示
```

## 四、动手 C：ArgoCD（选做）

### 第 1 步：安装

```bash
kubectl create namespace argocd
kubectl apply -n argocd -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl -n argocd wait --for=condition=Available deploy/argocd-server --timeout=300s
kubectl -n argocd get pods | head -5
# 预期：argocd-server 等 Running（kind 约 2–3 分钟）
```

### 第 2 步：暴露并登录

```bash
kubectl -n argocd port-forward svc/argocd-server 8090:443 > argocd-pf.log 2>&1 &
sleep 3
PASS=$(kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d)
echo "admin / $PASS"
# 预期：打印初始密码，浏览器打开 https://127.0.0.1:8090
```

### 第 3 步：注册应用（把仓库接进来）

| 字段 | 值 |
| --- | --- |
| Repo URL | 你的 git 地址（本地可用 git-server 或内网 gitlab） |
| Path | `apps` |
| Cluster | `https://kubernetes.default.svc` |
| Namespace | `default` |
| Sync Policy | Automatic + SelfHeal |

```bash
echo "配置后：任何手工改动都会被 SelfHeal 拉回，等同于我们手写的 sync.sh 的加强版"
# 预期：打印说明
```

### 第 4 步：交付检查清单

| 项 | 判据 |
| --- | --- |
| 镜像 tag | 不用 latest，带 sha |
| 回滚 | 一条命令、< 1 分钟 |
| 观测 | 发布期间有错误率/延迟看板 |
| 权限 | CI 只有推送镜像权限，不直连集群 |
| 审计 | 每次变更都能追到 commit |

```bash
cd ~/cn-lab/gitops/repo && git log --oneline -3
# 预期：能看到提交历史（这就是审计线索）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 手改后又被改回 | GitOps 自愈生效 | `git log` 与 sync 日志 |
| 同步一直失败 | YAML 不合法/权限 | `kubectl apply --dry-run=server` |
| 金丝雀比例不对 | 用副本数近似 | 改 Ingress 权重 |
| 切蓝绿后 502 | green 未就绪就切 | `get ep` + readiness |
| 回滚后还是新版本 | 回滚了错误的对象 | `rollout history` |
| ArgoCD 卡在 OutOfSync | 仓库分支/路径写错 | App 详情里的对比 |

## 六、五个坑

1. **GitOps 仓库里放明文密钥**
   现象：仓库泄露即全泄露。
   怎么避免：SealedSecret/SOPS/外部 Secret 管理。

2. **CI 直连集群**
   现象：CI 被攻破=集群被攻破。
   怎么避免：改拉模式，CI 只推镜像。

3. **金丝雀只看"没报错"**
   现象：慢查询型问题漏过。
   怎么避免：同时看 P99 与业务指标。

4. **蓝绿不留旧版本**
   现象：回滚要重新构建。
   怎么避免：保留上一版 Deployment 与镜像。

5. **忘了 `git revert` 需要同步器在跑**
   现象：revert 了但集群没变。
   怎么避免：确认 agent/ArgoCD 正常。

## 七、本章要点与练习

**要点**

- CI 产出镜像，CD 让集群收敛到期望状态；
- GitOps 用"拉"替代"推"，带来漂移检测与审计；
- 金丝雀按比例放量、看指标决策；蓝绿靠 selector 秒切；
- 发布前先想好回滚路径与时延；
- 密钥永不进仓库。

**练习**

1. 把 `sync.sh` 改成 cron 每分钟跑一次，验证漂移能在 1 分钟内被修复。
2. 把 `web-canary` 副本调到 2，观察比例变化并解释为什么不如权重精确。
3. 用 `kubectl rollout history` 查看并回滚到指定版本。
4. 给 `release.sh` 加"发布前检查镜像是否可拉取"。
5. 写一条发布门禁：5xx > 0.5% 持续 5 分钟自动回滚（伪代码即可）。
