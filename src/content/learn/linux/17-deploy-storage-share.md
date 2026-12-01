---
title: 第 17 章 · 文件共享与备份：Samba / NFS / rsync
module: 熟练篇
summary: 搭建 Samba 与 NFS 共享目录，用 rsync 增量备份，掌握权限映射与备份原则。
minutes: 45
---

## 一、先弄懂它是什么

把共享目录想成办公室里的公共资料架：同事随时放文件、取文件，但隔壁 Windows 工位和隔壁 Linux 工位说的是两套"文件归属语言"；备份则是下班前把资料复印一份，存到离办公室不近的柜子里，原件出事时还能补回来。

一句话定义：Samba 走 SMB 协议给 Windows 提供共享目录，NFS 给 Linux/Unix 之间挂载远端目录，rsync 走 ssh 通道只同步变化的文件块做增量备份。边界：本章只做内网共享与跨机备份，不替代 NAS 阵列、对象存储这类集中存储，也不负责完整的权限审计平台。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| Samba | 实现 SMB/CIFS 协议的服务端软件，Windows 能像访问网上邻居一样打开它的共享 |
| NFS | Linux/Unix 之间使用的网络文件系统，客户端把远端目录挂到本地路径下使用 |
| exports | NFS 服务端的共享清单 `/etc/exports`，每行写共享路径、来源网段与挂载选项 |
| root_squash | NFS 默认把客户端 root 映射成 nobody 的安全机制；改成 `no_root_squash` 则不做降级 |
| rsync | 基于滚动校验和的增量同步工具，默认走 ssh，只传变化的块并保留权限与时间属性 |
| setgid | 目录置位后，其内新建文件继承目录属组；共享目录用它统一组权限 |
| 3-2-1 备份 | 三份副本、两种介质、一份异地的备份原则；没做过恢复验证的备份不算数 |

## 二、动手：从建目录到跑通第一条备份

**Step 1｜确认前提：装包、建共享根目录、看清端口占用**

为什么：先把服务端软件装好、目录与属组建好，再确认 2049（NFS）、445（Samba）没被别的服务占住，避免配完冲突。

```bash
# CentOS/Rocky 用 dnf；Debian/Ubuntu 把 dnf 换成 apt
sudo dnf install -y nfs-utils samba rsync
sudo mkdir -p /data/shared
sudo groupadd staff 2>/dev/null || true
sudo chgrp staff /data/shared
sudo chmod 2770 /data/shared
# 预期：ls -ld /data/shared 显示属组 staff、权限位 drwxr-s---；ss -lntu 里 2049、445 无占用
```

偏差排查：包名在不同发行版略有差别，装不上先换软件源；目录权限位里没有 `s`，说明 setgid 没置上，重跑 `chmod 2770`。

**Step 2｜配 NFS 服务端，导出共享并从客户端挂上**

为什么：NFS 服务端靠 `/etc/exports` 声明"哪个目录、给哪个网段、什么权限"；改完必须重新导出表，客户端才能看到。

```conf
# /etc/exports
/data/shared 192.0.2.0/24(rw,sync,no_subtree_check,root_squash)
```

```bash
sudo exportfs -ra
# 预期：重新读取导出表，无报错；-r 重读全部、-a 导出全部条目
sudo systemctl enable --now nfs-server
sudo showmount -e 127.0.0.1
# 预期：列出 /data/shared 与允许网段 192.0.2.0/24
```

客户端挂载与开机持久化：

```bash
sudo mkdir -p /mnt/shared
sudo mount -t nfs 192.0.2.10:/data/shared /mnt/shared
# 预期：df -h 能看到该挂载；在目录里建一个测试文件，服务端侧能看到即双向可写
```

```text
# /etc/fstab 持久化条目（开机自动挂）
192.0.2.10:/data/shared /mnt/shared nfs defaults,soft,timeo=10,_netdev 0 0
```

偏差排查：`showmount -e` 为空，说明 `exportfs -ra` 没跑或网段写错；挂载卡住，先查防火墙是否放行 2049/tcp，再看 fstab 是否漏写 `_netdev`（网络没就绪就挂会拖慢开机）。`root_squash` 是安全默认：客户端 root 会被映射成 nobody，不要为了"能写"直接改成 `no_root_squash`，那等于把服务端共享目录的改写权交给客户端 root。

**Step 3｜配 Samba 共享，先校验配置再开服务**

为什么：Windows 客户端走账号密码认证；共享段按组授权，目录用 setgid 让新建文件继承属组。配置写完先用 `testparm` 做语法校验，不要直接重启服务。

```conf
# /etc/samba/smb.conf 尾部追加
[global]
   workgroup = CORP
   security = user
   map to guest = never

[shared]
   path = /data/shared
   valid users = @staff
   writable = yes
   create mask = 0660
   directory mask = 2770
```

```bash
sudo smbpasswd -a alice
# 预期：交互设置 Samba 密码；alice 必须是系统已有账号，且已加入 staff 组
sudo testparm
# 预期：打印解析后的完整配置，无 bad option 之类报错；有报错先按行号修
sudo systemctl enable --now smb nmb
smbclient -L 127.0.0.1 -U alice
# 预期：共享列表里出现 shared
```

偏差排查：能连上但写不进去，先查目录属组与权限，再查 SELinux 是否拦截（`ausearch -m avc -ts recent`）；`smbpasswd -a` 报用户不存在，先在系统里建账号并加入 staff 组。

**Step 4｜用 rsync 做增量备份，先演练再实跑**

为什么：`--delete` 会让目标目录与源严格一致，误删风险高；第一次必须带 `--dry-run` 只看清单，确认无误再去掉演练参数。rsync 默认走 ssh，依赖客户端到目标机的 ssh 密钥或密码登录。

```bash
# 演练：只输出将要传输与删除的文件清单，不落地
rsync -av --delete --dry-run --exclude='cache/' /data/app/ backup@192.0.2.20:/backup/app/
# 预期：清单里没有误删目标侧独有文件；确认路径与排除项后再去掉 --dry-run
rsync -av --delete --exclude='cache/' /data/app/ backup@192.0.2.20:/backup/app/
```

参数分工：`-a` 归档模式，保留权限、属主、时间与软链接；`-v` 输出明细；`--delete` 删除目标侧源里已不存在的文件；`--exclude` 排除不需要备份的目录。

用硬链接快照做多版本备份：未变化的文件与上一版共享同一个 inode，只占变化部分的空间。

```bash
rsync -av --link-dest=/backup/app/last /data/app/ /backup/app/$(date +%F)/
ln -sfn /backup/app/$(date +%F) /backup/app/last
# 预期：/backup/app/ 下按日期生成目录，last 软链接指向最新一版；旧版本按期清理
```

**Step 5｜故意弄坏一次：改 exports 不重新导出，观察现象**

为什么：很多新手以为改完配置文件就生效，NFS 必须显式重新导出；亲手复现一次"配置改了却不生效"，下次才记得补这一步。

```bash
echo '/data/shared 198.51.100.0/24(rw,sync)' | sudo tee -a /etc/exports
sudo showmount -e 127.0.0.1
# 预期：新网段 198.51.100.0/24 没出现，说明文件改了不等于生效
sudo exportfs -ra
sudo showmount -e 127.0.0.1
# 预期：新网段出现在导出列表里
```

偏差排查：如果加了网段仍看不到，检查 exports 行的括号内选项是否拼写正确、网段写法是否为 `网段/前缀`；改完一行就跑一次 `exportfs -ra`，不要攒到最后一起 reload。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的根因，右边是先敲的命令或先查的检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `showmount -e 192.0.2.10` 空列表或 access denied | exports 未生效、来源网段不匹配，或 2049 被防火墙拦 | 服务端跑 `exportfs -ra`，`ss -lntu \| grep 2049`，核对 exports 网段 |
| 挂载成功但新建文件提示 Permission denied | 目录属主/属组不对，或 SELinux 拦截写入 | `ls -ld /data/shared`、`id` 查当前用户，`ausearch -m avc -ts recent` |
| Samba 里文件属主显示成陌生名字 | 两端 uid/gid 不一致，账号没加入 staff 组 | `id alice` 比对服务端与客户端，核对 `valid users = @staff` |
| rsync 演练阶段就列出大量 deleting | 目标目录与源不一致，`--delete` 将清掉差异文件 | 先带 `--dry-run` 读清单，确认源/目标路径无误再去掉演练参数 |
| NFS 下 root 创建文件被拒 | root_squash 把 root 映射成 nobody，属安全默认 | 不要改 no_root_squash；让应用改用普通用户运行 |
| 开机时 NFS 挂载卡住很久 | fstab 漏写 `_netdev`，网络未就绪就尝试挂载 | 核对 fstab 条目含 `defaults,soft,timeo=10,_netdev` |
| `testparm` 报 bad option 或行号错误 | smb.conf 选项拼写或缩进错误 | 按报错行号修，改完重跑 `testparm`，通过后再重启 smb |

## 四、五个坑

1. **共享目录直接 chmod 777**：图省事把目录放开成任何人可读写，认为"这样大家都能用"。后果是匿名连接、弱口令账号和被植入的程序都能读写这个目录，它会成为勒索软件最喜欢的目标；正确做法是按组授权，目录用 `2770`，文件用 `0660`。
2. **图省事开 no_root_squash**：客户端 root 写不进去，就把服务端改成 `no_root_squash` 取消降级。后果是任何能挂上共享的机器，其 root 都能直接改写服务端目录里的文件，安全边界被拆掉；root 写不了是设计行为，应用应改用普通用户跑。
3. **用 cp -r 当备份**：觉得复制一份就算备份，每次全量拷目录。后果是全量拷贝速度慢、磁盘涨得快，且 `cp` 不保留硬链接与完整属性，恢复时权限、时间戳对不上；备份一律用 rsync 或 tar，并保留属性。
4. **备份做完从不恢复验证**：按计划跑了备份就以为万事大吉，从不试一次解开恢复。后果是真出事时才发现备份文件损坏、路径不对或根本没包含关键数据；3-2-1 原则里必须加一条定期恢复演练，没验证过的备份等于没有。
5. **fstab 挂 NFS 漏写 _netdev**：只写了 `defaults` 就挂上网络目录。后果是开机时网络还没就绪就尝试挂载，机器卡在挂载超时界面很久；网络文件系统的 fstab 条目必须带 `_netdev`，并配 `soft` 与 `timeo` 避免硬挂死。

## 五、检查清单

```text
[ ] 装包后 NFS 与 Samba 服务能起来，showmount -e 与 testparm 校验都通过
[ ] NFS 共享只对 192.0.2.0/24 这类内网网段开放，保留 root_squash，2049 端口已放行
[ ] 客户端 fstab 条目带 defaults,soft,timeo=10,_netdev，开机能自动挂上
[ ] Samba 走账号认证，valid users 按组授权，目录设了 setgid 2770
[ ] rsync 先 --dry-run 看过删除清单再实跑，--delete 对应的源/目标路径核对过
[ ] 备份符合 3-2-1：三份副本、两种介质、一份异地留存
[ ] 做过一次恢复演练，确认备份能解开、文件能还原到可用状态
[ ] 共享目录不是 777，权限按组最小化，并留有写入记录可查
```
