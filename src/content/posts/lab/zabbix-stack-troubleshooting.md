---
title: 实验：Zabbix 502 / 前端空白 / 数据库连不上的分层排错
description: 监控前端三层分层排查、网关错误三种成因、白屏配置权限与扩展、数据库连接授权和上限核对、日志定位与恢复复查。
date: 2026-11-20
tags: [监控,MySQL,Linux,排障]
---

### 起因：重装后三种故障表现，先分层再动手

Zabbix 重装或迁移后最常见三种表现：打开页面 502 Bad Gateway、页面全白但返回 200、提示数据库错误。三者分别落在不同层，混在一起逐条翻配置会浪费很多时间。实验思路是先判断坏在"能不能出字节"还是"出的是错误内容"，再沿 Web 服务器、PHP-FPM、数据库、后台 server 的顺序逐层排除，每层都有明确的状态命令、监听端口与日志位置，不靠猜。

### 三层排查模型：Nginx、PHP-FPM、MySQL

请求链路是浏览器到 Nginx，再由 Nginx 通过 FastCGI 交给 PHP-FPM，PHP 脚本读取配置后连接 MySQL；zabbix-server 是独立后台进程，自己连库采集与写入数据。分层判据很直接：先用 curl 看 HTTP 状态码，502 说明上游 FPM 没有返回合法响应；200 但页面空白，说明 PHP 执行时报错或中断；提示数据库错误，再进数据库层与 server 配置。

```bash
curl -I http://127.0.0.1/zabbix/
curl -s http://127.0.0.1/zabbix/ | head
systemctl status nginx php-fpm mariadb zabbix-server
ss -lntp | grep -E ':80|:9000|:3306|:10051'
```

每一层先确认服务是否 active、端口是否监听，再看对应错误日志。状态与监听正常却仍故障，才往上一层查配置与权限。不要在没确认 FPM 状态时就改 Nginx 配置，也不要在数据库授权未核对前反复改密码。

### 502 的三种成因：FPM 未起、socket 路径、超时与进程池

502 几乎总是 FPM 层问题，常见三种成因。一是 FPM 进程未启动，Nginx 连不上 FastCGI 端口；二是 socket 路径或 TCP 地址不匹配，Nginx 的 `fastcgi_pass` 指向的路径与 FPM 实际监听不一致；三是进程池耗尽或超时，并发请求挤不进子进程，偶发 502。

```bash
systemctl status php-fpm
ss -lntp | grep -E '9000|php'
tail -50 /var/log/php-fpm/error.log
tail -50 /var/log/nginx/error.log
php-fpm -t
```

| 现象 | 常见原因 | 处理方向 |
| --- | --- | --- |
| connect failed 到 9000 | FPM 未启动或端口不对 | 启动服务，核对 fastcgi_pass 地址 |
| Permission denied 访问 socket | SELinux 或 socket 权限 | 调整策略或改用 TCP 连接 |
| FPM 启动即退出 | 配置语法错或目录缺失 | php-fpm -t 校验后修正 |
| 偶发 502 | 进程池耗尽或超时 | 调 pm.max_children，核对并发与超时 |

进程池耗尽的判据是 FPM 错误日志出现达到 `pm.max_children` 上限的记录；语法错误用 `-t` 先校验，避免改完服务起不来。

### 前端空白：zabbix.conf.php、权限与扩展

页面返回 200 却空白，多为 PHP 执行出错而 `display_errors` 关闭，浏览器拿不到可见内容。先看 PHP 错误日志而不是直接开 display_errors：检查 `zabbix.conf.php` 里数据库主机、库名、账号密码是否正确，配置文件目录与文件权限是否允许 PHP 读取；再核对必备 PHP 扩展，bcmath、gd、mysqli、ldap、xmlreader、xmlwriter 缺一个都可能白屏。

```bash
php -i | grep -E 'error_log|log_errors|display_errors'
tail -100 /var/log/php-fpm/www-error.log
sudo -u apache php -f /usr/share/zabbix/index.php 2>&1 | head -30
php -m | grep -E 'bcmath|gd|mysqli|ldap|xmlreader|xmlwriter'
```

命令行以 Web 用户身份执行入口脚本，能绕过 Web 层直接暴露 PHP 报错。`session.save_path` 不存在或不可写也会导致中断；SELinux 拦截读取配置文件时，表现类似配置错误，需要用上下文查询核对。白屏类问题优先看 www-error.log，扩展缺失是最容易误判为前端故障的一类。

### 数据库连不上：max_connections 与授权

数据库报错形如访问被拒绝，或无法通过 socket 连接。先确认 MariaDB/MySQL 服务状态与端口，再用应用账号实测连接：账号密码、来源主机授权是否匹配、socket 路径是否一致、连接数是否已满、schema 是否导入。授权的 host 部分是关键，`'zabbix'@'localhost'` 与 `'zabbix'@'127.0.0.1'` 是两条不同记录。

```bash
systemctl status mariadb
ss -lntp | grep 3306
mysql -uzabbix -p'<pwd>' -h127.0.0.1 zabbix -e 'select 1;'
SHOW STATUS LIKE 'Threads_connected';
SHOW VARIABLES LIKE 'max_connections';
```

连接数满时对比已连接线程数与 `max_connections`，必要时调整上限并排查连接泄漏。表不存在说明 schema 未导入；socket 报错统一用 `-h127.0.0.1` 或在配置里写一致的 socket 路径。授权后刷新权限，再分别用前端配置与 server 配置里的账号实测一次。

### zabbix-server.log 关键字定位与恢复后自监控

前端能打开但没有数据，问题在后台 server 进程。查看 server 状态与日志，按关键字定位：连不上数据库、无法连接代理、轮询器未启动、配置读取被拦截。SELinux 拦截读取 `/etc/zabbix/zabbix_server.conf` 时，日志也会报数据库连接失败，需要核对文件上下文。

```bash
systemctl status zabbix-server
tail -100 /var/log/zabbix/zabbix_server.log
grep -E 'DBHost|DBName|DBUser|DBPassword|StartPollers' /etc/zabbix/zabbix_server.conf
ls -Z /etc/zabbix/zabbix_server.conf
```

恢复后不要立刻收工：确认前端能登录、最新数据有更新、代理主机状态正常、告警规则与自监控指标在采集。把这次故障的日志位置、判据命令与根因补进排查手册；分层验证脚本按服务状态、监听、HTTP、PHP、数据库、日志尾的顺序输出，一眼看出坏在哪一层。

排查顺序先确认入口服务存活，再判断响应字节类型：无响应或拒绝连接向前查 Web 与 FPM，有响应但内容错误再进 PHP 与数据库。每一层只改一个变量并复验，避免同时动多个配置导致无法归因。恢复后核对前端语言包、时区与历史图表是否正常，确认采集队列没有积压，再把故障现象与根因记入实验记录。

配置文件权限与属主也要核对：PHP 用户无法读取配置时，同样表现为白屏或数据库错误，不要只盯着账号密码判断。

### 本章要点

- 排查先按 Nginx、PHP-FPM、MySQL、server 分层，用状态码区分无字节响应与错误内容。
- 502 先看 FPM 是否启动、socket 或端口是否匹配、进程池是否耗尽与超时。
- 白屏先看 PHP 错误日志，核对 zabbix.conf.php、文件权限与必备扩展。
- 数据库连接失败核对账号与 host 授权、socket 路径、连接数上限与 schema 导入。
- server 日志按数据库、代理、轮询器关键字定位，恢复后验证自监控采集并沉淀手册。
