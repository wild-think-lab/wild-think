---
title: 第 6 章 · 软件包管理：装、卸、查、升级
module: 入门篇
summary: 对照 apt 与 dnf/yum 命令，看懂仓库与依赖，会修失效源并反查文件归属。
minutes: 35
---

## 一、先弄懂它是什么

包管理器像一个统一的软件采购部门：你报一个包名，它去**仓库**（一份远程的软件清单与安装包集合）里找，把主程序和它需要的**依赖**（别的配套包）一起搬来装好，登记进本地数据库；卸载时也按这份登记办事。自己编译源码则像自己买零件组装，零件要自己找、装完没有台账，排错和回滚都更难。

包管理器只负责装、卸、升级和登记，不负责编译业务代码；它按发行版分两套命令体系，教程装不上，八成是抄了另一套的命令。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| 仓库（repo / 软件源） | 远程存放安装包与清单的服务器，本机配置里记录它的地址 |
| 依赖 | 某个包运行所必需的其他包，安装时由包管理器一并装上 |
| 冲突 | 两个包要求同一文件的不同版本，或互相排斥，不能同时装 |
| GPG 签名 | 仓库给安装包盖的校验章，本机用对应公钥确认包没被篡改、确实来自该源 |
| 缓存 | 本机下载过的安装包与清单副本，清掉后重新从源拉取 |
| 包名 | 软件在仓库里的登记名，如 `nginx`，和命令名不一定相同 |

两套体系先对清楚：

| 系统 | 工具 | 安装 | 查询 | 卸载 |
| --- | --- | --- | --- | --- |
| Ubuntu / Debian | apt | `sudo apt install -y 包名` | `apt search 包名` | `sudo apt remove 包名` |
| Rocky / CentOS / openEuler | dnf（旧版 yum） | `sudo dnf install -y 包名` | `dnf search 包名` | `sudo dnf remove 包名` |

## 二、动手：装一个包，再把它查清楚

**Step 1｜先确认自己是哪套体系**

不同发行版命令不能混抄，先读系统标识文件。

```bash
cat /etc/os-release | head -2
# 预期：NAME= 与 VERSION= 两行，据此选 apt 还是 dnf
```

认成另一套体系，后面 `install` 会直接报命令找不到；拿不准就看 `/etc` 下是 `apt` 相关配置还是 `yum.repos.d` 目录。

**Step 2｜刷新清单再安装，分清 update 与 upgrade**

`update` 只刷新本机对远端仓库清单的认识，`upgrade` 才按新清单升级已装软件；两者不是一回事。

```bash
sudo apt update
# 预期：拉取各仓库的最新清单，不报 404 或签名错
sudo apt install -y tree
# 预期：tree 及其依赖被装上；Rocky 系换成 sudo dnf install -y tree
tree --version
# 预期：打印 tree 的版本号，证明命令可用
```

`update` 不刷新就 `install`，可能"找不到包"或装到旧版本；提示 `Unable to locate package`，先补一次 `update`，再核对包名拼写。

**Step 3｜反查文件属于哪个包**

想知道某个命令或文件是哪个包装进来的，Debian 系用 `dpkg -S`，RHEL 系用 `rpm -qf`。

```bash
which tree
# 预期：打印命令路径，如 /usr/bin/tree
dpkg -S /usr/bin/tree
# 预期：Debian 系打印 tree: /usr/bin/tree
rpm -qf /usr/bin/tree
# 预期：RHEL 系打印包名 tree
```

路径对不上时 `dpkg -S` 会报 `no path matching pattern`；先用 `which` 或 `ls -l` 拿到真实路径再反查。这条命令是排查"文件从哪来、卸载会不会动它"的关键。

**Step 4｜看懂依赖与冲突提示**

安装时包管理器会列出要装的依赖包；卸载时若有别的包依赖它，会先提示而不是直接删。

```bash
sudo apt remove tree
# 预期：提示将卸载的包，必要时列出仍被依赖的提示
sudo apt install -y tree
# 预期：重新装回；若报依赖冲突，先看提示里列的是哪两个包互相排斥
```

出现冲突不要强删被依赖的包，先用包管理器自带的修复命令补齐依赖（apt 系 `sudo apt -f install`），再决定保留哪一边。

**Step 5｜修出问题的源：404、签名错、清缓存**

源地址失效会报 404，公钥没导入会报签名错；缓存残留可能让本机一直拿到旧包。

```bash
sudo apt update
# 预期：关注 404 Not Found 与 NO_PUBKEY / 签名错误字样
sudo apt clean
# 预期：清掉本机缓存的安装包；Rocky 系用 sudo dnf clean all
sudo apt update
# 预期：清完重新拉清单，再看报错是否消失
```

`404` 多是发行版已停止维护、镜像源地址失效，需要换成仍可用的镜像源；`NO_PUBKEY` 是缺对应 GPG 公钥，导入该源提供的密钥或换源解决。改完源配置务必再跑一次 `update` 验证。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `Unable to locate package` | 没刷新清单、包名拼错，或仓库里没有 | 先 `sudo apt update`，再核对 `apt search 关键词` |
| `404 Not Found`（update 时报） | 发行版已停止维护，镜像源地址失效 | 看报错里的源地址，换成仍可用的镜像源 |
| `NO_PUBKEY` 或签名校验失败 | 缺对应 GPG 公钥，或源不可信 | 导入该源提供的密钥；来源不明就换源 |
| 安装中止，提示依赖冲突 | 两个包要求同一文件的不同版本 | 读提示列出的冲突双方，`sudo apt -f install` 先修依赖 |
| `Could not resolve host` | DNS 不通，本机解析不了源域名 | `ping -c 3 127.0.0.1` 看网络，再查 DNS 配置 |
| 反查文件归属时无结果 | 路径不对，或文件不是包管理器装的 | `which 命令` 拿真实路径；源码安装的文件查不到属正常 |

## 四、五个坑

1. **把 `update` 和 `upgrade` 当成一回事**：`update` 只刷新软件清单，不动已装程序；`upgrade` 才真正升级。只跑 `update` 后以为系统已更新，或不刷新清单直接安装，都会拿到旧版本或找不到包。
2. **两套体系命令互相抄**：在 Rocky 上敲 `apt install`，或在 Ubuntu 上敲 `dnf install`，命令直接找不到。动手前先用 `/etc/os-release` 确认体系，对照本章开头的表选命令。
3. **强删被依赖的包**：某个包还被别的服务依赖时强行卸载，会把连带需要的库一起带走，导致服务起不来。卸载前读提示里的依赖关系，先确认谁在用，再决定是否保留。
4. **缓存不清就反复安装**：本机缓存了旧包或损坏的副本，换了源仍装到旧版本。遇到版本对不上，先 `apt clean`（或 `dnf clean all`）再 `update`、重新安装。
5. **源失效后反复 update 不换源**：发行版停止维护后官方源地址陆续下架，一直盯着旧源只会反复 404。先判断是网络/DNS 问题还是源本身失效，后者直接换可用镜像源，改完再 update 验证。

## 五、检查清单

```text
[ ] 能凭 /etc/os-release 分清 apt 系与 dnf/yum 系，不抄错命令
[ ] 说得出 update 刷清单、upgrade 升软件，两步的职责不同
[ ] 会用 dpkg -S 或 rpm -qf 反查某个文件属于哪个包
[ ] 安装前能读懂提示里的依赖列表，卸载时留意被谁依赖
[ ] 能区分 404（源失效）、NO_PUBKEY（缺公钥）、无法解析主机（DNS）三类报错
[ ] 会用 apt clean / dnf clean all 清缓存，再重新 update 验证
[ ] 遇到冲突先修依赖、理清双方，不强行删被依赖的包
[ ] 知道源码编译安装的文件不在包管理器台账里，反查不到属正常
```
