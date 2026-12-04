---
title: awk 速查
summary: 字段处理、条件过滤、分组聚合与格式化输出，配内置变量判读、日志统计组合，以及 mawk/gawk 差异与误用。
group: Linux 系统
order: 4
tags: [awk, 文本处理, Shell]
---

### 基础结构与变量

```bash
awk 'pattern { action }' file          # 条件命中才执行动作
awk -F: '{print $1}' /etc/passwd      # 指定冒号分隔，打印首列
awk 'BEGIN{...} pattern{...} END{...}' file
```

三段执行顺序：`BEGIN` 读文件前跑一次，用于初始化与打印表头；主段逐行执行；`END` 读完后跑一次，用于汇总输出。

| 变量 | 含义 |
| --- | --- |
| `$0` | 整行 |
| `$1..$n` | 第 n 个字段，下标从 1 开始 |
| `$NF` | 最后一个字段 |
| `NF` | 当前行字段数量 |
| `NR` | 全局已读行号 |
| `FNR` | 当前文件内行号 |
| `FS` / `OFS` | 输入 / 输出分隔符 |
| `FILENAME` | 当前文件名 |

### 基础命令

```bash
awk '$3 > 100' file                    # 第三列数值大于 100
awk '$1 == "root"' file                # 字符串相等
awk '/error/' file                     # 正则匹配含 error 的行
awk '!/error/' file                    # 不匹配
awk 'NR>=10 && NR<=20' file            # 行范围
awk '/start/,/end/' file               # 两个正则之间的区间
awk 'length($0) > 80' file             # 行长过滤
awk -F'\t' '{print $2}' file           # 制表符分隔
awk -F'[ ,]+' '{print $1}' file        # 多个分隔符任一命中
```

### 常用组合

```bash
# ① 状态码分布：取日志状态码列，排序计数取前几
awk '{print $9}' access.log | sort | uniq -c | sort -rn

# ② 每个 IP 请求数 Top 10
awk '{print $1}' access.log | sort | uniq -c | sort -rn | head -10

# ③ 按 key 分组求和并输出
awk '{sum[$1]+=$2} END{for (k in sum) print k, sum[k]}' file

# ④ 两个文件关联：先把第一个文件读进数组，再拼到第二文件行尾
awk 'NR==FNR{a[$1]=$2; next} {print $0, a[$1]}' map.txt data.txt

# ⑤ 去重输出并计数
awk '!seen[$0]++' file
awk '{c[$1]++} END{for(k in c) print c[k], k}' file

# ⑥ 按小时汇总请求量：先取时间括号段，再截小时计数
awk -F'[][]' '{print $2}' access.log | cut -d: -f2 | sort | uniq -c
```

`NR==FNR` 是处理第一个文件的经典写法：两个文件行号重合时把首文件内容存入数组，`next` 跳过主段，第二个文件再查表拼接。`!seen[$0]++` 第一次出现时值为 0 取反为真输出，之后为 1 取反为假不输出。

### 输出怎么读

- `NF` 小于预期说明该行分隔没对齐，字段列会错位；先核对 `FS` 与实际分隔符，再取列。
- `NR` 跨多个文件持续累加，`FNR` 每个文件从 1 重置；多文件分别统计用 `FNR`，不能用 `NR` 判断首文件边界。
- 修改任意 `$n` 会触发整行按 `OFS` 重建：没设 `OFS` 时输出用空格拼接，原分隔符丢失。
- 关联数组遍历顺序是哈希序、不固定；要稳定输出必须 `| sort`，不能指望遍历顺序。
- `print $1,$2` 逗号按 `OFS` 连接，`print $1 $2` 直接拼接无分隔，两者差别常见于列对不齐的反馈。

### 统计与格式化

```bash
awk '{sum += $3} END{print sum}' file                       # 求和
awk '{s+=$3; n++} END{print s/n}' file                       # 平均
awk 'NR==1{m=$1} $1>m{m=$1} END{print m}' file             # 最大值
awk '{s+=$2; print $0, s}' file                              # 累计值随行输出
awk '{printf "%-10s %5d\n", $1, $2}' file                   # 左对齐 10 字符、右对齐 5 位整数
awk 'BEGIN{printf "%s\t%s\n", "name", "size"} {printf "%s\t%d\n", $1, $3}' file
```

格式符：`%s` 字符串，`%d` 整数，`%f` 浮点（`%.2f` 两位小数），`%-10s` 左对齐宽 10，`%5d` 右对齐宽 5。浮点只在需要时用，纯整数统计用 `%d`。

分工上：`grep` 负责最快找行，`sed` 负责改行与删行，`awk` 负责按字段处理与计算。典型链路是 `grep "ERROR" app.log | awk '{print $4}' | sort | uniq -c | sort -rn | head`，先过滤再取列，最后排序计数，比在 awk 里手写循环更直观。

### 字符串与数字比较

```bash
awk '$1 < "10"' file        # 字典序字符串比较
awk '$1+0 < 10' file       # 强制转数值比较
awk '{print index($0, "error")}' file   # 位置，0 表示未找到
awk '{print substr($1, 1, 5)}' file     # 截取前 5 字符
awk '{gsub(/foo/, "bar"); print}' file  # 全局替换并改 $0
awk '{sub(/foo/, "bar"); print}' file  # 只替换第一个
```

awk 对“看起来像数字”的字段会自动按数值比较，但 `"010"` 这类带前导零的字符串边界行为危险，需要数值语义时显式 `+0` 转换。`gsub` 会就地改写 `$0`，之后整行重建，这是“替换后直接打印”的常用方式。

### 字符串与数组函数

| 函数 | 作用 |
| --- | --- |
| `length(s)` | 字符串长度 |
| `substr(s, m, n)` | 从第 m 位取 n 个字符 |
| `index(s, t)` | 子串位置，0 为未找到 |
| `toupper / tolower` | 大小写转换 |
| `split(s, arr, sep)` | 按分隔符拆进数组，返回段数 |
| `match(s, re, arr)` | 匹配位置与捕获组（gawk） |

```bash
awk '{n=split($0, arr, ":"); print n, arr[1]}' file   # 拆分并取首段
awk '{print toupper($1), tolower($2)}' file            # 大小写转换
awk '{delete seen[$1]}' file                            # 清空数组指定键
```

拆分后数组下标从 1 开始；`split` 返回的段数可用于判断字段是否完整。需要排序输出时，把数组写进 `for` 循环后接 `sort`，不要依赖下标顺序。

### 五个坑

1. **mawk 与 gawk 扩展不通用**：`gensub`、`asort`、`asorti` 等是 gawk 扩展，系统默认 mawk（如 Debian）不支持；跨环境脚本用可移植写法，或先确认 awk 实现。
2. **字符串与数值比较混用**：带前导零、空串的字段按字典序比较会得出错序；比较金额、端口、计数时一律 `+0` 转数值。
3. **改了 `$n` 没设 OFS**：整行被重建后原分隔符变空格，列之间挤在一起；需要保留制表符或冒号时先设 `OFS`。
4. **以为数组遍历有顺序**：哈希遍历不保证排序，输出乱序先管道 `sort`，不要在 awk 内部猜顺序。
5. **用 shell 循环逐行处理大文件**：shell while 慢且易丢空白；按字段计算与聚合优先用 awk，大文件性能通常快几十倍。
