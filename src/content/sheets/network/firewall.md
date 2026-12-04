---
title: iptables 与 firewalld 速查
summary: 四表五链、规则查看模板、来源限速、端口转发、防火墙持久化排错，附规则不生效与容器改链五个坑。
group: 网络
order: 3
tags: [iptables, 防火墙, 网络]
---

### 基础概念与查看

表决定做什么，链决定在什么时机处理：`filter` 表负责允许拒绝（默认最常用），`nat` 表做地址转换，`mangle` 改包内容，`raw` 跳过连接跟踪。链依次为 `PREROUTING`（进来未路由）、`INPUT`（发往本机）、`FORWARD`（转发）、`OUTPUT`（本机发出）、`POSTROUTING`（发出前）。日常最常用的只有 `filter` 的 `INPUT`/`FORWARD` 和 `nat` 的 `POSTROUTING`。

```bash
iptables -L -n -v --line-numbers       # filter 表，带包计数与编号
iptables -t nat -L -n -v               # nat 表
iptables-save                          # 完整规则，可备份导出
iptables -S                            # 命令形式，可直接复现
```

`-n` 不做域名反解，输出更快；`-v` 显示每条规则命中的包数字节数；`--line-numbers` 给规则编号，删除时按编号定位。读规则从上到下匹配，命中即停止，所以顺序很关键。

### 常用组合

```bash
# ① 默认拒绝入向：先放回环与已建立连接，再放 SSH，最后才改默认策略
iptables -A INPUT -i lo -j ACCEPT
iptables -A INPUT -m state --state ESTABLISHED,RELATED -j ACCEPT
iptables -A INPUT -p tcp --dport 22 -j ACCEPT
iptables -A INPUT -p tcp --dport 80,443 -j ACCEPT
iptables -P INPUT DROP
iptables -P FORWARD DROP

# ② 按来源网段限制管理端口
iptables -A INPUT -p tcp --dport 22 -s 203.0.113.0/24 -j ACCEPT

# ③ 限速防爆破：每分钟最多 5 次新连接
iptables -A INPUT -p tcp --dport 22 -m conntrack --ctstate NEW \
  -m recent --set --name SSH
iptables -A INPUT -p tcp --dport 22 -m conntrack --ctstate NEW \
  -m recent --update --seconds 60 --hitcount 5 --name SSH -j DROP

# ④ 端口转发 DNAT，先开转发再配目标转换
sysctl -w net.ipv4.ip_forward=1
iptables -t nat -A PREROUTING -p tcp --dport 8080 -j DNAT --to-destination 10.0.0.10:80
iptables -t nat -A POSTROUTING -j MASQUERADE

# ⑤ 排错：看规则命中计数、抓包确认包到没到
iptables -L INPUT -n -v --line-numbers
tcpdump -i eth0 -nn 'tcp port 8080'
iptables -I INPUT -p tcp --dport 8080 -j LOG --log-prefix 'DBG8080: '
journalctl -k | grep DBG8080
```

改默认策略前务必先把 SSH 放通，否则容易把自己挡在外面；加规则先在运行时验证连通，确认无误再持久化。删除规则先 `--line-numbers` 看编号，再 `iptables -D INPUT 3`。

### 输出怎么读

`-v` 输出的 `pkts`/`bytes` 列是命中计数：规则加了但计数一直为 0，说明包根本没走到这条，可能被前面的 ACCEPT 命中，或包没到本机。规则按顺序匹配，前面宽松规则先命中，后面的拒绝或放行都不会再生效。

- `state ESTABLISHED,RELATED` 放通已建立连接的回程包，缺了这条会导致响应包被 DROP，表现为能连出去但连不回来。
- nat 表的 `PREROUTING` 改目标地址，`POSTROUTING` 改源地址；DNAT 在进路由前做，MASQUERADE 在出网前做。
- 服务监听在 `127.0.0.1` 时，防火墙规则管不到外部访问；先用 `ss -tlnp` 确认监听地址是 `0.0.0.0` 还是回环。
- Docker 会在 filter 表插入自己的链，位置在 `INPUT` 之后；`docker run -p` 自动改 iptables，可能绕过你写的 INPUT 规则。

变更前先 `iptables-save` 导出一份当前规则作为回滚基线，改错链顺序或策略时能整体恢复。管理口只对白名单网段开放，数据库、缓存等内部服务端口不对公网暴露；新上线机器先放通 SSH 和已建立连接，再逐步收紧其他入向规则。多网卡主机注意规则绑定 `-i` 接口，避免一条规则同时影响内网和公网接口。nftables 环境用 `nft list ruleset` 查看，语法与 iptables 不同，不要混用命令。

### firewalld 与持久化

```bash
firewall-cmd --state
firewall-cmd --list-all
firewall-cmd --get-active-zones
firewall-cmd --add-service=http --add-service=https
firewall-cmd --add-port=8080/tcp
firewall-cmd --permanent --add-port=8080/tcp
firewall-cmd --reload
```

`--permanent` 只是写入永久配置，必须 `--reload` 才生效；不加 `--permanent` 立即生效但重启丢失。改永久配置后 reload，运行时配置和永久配置才一致。

```bash
firewall-cmd --permanent --add-rich-rule='rule family=ipv4 source address=203.0.113.0/24 port port=22 protocol=tcp accept'
firewall-cmd --permanent --add-forward-port=port=8080:proto=tcp:toport=80:toaddr=10.0.0.10
firewall-cmd --runtime-to-permanent
```

iptables 持久化在 Debian/Ubuntu 装 `iptables-persistent`，用 `netfilter-persistent save` 或 `iptables-save > /etc/iptables/rules.v4` 导出；firewalld 本身把运行时规则转永久用 `--runtime-to-permanent`。

### 不生效判据表

| 现象 | 先看什么 | 常见结论 |
| --- | --- | --- |
| 规则加了仍不通 | `iptables -L -n -v` 看 pkts | 被前面 ACCEPT 命中，或包没走到 |
| 重启后规则消失 | 是否加了 `--permanent` | 只写了运行时配置，未持久化 |
| 本机通外部不通 | `ss -tlnp` 监听地址 | 服务绑在回环，防火墙管不到 |
| 外部已放行仍拒绝 | 云控制台安全组 | 安全组在主机防火墙之前拦截 |
| 容器端口仍可访问 | `iptables -t nat -L DOCKER` | Docker 链自动转发，绕过 INPUT |

### 五个坑

1. **规则顺序错被提前命中**：链内从上到下匹配，先写宽松 ACCEPT 会让后面的拒绝规则失效；排错先看 pkts 计数，再调整顺序。
2. **运行时规则没持久化**：firewalld 不加 `--permanent`、iptables 没 save，重启后全部丢失；变更后先持久化再 reload 或导出规则。
3. **云安全组在前面拦了**：主机 iptables 放行，云厂商安全组仍会拦截；分层排查时先看安全组，再看主机防火墙。
4. **Docker 自动改 iptables**：`-p` 发布端口会自动插 nat/filter 链，绕开 INPUT 规则；要自管转发需在 `daemon.json` 关 iptables，并自己维护转发规则。
5. **改默认策略时没留 SSH**：先 `iptables -P INPUT DROP` 再放 SSH，会瞬间断连；务必先放通回环、已建立连接和 SSH，最后再改默认 DROP。
