---
title: 第 4 章 · 卷与网络：数据怎么留住、容器怎么互相找到（手把手）
module: 入门篇
summary: 从"删容器数据就丢"开始，一步一步用 bind mount 与命名卷解决持久化，再用自定义网络让两个容器按名字互访。
minutes: 65
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **Docker**：已按 [第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好，`docker version` 能同时看到 Client 与 Server
- **权限**：能执行 `docker`（在 `docker` 组，或用 `sudo`）
- **磁盘**：至少 10G 可用（镜像与卷会占空间）
- **网络**：能拉取镜像；若在内网，先按第 7 章配好私有仓库

**还没装 Docker？** 两条路：

- **Rocky/RHEL**：`sudo dnf install -y docker-ce` 前需先加 Docker 官方源；或直接用发行版自带 `podman-docker`。
- **Ubuntu**：`sudo apt install -y docker.io`（版本略旧但够用）。

装完执行 `sudo systemctl enable --now docker`，再用 `docker run --rm hello-world` 验证。

## 一、先弄懂：两个问题，两套机制

**问题一：数据留不住。** 容器删了，写在可写层里的东西全没。解决办法是**挂载**：把宿主的目录（bind mount）或 Docker 管的卷（volume）挂进容器，数据落在容器外面。

**问题二：容器互相找不到。** 每个容器有独立网络命名空间，`localhost` 指的是它自己。要让 A 访问 B，得把它们放进同一个**自定义网络**，然后按**容器名**访问。

**两套挂载方式对比**：

| 类型 | 写法 | 数据在哪 | 适合 |
| --- | --- | --- | --- |
| bind mount | `-v /data/html:/usr/share/nginx/html` | 你指定的宿主路径 | 配置文件、代码、需要自己备份的目录 |
| 命名卷 | `-v mydata:/var/lib/mysql` | `/var/lib/docker/volumes/mydata/_data` | 数据库数据，交给 Docker 管，跨平台一致 |
| tmpfs | `--tmpfs /tmp` | 内存 | 临时文件、敏感数据不落盘 |

**关键认知**：bind mount 的宿主路径**必须写绝对路径**；写成 `-v data:/x` 而 `data` 不是已存在的卷名，Docker 会自动建一个命名卷——你以为在挂本地目录，其实挂了个卷，这是新手最常见的"文件改了没生效"。

## 二、动手 A：把数据留住

### 第 1 步：先复现"数据丢了"

```bash
docker run -d --name d1 nginx:alpine
docker exec d1 sh -c 'echo hello > /usr/share/nginx/html/a.txt'
docker rm -f d1
docker run -d --name d2 nginx:alpine
docker exec d2 ls /usr/share/nginx/html
# 预期：只有 index.html 与 50x.html，a.txt 不见了
```

### 第 2 步：用 bind mount 挂宿主目录

```bash
mkdir -p /srv/webroot
docker run -d --name d3 -p 8082:80 -v /srv/webroot:/usr/share/nginx/html:ro nginx:alpine
echo "bind mount ok" > /srv/webroot/index.html
curl -s http://127.0.0.1:8082
# 预期：bind mount ok，改宿主文件立即生效
```

`ro` 只读：容器只能读不能改，减少误删风险；需要写就换成 `rw` 或不写（默认 rw）。

### 第 3 步：用命名卷存数据库数据

```bash
docker volume create pgdata
docker run -d --name pg -e POSTGRES_PASSWORD=ChangeMe_2026 -v pgdata:/var/lib/postgresql/data postgres:16-alpine
docker volume ls | grep pgdata
# 预期：local  pgdata
docker volume inspect pgdata | grep Mountpoint
# 预期：打印 /var/lib/docker/volumes/pgdata/_data
```

```bash
docker exec -it pg psql -U postgres -c "CREATE TABLE t(id int); INSERT INTO t VALUES (1);"
docker rm -f pg
docker run -d --name pg2 -e POSTGRES_PASSWORD=ChangeMe_2026 -v pgdata:/var/lib/postgresql/data postgres:16-alpine
sleep 5
docker exec -it pg2 psql -U postgres -c "SELECT * FROM t;"
# 预期：查得到 id=1 —— 数据随着卷活下来了
```

### 第 4 步：备份与恢复一个卷

```bash
docker run --rm -v pgdata:/data -v /backup:/backup alpine \
  tar -czf /backup/pgdata-$(date +%F).tar.gz -C /data .
# 预期：/backup 下出现压缩包
ls -lh /backup
# 恢复：先建新卷再解包
docker volume create pgdata-restore
docker run --rm -v pgdata-restore:/data -v /backup:/backup alpine \
  tar -xzf /backup/pgdata-$(date +%F).tar.gz -C /data
```

**卷不会自动备份**，删卷等于删库。备份要么像上面这样打包，要么用数据库自己的 `pg_dump`。

## 三、动手 B：让容器互相找到

### 第 1 步：先看默认网络为什么不行

```bash
docker network ls
# 预期：bridge / host / none 三个默认网络
docker run -d --name api nginx:alpine
docker run --rm alpine sh -c 'apk add --no-cache curl >/dev/null && curl -s -m 3 http://api/ || echo 解析失败'
# 预期：解析失败 —— 默认 bridge 不提供按名字解析
```

### 第 2 步：建自定义网络，按名字互访

```bash
docker network create appnet
docker network inspect appnet | grep -E '"Name"|"Subnet"'
# 预期：能看到网络名与子网，例如 172.18.0.0/16
docker run -d --name api2 --network appnet nginx:alpine
docker run --rm --network appnet alpine sh -c 'apk add --no-cache curl >/dev/null && curl -s -m 3 http://api2/ | head -2'
# 预期：返回 nginx 欢迎页 —— 直接用容器名解析成功
```

原理：自定义网络自带内嵌 DNS（127.0.0.11），容器名就是主机名。这就是 Compose 里"服务名即域名"的底层机制。

### 第 3 步：端口映射与"容器间不需要映射"

```bash
docker run -d --name web3 --network appnet -p 8083:80 nginx:alpine
docker run --rm --network appnet alpine sh -c 'wget -qO- http://web3:80 | head -2'
# 预期：能拿到页面，即使没有 -p 也能被同网络容器访问
curl -s http://127.0.0.1:8083 | head -2
# 预期：宿主通过 -p 也能访问
```

**结论**：`-p` 只影响"从宿主/外部进来"，同网络容器之间直接走容器端口，不需要映射。

### 第 4 步：看容器实际拿到什么网络信息

```bash
docker run --rm --network appnet alpine sh -c 'ip addr show eth0 | grep inet; cat /etc/resolv.conf'
# 预期：一个 172.18.x.x 地址；resolv.conf 里 nameserver 127.0.0.11
```

### 第 5 步：清理，避免网络越积越多

```bash
docker rm -f api api2 web3 d2 d3 pg2 2>/dev/null || true
docker network prune -f
docker volume ls
# 预期：pgdata 仍在（卷不会被 prune 删除，除非加 --volumes）
```

## 四、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 改宿主文件容器里没变 | 挂错路径 / 挂成了命名卷 / 容器内路径不对 | `docker inspect 容器 \| grep -A5 Mounts` |
| 启动报 `permission denied` 写宿主目录 | 容器内用户 UID 与宿主目录属主不匹配 / SELinux | `ls -ld 目录`、`ls -Z`、加 `:z` 或调整属主 |
| 数据库重启后数据没了 | 没挂卷，或挂到了错的 data 目录 | `docker inspect` 的 Mounts、官方镜像的 VOLUME 声明 |
| 容器间 `ping 服务名` 失败 | 不在同一自定义网络 / 用了默认 bridge | `docker network inspect` 的 Containers 列表 |
| 同名容器冲突 | 旧容器没删 | `docker ps -a`、`docker rm -f` |
| 宿主端口访问不到但容器间正常 | 没 `-p` 或绑了 127.0.0.1 | `docker ps` 的 PORTS |
| 磁盘持续增长 | 命名卷堆了旧数据 | `docker system df -v`、`docker volume ls` |

## 五、五个坑

1. **`-v data:/path` 以为挂的是本地目录**
   现象：本地改了文件不生效，`docker inspect` 显示是卷。
   怎么避免：宿主路径一律写绝对路径（`/srv/...`）。

2. **把数据库数据放在 bind mount 上又随意改权限**
   现象：MySQL/PG 报权限错或初始化失败。
   怎么避免：优先命名卷；必须 bind 时保证 UID 匹配（PG 镜像内是 999）。

3. **以为 `EXPOSE` 就能对外**
   现象：容器间能访问，外面打不开。
   怎么避免：对外必须 `-p`。

4. **用默认 bridge 做服务互联**
   现象：只能靠 IP，容器重建 IP 就变。
   怎么避免：自建网络，按名字访问。

5. **删卷当清理**
   现象：`docker volume prune` 把数据库卷删了。
   怎么避免：prune 前 `docker volume ls` 看清楚；生产卷打标签。

## 六、本章要点与练习

**要点**

- bind mount 靠自己备份，命名卷交给 Docker 管，数据库优先用卷。
- 宿主路径必须绝对路径，否则会变成命名卷。
- 自定义网络带 DNS，容器名即域名；`-p` 只管对外。
- 卷不会自动备份，删卷等于删数据。

**练习**

1. 用 bind mount 起一个 nginx，把 `index.html` 放在宿主，改三次内容，每次 `curl` 验证。
2. 用命名卷起 MySQL/PostgreSQL，写入数据、删容器、重建，确认数据仍在。
3. 建两个自定义网络，把容器分别接入，验证"同网络能解析、跨网络不能"，并解释原因。
