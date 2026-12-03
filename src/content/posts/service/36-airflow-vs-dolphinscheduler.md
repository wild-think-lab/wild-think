---
title: Airflow 与 DolphinScheduler：调度平台怎么选
description: 调度对比：部署形态、DAG 定义、补数依赖、权限与社区活跃；DAG 片段与 API 提交输出，需求到平台判断。
date: 2026-09-25
tags: [大数据,调度,选型]
---

### 起因：选型会上对着功能清单吵了一下午

调度评估会上两方对着功能表吵：数算子、比界面，没形成结论。真正决定日常体验的三件事没人谈清：DAG 谁维护、历史数据怎么补跑、失败任务怎么重跑。团队既有 Python 工程师，也有希望业务人员自助配任务的运营。本篇按部署形态、DAG 定义、补数依赖、权限模型与社区活跃对比，给出 DAG 片段、API 输出与需求判断表。

### 两种基因：代码即 DAG 与界面即 DAG

两者的根本差异是 DAG 的载体与维护人群：

- **Airflow**：DAG 是仓库里的 Python 文件，逻辑用代码表达，适合工程师维护、需要动态生成与复杂分支的场景；DAG 变更走 Git 评审，可追溯可回滚。
- **DolphinScheduler**：工作流在界面上拖拽定义，节点与依赖可视化，适合数据开发与运维人员配置、业务自助补数；上手门槛低，但定义存于数据库，变更不像代码那样天然可 diff。

这不是优劣，而是"谁来写、谁来改"。团队以 Python 工程师为主、DAG 需要复杂逻辑与动态拼装，偏 Airflow；团队以数据开发、运维为主，希望非工程师也能配任务，偏 DolphinScheduler。

### 架构与部署形态、高可用

部署形态直接影响运维成本：

- **Airflow**：webserver、scheduler、executor（Local/Celery/K8s）加元数据库。调度状态全部落在元数据库，scheduler 是关键组件，高可用要靠多副本加外部方案；用 K8sExecutor 时贴合已有 K8s 平台。
- **DolphinScheduler**：api、master、worker 加注册中心，master 与 worker 天然多副本，故障转移内建，不想自己解决 scheduler 高可用时默认形态更省心。

元数据库是两边共同的核心资产：Airflow 的调度历史、DolphinScheduler 的工作流定义都在库里，备份没做好等于丢掉调度历史。资源隔离上，Airflow 用 pool 与 queue 控制并发，多租户靠 namespace 加 RBAC，权限模型相对弱；DolphinScheduler 有租户、队列与 worker 分组，多团队隔离更直观。

### DAG 定义与补数、依赖

Airflow 的 DAG 是 Python 文件，依赖关系在代码里显式声明：

```python
from airflow import DAG
from airflow.operators.python import PythonOperator
from datetime import datetime

def extract():
    ...

with DAG("order_daily", schedule="@daily",
         start_date=datetime(2026, 1, 1), catchup=False) as dag:
    etl = PythonOperator(task_id="etl", python_callable=extract)
    etl.set_upstream(None)
```

补数在 Airflow 里要自己设计分区参数（`execution_date` 或 `data_interval`），用 backfill 命令或界面触发，任务逻辑必须幂等；backfill 并发打满资源时要限并发。DolphinScheduler 补数在界面选时间范围，工作流按依赖逐级补跑，操作门槛低，但任务不幂等时重复写入一样会出事。结论不变：两边都要求任务幂等，界面只是降低补数操作的门槛。

失败重跑上，Airflow 是 task 级重试（`retries`、`retry_delay`），可单任务 clear 后重跑；DolphinScheduler 支持工作流级与任务级重跑，从某个节点继续往下走，失败告警可接邮件、钉钉、企业微信。只重跑下游时，Airflow 要先理解 task 依赖图，DS 更接近"从这个节点继续"。

### API 提交任务：命令与返回输出

两个平台都开放 API，可被上游编排或运维脚本调用。下面是提交一个工作流实例的典型调用与返回。

```bash
# DolphinScheduler：先登录拿 token，再按 processDefinitionCode 启动实例
curl -s -X POST "http://ds:12345/dolphinscheduler/login" \
  -d "userName=admin&userPassword=<pwd>"
# {"msg":"login success","code":0,"token":"<jwt-token>","userInfo":{...}}

curl -s -X POST "http://ds:12345/dolphinscheduler/projects/1/executors/start-process-instance" \
  -H "token: <jwt-token>" \
  -d "processDefinitionCode=123&scheduleTime=2026-12-03 10:00:00"
# {"msg":"success","code":0,"processInstanceId":8821}
```

返回里 `code=0` 表示受理成功，`processInstanceId` 用于后续查询状态；非 0 时 `msg` 给出原因（定义不存在、参数缺失、无权限）。Airflow 侧通过 REST API 触发 DAG run，触发后用 dag_id 加 run_id 查询状态；脚本里要处理"已受理"与"执行成功"的区别，提交成功不等于任务跑完，仍要轮询实例终态。

### 社区活跃度与迁移成本

选型还要看维护生态：Airflow 出身 Airbnb，社区成熟、插件与文档丰富，K8s 生态整合深，但大 DAG 数量下 scheduler 解析开销要专门优化（DAG 序列化、少写顶层代码）。DolphinScheduler 国产社区活跃，可视化与多租户贴合国内团队，文档与插件生态相对年轻。迁移成本常被忽略：Airflow 的 DAG 是代码，迁移主要改连接与依赖，可评审；DS 的工作流定义在数据库里，迁移靠导出导入 JSON，diff 困难，要把工作流定义单独做版本备份。

### 需求到平台的判断表

| 需求 | 更合适 | 理由 |
| --- | --- | --- |
| 工程师为主，DAG 含复杂分支与动态生成 | Airflow | 代码表达能力强，进 Git 可评审回溯 |
| 业务数据人员自助配任务，少写代码 | DolphinScheduler | 界面拖拽，上手门槛低，租户隔离直观 |
| 不想自行解决调度器高可用 | DolphinScheduler | master/worker 多副本与故障转移内建 |
| 已有成熟 K8s 平台，任务容器化执行 | Airflow | K8sExecutor 贴合集群调度与资源隔离 |
| 多团队共用平台，需要队列与权限分组 | DolphinScheduler | 租户、队列、worker 分组模型更直接 |
| 工作流定义需要代码评审与变更追溯 | Airflow | DAG 即文件，配合 Git 流程可 diff |

两个平台并不互斥：很多团队批处理核心链路用 Airflow（DAG 进 Git、CR 评审），业务自助补数用 DolphinScheduler，实时链路交给 Flink；告警统一收口到一个入口，不要散在各自平台。两者都是分钟级调度，秒级需求另选 K8s CronJob 加队列；都不是流处理框架，实时计算不要塞进批调度。

### 本章要点

- 选型先看 DAG 由谁维护：工程师复杂逻辑偏 Airflow，非工程师自助配置偏 DolphinScheduler。
- Airflow 状态依赖元数据库与 scheduler，高可用需自行多副本；DS master/worker 多副本与故障转移内建。
- 补数与重跑两边都要求任务幂等，backfill 要限并发，只跑下游依赖各自理解任务图。
- API 提交只代表受理成功，实例终态仍要轮询，返回码与消息用于定位参数或权限问题。
- 多团队隔离、队列分组与界面操作偏 DS；定义评审、动态逻辑与 K8s 执行偏 Airflow。
- 调度粒度是分钟级，实时需求走流处理；工作流定义都要纳入版本备份，元数据库定期恢复演练。
