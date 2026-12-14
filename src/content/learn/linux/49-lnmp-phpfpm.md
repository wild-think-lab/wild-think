---
title: 第 49 章 · LNMP：Nginx 配 PHP-FPM，把动态站点跑起来（手把手）
module: 进阶篇
summary: 先讲清 FastCGI 与 unix socket 的关系、PHP-FPM 的进程池到底怎么算，再一步一步装 PHP-FPM、起 socket、在 Nginx 里写 location 转发、跑通 phpinfo；然后调 pm.max_children、把上传大小三处配一致、禁掉危险函数，最后用慢日志定位一次真实的 502 与 413。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：Nginx 与 php-fpm 都是系统包；本章不涉及任何容器。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y nginx php-fpm php-cli php-mysqlnd` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y nginx php-fpm php-cli php-mysql` | 需 EPEL/Remi，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y nginx php-fpm php-mysql` | 推荐 |
| 只做静态 | 不装 php-fpm | 第 13 章已覆盖 |

```bash
nginx -v 2>&1; php -v 2>&1 | head -1; php-fpm -v 2>&1 | head -1
ls /run/php-fpm/ /run/php/ 2>/dev/null
# 预期：打印 nginx/php 版本；socket 目录可能还不存在（服务没起）
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| php-fpm 包 | `php-fpm`（7.2） | `php-fpm`（8.x） | `php-fpm`（含 `php8.x-fpm`） |
| 池配置 | `/etc/php-fpm.d/www.conf` | 同左 | `/etc/php/*/fpm/pool.d/www.conf` |
| socket 路径 | `/run/php-fpm/www.sock` | 同左 | `/run/php/php8.x-fpm.sock` |
| 服务名 | `php-fpm` | `php-fpm` | `php8.x-fpm` |
| 运行用户 | `apache` | `apache` | `www-data` |
| Nginx 用户 | `nginx` | `nginx` | `www-data` |
| 默认站点 | `/etc/nginx/conf.d/default.conf` | 同左 | `/etc/nginx/sites-enabled/default` |
| SELinux | `httpd_can_network_connect` | 同左 | AppArmor |

> **EOL 坑**：CentOS 7 自带 PHP 5.4/7.2，`php-fpm` 的 socket 默认在 `/run/php-fpm/www.sock`，而很多教程写 `/var/run/php-fpm.sock`，路径不对就 502。它的 `www.conf` 默认 `user = apache`，但 Nginx 以 `nginx` 用户跑，**socket 的属组必须让 nginx 能读写**（`listen.owner/group/mode`）。Ubuntu 的 socket 路径带版本号（`php8.1-fpm.sock`），升级 PHP 后 Nginx 配置不改就 502，这是最常见的"升级即挂"。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo` |
| 站点目录 | `/var/www/watcher` |
| 一个测试域名 | `app.watcher.lan`（用 Host 头或 hosts 访问） |

```bash
ss -lntp | grep -E ':80|:9000' || echo "80/9000 空闲"
id nginx 2>/dev/null || id www-data
# 预期：端口空闲；打印 web 用户
```

## 一、先弄懂：Nginx 不执行 PHP，它只转发

### 静态与动态的分工

```text
请求 /index.php
  → Nginx 发现是 .php，不自己执行
  → 通过 FastCGI 协议把参数（SCRIPT_FILENAME、QUERY_STRING…）发给 php-fpm
  → php-fpm 的 worker 执行脚本，把结果回给 Nginx
  → Nginx 回给浏览器
```

所以 Nginx 配置里必须有 `fastcgi_pass` 指向 php-fpm 的 socket 或 `127.0.0.1:9000`，且 `SCRIPT_FILENAME` 必须能拼出真实文件路径，否则就是 `File not found`。

### unix socket 还是 TCP

| 方式 | 配置 | 优点 | 缺点 |
| --- | --- | --- | --- |
| unix socket | `fastcgi_pass unix:/run/php-fpm/www.sock;` | 少一层 TCP，快；只能本机 | 权限/路径敏感 |
| TCP | `fastcgi_pass 127.0.0.1:9000;` | 跨机、调试直观 | 多一点开销 |

同机部署**优先 socket**，并用 `listen.owner/group/mode` 控制谁能连。

### PHP-FPM 进程池怎么算

```text
pm = dynamic：平时 max_children 上限，按 max_spare/min_spare 伸缩
pm.max_children 粗略 = 可用内存(MB) / 单进程实际占用(MB)
单进程占用用 ps 量：ps -o rss= -C php-fpm | awk '{s+=$1} END {print s/NR/1024" MB"}'
```

`pm.max_children` 给太大 → 内存被吃光触发 OOM；给太小 → 请求排队、502。

## 二、动手 A：跑通第一个 PHP 页面

### 第 1 步：起 php-fpm 并确认 socket

```bash
sudo systemctl enable --now php-fpm 2>/dev/null || sudo systemctl enable --now php8.1-fpm
systemctl is-active php-fpm 2>/dev/null || systemctl is-active php8.1-fpm
sudo ss -lxnp | grep -i php | head -3
# 预期：active；socket 路径出现（/run/php-fpm/www.sock 或 /run/php/php8.x-fpm.sock）
```

### 第 2 步：建站点目录与测试文件

```bash
sudo mkdir -p /var/www/watcher
echo '<?php phpinfo(); ?>' | sudo tee /var/www/watcher/info.php >/dev/null
echo "lnmp ok" | sudo tee /var/www/watcher/index.html >/dev/null
sudo chown -R nginx:nginx /var/www/watcher 2>/dev/null || sudo chown -R www-data:www-data /var/www/watcher
sudo chmod -R 755 /var/www/watcher
# 预期：目录内两个文件，属主为 web 用户
```

### 第 3 步：写 Nginx server 段

```bash
sudo tee /etc/nginx/conf.d/watcher-lnmp.conf >/dev/null <<'EOF'
server {
    listen 80;
    server_name app.watcher.lan;
    root /var/www/watcher;
    index index.html index.php;

    location / {
        try_files $uri $uri/ =404;
    }

    location ~ \.php$ {
        fastcgi_pass unix:/run/php-fpm/www.sock;
        fastcgi_index index.php;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
        include fastcgi_params;
    }

    location ~ /\.(?!well-known) {
        deny all;
    }
}
EOF
sudo nginx -t
# 预期：syntax is ok / test is successful
```

Debian 上把 `fastcgi_pass` 改成 `unix:/run/php/php8.1-fpm.sock`（用 `ls /run/php/` 确认真实名字），并把文件放到 `/etc/nginx/sites-available/` 后 `ln -s` 到 `sites-enabled/`。

### 第 4 步：重载并验证

```bash
sudo systemctl reload nginx
curl -s http://127.0.0.1/ -H 'Host: app.watcher.lan'
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: app.watcher.lan' http://127.0.0.1/info.php
curl -s -H 'Host: app.watcher.lan' http://127.0.0.1/info.php | grep -m1 -o 'PHP Version [0-9.]*'
# 预期：静态页返回 lnmp ok；info.php 返回 200 且页面里含 PHP Version
```

### 第 5 步：故意把 socket 路径写错，复现 502

```bash
sudo sed -i 's#unix:/run/php-fpm/www.sock#unix:/run/php-fpm/wrong.sock#' /etc/nginx/conf.d/watcher-lnmp.conf 2>/dev/null || true
sudo nginx -t >/dev/null 2>&1 && sudo systemctl reload nginx
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: app.watcher.lan' http://127.0.0.1/info.php
sudo tail -3 /var/log/nginx/error.log
# 预期：502；error.log 里出现 "connect() to unix:/run/php-fpm/wrong.sock failed (2: No such file or directory)"
sudo sed -i 's#unix:/run/php-fpm/wrong.sock#unix:/run/php-fpm/www.sock#' /etc/nginx/conf.d/watcher-lnmp.conf 2>/dev/null || true
sudo systemctl reload nginx
# 预期：改回后 200 —— 502 的第一嫌疑永远是"连不上后端"
```

## 三、动手 B：调池、上传、安全与日志

### 第 6 步：量单进程内存，算 max_children

```bash
ps -o rss= -C php-fpm 2>/dev/null | awk '{s+=$1; n++} END {if(n) printf "进程数=%d 平均=%.1fMB 合计=%.0fMB\n", n, s/n/1024, s/1024}'
free -m | awk '/Mem:/ {printf "可用=%sMB\n", $7}'
# 预期：打印 php-fpm 进程数与内存；给出 available，用于手算 max_children
```

### 第 7 步：改池参数（动态伸缩）

```bash
POOL=/etc/php-fpm.d/www.conf; [ -f "$POOL" ] || POOL=$(ls /etc/php/*/fpm/pool.d/www.conf | head -1)
sudo cp -a "$POOL" "$POOL.bak.$(date +%F)"
sudo sed -i -e 's/^pm = .*/pm = dynamic/' \
  -e 's/^pm.max_children = .*/pm.max_children = 20/' \
  -e 's/^pm.start_servers = .*/pm.start_servers = 4/' \
  -e 's/^pm.min_spare_servers = .*/pm.min_spare_servers = 2/' \
  -e 's/^pm.max_spare_servers = .*/pm.max_spare_servers = 6/' "$POOL"
grep -E '^pm(\.| =)' "$POOL" | head -6
sudo systemctl restart php-fpm 2>/dev/null || sudo systemctl restart php8.1-fpm
ps -o rss= -C php-fpm | wc -l
# 预期：配置显示 20/4/2/6；重启后进程数约为 start_servers
```

### 第 8 步：把上传大小三处配一致

```bash
# 1) PHP 侧
PHPINI=$(php --ini | awk -F': ' '/Loaded Configuration File/ {print $2}')
sudo sed -i -e 's/^upload_max_filesize.*/upload_max_filesize = 50M/' -e 's/^post_max_size.*/post_max_size = 55M/' "$PHPINI"
# 2) Nginx 侧
sudo sed -i 's#server_name app.watcher.lan;#server_name app.watcher.lan;\n    client_max_body_size 55m;#' /etc/nginx/conf.d/watcher-lnmp.conf
sudo nginx -t >/dev/null && sudo systemctl reload nginx && sudo systemctl restart php-fpm 2>/dev/null || sudo systemctl restart php8.1-fpm
php -r 'echo ini_get("upload_max_filesize"), " / ", ini_get("post_max_size"), PHP_EOL;'
grep client_max_body_size /etc/nginx/conf.d/watcher-lnmp.conf
# 预期：PHP 显示 50M / 55M；Nginx 显示 55m（post_max_size 要略大于 upload_max_filesize）
```

`client_max_body_size` 小于上传文件 → Nginx 直接 413，请求根本到不了 PHP，所以**三处必须一起调**。

### 第 9 步：关掉危险函数、限制目录

```bash
sudo sed -i 's/^disable_functions =.*/disable_functions = exec,passthru,shell_exec,system,proc_open,popen/' "$PHPINI"
sudo sed -i 's#^;*open_basedir =.*#open_basedir = /var/www/watcher:/tmp#' "$PHPINI"
php -r 'echo "disabled=", ini_get("disable_functions"), PHP_EOL, "basedir=", ini_get("open_basedir"), PHP_EOL;'
sudo systemctl restart php-fpm 2>/dev/null || sudo systemctl restart php8.1-fpm
# 预期：打印禁用函数列表与 open_basedir；服务重启成功
```

再补一条 Nginx 规则，禁止上传目录执行 PHP：

```bash
sudo sed -i '/location ~ \\\.php\$ {/i\    location ^~ /uploads/ { deny all; }' /etc/nginx/conf.d/watcher-lnmp.conf
sudo nginx -t >/dev/null && sudo systemctl reload nginx && echo "uploads 已禁访问"
# 预期：打印提示；后续上传目录即使有 .php 也不会被执行
```

### 第 10 步：开慢日志，定位一次慢请求

```bash
sudo sed -i -e 's/^;*request_slowlog_timeout.*/request_slowlog_timeout = 3s/' -e 's#^;*slowlog =.*#slowlog = /var/log/php-fpm/www-slow.log#' "$POOL"
sudo touch /var/log/php-fpm/www-slow.log 2>/dev/null || sudo mkdir -p /var/log/php-fpm && sudo touch /var/log/php-fpm/www-slow.log
sudo chown -R apache:apache /var/log/php-fpm 2>/dev/null || sudo chown -R www-data:www-data /var/log/php-fpm
sudo systemctl restart php-fpm 2>/dev/null || sudo systemctl restart php8.1-fpm
grep -E 'slowlog|request_slowlog_timeout' "$POOL"
# 预期：两行配置生效；之后有超过 3 秒的请求会自动写入慢日志（含完整调用栈）
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 语法正确 | `nginx -t` | test is successful |
| 静态可访问 | `curl /` | 返回 index 内容 |
| PHP 可执行 | `curl /info.php` | 200 且含 PHP Version |
| socket 正确 | `ss -lxnp \| grep php` | 路径与配置一致 |
| 池参数 | `grep '^pm' pool` | 与规划一致 |
| 上传大小 | `php -r ini_get` + `grep client_max_body_size` | 三处匹配 |
| 危险函数已禁 | `ini_get('disable_functions')` | 含 exec/system |
| 慢日志 | `grep slowlog pool` | 路径有效 |

## 五、五个坑（现象 → 原因 → 处置）

1. **502 Bad Gateway**
   现象：静态页正常，`.php` 全 502。
   原因：`fastcgi_pass` 路径错、socket 不存在、socket 权限不允许 nginx 用户访问、SELinux 拦 `httpd_can_network_connect`（TCP 方式）。
   处置：`ls -l /run/php-fpm/` 看 socket 属主与权限；`journalctl -u php-fpm` 看是否启动失败；`setsebool -P httpd_can_network_connect 1`（仅 TCP 方式需要）。

2. **`File not found`（不是 404，是 FastCGI 报的）**
   现象：页面显示 `File not found.`，Nginx 日志有 `Primary script unknown`。
   原因：`SCRIPT_FILENAME` 拼错，常见是 `root` 没继承到 location 里，或用了 `alias` 导致路径重复。
   处置：在 location 里显式 `fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;`；用 `alias` 时改用 `$request_filename`。

3. **上传报 413 Request Entity Too Large**
   现象：大文件上传直接失败，PHP 日志没有记录。
   原因：Nginx `client_max_body_size` 默认 1m，挡在 PHP 之前。
   处置：Nginx 调大；同时确认 `post_max_size` > `upload_max_filesize`；应用层（框架）也可能有独立限制。

4. **改了 php.ini 不生效**
   现象：`php -i` 显示新值，网站行为没变。
   原因：改的是 CLI 的 ini，FPM 用的是另一个（`php --ini` 与 FPM 的 `-i` 不同）；或没重启 php-fpm（`reload` 不重读 ini 的某些项）。
   处置：用 `php-fpm -i | grep 'Loaded Configuration'` 确认 FPM 的 ini 路径；改完 `systemctl restart`。

5. **偶发 502，重启就好**
   现象：高峰期零星 502，日志 `server reached pm.max_children`。
   原因：`pm.max_children` 太小或单请求太慢，池被占满。
   处置：按内存算 `max_children`；开慢日志找慢脚本；必要时加 `pm.max_requests` 防内存泄漏。

## 六、本章要点与练习

要点：

- Nginx 不做 PHP，只按 FastCGI 协议转发；502 先查"连不连得上后端"。
- 同机优先 unix socket，并用 `listen.owner/group/mode` 控权限。
- `max_children` 按"可用内存 ÷ 单进程内存"算，不凭感觉。
- 上传限制三处一致：Nginx、`upload_max_filesize`、`post_max_size`。

练习：

1. 把 socket 改成 `127.0.0.1:9000`，对比 `ab` 压测下的 QPS 差异。
2. 用 `pm.status_path` 开 FPM 状态页，观察 active/idle 进程随压力变化。
3. 写一个故意 `sleep(5)` 的脚本，触发慢日志并读懂调用栈。
4. 写一份 LNMP 上线检查单：目录权限、socket、上传、禁用函数、慢日志、日志轮转各一条。
