---
title: 实验报告式教程：从零源码部署一套 LAMP
description: 按实验报告体例源码部署 LAMP：编译顺序、网页与脚本联动、数据库初始化、站点目录权限、脚本验证与整链路排查。
date: 2025-07-26
tags: [入门,后端,实验,Linux]
minutes: 45
featured: true
---

### 起因：源码编译看清依赖链，包管理器留给生产

LAMP 由 Web 服务器、数据库和脚本语言三层拼成：httpd 识别 .php 交给 PHP 模块，PHP 再连 MySQL。生产多用包管理器或容器，教学用源码编译能看清 APR、apxs、PHP 的真实依赖。本篇按实验报告体例走编译环境与顺序、httpd 与虚拟主机权限、MySQL 初始化、PHP 模块联动、phpinfo 验证，以及 .php 被当文本下载排查和静态到连库整链路验证。命令以 httpd 2.4 + PHP 7.x 为准。

### 编译环境与依赖顺序

源码编译前先补齐 gcc、make 和各开发库。依赖链固定为 APR → APR-Utils → httpd → PHP，MySQL 可并行准备；顺序颠倒后面必然报缺依赖。APR 是 Apache 可移植运行库，APR-Utils 是补充工具库，httpd 链接两者，PHP 再依赖 httpd 提供的 apxs 工具把自己编译成模块。

```bash
# 准备编译环境（CentOS/RHEL；Rocky 用 dnf，Ubuntu 用 apt 对应 dev 包）
yum install -y gcc gcc-c++ make wget
yum install -y pcre pcre-devel openssl openssl-devel zlib zlib-devel
yum install -y libxml2-devel libcurl-devel libpng-devel libjpeg-devel freetype-devel

# APR
cd /usr/local/src && tar -xf apr-1.7.0.tar.gz && cd apr-1.7.0
./configure --prefix=/usr/local/apr && make -j$(nproc) && make install

# APR-Utils，必须指向上一步 APR
cd /usr/local/src && tar -xf apr-util-1.6.1.tar.gz && cd apr-util-1.6.1
./configure --prefix=/usr/local/apr-util --with-apr=/usr/local/apr
make -j$(nproc) && make install
```

`--prefix` 决定安装位置，后面 httpd 的 `--with-apr`、`--with-apr-util` 要指到这些路径；`--with-apr` 找不到正确版本时，httpd 会链接到系统旧库，后续运行出错。编译用 `-j$(nproc)` 并行加速。先确认机器上没有自带 httpd 占用 80 端口，避免两个 Apache 抢端口。

### httpd 编译、--enable-so 与虚拟主机权限

编译 httpd 时 `--enable-so` 开启动态模块加载，PHP 模块就靠这个能力挂进来；`--enable-rewrite` 支持 URL 重写；prefork 多进程模型配合非线程安全的 PHP 模块更稳。装完先起服务，确认 80 端口监听、首页返回 200，再配虚拟主机。

```bash
cd /usr/local/src && tar -xf httpd-2.4.54.tar.gz && cd httpd-2.4.54
./configure \
  --prefix=/usr/local/apache2 \
  --with-apr=/usr/local/apr \
  --with-apr-util=/usr/local/apr-util \
  --enable-so --enable-rewrite --with-mpm=prefork
make -j$(nproc) && make install

/usr/local/apache2/bin/apachectl -k start
ss -lntp | grep :80
curl -I http://localhost
```

虚拟主机在 `httpd.conf` 或独立 vhost 配置里写 `DocumentRoot` 指向站点目录，目录要对 httpd 运行账号可读可进入，并配 `<Directory>` 放开访问权限。权限不足表现为 403 或目录列表被拒：确认目录本身和各级父目录有执行位，站点文件有读权限，SELinux 上下文正确。实验环境可临时关闭 firewalld 和 SELinux 便于排障，生产应改为放行规则和正确上下文。多个站点用不同虚拟主机名区分，各自独立 DocumentRoot，避免页面互相串目录。

### MySQL 初始化与 my.cnf 基本项

数据库用官方二进制包省去编译：建专用用户和数据目录，解压到 basedir，初始化数据目录。实验可用 `--initialize-insecure` 建空密码 root，但能被外部访问的机器绝不允许这样做，初始化后必须设密码。`my.cnf` 基本项只写 basedir、datadir 和 socket，PHP 连库时的 socket 路径要和这里一致。

```bash
groupadd mysql && useradd -r -g mysql -s /sbin/nologin mysql
mkdir -p /opt/data /opt/mysql
tar -xf mysql-5.7.37-linux-glibc2.12-x86_64.tar.gz -C /opt/mysql --strip-components=1
chown -R mysql:mysql /opt/data
/opt/mysql/bin/mysqld --initialize-insecure --user=mysql \
  --basedir=/opt/mysql --datadir=/opt/data
```

```ini
# /opt/mysql/my.cnf
[mysqld]
basedir=/opt/mysql
datadir=/opt/data
socket=/tmp/mysql.sock
```

启动用 `mysqld_safe` 带配置文件，再用 `mysql -uroot -S /tmp/mysql.sock` 连接验证。初始化报错先看数据目录权限和 basedir/datadir 路径；连不上先核对 socket 路径和 MySQL 是否在跑。生产还要配字符集、监听地址和密码策略，实验只保证本机可连。

源码包解压时用 `--strip-components=1` 去掉顶层目录，让 basedir 直接指向解压目录，避免配置里多套一层路径。初始化产生的临时初始密码只在实验的 insecure 模式下省略；正常初始化会在错误日志里生成一次性密码，首登必须立即修改。数据目录单独放盘，和程序目录分开，后续备份和扩容都按数据目录处理。账号按最小权限建应用专用账号，不要让站点页面直接用 root 连库。

### PHP 编译 --with-apxs2 联动与 phpinfo 验证

PHP 以 Apache 模块方式编译时，`--with-apxs2` 指向 httpd 的 apxs 工具，由它生成 `libphp.so` 模块——这是 httpd 与 PHP 最常见的联动点：没装 httpd 或 apxs 路径写错，PHP 编译阶段就找不到模块工具。`--with-mysql-sock` 要和 MySQL 的 socket 路径一致，`mysqlnd` 是原生驱动，不依赖外部客户端库。

```bash
cd /usr/local/src && tar -xf php-7.1.10.tar.gz && cd php-7.1.10
./configure \
  --prefix=/usr/local/php \
  --with-apxs2=/usr/local/apache2/bin/apxs \
  --with-mysql-sock=/tmp/mysql.sock \
  --with-mysqli=mysqlnd --with-pdo-mysql=mysqlnd \
  --enable-mbstring --enable-opcache
make -j$(nproc) && make install

cp php.ini-production /usr/local/php/lib/php.ini
```

编译后确认 httpd 配置里加载 PHP 模块，并把 `.php` 文件交给 PHP 处理器，然后重启 httpd。

```apache
LoadModule php7_module modules/libphp7.so

<FilesMatch ".+\.ph(p[3457]?|t|tml)$">
    SetHandler application/x-httpd-php
</FilesMatch>
```

在站点目录放 `info.php` 调用 `phpinfo()`，访问后能看到 PHP 配置和已加载扩展；grep 输出里的 mysql 相关段落，确认 MySQL 支持已链入。`httpd -M | grep php` 应能看到 `php7_module`，模块没加载时 phpinfo 页面不会出现。

### `.php` 被当文本下载与整链路验证

访问 `.php` 却下载源码或显示纯文本，通常有三类原因：模块没加载或 `LoadModule` 缺失；`FilesMatch`/处理器配置没把 `.php` 交给 PHP；请求落到了没配 PHP 处理器的虚拟主机或 `DocumentRoot` 下。逐类核对模块、处理器和当前站点配置，改动后重启 httpd 再验证。

| 链路层级 | 验证命令或页面 | 期望结果 |
| --- | --- | --- |
| httpd 监听 | `ss -lntp \| grep :80` | 80 端口有监听 |
| 静态页 | `curl -I http://localhost` | 返回 200 |
| PHP 模块 | `httpd -M \| grep php` | 出现 php7_module |
| PHP 执行 | 访问 `/info.php` | 输出 phpinfo 页面 |
| MySQL 可连 | `mysql -uroot -S /tmp/mysql.sock -e "select 1"` | 返回 1 |
| PHP 连库 | mysqli 测试页走 socket | 输出 connected |

```php
<?php
$link = new mysqli("localhost", "root", "", null, "/tmp/mysql.sock");
echo $link->connect_error ? "失败: " . $link->connect_error : "connected";
```

`localhost` 默认走 socket，正好验证 `--with-mysql-sock` 配对。整链路按静态页 → PHP 页面 → PHP 连库逐层验证，每层有独立判断标准，不要凭"命令没报错"猜服务正常。连接失败先看 socket 路径、MySQL 进程和账号权限；PHP 报数据库扩展缺失，回到编译参数确认 mysqli/pdo-mysql 已启用。

### 本章要点

- 依赖顺序固定 APR → APR-Utils → httpd → PHP，`--with-apr` 路径必须对应安装位置，MySQL 可并行准备
- httpd `--enable-so` 提供动态模块能力，虚拟主机 `DocumentRoot` 要保证运行账号可读可进入并配好目录权限
- MySQL 初始化建专用用户和数据目录，`my.cnf` 写 basedir、datadir、socket，空密码仅限实验
- PHP `--with-apxs2` 靠 httpd 的 apxs 生成模块，socket 路径与 MySQL 一致，phpinfo 确认扩展链入
- `.php` 被当文本下载依次查模块加载、处理器匹配、站点目录配置，改动后重启 httpd
- 整链路按静态、PHP、连库分层验证，每层独立判断，编译时路径不对会在功能失效时才暴露
