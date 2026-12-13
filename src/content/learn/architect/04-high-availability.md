---
title: 第 4 章 · 高可用设计（手把手）
module: 熟练篇
summary: 把冗余、故障隔离、熔断降级、容量余量与演练拆成可落地动作，让单点故障不传染、副本挂了业务顶得住。本章用 Python 起一个"可注入故障"的小服务链，实测超时、重试、熔断、降级四件事的差别，并算出你的可用性预算。
minutes: 200
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker、不需要多机**：用 Python 标准库在本机起"网关 → 服务A → 服务B"三段链，用 sleep/异常模拟故障。



### 需要什么

| 项目 | 说明 |
| --- | --- |
| Python 3.9+ | 全流程 |
| 两个终端 | 起服务 + 压测 |

```bash
python3 -V; mkdir -p ~/cn-lab/ar04 && cd ~/cn-lab/ar04
```


### 装法与发行版差异（Python 3 与 pip）

| 操作 | CentOS 7 | CentOS 8+ / Rocky | Ubuntu | Debian |
| --- | --- | --- | --- | --- |
| 装 Python 3 | `yum install -y python3` | `dnf install -y python3` | 自带 | 自带 |
| 装 pip | `yum install -y python3-pip` | `dnf install -y python3-pip` | `apt install -y python3-pip` | `apt install -y python3-pip` |
| 建虚拟环境 | `python3 -m venv .venv` | 同左 | 先 `apt install -y python3-venv`，再 `python3 -m venv .venv` | 同 Ubuntu |
| 换国内源 | `pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple` | 同左 | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 `python3` 是 3.6，`match`、`str.removeprefix` 等 3.9+ 语法不可用，要更高版本得装 SCL 或源码编译；Ubuntu 22.04 是 3.10、Debian 12 是 3.11，本章脚本都能直接跑。CentOS 7 源已进 vault，`yum` 报 `Cannot find a valid baseurl` 时把 `mirrorlist` 换成 `baseurl=https://vault.centos.org/7.9.2009/os/$basearch/`。

## 一、先弄懂：可用性的四个 9

### 数字换算

| 可用性 | 每月不可用 |
| --- | --- |
| 99% | 7.2 小时 |
| 99.9% | 43.2 分钟 |
| 99.95% | 21.6 分钟 |
| 99.99% | 4.3 分钟 |

### 四个手段

| 手段 | 解决什么 | 代价 |
| --- | --- | --- |
| 冗余 | 单点挂了还有备 | 成本 ×2 |
| 隔离 | 一个挂了不拖垮全部 | 资源切分 |
| 熔断降级 | 慢调用不拖死上游 | 功能损失 |
| 容量余量 | 峰值不雪崩 | 闲置资源 |

### 一条铁律

```text
串联系统的可用性 = 各环节可用性相乘
A(99.9%) → B(99.9%) → C(99.9%) = 99.7%
所以：链路越长越脆弱，能并行就别串联，能异步就别同步等
```

## 二、动手 A：算可用性预算

### 第 1 步：算串联可用性

```bash
cat > availability.py <<'PY'
def series(*comps):
    p = 1.0
    for c in comps:
        p *= c
    return p

def parallel(*comps):
    # 并联：全都挂才不可用
    fail = 1.0
    for c in comps:
        fail *= (1 - c)
    return 1 - fail

a = 0.999
print(f'三段串联 99.9% ×3 = {series(a, a, a):.4%}')
print(f'两副本并联 99.9% ×2 = {parallel(a, a):.4%}')
print(f'两副本 + 一段串联 = {series(parallel(a, a), a):.4%}')
print('\n结论：并联提升可用性，串联降低；所以关键环节要冗余，链路要短')
PY
python3 availability.py
# 预期：串联 99.70%，并联 99.9999%
```

### 第 2 步：把可用性折算成"允许停机分钟"

```bash
cat > budget.py <<'PY'
TARGET = 0.999          # 目标
MONTH_MIN = 30 * 24 * 60
allow = MONTH_MIN * (1 - TARGET)
print(f'目标 {TARGET:.2%} → 每月允许停机 {allow:.1f} 分钟')

# 当前：每周一次 3 分钟发布 + 每月一次 8 分钟故障
release = 4 * 3
incident = 8
used = release + incident
print(f'已用：发布 {release} 分钟 + 故障 {incident} 分钟 = {used} 分钟')
print(f'剩余预算 {allow - used:.1f} 分钟')
print('若剩余为负：要么提高目标成本，要么减少发布/故障时间')
PY
python3 budget.py
# 预期：99.9% 约 43 分钟预算
```

## 三、动手 B：实测超时 / 重试 / 熔断 / 降级

### 第 1 步：起一个"会变慢"的下游

```bash
cat > downstream.py <<'PY'
import http.server, socketserver, time, os, random

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        # 通过文件控制行为：fast / slow / fail
        mode = open('mode.txt').read().strip() if os.path.exists('mode.txt') else 'fast'
        if mode == 'slow':
            time.sleep(2)
        if mode == 'fail':
            self.send_response(500); self.end_headers(); self.wfile.write(b'err'); return
        b = b'ok'
        self.send_response(200); self.send_header('Content-Length', str(len(b)))
        self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass

socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', 18500), H) as s:
    print('downstream on 18500'); s.serve_forever()
PY
echo fast > mode.txt
python3 downstream.py
# 预期：downstream on 18500（保持运行，另开终端）
```

### 第 2 步：对比"无保护"与"有超时"

```bash
cat > client.py <<'PY'
import time, urllib.request, urllib.error

def call(url, timeout):
    t0 = time.perf_counter()
    try:
        urllib.request.urlopen(url, timeout=timeout).read()
        return round((time.perf_counter() - t0) * 1000, 1), 'ok'
    except Exception as e:
        return round((time.perf_counter() - t0) * 1000, 1), type(e).__name__

url = 'http://127.0.0.1:18500/'
print('当前模式:', open('mode.txt').read().strip())
print('无超时（默认）:', call(url, None))
print('超时 500ms   :', call(url, 0.5))
PY
cd ~/cn-lab/ar04 && python3 client.py
# 预期：fast 模式都很快
echo slow > mode.txt
python3 client.py
# 预期：超时 500ms 的先返回 TimeoutError，无超时的等 2 秒
echo fast > mode.txt
```

| 现象 | 结论 |
| --- | --- |
| 无超时被拖 2 秒 | 一个慢下游拖死上游 |
| 有超时 500ms 快速失败 | 上游可继续服务其他请求 |

### 第 3 步：加重试 + 熔断

```bash
cat > breaker.py <<'PY'
import time, urllib.request

class Breaker:
    def __init__(self, threshold=3, cooldown=10):
        self.fail = 0; self.threshold = threshold
        self.open_until = 0; self.cooldown = cooldown

    def state(self):
        if time.time() < self.open_until:
            return 'open'
        return 'closed'

    def call(self, fn):
        if self.state() == 'open':
            return 'fast-fail（熔断中，直接降级）'
        try:
            r = fn()
            self.fail = 0
            return r
        except Exception as e:
            self.fail += 1
            if self.fail >= self.threshold:
                self.open_until = time.time() + self.cooldown
            return f'error:{type(e).__name__}'

def hit():
    return urllib.request.urlopen('http://127.0.0.1:18500/', timeout=0.5).read().decode()

b = Breaker(threshold=3, cooldown=5)
mode = open('mode.txt').read().strip()
print('当前模式:', mode)
for i in range(6):
    print(f'{i+1}. [{b.state()}]', b.call(hit))
PY
echo slow > mode.txt
python3 breaker.py
# 预期：前 3 次超时，之后直接 fast-fail
echo fast > mode.txt
```

| 状态 | 行为 |
| --- | --- |
| closed | 正常调用 |
| open | 直接失败/降级，不调用 |
| half-open | 冷却后试放一个请求（本例简化） |

### 第 4 步：写一个降级版本

```bash
cat > degrade.py <<'PY'
import time, urllib.request

FALLBACK = '（推荐服务暂不可用，已展示默认列表）'

def with_fallback():
    try:
        return urllib.request.urlopen('http://127.0.0.1:18500/', timeout=0.5).read().decode()
    except Exception:
        return FALLBACK

for _ in range(2):
    print(with_fallback())
    time.sleep(0.3)
PY
echo fail > mode.txt
python3 degrade.py
# 预期：显示降级文案而不是报错页
echo fast > mode.txt
```

## 四、动手 C：隔离、冗余与演练

### 第 1 步：故障隔离的三种做法

| 做法 | 说明 |
| --- | --- |
| 线程池/连接池隔离 | 一个下游慢不占满全部资源 |
| 舱壁（按租户/业务分池） | 大户不影响小户 |
| 机房/可用区隔离 | 一个 AZ 挂了不影响 |

```bash
cat > isolation.py <<'PY'
# 演示：共享池 vs 隔离池
import concurrent.futures, time

def slow_task(): time.sleep(0.5); return 'slow'
def fast_task(): return 'fast'

# 共享池：慢任务占满 4 个 worker
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
    t0 = time.perf_counter()
    futs = [ex.submit(slow_task) for _ in range(4)] + [ex.submit(fast_task) for _ in range(4)]
    [f.result() for f in futs]
    print(f'共享池 8 任务耗时 {time.perf_counter()-t0:.2f}s')

# 隔离池：快慢分开
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as slow_pool, \
     concurrent.futures.ThreadPoolExecutor(max_workers=4) as fast_pool:
    t0 = time.perf_counter()
    futs = [slow_pool.submit(slow_task) for _ in range(4)] + [fast_pool.submit(fast_task) for _ in range(4)]
    [f.result() for f in futs]
    print(f'隔离池 8 任务耗时 {time.perf_counter()-t0:.2f}s')
print('注意：快任务在隔离池里不等慢任务')
PY
python3 isolation.py
# 预期：隔离池总时长更短（快任务不被拖）
```

### 第 2 步：容量余量算清楚

```bash
cat > capacity.py <<'PY'
peak = 3000           # 峰值 QPS
per_node = 500        # 单机安全承载
need = -(-peak // per_node)   # 向上取整
print(f'峰值 {peak} QPS / 单机 {per_node} = {need} 台')
print(f'加 50% 余量 → {int(need * 1.5 + 0.999)} 台')
print(f'加冗余（N+1）→ {int(need * 1.5 + 0.999) + 1} 台')
print('\n余量不是浪费：峰值超预期、节点维护、故障切换都要它')
PY
python3 capacity.py
# 预期：6 → 9 → 10 台
```

### 第 3 步：演练清单（每季度一次）

```bash
cat > drill.md <<'MD'
# 高可用演练
- [ ] 杀一个副本：请求是否全成功，耗时是否上升可接受
- [ ] 断一个下游：是否熔断，是否有降级文案
- [ ] 慢下游 2 秒：上游是否被拖死（连接池是否耗尽）
- [ ] 单机 CPU 打满：是否被摘除
- [ ] 数据库主从切换：应用是否自动重连
- [ ] 记录：MTTD、MTTR、影响用户数
MD
cat drill.md
# 预期：六项
```

### 第 4 步：清理

```bash
pkill -f downstream.py 2>/dev/null
echo cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 一个慢接口拖垮全站 | 无超时/无隔离 | `client.py` 对比 |
| 下游挂了上游也挂 | 无熔断降级 | `breaker.py` |
| 故障反复触发 | 无冷却/无半开 | 熔断参数 |
| 峰值雪崩 | 容量无余量 | `capacity.py` |
| 可用性算不出来 | 未串并联建模 | `availability.py` |
| 演练从没做过 | 无计划 | `drill.md` |

## 六、五个坑

1. **不设超时**
   现象：一个慢依赖拖死线程池。
   怎么避免：所有跨进程调用都要超时。

2. **重试无上限/无退避**
   现象：雪崩放大。
   怎么避免：指数退避 + 上限 + 只重试幂等。

3. **熔断没有半开**
   现象：恢复后一直不放开。
   怎么避免：冷却后试放。

4. **降级没设计**
   现象：一出问题就白屏。
   怎么避免：提前写降级文案与兜底数据。

5. **余量=0**
   现象：一台机器维护就过载。
   怎么避免：N+1 + 50%。

## 七、本章要点与练习

**要点**

- 可用性串联相乘、并联提升；
- 先算停机预算，再设计手段；
- 超时、重试（退避）、熔断（半开）、降级四件套；
- 隔离用池/舱壁，防一个慢拖全站；
- 容量要 N+1 + 50% 余量，并演练。

**练习**

1. 用 `availability.py` 算你链路的可用性。
2. 用 `budget.py` 算你每月允许停机分钟。
3. 跑 `client.py` 对比有/无超时的差别。
4. 用 `breaker.py` 观察熔断从 closed 到 open。
5. 用 `drill.md` 做一次杀副本演练并记录 MTTR。
