---
title: 第 19 章 · 监控与日志平台自建：Prometheus 链路与 logrotate
module: 熟练篇
summary: 搭监控采集、存储与展示最小链路，写告警规则，用 logrotate 轮转日志。
minutes: 50
---

## 一、先弄懂它是什么

自建监控的最小链路是：被监控端跑采集器暴露指标，Prometheus 定时抓取存储，规则引擎判定阈值，Alertmanager 分组去重后通知到人；本机日志则由 logrotate 按大小或时间轮转，避免写满磁盘。本章讲二进制部署 Prometheus、node_exporter、Alertmanager 的目录与 systemd 单元，配置校验、抓取目标、告警到 webhook，以及 logrotate 四段配置与 copytruncate 取舍。备份与快照不在本章展开。

### 二进制部署与目录结构

二进制包解压后按职责放目录：主程序放 `/usr/local/bin`，配置放 `/etc/prometheus`，数据与告警规则放 `/var/lib/prometheus` 与规则目录。node_exporter 采集主机指标，Alertmanager 负责告警聚合与通知。各组件以独立用户运行，数据目录权限收窄。

### systemd 单元托管

三个组件各写一个 systemd 单元：`ExecStart` 指向二进制与配置路径，`WorkingDirectory` 指向数据目录，`Restart=on-failure`。`daemon-reload` 后 enable 并启动，用 `systemctl status` 确认常驻。单元里限定用户与资源，不直接用 root 跑采集器；Prometheus 数据目录要单独挂盘，避免和系统分区争抢空间。

### promtool 校验与抓取目标

改配置后先用 `promtool check config` 校验语法与规则，再 reload。`scrape_configs` 里静态目标写 `targets` 地址与端口，`metrics_path` 指定指标路径；抓取间隔与超时配在 job 上。配置错在 reload 前就被校验拦下，不会带病上线。

### 服务发现最小配置

目标多时不靠静态写死，用文件服务发现或云发现：把目标清单写成文件，Prometheus 定期读取；主机标签（instance、role、环境）在发现阶段打标，供规则与面板分组。最小链路可以先静态目标，规模上来再切服务发现；切换时保留同一套标签名，避免面板与规则跟着改。

### 告警规则与 Alertmanager

规则文件用 `groups` 写 `alert` 与 `expr`（PromQL），配 `for` 持续时长避免抖动误报，`labels` 定级、`annotations` 写摘要与链接。Alertmanager 按标签分组、抑制重复、静默维护窗口，再发到 webhook 或邮件。规则先在 Prometheus 里 `expr` 验证阈值，再挂持续时长；同一故障的多条告警要能被分组压成一条，避免告警风暴。

### logrotate 四段与 copytruncate

logrotate 配置四段：`daily/weekly`（周期）、`rotate N`（保留份数）、`compress`（压缩旧日志）、`create` 重建新文件；`size` 按大小轮转。`copytruncate` 先复制再截断原文件，适合不能重启、不能重新打开日志文件的程序；代价是复制瞬间有数据窗口，默认走 create 重建。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| node_exporter | 暴露主机 CPU、内存、磁盘等指标的采集器 |
| scrape_configs | Prometheus 抓取任务，定义目标、路径与间隔 |
| promtool | 校验配置与告警规则语法的命令行工具 |
| 告警规则 | 用 PromQL 判定阈值、配持续时长与定级的规则 |
| Alertmanager | 分组、去重、抑制并分发告警的组件 |
| logrotate | 按周期或大小轮转、压缩、归档日志的工具 |
| copytruncate | 复制后截断原文件，免重启程序的轮转方式 |

合格自建监控与漏配链路的差别在组件常驻、配置先校验、阈值先验证、告警能到人、日志不写满：

- 合格：三组件 systemd 常驻，promtool 过校验，规则 PromQL 先验，Alertmanager 通知到 webhook，logrotate 按策略轮转。
- 不合格：配置 reload 后才报错，告警无持续时长抖动，通知链路断在 Alertmanager，日志文件无限增长。

**底线：组件独立用户 systemd 托管；改配置先 promtool 校验；目标静态到发现逐步演进；规则配 for 与定级；告警分组后到人；logrotate 默认 create，不能重启才用 copytruncate。**

## 二、动手：从装采集器到日志轮转跑通

1. 解压并规划目录：

程序、配置、数据分目录放置，采集器用独立用户。

```bash
mkdir -p /etc/prometheus /var/lib/prometheus
tar -xzf prometheus-*.tar.gz -C /usr/local/bin --strip-components=1
# 预期：二进制在 /usr/local/bin/prometheus，配置与数据目录就位
```

2. 写 Prometheus 抓取任务，加静态 node_exporter 目标：

```yaml
scrape_configs:
  - job_name: 'node'
    metrics_path: /metrics
    scrape_interval: 15s
    static_configs:
      - targets: ['127.0.0.1:9100']
```

3. 校验配置与规则再 reload：

```bash
promtool check config /etc/prometheus/prometheus.yml
# 预期：SUCCESS, 0 rule file errors；有错先改再 reload
systemctl reload prometheus
```

4. 写一条主机内存告警规则：

`for` 持续时长压制抖动，标签定级，注解给摘要。

```yaml
groups:
  - name: host
    rules:
      - alert: HighMem
        expr: (1 - node_memory_MemAvailable / node_memory_MemTotal) > 0.9
        for: 5m
        labels: { severity: warning }
        annotations:
          summary: '内存占用过高 {{ $labels.instance }}'
```

5. 配置 logrotate 轮转应用日志：

```
/var/log/app/*.log {
  weekly
  rotate 8
  compress
  create 0640 app app
  size 100M
}
```

程序不能重开日志文件时改用 `copytruncate`，并接受复制瞬间的窗口；跑 `logrotate -d` 预演轮转判断，再正式执行。

6. 配文件服务发现与告警 webhook：

目标清单写成 JSON 文件，Prometheus 定期读取；Alertmanager 把分组后的告警 POST 到 webhook 接收器。

```yaml
scrape_configs:
  - job_name: 'file-discovery'
    file_sd_configs:
      - files: ['/etc/prometheus/targets/*.json']
        refresh_interval: 1m
```

```yaml
receivers:
  - name: 'webhook'
    webhook_configs:
      - url: 'http://127.0.0.1:8080/alerts'
```

webhook 侧负责把告警转成 IM 消息或工单；规则先在 Prometheus 验证 PromQL 阈值，再挂 Alertmanager 分组与静默。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Prometheus 启动失败 | 配置语法或规则文件有误 | 先跑 promtool check config，按报错定位行号 |
| node job 无指标 | 采集器未起或目标端口不通 | systemctl status node_exporter，curl 目标 /metrics |
| 告警频繁抖动 | 规则没配 for 持续时长 | 给 expr 加 for，观察指标持续越界再触发 |
| 告警发不到人 | Alertmanager 路由或 webhook 地址错 | 查 Alertmanager 日志与路由配置，手动触发测试告警 |
| 磁盘被日志写满 | 未配 logrotate 或轮转未生效 | 核对 logrotate 周期/rotate 与 cron，预演 dry-run |
| 轮转后程序写旧文件 | 程序未重开日志，create 方式不匹配 | 不能重启的程序改用 copytruncate |
| 目标标签混乱 | 发现阶段没打角色/环境标签 | 在服务发现里补 relabel 与通用标签 |

## 四、五个坑

1. **改完配置直接 reload，没先校验**
   现象：配置带病上线，Prometheus 起不来或规则不加载。
   原因：跳过 promtool，语法问题留到运行时暴露。
   怎么避免：每次改 yml 先 promtool check config，过了再 reload。

2. **告警规则不设持续时长**
   现象：指标瞬时越界就告警，反复打扰。
   原因：缺 for，抖动直接触发。
   怎么避免：按业务加 for 持续窗口，先验 PromQL 阈值再上线。

3. **Alertmanager 只装不通知**
   现象：规则触发了但没人收到。
   原因：路由、webhook 地址或分组配置缺失。
   怎么避免：配路由到 webhook/邮件，手动发测试告警验证到人。

4. **日志只追加不轮转**
   现象：日志文件无限增大写满磁盘。
   原因：未配 logrotate 或轮转任务没跑。
   怎么避免：按周期/大小配 rotate 与 compress，dry-run 预演后挂 cron。

5. **能重启的程序也用 copytruncate**
   现象：轮转瞬间丢少量日志，或复制窗口造成磁盘波动。
   原因：不区分程序是否能重开日志文件。
   怎么避免：默认 create 重建，确认不能重启再用 copytruncate。

## 五、检查清单

```text
[ ] 会规划二进制部署目录，组件用独立用户运行
[ ] 会为 Prometheus、node_exporter、Alertmanager 写 systemd 单元并常驻
[ ] 改配置前用 promtool check config 校验
[ ] 能写静态抓取目标，理解 metrics_path、间隔与超时
[ ] 理解文件/服务发现逐步替代静态目标的演进路径
[ ] 会写带 for、labels、annotations 的告警规则并先验 PromQL
[ ] 理解 Alertmanager 分组、抑制与静默，能配 webhook 通知到人
[ ] 会写 logrotate 周期、rotate、compress、create 四段配置
[ ] 说得出 create 与 copytruncate 的适用边界和代价
[ ] 在练习目录保留抓取配置、告警规则与 logrotate 片段
```
