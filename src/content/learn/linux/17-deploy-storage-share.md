---
title: 第 17 章 · 文件共享与备份：NFS / Samba / rsync 一步一步搭（手把手）
module: 熟练篇
summary: 从建目录、配 exports、放行防火墙到客户端挂载，把 NFS 与 Samba 各搭一遍，再用 rsync 做一次安全的增量备份。
minutes: 80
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

## 一、先弄懂：共享和备份是两件事

**共享是"开一扇窗"**：让别人隔着网络读写你机器上的目录。NFS 给 Linux 用，Samba 给 Windows/Mac 用，两者都是"目录 + 账号 + 权限 + 网络放行"四件套，缺一件就是"连得上但进不去"。

**备份是"留一条后路"**：把文件复制到别的地方，并且**验证过能拿回来**。rsync 只是搬运工具，搬运不等于备份。

**先分清三个容易混的概念**：

| 概念 | 是什么 | 常见误解 |
| --- | --- | --- |
| NFS | Linux 之间挂载共享目录，走 2049 端口 | 以为挂上就自动有写权限，其实受服务端导出选项与 UID 映射控制 |
| Samba | 用 SMB 协议共享给 Windows，走 445 端口 | 以为系统密码就是共享密码，其实要单独 `smbpasswd` |
| rsync | 增量同步工具，只传差异部分 | 以为加了 `--delete` 更"干净"，实际会删目标端文件 |

**权限问题的根源**：NFS 按 UID/GID 认人（不看用户名），Samba 按它自己的账号库认人。所以"文件明明 777 还是写不进去"通常不是权限位，而是 **SELinux 或导出选项**。

## 二、动手 A：NFS（Linux 对 Linux）

> 服务端 10.0.0.10，客户端 10.0.0.11。两端都装 `nfs-utils`。

### 第 1 步：服务端装包并建共享目录

```bash
dnf install -y nfs-utils
mkdir -p /srv/share
chown nobody:nobody /srv/share      # 允许匿名写入；只想给特定用户写就改成该用户
chmod 2775 /srv/share               # 2 是 setgid，新建文件继承目录属组
ls -ld /srv/share
# 预期：drwxrwsr-x ... nobody nobody ... /srv/share
```

### 第 2 步：写导出规则

```bash
cat > /etc/exports <<'EOF'
/srv/share 10.0.0.0/24(rw,sync,root_squash)
EOF
exportfs -rav
# 预期：exporting 10.0.0.0/24:/srv/share
exportfs -v
# 预期：列出刚才那条规则及实际生效的选项
```

`root_squash` 是默认且推荐：客户端 root 访问时被降权成 `nobody`，防止对方 root 直接改写你的文件。只有明确需要（比如备份服务器）才用 `no_root_squash`。

### 第 3 步：启动服务并放行防火墙

```bash
systemctl enable --now nfs-server
systemctl status nfs-server --no-pager | head -5
# 预期：active (running)
firewall-cmd --permanent --add-service=nfs --add-service=mountd --add-service=rpc-bind
firewall-cmd --reload
firewall-cmd --list-services
# 预期：含 nfs mountd rpc-bind
```

NFS 不只用一个端口：2049 是主端口，mountd 与 rpc-bind 是辅助服务，**只放 2049 会挂载失败**，这是最常见的坑。

### 第 4 步：客户端挂载并验证读写

```bash
dnf install -y nfs-utils
mkdir -p /mnt/share
mount -t nfs 10.0.0.10:/srv/share /mnt/share
# 预期：无输出即成功
mount | grep /mnt/share
# 预期：10.0.0.10:/srv/share on /mnt/share type nfs4 ...
touch /mnt/share/hello.txt && ls -l /mnt/share/hello.txt
# 预期：文件创建成功；Permission denied → 回服务端看导出选项与目录权限
```

### 第 5 步：写进 fstab，重启也能自动挂

```bash
echo '10.0.0.10:/srv/share /mnt/share nfs defaults,_netdev 0 0' >> /etc/fstab
mount -a
# 预期：无报错
```

`_netdev` 告诉系统"等网络就绪再挂"，不加会导致开机卡在挂载阶段进不了系统。

## 三、动手 B：Samba（给 Windows 用）

### 第 1 步：装包、建系统用户与共享目录

```bash
dnf install -y samba
useradd -M -s /sbin/nologin smbuser
mkdir -p /srv/smb/share && chown smbuser:smbuser /srv/smb/share
```

### 第 2 步：设 Samba 密码（和系统密码是两套）

```bash
smbpasswd -a smbuser
# 输入两次共享密码
pdbedit -L
# 预期：smbuser:1001:
```

### 第 3 步：写共享段

```bash
cp /etc/samba/smb.conf /etc/samba/smb.conf.bak
cat >> /etc/samba/smb.conf <<'EOF'

[share]
    path = /srv/smb/share
    valid users = smbuser
    read only = no
    browseable = yes
    create mask = 0664
    directory mask = 0775
EOF
testparm -s
# 预期：打印合并后的配置，没有 "Unknown parameter"
```

`testparm` 是 Samba 的 `nginx -t`：先校验再重启，别带着语法错重启。

### 第 4 步：SELinux 与防火墙（90% 的"能连不能写"）

```bash
getenforce
# 预期：Enforcing
semanage fcontext -a -t samba_share_t "/srv/smb/share(/.*)?"
restorecon -Rv /srv/smb/share
# 预期：重标 SELinux 上下文；没装 semanage 就先 dnf install -y policycoreutils-python-utils
setsebool -P samba_export_all_rw on
systemctl enable --now smb nmb
firewall-cmd --permanent --add-service=samba && firewall-cmd --reload
```

SELinux 默认不允许 Samba 读写任意目录，必须给它打 `samba_share_t` 标签或开布尔值，否则日志里是 `Permission denied` 而 `ls -l` 看着完全正常。

### 第 5 步：客户端验证

```bash
# Linux 客户端
mkdir -p /mnt/smb
mount -t cifs //10.0.0.10/share /mnt/smb -o username=smbuser,vers=3.0
# 预期：输入密码后挂载成功
touch /mnt/smb/test.txt && ls /mnt/smb
# Windows：资源管理器输入 \\10.0.0.10\share，用 smbuser 登录
```

## 四、动手 C：rsync 增量备份（先演练，再真跑）

### 第 1 步：先干跑一次，看清会动哪些文件

```bash
rsync -avn --delete /srv/share/ backup@10.0.0.20:/data/backup/share/
# -n/--dry-run：只打印不执行。先看输出里有没有你不认识的"deleting ..."
```

`/srv/share/` 末尾的斜杠是语义开关：带斜杠表示"同步目录里的内容"，不带表示"把目录本身放进去"。写错会多一层目录。

### 第 2 步：确认无误后真正执行

```bash
rsync -avz --delete /srv/share/ backup@10.0.0.20:/data/backup/share/
# 预期：传输文件列表，第二次执行只传变化
ssh backup@10.0.0.20 "du -sh /data/backup/share"
```

### 第 3 步：加校验，别只看"跑完了"

```bash
find /srv/share -type f | wc -l
ssh backup@10.0.0.20 "find /data/backup/share -type f | wc -l"
# 预期：两个数字一致（有排除项时按排除后的数对）
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| NFS 挂载超时 | 只用 2049，mountd/rpc-bind 没放行 | `firewall-cmd --list-services`、服务端 `ss -ltnp \| grep 2049` |
| NFS 能读不能写 | 导出是 `ro` 或目录权限/SELinux 限制 | `exportfs -v`、`ls -ld`、`ausearch -m avc -ts recent` |
| NFS 客户端写入后属主是 nobody | `root_squash` 正常行为 | 需要 root 写时用指定用户或调导出选项 |
| Samba 能看到共享但进不去 | `valid users` 不含该账号 | `testparm`、`pdbedit -L` |
| Samba 能进不能写 | SELinux 未打标签/布尔未开 | `getenforce`、`ls -Z /srv/smb/share` |
| Windows 提示凭据错误 | 没 `smbpasswd -a` 或版本协商问题 | `smbpasswd`、挂载加 `vers=3.0` |
| rsync 删掉了目标文件 | `--delete` + 源路径写错 | 先 `-n` 干跑，核对源路径末尾斜杠 |
| 备份数量对但恢复不了 | 只同步没验证可读 | 定期从备份机 `tar`/`md5sum` 抽查 |

## 六、五个坑

1. **NFS 只放 2049**
   现象：`mount` 卡住直到超时。
   原因：mountd、rpc-bind 未放行。
   怎么避免：三个服务一起放，或整段内网信任。

2. **为了让 Samba 能写就 `setenforce 0`**
   现象：暂时好了，重启后依旧，还留下安全债。
   原因：没打 `samba_share_t` 标签。
   怎么避免：`semanage fcontext` + `restorecon`，布尔按需开。

3. **`--delete` 不干跑直接用**
   现象：目标端目录被清空。
   原因：源路径写错（少写一级）导致"源为空"。
   怎么避免：任何带 `--delete` 的命令先加 `-n` 看输出。

4. **fstab 里不加 `_netdev`**
   现象：重启后机器卡在启动，或共享目录空。
   原因：网络未就绪就挂载，超时。
   怎么避免：加 `_netdev`，必要时加 `x-systemd.automount`。

5. **把共享目录当备份目录**
   现象：勒索软件加密共享盘，备份一起没了。
   原因：共享与备份同源同权限。
   怎么避免：备份到独立主机/对象存储，且备份账号只有写权限、不给删。

## 七、本章要点与练习

**要点**

- NFS 四件套：目录权限、`/etc/exports`、三个防火墙服务、客户端 `_netdev` 挂载。
- Samba 密码独立于系统密码；SELinux 标签是"能连不能写"的头号原因。
- rsync 先 `-n` 干跑，路径末尾斜杠决定同步语义。
- 共享 ≠ 备份；备份要异地、要限权、要验证可恢复。

**练习**

1. 搭一个只读 NFS 共享给同网段，验证客户端 `touch` 会被拒，并说明是哪一层拒的。
2. 给 Samba 加第二个只读共享，用 Windows 与 Linux 客户端各访问一次。
3. 用 `rsync -avn --delete` 故意把源写成 `/srv/share`（不带斜杠），观察目标端路径变化并解释原因。
