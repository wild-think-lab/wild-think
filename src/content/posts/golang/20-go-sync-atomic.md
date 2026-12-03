---
title: Go 的 sync 与原子操作：Mutex、RWMutex、atomic 的选型
description: Mutex、RWMutex、atomic 怎么选，锁不可重入、写多反而慢，Once/Pool 误用与伪共享。
date: 2024-05-31
tags: [Go,并发,性能]
---

### 起因：两个计数器各用了一种写法，压测结果差出三倍

压测一个并发上报服务：A 路径用 `sync.Mutex` 包着计数器自增，B 路径换成 `atomic.AddInt64`，同样的 QPS 下 B 的 CPU 占用只有 A 的三分之一。再看另一个读多写少的配置缓存，一开始上了 `RWMutex`，后来发现写操作占比并不低，读锁写锁之间的争抢反而比普通 Mutex 更重。这篇把三种同步原语的选择判据讲清楚，顺带把 Once、Pool、复制锁和伪共享这几个高频坑列出来。

### 三种原语的选择判据

先按"保护什么"来选，而不是上来就加锁：

- 保护一段需要多条语句完成的临界区（读改写、多字段一致性）：用 `sync.Mutex`。
- 单个整数、指针等标量的无锁更新：用 `sync/atomic`。
- 读远多于写、且读可以并发：才考虑 `sync.RWMutex`。

```go
type Counter struct {
    mu    sync.Mutex
    value int64
}

func (c *Counter) Inc() {
    c.mu.Lock()
    defer c.mu.Unlock()
    c.value++
}
```

判据里最容易被忽略的一条：atomic 只保证单个变量的原子访问，它不保护两个变量之间的一致性。要同时改两个字段，还是得用 Mutex，或者把两个字段塞进一个 struct 用原子指针整体替换。

### Mutex 不可重入，RWMutex 在写多场景反而更慢

Go 的 `sync.Mutex` 不可重入：同一个 goroutine 拿到锁之后再次 `Lock()`，不会把计数加一，而是自己等自己，直接死锁。这一点和 Java 的 `ReentrantLock` 不同，写代码时不要在持锁方法里再调用另一个持锁方法。

`RWMutex` 看着适合"读多写少"，但它有额外开销：维护读者计数、区分读锁写锁状态。如果写占比上来，或者读锁持有时间很短，RWMutex 内部的状态竞争会比普通 Mutex 更重，压测上反而更慢。判断要不要用，先看读写比例和临界区时长，不要凭名字选型：

```go
// 读多写少、读临界区较长时再用
var cacheMu sync.RWMutex
cache := map[string]string{}

func Get(k string) string {
    cacheMu.RLock()
    defer cacheMu.RUnlock()
    return cache[k]
}
```

另外注意：`RWMutex` 不支持升级，持读锁时不能直接升成写锁；写锁等待期间，新的读锁也会被挡住，避免写者饿死。

### atomic.Int64（Go 1.19+）与 CompareAndSwap 的适用

老写法是 `atomic.AddInt64(&n, 1)`、`atomic.CompareAndSwapInt64(&n, old, new)`，需要传指针。Go 1.19 起标准库提供了类型化包装 `atomic.Int64`、`atomic.Int32`、`atomic.Pointer[T]` 等，方法调用更直观：

```go
var n atomic.Int64

func inc() {
    n.Add(1)
}

func swap(old, new int64) bool {
    return n.CompareAndSwap(old, new)
}
```

CAS（CompareAndSwap）适合"先看一眼当前值，符合预期才更新"的场景，比如状态机流转、无锁队列节点交换。但 CAS 失败要重试，重试次数多了会退化成自旋，热点变量上反而不如 Mutex 稳。版本敏感：`atomic.Int64` 这类泛型包装需要 Go 1.19 及以上；更早版本只能用 `atomic.AddInt64` 等函数式 API。

### sync.Once 与 sync.Pool 的误用

`sync.Once` 用于"只初始化一次"，典型是单例、懒加载资源。常见误用是把 Once 复制到另一个 struct 里，两个副本各自执行一次；Once 必须按指针使用。另一个坑是在 Once 的函数里做会失败的初始化（比如连外部服务），失败后没有重试入口，Once 已经被标记完成。

```go
var once sync.Once
var client *http.Client

func Client() *http.Client {
    once.Do(func() {
        client = &http.Client{Timeout: 10 * time.Second}
    })
    return client
}
```

`sync.Pool` 是临时对象复用池，用来减轻 GC 压力，不是缓存：池里的对象会在 GC 时被清空，不能用来长期保存有状态数据。误用方式包括把连接、session 放进 Pool 指望一直留着，或者 Put 之后还继续引用原对象导致脏数据。从 Pool 取出来的对象必须重置字段再用。

### 复制含锁 struct：copylocks 与锁粒度、伪共享

含锁的 struct 不能按值复制：复制出来的副本拿到的是锁状态的快照，两个副本各自加锁互不排斥，临界区就失效了。`go vet` 对这种情况报 `copylocks`：

```
./service.go:18:9: assignment copies lock value to s2: service.Stat
```

规避方式是 struct 始终按指针传递，构造函数返回指针。锁粒度上，能锁小字段就别锁整个 struct；临界区里不要做 IO、不要调可能阻塞的外部函数。还有一个底层细节是伪共享：两个频繁更新的字段落在同一个 CPU 缓存行上，即使分属不同变量，也会因为缓存行失效互相拖慢。延迟敏感的计数器可以把字段按缓存行间隔排布，具体间隔以目标平台和实测为准。

### 选型对照

| 场景 | 原语 | 不适用的情况 |
| --- | --- | --- |
| 多语句临界区、多字段一致性 | sync.Mutex | 单变量自增，用 Mutex 是过度加锁 |
| 读远多于写、读临界区长 | sync.RWMutex | 写占比高或读临界区短，反而更慢 |
| 单标量无锁自增/取值 | atomic.Int64（1.19+） | 需要同时改两个字段，atomic 保不了一致性 |
| 状态机、无锁节点交换 | CAS 重试 | 热点变量 CAS 频繁失败，退化成自旋 |
| 一次性初始化 | sync.Once | 初始化可能失败需要重试的场景 |
| 临时对象复用、减 GC | sync.Pool | 长期保存有状态对象，GC 会清空 |

### 本章要点

- 选型先看保护什么：多语句临界区用 Mutex，单标量用 atomic，读多写少才考虑 RWMutex
- Mutex 不可重入，持锁方法里不要再调持锁方法；RWMutex 写多或读临界区短时比普通 Mutex 更慢
- atomic 只保证单变量原子性，跨字段一致性仍要加锁；atomic.Int64 是 1.19+ 的类型化包装
- Once 必须按指针用，初始化失败没有重试入口；Pool 是临时复用不是缓存，GC 会清空
- 含锁 struct 按指针传递，避免 copylocks；缩小临界区，注意缓存行伪共享对热点计数器的影响
