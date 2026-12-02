---
title: 第 21 章 · 部署对象存储：MinIO 单机与分布式
module: 进阶篇
summary: 起单机 MinIO，走通 mc 建桶上传下载链路，分清扁平 key、纠删码与预签名边界。
minutes: 55
---

## 一、先弄懂它是什么

把对象存储想成大型快递集散中心：每个包裹贴一个唯一单号，工作人员按单号整包存取，仓库里不分第几层抽屉、第几格；文件系统则像家里的抽屉柜，路径一层层嵌套，找文件要顺着目录一级级走。

一句话定义：MinIO 是一款兼容 S3 协议的对象存储服务端，应用通过 HTTP API 把数据当成对象整存整取。边界：它不提供磁盘挂载目录，不做数据库式的随机改写，也没有真实的目录树；需要追加写、文件锁、随机改局部内容的场景不该用它。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 桶（Bucket） | 对象的顶层命名空间，策略与配额都挂在桶上，桶名在同一套服务内唯一 |
| 对象（Object） | 一次写入的最小单位，由键、数据本体与元数据组成，整存整取 |
| 键（Key） | 对象在桶内的唯一标识；键里可以带斜杠，但斜杠只是前缀，不是真目录 |
| 前缀（Prefix） | 键名开头的一段路径式字符串，用来模拟文件夹和做批量列举 |
| 纠删码（Erasure Code） | 把对象切成数据块加校验块，坏几块仍能重建；空间利用率高于多副本 |
| 多副本（Replication） | 一份数据原样存多份，恢复快但空间浪费大，常见三副本 |
| Access Key / Secret Key | 调用 API 的一对凭据；应用必须用独立子账号密钥，不碰 root |
| 预签名 URL | 服务端按密钥算出的临时访问链接，带过期时间，适合前端直传直下 |
| 生命周期（ILM） | 按规则自动过期删除或转储旧对象；不配规则桶只会一直涨 |
| S3 兼容 | 遵守 S3 协议的 API 与鉴权方式；同类 SDK 改一个 endpoint 即可对接 |

要特别分清对象存储和文件系统的差别：文件系统里目录是真实存在的节点，能进入、能在目录上锁；对象存储里只有桶和扁平的键，控制台看到的文件夹只是键名前缀，列举是前缀匹配，不是目录遍历。一次写入的对象不能只改其中几字节，更新就是整对象重写。

## 二、动手：单机起 MinIO 并用 mc 走通全链路

**Step 1｜确认前提：磁盘、端口、时钟先查清**

为什么：对象存储把数据全落在数据目录，盘要独立、容量留足；9000 是 API 端口、9001 是控制台端口；S3 签名对时间敏感，时钟偏移会直接签名失败。

```bash
df -h /data
# 预期：数据目录所在盘剩余空间充足，建议独立挂盘，不要挤在系统盘
ss -lntu | grep -E ':9000|:9001'
# 预期：无输出，两个端口没被别的服务占住
chronyc tracking
# 预期：System time offset 在毫秒级；偏移过大先对齐时钟再启动服务
```

偏差排查：端口被占先 `systemctl list-units` 找占用进程；时钟偏移大于几秒，先修 chronyd，否则后面签名会报 `SignatureDoesNotMatch`。

**Step 2｜起单机 MinIO，交给 systemd 托管**

为什么：前台跑断了进程就没了；用 systemd 托管才能开机自启、崩溃拉起、日志进 journal。MinIO 二进制与 mc 客户端在本机已下载，放到 `/usr/local/bin` 即可，不需要联网拉取。

```bash
sudo install -d -m 755 /data/minio
# 本机已下载 minio 与 mc 二进制，放入 PATH 并赋可执行权限
sudo install -m 755 minio /usr/local/bin/minio
sudo install -m 755 mc /usr/local/bin/mc
```

```ini
# /etc/systemd/system/minio.service
[Unit]
Description=MinIO Object Storage
After=network.target

[Service]
Environment="MINIO_ROOT_USER=admin"
Environment="MINIO_ROOT_PASSWORD=<强密码>"
Environment="MINIO_VOLUMES=/data/minio"
WorkingDirectory=/data/minio
ExecStart=/usr/local/bin/minio server /data/minio --console-address ":9001"
Restart=always

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now minio
# 预期：active (running)；ss -lntu 能看到 9000 与 9001 都在监听
sudo systemctl status minio
```

偏差排查：起不来先看 `journalctl -u minio -e`；root 用户名少于 3 位、密码少于 8 位会被拒绝启动；数据目录权限不对会报权限相关错误。

**Step 3｜mc 配别名，建桶并走通上传、列举、下载**

为什么：`mc` 是命令行客户端，先 `alias set` 把服务端地址与密钥记成一个短名，之后所有命令都用这个别名操作；先建桶，再传对象、列对象、下载回来核对。

```bash
mc alias set local http://127.0.0.1:9000 admin '<强密码>'
# 预期：打印 Added `local`，包含服务端地址与访问密钥信息
mc mb local/backup
# 预期：Bucket created successfully；桶名小写、只能含连字符，不能用下划线或大写
echo "hello object storage" > /tmp/a.txt
mc cp /tmp/a.txt local/backup/a.txt
# 预期：显示上传进度与对象大小，写入 backup 桶的 a.txt 键
mc ls local/backup
# 预期：列出 a.txt 及其大小、时间；前缀模拟的文件夹在这里只是键名前缀
mc cp local/backup/a.txt /tmp/a-copy.txt
# 预期：对象下载回 /tmp/a-copy.txt，diff 两个文件内容一致
```

偏差排查：`mc ls` 看不到对象，先核对桶名与键前缀是否拼对；上传返回 403 是凭据或策略问题；连不上先回到 Step 1 查端口与防火墙。

**Step 4｜定访问策略，签发预签名 URL**

为什么：桶默认私有最安全；公开桶会被全网扫到下载。需要临时分享时不直接公开桶，而是签一个带过期时间的预签名链接，过期自动失效。应用接入一律用独立 Access Key，按桶和前缀限权，不拿 root 密钥进业务代码。

```bash
mc anonymous set none local/backup
# 预期：桶保持私有，匿名访问被拒绝，这是生产默认姿势
mc share download local/backup/a.txt --expire 1h
# 预期：输出一条带签名参数的临时下载链接，1h 后失效，别长期贴到前端页面
mc admin user add local app '<强密码>'
# 预期：新建独立子账号 app；后续用它的 Access/Secret 对接应用
```

偏差排查：链接打不开，先看本机时钟是否偏移导致签名过期判断错误；过期参数用 `1h`、`30m` 这类写法；桶被设成 download/public 后任何人可列可下，是最常见的泄密入口，改回 `none`。

**Step 5｜故意弄坏一次：把桶名写错，读懂报错**

为什么：新手最容易把键前缀当成真实目录，以为 `mc ls local/backup` 能列出子目录；亲手写错一次桶名，看清 `NoSuchBucket` 这类报错长什么样。

```bash
mc ls local/backupp
# 预期：报 NoSuchBucket 或桶不存在类错误，说明别名或桶名拼错，而不是数据丢了
mc ls local/backup/
# 预期：回到正确桶名后对象重新可见；前缀不匹配时列举结果为空，不代表对象被删
```

偏差排查：报错先分清是桶不存在还是前缀不匹配；前者查桶名拼写，后者查键名前缀；确认数据是否还在，用 `mc ls --recursive local/backup` 全量列一遍。

对外暴露与备份升级：生产对外提供服务时，9000 API 前面应挂 TLS 终止走 HTTPS，9001 控制台不直接暴露公网；备份用 `mc mirror` 把桶同步到另一套留存，升级前先停服务、备份数据目录与配置，按版本路径逐级升级，不跨大版本跳。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 上传或下载报 `SignatureDoesNotMatch` | 本机时钟偏移过大，签名时间与服务端对不上 | `chronyc tracking` 看 offset，对齐时钟后重试 |
| mc 或控制台返回 AccessDenied / 403 | 凭据错、子账号无对应桶权限，或桶策略没收敛 | `mc alias list` 核对别名密钥，`mc anonymous get local/backup` 看策略 |
| `mc ls` 列表为空，但对象明明传过 | 前缀拼错，列举只做前缀匹配，不是目录遍历 | `mc ls --recursive local/backup` 全量列，核对键名 |
| 能看列表却下载返回 403 | 只授了 ListBucket，没授 GetObject | 回策略核对读权限，子账号按桶/前缀补 GetObject |
| 写入几秒后失败，对象读还正常 | 数据盘写满，水位越过上限拒绝写入 | `df -h /data/minio`，`mc admin info local` 看磁盘水位，先清理旧对象 |
| 大文件直传中途超时断开 | 未走分片上传，单次连接被网络抖动打断 | 用支持 multipart 的 SDK 分片上传，或检查链路超时与带宽 |
| 分布式节点拉起报纠删组配置不一致 | 各节点盘数、容量不一致，或用了会变的地址 | 核对 `mc admin info` 各节点磁盘数与容量，改用主机名而不是动态 IP |

## 四、五个坑

1. **把对象存储当成网盘目录用**：以为可以像 NFS 一样挂载上去直接改局部文件、追加写、重命名。后果是应用按文件系统语义操作时处处碰壁——对象存储的更新本质是整对象重写，rename 也是复制加删除；需要随机改写的场景应选文件存储或数据库。
2. **桶直接设成公开下载**：为了图省事让前端能访问图片，把桶匿名策略开成 public/download。后果是桶名一旦被扫到，里面的备份包、附件全部可被陌生人下载，是内网对象存储最常见的泄密原因；对外分享一律走预签名 URL，桶保持私有。
3. **业务代码里硬编码 root 密钥**：直接把 MinIO root 的 Access/Secret Key 写进应用配置或镜像。后果是任一应用泄漏就等于存储被全盘接管，无法按桶限权、也无法单独吊销。必须建独立子账号，按桶和前缀授最小权限，root 只留作管理。
4. **单机部署当高可用用**：只起一个单机实例就把重要备份放上去，认为存进去就安全。后果是这台机器磁盘损坏或系统盘重建，数据随单点一起丢；单机只适合练习与非关键数据，重要数据要么上纠删码分布式，要么 `mc mirror` 到另一套留存。
5. **不配生命周期与版本控制，桶只涨不清**：备份、日志归档源源不断写进来，既不开过期规则，也不做版本管理。后果是磁盘先写满，对象存储进入拒绝写入状态，旧对象误删也无法找回；按保留期配 ILM 过期规则，重要桶开版本控制并定期 mirror 到异地。

## 五、检查清单

```text
[ ] 数据目录独立挂盘，9000 API 与 9001 控制台端口占用已查清，时钟偏移在毫秒级
[ ] MinIO 由 systemd 托管，enable --now 后 active，status 与 ss 监听均正常
[ ] mc alias set 连通服务端，mc mb 建桶后完成 cp 上传、ls 列举、cp 下载并 diff 一致
[ ] 桶默认私有（anonymous none），分享走带过期时间的预签名 URL，未把桶公开
[ ] 应用使用独立子账号密钥，按桶/前缀限权，root 密钥不进业务代码
[ ] 说清纠删码与多副本的空间利用率和容错取舍，分布式节点盘数容量一致
[ ] 配了生命周期过期规则，重要桶开版本控制，并有异地 mirror 留存
[ ] 磁盘水位有 80% 告警，知道 NoSuchBucket 与前缀不匹配两类报错的区别
```
