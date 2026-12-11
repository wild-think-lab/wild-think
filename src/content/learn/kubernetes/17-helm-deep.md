---
title: 第 17 章 · Helm 深度定制：从零手写一个 Chart
module: 进阶篇
summary: 手写 Chart 模板、复用片段、子依赖与 hooks，会本地验证并打包推送到仓库。
minutes: 50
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

## 一、先弄懂它是什么

把 Helm Chart 想成一份可参数化的部署图纸：values 填参数，templates 是渲染模板，helpers 放复用片段，Chart.yaml 记版本与依赖。同一份 Chart 传不同 values 产出开发、测试、生产三套清单，升级与回滚围绕 release 展开。本章讲手写 Chart 的模板技巧与本地验证，Chart/release/values 的基础分工与 upgrade/rollback 流程另有章节。

一句话定义：本章讲 `Chart.yaml`/`values.yaml`/`templates` 骨架、`_helpers.tpl` 的 `define`/`include` 与命名模板、`range`/`with`/`toYaml | nindent` 渲染坑、`values.schema.json` 校验、`helm template --debug` 离线渲染、hooks 与 `helm test`、子 chart 的 `condition`/`tags` 控制。边界：不重复基础概念与升级回滚流程。

### Chart 目录骨架与文件分工

一个 Chart 根目录下：`Chart.yaml` 写 apiVersion、名称、版本与依赖；`values.yaml` 存默认参数；`templates` 放清单模板；`_helpers.tpl`（下划线开头不渲染）放复用片段；`charts` 放子 chart；`values.schema.json` 约束参数类型与取值。`templates/NOTES.txt` 是安装后提示文本。新增资源就是在 templates 加模板、在 values 补默认值。

### values 分层与模板取值

values 分三层：Chart 默认 `values.yaml`、父 chart 传下的值、安装时 `--set`/`-f` 覆盖，优先级从低到高。模板用 `.Values.xxx` 取值，缺省给默认：`.Values.replicaCount | default 1`。嵌套值用点路径，列表对象按结构遍历。values 不放密钥明文，敏感值走 Secret 模板或外部注入。

### 命名模板 define/include 与 helpers

`define` 在 helpers 定义可复用片段，`include` 在模板里引用并传入上下文。命名模板用于资源名、标签、选择器等重复片段；标签与选择器必须用同一模板生成，避免手写不一致选不到 Pod。`include` 可套 `trim`、`quote` 处理输出。helpers 下划线开头不被渲染，复用片段集中放这里。

### 流程函数与渲染坑

`range` 遍历列表或对象，`with` 改变当前上下文 `.`，离开块后恢复；`toYaml` 把对象转 YAML 片段，常配 `nindent` 补缩进。常见坑：`with` 块内取不到外层 `.Values`，需先存变量；`toYaml` 缩进不对，用 `nindent` 指定相对缩进。渲染前先 `helm template` 看最终清单，缩进与空值问题在离线阶段暴露。

### schema 校验与离线渲染

`values.schema.json` 用 JSON Schema 约束参数类型、范围与必填项，install/upgrade 前校验，不合规则报错。`helm template` 本地渲染清单不连集群，`--debug` 打印取值与模板过程。离线渲染是主要验证手段：先 template 核对结构，再装测试 release 验证行为，最后打包推送。

### hooks、test 与子 chart 控制

Helm hooks 在 release 生命周期特定节点执行（安装前、升级后、删除前），用注解标注，适合初始化迁移。`helm test` 跑 Chart 定义的测试 Pod 验证部署后行为。子 chart 经父 chart `dependencies` 引入，用 `condition` 或 `tags` 控制启用；父 values 可覆盖子 chart 默认值。子 chart 暴露参数要在文档写清。

## 二、动手：从零写出并发布自己的 Chart

1. 建 Chart 骨架并填 Chart.yaml：

用 `helm create` 起骨架，再按需要删改模板与默认值。

```bash
helm create myapp   # 生成 values.yaml、templates、_helpers.tpl 等标准结构
helm lint myapp     # 检查 Chart 结构与 values 无报错
```

```yaml
# Chart.yaml 片段
apiVersion: v2
name: myapp
version: 0.1.0
type: application
```

2. 写 values 与 Deployment 模板：

默认参数放 values，模板用 `.Values` 取值并给默认。

```yaml
# values.yaml
replicaCount: 2
image:
  repository: registry.example.com/myapp
  tag: "1.0"
  pullPolicy: IfNotPresent
service:
  port: 8080
```

```yaml
# templates/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "myapp.fullname" . }}
spec:
  replicas: {{ .Values.replicaCount }}
  selector:
    matchLabels:
      app: {{ include "myapp.name" . }}
  template:
    metadata:
      labels:
        app: {{ include "myapp.name" . }}
    spec:
      containers:
      - name: app
        image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
        ports:
        - containerPort: {{ .Values.service.port }}
```

3. 在 helpers 里定义命名模板：

资源名与标签用同一模板生成，保证选择器一致。

```yaml
# templates/_helpers.tpl
{{- define "myapp.name" -}}
{{- .Chart.Name | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "myapp.fullname" -}}
{{- include "myapp.name" . }}-{{ .Values.replicaCount | quote | trim }}
{{- end }}
```

```bash
helm template myapp ./myapp --debug   # 本地渲染清单，核对名称、标签与缩进
```

4. 加 schema 校验与离线渲染：

用 JSON Schema 约束参数，template 离线核对最终清单。

```json
{
  "type": "object",
  "required": ["replicaCount"],
  "properties": {
    "replicaCount": { "type": "integer", "minimum": 1, "maximum": 20 }
  }
}
```

```bash
helm template myapp ./myapp -f values-prod.yaml
# 预期：覆盖值渲染出生产清单；类型不符被 schema 拦下
```

5. 配 hooks、test 与子 chart：

hooks 做初始化，test 验证行为，子 chart 用 condition/tags 开关。

```yaml
# templates/test-connection.yaml（helm test 用）
apiVersion: v1
kind: Pod
metadata:
  name: "{{ include "myapp.fullname" . }}-test"
  annotations:
    "helm.sh/hook": test
spec:
  containers:
  - name: test
    image: busybox
    command: ["wget", "-qO-", "http://myapp:8080/healthz"]
  restartPolicy: Never
```

```bash
helm install demo ./myapp
helm test demo
# 预期：test Pod 跑通；子 chart 在 dependencies 里按 condition 或 tags 启用
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 渲染出的清单缺字段或缩进乱 | `with` 丢外层上下文，或 `toYaml` 缺 nindent | template --debug 看取值，核对上下文与缩进函数 |
| 选择器选不到 Pod | 标签与选择器模板不一致 | 核对 helpers 命名模板，两边用同一 include 生成 |
| values 类型错误没被拦 | 缺 values.schema.json 或规则过松 | 补 schema 类型与取值范围，lint 复核 |
| 装到集群才发现清单错误 | 没先做离线渲染 | 先 helm template 核对结构，再 install 测试 release |
| 子 chart 未按预期启用 | condition/tags 未配或值不匹配 | 查 dependencies 开关与父 values 覆盖 |
| hook 一直不退出卡住发布 | hook 容器缺退出条件或命令错 | 看 hook Pod 日志与注解类型，修正命令 |
| 同名资源被 Chart 覆盖 | fullname 模板未含区分信息 | 核对命名模板包含 release/Chart 信息 |

## 四、五个坑

1. **模板里硬编码环境差异**
   现象：同一 Chart 换环境要改模板，参数散落在清单里。
   原因：没把差异抽进 values，模板与配置混写。
   怎么避免：环境参数进 values 与覆盖文件，模板只取参数不写死。

2. **with 块内引用外层 Values**
   现象：块内取值为空，渲染出默认或缺失字段。
   原因：`with` 改变当前上下文，外层 `.Values` 取不到。
   怎么避免：进入 with 前把外层值存入变量，块内引用变量。

3. **标签和选择器手写两份**
   现象：Deployment 起了 Pod 但 Service 选不到。
   原因：标签与选择器字符串不一致，没有共用模板。
   怎么避免：标签与选择器都走 helpers 命名模板，一处定义两处引用。

4. **跳过离线渲染直接装集群**
   现象：缩进、空值、函数错误在集群上才暴露。
   原因：把 install 当成第一步验证。
   怎么避免：先 `helm template` 核对清单，再装测试 release 跑 helm test。

5. **子 chart 配置不透明**
   现象：父级不知道能覆盖哪些参数，默认值改不动。
   原因：子 chart 暴露项未文档化，依赖开关未说明。
   怎么避免：写清子 chart 可调参数，condition/tags 开关在 Chart 注释说明。

## 五、检查清单

```text
[ ] Chart 骨架含 Chart.yaml、values.yaml、templates 与 _helpers.tpl
[ ] 默认参数集中在 values，模板取值带 default，密钥不明文入 values
[ ] 复用片段用 define/include 定义在 helpers，下划线文件不被渲染成清单
[ ] 资源名、标签、选择器由同一命名模板生成，避免手写不一致
[ ] range/with/toYaml 用法清楚，with 外层值先存变量，YAML 片段带 nindent
[ ] 配了 values.schema.json 约束类型、范围与必填，lint 通过
[ ] 手写 Chart 先 helm template --debug 离线核对清单结构
[ ] hooks 注解类型正确，hook 容器能正常退出不卡发布
[ ] helm test 定义测试 Pod，安装后能跑通行为验证
[ ] 子 chart 通过 condition/tags 控制启用，暴露参数写清文档
```
