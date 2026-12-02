---
title: ulimit 与 limits.conf：句柄、进程数与 core
description: 讲清句柄、进程数与 core 在 limits.conf 怎么配，以及登录会话与后台服务的生效差异。
date: 2022-05-16
tags: [资源限制, ulimit, 运维, 排错]
---

### 起因：服务跑久了报 too many open files

线上一个服务跑几天开始报 “too many open files”，登上去 `ulimit -n` 看到的却是 65536，看起来没到上限。问题在于登录 shell 的限制和后台服务进程的限制不是一回事：交互式登录走 PAM 读 limits.conf，systemd 拉起的服务走自己的资源配置，两边各算各的。这一篇只讲文件句柄、进程数和 core dump 这组限制怎么配、在哪验证，不展开内核网络参数。

### soft、hard 与 nofile 怎么写

limits.conf 里每一行是一个对象的软限制和硬限制：

```ini
# /etc/security/limits.conf
appuser  soft  nofile  65535
appuser  hard  nofile  65535
appuser  soft  nproc   4096
appuser  hard  nproc   8192
```

- soft 是当前生效值，进程可以自己调高到 hard；hard 是天花板，普通进程不能再往上突破。
- nofile 是单个进程能打开的文件描述符总数，含 socket、管道、日志文件；nproc 是该用户能起的进程/线程数。
- 用户名也可以换成组名（前面加 @），或用 * 兜底；写 * 时注意别把系统服务的默认值一并压低。

判断依据：业务报句柄耗尽，先看进程实际上限而不是 shell 里的值；线程起不来才查 nproc。怎么验证生效：登录后 `ulimit -n`、`ulimit -u` 与配置行对上；进程侧用 /proc 查看，后面小节讲。

### 为什么 SSH 登录生效，systemd 服务不生效

这是最容易误判的一点。SSH 登录是交互式会话，PAM 的 pam_limits 模块在会话建立时读 limits.conf，所以登录 shell 里 `ulimit -n` 能看到新值；而 systemd 管理的服务单元在启动时由 systemd 直接拉起，不经过 PAM，limits.conf 对它不生效。

服务单元里要单独写资源上限：

```ini
# /etc/systemd/system/app.service 片段
[Service]
LimitNOFILE=65535
LimitNPROC=4096
```

- LimitNOFILE 对应 nofile，LimitNPROC 对应 nproc；systemd 也支持在单元里把软、硬限制分开写。
- 改完 `systemctl daemon-reload` 再重启服务，不 reload 不会重新读取单元文件。
- 容器场景里这套上限还会被 cgroup 限制叠加，取两边最小值。

怎么验证生效：服务起来后 `cat /proc/<pid>/limits`，里面 Max open files 一行显示的软/硬值就是进程真正拿到的上限；和 shell 里的值不一致属正常，以 /proc 为准。

### nr_open 上限与 nproc、fork 风暴

nofile 不是想写多大就多大。系统级上限 fs.nr_open 是单个进程 nofile 硬限制的天花板，limits.conf 里写超过它的值会被忽略或导致会话异常：

```bash
# 查看单进程句柄硬上限天花板
cat /proc/sys/fs/nr_open

# 查看当前系统已用句柄与上限
cat /proc/sys/fs/file-nr
```

nproc 一侧要防 fork 风暴：配置过松，某个失控脚本或循环创建进程，会把用户进程数顶满，后续新进程起不来；配得过紧，多线程服务又会被误杀。判断时区分是句柄（文件、socket）耗尽还是进程/线程耗尽，两类报错和排法不同。怎么验证生效：调整后压测或观察运行期，`/proc/<pid>/limits` 与系统 file-nr 读数稳定，不再出现两类耗尽报错。

### core dump：core_pattern 与 ulimit -c

服务崩溃留下 core 文件用于回溯，但默认常常不生成。两个位置要同时放开：

```bash
# 当前会话 core 大小限制，0 表示不生成
ulimit -c unlimited

# 系统 core 文件路径与命名规则
cat /proc/sys/kernel/core_pattern
```

- ulimit -c 控制本进程能否生成 core 及大小上限；systemd 服务同样要在单元里用 LimitCORE=unlimited 放开，limits.conf 对它不生效。
- core_pattern 决定 core 落到哪里、怎么命名；指向管道时后面接的是上报程序，直接落目录才会生成文件。
- 注意 core 文件可能包含内存中的敏感数据，存放目录要收权限，定期清理。

怎么验证生效：人为触发一次崩溃（测试环境），按 core_pattern 指定路径找到 core 文件；`/proc/<pid>/limits` 里 Max core file size 不为 0。

### 判断表

| 现象 | 该查哪一项 | 别这么做 |
| --- | --- | --- |
| 交互式登录 ulimit 正常，服务报句柄耗尽 | systemd 单元 LimitNOFILE，看 /proc/<pid>/limits | 只改 limits.conf 就认为服务生效 |
| nofile 写很大但被截断 | 对照 fs.nr_open 天花板 | 盲目把数值加倍 |
| 进程/线程起不来 | nproc 与 cgroup 进程上限 | 按句柄问题排查 |
| 崩溃后没有 core 文件 | ulimit -c / LimitCORE 与 core_pattern | 只放开一侧就等 core 出现 |
| 容器内上限低于配置 | 叠加 cgroup 限制取最小值 | 忽略容器层直接调宿主 |

### 本章要点

- nofile 管句柄、nproc 管进程线程，soft 可调到 hard，hard 是不可突破的天花板
- limits.conf 只对 PAM 交互式会话生效，systemd 服务必须在单元里写 LimitNOFILE
- 进程真实上限以 /proc/<pid>/limits 为准，不要拿登录 shell 的值判断服务
- nofile 受 fs.nr_open 约束，core 要同时放开进程限制和 core_pattern 路径
- 句柄耗尽、进程耗尽、无 core 是三类问题，先看报错类型再动手
