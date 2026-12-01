---
title: 第 13 章 · 部署 Web 服务：Nginx 从装到能对外
module: 熟练篇
summary: 装好 Nginx，跑通静态站点与反向代理，讲清配置包含、校验重载与 502/403 排查。
minutes: 50
---

## 一、先弄懂它是什么

把 Nginx 想成小区门口的收发室：外部访客先到前台，前台要么直接把现成传单递给访客（返回静态文件），要么把访客领到里面的办公室（转发给后端应用）。慢连接、证书、并发接待、统一登记这些杂事，都由前台统一处理。

一句话定义：Nginx 是一款 HTTP 前置服务，接住外部连接，自己返回静态文件，或把请求反向代理给后端应用。边界：它不写业务逻辑，也替不了后端；后端慢导致的 504 是后端问题，不是 Nginx 能在网关层修好的。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| server block | 一个虚拟主机配置块，按 listen 端口与 server_name 域名区分不同站点 |
| root 与 index | root 指定站点文件所在目录，index 指定默认首页文件名 |
| proxy_pass | 反向代理指令，把当前请求转发给后面的后端服务地址 |
| X-Forwarded-For | 代理链上记录客户端 IP 的请求头，X-Real-IP 则单独记录最外层客户端 IP |
| fastcgi_pass | 把 PHP 请求转发给 php-fpm 的指令，可指向 socket 文件或 127.0.0.1:9000 |

## 二、动手：把 Nginx 从装到能对外跑通

**Step 1｜确认前提，按系统装上 Nginx**

为什么：先确认包管理器与系统版本，再选对应安装路径；装完要确认服务真的在 80 端口监听，而不是只看包安装成功。

```bash
# Debian/Ubuntu
sudo apt-get update
sudo apt-get install -y nginx
# RHEL/CentOS/Fedora
sudo dnf install -y nginx
sudo systemctl enable --now nginx
# 预期：enable 写入开机自启，now 立即启动；下面能看到 80 端口在监听、本机有应答
ss -lntp | grep ':80'
curl -I http://127.0.0.1
```

偏差排查：`ss` 查不到 80 说明服务没起来，先 `systemctl status nginx` 看报错；`command not found` 说明包名或软件源不对，核对发行版与源配置。

**Step 2｜看懂配置包含关系，写第一个静态站点**

为什么：主配置 `nginx.conf` 用 `include` 把站点配置拉进来；站点配置放独立文件，改一个站不影响其它站，也避免把所有规则塞进主配置。

```nginx
# /etc/nginx/conf.d/example.conf
# 主配置 include conf.d/*.conf；Debian 系还 include sites-enabled/*，二选一别重复
server {
    listen 80;
    server_name example.com;
    root /var/www/example;
    index index.html;
    location / {
        try_files $uri $uri/ =404;
    }
}
```

```bash
sudo mkdir -p /var/www/example
echo 'hello example' | sudo tee /var/www/example/index.html
# 预期：目录与首页文件就位；带 Host 头访问能取回首页内容
curl -H "Host: example.com" http://127.0.0.1
sudo chown -R nginx:nginx /var/www/example 2>/dev/null || sudo chown -R www-data:www-data /var/www/example
```

偏差排查：返回 403 多为目录权限不足或缺 index 文件；返回 404 多为 `root` 路径与文件实际位置不一致，用 `ls -l` 对照配置。

**Step 3｜配反向代理，并透传真实客户端信息**

为什么：后端应用只监听本机或内网端口，Nginx 在前面接 80；必须把真实客户端 IP 透传过去，否则后端日志里的来源全是 Nginx 的地址，无法审计。

```nginx
# /etc/nginx/conf.d/app.conf
upstream app_backend {
    server 192.0.2.11:8080 max_fails=3 fail_timeout=10s;
    server 192.0.2.12:8080 max_fails=3 fail_timeout=10s;
    keepalive 32;
}
server {
    listen 80;
    server_name app.example.com;
    location / {
        proxy_pass http://app_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_connect_timeout 3s;
        proxy_read_timeout 30s;
    }
}
```

偏差排查：后端日志里来源 IP 全是上游地址，说明 `X-Forwarded-For`、`X-Real-IP` 没配，或后端没有解析这两个头；`proxy_http_version 1.1` 配合 `Connection ""` 才能复用长连接，否则每次请求都新建连接。

**Step 4｜先校验再平滑重载，排查 80/443 被拦**

为什么：改完配置必须先 `nginx -t` 校验语法，再 `systemctl reload` 平滑生效；reload 不断已有连接，restart 会把现有连接全部切断。

```bash
sudo nginx -t
# 预期：输出 syntax ok 与 test is successful；有报错先按行号修，不要 reload
sudo systemctl reload nginx
# 预期：reload 无报错；ss -lntp 仍显示 80 在监听，已有连接不被切断
```

```bash
# 外部不通时再查防火墙；RHEL/Firewalld
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --permanent --add-service=https
sudo firewall-cmd --reload
# Ubuntu/ufw：sudo ufw allow 80/tcp && sudo ufw allow 443/tcp
```

SELinux 拦截的典型现象：站点目录在 `/data` 等非默认位置时 Nginx 返回 403，审计日志里有 avc denied。先 `sudo ausearch -m avc -ts recent` 看记录，再用 `semanage fcontext` 配合 `restorecon` 恢复上下文，不要直接整体关闭 SELinux。本机 curl 通、外部不通先查防火墙与安全组；本机就不通，先查服务是否起来与配置语法。

**Step 5｜接 php-fpm 组成 LNMP，读懂 502 的三种根因**

为什么：PHP 页面要交给 php-fpm 处理；`fastcgi_pass` 指向 socket 文件还是 `127.0.0.1:9000`，必须和 php-fpm 实际监听位置一致，写错就是 502。

```nginx
server {
    listen 80;
    server_name php.example.com;
    root /var/www/php;
    index index.php index.html;
    location ~ \.php$ {
        fastcgi_pass unix:/run/php-fpm/www.sock;
        # 若 php-fpm 监听 TCP，则写 fastcgi_pass 127.0.0.1:9000;
        fastcgi_index index.php;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
    }
}
```

先 `sudo systemctl status php-fpm` 确认 active (running)，并用 `ls /run/php-fpm/www.sock` 看到 socket 文件，再往下判断。

502 的三种根因：一是 php-fpm 没起，`systemctl status php-fpm` 不是 active，先启动并 enable；二是 socket 路径写错，用 `ls -l` 对比 Nginx 配置与 fpm 配置里的 listen 路径；三是权限不足，socket 文件属主或 SELinux 上下文不允许 Nginx 读写，看 error.log 与 avc 记录。

## 三、判据表

这张表左边是屏幕上真实会出现的现象，中间是最可能的原因，右边是先查的命令或检查点。

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `nginx -t` 报 directive 行号错误 | 配置语法、分号或括号写错 | 按报错行号改完再跑 `nginx -t`，通过后才 reload |
| 本机 curl 通，外部访问不到 | 防火墙或安全组没放 80/443 | `sudo firewall-cmd --list-all` 或 `sudo ufw status`，核对端口规则 |
| 静态页面返回 403 | 目录权限不足、缺 index 或 SELinux 拦截 | 查 `root` 目录属主与 `index` 指令，`ausearch -m avc -ts recent` 看拦截 |
| 静态页面返回 404 | root 路径与文件实际位置不一致 | `ls -l /var/www/example` 对照配置里的 `root` |
| 反代后端返回 502 | 后端没监听、地址端口错或被防火墙拦 | 看 `/var/log/nginx/error.log` 的 `connect() failed`，先 `ss -lntp` 确认后端在听 |
| PHP 页面返回 502 | php-fpm 没起、socket 路径错或权限不足 | `systemctl status php-fpm`，对比 fastcgi_pass 路径与 fpm listen，查 error.log |

## 四、五个坑

1. **改完直接 restart，不先 `nginx -t` 校验**：配置里一个分号漏写，restart 会让服务带着错误配置起来，甚至起不来；就算语法侥幸通过，restart 也会切断所有已有连接。后果是发布瞬间正在访问的用户全部掉线。正确顺序是先 `nginx -t` 通过，再 `systemctl reload` 平滑生效。
2. **站点配置写进主配置，或被两处重复包含**：把多个站点规则全堆在 `nginx.conf` 里，改一次要动主配置；更常见的是同一站点既写在 `conf.d` 又写在 `sites-enabled`，两套规则互相覆盖。后果是行为与预期不符，排查时不知道哪份配置在生效。站点一律放独立文件，每个站一份。
3. **反代只写 `proxy_pass`，不透传客户端头**：后端拿不到真实来源 IP，日志、限流、风控全部基于 Nginx 地址判断。后果是攻击与异常请求无法按真实来源定位，后端按 IP 做的限流也会误伤整段代理流量。`Host`、`X-Real-IP`、`X-Forwarded-For` 必须一起配。
4. **80/443 不通就关防火墙或关 SELinux**：被拦时图省事把防火墙放开、把 SELinux 切到关闭，确实能临时访问，但防护层同时消失。后果是主机暴露在扫描与越权访问之下，后续出问题也没有拦截记录。应先定位是哪条规则、哪条 avc 记录在拦，做精确放行。
5. **`fastcgi_pass` 凭经验写死 9000，不核对 fpm 实际监听**：不同发行版的 php-fpm 默认监听位置不同，有的走 socket，有的走 TCP；照抄教程写 9000，而本机 fpm 听的是 socket，连接自然失败。后果是 PHP 页面一律 502。动手前先 `systemctl status php-fpm` 与 `ls` 确认监听方式，两边路径对齐。

## 五、检查清单

```text
[ ] 能用 apt 或 dnf 装上 Nginx，enable --now 后 80 端口在监听，本机 curl 有应答
[ ] 说清 nginx.conf 与 conf.d/sites-enabled 的 include 关系，站点配置放在独立文件里
[ ] 静态站点配了 root 与 index，try_files 兜底 404，目录属主与权限正确
[ ] 反代配了 proxy_pass，并透传 Host、X-Real-IP、X-Forwarded-For 与 Proto
[ ] 改配置先 nginx -t 校验，通过后 systemctl reload，不用 restart 切断连接
[ ] 遇到 80/443 被拦会先查防火墙规则，再看 SELinux 审计记录做精确放行
[ ] 能分清 php-fpm 502 的三种根因：服务没起、socket 路径错、权限不足
```
