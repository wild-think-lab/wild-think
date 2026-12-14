---
title: 第 45 章 · 软件包与离线仓库：内网源、EOL 修复与版本锁定（手把手）
module: 进阶篇
summary: 先讲清 rpm/deb 包、依赖与仓库元数据的关系，再一步一步用 dnf/yum 下载整包、用 createrepo_c 自建内网仓库、用 dpkg-scanpackages 做 apt 离线源；然后把 CentOS 7 EOL 后 404 的源改成 vault，最后用 versionlock 与 apt-mark hold 把版本钉死并演练回滚。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：本章全程用系统包管理器 + `createrepo_c`，离线仓库就是"一个目录 + 元数据"，任何机器都能做。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y createrepo_c dnf-plugins-core` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y createrepo yum-utils` | 已 EOL，先修源再装（见第 7 步） |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y dpkg-dev apt-utils` | 推荐 |
| 只做客户端 | 不装任何工具，直接写 repo 文件 | 内网机器常见 |

```bash
cat /etc/os-release | head -3
command -v dnf yum apt-get createrepo_c createrepo dpkg-scanpackages 2>/dev/null
# 预期：打印发行版；列出本机可用的包管理器与仓库工具（缺哪个后面步骤再装）
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 包格式 | rpm | rpm | deb |
| 元数据工具 | `createrepo` | `createrepo_c` | `dpkg-scanpackages` |
| 源配置 | `/etc/yum.repos.d/*.repo` | 同左 | `/etc/apt/sources.list` + `sources.list.d/` |
| 缓存刷新 | `yum clean all && yum makecache` | `dnf clean all && dnf makecache` | `apt update` |
| 版本锁定 | `yum versionlock`（yum-plugin-versionlock） | `dnf versionlock`（dnf-plugins-core） | `apt-mark hold` |
| 源已 EOL | 是（2024-06-30） | Rocky 8 到 2029 | 按版本 LTS 周期 |
| 默认 GPG 校验 | 开 | 开 | 开 |

> **EOL 坑**：CentOS 7 的 `mirror.centos.org` 已下线，所有 `baseurl` 会 404，`yum makecache` 直接失败。必须把 `baseurl` 改到 `https://vault.centos.org/7.9.2009/...`，并把 `mirrorlist` 注释掉。CentOS 8 更早就 EOL，要改 `vault.centos.org/8.5.2111/`，或用 `dnf --releasever=8.5.2111` + `centos-linux-repos` 替代包。Ubuntu 的 `archive.ubuntu.com` 正常，但旧版本（如 18.04）也要换 `old-releases.ubuntu.com`。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台"仓库机" | 本章把包放在 `/srv/repo` 下 |
| 一台"客户端" | 可以是本机，写 local repo 指向自己 |
| 一个测试包 | 本章用 `tree`、`htop` 这类小包 |
| 磁盘 | ≥ 2G（放几个包足够） |

```bash
df -h /srv 2>/dev/null | tail -1 || df -h / | tail -1
sudo mkdir -p /srv/repo/rhel /srv/repo/deb
# 预期：打印空间；两个目录建好
```

## 一、先弄懂：包管理器到底在做什么

### 三层结构

```text
包（rpm/deb）       = 文件集合 + 元信息（依赖、脚本、校验和、签名）
仓库（repo）        = 一堆包 + 元数据目录（repodata/ 或 Packages.gz）
包管理器（dnf/apt） = 读元数据 → 解依赖 → 下载 → 校验签名 → 安装 → 记数据库
```

所以"内网离线装包"的本质是：**把包和元数据一起放到一个 HTTP/本地目录，再让包管理器认这个目录**。只拷 rpm 不放元数据，`dnf` 会说"没有可用软件包"。

### 依赖是怎么解的

| 情况 | 表现 | 处理 |
| --- | --- | --- |
| 依赖在同仓库 | 自动带装 | 正常 |
| 依赖在别的仓库 | 报 `requires xxx` | 把依赖包也下载进来 |
| 依赖版本冲突 | `conflicting requests` | 锁版本或换 module stream |
| 缺 GPG key | `Public key not installed` | 导入 key 或临时 `gpgcheck=0`（不推荐） |

### 元数据目录长什么样

```text
repodata/repomd.xml         # 入口，记录其他文件的位置与校验和
repodata/*-primary.xml.gz   # 包名、版本、依赖
repodata/*-filelists.xml.gz # 每个包包含哪些文件
```

`dnf makecache` 就是把这几份拉下来解析；`dnf clean all` 就是删掉它们。

## 二、动手 A：自建 rpm 内网仓库

### 第 1 步：看当前源与可用包

```bash
dnf repolist 2>/dev/null || yum repolist
dnf info tree 2>/dev/null | head -8 || yum info tree | head -8
# 预期：列出已启用仓库；打印 tree 包的版本与来源仓库
```

### 第 2 步：把包（含依赖）下载到本地

```bash
sudo dnf download --resolve --alldeps --destdir /srv/repo/rhel tree htop 2>/dev/null \
 || sudo yumdownloader --resolve --destdir /srv/repo/rhel tree htop
ls /srv/repo/rhel | head -8; ls /srv/repo/rhel | wc -l
# 预期：出现若干 .rpm（含依赖），数量 > 2
```

`--resolve --alldeps` 是关键：**只下主包，装的时候缺依赖就白干**。

### 第 3 步：生成仓库元数据

```bash
sudo createrepo_c /srv/repo/rhel 2>/dev/null || sudo createrepo /srv/repo/rhel
ls /srv/repo/rhel/repodata | head -4
# 预期：生成 repodata/ 目录，里面有 repomd.xml 等文件
```

每次往目录里加新包，都要**重新 `createrepo_c --update`**，否则元数据与文件不一致。

### 第 4 步：写客户端 repo 文件

```bash
sudo tee /etc/yum.repos.d/local-watcher.repo >/dev/null <<'EOF'
[local-watcher]
name=Watcher Local Repo
baseurl=file:///srv/repo/rhel
enabled=1
gpgcheck=0
EOF
sudo dnf clean all >/dev/null 2>&1 || sudo yum clean all >/dev/null
sudo dnf repolist 2>/dev/null | grep local-watcher || sudo yum repolist | grep local-watcher
# 预期：local-watcher 出现在仓库列表，包数量与目录内 rpm 一致
```

内网多机共享时把 `baseurl` 换成 `http://仓库机IP/repo/rhel`，仓库机起个静态服务即可：

```bash
cd /srv/repo && nohup python3 -m http.server 8088 >/dev/null 2>&1 &
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8088/rhel/repodata/repomd.xml
# 预期：200
```

### 第 5 步：只用本地源装一次（验证闭环）

```bash
sudo dnf --disablerepo='*' --enablerepo=local-watcher install -y tree 2>/dev/null \
 || sudo yum --disablerepo='*' --enablerepo=local-watcher install -y tree
tree --version | head -1
# 预期：安装成功并打印 tree 版本；证明"断网也能装"
```

`--disablerepo='*'` 是内网验收的标准写法：**强制只用你的源**，能装成功才算仓库合格。

### 第 6 步：锁定版本，防止被上游升级

```bash
sudo dnf install -y 'dnf-command(versionlock)' >/dev/null 2>&1 || sudo dnf install -y python3-dnf-plugin-versionlock >/dev/null 2>&1 || sudo yum install -y yum-plugin-versionlock
sudo dnf versionlock add tree 2>/dev/null || sudo yum versionlock tree
sudo dnf versionlock list 2>/dev/null || sudo yum versionlock list
# 预期：列表里出现 tree-<版本>-*；之后 dnf update 不会动它
sudo dnf versionlock delete tree 2>/dev/null || sudo yum versionlock delete tree
# 预期：解除锁定（演练回滚的一步）
```

## 三、动手 B：apt 离线源与 EOL 修复

### 第 7 步：修 CentOS 7 的 EOL 源（RHEL 系专用）

```bash
sudo cp -a /etc/yum.repos.d /root/yum.repos.d.bak.$(date +%F) 2>/dev/null
sudo sed -i -e 's|^mirrorlist=|#mirrorlist=|' \
  -e 's|^#baseurl=http://mirror.centos.org|baseurl=http://vault.centos.org|' /etc/yum.repos.d/CentOS-*.repo
grep -h '^baseurl' /etc/yum.repos.d/CentOS-Base.repo | head -3
sudo yum clean all >/dev/null && sudo yum makecache 2>&1 | tail -3
# 预期：baseurl 指向 vault.centos.org/centos/7.9.2009/...；makecache 成功（不再 404）
```

若系统是 CentOS 8，把 `7.9.2009` 换成 `8.5.2111`，并注意 `appstream` 与 `baseos` 两个仓库都要改。

### 第 8 步：做 apt 离线源（Debian 系）

```bash
cd /srv/repo/deb
apt-get download tree htop 2>/dev/null || apt download tree htop
dpkg-scanpackages . /dev/null 2>/dev/null | gzip -9c > Packages.gz
ls -lh Packages.gz; zcat Packages.gz | grep -c '^Package:'
# 预期：Packages.gz 生成，包含 2 条以上 Package 记录
```

### 第 9 步：客户端指向本地 apt 源

```bash
echo 'deb [trusted=yes] file:/srv/repo/deb ./' | sudo tee /etc/apt/sources.list.d/local-watcher.list >/dev/null
sudo apt update 2>&1 | tail -3
apt-cache policy tree | head -6
# 预期：apt update 读到本地源；policy 显示候选版本来自 file:/srv/repo/deb
sudo apt install -y --reinstall tree 2>&1 | tail -3
# 预期：从本地源重新安装成功
```

`[trusted=yes]` 只用于内网自建源；有签名就用 `signed-by=` 指定公钥，别图省事长期关校验。

### 第 10 步：钉住版本并演练回滚

```bash
sudo apt-mark hold tree
apt-mark showhold
sudo apt-mark unhold tree
# 预期：hold 后出现在 showhold 列表；unhold 后列表为空
# 回滚演示（rpm 系）：sudo dnf downgrade tree -y  （需仓库里有旧版本）
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 元数据已生成 | `ls /srv/repo/rhel/repodata/repomd.xml` | 文件存在 |
| 客户端认得源 | `dnf repolist \| grep local-watcher` | 出现且包数 > 0 |
| 断网可装 | `dnf --disablerepo='*' --enablerepo=local-watcher install` | 安装成功 |
| HTTP 共享可用 | `curl -I http://IP:8088/rhel/repodata/repomd.xml` | 200 |
| EOL 已修 | `yum makecache` | 无 404 |
| apt 源可用 | `apt-cache policy tree` | 候选来自本地源 |
| 版本已锁 | `versionlock list` / `apt-mark showhold` | 有对应条目 |
| 可回滚 | `downgrade` / `unhold` | 成功恢复 |

## 五、五个坑（现象 → 原因 → 处置）

1. **加了 rpm 到目录，客户端仍说"没有可用软件包"**
   现象：文件明明在，`dnf list` 看不到。
   原因：没重新 `createrepo_c`，元数据还是旧的；或客户端没 `clean all` 用了缓存。
   处置：`createrepo_c --update /srv/repo/rhel` + 客户端 `dnf clean all && dnf makecache`。

2. **装的时候报一堆 `requires`**
   现象：主包装上了，依赖缺失导致失败。
   原因：下载时没带 `--resolve --alldeps`。
   处置：回到有外网的机器重下；或把缺失依赖逐个 `dnf download` 补进目录后重建元数据。

3. **`yum makecache` 全是 404（CentOS 7/8）**
   现象：所有仓库都报 `Cannot download repomd.xml: 404`。
   原因：官方镜像已下线，EOL 后只保留 vault。
   处置：`baseurl` 换 `vault.centos.org/<版本目录>`，注释 `mirrorlist`；或用内网仓库替代。

4. **`GPG key ... not installed` 导致安装中止**
   现象：`Public key for xxx.rpm is not installed`。
   原因：仓库签名了但客户端没导入公钥，或自建包未签名而 `gpgcheck=1`。
   处置：导入 key（`rpm --import`），自建内网源才考虑 `gpgcheck=0`，且必须限定在该 repo 段内。

5. **`conflicting requests` / module stream 冲突**
   现象：装 A 和 B 时互相排斥，提示 stream 冲突。
   原因：RHEL 8+ 的 module 流（如 php:7.4 与 php:8.0）不能共存；或版本约束互斥。
   处置：`dnf module list <包>` 看可用流，`dnf module reset` 后 `enable` 统一一条流；必要时用 `--allowerasing` 明确代价。

## 六、本章要点与练习

要点：

- 仓库 = 包 + 元数据；只拷包不建元数据等于没仓库。
- 下载必须带依赖（`--resolve --alldeps` / `apt-get download` 后补依赖）。
- 内网验收的唯一标准：`--disablerepo='*'` 还能装上。
- EOL 系统先修源（vault / old-releases），再谈装包。

练习：

1. 把 `/srv/repo/rhel` 通过 nginx 发布，另一台机器用它装 3 个包，记录耗时。
2. 在 Rocky 9 上做一个 `php:8.1` 与 `php:8.2` 的 module stream 切换实验，说明切换后已装包的命运。
3. 用 `rpm -qp --requires` 与 `dpkg-deb -I` 对比同一个软件的依赖声明方式。
4. 写一份"离线环境交付清单"：包从哪来、元数据怎么建、GPG 怎么处理、版本怎么锁、回滚怎么做。
