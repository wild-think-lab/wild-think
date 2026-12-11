---
title: 第 31 章 · 备份与恢复：tar、rsync 与定时任务（手把手，重点是"能恢复"）
module: 进阶篇
summary: 讲清 3-2-1 原则，一步一步做全量打包、增量同步、定时任务、校验与真实恢复演练；附五个"备份存在但救不回"的坑。
minutes: 70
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

## 一、先弄懂：备份不是复制，是"能回到过去"

**一句话**：备份的价值只由一件事决定——**出事那天，你能不能在可接受的时间内把它恢复出来**。文件躺在那里不等于备份，恢复成功过才叫备份。

**三组必须分清的概念**：

| 概念 | 说明 | 小白常见误解 |
| --- | --- | --- |
| 全量 / 增量 | 全量每次拷全部；增量只拷变化的 | 以为天天全量最安全，其实窗口和空间都撑不住 |
| 快照 / 备份 | 快照依赖原存储，存储坏了快照一起没 | 以为云盘快照=异地备份 |
| RPO / RTO | 最多能丢多少数据 / 多久能恢复 | 从没算过，出事才发现要 8 小时 |

**3-2-1 原则**：至少 **3** 份数据、**2** 种介质、**1** 份异地。这条原则不是洁癖，是对"同一块盘/同一台机器/同一个机房会一起坏"的承认。

**备份四件套**：备份对象清单、执行方式（脚本 + 定时）、校验（大小/校验和/可读）、恢复演练（定期真恢复一次）。

## 二、动手：一步一步做出可恢复的备份

> 示例对象：`/opt/apps/demo`（应用）与 `/etc`（配置）。备份盘挂载在 `/backup`，异地目录用另一台机器的 `/data/bak` 代替。

### 第 1 步：先写清单，别凭记忆

```bash
cat > /etc/backup.list <<'EOF'
/opt/apps/demo
/etc/nginx
/etc/my.cnf
/etc/systemd/system/demo.service
EOF
cat /etc/backup.list
# 预期：逐行列出的路径，每条都真实存在
while read -r p; do [ -e "$p" ] || echo "缺失: $p"; done < /etc/backup.list
# 预期：无输出；有输出先把路径改对
```

备份范围想清楚：应用代码、配置、证书、数据库（用 mysqldump 而非拷数据目录）、定时任务、密钥。**漏了配置，恢复出来也跑不起来**。

### 第 2 步：准备备份目录与空间

```bash
mkdir -p /backup/daily /backup/logs
df -h /backup
# 预期：可用空间 > 预计备份大小的 3 倍
```

单独一块盘或单独一个挂载点最稳；备份和数据在同一块盘，盘坏了两份一起没。

### 第 3 步：全量打包（tar，带校验和）

```bash
D=$(date +%F)
tar --warning=no-file-changed -czf /backup/daily/etc-$D.tar.gz -T /etc/backup.list 2>/backup/logs/tar-$D.err
# 预期：无输出；生成 tar.gz
ls -lh /backup/daily/etc-$D.tar.gz
# 预期：大小合理（不是 20 字节的坏包）
sha256sum /backup/daily/etc-$D.tar.gz > /backup/daily/etc-$D.sha256
# 预期：生成校验文件
```

`--warning=no-file-changed` 的作用：备份过程中文件被改写会报"file changed as we read it"，这条只是警告，屏蔽它避免脚本误判失败；但**如果 tar 退出码是 1，仍要检查**。

### 第 4 步：立刻验证包能不能读（不是看大小）

```bash
tar -tzf /backup/daily/etc-$D.tar.gz | head -20
# 预期：能列出文件清单；报 "unexpected EOF" 说明包坏了，重做
sha256sum -c /backup/daily/etc-$D.sha256
# 预期：OK
```

**只 `ls -lh` 看一眼大小是最常见的假验证**。压缩包截断、磁盘写满，文件都存在但打不开。

### 第 5 步：增量同步到异地（rsync）

```bash
rsync -avz --delete /backup/daily/ bak@10.0.0.20:/data/bak/daily/
# 预期：传输文件列表；再次执行只传变化的部分
# 危险点：--delete 会删目标端多余文件，方向千万别写反
ssh bak@10.0.0.20 "ls -lh /data/bak/daily | tail -3"
# 预期：能看到刚同步的 tar.gz 与 .sha256
```

`--delete` 的语义是"让目标与源完全一致"。写反方向（把远端当源）就会删掉你的本地备份。第一次用先去掉 `--delete` 跑一遍，确认路径后再加。

### 第 6 步：做成定时任务（systemd timer 比 cron 更好查）

```bash
cat > /usr/local/bin/backup-daily.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
D=$(date +%F)
mkdir -p /backup/daily /backup/logs
tar --warning=no-file-changed -czf /backup/daily/etc-$D.tar.gz -T /etc/backup.list
sha256sum /backup/daily/etc-$D.tar.gz > /backup/daily/etc-$D.sha256
tar -tzf /backup/daily/etc-$D.tar.gz > /dev/null
rsync -az --delete /backup/daily/ bak@10.0.0.20:/data/bak/daily/
find /backup/daily -name '*.tar.gz' -mtime +14 -delete
echo "$(date '+%F %T') ok size=$(du -h /backup/daily/etc-$D.tar.gz | cut -f1)"
EOF
chmod +x /usr/local/bin/backup-daily.sh
/usr/local/bin/backup-daily.sh
# 预期：打印 "ok size=..."
```

`set -euo pipefail` 让脚本任何一步失败就退出——否则 tar 失败了 rsync 还在同步旧包，你还以为今天备好了。

```bash
cat > /etc/systemd/system/backup-daily.service <<'EOF'
[Unit]
Description=daily backup
[Service]
Type=oneshot
ExecStart=/usr/local/bin/backup-daily.sh
EOF
cat > /etc/systemd/system/backup-daily.timer <<'EOF'
[Unit]
Description=run daily backup at 02:30
[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload && systemctl enable --now backup-daily.timer
systemctl list-timers backup-daily.timer --no-pager
# 预期：NEXT 显示明天 02:30
```

`Persistent=true`：机器在 02:30 关机，开机后会补跑一次，不会整天没备份。

### 第 7 步：真的恢复一次（本章最重要的一步）

```bash
mkdir -p /tmp/restore-test && cd /tmp/restore-test
tar -xzf /backup/daily/etc-$(date +%F).tar.gz
# 预期：解出 opt/apps/demo、etc/nginx 等目录
diff -r /tmp/restore-test/etc/nginx /etc/nginx && echo "nginx 配置一致"
# 预期：无差异输出 + "nginx 配置一致"
```

再做一次"灾难演练"：把应用目录改名模拟丢失，从备份恢复，再看服务能否起来。

```bash
mv /opt/apps/demo /opt/apps/demo.bak
tar -xzf /backup/daily/etc-$(date +%F).tar.gz -C /
systemctl restart demo && curl -s http://127.0.0.1:8080/ | head -2
# 预期：应用恢复响应；确认无误后删除 demo.bak
```

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 备份文件只有几十字节 | 源路径为空 / tar 参数写错 | 手动跑 tar 看 stderr，检查 `-T` 清单 |
| tar 报 `unexpected EOF` | 磁盘满或传输中断 | `df -h`、重新生成并 `sha256sum -c` |
| 恢复后服务起不来 | 漏备份配置/单元文件/权限 | 清单是否含 `/etc`、`systemd`、属主是否保留（`tar -p`） |
| rsync 把本地备份删了 | `--delete` 方向写反 | 命令里源与目标顺序 |
| 定时任务没跑 | timer 未 enable、脚本无执行权限、脚本路径错 | `systemctl list-timers`、`journalctl -u backup-daily` |
| 备份盘满导致失败 | 没做保留策略 | `find ... -mtime +N -delete`、`df -h` |
| 恢复后时间戳/权限错乱 | 用了 `-m` 或非 root 解包 | 用 root 且不加 `-m`，需要时 `--same-owner` |

## 四、五个坑

1. **备份和数据放同一块盘**
   现象：盘坏，数据和"备份"一起没了。
   原因：图方便。
   怎么避免：独立盘 + 异地同步，落实 3-2-1。

2. **只看文件大小，不做可读性验证**
   现象：真恢复时包打不开。
   原因：写满/截断的包大小看着也"正常"。
   怎么避免：每次 `tar -tzf` + `sha256sum -c`，失败即告警。

3. **数据库直接拷数据目录**
   现象：恢复出来的库起不来或数据不一致。
   原因：热拷贝时文件正在写。
   怎么避免：用 `mysqldump --single-transaction` 或 `pg_dump`，再对备份文件做校验。

4. **备份脚本没有 `set -e`**
   现象：tar 失败，rsync 照样同步旧包，日志显示"成功"。
   原因：脚本不检查中间步骤。
   怎么避免：`set -euo pipefail`，并在结尾打印大小与校验结果。

5. **从没演练过恢复**
   现象：出事时发现没备密钥、没备 systemd 单元、恢复要 6 小时。
   原因：只备了"看得见的数据"。
   怎么避免：每季度按清单做一次完整恢复演练，记录耗时（这就是你的 RTO）。

## 五、本章要点与练习

**要点**

- 备份的唯一标准是"能恢复"，不是"文件存在"。
- 3-2-1：三份、两种介质、一份异地。
- 清单要含代码、配置、单元文件、证书、数据库导出。
- 每次备份都做 `tar -tzf` 与 `sha256sum -c`，失败必须告警。
- 定时用 systemd timer，`Persistent=true` 防关机漏跑。

**练习**

1. 按本章给 `/etc` 做一次全量备份，然后故意删掉 `/etc/nginx/conf.d/site.conf`，从备份恢复并 `nginx -t` 验证。
2. 把 `rsync` 的 `--delete` 写反方向（在测试机上），观察目标端被删，写清楚为什么会这样。
3. 记录一次完整恢复耗时，算出你的 RTO，并说明要缩短它该改哪一步。
