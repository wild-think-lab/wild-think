---
title: 第 11 章 · 数据库与中间件慢在哪：连接、语句、存储三层拆
module: 进阶篇
summary: 数据库慢从来不是一个原因，这一章把"连接层 / 语句层 / 存储层"拆开，每一层给出可验证的判据。
minutes: 50
---

## 一、先弄懂它是什么

一条 SQL 慢，可能慢在四个完全不同的地方：

| 层 | 慢在哪 | 典型表现 |
| --- | --- | --- |
| 连接层 | 连接池耗尽、建连慢、网络 RTT | 应用报"获取连接超时"，DB 端 CPU 不高 |
| 语句层 | 没走索引、锁等待、执行计划选错 | 单条 SQL 慢、`EXPLAIN` 显示全表扫 |
| 存储层 | 磁盘 IO、redo/binlog 刷盘、主从延迟 | `iowait` 高、`show slave status` 的 Seconds_Behind |
| 中间件层 | Redis 大 key/热 key、MQ 积压、ES 慢查询 | 单点 CPU 打满、队列长度持续上涨 |

排障顺序应按"离应用最近"的方向走：应用侧指标（连接池、超时率）→ DB 侧活动会话 → 存储侧 IO → 复制/中间件。

## 二、动手：每一层的入口命令

```bash
# 1) 连接层：连接池满没满、DB 侧连接数是否打顶
ss -tn state established '( dport = :3306 )' | wc -l
mysql -e "SHOW STATUS LIKE 'Threads_connected'; SHOW VARIABLES LIKE 'max_connections';"

# 2) 语句层：当前在跑什么、谁在等锁
mysql -e "SELECT id,user,time,state,LEFT(info,80) FROM information_schema.processlist ORDER BY time DESC LIMIT 10;"
mysql -e "SELECT * FROM performance_schema.events_statements_current LIMIT 5;"   # 8.0+，看具体语句耗时
mysql -e "SELECT * FROM performance_schema.data_locks LIMIT 10;"                # 8.0 锁视图；5.7 用 innodb_locks
mysql -e "EXPLAIN SELECT ...;"                                                  # 确认是否走索引、估算行数是否离谱

# 3) 存储层：IO 与刷盘
iostat -x 1 5 | grep -E 'Device|nvme|sda'     # %util、await、r/s w/s
vmstat 1 5                                    # wa 列持续高说明在等 IO

# 4) 复制与中间件
mysql -e "SHOW REPLICA STATUS\G" | grep -E 'Running|Seconds_Behind|Last_Error'   # 8.0.22+；老版本用 SHOW SLAVE STATUS
redis-cli --bigkeys                            # 找大 key（会扫全库，业务低峰跑）
redis-cli info commandstats | sort -t= -k2 -rn | head   # 找调用量最高的命令
```

Redis 与消息队列的判断要点很集中：

- Redis：**单线程**，一个大 key 的 `DEL` 或 `HGETALL` 就能堵住整个实例。热 key 会把单分片 CPU 打满（`INFO` 看 `used_cpu_sys` 与 QPS 分布）。
- MQ：**堆积先看消费者**（消费 TPS 是否下降、是否有死信、是否被流控），不要一上来就扩分区。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 应用报"获取连接超时"，DB CPU 低 | 连接池太小 / 有慢 SQL 占住连接不释放 | 连接池活跃数、processlist 里长事务 |
| 单条查询突然从 5ms 变 500ms | 索引失效（数据量涨、统计信息过期、函数包了字段） | `EXPLAIN` 的 type 与 rows、是否有 `LIKE '%x%'` |
| 大量 `lock wait timeout` | 长事务 / 批量更新未分批 / 隔离级别过高 | `data_locks` 里的等待链、慢事务的 SQL |
| 写入变慢但读正常 | redo 刷盘瓶颈 / 磁盘写满 / 双写复制 | `iostat` 的 w_await、磁盘剩余空间 |
| 从库数据落后且持续增长 | 大事务、单线程回放、从库 IO 不足 | `Seconds_Behind`、relay log 位置是否推进 |
| Redis 某分片 CPU 100% | 热 key / 大 key / 慢命令（keys、hgetall） | `--bigkeys`、`commandstats`、客户端分布 |
| 消息队列堆积 | 消费者挂了或变慢 | 消费 TPS、消费线程数、是否有死信队列 |

## 四、五个坑

1. **只看平均耗时**：P99 才是用户感知。平均值被大量快请求稀释，慢的那 1% 永远看不见。
2. **`EXPLAIN` 只看 type 不看 rows**：`ref` 也可能是 100 万行回表。要结合 `rows` 与 `filtered`。
3. **在业务高峰跑 `redis-cli --bigkeys`**：全库 SCAN，会拖慢实例。低峰跑或改用 `--memkeys` 抽样。
4. **靠加索引解决一切**：索引过多会拖慢写入、占内存。先确认慢在"扫描"还是"回表"还是"锁"。
5. **忽略连接池与 DB 配置的匹配**：应用 20 个实例 × 每实例 50 连接 = 1000，`max_connections` 只有 500，打顶后全是超时。

## 五、检查清单

```text
[ ] 应用侧有连接池活跃数/等待数指标，并有超时率告警
[ ] 慢查询日志开启（阈值按业务定，一般 100~500ms），每周复盘 Top 10
[ ] 关键表的执行计划有基线，数据量增长后重新核对 rows
[ ] 长事务监控：超过 N 秒的事务告警，批量操作分批提交
[ ] 磁盘剩余空间与水位的告警早于"写不进去"
[ ] 主从延迟有监控，且区分"瞬时抖动"与"持续落后"
[ ] Redis 有 bigkey/热 key 巡检，禁用 keys/hgetall 类全量命令
[ ] MQ 堆积告警看的是"消费延迟"，不只是队列长度
```
