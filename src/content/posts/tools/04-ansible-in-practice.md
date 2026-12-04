---
title: Ansible 实战：从 inventory 到可复用的 role
description: Ansible 从分组变量、配置项、幂等模块选型到 role 目录与处理器，以及预演检查和滚动批量执行流程。
date: 2022-04-25
tags: [自动化,配置管理,运维]
---

### 起因：临时脚本改遍几十台机器，换人接手就跑不动

早期管机器常靠 SSH 逐台敲命令，或攒一份带循环的脚本：改配置靠 sed 替换，密码写在脚本里，机器一多就记不清哪台改过。换人接手后脚本没人敢跑，变量散落命令行，重复执行还把配置写重。Ansible 把一次性操作收敛成可重复、可审计的代码：inventory 描述分组，role 沉淀配置，模块保证幂等，预演与滚动控制风险。

### inventory 分组与 group_vars 优先级

inventory 是目标机器与分组的清单，主机按角色、环境、用途组织成组，组可以嵌套子组。通用变量放在 `group_vars/all`，某一组的变量放在对应组的 `group_vars`，单机特有的覆盖放 `host_vars`。这样同一套 playbook 能面向不同环境，只换 inventory 与变量目录，不必改任务逻辑。

```yaml
all:
  children:
    web:
      hosts:
        web[01:03].corp.local:
      vars:
        nginx_worker: 4
    db:
      hosts:
        db01.corp.local:
  vars:
    ansible_user: ops
    ansible_ssh_private_key_file: ~/.ssh/id_ed25519
```

变量优先级从低到高大致是：role defaults、inventory group_vars、inventory host_vars、playbook vars、role vars、命令行 `-e` 覆盖。`defaults` 放可被覆盖的合理默认值，`vars` 放不该被随意覆盖的固定参数，`-e` 只用于临时覆盖。排查变量取值时沿这条链路逐层确认，避免同名变量在多个目录定义造成歧义。

### ansible.cfg 必设项

`ansible.cfg` 把项目级默认行为固定下来，避免每台执行机器依赖环境变量。必设项包括 inventory 路径、role 搜索路径、是否严格检查主机密钥、Python 解释器策略、并发 forks 与输出回调。forks 默认较小，机器多时适当调高，但不超过目标机与网络的承受能力。

```ini
[defaults]
inventory = inventories/prod/hosts.yml
roles_path = roles
host_key_checking = False
interpreter_python = auto_silent
forks = 20
stdout_callback = yaml
```

解释器策略处理目标机 Python 版本不一致的问题；关闭主机密钥检查只适合受控内网，公网环境要保留指纹确认。把配置提交到仓库，执行环境克隆下来就能跑，不依赖执行机器上的全局 ansible.cfg。

### 幂等模块选型：copy、template、lineinfile 的差别

幂等是 Ansible 的核心纪律：任务重复执行，机器状态已经符合预期时不应报 changed，更不应破坏配置。文件类模块里，`copy` 下发静态内容，`template` 用 Jinja2 渲染带变量的配置，两者都按内容判断是否需要更新；`lineinfile` 操作单行匹配，适合微调一行配置，但正则匹配不稳时容易重复追加或改错行，是最需要谨慎使用的模块。

| 模块 | 适用场景 | 风险与注意 |
| --- | --- | --- |
| copy | 下发静态文件、公钥、固定内容 | 内容无变量时优先，不做模板渲染 |
| template | 带变量、条件片段的配置文件 | 改后用 validate 在替换前校验语法 |
| lineinfile | 调整单个配置行、确保某行存在 | 正则要唯一匹配，否则重复写入或误改 |
| command/shell | 模块无法覆盖的一次性命令 | 必须配 creates/changed_when，否则每次都执行 |

```yaml
- name: 部署 nginx 配置
  template:
    src: nginx.conf.j2
    dest: /etc/nginx/nginx.conf
    owner: root
    mode: '0644'
    validate: 'nginx -t -c %s'
  notify: reload nginx
```

`validate` 在文件替换前先跑配置语法检查，写错的配置不会落到线上。能用模块就不用 shell；非用命令不可时，用 `creates` 标记已执行产物，或用 `changed_when` 明确何时算变更。

### role 目录结构与 handlers

可复用 role 把任务、默认变量、变量、模板、文件与处理器按固定目录拆开，多个 playbook 引用同一个 role。标准结构包含 `tasks/main.yml` 主任务、`defaults/main.yml` 默认变量、`vars/main.yml` 固定变量、`handlers/main.yml` 处理器、`templates/` 与 `files/`。handlers 由任务 `notify` 触发，只在配置发生变化后执行一次，典型用途是 reload 或 restart 服务，而不是每次任务跑完都重启。

```yaml
# roles/nginx/handlers/main.yml
- name: reload nginx
  service:
    name: nginx
    state: reloaded
```

```yaml
# roles/nginx/tasks/main.yml
- name: 下发站点配置
  template:
    src: site.conf.j2
    dest: /etc/nginx/conf.d/{{ site_name }}.conf
  notify: reload nginx
```

密码等敏感值用 `ansible-vault` 加密，不写明文到变量文件。role 内把可调参数收进 defaults，role 之间通过明确变量接口耦合，避免任务里硬编码路径与账号。这样 role 可以在不同环境复用，更新一处即可。

### 先 --check/--diff 验证，再 serial 滚动执行

批量改生产前必须先预演：`--check` 只模拟执行不真正改动，`--diff` 展示文件将要发生的差异，先看清会动哪些机器、改哪些配置，再决定是否真跑。批量执行用 `serial` 控制每批主机数量，配合 `max_fail_percentage` 设置失败比例阈值，一批批滚动推进，有一台失败即可停下，避免一次性在全部机器上铺开故障。

```yaml
- hosts: web
  serial: 2
  max_fail_percentage: 0
  become: yes
  roles:
    - nginx
```

```bash
ansible-playbook site.yml --limit web01 --check --diff
ansible-playbook site.yml --tags nginx
ansible-playbook site.yml --start-at-task 'reload nginx'
```

`--limit` 先在单台验证，`--tags` 只跑指定部分，`--start-at-task` 从失败步骤接续。滚动批次大小按业务可承受的同时变更机器数定，关键服务先小批观察再放量。跑一半失败时先区分是 SSH 不可达、提权密码缺失、facts 采集失败还是部分主机配置漂移，再按对应方式收场。

### 本章要点

- inventory 按角色与环境分组，变量沿 group_vars、host_vars、playbook、extra-vars 优先级逐层覆盖。
- ansible.cfg 固定 inventory、role 路径、解释器、并发等项目级默认，随仓库一起提交。
- 文件下发优先 copy/template，lineinfile 只用于单行且正则唯一；命令类任务必须幂等。
- role 按 tasks、defaults、vars、handlers、templates 拆分，处理器由 notify 在变更后触发一次。
- 改生产前先 check/diff 预演，再用 serial 分批滚动，设失败阈值及时止损。
