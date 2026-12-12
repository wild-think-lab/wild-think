---
title: 数据持久化与 SQL：连接池、事务与超时控制（手把手）
module: 核心篇
summary: 从"数据库连接数莫名打满"讲起，先讲 database/sql 的连接池参数含义，再动手连 MySQL/SQLite 跑通 CRUD、参数化查询、事务与回滚、context 超时与重试，最后用连接池指标与慢查询日志定位一次真实性能问题。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum` 装 MySQL（需换源），Rocky 用 `dnf install mysql-server`，Ubuntu 用 `apt install mysql-server`；**`go-sql-driver/mysql` 需要网络或 GOPROXY**。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Go | 1.21+ | |
| 数据库 | MySQL 8 / MariaDB 10.6+ | 已有第 2 章环境 |
| 或者 | SQLite（纯本地，零依赖） | 备选路线 |
| 驱动 | `go-sql-driver/mysql` 或 `mattn/go-sqlite3` | |

```bash
go version
mkdir -p ~/go-lab/db && cd ~/go-lab/db && go mod init example.com/db
mysql --version 2>/dev/null || echo "无 MySQL，走 SQLite 路线"
# 预期：go1.21+；MySQL 版本或提示
```

### 第 0 步：准备库与账号

```bash
mysql -uroot -p <<'SQL'
CREATE DATABASE IF NOT EXISTS golab DEFAULT CHARSET utf8mb4;
CREATE USER IF NOT EXISTS 'gouser'@'%' IDENTIFIED BY 'GoPass-2026';
GRANT ALL PRIVILEGES ON golab.* TO 'gouser'@'%';
FLUSH PRIVILEGES;
SQL
# 预期：无输出即成功
```

**没有 MySQL**：改用 SQLite

```bash
sudo dnf install -y gcc sqlite-devel 2>/dev/null || sudo apt install -y gcc libsqlite3-dev
go get github.com/mattn/go-sqlite3
# 后面把 driver 换成 "sqlite3"，DSN 换成 "./demo.db"
```

## 一、先弄懂：database/sql 是"池"，不是"连接"

| 概念 | 说明 | 常见误解 |
| --- | --- | --- |
| `*sql.DB` | 连接池句柄，并发安全 | 以为是一个连接 |
| `MaxOpenConns` | 最大打开连接数（含使用中+空闲） | 设 0 = 无限制（危险） |
| `MaxIdleConns` | 最大空闲连接数 | 设太小会频繁建连 |
| `ConnMaxLifetime` | 连接最长存活（防被中间设备掐断） | 设太长会用到死连接 |
| `ConnMaxIdleTime` | 空闲多久回收 | |

### 三条必须设的参数

```go
db.SetMaxOpenConns(20)
db.SetMaxIdleConns(20)          // 与 MaxOpen 相等，避免频繁创建
db.SetConnMaxLifetime(30 * time.Minute)
```

**MySQL 默认 `wait_timeout=28800`（8 小时）**，但如果中间有 LB/NAT，实际掐断可能只有几分钟——所以 `ConnMaxLifetime` 要小于它。

### 参数化查询为什么必须

```go
// 错：拼接 SQL，注入
q := "SELECT * FROM users WHERE name = '" + name + "'"

// 对：占位符
db.Query("SELECT id FROM users WHERE name = ?", name)
```

**`?` 由驱动做转义**，永远不要把用户输入拼进 SQL。

## 二、动手 A：连上并跑通 CRUD

### 第 1 步：建表

```bash
cat > schema.sql <<'EOF'
CREATE TABLE IF NOT EXISTS users (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  name       VARCHAR(64) NOT NULL,
  age        INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
EOF

mysql -ugouser -pGoPass-2026 golab < schema.sql
mysql -ugouser -pGoPass-2026 golab -e "SHOW TABLES;"
# 预期：users
```

### 第 2 步：连接与 Ping

```bash
go get github.com/go-sql-driver/mysql

cat > main.go <<'EOF'
package main

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"os"
	"time"

	_ "github.com/go-sql-driver/mysql"
)

func openDB() (*sql.DB, error) {
	dsn := os.Getenv("DSN")
	if dsn == "" {
		dsn = "gouser:GoPass-2026@tcp(127.0.0.1:3306)/golab?parseTime=true&charset=utf8mb4&loc=Local"
	}
	db, err := sql.Open("mysql", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(20)
	db.SetMaxIdleConns(20)
	db.SetConnMaxLifetime(30 * time.Minute)
	db.SetConnMaxIdleTime(5 * time.Minute)

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("ping: %w", err)
	}
	return db, nil
}

func main() {
	db, err := openDB()
	if err != nil {
		log.Fatalf("连接失败: %v", err)
	}
	defer db.Close()
	fmt.Println("连接成功")
}
EOF

go run .
# 预期：连接成功
```

**`parseTime=true` 必须加**：否则 `DATETIME` 扫进 `time.Time` 会失败。

### 第 3 步：插入（三种方式）

```bash
cat > crud.go <<'EOF'
package main

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

func insertDemo(ctx context.Context, db *sql.DB) error {
	// ① 单行，拿自增 ID
	res, err := db.ExecContext(ctx, "INSERT INTO users(name, age) VALUES(?, ?)", "水冰月", 20)
	if err != nil {
		return fmt.Errorf("insert: %w", err)
	}
	id, _ := res.LastInsertId()
	affected, _ := res.RowsAffected()
	fmt.Printf("插入 id=%d affected=%d\n", id, affected)

	// ② 冲突忽略
	res2, err := db.ExecContext(ctx,
		"INSERT IGNORE INTO users(name, age) VALUES(?, ?)", "水冰月", 21)
	if err != nil {
		return err
	}
	n2, _ := res2.RowsAffected()
	fmt.Printf("重复插入 affected=%d（应为 0）\n", n2)

	// ③ 冲突则更新
	res3, err := db.ExecContext(ctx,
		"INSERT INTO users(name, age) VALUES(?, ?) ON DUPLICATE KEY UPDATE age = VALUES(age)",
		"水冰月", 22)
	if err != nil {
		return err
	}
	n3, _ := res3.RowsAffected()
	fmt.Printf("upsert affected=%d（2 表示更新）\n", n3)

	// ④ 批量：一个事务里多行
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	stmt, err := tx.PrepareContext(ctx, "INSERT INTO users(name, age) VALUES(?, ?)")
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, u := range [][2]any{{"水野亚美", 21}, {"火野丽", 19}, {"木野真琴", 23}} {
		if _, err := stmt.ExecContext(ctx, u[0], u[1]); err != nil {
			return fmt.Errorf("batch: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	fmt.Println("批量插入完成")
	_ = time.Now()
	return nil
}
EOF

cat > main.go <<'EOF'
package main

import (
	"context"
	"log"
	"time"
)

func main() {
	db, err := openDB()
	if err != nil {
		log.Fatalf("连接失败: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := insertDemo(ctx, db); err != nil {
		log.Fatalf("写入失败: %v", err)
	}
}
EOF

go run .
# 预期：插入 id=1 affected=1 / 重复插入 affected=0 / upsert affected=2 / 批量插入完成
```

### 第 4 步：查询（单行、多行、NULL）

```bash
cat > query.go <<'EOF'
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

func queryDemo(ctx context.Context, db *sql.DB) error {
	// 单行
	var name string
	var age int
	err := db.QueryRowContext(ctx, "SELECT name, age FROM users WHERE id = ?", 1).Scan(&name, &age)
	if errors.Is(err, sql.ErrNoRows) {
		fmt.Println("id=1 不存在")
	} else if err != nil {
		return err
	} else {
		fmt.Printf("单行: %s %d\n", name, age)
	}

	// 多行
	rows, err := db.QueryContext(ctx,
		"SELECT id, name, age FROM users WHERE age >= ? ORDER BY age DESC", 20)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, a int
		var n string
		if err := rows.Scan(&id, &n, &a); err != nil {
			return err
		}
		fmt.Printf("行: id=%d name=%s age=%d\n", id, n, a)
	}
	if err := rows.Err(); err != nil { // 别忘了检查
		return err
	}

	// NULL 处理
	var cnt sql.NullInt64
	if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM users WHERE age > ?", 100).Scan(&cnt); err != nil {
		return err
	}
	fmt.Printf("age>100 数量 valid=%v value=%d\n", cnt.Valid, cnt.Int64)
	return nil
}
EOF

sed -i 's|if err := insertDemo(ctx, db); err != nil {|if err := queryDemo(ctx, db); err != nil {|' main.go
go run .
# 预期：单行 / 若干行 / age>100 数量 valid=true value=0
```

**`rows.Err()` 必须检查**：循环中途出错时 `Next()` 返回 false，错误只在 `Err()` 里。

## 三、动手 B：事务、隔离与回滚

### 第 1 步：转账（经典事务场景）

```bash
cat > schema2.sql <<'EOF'
CREATE TABLE IF NOT EXISTS accounts (
  id      BIGINT PRIMARY KEY,
  owner   VARCHAR(64) NOT NULL,
  balance BIGINT NOT NULL,
  CHECK (balance >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO accounts(id, owner, balance) VALUES
 (1,'水冰月',1000),(2,'水野亚美',1000);
EOF
mysql -ugouser -pGoPass-2026 golab < schema2.sql

cat > transfer.go <<'EOF'
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

var ErrInsufficient = errors.New("余额不足")

func transfer(ctx context.Context, db *sql.DB, from, to int64, amount int64) error {
	if amount <= 0 {
		return errors.New("金额必须为正")
	}

	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return err
	}
	defer tx.Rollback() // 已 Commit 后再 Rollback 是安全的（返回 ErrTxDone）

	// ① 扣款（条件更新防超扣）
	res, err := tx.ExecContext(ctx,
		"UPDATE accounts SET balance = balance - ? WHERE id = ? AND balance >= ?",
		amount, from, amount)
	if err != nil {
		return fmt.Errorf("扣款: %w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrInsufficient
	}

	// ② 入账
	if _, err := tx.ExecContext(ctx,
		"UPDATE accounts SET balance = balance + ? WHERE id = ?", amount, to); err != nil {
		return fmt.Errorf("入账: %w", err)
	}

	return tx.Commit()
}

func showBalances(ctx context.Context, db *sql.DB) {
	rows, _ := db.QueryContext(ctx, "SELECT id, owner, balance FROM accounts ORDER BY id")
	defer rows.Close()
	for rows.Next() {
		var id, bal int64
		var owner string
		_ = rows.Scan(&id, &owner, &bal)
		fmt.Printf("  #%d %s = %d\n", id, owner, bal)
	}
}

func transferDemo(ctx context.Context, db *sql.DB) {
	fmt.Println("转账前:")
	showBalances(ctx, db)

	if err := transfer(ctx, db, 1, 2, 300); err != nil {
		fmt.Println("转账失败:", err)
	} else {
		fmt.Println("转账 300 成功")
	}
	fmt.Println("转账后:")
	showBalances(ctx, db)

	if err := transfer(ctx, db, 1, 2, 999999); err != nil {
		fmt.Println("大额转账失败:", err)
	} else {
		fmt.Println("大额转账成功（不应该）")
	}
	fmt.Println("大额失败后（余额应未变）:")
	showBalances(ctx, db)
}
EOF

sed -i 's|if err := queryDemo(ctx, db); err != nil {|if err := transferDemo(ctx, db); err != nil {|' main.go
go run .
# 预期：转账前后余额变化正确；大额失败: 余额不足；第三次余额未变
```

### 第 2 步：验证回滚真的回滚

```bash
cat > rollback.go <<'EOF'
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

func rollbackDemo(ctx context.Context, db *sql.DB) {
	tx, _ := db.BeginTx(ctx, nil)
	_, _ = tx.ExecContext(ctx, "UPDATE accounts SET balance = balance + 500 WHERE id = 1")
	fmt.Println("事务内加了 500（未提交）")
	_ = tx.Rollback()

	var bal int64
	_ = db.QueryRowContext(ctx, "SELECT balance FROM accounts WHERE id = 1").Scan(&bal)
	fmt.Printf("回滚后 #1 余额 = %d\n", bal)

	// 用 panic 模拟中途崩溃：defer Rollback 会兜住
	func() {
		tx2, _ := db.BeginTx(ctx, nil)
		defer func() {
			if r := recover(); r != nil {
				_ = tx2.Rollback()
				fmt.Println("panic 后已回滚:", r)
			}
		}()
		_, _ = tx2.ExecContext(ctx, "UPDATE accounts SET balance = balance - 100 WHERE id = 1")
		panic(errors.New("业务校验失败"))
	}()
	_ = db.QueryRowContext(ctx, "SELECT balance FROM accounts WHERE id = 1").Scan(&bal)
	fmt.Printf("panic 回滚后 #1 余额 = %d\n", bal)
}
EOF
# 把 main 里的 transferDemo 调用改为 rollbackDemo（手改一行即可）
sed -i 's|transferDemo(ctx, db)|rollbackDemo(ctx, db)|' main.go
go run . 2>&1 | tail -6
# 预期：事务内加了 500（未提交）/ 回滚后余额不变 / panic 后已回滚 / 余额仍不变
```

**`defer tx.Rollback()` 是标准兜底**：无论正常返回还是 panic，未提交的事务都会被回滚。

## 四、动手 C：超时、重试与连接池观测

### 第 1 步：超时（context 是唯一正解）

```bash
cat > timeout.go <<'EOF'
package main

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

func timeoutDemo(db *sql.DB) {
	// 查询超时 100ms（用 SLEEP 模拟慢查询）
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	start := time.Now()
	_, err := db.ExecContext(ctx, "SELECT SLEEP(1)")
	fmt.Printf("耗时=%v err=%v\n", time.Since(start).Round(time.Millisecond), err)

	// 对照：足够长的超时
	ctx2, cancel2 := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel2()
	start = time.Now()
	_, err = db.ExecContext(ctx2, "SELECT SLEEP(1)")
	fmt.Printf("耗时=%v err=%v\n", time.Since(start).Round(time.Millisecond), err)
}
EOF
# 手动把 main 的调用改成 timeoutDemo(db)
go run . 2>&1 | tail -3
# 预期：约 100ms 后 context deadline exceeded；第二次约 1s 成功
```

**注意**：MySQL 侧查询可能仍在跑（`context` 取消会让驱动断开，服务端随之终止），但连接可能被标记为坏连接而丢弃——这也是为什么要设 `ConnMaxLifetime`。

### 第 2 步：观测连接池

```bash
cat > pool.go <<'EOF'
package main

import (
	"context"
	"database/sql"
	"fmt"
	"sync"
	"time"
)

func poolDemo(ctx context.Context, db *sql.DB) {
	db.SetMaxOpenConns(5)
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx2, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			var n int
			_ = db.QueryRowContext(ctx2, "SELECT 1").Scan(&n)
		}()
	}
	time.Sleep(200 * time.Millisecond)
	s := db.Stats()
	fmt.Printf("Open=%d InUse=%d Idle=%d WaitCount=%d WaitDuration=%v MaxOpen=%d\n",
		s.OpenConnections, s.InUse, s.Idle, s.WaitCount, s.WaitDuration.Round(time.Millisecond), s.MaxOpenConnections)
	wg.Wait()

	s = db.Stats()
	fmt.Printf("结束后 Open=%d InUse=%d Idle=%d\n", s.OpenConnections, s.InUse, s.Idle)
}
EOF
go run . 2>&1 | tail -3
# 预期：MaxOpen=5、InUse 接近 5、WaitCount > 0；结束后 InUse=0
```

| 指标 | 含义 | 异常信号 |
| --- | --- | --- |
| `OpenConnections` | 已打开总数 | 长期等于 MaxOpen 且 InUse 满 |
| `InUse` | 使用中 | 持续 = MaxOpen |
| `WaitCount` | 等待次数 | 持续增长 → 池太小或查询太慢 |
| `WaitDuration` | 等待总时长 | 增长快 → 同上 |

### 第 3 步：带退避的重试（只重试可重试错误）

```bash
cat > retry.go <<'EOF'
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/rand"
	"time"

	"github.com/go-sql-driver/mysql"
)

func isRetryable(err error) bool {
	var me *mysql.MySQLError
	if errors.As(err, &me) {
		switch me.Number {
		case 1213, 1205: // 死锁、锁等待超时
			return true
		}
	}
	return false
}

func withRetry(ctx context.Context, db *sql.DB, fn func(context.Context) error) error {
	const maxAttempts = 4
	var lastErr error
	for i := 0; i < maxAttempts; i++ {
		if err := fn(ctx); err != nil {
			lastErr = err
			if !isRetryable(err) {
				return err
			}
			backoff := time.Duration(1<<i) * 100 * time.Millisecond
			jitter := time.Duration(rand.Intn(50)) * time.Millisecond
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(backoff + jitter):
			}
			continue
		}
		return nil
	}
	return fmt.Errorf("重试 %d 次仍失败: %w", maxAttempts, lastErr)
}

func retryDemo(ctx context.Context, db *sql.DB) {
	err := withRetry(ctx, db, func(c context.Context) error {
		var n int
		return db.QueryRowContext(c, "SELECT 1").Scan(&n)
	})
	fmt.Println("带重试查询:", err)
}
EOF
go run . 2>&1 | tail -2
# 预期：带重试查询: <nil>
```

**只重试"确定可重试"的错误**（死锁、锁超时、连接被掐）；业务错误重试只会更糟。

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `dial tcp ... connect: refused` | 库没起/端口错 | `ss -lntp \| grep 3306` |
| `Access denied` | 账号/密码/host 不匹配 | `SELECT user,host FROM mysql.user` |
| `invalid connection` | 连接被中间设备掐断 | `ConnMaxLifetime` 调小 |
| `sql: Scan error ... []uint8 into time.Time` | 缺 `parseTime=true` | DSN |
| `too many connections` | 池上限 > 库上限 | 两边一起算 |
| 事务未生效 | 没 `Commit`/`Rollback` | 看 `defer tx.Rollback()` |
| 查询卡死 | 没传 ctx | 全链 `Context` 方法 |
| 死锁 `1213` | 事务加锁顺序不一致 | 统一顺序 + 重试 |

## 六、五个坑

1. **`sql.Open` 不 Ping**
   现象：直到第一次查询才发现连不上。
   怎么避免：启动时 `PingContext` 带超时。

2. **`MaxOpenConns` 不设**
   现象：高并发时把数据库连接打满。
   怎么避免：显式设，并与 DBA 侧 `max_connections` 对齐。

3. **`rows` 不关**
   现象：连接泄漏，池耗尽。
   怎么避免：`defer rows.Close()`。

4. **拼接 SQL**
   现象：注入 + 无法复用执行计划。
   怎么避免：一律占位符。

5. **重试一切错误**
   现象：把业务错误重试成重复扣款。
   怎么避免：只重试可重试错误码 + 幂等键。

## 七、本章要点与练习

**要点**

- `*sql.DB` 是连接池，三参数必须显式设；
- 一律占位符，禁止拼接；
- `QueryRow.Scan` 要处理 `sql.ErrNoRows`，`rows` 要检查 `Err()`；
- 事务要 `defer Rollback` + 条件更新防超扣；
- 超时靠 `context`，重试只针对可重试错误。

**练习**

1. 连上 MySQL，插入 5 个用户并查询 age>=20。
2. 用 `INSERT ... ON DUPLICATE KEY UPDATE` 做一次 upsert，观察 affected 为 2。
3. 写一个转账函数，验证余额不足时整体回滚。
4. 用 100ms 超时跑 `SELECT SLEEP(1)`，记录耗时与错误。
5. 打印 `db.Stats()`，把 `MaxOpenConns` 设为 5 造并发，观察 `WaitCount` 增长。
