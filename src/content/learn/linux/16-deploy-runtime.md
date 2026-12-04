---
title: 第 16 章 · 部署应用运行时：Java / Node / Python 上线
module: 熟练篇
summary: 用 systemd 托管应用上线，配好环境变量、内存上限与优雅退出，衔接网关反代。
minutes: 50
---

## 一、先弄懂它是什么

把应用上线想成开店：先装好营业所需的设备（运行时），把工具和货物隔开放（依赖隔离），安排值班人员守店（进程守护），把营业记录和门口招牌管起来（日志与端口）。Java、Node、Python 语言不同，但上线要补齐的四件事是同一套：运行时版本与安装、依赖与环境隔离、崩溃后自动拉起、日志落位与端口监听。差异在各自的参数与进程模型：JVM 要把堆大小和容器或机器内存对齐，Node 靠环境变量与守护进程管理，Python 用虚拟环境加 WSGI/ASGI worker。本章讲三种运行时的上线基线、各自关键参数、句柄限制与优雅退出；网关反代与镜像打包另有章节，这里只落到主机进程。

### 上线四件共同基线

无论哪种语言，上线前先核对四件。运行时：版本与架构符合应用要求，命令在固定路径可执行。依赖隔离：依赖装在独立目录或虚拟环境里，不污染系统 Python 或全局 Node 包，避免不同应用互相顶版本。进程守护：主机用 systemd 托管，崩溃退出后按策略自动拉起，开机自启。日志与端口：日志写到约定目录或标准输出，端口只绑需要的地址，启动后端口真正监听、健康检查能通过。四件缺一件，应用要么起不来，要么起来了没人管、日志无处查。

### JVM 堆与容器内存感知

Java 应用最大内存去向是堆，`-Xmx` 设堆上限，堆外、元空间、线程栈与直接内存还要另占一部分。在虚拟机或容器里只给 `-Xmx` 而不算堆外开销，进程总内存可能超过限额被回收。较新 JDK 支持识别容器内存限制，自动按比例设堆；老版本或未开启时要手工算：机器或容器内存减去堆外预留，再定 `-Xmx`。启动参数里还要留 GC、元空间与直接内存余量，不能把全部内存都划给堆。上线后看实际驻留内存与 GC 情况，再回调堆大小，而不是一次配死。

### Node 环境与进程守护

Node 用 `NODE_ENV` 区分生产与开发，生产环境关掉调试信息、开启压缩与缓存；依赖装在项目本地，全局只放必要的 CLI。进程守护可选 pm2 或 systemd：pm2 自带集群、日志轮转与重载，systemd 是主机原生托管，二选一即可，不要两套守护叠加互相抢进程。Node 单线程靠 cluster 或多进程利用多核，worker 数按 CPU 核数与应用阻塞特征定。日志走标准输出或落文件，由守护进程或外部采集管理，进程退出码与重启次数纳入观测。

### Python 虚拟环境与 worker

Python 先用 venv 建独立虚拟环境，依赖锁定在 requirements 或锁文件里，解释器路径指向虚拟环境，不往系统 site-packages 装包。Web 应用由 gunicorn、uWSGI 等 WSGI 或 ASGI 服务器托管 worker，直接跑开发服务器只用于测试。worker 数按内存与 CPU 估算，常见为核数的倍数，过多 worker 会吃内存、互相争抢。worker 挂掉由托管进程重新拉起；应用代码与依赖在虚拟环境内隔离，系统 Python 保持干净。端口绑定、静态资源与反向代理在托管层配置。

### 文件句柄与资源限制

进程能打开的文件、套接字数量受 `LimitNOFILE` 等限制，默认上限偏低时，并发连接一多就报 too many open files。systemd 单元里可设 `LimitNOFILE`，主机 `ulimit` 与 `/etc/security/limits.conf` 是另一层，进程实际生效值要在进程内核对。除句柄外，内存、进程数、打开端口范围也按应用需要设限。限制过松等于没有基线，过紧又会在高峰报错；上线前压一压连接与句柄占用，确认余量充足。

### 日志、端口与优雅退出

日志要可查：标准输出交给采集，落文件要配轮转，避免写满磁盘。端口绑定明确地址，不绑错网卡或被其他服务占用。优雅退出指收到停止信号后，先拒接新请求，处理完在途请求再退出，而不是直接杀进程。systemd 的 `ExecStop` 与超时配合应用的信号处理：应用捕获 TERM、关闭监听、排空连接后退出；超时未退再由系统强制结束。上线要验证重启、发版时连接不被硬切断，而不是只看进程能起来。

## 二、动手：把三种运行时应用交给 systemd 上线

1. 准备运行时与隔离环境，先把应用跑起来：

先确认运行时版本，依赖装进独立环境，不污染系统包。

```bash
# Java：核对版本，依赖随应用包自带
java -version

# Python：建虚拟环境并装依赖
python3 -m venv /opt/app/venv
/opt/app/venv/bin/pip install -r requirements.txt

# Node：本地装依赖，全局只留 CLI
npm ci --production
```

依赖安装成功后，先用前台方式手动启动一次，确认能监听端口、读到配置，再交给守护进程托管。

2. 写 systemd 单元托管进程，设资源限制与自启：

systemd 负责崩溃拉起与开机自启，workdir 与用户明确指定，日志走 journal 或约定目录。

```ini
[Unit]
Description=demo app
After=network.target

[Service]
User=app
WorkingDirectory=/opt/app
ExecStart=/opt/app/venv/bin/gunicorn -w 4 -b 0.0.0.0:8000 app:app
Restart=on-failure
LimitNOFILE=65535
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now demo
systemctl status demo
# 预期：active running；failed 时看 journalctl -u demo 找退出原因
```

守护进程只选一层；已用 systemd 托管就不要再用 pm2 常驻同一个应用，避免两套重启策略打架。

3. 按运行时调关键参数：

JVM 对齐堆与内存，Node 设生产环境与 worker，Python 定 worker 数。

```bash
# JVM：堆外预留后再定 -Xmx，容器内确认是否识别 cgroup 内存
java -Xmx1g -jar app.jar

# Node：生产环境，cluster worker 数按核数
NODE_ENV=production node server.js

# Python：gunicorn worker 与绑定端口
gunicorn -w 4 -b 0.0.0.0:8000 app:app
```

堆大小回调以实际驻留内存和 GC 日志为准；worker 数看内存余量与 CPU 占用，避免把内存全部分给 worker。

4. 核对端口、句柄与优雅退出：

启动后确认端口监听与句柄上限，再验证停止信号能排空在途连接。

```bash
ss -lntp | grep 8000
# 预期：进程绑在 0.0.0.0:8000，地址与端口符合预期
cat /proc/$(pidof gunicorn)/limits | grep 'Open files'
# 预期：Open files 上限为配置的 65535
systemctl stop demo
# 预期：进程收到 TERM 后排空连接再退出；超时未退才被强制结束
```

日志在 `journalctl -u demo` 或约定目录可查；停止时若连接被硬切，回到应用信号处理与 systemd 超时配置上调整。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 进程启动即退出 | 依赖缺失、端口被占或配置读不到 | journalctl 看退出码与报错，核对依赖路径与端口 |
| 内存超限被回收 | -Xmx 没算堆外开销或 worker 过多 | 看驻留内存与 GC，按容器内存回调堆与 worker |
| too many open files | LimitNOFILE 偏低并发后句柄耗尽 | 查进程 limits 句柄上限，对照连接与文件占用 |
| 崩溃后未自动拉起 | Restart 策略未配或守护进程重复叠加 | 查 systemd 单元与 pm2，只保留一层守护 |
| Node 跑在开发模式 | NODE_ENV 未设为 production | 查进程环境变量，核对压缩调试开关 |
| Python 用了系统包 | 没用 venv，依赖装进 site-packages | 查解释器路径与已装包，重建虚拟环境 |
| 发版时连接被硬切断 | 应用未处理停止信号或超时过短 | 看退出日志与在途连接，补信号排空再退出 |

## 四、五个坑

1. **把全部内存划给 JVM 堆**
   现象：进程总内存超限额被回收，堆外与线程栈没有余量。
   原因：只设 -Xmx，没算元空间、直接内存与线程栈开销。
   怎么避免：按容器或机器内存减去堆外预留再定堆，上线后按 GC 与驻留内存回调。

2. **两套守护进程同时托管**
   现象：进程被反复拉起或端口冲突，状态对不上。
   原因：systemd 与 pm2 各自管理同一个应用，重启策略互相抢。
   怎么避免：选一层守护，其余作为前台或不用常驻，改托管方式前先停掉另一套。

3. **Python 依赖装进系统环境**
   现象：不同应用依赖版本互相顶掉，系统 Python 被污染。
   原因：没用 venv，直接 pip 装到 site-packages。
   怎么避免：每应用独立虚拟环境，依赖锁版本，解释器走 venv 路径。

4. **句柄上限沿用默认低值**
   现象：并发稍高就报打开文件或套接字失败。
   原因：LimitNOFILE 与 ulimit 没按并发量调高。
   怎么避免：单元里设 LimitNOFILE，在进程内核对实际生效值并留余量。

5. **停止时不排空在途连接**
   现象：发版或重启瞬间请求被中断，出现短暂报错。
   原因：应用未捕获停止信号，systemd 超时后直接杀进程。
   怎么避免：应用处理 TERM、关闭监听并排空连接，配合合理的停止超时。

## 五、检查清单

1. [ ] 能说出上线四件基线：运行时、依赖隔离、进程守护、日志端口
2. [ ] 核对过运行时版本与架构，依赖装进独立环境不污染系统包
3. [ ] 会写 systemd 单元，配 Restart、工作目录、运行用户与自启
4. [ ] JVM 堆大小按容器内存减去堆外预留配置，认识容器内存感知
5. [ ] Node 设 NODE_ENV=production，worker 数按 CPU 与内存估算
6. [ ] Python 用 venv 隔离，gunicorn worker 数按内存与核数定
7. [ ] 会查并调高 LimitNOFILE，在进程内核对实际句柄上限
8. [ ] 日志可查、端口绑定地址正确，日志有轮转或采集安排
9. [ ] 验证过优雅退出：停止后排空在途连接再退出，而非硬杀
10. [ ] 守护进程只保留一层，状态与重启次数纳入观测
