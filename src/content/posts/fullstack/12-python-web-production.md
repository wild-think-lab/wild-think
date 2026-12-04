---
title: Python Web 服务上生产：从 demo 到能扛住
description: Python Web 上生产：网关协议与并发数估算，反向代理头，依赖锁定与虚拟环境，优雅重启、健康检查与日志。
date: 2023-12-10
tags: [Python,HTTP,部署,后端]
---

### 起因：demo 跑得好好的，上了线却扛不住

本地用框架自带的开发服务器跑通接口，直接部署到线上，一有并发就响应变慢、进程崩了没人拉起、静态文件发得慢。开发服务器面向调试设计，不是为生产并发与稳定性准备的。从 demo 到能扛住，要把运行网关、并发规模、前置代理、依赖环境、退出方式和观测日志逐项补上。这一篇按上线顺序梳理：选哪种网关与并发模型、worker 数怎么估、反向代理配哪些头、依赖怎么锁、怎么优雅重启与探活，最后讲日志与异常上报。

### 开发服务器为什么不能上生产

框架自带的 `flask run`、`runserver` 这类命令只适合开发调试。它们多为单进程单线程，并发能力极低；崩了没有进程管理自动拉起；自带的文件监控 reloader 在生产上白白消耗资源；官方也明确说明不要用于生产。生产必须换成正式的 WSGI/ASGI 网关进程，再由系统服务或容器编排负责拉起与重启。

开发服务器还缺少生产所需的超时、并发控制、优雅退出等机制，错误处理与日志格式也不规范。本地调试时它能快速反馈改动，但把同样的启动方式带上线，等于把调试环境暴露给真实流量。判断标准很直接：面向外部流量的 Python 服务，启动命令应当是 gunicorn、uvicorn 这类网关，而不是框架的开发入口。

### WSGI/ASGI 与 worker 数估算

选网关先看框架是同步还是异步。WSGI 面向同步应用，配合 Gunicorn、uWSGI；ASGI 支持异步与长连接，配合 Uvicorn、Hypercorn，FastAPI、Starlette 与异步框架走这一类。需要 WebSocket 或异步 IO 时选 ASGI，纯同步接口用 WSGI 即可。

| 类型 | 代表网关 | 特点与适用 |
| --- | --- | --- |
| WSGI | Gunicorn、uWSGI | 同步阻塞，适合 Flask、Django 同步应用，按 worker 与线程扩容 |
| ASGI | Uvicorn、Hypercorn | 支持异步与 WebSocket，适合 FastAPI、Starlette 与异步框架 |
| 混合 | Gunicorn 管 Uvicorn worker | 异步框架多进程部署，进程管理交 Gunicorn，协程交 Uvicorn |
| 开发服务器 | flask run / runserver | 仅本地调试，单进程并发低、崩了不自拉起，不能上生产 |

worker 数常用经验公式 `2*CPU+1`，但它只是起点，边界要看负载类型。CPU 密集、大量计算的任务，worker 接近核数即可，过多反而切换抢核；IO 密集、等待数据库或下游 HTTP 的任务，worker 可以放到核数的数倍。比公式更硬的约束是内存：worker 数乘以单 worker 内存必须低于容器或机器内存上限，并留出余量，避免 OOM。

```python
# gunicorn.conf.py
bind = "0.0.0.0:8000"
workers = 4
worker_class = "sync"
threads = 4
timeout = 30
graceful_timeout = 30
max_requests = 2000
max_requests_jitter = 200
```

`max_requests` 让 worker 处理一定数量请求后自动重启，限制 Python 服务长期运行可能缓慢增长的内存，是防泄漏的实用手段。worker_class 按同步或异步选择，异步框架用对应的 UvicornWorker。并发数最终结合 CPU、内存与实际压测调整，而不是照搬公式。

### 反向代理与代理头

正式部署在网关前面放一层反向代理（Nginx 或等价组件），承担 TLS 终止、静态文件直发、慢客户端缓冲、限流压缩缓存与多应用路由。Python 网关直接面对公网时，TLS 性能与配置成本高，慢连接还容易占住 worker。

```nginx
upstream app {
    server 127.0.0.1:8000;
    keepalive 32;
}
server {
    listen 443 ssl http2;
    location / {
        proxy_pass http://app;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 60s;
    }
}
```

代理头必须配齐：应用从 `X-Forwarded-For`、`X-Real-IP` 取真实客户端 IP，否则拿到的全是代理地址，日志与限流都失真。应用侧也要信任代理并正确读取这些头，配合 `--proxy-headers` 或框架对应开关开启。静态文件由代理直接发，不经过 Python 进程。慢客户端缓冲在代理层完成，避免长尾连接占住 worker。

### 依赖锁定与虚拟环境

生产环境用独立虚拟环境隔离依赖，避免与系统 Python 或其他项目串版本。依赖版本必须锁定：requirements 里写死具体版本，不用宽松的 `>=`，保证每次部署装出相同依赖树；有条件用依赖管理工具生成包含全部传递依赖的锁定文件，避免间接包悄悄升级。

```bash
python3 -m venv /opt/app/venv
/opt/app/venv/bin/pip install -r requirements.txt
```

锁定的依赖文件随代码入库，部署时在干净环境按文件安装。构建镜像或打包时先装依赖再拷代码，利用缓存层加速重复构建。记录 Python 版本与关键系统库版本，避免开发机与生产环境不一致导致行为差异。升级依赖走显式流程，先在预发布验证再上生产，不让安装阶段随机解析新版本。

### 优雅重启与健康检查

发布与重启要做到不中断在途请求。网关收到退出信号后，不再接新请求，等存量请求处理完再退出，`graceful_timeout` 给出等待时长；超过时限仍未结束的连接才被强制关闭。配合进程编排的停止宽限时间，可实现接近零中断的发布。

```python
@app.get("/health")
def health():
    # 健康检查只确认进程能响应，不在这里探数据库以免误杀
    return {"status": "ok"}
```

健康检查接口只回报进程可响应，不在检查里串联数据库等下游，避免下游抖动导致实例被误摘除。另设一个版本号接口，返回当前构建版本，发布后先打这个接口确认新代码已生效。进程崩溃由 systemd 或编排器自动拉起，重启间隔与文件句柄上限在服务配置里设定。

### 日志与异常上报

生产日志走标准输出或文件并配轮转，不在代码里写死本地路径。访问日志与错误日志分开，关键字段含时间、请求路径、状态码、耗时与客户端标识。未捕获异常要上报到集中错误追踪平台，带堆栈、请求上下文与环境信息，便于复盘定位。

```bash
# 查看各 worker 内存，长期增长需排查泄漏
ps -o pid,rss,cmd -C gunicorn
```

日志级别在生产控制在信息或警告以上，调试细节不进生产日志。异常上报区分预期业务错误与未捕获崩溃，后者才进告警。worker 内存长期单调增长时，结合内存分析工具定位泄漏点，再决定是修代码还是靠定期重启兜底。发布后对照日志与错误上报确认无新增异常，再结束观察。

### 本章要点

- 不用框架开发服务器上生产，换正式 WSGI/ASGI 网关，由系统服务或编排器负责拉起
- 同步应用走 Gunicorn，异步与 WebSocket 走 Uvicorn；worker 数按负载类型与内存上限估算，不照搬公式
- 前置反向代理承担 TLS、静态文件与慢连接缓冲，配齐转发头让应用拿到真实客户端 IP
- 虚拟环境隔离，依赖版本锁定并随代码入库，部署在干净环境按锁定文件安装
- 优雅重启等待存量请求处理完，健康检查只探进程存活，版本号接口确认新代码生效
- 日志走标准输出或轮转文件，异常带上下文上报；关注 worker 内存增长，区分业务错误与崩溃告警
