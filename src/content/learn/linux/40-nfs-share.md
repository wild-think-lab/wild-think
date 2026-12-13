---
title: 第 40 章 · NFS 共享存储：exports、挂载与 root_squash 的真实行为（手把手）
module: 进阶篇
summary: 先讲清 NFSv3 为什么要 rpcbind 而 NFSv4 只用 2049，再一步一步搭一个 NFS 服务端、在客户端挂载并写文件；然后用"root 写进去为什么变成 nobody"把 root_squash 讲透，最后用 autofs 做按需挂载，并给出客户端 hang 死的正确参数。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：NFS 是内核模块 + 用户态守护进程，装包即可；本章用一台机器自己挂自己（`127.0.0.1`）也能完整跑通，两台机器只是更真实。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y nfs-utils` | 推荐（服务端+客户端同一个包） |
| yum（CentOS 7） | `sudo yum install -y nfs-utils` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | 服务端 `sudo apt install -y nfs-kernel-server`；客户端 `sudo apt install -y nfs-common` | 推荐 |
| 内核自带 | 无需装包，但要有 `nfs` 模块 | 只适用于极小系统 |

先确认内核有 NFS 能力、且没有旧服务占着端口：

```bash
modinfo nfs 2>/dev/null | head -3 || echo "内核无 nfs 模块"
sudo ss -lntp | grep -E ':2049|:111' || echo "2049/111 空闲（正常）"
# 预期：打印 nfs 模块信息；端口为空说明没有旧 NFS 在跑
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 服务端包 | `nfs-utils` | `nfs-utils` | `nfs-kernel-server` |
| 客户端包 | `nfs-utils` | `nfs-utils` | `nfs-common` |
| 服务名 | `nfs-server`（含 `rpcbind`） | `nfs-server` | `nfs-kernel-server` + `rpcbind` |
| 配置 | `/etc/exports` | 同左 | 同左 |
| 防火墙（v3） | `firewall-cmd --add-service={nfs,rpc-bind,mountd}` | 同左 | `ufw allow from 网段 to any port nfs` + 111/20048 |
| 防火墙（v4） | 只需 2049/tcp | 只需 2049/tcp | 只需 2049/tcp |

> **EOL 坑**：CentOS 7 的内核 NFS 默认 `NFSv4.1`，但 `nfs-utils` 较老，`exportfs -v` 输出里看不到 `fsid=` 时，多目录导出可能撞 fsid 导致客户端挂载串目录——给每个导出显式写 `fsid=0/1/2`。Rocky 9 默认启用 `NFSv4.2`，`sec=sys` 之外还支持 `krb5`，但**要 Kerberos 才有意义**，没有 KDC 时不要乱加。Ubuntu 22.04 起 `nfs-kernel-server` 依赖 systemd 的 `nfs-server.service`，`/etc/exports` 改完不必重启，`exportfs -rav` 即可生效。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux（可再有一台客户端） | 能 `sudo` |
| 导出目录 | `/srv/nfs/watcher` |
| 客户端挂载点 | `/mnt/nfs-watcher` |
| 网段 | 本章示例 `10.10.0.0/24`，单机演练用 `127.0.0.1` |

```bash
ip -4 -o addr show scope global | awk '{print $2, $4}'
# 预期：打印本机网卡与 IPv4 地址，记下你要写进 exports 的网段
```

## 一、先弄懂：NFS 为什么"版本不同，端口不同"

### 一句话定位

```text
NFS = 网络文件系统，让远程目录像本地目录一样被读写（内核级，不是应用层网盘）
它不是"传文件"，而是"把文件系统调用转发到另一台机器"
```

### 版本与端口的关系（这是本章最该记住的表）

| 版本 | 需要的端口 | 还要 rpcbind 吗 | 特点 |
| --- | --- | --- | --- |
| NFSv3 | 2049/tcp+udp、111（rpcbind）、20048（mountd）、随机端口（statd/lockd） | **要** | 老，防火墙最难配 |
| NFSv4.0 | 只需 2049/tcp | 不要 | 有状态，兼容性好 |
| NFSv4.1/4.2 | 只需 2049/tcp | 不要 | 支持并行、会话、ACL，**生产首选** |

所以"防火墙只开 2049 却挂不上"这个经典故障，八成是客户端或服务端被强制成了 v3。

### exports 选项，逐个说人话

| 选项 | 含义 | 不加会怎样 |
| --- | --- | --- |
| `rw` | 可读写 | 默认只读 |
| `sync` | 写请求落盘后才回"成功" | `async` 快但掉电可能丢数据 |
| `root_squash` | 客户端的 root 被压成 `nobody` | 不加等于把服务端 root 交给别人 |
| `no_root_squash` | 保留 root（危险） | 只在对端完全可信时用 |
| `all_squash` | 所有用户都压成 `nobody` | 适合匿名只读共享 |
| `anonuid/anongid` | 指定压制后的 uid/gid | 默认 65534 |
| `no_subtree_check` | 不检查子目录，性能更好 | 新版默认已是它 |
| `fsid=N` | 给导出指定唯一标识 | 多目录导出时可能串目录 |

## 二、动手 A：服务端把目录导出

### 第 1 步：建目录、建属主

```bash
sudo mkdir -p /srv/nfs/watcher
sudo chown -R nobody:nobody /srv/nfs/watcher   # 配合 root_squash 的写法
sudo chmod 2777 /srv/nfs/watcher
ls -ld /srv/nfs/watcher
# 预期：drwxrwsrwx  nobody nobody
```

为什么属主给 `nobody`：默认 `root_squash` 下，客户端 root 到了服务端就是 `nobody`；目录归 `nobody` 才写得进去。想保留属主语义就用 `all_squash,anonuid=1001,anongid=1001` 指定固定身份。

### 第 2 步：写 exports（先备份）

```bash
sudo cp -a /etc/exports /etc/exports.bak.$(date +%F) 2>/dev/null || true
echo '/srv/nfs/watcher 10.10.0.0/24(rw,sync,root_squash,no_subtree_check,fsid=1)' | sudo tee -a /etc/exports
# 单机演练可临时加一行：/srv/nfs/watcher 127.0.0.1(rw,sync,root_squash,fsid=1)
sudo exportfs -rav
sudo exportfs -v
# 预期：exportfs -rav 打印 "exporting 10.10.0.0/24:/srv/nfs/watcher"；
#       exportfs -v 列出该目录与全部选项
```

**关键**：`/etc/exports` 只是"清单"，真正生效靠 `exportfs`。改完不 `exportfs -rav` 是新手的第一个坑。

### 第 3 步：起服务并确认端口

```bash
sudo systemctl enable --now nfs-server 2>/dev/null || sudo systemctl enable --now nfs-kernel-server
systemctl is-active nfs-server 2>/dev/null || systemctl is-active nfs-kernel-server
sudo ss -lntp | grep 2049
sudo rpcinfo -p localhost | grep -E 'nfs|mountd'
# 预期：active；2049 有 nfsd 监听；rpcinfo 列出 nfs 版本 3/4 与 mountd
```

### 第 4 步：放行防火墙

```bash
# NFSv4 只需 2049
sudo firewall-cmd --permanent --add-service=nfs && sudo firewall-cmd --reload
# 若必须支持 v3，再补 rpc-bind 与 mountd
sudo firewall-cmd --permanent --add-service=rpc-bind --add-service=mountd && sudo firewall-cmd --reload
sudo firewall-cmd --list-services
# 预期：列表含 nfs（以及 rpc-bind、mountd）
```

### 第 5 步：服务端自查（不碰客户端）

```bash
showmount -e localhost
# 预期：Export list for localhost: /srv/nfs/watcher 10.10.0.0/24
```

`showmount -e` 能列出但客户端挂不上，问题一定在"网络/防火墙/版本"，不在 `exports` 语法。

## 三、动手 B：客户端挂载并验证权限语义

### 第 6 步：挂载（指定版本，别让它自己猜）

```bash
sudo mkdir -p /mnt/nfs-watcher
sudo mount -t nfs -o vers=4.2 127.0.0.1:/srv/nfs/watcher /mnt/nfs-watcher
mount | grep nfs
# 预期：输出含 "type nfs4 (rw,relatime,vers=4.2,...)"
```

不写 `vers=` 时内核会先试 v4 再退回 v3，日志里一堆重试，出问题也难定位。**显式写版本**是排错的基本功。

### 第 7 步：读写并观察属主变化

```bash
echo "nfs probe" | sudo tee /mnt/nfs-watcher/root-write.txt
ls -ln /mnt/nfs-watcher/
# 预期：文件属主是 65534 65534（nobody），不是 root —— 这就是 root_squash 生效
touch /mnt/nfs-watcher/mizuno.txt && ls -ln /mnt/nfs-watcher/mizuno.txt
# 预期：普通用户创建的文件，属主保留自己的 uid（未被压制）
```

### 第 8 步：对比 no_root_squash（只在实验里做）

```bash
sudo sed -i 's/root_squash/no_root_squash/' /etc/exports
sudo exportfs -rav >/dev/null && sudo exportfs -v | grep -o 'no_root_squash'
sudo umount /mnt/nfs-watcher && sudo mount -t nfs -o vers=4.2 127.0.0.1:/srv/nfs/watcher /mnt/nfs-watcher
echo "as root" | sudo tee /mnt/nfs-watcher/root2.txt >/dev/null
ls -ln /mnt/nfs-watcher/root2.txt
# 预期：属主变成 0 0（root）——证明了 root_squash 到底在做什么
# 实验完改回 root_squash 并重新 exportfs，生产环境不要留 no_root_squash
```

### 第 9 步：写 fstab + autofs（按需挂载）

```bash
echo '127.0.0.1:/srv/nfs/watcher /mnt/nfs-watcher nfs vers=4.2,_netdev,soft,timeo=100,retrans=3 0 0' | sudo tee -a /etc/fstab
sudo umount /mnt/nfs-watcher && sudo mount -a && mount | grep -c nfs-watcher
# 预期：计数为 1

# autofs：用时才挂，服务端挂了也不会拖死开机
sudo dnf install -y autofs 2>/dev/null || sudo apt install -y autofs
echo '/-  /etc/auto.master.d/watcher.autofs' | sudo tee /etc/auto.master.d/watcher.autofs >/dev/null
echo '/mnt/auto-watcher  -vers=4.2,soft,timeo=100  127.0.0.1:/srv/nfs/watcher' | sudo tee /etc/auto.watcher >/dev/null
sudo systemctl enable --now autofs && ls /mnt/auto-watcher
# 预期：ls 触发挂载，能列出目录内容；mount | grep auto-watcher 出现对应条目
```

`soft,timeo=100,retrans=3` 是防止客户端 hang 的关键：默认 `hard` 会无限重试，服务端一挂，客户端 `ls` 卡死不可中断。

### 第 10 步：故意让服务端下线，观察两种挂载的差别

```bash
sudo systemctl stop nfs-server 2>/dev/null || sudo systemctl stop nfs-kernel-server
timeout 8 ls /mnt/nfs-watcher 2>&1 | head -3; echo "exit=$?"
# 预期：soft 挂载下最多 8 秒返回错误（exit 非 0），不会永久卡住
sudo systemctl start nfs-server 2>/dev/null || sudo systemctl start nfs-kernel-server
ls /mnt/nfs-watcher | head -3
# 预期：服务恢复后立即可用
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 导出清单 | `exportfs -v` | 列出目录与选项 |
| 服务在跑 | `systemctl is-active nfs-server` | `active` |
| 端口在听 | `ss -lntp \| grep 2049` | nfsd 监听 |
| 客户端可见 | `showmount -e 服务端IP` | 列出同一目录 |
| 挂载成功 | `mount \| grep nfs4` | 含 `vers=4.2` |
| 可写 | `echo x \| sudo tee 挂载点/t.txt` | 成功且属主为 nobody |
| 防卡死 | 停服务后 `timeout 8 ls 挂载点` | 有超时返回，不永久 hang |
| 自动挂载 | autofs 触发后 `mount \| grep auto` | 出现条目 |

## 五、五个坑（现象 → 原因 → 处置）

1. **`mount` 报 `access denied by server while mounting`**
   现象：`showmount -e` 能看到导出，客户端仍被拒。
   原因：客户端 IP 不在 `exports` 允许范围；或改完没 `exportfs -rav`；或客户端的出口 IP 与你想的不同（多网卡/NAT）。
   处置：`exportfs -v` 看实际生效范围；在服务端 `journalctl -u nfs-server -n 20` 看拒绝日志里记录的**真实来源 IP**。

2. **只开了 2049，NFSv3 客户端挂不上**
   现象：`rpcinfo -p` 显示 mountd 在随机端口，防火墙只放 2049。
   原因：v3 依赖 rpcbind(111) 与 mountd，且 mountd/statd 端口随机。
   处置：优先升级到 v4；必须用 v3 就固定端口——`/etc/nfs.conf` 里 `[mountd] port=20048`、`[statd] port=32765`，再放行。

3. **文件写进去属主全变 `nobody`，改不回来**
   现象：客户端 root 拷进去的文件，服务端看是 65534。
   原因：`root_squash` 默认生效——这是**安全特性不是 bug**。
   处置：要保留属主就 `no_root_squash`（仅内网可信）；要固定身份就 `all_squash,anonuid=1001,anongid=1001`。

4. **客户端 `ls` 卡死，`Ctrl+C` 都退不出来**
   现象：服务端重启或网络抖动后，客户端命令永久挂住。
   原因：默认 `hard` 挂载无限重试。
   处置：`soft,timeo=100,retrans=3`；已卡死的进程只能 `kill -9`，必要时 `umount -f -l` 强制懒卸载。

5. **两台客户端看到的目录内容不一致 / 挂错目录**
   现象：A 挂的是 `/srv/nfs/a`，B 挂出来却是 `/srv/nfs/b` 的内容。
   原因：多个导出没写 `fsid`，NFSv4 伪根下 fsid 冲突。
   处置：每个导出加唯一的 `fsid=1/2/3`，`exportfs -rav` 后重挂。

## 六、本章要点与练习

要点：

- v3 端口多、要 rpcbind；v4 只需 2049，生产优先 v4.2。
- `exports` 改完必须 `exportfs -rav`，否则等于没改。
- `root_squash` 是默认且应该保持的安全行为，属主给 `nobody` 是配套写法。
- 客户端一定显式写 `vers=`，并配 `soft,timeo` 防 hang。

练习：

1. 再做一次导出：`/srv/nfs/ro` 以 `ro,all_squash` 导出，验证客户端只能读。
2. 用 `nfsstat -m` 与 `mountstats` 观察一次读写的 RPC 统计，说清 `retrans`、`timeout` 各代表什么。
3. 把 `fsid` 故意写重复，复现"挂错目录"，再用 `exportfs -v` 找出冲突。
4. 对比 NFS 与 Samba：什么场景选 NFS（Linux 集群、数据库备份盘），什么场景选 Samba（Windows 客户端）？各写 3 条理由。
