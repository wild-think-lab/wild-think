---
title: 第 11 章 · 用 Python 调接口：requests 的正确姿势
module: 进阶篇
summary: 用 requests 调接口：超时、重试、连接复用、分页与错误分类，避开脚本卡死。
minutes: 35
---

## 一、先弄懂它是什么

想象打一通电话：得先接通线路，说好响几声没人接就挂，占线就换个时间再拨，不能一直举着听筒干等。**调接口**就是让程序通过网络向另一个程序要数据或提交数据，requests 是做这件事最常用的第三方库。

一句话定义：requests 是第三方 HTTP 库，用几行代码发 GET、POST 请求并读回响应；它不负责你的业务规则，也不替你判断返回的数据是否合法。第三方库指需要用 pip 下载、不属于标准库的代码。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 第三方库 | 需要 pip 安装、不属于标准库的外部代码集合 |
| HTTP | 程序之间通过网络交换数据的约定，请求有 GET、POST 等方法 |
| 接口（API） | 对方程序暴露出来的、可被调用的数据或功能入口 |
| 超时（timeout） | 等待连接、等待响应的最长时间，到点就放弃，避免永久挂住 |
| 重试 | 请求失败后隔一段时间再发一次，只适合可重复执行的请求 |
| Session | requests 里复用 TCP 连接与连接池的对象，批量请求时减少握手 |
| 状态码 | 响应里表示结果的三位数字，如 200 成功、404 找不到、500 服务端错误 |
| 分页 | 数据太多时按页返回，每页一段，程序逐页取完 |
| 幂等 | 同一个请求发一次和发多次结果一样，GET 通常幂等，提交类动作通常不幂等 |

首次出现的说法先就地讲清：**连接复用**是指多次请求共用已经建好的网络连接，不用每次重新握手；**幂等**判断该不该自动重试的关键依据。

## 二、动手：在隔离环境里发第一个带超时的请求

**Step 1｜建环境并安装 requests**

第三方库先装进虚拟环境，避免污染系统 Python，也方便后续导出依赖清单。

```bash
mkdir -p ~/lab/http && cd ~/lab/http
python3 -m venv .venv && source .venv/bin/activate
pip install requests
python3 -c "import requests; print(requests.__version__)"
# 预期：打印 requests 版本号
```

若 `ModuleNotFoundError`，先确认环境已激活、pip 装到了当前解释器；`which python3` 核对路径。

**Step 2｜发一个带超时的 GET 请求**

每个请求都必须设超时：分成连接超时与读取超时两个值，避免对端不响应时脚本永久阻塞。

```python
import requests

r = requests.get("https://example.com/users",
                 params={"page": 1},
                 timeout=(3, 10))
r.raise_for_status()
print(r.status_code)
# 预期：200；网络不可达时按下方偏差处理
```

若请求长时间挂住无返回，说明没设超时或对端不响应；若报连接错误，先核对地址写法（示例域名只写 example.com）与网络连通性。`raise_for_status()` 会在 4xx、5xx 状态码时主动抛错。

**Step 3｜用 Session 复用连接**

批量取多页数据时，用同一个 Session 循环请求，共用连接池，省去反复握手的开销。

```python
import requests

s = requests.Session()
for page in (1, 2, 3):
    r = s.get("https://example.com/users",
              params={"page": page}, timeout=10)
    r.raise_for_status()
# 预期：三次请求共用同一连接池
```

若每页都明显变慢，检查是不是写成了裸 `requests.get` 每次新建连接；Session 在脚本结束时应关闭。

**Step 4｜分类处理不同错误**

超时、HTTP 错误、其他网络故障要分开接，才能判断该不该重试、该不该报警。

```python
import requests

try:
    r = s.get("https://example.com/users", timeout=10)
    r.raise_for_status()
except requests.Timeout:
    print("timeout")
except requests.HTTPError as e:
    print("http", e.response.status_code)
except requests.RequestException as e:
    print("failed", e)
# 预期：按超时、HTTP 错误、其他网络错误分别打印
```

若只写一个 `except Exception`，三类问题被混成一团，既看不出该不该重试，也无法在该报警的地方报警。

**Step 5｜分页抓取并设上限**

循环取页时要带最大页数，空页就退出，避免接口异常时死循环把流量打满。

```python
page, max_page = 1, 20
while page <= max_page:
    r = s.get("https://example.com/users",
              params={"page": page, "size": 100}, timeout=10)
    r.raise_for_status()
    items = r.json().get("items", [])
    if not items:
        break
    page += 1
# 预期：到空页或满 20 页就停
```

若循环一直不退出，先检查最大页数是否设了、空页判断字段名是否和返回结构一致。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 请求长时间挂住无返回 | 没设 timeout，对端不响应 | 补上 timeout=(3, 10)，先查网络能否访问 example.com |
| `requests.exceptions.HTTPError` | 状态码是 4xx/5xx，raise_for_status 抛错 | 打印 r.status_code 与 r.text 前 200 字符 |
| `ConnectionError` 或 `Timeout` | 地址不可达、DNS 失败或被防火墙拦截 | 核对域名写法（只允许 example.com）、网络与代理设置 |
| 每页重复握手、明显变慢 | 每次新建 requests.get，没复用连接 | 改用 requests.Session() 循环复用 |
| 重试后服务端被压垮 | 对 5xx 也盲目重试，放大了流量 | 只对 429/500/502/503/504 且幂等的请求重试 |
| 出现重复下单或重复提交 | 给非幂等的 POST 配了自动重试 | 重试只用于 GET/HEAD；提交类接口先确认幂等 |

## 四、五个坑

1. **不设超时**：requests 默认没有超时，对端不响应时脚本永久阻塞，看着像程序死了。每个请求都要传 timeout，分成连接超时与读取超时两个值。
2. **对 POST 盲目重试**：重试意味着请求可能发第二次；下单、提交这类非幂等动作重复一次就产生一笔重复记录。重试只加在 GET、HEAD 这类读请求上，除非接口明确可重复执行。
3. **每次请求新建连接**：直接循环调 `requests.get`，每次都重新做 TCP 与 TLS 握手，批量抓取时大部分时间耗在连接上；用一个 Session 复用连接池，结束时关闭。
4. **错误一概 `except Exception`**：把超时、HTTP 错误、网络故障混成一类，既看不出该不该重试，也没法在该报警的地方报警。应分别接 Timeout、HTTPError 和 RequestException。
5. **分页 `while True` 不设上限**：接口返回结构异常时永远有下一页，脚本死循环把流量打满。循环要带最大页数，空页就退出。

## 五、检查清单

```text
[ ] 能在虚拟环境里装好 requests 并确认版本
[ ] 每个请求都带 timeout，能说清连接超时与读取超时的含义
[ ] 能用 Session 复用连接，并在结束时关闭
[ ] 能分别处理 Timeout、HTTPError 与其他 RequestException
[ ] 知道重试只用于幂等请求，POST 提交类不能盲目重试
[ ] 分页抓取有最大页数上限，空页会退出
[ ] 能从状态码与响应文本判断是客户端错误还是服务端错误
[ ] 有自己的练习目录（如 ~/lab/http），敢把超时改小观察报错
```
