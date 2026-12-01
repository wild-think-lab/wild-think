---
title: 第 7 章 · Helm：把一堆 YAML 变成可发布的产品
module: 入门篇
summary: 认识 Chart 结构与 values 覆盖优先级，会预渲染模板并完成安装、升级与回滚。
minutes: 35
---

## 一、先弄懂它是什么

Helm 像菜谱加点菜系统：一个应用要部署 Deployment、Service、Ingress、ConfigMap、HPA 等七八份 YAML，多环境只是副本数、镜像版本、域名不同。Helm 把 YAML 写成模板（菜谱骨架），把差异抽成 values（点菜备注），再把一次安装记成一个 release（订单），升级和回滚都按订单版本走。

一句话定义：Helm 是 Kubernetes 的包管理器，用 Chart 打包模板与默认值，用 values 覆盖环境差异，用 release 记录每次安装与升级。边界：Helm 只负责渲染 YAML 并按记录发布，不替代应用自身的配置中心与数据库迁移；它也不保证模板渲染出的业务逻辑正确。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Chart | Helm 包，目录里放模板、默认值和元数据，是可安装的最小单元 |
| release | 一次 install/upgrade 在集群里留下的记录，含版本号与渲染结果 |
| values.yaml | Chart 自带的默认参数文件，环境差异通过覆盖它实现 |
| 模板（template） | Go 模板语法写的 YAML 骨架，渲染时把 values 填进去 |
| helm template | 只在本地渲染 YAML、不真正安装，用来检查输出对不对 |
| --dry-run | 模拟安装流程并打印将创建的资源，不写进集群 |
| 子 chart | 放在 charts/ 里的依赖 Chart，其 values 用嵌套路径覆盖 |

## 二、动手：装一个自己的 Chart 并走完升级回滚

**Step 1｜确认 helm CLI 可用**

为什么：后续所有命令都依赖 helm；先确认版本，避免装到一半才发现命令不存在。

```bash
helm version
# 预期：打印 client 版本号；提示 command not found 时先安装 helm CLI
```

偏差排查：能执行但访问集群失败，先核对 `kubectl` 当前上下文与 Helm 读到的 kubeconfig 是否一致。

**Step 2｜认识 Chart 目录结构与元数据文件**

为什么：先看清骨架长什么样，后面改 values 和模板时才知道每个文件管什么。

```bash
ls mychart
cat mychart/Chart.yaml
# 预期：看到 apiVersion、name、version、appVersion，以及可能的 dependencies 段
ls mychart/templates
# 预期：deployment.yaml、service.yaml 等模板文件，_helpers.tpl 以下划线开头不会被渲染成独立资源
```

```yaml
# mychart/Chart.yaml
apiVersion: v2
name: order-api
version: 0.1.0
appVersion: "1.4.2"
dependencies:
- name: redis
  version: 20.x.x
  repository: https://charts.example.com/redis
  condition: redis.enabled
```

偏差排查：`helm lint` 报 Chart.yaml 缺字段时，先核对 name、version、apiVersion 这三项是否齐全。

**Step 3｜先在本地预渲染，不写集群**

为什么：模板缩进和取值问题只有渲染后才暴露；先看渲染结果，确认镜像 tag、副本数、ingress host 都对，再正式安装。

```yaml
# values-prod.yaml
replicaCount: 3
image:
  tag: "1.4.2"
ingress:
  enabled: true
  hosts:
  - host: app.example.com
    paths: ["/"]
redis:
  enabled: true
```

覆盖优先级从低到高：Chart 自带 `values.yaml` < `-f` 指定的文件（多个文件时后面的覆盖前面的）< `--set` 内联参数。

```bash
helm template order-api ./mychart -f values-prod.yaml
# 预期：输出渲染后的完整 YAML；先逐项核对镜像版本、副本数与域名，不写入集群
helm install --dry-run --debug order-api ./mychart -f values-prod.yaml
# 预期：模拟安装并打印将创建的资源与取值，不写入集群
helm lint ./mychart
# 预期：列出警告或错误；有 error 先修模板再安装
```

偏差排查：渲染输出里某段缩进错乱，回到模板检查 `nindent` 与 `toYaml` 的位置；`lint` 未必能发现缩进问题，必须亲眼看渲染结果。

**Step 4｜安装或升级 release，查看发布记录**

为什么：`helm upgrade --install` 一条命令兼顾首次安装与后续升级；release 按命名空间隔离，同一应用在不同环境是不同 release。

```bash
helm upgrade --install order-api ./mychart -f values-prod.yaml --namespace prod --create-namespace
# 预期：release 被创建或升级，NAME 为 order-api，STATUS 为 deployed
helm list -n prod
# 预期：列出该命名空间所有 release 及当前版本状态
helm history order-api -n prod
# 预期：按版本号列出安装、升级记录与变更说明
```

偏差排查：安装报镜像拉取失败时，回模板核对 repository 与 tag；报 values 缺键时，回 values-prod.yaml 补齐必填项。

**Step 5｜回滚到历史版本，核对当前生效的值与清单**

为什么：发布出问题时要能整体退回上一版；`helm rollback` 退的是整份 manifest，包括 ConfigMap，比只换镜像更彻底。

```bash
helm rollback order-api 3 -n prod
# 预期：回到第 3 次修订对应的整份 manifest，release 状态恢复 deployed
helm get values order-api -n prod
# 预期：当前实际生效的参数值，用来核对 -f 覆盖是否命中
helm get manifest order-api -n prod
# 预期：当前实际部署到集群的 YAML 清单
```

偏差排查：回滚后行为仍不对，用 `helm get manifest` 与集群里的实际对象对比，确认没有被手工编辑过。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| helm install 报 YAML 缩进错误 | 模板里 nindent/toYaml 位置写错，渲染后缩进错乱 | `helm template` 单独输出该文件，检查缩进层级 |
| 渲染出的镜像 tag 仍是默认值 | values 没覆盖到，子 chart 默认值还在生效 | `helm get values <release>` 看当前值，核对 `-f` 文件与嵌套路径 |
| upgrade 后资源被打回原样 | 之前手工 kubectl edit 改过，Helm 按自己的 manifest 覆盖 | `helm get manifest` 与集群实际对象 diff；改动走 values |
| 每次 upgrade 都触发全量更新 | 模板里用了 now、randAlphaNum 这类每次渲染都变的函数 | 检查 templates 下动态字段，改为固定值或放进注解 |
| helm list 看不到已部署的应用 | 应用由 GitOps 控制器部署，release 记录不在 Helm 里 | 查对应 GitOps 控制器的应用记录，不要认定是没部署 |
| 子 chart 参数改了不生效 | 覆盖路径写错，子 chart 值要用嵌套键名 | 读子 chart 的 values.yaml，用 `redis.auth.password` 这类路径覆盖 |
| lint 报 required value 缺失 | 必填 values 没给，模板直接引用了空键 | 按报错键名在 values 文件补上，再跑一次 lint |

## 四、五个坑

1. **不跑 template 直接 install**：模板缩进和取值问题只有渲染后才暴露；直接装进集群会得到坏 YAML 或半套资源。养成先 `helm template`、再 `--dry-run --debug`、最后才正式安装的顺序。
2. **以为 -f 覆盖会自动合并深层对象**：values 按键逐层覆盖，列表与嵌套对象容易被整体替换；子 chart 的值必须用嵌套路径写对。装完用 `helm get values` 核对真实生效值，不要凭印象。
3. **用 kubectl edit 手改集群资源**：Helm 只认自己渲染的 manifest，下次 upgrade 会把手改内容拉平，改动凭空消失。环境差异一律写回 values 文件，走 upgrade 发布。
4. **模板里放随时间变化的随机值**：`now`、`randAlphaNum` 每次渲染结果都不同，导致每次 upgrade 都判定全量更新，滚动更新被放大。这类值应固定，或放到独立注解里不参与模板比对。
5. **混用两种部署方式管同一批资源**：Helm release 与 GitOps 控制器同时操作同一个 chart，两份记录互相覆盖，资源反复被改。一个应用只选一种发布路径，并保留对应那一份历史记录。

## 五、检查清单

```text
[ ] 能说清 Chart、release、values 三者的分工
[ ] 认识 Chart.yaml、values.yaml、templates/ 与 _helpers.tpl 的位置
[ ] 会用 helm template 在本地预渲染并检查镜像 tag、副本数与 host
[ ] 知道 values 覆盖优先级，会用 -f 文件和 --set 传参
[ ] 会用 helm upgrade --install 创建或升级 release，会 list 与 history 查版本
[ ] 会用 helm rollback 回到历史修订，会用 get values/get manifest 核对现状
[ ] 知道手改集群资源会被下一次 upgrade 覆盖
[ ] 有自己的练习 chart 目录，敢改模板和 values 反复渲染验证
```
