---
title: Argo Workflows 速查
summary: 提交查看重试日志命令，DAG 依赖与产物传参，参数变量、审批挂起与定时，Pending 与并发叠加排障五个坑。
group: 交付与自动化
order: 1
tags: [Argo, 工作流]
---

### 提交与查看

工作流以 YAML 提交到集群，CLI 负责提交、查看、取日志。先确认 argo CLI 指向正确的命名空间与集群，再提交流程定义。

```bash
argo submit -n argo wf.yaml                  # 提交一条工作流
argo submit -n argo wf.yaml --watch         # 提交并跟随直到结束
argo submit -n argo wf.yaml -p cmd=extract  # 覆盖参数
argo submit -n argo --from cronwf/daily-etl # 从定时工作流手动触发一次

argo list -n argo                           # 列出工作流与状态
argo get -n argo <name>                     # 看节点状态与依赖
argo get -n argo <name> -o json             # 结构化输出，便于脚本处理
argo logs -n argo <name>                    # 取整体日志
argo logs -n argo <name> -c <container>     # 取某个容器的日志
argo watch -n argo <name>                   # 跟随状态直到完成
```

`argo list` 的 STATUS 列区分 Running、Succeeded、Failed、Error、Pending；`argo get` 展开 DAG 每个节点的状态与依赖。参数 `-p` 覆盖的是 workflow 级 parameters，与模板内部参数区分开。提交前先用 `argo template validate` 一类校验（以所装版本支持的子命令为准）确认 YAML 合法。

### 重试、恢复与停止

失败后的处置分两种：整流程重跑，或只从失败节点继续。选哪种看失败节点是否有副作用、能否安全重放。

```bash
argo retry -n argo <name>       # 整个 workflow 重跑
argo resume -n argo <name>      # 从失败/挂起节点继续
argo terminate -n argo <name>   # 终止流程
argo stop -n argo <name>        # 停止流程并保留记录
```

| 命令 | 行为 | 适用 |
| --- | --- | --- |
| `retry` | 整个 workflow 从头重跑 | 流程无副作用，或需要全量重来 |
| `resume` | 只续跑失败/挂起节点 | 失败节点可安全重放，推荐优先用 |
| `terminate` | 立即终止 | 卡住或误提交，需要立刻停下 |
| `stop` | 停止并保留现场 | 保留节点与产物供复盘 |

`retry` 会重新执行已成功节点，若节点写入外部系统可能产生重复副作用；这类场景优先 `resume`。`resume` 对 suspend 审批节点同样生效，人工处理完后用它放行。

### DAG 骨架与依赖

DAG 用 `tasks` 定义节点，`dependencies` 声明前置节点，前置全部成功后当前节点才启动。`entrypoint` 指定入口模板。

```yaml
spec:
  entrypoint: main
  templates:
  - name: main
    dag:
      tasks:
      - name: a
        template: step
      - name: b
        dependencies: [a]
        template: step
      - name: c
        dependencies: [a]
        template: step
      - name: d
        dependencies: [b, c]
        template: step
```

依赖关系写成集合，`b`、`c` 都依赖 `a` 可并行，`d` 等 `b`、`c` 都完成才启动。节点模板在 `templates` 里复用，同一模板被多个 task 引用时通过参数区分。除 DAG 外还有 steps 顺序模式，需要严格串行时用 steps 写法；依赖环会导致节点永远 Pending，提交前核对拓扑无环。

### artifacts 与参数传递

节点间传数据分两类：产物（文件，走 artifact 存储）与参数（值，走内存传递）。产物需要配置对象存储后端，参数直接引用上游输出。

```yaml
# 产物输出：把容器内路径声明为 artifact
outputs:
  artifacts:
  - name: out
    path: /work/result.parquet

# 下游引用上游产物
arguments:
  artifacts:
  - name: out
    from: "{{tasks.a.outputs.artifacts.out}}"

# 参数传递
arguments:
  parameters:
  - name: date
    value: "{{workflow.creationTimestamp}}"
```

| 变量 | 取值 |
| --- | --- |
| `{{workflow.name}}` / `{{workflow.uid}}` | 流程名与唯一 ID |
| `{{inputs.parameters.x}}` | 本节点输入参数 |
| `{{tasks.<name>.outputs.parameters.y}}` | 上游节点输出参数 |
| `{{tasks.<name>.outputs.artifacts.<n>}}` | 上游节点产物 |

产物路径要在容器内确实存在，声明了不存在的文件会导致节点失败。参数引用上游未产出的值会解析为空，提交前核对节点输出声明。

### 审批挂起与定时

需要人工审批的节点用 `suspend` 模板挂起，流程停在该节点，等 `argo resume` 放行。定时触发用 CronWorkflow，配置周期与并发策略。

```yaml
  - name: approve
    suspend: {}
```

```yaml
kind: CronWorkflow
spec:
  schedule: "0 2 * * *"
  concurrencyPolicy: Forbid   # 上一次没跑完就不并发起新的
  startingDeadlineSeconds: 600
```

`concurrencyPolicy` 可选 Allow（默认并发）、Forbid（禁并发）、Replace（替换旧实例）。`startingDeadlineSeconds` 控制调度延迟上限，错过窗口不再补跑。审批节点超时未处理会一直挂起，需要配合告警盯挂起状态。

### 常用组合

```bash
# ① 流程卡住不动：先看节点状态，再分资源、镜像、依赖三类查
argo get -n argo <name>
kubectl get pods -n argo | grep <workflow>

# ② 节点失败取日志：定位失败容器，拉日志看报错
argo logs -n argo <name> -c <container>

# ③ 失败续跑：能安全重放就 resume，需要全量重来再 retry
argo resume -n argo <name>
argo retry -n argo <name>

# ④ 定时任务重复叠加：核对并发策略，必要时手动 stop 旧实例
argo list -n argo --selector cron-workflow=<name>
argo stop -n argo <old-name>

# ⑤ 交接排查：导出 JSON 与日志切片
argo get -n argo <name> -o json > /tmp/wf.json
argo logs -n argo <name> > /tmp/wf.log
```

现场顺序：先 `argo get` 看卡在哪个节点、什么状态，再决定查资源、镜像还是依赖；日志从失败节点容器取，不要在整流程日志里翻。

### 输出怎么读与判据

`argo get` 每个节点带状态标记：`Pending` 排队或等依赖、`Running` 执行中、`Succeeded` 完成、`Failed`/`Error` 失败。节点长时间 Pending 先查资源配额、亲和性与镜像拉取，再看前置依赖是否成功。

| 现象 | 首查 | 结论方向 |
| --- | --- | --- |
| Pending 不动 | 资源、亲和性、镜像 | 资源不足或镜像拉不下来 |
| artifacts 存不下 | 对象存储配置与配额 | 未配 artifactGC，或 S3 配额满 |
| 一直 Running | 超时设置 | 缺 `activeDeadlineSeconds`，异常不退出 |
| 定时实例叠加 | 并发策略 | 未设 `concurrencyPolicy` |
| 看不到日志 | Pod 回收策略 | podGC 把 Pod 删了，看归档日志 |

### 五个坑

1. **节点不配资源请求**：DAG 并发一多，Pod 因 CPU/内存配额不足卡在 Pending；每步设 `resources` 的 requests/limits。
2. **不设超时**：节点卡死时流程一直 Running，占着调度槽位；每步配 `activeDeadlineSeconds`，异常自动收尾。
3. **把业务逻辑堆进 YAML**：流程定义只编排步骤与传参，计算逻辑放在镜像里；YAML 写复杂分支难以维护。
4. **失败不接告警**：流程静默失败无人处理，关键工作流失败应接告警通道，而不是等人去刷 `argo list`。
5. **不设保留策略**：成功与失败实例长期堆积占用 etcd 与存储；配置 TTL 清理，一般成功保留短周期、失败保留长周期便于复盘，具体取值以版本文档为准。
