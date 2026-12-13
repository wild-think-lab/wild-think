---
title: 第 41 章 · rsync 增量备份与实时同步：尾斜杠、--delete 与 inotify（手把手）
module: 进阶篇
summary: 先把 rsync 的"差异传输"和 -a 里每个字母拆开讲清，再用本地目录演练尾斜杠与 --delete 这两个能删库的语义；接着走 SSH 通道、再走 rsync daemon，最后用 inotifywait 加 systemd 做成实时同步，并给出防误删、防打满 inotify 配额的具体做法。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：rsync 与 inotify-tools 都是系统包；本章全程可在**一台机器**上用两个目录跑通。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y rsync inotify-tools` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y rsync inotify-tools`（inotify-tools 在 EPEL） | 已 EOL，源要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y rsync inotify-tools` | 推荐 |
| 只用 rsync 不实时 | 只装 `rsync`，用 cron/systemd timer 定时跑 | 最省心 |

```bash
rsync --version | head -2; command -v inotifywait || echo "inotify-tools 未装"
# 预期：打印 rsync 版本（3.x）；inotifywait 路径或提示未装
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| rsync 版本 | 3.1.2 | 3.2.x | 3.2.x |
| inotify-tools | 需 EPEL：`yum install epel-release` | 在 AppStream/CRB | 主仓直接有 |
| 服务端模式配置 | `/etc/rsyncd.conf` | 同左 | 同左 |
| 服务名 | `rsyncd`（socket 激活） | `rsyncd` | `rsync`（`/etc/default/rsync` 里 `RSYNC_ENABLE=true`） |
| 防火墙 | `firewall-cmd --add-service=rsyncd` | 同左 | `ufw allow 873/tcp` |
| 默认 umask 影响 | 视 `~/.bashrc` | 同左 | 同左 |

> **EOL 坑**：CentOS 7 的 rsync 3.1.2 不支持 `--info=progress2` 的部分子选项，也不支持 `--zc=zstd`（zstd 压缩要 3.2+）。写脚本时若要兼容 7，就用 `-avz --progress` 这套老参数，别用新版本才有的 `--info=NAME0`。另外 CentOS 7 的 `rsyncd` 是 xinetd/socket 激活，`systemctl status rsyncd` 显示 `inactive` 但端口其实由 systemd socket 在听，别误判成没启动。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 源目录 | `/srv/data/src`（本章造点测试文件） |
| 目标目录 | `/srv/data/dst`（本地演练） |
| 远端（可选） | 一台能 SSH 的机器，用户 `mizuno`（化名） |
| 权限 | 能 `sudo`（保留属主需要 root） |

```bash
sudo mkdir -p /srv/data/src /srv/data/dst
sudo chown -R $(id -u):$(id -g) /srv/data
df -h /srv | tail -1
# 预期：目录建好、当前用户可写；打印 /srv 所在分区的容量
```

## 一、先弄懂：rsync 凭什么比 cp 快

### 差异传输：不是"整文件覆盖"

```text
第一次：整文件传
之后：把文件切成块，两边各自算"滚动校验和"，
      只传"目标端没有的块" + 一小段重组指令
```

所以"改了一个 1GB 日志里的 3 行"，rsync 只传几 MB。这也是它比 `scp`/`cp` 适合备份的根本原因。

### `-a` 到底是什么

| 字母 | 含义 | 少了它会怎样 |
| --- | --- | --- |
| `-r` | 递归 | 目录直接跳过 |
| `-l` | 保留软链接 | 软链变成普通文件（内容被展开） |
| `-p` | 保留权限 | 目标端按 umask 重算，权限全乱 |
| `-t` | 保留 mtime | 每次都判"文件不同"，白传 |
| `-g` | 保留属组 | 属组变当前用户 |
| `-o` | 保留属主 | 属主变当前用户（非 root 时无法保留） |
| `-D` | 保留设备/特殊文件 | 设备节点丢失 |

`-a` = `-rlptgoD`。再加 `-v` 看过程、`-z` 压缩（内网千兆可关，省 CPU）、`-h` 人类可读、`--progress` 单文件进度。

### 尾斜杠：一个字符决定"拷目录"还是"拷内容"

```text
rsync -a /srv/data/src/  /srv/data/dst/   → dst 里出现 src 的内容（推荐）
rsync -a /srv/data/src   /srv/data/dst/   → dst 里出现 src 这个目录本身
```

记法：**源带斜杠 = 进去；源不带斜杠 = 连目录一起搬**。

### `--delete` 是双刃剑

它让目标端"与源完全一致"，也就是**源里删了，目标也删**。配错路径就是删库。所以规矩是：

1. 第一次永远加 `--dry-run`（`-n`）先看清单；
2. 源路径写绝对路径，不用变量拼；
3. 目标端只放"可以从源重建"的数据。

## 二、动手 A：本地把语义踩一遍

### 第 1 步：造测试数据

```bash
cd /srv/data/src
mkdir -p conf logs
echo "listen 80;" > conf/nginx.conf
head -c 200000 /dev/urandom > logs/app.log
ln -s conf/nginx.conf current.conf
ls -lR /srv/data/src | head -12
# 预期：conf/ 与 logs/ 各一文件，current.conf 是软链接
```

### 第 2 步：带斜杠 vs 不带斜杠

```bash
rsync -av /srv/data/src/ /srv/data/dst/ | tail -3
ls /srv/data/dst
# 预期：dst 里直接是 conf、logs、current.conf

rm -rf /srv/data/dst/*; rsync -av /srv/data/src /srv/data/dst/ | tail -3
ls /srv/data/dst
# 预期：dst 里多了一层 src 目录 —— 这就是尾斜杠的差别
```

### 第 3 步：看"增量"真的增量

```bash
rm -rf /srv/data/dst/*; rsync -a /srv/data/src/ /srv/data/dst/
echo "server_name watcher.lan;" >> /srv/data/src/conf/nginx.conf
rsync -av --stats /srv/data/src/ /srv/data/dst/ | grep -E 'Number of regular files transferred|Total transferred file size'
# 预期：只传了 1 个文件（nginx.conf），总字节数是 KB 级，不是 200KB 全量
```

### 第 4 步：演练 `--delete`（先 dry-run）

```bash
rm /srv/data/src/logs/app.log
rsync -avn --delete /srv/data/src/ /srv/data/dst/ | grep -E 'deleting|app.log'
# 预期：以 "deleting logs/app.log" 开头的一行，且这是 dry-run，文件还在
ls /srv/data/dst/logs
# 预期：app.log 仍在（dry-run 没真删）
rsync -av --delete /srv/data/src/ /srv/data/dst/ | grep deleting
ls /srv/data/dst/logs
# 预期：这次真删了，logs 目录为空 —— 记住这个威力
```

### 第 5 步：排除规则与"只备份增量"

```bash
mkdir -p /srv/data/src/cache && head -c 50000 /dev/urandom > /srv/data/src/cache/blob.bin
rsync -av --exclude 'cache/' --exclude '*.tmp' /srv/data/src/ /srv/data/dst/ | tail -3
ls /srv/data/dst
# 预期：dst 里没有 cache 目录
rsync -av --link-dest=/srv/data/dst /srv/data/src/ /srv/data/dst-$(date +%F)/ | tail -2
du -sh /srv/data/dst-* 2>/dev/null
# 预期：新目录看起来"很大"但实际几乎不占空间 —— 未变文件是硬链接（快照式备份）
```

## 三、动手 B：走 SSH 通道 + 做成实时同步

### 第 6 步：免密（真实环境用，单机可跳过）

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519 2>/dev/null || true
ssh-copy-id -i ~/.ssh/id_ed25519.pub mizuno@127.0.0.1 2>/dev/null || echo "本机无 sshd 时可跳过"
ssh -o BatchMode=yes mizuno@127.0.0.1 'echo ok'
# 预期：打印 ok（说明免密可用）；无 sshd 时报提示，后续步骤仍可在本地做
```

### 第 7 步：通过 SSH 推一次

```bash
sudo mkdir -p /srv/data/remote && sudo chown mizuno:mizuno /srv/data/remote
rsync -avz -e 'ssh -p 22' /srv/data/src/ mizuno@127.0.0.1:/srv/data/remote/ | tail -3
ls /srv/data/remote
# 预期：远端目录与源内容一致；-e 用来指定端口/额外 ssh 参数
```

### 第 8 步：换成 rsync daemon 模式（873，不需要 SSH 权限）

```bash
sudo tee /etc/rsyncd.conf >/dev/null <<'EOF'
uid = nobody
gid = nobody
use chroot = yes
max connections = 8
pid file = /var/run/rsyncd.pid

[watcher]
   path = /srv/data/remote
   comment = Watcher 备份区
   read only = no
   list = yes
   auth users = backer
   secrets file = /etc/rsyncd.secrets
EOF
echo 'backer:Backer#2026' | sudo tee /etc/rsyncd.secrets >/dev/null
sudo chmod 600 /etc/rsyncd.secrets
sudo systemctl enable --now rsyncd 2>/dev/null || (echo 'RSYNC_ENABLE=true' | sudo tee /etc/default/rsync >/dev/null && sudo systemctl restart rsync)
sudo ss -lntp | grep 873
# 预期：873 端口有人在听（RHEL 系由 systemd socket 激活，进程名可能是 systemd）
rsync -av --port=873 rsync://backer@127.0.0.1/watcher/ /tmp/rsync-check/ --password-file=<(echo 'Backer#2026') 2>/dev/null || echo "守护进程模式需交互密码，可用 --password-file 指定文件"
# 预期：能列出或同步成功；提示信息说明密码文件用法
```

`secrets` 文件必须 `600`，否则 rsyncd 启动时直接报 `secrets file must not be other-accessible` 并退出。

### 第 9 步：inotifywait 触发同步

```bash
sudo tee /usr/local/bin/watcher-sync.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
set -u
SRC=/srv/data/src/
DST=/srv/data/dst/
inotifywait -mrq -e modify,create,delete,move,attrib --format '%w%f %e' "$SRC" |
while read -r file event; do
  logger -t watcher-sync "event=$event file=$file"
  rsync -a --delete --exclude 'cache/' "$SRC" "$DST"
done
EOF
sudo chmod +x /usr/local/bin/watcher-sync.sh
nohup sudo /usr/local/bin/watcher-sync.sh >/tmp/watcher-sync.log 2>&1 &
sleep 2; echo "hello realtime" >> /srv/data/src/conf/nginx.conf; sleep 3
tail -1 /srv/data/dst/conf/nginx.conf
# 预期：dst 里能马上看到刚追加的 hello realtime，说明事件触发了同步
```

### 第 10 步：交给 systemd 管，并调大 inotify 配额

```bash
sudo tee /etc/systemd/system/watcher-sync.service >/dev/null <<'EOF'
[Unit]
Description=Watcher realtime rsync
After=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/watcher-sync.sh
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now watcher-sync
systemctl is-active watcher-sync; journalctl -u watcher-sync -n 3 --no-pager
# 预期：active；日志里能看到 rsync 或事件记录

cat /proc/sys/fs/inotify/max_user_watches
echo 'fs.inotify.max_user_watches = 524288' | sudo tee /etc/sysctl.d/99-inotify.conf >/dev/null
sudo sysctl --system >/dev/null; cat /proc/sys/fs/inotify/max_user_watches
# 预期：默认常见是 8192 或 65536；调整后变成 524288（大量小文件目录必需）
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 增量生效 | `rsync -av --stats 源/ 目标/` | 只传 1 个改动文件 |
| 尾斜杠语义 | 两种写法各跑一次 | 结果层次差异符合预期 |
| dry-run 保护 | `rsync -avn --delete` | 只打印 deleting，不真删 |
| SSH 通道 | `rsync -avz -e ssh 源/ 用户@主机:目标/` | 远端内容一致 |
| daemon 模式 | `ss -lntp \| grep 873` | 端口在听 |
| 实时同步 | 改源文件后 3 秒看目标 | 内容已同步 |
| 服务托管 | `systemctl is-active watcher-sync` | `active` |
| inotify 配额 | `cat /proc/sys/fs/inotify/max_user_watches` | ≥ 524288（大目录环境） |

## 五、五个坑（现象 → 原因 → 处置）

1. **目标目录里突然出现 `src/src/src` 层层嵌套**
   现象：每跑一次多一层目录。
   原因：源路径没加尾斜杠，把它当"目录本身"同步进去。
   处置：`rsync -a 源/ 目标/`，两边都带斜杠；脚本里用变量时统一写成 `${SRC}/`。

2. **一条 `--delete` 把目标盘清空了**
   现象：目标目录空了，源目录其实没问题。
   原因：源路径写错（比如变量为空变成 `rsync -a --delete "" /data/`），或源指向了空目录。
   处置：脚本加 `set -u` 与空值检查 `[ -n "$SRC" ] || exit 1`；上线前必跑 `-n`；目标端保留只读快照或异地副本。

3. **权限全变成 644 / 属主全变当前用户**
   现象：同步后 web 目录 755 变 644，属主 root 变 mizuno。
   原因：漏了 `-a`，或非 root 用户执行导致 `-o -g` 无法保留。
   处置：用 root 执行，或加 `--numeric-ids`；确认 `-a` 在参数里（很多脚本只写了 `-vz`）。

4. **inotify 报 `No space left on device`，但磁盘明明空**
   现象：`inotifywait` 启动即失败，报 `No space left on device`。
   原因：`fs.inotify.max_user_watches` 被打满（watch 是内核内存对象，不占磁盘）。
   处置：调大 `max_user_watches` 与 `max_user_instances`；目录极多时改用 `lsyncd` 或直接定时 rsync。

5. **rsyncd 启动失败：`secrets file must not be other-accessible`**
   现象：`systemctl start rsyncd` 立刻 failed。
   原因：`/etc/rsyncd.secrets` 权限不是 600，守护进程拒绝读取。
   处置：`chmod 600 /etc/rsyncd.secrets && chown root:root`；同时确认 `auth users` 与文件里的用户名一致。

## 六、本章要点与练习

要点：

- rsync 靠块级差异传输，`-a` 是 7 个字母的组合，缺一不可。
- 尾斜杠决定"拷内容"还是"拷目录"；`--delete` 必须先 dry-run。
- 传输走两条路：SSH 通道（复用系统账号）或 daemon（873 + secrets）。
- 实时同步 = inotify 事件 + rsync 执行，交给 systemd 托管才不会一登出就死。

练习：

1. 用 `--link-dest` 做"每日快照"，连续做 3 天，用 `du -sh` 与 `ls -li` 证明未变文件是硬链接。
2. 把同步目标换成远端 SSH，加入 `--bwlimit=2000` 限速，用 `iftop`/`nload` 验证生效。
3. 给 `watcher-sync.sh` 加"合并抖动"逻辑（1 秒内的多次事件只同步一次），说明为什么高频写入场景必须这么做。
4. 写一份 5 行的运维规范：什么数据可以 `--delete`、什么数据必须保留多版本、误删后的恢复步骤。
