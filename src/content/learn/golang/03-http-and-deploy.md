---
title: HTTP 服务与部署：从 handler 到 systemd
module: 熟练篇
summary: 中间件怎么串、超时为什么要分四种、优雅退出为什么必须做，讲清再把它部到一台机器上。
minutes: 50
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「golang」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

Go 标准库 `net/http` 就能起一个 Web 服务：注册 handler 处理请求，中间件横切日志鉴权，再配好超时与退出逻辑，编译成单二进制交给 systemd 托管。这一章讲 handler 与路由、中间件链、超时设置、优雅退出，以及部署到机器上的收尾；Go 并发在并发那一章，测试与性能在测试那一章。

### handler 与路由

handler 是满足 `func(w, r)` 签名的函数，接收响应写入器与请求对象。`http.HandleFunc` 把路径映射到 handler；路由按路径匹配，请求进来找到对应 handler 执行。handler 内部分解请求、处理业务、写响应状态与内容。

### 中间件链

中间件包裹 handler：在外层做日志、鉴权、 recovered，再调用内层 handler。多个中间件按包裹顺序形成链：先注册的在最外层，请求自上而下穿过，响应再反向出来。公共横切逻辑放中间件，不重复写进每个 handler。

### 四种超时

```
读头超时：等待请求头读完的时间
读体超时：等待请求体读完
写超时：响应写出的总时限
空闲超时：长连接保持空闲的时限
```

超时不分清楚，慢客户端会把连接挂住占满资源。服务端要按业务响应预期分别设置，避免一个超时套所有环节。

### 优雅退出

收到终止信号时，直接退出会断开正在处理的请求。优雅退出：监听信号，停止接收新连接，等在途请求处理完再退出。`signal.Notify` 接信号，`Shutdown` 通知服务排空连接。配合超时限制等待时间，避免卡死不退。

### 单二进制与 systemd 托管

Go 编译成单个可执行文件，部署只需拷贝二进制与配置；进程由 systemd 拉起、崩溃重启、日志进 journald。unit 的启动命令指向二进制路径，工作目录与环境在 unit 声明；systemd 细节在 systemd 那一章。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| handler | 处理请求并写响应的函数 |
| 路由 | 路径到 handler 的映射 |
| 中间件 | 包裹 handler 的横切逻辑层 |
| 读头/读体超时 | 等待请求头与请求体的时限 |
| 写超时 | 响应写出的总时限 |
| 优雅退出 | 停新连接后等待在途请求完成再退出 |
| signal.Notify | 接收系统终止信号 |
| Shutdown | 通知服务排空连接后关闭 |

合格服务与凑出来的，差别在中间件分层、超时分四类、退出排空在途、部署托管规范：

- 合格：handler 只写业务，横切进中间件，超时分项设置，信号触发 Shutdown 排空，二进制交 systemd 托管。
- 不合格：鉴权日志复制进每个 handler，一个超时套全部，直接退出断在途请求，手动起进程无人接管。

**底线：handler 处理业务，中间件做横切；超时分读头、读体、写、空闲；信号触发 Shutdown 等在途完成；编译单二进制交 systemd。**

## 二、动手：一个能上线的服务骨架

1. 注册 handler：

```go
package main

import (
    "net/http"
)

func hello(w http.ResponseWriter, r *http.Request) {
    w.Write([]byte("ok"))
}

func main() {
    http.HandleFunc("/hello", hello)
}
```

handler 从 `*http.Request` 取参数，往 `ResponseWriter` 写响应。

2. 写一个日志中间件：

```go
func logging(next http.Handler) http.Handler {
    return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
        // 进入前记录方法与路径
        next.ServeHTTP(w, r)
        // 离开后记录耗时
    })
}

http.Handle("/hello", logging(http.HandlerFunc(hello)))
```

中间件接收内层 handler，返回新 handler；公共逻辑包在 `next.ServeHTTP` 前后。

3. 配置服务超时：

```go
srv := &http.Server{
    Addr:         ":8080",
    ReadHeaderTimeout: 5 * time.Second,
    ReadTimeout:    10 * time.Second,
    WriteTimeout:   10 * time.Second,
    IdleTimeout:    60 * time.Second,
}
```

按业务预期分别设时限；长接口单独评估写超时，不要留默认无限制。

4. 优雅退出：

```go
sig := make(chan os.Signal, 1)
signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
<-sig

ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
defer cancel()
srv.Shutdown(ctx)
// 预期：收到信号后停止接新连接，等在途请求 10 秒内完成再退出
```

退出等待设上限，超时强制结束；在途请求给合理排空时间。

5. 编译并交给 systemd：

```bash
GOOS=linux go build -o app .
# 预期：产出单二进制；拷贝到服务器后由 unit 用 ExecStart 拉起
```

```ini
[Service]
User=app
ExecStart=/opt/app/app
Restart=on-failure
Environment=APP_ENV=prod
```

二进制路径与环境在 unit 声明；日志走 journald，崩溃由 systemd 重启。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 公共逻辑散在各 handler | 未抽中间件 | 把日志鉴权 recovered 提为中间件链 |
| 慢客户端挂住大量连接 | 超时未分项设置 | 核对读头、读体、写、空闲超时 |
| 重启时在途请求被断开 | 未做优雅退出 | 信号后调用 Shutdown 排空连接 |
| Shutdown 一直不退 | 在途请求不结束且无等待上限 | 给退出上下文加超时，超时强制结束 |
| 鉴权日志重复编写 | 横切逻辑未分层 | 按中间件顺序包裹统一处理 |
| 部署靠手动起进程 | 未交 systemd 托管 | 写 unit 配启动用户、重启与环境 |
| 服务绑在回环地址外部不可达 | 监听地址配置不当 | 核对 Addr 绑定网卡或 0.0.0.0 |
| 二进制在别的机器跑不起来 | 依赖或架构未对齐 | 确认编译目标系统与静态依赖 |

## 四、五个坑

1. **横切逻辑复制进每个 handler**
   现象：日志鉴权代码在各 handler 重复，改一处要改多处。
   原因：没用中间件分层。
   怎么避免：公共横切包成中间件，handler 只留业务。

2. **一个超时套所有环节**
   现象：长接口被写超时截断，或慢客户端挂住连接。
   原因：读头、读体、写、空闲没分项设置。
   怎么避免：按业务预期分别配置四类超时。

3. **收到信号直接退出**
   现象：发版重启时在途请求被中断报错。
   原因：没有优雅退出排空连接。
   怎么避免：监听信号后 Shutdown，等待在途完成，设退出超时上限。

4. **Shutdown 等待无上限**
   现象：个别卡住连接导致服务不退。
   原因：退出上下文没设超时。
   怎么避免：Shutdown 传带超时的 context，超时后强制结束。

5. **手动起进程不托管**
   现象：关掉会话进程消失，崩溃无人拉起。
   原因：未交 systemd 管理。
   怎么避免：编译二进制后写 unit，配启动用户、重启策略与环境。

## 五、检查清单

```
[ ] 会写 net/http handler 并注册路由
[ ] 理解中间件包裹 handler 的链式顺序
[ ] 会把日志鉴权等横切逻辑抽成中间件
[ ] 认得读头、读体、写、空闲四类超时
[ ] 会按业务预期分项设置超时
[ ] 理解优雅退出是停新连接后等在途完成
[ ] 会用 signal.Notify 接信号、Shutdown 排空连接
[ ] 会给退出等待加超时上限
[ ] 会交叉编译单二进制并用 systemd unit 托管
[ ] 有练习目录，敢写一个带中间件与优雅退出的最小服务并编译运行
```
