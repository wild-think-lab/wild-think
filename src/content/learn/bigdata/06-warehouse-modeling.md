---
title: 数仓建模：维度设计、缓慢变化维与口径一致
module: 进阶篇
summary: 讲清数仓分层职责、星型雪花取舍、SCD 缓慢变化维实现思路，以及同一指标只能有一个口径。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「bigdata」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

数仓建模解决的不是怎么存数据，而是同一份业务事实在不同报表里算出来必须是同一个数。业务库按应用事务设计，表结构跟着页面和接口走；直接把业务明细搬到查询层，会出现口径打架：同一个销售额，订单表按下单时间算，支付表按支付时间算，退款是否扣减各报表不一致。建模的核心动作是把事实（可度量的业务事件）和维度（描述事件的上下文）拆开，分层沉淀，让指标在统一口径上被复用。

### 分层与每层职责

ODS 贴源层原样接入业务库、日志、CDC，保留原始字段与时间戳，不做业务清洗。DWD 明细层清洗、规范化、去重、退化维度展开，一行对应一条最细业务事件。DWS 汇总层按主题域加常用维度预聚合，沉淀公共汇总指标。ADS 应用层面向具体报表、大屏、接口，从 DWS/DWD 取数做最终加工。判据：ODS 允许脏数据和重复，只负责接得住；DWD 才做清洗和口径规范化；跨报表复用的聚合放 DWS，只服务单一报表的加工放 ADS。把清洗逻辑堆到 ADS，等于每个报表各洗一遍，口径必然漂移。

### 星型与雪花模型的取舍

星型模型是事实表加反范式维度表，维度字段冗余在一张表，Join 次数少，查询路径短，列存引擎对宽维度表友好；雪花模型把维度拆成多级关联，规范化存储，冗余低、更新一致，但 join 链长，分析场景查询代价高。分析型数仓主流选择星型；雪花化通常只在维度层级确实庞大、冗余更新成本高时才做。选型看查询模式与存储代价：以分析查询为主走星型，维度层级复杂且存储敏感才考虑雪花。

### 事实表粒度与三种类型

事实表一行等于一个业务事件的最细粒度，例如订单明细行粒度（order_id 加 item_id），而不是订单粒度；粒度定粗后续无法向下钻取，定细则可向上聚合。退化维度是直接放在事实表里的维度标识（如订单号、渠道编码），不单独建维度表，用于过滤分组回溯。事实表常见三种类型：事务事实表记录一次性发生的业务事件（下单、支付），随事件追加；周期快照事实表按固定周期记录状态（日库存、账户余额）；累积快照事实表跟踪一个流程跨多节点的状态（订单从下单到发货到签收的各时间点）。度量值分可加、半可加、不可加：金额可跨时间加，库存余额只能按维度加、不能跨时间加。

### 缓慢变化维 SCD：维度属性变了怎么留历史

SCD1 覆盖：直接更新，不保留旧值，适用错误修正、不影响历史分析的属性（如联系人电话），实现代价最低但无历史。SCD2 拉链：保留历史版本，每行带生效/失效时间与当前标记，适用需要按历史状态分析的属性（用户所属渠道、商品类目变更），代价是维表膨胀与关联区间匹配。SCD3 保留：只留旧值与新值两列，不保留完整历史，适用只关心上一版与当前的少数属性。拉链表每行带 start_date、end_date、is_current；新值到来时把旧版本行置为失效，插入新版本行；按事件时间关联时，用事件时间落在生效区间匹配版本。

### 维度一致性与指标口径文档化

原子指标是不可再拆的度量，如支付金额、下单笔数，只有一个定义；派生指标是原子指标加时间周期加维度加修饰词，如近 7 天各城市支付金额。同一指标在全仓只能有一个口径定义：时间锚点（下单/支付/完成）、是否扣退款、币种与汇率、去重规则。口径变更必须走评审，新旧口径并存期明确标注。维度一致性要求同一实体在各主题域用同一套维度表与同一套取值口径，避免用户维表在订单域和流量域各建一份、渠道编码对不上。口径统一靠规范和元数据，不靠每个报表自己写 SQL 时注意；原子指标在 DWS 沉淀一次，ADS 只做组合和展示。发现两个同名指标数值不一致，先查是否各自在明细层重复定义了计算逻辑。

### 事实不可变与重跑幂等

事实表写入后不做原地更新；修正通过追加更正记录或分区重跑实现。重跑某分区时先清旧分区再写新分区，保证结果与跑几次无关。维表拉链可以更新状态行，但更新过程必须可追溯、可重放。判据：重跑一天数据后金额翻倍，说明写入不是幂等（append 重复叠加）；事实表出现手工 update 改历史值，说明更正流程绕过分层规范。

合格建模与按直觉建表的差别在分层、粒度、SCD 选型、口径统一与幂等：

- 合格：清洗下沉 DWD，事实表粒度明确，历史归因走 SCD2，原子指标 DWS 沉淀，分区重跑先清后写。
- 不合格：ADS 现写清洗，粒度定粗，所有变化用 SCD1，口径散落各报表 SQL，事实表原地更新。

**底线：ODS 贴源 DWD 清洗 DWS 汇总 ADS 展示；事实表先定粒度；历史变化按 SCD 类型选型；原子指标口径唯一并文档化；事实更正追加或重跑分区。**

## 二、动手：订单域 DWD 建表 + SCD2 维表拉链更新

示意：以下 SQL 以 Hive/Spark SQL 方言为基线，具体分区语法与函数名以当前版本文档为准；需要数仓集群执行。

1. 建 DWD 订单明细事实表与 DWS 城市汇总表：

事实表粒度为订单明细行；DWS 按城市加天预聚合公共指标。

```sql
-- DWD 订单明细事实表：粒度 = 订单明细行（order_id + item_id）
CREATE TABLE dwd_order_item_di (
    order_id      STRING  COMMENT '订单号（退化维度）',
    item_id       STRING  COMMENT '商品明细行号',
    user_id       STRING  COMMENT '用户 id',
    city_id       STRING  COMMENT '城市 id',
    pay_amount    DECIMAL(18,2) COMMENT '支付金额，已扣退款',
    order_status  STRING  COMMENT '订单状态枚举',
    event_time    TIMESTAMP COMMENT '事件发生时间'
)
PARTITIONED BY (dt STRING COMMENT '事件日期')
STORED AS PARQUET;

-- DWS 汇总层：按城市 + 天预聚合支付金额与笔数
CREATE TABLE dws_city_pay_1d (
    dt          STRING,
    city_id     STRING,
    pay_amount  DECIMAL(18,2),
    order_cnt   BIGINT
)
PARTITIONED BY (dt STRING)
STORED AS PARQUET;
```

2. 建 SCD2 用户维表并做拉链更新：

维表带生效、失效时间与当前标记；本次有变更的旧版本闭合，插入新版本。

```sql
CREATE TABLE dim_user_zip (
    user_id     STRING,
    city_id     STRING,
    channel     STRING,
    start_date  STRING,
    end_date    STRING,
    is_current  TINYINT
)
STORED AS PARQUET;

INSERT OVERWRITE TABLE dim_user_zip
SELECT user_id, city_id, channel, start_date, end_date, is_current FROM (
    SELECT u.user_id, u.city_id, u.channel, u.start_date,
           CASE WHEN n.user_id IS NOT NULL
                THEN DATE_SUB(n.change_date, 1) ELSE u.end_date END AS end_date,
           CASE WHEN n.user_id IS NOT NULL THEN 0 ELSE u.is_current END AS is_current
    FROM dim_user_zip u
    LEFT JOIN (
        SELECT user_id, MAX(change_date) AS change_date
        FROM ods_user_change_log WHERE dt = '${biz_date}' GROUP BY user_id
    ) n ON u.user_id = n.user_id AND u.is_current = 1

    UNION ALL
    SELECT c.user_id, c.city_id, c.channel,
           c.change_date AS start_date, '9999-12-31' AS end_date, 1 AS is_current
    FROM ods_user_change_log c
    WHERE c.dt = '${biz_date}'
) t;
```

3. 按口径核对明细层与汇总层：

明细现算与汇总取数按城市分组后金额、笔数应完全一致；不一致先比对过滤条件，再查汇总是否漏跑分区。

```sql
-- 明细层：过滤已取消订单、按支付时间锚点
SELECT city_id, SUM(pay_amount) AS pay_amount, COUNT(DISTINCT order_id) AS order_cnt
FROM dwd_order_item_di
WHERE dt = '${biz_date}' AND order_status = 'PAID'
GROUP BY city_id;

-- 汇总层：同一口径直接取预聚合结果
SELECT city_id, pay_amount, order_cnt
FROM dws_city_pay_1d
WHERE dt = '${biz_date}';
```

```bash
# 示意：在集群上按业务日期重跑当天分区（先清后写，保证幂等）
# spark-sql -f dwd_order_item_di.sql --conf hivevar:biz_date=2026-11-30
```

观察点：明细 SQL 与 DWS 汇总 SQL 按城市分组后金额、笔数应完全一致；若不一致，先比对订单状态、时间锚点、退款扣减，再查汇总层是否漏跑分区。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 同名指标在两张报表数值不同 | 明细层各自定义了计算口径 | 原子指标定义、时间锚点、退款处理规则 |
| 汇总金额比明细累加偏大 | 事实表粒度重复，一行被聚合多次 | 事实表粒度声明、明细行重复度 |
| 历史渠道归属随改新值变了 | 维表用 SCD1 覆盖，未留版本 | 维表变更记录、拉链生效区间 |
| 拉链关联查不到历史版本 | 事件时间未落在生效区间内 | start/end_date 边界、时区与日期格式 |
| 重跑分区后金额翻倍 | 写入非幂等，旧分区未清理 | 重跑前是否清分区、写入模式 append/overwrite |
| 汇总层缺某天数据 | DWS 任务失败或迟到未补数 | 调度依赖、分区就绪标记、补数记录 |
| 事实表出现手工 update | 更正流程绕过分层规范 | 变更审计、更正记录追加机制 |

## 四、五个坑

1. **在 ADS 层现写业务清洗逻辑**
   现象：每个报表各洗一遍，口径必然漂移。
   原因：清洗没有下沉到 DWD，各报表重复实现不同规则。
   怎么避免：清洗、去重、规范化统一在 DWD 完成，ADS 只做展示组合。

2. **事实表粒度定粗**
   现象：后续要拆到商品行只能重建表。
   原因：定表前没写清一行代表什么，粒度按订单而非明细行。
   怎么避免：设计前先回答一行代表什么，定细则可向上聚合。

3. **所有维度变化都用 SCD1**
   现象：需要历史归因的属性被覆盖，历史分析无法回溯。
   原因：没按属性是否影响历史决策区分 SCD 类型。
   怎么避免：影响历史归因的属性走 SCD2 拉链，无需历史的才覆盖。

4. **指标口径散落在各报表 SQL 里**
   现象：改一处漏一片，同名指标数值不一致。
   原因：没有公共原子指标层，各报表重复定义计算逻辑。
   怎么避免：先沉淀 DWS 公共汇总，再被 ADS 引用，口径变更走评审。

5. **事实表原地更新修正数据**
   现象：历史被静默改写且不可追溯。
   原因：更正绕过追加记录或分区重跑流程。
   怎么避免：更正追加记录或按分区重跑，事实表不做手工 update。

## 五、检查清单

```text
[ ] 每个事实表有明确粒度声明，度量值可加性分类清楚
[ ] DWD 完成清洗去重，ODS 保持贴源不做业务加工
[ ] 公共聚合沉淀在 DWS，ADS 只做展示组合
[ ] 需要历史归因的维度走 SCD2 拉链，生效区间与当前标记齐全
[ ] 原子指标口径唯一，时间锚点、退款规则、去重规则有文档
[ ] 分区重跑先清后写，写入可重复执行结果不变
[ ] 明细与汇总同口径核对过，差异有明确解释
[ ] 能区分事务、周期快照、累积快照三类事实表适用场景
[ ] 同一实体在各主题域共用一致维度表与取值口径
[ ] 维度层级与冗余成本评估过，星型为主、雪花按需拆分
```
