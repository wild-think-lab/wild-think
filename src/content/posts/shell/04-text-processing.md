---
title: Shell 内建字符串处理：参数展开、替换与不调 awk 的写法
description: 用 bash 内建参数展开、IFS 与 read、printf、大小写转换完成字符串与切分任务，分清哪些场景必须上 awk，以及纯 shell 处理大文件的性能与陷阱。
date: 2024-02-06
tags: [Shell,命令行,日志]
---

### 起因：精简容器里没有 awk，一段日志得在 shell 内建里处理完

某次在一个只装了 bash 的最小化容器里排障，要从访问日志里按冒号切出服务名、去掉环境前缀和后缀、再把结果左对齐打印。镜像里没有 awk、没有 sed，也不能临时装包。一开始想着“切字段总归要 awk”，实际把参数展开、`IFS` 和 `read` 组合起来后，大部分纯字符串任务并不需要外部工具。这篇梳理 bash 内建能覆盖的字符串处理写法，也把“什么时候必须上 awk”和纯 shell 处理大文件的性能陷阱讲清楚。

### 参数展开：剥前缀、剥后缀与就地替换

bash 参数展开不需要调用任何外部命令，展开结果在当前 shell 内完成，是纯 shell 方案的主力。剥最前面的前缀用 `#`，剥最短匹配；`##` 剥最长匹配；剥后缀用 `%`（最短）和 `%%`（最长）。替换用 `/` 换第一处，`//` 换全部。

```bash
path="/opt/app/logs/api-20260206.log"
echo "${path##*/}"        # api-20260206.log   剥掉目录前缀
echo "${path%/*}"         # /opt/app/logs      剥掉文件名后缀
name="api-20260206.log"
echo "${name%-*.log}"     # api                剥掉 -20260206.log
echo "${name//-/}"        # api20260206.log    全部 - 替换为空
echo "${name/2026/25}"    # api-25260206.log   只替换第一处 2026
```

`#` 与 `%` 后面跟的是 glob 模式（`*`、`?`），不是正则；要按正则替换仍然得换 sed/awk。这是常见误解：参数展开的模式匹配能力比正则弱，复杂分隔不要硬凑。

### IFS 与 read -r：按分隔符切一行

切分字段最常用 `read`，配合 `IFS` 指定分隔符。`read -r` 必须带 `-r`：不加 `-r` 时反斜杠会被当转义符吃掉，路径里出现 `\` 就会切错。

```bash
line="10.0.0.11:web01:api:320"
IFS=: read -r ip host svc port <<< "$line"
echo "$ip | $host | $svc | $port"

# 保留带空格的整段最后字段：read 按位置赋值，剩余都进最后一个变量
IFS=: read -r a b rest <<< "x:y:z w:v"
echo "rest=$rest"
```

用 `IFS=:` 只影响这条 `read`，不会污染后续命令。切完字段做数值比较、拼接、判断是否为空，都用内建测试与展开即可。

### printf 对齐与大小写转换

`printf` 比 `echo` 更适合做列对齐：`%-12s` 左对齐占 12 字符，`%12s` 右对齐。大小写转换是 bash 4+ 才有的内建展开：`${v,,}` 转小写，`${v^^}` 转大写；老版本 bash 3.2（macOS 自带）不支持，需要另想办法。

```bash
printf '%-12s | %8s\n' "service" "qps"
printf '%-12s | %8d\n' "api" 320

upper="HELLO"
lower="world"
echo "${lower^^}"    # WORLD   bash 4+
echo "${upper,,}"    # hello   bash 4+
bash --version | head -1   # 先确认版本，别在 3.2 上用
```

### 什么时候必须上 awk：能力边界

| 任务类型 | 纯 shell 内建 | 应换的工具 |
| --- | --- | --- |
| 剥前后缀、单值替换、切已知定长字段 | 参数展开 + read | 不需要外部命令 |
| 按列分组求和、计数、算平均 | 手写循环累加易错 | awk |
| 正则提取、跨行或多字段关联 | 展开只支持 glob | sed/awk 或 Python |
| JSON 嵌套解析 | shell 无法可靠处理 | jq / Python |

判断标准：只处理单行、字段数固定、操作是剥与拼，内建够用；一旦要“遍历集合做聚合”或“按正则匹配”，内建就开始绕弯子，直接上 awk 反而清晰。

### 纯 shell 处理大文件：性能与两个典型陷阱

内建展开本身快，但把整文件读进 shell 循环会引入外部进程开销和变量作用域问题。第一个陷阱是**管道里的 `while read` 在子 shell 中执行**：管道两侧各起子进程，循环内给变量赋值，循环结束后变量在父 shell 里丢失。

```bash
# 错误写法：sum 在管道子 shell 里累加，出来后仍是 0
sum=0
echo "$lines" | while read -r n; do sum=$((sum+n)); done
echo "sum=$sum"

# 正确写法：用重定向把循环留在当前 shell
sum=0
while read -r n; do sum=$((sum+n)); done <<< "$lines"
echo "sum=$sum"
```

第二个陷阱是**每行都 fork 外部命令**：循环里反复调用 `grep`、`tr`、`basename`，进程创建开销会让处理速度比 awk 慢一个量级。大文件优先让 grep/awk 一次性流式处理，shell 循环只用于少量行。此外 `$(...)` 命令替换也会起子 shell，需要保留修改时注意作用域。

### 本章要点

- 剥前缀用 `${v#}`/`${v##}`，剥后缀用 `${v%}`/`${v%%}`，替换用 `${v/}`/`${v//}`，模式是 glob 不是正则
- 切分字段用 `IFS=: read -r`，`-r` 不能省，临时 IFS 不污染后续命令
- `printf '%Ns'` 做列对齐；`${v,,}`/`${v^^}` 是 bash 4+ 特性，先确认版本
- 分组聚合、正则提取、JSON 解析不要硬凑内建，直接换 awk/sed/jq/Python
- 管道 `while read` 在子 shell 中赋值会丢失，改用重定向；循环内避免逐行 fork 外部命令
