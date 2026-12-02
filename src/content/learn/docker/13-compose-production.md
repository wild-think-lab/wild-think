---
title: 第 13 章 · Compose 生产实践：一套服务端到端跑起来
module: 进阶篇
summary: 生产 Compose：环境分组、密钥外置、健康依赖、限额、多副本与卷备份。
minutes: 45
---

## 一、先弄懂它是什么

把基础 Compose 想成小店随手写的排班便签：起哪几个容器、挂哪些卷，能跑就行；生产 Compose 则像一份开业手册：哪些服务只在特定环境启动、密钥放在哪、谁等谁就绪、每个工位多少配额、副本怎么加、数据怎么备份，都写得明明白白。本章在第 5 章基础语法之上，补全把一套服务端到端送上生产的配置项。

一句话定义：本章讲生产可用的 compose 结构：用 profiles 分环境、用 secrets 与 configs 外置密钥和配置、用健康依赖串联服务、配资源限制与日志、处理多副本端口冲突，并核对变量优先级与卷备份迁移。边界：compose 基础起停命令与 depends_on 基础概念见第 5 章，本章不复述。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| profiles | 服务分组标签，按 `--profile` 选择启动哪一组，如 dev、prod |
| secrets | 声明式密钥项，以文件形式挂进容器，不写进 YAML 与镜像 |
| configs | 外置的普通配置文件，挂载进容器供应用读取 |
| service_healthy | depends_on 的条件写法，等待被依赖方通过健康检查再启动下游 |
| --scale | 同一服务起多个副本的 Compose 参数 |
| 端口冲突 | 多个副本争用同一个宿主端口，导致绑定失败 |
| 变量优先级 | shell 环境变量优先于 .env；environment 段覆盖 env_file |
| 卷备份 | 把命名卷或绑定挂载里的数据导出留存，供迁移或恢复使用 |

## 二、动手：写一份生产可用的 compose

**Step 1｜用 profiles 拆分环境服务**

为什么要分组：一套 compose 里常有只在开发环境启动的调试工具，或只在生产启动的备份任务。profiles 给服务打分组标签，启动时按组选择，避免本地开发拉起无关服务，也避免生产带上调试组件。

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
# 预期：只启动 db 与 api；debug-tool 留在 dev 组不会被拉起
docker compose --profile dev up -d debug-tool
# 预期：单独启动开发调试组件；未挂 profile 的服务在所有环境都启动
```

**Step 2｜用 secrets 与 configs 外置密钥和配置**

为什么外置：数据库密码这类敏感值直接写进 YAML，会随仓库扩散；打进镜像也会被所有拉取镜像的人看到。secrets 以文件形式挂进容器，configs 放普通配置文件；密钥文件本身不提交版本库。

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
# 预期：渲染后核对 secrets 与 configs 的来源路径；文件缺失会在这里报错
```

应用从挂载的密钥文件读取密码，密钥文件与 `.env` 都不提交版本库；敏感值能走 secrets 就不落在普通配置项里。

**Step 3｜健康依赖、重启策略、资源限制与日志**

为什么这几项成套配：下游要等上游真正就绪；崩溃后要按策略拉起；每个容器要有资源上限；日志要限容量。缺一项，本地能跑、生产出问题时就会表现为抢跑、吃光内存或写满磁盘。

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

只写 `depends_on: [db]` 只保证启动顺序，不等就绪；必须配 healthcheck 与 `condition: service_healthy`，资源限制写在 `deploy.resources` 下。

**Step 4｜多副本 --scale 与端口冲突处理**

为什么要处理端口冲突：单服务加副本用 `--scale`，但多个副本不能绑定同一个宿主端口，否则后启动的副本绑定失败。业务副本不直接对外发布端口，由反向代理或负载均衡入口统一分发；需要直接访问时让 Compose 分配动态宿主端口。

```bash
# 起三个 api 副本
docker compose up -d --scale api=3
# 预期：三个副本运行；若 api 固定发布同一宿主端口，会出现 address already in use
```

入口服务 web 用 `ports` 对外发布 `127.0.0.1:8080:80`，api 副本只写 `expose: ["8080"]` 留在内部网络。端口被争用时先取消 api 的直接发布，流量经 web 入口分发；不要给每个副本手编不同宿主端口。

**Step 5｜核对变量优先级，做好卷备份与迁移**

为什么先核优先级：改了 `.env` 却不生效，多半是变量被更高优先级来源覆盖，或容器未重建。备份则是生产底线：命名卷里是数据库数据，删除 compose 加 `-v` 会连卷一起删，迁移前必须先导出。

```bash
# 变量优先级：shell 环境变量 > .env；environment 段 > env_file
docker compose config
# 预期：渲染结果里核对占位符被哪一层值替换；被覆盖时先查 shell 已导出的同名变量

# 备份命名卷：起一个临时容器把卷内容拷到宿主目录
docker run --rm -v db-data:/data -v ~/lab/backup:/backup alpine:3.20 \
  tar czf /backup/db-data.tar.gz -C /data .
# 预期：卷内数据打包到宿主 ~/lab/backup/db-data.tar.gz
```

改环境变量或挂载后旧容器不会自动套用，需要 `up -d --force-recreate` 重建；备份要在临时环境验证能解开、能被应用读取。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| api 抢跑连不上 db | depends_on 只排序，未等健康就绪 | 给 db 配 healthcheck，api 用 condition: service_healthy |
| 改了 .env 没生效 | 变量被高优先级来源覆盖，或容器未重建 | `docker compose config` 看渲染值，再 force-recreate |
| 加副本报 address already in use | 多个副本争用同一宿主端口 | 取消业务副本直接发布端口，流量走入口统一分发 |
| 密码进了 YAML 并提交版本库 | 未用 secrets，敏感值写死在编排文件 | 移到 secrets 文件，YAML 只留引用，密钥文件不入库 |
| 日志持续增长写满磁盘 | 未配日志 max-size 与 max-file | 检查 logging.options，按服务补轮转上限 |
| down 之后数据库数据丢失 | 执行了 down -v，命名卷被一并删除 | 操作前先备份卷；日常停止用 down，不加 -v |

## 四、五个坑

1. **更新服务忘加 --no-deps**：只发版 api，却连带重启了 db 等依赖服务。后果是数据库被无谓中断，恢复时间拉长；单服务更新用 `up -d --no-deps api`，依赖保持运行。
2. **用 latest 镜像标签部署**：latest 可被覆盖，拉到哪一版不确定。后果是滚动更新引入未验证的不兼容版本；部署固定不可变 tag 或 digest，回滚按版本号切回。
3. **数据库等服务端口直接暴露**：把 3306 这类端口直接发布到所有网卡。后果是数据库直面外部扫描与尝试连接；业务端口只绑 127.0.0.1 或内网，对外交给反向代理。
4. **不给服务配资源限制**：单容器内存泄漏或流量尖峰可以吃光宿主内存。后果是同机其他服务连环受影响；按服务配 limits，并在 stats 里观察逼近限额的副本。
5. **把数据留在容器层就下线**：持久数据没进卷，容器重建或删除后随之丢失。后果是业务数据不可恢复；数据库、文件存储一律用命名卷或绑定挂载，下线前先备份卷。

## 五、检查清单

```text
[ ] 会用 profiles 把服务分组，按 --profile 选择启动 dev 或 prod 服务组
[ ] 理解 secrets 与 configs 的分工，密钥走 secrets 文件且不提交版本库
[ ] 配过 healthcheck 与 condition: service_healthy，下游等待上游真正就绪
[ ] 每个服务有 restart 策略、资源 limits 与日志轮转上限
[ ] 知道 --scale 多副本的端口冲突来源，业务副本经入口对外发布
[ ] 能说清 shell 变量、.env、environment、env_file 的覆盖优先级
[ ] 会用临时容器备份命名卷，并在临时环境验证备份可解开可读
[ ] 练习目录独立，敢 down 重建，执行 down -v 前先确认卷已备份
```
