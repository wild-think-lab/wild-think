---
title: 实验报告：Keepalived 双机热备从零到切换成功
description: 用两台机器 + VIP 做高可用，讲清 VRRP 原理、配置写法、健康检查脚本、脑裂与真实切换测试的完整过程。
date: 2023-11-18
tags: [实验,高可用,路由交换]
---

### 起因：把一次需要人工介入的故障，变成两秒内自动切换

单台 Nginx 挂了就要人工换入口，中断时长取决于响应速度。本实验用两台同构机器组成主备，对外只暴露一个 VIP：正常时主节点持 VIP 转发，主节点故障时 VIP 自动漂到备节点，客户端几乎无感。报告按环境原理、配置、健康检测、漂移验证、脑裂防范记录，每步给命令、期望现象和失败判断方向。这里聚焦 Nginx 双机 VRRP 热备；为 K8s API 做 VIP 的控制面实验另有专篇。

### 环境与 VRRP 原理

两台机器各跑一份 Nginx，再装 Keepalived，通过 VRRP 组成一个虚拟路由器，共用同一个 VIP。优先级高的成为 MASTER 持有 VIP，其余为 BACKUP；MASTER 按间隔发送 VRRP 通告，备机在若干个通告周期收不到后接管。VIP 本质是附加在网卡上的地址，切换就是把这个地址从一台机器挪到另一台，并不存在一台独立的虚拟设备。实验中主节点 ha1（10.0.0.21）priority 100，备节点 ha2（10.0.0.22）priority 90，VIP 为 10.0.0.200/24，通告走组播 224.0.0.18。

系统用 Ubuntu 22.04 或 CentOS 7 均可，两台都装 Nginx 和 Keepalived。实验前确认两台时间同步、网卡名一致、防火墙放通 VRRP 协议和 80 端口。VRRP 通告被网络隔离时会出现双主，这是后面脑裂一节要处理的风险。

### keepalived.conf 配置写法

主节点配置在 `/etc/keepalived/keepalived.conf`，核心是 `vrrp_instance` 段：`state` 是初始角色，`interface` 是绑 VIP 的网卡，`virtual_router_id` 是同组编号，`priority` 决定谁优先，`advert_int` 是通告间隔。备节点复制同一份配置，只改 `router_id`、`state` 和 `priority` 三处，`virtual_router_id` 两台必须一致。

```conf
vrrp_instance VI_1 {
    state MASTER
    interface eth0
    virtual_router_id 51
    priority 100
    advert_int 1
    authentication {
        auth_type PASS
        auth_pass SecretPass123
    }
    virtual_ipaddress {
        10.0.0.200/24 dev eth0
    }
}
```

`virtual_router_id` 在同一广播域内必须唯一，否则两个 Keepalived 组会互相抢 VIP。`state MASTER/BACKUP` 只是启动时的初始角色，真正谁持 VIP 由优先级和检测结果决定；备节点写 `state BACKUP`，优先级低于主节点。认证口令两台要一致，否则通告不被接受。配置改完用 `systemctl restart keepalived` 生效，先看本机有没有拿到 VIP。

### vrrp_script 进程级检测与事件记录

只看机器在线不够，Nginx 进程死了但机器活着，VIP 仍留在本机就会继续把流量引到死后端。`vrrp_script` 定期执行检测脚本，返回非 0 判定为故障，可通过 `weight` 调整故障后优先级，配合 `fall`/`rise` 设定连续失败和成功次数，避免一次抖动就切换。脚本同时检查 HTTP 健康页和进程是否存在。

```bash
#!/usr/bin/env bash
# /etc/keepalived/check_nginx.sh，返回 0 健康，非 0 故障
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1/health)
[[ "$code" == "200" ]] || exit 1
pgrep -x nginx >/dev/null || exit 1
exit 0
```

```conf
vrrp_script chk_nginx {
    script "/etc/keepalived/check_nginx.sh"
    interval 2
    weight -20
    fall 2
    rise 2
}
vrrp_instance VI_1 {
    track_script { chk_nginx }
    notify_master "/etc/keepalived/notify.sh master"
    notify_backup "/etc/keepalived/notify.sh backup"
}
```

`notify_master`、`notify_backup` 在角色切换时触发通知脚本，把时间和角色写入日志，便于事后核对切换事件。检测脚本要加可执行权限，健康页在 Nginx 里返回固定 200。检测频率和连续失败次数按业务容忍度权衡：太敏感会被网络抖动误切，太迟钝则故障停留时间长。

### VIP 漂移验证、抢占与 nopreempt

启动后先在主节点上确认 VIP 已挂上，备节点上应没有 VIP；通过 VIP 访问健康页应返回 200。故障切换时另开窗口持续探测 VIP 端口，观察中断时长，再停掉主节点 Nginx，等检测判定故障后看 VIP 是否漂到备节点。用 `ip addr` 前后对比两台网卡上的 VIP 归属，是最直接的验证手段。

```bash
# 查看 VIP 是否在本机
ip -4 addr show eth0 | grep 10.0.0.200
# 持续探测，观察切换瞬间的状态码
while true; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 1 http://10.0.0.200/health)
  printf '%s %s\n' "$(date +%T)" "$code"
  sleep 0.5
done
```

默认主节点恢复后会凭借高优先级抢回 VIP，即抢占模式。如果业务不希望恢复瞬间再次切换造成抖动，可在备角色的实例上配 `nopreempt`，让 VIP 留在当前节点，等下一次故障再重新选举。是否开启抢占要看业务对两次切换的容忍度：抢占回切快，但恢复瞬间多一次地址漂移；`nopreempt` 更稳，但原主恢复后短期仍是备节点。切换后新主机不响应，先查防火墙是否放通、Nginx 是否监听 `0.0.0.0`。

### 脑裂现象、防范与优雅回切

脑裂指两台机器都认为自己该持有 VIP，对外出现两个入口，客户端可能被分到任意一台，带来状态不一致风险。常见原因是 VRRP 通告被防火墙或隔离网络挡住，两台互相看不见对方。实验里可在备节点手动加 VIP 模拟双主现象。防范上保证通告通道可达，开启严格模式，必要时加仲裁判断，数据层再用分布式锁兜底。

| 故障现象 | 可能原因 | 处置方向 |
| --- | --- | --- |
| 两台都没有 VIP | virtual_router_id 冲突 | 同广播域每组分配唯一 id |
| 状态反复切换 | 检测过敏或网络抖动 | 放宽 fall/rise，检查链路 |
| VIP 在但访问不了 | ARP 缓存或交换机表未更新 | 发免费 ARP，核对二层表项 |
| 切换后新主机不响应 | 防火墙未放通或监听地址错 | 放行端口，核对监听 0.0.0.0 |
| 双主同时持有 VIP | 通告被隔离形成脑裂 | 恢复通告通道，加仲裁降级 |

主节点故障修复后回切要优雅：先确认本机 Nginx 健康检测通过、健康页返回 200，再让 Keepalived 恢复角色；抢占模式下会自动拿回 VIP，`nopreempt` 下维持现状。回切过程同样观察探测日志，避免恢复瞬间连接被截断。脑裂比单纯宕机更危险，宁可两台都不提供服务，也不要两台同时提供不一致的服务。云上 VPC 通常不支持这种二层 VIP 漂移，入口要改用负载均衡产品。

### 本章要点

- 两台同构机器靠 VRRP 共用一个 VIP，优先级高者为 MASTER，通告中断若干周期后备机接管
- `vrrp_instance` 里 state、interface、virtual_router_id、priority、advert_int 是关键项，id 同组一致、同广播域唯一
- `vrrp_script` 检测 HTTP 健康页与进程，weight 调故障优先级，fall/rise 防抖，notify 记录角色切换
- 漂移用 `ip addr` 对比前后归属，持续探测观察中断时长；默认抢占，`nopreempt` 避免恢复回切抖动
- 脑裂源于通告不可达，防范保证通道、开严格模式、加仲裁，数据层再上分布式锁
- Keepalived 只解决 IP 层高可用，数据同步要另做主从；云上不支持二层 VIP 漂移时改用负载均衡
