---
title: 第 7 章 · Helm：把一堆 YAML 变成可发布的产品
module: 入门篇
summary: 认识 Chart 结构与 values 覆盖优先级，会预渲染模板并完成安装、升级与回滚。
minutes: 35
---

## 一、先弄懂它是什么

Helm 像菜谱加点菜系统：一个应用要部署 Deployment、Service、Ingress、ConfigMap、HPA 等七八份 YAML，多环境只是副本数、镜像版本、域名不同。Helm 把 YAML 写成模板（菜谱骨架），把差异抽成 values（点菜备注），再把一次安装记成一个 release（订单），升级和回滚都按订单版本走。Helm 只负责渲染 YAML 并按记录发布，不替代应用自身的配置中心与数据库迁移，也不保证模板渲染出的业务逻辑正确。

### Chart、release 与 values 三者分工

Chart 是 Helm 包，目录里放模板、默认值和元数据，是可安装的最小单元。release 是一次 install 或 upgrade 在集群里留下的记录，含版本号与渲染结果。values.yaml 是 Chart 自带默认参数文件，环境差异通过覆盖它实现。

### 模板渲染机制

模板是 Go 模板语法写的 YAML 骨架，渲染时把 values 填进去。以下划线开头的 _helpers.tpl 存放可复用片段，不会被渲染成独立资源。nindent、toYaml 这类函数控制缩进层级，位置写错会导致渲染结果错乱。

### values 覆盖优先级

覆盖优先级从低到高：Chart 自带 values.yaml，然后是 -f 指定的文件（多个文件时后面的覆盖前面的），最后是 --set 内联参数。values 按键逐层覆盖，列表与嵌套对象容易被整体替换；子 chart 的值必须用嵌套路径写对，装完用 get values 核对真实生效值。

### 安装升级与回滚记录

helm upgrade --install 一条命令兼顾首次安装与后续升级；release 按命名空间隔离，不同环境是不同 release。history 按版本号列出安装、升级记录与变更说明。rollback 退的是整份 manifest，包括 ConfigMap，比只换镜像更彻底；回滚后用 get manifest 与集群实际对象对比。

### 依赖子 chart 与仓库

子 chart 放在 charts/ 目录里作为依赖，其 values 用嵌套路径覆盖，例如 redis.auth.password。Chart.yaml 的 dependencies 段声明依赖名、版本与仓库地址，condition 控制是否启用；参数改了不生效多半是覆盖路径写错。

### Helm 的边界

Helm 不管理数据库 schema 迁移，不替代配置中心，也不校验业务逻辑是否正确。集群资源若被手工 kubectl edit 改过，下次 upgrade 会按 Helm 自己的 manifest 把手改内容拉平；一个应用只选一种发布路径，release 与 GitOps 控制器不要同时操作同一批资源。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| Chart | Helm 包，目录放模板、默认值和元数据，可安装最小单元 |
| release | 一次安装或升级留下的记录，含版本号与渲染结果 |
| values.yaml | Chart 自带默认参数文件，环境差异通过覆盖实现 |
| 模板 | Go 模板语法写的 YAML 骨架，渲染时填入 values |
| helm template | 只在本地渲染 YAML、不真正安装，检查输出对不对 |
| --dry-run | 模拟安装流程并打印将创建的资源，不写进集群 |
| 子 chart | charts/ 里的依赖 Chart，values 用嵌套路径覆盖 |
| _helpers.tpl | 下划线开头的复用片段，不渲染成独立资源 |

合格发布与散装 YAML 的差别在模板复用、值覆盖可核对、版本可回滚：

- 合格：先本地预渲染核对取值，values 覆盖路径正确，发布走 release 记录，出问题按版本回滚并核对 manifest。
- 不合格：不渲染直接安装，凭印象认为 -f 命中，手改集群资源，模板里放随机变化值，混用两种部署方式。

**底线：先 helm template 再 dry-run 最后安装；values 按优先级与嵌套路径覆盖；改动写回 values 不走手改；动态值固定或入注解；一个应用只走一种发布路径；回滚后核对 get manifest。**

## 二、动手：装一个自己的 Chart 并走完升级回滚

1. 确认 helm CLI 可用：

先确认版本，避免装到一半发现命令不存在。

```bash
helm version
# 预期：打印 client 版本号；提示 command not found 时先安装 helm CLI
```

能执行但访问集群失败，先核对 kubectl 当前上下文与 Helm 读到的 kubeconfig 是否一致。

2. 认识 Chart 目录结构：

先看清骨架，后面改 values 和模板时知道每个文件管什么。

```bash
ls mychart
cat mychart/Chart.yaml
# 预期：看到 apiVersion、name、version、appVersion 与可能的 dependencies 段
ls mychart/templates
# 预期：deployment.yaml、service.yaml 等模板，_helpers.tpl 不渲染成独立资源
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

helm lint 报 Chart.yaml 缺字段时，先核对 name、version、apiVersion 三项是否齐全。

3. 本地预渲染不写集群：

模板缩进和取值问题只有渲染后才暴露；先看渲染结果，确认镜像 tag、副本数、host 都对，再正式安装。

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

```bash
helm template order-api ./mychart -f values-prod.yaml
# 预期：输出渲染后的完整 YAML；逐项核对镜像版本、副本数与域名
helm install --dry-run --debug order-api ./mychart -f values-prod.yaml
# 预期：模拟安装并打印将创建的资源与取值，不写入集群
helm lint ./mychart
# 预期：列出警告或错误；有 error 先修模板再安装
```

渲染输出某段缩进错乱，回到模板检查 nindent 与 toYaml 的位置；lint 未必发现缩进问题，需亲眼看渲染结果。

4. 安装或升级 release：

upgrade --install 一条命令兼顾首次安装与后续升级；release 按命名空间隔离，不同环境是不同 release。

```bash
helm upgrade --install order-api ./mychart -f values-prod.yaml --namespace prod --create-namespace
# 预期：release 被创建或升级，STATUS 为 deployed
helm list -n prod
# 预期：列出该命名空间所有 release 及当前版本状态
helm history order-api -n prod
# 预期：按版本号列出安装、升级记录与变更说明
```

安装报镜像拉取失败，回模板核对 repository 与 tag；报 values 缺键，回 values 文件补齐必填项。

5. 回滚并核对生效值与清单：

发布出问题时要能整体退回上一版；rollback 退的是整份 manifest，包括 ConfigMap，比只换镜像彻底。

```bash
helm rollback order-api 3 -n prod
# 预期：回到第 3 次修订对应的整份 manifest，状态恢复 deployed
helm get values order-api -n prod
# 预期：当前实际生效的参数值，核对 -f 覆盖是否命中
helm get manifest order-api -n prod
# 预期：当前实际部署到集群的 YAML 清单
```

回滚后行为仍不对，用 get manifest 与集群实际对象对比，确认没有被手工编辑过。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| install 报 YAML 缩进错误 | 模板 nindent/toYaml 位置写错，渲染后缩进错乱 | helm template 单独输出该文件，检查缩进层级 |
| 渲染出的镜像 tag 仍是默认值 | values 没覆盖到，子 chart 默认值还在生效 | get values 看当前值，核对 -f 文件与嵌套路径 |
| upgrade 后资源被打回原样 | 之前手工 edit 改过，Helm 按自己的 manifest 覆盖 | get manifest 与集群实际对象 diff，改动走 values |
| 每次 upgrade 都触发全量更新 | 模板用了 now、randAlphaNum 这类每次渲染都变的函数 | 检查动态字段，改为固定值或放进注解 |
| helm list 看不到已部署应用 | 应用由 GitOps 控制器部署，release 记录不在 Helm | 查对应 GitOps 控制器的应用记录 |
| 子 chart 参数改了不生效 | 覆盖路径写错，子 chart 值要用嵌套键名 | 读子 chart values.yaml，用嵌套路径覆盖 |
| lint 报 required value 缺失 | 必填 values 没给，模板直接引用了空键 | 按报错键名在 values 文件补上，再跑 lint |

## 四、五个坑

1. **不跑 template 直接 install**
   现象：直接装进集群得到坏 YAML 或半套资源，排查时才发现模板取值错误。
   原因：模板缩进和取值问题只有渲染后才暴露，跳过预渲染等于盲装。
   怎么避免：养成先 helm template、再 dry-run --debug、最后正式安装的顺序。

2. **以为 -f 覆盖会自动合并深层对象**
   现象：嵌套对象或列表被整体替换，子 chart 值改了不生效。
   原因：values 按键逐层覆盖，子 chart 值必须用嵌套路径写对。
   怎么避免：装完用 helm get values 核对真实生效值，子 chart 用嵌套键名覆盖。

3. **用 kubectl edit 手改集群资源**
   现象：下次 upgrade 后手改内容凭空消失，资源被拉平。
   原因：Helm 只认自己渲染的 manifest，手改不在其记录内。
   怎么避免：环境差异一律写回 values 文件，走 upgrade 发布，不在集群里直接改。

4. **模板里放随时间变化的随机值**
   现象：每次 upgrade 都判定全量更新，滚动更新被反复放大。
   原因：now、randAlphaNum 每次渲染结果都不同，参与模板比对。
   怎么避免：这类值改为固定值，或放到独立注解里不参与模板比对。

5. **混用两种部署方式管同一批资源**
   现象：两份记录互相覆盖，资源反复被改，发布状态说不清。
   原因：Helm release 与 GitOps 控制器同时操作同一个 chart。
   怎么避免：一个应用只选一种发布路径，并保留对应那一份历史记录。

## 五、检查清单

```text
[ ] 能说清 Chart、release、values 三者的分工
[ ] 认识 Chart.yaml、values.yaml、templates/ 与 _helpers.tpl 的位置
[ ] 会用 helm template 在本地预渲染并检查镜像 tag、副本数与 host
[ ] 知道 values 覆盖优先级，会用 -f 文件和 --set 传参
[ ] 会用 upgrade --install 创建或升级 release，会 list 与 history 查版本
[ ] 会用 rollback 回到历史修订，会用 get values/get manifest 核对现状
[ ] 知道手改集群资源会被下一次 upgrade 覆盖
[ ] 理解子 chart 值需用嵌套路径覆盖，装完核对生效值
[ ] 模板里不使用 now、randAlphaNum 等每次渲染变化的函数
[ ] 有自己的练习 chart 目录，敢改模板和 values 反复渲染验证
```
