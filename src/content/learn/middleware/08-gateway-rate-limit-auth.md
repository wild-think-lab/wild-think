---
title: 网关的限流与鉴权：四种算法与三种凭证
module: 进阶篇
summary: 令牌桶和漏桶到底差在哪、分布式限流怎么不失控、JWT 与 mTLS 各自能证明什么，讲清再配。
minutes: 50
---

## 一、先弄懂它是什么

**网关做两件事：决定"这个请求能不能进来"（鉴权），以及"进来多少"（限流）。**

```
请求 → 身份识别（谁） → 权限判定（能做什么） → 速率控制（允许多快） → 转发
```

### 四种限流算法的真实差别

| 算法 | 机制 | 允许突发 | 典型实现 |
| --- | --- | --- | --- |
| 固定窗口 | 每 N 秒重置计数 | 边界处可双倍突刺 | 简单计数（不推荐） |
| 滑动窗口 | 按时间窗滚动统计 | 较平滑 | Redis ZSET |
| 漏桶 | 恒定速率流出，多余排队/丢弃 | 不允许 | 队列 + 定时消费 |
| 令牌桶 | 按速率发令牌，桶容量决定突发上限 | 允许（受容量限制） | Redis + Lua |

**判据**：需要"允许瞬时突发但长期不超速" → 令牌桶；需要"严格匀速"（如下游很脆弱）→ 漏桶。

**固定窗口的经典漏洞**：限流 100 次/分钟，在第 59 秒和第 60 秒各打 100 次 → 两秒内 200 次。

### 分布式限流的三个坑

```
① 每个实例各自计数 → 集群总速率 = 实例数 × 单实例阈值
② 先读后写不是原子操作 → 并发下计数丢失（必须用 Lua 或 Redis 原子命令）
③ 限流键选错 → 按 IP 限流会被 NAT 后的整栋楼误伤
```

```lua
-- 令牌桶（Redis + Lua，原子执行）
local key, rate, burst, now = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local t = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(t[1]) or burst
local ts = tonumber(t[2]) or now
tokens = math.min(burst, tokens + (now - ts) * rate)
if tokens < 1 then return 0 end
redis.call('HMSET', key, 'tokens', tokens - 1, 'ts', now)
redis.call('EXPIRE', key, math.ceil(burst / rate) + 1)
return 1
```

### 三种凭证各自证明什么

| 方式 | 证明 | 不适合 |
| --- | --- | --- |
| API Key | "你是哪个调用方" | 无法表达用户身份，泄露即长期有效 |
| JWT | "谁签发、谁、什么权限、何时过期" | 无法即时吊销（除非加黑名单） |
| mTLS | "客户端持有对应私钥" | 运维成本高，移动端难落地 |

**关键认知**：JWT 是**自包含**的，网关验签即可，不用查库——代价是**吊销困难**。所以短过期（5~15 分钟）+ refresh token 是标准做法。

### 网关还应该做的三件事

```
① 统一超时与重试策略（避免下游被重试打爆）
② 请求体大小限制与超时（防慢速与大包）
③ 访问日志带 traceId（否则链路追踪断在入口）
```

## 二、动手：本地验证限流与 JWT 校验

```nginx
# nginx 限流：按 IP，10r/s，允许 20 个突发
limit_req_zone $binary_remote_addr zone=api:10m rate=10r/s;

location /api/ {
  limit_req zone=api burst=20 nodelay;
  limit_req_status 429;
  proxy_pass http://backend;
  proxy_read_timeout 10s;
  client_max_body_size 2m;
}
```

```bash
# 打 40 个并发请求，观察 429 比例
seq 1 40 | xargs -P 20 -I{} curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1/api/ping | sort | uniq -c
```

```bash
# JWT 结构检查（不验签，只看载荷与过期）
python3 - <<'PY'
import base64, json
tok = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsImV4cCI6MTcwMDAwMDAwMH0.sig"
h, p, s = tok.split('.')
pad = lambda x: x + '=' * (-len(x) % 4)
print(json.loads(base64.urlsafe_b64decode(pad(h))))
print(json.loads(base64.urlsafe_b64decode(pad(p))))
PY
```

**观察点**：`nodelay` 让突发额度立即消耗（超过即 429），去掉它则请求被排队平滑——**这就是"令牌桶 vs 漏桶"在 Nginx 里的具体体现**。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 集群总 QPS 超阈值 | 各实例独立计数 | 限流是否集中（Redis/网关） |
| 限流计数不准 | 读-写非原子 | 是否用 Lua/原子命令 |
| 正常用户被限 | 按 IP 限流 + NAT | 改为按用户/租户 |
| 令牌被伪造通过 | 只解码未验签 | 是否校验签名与 alg |
| 注销后仍能访问 | JWT 无状态、未吊销 | 短过期 + 黑名单 |
| 下游被打爆 | 网关重试放大 | 重试次数与退避策略 |

## 四、五个坑

1. **固定窗口当滑动窗口用**：边界突刺直接双倍。
2. **限流只在网关做，内部服务不做**：绕过网关的调用无人管。
3. **JWT 放 localStorage 且长期有效**：XSS 一次就等于永久泄露。
4. **验签不校验 `alg`**：`alg: none` 绕过是经典问题。
5. **重试不带退避**：下游抖动时被自己打挂。

## 五、检查清单

```
[ ] 限流集中化（Redis 原子脚本或专用网关）
[ ] 限流键按业务维度（用户/租户/接口），不只看 IP
[ ] 令牌桶容量与速率按压测结果定，不拍脑袋
[ ] JWT 短过期 + 刷新机制 + 必要黑名单
[ ] 验签强制指定算法，拒绝 none
[ ] 网关统一超时、限体积、重试带退避与上限
[ ] 日志带 traceId，链路可追
```
