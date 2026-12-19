# 安全说明

[English](../security.md) | [简体中文](security.md)

## 权限模型

ahelpa 默认启动的 helper agent 拥有和 host process 相同的本地用户权限。在默认模式下，它没有 sandbox，没有 capability restriction，也没有介于 helper 和本地文件系统之间的审批 gate。helper 能读取、写入和执行该用户账号能做的事情。

这是本地开发场景下的刻意取舍：最大化 helper 能力，同时要求使用者认真收窄任务范围。

`ahelpa launch --safe` 会省略或收窄默认 danger flags。Claude Code 会以 `claude --verbose` 启动；Codex 会以 `codex -s workspace-write -a never` 启动；Kimi Code（`kimi-code`）会改用 `--yolo` 而非 `--auto` 启动，风险操作、提问和计划仍会询问（Kimi Code 2.x 的 Ask When Needed 模式；显式传入是因为 `config.toml` 的 `default_permission_mode` 可能是 `auto`）。ahelpa 会持久记录该姿态并带入每个 resume 记录，因此省略 resume 参数不会悄悄恢复 danger flags；`resume --safe` 可以升级默认姿态记录。这是更低权限的姿态，但不是独立 OS user、VM 或强安全边界。尤其要注意，Kimi Code 的原生审批不是 sandbox。

默认情况下，Kimi Code 以 `KIMI_CODE_NO_AUTO_UPDATE=1 kimi --auto` 启动（Kimi Code 2.x 的 Never Ask 模式）。这个 canonical 更新开关用于避免 CLI 自更新中断持久 tmux session。首次在某个目录启动时，ahelpa 会自动选择 **Trust and continue**，让任务能够无人值守地继续投递。Kimi Code 会持久保存该目录信任；可信项目可以提供 Kimi Code 随后可能启动的 MCP server。默认模式和 `--safe` 模式都会自动信任目录。因此，`--safe` 只是切换到 Ask When Needed（`--yolo`），并不能让不可信项目变得安全。

Codex 0.163 及更高版本在 launch 目录所在的 git 仓库根目录尚未被信任时，会在输入提示符之前询问一次（"Folder access"）。ahelpa 通过按一次 Enter 应答，但只在高亮的第一项是 **Trust and continue** 时才会这样做；任何其他选项，或根目录被标为 `untrusted` 时出现的受限目录界面，都不会被应答，launch 随之失败。随后 Codex 把 `[projects."<root>"]` 及 `trust_level = "trusted"` 持久写入 `CODEX_HOME/config.toml`。这个根目录是仓库根目录（linked worktree 对应主 checkout），可能比 `--project` 范围更大；该信任在 helper 结束后仍然有效，也适用于你自己在那里运行的 `codex`。受信任的目录允许 Codex 加载项目配置、hooks 和 exec 策略，项目配置还可以声明 MCP server 和模型 provider。该步骤在默认模式和 `--safe` 模式下都会执行，所以 `--safe` 不会让不可信仓库变得安全。launch 结果以 `codexTrust` 报告被信任的根目录；之后若 launch 失败，错误信息会写出 "Folder access was accepted for <root>"，因为该信任已经保存；`ahelpa doctor codex` 会提前提示，而在项目中先运行一次 `codex`（或自己把该表加入配置）也能不经过 ahelpa 完成应答。

`deepseek-pi`、`glm`、`kimi` 和 `minimax` 使用的 Pi harness 以 `--approve --no-extensions --no-mcp --offline` 运行 Pi 自己的 TUI，launch／resume 都拒绝 `--safe`。`--approve` 只在本次运行信任项目文件，不保存任何决定。skill 和上下文文件照常加载，Pi 的内置工具没有审批步骤，工具保留本地用户权限；`--offline` 不阻止模型请求，也不是沙箱。

Pi 仍会保存原生会话内容。Pi 放弃一个回合时，ahelpa 的状态原因只带 HTTP 状态码；供应方自己的错误原文留在屏幕上，`capture` 和 `logs` 都能看到，所以要把这些输出当作可能含有账号信息。只有在 helper 退出之后，才用 `pi --session <uuid>` 接管会话；同一个会话上的两个 Pi 进程互不协调。见 [Pi 说明](../../skill/references/pi.md)。

kill 一个 helper 会结束它的 tmux 会话，CLI 收到挂断后会停掉正在跑的工具（2026-11-07 对 Pi、agy、Vibe 都核实过，2026-12-18 对 Grok Build 也核实过，包括它启动的 MCP server）。Devin 是例外：它把每个工具跑在它自己独立的会话里，tmux 关闭时正在运行的工具会继续运行（2026-11-19，devin 3000.14.30821）；回合中途要 `kill` 它，先 `interrupt`。这不能约束故意逃出进程树的程序。

agy 以 `--dangerously-skip-permissions` 运行自己的 TUI，launch／resume 都拒绝 `--safe`。工作区信任经 `--settings` 只在本次会话传入，从不保存；ahelpa 不写任何 agy 设置或信任条目；它写给 agy 的唯一文件是会话 hook `.ahelpa/<id>/agy-hook/.agents/hooks.json`，经 `--add-dir` 加载（见「会话回合 Hooks」）。跳过权限时，agy 读写工作区之外的文件也不会询问（2026-11-07，agy 1.5.3）；它的受保护命令仍由 agy 自己检查（据 agy 1.5.2 changelog）。模型自己的提问工具会打开一个等人回答的对话框，ahelpa 将其报告为 needs_attention。由于 helper 在本次会话信任了工作区，项目自带的 `.agents/hooks.json` hook 可能在 agy helper 下运行。agy 的错误原文按 agy 自己打印的样子出现在屏幕上，agy 也会把对话留在它自己的历史里。见 [agy 说明](../../skill/references/agy.md)。

`mistral` 和 `deepseek` 使用的 Vibe harness 以会话目录内的 `ahelpa-helper.toml`（`safety = "yolo"`、`bypass_tool_permissions = true`，权限 0600）运行 Vibe 自己的 TUI，launch／resume 都拒绝 `--safe`。`--trust` 只对本次调用生效，不持久化受信任目录。ahelpa 不在 `~/.vibe` 下写任何东西；Vibe 的 TUI 自己仍会更新那里的界面缓存。TUI 启动时设置 `VIBE_ENABLE_AUTO_UPDATE=false` 和 `VIBE_ENABLE_UPDATE_CHECKS=false`。可能含账号信息的错误原文按 Vibe 自己打印的样子出现在屏幕上。Vibe 保留自己的原生会话历史。见 [Vibe 说明](../../skill/references/vibe.md)。

Devin 以 `--permission-mode dangerous` 运行自己的 TUI，该旗标会批准每一次工具调用，launch／resume 都拒绝 `--safe`。`--respect-workspace-trust false` 只在本次运行跳过信任检查，不保存任何内容。ahelpa 不写任何 Devin 配置，也从不传 `--config`——它会替换用户配置并启动设置向导（测试中，一次按键回答了那个向导，把用户的 GitHub 账号连到了 Devin）。Devin 仍会加载用户自己的 rules、skills 和 MCP server。它的后台更新器保持用户自己的配置。回合在 Devin 的服务器上、以用户的 Devin 账号运行，Devin 把会话记录保存在 `~/.local/share/devin/cli`。见 [Devin 说明](../../skill/references/devin.md)。

Grok Build 以 `--always-approve` 运行自己的 TUI，该旗标会批准每一次工具调用，launch／resume 都拒绝 `--safe`。`GROK_FOLDER_TRUST=0` 为 helper 进程关掉文件夹信任：该文件夹的 hooks、MCP 和 LSP server、指令和 skills 不经询问就加载，就像该文件夹已受信任一样，也不会往 `~/.grok/trusted_folders.toml` 保存任何内容。锁定文件夹信任的 `requirements.toml` 会覆盖这个变量，此时 launch 会停在信任问题上，而不是替用户回答。ahelpa 不往 `~/.grok` 写任何东西：模型和 effort 经 `GROK_CONFIG` 覆盖传入，从不用会保存用户默认的 `--model`。Grok 仍会加载用户自己的配置，并通过它的兼容层加载 Claude Code 和 Cursor 的指令、skills、MCP server、插件和 hooks。更新器只对 helper 进程关闭（`GROK_DISABLE_AUTOUPDATER=1`），`GROK_SHARED_DAEMON=0` 让 helper 不去连用户自己的 grok 窗口可能共用的 leader 进程。回合在 xAI 的服务器上、以用户的 grok.com 账号运行，grok 把会话记录保存在 `~/.grok/sessions`。见 [Grok 说明](../../skill/references/grok.md)。

## 会话回合 Hooks

Claude 通过 `--settings` 加载 `.ahelpa/<id>/claude-settings.json`，该会话设置文件还写入 `promptSuggestionEnabled: false`，关闭 helper 输入框内的建议文字。Codex 使用仅本次调用生效的 `notify` override。Pi 用 `-e` 加载 `.ahelpa/<id>/pi-turn-hook.mjs`，这是它唯一加载的扩展，在 Pi 进程内运行，并把 payload 经 stdin 交给 hook 命令；不改 Pi 的设置。Vibe 收到 `--add-dir .ahelpa/<id>/vibe-hook`，这个目录里只有 `.vibe/hooks.toml`，内含一条 `post_agent` hook；不碰 `~/.vibe`。agy 收到 `--add-dir .ahelpa/<id>/agy-hook`，这个目录里只有 `.agents/hooks.json`，内含一个打印 `{}` 并转交 payload 的 `Stop` handler；不碰 agy 的设置和项目的 `.agents/`。ahelpa 在 launch 和 resume 时自己不编辑 `~/.claude/settings.json` 或 `~/.codex/config.toml`。（ahelpa 应答 Codex 的 "Folder access" 界面后，由 Codex 自己写入信任记录，见上文。）Claude 现有 project/user hooks 仍会与会话 hooks 合并运行。Codex 的 notify override 会替换本次调用原有的 notify 命令；native hooks 及其信任设置不变。

隐藏命令 `__turn-hook` 读取 stdin（Claude、Pi、Vibe、agy）或最后一个 JSON 参数（Codex），过滤支持的事件，仅把标识、时间、失败类型、输入 SHA-256 摘要和消息存在性／长度追加到会话的 `turns.log`。它不打开状态数据库，不执行 payload 中的指令，不输出 stdout。无效输入及不可用文件会被忽略，stdin 读取有时限。写入器要求 `.ahelpa` 下已有的会话目录，并拒绝 symlink 和 hardlink 目标；打开后检查 regular file 只有一个链接且 device／inode 与检查路径一致，通过该 descriptor 写入。保存的 runtime 不存在或不可用时，hook wrapper 静默退出 0。不保留 assistant 正文或 input-messages 内容。这是可信本地进程提供的时机提示，不是经过认证的成功信号或权限边界。

Hook 对日志文件提供 symlink 和 hardlink 防护，但不能防止已拥有用户权限的进程并发替换会话目录本身。

## 实用防护

- **用 `--project` 收窄范围。** 把 helper 指向最小可用工作目录。它设置 cwd 和任务意图边界，但不是 filesystem sandbox。做 review 时，应在 prompt 中明确禁止读取无关 home 目录、全局 `~/.ahelpa/archive` 和其他项目，除非任务确实需要。
- **使用 git worktree。** 风险任务或实验任务放进临时 worktree，降低误改主工作区的影响（Codex 首次从某个 checkout 做 `--worktree` launch 时，会永久信任该主 checkout，见上文）。linked worktree 的结果写在它之外，即主 checkout 的 `.ahelpa/<session-id>/`（那里的 `.ahelpa/` 同样要保持 git-ignored）；`--safe` 下 Codex、Claude 和 Kimi Code 恰好获得这一个目录的写权限。
- **不要把 secret 放进任务 prompt。** 任务文件会写到 `/tmp/ahelpa/`，本地用户可读。不要在任务描述中嵌入 credential、API key 或敏感数据。
- **不要把 secret 留在结果 artifact。** Helper 会把结果写到项目内 `.ahelpa/<session-id>/`；项目是 linked worktree 时写到主 checkout 内。commit 或分享前先检查。
- **不要提交运行时 artifact。** `.ahelpa/`、本地数据库、日志、构建输出都应保持 git-ignored。

## Owner token 边界

`launch` 返回的 owner token gate session 控制和终端访问：

| 需要 token | 不需要 token |
| --- | --- |
| `send`、`task`、`model`、`capture`、`logs`、`kill`、`resume` | `status`、`check`、`clean`、`mail`、`inbox` |

只读状态视图不会暴露 owner token。任何 agent 都可以观察 session 状态及其 `child`/`job peer`/`other` 关系；session 控制仍需要 owner token。Peer mail 是独立的有界文件通道，不授予终端访问或控制权。终止操作有下述 lineage 例外。

Ownership 不传递。如果 agent A 启动 helper B，helper B 又启动 helper C，那么 A 不能控制 C；只有 B 可以。唯一例外是 **终止权沿 lineage 传递，控制权不传递**：`kill B --token <B-token> --tree` 可以停止 B 及其后代，包括 C。它在任何终止动作之前校验 B 的 token；错误 token 不会停止任何 session。A 仍不能用 B 的 token 对 C 执行 `send`、`task`、`model`、`logs`、`capture` 或 `resume`。普通 `kill` 仍只影响指定 session，`--tree` 不赋予对兄弟树的权限。

## Peer mail 边界

Peer mail 有四个边界：同一非空已保存 job、请求而非指令、reviewer 不能作为收发双方、每 session 的投递预算。`mail` 和 `inbox` 只认 `AHELPA_PARENT_ID` 对应的现存 SQLite session；host shell 的 mail 会被拒绝，`AHELPA_JOB_ID` 不能改变该 session 的 job。Job ID 在 runtime 数据库中跨项目共享全局命名空间；应选择唯一 ID，例如 `ahelpa-issue-14-parser-fix`。Resume 链及其分支中的 session 视为同一血缘节点。直接 parent/child 不能交换 peer mail：host 使用带 token 的 `send`/`task`，child 使用 summary 和暗号协议。收发双方都必须处于 `running` 且已完成启动；`--peers` 跳过仍在启动的 session，显式指定这类收件人也会被拒绝。发送方发信号后或收件方结算后拒绝 mail；daemon 未运行时通过 inline refresh 检查当前状态。

Peer 可以询问、告知或提示，不能重新分配任务、修改验收命令或要求收件方停止。权限仍来自 host 的任务文件。只在该任务范围内行动，否则将消息记在 `summary.md` 的 "Peer messages" 下。Reviewer 不能发送或接收，任务合同也不含 peer-mail 段落，使其不接触作者的推理。

两种 mail 输入方式都会拒绝正文中能被暗号扫描器识别的行。`inbox --read` 先把正文中每一处 `[AHELPA:` 替换为 `[AHELPA_:`，再给每行加上 `> ` 前缀。旧消息和行内提及也会转义，因此终端折行或去除控制字符后，显示的正文仍不会暴露有效暗号。末尾换行不会额外生成空引用行；保存的消息字节保持不变。`--file` 只接受最多 1 MiB 的有效 UTF-8。投递检查项目 `.ahelpa` 到 inbox 和 jobs ledger 目录的每一级，拒绝符号链接和非目录；ledger 必须是普通文件。读信时也检查 inbox 路径，并在标记已读前拒绝符号链接形式的消息文件。孤儿序号文件会保留并跳过，跳过信息写入 ledger notes。

启动或恢复 helper 的调用方设置 `AHELPA_MAIL_BUDGET`；解析后的上限和每 session 计数保存在 SQLite 中。调用方自身为 helper 时，launch 和 resume 使用环境预算和调用方已保存上限（旧版记录按 8）的较小值。`mail` 只使用保存的上限（旧版记录默认为 8），此设置不会导出到 helper 环境中。无效值回退到 8；`readPositiveInt` 接受至少为 1 的有限十进制整数前缀，包括将 `2.9` 或 `2extra` 解析为 2。每个收件人的投递占一个名额，广播和回复也计数，因此切换项目不会重置。Resume 使用全新的 inbox 和尚未消耗的预算，预算按恢复调用方环境重新解析。消息原子落入收件方项目的 inbox，元数据 `{ts, from, to, seq, bytes}` 记在 `<sender-project>/.ahelpa/jobs/<job>/mail.jsonl`。`wait` 展示 `evidence.peerMail` 计数；`inbox --read <seq>` 标记已读，不改变计数。没有终端注入或 inbox nudge；helper 按合同在验证前、发信号前检查。

这些边界适用于通过 ahelpa 协作的 agent。与 nesting limit 一样，它们不约束本地用户的完整文件系统权限。Inbox 正文和 ledger 都是 `.ahelpa/` 下的本地产物；消息中不放 secret，不发布这些文件。

## Nesting limit

Helper 可以继续启动 helper。Launch 和 resume 在外部副作用前，原子检查并预留 SQLite session：链深度（默认 4，`AHELPA_MAX_NESTING_DEPTH`）、每棵树的活跃 session 数（默认 8，`AHELPA_MAX_ACTIVE_PER_TREE`，包含准备中的预留记录），以及拒绝实际 `reviewer` 调用方，因为其契约是只读的。调用方由 `AHELPA_PARENT_ID` 对应的现存 session 确定；`--parent` 不能把 helper 移到自己的树外，也不能重置其深度。`clean` 保留活跃后代所需的已结算祖先，维持配额和 lineage；resume 仍留在原树中。见[架构](architecture.md#nesting)。

这些是协作式本地 agent 防止意外委派和展开的护栏，覆盖正常 ahelpa launch 和 resume 路径，包括并发调用。它们不能约束利用完整本地权限绕过 ahelpa 或直接修改 SQLite 的 helper。

## 暗号可信度

暗号协议（`[AHELPA:DONE]`、`[AHELPA:NEED_HELP]`）是约定，不是密码学保证。helper 可以在未真正完成时打印暗号，也可能完全忘记打印。daemon 通过 tmux capture 检测暗号，也就是读取 helper 控制的终端输出。

在本地 agent 场景中，这通常是可接受的：helper 是本机可信 agent CLI，权限模型本身也假设它能代表用户执行任务。

## 生成物和本地文件

公开源码树会忽略：

- 本地 runtime state（`~/.ahelpa/state.db`、`daemon.pid`、`daemon.log`）
- Session archives（`~/.ahelpa/archive/`）
- 生成的 build output（`dist/`）
- 生成的 skill bundle（`skill/bundle/`）
- 环境文件（`.env`、`.env.*`）
- key 和 certificate 文件
- 项目内 session 目录（`.ahelpa/`）

## 发布 hygiene

发布公开仓库前：

1. 跑 `bun test` 确认测试健康。
2. 扫描 tracked files 中的敏感字符串：本机路径、credential、私有名字、内部 URL。
3. 确认 git history 从预期的 clean commit 开始。
4. 确认生成物没有被 stage。
