---
title: 实验：CentOS 7 YUM 源失效的四种修复路径
description: EOL 后镜像列表下线致 yum 不可用，vault、镜像、本地 ISO、离线 rpm 四条修复路径与回归检查。
date: 2026-03-21
tags: [Linux,运维,实验]
---

### 起因：机器上 yum 突然什么都装不了，报错全是域名解析失败

一台跑 CentOS 7 的老机器执行 `yum install` 报 `Could not resolve host: mirrorlist.centos.org`，更新缓存也失败。CentOS 7 已停止维护，官方镜像列表与在线源陆续下线，默认地址不再解析，包管理随之瘫痪。本篇从报错成因讲起，给出四条修复路径：换 vault 归档源、换国内镜像、本地 ISO 挂载仓库、禁用远程源加本地 rpm，并说明验证与回归检查。

### 报错成因：EOL 之后 mirrorlist 为什么下线

CentOS 7 进入 EOL（生命周期终点）后，RedHat 把官方软件包从当前镜像站迁到归档目录，原先的 `mirrorlist.centos.org` 与 `mirror.centos.org` 不再提供当前版本列表。机器上 `/etc/yum.repos.d/` 里的 `.repo` 文件仍写着老的 `mirrorlist=` 地址，解析或连接失败后，yum 拿不到任何仓库元数据，表现就是域名解析失败、404 或仓库不可用。

```text
Loaded plugins: fastestmirror
Could not get mirror list from mirrorlist.centos.org
Could not resolve host: mirrorlist.centos.org
One of the configured repositories failed
```

先分清是哪一层坏了：`ping` 不通官方域名说明 EOL 下线；能连通但列表 404 说明路径已迁归档；换了网络仍失败，还要排查本机 DNS、代理与 `/etc/resolv.conf`。修复前先备份现有 repo 文件，把 `/etc/yum.repos.d/` 整体拷一份，改坏了能原样退回。

```bash
# 备份现有仓库配置
mkdir -p /root/yum-repo-bak
cp -a /etc/yum.repos.d/*.repo /root/yum-repo-bak/
```

### 路径一：把 baseurl 指向官方 vault 归档

第一条路是保留官方软件包，只把仓库地址从下线的 mirrorlist 改成归档站的 `baseurl`。vault 按版本号归档，CentOS 7 对应 `7.9.2009`，目录下分 `os/x86_64`、`updates/x86_64`、`extras/x86_64` 三类。把 `.repo` 里的 `mirrorlist=` 行注释掉，换上 vault 的 `baseurl`，releasever 对齐到归档版本。

```ini
# /etc/yum.repos.d/CentOS-Base.repo（vault 写法示例）
[base]
name=CentOS-7.9.2009 - Base - vault
baseurl=https://vault.centos.org/7.9.2009/os/$basearch/
gpgcheck=1
gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-CentOS-7

[updates]
name=CentOS-7.9.2009 - Updates - vault
baseurl=https://vault.centos.org/7.9.2009/updates/$basearch/
gpgcheck=1

[extras]
name=CentOS-7.9.2009 - Extras - vault
baseurl=https://vault.centos.org/7.9.2009/extras/$basearch/
gpgcheck=1
```

归档站在境外，下载速度可能偏慢，而且不再有安全补丁更新；它适合必须对齐官方包、不追新补丁的内网机器。GPG 校验保持开启，确认密钥文件存在，避免被中间人替换包。

### 路径二：换国内镜像，速度与可用性更好

第二条路是把 baseurl 切到国内仍在镜像 CentOS 7 归档的镜像站。镜像站通常保留 vault 结构，按版本号提供 base、updates、extras 三类仓库。写法与 vault 一致，只是域名与路径换成镜像站地址；`mirrorlist=` 依旧注释，避免又回连到下线地址。

```bash
# 清理缓存并重建元数据，让新源生效
yum clean all
yum makecache
# 列出当前启用的仓库，确认没有残留老 mirrorlist
yum repolist enabled
```

换源后先 `makecache` 成功，再挑一个小包装一遍验证依赖能解析。若镜像站只同步了 base 而缺 updates，个别升级包可能找不到，对照镜像站目录结构补齐对应 `.repo`。机器在严格内网、不能访问外网镜像时，这条路不通，转本地仓库方案。

### 路径三：本地 ISO 挂载，离线做一个 repo

第三条路面向完全断网或外网不可达的机器：用 CentOS 7 的安装 ISO 挂载成本地仓库。ISO 里带 base 与部分基础包，能解决系统组件与依赖；extras、第三方包仍需另找 rpm。挂载后在 `.repo` 里把 `baseurl` 指向挂载点，`gpgcheck` 可按内网情况关闭或指向光盘密钥。

```bash
# 挂载安装 ISO 到固定目录
mount -o loop /opt/CentOS-7-x86_64-DVD.iso /mnt/cdrom

# 本地仓库示例（baseurl 指向挂载点）
cat > /etc/yum.repos.d/local-iso.repo <<'EOF'
[local-iso]
name=Local ISO Base
baseurl=file:///mnt/cdrom/
gpgcheck=0
enabled=1
EOF

yum clean all && yum makecache
```

ISO 仓库只含镜像制作时点的包，不含后续更新；把挂载写进 `/etc/fstab` 保证重启后仓库仍在。需要更新包时，另备一份把 patches rpm 放在本地目录的 repo，用 `file://` 指向该目录。本地方案最稳但包最全依赖仍要靠远程或离线 rpm 补齐。

### 路径四：禁用远程源，本地 rpm 直接装

第四条路针对只缺个别包、不想整源修复的场景：用 `yum-config-manager --disable` 关掉拿不到元数据的远程仓库，再用 `rpm -ivh` 手工装离线包，依赖缺什么再补什么。这条路不修复 yum 源本身，只是绕开它救急；批量部署或依赖链长时会很痛苦，应作为临时手段。

```bash
# 禁用所有远程仓库
yum-config-manager --disable \*
# 本地安装离线 rpm，跳过未配置仓库
rpm -ivh --nodeps /opt/rpms/SomePkg-1.0.el7.x86_64.rpm
# 对照已装包核对依赖关系
rpm -qa | grep SomePkg
```

手工 rpm 安装要留意依赖顺序：先装被依赖的底层包，再装业务包；`--nodeps` 只在明确风险时用，否则容易留下缺依赖的半装状态。救急之后仍应回到前三类方案把 yum 源修好，否则后续补丁与排查都缺工具支撑。

| 修复路径 | 适用场景 | 验证入口 |
| --- | --- | --- |
| 官方 vault 归档 | 需对齐官方包、可接受境外慢速 | `yum repolist` 有元数据，小包装成功 |
| 国内镜像源 | 可访问外网、追求下载速度 | `makecache` 无 404，更新列表正常 |
| 本地 ISO 仓库 | 断网内网、只要基础包 | `file://` 仓库可见，基础依赖可解析 |
| 禁用源 + 本地 rpm | 只缺个别包的临时救急 | `rpm -qa` 核对安装与依赖状态 |

### 修复后的回归检查

源修好后不要只看 `makecache` 不报错，要做一轮回归：`yum repolist` 确认启用仓库与包数量符合预期；挑一个有依赖的常见包试装，确认依赖能从仓库解析；`yum check-update` 看更新列表是否能正常拉取；再卸载测试包确认移除路径正常。把备份的 repo 文件保留到确认稳定后再清，避免改了一版又回退无门。

```bash
# 回归：列出仓库、可更新包、试装测试包
yum repolist all
yum check-update
yum install -y tree
yum remove -y tree
```

长期留在内网的 CentOS 7 要记录源来源与版本，归档源不再补安全补丁，敏感业务应排期迁移到受支持系统。遇到代理环境，在 `/etc/yum.conf` 或 `/etc/yum.repos.d/` 里配置 `proxy=`；DNS 异常先修 `/etc/resolv.conf` 再谈源地址。修复过程中保留每版 repo 备份，便于对照是哪一条仓库配置引入的问题。

### 本章要点

- 报错先分层：域名解析失败多为 EOL 下线，连通后 404 是路径迁归档，再排查本机 DNS、代理与 resolv.conf。
- 改源前备份 `/etc/yum.repos.d/`，vault 与镜像都把 `mirrorlist=` 注释、改 `baseurl=`，releasever 对齐归档版本 7.9.2009。
- 官方 vault 包全但境外慢且无补丁；国内镜像速度好但可能缺 extras；本地 ISO 适合断网只供基础包。
- 本地 ISO 用 `file://` 挂载点做仓库并写进 fstab；离线 rpm 救急要注意依赖顺序，慎用 `--nodeps`。
- 回归看 `repolist`、`check-update`、试装与卸载全链路，确认元数据与依赖解析都正常。
- CentOS 7 归档源不再更新安全补丁，敏感业务应排期迁移，内网机器记录源来源与版本。
