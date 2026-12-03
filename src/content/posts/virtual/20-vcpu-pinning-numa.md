---
title: vCPU 绑核与 NUMA：延迟敏感虚机怎么调
description: NUMA 拓扑怎么看，vCPU 怎么绑物理核，跨节点内存代价，numatune 三种策略与何时不该绑核。
date: 2025-01-20
tags: [虚拟化,性能,内核]
---

### 起因：延迟敏感虚机每隔几秒抖一次毛刺，CPU 占用却不高

一台跑实时计算的虚机，平均延迟正常，但每隔几秒出现一次毛刺，CPU 占用并不高。进宿主查 NUMA 拓扑发现，虚机的 vCPU 散落在两个 NUMA 节点上，内存被分配到远端节点，部分访问要跨节点走互联总线，延迟比本地内存高出一截。资源比例和超分原则在另一篇虚拟机资源文章里讲过，本篇聚焦绑核与 NUMA 对齐：怎么看拓扑、怎么把 vCPU 钉到指定 pCPU、内存怎么跟着节点走，以及什么情况下绑核反而有害。

### NUMA 节点与 numactl -H

多路服务器和大内存单路 CPU 都会把内存和核心划成多个 NUMA 节点，节点内访问本地内存快，跨节点访问要走 QPI/UCIe 之类的互联。先在宿主上看拓扑：

```bash
numactl -H
```

输出列出每个节点的 CPU 编号、内存容量和距离。再看运行时的节点命中情况：

```bash
numastat -m
```

`numa_hit` 高说明内存大多在本地节点，`numa_miss`、`numa_foreign` 高说明存在跨节点访问。调优之前先确认宿主本身的 NUMA 分布，虚机的 NUMA 配置要顺着宿主拓扑来，而不是反过来。

即使是单路 CPU，新一代处理器按缓存核 complex 或 CCD 划分出多个节点也很常见，节点距离表会标出相对开销；不要假设一颗 CPU 就是一个 NUMA 节点。看拓扑时把节点编号、所属核心、内存容量三者对齐记录下来，后面绑核和 numatune 都要引用同一套编号。

### vCPU 与 pCPU 的映射：vcpupin 与兄弟核取舍

libvirt 里用 `vcpupin` 把虚机 vCPU 钉到宿主物理核：

```bash
virsh vcpupin <domain> 0 2,3
virsh vcpupin <domain> 1 4,5
```

对应 XML 写在 `cputune` 段：

```xml
<cputune>
  <vcpupin vcpu='0' cpuset='2'/>
  <vcpupin vcpu='1' cpuset='3'/>
</cputune>
```

不带参数执行 `virsh vcpupin <domain>` 可以查看当前每个 vCPU 的绑定情况和在线状态。cpuset 写的是宿主物理核编号，多个核用逗号或区间表示；绑定后 vCPU 只会在列出的核心上调度，不会漂移到别处。

PVE 侧在虚拟机配置里用 affinity 选项指定允许使用的宿主 CPU 编号，具体字段名以 PVE 官方文档为准。绑核时要考虑超线程：同一物理核的两个兄弟线程共享执行单元，延迟敏感任务把两个 vCPU 钉到兄弟核上会互相抢资源；通常把 vCPU 分散到不同物理核，只在吞吐优先、单核余量足时才利用兄弟核。判断兄弟核归属可以看宿主 `/sys/devices/system/cpu/cpuN/topology/thread_siblings_list`，同一个列表里的编号就是同一物理核的两个线程。

### 跨 NUMA 访问的延迟代价与 numatune 策略

虚机内存如果落在远端 NUMA 节点，每次访问都付跨节点延迟，毛刺就来自这里。libvirt 用 `numatune` 指定内存分配策略：

```xml
<numatune>
  <memory mode='strict' nodeset='0'/>
</numatune>
```

三种模式：

- `strict`：必须从指定节点分配，节点内存不足时分配失败，适合延迟极敏感、内存量可控的场景。
- `preferred`：优先指定节点，不够时退回其他节点，容错更好。
- `interleave`：跨节点交错分配，吞吐均匀但单次访问可能落到远端，不适合延迟敏感负载。

策略选择要结合内存余量：strict 最稳但有 OOM 风险，preferred 折中，interleave 一般只用于吞吐型任务。

### 什么时候不该绑核

绑核不是越多越好。超分场景下，虚机 vCPU 总数超过宿主物理核，强行钉死会让空闲核无法被其他虚机借用，调度灵活性下降，整体吞吐反而变差。下面这些情况不建议绑核：

- 多台虚机重度超分，CPU 长期处于高水位。
- 负载波动大，需要宿主调度器在核之间动态迁移。
- 测试环境，追求配置简单而非极致延迟。

绑核和 NUMA 对齐只服务于延迟敏感、资源预留充足的负载；通用业务让宿主 CFS 自由调度通常更划算。

### 验证：vcpuinfo 与 numastat

配置完要核对映射是否生效：

```bash
virsh vcpuinfo <domain>
```

输出每个 vCPU 当前运行的 pCPU 和绑定情况。再在宿主侧用 `numastat -p <pid>` 按进程观察节点命中，确认内存确实落在目标节点；虚机内部如果暴露了 NUMA 拓扑，也可以在客户机里跑 `numactl -H` 和 `numastat` 对照。如果绑了核但 vCPU 仍在多个 pCPU 间漂移，检查 XML 里 cpuset 是否写对、是否被上层调度策略覆盖。

验证时还要做一次压力对照：空载看映射是否符合预期，压测时再看毛刺是否随跨节点访问一起消失。只在空载下确认绑定位置，压测期节点漂移和远端内存访问可能仍然存在。

### 调优对照

| 负载类型 | 绑核方式 | NUMA 策略 |
| --- | --- | --- |
| 延迟敏感、内存预留足 | vCPU 钉独立物理核，避开兄弟核 | strict 对齐单节点 |
| 一般业务、负载波动 | 不绑核，交给调度器 | preferred 或默认 |
| 吞吐型、可容忍远端访问 | 可利用兄弟线程 | interleave 交错 |
| 重度超分环境 | 不建议钉死 | 按宿主整体余量分配 |

### 本章要点

- 先用 numactl -H 看宿主 NUMA 拓扑、numastat 看本地命中，调优顺着宿主拓扑来
- vcpupin 把 vCPU 钉到 pCPU，延迟敏感任务避开超线程兄弟核，避免共享执行单元
- 跨 NUMA 访问有互联延迟代价，numatune 分 strict/preferred/interleave，按延迟要求和内存余量选
- 超分、负载波动大、测试环境不该绑核，钉死会损失调度灵活性和整体吞吐
- 用 virsh vcpuinfo 核对 vCPU/pCPU 映射，numastat 验证内存落在目标节点
