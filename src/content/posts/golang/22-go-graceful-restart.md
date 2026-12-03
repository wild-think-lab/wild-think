---
title: Go 服务优雅重启：socket 交接与零丢请求
description: socket 交接：REUSEPORT、fd 热升级，K8s preStop 时序与连接排空怎么验证。
date: 2024-06-22
tags: [Go,部署,后端]
---

### 起因：滚动发版那几十秒，客户端反复报 502 和连接重置

一次滚动发布后，监控里出现一小段 502 和"connection reset"。旧进程收到 TERM 后直接退出，还挂着的长连接被掐断，新进程要等端口释放、完成初始化才接流量，中间出现一个空窗。单进程的优雅关闭（`http.Server.Shutdown` 等待在途请求完成）在另一篇生产服务文章里已经讲过，它解决的是"退出时别硬砍请求"，但发布瞬间的连接中断还牵扯到端口和监听套接字怎么交接。本篇聚焦热升级场景：socket 怎么从父进程交给子进程，进程管理器和 K8s 分别怎么配合。

### 从优雅关闭到零丢请求：Shutdown 为什么还会断新连接

`Shutdown` 的行为是停止接受新连接，等在途请求跑完再退出。它仍然有两个空窗：旧进程退出后、新进程起来并监听成功之前，端口上没有进程接连接；长连接（WebSocket、gRPC stream）在旧进程退出时被关闭，客户端要重连。要做到发布期间尽量不丢请求，思路是让新旧进程在短时间内同时持有监听套接字，旧进程排空存量连接后再退，新进程直接接新连接。这依赖套接字交接，而不是重新 bind 一次端口。

### SO_REUSEPORT：父子进程同端口监听

`SO_REUSEPORT` 让多个进程绑定同一个端口，内核按连接做负载分发。父进程启动子进程时带上这个选项，父子就能同时监听同一个地址，新连接由内核分配到任一侧。Go 里通过 `net.ListenConfig` 设置底层 socket 选项：

```go
lc := net.ListenConfig{
    Control: func(network, address string, c syscall.RawConn) error {
        var opErr error
        err := c.Control(func(fd uintptr) {
            opErr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET,
                syscall.SO_REUSEPORT, 1)
        })
        if err != nil {
            return err
        }
        return opErr
    },
}
ln, err := lc.Listen(context.Background(), "tcp", ":8080")
```

跨平台注意：`SO_REUSEPORT` 常量在不同系统上的可用性以官方文档为准；Windows 与 Linux 的行为有差异，热升级一般跑在 Linux 上。REUSEPORT 方案下新旧进程各自监听，连接不跨进程迁移，旧连接仍留在旧进程上排空。

### net.FileListener 与 exec 热升级：父进程把 fd 传给子进程

更传统的热升级是把监听套接字作为文件描述符传给子进程：父进程先拿到 listener，复制出 `*os.File`，再通过 `exec.Command` 的 `ExtraFiles` 交给子进程，子进程用 `net.FileListener` 还原成 listener，全程不重新 bind。

```go
// 父进程：把 listener 转成 file 传给子进程
tcpLn := ln.(*net.TCPListener)
f, err := tcpLn.File()
if err != nil {
    return err
}
cmd := exec.Command("./app-new")
cmd.ExtraFiles = []*os.File{f}
cmd.Start()

// 子进程：从继承的 fd 还原 listener
f := os.NewFile(3, "listener") // ExtraFiles 从 fd 3 起编号
ln, err := net.FileListener(f)
```

要点：`TCPListener.File()` 会复制底层 fd，返回的文件描述符在子进程侧独立使用；编号从 3 开始（0、1、2 是标准输入输出错误）。这套机制实现起来要处理信号转发、父子握手确认子进程就绪、父进程排空后退出，生产上通常直接用成熟框架，而不是从零写交接逻辑。

### systemd ExecReload 与 KillSignal 配合

用 systemd 托管时，热升级可以绑到 `ExecReload`：重载动作触发新二进制启动并交接套接字。service 单元里要明确信号行为：

```ini
[Service]
ExecStart=/usr/local/bin/app
ExecReload=/usr/local/bin/app reload
KillSignal=SIGTERM
# 给排空留足时间，超时后 systemd 才发 SIGKILL
TimeoutStopSec=30
```

`KillSignal` 决定停止时先发哪个信号；`TimeoutStopSec` 内进程没退出才被强杀。配合应用内的排空超时，要让 systemd 的停止时限大于应用优雅关闭的超时，否则连接还没排空就被 SIGKILL。信号转发是否由 systemd 完成、子进程是否保持同一 cgroup，以对应 unit 配置为准。

### K8s 下：preStop 与 terminationGracePeriodSeconds 的时序

容器场景的"交接"由控制器和探针完成，时序比裸机更重要：

1. 端点控制器先把 Pod 从 readiness 后端列表摘除（依赖 `/readyz` 不通过或 preStop 延迟）。
2. `preStop` 钩子执行：等待连接排空、关闭长连接。
3. `terminationGracePeriodSeconds` 倒计时结束后，仍在的进程收到 SIGKILL。

```yaml
spec:
  containers:
  - name: app
    lifecycle:
      preStop:
        exec:
          command: ["/bin/sh", "-c", "sleep 5"]
    terminationGracePeriodSeconds: 30
```

`preStop` 里的等待是为了给摘流量留传播时间——摘端点到所有代理感知到有延迟，立刻退出会有新连接打过来。验证排空是否生效，要看发布期间旧 Pod 的连接数是不是平滑归零、有没有连接重置；可以在旧进程退出前统计在途请求数和长连接数，日志里对照排空时长。

### 场景对照

| 场景 | 交接方式 | 关键配合 |
| --- | --- | --- |
| 单机滚动发版 | REUSEPORT 父子同端口 | 内核分发新连接，旧进程排空存量 |
| 二进制热升级 | FileListener + ExtraFiles 传 fd | 子进程就绪握手，父进程再退出 |
| systemd 托管 | ExecReload 触发重载 | TimeoutStopSec 大于应用排空超时 |
| K8s 容器 | preStop + 摘端点 | grace period 覆盖排空与传播延迟 |
| 长连接服务 | 旧进程优雅关闭 + 客户端重连 | 监控重置与重连成功率 |

### 本章要点

- Shutdown 只解决退出时不硬砍请求，发布空窗和长连接中断要靠套接字交接，不能靠重新 bind 端口
- SO_REUSEPORT 让父子进程同端口监听，内核分发新连接；跨平台常量与行为以官方文档为准
- 热升级可用 FileListener 配合 exec.ExtraFiles 传 fd，子进程从 fd 3 起还原 listener，需做就绪握手
- systemd 用 ExecReload 加重载，KillSignal 与 TimeoutStopSec 要给足排空时间
- K8s 先摘端点再走 preStop，grace period 覆盖摘流量传播延迟；发布后要验证连接平滑归零、无重置
