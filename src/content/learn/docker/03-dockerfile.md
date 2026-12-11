---
title: 第 3 章 · Dockerfile：把自己的页面打成镜像（手把手）
module: 入门篇
summary: 从写一个最小 Dockerfile 开始，逐步加 COPY、EXPOSE、CMD，跑通 build/run；再讲分层缓存怎么排顺序、.dockerignore 为什么必须有。
minutes: 60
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

## 一、先弄懂：Dockerfile 是一份"构建配方"

**一句话**：Dockerfile 逐行告诉 Docker"从哪个基础镜像开始、放什么文件、暴露哪个端口、启动时跑什么"，`docker build` 照着做完就得到一个镜像。

**镜像是由"层"叠出来的**：每条指令产生一层，层只读、可复用。所以你改一行，只有它之后的层需要重建——这就是"缓存"的来源。

**六个指令先认脸**（够写 90% 的镜像）：

| 指令 | 作用 | 常见误解 |
| --- | --- | --- |
| `FROM` | 基础镜像 | 以为可以随便换，其实 `alpine` 与 `debian` 的命令、库完全不同 |
| `WORKDIR` | 之后命令的工作目录（目录不存在会创建） | 用 `RUN cd` 代替，结果下一条命令又回到根目录 |
| `COPY` | 把构建上下文里的文件拷进镜像 | 以为能拷宿主任意路径（不能，只能拷上下文内） |
| `RUN` | 构建时执行命令（装依赖） | 以为容器启动时也会跑（启动只跑 CMD/ENTRYPOINT） |
| `EXPOSE` | 声明端口（文档作用） | 以为它等于 `-p` 映射（不映射照样访问不到） |
| `CMD` | 容器启动时的默认命令 | 与 `ENTRYPOINT` 混用，参数被覆盖 |

**一个必须先懂的概念**：`docker build` 的最后一个参数（常写的 `.`）是**构建上下文**：Docker 会把这个目录打包发给 daemon。所以上下文里放大文件（`node_modules`、`.git`）会让构建极慢，需要 `.dockerignore` 排除。

## 二、动手：从零构建一个静态站点镜像

### 第 1 步：准备目录与文件

```bash
mkdir -p ~/df-lab/site && cd ~/df-lab
cat > site/index.html <<'EOF'
<h1>我自己构建的镜像</h1>
<p>这一页来自 Dockerfile</p>
EOF
ls -R .
# 预期：site/index.html
```

### 第 2 步：写第一版 Dockerfile

```bash
cat > Dockerfile <<'EOF'
FROM nginx:alpine
COPY site/ /usr/share/nginx/html/
EXPOSE 80
EOF
cat Dockerfile
# 预期：三行，指令大写
```

`COPY site/ /usr/share/nginx/html/` 末尾的斜杠表示"拷目录里的内容"。写成 `COPY site /usr/share/nginx/html/` 会变成 `html/site/index.html`，页面就 404 了。

### 第 3 步：构建

```bash
docker build -t mysite:v1 .
# 预期：逐层执行，最后 Successfully tagged mysite:v1
docker images | grep mysite
# 预期：mysite  v1  ...  约 50MB 左右（基于 nginx:alpine）
```

`.` 就是上下文；`-t 名字:标签` 不打标签会得到 `<none>`，后面很难管理。

### 第 4 步：运行并验证

```bash
docker run -d --name mysite-v1 -p 8081:80 mysite:v1
curl -s http://127.0.0.1:8081
# 预期：<h1>我自己构建的镜像</h1>
docker rm -f mysite-v1
```

**注意**：这里没有 `-v`，页面来自镜像内部，所以换台机器 `docker run` 也一样——这才是"可交付"。

### 第 5 步：看分层，理解缓存

```bash
docker history mysite:v1
# 预期：逐层列出，能看清 COPY 那层很小、FROM 那层很大
```

改一下页面再 build，观察速度：

```bash
echo "<h1>v2</h1>" > site/index.html
docker build -t mysite:v2 .
# 预期：FROM 层显示 CACHED，只有 COPY 之后的层重建，几秒完成
```

这就是为什么**装依赖要放在 COPY 源码之前**：依赖不变，缓存就能命中。

### 第 6 步：写一个带依赖的镜像（体会顺序重要性）

```bash
mkdir -p ~/df-lab/py && cd ~/df-lab/py
cat > requirements.txt <<'EOF'
flask==3.0.3
EOF
cat > app.py <<'EOF'
from flask import Flask
app = Flask(__name__)

@app.route("/")
def index():
    return "hello from flask in docker"

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=8000)
EOF
cat > Dockerfile <<'EOF'
FROM python:3.11-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .
EXPOSE 8000
CMD ["python", "app.py"]
EOF
docker build -t pyapp:v1 .
# 预期：pip 安装过程打印在 RUN 那层，最后 Successfully tagged
docker run -d --name pyapp -p 8001:8000 pyapp:v1
curl -s http://127.0.0.1:8001
# 预期：hello from flask in docker
docker logs pyapp | tail -3
# 预期：Flask 启动日志，Running on http://0.0.0.0:8000
```

**顺序的讲究**：先 `COPY requirements.txt` 再 `RUN pip install`，最后才 `COPY app.py`。这样只改代码时，pip 那层直接命中缓存，构建从几分钟变几秒。反过来写（先 COPY 全部）每次改代码都要重装依赖。

### 第 7 步：加 .dockerignore

```bash
cat > .dockerignore <<'EOF'
.git
__pycache__
*.pyc
.venv
node_modules
*.log
EOF
docker build -t pyapp:v2 .
# 预期：构建上下文明显变小（输出里的 "Sending build context" 或 BuildKit 的 transferring context 变小）
```

没有它，`.git` 和 `node_modules` 会被打进上下文，构建慢、镜像大、还可能把密钥带进去。

### 第 8 步：CMD 与 ENTRYPOINT 的区别，动手验证

```bash
cat > Dockerfile.cmd <<'EOF'
FROM alpine
CMD ["echo", "default-cmd"]
EOF
docker build -f Dockerfile.cmd -t cmdt:v1 .
docker run --rm cmdt:v1
# 预期：default-cmd
docker run --rm cmdt:v1 echo "被覆盖了"
# 预期：被覆盖了 —— CMD 会被 docker run 后面的命令整体替换
```

```bash
cat > Dockerfile.entry <<'EOF'
FROM alpine
ENTRYPOINT ["echo"]
CMD ["default-arg"]
EOF
docker build -f Dockerfile.entry -t entryt:v1 .
docker run --rm entryt:v1
# 预期：default-arg
docker run --rm entryt:v1 "参数追加"
# 预期：参数追加 —— ENTRYPOINT 保留，CMD 变成默认参数
```

结论：**做"工具类"镜像用 ENTRYPOINT，做"应用类"镜像用 CMD 更灵活**；两者一起用时，CMD 是 ENTRYPOINT 的默认参数。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 构建报 `COPY failed: no source files` | 路径不在上下文内 / 被 `.dockerignore` 排除 | 上下文目录、`.dockerignore` |
| 页面 404 | COPY 目标路径不对（多了一层目录） | `docker run --rm 镜像 ls /usr/share/nginx/html` |
| 每次构建都很慢 | COPY 在 RUN 安装之前，缓存全失效 | `docker history` 看哪层没命中 |
| 镜像特别大 | 基础镜像太大 / 上下文带了无关文件 | `docker images`、`docker history`、`.dockerignore` |
| 容器起来就退出 | CMD 是一次性命令，或应用前台进程退出 | `docker logs 容器` |
| 端口访问不到 | 只写了 EXPOSE，没 `-p` | `docker ps` 的 PORTS |
| 改了代码镜像没变 | 用了旧 tag，或 build 上下文路径错 | `docker build` 的输出、`docker images` 时间 |

## 四、五个坑

1. **`COPY . .` 放在装依赖之前**
   现象：改一行代码，依赖全重装。
   怎么避免：先拷锁文件装依赖，再拷源码。

2. **忘记 `.dockerignore`**
   现象：镜像里带 `.git`、密钥、日志。
   怎么避免：项目根目录必备，至少排除 `.git`、`node_modules`、`*.log`。

3. **用 `latest` 当唯一标签**
   现象：同一台机器上"昨天能跑今天不能跑"。
   怎么避免：语义化 tag（`v1.2.3` 或 git sha），`latest` 只做别名。

4. **在 RUN 里 `apt install` 不清理缓存**
   现象：镜像多出几百 MB。
   怎么避免：`&& rm -rf /var/lib/apt/lists/*` 或 `--no-cache-dir`。

5. **用 root 跑应用**
   现象：容器被攻破即宿主高危。
   怎么避免：`USER` 切到非 root（第 8 章细讲）。

## 五、本章要点与练习

**要点**

- Dockerfile 是配方，镜像是分层叠出来的，层可缓存。
- 顺序原则：变化少的在前，变化多的在后。
- `.dockerignore` 是必需品，不是可选项。
- `CMD` 会被 run 参数整体替换，`ENTRYPOINT` 不会。
- `EXPOSE` 只是声明，真正对外要靠 `-p`。

**练习**

1. 把静态站点镜像改成 `FROM alpine` + `RUN apk add nginx`，对比两者体积并说明差异原因。
2. 故意把 `COPY site/` 改成 `COPY site`，运行后看 404，再 `docker run --rm 镜像 ls` 找出实际路径。
3. 给 pyapp 加一个 `USER` 非 root 用户，验证应用仍能启动，用 `docker exec 容器 id` 确认身份。
