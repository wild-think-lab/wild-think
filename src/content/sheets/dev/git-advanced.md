---
title: Git 速查（进阶）
summary: 撤销回滚、找回丢失提交、变基与挑提交、二分定位、子模块与远程操作，每条标注会不会丢数据，现场照抄。
group: 开发工具
order: 1
tags: [git, 版本控制, 排错]
---

### 三个区域与撤销

```
工作区（working） → git add → 暂存区（index） → git commit → 仓库（HEAD）
                     ← git restore --staged ← git reset
```

| 场景 | 命令 | 会丢数据吗 |
| --- | --- | --- |
| 丢弃工作区改动 | `git restore file` | 会（未提交的改动） |
| 取消暂存（保留改动） | `git restore --staged file` | 不会 |
| 撤销最近提交（保留改动） | `git reset --soft HEAD~1` | 不会 |
| 撤销提交并取消暂存（保留改动） | `git reset HEAD~1` | 不会（改动还在工作区） |
| 彻底丢弃提交与改动 | `git reset --hard HEAD~1` | **会** |
| 撤销已推送的提交 | `git revert <sha>` | 不会（生成反向提交） |

最安全的原则：**已推送 → 用 revert**（追加反向提交，不改历史）；**未推送 → 可以 reset**（本地历史重写）。已推送后再 `reset --hard` 加 force push 会让协作者历史分叉，除非团队约定否则不要做。

### 找回丢失提交

```bash
git reflog                          # 所有 HEAD 移动记录，默认保留 90 天
git reflog show main
git reset --hard <sha>              # 回到 reflog 里的某个点（会丢工作区改动）
git checkout -b rescue <sha>        # 或建分支把这个点保住
```

`reflog` 是 Git 的救命功能：hard reset、变基出错、误删分支都能从这里找回；提交只要进过 HEAD，短期内就没真丢。

### 查看改动与历史

```bash
git status -sb                                   # 简洁状态
git diff                                         # 工作区 vs 暂存区
git diff --staged                                # 暂存区 vs HEAD
git diff main...feature                           # 两分支分叉后的差异（review 用这个）
git log --oneline --graph --all --decorate       # 图形化历史
git log -p --follow -- path/to/file              # 追踪文件历史（含重命名）
git log -S"function_name" --oneline              # 按代码内容搜索谁引入/删除
git blame -L 10,20 file                           # 指定行的归属
```

`git diff main...feature` 与 `main..feature` 的区别：`A..B` 是 B 有而 A 没有的提交；`A...B` 是从共同祖先到 B 的改动，code review 应该用后者。

### 常用组合

```bash
# ① 误提交了内容：soft 撤销提交，改动留在暂存区，整理后重新提交
git reset --soft HEAD~1
git restore --staged file          # 若需把某个文件退回工作区
git commit -m "修正后的提交"

# ② rebase 出错找回：先看 reflog 找到变基前的 HEAD，再切回去或建分支
git reflog
git checkout -b rescue <变基前的 sha>

# ③ 二分定位引入 bug 的提交：手动标注好坏，或脚本自动化
git bisect start
git bisect bad
git bisect good <old-sha>
# 测试后：git bisect good / git bisect bad
git bisect run ./test.sh           # 脚本返回 0=good，非 0=bad
git bisect reset

# ④ 临时切走处理别的事：stash 后回来恢复
git stash -u                       # 含未跟踪文件
git stash list
git stash pop                      # 恢复并删除 stash
git stash apply stash@{1}          # 恢复但保留 stash

# ⑤ 远程同步与子模块
git fetch --prune                  # 拉取并清理已删除的远程分支引用
git push -u origin feature         # 建立 upstream
git push --force-with-lease        # 强推：别人推过就拒绝，别用 --force
git submodule add <url> path
git submodule update --init --recursive
```

### 变基、挑提交与分支

```bash
git rebase main                    # 把当前分支移到 main 之上
git rebase -i HEAD~3               # 交互式整理最近 3 个提交

git cherry-pick <sha>              # 把某提交应用到当前分支
git cherry-pick <a>..<b>           # 区间（不含 a）
git cherry-pick -n <sha>          # 不自动提交，便于合并多个

git switch -c feature              # 新建并切换
git branch -d feature               # 删除（已合并）
git branch -D feature              # 强制删除
git push origin --delete feature
```

`-i` 的六个动作：`pick` 保留、`reword` 改信息、`edit` 停下修改、`squash` 合并到上一条并保留信息、`fixup` 合并到上一条并丢弃信息、`drop` 删除。

cherry-pick 冲突时：`git status` 看冲突文件 → 编辑解决 → `git add` → `git cherry-pick --continue`；放弃用 `git cherry-pick --abort`。

### 输出怎么读

- **reflog 条目**：每条带 `HEAD@{n}` 与动作（`commit`/`reset`/`rebase`/`checkout`），按时间倒序；找"变基前"看动作前最近一次 `commit` 记录。
- **detached HEAD**：`git log` 顶部显示 `(HEAD detached at <sha>)`，说明当前在提交而非分支上；此时提交不挂在任何分支，切走就可能丢，先 `git switch -c new` 保住。
- **non-fast-forward 拒绝推送**：远程有本地没有的提交；先 `git fetch` + `rebase`（或 merge），不要硬推。
- **`switch` 与 `checkout`**：`switch` 只切分支语义清晰；`checkout` 还能切文件/提交，容易误覆盖工作区。
- **子模块指向游离提交**：子模块记录的是某个 commit 而非分支；更新要进子模块目录拉取并提交指针变更，否则主仓库看到的还是旧版本。
- **`fetch --prune`**：远程删过的分支，本地引用要靠 prune 清掉，否则 `branch -a` 里一直挂着已不存在的远端分支。

### 判据表

| 现象 | 先看什么 | 结论 |
| --- | --- | --- |
| 提交找不到了 | `git reflog` | 短期没真丢，按 HEAD@{n} 找回或建分支 |
| 历史被 rebase 打乱 | `reflog` 找变基前点 | 本地重写可恢复，已推送的部分别再强推 |
| push 被拒 | `git fetch` 后看分叉 | 先 rebase/merge，禁止 `--force` 直接覆盖 |
| 文件改动归属不清 | `git blame` + `git log -S` | 先定行号归属，再按内容搜索引入提交 |
| 工作区改了一半要切分支 | `git stash -u` | 别带着未提交改动切走，避免冲突难收拾 |

### 五个坑

1. **对公共分支 rebase**：黄金规则是不要对已推送、多人协作的分支变基；重写历史会让他人仓库分叉，本地未推送的分支才适合整理。
2. **`reset --hard` 不可恢复工作区改动**：它连同未提交内容一起清掉，能找回的只有已进过 HEAD 的提交；动手前先 `git stash` 或 `git branch backup`。
3. **子模块克隆不带内容**：`git clone` 默认不拉子模块，要 `--recursive`，或事后 `git submodule update --init --recursive`；漏了会看到空目录。
4. **强制推送用错开关**：永远用 `--force-with-lease` 而不是 `--force`；前者在别人推过新提交时拒绝，避免覆盖协作者工作。
5. **提交了密钥进历史**：单删当前提交不够，旧提交仍含明文；用 `git filter-repo` 重写历史，并立刻轮换该凭据（改一次密码才算止损）。
