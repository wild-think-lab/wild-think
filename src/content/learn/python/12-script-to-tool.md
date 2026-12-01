---
title: 第 12 章 · 把脚本变成能交付的工具
module: 进阶篇
summary: 把一次性脚本整理成别人也能复跑的工具：日志分析、批量改文件与返回码约定。
minutes: 35
---

## 一、先弄懂它是什么

想象便条和工具箱的区别：便条只有自己看得懂，写完就扔；工具箱贴了标签、带说明书，别人拿到也能按步骤用。**一次性脚本**就是便条，**工具化**就是把它整理成别人能复跑、出错能查的样子。

一句话定义：工具化是把"自己临时跑一下"的脚本整理成"参数可配、日志可查、返回码有含义"的形态。它不要求一上来就打包发布，先做到目录清晰、不写死路径就算起步。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 日志分析 | 从文本日志里按行统计关键字段，如状态码次数、来源地址分布 |
| 批量处理 | 用循环对一组文件做同样操作，如统一改名、批量替换内容 |
| 命令行参数 | 运行脚本时在后面传入的输入，由 argparse 解析成可读取的选项 |
| 返回码 | 程序结束时回给系统的整数，0 表示成功，非 0 表示各类失败 |
| 日志分级 | 按重要程度区分 INFO、WARNING、ERROR，方便事后筛出问题行 |
| dry-run | 演练模式：只打印将要做的改动，不真正执行，用于核对清单 |
| 配置 | 脚本里可调整的取值，优先级通常是默认值、配置文件、环境变量、命令行参数 |

首次出现的说法先就地讲清：**返回码**会被定时任务和调度器读取，失败却返回 0 就会被当成成功；**dry-run** 是批量改动前必走的一道保险。

## 二、动手：写日志统计脚本，再做一个批量改名工具

**Step 1｜准备练习目录与样本日志**

先建目录、造一份小样本日志，后面的脚本都在这个目录里跑，路径问题先排除掉。

```bash
mkdir -p ~/lab/tool/logs && cd ~/lab/tool
cat > logs/sample.log <<'EOF'
127.0.0.1 GET /home 200
127.0.0.1 GET /login 404
127.0.0.1 POST /submit 500
EOF
# 预期：logs/sample.log 有三行访问记录
```

若文件没生成，先 `pwd` 确认当前目录，再检查 `logs` 目录是否建好。

**Step 2｜写日志统计脚本**

按行切分日志，统计每个状态码出现几次；参数从命令行传入，缺参数时给出用法提示并返回参数错误码。

```python
# count_status.py
import sys
from pathlib import Path


def main(argv):
    if len(argv) < 2:
        print("usage: count_status.py LOGFILE", file=sys.stderr)
        return 2
    counts = {}
    for line in Path(argv[1]).read_text(encoding="utf-8").splitlines():
        parts = line.split()
        if len(parts) >= 3:
            code = parts[-1]
            counts[code] = counts.get(code, 0) + 1
    for code, n in sorted(counts.items()):
        print(code, n)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
```

```bash
python3 count_status.py logs/sample.log
# 预期：200 1 / 404 1 / 500 1，各占一行
```

若返回 2 并打印 usage，说明没传日志路径；若抛 `FileNotFoundError`，先核对传入的文件路径相对当前目录是否正确。

**Step 3｜加 argparse 与 dry-run，做批量改名**

批量改动先支持演练模式：打印将要改名的清单，核对无误再去掉开关真正执行。

```python
# rename.py
import argparse
import sys
from pathlib import Path


def main(argv=None):
    p = argparse.ArgumentParser(description="批量给文件加前缀")
    p.add_argument("dir")
    p.add_argument("--prefix", default="bak_")
    p.add_argument("--dry-run", action="store_true")
    a = p.parse_args(argv)
    for f in Path(a.dir).iterdir():
        if f.is_file():
            target = f.with_name(a.prefix + f.name)
            if a.dry_run:
                print("would rename", f.name, "->", target.name)
            else:
                f.rename(target)
    return 0


if __name__ == "__main__":
    sys.exit(main())
```

```bash
python3 rename.py logs --dry-run
# 预期：只打印将要改名的文件，原文件不动
```

若 dry-run 清单和预期不符，先核对目录里实际有哪些文件；正式执行前务必先跑一遍演练。

**Step 4｜看清返回码的含义**

不同失败用不同返回码区分：0 成功，2 参数错误，大于 2 留给业务错误，调度器才能据此判断成败。

```bash
python3 count_status.py
echo $?
# 预期：缺参数时退出码为 2；正常运行退出码为 0
```

若程序报错后退出码仍是 0，说明异常没接住或 `sys.exit` 写死了 0，调度器会把失败当成成功。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 脚本在我电脑能跑、换机器找不到文件 | 路径写死成自己机器的绝对路径 | 脚本里搜硬编码绝对路径，改用命令行参数或 Path |
| 跑完没有任何痕迹可查 | 全用 print，出错后没有日志留存 | 关键步骤走 logging，分级输出到 stderr |
| 批量操作直接把文件改坏 | 没先 dry-run 就执行改名或覆盖 | 先带 --dry-run 跑一遍确认清单，再正式执行 |
| 退出码永远是 0 | 出错也没返回非 0，调度器以为成功 | 按 0 成功、2 参数错、大于 2 业务错设置返回码 |
| 新环境 import 失败 | 依赖没写进清单，只在本机装过 | 在虚拟环境里 pip freeze 导出 requirements.txt |
| 必须先手工建目录或先跑另一个脚本 | 存在隐式前置步骤，说明文档没写 | 把前置步骤写进 README，或在脚本里自动建目录 |

## 四、五个坑

1. **路径硬编码**：把日志目录写成自己机器的绝对路径，换台机器目录不存在，脚本第一步就崩。输入路径一律由命令行参数传入，内部用 Path 拼接。
2. **全靠 print 当日志**：print 不分级，关窗口就没痕迹；后台跑的时候分不清哪句是正常输出、哪句是报错。关键信息用 logging，日志走 stderr，给管道的数据输出走 stdout。
3. **批量操作不先演练**：改名、删文件、覆盖这类操作直接正式执行，清单看错就无法撤回。先支持 `--dry-run`，打印将要做的改动，核对无误再去掉开关执行。
4. **失败也返回 0**：程序抛异常没接住，或 `sys.exit(0)` 写死，定时任务看到 0 就当成成功，实际早已出错。参数错返回 2，业务错返回大于 2 的码。
5. **脚本依赖私有环境变量**：靠自己 shell 里 export 的变量取值，换终端就丢。配置按"默认值 < 配置文件 < 环境变量 < 命令行参数"的优先级读取，敏感值不写进代码。

## 五、检查清单

```text
[ ] 能把日志文件路径作为命令行参数传入，缺参数时给出用法提示
[ ] 能写出按行切分、统计状态码次数的脚本并核对结果
[ ] 批量改名支持 --dry-run，先打印清单再正式执行
[ ] 知道返回码 0 成功、2 参数错、大于 2 业务错的约定
[ ] 关键步骤用 logging 分级输出，日志走 stderr
[ ] 脚本里没有硬编码的本机绝对路径
[ ] 依赖能导出到 requirements.txt，新环境可按清单安装
[ ] 有自己的练习目录（如 ~/lab/tool），敢批量改名后再改回来
```
