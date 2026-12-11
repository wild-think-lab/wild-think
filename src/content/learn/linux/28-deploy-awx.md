---
title: 第 28 章 · 部署 AWX 自动化平台（手把手）
module: 进阶篇
summary: 从"脚本放哪、谁有权限跑、跑完谁看结果"讲起，用 AWX Operator 在 k8s 上装好 AWX，配项目/清单/凭据/模板，跑通一次受控的批量作业并接上备份与 HTTPS。
minutes: 130
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**：CentOS 7 用 `yum`，CentOS 8+/Rocky/Alma 用 `dnf`，Ubuntu/Debian 用 `apt`；端口放行 CentOS 系用 `firewall-cmd`、Ubuntu/Debian 用 `ufw`。完整对照表见[环境准备 · 发行版差异](/wild-think/learn/setup/)。

### 需要什么

| 项目 | 要求 | 说明 |
| --- | --- | --- |
| Kubernetes | 可用集群，**≥ 4C8G 空闲** | AWX 比较吃资源 |
| StorageClass | 有默认可动态供给 | 没有就用 hostPath（仅测试） |
| 入口 | Ingress Controller 或 NodePort | 第 13 章成果 |
| 被管机器 | 至少 2 台 Linux，SSH 可达 | 用来做作业目标 |
| 网络 | 能拉 `quay.io` 镜像 | 拉不动先配代理/私有仓库 |

```bash
kubectl get nodes
kubectl get sc
# 预期：节点 Ready；有 default 标记的 StorageClass
```

**AWX 不是轻量应用**：官方推荐 4C8G 起，低于这个配置 Operator 会卡在 Pod 启动。

```bash
# 确认资源够
kubectl describe node | grep -A5 "Allocated resources"
```

## 一、先弄懂：AWX 解决什么问题

Ansible 脚本最大的问题是"**谁能跑、跑了什么、结果谁看**"：

| 没有 AWX | 有 AWX |
| --- | --- |
| 脚本散落在各人电脑 | 统一存在 Git 项目里 |
| 谁能 SSH 谁就能跑 | RBAC 控制谁能执行哪个模板 |
| 密码写在 inventory | 凭据加密存储，执行时注入 |
| 跑完只有终端输出 | 每次执行有记录、有日志、可回看 |
| 定时任务靠 crontab | 统一调度与并发控制 |

**AWX 是 Ansible Tower 的开源上游**，本质是"Ansible 的 Web 外壳 + 权限 + 记录"。

### 六个核心对象的关系

```
组织(Organization)
  ├── 凭据(Credential)      ← SSH 密钥 / 密码，加密存储
  ├── 项目(Project)         ← 指向 Git 仓库，里面是 playbook
  ├── 清单(Inventory)       ← 主机分组，可来自静态文件或动态源
  └── 作业模板(Job Template) ← 项目 + 清单 + 凭据 + playbook 的组合
        └── 作业(Job)        ← 模板的一次执行，有日志与结果
```

**记住一句话**：模板 = playbook + 清单 + 凭据，执行一次产生一条作业记录。

### Operator 与传统部署的差别

旧版 AWX 用 docker-compose 部署，依赖一堆容器。现在官方只支持 **AWX Operator**（k8s Operator 模式）：

```
kubectl apply Operator → 创建 AWX CR → Operator 自动生成 Deployment/Service/PVC
```

**好处**：升级只改 CR 镜像版本，Operator 负责滚动；**代价**：必须有一个能跑 k8s 的环境。

## 二、动手 A：用 Operator 装 AWX

### 第 1 步：装 Operator

```bash
kubectl create namespace awx
# 预期：namespace/awx created

kubectl apply -k "github.com/ansible/awx-operator/config/default?ref=2.19.1" -n awx
# 预期：一堆 customresourcedefinition / deployment / serviceaccount created
```

**网络拉不到 GitHub**：用 release 里的 `awx-operator.yaml` 单文件：

```bash
kubectl apply -f https://raw.githubusercontent.com/ansible/awx-operator/2.19.1/deploy/awx-operator.yaml -n awx
```

```bash
kubectl -n awx get pods
# 预期：awx-operator-controller-manager-xxx 1/1 Running
```

**`ImagePullBackOff`**：镜像在 `quay.io/ansible/awx-operator`，配镜像加速或推到私有仓库后改 deployment 的 image。

### 第 2 步：创建 AWX 实例

```bash
cat > awx.yaml <<'EOF'
apiVersion: awx.ansible.com/v1beta1
kind: AWX
metadata:
  name: awx
  namespace: awx
spec:
  service_type: ClusterIP
  ingress_type: none
  admin_user: admin
  admin_email: admin@example.com
  replicas: 1
  web_resource_requirements:
    requests: {cpu: "500m", memory: "1Gi"}
    limits: {cpu: "1", memory: "2Gi"}
  task_resource_requirements:
    requests: {cpu: "500m", memory: "1Gi"}
    limits: {cpu: "1", memory: "2Gi"}
  ee_resource_requirements:
    requests: {cpu: "250m", memory: "512Mi"}
    limits: {cpu: "500m", memory: "1Gi"}
  postgres_storage_requirements:
    requests: {storage: "8Gi"}
  projects_persistence: true
  projects_storage_size: 8Gi
EOF

kubectl apply -f awx.yaml
# 预期：awx.awx.ansible.com/awx created
```

**没有默认 StorageClass**：Pod 会卡在 `Pending`，事件里是 `pod has unbound immediate PersistentVolumeClaims`。处置：先装 local-path-provisioner，或改用 hostPath 的 PVC。

### 第 3 步：等它起来（这一步要耐心）

```bash
kubectl -n awx get pods -w
# 预期：依次出现 awx-postgres-15-0、awx-web、awx-task，最终都 1/1 Running
```

**首次启动要跑 migration，5–15 分钟正常**。期间 `awx-web` 会反复重启，别急着改配置。

```bash
kubectl -n awx logs deploy/awx-operator-controller-manager -c awx-manager --tail=30
# 预期：能看到 reconcile 进度，最后出现 "Reconciliation complete"
```

### 第 4 步：取 admin 密码并登录

```bash
kubectl -n awx get secret awx-admin-password -o jsonpath='{.data.password}' | base64 -d
# 预期：一串随机密码，抄下来
```

```bash
# 用 NodePort 临时访问
kubectl -n awx patch svc awx-service -p '{"spec":{"type":"NodePort"}}'
kubectl -n awx get svc awx-service
# 预期：8080:3xxxx/TCP，用 http://节点IP:3xxxx 打开
```

浏览器登录 `admin` + 上面的密码。

**访问不了**：确认 Service 的 selector 有 endpoint（`kubectl -n awx get endpoints awx-service`），以及节点防火墙放行了 NodePort。

## 三、动手 B：配通一次真实作业

### 第 1 步：准备 Git 项目（放 playbook）

```bash
mkdir -p ~/awx-demo && cd ~/awx-demo
cat > ping.yml <<'EOF'
---
- name: ping all managed hosts
  hosts: all
  gather_facts: true
  tasks:
    - name: ping
      ansible.builtin.ping:

    - name: show os
      ansible.builtin.debug:
        msg: "{{ inventory_hostname }} {{ ansible_distribution }} {{ ansible_distribution_version }}"
EOF

cat > uptime.yml <<'EOF'
---
- name: check uptime
  hosts: all
  tasks:
    - name: uptime
      ansible.builtin.command: uptime
      register: up
      changed_when: false

    - name: print
      ansible.builtin.debug:
        var: up.stdout
EOF

ls -l
# 预期：ping.yml 与 uptime.yml
```

把它推到一个 Git 仓库（GitHub/GitLab/Gitea 都行）。**没有仓库可以先用本地目录挂载**，但生产必须用 Git，否则版本无法追溯。

### 第 2 步：Web 界面依次建四样东西

**① 凭据（Credentials → Add）**

```text
Name: target-ssh
Credential Type: Machine
Username: root（或你的运维账号）
SSH Private Key: 粘贴 ~/.ssh/id_rsa 内容
Privilege Escalation: sudo（如需要）
```

生成密钥（如果还没有）：

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/awx_demo
ssh-copy-id -i ~/.ssh/awx_demo.pub root@<目标机IP>
cat ~/.ssh/awx_demo
# 预期：打印私钥，粘到凭据里
```

**② 项目（Projects → Add）**

```text
Name: demo-project
Source Control Type: Git
Source Control URL: 你的仓库地址
Branch: main
Update Revision on Launch: 勾选
```

保存后等状态变成 **Successful**（点进去看作业日志，能拉下来才算通）。

**③ 清单（Inventories → Add → Add group → Add host）**

```text
Name: demo-inventory
Group: lab
Hosts:
  srv-1  <目标机1 IP>
  srv-2  <目标机2 IP>
变量（Group 的 Variables）:
  ansible_user: root
```

**④ 作业模板（Templates → Add → Job Template）**

```text
Name: ping-all
Inventory: demo-inventory
Project: demo-project
Playbook: ping.yml
Credentials: target-ssh
Forks: 10
Verbosity: 1
```

### 第 3 步：启动并看结果

点模板页的 **Launch**（小火箭图标）。

```text
预期最后一屏：
PLAY RECAP
srv-1 : ok=3 changed=0 unreachable=0 failed=0 skipped=0
srv-2 : ok=3 changed=0 unreachable=0 failed=0 skipped=0
```

**`unreachable=2`** 说明 SSH 不通：查凭据、目标机 `sshd`、防火墙、`authorized_keys` 权限（必须 600）。

**`failed=1` 且提示 sudo 密码**：凭据里要勾 `Privilege Escalation` 并填密码，或在 playbook 里加 `become: true` + `become_method: sudo`。

### 第 4 步：用 API 更规范地建（可选但推荐）

```bash
AWX=http://<节点IP>:3xxxx
TOKEN=$(curl -s -X POST $AWX/api/v2/tokens/ \
  -u admin:'你的密码' -H 'Content-Type: application/json' -d '{"scope":"write"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
echo "$TOKEN" | head -c 12; echo
# 预期：打印 token 前 12 位

curl -s -H "Authorization: Bearer $TOKEN" "$AWX/api/v2/ping/" | head -c 200; echo
# 预期：{"ha":false,...} 说明 API 通
```

**用 API 的价值**：CI/CD 里可以把"执行作业模板"变成流水线的一步，而不是人点按钮。

## 四、动手 C：HTTPS、备份与升级

### 第 1 步：加 Ingress + TLS

```bash
cat > awx-ingress.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: awx
  namespace: awx
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: "50m"
    nginx.ingress.kubernetes.io/proxy-read-timeout: "300"
spec:
  ingressClassName: nginx
  tls:
    - hosts: [awx.local]
      secretName: awx-tls
  rules:
    - host: awx.local
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: {name: awx-service, port: {number: 80}}
EOF

kubectl apply -f awx-ingress.yaml
# 预期：ingress.networking.k8s.io/awx created
```

**`proxy-body-size` 必须加大**：项目 zip 上传很容易超过默认 1m。

### 第 2 步：备份

AWX Operator 自带备份 CR：

```bash
cat > awx-backup.yaml <<'EOF'
apiVersion: awx.ansible.com/v1beta1
kind: AWXBackup
metadata:
  name: awx-backup-20261211
  namespace: awx
spec:
  deployment_name: awx
  backup_pvc: awx-backup-claim
EOF

kubectl apply -f awx-backup.yaml
# 预期：awxbackup.awx.ansible.com/awx-backup-20261211 created
```

```bash
kubectl -n awx get awxbackup
# 预期：STATUS 变成 successful（要几分钟）
```

**备份包含什么**：PostgreSQL 全库 + `/var/lib/projects` + SECRET_KEY。**不含** Operator 本身与 PVC 里的执行产物。

```bash
# 看一下备份落到哪
kubectl -n awx get pvc | grep backup
# 预期：awx-backup-claim Bound
```

### 第 3 步：升级（改镜像版本）

```bash
kubectl -n awx patch awx awx --type=merge -p '{"spec":{"image_version":"24.6.1"}}'
# 预期：awx.awx.ansible.com/awx patched

kubectl -n awx get pods -w
# 预期：web/task 新 Pod 滚动替换，最终全 Running
```

**升级前必须备份**，并且把 Operator 版本也对齐（Operator 2.19 配套 AWX 24.6.x）。版本错配会导致 CR 字段被忽略。

### 第 4 步：日常运维三件事

```bash
# 1. 看作业失败原因（比 Web 快）
kubectl -n awx logs deploy/awx-task -c awx-task --tail=100 | grep -i "failed\|error"

# 2. 清理旧作业记录（Web: Settings → Jobs → 保留天数）
# 3. 检查资源
kubectl -n awx top pods 2>/dev/null || kubectl -n awx get pods
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| `awx-postgres-15-0` 一直 Pending | 没有 StorageClass | `kubectl get pvc -n awx` |
| `awx-web` 反复重启 | 资源不足 / migration 中 | `kubectl logs`、`describe pod` |
| 登录页 502 | task 未就绪 | `kubectl -n awx get pods` |
| 项目 Update 失败 | 仓库地址/凭证/Git 版本 | 项目页的作业日志 |
| 作业 `unreachable` | SSH 不通 | 凭据、`authorized_keys` 权限 |
| 作业 `failed` 于 sudo | 没开 privilege escalation | 凭据设置 |
| 上传项目超时 | `proxy-body-size` 太小 | Ingress 注解 |
| 备份 CR 一直 Running | PVC 不可写 | `describe awxbackup` |

## 六、五个坑

1. **生产机器上直接 `docker run` 旧版 AWX**
   现象：容器互相依赖，一升级就崩。
   怎么避免：用 Operator + k8s，升级靠改 CR。

2. **凭据用密码不用密钥**
   现象：改密码就要改一堆地方，还容易泄露。
   怎么避免：统一 SSH 密钥，凭据集中加密存储。

3. **playbook 放在 AWX 容器里手改**
   现象：升级后全丢。
   怎么避免：项目必须来自 Git，AWX 只做拉取。

4. **不做备份就升级**
   现象：升级失败回不去。
   怎么避免：升级前跑 `AWXBackup` CR，并验证能恢复。

5. **把 AWX 当跳板机用**
   现象：安全审计不过。
   怎么避免：AWX 只负责调度，登录仍走堡垒机（第 23 章）。

## 七、本章要点与练习

**要点**

- AWX = Ansible + RBAC + 执行记录，模板 = playbook + 清单 + 凭据；
- 只支持 Operator 部署，资源要求 4C8G 起；
- 首次启动 migration 慢，别急着改配置；
- 项目必须来自 Git，凭据集中管理；
- 升级前必须备份，Operator 与 AWX 版本要对齐。

**练习**

1. 完成部署并用 `admin` 登录，成功跑一次 `ping.yml`。
2. 建第二个模板跑 `uptime.yml`，用 `Forks` 调整并发观察耗时。
3. 故意把 SSH 端口改错，复现 `unreachable` 并从日志定位。
4. 用 API 触发一次作业模板，打印作业 ID 与最终状态。
5. 做一次 `AWXBackup`，记录耗时与产物 PVC 名称。
