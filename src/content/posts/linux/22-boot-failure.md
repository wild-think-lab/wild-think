---
title: 开机为什么慢：systemd-analyze 三层定位
description: 用 systemd-analyze 三层定位开机慢点，区分启动失败与业务没起来，排查网络盘超时。
date: 2025-12-08
tags: [启动速度, systemd, 排错, 运维]
---

### 起因：能进系统，但加电到 SSH 登录要等一分多钟

机器没有起不来，救援那套流程用不上；只是每次开机从引导结束到能 SSH 上去，要等一分多钟，业务同学以为机器又挂了。这类问题和“启动故障”是两条线：前者关注哪个环节卡住、慢在哪一步，后者关注能不能进系统。定位开机慢，不要凭感觉猜是驱动还是服务，用 systemd-analyze 把启动过程拆成可测量的三层：总耗时、各 unit 耗时排序、关键依赖链。

### 第一层：总耗时与 blame 排序

先看整盘账：

```bash
systemd-analyze
systemd-analyze blame
```

- 第一条命令给出内核引导、initrd、用户态三个阶段的总耗时；用户态部分过长才需要往下查。
- blame 把所有 unit 按耗时从高到低排，单位是毫秒。排在前面的通常是网络、存储挂载、数据库或中间件这类等待型服务。
- 注意 blame 里并列启动的服务是并行计时的，几个服务同时各等十秒，用户态总时长只增加十秒而不是几十秒；所以单看 blame 加总会高估实际开机时间。

blame 只告诉你“谁花的时间多”，不说明它是在干等还是被前置依赖拖住。判断依据：耗时最长的 unit 如果本身是网络挂载或本地存储，先看它的依赖链，而不是直接改它的超时参数。怎么验证生效：改完启动配置重新重启，再跑一次 analyze，对比用户态总耗时和 blame 前三名是否变化。

### 第二层：critical-chain 看关键路径

blame 是平铺排序，真正决定开机时长的是关键链：

```bash
systemd-analyze critical-chain
```

输出把每个 unit 的耗时和它的依赖缩进攻进同一条链，标出谁在等待谁。常见情形是一个网络相关的挂载或服务没起来，后面一串 unit 排在它后面等，单个看不慢，叠起来就是几十秒。critical-chain 能区分“直接拖慢”和“排在后面被连累”：链上时长占比大的节点才是动手对象。

这条命令也支持指定某个 unit 单独看它的链，比如 `systemd-analyze critical-chain network-online.target`。关键链输出里每个节点括号内是该 unit 自身耗时，后面跟它等待的目标；如果整条链卡在 local-fs.target 之后，先查挂载点而不是业务服务。

怎么验证生效：关键链上的瓶颈节点被替换或调超时后，重启后 critical-chain 里该节点时长下降，下游 unit 不再排在它后面空等。

### 第三层：time、verify 与 failed unit

两个辅助子命令常被忽略：

```bash
systemd-analyze time
systemd-analyze verify /etc/systemd/system/app.service
```

- time 给出更细的阶段分解，和 analyze 互补，用于确认慢到底在内核还是用户态。
- verify 检查 unit 文件语法和依赖声明有没有问题，写新服务时先跑一遍；它能发现缺少的依赖目标、错误的启动类型这类静态问题，但不替代运行期排查。

还要分清两类现象：一类是启动过程中 unit 标记 failed，journal 里有失败记录；另一类是所有 unit 都显示 active，但业务端口没起来、进程在但功能不通。前者查 failed unit 的日志和依赖，后者属于服务运行态问题，不在开机慢这一层解决。不要把业务没起当成启动慢来调超时。判断 failed 原因时，先看 journal 里该 unit 启动段的报错是配置缺失、权限不足还是依赖服务没就绪，三类修法不同。怎么验证生效：`systemctl --failed` 列出失败单元，逐个查 journal；业务问题另起排查，看进程、端口和配置。

### fstab 网络盘超时拖慢开机

最常见的“开机卡住半分钟”来自 /etc/fstab 里挂了网络盘（NFS、CIFS），开机时网络还没就绪，挂载点在原地等超时。处理方式是在挂载选项里加设备超时，而不是把网络盘从 fstab 删掉：

```ini
# /etc/fstab 示例
nas.example.com:/share  /mnt/nas  nfs  defaults,_netdev,x-systemd.device-timeout=20  0  0
```

- _netdev 标明这是网络设备，让挂载单元等网络就绪后再尝试。
- x-systemd.device-timeout=20 把设备等待限到 20 秒，超时后标记失败继续往下走，而不是无限等。
- 非关键网络盘可以配合 nofail，启动时挂不上也不阻断开机流程。

判断表：

| 现象 | 定位方向 | 别这么做 |
| --- | --- | --- |
| 用户态总耗时高，blame 前排是网络/存储 unit | 走 critical-chain 查依赖链 | 直接把这些服务设成 disabled |
| 开机卡在挂载阶段，日志反复等设备 | fstab 加 device-timeout 与 _netdev | 把网络盘注释掉了事 |
| unit 显示 failed | 查 journal 与依赖声明，修 unit | 调大超时掩盖失败 |
| unit 全 active 但业务不通 | 查进程、端口、配置等运行态 | 当成启动慢反复重启 |
| 慢在内核/initrd 阶段 | 查驱动、内核命令行与硬件识别 | 在用户态服务里找原因 |

怎么验证生效：重启后 analyze 总耗时下降，`systemctl --failed` 为空；网络盘在网络就绪后自动挂上，挂不上时记录失败但不阻断登录。

### 本章要点

- 开机慢分三层查：总耗时定阶段，blame 找耗时大户，critical-chain 找真正卡点
- blame 只给时长排序，关键链才说明谁在等谁，下游被连累的不用动
- failed unit 和“全 active 但业务不通”是两类问题，后者别按启动慢处理
- 网络盘拖慢开机用 _netdev 加 device-timeout 限死等待，非关键盘加 nofail
- 每次调整后重启复跑 analyze，用总耗时和关键链前后对比判断是否真改善
