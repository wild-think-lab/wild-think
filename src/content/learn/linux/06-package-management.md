---
title: 第 6 章 · 软件包管理：装、卸、查、升级（手把手，apt 与 dnf 对照）
module: 入门篇
summary: 先讲清仓库、包、依赖三件事，再按"更新索引→装→查→升→删→修源"六步在两种发行版上各走一遍。
minutes: 70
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

## 一、先弄懂：装一个软件到底发生了什么

你在终端敲 `apt install nginx`，背后是四步：

1. **读仓库索引**：`/etc/apt/sources.list`（或 `sources.list.d/`）里配的仓库地址，索引文件列出"有哪些包、什么版本、依赖谁"；
2. **解析依赖**：nginx 依赖 `libpcre`、`zlib` 等，工具算出要装的一串包；
3. **下载并校验**：从仓库下载 `.deb`/`.rpm`，用 GPG 签名校验来源；
4. **解包 + 执行安装脚本**：把文件铺到系统，跑 `postinst` 之类脚本。

所以**"装不上"通常不是命令错，而是索引旧、源不可达、签名不认、依赖冲突**这四类。

两个大家族对照：

| 事情 | Debian/Ubuntu（apt/dpkg） | RHEL/CentOS/Rocky（dnf/rpm） |
| --- | --- | --- |
| 仓库配置 | `/etc/apt/sources.list*` | `/etc/yum.repos.d/*.repo` |
| 更新索引 | `apt update` | `dnf makecache` |
| 装包 | `apt install nginx` | `dnf install nginx` |
| 查已装 | `apt list --installed` | `dnf list installed` |
| 查包内文件 | `dpkg -L nginx` | `rpm -ql nginx` |
| 反查文件属于谁 | `dpkg -S /usr/sbin/nginx` | `rpm -qf /usr/sbin/nginx` |
| 卸载（保配置） | `apt remove` | `dnf remove` |
| 卸载（含配置） | `apt purge` | 手动删 `/etc/*.conf` |

## 二、动手 A：Debian 系六步走

### 第 1 步：看源与更新索引

```bash
cat /etc/apt/sources.list
ls /etc/apt/sources.list.d/
sudo apt update
# 预期：末尾 Hit/Get 若干，无 "GPG error" 或 "404"
```

**常见失败**：`Release file ... is not valid yet` → 系统时间不对（见第 30 章 chrony）；`404` → 发行版代号写错（如 `bookworm` 写成 `bullseye`）。

### 第 2 步：装

```bash
sudo apt install -y nginx
# 预期：Reading package lists... Setting up nginx ...
systemctl is-active nginx
# 预期：active
```

### 第 3 步：查

```bash
apt policy nginx
# 预期：Installed / Candidate 两个版本号，以及来自哪个源
dpkg -L nginx | head
# 预期：列出包安装的所有文件路径
dpkg -S /usr/sbin/nginx
# 预期：nginx: /usr/sbin/nginx
```

### 第 4 步：升级（只升安全补丁更稳）

```bash
sudo apt list --upgradable
sudo apt upgrade -y
# 生产更推荐只升安全源：
# sudo apt install -y unattended-upgrades
```

### 第 5 步：卸

```bash
sudo apt remove -y nginx        # 保留 /etc 配置
sudo apt purge -y nginx         # 连配置一起删
sudo apt autoremove -y          # 清不再需要的依赖
```

### 第 6 步：锁版本（防止被顺手升级）

```bash
sudo apt-mark hold nginx
apt-mark showhold
# 预期：nginx
sudo apt-mark unhold nginx
```

## 三、动手 B：RHEL 系六步走

### 第 1 步：看源

```bash
ls /etc/yum.repos.d/
dnf repolist
# 预期：列出 repo id、名字、包数量
sudo dnf makecache
# 预期：Metadata cache created
```

### 第 2 步：装

```bash
sudo dnf install -y nginx
# 预期：Complete!
systemctl enable --now nginx
systemctl is-active nginx
```

### 第 3 步：查

```bash
dnf info nginx
rpm -ql nginx | head
rpm -qf /usr/sbin/nginx
# 预期：nginx-1.x.x-x.el9.x86_64
```

### 第 4 步：升级

```bash
dnf check-update
sudo dnf update -y
# 只升安全：sudo dnf update --security -y
```

### 第 5 步：卸

```bash
sudo dnf remove -y nginx
```

### 第 6 步：锁版本

```bash
sudo dnf install -y 'dnf-command(versionlock)'
sudo dnf versionlock add nginx
dnf versionlock list
```

## 四、动手 C：修一次坏源（真实高频问题）

### 场景：`apt update` 报 GPG 错误

```bash
sudo apt update 2>&1 | tail -5
# 预期：NO_PUBKEY xxxxxxxx
```

处理思路（以官方源为例）：

```bash
# 1 确认源地址与发行版代号正确
grep -r . /etc/apt/sources.list.d/ | head
# 2 重新导入官方 key（示例：用 keyrings 目录，避免 apt-key 弃用告警）
sudo install -d -m 0755 /etc/apt/keyrings
# 3 校验后 apt update 应恢复
sudo apt update
```

**红线**：不要随手 `--allow-unauthenticated` 或 `trusted=yes` 糊过去 —— 那等于关掉签名校验，装什么进来都不知道。

### 场景：dnf 报 `Cannot download repomd.xml`

```bash
curl -I https://mirrors.aliyun.com/rocky/9/BaseOS/x86_64/os/repodata/repomd.xml
# 预期：HTTP/1.1 200
```

200 说明网络通，那就是 `.repo` 里 `baseurl` 写错；不通就查 DNS 与出口防火墙。

## 五、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `apt update` 404 | 发行版代号错/源已归档 | 改成正确代号或归档地址 |
| `NO_PUBKEY` | 缺仓库签名公钥 | 导入官方 key 到 keyrings |
| `Unable to locate package` | 索引没更新或包名错 | `apt update` / `dnf search` 确认包名 |
| 依赖冲突 | 混装第三方源 | 找出冲突包，禁用多余源 |
| `disk full` 安装中断 | `/var` 或 `/` 满 | 见第 9 章，先清缓存 `apt clean` |
| 装完命令找不到 | 未在 PATH 或装的是 lib 包 | `rpm -ql/-L` 查真实路径 |

## 六、五个坑

1. **不 `update` 直接 `install`**
   现象：包版本很旧或找不到。
   怎么避免：装之前先更新索引。

2. **混用多个第三方源**
   现象：依赖互相打架。
   怎么避免：同一软件只留一个源，优先级用 `pin`/`priority` 管。

3. **生产机随手 `upgrade` 全量**
   现象：内核/驱动变更引发不可预期故障。
   怎么避免：只升安全更新，重大升级先在测试机做。

4. **用 `apt-key` 老写法**
   现象：新版本 apt 告警且后续失效。
   怎么避免：key 放 `/etc/apt/keyrings/`，源里 `signed-by=` 指定。

5. **卸载后配置残留导致"重装没用"**
   现象：改过的配置还在。
   怎么避免：`purge` 或手动清理 `/etc` 下残留。

## 七、本章要点与练习

**要点**

- 装包四步：读索引 → 解依赖 → 校验下载 → 解包执行脚本。
- 失败四类：索引旧、源不通、签名不认、依赖冲突。
- 对照记：`apt/dpkg` ↔ `dnf/rpm`，`-L`/`-S` 与 `-ql`/`-qf`。
- 生产只升安全补丁，关键包用 hold/versionlock 锁版本。
- 永不关闭签名校验。

**练习**

1. 在两种发行版上各装一次 nginx，用 `-L`/`-ql` 找出二进制与配置文件的路径。
2. 故意把源地址改错，观察报错，再改回并 `update` 成功。
3. 对 nginx 做一次 hold/versionlock，验证 `upgrade` 时它被跳过。
