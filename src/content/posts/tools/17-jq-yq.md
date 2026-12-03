---
title: mlr 与 csvkit：命令行处理 CSV 的正确工具
description: JSON 归 jq，CSV 归 Miller 与 csvkit：分清 mlr 的流式动词与 csvkit 的数据库式工具，处理 UTF-8 BOM、CRLF 与大文件，明确两类工具与 jq 的边界。
date: 2025-01-21
tags: [工具,命令行,日志]
---

### 起因：一份几万行的 CSV，用 Excel 打开就卡死

运维和排障经常碰到 CSV：导出的访问日志、监控报表、业务台账，行数从几千到几十万不等。Excel 在大文件上容易卡顿甚至打不开，图省事用 `awk` 逐行切列又要自己处理引号、逗号和转义。CSV 有专门的命令行工具链：Miller（mlr）偏流式数据处理，csvkit 偏数据库式查询。先把工具选对，再谈表达式怎么写。

### 分工：Miller 流式、csvkit 数据库式

两类工具的设计取向不同，用法也不同。Miller 是流式处理器，一条命令接管道边走边输出，适合大文件和流水线串联；csvkit 把 CSV 当成数据库表，提供 `csvsql` 这类用 SQL 查询的工具，分析小中型表时写起来直观。

| 工具（取向） | 代表命令 | 适合场景 |
| --- | --- | --- |
| Miller（流式、管道串联） | head/cut/filter/sort/stats1/join | 大文件清洗、日志式统计 |
| csvkit（数据库式、SQL 查询） | csvcut/csvgrep/csvsql/csvstat | 表格探查、分组聚合、导出转换 |
| jq（JSON 专用，边界对照） | `.[]`、`select`、`group_by` 等过滤器 | 接口返回、K8s JSON 等嵌套结构处理 |

JSON 数据继续用 jq：结构嵌套、字段遍历、对象变换是 jq 的主场；CSV 是扁平表格，才轮到 mlr 与 csvkit。不要用 jq 硬接 CSV，也不要在嵌套 JSON 上套表格工具。

### Miller 常用动词

Miller v6 的动词按处理阶段划分，常见用法：

```bash
# 查看前几行、选取列
mlr --csv head -n 5 access.csv
mlr --csv cut -f ip,status,bytes access.csv

# 过滤状态码为 500 的行
mlr --csv filter '$status == "500"' access.csv

# 按字节数排序
mlr --csv sort -nr bytes access.csv

# 单字段统计：求和、计数、均值等
mlr --csv stats1 -a sum -f bytes access.csv

# 两表按键 join
mlr --csv join -j id -f users.csv -b orders.csv
```

`--csv` 指定输入格式；Miller 也支持 TSV、JSON 等格式，用对应参数切换。表达式里字段名直接写，字符串加引号。具体动词与参数以 `mlr --help` 和所装版本手册为准，v5 与 v6 的语法有过调整。

### csvkit 常用工具

csvkit 一套命令行小工具，每个做一件事：

```bash
# 查看表结构与每列统计信息
csvstat access.csv

# 选取列
csvcut -c ip,status access.csv

# 按列值过滤
csvgrep -c status -m 500 access.csv

# 用 SQL 查询（表名固定为 data）
csvsql --query "SELECT ip, COUNT(*) c FROM data GROUP BY ip ORDER BY c DESC LIMIT 10" access.csv
```

`csvstat` 会给出行数、各列类型、空值率、最大最小值等，适合拿到一份陌生 CSV 先摸底。`csvsql` 内部把表导入临时库再跑查询，文件很大时内存占用要留意。

取列前先确认表头：`csvcut -n` 列出列号与列名，避免按位置取列时因为表头多一列、少一列而错位。列名带空格或特殊字符时，按列名引用的写法以对应命令手册为准。如果只是偶尔看一眼数据，`csvlook` 把表对齐成等宽文本输出到终端，比直接滚原始 CSV 容易读；它只做展示，不做聚合。

### 分隔符、编码与换行

CSV 的坑常在格式细节上，而不是命令本身：

- **分隔符**：默认逗号，TSV 或分号分隔的文件要在工具里指定对应分隔参数，具体写法以 `--help` 为准。
- **UTF-8 BOM**：从 Windows 或部分导出工具下来的文件可能带 BOM，首列名会混入 BOM 字符导致按列名取不到字段。先用 `head -c 3` 看开头字节确认，再决定是否去 BOM。
- **CRLF 换行**：Windows 生成的文件行尾是 `\r\n`，部分工具会把 `\r` 带进最后一列值，比对字段时要注意去掉。
- **引号与转义**：字段内含逗号、换行时用双引号包裹，工具会按 CSV 规范解析；手工用 `cut`/`awk` 按逗号切很容易切坏这种行。

### 大文件流式处理与边界

几十万行的文件，优先用 Miller 这类流式工具：一行一行读，不在内存里摊开全表。csvkit 的 `csvstat`、`csvsql` 往往要把数据读进内存，超大文件会变慢或吃满内存；需要聚合时可以先用 Miller 过滤、裁剪出小结果，再交给 csvkit 做 SQL 分析。

和 jq 的边界记清楚：JSON 用 jq 取嵌套字段、变换对象；CSV 用 mlr/csvkit 做表格统计与连接。日志如果是半结构化文本（非 JSON、非 CSV），还是回到 grep/sed/awk 那条线，不要硬套表格工具。

处理前先看一眼文件编码与表头行数：有些导出文件前几行是说明文字而不是表头，直接喂给工具会把说明行当成列名，后续按列取值全部错位。

### 本章要点

- Excel 卡大文件时，命令行 CSV 工具是替代路径；Miller 流式处理，csvkit 数据库式查询
- Miller 常用 head、cut、filter、sort、stats1、join，`--csv` 指定格式，v5/v6 语法有差异，以手册为准
- csvkit 用 csvstat 摸底、csvcut 选列、csvgrep 过滤、csvsql 跑 SQL，大文件注意内存
- BOM、CRLF、分隔符、引号转义是 CSV 高频坑，先查开头字节和行尾再下结论
- 大文件走流式工具，必要时先裁剪再交给 csvkit 聚合
- JSON 归 jq，扁平表格归 mlr/csvkit，半结构化日志归 grep/sed/awk，别跨工具硬套
