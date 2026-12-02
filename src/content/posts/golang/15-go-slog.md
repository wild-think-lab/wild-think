---
title: Go 结构化日志：slog 与日志采集怎么对接
description: 用 slog 输出单行 JSON，固定 level、msg、time 键，讲清字段规范、脱敏与 stdout 交付。
date: 2024-06-03
tags: [Go, 日志, 可观测]
---

### 起因：日志能翻到人，但翻不到字段

旧服务用标准库 `log` 包，日志是一行带时间的字符串：`user 42 login from 10.0.0.8`。出问题时只能全文检索关键字，IP、用户号、耗时都是从句子里抠出来的。采集端拿到的是自由文本，没法按 `user_id` 聚合，也没法按耗时排序。要补字段就得改行格式，而老代码已经在几十个函数里写死了 `fmt.Sprintf`。

Go 1.21 起标准库内置 `log/slog`，按键值对记日志，输出 JSON 或文本，采集端直接按字段解析。这篇只讲 slog 的基础用法和对接采集时真正要守住的口径。

### 初始化：JSON Handler 接到 stdout

`slog.NewJSONHandler` 把日志写成 JSON，`HandlerOptions` 里设置最低级别。`slog.SetDefault` 把默认 logger 换掉，包内用 `slog.Info` 这类包级函数写日志时也走同一套配置。

```go
logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
	Level: slog.LevelInfo,
}))
slog.SetDefault(logger)
```

级别从低到高是 `slog.LevelDebug`、`slog.LevelInfo`、`slog.LevelWarn`、`slog.LevelError`。生产环境默认开 Info，排障时临时调到 Debug，不要在代码里用 `if debug` 自行判断。

### 记日志：键值成对，不要拼句子

业务日志用 `logger.Info`、`logger.Warn`、`logger.Error`，消息字符串保持稳定，动态值走后面的键值对。

```go
logger := slog.With("service", "agent")
logger.Info("job done", "job_id", id, "dur_ms", ms)
logger.Warn("retry exceeded", "attempt", attempt, "target", host)
```

`slog.With` 派生一个带子公共字段的 logger，后续每条日志自动带上 `service`。`slog.Group` 把一组字段收进嵌套对象，比如把数据库相关字段归到一个 `db` 组下，避免顶层字段越铺越平。

### 字段加工：Level 与 ReplaceAttr

`ReplaceAttr` 是一个属性回调，在写出去之前可以改键名、改值、丢弃敏感属性。时间字段默认是 RFC3339 之外的格式，换成 RFC3339 就在回调里处理：

```go
h := slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
	Level: slog.LevelInfo,
	ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
		if a.Key == slog.TimeKey {
			return slog.Attr{Key: "time", Value: slog.StringValue(a.Value.Time().Format(time.RFC3339))}
		}
		return a
	},
})
```

`slog.TimeKey`、`slog.LevelKey`、`slog.MessageKey` 对应默认的 `time`、`level`、`msg` 键名。键名一旦对外输出，采集端的解析规则就绑死了，改名要和日志平台同步。

### 对接采集：一行一条 JSON，键名固定

容器里进程直接把日志写 stdout，由容器运行时或节点上的采集代理（Fluent Bit、Vector、Loki 接入侧）抓取。日志按行切割，因此每条日志必须是单行 JSON，字段里不能塞换行。

固定保留三个标准键：`level` 记级别，`msg` 记消息，`time` 记时间戳。业务字段按命名约定落键，比如 `job_id`、`dur_ms`、`instance`。级别值统一大写，消息文本用短句，不要把变量拼进 `msg`。

```bash
# 一行一条 JSON，采集端按行读取后解析为字段
{"time":"2024-06-03T10:15:22Z","level":"INFO","msg":"job done","service":"agent","job_id":"a-12","dur_ms":48}
```

### 脱敏与边界：哪些字段不能进日志

日志会进采集系统、会被检索、会被保留一段时间。口令、令牌、身份证号、手机号这类敏感字段不允许原样写入。判断口径：字段一旦能反查到个人或凭据，就必须在写出前脱敏或丢弃。ReplaceAttr 可以按键名统一剥离；业务代码里发现自己要记录密码时，先停手确认是否真的需要。

另外几条边界：不要在日志里打整段请求体；异常堆栈作为字段一起输出，而不是另起多行；循环里高频打日志要先限流，否则采集带宽会被打满。

### 判断表：日志落到哪里、记什么

| 情形 | 做法 | 判据 |
| --- | --- | --- |
| 容器内服务 | 写 stdout，由代理抓取 | 不往容器内写文件，避免日志堆积在可写层 |
| 开发调试 | 级别开 Debug，文本 Handler | 本地看消息方便，不长期保留 |
| 接入 Loki / Elastic 类平台 | 单行 JSON，键名固定 | 字段可检索聚合，消息保持稳定 |
| 带公共标签的子系统 | `slog.With` 派生 logger | 服务名、实例名随每条日志带上 |
| 敏感凭据、个人信息 | 脱敏或丢弃 | 日志留存周期长，泄露面大于请求体 |
| 需要嵌套结构 | `slog.Group` 归组 | 顶层字段不要无限铺开 |
| 循环内逐条记录 | 先限流或汇总 | 防止单条日志被放大成刷屏日志 |

### 本章要点

- `log/slog` 用 JSON Handler 输出结构化日志，`SetDefault` 替换包级默认 logger
- 消息写稳定短句，动态值走键值对，公共字段用 `slog.With` 带上
- `ReplaceAttr` 统一改时间格式、剥掉敏感属性，键名改动要和采集侧同步
- 采集要求一行一条 JSON，固定 `level`、`msg`、`time` 三个标准键
- 容器里写 stdout 不写文件，敏感字段不进日志，循环日志先限流
- 级别按环境调整，Debug 只在排障时临时打开
