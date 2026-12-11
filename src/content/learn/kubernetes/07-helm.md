---
title: 第 7 章 · Helm：把一堆 YAML 变成可发布的产品（手把手）
module: 入门篇
summary: 从"为什么需要模板"讲起，剖析 Chart 目录结构，用 helm create 造一个 Chart，走通渲染预览、安装、升级、回滚与 values 覆盖顺序。
minutes: 75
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

## 一、先弄懂：Helm 解决什么问题

同一套 Deployment/Service/Ingress，测试环境副本 1、镜像 tag `test-123`、域名 `test.example.com`；生产副本 3、tag `v1.2.0`、域名 `www.example.com`。

如果复制三份 YAML，改漏一处就出事。Helm 的做法：

| 概念 | 是什么 | 类比 |
| --- | --- | --- |
| Chart | 一套模板 + 默认值 | 软件安装包 |
| `values.yaml` | 可覆盖的参数 | 安装时的选项 |
| Release | 一次安装的实例 | "我在 prod 装了一份" |
| 模板（`templates/*.yaml`） | 带 `{{ }}` 占位的 YAML | 带填空题的表格 |

**核心机制**：`templates` 里的 `{{ .Values.replicaCount }}` 被 values 渲染成具体值，最终生成普通 YAML 交给 k8s。

## 二、先弄懂：目录结构与覆盖优先级

```bash
helm create demo
tree demo 2>/dev/null || find demo -maxdepth 2 -type f
```

```
demo/
├── Chart.yaml            # 名字、版本、appVersion
├── values.yaml           # 默认值
├── templates/
│   ├── deployment.yaml
│   ├── service.yaml
│   ├── ingress.yaml
│   ├── _helpers.tpl      # 可复用片段（不渲染成资源）
│   └── NOTES.txt         # 安装后提示
└── charts/               # 依赖的子 Chart
```

**values 覆盖优先级（从低到高）**：

1. Chart 自带 `values.yaml`
2. 父 Chart 的 `values.yaml`（子 Chart 场景）
3. `helm install -f my-values.yaml`
4. `--set key=value`

`--set` 最高，但也最容易把值写错类型（`--set port=80` 是字符串，要数字用 `--set port=80` 在多数场景会转，但 `--set-string` 强制字符串）。**团队协作以 `-f` 文件为准，`--set` 只用于临时覆盖。**

## 三、动手 A：造一个自己的 Chart

### 第 1 步：生成骨架

```bash
cd ~/k8s-lab
helm create webdemo
helm lint webdemo
# 预期：1 chart(s) linted, 0 chart(s) failed
```

### 第 2 步：改 values

```yaml
# webdemo/values.yaml 关键片段
replicaCount: 2
image:
  repository: nginx
  tag: "1.27-alpine"
  pullPolicy: IfNotPresent
service:
  type: ClusterIP
  port: 80
resources:
  requests: { cpu: "50m", memory: "64Mi" }
  limits:   { cpu: "200m", memory: "128Mi" }
```

### 第 3 步：先渲染，不安装（最重要的一步）

```bash
helm template webdemo ./webdemo --namespace default > rendered.yaml
grep -E "replicas:|image:" rendered.yaml | head
# 预期：replicas: 2，image: nginx:1.27-alpine
```

**`helm template` 是 Helm 的"编译检查"**：不碰集群就能看最终 YAML，能提前发现缩进、类型、引号问题。

## 四、动手 B：安装、升级、回滚

```bash
helm install web ./webdemo -n default
# 预期：NAME: web  STATUS: deployed
helm list
# 预期：web  default  1  ...  deployed
kubectl get deploy,svc -l app.kubernetes.io/instance=web
```

### 升级

```bash
helm upgrade web ./webdemo -n default --set replicaCount=3
kubectl get deploy web-webdemo -o jsonpath='{.spec.replicas}'; echo
# 预期：3
helm history web
# 预期：REVISION 1、2 及描述
```

### 回滚

```bash
helm rollback web 1 -n default
helm history web | tail -3
# 预期：新增一条 rollback 记录
kubectl get deploy -l app.kubernetes.io/instance=web -o jsonpath='{.items[0].spec.replicas}'; echo
# 预期：2
```

**注意**：`helm rollback` 是生成一个新 revision，不是删除历史。

### 卸载

```bash
helm uninstall web
helm list
# 预期：空
```

## 五、动手 C：用 -f 分环境

```bash
cat > values-prod.yaml <<'EOF'
replicaCount: 3
image:
  tag: "1.27-alpine"
ingress:
  enabled: true
  hosts:
    - host: demo.local
      paths:
        - path: /
          pathType: Prefix
EOF
helm upgrade --install web ./webdemo -f values-prod.yaml -n default
helm get values web
# 预期：只显示你覆盖的值（user-supplied）
helm get manifest web | head -20
# 预期：最终渲染出的资源清单
```

`--install` 让"没装就装、装了就更"，适合 CI 里幂等执行。

| 命令 | 用途 | 何时用 |
| --- | --- | --- |
| `helm template` | 本地渲染 | 提交前自检、GitOps diff |
| `helm lint` | 语法与规范检查 | CI 第一步 |
| `helm install/upgrade --install` | 部署 | CD |
| `helm history/rollback` | 查看与回退 | 发布出问题 |
| `helm get manifest/values` | 看实际生效内容 | 排障"到底装了什么" |

## 六、动手 D：三个高频排障

### 1 渲染报错

```bash
helm template web ./webdemo
# 预期可能：Error: parse error at (webdemo/templates/deployment.yaml:23): ...
```

修：看行号，多数是缩进或 `{{ }}` 没闭合。

### 2 装上了但 Pod 没起

```bash
helm status web
kubectl get pod -l app.kubernetes.io/instance=web
helm get manifest web | grep -A5 image:
```

**先确认渲染出来的镜像/资源是不是你以为的**，这类问题八成是 values 没生效。

### 3 升级卡住

```bash
helm status web
# 预期：STATUS: failed 或 pending-upgrade
helm rollback web
# 若卡在 pending，需先 helm uninstall 或修 CRD/hook
```

## 七、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `values` 改了没生效 | 用了错的 `-f` 或文件名拼错 | `helm get values` 核对 |
| `--set` 类型不对 | 数字被当字符串 | 用 `-f` 或在模板里 `| int` |
| 渲染报 parse error | 缩进/占位符未闭合 | 看行号修模板 |
| Pod 镜像不是预期的 | tag 被 Chart 默认值覆盖 | `helm get manifest` |
| 升级一直 pending | hook 卡住或资源冲突 | 查 `kubectl get pods` hook，必要时 rollback |
| 卸载后资源残留 | 有 finalizer / CRD | 手工清理并检查 Chart 定义 |

## 八、五个坑

1. **不做 `helm template` 直接 install**
   现象：把渲染错误带到集群。
   怎么避免：CI 里先 `lint` + `template`。

2. **`--set` 拼长字符串**
   现象：逗号、点号被解析成层级。
   怎么避免：复杂值用 `-f` 文件。

3. **Chart 里写死 namespace**
   现象：装到别的 ns 时资源错位。
   怎么避免：用 `{{ .Release.Namespace }}`。

4. **改完 values 不升级就以为生效**
   现象：集群没变。
   怎么避免：改完必须 `upgrade`。

5. **把 secrets 明文放 values.yaml**
   现象：提交进 Git 泄漏。
   怎么避免：用 Sealed Secrets/External Secrets，或 `--set` 从 CI 变量注入。

## 九、本章要点与练习

**要点**

- Chart = 模板 + 默认值，Release = 一次安装实例。
- 覆盖优先级：默认 values < 父 Chart < `-f` < `--set`。
- `helm template` 是不碰集群的预检，必做。
- `upgrade --install` 幂等，适合流水线。
- `helm get manifest/values` 是"实际装了什么"的唯一真相。

**练习**

1. 用 `helm create` 造 Chart，改副本数与镜像，用 `template` 验证渲染结果。
2. 安装后用 `--set` 扩到 3 副本，再 `rollback` 回 2 副本，记录 `helm history`。
3. 写一份 `values-prod.yaml` 打开 ingress，用 `helm get manifest` 确认渲染正确。
4. 故意在模板里写错缩进，记录 `lint` 与 `template` 的报错差异。
