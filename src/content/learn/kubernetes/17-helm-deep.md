---
title: 第 17 章 · Helm 深度定制：从零手写一个 Chart（手把手）
module: 高阶篇
summary: 从"官方 Chart 一百个参数改不动"讲起，先弄清 Chart 目录结构与模板渲染规则，再手写一个能装能升级能回滚的 Chart：values 分层、模板函数、依赖、hooks、测试，全程每步给 helm 输出与预期。
minutes: 120
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky 用 `dnf`，Ubuntu/Debian 用 `apt`；**Helm 装法也不同**（二进制 / 包管理器 / 脚本），本章给三种。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Kubernetes 集群 | 1.26+ | 用第 2 章的 kind 即可 |
| `kubectl` | 能连集群 | `kubectl get nodes` 正常 |
| `helm` | 3.x | 不需要 Tiller |
| 命名空间 | 本章用 `demo` | 别用 default 练习 |

### 第 0 步：确认环境

```bash
kubectl get nodes
# 预期：至少 1 个节点 Ready

kubectl create namespace demo --dry-run=client -o yaml | kubectl apply -f -
kubectl get ns demo
# 预期：demo Active
```

### 第 1 步：装 Helm（三种路线，选一条）

**路线 A：脚本（最快）**

```bash
curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
helm version --short
# 预期：v3.x.x+g...
```

**路线 B：dnf（Rocky/Alma）**

```bash
sudo dnf install -y helm || echo "仓里没有，改用路线 A"
```

**路线 C：apt（Ubuntu/Debian）**

```bash
curl https://baltocdn.com/helm/signing.asc | sudo gpg --dearmor -o /usr/share/keyrings/helm.gpg
echo "deb [signed-by=/usr/share/keyrings/helm.gpg] https://baltocdn.com/helm/stable/debian/ all main" \
  | sudo tee /etc/apt/sources.list.d/helm-stable-debian.list >/dev/null
sudo apt update && sudo apt install -y helm
```

**三种都不通（离线）**：下载对应架构 tar.gz，解压后 `sudo install -m0755 linux-amd64/helm /usr/local/bin/helm`。

## 一、先弄懂：Chart 是什么，模板怎么变成 YAML

```
mychart/
├── Chart.yaml          # 元信息：名字、版本、apiVersion
├── values.yaml         # 默认值（用户可覆盖）
├── templates/          # 模板：Go template + Sprig 函数
│   ├── _helpers.tpl     # 命名模板（define/include）
│   ├── deployment.yaml
│   ├── service.yaml
│   ├── NOTES.txt        # 安装后提示
│   └── tests/
│       └── test-connection.yaml
├── charts/             # 依赖子 Chart
└── .helmignore
```

| 概念 | 说明 |
| --- | --- |
| Release | 一次安装实例，同名可多份 |
| Revision | 每次 upgrade 递增，回滚靠它 |
| `.Values` | 来自 values.yaml 与 `--set` |
| `.Release.Name` | 发布名，用来做资源名前缀 |
| `.Chart.Version` | Chart.yaml 里的 version |
| `.Capabilities` | 集群能力，如 K8s 版本 |

### 渲染规则三条（必须记）

1. `{{ }}` 里的输出**不会自动加引号**，YAML 里数字/布尔要自己 `| quote`；
2. 缩进用 `nindent`/`indent`，不要手打空格；
3. 模板里的值是**字符串还是数字**影响很大，`replicas: "2"` 会报错。

### 版本演进要点

| 时间点 | 变化 | 影响 |
| --- | --- | --- |
| Helm 3 | 去掉 Tiller | 权限交给 kubeconfig |
| K8s 1.22+ | 弃用 `extensions/v1beta1` | Chart 里必须用 `apps/v1` |
| K8s 1.25+ | 移除 PSP | `PodSecurityPolicy` 模板要删 |

## 二、动手 A：从脚手架到第一次安装

### 第 1 步：创建骨架

```bash
cd ~
helm create mychart
tree mychart -L 2 2>/dev/null || find mychart -maxdepth 2 -type f
# 预期：出现 Chart.yaml、values.yaml、templates/ 下若干 yaml
```

### 第 2 步：先看它渲染成什么

```bash
helm template demo ./mychart -n demo | head -40
# 预期：一大段 YAML，含 Deployment 与 Service

helm template demo ./mychart -n demo --show-only templates/deployment.yaml | head -20
# 预期：只输出 Deployment
```

**`helm template` 不碰集群**，是调试第一工具。

### 第 3 步：安装并观察 release

```bash
helm install demo ./mychart -n demo --wait --timeout 120s
# 预期：STATUS: deployed

helm list -n demo
# 预期：NAME=demo  REVISION=1  STATUS=deployed  CHART=mychart-0.1.0

kubectl get deploy,svc,pod -n demo
# 预期：1 个 Deployment、1 个 Service、pod Running
```

### 第 4 步：改值升级与回滚

```bash
helm upgrade demo ./mychart -n demo --set replicaCount=3
kubectl get deploy -n demo mychart -o jsonpath='{.spec.replicas}{"\n"}'
# 预期：3

helm history demo -n demo
# 预期：REVISION 1、2，DESCRIPTION 分别 install/upgrade

helm rollback demo 1 -n demo
kubectl get deploy -n demo mychart -o jsonpath='{.spec.replicas}{"\n"}'
# 预期：1
```

## 三、动手 B：手写自己的模板（不用脚手架）

### 第 1 步：写 Chart.yaml 与 values.yaml

```bash
mkdir -p ~/handmade/templates && cd ~/handmade
cat > Chart.yaml <<'EOF'
apiVersion: v2
name: handmade
description: 手写最小 Chart
type: application
version: 0.1.0
appVersion: "1.0"
EOF

cat > values.yaml <<'EOF'
replicaCount: 2

image:
  repository: nginx
  tag: "1.25-alpine"
  pullPolicy: IfNotPresent

service:
  type: ClusterIP
  port: 80

resources:
  requests:
    cpu: 50m
    memory: 64Mi
  limits:
    cpu: 200m
    memory: 128Mi

env:
  APP_MODE: demo
EOF
```

### 第 2 步：写 helpers 命名模板

```bash
cat > templates/_helpers.tpl <<'EOF'
{{- define "handmade.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "handmade.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "handmade.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "handmade.labels" -}}
app.kubernetes.io/name: {{ include "handmade.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}
EOF
```

**`include` 返回字符串可继续加工，`template` 不能** —— 所以拼标签都用 `include`。

### 第 3 步：写 Deployment 模板

```bash
cat > templates/deployment.yaml <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "handmade.fullname" . }}
  labels:
    {{- include "handmade.labels" . | nindent 4 }}
spec:
  replicas: {{ .Values.replicaCount }}
  selector:
    matchLabels:
      app.kubernetes.io/name: {{ include "handmade.name" . }}
      app.kubernetes.io/instance: {{ .Release.Name }}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {{ include "handmade.name" . }}
        app.kubernetes.io/instance: {{ .Release.Name }}
      annotations:
        checksum/config: {{ .Values.env | toYaml | sha256sum }}
    spec:
      containers:
        - name: {{ .Chart.Name }}
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
          imagePullPolicy: {{ .Values.image.pullPolicy }}
          ports:
            - name: http
              containerPort: 80
          env:
            {{- range $k, $v := .Values.env }}
            - name: {{ $k }}
              value: {{ $v | quote }}
            {{- end }}
          resources:
            {{- toYaml .Values.resources | nindent 12 }}
          readinessProbe:
            httpGet: { path: /, port: http }
            initialDelaySeconds: 3
            periodSeconds: 5
EOF
```

**`checksum/config` 注解**是"配置变了自动滚动"的常用手法。

### 第 4 步：写 Service 与 NOTES

```bash
cat > templates/service.yaml <<'EOF'
apiVersion: v1
kind: Service
metadata:
  name: {{ include "handmade.fullname" . }}
  labels:
    {{- include "handmade.labels" . | nindent 4 }}
spec:
  type: {{ .Values.service.type }}
  ports:
    - port: {{ .Values.service.port }}
      targetPort: http
      protocol: TCP
      name: http
  selector:
    app.kubernetes.io/name: {{ include "handmade.name" . }}
    app.kubernetes.io/instance: {{ .Release.Name }}
EOF

cat > templates/NOTES.txt <<'EOF'
Chart {{ .Chart.Name }}-{{ .Chart.Version }} 已安装，发布名 {{ .Release.Name }}。

访问方式：
  kubectl port-forward -n {{ .Release.Namespace }} svc/{{ include "handmade.fullname" . }} 8080:{{ .Values.service.port }}
然后打开 http://127.0.0.1:8080
EOF
```

### 第 5 步：校验并安装

```bash
helm lint ./handmade
# 预期：1 chart(s) linted, 0 chart(s) failed

helm template demo ./handmade -n demo | grep -E 'replicas|image:' | head -3
# 预期：replicas: 2 与 image: "nginx:1.25-alpine"

helm install hand ./handmade -n demo
kubectl rollout status deploy/hand-handmade -n demo --timeout=90s
# 预期：successfully rolled out
```

## 四、动手 C：依赖、hooks 与测试

### 第 1 步：加一个子 Chart 依赖

```bash
cd ~/handmade
cat > Chart.yaml <<'EOF'
apiVersion: v2
name: handmade
version: 0.1.0
appVersion: "1.0"
dependencies:
  - name: redis
    version: "18.x.x"
    repository: https://charts.bitnami.com/bitnami
    condition: redis.enabled
EOF

helm dependency update ./handmade
ls charts/
# 预期：charts/redis-18.x.x.tgz
```

```bash
helm upgrade hand ./handmade -n demo --set redis.enabled=false
# 预期：不装 redis
helm upgrade hand ./handmade -n demo --set redis.enabled=true --timeout 180s
kubectl get pod -n demo | grep redis
# 预期：出现 redis pod
```

**`condition:` 让子 Chart 可开关**，比注释掉依赖更干净。

### 第 2 步：pre-install hook（建 schema 之类的一次性任务）

```bash
cat > templates/hook-job.yaml <<'EOF'
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ include "handmade.fullname" . }}-init
  annotations:
    "helm.sh/hook": pre-install,pre-upgrade
    "helm.sh/hook-delete-policy": before-hook-creation,hook-succeeded
spec:
  backoffLimit: 2
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: init
          image: busybox:1.36
          command: ["sh","-c","echo init ok; sleep 2"]
EOF

helm upgrade hand ./handmade -n demo
kubectl get job -n demo
# 预期：hook job 执行后按策略被删除，或短暂存在
```

| hook 时机 | 用途 |
| --- | --- |
| pre-install | 装前建库 |
| post-install | 装后初始化数据 |
| pre-upgrade | 升级前备份 |
| pre-rollback | 回滚前检查 |
| test | `helm test` 触发 |

### 第 3 步：加 helm test

```bash
mkdir -p templates/tests
cat > templates/tests/test-conn.yaml <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: {{ include "handmade.fullname" . }}-test
  annotations:
    "helm.sh/hook": test
spec:
  restartPolicy: Never
  containers:
    - name: wget
      image: busybox:1.36
      command: ["wget","-qO-","http://{{ include "handmade.fullname" . }}:{{ .Values.service.port }}/"]
EOF

helm test hand -n demo
# 预期：PASSED 或 Phase: Succeeded
```

### 第 4 步：values 分层与环境化

```bash
cat > values-prod.yaml <<'EOF'
replicaCount: 3
service:
  type: NodePort
resources:
  requests: { cpu: 100m, memory: 128Mi }
  limits:   { cpu: 500m, memory: 256Mi }
EOF

helm upgrade hand ./handmade -n demo -f values-prod.yaml
helm get values hand -n demo
# 预期：只显示用户覆盖的值（不含默认值）

helm get values hand -n demo --all | head -20
# 预期：合并后的完整值
```

**`-f` 可多次叠加，后者覆盖前者**：`-f base.yaml -f prod.yaml`。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Error: parse error ... unexpected` | 模板语法/缩进错 | `helm template` 定位行号 |
| `cannot unmarshal string into int` | 缺 `\| int` 或多余引号 | 看 render 出的值 |
| `rendered manifest is empty` | 模板全被 `{{- if }}` 排除 | `--debug` 看条件 |
| `another operation in progress` | 上次失败未清 | `helm status`、`helm rollback` |
| pod 一直 `ImagePullBackOff` | 镜像名/私仓凭据 | `kubectl describe pod` |
| upgrade 后配置没生效 | 缺 checksum 注解 | 看 pod 是否重建 |
| `dependency ... not found` | 没 `helm dependency update` | `ls charts/` |
| release 卡 `pending-upgrade` | hook 失败 | `kubectl get job`、`helm history` |

## 六、五个坑

1. **不 `helm template` 就直接 install**
   现象：语法错误在集群里才暴露。
   怎么避免：先 template，再 `--dry-run`，最后 install。

2. **手打缩进代替 nindent**
   现象：多一层少一层导致 YAML 错。
   怎么避免：`include ... | nindent 4`。

3. **值类型混用**
   现象：`replicas: "2"` 被拒。
   怎么避免：`| int`、`| quote` 显式转换。

4. **改 ConfigMap 不触发重启**
   现象：配置改了 pod 还用旧的。
   怎么避免：加 `checksum/config` 注解。

5. **在生产直接 `helm upgrade --force`**
   现象：资源被重建，短暂不可用。
   怎么避免：先 `--dry-run`，必要时才 force。

## 七、本章要点与练习

**要点**

- Chart 五件套：Chart.yaml、values.yaml、templates、charts、NOTES；
- `helm template` / `lint` / `--dry-run` 是三道闸门；
- `include` 可继续加工，`template` 不能；
- values 分层用多个 `-f`，后者覆盖前者；
- hook 管一次性任务，`condition` 管依赖开关。

**练习**

1. 用 `helm create` 生成骨架，装一遍、升级一遍、回滚一遍，记录 `helm history`。
2. 手写一个只有 Deployment+Service 的 Chart，要求改 values 能改副本数与镜像。
3. 给 ConfigMap 加 checksum 注解，验证改配置后 pod 自动滚动。
4. 加一个 pre-upgrade hook 做"备份"（echo 即可），验证执行顺序。
5. 写 `helm test` 验证服务可访问，并让它失败一次看输出。
