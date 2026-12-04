---
title: Argo Workflows：把"一堆脚本"变成可重跑的流水线
description: Argo 流水线：工作流与模板复用，DAG 与 steps 编排，参数与产物传递，重试与失败放行，失败节点定位。
date: 2025-10-22
tags: [Kubernetes,自动化,CI/CD]
---

### 起因：脚本靠 cron 人工串联，失败要手动重跑，改成流水线后要看清依赖、产物与重试

把 shell 脚本组织成可重跑的流水线，核心是把每一步声明成节点，明确节点间依赖、输入输出与失败策略。Argo 在 K8s 上按工作流定义拉起 Pod 执行步骤，支持模板复用、参数传递、产物存储与失败重试。实践中先选对编排方式表达依赖，再把小数据走参数、大文件走产物，最后约定重试与忽略失败的边界，避免一个节点卡住整条链路。

### Workflow 与 WorkflowTemplate

`Workflow` 是一次具体运行实例，包含参数、步骤定义与运行状态。`WorkflowTemplate` 是可复用的步骤模板，被多个工作流引用，类似函数定义。公共步骤（比如构建镜像、跑测试、推送产物）沉淀成模板，调用时传入参数，减少重复 YAML 与口径不一致。

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: data-pipeline-
spec:
  entrypoint: main
  templates:
    - name: main
      steps:
        - - name: prep
            template: prepare
```

模板内部定义容器镜像、命令、参数与产物；工作流实例负责传参和触发。模板变更会影响后续引用它的运行，因此公共模板要版本化评审，修改前确认调用方依赖的输入输出契约。

### DAG 与 steps 两种编排

`steps` 按列表顺序执行，同层条目可并行，适合线性流程与简单分支。`dag` 用任务依赖声明关系，通过 `dependencies` 表达谁先谁后，适合网状依赖、多分支汇聚的流程。选择方式取决于流程是线性串联还是需要显式依赖图。

```yaml
templates:
  - name: main
    dag:
      tasks:
        - name: extract
          template: extract
        - name: transform
          template: transform
          dependencies: [extract]
        - name: load
          template: load
          dependencies: [transform]
```

DAG 里注意不要形成循环依赖，否则工作流无法调度。步骤命名要稳定，节点状态与日志都按名字检索。复杂流程可分层：主 DAG 描述高层依赖，模板内部再细分小步骤。

### arguments 与 outputs.parameters 传值

小体量的结果（文件名、记录数、ID）走参数传递。上游节点把结果声明为 `outputs.parameters`，下游通过参数引用读取。参数在 Pod 结束后由工作流控制器收集，再注入下游容器。

```yaml
- name: extract
  template: extract
  outputs:
    parameters:
      - name: file
        valueFrom:
          path: /tmp/result.txt

- name: transform
  dependencies: [extract]
  template: transform
  arguments:
    parameters:
      - name: input-file
        value: "{{tasks.extract.outputs.parameters.file}}"
```

参数只适合短文本与数值，不要把大文件塞进参数。路径类结果在产物里保留，参数只传标识。参数缺失或上游失败时下游应能明确报错，而不是拿到空值继续跑。

### artifact 传递（S3/MinIO）

大文件、数据集与构建产物走 artifact，存储在 S3 兼容对象存储或 MinIO。上游把目录或文件声明为输出 artifact，下游作为输入 artifact 挂载到容器指定路径。artifact 与参数分工清楚：数据块存对象存储，元数据走参数。

```yaml
outputs:
  artifacts:
    - name: dataset
      path: /data/output
      archive:
        none: {}
```

artifact 路径在容器内是挂载目录，步骤读写按文件系统操作。存储连接信息通过相应配置引用，不在模板里硬编码密钥。流程结束后按策略清理中间产物，避免对象存储长期堆积。

### 重试与 continueOn

节点可配重试策略，限定重试次数、退避时间与可重试的失败类型。`continueOn` 用于声明即使该节点失败也继续后续流程，适用于非关键步骤。两者边界要分清：重试是同一节点再次尝试，continueOn 是把失败当作可接受结果放行。

```yaml
retryStrategy:
  limit: "3"
  backoff:
    duration: "5s"
    factor: 2
continueOn:
  failed: true
```

关键步骤不应随意 continueOn，否则失败被掩盖、下游拿到不完整输入。重试只用于幂等或可安全重跑的动作；非幂等写入要靠事务或去重保障。每个节点标注失败是否阻断流程，便于运行时判断。

### UI 看失败节点与日志

运行失败时先在 UI 或命令行看工作流状态，定位红色失败节点，再进入节点查看容器日志与退出码。节点输入参数、输出产物与重试记录都在详情里。常见问题是镜像拉取失败、命令退出码非零、参数路径错误或产物缺失。

| 编排方式 | 依赖表达 | 适用流程 |
| --- | --- | --- |
| steps | 列表顺序，同层并行 | 线性串联、简单分支流程 |
| DAG | dependencies 显式声明 | 多分支汇聚、网状依赖 |
| 参数传递 | outputs.parameters 引用 | 短文本、ID、计数等小数据 |
| artifact | 对象存储挂载传递 | 大文件、数据集、构建产物 |

命令行可查看工作流列表、节点状态与日志，配合 UI 做现场排查。失败节点保留 Pod 便于复现，修正后从失败节点重跑，而不是整条流水线从头再来。

工作流运行记录与模板版本对应，重跑时可指定模板版本，避免历史实例被后续模板改动影响。参数默认值在模板内声明，调用方只覆盖必要项。节点命名稳定可读，日志与产物都按节点名检索，便于在界面与命令行之间对照。

产物在节点间传递时关注大文件清理与存储占用。中间产物用完可设置保留策略，只留存最终交付物。失败节点保留容器与日志便于复现，定位后修正模板或参数，从失败节点续跑，减少整条链路重复执行的成本。

模板复用把公共步骤固化，参数与产物在模板边界声明清楚，调用方不关心内部实现。DAG 依赖避免循环，步骤失败默认阻断下游，非关键步骤才声明继续放行。流水线命名、标签与注释完整，便于在界面上检索历史运行与失败原因。

流水线接入版本控制，模板与工作流定义随代码一起评审。参数默认值与产物路径在模板文档里说明，方便新成员接入。运行历史保留必要的日志与产物周期，过期清理，避免存储被中间数据占满。

节点失败时先看是重试耗尽还是输入产物缺失，区分平台问题与流程定义问题。

参数与产物命名保持一致风格，便于模板复用与排障。失败重试只用于幂等步骤，非幂等动作要在模板里标明不能随意重跑。工作流版本与代码版本对应，方便回溯某次运行使用的定义。

流程定义评审时确认每个节点的输入产物与下游消费关系，避免悬空引用。

运行失败后优先查看节点状态与输入产物，再回溯模板定义。

节点命名清晰可读，便于在界面上快速定位失败步骤。

### 本章要点

- Workflow 是运行实例，WorkflowTemplate 沉淀可复用步骤，公共模板要稳定输入输出契约并版本化。
- steps 表达线性顺序，DAG 用 dependencies 表达网状依赖，避免循环依赖。
- 小数据走 outputs.parameters 与 arguments 引用，大文件与数据集走 artifact 存对象存储。
- retryStrategy 控制次数与退避，continueOn 决定失败是否放行，关键步骤不能默认放行。
- 排障从失败节点入手，结合日志、退出码、参数与产物定位，修正后支持从失败节点续跑。
