---
title: 启动失败与依赖问题排查（手把手）
module: 进阶篇
summary: 从"服务起不来，日志只有一行 exit code 1"讲起，先讲清"自己起不来"与"在等别人"的分界，再动手复现六类启动失败：端口占用、配置缺失、权限不足、依赖不可达、健康检查误判、启动超时，每类给一条命令与修复方式。
minutes: 180
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：`ss`/`systemctl` 各发行版都有；CentOS 7 用 `systemctl`，容器内可能无 systemd，改用前台运行看日志。

| 系统 | ss | systemd |
| --- | --- | --- |
| Rocky 9/8 | `iproute` 自带 | 有 |
| CentOS 7 | `iproute` 自带 | 有 |
| Ubuntu/Debian | 自带 | 有 |
| 容器 | 需装 iproute2 | 通常无 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux | 实验 |
| Python 3.9+ | 造服务 |
| 端口 | 8801/8802 |

```bash
python3 -V; systemctl --version 2>/dev/null | head -1 || echo "无 systemd"
mkdir -p ~/cn-lab/ts9 && cd ~/cn-lab/ts9
# 预期：Python 3.9+；有/无 systemd
```

### 装法与发行版差异（排查工具集）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 系统指标 | `yum install -y sysstat`（`sar`/`iostat`） | `dnf install -y sysstat` | `apt install -y sysstat` | 同 Ubuntu |
| IO/进程 | `yum install -y iotop` | `dnf install -y iotop` | `apt install -y iotop` | 同 Ubuntu |
| 系统调用 | `yum install -y strace` | `dnf install -y strace` | `apt install -y strace` | 同 Ubuntu |
| 性能分析 | `yum install -y perf` | `dnf install -y perf` | `apt install -y linux-tools-common linux-tools-generic` | `apt install -y linux-perf` |

> **EOL 坑**：Ubuntu/Debian 的 `perf` 包名与内核版本绑定，装不上时用 `linux-tools-$(uname -r)`；CentOS 7 的 `sar` 默认只保留 7 天数据，要改 `/etc/sysconfig/sysstat` 里的 `HISTORY`。

## 一、先弄懂：两种"起不来"

### 分界

| 类型 | 特征 | 首查 |
| --- | --- | --- |
| 自己起不来 | 进程立刻退出 | 启动日志、退出码 |
| 在等别人 | 进程活着但不 ready | 依赖连通、健康检查 |

### 六类常见原因

| 类 | 现象 | 判据 |
| --- | --- | --- |
| 端口占用 | `Address already in use` | `ss -ltnp` |
| 配置缺失 | 启动即报 KeyError/FileNotFound | 配置文件与权限 |
| 权限不足 | `Permission denied` | 运行用户与目录属主 |
| 依赖不可达 | 卡住 30s 后超时 | `nc`/`curl` 依赖 |
| 健康检查误判 | 进程正常但被判定失败 | 探针路径/端口 |
| 启动超时 | 被编排系统杀掉 | 初始化耗时 |

### 一条判断顺序

```text
1 看退出码（1=应用错，137=被 kill，143=TERM）
2 看最后 20 行日志（不要只看第一行）
3 验端口与配置
4 验依赖
5 验权限与资源
```

## 二、动手 A：四类"自己起不来"

### 第 1 步：端口占用

```bash
cat > srv.py <<'PY'
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8801
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header('Content-Length','2'); self.end_headers(); self.wfile.write(b'ok')
    def log_message(self, *a): pass
HTTPServer(('0.0.0.0', PORT), H).serve_forever()
PY
python3 srv.py 8801 & sleep 1
python3 srv.py 8801 2>&1 | tail -3
ss -ltnp | grep 8801
# 预期：第二个进程报 Address already in use；ss 显示占用者 PID
```

| 处置 | 命令 |
| --- | --- |
| 找占用 | `ss -ltnp \| grep :8801` |
| 优雅停 | `kill <pid>` |
| 强停 | `kill -9 <pid>`（慎用） |
| 换端口 | 改配置 |

### 第 2 步：配置缺失

```bash
cat > confapp.py <<'PY'
import json, os, sys

path = os.environ.get('APP_CONF', 'conf/app.json')
try:
    with open(path) as f:
        conf = json.load(f)
    port = conf['server']['port']            # 缺 key 会 KeyError
    print('启动于', port)
except FileNotFoundError:
    print(f'FATAL 配置文件不存在: {path}', file=sys.stderr); sys.exit(2)
except KeyError as e:
    print(f'FATAL 缺少配置项: {e}', file=sys.stderr); sys.exit(3)
PY
python3 confapp.py; echo "退出码=$?"
mkdir -p conf && echo '{"server":{}}' > conf/app.json
python3 confapp.py; echo "退出码=$?"
echo '{"server":{"port":8801}}' > conf/app.json
python3 confapp.py; echo "退出码=$?"
# 预期：2（文件缺失）→ 3（缺 key）→ 0（正常）
```

| 退出码 | 含义 |
| --- | --- |
| 2 | 文件/路径问题 |
| 3 | 配置项缺失 |
| 1 | 通用错误 |
| 137 | 被 SIGKILL（OOM/超时） |
| 143 | 被 SIGTERM |

### 第 3 步：权限不足

```bash
mkdir -p /tmp/ts9/secure && echo secret > /tmp/ts9/secure/key.txt
chmod 600 /tmp/ts9/secure/key.txt
ls -l /tmp/ts9/secure/key.txt
# 以非 root 读取（若当前是 root，用 nobody 模拟）
id -u nobody >/dev/null 2>&1 && su -s /bin/sh nobody -c 'cat /tmp/ts9/secure/key.txt' 2>&1 | head -2 || echo "无 nobody 用户，跳过"
# 预期：Permission denied
```

| 检查 | 命令 |
| --- | --- |
| 运行用户 | `ps -o user= -p <pid>` |
| 文件属主 | `ls -l` |
| 目录可执行位 | `namei -l /path/to/file` |

```bash
namei -l /tmp/ts9/secure/key.txt
# 预期：逐级显示权限，能看出哪一级缺 x/r
```

### 第 4 步：依赖不可达（启动卡住）

```bash
cat > waitdep.py <<'PY'
import socket, sys, time

host, port = '127.0.0.1', 8899
deadline = time.time() + 5
while time.time() < deadline:
    try:
        with socket.create_connection((host, port), timeout=1):
            print('依赖就绪'); sys.exit(0)
    except OSError:
        time.sleep(0.5)
print(f'FATAL 依赖 {host}:{port} 5 秒内不可达', file=sys.stderr)
sys.exit(4)
PY
python3 waitdep.py; echo "退出码=$?"
# 预期：5 秒后退出码 4
```

| 处置 | 说明 |
| --- | --- |
| 启动前探活 | 有上限的重试 |
| 失败即退出 | 让编排系统重启 |
| 区分可降级依赖 | 缓存不可用可降级 |

## 三、动手 B：健康检查与启动超时

### 第 1 步：探针打错端口/路径

```bash
cat > healthapp.py <<'PY'
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/healthz':
            body = b'ok'
            self.send_response(200)
        else:
            body = b'not found'
            self.send_response(404)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
HTTPServer(('0.0.0.0', 8802), H).serve_forever()
PY
python3 healthapp.py & sleep 1
curl -s -o /dev/null -w '/healthz: %{http_code}\n' http://127.0.0.1:8802/healthz
curl -s -o /dev/null -w '/health: %{http_code}\n' http://127.0.0.1:8802/health
curl -s -o /dev/null -w '错误端口: %{http_code}\n' http://127.0.0.1:8803/healthz 2>/dev/null || echo "错误端口: 连接失败"
# 预期：/healthz 200；/health 404；错误端口失败
```

| 误判原因 | 现象 |
| --- | --- |
| 路径写错 | 一直 404 |
| 端口写错 | 连接拒绝 |
| 检查太早 | 启动中就判失败 |
| 检查太重 | 探针自身拖慢 |

### 第 2 步：区分 liveness 与 readiness

| 探针 | 失败后果 | 应该检查 |
| --- | --- | --- |
| liveness | 重启容器 | 进程是否卡死 |
| readiness | 摘流量 | 能否处理请求（依赖是否就绪） |
| startup | 启动期保护 | 初始化是否完成 |

```bash
cat > probes.yml <<'YAML'
# Kubernetes 对照（了解即可，无需集群）
livenessProbe:
  httpGet: {path: /healthz, port: 8802}
  initialDelaySeconds: 10
  periodSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet: {path: /readyz, port: 8802}
  periodSeconds: 5
  failureThreshold: 2
startupProbe:
  httpGet: {path: /healthz, port: 8802}
  failureThreshold: 30
  periodSeconds: 2
YAML
cat probes.yml
# 预期：三个探针职责分明
```

### 第 3 步：启动超时的排查

```bash
cat > slowstart.py <<'PY'
import time, sys
print('开始初始化', flush=True)
for i in range(8):
    time.sleep(0.5)
    print(f'  加载模块 {i+1}/8', flush=True)
print('启动完成', flush=True)
PY
timeout 3 python3 slowstart.py; echo "退出码=$?（124=超时被杀）"
# 预期：3 秒后被 kill，退出码 124
```

| 原因 | 证据 |
| --- | --- |
| 初始化慢（加载数据） | 日志停在某一步 |
| 等依赖 | 卡在连接 |
| 资源不足 | CPU throttling |
| DNS 慢 | 解析耗时 |

## 四、动手 C：一套启动自检脚本

### 第 1 步：写 preflight

```bash
cat > preflight.sh <<'SH'
#!/usr/bin/env bash
set -u
fail=0
chk() { printf '%-28s' "$1"; shift; if "$@" >/dev/null 2>&1; then echo OK; else echo FAIL; fail=1; fi; }

chk "配置文件存在" test -f conf/app.json
chk "配置可解析" python3 -c "import json;json.load(open('conf/app.json'))"
chk "端口未被占用" bash -c '! ss -ltn | grep -q ":8801 "'
chk "依赖端口可达" bash -c 'python3 -c "import socket;socket.create_connection((\"127.0.0.1\",8802),1)"'
chk "数据目录可写" test -w /tmp/ts9
chk "磁盘剩余>10%" bash -c '[ $(df --output=pcent / | tail -1 | tr -dc 0-9) -lt 90 ]'
echo "---"
[ $fail -eq 0 ] && echo "自检通过，可以启动" || echo "自检失败，先修上面 FAIL 项"
exit $fail
SH
chmod +x preflight.sh && ./preflight.sh
# 预期：逐项 OK/FAIL，最后给结论
```

### 第 2 步：启动后自检

| 检查 | 命令 |
| --- | --- |
| 进程在 | `ps -p <pid>` |
| 端口在听 | `ss -ltnp` |
| 健康接口 | `curl -f /healthz` |
| 关键依赖 | `curl` 依赖健康地址 |
| 日志无 ERROR | `grep -c ERROR` |

```bash
cat > postcheck.sh <<'SH'
#!/usr/bin/env bash
PID=$1
ps -p "$PID" >/dev/null && echo "进程 OK" || echo "进程已退出"
ss -ltn | grep -q ':8801 ' && echo "端口 OK" || echo "端口未监听"
curl -fsS http://127.0.0.1:8801/ >/dev/null && echo "接口 OK" || echo "接口失败"
SH
chmod +x postcheck.sh
./postcheck.sh $(pgrep -f 'srv.py 8801' | head -1)
# 预期：三项 OK
```

### 第 3 步：把六类原因写进排查单

```bash
cat > runbook.md <<'MD'
## 起不来排查单
| 顺序 | 检查 | 命令 | 结论 |
| --- | --- | --- | --- |
| 1 | 退出码 | `echo $?` | 1/2/3=应用；137=被杀；143=TERM |
| 2 | 最后 20 行日志 | `tail -20 app.log` | 找 FATAL/Exception |
| 3 | 端口 | `ss -ltnp \| grep :PORT` | 占用/未监听 |
| 4 | 配置 | `python3 -c json.load` | 缺失/语法错 |
| 5 | 权限 | `namei -l path` | 属主/位 |
| 6 | 依赖 | `nc -zv host port` | 不可达 |
| 7 | 探针 | `curl /healthz` | 路径/端口 |
| 8 | 资源 | `df -h; free -m` | 满/OOM |
MD
cat runbook.md
# 预期：八步可直接照做
```

### 第 4 步：清理实验进程

```bash
pkill -f 'srv.py 8801'; pkill -f healthapp.py; rm -rf /tmp/ts9
sleep 0.5; ss -ltn | grep -E '880[12]' || echo "端口已释放"
# 预期：无残留
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 立刻退出 code 1 | 应用异常 | 最后 20 行日志 |
| code 137 | 被 OOM/超时杀 | `dmesg`、启动耗时 |
| 卡住不 ready | 依赖不可达 | `nc`/`curl` 依赖 |
| 反复重启 | liveness 太激进 | 探针参数 |
| 端口冲突 | 旧进程未退 | `ss -ltnp` |
| 权限拒绝 | 属主/目录位 | `namei -l` |

## 六、五个坑

1. **只看第一行日志**
   现象：关键错误在后面。
   怎么避免：看最后 20 行。

2. **liveness 检查依赖**
   现象：依赖抖动导致全量重启。
   怎么避免：liveness 只查自身。

3. **启动无超时**
   现象：卡死进程占资源。
   怎么避免：初始化设上限。

4. **用 root 跑起来就算完**
   现象：生产换用户就失败。
   怎么避免：同用户验证。

5. **探针路径与代码不一致**
   现象：永远不 ready。
   怎么避免：自检脚本覆盖。

## 七、本章要点与练习

**要点**

- 先分"自己起不来"与"在等别人"；
- 退出码能快速分类（1/2/3/137/143）；
- 探针三种职责不能混；
- 启动前 preflight、启动后 postcheck；
- 权限问题用 `namei -l` 逐级看。

**练习**

1. 让 `confapp.py` 的配置项类型错误（port 为字符串），看报错。
2. 用 `timeout` 给 `slowstart.py` 设 2 秒，观察退出码。
3. 把 `preflight.sh` 扩展成检查 10 项。
4. 设计一套 liveness/readiness 的检查内容。
5. 写出你服务最可能的三类启动失败与对应命令。
