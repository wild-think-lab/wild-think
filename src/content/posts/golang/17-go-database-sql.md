---
title: Go 访问数据库：database/sql 与连接池
description: 讲清 Open 只建池、Ping 验证、池参数按库容量反推，以及 rows 关闭、ErrNoRows 与超时控制。
date: 2024-08-05
tags: [Go, 数据库, 工程化]
---

### 起因：连接数在发布后被打满

服务上线后压测，数据库侧看到连接数持续上涨，实例数一多就触到 `max_connections`。代码里每次请求都新建一个驱动连接，用完没有归还；连接池参数全用默认值，也没按数据库容量算过上限。排查方向不是换 ORM，而是先把 `database/sql` 自带的连接池用对。

这篇只讲标准库 `database/sql` 的用法：建池、验证、池参数、单次查询超时、行处理与错误分支，不涉及任何 ORM。

### sql.Open 只是建池，不等于连上了

`sql.Open("mysql", dsn)` 返回一个 `*sql.DB`，它内部维护连接池，但这一步**不建立网络连接**，也不校验 DSN 是否正确。真正验证连通性要调 `db.PingContext`，拿 context 控制探测超时。

```go
db, err := sql.Open("mysql", dsn)
if err != nil {
	return err
}

ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
defer cancel()
if err := db.PingContext(ctx); err != nil {
	return err
}
```

`*sql.DB` 是长生命周期对象，通常在启动时建一次，传给业务层复用；不要每处理一个请求就 Open 一次、用完关闭。

### 连接池三个参数怎么定

`SetMaxOpenConns` 限制最大打开连接数，`SetMaxIdleConns` 限制空闲连接数，`SetConnMaxLifetime` 限制连接最大存活时间。取值要按数据库侧的 `max_connections` 和应用实例数反推，而不是照搬默认值。

```go
db.SetMaxOpenConns(25)
db.SetMaxIdleConns(25)
db.SetConnMaxLifetime(time.Hour)
```

推算口径：数据库 `max_connections` 留出一部分给运维、迁移和其他实例，剩下的按应用实例数均分。比如库允许 200 个连接，预留 50，剩 150 分给 6 个实例，每实例上限 25，和上面的 `SetMaxOpenConns(25)` 对齐。`SetMaxIdleConns` 不超过 `MaxOpenConns`，空闲数留成和打开数一致，避免高峰时反复建连。`ConnMaxLifetime` 要短于数据库侧和中间件的空闲超时，防止连接被中间件断开后仍被复用。

### 单次查询：context 控制超时

每个查询调用都带上 context，用 `context.WithTimeout` 限定本次语句的等待上限。数据库慢查询或网络抖动时，context 到期会取消语句，不会让 goroutine 一直挂着。

```go
ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
defer cancel()

row := db.QueryRowContext(ctx, "SELECT name FROM users WHERE id = ?", id)
```

长事务里的多条语句共用一个事务 context；单条短查询单独取超时即可。不要把 `context.Background()` 直接传进查询，那样没有任何超时上限。

### 读行：defer Close 与 rows.Err()

`QueryContext` 返回 `*sql.Rows`，用完必须关闭。标准做法是拿到 rows 后立刻 `defer rows.Close()`，并且遍历结束后检查 `rows.Err()`——遍历过程中的错误不会在 `range` 里自动抛出。

```go
rows, err := db.QueryContext(ctx, "SELECT id, name FROM users WHERE active = ?", true)
if err != nil {
	return err
}
defer rows.Close()

for rows.Next() {
	var id int64
	var name string
	if err := rows.Scan(&id, &name); err != nil {
		return err
	}
	_ = id
	_ = name
}
if err := rows.Err(); err != nil {
	return err
}
```

`rows.Close()` 重复调用是安全的；即使遍历中途 return，defer 也会把连接归还池中。

### ErrNoRows：查不到是正常分支

`QueryRowContext` 查不到记录时返回 `sql.ErrNoRows`。这不是错误，是"没有这条数据"的正常分支，单独判断，不要按失败处理。

```go
var name string
err := db.QueryRowContext(ctx, "SELECT name FROM users WHERE id = ?", id).Scan(&name)
switch {
case errors.Is(err, sql.ErrNoRows):
	return nil, ErrNotFound
case err != nil:
	return nil, err
default:
	return name, nil
}
```

### Prepared Statement 与池耗尽时的表现

重复执行的语句可以用 `db.PrepareContext` 预编译，返回 `*sql.Stmt`，再用 `stmt.QueryContext` 执行。预编译语句占用连接，用完要关闭；语句结构固定、执行频繁时收益明显，一次性查询直接用 `QueryContext` 即可。

连接池耗尽时，新的查询不会立刻报错，而是在获取连接这一步等 context 到期。表现为请求排队、goroutine 堆积，最终超时返回。观察池状态可以用 `db.Stats()` 看打开连接数和等待计数；等待计数持续上升说明上限设小了或连接归还不及时。

池状态可以在运行时导出，方便确认连接是否按上限分配、是否存在等待。定位时先看数据库侧连接数，再对照进程内 `db.Stats()` 的计数。

```bash
# 数据库侧当前连接数（按实际客户端工具执行）
mysql -h db.internal -e "SHOW STATUS LIKE 'Threads_connected';"

# 进程内观察 OpenConnections、InUse、Idle 与等待计数
./app -metrics :9090
```

### 判断表：SQL 使用口径

| 情形 | 做法 | 判据 |
| --- | --- | --- |
| 启动时建立连接 | `sql.Open` 后 `PingContext` 验证 | Open 不连库，DSN 错误要靠 Ping 暴露 |
| 连接数上限 | 按库 `max_connections` 与实例数均分 | 单实例上限不超过均分结果 |
| 每条查询 | 带 `context.WithTimeout` | 防止慢查询拖垮 goroutine |
| 遍历结果集 | `defer rows.Close()` 后检查 `rows.Err()` | 遍历错误不会自动抛出 |
| 查不到记录 | 单独判 `sql.ErrNoRows` | 这是正常分支，不是失败 |
| 高频重复语句 | `PrepareContext` 预编译 | 语句固定、执行频繁才值得 |
| 池打满 | 先看 `db.Stats()` 等待计数 | 等 context 到期，不是即时报错 |

### 本章要点

- `sql.Open` 只建连接池，连通性靠 `PingContext` 验证，`*sql.DB` 长生命周期复用
- 三个池参数按数据库连接上限和实例数反推，空闲数不超过打开数，存活时间短于中间件超时
- 每条查询带独立超时 context，不用裸 `context.Background()`
- rows 遍历后 `defer Close` 归还连接，并检查 `rows.Err()`
- `sql.ErrNoRows` 是正常分支，用 `errors.Is` 单独判断
- 池耗尽时查询在等连接，看 `Stats` 等待计数定位上限或归还问题
