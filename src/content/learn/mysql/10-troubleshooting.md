---
title: 第 10 章 · 常见故障排查：从“连不上”到“越来越慢”
module: 进阶篇
summary: 分清连不上与变慢两类故障的判断路径，按错误码、State、锁等待、磁盘与连接逐项定位。
minutes: 50
---

## 一、先弄懂它是什么

想象医生问诊：连不上是急症，先查门有没有开、人认不认得；越来越慢是慢病，先看是哪个器官在拖。数据库排障也是先分大类——连接层问题是服务没起、网络不通还是认证失败；性能层问题是锁等待、慢 SQL、磁盘满、连接耗尽还是临时表落盘。大类分清之后，每一层都有能直接敲的检查命令。

一句话定义：故障排查是按错误现象分层定位，先用错误码和 State 判断卡在哪一层，再顺着那一层往下查。本章给每类现象一条可走的判断路径，具体业务 SQL 的优化见第 4 章与第 6 章，事务与锁的细节见第 5 章。

这张表是本节的字典，卡住时回来查一行就行。

| 词 | 一句话解释 |
| --- | --- |
| bind-address | 实例监听的网卡地址，只绑 127.0.0.1 时外部来源连不进来 |
| socket 路径 | 本机连接走的套接字文件位置，连接参数里路径写错会找不到实例 |
| 认证插件 | 账号校验使用的插件（如 mysql_native_password、caching_sha2_password），客户端不兼容会认证失败 |
| PROCESSLIST | 当前实例会话列表，能看到谁在跑、State 是什么、挂了多久 |
| 锁等待 | 会话等别人释放行锁或表锁，State 里出现 Waiting for lock 一类字样 |
| 死锁 | 两个会话循环等待对方持有的锁，InnoDB 主动回滚其中一个事务 |
| 临时表落盘 | 排序分组用的临时表超出内存上限写到磁盘，IO 随之上升 |
| 错误码 | 客户端返回的数字编号，先按码定位是哪一层的问题 |
| 只读模式 | read_only/super_read_only 开启后普通账号不能写，多为维护或故障状态 |

正文再补一句：**Access denied（1045）** 是链路通了但账号密码或主机授权不对；**Can't connect（2003/2013）** 是链路没通到认证这一步，两者排查方向完全不同，不能混在一起查。

## 二、动手：先分报错层级，再逐层定位

**Step 1｜用报错码分清是哪一类问题**

先连一次实例，把返回的错误码记下来，2003、1045、1129 指向完全不同的层。

```bash
mysql -h 127.0.0.1 -u app -p
# 预期：ERROR 2003 是服务没起或端口不通；ERROR 1045 是认证失败；ERROR 1129 是被连接错误次数封禁
```

看到 2003 一类先查服务与网络，不要去翻账号表；看到 1045 一类再进账号与插件配置。报错层级判断错了，后面的命令全都敲不到点上。

**Step 2｜连不上：从端口、监听、网络到授权逐层查**

先看本机端口有没有在监听，再核对监听地址与配置。

```bash
ss -lntp | grep 3306
# 预期：看到 mysqld 监听在 3306 端口及具体网卡地址；没有输出说明服务没起或没绑对外地址
```

```sql
SHOW VARIABLES LIKE 'bind_address';
SHOW VARIABLES LIKE 'port';
-- 预期：bind_address 若为 127.0.0.1，外部来源无法连入
```

判断顺序：服务是否起来 → 端口监听与 bind-address → 防火墙与网络 → socket 路径 → 账号主机授权与认证插件。root 本地能连、远程不能，多半是账号只建了 `root@localhost`，没有对应网段的账号记录。

**Step 3｜越来越慢：先看会话与 State**

慢的时候先拉一份完整会话列表，按 State 把正在跑和在等待的分开。

```sql
SHOW FULL PROCESSLIST;
-- 预期：返回各会话的 Id、User、Host、db、Command、Time、State、Info
```

State 显示 Waiting for lock 一类是在等锁；Sending data、Sorting result 是正在跑；长时间 Sleep 且事务未提交，回到第 5 章查长事务。再按语句模板取耗时排行：

```sql
SELECT * FROM performance_schema.events_statements_summary_by_digest
ORDER BY SUM_TIMER_WAIT DESC LIMIT 10;
-- 预期：按总耗时列出语句模板，定位最耗时的 SQL
```

**Step 4｜查锁等待与最近一次死锁**

State 指向锁等待时，先看等待链，再从 InnoDB 状态里读死锁记录。

```sql
SELECT * FROM performance_schema.data_lock_waits;
-- 预期：返回互相等待的会话与持锁对象

SHOW ENGINE INNODB STATUS\G
-- 预期：LATEST DETECTED DEADLOCK 段落记录最近一次死锁双方持锁与等待
```

死锁处理方向是固定访问顺序、缩短事务，不要在事务里夹远程调用；把隔离级别降到读未提交只是掩盖现象，没有消除循环等待。

**Step 5｜查磁盘、连接耗尽与临时表落盘**

剩下三类慢都和资源有关，先看数据目录所在磁盘与连接计数。

```sql
SHOW VARIABLES LIKE 'datadir';
-- 预期：返回数据目录路径，去对应挂载点看磁盘剩余空间

SHOW STATUS LIKE 'Threads_connected';
SHOW STATUS LIKE 'Aborted_connects';
-- 预期：连接数接近 max_connections、Aborted_connects 持续上涨需进一步排查
```

临时表落盘对比 `Created_tmp_disk_tables` 与 `Created_tmp_tables` 的比值；分组排序返回大结果集、取出多余列时容易触发，精简查询后再看落盘计数是否下降。

## 三、判据表

| 现象 | 最可能原因 | 先看什么 |
| --- | --- | --- |
| ERROR 2003 Can't connect to MySQL server | 服务没起、端口不通，或 bind-address 只绑本地 | `ss -lntp \| grep 3306` 看监听，再查防火墙与网络 |
| ERROR 1045 Access denied | 密码错、账号主机授权不匹配，或认证插件不兼容 | `SELECT user,host,plugin FROM mysql.user;` 核对账号与插件 |
| ERROR 1129 Host is blocked | 连接失败次数超过 max_connect_errors 被封 | 查看 `max_connect_errors`，修复后 `FLUSH HOSTS` 解封 |
| State 显示 Waiting for row lock/metadata lock | 别的会话持锁未释放，多为长事务 | `data_lock_waits` 看等待链，定位长事务并缩短它 |
| 磁盘报错 1030/1114 或写入极慢 | 数据目录所在磁盘满，临时表落盘无处可写 | 查 datadir 挂载点剩余空间，清理 binlog 与临时文件 |
| 连接数打满，新会话报 1040 | 连接泄漏，或连接池没限并发 | 看 Threads_connected 与 Sleep 连接，应用侧收紧连接池 |
| 排序分组后 IO 飙高 | 临时表超内存上限落盘 | 对比 Created_tmp_disk_tables 与 Created_tmp_tables，精简结果列与分组 |

## 四、五个坑

1. **把 Access denied 当网络问题查**：1045 说明链路已经到认证层，再去 ping 端口没有用。先核对密码、host 授权范围与认证插件；客户端版本太旧时，换兼容插件或升级客户端，而不是反复重启服务。
2. **看到慢就加索引，不先看 State**：会话可能在等锁、等磁盘，索引治不好锁等待与 IO。先 PROCESSLIST 分状态，等锁的问题靠缩短事务、对齐加锁顺序解决，找行速度的问题才轮到索引。
3. **跳过一条复制错误或死锁报错**：数据冲突被跳过会造成主从永久不一致；死锁要回到两个事务的加锁顺序。报错先读 Last_Error 与死锁段落，确认影响范围再处理，不能图省事直接跳过。
4. **磁盘满了只清 binlog 不查成因**：备份、慢日志、临时表都可能撑爆磁盘；清完要查是什么在持续增长，否则几天后再次满盘。定期看各目录增长趋势与日志、binlog 的保留策略。
5. **连接耗尽时盲目调大 max_connections**：根因常是应用泄漏连接、没有复用；把上限调高只是把内存压力放大。先修连接池与代码释放路径，再按实测并发设兜底上限。

## 五、检查清单

```text
[ ] 能区分 2003/2013（链路不通）与 1045（认证失败）两类报错
[ ] 连不上会按服务、监听地址、防火墙、socket、授权插件的顺序排查
[ ] 会读 SHOW FULL PROCESSLIST 的 State，分清在跑、在等锁、长 Sleep
[ ] 能从 digest 排行找到最耗时的语句模板
[ ] 会查 data_lock_waits 与死锁段落，说出死锁的处理方向
[ ] 知道查磁盘空间、连接计数、临时表落盘计数的对应命令
[ ] 能把常见错误码 1040/1045/1062/1205/1213/1290/2003 对应到故障层
[ ] 有自己的练习实例，敢人为停服务、改错密码对照报错与排查路径
```
