---
title: 第 12 章 · 证书与 etcd 运维
module: 进阶篇
summary: 证书到期检查与续期、etcd 健康指标与快照恢复，五个证书过期导致全集群瘫痪的原因。
minutes: 45
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- 本章属于「k8s-ops」课程，请先完成该课程第 1 章的环境准备
- 能 `sudo`、能访问软件源或镜像仓库
- 若使用容器方式练习，先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker

## 一、先弄懂它是什么

证书像集群各组件之间的通行证：apiserver、etcd、kubelet、调度器互相认牌进门，哪张牌过期，对应往来就被拒之门外；etcd 是存放全部账目（对象定义、权限、CRD）的保险柜，保险柜健康与否直接决定控制面能不能记账、查账。本章讲 kubeadm 集群证书的到期检查与续期、etcd 健康指标与配额；完整恢复流程与灾难演练在恢复演练章节，本章只给健康检查与快照衔接命令。

### 集群证书清单与到期排查

kubeadm 集群的组件双向 mTLS 证书与 CA 存于 /etc/kubernetes/pki，含 apiserver、apiserver-kubelet-client、etcd-server、etcd-peer、front-proxy-client 等。check-expiration 批量列到期时间与剩余天数；openssl 单独核对某张证书精确到期日。剩余小于 60 天纳入告警。kubelet 自动轮换自身客户端证书，与控制面静态证书分开管理。

### renew 与 CA 轮换的区别

renew all 把 kubeadm 管理的静态证书续期到新有效期，但 CA 不在 renew 范围内。CA 是签发其它证书的根证书，有效期最长，过期后无法续签只能重建集群。renew 是在现有 CA 下重签叶子证书；CA 轮换是更换根证书本身，涉及全集群重新信任新 CA，流程重得多。

### 证书过期后的现象与恢复

日志全是 x509 certificate has expired，对应往来被拒；剩余天数为负说明已过期。恢复路径：openssl 核对 notAfter，再 renew all，静态 Pod 移出再移回清单触发重建，重启 kubelet，核对 kubeconfig 内嵌证书。renew 后仍报过期，是 kubeconfig 未更新或进程未重载；只续 apiserver 漏 etcd、kubelet 客户端证书时组件间仍不通。

### etcd 健康指标与磁盘延迟告警

控制面变慢与只读往往先体现在 etcd。endpoint health 看成员是否 healthy，endpoint status 列出 DB 大小、leader 身份与 raft 状态。fsync 延迟是 WAL 刷盘耗时，刷盘慢拖慢整个控制面；偏高先确认 etcd 在专用 SSD 上、未与高 IO 业务共盘。成员 unhealthy 或 leader 频繁切换，看成员日志与 fsync 延迟，核对成员数为奇数。

### defrag、compact 与配额 NOSPACE

etcd 数据库有容量上限（默认 2GB，可配到 8GB），超配额进入只读。NOSPACE 是配额写满触发的 alarm，写入失败、读取正常。删除数据后空间不自动回收，defrag 碎片整理回收碎片，维护窗口逐成员执行；compact 压缩历史 revision。NOSPACE 后先瘦身或扩配额，再解除 alarm。

### endpoint status 判读

endpoint status --cluster -w table 列出各成员 DB 大小、leader 身份与 raft 状态，接近配额要安排整理。raft 状态异常说明成员间同步有问题；alarm list 无 NOSPACE 为正常。成员数应为奇数以保证多数派。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| 集群证书 | 组件双向 mTLS 的服务端、客户端证书与 CA，存 pki 下 |
| CA 证书 | 签发其它证书的根证书，CA 过期无法续签只能重建集群 |
| check-expiration | kubeadm 子命令，批量列出证书到期时间与剩余天数 |
| fsync 延迟 | etcd 把 WAL 刷到磁盘的耗时，刷盘慢拖慢控制面 |
| DB 大小与配额 | 数据库容量与上限，超配额进入只读 |
| NOSPACE 告警 | 配额写满触发的 alarm，写入失败读取正常 |
| defrag | 碎片整理回收删除后空间，需维护窗口执行 |

合格运维与等出事才翻日志的差别在到期监控、续期完整、进程重载、健康指标与配额认知：

- 合格：60/30/7 天三档告警，renew all 覆盖全部叶子证书，重建组件并更新 kubeconfig，盯 fsync 延迟与 DB 大小，NOSPACE 先瘦身再解除。
- 不合格：没人监控到期天数，只续 apiserver 漏其它证书，续期后不重启不重建，kubeconfig 不更新，备快照从没走过恢复。

**底线：到期前按档告警；renew 不碰 CA；续期后重建静态 Pod、更新 kubeconfig；etcd 先看成员健康、fsync 延迟与 DB 大小；超配额先瘦身扩配额再解 alarm；defrag 在维护窗口逐成员做。**

## 二、动手：检查证书到期、续期并核对 etcd 健康

1. 前提：定位证书目录与集群引导方式：

续期命令只对 kubeadm 引导的集群直接有效；先看清 /etc/kubernetes/pki 下证书与 CA 文件在位，路径与默认布局不一致时 kubeadm certs 需指定 --config 或证书目录。

2. 到期检查：check-expiration 与 openssl 两种手段：

kubeadm 命令看汇总，openssl 单独核对某张证书精确到期日。

```bash
kubeadm certs check-expiration
# 预期：列出 apiserver、kubelet-client、etcd-server、etcd-peer、front-proxy-client 到期日期与剩余时间
openssl x509 -in /etc/kubernetes/pki/apiserver.crt -noout -enddate
# 预期：输出 notAfter 日期；早于当前时间即已过期
```

3. 续期：renew all，重建静态 Pod，更新 kubeconfig：

证书文件换新后旧进程仍持有旧证书；静态 Pod 要重新加载，嵌入 kubeconfig 的客户端证书也要更新。

```bash
kubeadm certs renew all
# 预期：所有 kubeadm 管理的证书续期；CA 本身不在 renew 范围内
mv /etc/kubernetes/manifests/kube-apiserver.yaml /tmp/
sleep 20
mv /tmp/kube-apiserver.yaml /etc/kubernetes/manifests/
# 预期：apiserver 容器重建后加载新证书；其余静态 Pod 同样处理
systemctl restart kubelet
```

4. etcd 健康：成员状态、fsync 延迟、DB 大小与配额：

成员不健康、刷盘慢、配额将满都要提前发现。

```bash
ETCDCTL_API=3 etcdctl endpoint health --cluster \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key
# 预期：每个成员均返回 is healthy；任一 unhealthy 先看该成员日志与磁盘
ETCDCTL_API=3 etcdctl endpoint status --cluster -w table \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key
# 预期：列出各成员 DB 大小、leader 身份与 raft 状态；接近配额安排整理
# alarm list 无 NOSPACE 告警为正常；出现 NOSPACE 说明配额写满，集群进入只读
```

fsync 延迟偏高先确认 etcd 在专用 SSD 上；NOSPACE 后先瘦身或扩容配额，再解除 alarm。

5. 碎片整理：

删除数据后空间不自动回收，定期 defrag；快照按节奏生成并异地存放，完整恢复流程按恢复演练章节执行。

```bash
ETCDCTL_API=3 etcdctl defrag --command-timeout=30s \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key
# 预期：碎片整理完成，DB 占用回落；维护窗口逐成员执行
```

备了快照却从没恢复过，真出事时 data-dir 与启动参数怎么改都不熟，恢复流程要在练习环境走过一次。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志全是 x509 certificate has expired | 某张集群证书到期 | check-expiration 逐张核对到期日 |
| check-expiration 显示剩余天数为负 | 证书已过期，需续期并重建组件 | openssl 核对 notAfter，再执行 renew all |
| renew 后 kubectl 仍报证书过期 | kubeconfig 内嵌证书未更新或进程未重载 | 核对 kubeconfig 证书时间，重启对应组件 |
| 续期后组件间不通 | 只续 apiserver，漏 etcd/kubelet 客户端证书 | 对比 check-expiration 清单，补齐未续证书 |
| etcd 报 NOSPACE，写入全失败 | 配额写满，集群进入只读 | alarm list 确认，瘦身或扩配额后解除 alarm |
| DB 大小持续上涨不回落 | 删除数据后碎片未整理 | 维护窗口逐成员 defrag，核对 status 中 DB 大小 |
| 成员 unhealthy 或 leader 频繁切换 | 磁盘慢、网络分区或成员数异常 | 看成员日志与 fsync 延迟，核对成员数为奇数 |

## 四、五个坑

1. **没人监控证书到期天数**
   现象：到期当天 apiserver 拒绝所有连接，组件间握手全部失败。
   原因：没有剩余天数告警，等全集群瘫了才翻日志。
   怎么避免：60 天、30 天、7 天三档设告警，纳入例行巡检。

2. **只续 apiserver 漏掉其它证书**
   现象：组件间往来被拒，集群部分链路不通。
   原因：etcd-server、etcd-peer、kubelet-client、front-proxy-client 任意一张没续。
   怎么避免：续期用 renew all 一次覆盖，再按 check-expiration 清单逐项确认。

3. **续期后不重启、不重建组件**
   现象：证书文件换了，握手照样失败。
   原因：旧进程内存里仍是旧证书。
   怎么避免：静态 Pod 移出再移回清单触发重建，kubelet 与 apiserver 重载后再验证连通性。

4. **kubeconfig 内嵌证书不更新**
   现象：文件换新后本地 kubectl 依旧报过期。
   原因：管理员本地 kubeconfig 嵌着客户端证书，未同步更新。
   怎么避免：续期后同步更新 kubeconfig，或从控制面重新拷贝 admin.conf。

5. **备了快照从没恢复演练**
   现象：真出事时 data-dir、初始集群参数、启动参数怎么改都不熟。
   原因：快照存在但没走过 restore。
   怎么避免：恢复流程在练习环境完整跑一次，核对节点、Pod 与 Service 回到快照时点。

## 五、检查清单

```text
[ ] 会用 kubeadm certs check-expiration 批量查看证书到期与剩余天数
[ ] 会用 openssl x509 -enddate 单独核对某张证书的 notAfter
[ ] 知道 renew all 不更新 CA，CA 到期无法续签只能重建集群
[ ] 续期后会重建静态 Pod、重启 kubelet，并核对 kubeconfig 内嵌证书
[ ] 会用 endpoint health 与 endpoint status 核对成员健康、DB 大小与 leader
[ ] 会看 fsync 延迟，确认 etcd 在专用 SSD 上且未与高 IO 业务共盘
[ ] 认识 NOSPACE 表现：读取正常、写入全失败，先瘦身或扩配额再解除
[ ] 快照按节奏生成并异地存放，在练习环境走过一次恢复演练
[ ] defrag 在维护窗口逐成员执行，不在业务高峰整理
[ ] 理解 renew 重签叶子证书与 CA 轮换更换根证书是两件不同的事
```
