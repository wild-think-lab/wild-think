---
title: 第 17 章 · Helm 深度定制：从零手写一个 Chart
module: 进阶篇
summary: 手写 Chart 模板、复用片段、子依赖与 hooks，会本地验证并打包推送到仓库。
minutes: 50
---

## 一、先弄懂它是什么

上一章你用过别人做好的 Chart，像照着成品菜谱下单；这一章反过来自己当作者：把一套 Deployment、Service 写成可复用模板，把会变的地方抽成 values，把重复的名称标签收进复用片段，配套中间件作为依赖包进来，开业前先在试菜间完整做一遍。

一句话定义：手写 Chart 就是把一组 YAML 抽象成带模板、默认值、复用片段和依赖的可发布包，最后打包压缩包推到仓库供安装。边界：本章不重复安装、升级、回滚与 values 覆盖优先级，聚焦自写模板、helper、依赖、hooks 与打包发布；模板渲染出的业务逻辑是否正确，仍要靠应用自身测试保证。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Chart | 可安装的 Helm 包目录，含 Chart.yaml、values.yaml、templates/ 与依赖声明 |
| 模板（template） | Go 模板语法写的 YAML 骨架，渲染时把 values 与 Release 信息填进去 |
| _helpers.tpl | 下划线开头的复用片段文件，不会渲染成独立资源，只供其它模板 include |
| define / include | define 定义命名片段，include 在别的模板里把它取出来展开 |
| toYaml / nindent | toYaml 把对象转成 YAML 片段，nindent 补换行并按指定层级缩进 |
| 子 chart | 声明在 dependencies 里的依赖 Chart，装主 Chart 时一起拉取渲染 |
| hook | 在安装、升级前后按权重先跑或后跑的任务，典型用途是数据库迁移 |
| OCI 仓库 | 用镜像仓库协议存放 Chart 包的地方，地址形如 oci://registry.example.com/charts |

## 二、动手：从零写出并发布自己的 Chart

**Step 1｜确认前提：helm CLI 与练习目录就位**

为什么：后续渲染、校验、打包都依赖 helm；先确认版本与目录，避免写到一半命令不存在。

```bash
helm version
# 预期：打印 client 版本号；command not found 时先安装 helm CLI
mkdir -p ~/lab/order-api/templates
# 预期：练习目录与 templates 子目录创建成功
```

偏差排查：能执行 helm 但读集群报错，先核对 `kubectl config current-context`；本章前几步只做本地渲染，不连集群也能完成。

**Step 2｜写元数据与默认值文件**

为什么：Chart.yaml 声明包名、版本和依赖，values.yaml 给模板提供默认取值；先定这两份，模板才知道有哪些变量。

```yaml
# ~/lab/order-api/Chart.yaml
apiVersion: v2
name: order-api
version: 0.1.0
appVersion: "1.4.2"
dependencies:
- name: redis
  version: "19.x.x"
  repository: oci://registry.example.com/charts
  condition: redis.enabled
```

```yaml
# ~/lab/order-api/values.yaml
replicaCount: 2
image:
  repository: registry.example.com/order-api
  tag: "1.4.2"
  pullPolicy: IfNotPresent
resources:
  requests: { cpu: 100m, memory: 128Mi }
  limits: { cpu: 500m, memory: 512Mi }
redis:
  enabled: false
```

偏差排查：lint 报 apiVersion 或 name 缺失，先核对这两个文件字段；version 必须是语义化版本号，不能写成 latest。

**Step 3｜写复用片段与 Deployment 模板**

为什么：名称标签在多个资源里重复出现，收进 _helpers.tpl 改一处即可；toYaml 配 nindent 处理资源块缩进，是拼接最易出错的地方。

```yaml
# ~/lab/order-api/templates/_helpers.tpl
{{- define "order-api.fullname" -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{- define "order-api.labels" -}}
app.kubernetes.io/name: order-api
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end -}}
```

```yaml
# ~/lab/order-api/templates/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "order-api.fullname" . }}
  labels:
    {{- include "order-api.labels" . | nindent 4 }}
spec:
  replicas: {{ .Values.replicaCount }}
  selector:
    matchLabels:
      app.kubernetes.io/name: order-api
      app.kubernetes.io/instance: {{ .Release.Name }}
  template:
    metadata:
      labels:
        {{- include "order-api.labels" . | nindent 8 }}
    spec:
      containers:
      - name: api
        image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
        imagePullPolicy: {{ .Values.image.pullPolicy }}
        resources:
          {{- toYaml .Values.resources | nindent 10 }}
```

偏差排查：渲染名称为空或标签缩进错乱，回 _helpers.tpl 核对 define 名与 include 拼写；nindent 后的数字必须等于下一行的实际缩进层级。

**Step 4｜三步本地验证：lint、template、dry-run**

为什么：模板问题本地就能暴露，顺序是先静态校验、再看完整渲染、最后模拟安装；不写集群就能挡住大部分坏 YAML。

```bash
helm lint ~/lab/order-api
# 预期：报 WARNING 或 ERROR；有 error 先修模板
helm template order-api ~/lab/order-api
# 预期：打印渲染后的完整 YAML；逐项核对名称、副本数、镜像 tag 与缩进
helm install --dry-run --debug order-api ~/lab/order-api
# 预期：模拟安装并打印将创建的资源与取值，不写入集群；能看到 hook 是否被识别
```

偏差排查：lint 通过但 template 缩进错位，说明 lint 查不出层级问题，必须亲眼看渲染结果；dry-run 报键缺失，回 values.yaml 补齐必填项。

**Step 5｜加依赖、hook 任务，打包并推到 OCI 仓库**

为什么：中间件走子 chart 复用，迁移动作走 hook；最后打包 tgz 推到仓库，Chart 才能被别的环境安装。先下载依赖再打包。

```yaml
# ~/lab/order-api/templates/db-migrate-job.yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ include "order-api.fullname" . }}-migrate
  annotations:
    "helm.sh/hook": pre-install,pre-upgrade
    "helm.sh/hook-weight": "-5"
    "helm.sh/hook-delete-policy": before-hook-creation,hook-succeeded
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: migrate
        image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
        command: ["/app/migrate.sh"]
```

```bash
helm dependency update ~/lab/order-api
# 预期：按 dependencies 把子 chart 下载到 charts/ 目录
helm package ~/lab/order-api
# 预期：生成 order-api-0.1.0.tgz，文件名由 Chart.name 与 version 组成
helm push order-api-0.1.0.tgz oci://registry.example.com/charts
# 预期：压缩包推到 OCI 仓库；未登录时先做仓库登录再推送
```

偏差排查：依赖更新报仓库不可达，核对 repository 地址与网络；hook Job 一直不结束会阻塞安装，先 `kubectl get jobs` 找到失败 hook 清理，再修迁移脚本。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 渲染后 metadata.name 是空字符串 | include 的 define 名拼错，或片段未定义 | 对照 _helpers.tpl 的 define 名与模板 include 参数 |
| toYaml 输出比预期少一层缩进 | nindent 层级数字写错，YAML 嵌套错位 | `helm template` 单独看该资源，数 resources 段前空格 |
| lint 报 values 里某个键未定义 | 模板引用了 values.yaml 里不存在的字段 | 按报错键名回 values.yaml 补上，或模板用 default 兜底 |
| 升级时卡在 pre-install hook 不结束 | 迁移 Job 失败或挂起，hook 阻塞了发布 | `kubectl get jobs` 查 hook Job 状态、Pod 日志与 Events |
| charts/ 里缺子 chart，渲染报模板缺失 | 只改了 Chart.yaml 未执行 dependency update | 先跑 `helm dependency update`，再重新 template |
| 打包后覆盖了同版本旧包 | Chart.version 没递增，旧 tgz 被同名覆盖 | 每次改动先升 version，再 package 与推送 |
| dry-run 显示镜像 tag 仍为默认值 | 环境 values 未传入，或嵌套路径写错 | 核对 `-f` 文件键名，子 chart 值走嵌套路径 |

## 四、五个坑

1. **helper 片段命名随意、重复定义**：define 名没有前缀约定，多个 Chart 同名片段会互相覆盖；include 拼错时渲染出空值，资源名称为空、YAML 在 apply 阶段才报错。片段名一律带 Chart 前缀，引用前先回 _helpers.tpl 核对。
2. **toYaml 与 nindent 层级凭感觉写**：缩进少一层，YAML 嵌套关系就错位；lint 往往查不出，直到渲染后资源块挂到错误字段下。每次改完先看 `helm template` 的实际空格，不要口算缩进。
3. **把长期运行的进程放进 hook**：pre-install、pre-upgrade 里跑了不退出的服务进程，hook Job 永远运行，安装和升级都会挂起。hook 只放一次性任务（迁移、校验），常驻服务留给 Deployment。
4. **改了依赖清单却不下载**：只在 Chart.yaml 加 dependencies，没跑 dependency update，charts/ 里没有子 chart 包，本地渲染直接报模板找不到。改动依赖后先更新，再打包发布。
5. **版本号不递增就反复打包**：同一个 0.1.0 被新 tgz 覆盖，旧包和新包混在一起，回滚找不到对应版本。破坏性改动先升 version，appVersion 对应镜像版本，两者不要混用。

## 五、检查清单

```text
[ ] 能独立写出 Chart.yaml 与 values.yaml，字段名和版本号符合规范
[ ] 会用 define 在 _helpers.tpl 收名称与标签片段，用 include 在模板里复用
[ ] 理解 toYaml 与 nindent 的分工，能按正确层级拼出资源块
[ ] 会按 lint、template、dry-run 的顺序在本地验证一份模板
[ ] 会用 dependencies 声明子 chart 并跑 dependency update 下载依赖
[ ] 知道 hook 的注解、权重与删除策略，hook 任务都是一次性动作
[ ] 会用 helm package 打包 tgz，并推送到 OCI 仓库地址
[ ] 有自己的练习 Chart 目录，敢改模板和 values 反复渲染对照
```
