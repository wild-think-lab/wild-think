---
title: 第 20 章 · 自建代码仓库与 CI 流水线：从提交到部署跑通（手把手）
module: 进阶篇
summary: 用 Docker 起 Gitea 当仓库，装 act_runner 接任务，写第一条流水线做起构建与测试，最后管好凭据、制品与清理。
minutes: 90
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。


- **系统**：Rocky Linux 9 / Ubuntu 22.04 及以上，能 `sudo`
- **网络**：能访问软件源（内网源也行）
- **前置章节**：第 2 章（弄一台能随便折腾的机器）、第 6 章（软件包管理）

**两条路线，任选一条**：

- **路线 A（推荐，本章按这条写）**：裸机或虚拟机，用 `dnf`/`apt` 直接装服务，`systemctl` 管理。
- **路线 B（用容器练）**：先按 [Docker 第 2 章](/wild-think/learn/docker/02-install-and-first-run/) 装好 Docker，用 `docker run` 起同样的服务。**注意：容器里没有 systemd**，凡是 `systemctl` 的步骤要改成 `docker run`/`docker restart`，本章会逐处标注。

> 不会 Docker 不影响学习：路线 A 是主线，路线 B 只是给已有 Docker 的人省事。

## 一、先弄懂：自建 CI 由哪三块组成

| 组件 | 作用 | 本章选型 |
| --- | --- | --- |
| 代码仓库 | 存代码、触发事件 | Gitea |
| Runner（执行器） | 领任务、拉镜像、跑流水线 | act_runner |
| 流水线定义 | 写"做什么"的 YAML | `.gitea/workflows/*.yml` |

**流程**：你 `git push` → Gitea 发事件 → Runner 领任务 → 在容器里按 YAML 执行 → 结果回写仓库页面。

**为什么要自建**：内网代码不出网、流水线可控、成本低。代价是：备份、升级、安全都得自己管。

## 二、动手 A：起 Gitea

### 第 1 步：准备目录与 compose

```bash
mkdir -p ~/ci-stack && cd ~/ci-stack
mkdir -p gitea-data runner-data
cat > compose.yaml <<'EOF'
services:
  gitea:
    image: gitea/gitea:1.22
    container_name: gitea
    restart: unless-stopped
    environment:
      - USER_UID=1000
      - USER_GID=1000
      - GITEA__server__DOMAIN=10.0.0.10
      - GITEA__server__SSH_DOMAIN=10.0.0.10
      - GITEA__server__ROOT_URL=http://10.0.0.10:3000/
    ports:
      - "3000:3000"
      - "2222:22"
    volumes:
      - ./gitea-data:/data
EOF
docker compose up -d
docker compose ps
# 预期：gitea Up，端口 3000/2222 映射
```

### 第 2 步：初始化

浏览器打开 `http://10.0.0.10:3000`，首屏是安装页：

- 数据库选 SQLite3（实验环境够用，生产换 MySQL/PG）；
- 管理员账号自己设，**密码存进密码管理器**；
- 点"立即安装"，完成后登录。

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://10.0.0.10:3000/
# 预期：200
```

## 三、动手 B：装 Runner 并注册

### 第 1 步：取注册令牌

Gitea 页面：**站点管理 → Actions → Runner → 创建 Runner**，复制 token（一次性显示）。

### 第 2 步：启动 act_runner

```bash
docker run -d --name act_runner --restart unless-stopped \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v ~/ci-stack/runner-data:/data \
  -e GITEA_INSTANCE_URL=http://10.0.0.10:3000 \
  -e GITEA_RUNNER_REGISTRATION_TOKEN=<粘贴token> \
  -e GITEA_RUNNER_NAME=runner-1 \
  -e GITEA_RUNNER_LABELS=ubuntu-latest:docker://gitea/runner-images:ubuntu-latest \
  gitea/act_runner:latest
docker logs --tail 20 act_runner
# 预期：runner registered successfully / polling
```

回到 Gitea 的 Runner 页面，状态应为 **Idle**。

**注意**：挂 `docker.sock` 等于把宿主机 Docker 控制权交给 Runner —— 实验可以，生产必须用独立构建机或 rootless 方案。

## 四、动手 C：写第一条流水线

### 第 1 步：仓库里放一个最小项目

```bash
mkdir -p ~/demo-app && cd ~/demo-app
git init -b main
cat > app.sh <<'EOF'
#!/bin/bash
echo "hello from app"
EOF
chmod +x app.sh
```

### 第 2 步：写 workflow

```bash
mkdir -p .gitea/workflows
cat > .gitea/workflows/ci.yml <<'EOF'
name: ci
on:
  push:
    branches: [main]
  pull_request:

jobs:
  build-test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: 环境信息
        run: |
          uname -a
          bash --version | head -1
      - name: 语法检查
        run: bash -n app.sh
      - name: 运行
        run: ./app.sh
      - name: 产物
        run: |
          mkdir -p out
          ./app.sh > out/result.txt
      - uses: actions/upload-artifact@v4
        with:
          name: result
          path: out/
EOF
```

### 第 3 步：推到 Gitea 触发

```bash
git add -A
git -c user.name='dev' -c user.email='dev@example.com' commit -m "init ci"
git remote add origin http://10.0.0.10:3000/admin/demo-app.git
git push -u origin main
```

页面 **Actions** 标签里应能看到运行记录，点进去看每一步日志。失败时**先看红色那一步的原始输出**，不要只看摘要。

## 五、动手 D：加一段"部署"（用 SSH 到目标机）

### 第 1 步：在 Gitea 里配密钥

仓库 **设置 → Actions → Secrets**，新增：

- `DEPLOY_HOST`
- `DEPLOY_USER`
- `DEPLOY_KEY`（目标机的部署私钥）

### 第 2 步：workflow 里用

```yaml
  deploy:
    needs: build-test
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: 写密钥
        run: |
          install -m 700 -d ~/.ssh
          printf '%s\n' "${{ secrets.DEPLOY_KEY }}" > ~/.ssh/id_ed25519
          chmod 600 ~/.ssh/id_ed25519
          ssh-keyscan -H "${{ secrets.DEPLOY_HOST }}" >> ~/.ssh/known_hosts
      - name: 部署
        run: |
          ssh "${{ secrets.DEPLOY_USER }}@${{ secrets.DEPLOY_HOST }}" \
            'cd /opt/demo-app && git pull --ff-only && systemctl restart demo-app'
```

`needs` 保证顺序；`if` 保证只在 main 分支部署。

## 六、判据表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| Runner 状态离线 | token 错/网络不通 | 看 `docker logs act_runner` |
| 流水线一直 queued | 没有匹配 label 的 Runner | label 与 `runs-on` 对齐 |
| `permission denied` 部署失败 | 私钥权限/known_hosts | 700/600 + `ssh-keyscan` |
| 制品上传失败 | 路径写错/超大小 | 检查 `path` 与存储配额 |
| 每次都全量重建 | 没缓存 | 加 actions/cache 或构建镜像预装依赖 |
| 密码出现在日志里 | 用了明文而非 secrets | 全部走 Secrets |

## 七、五个坑

1. **Runner 挂 `docker.sock` 上生产**
   现象：流水线等于宿主机 root。
   怎么避免：独立构建机、rootless、限制仓库权限。

2. **把 secret 写进 workflow**
   现象：日志与 Git 里都能看到。
   怎么避免：只放 Secrets，日志里打码。

3. **部署用 root 直连**
   现象：被入侵即整机。
   怎么避免：专用部署用户 + 限定命令的 `authorized_keys`。

4. **不清理制品**
   现象：磁盘被历史产物塞满。
   怎么避免：设置保留天数，定期 `docker system df` 检查。

5. **CI 与生产共用一台机**
   现象：构建抢资源，把线上拖垮。
   怎么避免：构建机独立，或至少加资源限额。

## 八、本章要点与练习

**要点**

- 自建 CI 三块：仓库、Runner、workflow YAML。
- Runner 注册靠一次性 token，label 必须与 `runs-on` 对齐。
- 流水线失败先看具体步骤日志，不看摘要。
- 凭据全部走 Secrets，日志里不能有明文。
- 制品要设保留策略，否则磁盘必满。

**练习**

1. 起 Gitea + Runner，跑通一条"语法检查 + 运行 + 上传制品"的流水线。
2. 故意让 `bash -n` 失败，观察页面提示与日志定位过程。
3. 配一个只在 main 分支执行的部署 job，用 `needs` 串起构建。
4. 统计一次流水线的耗时分布，指出最慢的一步并给出优化方向。
