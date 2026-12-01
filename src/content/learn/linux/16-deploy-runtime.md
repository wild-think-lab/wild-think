---
title: 第 16 章 · 部署应用运行时：Java / Node / Python 上线
module: 熟练篇
summary: 用 systemd 托管应用上线，配好环境变量、内存上限与优雅退出，衔接网关反代。
minutes: 50
---

## 一、先弄懂它是什么

把运行时想成车间里的机床与操作规程：代码是图纸，机床（JVM、Node、CPython）负责把图纸变成可执行的进程；车间主任（systemd）负责开机发车、坏了重新拉起、记录考勤日志。机床选什么型号、给多少工位空间，决定了应用能不能稳定跑满。

一句话定义：运行时是让代码在服务器上跑起来的那一层，包括语言虚拟机或解释器、依赖库与进程管理。边界：本章讲单机应用上线与托管，不涉及容器镜像、多副本调度与集群编排。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| JDK | Java 开发与运行包，含编译器与 JVM；JAVA_HOME 指向其安装目录，服务器装 headless 无界面版 |
| -Xmx | JVM 堆内存上限参数，必须小于机器或容器可用内存并留堆外余量 |
| npm ci | 按锁文件干净安装依赖的命令，比 npm install 更适合上线环境 |
| venv | Python 虚拟环境目录，把项目依赖隔离开，不污染系统 Python |
| systemd unit | 描述服务如何启动、重启、限资源的配置文件；日志由 systemd 自带的 journald 收录 |
| Environment= | unit 文件里注入环境变量的指令，把配置与代码分开 |
| update-alternatives | Debian 系管理多版本可执行文件指向的工具，用于版本共存切换 |

## 二、动手：把三种运行时应用交给 systemd 上线

**Step 1｜按应用要求选版本，核对运行时与版本共存**

为什么：先按应用声明的版本选 JDK、Node、Python；多版本共存用 `update-alternatives` 切换，避免手改 PATH 造成版本漂移。

```bash
# Java（按应用要求选 17 等版本；服务器用 headless 包，不带图形界面）
sudo dnf install -y java-17-openjdk-headless
java -version
# 预期：打印 17 版本号；若已配置 JAVA_HOME，echo $JAVA_HOME 应指向 JDK 安装目录
# Debian 系多版本切换：sudo update-alternatives --config java 选择默认指向
```

偏差排查：`java: command not found` 说明包没装或 PATH 未包含；版本号与应用要求不符，先核对应用声明的运行时版本，再切对应版本。

**Step 2｜Java：打 jar 包，设堆内存并写 unit 托管**

为什么：`-Xmx` 只控堆，还要给元空间、线程栈、直接内存留余量；unit 用专用用户跑，不用 root，崩溃由 systemd 拉起。

```ini
# /etc/systemd/system/app.service
[Unit]
Description=Java App
After=network-online.target
[Service]
User=app
WorkingDirectory=/opt/app
Environment=JAVA_OPTS="-Xms512m -Xmx1g -XX:+UseG1GC"
ExecStart=/usr/bin/java $JAVA_OPTS -jar /opt/app/app.jar
Restart=on-failure
RestartSec=5
SuccessExitStatus=143
[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now app
# 预期：active (running)；journalctl -u app -n 50 能看到启动日志
```

偏差排查：进程被 OOM 杀掉，说明 `-Xmx` 或堆外内存超过可用上限；启动报类找不到，先核对 `WorkingDirectory` 与 jar 路径；`SuccessExitStatus=143` 表示被 SIGTERM 正常终止，不算启动失败。

**Step 3｜Node：按锁文件装依赖，用 systemd 托管而不是 nohup**

为什么：上线用 `npm ci` 按锁文件安装，避免版本漂移；进程交给 systemd，不用 nohup 或 screen，否则会话一断进程就没、崩溃也没人拉。

```bash
cd /opt/app
npm ci --omit=dev
# 预期：按 package-lock.json 装完生产依赖；有构建步骤则接着跑对应的构建产物命令
```

```ini
# /etc/systemd/system/nodeapp.service
[Unit]
Description=Node App
After=network-online.target
[Service]
User=app
WorkingDirectory=/opt/app
Environment=NODE_ENV=production
ExecStart=/usr/bin/node /opt/app/dist/server.js
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
```

偏差排查：服务器缺本地全局包，说明依赖没进锁文件；进程退出后无人拉起，检查 unit 是否写了 `Restart=` 与 `[Install]` 段，并执行过 `daemon-reload`。

**Step 4｜Python：venv 隔离依赖，gunicorn 或 uvicorn 接端口**

为什么：每个项目独立 venv，依赖不污染系统 Python；Web 应用由 gunicorn 或 uvicorn 监听本机端口，再交给 systemd 托管。

```bash
sudo python3 -m venv /opt/app/venv
/opt/app/venv/bin/pip install -r requirements.txt
# 预期：依赖装入 venv，系统 Python 环境不受影响
```

```ini
# /etc/systemd/system/pyapp.service
[Unit]
Description=Python App
After=network-online.target
[Service]
User=app
WorkingDirectory=/opt/app
ExecStart=/opt/app/venv/bin/gunicorn -w 4 -k gthread --threads 4 \
  -b 127.0.0.1:8080 app:app
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
```

偏差排查：报 `ModuleNotFoundError`，先确认 ExecStart 用的是 venv 里的解释器；8080 被占先 `ss -lntp | grep 8080` 找占用进程；worker 数按核数与内存估算，不是越多越好。

**Step 5｜接 Nginx 反向代理，收口统一入口**

为什么：应用只监听 `127.0.0.1:8080`，外部访问走 Nginx；TLS、限流、统一日志在网关层做，应用只管业务。

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

改完 Nginx 配置执行 `sudo systemctl reload nginx`，预期网关把外部请求转发到本机 8080，应用日志经请求头透传可见真实来源。

三种运行时的共同点：都交给 systemd 托管，环境变量走 unit 的 `Environment=`，日志直接进 journald；应用端口只对本机或内网开放，前面由 Nginx 统一对外。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的原因，右边是先查的命令或检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 进程退出后不再拉起 | 用了 nohup/screen，或 unit 没写 Restart | `systemctl status 服务名`，核对 unit 的 `Restart=` 与 `[Install]` 段 |
| 应用被 OOM 杀掉退出 137 | 内存上限超过可用内存，堆外未留余量 | 看 `journalctl -u 服务名`，调小 -Xmx 或评估容器内存 |
| 收到 SIGTERM 后被强杀、在途请求中断 | 没设优雅退出与停止超时 | unit 配 `KillSignal=SIGTERM`、`TimeoutStopSec=30`，应用要处理停止信号 |
| Python 启动报 ModuleNotFoundError | 没用 venv 解释器，或依赖未装进 venv | 核对 ExecStart 路径是 `/opt/app/venv/bin/`，重跑 pip install |
| Node 上线后缺本地全局包 | 依赖只装在全局、未进锁文件 | 提交 package-lock.json，服务器用 `npm ci --omit=dev` 安装 |
| 连接 8080 被拒 | 应用只监听本机但反代地址错，或进程没起 | `ss -lntp \| grep 8080`，核对 proxy_pass 地址与服务状态 |
| 日志时间差 8 小时或中文乱码 | 时区与编码未统一 | 核对系统时区与应用环境变量，unit 内补 `Environment=TZ=Asia/Shanghai` |
| 高并发报 Too many open files | 文件描述符上限太低 | unit 加 `LimitNOFILE=65535`，daemon-reload 后重启服务 |

## 四、五个坑

1. **nohup 裸跑，会话一断进程就没**：nohup 或 screen 里起的进程，依附在当前登录会话上；SSH 断开、机器重启后进程消失，崩溃了也不会自动拉起。后果是应用时有时无，出问题时日志还散落在终端。必须写成 systemd unit，由 `enable` 管开机自启、`Restart=` 管崩溃拉起。
2. **JVM 堆给得过大，没留堆外余量**：`-Xmx` 只算堆，元空间、线程栈、直接内存、代码缓存都在堆外；把堆设成接近整机内存，堆外一涨就触发 OOM。后果是容器或整机里进程被内核杀掉，退出码 137。堆上限要按可用内存打折，给堆外留出余量。
3. **用 root 跑应用与安装依赖**：以 root 启动进程，应用一旦被注入或漏洞利用，拿到的就是 root 权限；用 root 跑 pip/npm install，依赖装进系统环境，多项目互相污染。后果是权限过大、依赖冲突难排查。建专用非 root 用户跑服务，依赖装进 venv 或项目锁文件。
4. **环境变量写死在代码或启动脚本里，不进 unit**：把数据库地址、密钥、环境名硬编码进代码，换环境要改包重新发布；散落在脚本里也无法集中审计。后果是配置与代码耦合，密钥随代码泄露。配置走 unit 的 `Environment=` 或受管配置文件，代码只读环境变量。
5. **应用直接对外暴露 8080，前面不加反代**：应用端口直接挂公网，少了 TLS 终止、限流、统一日志与跨域收口，应用内置服务器也不擅长抗慢连接。后果是入口直接暴露业务服务，被扫描与压测时首当其冲。应用只监听本机端口，外部一律走 Nginx 反代。

## 五、检查清单

```text
[ ] 按应用要求选对运行时版本，java -version 等命令能读出版本，多版本切换走 update-alternatives
[ ] 三种应用都写成 systemd unit 托管，enable 开机自启，Restart=on-failure 崩溃拉起
[ ] 环境变量走 unit 的 Environment=，不硬编码进代码；日志能在 journalctl -u 服务名 里查到
[ ] Java 设了 -Xmx 并留堆外余量，Node 用 npm ci 按锁文件装生产依赖，Python 用独立 venv
[ ] 服务以专用非 root 用户运行，不用 root 启动进程或安装依赖
[ ] 配了优雅退出：KillSignal=SIGTERM、TimeoutStopSec=30，收到停止信号能处理完在途请求
[ ] 应用只监听 127.0.0.1 端口，前面接 Nginx 反代，透传 Host 与真实来源 IP
[ ] 高并发前核对过文件描述符上限 LimitNOFILE，时区与编码在 unit 与系统层统一
```
