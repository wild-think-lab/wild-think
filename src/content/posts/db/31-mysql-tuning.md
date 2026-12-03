---
title: MySQL 参数调优：八个参数决定一半性能
description: 缓冲池取值、日志刷盘取舍、连接与线程缓存，结合运行状态与诊断视图定位实例瓶颈，附参数误调信号判断。
date: 2025-12-04
tags: [数据库,MySQL,性能]
---

### 起因：CPU 和 IO 都不高，慢查询却堆成一片

大促后复盘，数据库 CPU 只到 60%、IO 也没打满，但接口 P99 持续走高、慢查询翻倍。值班先把连接数从 500 调到 1500，又把临时表缓存翻倍，线程切换变多、响应更差。问题不在单一参数，而在没先判断瓶颈落在哪一环就凭经验改值。实例调优应先读状态指标确认内存、IO、连接哪项吃紧，再对照变量取值，一次只动一个参数并压测对比。这篇讲缓冲池、日志刷盘、连接线程与刷脏的参数取值依据；执行计划与索引结构另文展开。

### 先看内存：buffer pool 命中率与取值依据

InnoDB 的绝大多数读写都先走缓冲池，内存够不够直接决定有多少请求要落到磁盘。判断 buffer pool 是否充足，先看全局状态里的读请求与物理读计数：

```sql
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_read_requests';
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool_reads';
```

`read_requests` 是从缓冲池命中的次数，`reads` 是缓冲池未命中、需要物理读磁盘的次数。命中率按 `1 - reads / read_requests` 估算，长期低于 95% 通常说明热数据放不下、或 buffer pool 偏小。注意命中率不是唯一标准：刚重启、冷缓存阶段命中率天然偏低，要在稳定运行一段时间后再看。

`innodb_buffer_pool_size` 的取值按专用数据库服务器估，通常取物理内存的 50%–70%，给操作系统、连接线程与临时表留出余量。32G 内存的实例设 20G 左右是常见起点，而不是把内存全部划给 InnoDB；划得过大会触发 swap 甚至 OOM，整体性能反而崩。buffer pool 大于 1G 时按 `innodb_buffer_pool_instances` 拆分实例，每个实例不低于 1G，用多实例降低内部锁竞争。

实例数不是越多越好，实例过多会摊薄每个实例的缓存、增加维护开销。调大 buffer pool 后观察物理读次数是否明显下降；如果命中率依然低，要回头看是不是热数据集本身过大、或存在大范围扫描把缓存冲散，而不是继续无脑加内存。

### redo 日志与刷盘：容量和刷盘策略的取舍

写入性能与数据安全之间的取舍，集中在 redo log 容量和事务提交刷盘这两组参数上。redo 负责崩溃恢复，容量太小会导致频繁写满、触发紧促的 checkpoint，表现为写入周期性抖动。

```conf
innodb_redo_log_capacity = 8G        # 8.0 用该参数替代旧版 innodb_log_file_size
innodb_flush_log_at_trx_commit = 1   # 每次提交刷盘，最安全
```

`flush_log_at_trx_commit` 的三档对应不同安全等级：取值 1 时每次事务提交都把 redo 刷到磁盘，宕机不丢已提交事务，写入略慢；取值 2 时提交只写操作系统缓存，每秒再刷一次，掉电或系统崩溃最多丢最后一秒事务；取值 0 交给后台定时刷，最快也最不安全。除了日志可丢、重建成本低的场景，生产核心库一般保持 1，不要为了跑分改成 0。

redo 容量不足时，日志反复写满触发 checkpoint，脏页集中回写，写入延迟出现毛刺。容量要结合峰值写入量与 checkpoint 间隔评估，而不是照抄默认值。undo 与 purge 也要顺带看：长事务会让 purge 追不上旧版本，undo 表空间持续膨胀，这种情况调大 undo 上限治标不治本，根因是存在长时间不提交的事务。

### 连接数与线程缓存

连接打满是线上常见现象，但调大 `max_connections` 往往只是治标。先看当前与历史峰值连接数：

```sql
SHOW GLOBAL STATUS LIKE 'Threads_connected';
SHOW GLOBAL STATUS LIKE 'Max_used_connections';
SHOW VARIABLES LIKE 'max_connections';
```

判据是 `Max_used_connections / max_connections` 超过 80% 说明连接偏紧，但更要先确认连接为什么占着不放：慢查询长时间持有连接、连接池泄漏、空闲连接不释放，都会把连接数顶满。不查根因直接把连接数调到几千，线程数暴涨带来的上下文切换会把 CPU 打满，新连接还可能因为内存不足被拒。

线程缓存复用已结束的线程，避免每次连接都新建销毁。用 `SHOW GLOBAL STATUS LIKE 'Threads_created'` 配合 `thread_cache_size` 变量判断：`Threads_created` 持续快速增长，说明线程缓存偏小、频繁新建线程；适当调大 `thread_cache_size`，让断开的线程留在线程池里等待复用。连接侧真正的治理方向通常是应用连接池大小与空闲回收，而不是数据库侧一味堆连接上限。

### 临时表、并发与刷脏

排序、分组、去重产生的中间结果放内存还是落磁盘，由临时表相关参数决定。用 `SHOW GLOBAL STATUS LIKE 'Created_tmp%'` 看溢出到磁盘的临时表数量。

`Created_tmp_disk_tables` 偏高，说明排序分组结果超出内存临时表容量被写到磁盘。先判断这是 SQL 设计问题还是容量问题：排序字段缺索引、大范围分组会先把结果撑大，这时调大 `tmp_table_size` 只是把压力后移；确认语句本身合理后，再对照 `tmp_table_size` 与 `max_heap_table_size`。每个连接都可能持有临时表内存，盲目调大在高并发下会把总内存顶爆。

刷脏页的速度要和磁盘能力匹配：

```conf
innodb_io_capacity = 2000            # SSD 取值，HDD 要下调
innodb_io_capacity_max = 4000
innodb_flush_neighbors = 0           # SSD 建议 0，HDD 建议 1
```

`io_capacity` 决定后台刷脏的吞吐上限，取值要符合磁盘实际 IO 能力；设得过低脏页堆积、设得过高又会抢业务 IO。`flush_neighbors` 在 SSD 上关闭邻页刷写更合理，HDD 机械盘上保留邻页合并写入反而效率更高。`innodb_thread_concurrency` 一般保持 0 让 InnoDB 自行调度，老经验里把它设成很小的数字会人为压死并发。

### 用状态变量和 sys 库定位瓶颈

实例调优不能只凭感觉改值，先把当前配置与运行状态读出来对照：用 `SHOW GLOBAL VARIABLES` 看配置值，用 `SHOW GLOBAL STATUS` 看累计计数，两者结合才判断得准。

sys 库把常见诊断做成了现成视图，省去自己算比例。例如按等待来源排序、看哪些语句最耗资源：

```sql
SELECT * FROM sys.io_global_by_file_by_bytes LIMIT 10;
SELECT * FROM sys.innodb_lock_waits;
SELECT digest, count_star, avg_timer_wait
FROM sys.statement_analysis ORDER BY avg_timer_wait DESC LIMIT 10;
```

`statement_analysis` 把语句按平均等待、扫描行数、返回行数排好序，先定位最耗时的语句再回头看参数；锁等待视图直接给出阻塞链。调参前先记录基线：QPS、P99、慢查询数、命中率、物理读，改一个参数后观察一个完整业务周期，有改善再保留，否则回滚。参数变更要记录改了什么、什么负载下、效果多少，避免下次凭记忆重复试错。

### 参数信号判断表

| 观察到的信号 | 瓶颈环节 | 先核对的参数与动作 |
| --- | --- | --- |
| 命中率低于 95%，物理读持续偏高 | buffer pool 不足 | 核对 buffer pool_size 占内存比例与热数据集大小 |
| 写入周期性毛刺、checkpoint 频繁 | redo 容量偏小 | 评估 redo_log_capacity 与峰值写入量 |
| 连接数逼近上限，大量连接空闲占着 | 连接泄漏或慢查询 | 先查持有连接的语句，再谈调大 max_connections |
| 临时表频繁落磁盘 | 排序分组超内存 | 先核对索引与语句，再看 tmp_table_size |
| 脏页堆积、IO 抖动 | 刷脏速度与磁盘不匹配 | 按磁盘类型调 io_capacity 与 flush_neighbors |
| 线程数暴涨、CPU 上下文切换高 | 连接数与线程缓存不当 | 回收空闲连接，核对 thread_cache_size |

### 本章要点

- 先读状态指标确认瓶颈在内存、IO 还是连接，再对照变量取值，不凭经验一次改多个参数
- buffer pool 取专用内存 50%–70%，留足系统余量，instances 每个不低于 1G
- redo 容量避免频繁 checkpoint，核心库 flush_log_at_trx_commit 保持 1，不为跑分降到 0
- 连接打满先查慢查询与连接泄漏，连接数不是越大越好，线程缓存复用已结束线程
- 临时表溢盘先看 SQL 设计，刷脏参数按 SSD/HDD 分别取值
- 一次只改一个参数，对照基线压测观察一个业务周期，结论留档可追溯
