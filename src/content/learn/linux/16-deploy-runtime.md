---
title: 第 16 章 · 部署应用运行时：Java / Node / Python 从装到 systemd 托管（手把手）
module: 熟练篇
summary: 装运行时、跑通 hello、写 systemd 单元、配环境变量与内存上限、接 Nginx 反代，每一步都能验证。
minutes: 80
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂：什么叫"把应用跑起来"

**一句话**：你在本机 `npm start` / `java -jar` 能跑，只能说明"这台机器手动能跑"；上线要的是"**关掉终端还在跑、崩溃自动拉起、开机自动启动、日志找得到、端口只对内开**"。

这五件事全部由 **systemd** 负责。所以部署应用运行时，本质是三段：

1. **装运行时**：JVM、Node、Python 解释器本身。
2. **跑通一次**：确认依赖、配置、端口没问题（手动前台跑）。
3. **交给 systemd**：写成单元文件，从此不用再 hand 手动 `nohup`。

**三种运行时的差异**（记住差异，命令就不用背）：

| | Java | Node | Python |
| --- | --- | --- | --- |
| 产物 | 一个 jar 包 | 源码目录 + `node_modules` | 源码 + 虚拟环境 |
| 启动命令 | `java -jar app.jar` | `node dist/main.js` 或 `npm start` | `gunicorn` / `uvicorn` |
| 内存关键项 | `-Xmx`（堆上限） | `--max-old-space-size` | worker 数量 × 单进程内存 |
| 最常见启动失败 | 堆大于机器内存被 OOM Killer 杀 | `Cannot find module`（没装依赖） | `ModuleNotFoundError`（跑错解释器） |

**一条硬规则**：`-Xmx` 一定要小于机器内存，并给系统留出余量。给 8G 机器配 `-Xmx8g`，看起来"用满"，实际会和 page cache、其他进程抢内存，被内核直接杀掉，日志里只留一行 `Killed`。

## 二、动手：一步一步把应用交给 systemd

> 环境：Rocky Linux 9，root/sudo。下面用三种语言各跑一个最小示例，你可以只跟一种，但建议都跑一遍——三种的 systemd 单元是同一套骨架。

### 第 1 步：装运行时（三选一或全装）

```bash
# Java 17
dnf install -y java-17-openjdk-headless
java -version
# 预期：openjdk version "17.0.x"

# Node 20（用 NodeSource 源，比系统自带版本新）
curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
dnf install -y nodejs
node -v && npm -v
# 预期：v20.x.x 与 10.x.x

# Python 3.11 + venv
dnf install -y python3.11 python3.11-pip
python3.11 -V
# 预期：Python 3.11.x
```

装完都要确认"从任意目录都能调用"，否则 systemd 里会报 `203/EXEC`：

```bash
command -v java node python3.11
# 预期：都打印出绝对路径，例如 /usr/bin/java
```

### 第 2 步：建统一的应用目录与专用用户

**不要用 root 跑业务**。这一步很多教程跳过，出事就是整机权限。

```bash
useradd -r -s /sbin/nologin appuser
mkdir -p /opt/apps/demo /var/log/demo
chown -R appuser:appuser /opt/apps/demo /var/log/demo
ls -ld /opt/apps/demo
# 预期：drwxr-xr-x ... appuser appuser ... /opt/apps/demo
```

### 第 3 步：前台跑通一次（不要跳过）

目的：把"应用自身的问题"和"systemd 的问题"分开。前台能跑，后面才只查单元文件。

**Java 版**（用 Spring Boot 官方 demo jar 或你自己的 jar）：

```bash
cd /opt/apps/demo
# 假设已上传 app.jar
java -Xms256m -Xmx512m -jar app.jar --server.port=8080
# 预期：看到 Started Application in x seconds
# 另开终端：curl -s http://127.0.0.1:8080/actuator/health → {"status":"UP"}
```

**Node 版**：

```bash
cd /opt/apps/demo
npm ci --omit=dev      # 有 package-lock.json 时用 ci，没有就用 npm install --omit=dev
node dist/main.js
# 预期：listening on 8080
```

**Python 版**：

```bash
cd /opt/apps/demo
python3.11 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
gunicorn -b 127.0.0.1:8080 -w 2 app:app
# 预期：Booting worker with pid ...
```

三种都能 `curl 127.0.0.1:8080` 拿到响应后，`Ctrl+C` 停掉，进入下一步。

### 第 4 步：准备环境变量文件

目的：配置和代码分离，改端口/密码不用改单元文件。

```bash
cat > /opt/apps/demo/app.env <<'EOF'
APP_ENV=prod
APP_PORT=8080
DB_HOST=127.0.0.1
LOG_DIR=/var/log/demo
EOF
chown appuser:appuser /opt/apps/demo/app.env
chmod 600 /opt/apps/demo/app.env
```

`chmod 600` 很重要：里面有数据库密码，不能全机可读。

### 第 5 步：写 systemd 单元（核心，逐行讲）

```bash
cat > /etc/systemd/system/demo.service <<'EOF'
[Unit]
Description=demo app
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=appuser
Group=appuser
WorkingDirectory=/opt/apps/demo
EnvironmentFile=/opt/apps/demo/app.env
ExecStart=/usr/bin/java -Xms256m -Xmx512m -jar /opt/apps/demo/app.jar --server.port=${APP_PORT}
SuccessExitStatus=143
Restart=always
RestartSec=3
LimitNOFILE=65535
MemoryMax=768M
StandardOutput=append:/var/log/demo/stdout.log
StandardError=append:/var/log/demo/stderr.log

[Install]
WantedBy=multi-user.target
EOF
```

逐项说明为什么这么写：

- `After/Wants=network-online.target`：等网络真正可用再起，避免启动时连不上数据库。
- `User/Group`：降权运行，配合第 2 步的专用用户。
- `EnvironmentFile`：把变量注入进程环境。
- `ExecStart` 用**绝对路径**，`${APP_PORT}` 会被环境文件里的值替换。
- `SuccessExitStatus=143`：143 = 128+15，是 SIGTERM 正常退出的码；不写它，正常停服务也会被记成 failed。
- `Restart=always` + `RestartSec=3`：崩溃 3 秒后自动拉起。
- `MemoryMax=768M`：cgroup 级内存上限，比只写 `-Xmx` 更硬，防止堆外内存失控拖垮整机。
- `StandardOutput/Error`：日志落到文件，`journalctl` 里也仍有记录。

Node 版把 `ExecStart` 换成 `/usr/bin/node /opt/apps/demo/dist/main.js`；Python 版换成 `/opt/apps/demo/.venv/bin/gunicorn -b 127.0.0.1:8080 -w 2 app:app`。

### 第 6 步：启动、自启、验证

```bash
systemctl daemon-reload
systemctl enable --now demo
systemctl status demo --no-pager
# 预期：Active: active (running)，且没有不断重启的记录
ss -ltnp | grep 8080
# 预期：127.0.0.1:8080 被 java/node/gunicorn 监听
curl -s http://127.0.0.1:8080/ | head -3
# 预期：应用返回内容
```

### 第 7 步：故意杀掉进程，验证自动拉起

```bash
systemctl show demo -p MainPID
kill -9 <上面输出的PID>
sleep 5
systemctl status demo --no-pager | head -5
# 预期：又是 active (running)，说明 Restart=always 生效
```

这一步是新手的"信任建立"：亲眼看到崩溃自愈，后面才敢放心。

### 第 8 步：接 Nginx 反代（回顾第 13 章）

```bash
cat > /etc/nginx/conf.d/demo.conf <<'EOF'
server {
    listen 80;
    server_name _;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
EOF
nginx -t && systemctl reload nginx
curl -s http://127.0.0.1/ | head -3
# 预期：应用内容，经 80 端口透出
```

应用只监听 `127.0.0.1`，对外唯一入口是 Nginx 的 80/443——这就是最基础的安全边界。

### 第 9 步：看日志、看资源

```bash
journalctl -u demo -n 50 --no-pager
tail -n 50 /var/log/demo/stderr.log
systemctl status demo --no-pager | grep -E 'Memory|Tasks|CPU'
# 预期：Memory 接近但不超过 768M；持续贴顶说明 -Xmx 或 MemoryMax 设小了
```

### 第 10 步：优雅停止（别用 kill -9）

```bash
systemctl stop demo
# systemd 先发 SIGTERM，等 TimeoutStopSec（默认 90s）再 SIGKILL
# 应用里要注册 SIGTERM 处理：停止接新请求 → 处理完存量 → 关连接池 → 退出
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `203/EXEC` 启动失败 | ExecStart 路径不是绝对路径或没有执行权限 | `command -v java`、`ls -l /opt/apps/demo` |
| `status=1/FAILURE` 秒退 | 应用自身报错（缺配置、端口占用、连不上库） | `journalctl -u demo -n 80`、`stderr.log` |
| 一直 `activating (auto-restart)` | 崩溃循环，Restart 在反复拉起 | 日志里第一条真正的异常栈 |
| `Permission denied` 写日志 | 日志目录属主不是 appuser | `ls -ld /var/log/demo` |
| 端口被占 `Address already in use` | 旧进程没退或端口冲突 | `ss -ltnp \| grep 8080`、`systemctl status` |
| 进程莫名其妙消失，只剩 `Killed` | 内存超限被 OOM Killer 杀 | `dmesg -T \| grep -i oom`、`MemoryMax` 与 `-Xmx` |
| Nginx 502 | 应用没监听 127.0.0.1:8080 或 SELinux 拦 | `ss -ltnp`、`getenforce` |
| 环境变量没生效 | 文件没被 `EnvironmentFile` 引用或改完没 restart | `systemctl show demo -p Environment` |

## 四、五个坑

1. **用 root 跑业务、用 nohup 管进程**
   现象：机器重启后应用没了；被入侵就是 root 权限。
   原因：没用 systemd，没降权。
   怎么避免：专用用户 + 单元文件，`enable` 开机自启。

2. **`-Xmx` 设成机器全部内存**
   现象：应用跑一阵就消失，日志无异常只有 `Killed`。
   原因：堆 + 堆外 + 系统缓存超过物理内存，被 OOM Killer 选中。
   怎么避免：`-Xmx` 取物理内存 50%–70%，并用 `MemoryMax` 兜底。

3. **改完单元文件只 `restart` 不 `daemon-reload`**
   现象：配置改了没生效，以为 systemd 有 bug。
   原因：systemd 缓存了旧单元。
   怎么避免：改 `.service` 必 `daemon-reload`；只改 `.env` 则 `restart` 即可。

4. **日志只往 stdout 打、不落文件也不配轮转**
   现象：磁盘被日志写满，服务全挂。
   原因：没有轮转策略。
   怎么避免：应用日志落 `/var/log/demo` 并配 logrotate；或交给 journald 并设 `SystemMaxUse`。

5. **把 8080 直接对公网开放**
   现象：应用被打扫描、被爆破管理接口。
   原因：图省事跳过 Nginx。
   怎么避免：应用只 `bind 127.0.0.1`，对外只开 Nginx 的 80/443。

## 五、本章要点与练习

**要点**

- 上线 = 装运行时 + 前台跑通 + systemd 托管，三段分开排错。
- 单元文件六件套：User、WorkingDirectory、EnvironmentFile、ExecStart（绝对路径）、Restart、MemoryMax。
- `SuccessExitStatus=143` 不写，正常停服务也会显示 failed。
- 内存两层限制：`-Xmx` 管堆，`MemoryMax` 管整进程。
- 应用只监听 127.0.0.1，对外统一走 Nginx。

**练习**

1. 用 Node 写一个 20 行的 HTTP 服务，按本章写成 `demo.service`，`kill -9` 后观察 5 秒内自动恢复。
2. 把 `MemoryMax` 改成 `64M`，让应用申请 200M 内存，观察它被杀的过程，并从 `journalctl` 与 `dmesg` 各找一条证据。
3. 给 `demo` 配 Nginx 反代，用 `curl -H "Host: ..."` 从 80 端口访问，确认请求头里 `X-Real-IP` 是真实来源。
