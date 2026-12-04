---
title: Ansible 速查
summary: 临时命令、playbook 骨架、常用模块、变量加密、标签与预演、并发限流，附结果判读与误用提醒。
group: 交付与自动化
order: 10
tags: [Ansible, 自动化, 运维]
---

### 基础命令（ad-hoc）

```bash
ansible all -m ping                                          # 测连通性与 Ansible 模块可用
ansible web -m shell -a 'systemctl is-active nginx' -f 10    # 组 web 上查服务状态，并发 10
ansible all -m setup -a 'filter=ansible_distribution*'        # 看采集到的系统事实
ansible db -m command -a 'df -h' -b                          # -b 提权（become）执行
ansible all -m copy -a 'src=./motd dest=/etc/motd mode=0644' -b
```

只跑一次的小事用 ad-hoc，重复执行、要留痕、要幂等的事写成 playbook。`-f` 是并发线程数，`-b` 提权，提权密码默认走 SSH 配置或 `-K`（`--become-password`）。

### playbook 骨架

```yaml
- name: 部署 nginx
  hosts: web
  become: yes
  serial: 2                    # 每次滚 2 台
  max_fail_percentage: 0       # 不允许任何一台失败就继续
  vars:
    nginx_port: 8080
  tasks:
    - name: 安装
      package: { name: nginx, state: present }
    - name: 配置
      template:
        src: nginx.conf.j2
        dest: /etc/nginx/nginx.conf
        validate: 'nginx -t -c %s'
      notify: reload nginx
    - name: 启动
      service: { name: nginx, state: started, enabled: yes }
  handlers:
    - name: reload nginx
      service: { name: nginx, state: reloaded }
```

`notify` 只在任务结果为 changed 时触发 handler；handler 在全部 task 跑完后按定义顺序执行一次，避免每台每步都 reload 服务。

### 常用模块

| 目的 | 模块 | 关键参数 |
| --- | --- | --- |
| 装包 | `package` / `apt` / `yum` | `name`、`state` |
| 服务 | `service` / `systemd` | `state`、`enabled`、`daemon_reload` |
| 文件 | `copy` / `template` | `src`、`dest`、`mode`、`validate` |
| 目录 | `file` | `state: directory`、`mode` |
| 用户 | `user` | `groups`、`shell`、`password` |
| 公钥 | `authorized_key` | `user`、`key` |
| 下载 | `get_url` | `url`、`dest`、`checksum` |
| 拉代码 | `git` | `repo`、`version`、`dest` |
| 命令 | `command` / `shell` | 配 `creates` 保证幂等 |
| 断言 | `assert` / `fail` | `that`、`msg` |

`command` 不过 shell，没有管道、通配符、重定向；需要管道或 shell 内建时才用 `shell`，并配 `creates`/`changed_when` 保持幂等。

### 常用组合

```bash
# ① 首次上线：先 ping，再看事实分布
ansible all -m ping
ansible all -m setup -a 'filter=ansible_distribution*'

# ② 滚动发布：预演 diff，再实跑，限标签与主机
ansible-playbook site.yml --check --diff
ansible-playbook site.yml --limit web01 --tags deploy

# ③ 加密变量：创建/编辑 vault，运行时传密码文件
ansible-vault create group_vars/prod/vault.yml
ansible-vault encrypt_string 'secret' --name 'db_password'
ansible-playbook site.yml --vault-password-file .vault_pass

# ④ 变量没生效：看清单分组与覆盖来源
ansible-inventory --graph
ansible-playbook site.yml -e nginx_port=9090

# ⑤ 定位单台：从指定任务开始，跳过慢标签
ansible-playbook site.yml --start-at-task 'reload nginx'
ansible-playbook site.yml --skip-tags slow
```

### 输出怎么读

- 任务结果三类：`ok` 无变化，`changed` 做了修改，`failed` 失败；`changed` 过多说明幂等没写好，重复跑还会反复改。
- `register` 把结果存进变量，`rc` 是命令退出码，`stdout`/`stdout_lines` 是输出；`failed_when` 按 `rc` 或输出判定是否算失败。
- 变量优先级从低到高：role defaults → inventory group_vars → host_vars → playbook vars → role vars → set_fact → extra-vars(`-e`)；`-e` 永远最高。
- 可被覆盖的默认值放 `defaults/main.yml`，不该被改的放 `vars/main.yml`；临时覆盖用 `-e`。
- `ansible-inventory --graph` 立刻看出变量挂在哪个组，是“变量没生效”最快的排查入口。

### 循环条件与失败处理

```yaml
- name: 创建多个目录
  file:
    path: "{{ item }}"
    state: directory
    mode: '0755'
  loop:
    - /data/app
    - /data/logs
    - /data/tmp

- name: 只在 CentOS 上执行
  yum: { name: epel-release, state: present }
  when: ansible_distribution == 'CentOS'

- name: 健康检查，允许码 0 与 2
  command: /opt/app/healthcheck
  register: hc
  failed_when: hc.rc not in [0, 2]
  retries: 3
  delay: 5
  until: hc.rc == 0
```

`loop` 里用 `{{ item }}`；重试配合 `until` 与 `retries`，只对可恢复的瞬时错误使用。`ignore_errors: yes` 少用——吞掉真实错误比失败更难查。

### 提速与并发

```ini
# ansible.cfg
[defaults]
forks = 20                  # 默认 5，按机器规模调大
gathering = smart
fact_caching = jsonfile
fact_caching_connection = /tmp/ansible_facts
fact_caching_timeout = 3600
pipelining = True           # 要求目标关闭 requiretty
```

```yaml
- hosts: web
  gather_facts: no          # 不需要 facts 时关掉，每台省几秒
```

fact 缓存按机器事实落盘复用；不需要系统事实的剧本直接 `gather_facts: no`。`pipelining` 减少 SSH 往返，但目标 sudo 配置开启 `requiretty` 时会失效，需先关掉。

### 五个坑

1. **become 与 sudo 密码不匹配**：`-b` 提权时若目标 sudo 需要密码而未提供 `-K` 或免密配置，会在提权步骤失败；先确认账号有 NOPASSWD 或传对密码。
2. **把 shell 当 command 又不保证幂等**：无管道需求用 `command`；用 `shell` 必须写 `creates`/`changed_when`，否则每次都报 changed、反复触发下游 handler。
3. **pipelining 被 requiretty 挡住**：目标 `/etc/sudoers` 有 `Defaults requiretty` 时流水线加速无效，提权命令可能卡住；先关闭该限制再开 pipelining。
4. **滥用 ignore_errors**：健康检查、配置下发这类关键任务被忽略后，机器处于半坏状态却显示成功；只对明确可降级的步骤临时忽略，并记录告警。
5. **vault 密码文件进了仓库**：`.vault_pass` 必须进 `.gitignore`，加密变量只存密文；提交明文密码或密码文件等于没有加密。
