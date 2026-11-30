---
title: 数仓建模：维度设计、缓慢变化维与口径一致
module: 进阶篇
summary: 讲清数仓分层职责、星型雪花取舍、SCD 缓慢变化维实现思路，以及同一指标只能有一个口径。
minutes: 55
---

## 一、先弄懂它是什么

**数仓建模解决的不是"怎么存数据"，而是"同一份业务事实在不同报表里算出来必须是同一个数"。**

业务库是按应用事务设计的，表结构跟着页面和接口走；直接把业务明细搬到查询层，会出现口径打架：同一个"销售额"，订单表按下单时间算，支付表按支付时间算，退款是否扣减各报表不一致。建模的核心动作是把事实（可度量的业务事件）和维度（描述事件的上下文）拆开，分层沉淀，让指标在统一口径上被复用。

### 分层与每层职责

```
ODS 贴源层：原样接入业务库/日志/CDC，保留原始字段与时间戳，不做业务清洗
DWD 明细层：清洗、规范化、去重、退化维度展开，一行对应一条最细业务事件
DWS 汇总层：按主题域 + 常用维度预聚合，沉淀公共汇总指标
ADS 应用层：面向具体报表/大屏/接口，从 DWS/DWD 取数做最终加工
```

**判据**：ODS 允许脏数据和重复，只负责"接得住"；DWD 才做清洗和口径规范化；跨报表复用的聚合放 DWS，只服务单一报表的加工放 ADS。把清洗逻辑堆到 ADS，等于每个报表各洗一遍，口径必然漂移。

### 星型与雪花模型的取舍

| 维度 | 星型模型 | 雪花模型 |
| --- | --- | --- |
| 结构 | 事实表 + 反范式维度表，维度字段冗余在一张表 | 维度拆成多级关联，规范化存储 |
| Join 次数 | 少，事实表直接连维度 | 多，逐级关联 |
| 查询性能 | 好，关联少、易做列存裁剪 | 差，join 链长，分析场景代价高 |
| 存储冗余 | 维度有冗余 | 冗余低，更新一致 |
| 适用 | 分析查询为主的数仓 | 维度层级复杂、存储敏感的场景 |

分析型数仓主流选择星型：查询路径短，列存引擎对宽维度表友好。雪花化通常只在维度层级确实庞大、冗余更新成本高时才做。

### 事实表粒度：最细粒度原则与退化维度

```
事实表一行 = 一个业务事件的最细粒度
例：订单明细行粒度（order_id + item_id），而不是订单粒度
粒度一旦定粗，后续无法向下钻取；定细则可向上聚合

退化维度：直接放在事实表里的维度标识（如订单号、渠道编码）
不需要单独建维度表，用于过滤、分组和回溯
```

**判据**：事实表设计前先回答"一行代表什么"。粒度模糊（有的行是订单、有的行是商品）会导致聚合时重复计数。度量值必须是可加、半可加或不可加的明确类型：金额可跨时间加，库存余额只能按维度加、不能跨时间加。

### 缓慢变化维 SCD：维度属性变了怎么留历史

```
SCD1 覆盖：直接更新，不保留旧值
  适用：错误修正、不影响历史分析的属性（如联系人电话）

SCD2 拉链：保留历史版本，每行带生效/失效时间与当前标记
  适用：需要按历史状态分析（如用户所属渠道、商品类目变更）

SCD3 保留：只留旧值与新值两列，不保留完整历史
  适用：只关心"上一版"与"当前"的少数属性
```

拉链表实现思路：维表每行带 `start_date`、`end_date`、`is_current`；新值到来时把旧版本行置为失效（`end_date` = 变更前一日，`is_current = 0`），插入新版本行（`start_date` = 变更日，`is_current = 1`）。按事件发生时间关联时，用事件时间落在 `[start_date, end_date)` 区间匹配版本。

### 指标口径统一：原子指标 + 派生指标

```
原子指标：不可再拆的度量，如"支付金额""下单笔数"，只有一个定义
派生指标：原子指标 + 时间周期 + 维度 + 修饰词，如"近 7 天 各城市 支付金额"

同一指标在全仓只能有一个口径定义：
  时间锚点（下单/支付/完成）、是否扣退款、币种与汇率、去重规则
口径变更必须走评审，新旧口径并存期要明确标注
```

**边界**：口径统一靠规范和元数据，不靠"每个报表自己写 SQL 时注意"。原子指标在 DWS 层沉淀一次，ADS 只做组合和展示；发现两个同名指标数值不一致，先查是否各自在明细层重复定义了计算逻辑。

### 事实不可变与重跑幂等

```
事实表写入后不做原地更新；修正通过追加更正记录或分区重跑实现
重跑某分区时先清旧分区再写新分区，保证结果与跑几次无关
维表拉链可以更新状态行，但更新过程必须可追溯、可重放
```

**判据**：重跑一天的数据后金额翻倍，说明写入不是幂等（append 重复叠加）；事实表出现手工 update 改历史值，说明更正流程绕过了分层规范。

## 二、动手：订单域 DWD 建表 + SCD2 维表拉链更新

示意：以下 SQL 以 Hive/Spark SQL 方言为基线，具体分区语法与函数名以当前版本文档为准；需要数仓集群执行。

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

```sql
-- SCD2 用户维表：拉链结构
CREATE TABLE dim_user_zip (
    user_id     STRING,
    city_id     STRING,
    channel     STRING,
    start_date  STRING,
    end_date    STRING,
    is_current  TINYINT
)
STORED AS PARQUET;

-- 拉链更新：把已失效的旧版本闭合，再插入新版本（示意，按 dt 分区重跑）
INSERT OVERWRITE TABLE dim_user_zip
SELECT user_id, city_id, channel, start_date, end_date, is_current FROM (
    -- 旧版本：本次有变更的，闭合 end_date；无变更的保留原样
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
    -- 新版本：本次变更用户，插入当前版本
    SELECT c.user_id, c.city_id, c.channel,
           c.change_date AS start_date, '9999-12-31' AS end_date, 1 AS is_current
    FROM ods_user_change_log c
    WHERE c.dt = '${biz_date}'
) t;
```

```sql
-- 口径对比：明细层现算 vs 汇总层取数
-- 明细层：注意过滤已取消订单、按支付时间锚点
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

**观察点**：明细 SQL 与 DWS 汇总 SQL 按城市分组后金额、笔数应完全一致；若不一致，先比对过滤条件（订单状态、时间锚点、退款扣减），再查汇总层是否漏跑分区。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 同名指标在两张报表数值不同 | 明细层各自定义了计算口径 | 原子指标定义、时间锚点、退款处理规则 |
| 汇总金额比明细累加偏大 | 事实表粒度重复，一行被聚合多次 | 事实表粒度声明、明细行重复度 |
| 历史渠道归属随改新值变了 | 维表用了 SCD1 覆盖，未留版本 | 维表变更记录、拉链生效区间 |
| 拉链关联查不到历史版本 | 事件时间未落在生效区间内 | start/end_date 边界、时区与日期格式 |
| 重跑分区后金额翻倍 | 写入非幂等，旧分区未清理 | 重跑前是否清分区、写入模式 append/overwrite |
| 汇总层缺某天数据 | DWS 任务失败或迟到未补数 | 调度依赖、分区就绪标记、补数记录 |
| 事实表出现手工 update | 更正流程绕过分层规范 | 变更审计、更正记录追加机制 |

## 四、五个坑

1. **在 ADS 层现写业务清洗逻辑**：每个报表各洗一遍，口径必然漂移，清洗必须下沉到 DWD。
2. **事实表粒度定粗**：先按订单粒度建表，后续要拆到商品行只能重建，定表前先写清"一行代表什么"。
3. **所有维度变化都用 SCD1**：需要历史归因的属性被覆盖，历史分析无法回溯，按属性是否影响历史决策选 SCD2。
4. **指标口径散落在各报表 SQL 里**：没有公共原子指标层，改一处漏一片，先沉淀 DWS 公共汇总再被 ADS 引用。
5. **事实表原地更新修正数据**：历史被静默改写且不可追溯，更正应追加记录或按分区重跑。

## 五、检查清单

```text
[ ] 每个事实表有明确粒度声明，度量值可加性分类清楚
[ ] DWD 完成清洗去重，ODS 保持贴源不做业务加工
[ ] 公共聚合沉淀在 DWS，ADS 只做展示组合
[ ] 需要历史归因的维度走 SCD2 拉链，生效区间与当前标记齐全
[ ] 原子指标口径唯一，时间锚点、退款规则、去重规则有文档
[ ] 分区重跑先清后写，写入可重复执行结果不变
[ ] 明细与汇总同口径核对过，差异有明确解释
```
