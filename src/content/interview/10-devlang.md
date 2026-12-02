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

**健壮的 Shell 脚本先把"出错就停、变量不空、参数不拆、退出有清理"四件事写死在开头。**

```bash
#!/usr/bin/env bash
set -euo pipefail

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

if [[ -f "$1" ]]; then
  cp "$1" "$WORKDIR/"
fi
for arg in "$@"; do
  echo "arg: $arg"
done
```

- `set -euo pipefail`：`-e` 出错即退，`-u` 未定义变量报错，`-o pipefail` 管道任一环节失败即整体失败。
- 变量一律加双引号，条件用 `[[ ]]`（支持 `&&`、`||`、正则）；`"$@"` 原样保留带空格的参数。
- `trap ... EXIT` 保证临时目录、锁文件在退出或中断时都被清理；错误信息打 stderr 并用非零码退出。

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

**虚拟环境隔离项目依赖，锁文件保证别人按同一棵依赖树装出来，两者缺一不可。**

| 方式 | 锁定产物 | 适合场景 |
| --- | --- | --- |
| venv + pip freeze | requirements.txt | 简单脚本、轻量项目 |
| poetry / pdm | poetry.lock（含版本与哈希） | 正式项目，要求可复现安装 |

```bash
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
pip freeze > requirements.lock    # 锁定当前环境全部已装版本
```

**取舍口径**：`pip freeze` 不区分直接依赖和间接依赖，升级时难梳理；正式项目用 poetry 这类工具在 `pyproject.toml` 声明直接依赖，lock 文件锁全量版本。requirements 可分基础依赖与 constraints 两层。

**速记**：venv 隔离环境，lock 锁版本；正式项目优先 poetry，脚本项目用 freeze。

## Python GIL 与并发方案选择

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">原理</span></p>

**GIL 让同一时刻只有一个线程执行 Python 字节码，所以选并发方案先分清是 CPU 密集还是 IO 密集。**

| 场景 | 推荐方案 | 原因 |
| --- | --- | --- |
| CPU 密集 | 多进程 multiprocessing | 绕开 GIL，多核并行；进程间通信成本高 |
| IO 密集 | 线程 threading | 等待 IO 时 GIL 释放，线程切换便宜 |
| IO 密集 + 高并发 | 协程 asyncio | 单线程内事件循环调度，开销最小 |

**口径澄清**：多线程在 CPU 密集场景下被 GIL 串行化，并不会加速；IO 等待（网络、磁盘）期间解释器会释放 GIL，线程和协程才有收益。

**避坑**：多进程内存不共享，跨进程传数据要走队列或共享内存；不要用多线程去冲 CPU 计算任务。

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

**goroutine 负责并发执行，channel 负责数据传递和同步；带 buffer 解耦快慢双方，close 通知接收方结束，context 做统一取消。**

```go
ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
defer cancel()
ch := make(chan string, 8)

go func() {
    defer close(ch) // 谁写谁关，主协程不要 close
    for _, item := range items {
        select {
        case <-ctx.Done():
            return
        case ch <- item:
        }
    }
}()

for v := range ch {
    fmt.Println(v)
}
```

- **带 buffer**：缓冲 channel 让生产和消费短暂快慢不一致，避免立刻互相阻塞。
- **close 与 range**：只有发送方关闭，接收方 `range` 读完自动退出；主协程去 close 会与发送竞争而 panic。
- **context 取消**：超时或上游取消时，goroutine 经 `ctx.Done()` 退出；生产方必须 `defer close(ch)`，否则 `range` 永远不结束。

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

**业务错误显式返回 error 让调用方决策；panic 只留给不可恢复的编程错误，recover 只在 defer 里生效。**

```go
if err := doWork(); err != nil {
    return fmt.Errorf("doWork failed: %w", err)   // %w 包装，供 errors.Is/As 拆解
}

defer func() {
    if r := recover(); r != nil {
        log.Printf("panic recovered: %v", r)
    }
}()
```

- **错误返回**：调用方判断 `err != nil`；包装用 `%w` 保留原始错误链，不要只丢一句模糊文案。
- **panic 边界**：goroutine 内的 panic 必须自己 recover，否则会让整个进程崩溃；库函数不要随意 panic，应把错误返回给上层处理。
- **recover 生效条件**：只在 defer 函数里调用，且当前 goroutine 正在 panic；普通调用里 recover 拿不到东西。

**速记**：错误走返回值 + `%w` 包装，panic 留给编程错误，goroutine 内必须自 recover。

## 接口幂等怎么设计

<p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">场景</span></p>

**写接口必须按"重试、消息重复、人工重复提交"都成立来设计；查询天然幂等，写操作要主动加幂等保障。**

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
else:
    result = get_first_result(request_id)
```

**要点**：幂等键要覆盖客户端超时重试、消息重投、用户连点三种来源；去重记录的存活时间要长于业务重试窗口。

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

**日志要可检索、可追踪、可脱敏；配置按环境分离，敏感值不进仓库。**

**日志口径**：

```
级别：DEBUG / INFO / WARN / ERROR，生产默认 INFO，异常才上 ERROR
字段：trace_id、接口名、耗时、结果码、关键业务标识，用结构化 JSON 输出
脱敏：手机号、身份证、密码不落明文；错误信息带堆栈，不打印大报文
写入：异步落盘，不阻塞主业务流程
```

**配置口径**：dev/staging/prod 环境分离；数据库密码、密钥走环境变量或密钥管理服务，不提交到代码仓库；可热更新的配置要有开关和回滚手段。

**避坑**：不要用 print 调试日志混进生产；敏感信息不要打进访问日志和错误堆栈。

**速记**：结构化字段 + 级别 + 脱敏，配置环境隔离、敏感值外置。

## 单元测试该测到什么边界

<p class="q-tags"><span class="q-tag">进阶</span></p>

**单元测试测行为和契约，不测实现细节；外部依赖打桩，覆盖正常、异常和边界路径。**

```python
def test_create_order_rejects_empty_items():
    req = OrderRequest(items=[])
    result = create_order(req)
    assert result.ok is False
    assert result.code == "EMPTY_ITEMS"
```

- **打桩边界**：数据库、外部 HTTP、消息队列等依赖用 mock/stub 替换，保证单测快且不依赖外部环境。
- **用例覆盖**：正常路径、异常路径、边界值（空集合、极值、重复输入）；并发与幂等场景也应有测试。
- **不追求覆盖率数字**：为凑行数写只调函数不断言的用例没有价值；重构实现时测试不应跟着改。
- **分层**：单测快而独立，跨模块联调放到集成测试层，不要混在一起。

**速记**：测行为不测实现，依赖打桩，覆盖正常异常边界；覆盖率不是目标，断言有效才算。

## 代码评审主要看什么

<p class="q-tags"><span class="q-tag">场景</span></p>

**评审先看正确性和风险，再看可读性与可维护性；风格格式交给工具，不在评论里争论。**

```
正确性：逻辑是否成立、边界与空值、错误处理、并发安全
可读性：命名是否达意、函数拆分是否合理、有无重复代码
可维护性：抽象是否过度、注释与文档是否跟得上
风险面：性能隐患、注入与越权、敏感信息、兼容性与回滚方案
```

**口径**：格式、缩进、命名风格由 lint 和格式化工具统一；评审重点放在工具查不出来的问题上。意见分"必须改"和"建议改"，避免把讨论变成挑刺。

**速记**：正确性优先，风险其次，可读可维护打底；风格交给工具。

## 性能优化从哪下手

<p class="q-tags"><span class="q-tag">场景</span></p>

**先测量定位真实瓶颈，再动手优化；不靠猜，也别上来就调参数。**

```
① 测量：profiling 看 CPU、内存、IO、锁等待，找到耗时占比最高的环节
② 分层定位：系统资源 → 应用代码 → 数据库/索引 → 缓存 → 外部依赖
③ 手段：缓存热点、批量处理、异步化、补索引、调连接池、换算法
④ 验证：优化前后压测对比，每次只改一个变量并确认指标改善
```

**避坑**：警惕过早优化——先让代码正确清晰，再对热点路径优化；局部优化不能拖垮整体（比如加缓存带来一致性问题）；没有 profiling 结论的调参基本是碰运气。

**速记**：先 profiling 找瓶颈，分层定位，手段对症，压测验证，不过早优化。
