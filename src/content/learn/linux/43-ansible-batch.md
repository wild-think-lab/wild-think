---
title: 第 43 章 · 批量运维：用 Ansible 一次管十台机器（手把手）
module: 进阶篇
summary: 先讲清 Ansible 为什么"免 agent"、幂等到底指什么，再一步一步装 Ansible、写 inventory、用 ping 打通、用 ad-hoc 批量执行，最后把"装包 + 发配置 + 起服务"写成一个 playbook，用 --check --diff 预演、用 --limit 灰度，把密码与提权的坑收干净。
minutes: 105
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：Ansible 只依赖 SSH 与 Python，装在自己的控制机上即可；被管机器**什么都不用装**（除 python3，几乎所有发行版自带）。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky / Alma / CentOS 8+） | `sudo dnf install -y ansible-core` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y epel-release && sudo yum install -y ansible` | 已 EOL，EPEL 也要换 vault |
| apt（Ubuntu / Debian） | `sudo apt update && sudo apt install -y ansible-core`（或 `ansible`） | 推荐 |
| pip（任意发行版） | `python3 -m pip install --user ansible-core` | 想用最新版、且不想动系统包 |

```bash
ansible --version | head -3
# 预期：打印 core 版本、python 路径、配置文件路径（config file 可能是 None，正常）
ssh -V 2>&1 | head -1
# 预期：OpenSSH 版本；Ansible 走的就是它
```

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 包名 | `ansible`（EPEL） | `ansible-core`（AppStream） | `ansible-core` / `ansible` |
| 默认 Python | 2.7（Ansible 2.9 才支持） | 3.9 | 3.10+（22.04） |
| 被管端要求 | `python`（2.7 可） | `python3` | `python3` |
| yum/dnf 模块 | `yum` 模块 | `dnf` 模块（`yum` 仍兼容） | `apt` 模块 |
| 防火墙模块 | `firewalld` | `firewalld` | `ufw` |

> **EOL 坑**：CentOS 7 只有 Python 2.7，新版 `ansible-core` 2.16+ 已**不支持 Python 2 作为被管端**，会直接报 `The module failed to execute ... /usr/bin/python: not found`。做法二选一：控制机降到 `ansible-core 2.15`（最后支持 py2 的版本），或给 CentOS 7 装 `python3` 并设 `ansible_python_interpreter=/usr/bin/python3`。Rocky 9 默认 `dnf` 模块，老 playbook 写 `yum:` 仍兼容但会警告。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台控制机 | 装 Ansible，能 SSH 到被管机 |
| 一台被管机 | 可以是本机（`127.0.0.1`）或另一台；本章用 `mizuno`（化名）账号 |
| 免密登录 | 控制机 → 被管机 SSH key 免密 |
| 项目目录 | `~/ansible-lab` |

```bash
id -u; ls -d ~/ansible-lab 2>/dev/null || mkdir -p ~/ansible-lab
ssh -o BatchMode=yes -o ConnectTimeout=5 mizuno@127.0.0.1 'echo ssh-ok' 2>&1 | tail -1
# 预期：打印 uid；目录就绪；最后一行若是 ssh-ok 说明免密通了，否则先配 key
```

## 一、先弄懂：Ansible 凭什么"什么都不用装"

### 三种自动化模型对比

| 模型 | 代表 | 被管端要装什么 | 特点 |
| --- | --- | --- | --- |
| Agent 拉取 | Puppet / Chef / Salt(minion) | 要装 agent、要开端口 | 强一致，但落地重 |
| Agentless 推送 | **Ansible** | 只要 SSH + python | 上手快，适合中小规模 |
| 脚本 SSH | 自己写 for 循环 | 无 | 无幂等，跑两次可能出错 |

### 幂等：Ansible 的核心承诺

```text
"确保状态是 X" 而不是 "执行命令 Y"
第一次：文件不存在 → 创建（changed）
第二次：文件已存在且内容一致 → 什么都不做（ok）
```

这就是为什么 playbook 能反复跑：**结果是收敛的**。判断标准看输出里的 `changed=0`。

### 执行链路

```text
控制机 ansible/ansible-playbook
  → 读 inventory（有哪些机器）
  → SSH 登录（可用 key / 密码 / become 提权）
  → 把"模块"临时拷到被管机 /tmp 下用 python 执行（执行完删除）
  → 回传 JSON 结果 → 控制机汇总
```

所以"被管机不用装 Ansible"是真的，但**必须有 python**。

## 二、动手 A：inventory 与 ad-hoc

### 第 1 步：写 inventory

```bash
cd ~/ansible-lab
cat > inventory.ini <<'EOF'
[web]
127.0.0.1 ansible_user=mizuno ansible_connection=ssh

[all:vars]
ansible_python_interpreter=/usr/bin/python3
EOF
cat inventory.ini
# 预期：打印文件内容，[web] 组里一台机器，全局变量指定 python3
```

若被管机只有 Python 2（CentOS 7），把 `ansible_python_interpreter` 改成 `/usr/bin/python` 并降到 ansible-core 2.15。

### 第 2 步：ping 打通（不是 ICMP）

```bash
ansible -i inventory.ini all -m ping
# 预期：127.0.0.1 | SUCCESS => {"changed": false, "ping": "pong"}
```

这里的 `ping` 是**模块**：它验证的是"SSH 能登录 + python 能跑模块"，比 `ping` 命令有用得多。

### 第 3 步：看被管机事实（facts）

```bash
ansible -i inventory.ini web -m setup -a 'filter=ansible_distribution*'
ansible -i inventory.ini web -m setup -a 'filter=ansible_memtotal_mb'
# 预期：输出发行版名称/版本，以及内存 MB 数（JSON）
```

`setup` 收集的变量（`ansible_os_family`、`ansible_distribution_major_version`）是写"跨发行版 playbook"的基础。

### 第 4 步：ad-hoc 批量执行

```bash
ansible -i inventory.ini web -m command -a 'uptime'
ansible -i inventory.ini web -m shell -a 'ss -lntp | head -3'
ansible -i inventory.ini web -m file -a 'path=/tmp/ansible-probe state=touch mode=0644'
ansible -i inventory.ini web -m file -a 'path=/tmp/ansible-probe state=absent'
# 预期：前两条输出命令结果；后两条一条 changed=true 建文件、一条 changed=true 删文件
```

`command` 不走 shell（无管道/重定向），要管道就用 `shell`；但**能用模块就别用 shell**——模块才幂等。

## 三、动手 B：把三件事写成一个 playbook

### 第 5 步：写 playbook（装包 + 发配置 + 起服务）

```bash
cd ~/ansible-lab
cat > site.yml <<'EOF'
---
- name: 准备 watcher 环境
  hosts: web
  become: true
  vars:
    pkg_name: "{{ 'httpd' if ansible_os_family == 'RedHat' else 'nginx' }}"
  tasks:
    - name: 安装 web 服务
      package:
        name: "{{ pkg_name }}"
        state: present

    - name: 下发首页
      copy:
        content: "watcher ready on {{ inventory_hostname }}\n"
        dest: /var/www/html/index.html
        mode: "0644"
      when: ansible_os_family == 'RedHat'

    - name: 创建标记文件
      copy:
        content: "managed by ansible\n"
        dest: /etc/watcher-managed
        mode: "0644"

    - name: 启动并开机自启
      service:
        name: "{{ 'httpd' if ansible_os_family == 'RedHat' else 'nginx' }}"
        state: started
        enabled: true
EOF
ansible-playbook -i inventory.ini site.yml --syntax-check
# 预期：输出 "playbook: site.yml"，无语法错误
```

### 第 6 步：先预演（--check --diff）

```bash
ansible-playbook -i inventory.ini site.yml --check --diff 2>&1 | tail -20
# 预期：每个 task 显示 ok/changed/skipping，--diff 会展示文件内容差异；此时系统未被改动
```

`--check` 是"干跑"，但要注意：**依赖前一步结果的 task 在 check 模式下可能误报失败**（比如先建目录再往里写文件）。

### 第 7 步：真跑一次，再跑一次看幂等

```bash
ansible-playbook -i inventory.ini site.yml 2>&1 | tail -6
# 预期：第一次 changed ≥ 2（装包 + 建文件），failed=0

ansible-playbook -i inventory.ini site.yml 2>&1 | tail -6
# 预期：第二次 changed=0（除个别服务检查），证明幂等
```

### 第 8 步：灰度：只对一部分机器执行

```bash
ansible-playbook -i inventory.ini site.yml --limit 127.0.0.1 2>&1 | tail -3
ansible-playbook -i inventory.ini site.yml --list-hosts
# 预期：第一条只作用于指定主机；第二条列出本次会命中哪些主机
```

`--limit` 是生产发布的基本功：**先一台，再一组，最后全量**。

### 第 9 步：密码与提权（不把密码写进文件）

```bash
ansible -i inventory.ini web -m ping -k          # -k 交互问 SSH 密码
ansible -i inventory.ini web -m command -a 'id' -K  # -K 交互问 sudo 密码
# 预期：分别提示输入 SSH 密码、sudo 密码；成功后返回 id 输出（含 uid=0 说明提权生效）
```

要存密码就用 `ansible-vault`：

```bash
echo 'sudo_pass: "Watcher#2026"' > group_vars/all/vault.yml 2>/dev/null || (mkdir -p group_vars/all && echo 'sudo_pass: "Watcher#2026"' > group_vars/all/vault.yml)
ansible-vault encrypt group_vars/all/vault.yml
head -1 group_vars/all/vault.yml
# 预期：文件头变成 $ANSIBLE_VAULT;1.1;AES256，明文已加密
```

### 第 10 步：跨发行版分支（同一份 playbook 跑两种系统）

```bash
ansible -i inventory.ini web -m debug -a 'msg={{ ansible_os_family }}'
# 预期：输出 RedHat 或 Debian
# 在 site.yml 里用 when: ansible_os_family == 'Debian' 即可让 apt 相关任务只在 Debian 系执行
```

## 四、判据表（做完逐条对）

| 判据 | 命令 | 通过标准 |
| --- | --- | --- |
| 版本可用 | `ansible --version` | 打印 core 版本 |
| 连通性 | `ansible all -m ping` | `SUCCESS` + pong |
| 事实可采 | `ansible web -m setup -a 'filter=ansible_distribution*'` | 有发行版信息 |
| 语法正确 | `ansible-playbook site.yml --syntax-check` | 无报错 |
| 预演可用 | `--check --diff` | 显示变更而不落地 |
| 首跑成功 | `ansible-playbook site.yml` | `failed=0` |
| 幂等 | 第二次跑 | `changed=0` |
| 灰度可控 | `--limit 主机` | 只作用于该主机 |
| 密码不落盘 | `ansible-vault encrypt` | 文件头为 `$ANSIBLE_VAULT` |

## 五、五个坑（现象 → 原因 → 处置）

1. **`UNREACHABLE! ... Permission denied (publickey,password)`**
   现象：ping 直接不可达。
   原因：控制机没有目标机的免密 key，或 `ansible_user` 写错，或目标 sshd 禁止该用户登录。
   处置：先手工 `ssh 用户@主机` 成功再谈 Ansible；临时用 `-k` 输密码；确认 `sshd_config` 的 `AllowUsers`。

2. **`The module failed to execute ... /usr/bin/python: not found`**
   现象：老系统（CentOS 7）报找不到 python。
   原因：新版 ansible-core 只找 `python3`，而系统只有 `python`（2.7）。
   处置：装 `python3` 并设 `ansible_python_interpreter=/usr/bin/python3`；或把控制机降到 2.15。

3. **`Missing sudo password`**
   现象：任务在 become 阶段失败。
   原因：`become: true` 但没提供 sudo 密码，且 sudoers 要求密码。
   处置：`-K` 交互输入，或用 `ansible_become_pass` 配合 vault；长期方案是给运维账号配 `NOPASSWD` 的受限命令集。

4. **playbook 每次跑都 `changed`**
   现象：明明没改动，changed 一直不为 0。
   原因：用了 `shell`/`command` 模块（无幂等）；或 `copy` 的 `content` 里有时间戳类变量；或 `service` 的 `state: restarted` 每次都重启。
   处置：优先用模块（`copy`/`template`/`lineinfile`）；确实要跑命令就加 `creates:` 或 `changed_when: false`。

5. **`--check` 模式下任务报错，实际执行却正常**
   现象：dry-run 报错，真跑没事。
   原因：check 模式不真正创建文件/目录，后续依赖它的任务就找不到路径。
   处置：对这类任务加 `check_mode: no`，或在文档里注明"check 不适用于该 play"；不要把 check 报错当真实故障。

## 六、本章要点与练习

要点：

- Ansible 是 agentless 推送：只要 SSH + python，被管机不用装东西。
- 幂等的判据是"第二次跑 `changed=0`"。
- 跨发行版靠 `ansible_os_family` 分支，不靠两份 playbook。
- 生产发布顺序：`--syntax-check` → `--check --diff` → `--limit 一台` → 全量。

练习：

1. 把 `site.yml` 拆成 `roles/web/{tasks,handlers,templates}`，用 `notify` + `handler` 实现"配置变了才重启"。
2. 写一个 `facts.yml`，把三台机器的发行版、内核、内存汇总成一张表（`ansible-playbook` + `debug` + `run_once`）。
3. 用 `ansible-vault` 存 sudo 密码，并在 playbook 中用 `--ask-vault-pass` 跑通。
4. 思考：什么场景该用 Ansible、什么场景该用容器镜像或 Kubernetes？各写 3 条判据。
