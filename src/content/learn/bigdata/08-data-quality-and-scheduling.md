---
title: 数据质量与调度：校验、对账与任务依赖
module: 进阶篇
summary: 讲清数据质量规则怎么落地、分层对账怎么做，以及调度 DAG 依赖、失败重跑幂等与告警分级。
minutes: 55
---

## 一、先弄懂它是什么

**数据质量不是"跑完看一眼有没有报错"，而是把业务规则变成可自动执行、可阻断、可追溯的校验，再由调度把整条链路按依赖顺序跑起来。**

一条数据链路从源到报表，任何一段出问题都会向下游扩散。质量体系要回答三个问题：什么样的数据算合格（规则）、在哪个环节拦住（执行位置）、出了问题谁在什么时间被通知（调度与告警）。调度则负责把任务组织成 DAG，保证上游就绪后下游才跑、失败能重跑、补数有顺序。

### 质量维度与可落地规则

```
完整性：关键字段空值率低于阈值；必备分区/文件存在
唯一性：主键不重复，同一业务事件只落一条
有效性：枚举值在允许集合内；数值落在合理值域（金额非负、年龄区间）
一致性：跨表关联后能匹配；同一指标口径前后一致
及时性：数据在 SLA 时间前就绪
波动性：当日总量/金额相对历史均值偏离不超过阈值（示意阈值，按业务定）
```

| 规则类型 | 校验对象 | 典型判据 | 不通过处理 |
| --- | --- | --- | --- |
| 空值率 | 主键、外键、核心度量 | 空值条数占比超阈值 | 阻断发布，回查上游 |
| 主键唯一 | 事实表/维表主键 | 重复键计数 > 0 | 阻断，定位重复批次 |
| 枚举值域 | 状态、渠道等字段 | 出现集合外取值 | 阻断或隔离到异常表 |
| 值域范围 | 金额、数量、时间 | 负值、超大值、未来时间 | 告警 + 人工确认 |
| 总量波动 | 当日条数/金额 | 偏离历史均值超阈值 | 告警复核，必要时阻断 |
| 跨表对账 | 关联表之间 | 条数、金额对不平 | 阻断下游发布 |

**判据**：规则必须绑定具体阈值与处理动作。"检查数据质量"不是规则；"支付金额空值率 > 0.1% 即阻断"才是可落地规则。阈值要结合历史波动定，不能照搬固定数字。

### 规则执行位置：入库前 vs 入库后

```
入库前（源头拦截）：在采集/接入阶段校验格式、必填、枚举
  优点：脏数据不进仓；缺点：规则有限，复杂关联校验做不了

入库后（分层校验）：ODS 后校验完整性与唯一性，DWD 后校验口径与值域，ADS 前做对账
  优点：可做跨表、跨层校验；缺点：脏数据已入库，需隔离与回滚手段
```

**边界**：入库前拦不住需要聚合对比的问题（如总量突降），这类规则必须放在入库后。关键报表发布前应有最后一道校验，不通过不发布。

### 分层对账：条数与金额逐层核对

```
源 ↔ ODS：源系统导出条数 vs ODS 落地条数，防接入丢失
ODS ↔ DWD：清洗前后条数、金额对比，记录被过滤/去重的数量与原因
DWD ↔ ADS：明细汇总 vs 报表指标，口径一致前提下条数、金额应对平
```

对账不只核对条数：金额、核心度量也要逐层累加；条数对平但金额不平，往往是单位、币种或退款口径问题，对账结果留痕便于定位差异段。

### 调度 DAG 依赖与并发控制

```
DAG：任务节点 + 依赖边，上游成功下游才触发
Sensor：等待外部条件（上游任务完成、文件到达、分区就绪）
Pool（资源池）：限制同一类任务的并发槽位，防止把集群打满
依赖配置：跨 DAG 任务依赖、定时调度、超时与重试次数
补数（backfill）：按历史日期区间批量重跑，必须遵守依赖顺序与幂等
```

Airflow 侧以 DAG 定义节点与依赖，Sensor 等待上游或外部文件，Pool 控制并发；DolphinScheduler 侧通过任务依赖关系、补数重跑机制组织流程。具体操作名与参数以当前版本文档为准。

### 失败重跑与幂等配合

```
任务可重跑的前提：同一输入跑多次结果相同（幂等）
  写入先清目标分区再写；中间结果可覆盖；外部调用带幂等键
重试只覆盖临时性失败（抖动、超时）；数据本身错误重试无意义，需人工介入
补数按日期区间串行或受控并发，避免上游未补齐就触发下游
```

**判据**：任务失败重跑后结果翻倍，说明写入不是幂等；重试十次仍失败，通常不是临时故障，应停止重试转人工排查。

### 告警分级与值班

```
P0：核心报表断流、对账不平、数据错误对外可见 → 立即电话/呼叫值班
P1：非核心任务延迟、单规则告警 → 工作时间内处理
P2：预警性波动、可延后修复 → 工单跟踪
告警要有明确责任人和升级路径，避免告警泛滥导致关键告警被忽略
```

## 二、动手：一组 SQL 质量校验 + Airflow DAG 骨架

示意：SQL 以 Hive/Spark SQL 方言为基线；Airflow DAG 需要 Airflow 运行环境，连接与集群任务按实际替换，参数名以当前版本文档为准。

```sql
-- 质量校验 SQL：基于 dwd_order_item_di，按业务日期分区
-- 1) 主键唯一：重复订单明细行计数应为 0
SELECT order_id, item_id, count() AS cnt
FROM dwd_order_item_di
WHERE dt = '${biz_date}'
GROUP BY order_id, item_id
HAVING count() > 1;
-- 2) 核心字段空值率：pay_amount 为空的占比
SELECT count() AS total,
       count_if(pay_amount IS NULL) AS null_cnt,
       count_if(pay_amount IS NULL) * 1.0 / count() AS null_ratio
FROM dwd_order_item_di
WHERE dt = '${biz_date}';
-- 3) 枚举值域：order_status 必须在允许集合内
SELECT order_status, count() AS cnt
FROM dwd_order_item_di
WHERE dt = '${biz_date}'
  AND order_status NOT IN ('PAID', 'CANCELLED', 'REFUNDED', 'PENDING')
GROUP BY order_status;
-- 4) 值域范围：支付金额不应为负
SELECT count() AS negative_cnt
FROM dwd_order_item_di
WHERE dt = '${biz_date}' AND pay_amount < 0;
-- 5) 跨层对账：DWD 当日支付金额 vs DWS 汇总金额
SELECT 'dwd' AS layer, sum(pay_amount) AS amt
FROM dwd_order_item_di
WHERE dt = '${biz_date}' AND order_status = 'PAID'
UNION ALL
SELECT 'dws' AS layer, sum(pay_amount) AS amt
FROM dws_city_pay_1d
WHERE dt = '${biz_date}';
```

```python
# dq_pipeline_dag.py（示意）：extract → transform → check → publish
from datetime import datetime, timedelta
from airflow import DAG
from airflow.operators.python import PythonOperator
from airflow.sensors.external_task import ExternalTaskSensor

default_args = {
    "owner": "data-team",
    "retries": 2,
    "retry_delay": timedelta(minutes=10),
    "pool": "data_etl_pool",
}
def extract(**context):
    biz_date = context["ds"]
    print(f"extract ODS partition {biz_date}")

def transform(**context):
    biz_date = context["ds"]
    print(f"transform to DWD partition {biz_date}")

def quality_check(**context):
    biz_date = context["ds"]
    # 任一阻断规则不通过则抛异常终止下游；示意实现
    print(f"run DQ checks for {biz_date}")

def publish(**context):
    biz_date = context["ds"]
    print(f"publish ADS partition {biz_date}")

with DAG(
    dag_id="dq_order_pipeline",
    default_args=default_args,
    schedule="0 3 * * *",
    start_date=datetime(2026, 11, 30),
    catchup=False,
    max_active_runs=1,
) as dag:

    wait_upstream = ExternalTaskSensor(
        task_id="wait_ods_ready",
        external_dag_id="ods_ingest",
        external_task_id="ods_done",
        mode="reschedule",
        poke_interval=300,
    )

    t_extract = PythonOperator(task_id="extract", python_callable=extract)
    t_transform = PythonOperator(task_id="transform", python_callable=transform)
    t_check = PythonOperator(task_id="quality_check", python_callable=quality_check)
    t_publish = PythonOperator(task_id="publish", python_callable=publish)

    wait_upstream >> t_extract >> t_transform >> t_check >> t_publish
```

```bash
# 示意：在 Airflow 环境中补数（命令以当前版本文档为准）
# airflow dags backfill dq_order_pipeline -s 2026-11-28 -e 2026-11-29
```

**观察点**：DAG 图上依赖边应为 `wait_ods_ready → extract → transform → quality_check → publish`；人为让 `quality_check` 读到不通过规则抛异常，`publish` 不应被触发，且 `max_active_runs=1` 保证同日不会并发跑两份。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 报表数据突然为空 | 上游分区未就绪，下游被 Sensor 等待或误触发 | 上游任务状态、分区就绪标记、Sensor 日志 |
| 重跑后条数翻倍 | 写入非幂等，旧分区未清理 | 写入模式、目标分区是否先清后写 |
| 条数对平但金额不平 | 单位/币种/退款口径不一致 | 金额字段单位、汇率、退款扣减规则 |
| 任务频繁重试仍失败 | 数据本身错误，非临时抖动 | 报错内容、规则阻断信息，停止重试转人工 |
| 集群资源被打满 | 并发任务过多未受池限制 | Pool 并发槽位、同时运行的 DAG 数 |
| 核心告警被淹没 | 告警未分级，预警与故障同级 | 告警分级规则、值班升级路径 |
| 补数后下游口径错乱 | 补数未按依赖顺序，上游未补齐 | 补数区间、依赖边、重跑顺序 |

## 四、五个坑

1. **只在任务结束后人工看结果**：规则没自动化，问题靠人眼发现，必须把校验写成可阻断的任务节点。
2. **校验全部放在发布前**：上游脏数据一路带到 ADS 才发现，排查链路长，应分层设校验点。
3. **任务不做幂等就允许重跑**：失败重试与补数直接叠加重复数据，写入先清后写、外部调用带幂等键。
4. **所有告警一个级别群发**：关键故障被预警邮件淹没，必须分级并配值班升级路径。
5. **Sensor 无限等待不设超时**：上游长期不就绪时任务卡住占资源，需配超时与超时告警。

## 五、检查清单

```text
[ ] 核心字段有空值率、主键唯一、枚举值域规则，阈值与动作明确
[ ] 入库前拦截格式问题，入库后做跨表与跨层对账
[ ] 源-ODS、ODS-DWD、DWD-ADS 三层条数与金额对账留痕
[ ] DAG 依赖边完整，Sensor 等待上游就绪，并发受 Pool 控制
[ ] 写入幂等可重跑，补数按依赖顺序执行
[ ] 告警按 P0/P1/P2 分级，责任人与升级路径明确
[ ] 阻断规则不通过时下游发布不会被触发
```
