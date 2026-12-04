---
title: Git 速查
summary: 日常提交与分支合并、撤销四个层次、找回误删、查责任人与解冲突、变基与挑提交，附改写历史与远端协作五个坑。
group: 开发工具
order: 6
tags: [Git, 版本控制, 协作]
---

### 基础命令

```bash
git status -sb                        # 短格式状态，带分支与上游
git diff                              # 未暂存的改动
git diff --staged                     # 已暂存待提交的改动
git add -p                            # 逐块选择暂存，比 git add . 精细
git commit -m "fix: 修正健康检查超时"
git push -u origin HEAD               # 首次推送并绑定上游
```

提交信息按 `type: 内容` 约定写（feat/fix/docs/refactor/chore），后续生成 changelog 和回滚定位都更省事。提交前先 `status -sb` 看清楚改了哪些文件，再用 `add -p` 分块确认，避免把调试产物一起带进提交。

```bash
git switch -c feat/wsus-report        # 新建并切换分支
git switch main                       # 切回主干
git branch -vv                       # 本地分支与上游对应、落后多少
git branch -d merged-branch           # 删除已合并分支
git fetch --prune                    # 清理远端已删的分支引用
git remote -v                         # 查看远端地址
```

### 常用组合

```bash
# ① 提交前整理：先看改动，分块暂存，跑过测试再提交
git status -sb
git diff
git add -p
git commit -m "feat: 增加报表导出"

# ② 误 reset --hard 之后：别急着重写代码，先从 reflog 捞回
git reflog                            # 所有 HEAD 移动记录
git checkout -b rescue <sha>           # 从丢失前的提交拉分支
git fsck --lost-found                 # 找游离对象

# ③ 查"谁改了这行"与"这段配置何时引入"
git log -S 'MaxOpenConns' --oneline   # 按字符串历史追溯
git blame -L 40,60 src/app.go
git log -p -- src/app.go

# ④ 合并冲突：列出冲突文件，编辑标记后继续
git merge origin/main
git diff --name-only --diff-filter=U
git checkout --ours file             # 或选一边
git add file && git merge --continue
git merge --abort                     # 放弃本次合并

# ⑤ 把修复从主干挑到发布分支
git cherry-pick <sha>
git cherry-pick -n <sha>              # 只应用改动，暂不提交
```

### 输出怎么读

`git status -sb` 第一行是分支名，`ahead N` 表示本地领先远端 N 个提交，`behind M` 表示落后；下面文件用颜色和前缀标识：`M` 修改、`A` 新增、`D` 删除、`U` 双方修改（冲突）、`??` 未跟踪。已暂存和未暂存分两栏看，避免把还没确认的改动当成已提交。

`git log --oneline --graph --decorate` 的图例行：`*` 是提交节点，`|`/`/`/`\` 表示分支连线，标签如 `(HEAD -> main, origin/main)` 标当前位置。横向分叉说明有合并节点，直线说明历史被变基过。`--oneline` 每行一个短 SHA 加标题，定位具体改动再 `git show <sha>` 看完整 diff。

撤销分三层，记法是从软到硬：`--soft` 只动 HEAD，提交撤销、改动留在暂存区；`--mixed`（默认）再动 index，改动回到工作区；`--hard` 连工作区一起丢弃，未提交内容会丢失。`revert` 不改动历史，而是生成一个反向提交，适合已经推送、不能改写的分支。

### 合并与变基怎么选

| 场景 | 用什么 | 结果 |
| --- | --- | --- |
| 主干合入特性分支 | `merge --no-ff` | 保留合并节点，历史可追溯 |
| 特性分支追主干 | `rebase` | 线性历史，冲突本地逐个解决 |
| 已推送的公共分支 | 只能 `merge` | rebase 会改写别人拉过的历史 |

```bash
git merge --no-ff feat/x
git rebase origin/main                 # 只在本地未推送分支上做
git rebase -i HEAD~5                   # 整理最近 5 个提交
```

`rebase -i` 之后推送要用 `--force-with-lease`，不要用 `--force`：前者在远端被别人推进过时会拒绝，后者无条件覆盖。公共分支上改写历史会让其他协作者的仓库出现重复提交，代价很大。

### 找回与历史追溯

```bash
git stash list
git stash pop
git log --author=wang --since=2026-10-01
git show <sha> --stat
```

`-S`（pickaxe）是回答"这个配置什么时候加进去的"最快的入口：它找的是字符串在内容中出现或消失的提交，比按行 blame 更适合定位一段配置的来历。`stash` 临时存起未提交改动，切分支处理完再 `pop`；`pop` 有冲突时 stash 不会自动删除，解决后手动清理。

### 配置与仓库体检

```bash
git config --global user.name "wild-think"
git config --global user.email "wild-think@users.noreply.github.com"
git config --global init.defaultBranch main
git config --global pull.rebase true
git config --global core.autocrlf input    # Windows 上建议 input
git config --global rerere.enabled true     # 记住已解决的冲突
git count-objects -vH                       # 仓库体积
git gc --aggressive --prune=now
git remote prune origin
```

`.git` 比工作区还大，通常是历史里提交过过大文件；清理要用 `git filter-repo`，它会改写历史，需要全员重新拉取并协调。`rerere` 记住你解决过的冲突，重复变基同一串提交时能自动复用，减少反复解冲突的重复劳动。

### 远程协作要点

```bash
git push -u origin feat/x
git fetch origin
git rebase origin/main                # 本地分支追主干，保持线性
git push --force-with-lease           # 变基后推送，带安全检查
git branch -r                         # 查看远端分支
git tag -l                            # 列标签
```

协作流程上，特性分支从主干最新点切出，开发中定期 `fetch` 并把主干变基进来，减少最后一次性大冲突。合并到主干走 `merge --no-ff` 保留特性节点；发布版本用标签标记，回溯时按标签定位。删除远端分支前先确认没有其他协作者还在用，本地清理用 `fetch --prune` 同步引用状态。

提交粒度保持小而完整：一个提交只做一件事，消息说明意图而非代码细节。拆分混在一起的大改动可以 `reset --mixed` 回到工作区，再分块 `add -p` 重新组织提交，比事后 `rebase -i` 整理更直观。

### 五个坑

1. **公共分支上 rebase 强推**：已推送的分支被变基后，`--force` 覆盖远端历史，其他协作者拉到重复提交；公共分支只走 merge，本地未推送分支才变基。
2. **`reset --hard` 前没备份**：未提交的改动和暂存区会被直接清掉；要丢弃前先 `stash` 或建分支兜底，真丢了第一时间找 `reflog`。
3. **`cherry-pick` 只看能编译**：挑过来的提交能编译不代表逻辑对，跨版本挑代码要核对依赖、配置和数据兼容；必要时 `-n` 先落地再人工确认。
4. **CRLF 在 Windows 上乱飞**：没设 `core.autocrlf` 时换行符在提交里反复变动，diff 全是换行噪音；仓库配 `.gitattributes` 并把 autocrlf 设成 input。
5. **大文件直接进历史**：误提交构建产物或镜像后，即使后续删除，历史体积仍在；用 Git LFS 管大文件，清理历史要走 filter-repo 并通知全队。
