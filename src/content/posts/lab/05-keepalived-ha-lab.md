---
title: 实验：BIND 主从 DNS，改一条记录怎么验证生效
description: 两台 BIND 搭主从域，走通 allow-transfer 与 serial 同步，dig 验证主从，附预检与排查点。
date: 2022-03-18
tags: [实验, DNS, BIND, 主从同步]
---

### 起因：改完一条解析，前台半小时还跳老页面

一次排障：主库上把某条 A 记录改成新地址，在主库机器上 `dig` 已经是新值，用户那边解析出来仍旧 IP。顺着查下去，从库一直没拿到新记录，根因是改完 zone 文件忘了递增 `serial`，从库不认为数据有更新。这个实验就把主从同步的触发条件和验证手段完整走一遍。

### 准备：两台 BIND 主机与实验前提

实验用两台同网段机器，主库 `192.168.56.10`，从库 `192.168.56.11`，域名 `lab.example.test`。两台都装好 BIND，防火墙放通 53 端口的 TCP 与 UDP；zone 文件放在 `/var/named/` 下。实验域名不对外，记录值用内网地址即可。

```text
软件：BIND 9.x
主机：master 192.168.56.10，slave 192.168.56.11
目录：/etc/named.conf，/var/named/
端口：53/udp、53/tcp 两边互放通
```

### 操作一：主库的 zone 与 allow-transfer

主库 `named.conf` 里声明一个主区域，`type master`，并通过 `allow-transfer` 只允许从库地址拉取区域数据。不设限制等于把整个 zone 开放给任意查询者。

```ini
zone "lab.example.test" {
    type master;
    file "lab.example.test.zone";
    allow-transfer { 192.168.56.11; };
    also-notify { 192.168.56.11; };
};
```

zone 文件头部 `serial` 是主从同步的关键字段：格式常用 `YYYYMMDDNN`，每次改记录都要在当天序号上加一。从库靠 serial 比较判断要不要拉新数据，serial 不增，从库不动。

```ini
$TTL 300
@   IN  SOA  ns1.lab.example.test. admin.lab.example.test. (
        2026031801 ; serial
        3600       ; refresh
        900        ; retry
        86400      ; expire
        300 )      ; minimum
@       IN  NS   ns1.lab.example.test.
@       IN  NS   ns2.lab.example.test.
ns1     IN  A    192.168.56.10
ns2     IN  A    192.168.56.11
app     IN  A    192.168.56.20
```

改配置后先用 `named-checkzone` 预检语法，再 reload：

```bash
named-checkzone lab.example.test /var/named/lab.example.test.zone
rndc reload lab.example.test
rndc status
```

### 操作二：从库配置与初始同步

从库 `named.conf` 里声明同名区域为 `type slave`，写主库地址。从库会自动把 zone 拉到本地缓存目录，不需要手动建 zone 文件。

```ini
zone "lab.example.test" {
    type slave;
    file "slaves/lab.example.test.zone";
    masters { 192.168.56.10; };
};
```

加载后观察从库日志，应看到 zone 传输完成。怎么验证生效：在从库上 `dig` 该域名，能解析出主库里的记录；从库 `slaves/` 目录下出现区域副本文件。

### 操作三：改一条记录并递增 serial

把 `app` 的地址改成 `192.168.56.21`，同时把 serial 从 `2026031801` 改成 `2026031802`。保存后在主库做预检并 reload：

```bash
named-checkzone lab.example.test /var/named/lab.example.test.zone
rndc reload lab.example.test
```

主库通过 notify 通知从库；从库收到后比对 serial，发现更新就发起区域传输。等待 `refresh` 周期内同步完成，再分别向两台机器验证：

```bash
dig @192.168.56.10 app.lab.example.test +short
dig @192.168.56.11 app.lab.example.test +short
```

两条结果都应是新地址 `192.168.56.21`。只在主库 dig 得到新值不算完成，从库结果一致才算同步成功。

### 验证：从库延迟与"改了没生效"的排查点

从库不是实时推送，存在一个刷新周期内的延迟；`also-notify` 会缩短这个等待，但仍要给同步留时间。下面四个点按出现顺序排：

| 排查点 | 典型现象 | 怎么判断 |
| --- | --- | --- |
| serial 没递增 | 主库新值、从库旧值长期不一致 | 对比两边 zone 文件 serial 与 SOA 记录 |
| allow-transfer 没放行 | 从库日志报传输拒绝 | 查主库 53 访问与 ACL，不是改刷新时间能解决 |
| 主库没 reload | 文件改了，服务仍用旧配置 | `rndc status` 与日志，重新 `rndc reload` |
| 预检没做 | reload 后区域加载失败 | `named-checkzone` 先跑，按报错行修语法 |

怎么验证生效：连续两次 dig 主从结果一致，从库 SOA serial 与主库相同，实验才算通过。

### 本章要点

- 主库用 `type master` + `allow-transfer` 限定拉取方，从库用 `type slave` + `masters` 指向主库
- serial 递增才触发同步，改记录不改 serial 是"从库不更新"最常见的原因
- `named-checkzone` 预检语法，`rndc reload` 加载，`rndc status` 看运行状态
- 验证必须分别 dig 主库与从库，两边记录和 serial 一致才算生效
- 同步存在刷新周期延迟，排查按 serial、ACL、reload、语法四个点逐层走
