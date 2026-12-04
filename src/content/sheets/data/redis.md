---
title: Redis 运维速查
summary: 连接与信息、内存与淘汰、慢查询与阻塞、主从哨兵与集群、常见告警处置，附 INFO 字段判读和误用提醒。
group: 数据与存储
order: 3
tags: [redis, 缓存, 运维]
---

### 基础命令（连接与信息）

```bash
redis-cli -h 127.0.0.1 -p 6379 -a 'pass' --no-auth-warning   # 连接，隐藏密码警告
redis-cli INFO server | grep -E 'redis_version|uptime_in_days'  # 版本与运行天数
redis-cli INFO clients | grep connected_clients               # 当前连接数
redis-cli INFO keyspace                                      # 各库 key 数量
redis-cli DBSIZE                                             # 当前库 key 总数
redis-cli --scan --pattern 'user:*' | head                   # 遍历匹配 key，不要用 KEYS
```

`KEYS *` 会一次性扫描全库阻塞事件循环，线上只允许 `--scan`（SCAN 分批）。`-a` 带密码会出现在进程列表，生产优先用环境变量或配置文件授权。

### 内存与淘汰策略

```bash
redis-cli INFO memory | grep -E 'used_memory_human|maxmemory_human|mem_fragmentation_ratio'
redis-cli CONFIG GET maxmemory-policy      # 当前淘汰策略
redis-cli --bigkeys                        # 扫描大 key，低峰期跑
redis-cli MEMORY USAGE <key>               # 单个 key 占用字节
redis-cli CONFIG SET maxmemory 4gb
redis-cli CONFIG SET maxmemory-policy allkeys-lru
redis-cli CONFIG REWRITE                   # 把内存配置落盘到配置文件
```

| 策略 | 行为 | 适用 |
| --- | --- | --- |
| `noeviction` | 内存满则写报错 | 不能丢数据，当 DB 用 |
| `allkeys-lru` | 所有 key 按 LRU 淘汰 | 纯缓存，最常用 |
| `volatile-lru` | 只淘汰带过期时间的 | 缓存与持久混合 |
| `allkeys-lfu` | 按访问频率淘汰 | 热点明显 |
| `volatile-ttl` | 优先淘汰快过期的 | 特殊场景 |

### 常用组合

```bash
# ① 慢查询定位：先看慢日志，再看命令统计与在线客户端
redis-cli SLOWLOG GET 10
redis-cli INFO commandstats | sort -t: -k3 -r | head
redis-cli CLIENT LIST

# ② 延迟三段：先测基线，再看历史曲线，最后看实时统计
redis-cli --latency
redis-cli --latency-history -i 1
redis-cli --stat

# ③ 大 key 扫描：bigkeys 初筛，再逐 key 量内存，最后异步删除
redis-cli --bigkeys
redis-cli MEMORY USAGE <key>
redis-cli UNLINK big:key

# ④ 主从断链：看复制状态、链路与密码一致性
redis-cli INFO replication
redis-cli -p 26379 SENTINEL get-master-addr-by-name mymaster

# ⑤ 集群健康：节点、槽位、集群一致性逐层检查
redis-cli -c -p 7000 CLUSTER INFO
redis-cli -c -p 7000 CLUSTER NODES
redis-cli --cluster check 10.0.0.10:7000
```

### 输出怎么读

- `used_memory` 是 Redis 数据集 + 索引的逻辑内存；`used_memory_rss` 是给操作系统的物理驻留内存，二者差值即碎片。
- `mem_fragmentation_ratio` 约 1.0 健康，持续 `>1.5` 考虑开启 `activedefrag` 或择机重启；明显 `<1` 说明在用 swap，性能会骤降。
- `maxmemory` 是上限；`used_memory` 超过 `maxmemory` 后按淘汰策略处理或写报错，先看二者比值再谈扩容。
- `evicted_keys` 持续增长说明一直在淘汰；`blocked_clients` 长时间大于 0 说明有命令卡住事件循环。
- 复制状态 `master_link_status:up` 为正常，`down` 查网络链路与 `requirepass` 主从一致性。

### 持久化

```bash
redis-cli CONFIG GET save              # RDB 快照规则
redis-cli CONFIG GET appendonly        # 是否开 AOF
redis-cli BGSAVE                       # 后台 RDB
redis-cli BGREWRITEAOF                 # 后台重写 AOF
redis-cli INFO persistence | grep -E 'rdb_|aof_'
```

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| RDB | 文件小、恢复快 | 可能丢最后几分钟数据 |
| AOF everysec | 最多丢 1 秒 | 文件大、恢复慢 |
| 混合 RDB+AOF | 兼顾体积与安全 | 配置略复杂 |

生产建议：主从 + AOF everysec + 定期 RDB 备份到对象存储；`rdb_last_bgsave_status:err` 先查磁盘空间与目录权限。

### 主从、哨兵与集群

```bash
redis-cli INFO replication                       # role / connected_slaves / 链路状态
redis-cli CONFIG SET replica-read-only yes       # 从库只读
redis-cli -p 26379 SENTINEL masters              # 哨兵监视的主库
redis-cli -p 26379 SENTINEL slaves mymaster
redis-cli -p 26379 SENTINEL failover mymaster   # 手动切换
redis-cli -c -p 7000 CLUSTER SLOTS               # 槽位分布
```

哨兵至少 3 个且为奇数，quorum 需要多数派。集群注意：多 key 操作必须落在同一 slot，跨槽用 hash tag `{user1}:a`；`-c` 才能自动跟随重定向；集群只有 db0，不支持 `SELECT` 多库。

### 告警与处置

| 告警 | 含义 | 处置 |
| --- | --- | --- |
| `used_memory > 80% maxmemory` | 接近满 | 扩容 / 调淘汰 / 清大 key |
| `evicted_keys` 快速上升 | 持续淘汰 | 扩容或降写入 |
| `blocked_clients > 0` 持续 | 有阻塞命令 | 查 slowlog 与 CLIENT LIST |
| `rejected_connections` | 连接数打满 | 调 maxclients、查泄漏 |
| `master_link_status:down` | 主从断 | 查网络与密码一致性 |
| `rdb_last_bgsave_status:err` | 持久化失败 | 查磁盘空间与权限 |

### 五个坑

1. **线上用 KEYS / FLUSHALL**：大库全扫描或清空会阻塞事件循环；遍历用 SCAN，危险命令用 `rename-command` 禁用或改名。
2. **同步 DEL 删大 key**：删巨型 hash/set 会阻塞；改用 `UNLINK` 异步释放，或分批 `HDEL`/`SREM`。
3. **不看 rss 与 maxmemory 关系就扩容**：碎片高时数据集未必真满，先看碎片率与 used_memory_rss，区分碎片问题和容量问题。
4. **主从密码/版本不一致导致断链**：`requirepass` 与主从复制账号不一致会反复重连；切换和扩容时核对密码、版本与网络策略。
5. **MONITOR 长期挂在生产**：`MONITOR` 回灌所有命令流，高流量下拖垮 Redis；排障短时开启即关，不要做成常驻监控。
