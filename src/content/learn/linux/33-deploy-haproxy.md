---
title: 第 33 章 · 反向代理与高可用：HAProxy + Keepalived（手把手，先单机跑通再上双机）
module: 进阶篇
summary: 讲清七层反代与四层转发的区别、健康检查怎么判死活，再一步一步用两个后端 + HAProxy 做负载与故障摘除；最后用 Keepalived 给两台机器一个浮动 VIP，并给出单机模拟漂移的验证办法。
minutes: 100
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **不需要 Docker**：后端用 `python3 -m http.server` 起，HAProxy 直接装系统包。
> **说明**：第 1–3 节单机就能全做完；第 4 节 VIP 漂移需要两台机器（同一网段），没有第二台也能用第 4 步的手工方式验证原理。

### 装法：四条路线

| 路线 | 命令 | 适合 |
| --- | --- | --- |
| dnf（Rocky/Alma/CentOS 8+） | `sudo dnf install -y haproxy keepalived` | 推荐 |
| yum（CentOS 7） | `sudo yum install -y haproxy keepalived` | 已 EOL，源要换 vault |
| apt（Ubuntu/Debian） | `sudo apt update && sudo apt install -y haproxy keepalived` | 推荐 |
| 只用反代不装 Keepalived | 只装 `haproxy` 一个包 | 单机场景 |

### 四发行版差异

| 项目 | CentOS 7 | Rocky 9 / CentOS 8+ | Ubuntu / Debian |
| --- | --- | --- | --- |
| 配置路径 | `/etc/haproxy/haproxy.cfg` | 同左 | 同左 |
| 服务名 | `haproxy` | `haproxy` | `haproxy` |
| 默认日志 | rsyslog 到 `/var/log/messages` | 同左 | 需在 `haproxy.cfg` 加 `log /dev/log local0` |
| SELinux/AppArmor | SELinux 会拦后端连接 | 同左 | AppArmor 有 profile |
| 防火墙 | `firewall-cmd --add-port=8080/tcp` | 同左 | `ufw allow 8080/tcp` |

> **EOL 坑**：CentOS 7 自带 HAProxy 1.5，`http-request` 的一部分规则和 `option httpchk` 的默认方法行为与 2.x 不同；Rocky 9 是 2.4、Ubuntu 22.04 是 2.6，本章配置按 2.x 写，1.5 上删掉 `http-request` 相关行即可跑通。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 一台 Linux | 能 `sudo`、能起端口 |
| 两个后端端口 | 用 8081、8082 模拟两台应用 |
| 两台机器（可选） | 只做 VIP 漂移时需要 |

```bash
haproxy -v 2>/dev/null | head -1; systemctl is-active haproxy 2>/dev/null
# 预期：打印版本（或“没装”）；未启动
```

## 一、先弄懂：反代在中间替你接客

### 七层与四层

| 层 | 依据什么转发 | HAProxy 写法 | 适合 |
| --- | --- | --- | --- |
| 四层（TCP） | IP + 端口 | `mode tcp` | 数据库、任意 TCP |
| 七层（HTTP） | Host、路径、Header | `mode http` | 网站、API、按路径分流 |

### 健康检查判的是什么

```text
每 2 秒发一次 GET /healthz
连续 3 次失败 → 标记 DOWN，摘掉
连续 2 次成功 → 标记 UP，放回
所以后端必须真的暴露一个轻量健康接口，不能靠"我猜它还活着"
```

### 负载算法怎么选

| 算法 | 特点 | 适合 |
| --- | --- | --- |
| `roundrobin` | 轮流 | 后端配置一致 |
| `leastconn` | 给连接最少的 | 长连接、耗时差异大 |
| `source` | 按源 IP 哈希 | 需要会话保持（临时方案） |

## 二、动手 A：先造两个后端

### 第 1 步：起两个"应用"

```bash
mkdir -p ~/lb-lab/backend1 ~/lb-lab/backend2
echo "I am backend-1" > ~/lb-lab/backend1/index.html
echo "I am backend-2" > ~/lb-lab/backend2/index.html

(cd ~/lb-lab/backend1 && nohup python3 -m http.server 8081 >/tmp/b1.log 2>&1 &)
(cd ~/lb-lab/backend2 && nohup python3 -m http.server 8082 >/tmp/b2.log 2>&1 &)
sleep 1
curl -s http://127.0.0.1:8081/; curl -s http://127.0.0.1:8082/
# 预期：I am backend-1 / I am backend-2
```

> `python3 -m http.server` 没有 `/healthz`，但任意路径都返回 200/404，健康检查用 `option httpchk GET /` 即可；真实应用要专门写一个只查依赖、不查业务的接口。

### 第 2 步：写 HAProxy 配置

```bash
sudo tee /etc/haproxy/haproxy.cfg >/dev/null <<'CFG'
global
    log /dev/log local0
    maxconn 2000
    daemon

defaults
    mode http
    log global
    option httplog
    timeout connect 3s
    timeout client  30s
    timeout server  30s

frontend fe_web
    bind *:8080
    default_backend be_web

backend be_web
    balance roundrobin
    option httpchk GET /
    http-check expect status 200
    server app1 127.0.0.1:8081 check inter 2s rise 2 fall 3
    server app2 127.0.0.1:8082 check inter 2s rise 2 fall 3

listen stats
    bind *:8404
    stats enable
    stats uri /stats
    stats refresh 5s
CFG
sudo haproxy -c -f /etc/haproxy/haproxy.cfg
# 预期：Configuration file is valid
```

| 行 | 作用 |
| --- | --- |
| `http-check expect status 200` | 只有 200 才算健康 |
| `inter 2s rise 2 fall 3` | 每 2 秒查一次，连成 2 次恢复、连败 3 次摘除 |
| `listen stats` | 自带状态页，排障最省事 |

### 第 3 步：启动并看轮询

```bash
sudo systemctl enable --now haproxy
for i in 1 2 3 4; do curl -s http://127.0.0.1:8080/; done
# 预期：backend-1 / backend-2 交替出现
```

### 第 4 步：打挂一个后端，看自动摘除

```bash
pkill -f "http.server 8081"
sleep 8
for i in 1 2 3; do curl -s http://127.0.0.1:8080/; done
curl -s http://127.0.0.1:8404/stats | grep -o 'app1[^<]*' | head -3
# 预期：三行全是 backend-2；状态页里 app1 显示 DOWN
```

> `sleep 8` 是等健康检查跑完（2s×3 次）。写脚本做故障演练时，这个等待时间必须给足，否则会误判"没生效"。

## 三、动手 B：按路径分流与限流

### 第 1 步：加一个"API 走另一组后端"

```bash
sudo tee -a /etc/haproxy/haproxy.cfg >/dev/null <<'CFG'

frontend fe_api
    bind *:8088
    acl is_old path_beg /old
    use_backend be_old if is_old
    default_backend be_web

backend be_old
    balance leastconn
    server legacy 127.0.0.1:8082 check
CFG
sudo haproxy -c -f /etc/haproxy/haproxy.cfg && sudo systemctl reload haproxy
curl -s http://127.0.0.1:8088/old/ ; curl -s http://127.0.0.1:8088/
# 预期：两条都通，/old 固定走 8082
```

### 第 2 步：限流与超时（防雪崩）

| 指令 | 作用 | 建议值 |
| --- | --- | --- |
| `timeout connect` | 连后端超时 | 2–3s |
| `timeout server` | 等后端响应 | 按 P99 给，别给 300s |
| `maxconn`（backend） | 单后端最大并发 | 按后端能力压测得出 |
| `http-request deny` | 按条件拒绝 | 黑名单/维护模式 |

```bash
sudo tee -a /etc/haproxy/haproxy.cfg >/dev/null <<'CFG'

backend be_lim
    balance leastconn
    maxconn 50
    timeout connect 2s
    timeout server 5s
    server app2 127.0.0.1:8082 check
CFG
sudo haproxy -c -f /etc/haproxy/haproxy.cfg && sudo systemctl reload haproxy
echo "limit-backend-ready"
# 预期：limit-backend-ready
```

## 四、动手 C：Keepalived 给一个浮动 VIP

### 第 1 步：两台机器的差异只有三行

| 项 | 节点 A（主） | 节点 B（备） |
| --- | --- | --- |
| `state` | `MASTER` | `BACKUP` |
| `priority` | `150` | `100` |
| VIP | 都是 `10.10.0.100/24` | 同左 |

```bash
# 两台都执行（把 eth0、VIP 换成你的）
sudo tee /etc/keepalived/keepalived.conf >/dev/null <<'KA'
vrrp_instance VI_1 {
    state MASTER            # 备机改成 BACKUP
    interface eth0
    virtual_router_id 51
    priority 150            # 备机改成 100
    advert_int 1
    authentication { auth_type PASS; auth_pass WaTcher2026 }
    virtual_ipaddress { 10.10.0.100/24 }
}
KA
sudo systemctl enable --now keepalived
ip -br a | grep 10.10.0.100
# 预期：主机上能看到 VIP
```

> 两台机器的 `virtual_router_id` 必须相同，`priority` 必须不同；`auth_pass` 相同且不超过 8 字符，否则 VRRP 认证失败、两台都抢。

### 第 2 步：验证漂移

```bash
# 在主机上
sudo systemctl stop keepalived
# 在备机上
ip -br a | grep 10.10.0.100
# 预期：VIP 出现在备机
sudo systemctl start keepalived   # 主机恢复后再看 VIP 是否回切
```

### 第 3 步：只有一台机器时，手工模拟漂移

```bash
sudo ip addr add 10.10.0.100/24 dev lo
curl -s --interface 10.10.0.100 http://10.10.0.100:8080/ || echo "VIP 上没服务"
sudo ip addr del 10.10.0.100/24 dev lo
# 预期：能连上说明 VIP 可用；删掉后连不上，这就是漂移前后的差异
```

### 第 4 步：加健康检查，HAProxy 挂了也切

```bash
sudo tee -a /etc/keepalived/keepalived.conf >/dev/null <<'KA'

vrrp_script chk_haproxy {
    script "/usr/bin/killall -0 haproxy"
    interval 2
    weight -30
    fall 2
    rise 2
}
KA
# 把上面这段移到 vrrp_instance 内部（track_script { chk_haproxy }）后重启
echo "需要手工调整缩进：vrrp_script 放在实例外，track_script 放在实例内"
# 预期：打印提示，按提示改完 systemctl restart keepalived
```

| 配置位置 | 规则 |
| --- | --- |
| `vrrp_script` | 实例**外**定义 |
| `track_script { chk_haproxy }` | 实例**内**引用 |

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 503 Service Unavailable | 后端全被摘除 | `/stats` 里后端状态 |
| 一直只走一台 | 另一台健康检查失败 | `option httpchk` 的路径与期望码 |
| 客户端 IP 全是 127.0.0.1 | 没透传真实 IP | `option forwardfor` |
| SELinux 下连不上后端 | 布尔值未开 | `getsebool haproxy_connect_any` |
| 两台都抢 VIP | `virtual_router_id`/优先级/认证不一致 | 两台 `keepalived.conf` 逐行对比 |
| VIP 在但不通 | 后端没监听 VIP 或防火墙 | `ss -lntp`、`firewall-cmd --list-all` |
| reload 后配置没生效 | `haproxy -c` 没先跑 | 先 `-c` 再 `reload` |

## 六、五个坑

1. **健康检查用 HEAD 但后端只支持 GET**
   现象：后端明明活着却一直 DOWN。
   怎么避免：`option httpchk GET /healthz` 明确方法。

2. **没开 `option forwardfor`**
   现象：后端日志里全是代理 IP，排障找不到用户。
   怎么避免：七层必加 `option forwardfor`。

3. **Keepalived 认证密码超 8 位**
   现象：两台都在 MASTER，VIP 冲突。
   怎么避免：`auth_pass` ≤8 字符。

4. **把 `vrrp_script` 写进实例里**
   现象：keepalived 起不来，只报 parse error。
   怎么避免：脚本定义在实例外，引用在实例内。

5. **reload 前不校验**
   现象：配置错导致服务停摆。
   怎么避免：`haproxy -c -f /etc/haproxy/haproxy.cfg` 必须先过。

## 七、本章要点与练习

**要点**

- 四层看 IP+端口，七层看 Host/路径；
- 健康检查要有明确的方法、路径、期望状态码和 `inter/rise/fall`；
- 摘除需要等够"间隔×次数"，做演练脚本要留时间；
- Keepalived 三要素：同一 `virtual_router_id`、不同优先级、相同短密码；
- 生产上 HAProxy 与 Keepalived 要互相看着（`track_script`）。

**练习**

1. 起两个后端，用 HAProxy 轮询，验证交替返回。
2. 打挂一个后端，用状态页确认 DOWN，并记录从挂到摘除花了多久。
3. 加一条按路径分流规则，让 `/old` 固定走后端 2。
4. 有条件就用两台机器做一次 VIP 漂移；没条件用 `ip addr add/del` 模拟。
5. 给 Keepalived 加 `track_script`，停掉 HAProxy 观察 VIP 是否切走。
