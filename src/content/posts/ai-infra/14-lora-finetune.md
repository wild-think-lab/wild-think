---
title: 模型微调入门：LoRA 到底在改什么
description: 显存怎么估算，秩、缩放系数与挂载层取值依据，训练关键参数，loss 曲线形态判读，以及什么时候该停止训练。
date: 2025-01-29
tags: [AI,大模型,GPU]
---

### 起因：跑通一次微调，却说不清显存够不够、什么时候该停

拿到业务适配需求，照搬网上脚本起训练，结果显存 OOM、loss 不降，或训完通用能力退化。复盘发现既没算清显存账，也不知道秩、缩放系数取多少，更不会看曲线判断欠拟合、过拟合还是数据问题。微调不是把脚本跑起来就行，要先判断需求是否适合微调，再按规模算资源、定参数、盯曲线决定何时停。这篇讲 LoRA/QLoRA 显存估算、秩与挂载层取值、训练关键参数与 loss 判读；评测护栏与推理成本另文展开。

### 先判断：Prompt、RAG 还是微调

动手改权重前，先分清三种让模型适配业务的方式，避免把不该微调的需求拿来训练。

```
① Prompt 提示词：不改权重，成本最低，适合临时风格与指令调整
② RAG 检索增强：外挂知识，适合事实类、可更新的资料问答
③ 微调 Fine-tune：改权重，适合格式、风格、任务能力的稳定改变
```

知识更新优先 RAG，行为与格式改变才考虑微调。想让模型记住公司制度、产品细节这类事实，微调很难稳定记住，更适合检索外挂；想让模型按固定格式输出、模仿特定语气、掌握某类任务流程，微调才有意义。Prompt 与 RAG 都试过仍达不到要求，再进入微调。需求判断错了，后面参数调得再细也解决不了问题。

### LoRA 在改什么：秩、缩放与挂载层

LoRA 冻结底座权重，只训练注入的低秩增量。原权重 W 保持不动，新增两个小矩阵 A 与 B，输出近似 W 加 B·A，可训练参数只占底座的极小比例。

```
原权重 W（冻结）
新增 A(d×r) 与 B(r×d)
输出 = W + B·A，r 取 8/16/32
```

三个关键参数的取值依据：

- `r`（秩）：决定低秩增量的容量，常用 8/16/32。任务简单、风格轻调用小秩；任务复杂、需要学新行为用大秩。秩越大容量越强，但越容易过拟合，不要一上来取 64 以上。
- `alpha`（缩放系数）：通常取 `2×r`，控制增量对原权重的影响幅度；缩放按 `alpha/r` 作用，alpha 与 r 要配套调整，不要只改其中一个。
- `target_modules`：哪些线性层注入 adapter。一般注意力的 q/k/v/o 加 MLP 的 gate/up/down 都覆盖；只加 q/v 往往不如全线性层，但全加训练量与显存略增。

adapter 与底座版本要匹配，保存时连同训练配置一起留档，复现与部署时能对应上。多任务场景一个底座挂多个 adapter，按任务切换，不必为每个任务存整份权重。

### 显存账：LoRA 与 QLoRA 怎么估

微调显存由底座权重、adapter 梯度与优化器、激活值三部分组成。LoRA 只对 adapter 训练，梯度与优化器占用远小于全参微调，大头仍是底座权重与激活值。

```
7B 模型 LoRA（bf16）粗算：
  底座权重      ≈ 14GB
  adapter 梯度+优化器 ≈ 少量
  激活值        随 batch 与序列长度变化
  → 24GB 单卡可跑（batch=1，seq=512）
```

激活值随 batch size 与序列长度线性增长，长序列、大 batch 会显著抬高显存；显存紧张时先降 batch、缩短序列，再用梯度累积补等效批量。13B 量级需要 40GB 以上，或用量化底座。QLoRA 用 4bit 量化底座加 LoRA adapter，把显存门槛压到 16GB 级别，效果略降但单卡可跑大模型。

估算时把底座权重、激活峰值、临时缓冲都留余量，不要按理论最小值配卡。训练前先跑一个小 batch 验证显存峰值，再逐步加大批量。多卡场景看张量并行与 adapter 放置，不要把单卡估算直接套到多卡配置。

### 训练命令与关键参数

最小可跑脚本围绕模型加载、LoRA 配置、训练参数三块组织：

```python
from peft import LoraConfig, get_peft_model
from transformers import AutoModelForCausalLM, AutoTokenizer, TrainingArguments, Trainer

base = "Qwen/Qwen2.5-7B-Instruct"
tok = AutoTokenizer.from_pretrained(base)
model = AutoModelForCausalLM.from_pretrained(base, torch_dtype="bfloat16", device_map="auto")

cfg = LoraConfig(
    r=16, lora_alpha=32, lora_dropout=0.05,
    target_modules=["q_proj","k_proj","v_proj","o_proj","gate_proj","up_proj","down_proj"],
    task_type="CAUSAL_LM",
)
model = get_peft_model(model, cfg)

args = TrainingArguments(
    output_dir="out", num_train_epochs=3,
    per_device_train_batch_size=1, gradient_accumulation_steps=8,
    learning_rate=2e-4, bf16=True, logging_steps=10,
    save_strategy="epoch",
)
Trainer(model=model, args=args, train_dataset=ds, tokenizer=tok).train()
model.save_pretrained("lora-out")
```

学习率 2e-4 是 LoRA 常见起点，比全参微调高一个数量级；过高会快速遗忘通用能力，过低则学不动。`gradient_accumulation_steps` 用小 batch 累积出等效批量，缓解单卡显存限制。`lora_dropout` 给 adapter 加正则，过拟合倾向明显时适当提高。`save_strategy` 按 epoch 或步数保存，便于回滚到中间检查点。训练格式必须与推理提示词结构一致，否则训练集表现好、上线认不出回答起点。

### loss 曲线：正常、异常与何时停

只看训练 loss 一直下降不能判断成功，要结合验证集 loss 与通用能力回归看曲线形态。

```
正常：训练 loss 平稳下降，验证 loss 同步走低后趋平，通用题无明显退化
欠拟合：训练与验证 loss 都偏高不降，学习率低或秩小、数据不足
过拟合：训练 loss 继续降，验证 loss 反弹抬升，通用能力退化
数据问题：loss 剧烈震荡、不降反升，多为矛盾样本或格式不一致
```

判断停止时机：验证 loss 趋平不再下降、或开始反弹时就该停，不必跑满预设 epoch。epoch 过多容易灾难性遗忘，通用能力用一小套通用题前后对比监控。loss 剧烈震荡先查数据清洗、去重与格式一致性，而不是调大学习率。每个检查点在验证集与分布外样本上评估，确认任务指标提升且通用能力没退化，再保留该 adapter。

训练数据遵循质量优先：少量高质量样本胜过大量噪音；格式与推理一致；包含边界与拒答样本，避免模型在不知道时胡编。评估除任务指标外，留分布外测试集，人工抽检若干条看表达是否自然。

### 微调方案判断表

| 需求特征 | 适配方式 | 处理方向 |
| --- | --- | --- |
| 临时调整语气与指令 | Prompt | 先调提示词，不改权重 |
| 事实资料问答、知识会更新 | RAG | 外挂检索，不做知识注入 |
| 固定格式输出、稳定行为改变 | LoRA 微调 | 小秩起步，留验证集监控退化 |
| 资源有限、单任务适配 | LoRA/QLoRA | 量化底座降显存，adapter 独立保存 |
| 任务复杂、需要较强新能力 | 大秩或全参 | 评估显存与多卡，防过拟合 |
| 想让模型记住制度细节 | 不适合微调 | 改用检索外挂 |

### 本章要点

- 先区分 Prompt、RAG、微调，知识更新走 RAG，行为格式改变才微调
- LoRA 冻结底座只训低秩增量，r 按任务复杂度取 8/16/32，alpha 配套取 2×r，挂载层覆盖注意力与 MLP
- 显存大头是底座权重与激活值，紧张时降 batch 与序列，QLoRA 用 4bit 底座压门槛
- 学习率 2e-4 起步，梯度累积补等效批量，训练格式必须与推理一致
- 看验证 loss 与通用回归判断停训，过拟合反弹即停，数据震荡先查清洗与格式
- 评估含分布外样本与人工抽检，adapter 与训练配置留档，确认与底座版本匹配
