---
title: 中间件
en: MIDDLEWARE
desc: Redis、消息队列、搜索与网关，中间件的选型理由和踩坑口径。
order: 9
icon: layers
accent: '#e0af68'
---

## Redis 单线程为什么还这么快

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**快的根因不是"单线程"，而是内存操作 + 单线程免锁竞争 + IO 多路复用 + 高效数据结构四件事叠在一起。**

| 因素 | 作用 |
| --- | --- |
| 纯内存读写 | 命令在内存里完成，没有磁盘 IO 等待 |
| 单线程执行 | 命令在事件循环里串行处理，无线程切换、无锁竞争、无竞态 |
| IO 多路复用 | epoll/kqueue 单线程同时挂多个连接，事件就绪再处理，不空闲等 |
| 高效数据结构 | SDS、跳表、压缩列表、哈希表等，常见操作 O(1) 或 O(log n) |

**澄清口径**：Redis 6 之后网络读写和协议解析引入了多线程，但**命令执行仍然是单线程**，别被"多线程"带偏。

```bash
redis-cli ping                  # 连通性探测，返回 PONG
redis-cli info server | grep redis_version
```

**速记**：内存 + 免锁 + 多路复用 + 结构高效；单线程是手段不是原因。

## RDB 和 AOF 怎么选

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">对比</span></p>

**生产上两者一起开：混合持久化。RDB 做冷备和快速恢复，AOF 保数据安全。**

| 维度 | RDB | AOF |
| --- | --- | --- |
| 原理 | 定时做内存快照，写二进制文件 | 追加写命令日志，可重放重建数据 |
| 触发 | save/bgsave，按策略定时触发 | 写命令追加，按 appendfsync 刷盘 |
| 文件体积 | 小、紧凑 | 较大，靠重写（rewrite）压缩 |
| 恢复速度 | 快，直接加载快照 | 慢，需要重放命令 |
| 数据安全 | 两次快照之间故障会丢数据 | everysec 策略最多丢约 1 秒 |

**appendfsync 三档**：`always` 每条刷盘最安全也最慢；`everysec` 每秒刷盘（默认，平衡）；`no` 交给 OS 调度，最快也最不安全。

**混合持久化**（Redis 4.0+）：`aof-use-rdb-preamble yes`，AOF 文件前半是 RDB 全量、后半是增量命令，兼顾恢复速度与数据安全。

```bash
redis-cli config get appendonly
redis-cli config get appendfsync
redis-cli lastsave             # 上一次 RDB 快照时间
```

**速记**：RDB 快备易恢复，AOF 安全粒度细；生产开混合持久化。

## 缓存和数据库不一致怎么处理

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">场景</span></p>

**不一致只能把窗口压到最小，无法绝对消除；主流口径是先更新数据库再删缓存，配延迟双删和过期时间兜底。**

| 策略 | 问题 |
| --- | --- |
| 先删缓存再更库 | 并发读会把旧值回填缓存，脏数据停留到过期 |
| 先更库再删缓存 | 主流方案；删缓存失败会残留脏数据，需要重试 |

落地动作：

```
① Cache-Aside：读时回填，写时先更库、再删缓存，不主动"更新缓存"
② 延迟双删：更库 → 删缓存 → 短等待 → 再删一次，覆盖读请求回填旧值的窗口
③ 兜底：订阅 binlog 异步删缓存；删缓存失败入消息队列重试；key 设 TTL 最后防线
```

```python
def update_goods(goods_id: str, price: int) -> None:
    db.update_goods(goods_id, price)          # 先更新数据库
    cache.delete(f"goods:{goods_id}")          # 再删缓存
```

**避坑**：不要并发写缓存，两个写请求乱序就会留下旧值；删除失败一定要有重试链路。

**速记**：先库后删缓存，延迟双删压窗口，binlog 兜底，TTL 收尾。

## 消息队列重复消费和顺序怎么保证

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">场景</span></p>

**重复消费靠消费者幂等兜住，顺序靠同一业务键走同一分区，只保证局部有序。**

**幂等三条口径**：

| 手段 | 做法 |
| --- | --- |
| 幂等键 | 业务唯一 ID（订单号/流水号），去重表或 Redis SETNX 记录 |
| 状态机 | 单据状态单向流转，重复消息被非法流转挡回 |
| 手动 ack | 业务处理成功再确认，失败才重试，避免"先 ack 后处理"丢消息 |

**顺序口径**：同一订单的消息按订单 ID 作为 key 发到同一分区，分区内有序；一个分区单消费者消费。全局有序要单分区单消费者，吞吐代价大，一般不做。

```python
# 以订单 ID 作为分区键，保证同一订单落到同一分区
producer.send(topic="order-events", key=order_id, value=event)

# 消费端用幂等键去重：set nx 原子占位，ex 设过期
if redis.set(f"processed:{msg_id}", "1", nx=True, ex=86400):
    handle(msg)
else:
    ack(msg)
```

**速记**：消费端幂等（唯一键/状态机），顺序靠同 key 同分区，局部有序即可。

## 消息积压怎么处理

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">场景</span></p>

**先判断是生产过快还是消费太慢，再按"扩消费 → 临时转存 → 限流上游"的顺序止损。**

```
① 看趋势：积压量、消费速率、每条处理耗时，定位卡在 DB 还是下游接口
② 扩消费：加消费者实例；Kafka 分区数只能增不能减，分区数要 ≥ 消费者数
③ 临时转存：积压消息转存到新 topic 或文件，先保当前流量，空闲再回放
④ 限流上游：对生产端削峰，非核心链路先降级
⑤ 提吞吐：批量拉取、批量写库、慢逻辑异步化
```

```bash
kafka-consumer-groups.sh --bootstrap-server 127.0.0.1:9092 \
  --describe --group order-consumer-group
# 重点看 LAG 列：哪个分区在积压、消费速率是多少
```

**注意**：扩容分区后旧分区数据不变；消费者组 rebalance 期间会短暂停顿；积压期间不要随意改消费逻辑，避免二次事故。

**速记**：先定位快慢，扩消费保当前，转存回放兜底，限流上游削峰。

## 主从、哨兵、Cluster 分别解决什么

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">对比</span></p>

**三者是逐层叠加的演进关系：主从解决读扩展和冗余，哨兵解决高可用，Cluster 解决分片和大容量。**

| 形态 | 解决的问题 | 遗留短板 |
| --- | --- | --- |
| 主从复制 | 数据冗余、读写分离，主写从读 | 主节点挂了不能自动切换，需人工介入 |
| 哨兵 Sentinel | 在主从之上做监控与自动故障转移，通知客户端新主 | 单机容量受限于主节点，不做分片 |
| Cluster | 数据按槽位分片到多个主节点，水平扩容；每个主节点带从节点 | 跨槽多 key 操作、事务有限制 |

```
单机 → 主从（读写分离）→ 哨兵（自动切主）→ Cluster（分片 + 高可用）
```

**速记**：主从扩读，哨兵保活，Cluster 分片扩容，一层加一层。

## Kafka 的分区与副本机制

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">原理</span></p>

**分区是并行和顺序的基本单位，副本是高可用的保障；读写都走 leader，follower 只做同步。**

```
Topic
 ├─ Partition 0：leader + follower1 + follower2
 ├─ Partition 1：leader + follower1 + follower2
 └─ Partition 2：leader + follower1 + follower2
```

- **分区**：分区内消息追加写、按 offset 有序；不同分区之间不保证顺序。
- **副本**：一个分区有一个 leader 和若干 follower，生产消费只跟 leader 交互，follower 主动拉取同步。
- **ISR**：与 leader 保持同步的副本集合；leader 故障时只从 ISR 里选举新主。
- **ack 级别**：`acks=1` leader 落盘即确认；`acks=all`（-1）要求 ISR 全部确认，最稳；`acks=0` 不等确认，风险最高。
- **副本数**：生产一般 `replication.factor=3`，允许挂一个 broker。

**速记**：分区内有序，leader 读写，follower 同步，ISR 选主，ack 档位权衡可靠性。

## 倒排索引与近实时搜索原理

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">原理</span></p>

**倒排索引把"文档找词"翻成"词找文档"，近实时靠内存缓冲定时刷新成可搜索段。**

```
正向：文档 1 → [redis, 缓存, 队列]
倒排：词项 "缓存" → 文档 [1, 5, 9]   ← posting list（文档列表）
```

**写入到可搜索的链路**：

```
文档写入 → 分词 → 进内存 buffer → refresh（默认约 1 秒）生成可搜索 segment
        → fsync 落盘 → segment 不可变；删除打标记，后台合并段
```

**近实时（NRT）口径**：写入不是立刻能搜到，要等一次 refresh；段不可变，更新是"旧段标记删除 + 新段写入"，合并（merge）在后台回收空间。查询时先查倒排表拿到文档集合，再按相关性打分排序。

**速记**：词项映射文档列表；内存缓冲定时刷段，所以是近实时而非实时。

## 注册中心怎么选（Nacos / Eureka / Consul）

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">对比</span></p>

**先看一致性偏好和技术栈：Java 栈国内微服务优先 Nacos，老 Spring Cloud 项目用 Eureka，多语言容器化场景考虑 Consul。**

| 维度 | Nacos | Eureka | Consul |
| --- | --- | --- | --- |
| 一致性 | AP/CP 可切换 | AP（优先可用） | CP（Raft） |
| 健康检查 | 心跳 + 主动探测 | 心跳 | TCP/HTTP/gRPC 多种 |
| 配置中心 | 自带配置管理 | 不提供 | 自带 KV |
| 生态 | Spring Cloud Alibaba | Spring Cloud Netflix（已停更） | 多语言、容器集成好 |

**选型口径**：需要服务发现加配置一体、国内 Java 团队选 Nacos；遗留 Eureka 项目随老系统维护；跨语言、服务网格场景优先 Consul。

**速记**：Nacos 一体且可切 CP/AP，Eureka 只做发现且 AP，Consul 偏 CP 多语言。

## API 网关该承担哪些职责

<p class="q-tags"><span class="q-tag">场景</span></p>

**网关是流量入口的统一治理层：路由、鉴权、限流、观测归它，业务逻辑和重计算不要塞进去。**

```
接入层：路由转发、协议转换、负载均衡、证书终止
治理层：鉴权认证、限流、熔断降级、灰度路由、黑白名单
横切层：访问日志、指标监控、请求改写、错误响应统一封装
```

**不该做的事**：写业务规则、做多接口数据聚合的重计算、连数据库——网关一旦变胖，就成了单点瓶颈和故障放大器。

**避坑**：限流和鉴权策略要有默认兜底；网关自身要集群部署并做健康检查，避免入口单点。

**速记**：接入 + 治理 + 横切观测，网关只做横切治理，不碰业务。

## 四种限流算法怎么选

<p class="q-tags"><span class="q-tag">场景</span><span class="q-tag">对比</span></p>

**先分清要"平滑削峰"还是"允许突发"：入口粗粒度用窗口算法，下游保护用漏桶，兼容突发用令牌桶。**

| 算法 | 原理 | 优点 | 短板 | 适用 |
| --- | --- | --- | --- | --- |
| 固定窗口 | 按时间窗口计数，窗口到点清零 | 实现最简单 | 窗口边界有两倍流量突刺 | 粗粒度配额 |
| 滑动窗口 | 窗口滑动统计近期请求 | 抑制边界突刺 | 状态存储与计算略重 | 接口级限流 |
| 漏桶 | 请求进桶，按恒定速率流出 | 输出绝对平滑 | 无法应对合理突发 | 保护下游接口 |
| 令牌桶 | 按速率发令牌，桶内可攒令牌 | 允许一定突发 | 实现稍复杂 | 网关、中间件最常用 |

**选型口径**：只做配额统计用固定窗口；要平滑削峰用漏桶；既要限流又要放过短时突发，令牌桶是默认答案。

**速记**：固定窗口简单有突刺，滑动窗口平滑状态重，漏桶匀速削峰，令牌桶允许突发。

## 连接池参数怎么配

<p class="q-tags"><span class="q-tag">场景</span></p>

**连接池不是越大越好：上限要按数据库总连接反推，先压测看等待时间，再调最小空闲和回收策略。**

| 参数 | 口径 |
| --- | --- |
| 最大连接数 | 实例数 × 池上限 ≤ 数据库 max_connections；过大反而增加 DB 竞争 |
| 最小空闲 | 保活连接数，按日常水位设，避免频繁建连 |
| 获取超时 | 拿不到连接快速失败，不让线程无限排队阻塞 |
| 空闲回收/最大生命周期 | 剔除过期连接，避开数据库侧或中间件主动断连 |
| 借出验活 | testOnBorrow 验连接有效，防止拿到死连接 |

**排查顺序**：先看活跃连接数和等待队列长度——等待多说明池小或下游慢；活跃长期打满要先优化 SQL/下游，而不是盲目加大池。

**速记**：上限反推 DB 容量，空闲按水位，超时要快失败，验活防死连。
