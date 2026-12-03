---
title: 用 Helm 管发布：从手写 YAML 到可回滚的版本
description: 分环境参数覆盖、原子发布与超时、版本历史回滚、命名空间对应，评审用 diff 对比清单，附发布坑判断。
date: 2022-03-20
tags: [Kubernetes,CI/CD,发布]
---

### 起因：回滚只能靠记住上一个镜像标签

手写 YAML 管多环境发布，开发、预发、生产各存副本，改一处忘两处；升级镜像靠手改文件，回滚只能翻记录找上个标签。出问题时说不清环境现在跑哪套配置。Helm 把模板、参数和版本记录放在一起，每次升级留下可追溯记录，回滚不必重新构建。这篇讲分环境参数覆盖、原子发布、历史回滚、命名空间对应与 diff 评审；chart 模板编写另文展开。

### 分环境 values：默认值加环境覆盖

Helm 用一份模板加多份参数，避免每个环境复制整套 YAML。仓库里 `values.yaml` 放通用默认值，各环境再用独立 values 文件覆盖副本数、资源、域名与镜像标签。

```bash
helm upgrade --install web ./web-chart \
  -f values.yaml -f values-prod.yaml \
  --set image.tag=1.0.3 \
  --namespace prod --create-namespace
```

覆盖优先级从低到高：默认 `values.yaml`，环境 values 文件，命令行 `--set`。`--set` 最适合 CI 传镜像标签这类易变值，环境差异用 `-f` 文件管理。多份 `-f` 按书写顺序后者覆盖前者，合并时注意嵌套字段是整体覆盖还是逐项合并。

环境文件只写差异项，不要把默认值整份复制一遍，否则两份文件逐渐漂移。副本数、资源 requests/limits、Ingress 域名按环境区分；敏感信息不写进 values，用外部密钥管理或 SealedSecrets 注入。values 里的字段名在模板与文档间保持一致，评审时能对照每一项参数从哪来。

### upgrade --install 与 atomic：失败自动回滚

发布用 `upgrade --install`：release 已存在就升级，不存在就安装，一条命令兼容两种情况。配合 `--atomic`，升级失败时自动回滚到上一版本，避免留下半成品状态。

```bash
helm upgrade --install web ./web-chart \
  --atomic --timeout 180s -n prod
```

`--atomic` 保证失败即回滚，但要给足 `--timeout`：健康检查、滚动更新还没完成就超时，会被判定失败并回退。发布前先用 `helm template` 把渲染结果打出来检查，模板语法错误、字段缺失在部署前就能发现，不必等到集群里起失败。

升级过程中旧版本与新版本副本按滚动策略共存， readiness 探针不通过的新副本不会接流量。资源配额、镜像拉取权限、配置依赖要在发布前确认，`--atomic` 只负责失败回滚，不能补齐缺失的前置条件。CI 里先 lint 再渲染校验镜像标签，最后才执行升级。

### history 与 rollback：每次升级都是一条版本记录

Helm 最大的价值是版本可追溯。每个 release 的每次升级都记录为一个 revision，回滚直接回到指定版本，不需要重新打包构建：

```bash
helm list -n prod
helm history web -n prod
helm rollback web 3 -n prod
```

`helm history` 列出各 revision 的状态、变更时间与说明；回滚前先看历史确认目标版本是成功状态，不要回滚到一个本身失败的 revision。回滚同样是一次 release 变更，会生成新的 revision，而不是抹掉历史记录。

回滚后要确认配置与镜像都回到旧版本：如果 ConfigMap、Secret 是手工 apply 进集群、没随 release 管理，回滚 release 不会带回旧配置，这是常见的"回滚了却还是新配置"。把配置也纳入 chart 统一管理，回滚才能整体生效。历史记录保留在集群 release 元数据里，清理 release 前确认历史不再需要追溯。

### release 与 namespace：命名对应和 diff 评审

一个 release 对应一个命名空间里的一套部署，命名要和应用、环境对应清楚，避免同一应用在同一命名空间有多个 release 互相覆盖。命名约定包含应用名与环境，`helm list` 按命名空间查看时能一眼分辨。

评审阶段用 `helm diff` 插件对比当前集群状态与待渲染清单，把变更内容以 diff 形式展示，而不是只看 PR 里的 values 改动：

```bash
helm diff upgrade web ./web-chart -f values-prod.yaml -n prod
```

diff 会列出 Deployment、Service、Ingress、ConfigMap 等资源将发生的增删改，评审时重点核对镜像标签、副本数、资源限额与域名变化。模板渲染出的清单比 values 片段更能反映实际生效结果。合并前在预发环境跑一遍相同的 upgrade，确认渲染与发布行为和评审一致。

多套环境用同一 chart、不同 values，保证模板一致、差异只在参数；需要结构上不同时再拆 chart，而不是在模板里堆环境判断。release 名称、命名空间、values 文件三者对应关系写进发布文档，接手的人能从文档定位到这套部署。

chart 版本与应用版本分开管理：chart 自身有版本号，镜像标签由 values 传入；回滚 chart 版本时连同对应 values 一起回退。多环境共用同一 chart 时，先在低环境验证 chart 改动，再推到生产，避免模板变更直接影响线上。长期无人维护的旧 chart 定期清理，避免仓库里堆积用途不明的发布定义。

### 常见坑与边界

发布问题多来自值未生效、状态残留与密钥处理。values 改动没生效，常因为用了 `--reuse-values` 导致旧值优先，需要显式 `-f` 或 `--reset-values`；release 卡在 pending 状态时，先用 `helm list --pending` 查看，必要时再 `--force` 处理。Secret 不能明文进 Git 仓库，改用外部密钥系统注入。

并不是所有场景都需要 Helm：只有一套 YAML、一个环境、一人维护，直接 `kubectl apply` 更简单；团队已用 Kustomize，其 overlay 同样能覆盖多环境，不必强行替换。工具的价值是减少重复劳动，判断标准是每周改几次版本与配置，改动频繁、多环境并存，Helm 才值得引入。

引入 Helm 后也要防止模板过度抽象：为极少出现的差异写一堆条件分支，会让模板难以阅读。能在 values 里解决的差异不进模板逻辑，模板保持主干清晰。发布记录、回滚操作与变更说明纳入日常流程，出问题时先查 release 历史，而不是凭记忆判断当前版本。

### 发布问题判断表

| 现象 | 最可能原因 | 先核对的动作 |
| --- | --- | --- |
| values 改了没生效 | reuse-values 旧值优先 | 显式 -f 传环境文件或 reset-values |
| 回滚后配置仍是新的 | ConfigMap 未纳入 release | 把配置放进 chart，不手工 apply |
| upgrade 一直卡住 | 上一 release 处于 pending | helm list --pending 查看状态 |
| 评审看不出实际变更 | 只看 values 没看渲染结果 | helm diff 对比集群与待发布清单 |
| 发布中途失败留半成品 | 未开 atomic 或超时过短 | 加 --atomic 并按滚动时间设 timeout |
| 密钥进了版本库 | 密码写进 values | 改用外部密钥或 SealedSecrets |

### 本章要点

- 默认 values 加环境文件加 --set 分层覆盖，敏感信息不进 values 仓库
- upgrade --install 兼容新装与升级，--atomic 失败自动回滚，超时按滚动更新预留
- 每次升级是一条 revision，history 确认目标版本后 rollback，配置要随 release 管理
- release 与命名空间按应用环境对应，helm diff 在评审展示真实增删改
- 发布前 template 渲染校验，CI 先 lint 再部署
- 单环境单人维护可直接 apply，多环境频繁改版本才值得上 Helm
