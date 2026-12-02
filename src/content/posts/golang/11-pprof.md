---
title: Go 处理 JSON：结构体标签、流式解码与数字精度
description: json 标签、多余字段拦截、流式解码与大整数精度，讲清 Go 处理 JSON 时最容易出静默错的几块。
date: 2026-01-15
tags: [Go, JSON, 数据处理, 工程实践]
---

### 起因：订单号被解成科学计数法，尾号全变了

对接一个第三方订单接口，返回的订单号是一长串纯数字。结构体里图省事把字段声明成 `float64`，解码之后日志里打出来是 `1.2345678901234568e+15`，尾几位全被舍入，按这个号去对账，整批记录对不上。问题不在第三方，而在 Go 的 JSON 解码默认把数字往 `float64` 上靠，超出 IEEE 754 整数精度范围后必然丢位。这一篇不讲 pprof，只讲日常对接接口最容易出静默错的那一块：结构体标签怎么配、多余字段怎么拦、大响应怎么流式读、大数字怎么保住精度。

### json tag：omitempty、string 与字段命名

结构体字段加 `json:"..."` 标签完成与 JSON 键名的映射。`omitempty` 在字段为零值时不输出该键，适合可选字段；但要注意语义：`0`、`""`、`false`、空切片都算零值，带 `omitempty` 后会被省略，如果协议要求零值也必须出现，就不能加。`string` 选项用于把数字、布尔等编码成 JSON 字符串，比如后端要求 `"price": "19.90"` 这种字符串形式的数字。

```go
type Order struct {
    ID        string `json:"id"`
    Price     string `json:"price,string"`
    Note      string `json:"note,omitempty"`
    CreatedAt string `json:"created_at"`
}
```

字段必须首字母大写（导出），否则反射读写不到，标签配得再对也解不进去。怎么验证生效：构造一组带零值和字符串数字的样例，编码后检查输出 JSON 的键名、省略行为和引号形式是否符合协议。

### DisallowUnknownFields：多余字段为什么要拦

默认情况下，`json.Unmarshal` 遇到结构体里没有对应字段的键会直接忽略。这类静默忽略在对接变更多的接口上很危险：对方把 `user_name` 改成 `username`，本地不报错，字段静默为空，要等数据入库后才发现。用 `Decoder.DisallowUnknownFields()` 把多余字段变成明确错误，提前暴露协议不一致。

```go
var order Order
dec := json.NewDecoder(resp.Body)
dec.DisallowUnknownFields()
if err := dec.Decode(&order); err != nil {
    return fmt.Errorf("decode order: %w", err)
}
```

对老版本协议兼容期可以分两步：先在测试和灰度环境开严格模式收集差异，确认旧字段清理完再在生产打开；不要在主流程里一边忽略一边靠猜补字段。怎么验证生效：故意在样例 JSON 里加一个未声明的键，确认解码返回 `unknown field` 而不是静默通过。

### 流式解码与大响应：别先把整个 body 读进内存

响应体是数组或多个对象时，`json.Unmarshal` 需要先把整个 body 读成字节切片再解析，大响应下内存峰值等于响应大小。用 `json.Decoder` 从 `io.Reader` 边读边解；数组场景配合 `Token()` 先吃掉开括号，再循环 `Decode` 每个元素，处理完一个释放一个。

```go
dec := json.NewDecoder(resp.Body)

// 先读掉数组左括号
if _, err := dec.Token(); err != nil {
    return err
}
for dec.More() {
    var item Order
    if err := dec.Decode(&item); err != nil {
        return err
    }
    process(item)
}
```

这种写法内存占用只跟单个对象大小有关，不随响应总量涨。配套注意：`resp.Body` 照样要 Close；流式循环里单个对象解析失败要决定是中断整批还是跳过坏记录，策略在接口层写清楚。怎么验证生效：喂一个上百 MB 的数组样例，观察内存曲线平稳，而不是随文件大小线性爬升。

### 大整数与时间格式：精度从类型选择开始

开头那个订单号的根因是类型选错。超过 `float64` 能精确表示的整数范围（大约 2^53），就不要用任何浮点类型承载。稳妥做法：ID、单号这类长数字用 `string` 接收；必须保留数字类型时，用 `json.Number`，它在解码阶段只保存原始文本，需要时再解析成 `int64`，避免中途被转成浮点舍入。

```go
type Record struct {
    OrderID json.Number `json:"order_id"`
}

var r Record
if err := dec.Decode(&r); err != nil {
    return err
}
id, err := r.OrderID.Int64()
```

时间字段先和对端确认格式：RFC3339 带时区的字符串、Unix 秒/毫秒时间戳、还是自定义布局。Go 的 `time.Time` 默认按 RFC3339 编解码；自定义格式要实现 `MarshalJSON`/`UnmarshalJSON` 或用字符串中转后再解析。不要把时间戳当成浮点读。序列化本身有反射和字符串分配开销，高频接口上大结构体反复编解码可以用 pprof 看编码耗时，但字段类型和标签先配对，比换更快的库更靠前。

### 判断表：这个 JSON 字段该用什么类型和读法

| 字段或场景 | 正确做法 | 不该做的事 |
| --- | --- | --- |
| 长订单号、ID 等大整数 | `string` 或 `json.Number`，再转 int64 | 用 `float64` 接收，尾号被舍入 |
| 可选字段，零值可缺省 | 标签加 `omitempty` | 必现字段也省略零值，造成协议歧义 |
| 协议可能多出未声明键 | `DisallowUnknownFields` 严格拦截 | 静默忽略，等入库才发现字段为空 |
| 数组/多对象大响应 | `Decoder` 流式逐元素解码 | 先 `ReadAll` 再 Unmarshal，内存随总量涨 |
| 字符串形式的数字 | 标签 `string` 配套对应类型 | 解析后再手工剥引号 |
| 时间字段 | 先定格式，RFC3339 用 `time.Time` | 时间戳读成浮点再转字符串 |

### 本章要点

- 字段必须导出并配 `json` 标签；`omitempty` 按零值省略，必现字段不能加，`string` 用于字符串编码的数字
- `DisallowUnknownFields` 把多余字段从静默忽略变成明确错误，提前拦住协议变更
- 大响应用 `Decoder` 流式逐元素解析，内存只跟单对象大小有关，body 仍要关闭
- 超 2^53 的整数走 `string` 或 `json.Number`，不碰 `float64`，避免精度静默丢失
- 时间格式先和对端约定清楚，再选 `time.Time` 或自定义解析；序列化优化前先把类型配对
