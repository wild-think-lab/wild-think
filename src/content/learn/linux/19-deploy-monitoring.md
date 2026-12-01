---
title: 第 19 章 · 监控与日志平台自建：Prometheus 链路与 logrotate
module: 熟练篇
summary: 搭监控采集、存储与展示最小链路，写告警规则，用 logrotate 轮转日志。
minutes: 50
---

## 一、先弄懂它是什么

把监控想成小区值班室：每栋楼门口挂一块报事牌（exporter），保安定时走过去抄上面的数字（拉取），值周板上画出曲线（Grafana），出现异常就按预案拉警报（Alertmanager）。日志轮转则是定期清理信箱：信件不能一直堆在楼道里，要按天归档、压缩、清掉旧的，信箱才不会塞满。

一句话定义：Prometheus 定时拉取各 exporter 的时序指标，按规则判断异常并交给 Alertmanager 告警，Grafana 负责把指标画成面板；logrotate 按策略轮转、压缩、清理日志文件。边界：本章只搭最小可用链路与单机日志轮转，不做长期容量规划平台，也不展开全文检索日志栈。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| exporter | 跑在被监控机器上的采集器，把 CPU、内存、磁盘等指标暴露成 `/metrics` 接口 |
| scrape 拉取 | 服务端定时主动访问 exporter 取指标；目标挂了抓不到，本身就是存活检测 |
| 标签基数 | 一个标签取值的种类数；取值越多序列越多，内存与磁盘线性上涨 |
| 黄金信号 | 衡量服务健康的四个角度：延迟、流量、错误、饱和度 |
| logrotate | 系统自带的日志轮转工具，按配置把旧日志改名、压缩、删除并通知进程 |

## 二、动手：从装采集器到日志轮转跑通

**Step 1｜装 node_exporter，交给 systemd 托管并自查指标接口**

为什么：采集器必须常驻、挂了能自动拉起；先确认 `/metrics` 能取到指标，再接服务端，避免链路通了却没有数据。

```bash
sudo useradd -rs /bin/false node_exporter
sudo tar -xzf node_exporter-*.tar.gz -C /opt
sudo cp /opt/node_exporter-*/node_exporter /usr/local/bin/
sudo systemctl daemon-reload
sudo systemctl enable --now node_exporter
curl -s 127.0.0.1:9100/metrics | head
# 预期：输出 node_cpu_seconds_total 等指标行；取不到先看服务状态与 9100 端口
```

```ini
# /etc/systemd/system/node_exporter.service
[Service]
User=node_exporter
ExecStart=/usr/local/bin/node_exporter --collector.systemd
Restart=on-failure
[Install]
WantedBy=multi-user.target
```

偏差排查：`curl` 无返回，先 `systemctl status node_exporter` 与 `journalctl -u node_exporter` 看进程是否起来；端口不通再查防火墙。

**Step 2｜配 Prometheus 抓取目标，校验配置并读 UP/DOWN**

为什么：`scrape_configs` 声明抓哪些 job、哪些 target；配置写完先用 `promtool` 校验，再启动服务。Targets 页面里 `up == 1` 是 UP，`up == 0` 是 DOWN。

```yaml
global:
  scrape_interval: 15s
rule_files:
  - /etc/prometheus/rules/*.yml
alerting:
  alertmanagers:
    - static_configs:
        - targets: ['127.0.0.1:9093']
scrape_configs:
  - job_name: 'node'
    static_configs:
      - targets: ['192.0.2.11:9100', '192.0.2.12:9100']
```

```bash
promtool check config /etc/prometheus/prometheus.yml
# 预期：输出 SUCCESS，规则文件与 target 解析无误；报错按行号修
sudo systemctl enable --now prometheus
```

偏差排查：target 显示 DOWN，依次查 exporter 是否在跑、9100 是否可达、防火墙是否放行；`up` 指标本身就是判断存活的第一条查询。

**Step 3｜接 Grafana，面板覆盖四个黄金信号**

为什么：指标存进 Prometheus 后需要可视化；最小面板集围绕黄金信号，不要一上来堆几十个无意义的图。

```bash
sudo dnf install -y grafana
sudo systemctl enable --now grafana-server
# 预期：默认监听 3000，首次登录后立刻改默认管理员密码
```

在 Grafana 里添加 Prometheus 数据源（地址 `http://127.0.0.1:9090`）：节点资源对应饱和度与流量，错误率对应错误，接口耗时分位数对应延迟，存活状态用 `up` 指标。面板无数据时，先确认数据源连通，再核对 PromQL 标签名与 job 名是否和实际指标一致。

**Step 4｜写告警规则，接 Alertmanager 最小路由**

为什么：没有 `for` 的规则会被一次抖动触发；告警要带分级与持续时长，再由 Alertmanager 分组路由到值班接收人。

```yaml
groups:
  - name: node
    rules:
      - alert: InstanceDown
        expr: up == 0
        for: 2m
        labels:
          severity: critical
        annotations:
          summary: "{{ $labels.instance }} 已离线超过 2 min"
```

```yaml
# /etc/alertmanager/alertmanager.yml
route:
  receiver: team-oncall
receivers:
  - name: team-oncall
    webhook_configs:
      - url: 'http://127.0.0.1:9094/hook'
```

```bash
promtool check rules /etc/prometheus/rules/node.yml
# 预期：规则表达式可解析；存盘后 reload Prometheus 使规则生效
```

偏差排查：告警一直不响，先在 Prometheus 界面手动跑表达式看当前值，再查 `for` 是否过长；一次抖动响一堆，说明缺分组与抑制配置。

**Step 5｜配 logrotate：轮转策略、演练与强制轮转**

为什么：应用日志持续追加，不配轮转会把磁盘写满；先看懂每个指令管什么，用 `-d` 演练确认动作，再正式生效。

```text
/var/log/app/*.log {
    daily
    rotate 14
    compress
    postrotate
        systemctl reload app 2>/dev/null || true
    endscript
}
```

各指令分工：`daily` 按天轮转；`rotate 14` 保留 14 份旧日志；`compress` 压缩旧日志；`postrotate` 在轮转后执行命令，这里 reload 应用让它重新打开日志文件。默认方式靠 postrotate 发 reload 让进程 reopen 新文件，要求进程能响应 reload；`copytruncate` 先复制再清空原文件，进程一直写原文件、无需重新打开句柄，代价是复制瞬间可能丢少量日志、大文件复制占 IO，进程不能 reload 时才用它。

```bash
sudo logrotate -d /etc/logrotate.d/app
# 预期：debug 模式打印将要执行的动作，不真正落地；核对改名、压缩、保留份数无误
sudo logrotate -f /etc/logrotate.d/app
# 预期：强制轮转一次，立刻看到归档后的旧日志文件
```

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| Target 页面显示 DOWN，`up == 0` | exporter 没起来、端口不通或被防火墙拦 | `curl -s 127.0.0.1:9100/metrics`，`ss -lntp \| grep 9100`，查服务状态 |
| 告警从来不触发，或一抖动就响 | 表达式写错，或缺 `for` 持续时长与分级 | `promtool check rules`，在界面手动跑表达式核对当前值 |
| 磁盘被时序数据快速吃满 | 抓取间隔过短、保留期过长，或标签基数爆炸 | 估算样本数，降 `scrape_interval`、缩 retention，去掉高基数标签 |
| 单个日志文件涨到占满磁盘 | 没配轮转，或 postrotate 没让进程换到新文件 | 查 `/etc/logrotate.d/`，跑 `logrotate -d` 看规划动作 |
| 轮转后进程仍往旧文件写 | reopen 方式下没发 reload 信号，句柄没换 | 补 postrotate reload，或改用 `copytruncate` 并接受少量丢失 |

## 四、五个坑

1. **监控和被监控挤在同一台机器**：把 Prometheus 和业务部署在同一台主机上，省掉独立机器。后果是这台机器一挂，监控跟着一起没，故障发生时恰恰看不到自己；监控服务要与被监控对象分离部署，至少保留一条独立的存活视角。
2. **抓取间隔调到很短、标签放高基数字段**：觉得越密越准，把 `scrape_interval` 降到 5s，还把 user_id、完整 url 塞进标签。后果是序列数成倍上涨，内存与磁盘被吃光，查询反而变慢；15s 是常规间隔，高基数字段应放进日志或正文，不当标签。
3. **告警规则写完不演练**：规则文件直接上线，从不手动跑表达式、不做一次故障演练。后果是表达式写错永远不触发，或者缺 `for` 导致网络抖动就刷一堆告警；规则必须经 `promtool` 校验，并在测试环境触发一次确认链路。
4. **日志只追加、不配轮转**：应用一直往单个 `.log` 里写，觉得磁盘还够。后果是日志撑满磁盘后业务写不进文件、接连报错；每个有日志输出的服务都要配 logrotate，明确保留份数与压缩策略。
5. **只收日志和指标，不清理历史，也不监控监控自己**：数据全留着，Prometheus 自身挂了无人知晓。后果是磁盘迟早爆满，而监控盲区里故障已经发生；要按容量估算设保留期，并对 Prometheus、Alertmanager 自身加一条存活告警。

## 五、检查清单

```text
[ ] node_exporter 由 systemd 托管，/metrics 能取到 CPU、内存、磁盘指标
[ ] Prometheus 的 scrape_configs 目标显示 UP，promtool check config 通过
[ ] Grafana 数据源连通，面板覆盖延迟、流量、错误、饱和度四个黄金信号
[ ] 告警规则带 for 与 severity 分级，Alertmanager 分组路由到值班接收人，规则经 promtool 校验
[ ] logrotate 片段含 daily、rotate、compress、postrotate，先 -d 演练再正式生效
[ ] 有监控自身存活检查，Prometheus 或 Alertmanager 挂掉时能被发现
```
