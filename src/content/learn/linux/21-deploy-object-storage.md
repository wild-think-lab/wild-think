---
title: 第 21 章 · 部署对象存储：MinIO 单机与分布式
module: 进阶篇
summary: 起单机 MinIO，走通 mc 建桶上传下载链路，分清扁平 key、纠删码与预签名边界。
minutes: 55
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

### 本章专属：minio 与 mc 这两个命令从哪来

**MinIO 不在系统源里**，`dnf install minio` 装不到。必须从官方下载二进制，或者用容器。三种情况对号入座：

**情况 1：裸机 + 二进制（本章主线，推荐）**

```bash
# 服务端
sudo curl -L -o /usr/local/bin/minio \
  https://dl.min.io/server/minio/release/linux-amd64/minio
sudo chmod +x /usr/local/bin/minio
minio --version
# 预期：minio version RELEASE.2025-xx-xx...

# 客户端 mc
sudo curl -L -o /usr/local/bin/mc \
  https://dl.min.io/client/mc/release/linux-amd64/mc
sudo chmod +x /usr/local/bin/mc
mc --version
```

**内网出不去？** 在能上网的机器上下载，`scp` 到目标机 `/usr/local/bin/`，再 `chmod +x`。

**情况 2：裸机 + systemd 托管（做完实验后想常驻）**

```bash
sudo useradd -r -s /sbin/nologin minio-user
sudo mkdir -p /data/minio && sudo chown -R minio-user:minio-user /data/minio
sudo tee /etc/systemd/system/minio.service >/dev/null <<'EOF'
[Unit]
Description=MinIO
After=network.target
[Service]
User=minio-user
Environment="MINIO_ROOT_USER=admin"
Environment="MINIO_ROOT_PASSWORD=ChangeMe-2026"
ExecStart=/usr/local/bin/minio server /data/minio --address ":9000" --console-address ":9001"
Restart=always
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now minio
systemctl status minio --no-pager | head -5
```

**情况 3：已有 Docker（不装二进制）**

```bash
docker run -d --name minio -p 9000:9000 -p 9001:9001 \
  -v /data/minio:/data \
  -e MINIO_ROOT_USER=admin -e MINIO_ROOT_PASSWORD='ChangeMe-2026' \
  minio/minio server /data --console-address ":9001"
docker logs --tail 10 minio
# 预期：API: http://...:9000  WebUI: http://...:9001
```

**mnemonic**：三种情况只是"命令怎么被启动"不同，后面的 `mc` 操作、建桶、上传下载完全一样。

## 一、先弄懂它是什么

把对象存储想成一间只收包裹的收发室：每个包裹（对象）用一个唯一编号（key）投递，里面可以放图片、安装包、日志归档，不关心目录层级，也不支持像文件系统那样随机改写文件内容。MinIO 是兼容 S3 接口的对象存储，既能单机跑在一块盘上做测试与小规模存档，也能多节点多盘组成分布式集群，靠纠删码把数据打散冗余，扛住部分节点或磁盘故障。本章讲单机与分布式的部署差异、客户端建桶与上传下载、版本控制与生命周期、健康检查与自愈，以及反代、大文件分片和 S3 兼容边界。桶的内部路径仍由 key 决定，传统目录式权限模型不要硬套过来。

### 对象存储与扁平 key

对象存储没有文件系统的目录与 inode 概念，数据以对象为单位存放在桶（bucket）里，对象 key 可以带斜杠模拟目录，例如 `photos/2026/a.jpg`，但斜杠只是名字的一部分，不是真实目录层级。上传一次产生一个新对象或覆盖同 key 对象，追加、随机改写字节这类操作要靠整体重传。桶名全局唯一、跨主机可寻址，权限围绕桶与 key 前缀设置，而不是宿主目录属主与属组。

### 单机与分布式纠删码

单机 MinIO 把数据写到本机磁盘，部署简单、占用少，但磁盘或主机损坏时数据随之丢失，适合测试、缓存与非核心存档。分布式模式把多节点的多块盘组成一个池子，按纠删码把对象切成数据块与校验块分散到不同节点，容忍若干块盘或节点失效后仍能读写。`MINIO_VOLUMES` 用一组 `http://节点:端口/盘路径` 声明所有卷，节点数与盘数对称；纠删码冗余度由数据盘与校验盘配置决定，节点越少、盘越少，可容忍的故障数越低。

### mc 客户端与别名

`mc` 是 MinIO 的命令行客户端，用法风格接近 ls、cp、mirror。连接目标前先用 `mc alias set` 给一套端点、AccessKey、SecretKey 起别名，之后命令都用别名指代目标，不在命令行明文写密钥。别名保存于本地配置文件；`mc admin` 用于集群管理，普通读写用 `mc` 本体。换环境或换密钥时先核对别名指向的端点是否正确，再执行建桶、上传等动作。

### 桶策略与访问控制

桶是否允许公开读取、哪些前缀可读可写，由桶策略（policy）控制。策略可以设为私有、公共只读、公共读写，或自定义 JSON 授权规则，绑定到用户或前缀。预签名 URL 由持有密钥一方生成，带过期时间，拿到链接的人在有效期内可直接访问，无需暴露长期密钥。跨域、上传大小限制等另在桶配置与服务端设置里调整；权限收缩时先确认策略没有残留公共只读条目。

### 版本控制与生命周期

开启版本控制后，同 key 对象的每次覆盖或删除都会保留历史版本，误删可回滚到旧版本，代价是占用成倍增长的存储。生命周期规则按前缀或天数自动把对象转冷存储、过期删除或清退旧版本，用来控制堆积的历史版本与归档成本。规则先匹配前缀再执行动作；没配生命周期，历史版本会一直堆积，最终把盘写满。版本控制与删除标记配合：删除对象只是加一个删除标记，旧版本仍在，需要明确清退才释放空间。

### 健康检查与自愈 heal

`mc admin info` 汇总集群节点、磁盘、容量与在线状态，是上线后先看的一眼。`mc admin heal` 扫描并修复因节点掉线、磁盘故障造成的不一致，把缺失或损坏的块按校验块补齐。heal 是后台自愈动作，跑完前后对比 info 里的健康盘数；节点长期离线后重新加入，要先触发或观察 heal 是否把数据补齐。健康状态异常时先看是单盘掉线还是整节点不可达，再决定是否扩盘、换节点。

## 二、动手：单机起 MinIO 并用 mc 走通全链路

1. 起一个单机实例，记下访问密钥与控制台入口：

单机只用于验证链路，数据不具备冗余；生产存档要上分布式集群。

```bash
mkdir -p /data/minio
minio server /data/minio \
  --address ":9000" --console-address ":9001"
# 预期：9000 提供 S3 API，9001 是控制台；初始密钥在启动日志或环境变量中
```

```bash
export MINIO_ROOT_USER=admin
export MINIO_ROOT_PASSWORD='ChangeMe-2026'
```

服务起来后先 curl 健康端点，确认进程在监听；再登录控制台核对桶列表，而不是直接拿客户端连。

2. 配置 mc 别名，建桶并完成上传下载：

别名绑定端点与密钥，后续命令只写别名，避免命令行泄露长期凭据。

```bash
mc alias set local http://127.0.0.1:9000 admin 'ChangeMe-2026'
mc mb local/demo-bucket
# 预期：桶创建成功；重复 mb 会报已存在
mc cp ./photo.jpg local/demo-bucket/photos/photo.jpg
mc ls local/demo-bucket/photos/
# 预期：列出对象与大小；mc stat 看对象元数据与版本
```

上传下载走 S3 API 端口 9000，不要把控制台 9001 当成数据端口；大文件先分片还是直接传，取决于客户端与代理配置。

3. 配桶策略、版本控制与生命周期：

私有桶默认不可匿名访问；公开只读要明确放策略，误开公共读写会把内部存档暴露出去。

```bash
mc anonymous set download local/demo-bucket
# 预期：匿名可列前缀读取；mc anonymous set none 收回
mc version enable local/demo-bucket
# 预期：同 key 覆盖与删除保留历史版本
mc ilm rule add --prefix photos/ --expire-days 90 local/demo-bucket
# 预期：90 天前对象进入过期清理；旧版本另配规则清退
```

版本控制开启前已有的对象不补历史；生命周期只作用于规则生效后匹配的对象，上线前核对前缀与天数是否符合留存要求。

4. 看集群健康并跑一次 heal，再规划分布式部署：

单机看磁盘占用即可；分布式先确认所有节点卷在线，再执行自愈。

```bash
mc admin info local
# 预期：列出节点、磁盘与容量；掉线盘会标红
mc admin heal local/demo-bucket --recursive
# 预期：扫描修复不一致；跑完再 info 对比健康盘数
```

四节点分布式用 `MINIO_VOLUMES` 声明每节点盘路径，例如 `http://node1/data http://node2/data http://node3/data http://node4/data`；纠删码容忍度与盘数绑定，扩容要在所有节点同步加盘，不能只给单点加盘。反向代理置于 MinIO 前面时要保留客户端 IP、放行大请求体与分片上传，超时按大文件传输调高。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| mc 连不上端点 | 端口写错、防火墙或别名端点指向错 | mc alias list 核对地址，curl 9000 健康端点 |
| 上传报 AccessDenied | 密钥无权限或桶策略未授权 | 核对 AccessKey 策略，查桶匿名与自定义策略 |
| 匿名能列全部对象 | 桶误设公共读写或公共列表 | mc anonymous get 读策略，收紧为 none 或 download |
| 磁盘被历史版本写满 | 开版本控制但未配生命周期 | mc version info，查 ilm 规则与旧版本堆积 |
| 分布式节点掉线后对象读失败 | 故障数超过纠删码容忍度 | mc admin info 看离线节点与盘数，评估冗余余量 |
| heal 后仍有损坏对象 | 校验块也已损坏或副本不足 | 看 heal 报告，核对离线节点是否补齐数据 |
| 大文件经反代中断 | 代理请求体限制、超时或分片未放开 | 查反代 client_max_body_size 与超时，确认分片开关 |

## 四、五个坑

1. **单机当生产存档用**
   现象：主机或磁盘损坏后对象全部丢失，无法找回。
   原因：单机没有冗余，数据只写本机一块盘。
   怎么避免：核心存档上分布式纠删码集群，单机只做测试与可重建缓存。

2. **命令行明文携带长期密钥**
   现象：历史命令或脚本里留下 SecretKey，被翻到后可直接读写桶。
   原因：直接在 mc 命令参数里写密钥，没有走别名或环境变量。
   怎么避免：用 mc alias set 存凭据，密钥放环境变量或受控配置文件，并定期轮换。

3. **桶策略放得过松**
   现象：内部图片与归档被匿名列举、下载。
   原因：为图方便设了公共读写，或测试策略上线后没收紧。
   怎么避免：默认私有，公开只读按前缀单独授权，上线前逐条核对匿名策略。

4. **开版本控制却不管生命周期**
   现象：覆盖几次后桶容量成倍上涨，旧版本无人清理。
   原因：版本保留无上限，也没配旧版本过期规则。
   怎么避免：开启版本控制同时配 ilm 清退旧版本与过期对象，定期看容量增长。

5. **分布式节点与盘数不对称**
   现象：纠删码冗余计算异常，扩容后部分卷不参与池子。
   原因：各节点盘数不一致，或只给单个节点加盘。
   怎么避免：节点与盘数保持对称，扩容在所有节点同步进行，扩容后 info 核对卷数。

## 五、检查清单

1. [ ] 说清对象存储扁平 key 与文件系统目录的差别，知道不支持随机改写
2. [ ] 能区分单机与分布式纠删码的冗余能力与适用场景
3. [ ] 会用 mc alias set 绑定端点与密钥，命令里不写明文 SecretKey
4. [ ] 会建桶、上传下载，核对数据端口与控制台端口不混用
5. [ ] 会查并设置桶匿名策略，默认私有，公开只读按前缀授权
6. [ ] 认识版本控制对容量的影响，会为旧版本配生命周期规则
7. [ ] 会用 mc admin info 看节点磁盘健康，用 heal 扫描修复不一致
8. [ ] 知道分布式 MINIO_VOLUMES 的声明方式与节点盘数对称要求
9. [ ] 规划反代时记得放行大请求体、调高超时并保留客户端 IP
10. [ ] 能列出预签名 URL、分片上传与 S3 兼容边界的注意点
