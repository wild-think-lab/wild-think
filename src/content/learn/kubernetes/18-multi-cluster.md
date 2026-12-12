---
title: 第 18 章 · 多集群管理：上下文、GitOps 与灾备（手把手）
module: 高阶篇
summary: 从"两套集群，kubectl 老打错环境"讲起，先做好 context 隔离与命名规范，再用 kind 起第二个集群做切换演练，然后落地 GitOps 的最小闭环（仓库 → Argo CD → 自动同步），最后做一次真实的跨集群灾备切换演练。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**Docker/kind 的安装包在 CentOS 7 老源里可能没有**，需先按环境准备页处理 EOL 源。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| 本机资源 | 8G 内存以上 | 两套 kind 集群 |
| 工具 | `docker`、`kind`、`kubectl` | 第 2 章已装 |
| 可选 | `argocd` CLI | GitOps 部分 |
| Git 仓库 | 一个能放 YAML 的仓库 | 可先用本地目录 + `file://` 替代 |

```bash
docker ps >/dev/null && echo docker-ok
kind version; kubectl version --client --short 2>/dev/null || kubectl version --client
# 预期：docker-ok，kind/kubectl 版本正常
```

## 一、先弄懂：多集群真正难的三件事

| 难点 | 表现 | 应对 |
| --- | --- | --- |
| 认错环境 | 在 prod 上执行测试命令 | context 命名 + 只读 kubeconfig |
| 配置漂移 | 两套集群 YAML 不一致 | Git 单一事实源 + 自动同步 |
| 故障切换 | 主集群挂了业务不恢复 | 数据/流量/入口三层演练 |

### context 三要素

```
kubeconfig = clusters（地址+CA） + users（凭据） + contexts（cluster+user+namespace）
```

**`kubectl config use-context` 只切"用哪套"**，不改集群本身；`--context` 可以临时指定，避免误操作。

## 二、动手 A：两套集群与安全切换

### 第 1 步：起两套 kind 集群

```bash
cat > kind-a.yaml <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: prod-a
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: 30080
        hostPort: 30080
EOF

cat > kind-b.yaml <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
name: dr-b
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: 30080
        hostPort: 30081
EOF

kind create cluster --config kind-a.yaml
kind create cluster --config kind-b.yaml
# 预期：两次 "Set kubectl context to kind-prod-a / kind-dr-b"
```

### 第 2 步：看 context 列表并改名

```bash
kubectl config get-contexts
# 预期：两行，CURRENT 标记在 kind-dr-b

kubectl config rename-context kind-prod-a prod
kubectl config rename-context kind-dr-b dr
kubectl config get-contexts
# 预期：name 变为 prod / dr
```

### 第 3 步：验证"切错就打错"

```bash
kubectl --context prod create ns app --dry-run=client -o yaml | kubectl --context prod apply -f -
kubectl --context dr   get ns app 2>&1 | tail -1
# 预期：prod 有 app；dr 报 NotFound —— 证明隔离有效

kubectl config use-context prod
kubectl config current-context
# 预期：prod
```

### 第 4 步：把"危险操作"挡在门外

```bash
# 方案 1：给 prod 用只读凭据（演示用 view 角色）
kubectl --context prod create clusterrolebinding ro-demo \
  --clusterrole=view --user=readonly-demo --dry-run=client -o yaml | kubectl --context prod apply -f -

# 方案 2：给 kubectl 加别名，prod 必须显式 --context
cat >> ~/.bashrc <<'EOF'
alias kp='kubectl --context prod'
alias kd='kubectl --context dr'
EOF
source ~/.bashrc
kp get ns | head -3
# 预期：与 prod 一致
```

**别名只是方便，真正的护栏是 RBAC**。

## 三、动手 B：GitOps 最小闭环

### 第 1 步：准备"唯一事实源"目录

```bash
mkdir -p ~/gitops/apps && cd ~/gitops
cat > apps/deploy.yaml <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: app
spec:
  replicas: 2
  selector:
    matchLabels: { app: web }
  template:
    metadata:
      labels: { app: web }
    spec:
      containers:
        - name: web
          image: nginx:1.25-alpine
          ports: [{ containerPort: 80 }]
          resources:
            requests: { cpu: 50m, memory: 64Mi }
---
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: app
spec:
  type: NodePort
  selector: { app: web }
  ports:
    - port: 80
      targetPort: 80
      nodePort: 30080
EOF

cd ~/gitops && git init -q && git add -A \
 && git -c user.name=demo -c user.email=demo@local commit -qm "init app"
# 预期：本地仓库有 1 个提交
```

### 第 2 步：装 Argo CD（在线路线）

```bash
kubectl --context prod create ns argocd
kubectl --context prod apply -n argocd -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl --context prod -n argocd rollout status deploy/argocd-server --timeout=180s
# 预期：deployment "argocd-server" successfully rolled out
```

**离线/拉不到清单**：用 `helm repo add argo https://argoproj.github.io/argo-helm` 后 `helm install argocd argo/argo-cd -n argocd --create-namespace`。

### 第 3 步：注册应用并自动同步

```bash
kubectl --context prod -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath='{.data.password}' | base64 -d; echo
# 预期：打印初始密码（用户名 admin）

kubectl --context prod -n argocd port-forward svc/argocd-server 8443:443 >/dev/null 2>&1 &
sleep 3
curl -sk https://127.0.0.1:8443/healthz
# 预期：ok
```

```bash
cat > argo-app.yaml <<'EOF'
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web
  namespace: argocd
spec:
  project: default
  source:
    repoURL: file:///root/gitops
    targetRevision: HEAD
    path: apps
  destination:
    server: https://kubernetes.default.svc
    namespace: app
  syncPolicy:
    automated:
      prune: true
      selfHeal: true
EOF

kubectl --context prod apply -f argo-app.yaml
kubectl --context prod -n argocd get app web -o wide
# 预期：SYNC STATUS=Synced  HEALTH=Healthy（首次可能 OutOfSync 数秒）
```

**`file://` 只适合本机演练**，真实环境换 HTTPS + 部署密钥，并把 Argo CD 跑在集群里能访问的位置。

### 第 4 步：验证"改 Git 就改集群"

```bash
sed -i 's/replicas: 2/replicas: 3/' ~/gitops/apps/deploy.yaml
cd ~/gitops && git add -A && git -c user.name=demo -c user.email=demo@local commit -qm "scale to 3"
kubectl --context prod -n argocd patch app web --type merge -p '{"operation":{"sync":{}}}' 2>/dev/null || true
sleep 20
kubectl --context prod -n app get deploy web -o jsonpath='{.spec.replicas}{"\n"}'
# 预期：3
```

### 第 5 步：验证 selfHeal（手改会被纠回）

```bash
kubectl --context prod -n app scale deploy web --replicas=1
sleep 25
kubectl --context prod -n app get deploy web -o jsonpath='{.spec.replicas}{"\n"}'
# 预期：回到 3（selfHeal 生效）
```

## 四、动手 C：灾备切换演练

### 第 1 步：明确三层，逐层验证

| 层 | 内容 | 演练方式 |
| --- | --- | --- |
| 数据 | PV/PVC、数据库备份 | 恢复备份到 DR |
| 编排 | Deployment/Config | Git 指向 DR 自动同步 |
| 流量 | NodePort/Ingress/DNS | 切入口地址 |

### 第 2 步：把同一份 Git 同步到 DR

```bash
sed 's/server: https:\/\/kubernetes.default.svc/server: https:\/\/172.18.0.4:6443/' argo-app.yaml > argo-app-dr.yaml
kubectl --context dr get endpoints kubernetes -o jsonpath='{.subsets[0].addresses[0].ip}{"\n"}'
# 预期：DR 集群 apiserver 的容器 IP，填入上面的 server

kubectl --context dr create ns argocd 2>/dev/null
kubectl --context prod -n argocd get app web -o yaml | kubectl --context dr apply -f - 2>/dev/null || echo "DR 无 Argo CD，改用手工 apply"
kubectl --context dr apply -f ~/gitops/apps/deploy.yaml
kubectl --context dr -n app rollout status deploy/web --timeout=120s
# 预期：DR 上 web 部署成功
```

### 第 3 步：流量切换（NodePort 层）

```bash
echo "prod: http://127.0.0.1:30080"; echo "dr:   http://127.0.0.1:30081"
curl -s -o /dev/null -w 'prod=%{http_code}\n' http://127.0.0.1:30080/
curl -s -o /dev/null -w 'dr=%{http_code}\n'   http://127.0.0.1:30081/
# 预期：两个都 200 —— 此时"切换"= 改 DNS/LB 指向
```

### 第 4 步：模拟主集群失效并计时

```bash
start=$(date +%s)
kubectl --context prod -n app scale deploy web --replicas=0
curl -s -o /dev/null -w 'prod=%{http_code}\n' --max-time 3 http://127.0.0.1:30080/ || echo "prod 不可用"
curl -s -o /dev/null -w 'dr=%{http_code}\n' http://127.0.0.1:30081/
echo "切换耗时 $(( $(date +%s) - start ))s（此处为手工操作时间）"
# 预期：prod 失败、dr 200，并得到一个人工耗时基线
```

### 第 5 步：写下回滚条件（比切换更重要）

| 触发回滚 | 判据 |
| --- | --- |
| DR 健康检查失败 | `/healthz` 连续 3 次非 200 |
| 数据不一致 | 校验和/行数不匹配 |
| 延迟超阈值 | P95 > 约定值 2 倍 |
| 只读降级 | 写请求错误率 > 5% |

**没有回滚条件的切换演练不算完成**。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 命令打到错集群 | context 未切 | `kubectl config current-context` |
| Argo CD `Unknown` | 集群地址不通 | `kubectl -n argocd logs deploy/argocd-application-controller` |
| `OutOfSync` 不自动修 | 未开 automated | `get app -o yaml` 看 syncPolicy |
| selfHeal 不生效 | 手改的是非受管字段 | 看 diff |
| DR 起不来 pod | 镜像拉不到/资源不足 | `describe pod` |
| 切换后 502 | Service selector 不匹配 | `get endpoints` |
| 数据没跟过去 | 只同步了编排，没做数据 | 检查备份恢复流程 |

## 六、五个坑

1. **同一份 kubeconfig 里 prod 用管理员**
   现象：误删生产。
   怎么避免：prod 用只读或限定 namespace 的凭据。

2. **靠人记"现在在哪套"**
   现象：切来切去切错。
   怎么避免：别名 + 提示符里显示 context（`kube-ps1`）。

3. **GitOps 只管 YAML 不管密钥**
   现象：Secret 不同步，DR 起不来。
   怎么避免：Sealed Secrets / External Secrets。

4. **只看 Sync 不看 Health**
   现象：显示 Synced 但 pod CrashLoop。
   怎么避免：两个状态一起看。

5. **演练只做"能切过去"，不做"能切回来"**
   现象：真故障时回不去。
   怎么避免：双向演练 + 回滚判据。

## 七、本章要点与练习

**要点**

- kubeconfig = clusters + users + contexts，`--context` 是防呆关键；
- 多集群第一道护栏是 RBAC，不是别名；
- GitOps 闭环 = Git 单一事实源 + 自动同步 + selfHeal；
- 灾备三层：数据、编排、流量，缺一层都不算可用；
- 演练必须包含回滚判据与耗时基线。

**练习**

1. 起两套 kind，改名 prod/dr，用 `--context` 各建一个 ns 验证隔离。
2. 用 `file://` 仓库跑通 Argo CD 自动同步，并让 selfHeal 生效。
3. 改 Git 把副本数从 2 调到 3，记录从提交到集群生效的秒数。
4. 手工 scale 到 1，验证被 selfHeal 纠回。
5. 做一次"主集群不可用"演练，写出切换步骤与回滚条件各三条。
