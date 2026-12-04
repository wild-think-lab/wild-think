---
title: RHCE 备考笔记：那些"考试要考、工作常用"的操作
description: RHCE 考点命令与判定：防火墙富规则、Ansible、LVM、SELinux、定时任务、网络配置与失分点。
date: 2026-04-25
tags: [Linux,认证,自动化]
---

### 起因：备考按考点串命令，工作里也能直接复用

RHCE 备考容易陷入背模块名，真正上考场却是按任务操作：放行服务、编 Playbook、划存储盘、修 SELinux 上下文、配定时任务与网络连接。工作中接手服务器时，这些命令同样是高频操作。本文按考点分组给"命令加判定"骨架，每类写清执行什么、怎么确认结果生效，再附考试节奏与常见失分点。考点以当前考试大纲为准，动手前先在练习环境把每条命令跑通一遍。

### firewalld：service 放行与 rich rule 持久化

防火墙改动分两种：放行已知服务用 service，精细控制源地址、端口与协议用 rich rule。两类都要区分运行态与永久态：`--permanent` 写入配置，`--immediate` 或 reload 才在当前生效；只加 permanent 不加 immediate，重启后才生效，考试与排障时都容易漏判。

```bash
# 放行已知服务，永久生效并立即生效
firewall-cmd --permanent --add-service=http
firewall-cmd --reload

# 富规则：仅允许指定网段访问某端口
firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.10.0/24" port port="8080" protocol="tcp" accept'
firewall-cmd --reload

# 核对已生效规则
firewall-cmd --list-all
firewall-cmd --list-rich-rules
```

判定要点：`--list-all` 能看到服务或规则，`--permanent --list-rich-rules` 能看到永久配置；去掉某条规则时同时检查运行态与永久态。默认区域用 `--get-default-zone` 确认，规则加错区域等于没加。

### Ansible：playbook 执行与 ansible-doc 查模块

Ansible 部分先确认 inventory 分组与连通性，再跑 Playbook。`ansible-playbook` 负责执行剧本，`--check` 预演不真正改动，`-v` 增加输出细节；记不清模块参数时用 `ansible-doc` 查用法，比凭印象写更稳。模块尽量用内置幂等模块，少用 command/shell，确需命令时用 creates 或 removes 保证可重复执行。

```bash
ansible all -m ping
ansible-doc ansible.posix.firewalld
ansible-playbook site.yml --check
ansible-playbook site.yml -v
```

```yaml
- name: configure web
  hosts: web
  become: true
  tasks:
  - name: install httpd
    ansible.builtin.dnf:
      name: httpd
      state: present
  handlers:
  - name: restart httpd
    ansible.builtin.service:
      name: httpd
      state: restarted
```

判定要点：剧本执行后回连目标机核对包、服务、配置文件是否就位；handlers 只有任务真的变更才触发，第二次幂等执行不会重复重启。变量优先级从高到低是命令行 `-e`、playbook vars、inventory 变量、role defaults。

### storage 角色与 LVM 卷管理

存储考点围绕 LVM：先建物理卷，再组成卷组，最后切出逻辑卷并格式化挂载。Ansible 里可用存储角色把这套步骤收敛成可复用任务；手工环境下按 pvcreate、vgcreate、lvcreate、格式化、写 fstab 的顺序推进。扩容时先看卷组是否有空闲 PE，再扩展逻辑卷与文件系统。

```bash
pvcreate /dev/vdb
vgcreate vg0 /dev/vdb
lvcreate -n lv0 -L 20G vg0
mkfs.xfs /dev/vg0/lv0
mkdir -p /data
mount /dev/vg0/lv0 /data
```

```ini
# /etc/fstab 持久挂载
/dev/vg0/lv0 /data xfs defaults 0 0
```

判定要点：`pvs`、`vgs`、`lvs` 逐级查看物理卷、卷组、逻辑卷；挂载点能访问且重启后自动挂载。文件系统扩容要在逻辑卷扩展后再执行对应 `xfs_growfs` 或 `resize2fs`，只扩盘不扩文件系统空间不会变多。

### SELinux：semanage 上下文与 restorecon 恢复

SELinux 问题分布尔开关与文件上下文两类。布尔用 `setsebool` 调整服务许可，文件上下文用 `semanage` 定义默认规则，`restorecon` 把文件标签恢复到策略定义值。改完上下文用 `ls -Z` 核对安全标签，服务拒绝连接时先看布尔是否放行。

```bash
getsebool -a | grep httpd
setsebool -P httpd_can_network_connect on

semanage fcontext -a -t httpd_sys_content_t '/data/www(/.*)?'
restorecon -Rv /data/www
ls -Z /data/www
```

判定要点：`ls -Z` 显示的类型与预期一致；`-P` 让布尔重启后保留。自定义目录不在标准 Web 路径下时，常因上下文类型不对导致页面或访问被拒，先补 fcontext 再 restorecon，而不是直接关 SELinux。

### cron 与 at 定时任务、nmcli 网络连接

定时任务分周期执行与一次性执行：cron 写周期条目，at 安排未来某时刻跑一次。网络配置用 nmcli 管理连接，避免直接改配置文件后不生效。cron 环境精简，脚本内显式设 PATH 与绝对路径；nmcli 改完用 `nmcli connection show` 核对，必要时激活连接。

```bash
# 周期任务
crontab -e
0 2 * * * /opt/backup/run.sh >> /var/log/backup.log 2>&1

# 一次性任务
echo '/opt/job.sh' | at 09:30 tomorrow

# 网络连接配置
nmcli connection show
nmcli connection modify ens3 ipv4.addresses 192.168.1.20/24 ipv4.gateway 192.168.1.1 ipv4.method manual
nmcli connection up ens3
```

| 考点 | 命令/配置骨架 | 判定要点 |
| --- | --- | --- |
| 防火墙放行 | `--add-service` / rich rule + reload | list-all 同时见运行态与永久态 |
| Ansible 执行 | `ansible-playbook --check`、`ansible-doc` | ping 通，幂等第二次无变更 |
| LVM 存储 | pvcreate、vgcreate、lvcreate、fstab | pvs/vgs/lvs 正常，重启自动挂载 |
| SELinux | setsebool、semanage fcontext、restorecon | ls -Z 标签与策略类型一致 |
| 定时任务 | crontab 周期、at 一次性 | 条目存在，脚本用绝对路径 |
| 网络连接 | nmcli modify + up | connection show 地址与网关正确 |

### 考试节奏与常见失分点

考场上按任务逐条推进，先通读题目列出要改的机器与服务，做完一条核对一条，不要等全部跑完再回头查。常见失分点包括：只加永久规则不 reload 导致当前不生效；改系统配置忘了 become；文件权限 mode 没加引号被 YAML 当作数字；老镜像未设 Python 解释器导致模块失败；存储只建了卷没写 fstab；SELinux 上下文没 restorecon。命令输出与题目要求对照，服务状态、端口、上下文、挂载点逐项确认。

### 本章要点

- 防火墙服务放行与 rich rule 都要区分永久态与运行态，reload 后用 list-all 核对。
- Ansible 先 ping 连通性，playbook 先 check 预演，模块参数用 ansible-doc 查，优先幂等模块。
- LVM 按物理卷、卷组、逻辑卷顺序创建，写 fstab 持久挂载，扩容同步扩展文件系统。
- SELinux 布尔用 setsebool，文件上下文用 semanage fcontext 加 restorecon，ls -Z 核对标签。
- cron 管周期、at 管一次性，nmcli 管网络连接；脚本显式 PATH 与绝对路径。
- 考场逐条核对服务状态、端口、上下文、挂载点，避开永久态不生效、忘提权、权限引号等失分点。
