---
title: 第 48 章 · Apache httpd：虚拟主机、模块与基本认证（手把手）
module: 进阶篇
summary: 先讲清 MPM（prefork/worker/event）与"一个进程服务多站点"的虚拟主机原理，再一步一步装 httpd/apache2、起默认站点、配两个基于域名的虚拟主机、用 Host 头验证；然后开 rewrite/headers 模块、加 Basic 认证、挂上自签 HTTPS，最后调 MPM 与日志。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：Apache 是系统包，装完就是一个 `httpd`（或 `apache2`）服务。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y httpd mod_ssl` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y httpd mod_ssl` | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y apache2` | 推荐 |
| 源码编译 | 不推荐 | 模块/路径全要自己管，教学成本高 |

```bash
command -v httpd apache2 apachectl apache2ctl 2>/dev/null
rpm -q httpd 2>/dev/null || dpkg -l | grep -E '^ii\s+apache2\s' | head -1
# 预期：列出实际存在的命令与包状态
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 主配置 | `/etc/httpd/conf/httpd.conf` | 同左 | `/etc/apache2/apache2.conf` |
| 站点目录 | `/etc/httpd/conf.d/*.conf` | 同左 | `/etc/apache2/sites-available` + `sites-enabled` |
| 服务名 | `httpd` | `httpd` | `apache2` |
| 运行用户 | `apache` | `apache` | `www-data` |
| 文档根 | `/var/www/html` | 同左 | `/var/www/html` |
| 模块开关 | 直接 `LoadModule` | 同左 | `a2enmod` / `a2dismod` |
| 语法检查 | `apachectl configtest` | 同左 | `apache2ctl configtest` |
| 默认 MPM | prefork | event | event |

> **EOL 坑**：CentOS 7 的 httpd 2.4.6 默认 **prefork**，`mod_http2` 也没有，想上 HTTP/2 必须换 SCL 或升级系统。它的 `conf.d/welcome.conf` 会在没有 `index.html` 时显示测试页且返回 403，新手常误判为权限问题——删掉该文件或放一个 `index.html` 即可。Ubuntu 20.04+ 默认 event MPM，`a2enmod` 改完必须 `systemctl reload apache2`，只 `restart` 会断连接。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo` |
| 两个测试域名 | 本章用 `a.watcher.lan`、`b.watcher.lan`（用 Host 头访问，不改 DNS） |
| 可选证书 | 第 37 章自建 CA 的证书 |

```bash
ss -lntp | grep -E ':80|:443' || echo "80/443 空闲"
hostname -I
# 预期：端口空闲；打印本机 IP
```

## 一、先弄懂：MPM 与虚拟主机

### MPM 决定"怎么并发"

| MPM | 模型 | 优点 | 缺点 |
| --- | --- | --- | --- |
| prefork | 每请求一进程 | 兼容老模块（如 mod_php） | 内存高 |
| worker | 多进程 + 多线程 | 内存省 | 线程安全问题 |
| event | 多进程 + 线程 + 异步连接 | 高并发省资源 | 老模块不兼容 |

查当前用的是哪个：`httpd -V | grep MPM` 或 `apache2ctl -V | grep MPM`。

### 虚拟主机：一个 80 端口服务多个站点

```text
浏览器 → 连 IP:80 → 发 HTTP 请求头 Host: a.watcher.lan
Apache 按 ServerName/ServerAlias 匹配 <VirtualHost>，选对应 DocumentRoot
```

所以"两个域名都指向同一台机器"完全没问题，**关键是 Host 头**，不是 IP。用 `curl -H 'Host: …'` 就能本地验证，不需要改 DNS。

### 配置文件加载顺序

| 路径 | 作用 |
| --- | --- |
| 主配置 | 全局：监听端口、模块、日志格式、MPM |
| `conf.d/*.conf`（RHEL） | 站点与功能片段，按文件名字典序加载 |
| `sites-enabled/*.conf`（Debian） | 由 `a2ensite` 建的软链接 |
| `.htaccess` | 目录级覆盖（需 `AllowOverride`） |

## 二、动手 A：两个虚拟主机跑起来

### 第 1 步：装并起默认站点

```bash
sudo systemctl enable --now httpd 2>/dev/null || sudo systemctl enable --now apache2
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1/
# 预期：200（RHEL 若显示 403 测试页，先删 /etc/httpd/conf.d/welcome.conf 再 reload）
```

### 第 2 步：建两个站点目录

```bash
sudo mkdir -p /var/www/a /var/www/b
echo "site A on $(hostname)" | sudo tee /var/www/a/index.html >/dev/null
echo "site B on $(hostname)" | sudo tee /var/www/b/index.html >/dev/null
sudo chown -R apache:apache /var/www/a /var/www/b 2>/dev/null || sudo chown -R www-data:www-data /var/www/a /var/www/b
ls -l /var/www/a /var/www/b
# 预期：两个目录各有 index.html，属主为 web 用户
```

### 第 3 步：写虚拟主机配置（按发行版放对位置）

```bash
# RHEL 系：/etc/httpd/conf.d/watcher-vhosts.conf
sudo tee /etc/httpd/conf.d/watcher-vhosts.conf >/dev/null <<'EOF'
<VirtualHost *:80>
    ServerName a.watcher.lan
    DocumentRoot /var/www/a
    ErrorLog /var/log/httpd/a-error.log
    CustomLog /var/log/httpd/a-access.log combined
    <Directory /var/www/a>
        Require all granted
        AllowOverride None
    </Directory>
</VirtualHost>

<VirtualHost *:80>
    ServerName b.watcher.lan
    DocumentRoot /var/www/b
    ErrorLog /var/log/httpd/b-error.log
    CustomLog /var/log/httpd/b-access.log combined
</VirtualHost>
EOF
sudo apachectl configtest
# 预期：Syntax OK
```

Debian/Ubuntu 等价做法：

```bash
sudo tee /etc/apache2/sites-available/a.conf >/dev/null <<'EOF'
<VirtualHost *:80>
    ServerName a.watcher.lan
    DocumentRoot /var/www/a
    ErrorLog ${APACHE_LOG_DIR}/a-error.log
    CustomLog ${APACHE_LOG_DIR}/a-access.log combined
</VirtualHost>
EOF
sudo sed 's#/var/www/a#/var/www/b#; s#a.watcher.lan#b.watcher.lan#; s#a-error#b-error#; s#a-access#b-access#' /etc/apache2/sites-available/a.conf | sudo tee /etc/apache2/sites-available/b.conf >/dev/null
sudo a2ensite a b >/dev/null && sudo apache2ctl configtest
# 预期：Syntax OK
```

### 第 4 步：重载并用 Host 头验证

```bash
sudo systemctl reload httpd 2>/dev/null || sudo systemctl reload apache2
curl -s -H 'Host: a.watcher.lan' http://127.0.0.1/
curl -s -H 'Host: b.watcher.lan' http://127.0.0.1/
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: c.watcher.lan' http://127.0.0.1/
# 预期：分别输出 site A / site B；未匹配的域名返回默认站点（200）或 403，取决于是否有默认 vhost
```

### 第 5 步：开模块（rewrite、headers）

```bash
# RHEL：模块多在 conf.modules.d，通常已加载
httpd -M 2>/dev/null | grep -E 'rewrite_module|headers_module' | head -2
# Debian：
sudo a2enmod rewrite headers >/dev/null 2>&1; sudo systemctl reload apache2 2>/dev/null || true
apache2ctl -M 2>/dev/null | grep -E 'rewrite_module|headers_module' | head -2
# 预期：两个模块都在列表里
```

在站点里加一条改写与一条安全头，验证模块真的生效：

```bash
sudo sed -i '/<\/VirtualHost>/i\    RewriteEngine On\n    RewriteRule ^/old$ /index.html [R=301,L]\n    Header always set X-Lab "watcher"' /etc/httpd/conf.d/watcher-vhosts.conf 2>/dev/null || true
sudo apachectl configtest && sudo systemctl reload httpd 2>/dev/null
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' -H 'Host: a.watcher.lan' http://127.0.0.1/old
curl -sI -H 'Host: a.watcher.lan' http://127.0.0.1/ | grep -i '^x-lab'
# 预期：301 且跳 /index.html；响应头出现 X-Lab: watcher
```

## 三、动手 B：认证、HTTPS 与调优

### 第 6 步：加 Basic 认证

```bash
sudo htpasswd -cb /etc/httpd/.htpasswd mizuno 'Watcher#2026' 2>/dev/null || sudo htpasswd -cb /etc/apache2/.htpasswd mizuno 'Watcher#2026'
sudo sed -i 's#<Directory /var/www/a>#<Directory /var/www/a>\n        AuthType Basic\n        AuthName "Watcher Area"\n        AuthUserFile /etc/httpd/.htpasswd\n        Require valid-user#' /etc/httpd/conf.d/watcher-vhosts.conf 2>/dev/null || true
sudo apachectl configtest && sudo systemctl reload httpd 2>/dev/null
curl -s -o /dev/null -w 'no-auth=%{http_code}\n' -H 'Host: a.watcher.lan' http://127.0.0.1/
curl -s -o /dev/null -w 'with-auth=%{http_code}\n' -u mizuno:'Watcher#2026' -H 'Host: a.watcher.lan' http://127.0.0.1/
# 预期：no-auth=401，with-auth=200
```

Debian 上把 `AuthUserFile` 指到 `/etc/apache2/.htpasswd`，并确保 `Require valid-user` 在 `<Directory>` 内。

### 第 7 步：挂自签 HTTPS（用第 37 章的 CA）

```bash
sudo mkdir -p /etc/pki/tls/lab 2>/dev/null || sudo mkdir -p /etc/ssl/lab
# 若已有第 37 章产物：
sudo ls /etc/pki/tls/lab 2>/dev/null || echo "把 37 章的 server.crt/server.key/ca.crt 放到这里"
# RHEL 示例（证书就绪后再执行）：
# sudo tee /etc/httpd/conf.d/watcher-ssl.conf >/dev/null <<'EOF'
# <VirtualHost *:443>
#   ServerName a.watcher.lan
#   DocumentRoot /var/www/a
#   SSLEngine on
#   SSLCertificateFile /etc/pki/tls/lab/server.crt
#   SSLCertificateKeyFile /etc/pki/tls/lab/server.key
#   SSLCertificateChainFile /etc/pki/tls/lab/ca.crt
# </VirtualHost>
# EOF
echo "证书就绪后启用 443 配置"
# 预期：打印证书目录状态与后续动作
```

### 第 8 步：调 MPM（event + 合理进程数）

```bash
httpd -V 2>/dev/null | grep -i mpm || apache2ctl -V | grep -i mpm
sudo tee /etc/httpd/conf.modules.d/00-mpm.conf >/dev/null 2>&1 <<'EOF'
LoadModule mpm_event_module modules/mod_mpm_event.so
EOF
sudo tee /etc/httpd/conf.d/watcher-mpm.conf >/dev/null 2>&1 <<'EOF'
<IfModule mpm_event_module>
    StartServers             3
    MinSpareThreads          25
    MaxSpareThreads          75
    ThreadsPerChild          25
    MaxRequestWorkers        150
    MaxConnectionsPerChild   10000
</IfModule>
EOF
sudo apachectl configtest && sudo systemctl restart httpd 2>/dev/null
sudo apachectl -M 2>/dev/null | grep mpm
# 预期：只加载一个 mpm（event）；重启后服务 active
```

`MaxRequestWorkers` 受 `ulimit -n` 与内存约束：每个 worker 约占几 MB，公式粗算 `内存GB × 100` 附近，别照抄。

### 第 9 步：日志与轮转

```bash
sudo tail -2 /var/log/httpd/a-access.log 2>/dev/null || sudo tail -2 /var/log/apache2/a-access.log
sudo ls /etc/logrotate.d/ | grep -E 'httpd|apache2'
# 预期：能看到刚才 curl 的访问记录；logrotate 已有对应规则（系统自带）
```

### 第 10 步：压一下看并发（可选）

```bash
sudo dnf install -y httpd-tools 2>/dev/null || sudo apt install -y apache2-utils 2>/dev/null
ab -n 200 -c 20 -H 'Host: a.watcher.lan' http://127.0.0.1/ 2>/dev/null | grep -E 'Requests per second|Failed requests'
# 预期：打印每秒请求数与失败数（失败应为 0）
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 语法正确 | `apachectl configtest` | `Syntax OK` |
| 服务在跑 | `systemctl is-active httpd` | `active` |
| 默认站点 | `curl -I 127.0.0.1` | 200 |
| 虚拟主机 | `curl -H 'Host: a.watcher.lan'` | 返回 A 站点内容 |
| 模块已开 | `httpd -M \| grep rewrite` | 有 rewrite_module |
| 重写生效 | `curl /old` | 301 到 /index.html |
| 认证生效 | 无凭据 401 / 有凭据 200 | 符合 |
| HTTPS | `curl -k https://…` | 200 |
| MPM | `apachectl -M \| grep mpm` | 只有 event |

## 五、五个坑（现象 → 原因 → 处置）

1. **本地 `curl 127.0.0.1` 正常，域名访问却进了默认站点**
   现象：两个域名打开都是同一页。
   原因：虚拟主机缺 `ServerName`，或请求没带正确 Host 头；也可能是默认 vhost 排在前面先匹配。
   处置：`curl -H 'Host: …'` 验证；确认 `NameVirtualHost` 不需要再写（2.4 已废弃）；把默认 vhost 放最后。

2. **403 Forbidden，但文件权限看着没问题**
   现象：目录 755、文件 644，仍然 403。
   原因：SELinux 上下文不对（`/var/www` 之外的自定义目录）、或上级目录缺 `x` 权限、或 `Require all denied` 覆盖。
   处置：`ls -Zd 目录` 检查 `httpd_sys_content_t`；`sudo semanage fcontext -a -t httpd_sys_content_t "/data/www(/.*)?" && restorecon -Rv /data/www`；检查 `namei -l 完整路径`。

3. **改了配置文件 reload 无效**
   现象：重启前正常，改了不生效。
   原因：RHEL 改在 `conf.d` 但文件名排序被覆盖；Debian 改在 `sites-available` 却没 `a2ensite`。
   处置：`httpd -S` 列出最终 vhost 与来源文件；Debian 用 `apache2ctl -S` 看 `sites-enabled` 是否包含。

4. **上传大文件报 413 / 后端拒绝**
   现象：表单上传失败。
   原因：`LimitRequestBody` 或反代层限制；PHP 侧还有 `upload_max_filesize`。
   处置：Apache 侧调 `LimitRequestBody`，反代调 `client_max_body_size`，应用侧调 PHP 配置，三处要一致。

5. **高并发下大量 503 / 进程打满**
   现象：`ab` 压测出现失败，日志 `server reached MaxRequestWorkers`。
   原因：MPM 并发上限太低，或句柄上限不足。
   处置：提高 `MaxRequestWorkers` 并同步调 `LimitNOFILE`（第 46 章）；用 `mod_status` 观察 BusyWorkers。

## 六、本章要点与练习

要点：

- MPM 决定并发模型：event 适合高并发，prefork 兼容老模块。
- 虚拟主机靠 Host 头匹配，`curl -H` 就能本地验证。
- RHEL 看 `conf.d` 文件名字典序，Debian 看 `sites-enabled` 软链。
- 403 多半是 SELinux 上下文或路径权限链。

练习：

1. 加第三个 vhost，用 `ServerAlias` 让两个域名指向同一站点，验证。
2. 用 `httpd -S` 输出解释每个 vhost 的来源文件与匹配顺序。
3. 把 `/var/www/a` 换到 `/data/www/a`，完整走一遍 SELinux 打标签流程。
4. 对比 Nginx 与 Apache：静态文件、反代、模块生态各写 3 条差异与选型建议。
