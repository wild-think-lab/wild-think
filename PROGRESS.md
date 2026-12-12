# 手把手改写进度

> 站点上的可视化版本：<https://wild-think-lab.github.io/wild-think/learn/progress/>
> 那个页面在每次构建时自动扫描全部章节，**不需要人工更新**；本文件只记录批次与提交，便于回溯。

## 当前统计

- 已完成：**185 / 285 章（64.9%）**
- 统计口径：章内出现 `### 第 1 步` 或 `## N、动手 A` 即计入
- 复算命令（PowerShell，仓库根目录）：

```powershell
$root="src\content\learn"
$all=Get-ChildItem $root -Recurse -Filter *.md
$done=@($all | Where-Object {
  $c=Get-Content $_.FullName -Raw
  ($c -match '### 第 1 步') -or ($c -match '(?m)^## \d+、动手 A')
})
"done=$($done.Count)/$($all.Count)"
```

## 批次记录

| 批次 | 提交 | 内容 | 统计 |
| --- | --- | --- | --- |
| 32 | `668e4b0` | 大数据 8 章全量改写（批流湖仓 / HDFS 与 MR / Spark 倾斜 / Kafka→OLAP / Flink 状态 / 数仓建模 / OLAP 选型 / 质量与调度） | 177/285 |
| 33 | `3e81452` | 云原生 01–04（为什么上云原生 / 镜像工程化 / 上生产配置 / 流量入口） | 181/285 |
| 34 | `33710f4` | 云原生 05–08（GitOps 与渐进发布 / 观测与容量 / 配置与密钥 / 弹性扩容） | 185/285 |

早期批次（Linux 31 章、MySQL 12 章、Shell 12 章、Python 14 章、Docker 16 章、Go 8 章、C 8 章、C++ 8 章、前端 8 章、JavaScript 8 章、Vue3 8 章、中间件 8 章）已在更早提交中完成，统计口径与上表一致。

## 课程覆盖

| 课程 | 进度 |
| --- | --- |
| linux / mysql / shell / python / docker / golang / c / cpp | 全完成 |
| frontend / javascript / vue3 / middleware | 全完成 |
| bigdata | 8/8 ✅ |
| cloud-native | 8/12（09–12 待写） |
| kubernetes | 19/20（差 06，实为已达标、口径低估） |
| network | 9/12（01–03 偏薄待重写） |
| k8s-ops / observability / troubleshooting / security-basics / network-advanced | 0/12 |
| pentest / pm / architect / tech-lead | 0/8 |

## 下一批计划

1. 云原生 09–12（多环境 GitOps、集群排障、服务网格、Serverless）
2. k8s-ops 12 章
3. observability → troubleshooting → security-basics → network-advanced
4. 收尾：network 01–03、kubernetes 06 复核、pentest / pm / architect / tech-lead
