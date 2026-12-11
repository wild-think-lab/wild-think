---
title: 数据持久化与 SQL：连接池、事务与超时控制
module: 进阶篇
summary: 讲清 database/sql 连接池参数、事务超时语义与 context 取消传导，避免连接泄漏与悬空事务。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「golang」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

`database/sql` 给你的从来不是一条连接，而是一个连接池。sql.Open 只是登记驱动与 DSN，并不立刻建连；真正的连接在第一次查询时按需建立，用完归还池里复用。理解这一点，后面所有参数、泄漏和超时问题才有着落。请求 goroutine 从池里借出一条连接执行查询，用完归还；池里同时有空闲连接队列和在用连接集合，服务端还有自己的 max_connections 约束。本章讲连接池三参数、context 超时贯穿查询、事务的回滚与提交顺序、QueryRow 与 ErrNoRows，以及 sqlx/GORM 的边界和什么时候不该用 ORM。

### 三个池参数各自解决什么

MaxOpenConns 是同时在用连接的上限，保护服务端不被打满；不设则无上限，压高并发时先把数据库连接数耗尽。MaxIdleConns 是空闲保留多少连接，避免频繁建连拆连；设得过小，高峰过后连接被回收，下一波流量重新握手。ConnMaxLifetime 是单条连接最长存活时间，对齐服务端与中间件断开策略；连接长期不换，撞上服务端 wait_timeout 后拿到坏连接。两条判据：MaxIdleConns 不应大于 MaxOpenConns；ConnMaxLifetime 必须短于数据库侧或代理、防火墙的空闲断开时间，否则借出对端已关掉的死连接。

### Rows 泄漏：最常见的池耗尽

Query 拿到的是 Rows，必须 defer rows.Close()：读完、出错、提前 return 都要归还连接。忘记 Close，连接留在在用集合里，流量一上来池被耗尽，后续请求全部排队。QueryRow 返回的是 *Row，底层 Rows 在 Scan 成功或失败后会被自动关闭；但调用了 QueryRow 却从不 Scan，内部 Rows 不会关闭，连接同样不归还。遍历结束还要用 rows.Err() 收尾，把遍历过程中的错误带出来。

### 事务：BeginTx 与 ctx 的超时语义

事务吃的是传入的 ctx：ctx 一旦超时或被取消，正在执行的语句会收到取消信号，驱动在支持前提下中止在途查询；此后这条 tx 上再做任何操作（包括再次提交），都会拿到 transaction has already been committed or rolled back 一类错误。ctx 取消之后，事务只能走回滚兜底，不能再向它发写语句。写法上 BeginTx 后先 defer Rollback（幂等，Commit 后 Rollback 返回已提交错误可忽略），再按顺序执行语句、Commit；事务内不夹 RPC、缓存、发消息等外部调用，持锁路径保持最短。

### 隔离级别与乐观、悲观控制

隔离级别从 ReadUncommitted 到 Serializable，一致性越强、并发越低；LevelDefault 跟随驱动与服务端默认值，不要假设一定是可重复读。悲观锁用 SELECT ... FOR UPDATE 占住行，适合冲突激烈、同一行被频繁争抢；乐观控制用版本号或条件更新 WHERE version = ?，影响行数为 0 即重试，适合读多写少、不想长时间持锁。事务互相堵、行锁等待超时，先查事务内是否夹了网络调用或循环。

### context 取消如何传导到驱动层

ctx 取消或超时分三种路径：已在池里排队等连接，取连接的等待被打断，直接返回 ctx.Err()；已借出连接在执行，驱动按支持程度中止在途查询；事务进入不可再用状态，只能 Rollback 兜底。database/sql 本身不会替你兜底——没传 ctx 的语句，进程内取消不会传到服务端；长事务卡住时，外部超时到了也只能等语句自然返回。SQL 调用要走 *Context 版本，超时沿 ctx 传到驱动层。

### sqlx、GORM 的边界与什么时候不该用 ORM

sqlx 在 database/sql 之上补了结构体扫描，减少 Scan 样板，仍是显式 SQL。GORM 这类 ORM 用方法链拼查询，适合标准 CRUD 与模型映射；但复杂联表、聚合、性能敏感查询被 ORM 包住后容易生成意料之外的 SQL，排障要看实际语句。不该用 ORM：多表复杂关联与窗口函数、需要精确控制索引命中与执行计划、对慢查询逐条优化的场景。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| sql.DB | 连接池对象，不是单连接，全应用复用同一个 |
| MaxOpenConns | 同时在用连接上限，保护服务端不被打满 |
| MaxIdleConns | 空闲保留连接数，避免频繁建连拆连 |
| ConnMaxLifetime | 单连接最长存活时间，短于服务端断开策略 |
| ErrNoRows | QueryRow 未命中行时返回的哨兵错误，需单独判断 |
| BeginTx | 带 ctx 与隔离级别的事务入口，取消后只能回滚兜底 |
| ORM | 模型映射与查询封装，复杂查询仍要回看生成 SQL |

合格持久化代码与连接乱放的差别在池复用、归还及时、超时贯穿、事务最短：

- 合格：复用同一池，Rows 与句柄都 Close，事务内无外部调用，SQL 走 Context 版本，取消只回滚兜底。
- 不合格：每请求新建 sql.DB，忘 rows.Close，事务夹 RPC，ctx 取消后继续 Commit，池上限凭直觉拍。

**底线：sql.DB 是池要复用；连接用完必须归还；事务持锁路径最短；超时沿 ctx 传到驱动；取消后只回滚不提交；池参数对照服务端容量；复杂查询不被 ORM 包住。**

## 二、动手：把池压到 1 个连接，观察排队与超时

1. 准备测试表与项目：

下面代码需要一个可连接的 MySQL 实例与 go-sql-driver/mysql 驱动；DSN 地址用文档保留段，本地跑前换成自己的测试库。

```bash
# 在自己的测试库上执行
# CREATE TABLE accounts (id INT PRIMARY KEY, balance INT);
# INSERT INTO accounts VALUES (1, 100);
go mod init labsql
go get github.com/go-sql-driver/mysql
```

2. 写压到单连接的程序观察排队：

故意只开 1 条连接，第二个请求开始排队；再用短超时触发 ctx 取消。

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
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(time.Minute)
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		log.Fatalf("begin: %v", err)
	}
	defer tx.Rollback()

	time.Sleep(300 * time.Millisecond)

	_, execErr := tx.ExecContext(ctx,
		"UPDATE accounts SET balance = balance + 1 WHERE id = 1")
	if execErr != nil {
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

3. 运行并观察报错上下文：

盯报错区分是等待执行超时，还是事务被终结后又被触碰。

```bash
go run main.go
```

报错若是 context deadline exceeded，说明语句没按时返回；若是 transaction has already been committed or rolled back，说明取消后仍在继续用这条 tx。

4. 判断 QueryRow 未命中与连接归还：

单行查询用 QueryRow，未命中返回 ErrNoRows，要单独判断，不要当成致命错误。

```go
var balance int
err := db.QueryRowContext(ctx, "SELECT balance FROM accounts WHERE id = ?", 1).Scan(&balance)
if err == sql.ErrNoRows {
	// 未命中：按业务补建或返回空，不当错误上抛
} else if err != nil {
	return err
}
```

QueryRow 只要调用了 Scan，底层 Rows 会自动关闭；从不 Scan 的 QueryRow 同样不归还连接。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 高并发时请求卡在等连接，数据库空闲 | MaxOpenConns 过小或连接被泄漏未归还 | Rows.Close、语句句柄 Close 是否齐全 |
| 日志出现 invalid connection 坏连接报错 | ConnMaxLifetime 长于服务端空闲断开时间 | 服务端 wait_timeout 与池参数谁更短 |
| 偶发 transaction already committed or rolled back | ctx 超时后仍在同一事务上提交或执行 | 取消分支是否只做 Rollback 兜底 |
| 压测建连开销高、CPU 浪费在握手 | MaxIdleConns 设过小，空闲连接被反复回收 | 空闲上限与在用上限是否匹配 |
| 查询偶发等很久，期间取消无效 | 语句没传 ctx，取消传不到驱动层 | 调用链 QueryContext/ExecContext 是否带 ctx |
| 事务互相堵、行锁等待超时 | 隔离级别过高或持锁跨网络调用 | 事务内是否夹了 RPC、循环、外部 IO |
| 单行查询把未命中当致命错误 | 未判断 sql.ErrNoRows | Scan 返回值是否先比对 ErrNoRows |

## 四、五个坑

1. **把 sql.DB 当成单连接到处拷贝**
   现象：每次请求新建 sql.DB，连接无法复用，握手开销高。
   原因：没理解 sql.DB 本来就是池，应全应用复用同一个。
   怎么避免：复用同一个 *sql.DB，按服务端容量配池参数。

2. **忘记 rows.Close()**
   现象：流量一上来池被耗尽，后续请求全部排队。
   原因：连接留在在用集合里没归还。
   怎么避免：每处 Query 都 defer rows.Close()，提前 return 也不遗漏。

3. **事务里夹外部调用**
   现象：行锁等待超时，事务之间互相堵。
   原因：RPC、缓存、发消息都在持锁占连接，拖长锁持有时间。
   怎么避免：事务内只放必要数据库写，外部调用挪到事务外。

4. **ctx 取消后继续提交事务**
   现象：Commit 拿到二次错误，事务状态混乱。
   原因：取消后事务已终结，再 Commit 只会报错。
   怎么避免：取消分支只做 Rollback 兜底并记录，不再触碰已终结事务。

5. **池上限按直觉拍脑袋**
   现象：要么把数据库打满，要么自己排队到超时。
   原因：不对照服务端 max_connections 与上游并发量。
   怎么避免：上线前压测观察等待连接时长与错误率，池大小留余量。

## 五、检查清单

```text
[ ] 池参数四项按服务端容量与超时策略配置，空闲上限不大于在用上限
[ ] 每处 Query/QueryRow 都确认 Rows 会被关闭，提前 return 也不遗漏
[ ] 事务内不夹 RPC、IO、循环等待，持锁路径保持最短
[ ] 所有 SQL 调用走 *Context 版本，超时沿 ctx 传到驱动层
[ ] ctx 取消分支只做 Rollback 兜底，不再触碰已终结事务
[ ] QueryRow 未命中先判断 sql.ErrNoRows，不当致命错误上抛
[ ] 预处理语句在 defer 中关闭，连接换绑行为对照驱动文档确认
[ ] 复杂联表与聚合能判断何时不该用 ORM，回看实际生成 SQL
[ ] 上线前压测观察等待连接时长与错误率，确认池大小留余量
[ ] 练习目录保留 main.go，敢把池调到 1 复现排队与超时现象
```
