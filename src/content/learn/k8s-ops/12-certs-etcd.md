---
title: 第 12 章 · 证书与 etcd 运维
module: 进阶篇
summary: 证书到期检查与续期、etcd 健康指标与快照恢复，五个证书过期导致全集群瘫痪的原因。
minutes: 45
---

## 一、先弄懂它是什么

证书像集群各组件之间的通行证：apiserver、etcd、kubelet、调度器互相认牌进门，哪张牌过期，对应往来就被拒之门外；etc 则是存放全部账目（对象定义、权限、CRD）的保险柜，保险柜健康与否直接决定控制面能不能记账、查账。日常运维就是定期查通行证有效期、盯保险柜的读写速度与容量，并留好复原账本。

一句话定义：本章讲 kubeadm 集群证书的到期检查与续期、kubelet 证书轮换边界、etcd 健康指标与配额、快照与恢复衔接；边界：完整 etcd 恢复流程与灾难演练在第 9 章，本章只给健康检查与快照命令。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 集群证书 | 组件双向 mTLS 用的服务端、客户端证书与 CA，存放在 /etc/kubernetes/pki 下 |
| CA 证书 | 签发其它证书的根证书，有效期最长；CA 过期后无法续签，只能重建集群 |
| check-expiration | kubeadm 子命令，批量列出各证书到期时间与剩余天数 |
| kubelet 证书轮换 | kubelet 自动轮换自身客户端证书的机制，与控制面静态证书分开管理 |
| fsync 延迟 | etcd 把 WAL 记录刷到磁盘的耗时，刷盘慢会拖慢整个控制面 |
| DB 大小与配额 | etcd 数据库容量与上限（默认 2GB，可配到 8GB），超配额进入只读 |
| NOSPACE 告警 | etcd 配额写满触发的 alarm，此时全集群写入失败、读取正常 |
| defrag | 碎片整理，回收 etcd 删除数据后留下的空间，需在维护窗口执行 |

## 二、动手：检查证书到期、续期并核对 etcd 健康

**Step 1｜前提：定位证书目录与集群引导方式**

为什么：续期命令只对 kubeadm 引导的集群直接有效；先看清证书文件与 pki 目录在位，再选检查手段。

```bash
ls /etc/kubernetes/pki/
# 预期：看到 apiserver、etcd、front-proxy 等证书与 CA 文件；非 kubeadm 集群需按各自部署方式核对
kubectl get nodes
# 预期：能正常连 apiserver；若命令已报 x509 错误，先从证书过期排查
```

偏差排查：路径与 kubeadm 默认布局不一致时，`kubeadm certs` 需指定 `--config` 或证书目录；目录权限不对会导致读取证书失败。

**Step 2｜到期检查：check-expiration 与 openssl 两种手段**

为什么：定期检查剩余天数，在到期前续期；kubeadm 命令看汇总，openssl 可单独核对某张证书的精确到期日。

```bash
kubeadm certs check-expiration
# 预期：列出 apiserver、apiserver-kubelet-client、etcd-server、etcd-peer、front-proxy-client 等证书的到期日期与剩余时间
```

```bash
openssl x509 -in /etc/kubernetes/pki/apiserver.crt -noout -enddate
# 预期：输出形如 notAfter=Dec 01 00:00:00 2027 GMT；日期早于当前时间即已过期
```

偏差排查：某张证书剩余天数小于 60 天应纳入告警；命令解析不出日期，先核对文件是否为合法 PEM 证书、是否被私钥文件顶替。

**Step 3｜续期：renew all，重建静态 Pod，更新 kubeconfig**

为什么：证书文件换新后，旧进程仍持有旧证书；静态 Pod 要重新加载，嵌入 kubeconfig 的客户端证书也要更新，否则 kubectl 依旧报错。

```bash
kubeadm certs renew all
# 预期：所有由 kubeadm 管理的证书续期到新的有效期；CA 本身不在 renew 范围内
```

```bash
# 静态 Pod（apiserver、controller-manager、scheduler、etcd）通过移出再移回清单触发重建
mv /etc/kubernetes/manifests/kube-apiserver.yaml /tmp/
sleep 20
mv /tmp/kube-apiserver.yaml /etc/kubernetes/manifests/
# 预期：apiserver 容器重建后加载新证书；其余静态 Pod 同样处理
systemctl restart kubelet
# 预期：kubelet 重载配置；再核对 ~/.kube/config 内嵌证书是否需要同步更新
```

偏差排查：renew 后 kubectl 仍报 certificate has expired，是 kubeconfig 内嵌证书未更新或进程未重载；只续了 apiserver 而漏 etcd、kubelet 客户端证书时，组件间仍然不通。

**Step 4｜etcd 健康：成员状态、fsync 延迟、DB 大小与配额**

为什么：控制面变慢与只读往往先体现在 etcd；成员不健康、刷盘慢、配额将满都要提前发现。

```bash
ETCDCTL_API=3 etcdctl endpoint health --cluster \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
# 预期：每个成员均返回 is healthy；任一 unhealthy 先看该成员日志与磁盘
```

```bash
ETCDCTL_API=3 etcdctl endpoint status --cluster -w table \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
# 预期：列出各成员 DB 大小、leader 身份与 raft 状态；DB 大小接近配额要安排整理
ETCDCTL_API=3 etcdctl alarm list
# 预期：无 NOSPACE 告警；出现 NOSPACE 说明配额写满，集群进入只读
```

偏差排查：fsync 延迟偏高，先确认 etcd 在专用 SSD 上、未与高 IO 业务共盘；NOSPACE 后先瘦身或扩容配额，再解除 alarm。

**Step 5｜快照、碎片整理与恢复衔接**

为什么：大集群删除数据后空间不自动回收，定期 defrag；快照按节奏生成并异地存放，恢复流程按第 9 章执行。

```bash
ETCDCTL_API=3 etcdctl snapshot save /backup/etcd-$(date +%F).db \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key
# 预期：快照写入完成；再用 snapshot status 校验哈希与 revision
ETCDCTL_API=3 etcdctl defrag --command-timeout=30s
# 预期：碎片整理完成，DB 占用回落；在维护窗口逐成员执行，避免影响读写
```

偏差排查：备份了快照却从没恢复过，真出事时不知道怎么改 data-dir；恢复步骤、初始集群参数与验证项要在练习环境走过一次。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 日志全是 x509 certificate has expired | 某张集群证书到期 | `kubeadm certs check-expiration` 逐张核对到期日 |
| check-expiration 显示剩余天数为负 | 证书已过期，需续期并重建组件 | 先用 openssl 核对 notAfter，再执行 renew all |
| renew 后 kubectl 仍报证书过期 | kubeconfig 内嵌证书未更新或进程未重载 | 核对 ~/.kube/config 证书时间，重启对应组件 |
| 续期后组件间不通 | 只续了 apiserver，漏 etcd/kubelet 客户端证书 | 对比 check-expiration 清单，补齐未续的证书 |
| etcd 报 NOSPACE，写入全失败 | 配额写满，集群进入只读 | `etcdctl alarm list` 确认，瘦身或扩配额后解除 alarm |
| DB 大小持续上涨不回落 | 删除数据后碎片未整理 | 维护窗口逐成员 defrag，核对 status 中 DB 大小 |
| 成员 unhealthy 或 leader 频繁切换 | 磁盘慢、网络分区或成员数异常 | 看该成员日志与 fsync 延迟，核对成员数为奇数 |

## 四、五个坑

1. **没人监控证书到期天数**：没有剩余天数告警，到期当天 apiserver 拒绝所有连接，组件间握手全部失败。应在 60 天、30 天、7 天三档设告警，纳入例行巡检，而不是等全集群瘫了才翻日志。
2. **只续 apiserver 漏掉其它证书**：etcd-server、etcd-peer、apiserver-kubelet-client、front-proxy-client 任意一张没续，组件间往来就被拒。续期用 `renew all` 一次覆盖，再按 check-expiration 清单逐项确认有效期。
3. **续期后不重启、不重建组件**：证书文件换了，旧进程内存里仍是旧证书，握手照样失败。静态 Pod 要移出再移回清单触发重建，kubelet 与 apiserver 重载后再验证连通性。
4. **kubeconfig 内嵌证书不更新**：管理员本地 `~/.kube/config` 里嵌着客户端证书，文件换新后旧 kubeconfig 依旧报过期。续期后要同步更新 kubeconfig，或从控制面重新拷贝 admin.conf。
5. **备了快照从没恢复演练**：快照存在但没走过 restore，真出事时 data-dir、初始集群参数、启动参数怎么改都不熟。恢复流程要在练习环境完整跑一次，核对节点、Pod 与 Service 回到快照时点。

## 五、检查清单

```text
[ ] 会用 kubeadm certs check-expiration 批量查看证书到期与剩余天数
[ ] 会用 openssl x509 -enddate 单独核对某张证书的 notAfter
[ ] 知道 renew all 不更新 CA，CA 到期无法续签、只能重建集群
[ ] 续期后会重建静态 Pod、重启 kubelet，并核对 kubeconfig 内嵌证书
[ ] 会用 endpoint health 与 endpoint status 核对成员健康、DB 大小与 leader
[ ] 会看 fsync 延迟，确认 etcd 在专用 SSD 上且未与高 IO 业务共盘
[ ] 认识 NOSPACE 告警表现：读取正常、写入全失败，先瘦身或扩配额再解除
[ ] 快照按节奏生成并异地存放，在练习环境走过一次恢复演练
```
