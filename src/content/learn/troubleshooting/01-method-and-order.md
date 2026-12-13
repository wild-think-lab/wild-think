---
title: 排错的顺序：先分层，再缩小，最后验证（手把手）
module: 入门篇
summary: 从"一个 502，三个人查了四小时"讲起，先讲清五层定位与二分缩小的方法，再动手搭一条"网关→API→依赖"的三层链路，故意埋一个故障，按分层法 10 分钟内定位，并对比乱查的代价。
minutes: 150
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：本章只用 `bash`/`curl`/`ss`/`ps`，各发行版都有；Windows 请用 WSL 或连一台 Linux 云主机。

| 系统 | curl | ss |
| --- | --- | --- |
| Rocky 9/8 | `dnf install -y curl iproute` | 自带 |
| CentOS 7 | `yum install -y curl iproute` | 自带 |
| Ubuntu/Debian | `apt install -y curl iproute2` | 自带 |
| Debian 12 | 自带 | 自带 |

### 需要什么

| 项目 | 说明 |
| --- | --- |
| Linux | 任意发行版 |
| Python 3.9+ | 起三个小服务 |
| 端口 | 8401/8402/8403 |

```bash
python3 -V; curl --version | head -1; ss -V 2>/dev/null | head -1
mkdir -p ~/cn-lab/ts1 && cd ~/cn-lab/ts1
# 预期：Python 3.9+；curl 与 ss 可用
```

## 一、先弄懂：五层与三步

### 五层定位

| 层 | 问题 | 先看 |
| --- | --- | --- |
| 用户/入口 | 只有我这样？ | 换网络/换账号 |
| 网关/负载 | 502 还是 504 | 网关日志 |
| 应用 | 进程活着吗 | 端口、日志、线程 |
| 依赖 | DB/缓存/DNS | 各自连通与延迟 |
| 系统 | CPU/内存/磁盘 | `top`/`df`/`dmesg` |

### 三步法

```text
1 分层：先判断"大概在哪一层"，不钻细节
2 缩小：二分边界（一半一半排除）
3 验证：一次只改一个变量，改完必须复测
```

### 四种坏习惯

| 习惯 | 后果 |
| --- | --- |
| 一上来 `tail -f` 刷日志 | 被噪音带走 |
| 同时改三个地方 | 不知道哪个生效 |
| 不记录已排除项 | 重复检查 |
| 凭经验直接下结论 | 换环境就失效 |

### 二分缩小示例

```text
用户 → 网关 → 应用 → DB
先测"网关能否连应用"：能 → 问题在应用之后
再测"应用能否连 DB"：不能 → 锁定 DB 或网络
```

## 二、动手 A：搭一条三层链路

### 第 1 步：写三个服务

```bash
cat > node.py <<'PY'
import sys, time, json, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

NAME, PORT = sys.argv[1], int(sys.argv[2])
NEXT = sys.argv[3] if len(sys.argv) > 3 else None
DELAY = float(sys.argv[4]) if len(sys.argv) > 4 else 0.0

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        time.sleep(DELAY)
        info = {'svc': NAME, 'pid': __import__('os').getpid()}
        if NEXT:
            try:
                with urllib.request.urlopen(NEXT, timeout=2) as r:
                    info['next'] = json.loads(r.read())
            except Exception as e:
                body = json.dumps({'svc': NAME, 'error': str(e)}).encode()
                self.send_response(502); self.send_header('Content-Length', str(len(body)))
                self.end_headers(); self.wfile.write(body); return
        body = json.dumps(info, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass

HTTPServer(('0.0.0.0', PORT), H).serve_forever()
PY
# 依赖 → 应用 → 网关
python3 node.py dep 8403 "" 0.01 &
python3 node.py app 8402 http://127.0.0.1:8403/ 0.01 &
python3 node.py gw  8401 http://127.0.0.1:8402/ 0.0 &
sleep 1
curl -s http://127.0.0.1:8401/ | head -c 200; echo
# 预期：返回嵌套 JSON，gw → app → dep 全通
```

### 第 2 步：埋两个故障（你自己别先看答案）

```bash
# 故障 A：依赖进程挂掉（模拟 DB 不可用）
pkill -f 'node.py dep' ; sleep 0.3
curl -s -o /dev/null -w 'A: %{http_code}\n' http://127.0.0.1:8401/
# 预期：502

# 恢复后制造故障 B：应用变慢（模拟慢查询/GC）
python3 node.py dep 8403 "" 0.01 & sleep 0.5
pkill -f 'node.py app'
python3 node.py app 8402 http://127.0.0.1:8403/ 1.5 & sleep 0.5
curl -s -o /dev/null -w 'B: %{http_code} %{time_total}s\n' http://127.0.0.1:8401/
# 预期：200 但耗时约 1.5s
```

## 三、动手 B：按分层法定位（不看答案，先自己走）

### 第 1 步：从入口往下测

```bash
echo "--- 1 入口 ---"; curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' http://127.0.0.1:8401/
echo "--- 2 网关到应用 ---"; curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' http://127.0.0.1:8402/
echo "--- 3 应用到依赖 ---"; curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' http://127.0.0.1:8403/
# 预期：8401 慢/错；8402 同；8403 正常 → 问题在 8402 自身或其下游调用
```

| 结果组合 | 结论 |
| --- | --- |
| 入口错、应用正常 | 网关或网络 |
| 应用错、依赖正常 | 应用自身 |
| 依赖也错 | 依赖或更下游 |
| 都正常但入口慢 | 网关排队/超时 |

### 第 2 步：看进程与端口（不猜，直接看）

```bash
ss -ltnp 2>/dev/null | grep -E '840[123]' || netstat -ltnp 2>/dev/null | grep -E '840[123]'
ps -eo pid,etime,cmd | grep '[n]ode.py'
# 预期：三个端口都在监听；app 进程 etime 很短（刚重启）
```

### 第 3 步：用二分继续缩小

```bash
cat > bisect.sh <<'SH'
#!/usr/bin/env bash
# 二分：直接连下游 vs 经应用转发，比较耗时差
direct=$(curl -s -o /dev/null -w '%{time_total}' http://127.0.0.1:8403/)
via=$(curl -s -o /dev/null -w '%{time_total}' http://127.0.0.1:8402/)
echo "直连依赖 ${direct}s / 经应用 ${via}s"
awk -v a="$direct" -v b="$via" 'BEGIN{
  if (b - a > 0.5) print "结论：应用自身或调用链引入延迟";
  else print "结论：延迟来自下游";
}'
SH
chmod +x bisect.sh && ./bisect.sh
# 预期：直连 0.01s，经应用 1.5s → 差 1.49s，锁定应用自身
```

### 第 4 步：一次只改一个变量验证

```bash
# 只改 app 的延迟参数，其余不动
pkill -f 'node.py app'; sleep 0.3
python3 node.py app 8402 http://127.0.0.1:8403/ 0.0 & sleep 0.5
curl -s -o /dev/null -w '恢复后: %{http_code} %{time_total}s\n' http://127.0.0.1:8401/
# 预期：耗时回到 0.02s 左右 → 变量确实是"应用延迟"
```

## 四、动手 C：把方法固化成清单

### 第 1 步：排查记录表（边查边填）

```bash
cat > trace.md <<'MD'
# 排查记录
| 时间 | 层 | 命令 | 结果 | 排除/锁定 |
| --- | --- | --- | --- | --- |
| T+0 | 入口 | curl 8401 | 502/1.5s | 现象确认 |
| T+1 | 应用 | curl 8402 | 1.5s | 网关排除 |
| T+2 | 依赖 | curl 8403 | 0.01s | 依赖排除 |
| T+3 | 进程 | ss/ps | 端口在听 | 崩溃排除 |
| T+4 | 二分 | 直连 vs 转发 | 差 1.49s | 锁定应用自身 |
| T+5 | 验证 | 改回延迟 | 0.02s | 结论成立 |
MD
cat trace.md
# 预期：一条可回溯的记录，避免重复劳动
```

### 第 2 步：10 分钟时间盒

| 分钟 | 必须完成 |
| --- | --- |
| 0–2 | 确认现象与影响面 |
| 2–5 | 分层：哪一层 |
| 5–8 | 二分：具体组件 |
| 8–10 | 一个验证动作 |

```bash
echo "超时未定位：立刻升级 + 考虑止血（重启/回滚/限流），不要在限时里死磕根因。"
# 预期：打印升级原则
```

### 第 3 步：四种坏习惯的对照修正

| 坏习惯 | 修正 |
| --- | --- |
| 刷日志 | 先分层，再定向看日志 |
| 多变量同改 | 一次一个，改完复测 |
| 不记录 | 填 trace.md |
| 凭经验 | 每条结论配一条命令 |

```bash
cat > habits.py <<'PY'
bad = {
    '刷日志': '先分层再定位，日志只用于验证假设',
    '同时改多处': '一次一个变量，改完立刻复测',
    '不记录排除项': '边查边填记录表',
    '凭经验下结论': '结论必须有一条可复现命令支撑',
}
for k, v in bad.items():
    print(f'{k:<10} → {v}')
PY
python3 habits.py
# 预期：四条对照清晰
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 502 | 下游不可达 | 下游端口/进程 |
| 504 | 下游超时 | 下游耗时 |
| 只有入口慢 | 网关排队 | 网关并发与队列 |
| 间歇性失败 | 单实例/网络抖动 | 分实例对比 |
| 改完没变化 | 改错了对象/未生效 | 进程是否重启 |

## 六、五个坑

1. **先看日志不看链路**
   现象：被无关 ERROR 带偏。
   怎么避免：先分层。

2. **重启大法**
   现象：现象消失，根因未知。
   怎么避免：重启前先取证。

3. **同时改配置和代码**
   现象：不知道谁修好的。
   怎么避免：一次一个变量。

4. **只测一次**
   现象：间歇故障被判为正常。
   怎么避免：连续 10 次。

5. **不记时间线**
   现象：复盘说不清。
   怎么避免：边查边填。

## 七、本章要点与练习

**要点**

- 五层：入口、网关、应用、依赖、系统；
- 三步：分层 → 二分 → 单变量验证；
- 每条结论必须有一条命令支撑；
- 10 分钟时间盒，超时先止血；
- 记录排除项比记录结论更重要。

**练习**

1. 再埋一个"依赖端口不通"的故障，用分层法 5 分钟内定位。
2. 把 `bisect.sh` 扩展成四层自动逐层探测。
3. 用 `trace.md` 记录一次真实排查。
4. 故意同时改两个变量，体会"不知道谁生效"。
5. 写出你系统里五层各自的第一条检查命令。
