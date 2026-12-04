---
title: NFS 高可用与调优：企业文件共享的实战细节
description: NFSv4/pNFS、主备与 DRBD 取舍、exportfs 与 fsid、挂载参数、延迟观测与写放大。
date: 2025-04-12
tags: [NFS,存储,高可用]
---

### 起因：文件共享既要扛单点，又要读懂慢在哪

NFS 共享静态资源、上传目录与软件包时，常出两类问题：服务端挂了客户端跟着卡死，文件一多响应就慢。前者属高可用设计，后者属参数与性能观测。本文聚焦 HA 拓扑取舍、导出配置、挂载参数与延迟定位，不展开 NFS 与 iSCSI 协议实验对比。动手前先确认导出列表、挂载点与网络连通性，再谈切换调优。

### NFSv4 与 pNFS：先分清单机协议与并行扩展

NFSv4 相比 v3 收敛了端口（仅 2049），自带状态管理与更好的 ACL，过防火墙更简单；代价是协议开销略高、需要 grace period 处理断线恢复。pNFS 是 v4.1 引入的并行扩展：元数据由元数据服务器调度，数据块可由多个数据节点并行提供给客户端，适合大文件顺序读写的场景；普通单服务器 NFS 不具备并行通道。内网固定网段、小文件为主时单机 v4 足够，大文件吞吐瓶颈明显再考虑 pNFS 拓扑，不要默认把 pNFS 当成高可用手段——它解决的是吞吐，不是单点故障。

```bash
# 查看本机协议版本与挂载信息
nfsstat -m
showmount -e 192.168.1.100
```

### 两类 HA 拓扑：主备 VIP 与 DRBD 双活的取舍

常见两类方案。第一类是 keepalived 漂移 VIP 加两台 nfs-server，数据放在共享存储（SAN 或分布式文件系统）上，两台 NFS 网关都能挂同一存储，VIP 漂到哪台客户端连哪台；故障切换快，但真正的单点风险转移到了底层共享存储。第二类是 DRBD 块级复制加 keepalived VIP，主节点把块设备同步到备节点，任意时刻只有主节点挂载并导出 NFS；备节点平时是 secondary，切换时升主、挂载、启动 nfs-server。

```conf
# DRBD 资源：protocol C 同步复制，最安全但最慢
resource nfs {
  protocol C;
  on node1 { device /dev/drbd0; disk /dev/sdb1; address 192.168.1.11:7789; meta-disk internal; }
  on node2 { device /dev/drbd0; disk /dev/sdb1; address 192.168.1.12:7789; meta-disk internal; }
}
```

切换顺序是硬约束：升主时先升 DRBD、再挂载文件系统、最后启动 nfs-server 并导出；降级时先停 NFS、撤导出、卸载、再降 DRBD。顺序颠倒会造成文件系统冲突或挂载挂死。

### 服务端导出：exportfs -ra 与 fsid

服务端导出写在 `/etc/exports`，改完用 `exportfs -ra` 重新加载所有导出，`-v` 查看实际生效选项。v4 要求为导出根设置 `fsid`（可写 `fsid=0` 表示根），否则 v4 客户端枚举根目录会出问题；`no_subtree_check` 略降子树校验开销，`root_squash` 把客户端 root 映射到匿名用户，`no_root_squash` 只对可信内网网段开放。

```bash
# /etc/exports
/data 192.168.1.0/24(rw,sync,no_subtree_check,fsid=0)

exportfs -ra
exportfs -v
showmount -e localhost
```

`sync` 是写入落盘才返回，断电不易丢数据但更慢；`async` 先返回再落盘，只在可容忍丢失的缓存目录使用。`rpc-statd` 负责 v3 时代的状态通知，v4 内置状态管理后其作用下降；排查 v3 异常掉线时仍要确认 statd 端口与防火墙策略。

服务端并发能力靠 nfsd 线程数托底，默认线程数偏低，高并发时按 CPU 核数上调；再配合网卡收发缓冲调优，避免大块传输时 socket 缓冲溢出。导出目录所在文件系统与磁盘类型决定随机小文件表现，机械盘做元数据目录容易成为瓶颈。改动导出选项后必须 `exportfs -ra`，客户端重新挂载或刷新缓存才能看到新权限；权限收紧方向是默认 root_squash，只对可信网段开放例外。

### 挂载参数：hard/soft、rsize/wsize、nconnect

客户端挂载参数直接决定断网时行为与吞吐。`hard` 在服务端无响应时持续重试，数据不丢但进程进入不可中断睡眠；`soft` 超时返回错误，可能写坏文件，数据盘优先 hard。`rsize`/`wsize` 是单次读写块大小，现代网络常用 1MB；`nconnect` 让单条挂载使用多条 TCP 连接，高并发小请求场景可缓解单连接排队。`noatime`/`nodiratime` 关闭访问时间更新，减少元数据写放大。

```bash
mount -t nfs -o vers=4.1,hard,timeo=600,retrans=2,rsize=1048576,wsize=1048576,nconnect=4,noatime 192.168.1.100:/data /mnt/data
```

| 关注点 | 参数/命令 | 取舍与判定 |
| --- | --- | --- |
| 断线行为 | hard vs soft | 数据盘用 hard，短暂不可用后自动恢复 |
| 读写块 | rsize/wsize 1MB | 高带宽网络对齐，过小会放大往返次数 |
| 连接并发 | nconnect | 小请求排队时加连接，不替代服务端扩容 |
| 元数据压力 | noatime、减少小文件 | 小文件创建/stat 是常见写放大来源 |
| 导出生效 | exportfs -ra、fsid | exports 改动后必须 reload，v4 根设 fsid |

### 延迟观测：nfsstat 与 nfsiostat 看时间花在哪

性能问题先分清是网络、服务端磁盘还是元数据。`nfsstat` 看 RPC 调用与重传统计，重传比例高说明网络或服务端响应不稳；`nfsiostat` 给出客户端到挂载点的读写吞吐与平均延迟，按挂载点对比能定位是哪条路径慢。`mountstats` 可看每连接队列与超时。顺序读用 dd 打带宽，小文件用批量 touch 压元数据；元数据慢时优先把服务端元数据放 SSD、减少小文件打包合并，而不是盲目加大读写块。

观测时把服务端磁盘队列、网卡流量与客户端 NFS 延迟放在同一时间窗对比：带宽跑满时先看网络，吞吐不高但延迟高时偏向磁盘随机 IO 或元数据，两者的处置手段完全不同。客户端侧若大量进程卡在 D 状态，通常是 hard 挂载等待无响应服务端，先恢复网络或服务端，必要时用 lazy 卸载解除命名空间阻塞，残留 D 状态进程往往要等服务端恢复或重启本机。

```bash
nfsstat -c
nfsiostat 1
cat /proc/self/mountstats
```

### 小文件写放大与高可用落地检查

大量小文件会放大元数据操作：每个创建、打开、stat 都对应一次 RPC，目录项与属性缓存频繁失效。客户端属性缓存（ac）能缓解，但多客户端同时改同一文件仍会看到滞后；NFS 不适合多端并发写同一文件，这类场景应换分布式文件系统或对象存储。落地前检查：服务端 nfsd 线程数与 CPU 匹配，导出选项按可信网段收紧，挂载用 hard 与 noatime，HA 切换脚本顺序正确，延迟指标接入监控，故障时先 showmount 与 rpcinfo 确认服务端可达再谈强制卸载。

### 本章要点

- v4 收敛端口与状态管理，pNFS 解决大文件并行吞吐，不等同于高可用。
- 主备 VIP 依赖底层共享存储，DRBD 双活靠块复制，任意时刻仅主节点挂载导出。
- exports 改动用 exportfs -ra 生效，v4 导出根配置 fsid，root_squash 按信任边界收紧。
- 数据盘 hard 重试，rsize/wsize 对齐带宽，nconnect 缓解单连接排队，noatime 减元数据写。
- nfsstat 看重传，nfsiostat 看读写延迟，小文件元数据压力优先靠 SSD 与合并文件缓解。
- 多客户端并发写同一文件超出 NFS 能力边界，应换分布式存储或对象存储。
