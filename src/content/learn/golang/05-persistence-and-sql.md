---
title: 数据持久化与 SQL：连接池、事务与超时控制
module: 进阶篇
summary: 讲清 database/sql 连接池参数、事务超时语义与 context 取消传导，避免连接泄漏与悬空事务。
minutes: 55
---

## 一、先弄懂它是什么

**`database/sql` 给你的从来不是"一条连接"，而是一个连接池。** `sql.Open` 只是登记驱动与 DSN，并不立刻建连；真正的连接在第一次查询时按需建立，用完归还池里复用。理解这一点，后面所有参数、泄漏和超时问题才有着落。

```
请求 goroutine
     │
     ▼
┌───────────────────────────────┐
│  sql.DB（连接池，不是连接）      │
│  空闲连接队列 ──────┐          │
│  在用连接集合 ───────┼─► 连接1 │
│                     └─► 连接2 │
└───────────────────────────────┘
     │ 借出 / 归还
     ▼
  数据库服务端（受 max_connections 约束）
```

### 三个池参数各自解决什么

| 参数 | 解决的问题 | 不设或设错的后果 |
| --- | --- | --- |
| `MaxOpenConns` | 同时在用连接的上限，保护服务端不被打满 | 不设则无上限，压高并发时先把数据库连接数耗尽 |
| `MaxIdleConns` | 空闲保留多少连接，避免频繁建连拆连 | 设得过小，高峰过后连接被回收，下一波流量重新握手 |
| `ConnMaxLifetime` | 单条连接最长存活时间，对齐服务端与中间件的断开策略 | 连接长期不换，撞上服务端 `wait_timeout` 后拿到"坏连接" |
| `ConnMaxIdleTime` | 空闲多久后淘汰，释放池里占着不用的连接 | 空闲连接长期占用服务端名额 |

**判据一**：`MaxIdleConns` 不应大于 `MaxOpenConns`，否则池会把空闲上限悄悄压到在用上限，配置写了等于没写。

**判据二**：`ConnMaxLifetime` 必须短于数据库侧（或代理、防火墙）的空闲断开时间，否则借出的是一条对端已经关掉的死连接，第一次查询才报错。

### Rows 泄漏：最常见的池耗尽

```go
rows, err := db.QueryContext(ctx, "SELECT id FROM accounts")
if err != nil {
    return err
}
// 必须 defer rows.Close()：读完、出错、提前 return 都要归还连接
defer rows.Close()

for rows.Next() {
    var id int
    if err := rows.Scan(&id); err != nil {
        return err
    }
    _ = id
}
return rows.Err()
```

`QueryRow` 返回的是 `*Row`，底层 `Rows` 在 `Scan` 成功或失败后会被自动关闭；但**调用了 `QueryRow` 却从不 `Scan`，内部 `Rows` 不会关闭**，连接同样不归还。

### 事务：`BeginTx` 与 ctx 的超时语义

```go
tx, err := db.BeginTx(ctx, &sql.TxOptions{
    Isolation: sql.LevelRepeatableRead,
})
```

事务吃的是传入的 `ctx`：`ctx` 一旦超时或被取消，正在执行的语句会收到取消信号，驱动在支持的前提下中止在途查询；此后这条 `tx` 上再做任何操作（包括再次提交），都会拿到 `sql: transaction has already been committed or rolled back` 一类错误。**判据三**：ctx 取消之后，事务只能走回滚兜底，不能再向它发写语句。

### 隔离级别与乐观、悲观

| 策略 | 做法 | 适用场景 |
| --- | --- | --- |
| 悲观锁 | `SELECT ... FOR UPDATE` 占住行，等别人走完 | 冲突激烈、同一行被频繁争抢 |
| 乐观控制 | 版本号或条件更新 `WHERE version = ?`，影响行数为 0 即重试 | 冲突少、读多写少，不想长时间持锁 |

隔离级别从 `ReadUncommitted` 到 `Serializable`，一致性越强、并发越低；`LevelDefault` 跟随驱动与服务端默认值，不要假设它一定是可重复读。

### Prepared Statement 在驱动层的行为

预处理语句把 SQL 模板发到服务端编译，服务端与连接绑定。池借出的连接换了一条，驱动要在新连接上重新准备；语句句柄用完必须 `Close`，否则它占着的连接不会回到空闲队列。MySQL 驱动对语句缓存、参数插值的具体行为以当前版本文档为准，工程上不要依赖"语句会被自动回收"。

### context 取消如何传导到驱动层

```
ctx 取消 / 超时
   │
   ├─► 已在池里排队等连接：取连接的等待被打断，直接返回 ctx.Err()
   ├─► 已借出连接在执行：驱动按支持程度中止在途查询
   └─► 事务：进入不可再用状态，只能 Rollback 兜底
```

**判据四**：`database/sql` 本身不会替你兜底——没传 `ctx` 的语句，进程内取消不会传到服务端；长事务卡住时，外部超时到了也只能等语句自然返回。

## 二、动手：把池压到 1 个连接，观察排队与超时

示意：下面代码需要一个可连接的 MySQL 实例，以及 `github.com/go-sql-driver/mysql` 驱动；DSN 中的地址使用文档保留段，本地跑前换成你自己的测试库地址。

```go
// main.go
package main

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"time"

	_ "github.com/go-sql-driver/mysql"
)

func main() {
	db, err := sql.Open("mysql", "app:secret@tcp(192.0.2.10:3306)/lab")
	if err != nil {
		log.Fatal(err)
	}
	db.SetMaxOpenConns(1) // 故意只开 1 条连接，第二个请求开始排队
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(time.Minute)
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		log.Fatalf("begin: %v", err)
	}

	// 模拟慢操作：持有连接的时间超过剩余超时
	time.Sleep(300 * time.Millisecond)

	_, execErr := tx.ExecContext(ctx,
		"UPDATE accounts SET balance = balance + 1 WHERE id = 1")
	if execErr != nil {
		_ = tx.Rollback()
		log.Printf("exec 失败：%v", execErr)
		return
	}

	if commitErr := tx.Commit(); commitErr != nil {
		log.Printf("commit 失败：%v", commitErr)
		return
	}
	fmt.Println("done")
}
```

```bash
# 先准备测试表（在你自己的测试库上执行）
# CREATE TABLE accounts (id INT PRIMARY KEY, balance INT);
# INSERT INTO accounts VALUES (1, 100);

go mod init labsql
go get github.com/go-sql-driver/mysql
go run main.go
```

**观察点**：盯报错里的上下文——是 `context deadline exceeded`（等待执行超时），还是 `transaction has already been committed or rolled back`（事务已被终结后又被触碰）；前者说明语句没按时返回，后者说明取消后仍在继续用这条 `tx`。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 高并发时所有请求卡在等连接，数据库空闲 | `MaxOpenConns` 过小或连接被泄漏未归还 | `Rows.Close()`、语句句柄 `Close()` 是否齐全 |
| 日志出现 `invalid connection` / 坏连接报错 | `ConnMaxLifetime` 长于服务端空闲断开时间 | 服务端 `wait_timeout` 与池参数谁更短 |
| 偶发 `transaction has already been committed or rolled back` | ctx 超时后仍在同一事务上提交或执行 | 取消分支是否只做 `Rollback` 兜底 |
| 压测时建连开销很高、CPU 浪费在握手 | `MaxIdleConns` 设得过小，空闲连接被反复回收 | 空闲上限与在用上限是否匹配 |
| 查询偶发等很久才返回，期间取消无效 | 语句没传 `ctx`，取消传不到驱动层 | 调用链上 `QueryContext` / `ExecContext` 是否带 ctx |
| 事务之间互相堵，行锁等待超时 | 隔离级别过高或持锁时间跨网络调用 | 事务内是否夹了 RPC、循环、外部 IO |
| 同一 SQL 反复出现预处理相关错误 | 句柄没 `Close`，连接换绑后语句失效 | 是否在 `defer` 里关闭 prepared statement |

## 四、五个坑

1. **把 `sql.DB` 当成单连接到处拷贝**：它本来就是池，复用同一个 `*sql.DB` 才对；每次请求新建 `sql.DB` 等于放弃复用。
2. **忘记 `rows.Close()`**：连接留在"在用"集合里，流量一上来池被耗尽，后续请求全部排队。
3. **事务里夹外部调用**：RPC、缓存、发消息都在持锁占连接，拖长锁持有时间，放大冲突。
4. **ctx 取消后继续提交事务**：取消后事务已终结，再 `Commit` 只会拿到二次错误，正确做法是回滚兜底并记录。
5. **池上限按直觉拍脑袋**：不对照服务端 `max_connections` 和上游并发量，要么把数据库打满，要么自己排队排队到超时。

## 五、检查清单

```text
[ ] 池参数四项都按服务端容量与超时策略配置，空闲上限不大于在用上限
[ ] 每处 `Query` / `QueryRow` 都确认 `Rows` 会被关闭，提前 return 也不遗漏
[ ] 事务内不夹 RPC、IO、循环等待，持锁路径保持最短
[ ] 所有 SQL 调用走 `*Context` 版本，超时沿 ctx 传递到驱动层
[ ] ctx 取消分支只做 `Rollback` 兜底，不再触碰已终结的事务
[ ] 预处理语句在 `defer` 中关闭，连接换绑行为已对照驱动文档确认
[ ] 上线前用压测观察等待连接时长与错误率，确认池大小留有余量
```
