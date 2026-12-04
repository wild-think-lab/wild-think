---
title: 实验报告：把 LAMP 老应用搬进 Docker
description: 清点老 LAMP 环境，镜像装扩展开模块，MySQL 外置、目录挂卷、uid 对齐与迁移核对清单。
date: 2024-03-19
tags: [实验,容器,迁移,后端]
---

### 起因：老应用跑在单机 LAMP 上，换机要手装一遍环境

老式 LAMP 服务器上 Apache、PHP、MySQL 装在同一台机器，换机要靠记忆重走安装、扩编译展、调配置，环境漂移频繁。先把应用容器化，目标不是立刻重写代码，而是把运行环境固化成 Dockerfile 与 Compose：镜像可复现、配置外置、数据走卷、迁移后逐项验证。本文讲清点、镜像构建、数据库外置、目录挂载与权限对齐；源码部署实验在后续批次。

### 迁移前清点：PHP 版本、扩展、php.ini、Apache 模块

动手前先把老环境摸清楚，否则镜像里缺扩展或模块，页面才报白屏或函数不存在。PHP 版本决定基础镜像标签；已装扩展列出来对应到 `docker-php-ext-install`；`php.ini` 的关键项（上传大小、时区、错误显示）整理成挂载配置；Apache 启用模块（rewrite、headers 等）在 Dockerfile 里用 `a2enmod` 打开。

```bash
php -v
php -m
apache2ctl -M
# 查看生效的 php.ini 与关键配置
php --ini
grep -E 'upload_max_filesize|date.timezone|display_errors' /etc/php/*/apache2/php.ini
```

清点结果形成一张对照表：老环境每项依赖、镜像里对应安装方式、配置来源。数据库表结构与字符集也要记下，避免容器库默认字符集导致中文乱码。

### Dockerfile：从 php-apache 基础镜像起

基础镜像按老 PHP 版本选 `php:7.4-apache`（若老应用是其他版本，标签跟随实际版本，不要为了新而升级）。扩展用 `docker-php-ext-install` 编译安装，常见 mysqli、pdo_mysql、gd、mbstring；Apache 模块用 `a2enmod` 开启。站点代码与配置可以 COPY 进镜像，也可以挂卷；上传目录与会话目录必须可写，后续用卷对齐权限。

```dockerfile
FROM php:7.4-apache

RUN docker-php-ext-install mysqli pdo_mysql gd mbstring \
 && a2enmod rewrite headers

COPY conf/zz-app.ini /usr/local/etc/php/conf.d/zz-app.ini
COPY html/ /var/www/html/

RUN chown -R www-data:www-data /var/www/html
EXPOSE 80
```

日志写标准输出与标准错误：Apache `ErrorLog /dev/stderr`、`CustomLog /dev/stdout combined`，这样 `docker logs` 能直接拿到访问与错误日志，不在容器内落文件。

基础镜像要锁版本标签，不用 `latest`；扩展编译若依赖系统库，先装对应开发包再 `docker-php-ext-install`，构建完成后可清理缓存减小镜像层。php.ini 的上传上限、时区、错误显示等关键项整理成 conf.d 下的附加 ini，按环境区分开发与生产的错误显示开关。站点代码 COPY 进镜像便于一次性发布，需要热更新时则把代码目录挂卷，两种方式二选一，不要一边 COPY 一边挂卷互相覆盖。

### MySQL 外置：密码、库与字符集

数据库单独成容器或连外部实例，不跟应用塞进同一个镜像。Compose 里用 `MYSQL_ROOT_PASSWORD` 初始化 root，`MYSQL_DATABASE` 自动建库，`MYSQL_USER` 与 `MYSQL_PASSWORD` 建应用账号；数据目录挂持久卷，初始化脚本放 `/docker-entrypoint-initdb.d`。应用连接信息走环境变量，代码从 getenv 读取，不再写死 `localhost` 与旧密码。

```yaml
services:
  db:
    image: mysql:8.0
    restart: unless-stopped
    environment:
      MYSQL_ROOT_PASSWORD: ${MYSQL_ROOT_PASSWORD}
      MYSQL_DATABASE: appdb
      MYSQL_USER: app
      MYSQL_PASSWORD: ${MYSQL_APP_PASSWORD}
    volumes:
      - ./data/mysql:/var/lib/mysql
    command: --character-set-server=utf8mb4 --collation-server=utf8mb4_0900_ai_ci
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "-uroot", "-p${MYSQL_ROOT_PASSWORD}"]
```

先起数据库并等健康检查通过，再用 `mysqldump` 导出老库、导入容器库；导入前后对比关键表行数。应用账号只给应用库权限，root 密码放 `.env` 不进 Git。

### 配置、上传目录挂卷与 uid 对齐

配置文件与上传目录适合挂卷：配置外置便于不改镜像调参，上传目录持久化避免容器重建丢文件。最容易踩的权限坑是 uid 不一致：容器内 `www-data` 的 uid 与宿主目录所有者不同，上传会报 Permission denied。处理方式是在 Dockerfile 或启动脚本里把运行用户 uid/gid 对齐宿主目录属主，或把宿主目录属主改成容器内 uid；会话目录也要可写并挂卷保留。

```dockerfile
# 对齐宿主传入的 uid/gid（构建或启动时按环境调整）
RUN usermod -u 1000 www-data && groupmod -g 1000 www-data
```

| 迁移环节 | 处理方式 | 核对点 |
| --- | --- | --- |
| PHP 扩展 | docker-php-ext-install 逐项对应 | 老环境 `php -m` 无缺失 |
| Apache 模块 | a2enmod rewrite/headers | 伪静态与响应头正常 |
| 数据库 | 独立容器 + 持久卷 + 环境变量 | 表行数与字符集一致 |
| 上传目录 | 挂卷 + uid/gid 对齐 | 能上传且重启后保留 |
| 会话目录 | 挂卷并授权 www-data | 登录态重启不丢 |
| 日志 | 走 stdout/stderr | docker logs 可见访问错误 |

### 迁移后对比验证清单

验证按"页面、数据、写操作、文件、日志、重启"六项走：`curl -I` 看页面状态码；数据库连接是否正常看应用日志；提交一次表单或下单验证写库；上传一个文件检查落盘目录与权限；`docker compose logs` 看访问与错误日志；`docker compose restart` 后页面、登录态、上传文件仍在。老环境保留一段时间，出问题可回切；代码改动走镜像重建或卷挂载流程，不在运行容器里手改文件。

迁移前后对照记录部署耗时、扩展管理方式、配置来源、回滚速度与资源隔离：容器化后新机器部署主要是拉镜像与起 Compose，扩展在 Dockerfile 里声明可复现，配置集中到环境变量与挂载文件，回滚靠换镜像标签或回切上游。若页面白屏，先看缺哪个扩展或模块，再看数据库连接与目录权限；不要把问题先归结为代码重写。先完成容器化跑通老行为，再谈架构重构，两步分开推进。

### 本章要点

- 迁移前清点 PHP 版本、扩展、php.ini 关键项与 Apache 模块，形成依赖对照表。
- Dockerfile 从对应版本 php-apache 起，扩展用 docker-php-ext-install，模块用 a2enmod。
- MySQL 外置容器，密码与库走环境变量，数据挂卷，字符集显式设 utf8mb4。
- 配置与上传目录挂卷持久化，www-data 的 uid/gid 与宿主目录对齐，解决写权限问题。
- 日志走标准输出错误输出，由 Docker 收集，不在容器内落文件。
- 迁移后按页面、数据、写操作、文件、日志、重启六项验证，老环境保留可回滚。
