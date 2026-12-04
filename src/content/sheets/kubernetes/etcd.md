---
title: etcd 速查
summary: etcdctl 健康状态与读写遍历，快照恢复与碎片整理，库大小与索引判读，空间超理解除及磁盘要求五个坑。
group: 容器与 K8s
order: 1
tags: [Kubernetes, etcd]
---

### 连接参数与基本信息

etcdctl v3 通过端点、证书与密钥连接 etcd。K8s 集群里 etcd 证书通常在 `/etc/kubernetes/pki/etcd/` 下，先把连接参数准备成变量，后续命令复用。

```bash
export ETCDCTL_API=3
EP="https://127.0.0.1:2379"
CA="--cacert=/etc/kubernetes/pki/etcd/ca.crt"
CERT="--cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key"
```

`ETCDCTL_API=3` 指定 v3 接口；v2 命令集已淘汰，不要混用。证书路径按实际部署核对，容器化部署可能挂在别的目录。命令里 `$EP $CA $CERT` 顺序展开，证书文件读不到会报 TLS 握手错误。多成员集群逐个成员连，对比状态差异。

### 健康与状态

健康检查看成员是否在线，状态看库大小、raft 索引与 leader，成员列表看拓扑。

```bash
etcdctl $EP $CA $CERT endpoint health          # 各端点健康状态
etcdctl $EP $CA $CERT endpoint status -w table # 库大小、raft index、leader 标志
etcdctl $EP $CA $CERT member list -w table     # 成员列表与Peer 地址
```

`endpoint health` 返回 healthy 才说明该成员可读写；不健康先查网络、证书与成员进程。`endpoint status` 是容量与一致性判断的主入口，多成员之间对比索引差距。`member list` 确认集群成员数与地址，脑裂或成员掉线时拓扑一目了然。

### 读写操作

日常排障常用查键、前缀遍历、删除与监听。etcd 键按前缀组织，K8s 数据多挂在 `/registry/` 前缀下。

```bash
etcdctl $EP $CA $CERT put /key value
etcdctl $EP $CA $CERT get /key
etcdctl $EP $CA $CERT get / --prefix --keys-only | head
etcdctl $EP $CA $CERT del /key
etcdctl $EP $CA $CERT watch /key
```

`--prefix` 按前缀遍历，`--keys-only` 只看键名不取值，避免输出过大。`get` 不带前缀是精确匹配。`watch` 持续监听键变化，排障时观察某键何时被改。etcd 是 K8s 唯一状态存储，误删 `/registry/` 下键会影响对应资源，线上查键以只读为主，删除操作先确认备份。

### 快照保存与恢复

快照是 etcd 备份的唯一可靠方式：在线导出全量数据库文件，恢复时重建数据目录。

```bash
etcdctl $EP $CA $CERT snapshot save /backup/etcd-$(date +%F).db
etcdctl snapshot status /backup/etcd-xxx.db -w table
```

` snapshot save` 在成员在线时执行，导出的快照含全量键值；`snapshot status` 核对快照完整性与大小。恢复是离线操作：先停 kube-apiserver 与 etcd，再用快照重建数据目录。

```bash
systemctl stop kube-apiserver etcd
etcdctl snapshot restore /backup/etcd-xxx.db \
  --data-dir=/var/lib/etcd-restore \
  --initial-cluster-token etcd-cluster-1 \
  --initial-advertise-peer-urls https://1.1.1.1:2380 \
  --initial-cluster "etcd1=https://1.1.1.1:2380,etcd2=..."
```

恢复后必须把新 `--data-dir` 与 etcd 配置里的 `data-dir` 对齐，否则成员起不来。`--initial-cluster`、token、peer 地址要按集群实际填写，成员名与地址不匹配会导致集群组建失败。恢复演练要在隔离环境做，不要在生产直接试。

### 碎片整理与压缩

键被删除后空间不会立刻归还，需要 compact 压缩历史修订，再 defrag 整理碎片回收磁盘。

```bash
etcdctl $EP $CA $CERT compact <revision>      # 压缩到指定修订
etcdctl $EP $CA $CERT defrag                  # 碎片整理，回收磁盘空间
```

`compact` 保留指定 revision 之前的历史，清除旧修订版本；`defrag` 把空闲空间整理回文件系统。defrag 会阻塞该成员、期间不可写，必须逐个成员做，不能同时对全部成员操作。自动压缩由 `--auto-compaction-retention` 控制，按时间或修订保留历史；未开启时事件堆积会让库持续膨胀。

### 常用组合

```bash
# ① apiserver 全挂：先确认 etcd 三节点健康，是否进入只读
etcdctl $EP $CA $CERT endpoint health
etcdctl $EP $CA $CERT endpoint status -w table

# ② 写入超时：看磁盘 fsync 延迟，确认是否存储瓶颈
etcdctl $EP $CA $CERT endpoint status -w table
# 配合 fio 或系统 IO 工具测磁盘写延迟

# ③ 成员不一致：对比各成员 raft index 差与网络延迟
etcdctl $EP $CA $CERT endpoint status -w table

# ④ 库过大：查自动压缩是否开启、是否有大量事件堆积
etcdctl $EP $CA $CERT get / --prefix --keys-only | wc -l
```

现场先分清楚是成员不可用、写入慢还是库膨胀三类：不可用查健康与进程，写入慢查磁盘 fsync，库膨胀查压缩与事件量。etcd 问题会直接表现为 apiserver 异常，但根因常在存储层。

### 输出怎么读

`endpoint status` 几列是判断容量与一致性的关键。

| 列 / 指标 | 含义 | 正常与异常 |
| --- | --- | --- |
| `DB SIZE` | 当前数据库大小 | 2GB 开始关注，4GB 谨慎；超 quota 集群变只读 |
| `RAFT INDEX` | 已应用的 raft 索引 | 成员间差值大说明有成员落后 |
| `IS LEADER` | 是否 leader | 集群必须有且仅有一个 leader |
| `ID` / 名称 | 成员标识 | 对照 member list 确认拓扑 |
| `DB SIZE QUOTA` | 配额上限 | 默认约 2GiB，超出报 space exceeded |

成员 raft index 长期拉开，落后成员可能磁盘慢或网络差。leader 缺失时集群无法写入，先查成员间连通性与多数派是否成立。库大小接近 quota 前先做压缩与整理，不要等到只读告警才处理。

### 五个坑

1. **defrag 同时对全部成员做**：defrag 阻塞单成员写操作，逐个轮换做才不会让集群整体不可写；同时整理会造成多数派短暂不可用。
2. **忽略自动压缩导致库膨胀**：未配 `--auto-compaction-retention` 时历史修订持续堆积，db size 单调上涨；定期 compact 并关注事件量。
3. **恢复后 data-dir 没对齐**：restore 用了新目录，etcd 配置仍指旧目录，成员起不来；恢复后核对配置与实际数据目录一致。
4. **线上直接 del 键值**：etcd 是 K8s 唯一状态存储，误删 `/registry/` 键影响对应资源；删除前确认快照可用，优先只读排查。
5. **磁盘不满足要求还混部高 IO**：etcd 对 fsync 延迟极敏感，应使用 SSD，避免与日志、数据库等高 IO 负载混部；机械盘或争抢 IO 会导致 raft 提交变慢、成员落后，具体性能基线以官方文档为准。
