# 手把手改写进度

> 站点上的可视化版本：<https://wild-think-lab.github.io/wild-think/learn/progress/>
> 那个页面在每次构建时自动扫描全部章节，**不需要人工更新**；本文件只记录批次与提交，便于回溯。

## 当前统计

- 已完成：**310 / 310 章（100%）**，其中 Linux 由 31 章扩到 38 章（新增 7 个服务专题）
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

## 统一骨架（每章都必须具备）

```text
前置条件（第一次动手看 /learn/setup，装法四条路线：dnf / yum / apt / 二进制，附四发行版差异与 EOL 坑）
一、先弄懂：它是什么、为什么这么设计
二、动手 A：### 第 1 步 … 每步给 # 预期
三、动手 B：故障/变体/反例
四、动手 C：规模化或工程化
五、判据表（现象 → 最可能原因 → 先看什么）
六、五个坑（现象 + 怎么避免）
七、本章要点与练习
```

## 批次记录

| 批次 | 提交 | 内容 | 统计 |
| --- | --- | --- | --- |
| 32 | `668e4b0` | 大数据 8 章全量改写（批流湖仓 / HDFS 与 MR / Spark 倾斜 / Kafka→OLAP / Flink 状态 / 数仓建模 / OLAP 选型 / 质量与调度） | 177/285 |
| 33 | `3e81452` | 云原生 01–04（为什么上云原生 / 镜像工程化 / 上生产配置 / 流量入口） | 181/285 |
| 34 | `33710f4` | 云原生 05–08（GitOps 与渐进发布 / 观测与容量 / 配置与密钥 / 弹性扩容） | 185/285 |
| 35 | — | 云原生 09–12（多环境 GitOps / 集群排障 / 服务网格 / Serverless 与降级） | 189/285 |
| 36 | `fbc24a8` | k8s-ops 01–06（集群安装三条路线 / kubeconfig 与 RBAC / 工作负载 / 服务暴露 / 存储 / 调度） | 195/285 |
| 37 | `5335128` | k8s-ops 07–12（滚动与金丝雀 / 资源与 HPA / 网络策略 / 证书与准入 / 备份恢复 / 升级与节点维护） | 201/285 |
| 38 | `a80148d` | k8s-ops 收尾与判据统一 | 201/285 |
| 39 | `8cf5987` | 可观测性 01–06（三支柱 / 指标建模 / PromQL / 日志 / 链路 / 告警设计） | 207/285 |
| 40 | `8513b66` | 可观测性 07–12（SLO 与错误预算 / 仪表盘 / 采样与成本 / 采集器 / 值班 / 复盘） | 213/285 |
| 41 | `0b818b4` | 故障排查 01–12（五步法 / 四类资源 / 依赖超时 / 雪崩 / 数据不一致 / 变更回滚等） | 225/285 |
| 42 | `1d9ed64` | 安全基线 01–06（威胁建模 / 身份与最小权限 / 网络分段 / 密钥管理 / 日志审计 / 容器安全） | 237/285 |
| 43 | `f53cba3` | 安全基线 07–12（主机基线 / 漏洞补丁 / Web 与 API 四类洞 / 数据分级脱敏 / 备份恢复 / 供应链） | 249/285 |
| 44 | `aeee6f5` | 进阶网络 01–06（二层 VLAN 与 bridge / 路由与策略路由 / NAT 与防火墙三分支 / tcpdump 证据 / 十种不通分层排障 / 小型网络规划） | 255/285 |
| 45 | `c137ff0` | 进阶网络 07–12（接入层 POE 与端口隔离 / VRRP 主备与脑裂 / IPv6 双栈 SLAAC / 接口指标分级告警 / BGP 选路 / 模板化变更灰度回滚） | 261/285 |
| 46 | `91b2529` | 渗透测试 01–08（授权与范围 / 被动资产测绘 / 四类漏洞本地靶场 / 加固检测应急 / 云与容器三面 / 身份越权 / 日志检测三规则 / 演练报告） | 269/285 |
| 47 | `c4d17ac` | 项目管理 01–08（时间审计 / 访谈与判定 / 优先级与容量 / PRD 与可测性 lint / 漏斗与 AB 显著性 / 权限矩阵 / 评审与变更 / 转岗作品集） | 273/285 |
| 48 | `03f88dd` | 架构师 01–08（ADR 与三问筛 / 五层边界与依赖扫描 / 选型打分与敏感性 / 可用性预算与超时熔断实测 / outbox 最终一致 / 压测分位与优化顺序 / 评审四问与技术债回本 / 能力地图与作品计划） | 273/285（architect 8/8） |
| 49 | — | 技术负责人 01–08（时间三块占比审计 / 授权四件套与三段式反馈 / PERT 估时与按人串行排期 / 绩效锚点与六步面谈 / 结构化面试加权与一致性 / 不会-不愿-没条件三分 / 一页纸汇报与三选项要资源 / 四类证据与 90 天计划） | 281/285（tech-lead 8/8） |
| 50 | `0a458c3` | 基础网络 01–03 重写（netns+veth 造虚拟主机 / 封装与 98 字节换算 / 等长与 VLSM / ss 每列与握手挥手 / refused-timeout-TIME_WAIT）+ kubernetes 06 步骤标题统一 | 285/285 |
| 51 | `e91b61e` | Linux 新增 32–35（DNS：BIND 正反向区 + dnsmasq 对照 / HAProxy 七层反代 + Keepalived VIP / systemd 自写 unit + timer / firewalld、ufw、nftables 三套等价防火墙） | 289/289 |
| 54 | `ebdd090` | Linux 新增 42–44（journald 配额与 logrotate 演练、lsof +L1 定位已删除占用；Ansible 免 agent 批量运维、幂等与灰度；CPU/内存/IO/网络四件套定位与 OOM 复现） | 298/298 |
| 56 | `3d3ff5d` | Linux 新增 47–52 服务章（DHCP 保留与中继 / Apache 虚拟主机与 Basic 认证 / LNMP 与 PHP-FPM 调优 / KVM 虚机与桥接快照 / Podman rootless 与 LXC / RAID+LVM+iSCSI） | 306/306 |
| 57 | `6c94fd8` | Linux 新增 53–56（PXE+Kickstart 无人值守 / Postfix+Dovecot 邮件与 TLS 配额 / WireGuard 隧道与分流 / Squid 正向代理、认证与审计） | **310/310** |
| 55 | `ebdd090` | Linux 新增 45–46（内网 rpm/apt 离线仓库、EOL vault 修复、versionlock/apt-mark 锁版本；sysctl、ulimit、LimitNOFILE 三角关系与 Too many open files 复现） | **300/300** |
| 53 | `ae757c0` | Linux 新增 39–41（Samba 共享：三层权限 + SELinux 标签 + cifs 挂载与 fstab / NFS：exports 与 root_squash 实测、soft 挂载防 hang、autofs / rsync：尾斜杠与 --delete 演练、link-dest 快照、rsyncd 873、inotify + systemd 实时同步） | 295/295 |
| 52 | `ce1afb7` | Linux 新增 36–38（vsftpd chroot 与被动端口 + 只开 SFTP / 自建 CA 与 SAN 证书挂 HTTPS / SELinux 端口类型与目录标签 + AppArmor 对照） | 292/292 |

## 课程覆盖

| 课程 | 进度 |
| --- | --- |
| linux 56 / mysql 12 / shell 12 / python 14 / docker 16 / golang 8 / c 8 / cpp 8 | 全完成 |
| frontend 8 / javascript 8 / vue3 8 / middleware 8 / bigdata 8 | 全完成 |
| cloud-native 12 / k8s-ops 12 / kubernetes 20 | 全完成 |
| observability 12 / troubleshooting 12 / security-basics 12 / network-advanced 12 | 全完成 |
| network 12 / pentest 8 / pm 8 / architect 8 / tech-lead 8 | 全完成 |

自检：`node scripts/check-chapters.mjs` —— 8 个检查项（前置条件 / 第N步 / 预期 / 判据表 / 五个坑 / 发行版差异 / 练习 / 无 Docker 默认）全部命中 310/310。

## 收尾项（可选，不影响验收）

1. `/learn/setup` 环境准备总纲：如新增发行版（AlmaLinux 10、Ubuntu 26.04），同步补一行对照。
2. 新章统一自检脚本：`scripts/check-chapters.mjs`（校验每章是否含前置条件、`### 第 1 步`、判据表、五个坑）。
3. 代码块可执行性抽查：每批随机抽 3 章把脚本原样跑一遍（本批 tech-lead 8 章、network 3 章已全量跑通）。
