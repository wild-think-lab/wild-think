---
title: 编程与脚本
en: PROGRAMMING & SCRIPTING
desc: Shell、Python、Go 的工程习惯，以及幂等、日志、测试这些硬要求。
order: 10
icon: code
accent: '#4dd0e1'
---

## Shell 脚本怎么写得健壮

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">规范</span></p>

健壮的 Shell 脚本是把“出错就停、变量不空、参数不拆、退出有清理”写在开头，而不是靠每个命令手动判断返回值。Shell 默认遇错继续往下跑，失败命令可能带着脏数据走到后面，第一原则是让失败尽早暴露。

```bash
#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

for arg in "$@"; do
  echo "arg: $arg"
done
```

- `set -e` 出错即退，`-u` 未定义变量报错，`-o pipefail` 管道任一环节失败即整体失败，否则只拿到末端命令的退出码。
- 变量一律加双引号，条件用 `[[ ]]`；遍历参数用 `"$@"`，原样保留带空格、换行的参数，不能写成 `$@` 拆词。
- `trap ... EXIT` 保证正常退出或中断、报错时临时目录与锁文件都被清理；日志走 stderr，失败用非零码退出。

真实场景：定时同步先 `rsync` 再校验行数，不加 `pipefail` 时 rsync 中断、末端 `wc -l` 仍返回 0，脚本会把“没同步成功”当成“没有数据”继续走；加上管道失败即停、`trap` 清理半成品目录，才不会留半截状态。路径与账号从环境变量读，不写死本地绝对路径。

答到这里够：失败即停三件套、引号与传参约定、退出清理，再指出管道常见的静默失败即可。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：什么场景下不该再用 Shell 脚本，要换别的语言？</b>逻辑涉及复杂数据结构、并发控制、跨平台文本解析时改用 Python 等语言；Shell 只承担流程编排、命令调用与简单文本处理，复杂计算放进专用程序，避免在脚本里堆分支。</li>
<li><b>追问二：脚本本地跑通、线上因环境差异失败，怎么定位？</b>先核对解释器版本、可用命令与依赖工具是否安装；关键步骤输出到日志并带明确退出码，参数与路径从环境变量读取，不写死本地绝对路径。</li>
</ul>
</div>

**速记**：`set -euo pipefail` 开头，引号 + `[[ ]]`，`"$@"` 传参，`trap` 收尾。

## Python 虚拟环境与依赖锁定

<p class="q-tags"><span class="q-tag">进阶</span></p>

虚拟环境解决的是“同一台机器上多个项目依赖版本互相打架”，锁定文件解决的是“别人按同一棵依赖树装出来”；两者分工不同，缺一个都不可复现。venv 由标准库提供，把解释器和 site-packages 隔到项目目录下，项目之间互不污染；lock 文件则把直接依赖和传递依赖的版本、哈希全部固定下来。

| 方式 | 锁定产物 | 适合场景 |
| --- | --- | --- |
| venv + pip freeze | requirements.txt | 简单脚本、轻量项目 |
| poetry / pdm | poetry.lock（含版本与哈希） | 正式项目，要求可复现安装 |

```bash
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
pip freeze > requirements.lock    # 锁定当前环境全部已装版本

# 正式项目用 pyproject.toml 声明直接依赖，lock 锁全量
poetry install                    # 按 lock 还原环境
poetry add requests               # 新增直接依赖并更新 lock
```

取舍口径：`pip freeze` 不区分直接依赖和间接依赖，升级时很难梳理哪些是项目主动要的、哪些是传递进来的；正式项目用 poetry 这类工具在 `pyproject.toml` 里声明直接依赖，lock 文件锁全量版本与哈希。requirements 可分两层：基础依赖写直接包名，constraints 文件钉住全局版本边界，避免传递依赖互相抬版本。

一个常见故障：线上用 `pip install -r requirements.txt` 重装，没带 lock 文件，某个传递依赖发了新版本出现不兼容，本地与线上行为不一致；修复方式是提交 lock，构建环境按 lock 安装，直接依赖升级时再显式更新锁。Python 小版本、系统平台差异也要在 lock 或打包元数据里交代清楚，跨平台 wheel 不兼容时以官方文档为准。

答到这里够：讲清 venv 隔离与 lock 锁版本的分工，能区分直接依赖与传递依赖，并指出“只提交 requirements 不提交 lock”的复现风险。

**速记**：venv 隔离环境，lock 锁版本；正式项目优先 poetry，脚本项目用 freeze。

## Python GIL 与并发方案选择

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

GIL 是 CPython 解释器里的全局互斥锁，保证同一时刻只有一个线程执行字节码；选并发方案前先分清 CPU 密集还是 IO 密集，选错不仅不提速，还白付进程或线程开销。它是 CPython 实现层面的锁，不是语言规范，其他解释器与新版本进展以官方文档为准。

| 场景 | 推荐方案 | 原因 |
| --- | --- | --- |
| CPU 密集 | 多进程 multiprocessing | 绕开 GIL，多核并行；进程间通信成本高 |
| IO 密集 | 线程 threading | 等待 IO 时 GIL 释放，线程切换便宜 |
| IO 密集 + 高并发 | 协程 asyncio | 单线程事件循环调度，开销最小 |

```python
# CPU 密集：进程池绕开 GIL
from concurrent.futures import ProcessPoolExecutor
with ProcessPoolExecutor(max_workers=4) as ex:
    list(ex.map(compute, items))
```

口径澄清：多线程在 CPU 密集下被 GIL 串行化，多核跑不满；等待网络、磁盘、锁的 IO 期间解释器释放 GIL，线程和协程才有收益。多进程内存不共享，跨进程传数据走队列、管道或共享内存，大对象不靠复制广播。

真实场景：批量图片处理一开始用多线程，CPU 一直卡在单核、耗时不降，是把 CPU 密集错当成 IO 密集；换进程池后核数才被利用，但要按内存控制进程数。协程链路混入同步阻塞调用会卡住事件循环，需换成异步实现。

收口：先判任务类型，CPU 走多进程、IO 走线程或协程；GIL 只锁字节码执行，不锁 IO 等待。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：多进程方案下内存被复制放大，怎么评估代价？</b>按进程数估算内存占用，大对象优先共享只读数据或走队列传引用；CPU 密集任务先压测对比多进程收益与内存成本，再据此定并发度，不盲目起满核。</li>
<li><b>追问二：协程高并发下出现偶发卡住，线上怎么查？</b>先看是否有同步阻塞调用混进事件循环导致协程排队；结合运行时状态查看在跑任务与等待点，把阻塞型 IO 调用替换为对应异步实现，避免主循环被单个调用堵住。</li>
</ul>
</div>

**速记**：CPU 密集上多进程，IO 密集上线程/协程；GIL 只锁字节码执行，不锁 IO 等待。

## Go 的 goroutine 与 channel 怎么配合

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

goroutine 是 Go 运行时调度的轻量执行单元，初始栈几 KB、按需增长，在 OS 线程上多路复用（M:N）；channel 负责传数据和同步，关键是缓冲、关闭归属和取消信号。

```go
ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
defer cancel()
ch := make(chan string, 8)

go func() {
    defer close(ch)
    for _, item := range items {
        select {
        case <-ctx.Done():
            return
        case ch <- item:
        }
    }
}()

for v := range ch { fmt.Println(v) }
```

- **带 buffer**：缓冲 channel 让生产消费短暂快慢不一致；无缓冲要求收发同时就位。
- **close 与 range**：只有发送方关闭，接收方 `range` 读完退出；主协程 close 会竞争，向已关闭 channel 发送直接 panic。
- **context 取消**：超时或上游取消时经 `ctx.Done()` 退出；生产方须 `defer close(ch)`，否则 `range` 永不结束。

真实场景：下游并发有限，goroutine 却按消息量全拉起，很快打满连接内存；应靠 channel 排队加 worker 池或信号量限流，而非无限加缓冲。

收口：goroutine 跑并发、channel 传数据，buffer 解耦，发送方 close，context 统一取消。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：goroutine 数量暴涨，怎么判断是不是泄漏？</b>监控 goroutine 数量随业务请求增长后是否回落；若峰值后不下降，排查是否有 goroutine 一直阻塞在 channel 等待，或没有收到 ctx.Done 取消信号而无法退出。</li>
<li><b>追问二：带 buffer 的 channel 缓冲长度怎么定？</b>按生产消费速率差与允许排队的量级设定，常见取个位数到数十的小缓冲；缓冲过大只会把堆积藏进内存，消费侧跟不上时要靠背压或限流兜底，而不是盲目加大缓冲。</li>
</ul>
</div>

**速记**：goroutine 跑并发，channel 传数据；buffer 解耦，close 收尾，context 统一取消。

## Go 的错误处理与 panic/recover 边界

<p class="q-tags"><span class="q-tag">进阶</span></p>

Go 的错误是普通返回值，业务流程中的可预期失败显式返回 `error` 让调用方决策；`panic` 留给不可恢复的编程错误（空指针、越界、断言失败这类），`recover` 只能在 `defer` 函数里接住当前 goroutine 的 panic。这套边界的核心是：能预判的失败走错误返回，不该用 panic 当控制流。

```go
if err := doWork(); err != nil {
    return fmt.Errorf("doWork failed: %w", err) // %w 包装，供 errors.Is/As 拆解
}

defer func() {
    if r := recover(); r != nil {
        log.Printf("panic recovered: %v", r)
    }
}()
```

- **错误返回**：调用方判断 `err != nil`；包装用 `%w` 保留原始错误链，配合 `errors.Is` 判断特定错误、`errors.As` 取出具体类型，不要只丢一句模糊文案丢掉根因。
- **panic 边界**：goroutine 内发生的 panic 必须在该 goroutine 自己的 defer 里 recover，否则会让整个进程崩溃；库函数、对外接口不要随意 panic，应把错误返回给上层处理。
- **recover 生效条件**：只在被 defer 的函数里调用，且当前 goroutine 正处于 panic 展开中；普通同步调用里 recover 拿不到任何东西。

一个取舍场景：web 服务每个 handler 起 goroutine 做异步清理，如果不在 goroutine 内 recover，一处空指针 panic 会拖垮整个进程；在入口 defer 里统一 recover 并记录堆栈，才能把单请求故障隔离在局部。错误信息要面向排查，带上操作对象和上下文，但不要把敏感数据写进错误文本。

收口：可预期失败走返回值并用 `%w` 包装成链，panic 只留编程错误，goroutine 内必须自 recover，边界清楚即可。

**速记**：错误走返回值 + `%w` 包装，panic 留给编程错误，goroutine 内必须自 recover。

## 接口幂等怎么设计

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">场景</span></p>

幂等指同一请求提交一次、多次，结果都和一次一致，不产生第二条副作用。查询天然幂等；写接口要按“超时重试、消息重投、用户连点”三种来源都会重复来设计，不能假设前端只提交一次。

| 手段 | 口径 |
| --- | --- |
| 唯一业务键 | 订单号/流水号由请求带上，服务端按键去重 |
| 状态机 | 单据状态单向流转，重复提交被非法状态挡回 |
| 去重表 / Redis | SETNX 记录已处理请求，TTL 覆盖重试窗口 |
| 一次性 token | 进页面前取 token，提交时校验并删除，防重复点击 |

```python
# set nx 原子占位成功才处理，重复请求直接返回首次结果
if redis.set(f"idem:{request_id}", "1", nx=True, ex=3600):
    result = handle(request)
    save_result(request_id, result)
else:
    result = get_first_result(request_id)
```

要点：幂等键要覆盖超时重试、消息重投、用户连点三类来源；去重记录存活时间必须长于重试与重投窗口，否则窗口外重投会再次写操作。占位成功但业务崩溃时要释放占位或记失败状态，允许重试，不能让请求被半成品记录永久挡住。

真实场景：下单接口因网关超时被重试，两条相同请求几乎同时到达；靠订单号唯一约束 + Redis SETNX 占位，先到处理、后到返回首次结果，再用状态机兜底——终态单据重复提交只回当前状态。

收口：唯一键去重 + 状态机拦截 + 去重存储 + 一次性 token 组合，重试、重投、连点都不产生第二次副作用。

<div class="q-ask">
<p class="q-ask-h">面试官接着会问</p>
<ul>
<li><b>追问一：去重键过期后消息又重投，会产生第二次副作用吗？</b>TTL 必须长于业务重试与消息重投窗口；超过窗口的重复请求再靠状态机拦截，已进入终态的单据重复提交直接返回当前状态，不重复执行写操作。</li>
<li><b>追问二：占位成功但业务处理崩溃，去重记录残留怎么恢复？</b>处理失败要释放占位或记录失败状态以允许重试；结果可回查时重复请求返回首次结果，处理中状态设置超时，避免请求被永久挡在占位记录上。</li>
</ul>
</div>

**速记**：唯一键 + 状态机 + 去重表 + token，重试重复都不产生第二次副作用。

## 日志与配置的规范

<p class="q-tags"><span class="q-tag">进阶</span><span class="q-tag">规范</span></p>

日志要能被检索、能串起整条链路、能脱敏后留存；配置按环境分离，敏感值不进代码仓库。日志不是越多越好，关键是出问题时能按 trace_id 把一次请求的前后环节拼起来，而不是在大段文本里翻。

```
级别：DEBUG / INFO / WARN / ERROR，生产默认 INFO，异常才上 ERROR
字段：trace_id、接口名、耗时、结果码、关键业务标识，用结构化 JSON 输出
脱敏：手机号、身份证、密码不落明文；错误信息带堆栈，不打印大报文
写入：异步落盘，不阻塞主业务流程
```

```python
import logging
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(trace_id)s %(message)s")
# 敏感字段在进入日志前脱敏，不在日志层事后过滤
```

配置口径：dev、staging、prod 环境分离；数据库密码、密钥、token 走环境变量或密钥管理服务，不提交到代码仓库；可热更新的配置要有开关和回滚手段，变更留记录。配置项要有默认值与校验，启动时缺失关键配置应直接报错退出，而不是带着空值跑到运行时。不同环境的地址、开关通过配置文件或环境变量覆盖，代码里不写环境判断的硬编码分支。

避坑：不要用 `print` 调试日志混进生产；敏感信息不要打进访问日志和错误堆栈；循环里高频打 DEBUG 会拖垮 IO，生产关闭。一个真实场景：排查线上问题时日志只有“失败了”没有 trace_id 和入参，无法串联上游调用；补齐结构化字段后，按一条 trace_id 就能定位到是哪个接口、哪一步、返回什么码。

收口：结构化字段 + 分级 + 脱敏，配置环境隔离、敏感值外置、启动即校验，做到可检索可回滚即可。

**速记**：结构化字段 + 级别 + 脱敏，配置环境隔离、敏感值外置。

## 单元测试该测到什么边界

<p class="q-tags"><span class="q-tag">进阶</span></p>

单元测试测的是行为和契约，不是实现细节：给定输入，断言输出和副作用是否符合约定；内部怎么分步实现不该写进测试，否则重构一次就要跟着改一堆测试。外部依赖（数据库、HTTP、消息队列）用 mock/stub 替换，保证单测跑得快、不依赖外部环境、失败原因只指向被测单元。

```python
def test_create_order_rejects_empty_items():
    req = OrderRequest(items=[])
    result = create_order(req)
    assert result.ok is False
    assert result.code == "EMPTY_ITEMS"

def test_create_order_calls_inventory_once(stock_gateway):
    req = OrderRequest(items=[Item("sku-1", 2)])
    create_order(req)
    stock_gateway.reserve.assert_called_once()
```

- **打桩边界**：只替换跨进程、跨服务的依赖；被测单元内部的私有方法不必 mock，通过公开行为间接验证。
- **用例覆盖**：正常路径、异常路径、边界值（空集合、极值、重复输入、非法格式）；并发与幂等场景也应有对应测试。
- **不追求覆盖率数字**：为凑行数写只调函数不断言的用例没有价值；重构实现时测试不应跟着改，这也是“测行为不测实现”的检验标准。
- **分层**：单测快而独立，跨模块联调放到集成测试层；不要把需要起数据库、起服务的用例塞进单元测试拖慢反馈。

一个取舍场景：给下单函数写测试时，不去 mock 它内部调用的某个私有校验函数，而是构造缺商品、超库存、重复下单等输入，断言返回码与副作用；库存网关被打桩，只验证 reserve 被调用一次。这样换实现时测试不用动，失败也能直接定位是行为不符。

收口：依赖打桩、覆盖正常异常边界、断言有效而不是凑覆盖率，单测快且独立，分层清晰就算到位。

**速记**：测行为不测实现，依赖打桩，覆盖正常异常边界；覆盖率不是目标，断言有效才算。

## 代码评审主要看什么

<p class="q-tags"><span class="q-tag">场景</span></p>

评审先看正确性和风险，再看可读性与可维护性；格式、缩进、命名风格这类能被工具统一的部分交给 lint 和 formatter，不在评论里来回争论。评审的价值在于工具查不出来的问题：逻辑是否成立、边界是否考虑、出错怎么办、并发是否安全、有没有引入越权或注入风险。一次评审不要堆太多改动，便于作者逐条回应和回溯。

```
正确性：逻辑是否成立、边界与空值、错误处理、并发安全
可读性：命名是否达意、函数拆分是否合理、有无重复代码
可维护性：抽象是否过度、注释与文档是否跟得上
风险面：性能隐患、注入与越权、敏感信息、兼容性与回滚方案
```

评审意见要分“必须改”和“建议改”两档：必须改的是正确性、安全、数据损坏这类硬问题；建议改的是命名、结构、可选优化，可以讨论后保留原方案。作者要能回应每条意见，评审不要变成挑刺或审美之争；大改动应先给设计思路再逐行过码。

```
并发：共享状态是否加锁、上下文是否传递、goroutine/线程是否会泄漏
数据：空值与边界、主键唯一性、删除与回滚是否留痕
接口：入参校验、错误码、超时与重试、权限边界
兼容：配置变更是否可回退，老数据是否需要迁移
```

一个真实场景：一段查询代码能跑通，但没判空值、分页上限没约束，并发下还有共享计数没加锁；这类问题编译器和格式化工具都发现不了，正是评审该拦下来的。反过来，变量命名要不要换个词、缩进用几个空格，应交给工具统一，避免评审时间耗在风格上。评审还要看改动面：一个函数是否被多处调用、改签名会不会波及其他模块，配合测试与回滚方案一起判断。

收口：正确性优先、风险其次，可读可维护打底，风格交给工具，意见分必改与建议两档，能把这个优先级讲清就算答到点上。

**速记**：正确性优先，风险其次，可读可维护打底；风格交给工具。

## 性能优化从哪下手

<p class="q-tags"><span class="q-tag">场景</span></p>

性能优化的顺序是先测量定位真实瓶颈，再动手；不靠猜，也别上来就调参数或换语言。没有 profiling 结论的调参基本是碰运气，过早优化还会让代码变复杂、更难维护。先让代码正确清晰，再对确实慢的热点路径下刀。

```
① 测量：profiling 看 CPU、内存、IO、锁等待，找到耗时占比最高的环节
② 分层定位：系统资源 → 应用代码 → 数据库/索引 → 缓存 → 外部依赖
③ 手段：缓存热点、批量处理、异步化、补索引、调连接池、换算法
④ 验证：优化前后压测对比，每次只改一个变量并确认指标改善
```

定位时把瓶颈归类：CPU 消耗看火焰图找热点函数；内存看对象分配与泄漏；IO 与锁等待看等待占比；数据库看慢查询与执行计划；外部依赖看响应耗时与超时重试。不同瓶颈手段完全不同——CPU 热点换算法或减计算，IO 慢加批量或缓存，数据库慢补索引或改 SQL，连接耗尽调连接池。

```
CPU：pprof / 火焰图，看函数采样占比
内存：对象分配趋势、常驻占用、是否有泄漏不释放
IO/锁：等待时间占比，线程阻塞在哪个锁或系统调用
数据库：慢查询日志 + EXPLAIN 执行计划
```

真实取舍场景：一个接口首屏慢，猜测是数据库问题就盲目加缓存，结果 profiling 显示耗时主要在同步调用第三个下游接口；正确做法是先按测量结果分层，能异步的异步、能并行的并行，缓存只加在真正重复计算的热点上。每次只改一个变量，用压测数据确认响应时间、吞吐、资源占用都改善，而不是凭感觉上线。优化后还要回看是否引入新问题，比如缓存一致性、批量提交对下游的压力。

收口：先 profiling 找瓶颈，分层归类，手段对症，压测验证，警惕过早优化；答出“测量先行、单一变量、数据验证”这条主线即可。

**速记**：先 profiling 找瓶颈，分层定位，手段对症，压测验证，不过早优化。
