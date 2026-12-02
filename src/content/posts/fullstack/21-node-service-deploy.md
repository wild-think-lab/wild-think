---
title: Node 服务上生产：从 node app.js 到能托管
description: NODE_ENV 影响、内存上限对齐容器限制、SIGTERM 优雅退出、进程管理取舍与依赖锁定口径。
date: 2023-08-10
tags: [后端, 部署, 工程化, 运维]
---

### 起因：node app.js 跑在机器上，重启之后没人拉起

一台机器上用 `node app.js` 把服务起在前台，会话断开进程就跟着退出；机器重启后服务没起来，接口全挂。本地开发这样跑没问题，但上生产需要的是进程挂了能拉起、退出时能处理完在途请求、内存有上限、日志进统一采集链路。这一篇不讲 Node 语言特性与框架选型，只讲从裸跑命令到可托管服务之间要补的部署动作。

### NODE_ENV=production 的实际影响

`NODE_ENV=production` 不只是一个环境标记，框架与库会据此切换行为：部分库在生产模式下关闭调试详情、收紧错误输出，依赖解析与缓存行为也有差异。生产环境必须显式设置，不能留空或写成 development。

启动时一并带上环境变量：

```bash
NODE_ENV=production node app.js
```

常见误区是只在应用代码里判断环境，而进程启动环境仍是 development；配置、日志级别和第三方中间件读的都是进程级变量。怎么验证生效：进程环境里 `NODE_ENV` 为 `production`，响应里不暴露调试栈与框架版本细节，日志级别按生产配置输出。

### 内存上限：与容器内存限制对齐

Node 进程的堆内存上限由 V8 决定，默认值随版本变化，容器环境里如果不显式限制，进程可能用到接近容器内存上限才被 OOM 杀掉。`--max-old-space-size` 设定老生代堆上限，这个值要低于容器或机器给服务的内存额度，给外部依赖、连接与运行时留余量。

```bash
NODE_ENV=production node --max-old-space-size=1024 app.js
```

设上限的目的是让堆在到达阈值前触发 GC 与可控的内存释放，而不是等内核 OOM 终止进程。容器内存限制要大于 Node 堆上限，差值留给堆外内存、代码缓存与系统开销；反过来只调大容器限额、不设堆上限，进程仍可能无界增长。怎么验证生效：观察进程 RSS 与堆占用曲线，压测到峰值时进程不被 OOM 终止，`--max-old-space-size` 值小于容器内存限制。

### 优雅退出：SIGTERM 与 server.close()

托管环境停服、滚动更新时会先给进程发 `SIGTERM`，直接退出会断掉在途请求。优雅退出的顺序是：先停止接收新连接，`server.close()` 处理完已有连接，再退出进程；超时仍未排空则强制退出兜底。

```javascript
const server = app.listen(3000, () => console.log('listening'));

function shutdown(signal) {
  console.log(`${signal} received, closing server`);
  server.close(() => {
    console.log('in-flight requests finished');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
```

`SIGINT` 对应手动中断，`SIGTERM` 对应编排系统的停止信号。退出过程中不再接新请求，健康检查可以先返回未就绪，避免新流量打到正在排空的实例。怎么验证生效：发停止信号后在途请求能完成，日志里出现关闭完成记录，兜底超时后进程必然退出，不会挂住不结束。

### 进程管理：systemd 与 pm2 的取舍

进程挂了要自动拉起，托管方式分两类。systemd 是主机原生的服务管理器，单元文件声明启动命令、环境变量、重启策略与用户：

```ini
[Unit]
Description=node api service

[Service]
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --max-old-space-size=1024 /opt/app/app.js
Restart=on-failure
User=app
WorkingDirectory=/opt/app

[Install]
WantedBy=multi-user.target
```

pm2 是 Node 侧的进程管理器，提供集群模式、重启计数与日志归集，适合单机多实例管理；容器化部署时，编排平台本身负责拉起，容器内一般不再叠 pm2。

| 托管场景 | 推荐方式 | 别这么用 |
| --- | --- | --- |
| 传统主机直跑 | systemd 单元管理，重启策略写进单元 | 终端挂着 nohup 不做托管 |
| 单机多实例 Node | pm2 集群模式，关注内存与实例配比 | 容器里再套一层 pm2 |
| 容器化部署 | 编排平台拉起，进程以前台运行 | 容器内用守护进程常驻 |
| 崩溃自动恢复 | 配置 Restart 策略并记录重启次数 | 崩溃循环不做退避与告警 |

怎么验证生效：手动杀掉进程后托管层按策略拉起，单元或 pm2 状态显示 running，重启次数有记录，容器场景下主进程是前台 PID 1。

### 健康检查、stdout 日志与依赖锁定

生产服务要暴露健康检查端点，供编排层判断实例是否就绪；健康检查只反映本进程可达性，不把下游依赖失败直接等同于进程不健康，以免联动误摘实例。

日志应输出到 stdout/stderr，由采集链路统一收集，而不是进程自己写本地文件：写文件需要轮转、清理和磁盘配额，stdout 方式下容器与主机的日志驱动直接接管。依赖安装用锁定后的 lockfile，CI 与生产用 `npm ci --omit=dev` 按 lockfile 精确安装，排除开发依赖：

```bash
npm ci --omit=dev
```

`npm ci` 保证每次安装的版本与 lockfile 一致，`--omit=dev` 不装开发依赖，缩小镜像体积与攻击面。版本一致性要在构建产物里固定，避免生产按 `package.json` 范围重新解析出未验证的版本。怎么验证生效：健康检查返回就绪状态，日志出现在采集链路而不是应用目录下，`npm ci` 后安装版本与 lockfile 记录一致，生产依赖列表不含 devDependencies。

### 本章要点

- `NODE_ENV=production` 要在进程启动环境显式设置，框架与中间件按它切换生产行为，不能只在代码里判断
- `--max-old-space-size` 对齐容器内存额度，堆上限要留堆外余量，避免进程被 OOM 终止
- 优雅退出先停新连接再排空在途请求，`SIGTERM` 与 `SIGINT` 都要处理，并带强制退出兜底
- 主机用 systemd、单机多实例可用 pm2，容器编排场景不再叠守护进程；崩溃恢复要有策略与记录
- 日志进 stdout 由链路采集，依赖按 lockfile 用 `npm ci --omit=dev` 安装，保证版本可复现
