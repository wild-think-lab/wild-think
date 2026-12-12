---
title: 消息队列是什么：三种投递语义与积压的本质（手把手）
module: 熟练篇
summary: 从"下单成功但库存没扣，用户收到货却发现超卖"讲起，先讲清队列与日志的差别、三种投递语义到底怎么做到、积压是消费跟不上还是预取没调，再动手装 RabbitMQ、建带死信的队列、用 rabbitmqadmin 发消息并验证 ack/重投/死信，最后调 prefetch 解决"一个消费者撑死、其它闲死"。
minutes: 145
---

## 前置条件（先确认，再动手）

> 第一次动手？先看[环境准备总纲](/wild-think/learn/setup/)，把机器、账号和基础工具备齐，再回来做本章实验。
> **发行版不同命令不同**，RabbitMQ 依赖 Erlang，装法差异较大：

| 系统 | 装法 | 版本 | 备注 |
| --- | --- | --- | --- |
| Rocky 9 / Alma 9 | `dnf install -y rabbitmq-server` | 3.9+ | 来自 AppStream，开箱可用 |
| Rocky 8 / Alma 8 | `dnf install -y rabbitmq-server` | 3.8/3.9 | 同上 |
| CentOS 7 | `yum install -y epel-release` → `yum install -y rabbitmq-server` | **3.6（很老）** | 缺部分 CLI 参数，建议 Docker |
| Ubuntu 22.04 | `apt install -y rabbitmq-server` | 3.9 | 自动拉起 erlang |
| Ubuntu 24.04 / Debian 12 | `apt install -y rabbitmq-server` | 3.12+ | 推荐 |
| 任意系统 + Docker | `docker run -d --name rmq -p 5672:5672 -p 15672:15672 rabbitmq:3-management` | 3.13 | **最省事**，自带管理台 |

**没有 Docker 完全能做**：本节所有命令都有原生路径；Docker 只是跳过 Erlang 依赖问题。

### 需要什么

| 项目 | 说明 |
| --- | --- |
| 2GB 内存 | Erlang 虚拟机吃内存，1GB 机器会 OOM |
| 端口 5672 / 15672 | AMQP / 管理台 |
| `curl` | 下载 `rabbitmqadmin` |

```bash
mkdir -p ~/mq-lab && cd ~/mq-lab
free -h | head -2
# 预期：Mem 行显示可用内存（小于 1.5G 建议加 swap 或换机器）
```

## 一、先弄懂：队列 vs 日志

### 两种模型的根本差别

| 维度 | 队列（RabbitMQ） | 日志（Kafka） |
| --- | --- | --- |
| 消费后 | 消息被删 | 保留，按 offset 读 |
| 多消费者 | 竞争消费（一条只给一个） | 广播（各自 offset） |
| 顺序 | 单队列内有序 | 分区内有序 |
| 积压 | 堆积在 broker 内存/磁盘 | 落盘顺序写，天然能存 |
| 适合 | 任务分发、RPC、复杂路由 | 日志流、事件溯源、大数据管道 |

### 三种投递语义

| 语义 | 怎么实现 | 代价 |
| --- | --- | --- |
| 至多一次（at-most-once） | 先 ack 再处理 / 不 ack | 会丢 |
| 至少一次（at-least-once） | 处理完再 ack，失败重投 | 会重复 |
| 恰好一次（exactly-once） | 业务幂等 + 去重表 / 事务消息 | 复杂，性能降 |

**现实结论**：绝大多数系统做"至少一次 + 消费端幂等"，不要迷信"恰好一次"。

### 积压的两个真因

| 原因 | 表现 | 处置 |
| --- | --- | --- |
| 消费能力不足 | ready 持续涨、consumers 有 | 加消费者 / 优化处理逻辑 |
| 预取不合理 | 一个消费者拿满、其它空闲 | 调 `prefetch` |
| 消费卡死 | unacked 不降 | 查消费者是否阻塞/死锁 |

## 二、动手 A：装起来并打开管理台

### 第 1 步：按发行版安装

**Rocky / Alma**

```bash
sudo dnf install -y rabbitmq-server
sudo systemctl enable --now rabbitmq-server
systemctl is-active rabbitmq-server
# 预期：active
```

**Ubuntu / Debian**

```bash
sudo apt update
sudo apt install -y rabbitmq-server
sudo systemctl enable --now rabbitmq-server
systemctl is-active rabbitmq-server
# 预期：active
```

**Docker 路线**

```bash
docker run -d --name rmq -p 5672:5672 -p 15672:15672 rabbitmq:3-management
sleep 10
docker logs --tail 5 rmq
# 预期：日志出现 "Server startup complete"
```

### 第 2 步：开管理插件并建管理员

```bash
sudo rabbitmq-plugins enable rabbitmq_management
sudo systemctl restart rabbitmq-server
sleep 5
curl -s -o /dev/null -w 'mgmt=%{http_code}\n' http://127.0.0.1:15672/
# 预期：mgmt=200

# 默认 guest 只能本机登录；建一个自己的账号
sudo rabbitmqctl add_user lab 'Lab-Pass-2026' 2>/dev/null || sudo rabbitmqctl change_password lab 'Lab-Pass-2026'
sudo rabbitmqctl set_user_tags lab administrator
sudo rabbitmqctl set_permissions -p / lab ".*" ".*" ".*"
sudo rabbitmqctl list_users
# 预期：列出 guest 与 lab（lab 带 administrator 标签）
```

| 报错 | 原因 | 处置 |
| --- | --- | --- |
| `mgmt=000` | 插件没开或服务没起 | `rabbitmq-plugins list` |
| 登录 401 | 用了 guest 但不在本机 | 用新建账号 |
| 启动即退出 | 内存不足 | 加 `vm_memory_high_watermark` 或扩容 |

### 第 3 步：装 CLI 工具（不用写代码也能发消息）

```bash
curl -s -u lab:'Lab-Pass-2026' -o rabbitmqadmin http://127.0.0.1:15672/cli/rabbitmqadmin
chmod +x rabbitmqadmin
./rabbitmqadmin -u lab -p 'Lab-Pass-2026' list queues
# 预期：打印表头（暂无队列时表体为空）
```

## 三、动手 B：建带死信的队列，验证 ack 与重投

### 第 1 步：先建死信交换机与队列

```bash
ALIAS="-u lab -p Lab-Pass-2026"

./rabbitmqadmin $ALIAS declare exchange name=dlx type=direct
./rabbitmqadmin $ALIAS declare queue name=order.dlq durable=true
./rabbitmqadmin $ALIAS declare binding source=dlx destination=order.dlq routing_key=order.dead

./rabbitmqadmin $ALIAS declare queue name=order.q durable=true arguments='{"x-dead-letter-exchange":"dlx","x-dead-letter-routing-key":"order.dead","x-message-ttl":5000}'
./rabbitmqadmin $ALIAS list queues name messages arguments
# 预期：order.q 与 order.dlq 各一行，order.q 带死信参数
```

| 参数 | 作用 |
| --- | --- |
| `x-dead-letter-exchange` | 死信投到哪个交换机 |
| `x-dead-letter-routing-key` | 死信路由键 |
| `x-message-ttl` | 消息存活毫秒数，过期即成死信 |
| `x-max-length` | 队列最大长度，超出挤掉最早的消息 |

### 第 2 步：发一条会过期的消息

```bash
./rabbitmqadmin $ALIAS publish exchange=amq.default routing_key=order.q payload='{"orderId":"A1001","user":"水冰月"}'
./rabbitmqadmin $ALIAS list queues name messages
# 预期：order.q 的 messages 为 1（还没有消费者）

sleep 6
./rabbitmqadmin $ALIAS list queues name messages
# 预期：order.q 归 0，order.dlq 变 1 —— 过期消息被投进死信队列
```

### 第 3 步：取出来看看内容（手动 ack 语义）

```bash
./rabbitmqadmin $ALIAS get queue=order.dlq count=1 ackmode=ack_requeue_false
# 预期：打印 payload 与 properties（含 x-death），消息被消费掉
```

`ack_requeue_false` 等价于"处理成功后 ack"；`ack_requeue_true` 等价于"处理失败重投（不 ack）"。

```bash
./rabbitmqadmin $ALIAS publish exchange=amq.default routing_key=order.q payload='{"orderId":"A1002"}'
sleep 6
./rabbitmqadmin $ALIAS get queue=order.dlq count=1 ackmode=ack_requeue_true
./rabbitmqadmin $ALIAS list queues name messages
# 预期：消息被读了一次又放回队列，messages 仍是 1（模拟"处理失败重投"）
```

### 第 4 步：故意制造"重复消费"

| 场景 | 会发生什么 |
| --- | --- |
| 消费者处理成功但 ack 前崩溃 | 消息重投 → **重复处理** |
| 网络抖动导致 ack 丢失 | 同上 |
| 修法 | 消费端幂等：唯一键 + 去重表 / 状态机校验 |

```bash
./rabbitmqadmin $ALIAS publish exchange=amq.default routing_key=order.q payload='{"orderId":"A1003"}'
sleep 6
./rabbitmqadmin $ALIAS get queue=order.dlq count=1 ackmode=ack_requeue_false > /dev/null
./rabbitmqadmin $ALIAS get queue=order.dlq count=1 ackmode=ack_requeue_false
# 预期：第二条返回 "No items"（说明真正消费掉了，不会再被投递）
```

## 四、动手 C：预取与积压排查

### 第 1 步：造 200 条积压

```bash
./rabbitmqadmin $ALIAS declare queue name=bulk.q durable=true
i=1
while [ $i -le 200 ]; do
  ./rabbitmqadmin $ALIAS publish exchange=amq.default routing_key=bulk.q payload="{\"n\":$i}" > /dev/null
  i=$((i+1))
done
./rabbitmqadmin $ALIAS list queues name messages consumers
# 预期：bulk.q 的 messages ≈ 200，consumers = 0
```

### 第 2 步：看 prefetch 的效果（用管理台观察）

在浏览器打开 `http://服务器IP:15672` → Queues → `bulk.q` → 看 `Ready / Unacked / Consumers`。

| 指标 | 含义 |
| --- | --- |
| Ready | 等着被投递的 |
| Unacked | 已投给消费者但没 ack 的 |
| Consumers | 在线消费者数 |

**预取规则**：`prefetch` 是"每个消费者最多持有多少条未 ack"。设太大 → 一个消费者拿满、其它闲；设太小 → 往返次数多、吞吐低。

```bash
./rabbitmqadmin $ALIAS list channels name prefetch_count 2>/dev/null || \
echo "老版本无此字段，可在客户端 basic.qos 设置"
# 预期：打印 prefetch_count（新版支持）
```

### 第 3 步：用 Python 观察 prefetch（可选，需 pip）

```bash
python3 -m pip install pika --quiet 2>/dev/null || echo "无 pip 可跳过本节，用管理台观察同样有效"
```

```bash
cat > consume.py <<'EOF'
import sys, time, pika

prefetch = int(sys.argv[1]) if len(sys.argv) > 1 else 1
creds = pika.PlainCredentials('lab', 'Lab-Pass-2026')
conn = pika.BlockingConnection(pika.ConnectionParameters('127.0.0.1', 5672, '/', creds))
ch = conn.channel()
ch.queue_declare(queue='bulk.q', durable=True)
ch.basic_qos(prefetch_count=prefetch)

count = 0
def cb(chn, method, props, body):
    global count
    count += 1
    time.sleep(0.05)              # 模拟 50ms 处理
    chn.basic_ack(delivery_tag=method.delivery_tag)
    if count % 20 == 0:
        print('已处理', count, flush=True)

ch.basic_consume(queue='bulk.q', on_message_callback=cb)
print('prefetch =', prefetch, '开始消费', flush=True)
try:
    ch.start_consuming()
except KeyboardInterrupt:
    ch.stop_consuming()
    conn.close()
EOF
python3 consume.py 1 &
sleep 3
./rabbitmqadmin $ALIAS list queues name messages_ready messages_unacknowledged
# 预期：prefetch=1 时 unacked 最多 1；积压下降速度受 50ms 处理时间限制
kill %1 2>/dev/null || true
```

```bash
python3 consume.py 50 &
sleep 3
./rabbitmqadmin $ALIAS list queues name messages_ready messages_unacknowledged
# 预期：prefetch=50 时 unacked 明显变大，吞吐更高
kill %1 2>/dev/null || true
```

| 现象 | 结论 |
| --- | --- |
| unacked 一直等于 prefetch | 消费者在慢慢处理，正常 |
| ready 不降、unacked 不涨 | 消费者没连上 / 卡住 |
| 多消费者但只有一台上量 | prefetch 太大 |

### 第 4 步：积压应急四步

| 步骤 | 动作 |
| --- | --- |
| 1 | 看 `Ready/Unacked` 判断是"没人消费"还是"消费太慢" |
| 2 | 消费太慢：加消费者、提高 prefetch、优化单条处理耗时 |
| 3 | 消息不重要：设置 `x-max-length` 或 TTL 让它自动淘汰 |
| 4 | 消息很重要：先把队列消息转存到对象存储/数据库，再慢慢补 |

```bash
./rabbitmqadmin $ALIAS delete queue name=bulk.q
./rabbitmqadmin $ALIAS delete queue name=order.q
./rabbitmqadmin $ALIAS delete queue name=order.dlq
./rabbitmqadmin $ALIAS delete exchange name=dlx
# 预期：实验清理完成
```

## 五、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| 消息进了队列没人处理 | 没消费者 / 路由键不匹配 | `list_bindings` |
| 消费者收到但业务没执行 | 忘了 ack 或异常被吞 | Unacked 持续涨 |
| 同一条消息被处理两次 | ack 前崩溃/超时 | 加幂等 |
| 死信队列没消息 | 没配 `x-dead-letter-exchange` | 队列参数 |
| 积压越清越多 | 生产速率 > 消费速率 | 加消费者或限流 |
| 管理台打不开 | 插件没开/端口没放行 | `rabbitmq-plugins list` |

## 六、五个坑

1. **不设 `durable` 与持久化**
   现象：broker 重启队列消失。
   怎么避免：队列 durable + 消息 `delivery_mode=2`。

2. **autoAck=true 图省事**
   现象：消费者崩了消息就丢。
   怎么避免：手动 ack + 幂等。

3. **无限制重试**
   现象：一条毒消息把队列打爆。
   怎么避免：重试次数上限 + 死信队列。

4. **prefetch 默认不限**
   现象：一个消费者吃满，其它闲着。
   怎么避免：按处理耗时设 10–50。

5. **把 MQ 当数据库查历史**
   现象：消费完就没了，查不到。
   怎么避免：需要回放用 Kafka，或落库。

## 七、本章要点与练习

**要点**

- 队列是"消费即删"，日志是"按 offset 读"；
- 现实只做"至少一次 + 幂等"，别迷信恰好一次；
- 死信靠 TTL/长度/拒绝三种触发；
- 积压先分清"没人消费"还是"消费太慢"；
- prefetch 是吞吐与公平性的旋钮。

**练习**

1. 建一个 `x-max-length=10` 的队列，发 15 条，验证最早 5 条进了死信。
2. 把 `x-message-ttl` 改成 1000，重做"过期进死信"，记录时间差。
3. 用 `consume.py 1` 与 `consume.py 200` 各跑 10 秒，比较处理条数。
4. 在管理台手动 purge 一个队列，说明什么场景下这是正确操作。
5. 写一段伪代码：消费端如何用"订单号 + 状态机"实现幂等。
