---
title: Go 访问数据库：database/sql 与连接池
description: 连接数打满的三条成因，rows 未关闭与结果未消费泄漏，最长存活防僵死，Stats 水位和启动自检要点。
date: 2024-08-05
tags: [Go,数据库,工程化]
---

### 起因：服务上线后偶发 too many connections，池子里的连接到底漏在哪

Go 服务接数据库，上线后常暴露连接池问题：高峰期报 `too many connections`，或复用被数据库端关掉的僵死连接。`sql.Open` 只初始化池，连接何时建、放多久、如何复用才是故障根源。本篇站在故障视角，讲连接打满成因、两类泄漏、连接最长存活时间、`db.Stats()` 水位与启动 Ping 自检；池参数与事务教学另文展开。

### too many connections 的三条成因

数据库侧连接数被打满，常见三条路径。一是应用池上限设得过高，多个实例叠加超过数据库 `max_connections`；二是连接被借出后长期不归还，池里可用连接耗尽，每个请求再新开连接；三是连接泄漏——`rows` 没关闭、结果集没消费，连接一直被占用。判断先看数据库当前连接数与来源，再对照应用池配置，不要一上来就抬数据库连接上限。

```go
// 初始化只建池，不代表连通；启动后 Ping 验证
db, err := sql.Open("mysql", dsn)
if err != nil { return err }
if err := db.Ping(); err != nil { return err }
```

第一条成因要做容量反推：单实例池上限 × 实例数 + 备用连接 ≤ 数据库 `max_connections`，留出备份、迁移与人工排查的余量。第二条多由慢查询或阻塞事务占住连接，需要查长事务与慢 SQL。第三条是代码缺陷，靠规范与泄漏检测发现。三条路径处置方向不同，混在一起只会反复重启服务、暂时压下告警。

### 连接泄漏：rows.Close 与未消费结果

`Query` 返回的 `*sql.Rows` 持有一条连接，必须在读完后 `rows.Close()` 归还；忘记关闭，这条连接直到 `Rows` 被 GC 才可能释放，高峰期连接被慢慢耗光。即使只取一行，用 `QueryRow` 也要把结果扫描进变量，未消费的行同样占用资源。规范做法是拿到 `rows` 后立刻 `defer rows.Close()`，并在函数返回前读完全部行。

```go
rows, err := db.Query("SELECT id, name FROM users WHERE dept = ?", dept)
if err != nil { return err }
defer rows.Close()

for rows.Next() {
    var id int
    var name string
    if err := rows.Scan(&id, &name); err != nil { return err }
    _ = id; _ = name
}
if err := rows.Err(); err != nil { return err }
```

常见漏法：循环里提前 `return` 没触发关闭、把 `rows` 存到全局后没人回收、`QueryRow` 拿到 `sql.ErrNoRows` 之外的错误没处理。排查泄漏看 `db.Stats()` 里 `OpenConnections` 持续上涨、`Idle` 趋近于零，同时数据库连接数跟着涨。代码评审把 `Query` 后是否成对关闭列为检查项，压测时观察连接数是否在请求结束后回落。

### SetConnMaxLifetime 与僵死连接

数据库侧有空闲超时（MySQL `wait_timeout`），到点会主动杀掉空闲连接；应用池并不知道，下次复用这条连接时就拿到一条已失效的僵死连接，报读写错误。解决办法是设 `SetConnMaxLifetime`，让池里连接在接近数据库超时之前主动过期重建，而不是复用被服务端关掉的连接。取值要小于数据库 `wait_timeout`，留出网络与时钟误差。

```go
// 连接最长存活小于 MySQL wait_timeout，避免拿到僵死连接
db.SetConnMaxLifetime(30 * time.Minute)
db.SetConnMaxIdleTime(5 * time.Minute)
db.SetMaxOpenConns(50)
db.SetMaxIdleConns(10)
```

只设最大空闲时间不够：连接被借出长期使用、或刚被服务端杀掉时，存活上限仍要兜底。`ConnMaxIdleTime` 控制空闲回收，`ConnMaxLifetime` 控制物理连接寿命，两者配合避免长期持有一条被对端关闭的连接。连接重建是池的正常行为，不必把存活时间设成无限；调参后观察新建连接频率与失效报错是否下降。

### db.Stats 看池子水位与启动自检

`db.Stats()` 给出池内连接画像：`OpenConnections` 打开总数、`Idle` 空闲可复用、`InUse` 正在使用、`MaxOpenConnections` 上限，还有等待连接的计数。水位判断看 InUse 是否长期贴近上限、等待计数是否增长、Idle 是否长期为零；持续高水位说明池太小或连接被占住，等待堆积会直接放大请求延迟。

```go
st := db.Stats()
log.Printf("open=%d idle=%d inuse=%d max=%d waits=%d",
    st.OpenConnections, st.Idle, st.InUse, st.MaxOpenConnections, st.WaitCount)
```

启动自检不能省：`sql.Open` 不验证连通，`Ping` 才真正建一条连接确认网络、账号、库名可用；服务在数据库未就绪时启动，应按策略重试或快速失败，而不是带着坏池运行。运行期把池水位指标接到监控，按 InUse 水位、等待次数、连接重建频率设告警。故障时先读数据库连接来源与长事务，再回看应用池配置与泄漏点，按三条成因逐项排除。

连接池参数要结合数据库容量反推：`MaxOpenConns` 不是越大越好，过大的应用池叠加多实例会顶满数据库连接上限，过小则并发排队。`MaxIdleConns` 决定保留的空闲连接数，过高占着不用的连接，过低则频繁新建连接增加握手开销。空闲连接被数据库端超时杀掉后，靠存活上限重建兜底，不要假设池里每条连接一直有效。慢查询与长事务是占住连接的主要内因，池配置只能缓解，根治要回到 SQL 与事务设计。

排查泄漏有几个直接信号：`OpenConnections` 随请求量单调上涨不回落，`Idle` 长期为零，数据库侧连接数跟着应用增长；压测结束后连接数不下降，基本可判定有 rows 未关闭。代码里凡是 `Query`、`QueryContext` 返回的结果集，统一在拿到后立即 `defer rows.Close()`，循环结束后再检查 `rows.Err()`。封装数据访问层时把关闭动作收进公共方法，避免每个业务函数各自忘记；评审时把结果集成对出现列为硬性检查项，压测观察连接归还曲线作为上线依据。

| 现象 | 典型成因 | 处置方向 |
| --- | --- | --- |
| too many connections | 池上限叠加超数据库上限 | 按实例数反推连接配额，留备用余量 |
| 连接数只涨不落 | rows 未关闭、结果未消费泄漏 | 成对 Close，评审与压测核对归还 |
| 偶发读写失败 | 复用被 wait_timeout 杀掉的僵死连接 | 设 ConnMaxLifetime 小于数据库超时 |
| 请求延迟排队 | InUse 贴上限、等待计数增长 | 看慢查询长事务，必要时调池上限 |

### 本章要点

- `sql.Open` 只初始化池，连通性靠 `Ping` 验证；连接数打满先分三条成因：配额过高、连接被占、代码泄漏。
- `Query` 返回的 rows 必须 `defer Close()` 归还，未消费结果同样占用连接；提前返回也要保证关闭。
- `SetConnMaxLifetime` 要小于数据库空闲超时，防止复用服务端已关闭的僵死连接；空闲与存活上限配合使用。
- `db.Stats()` 看 Open/Idle/InUse/等待水位，长期高水位或等待堆积说明池小或连接被占。
- 启动做 Ping 自检，池水位与重建频率接入监控；故障先查数据库连接来源和长事务，再回看应用池与泄漏。
- 连接配额按实例数反推并留备用，不要靠抬高数据库 `max_connections` 掩盖池设计问题。
