---
title: 第 13 章 · Compose 生产实践：一套服务端到端跑起来
module: 进阶篇
summary: 生产 Compose：环境分组、密钥外置、健康依赖、限额、多副本与卷备份。
minutes: 45
---

## 一、先弄懂它是什么

把基础 Compose 想成随手写的排班便签，生产 Compose 则像开业手册：哪些服务只在特定环境启动、密钥放在哪、谁等谁就绪、每个工位多少配额、副本怎么加、数据怎么备份，都写得明明白白。本章在第 5 章基础语法之上，补全把一套服务端到端送上生产的配置项：profiles 分环境、secrets/configs 外置、健康依赖、资源限制与日志、多副本端口冲突、变量优先级与卷备份迁移。基础起停命令与 depends_on 概念见第 5 章，本章不复述。

### 多 env 文件与 -f 叠加

一套环境常有基础文件加环境覆盖：compose.yaml 放通用配置，compose.prod.yaml 放生产差异，启动时用多个 -f 从左到右叠加，后者覆盖前者。环境变量同样分层：shell 环境变量优先于 .env，environment 段覆盖 env_file。改了 .env 不生效，多半是被更高优先级来源覆盖，或容器未重建；先 config 看渲染值再 force-recreate。

### profiles 分环境启停

profiles 是服务分组标签，按 --profile 选择启动哪一组，如 dev、prod。一套 compose 里常有只在开发环境启动的调试工具，或只在生产启动的备份任务；profiles 避免本地开发拉起无关服务，也避免生产带上调试组件。未挂 profile 的服务在所有环境都启动。

### secrets 与 configs 外置

secrets 是声明式密钥项，以文件形式挂进容器，不写进 YAML 与镜像；configs 是外置普通配置文件，挂载进容器供应用读取。敏感值打进镜像会被所有拉取者看到；密钥文件与 .env 都不提交版本库。

### 健康依赖、restart、限额与日志成套配

下游要等上游真正就绪；崩溃后按策略拉起；每个容器要有资源上限；日志要限容量。缺一项，本地能跑、生产出问题就表现为抢跑、吃光内存或写满磁盘。必须配 healthcheck 与 condition: service_healthy；资源限制写在 deploy.resources 下；日志用 json-file 配 max-size 与 max-file 轮转。

### 多副本与端口冲突

单服务加副本用 --scale，但多个副本不能绑定同一个宿主端口，否则后启动的副本绑定失败。业务副本不直接对外发布，由反向代理或负载均衡入口统一分发；入口服务 web 用 ports 对外发布，api 副本只写 expose 留在内部网络。

### 卷备份、升级流程与 systemd 托管

备份是生产底线：命名卷里是数据库数据，删除 compose 加 -v 会连卷一起删，迁移前必须先导出，并在临时环境验证能解开、能被应用读取。升级流程：先拉不可变 tag 新镜像，单服务更新用 up -d --no-deps 避免连带重启依赖，保留旧镜像可回退。单机生产可用 systemd 托管 compose，机器重启后服务随系统拉起。

这张表是本节字典：

| 词 | 一句话解释 |
| --- | --- |
| profiles | 服务分组标签，按 --profile 选择启动哪一组 |
| secrets | 声明式密钥项，以文件形式挂进容器，不写进 YAML 与镜像 |
| configs | 外置普通配置文件，挂载进容器供应用读取 |
| service_healthy | depends_on 条件写法，等被依赖方通过健康检查再启动下游 |
| --scale | 同一服务起多个副本的 Compose 参数 |
| 端口冲突 | 多个副本争用同一宿主端口，导致绑定失败 |
| 变量优先级 | shell 环境变量优先于 .env；environment 段覆盖 env_file |
| 卷备份 | 把命名卷或绑定挂载数据导出留存，供迁移或恢复使用 |

合格生产 compose 与本地便签的差别在环境隔离、密钥外置、成套限额、副本入口与备份可恢复：

- 合格：profiles 分组，secrets 文件不入库，健康依赖配就绪，限额日志轮转齐全，副本走入口，卷先备份再迁移，systemd 托管自启。
- 不合格：密钥写死 YAML，只排序不等就绪，不限额日志写满磁盘，副本直接抢宿主端口，数据留容器层就下线，latest 覆盖部署。

**底线：多 -f 叠加与变量优先级先核渲染值；密钥走 secrets 不入库；健康依赖、restart、limits、日志上限成套配；副本经入口发布；卷先备份可验证；单服务更新加 --no-deps；不可变 tag 部署。**

## 二、动手：写一份生产可用的 compose

1. 用 profiles 拆分环境服务：

调试工具只在开发起，备份任务只在生产起，按组选择避免拉起无关服务。

```yaml
services:
  db:
    image: mysql:8.4
    profiles: ["prod"]
  api:
    image: registry.example.com/app:1.4.2
    profiles: ["prod"]
  debug-tool:
    image: registry.example.com/debug:1.0
    profiles: ["dev"]
```

```bash
docker compose --profile prod up -d
# 预期：只启动 db 与 api；debug-tool 留在 dev 组不被拉起
docker compose --profile dev up -d debug-tool
# 预期：单独启动开发调试组件；未挂 profile 的服务所有环境都启动
```

2. 用 secrets 与 configs 外置密钥和配置：

```yaml
services:
  db:
    image: mysql:8.4
    secrets:
      - db_root_password
  api:
    image: registry.example.com/app:1.4.2
    secrets:
      - db_root_password
    configs:
      - app_config
secrets:
  db_root_password:
    file: ./secrets/db_root_password.txt
configs:
  app_config:
    file: ./config/app.yaml
```

```bash
docker compose config
# 预期：渲染后核对 secrets 与 configs 来源路径；文件缺失在这里报错
```

3. 健康依赖、重启策略、资源限制与日志：

```yaml
services:
  db:
    image: mysql:8.4
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1"]
      interval: 10s
      timeout: 5s
      retries: 10
      start_period: 40s
  api:
    image: registry.example.com/app:1.4.2
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 512m
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "3"
```

```bash
docker compose ps
# 预期：db 显示 healthy 后 api 才启动，各服务带重启策略与日志上限
```

4. 多副本 --scale 与端口冲突处理：

```bash
docker compose up -d --scale api=3
# 预期：三个副本运行；若 api 固定发布同一宿主端口，会出现 address already in use
```

入口 web 对外发布，api 副本只写 expose 留在内部网络，不给每个副本手编不同宿主端口。

5. 核对变量优先级、卷备份与 systemd 托管：

改 .env 不生效先查高优先级覆盖；卷是数据库数据，迁移前先导出；单机生产用 systemd 拉起。

```bash
docker compose config
# 预期：渲染结果核对占位符被哪一层值替换；被覆盖先查 shell 已导出同名变量

docker run --rm -v db-data:/data -v ~/lab/backup:/backup alpine:3.20 \
  tar czf /backup/db-data.tar.gz -C /data .
# 预期：卷内数据打包到宿主 ~/lab/backup/db-data.tar.gz
```

```ini
# /etc/systemd/system/app.service
[Unit]
Description=App compose stack
After=docker.service
[Service]
WorkingDirectory=/opt/app
ExecStart=/usr/bin/docker compose up -d
ExecStop=/usr/bin/docker compose down
Restart=on-failure
[Install]
WantedBy=multi-user.target
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| api 抢跑连不上 db | depends_on 只排序未等健康就绪 | 给 db 配 healthcheck，api 用 condition: service_healthy |
| 改了 .env 没生效 | 变量被高优先级来源覆盖，或容器未重建 | compose config 看渲染值，再 force-recreate |
| 加副本报 address already in use | 多个副本争用同一宿主端口 | 取消业务副本直接发布，流量走入口统一分发 |
| 密码进了 YAML 并提交版本库 | 未用 secrets，敏感值写死编排文件 | 移到 secrets 文件，YAML 只留引用，密钥文件不入库 |
| 日志持续增长写满磁盘 | 未配日志 max-size 与 max-file | 检查 logging.options，按服务补轮转上限 |
| down 之后数据库数据丢失 | 执行了 down -v，命名卷被一并删除 | 操作前先备份卷；日常停止用 down 不加 -v |

## 四、五个坑

1. **更新服务忘加 --no-deps**
   现象：只发版 api，却连带重启了 db 等依赖服务，数据库被无谓中断。
   原因：单服务更新默认带上依赖一起重建。
   怎么避免：单服务更新用 up -d --no-deps api，依赖保持运行。

2. **用 latest 镜像标签部署**
   现象：latest 可被覆盖，拉到哪一版不确定，滚动更新引入未验证版本。
   原因：标签可变，部署版本不可追溯。
   怎么避免：部署固定不可变 tag 或 digest，回滚按版本号切回。

3. **数据库等服务端口直接暴露**
   现象：3306 这类端口直接发布到所有网卡，直面外部扫描与尝试连接。
   原因：业务与数据端口未做隔离。
   怎么避免：业务端口只绑 127.0.0.1 或内网，对外交给反向代理。

4. **不给服务配资源限制**
   现象：单容器内存泄漏或流量尖峰吃光宿主内存，同机其他服务连环受影响。
   原因：没有 limits，单副本可无限吃资源。
   怎么避免：按服务配 limits，并在 stats 里观察逼近限额的副本。

5. **把数据留在容器层就下线**
   现象：持久数据没进卷，容器重建或删除后随之丢失，业务数据不可恢复。
   原因：有状态数据未规划卷。
   怎么避免：数据库、文件存储一律用命名卷或绑定挂载，下线前先备份卷。

## 五、检查清单

```text
[ ] 会用 profiles 把服务分组，按 --profile 选择启动 dev 或 prod 服务组
[ ] 理解 secrets 与 configs 分工，密钥走 secrets 文件且不提交版本库
[ ] 配过 healthcheck 与 condition: service_healthy，下游等待上游真正就绪
[ ] 每个服务有 restart 策略、资源 limits 与日志轮转上限
[ ] 知道 --scale 多副本端口冲突来源，业务副本经入口对外发布
[ ] 能说清 shell 变量、.env、environment、env_file 覆盖优先级
[ ] 会用临时容器备份命名卷，并在临时环境验证备份可解开可读
[ ] 单服务更新加 --no-deps，部署用不可变 tag 或 digest
[ ] 多环境用多个 -f 叠加 compose 文件，后者覆盖前者
[ ] 生产栈可用 systemd 托管，机器重启后随系统拉起
```
