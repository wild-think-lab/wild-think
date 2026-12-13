---
title: 第 38 章 · SELinux 与 AppArmor：服务明明配对了却不生效（手把手）
module: 进阶篇
summary: 讲清强制访问控制与普通权限的区别、标签与布尔值是什么，再复现一次"nginx 换个端口就被拒"的经典故障，用 semanage、restorecon、ausearch 三步解决；最后在 Ubuntu 上用 AppArmor 做一遍对应操作。
minutes: 95
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：这套机制在宿主机上才最典型；RHEL 系有 SELinux，Ubuntu/Debian 用 AppArmor，两套都讲。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y policycoreutils-python-utils setools-console setroubleshoot-server` | 推荐（RHEL 系） |
| yum（CentOS 7） | `sudo yum install -y policycoreutils-python setools-console setroubleshoot-server` | 包名不带 `-utils`，已 EOL |
| apt（Ubuntu/Debian） | `sudo apt install -y apparmor apparmor-utils` | 推荐（Debian 系） |
| 只想看状态 | `getenforce` / `aa-status` 一般已自带 | 排查够用 |

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 | Ubuntu 22.04 | Debian 12 |
| --- | --- | --- | --- | --- |
| 机制 | SELinux | SELinux | AppArmor | AppArmor |
| 状态命令 | `getenforce` / `sestatus` | 同左 | `aa-status` | 同左 |
| 改模式 | `setenforce 0/1` | 同左 | `aa-complain` / `aa-enforce` | 同左 |
| 看标签 | `ls -Z`、`ps -eZ` | 同左 | 无标签概念（按路径） | 无 |
| 审计日志 | `/var/log/audit/audit.log` | 同左 | `/var/log/kern.log`、`dmesg` | 同左 |
| 管理工具 | `semanage`（policycoreutils-python） | `policycoreutils-python-utils` | `aa-genprof`/`aa-logprof` | 同左 |

> **EOL 坑**：CentOS 7 的包名是 `policycoreutils-python`（没有 `-utils`），照抄 Rocky 的命令会装不上；另外 CentOS 7 的 `semanage fcontext -a` 语法与 8+ 一致，但 `semanage port -m` 的行为略有差别，改端口前先 `semanage port -l | grep 端口`。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| nginx（可选） | 用来复现故障；没有就用 python http.server |
| root 权限 | 改策略 |

```bash
getenforce 2>/dev/null || echo "本机不是 SELinux"; aa-status 2>/dev/null | head -3 || echo "本机不是 AppArmor"
# 预期：二者之一有输出
```

## 一、先弄懂：多了一层"谁能碰什么"

### 两套访问控制

| 机制 | 依据 | 例子 |
| --- | --- | --- |
| DAC（普通权限） | 属主/属组/rwx | `chmod 644` |
| MAC（SELinux/AppArmor） | 标签或路径白名单 | 进程只能读 `httpd_sys_content_t` |

> 所以会出现"权限都对、就是不行"：`ls -l` 看着没问题，`ls -Z` 标签不对。

### SELinux 的三种模式

| 模式 | 行为 | 使用场景 |
| --- | --- | --- |
| `enforcing` | 拦截并记日志 | 生产 |
| `permissive` | 只记日志不拦 | 排障期临时用 |
| `disabled` | 完全关闭 | 不推荐（等于放弃一层防护） |

### 三个高频概念

| 概念 | 是什么 | 常用命令 |
| --- | --- | --- |
| 上下文（context） | 文件/端口的标签，如 `httpd_sys_content_t` | `ls -Z`、`semanage fcontext` |
| 布尔值（boolean） | 策略里的开关，如"能不能连网络" | `getsebool -a`、`setsebool -P` |
| 策略模块 | 允许某程序做某事的规则包 | `semodule -l` |

## 二、动手 A：复现"换端口就被拒"

### 第 1 步：确认当前状态

```bash
getenforce
sudo semanage port -l | grep -w http_port_t
# 预期：Enforcing；http_port_t 里只有 80、81、443、488、8008、8009、8443、9000 等
```

### 第 2 步：把 nginx 改到 8081 并重启

```bash
# 已装 nginx 的话（Rocky: dnf install -y nginx；Ubuntu: apt install -y nginx）
sudo sed -i 's/listen\s*80;/listen 8081;/' /etc/nginx/nginx.conf 2>/dev/null || \
sudo sed -i 's/listen 80 default_server;/listen 8081 default_server;/' /etc/nginx/sites-enabled/default 2>/dev/null
sudo nginx -t && sudo systemctl restart nginx
sudo ss -lntp | grep 8081 || echo "8081 没起来"
sudo tail -3 /var/log/nginx/error.log 2>/dev/null
# 预期：nginx -t 通过，但 8081 没监听；error.log 里 permission denied 之类
```

> 这就是最经典的"配置全对、服务起不来"：`bind() to 0.0.0.0:8081 failed (13: Permission denied)`。**不是权限位，是 SELinux 不允许 httpd 绑这个端口。**

### 第 3 步：先证明是 SELinux 干的

```bash
sudo setenforce 0
sudo systemctl restart nginx
sudo ss -lntp | grep 8081 && echo "permissive 下能起来 → 确认是 SELinux"
sudo setenforce 1
sudo systemctl restart nginx; sudo ss -lntp | grep 8081 || echo "回到 enforcing 又不行"
# 预期：permissive 下能起、enforcing 下起不来
```

> `setenforce 0` 只用于**确认因果**，不要长期这么跑；确认完立刻 `setenforce 1`。

### 第 4 步：正确修法——给端口打标签

```bash
sudo semanage port -a -t http_port_t -p tcp 8081
sudo semanage port -l | grep -w http_port_t | grep 8081
sudo systemctl restart nginx
sudo ss -lntp | grep 8081
# 预期：8081 出现在 http_port_t 列表；nginx 正常监听 8081
```

| 情况 | 用哪个参数 |
| --- | --- |
| 端口未被任何类型占用 | `semanage port -a` |
| 端口已被别的类型占用，要改 | `semanage port -m` |
| 不想用了 | `semanage port -d -t http_port_t -p tcp 8081` |

## 三、动手 B：目录标签不对导致的 403

### 第 1 步：把站点放到 /srv/www 并访问

```bash
sudo mkdir -p /srv/www && echo "srv-page" | sudo tee /srv/www/index.html >/dev/null
sudo chmod -R 755 /srv/www
ls -Zd /srv/www /usr/share/nginx/html
# 预期：/srv/www 的 context 是 var_t 或 default_t，而 /usr/share/nginx/html 是 httpd_sys_content_t
```

### 第 2 步：配置指向它并访问

```bash
sudo tee /etc/nginx/conf.d/srv.conf >/dev/null <<'NGX'
server { listen 8082; root /srv/www; index index.html; }
NGX
sudo semanage port -a -t http_port_t -p tcp 8082
sudo nginx -t && sudo systemctl reload nginx
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8082/
# 预期：403（标签不对，nginx 无权读）
```

### 第 3 步：用 semanage fcontext + restorecon 修

```bash
sudo semanage fcontext -a -t httpd_sys_content_t "/srv/www(/.*)?"
sudo restorecon -Rv /srv/www
ls -Zd /srv/www
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8082/
# 预期：context 变成 httpd_sys_content_t；返回 200
```

| 命令 | 作用 | 为什么要成对用 |
| --- | --- | --- |
| `semanage fcontext -a` | 写"规则"，改的是策略库 | 只改当前标签，重新打标签会丢 |
| `restorecon -Rv` | 按规则刷实际标签 | 只刷标签，不改策略库，重启后失效 |

> **记住这一对**：`semanage fcontext` 记规则、`restorecon` 落实。只做 `chcon` 是临时的，包升级或 relabel 就丢。

### 第 4 步：从审计日志反查

```bash
sudo ausearch -m avc -ts recent 2>/dev/null | tail -20
sudo sealert -a /var/log/audit/audit.log 2>/dev/null | head -20 || echo "没装 setroubleshoot，用 ausearch 也行"
# 预期：能看到 denied { read } for ... tcontext=...:httpd_t 之类，直接点名哪个类型
```

## 四、动手 C：布尔值开关与 AppArmor 对照

### 第 1 步：SELinux 布尔值（能不能连外网/写家目录）

```bash
getsebool httpd_can_network_connect httpd_enable_homedirs
# 预期：两个都是 off
sudo setsebool -P httpd_can_network_connect on
getsebool httpd_can_network_connect
# 预期：on（-P 才会持久化，不加重启就回去）
```

| 布尔值 | 打开后允许 |
| --- | --- |
| `httpd_can_network_connect` | nginx 反代到后端 |
| `httpd_enable_homedirs` | 访问用户家目录 |
| `ftpd_full_access` | FTP 访问家目录 |
| `nis_enabled` | 允许 NIS 相关端口 |

### 第 2 步：AppArmor 侧的对等操作（Ubuntu/Debian）

```bash
sudo aa-status | head -6
ls /etc/apparmor.d/ | head -5
# 预期：列出 loaded/enforce 的 profile 数量与文件名
sudo aa-complain /usr/sbin/nginx 2>/dev/null || sudo aa-complain nginx
sudo aa-status | grep -i nginx
# 预期：nginx 变成 complain 模式（只记不拦）
sudo aa-enforce /usr/sbin/nginx 2>/dev/null || sudo aa-enforce nginx
# 预期：恢复 enforce
```

### 第 3 步：两套机制怎么对照记

| 要做的事 | SELinux | AppArmor |
| --- | --- | --- |
| 看状态 | `getenforce`、`sestatus` | `aa-status` |
| 临时放宽 | `setenforce 0` | `aa-complain <profile>` |
| 恢复严格 | `setenforce 1` | `aa-enforce <profile>` |
| 允许新路径 | `semanage fcontext` + `restorecon` | 编辑 profile 加路径后 `apparmor_parser -r` |
| 允许新端口 | `semanage port -a -t <type> -p tcp <port>` | 通常不需要（按路径不按端口） |
| 看拒绝日志 | `ausearch -m avc -ts recent` | `dmesg \| grep -i apparmor`、`journalctl -k` |

### 第 4 步：清理

```bash
sudo rm -f /etc/nginx/conf.d/srv.conf
sudo semanage port -d -t http_port_t -p tcp 8082 2>/dev/null
sudo semanage fcontext -d "/srv/www(/.*)?" 2>/dev/null
sudo setsebool -P httpd_can_network_connect off 2>/dev/null
sudo systemctl reload nginx 2>/dev/null
echo cleaned
# 预期：cleaned
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 端口起不来，`Permission denied` | 端口不在 `http_port_t` | `semanage port -l \| grep <port>` |
| 静态文件 403 | 目录 context 不对 | `ls -Zd <dir>` |
| 反代 502 且后端正常 | 布尔值没开 | `getsebool httpd_can_network_connect` |
| 配置对、重启就失效 | 只用了 `chcon` | 改用 `semanage fcontext` + `restorecon` |
| 找不到拒绝记录 | 审计服务没开 | `systemctl status auditd` |
| Ubuntu 上服务莫名读不到文件 | AppArmor profile | `dmesg \| grep -i apparmor` |
| `setenforce 0` 后一切正常 | 确认是 SELinux | 按上面修标签，不要长期关 |

## 六、五个坑

1. **一遇问题就 `setenforce 0`**
   现象：线上长期裸奔，出事没人知道。
   怎么避免：只用来确认因果，确认完立刻开回来并按日志修。

2. **用 `chcon` 改标签**
   现象：重启或 relabel 后失效。
   怎么避免：`semanage fcontext` + `restorecon`。

3. **`setsebool` 不加 `-P`**
   现象：重启后配置全丢。
   怎么避免：持久化必须 `-P`。

4. **以为 Debian 系也有 SELinux**
   现象：照抄 RHEL 命令全都 not found。
   怎么避免：先 `aa-status` 确认是 AppArmor。

5. **把 `disabled` 当"最省事"**
   现象：改 `/etc/selinux/config` 需重启，且丢一层防护。
   怎么避免：默认留在 enforcing，用策略解决。

## 七、本章要点与练习

**要点**

- MAC 在 DAC 之上再加一层，所以"权限对也不一定行"；
- SELinux 看标签与端口类型，AppArmor 看路径白名单；
- 端口要 `semanage port -a -t http_port_t`；目录要 `semanage fcontext` + `restorecon`；
- 布尔值用 `setsebool -P` 持久化；
- 确认因果可以临时 permissive/complain，但不要长期关。

**练习**

1. 把 nginx 改到 8081，复现 403/Permission denied，用 `semanage port` 修好。
2. 把站点放 `/srv/www`，先看 `ls -Z` 的差异，再用 `fcontext` + `restorecon` 修。
3. 用 `ausearch -m avc -ts recent` 找出刚才那条拒绝记录，抄下 `tcontext`。
4. 打开 `httpd_can_network_connect`，用 nginx 反代到一个后端验证。
5. 在 Ubuntu 上把 nginx 切到 complain 模式，再切回 enforce，用 `aa-status` 记录变化。
