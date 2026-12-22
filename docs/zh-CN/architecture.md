# 架构

[English](../architecture.md) | [简体中文](architecture.md)

ahelpa 是一个本地 helper runtime。它由少数可靠原语组成：tmux 负责持久终端，SQLite 负责 session 状态，命名管道负责零轮询阻塞，文件负责任务和结果交接，driver adapter 负责不同 agent CLI 的交互差异。

## 系统概览

```text
host agent
  │
  │ ahelpa launch claude --task "..."
  ▼
ahelpa CLI ──────────► tmux session
  │                       │
  │                       ▼
  │                   helper agent
  │                       │
  │                       ├── 读取任务文件
  │                       ├── 在项目目录中工作
  │                       ├── 写入 .ahelpa/<id>/summary.md
  │                       └── 打印 [AHELPA:DONE]
  │
  ├── SQLite: session 记录（id、status、token、lineage）
  ├── /tmp/ahelpa/<id>.pipe: wait 唤醒 FIFO
  ├── /tmp/ahelpa/ahelpa-task-<id>.md: 任务文件
  └── daemon: 监控 session、检测暗号、settle 状态
```

## Session 生命周期

SQLite 建表和 schema 迁移在同一个 immediate transaction 内执行。CLI 或 daemon 并发启动时，会等待该事务并重新读取已提交的 schema，避免升级旧 runtime 时重复添加列。

一个 session 从 `running` 开始，可以结算为 `idle`、`error`、`needs_attention` 或 `dead`。成功完成后，在回收终端期间会经过 `draining` 状态。

`needs_attention` 也涵盖 Codex 容量不足（`reason: "model_capacity"`）、明确的用量限制（`reason: "usage_limit"`）或内容被拒（`reason: "content_refused"`，即 `ⓘ This content can’t be shown` 那一格）。检测要求该行从第零列开始（`■`、Codex 0.154 容量提示使用的 `⚠`，或这条 `ⓘ` 拒绝提示），随后出现空闲输入框，且没有后续工作证据。daemon 需在同一 session version 的连续两次轮询中确认相同原因，给草稿／新任务过渡帧留出消失的时间；当前回合的暗号仍优先。`check` 和 `wait` 会在可用时附带归档中的 `reason`，`status` 也会显示原因。仅当返回条目为 `needs_attention` 且原因为 `model_capacity`、`usage_limit` 或 `content_refused` 时，`wait` 才以退出码 1 结束；其他原因、没有原因的 attention 结果及其他状态仍返回 0。不自动重试。容量或额度恢复后，可以重新启动，或通过 `ahelpa send <id> --token <token> "continue"` 发送后续指令（token 为占位符）。内容被拒的任务原样重试仍会被拒：改写任务，或交给别的 helper。

1. **Launch**：`launch` 生成 session ID（`{driver-prefix}-{uuid12}`）和 owner token。在 SQLite immediate transaction 中检查调用方和嵌套限制，并预留 session，记录 parent、job、适用时的 resume 关联，以及启动进程标记。之后才创建 worktree、tmux session 或交接文件，通过所选 driver 提交第一轮任务。因此 helper 读取任务前已能找到自身记录。任务准备和 FIFO 创建完成后，仅当记录仍为 `running` 且启动 PID 仍属于本进程时，launch 才清除标记，并在需要时启动 daemon。tmux 创建完成后也会立即检查预留记录。预留记录被 kill 或删除时，启动取消，返回取消错误，并回收本次启动创建的资源。投递已可见、但尚未确认新回合时，会返回 warning，并把 helper 保留为 `needs_attention`。启动失败会回滚预留记录、tmux session、FIFO、交接文件、结果链接及本次创建的 worktree。Resume 同样在外部副作用前执行这条检查并预留的路径，在事务内重新读取来源记录及当前 parent/resume 祖先关系；来源记录已被删除时拒绝恢复。
2. **任务投递**：driver 的 `prepareForTask` 处理 agent-specific 启动流程，例如 ready 检查和 trust prompt。随后通过 `tmux send-keys` 发送任务指令，告诉 helper 读取哪个任务文件、把结果写到哪里。
3. **提交后准备**：driver 的 `afterTaskSubmitted` hook 处理第一条消息后的 agent-specific 确认。Kimi Code 只有在收到该消息后才会创建原生 `session_*` ID，因此 launch 流程会在这里捕获 resume token。
4. **执行**：helper 读取任务文件，在目标项目目录工作，把结果写到 `.ahelpa/<session-id>/summary.md`，支撑文件放到 `artifacts/`（linked git worktree 中这是主 checkout 的 `.ahelpa/`，在 session 记录里存为 `delivery_root`；worktree 存在期间，项目路径下的链接继续提供旧位置），完成后打印暗号。
5. **Settlement**：daemon 或 inline refresh 捕获 tmux 输出，通过 driver 检测暗号，并转换 session 状态。settlement 是一次性动作：更新 SQLite、保存 archive snapshot、通知 FIFO、清理 pipe。
6. **Wakeup**：`wait` 收到 FIFO 事件后返回，调用者从文件交接目录读取结果。
7. **运行时清理**：成功完成后，driver 请求正常退出，daemon 在 `draining` 期间记录 resume token，最多等待 15 秒后回收 tmux session，再将状态恢复为 `idle`。`wait` 在 draining 期间也返回 `idle`。清理只移除临时运行文件，SQLite 中的结果、owner token 和 resume 元数据仍保留，因此之后的 `wait`、`logs`、`resume` 仍可用。显式运行 `clean` 才会删除 tmux 已消失的结算记录；draining 和 attention 状态不在清理范围内。

显式 `kill`（包括 `kill --tree` 的每次终止）保留已有 settlement archive。未结算 session 的处理顺序是：捕获最后 500 行 pane 输出 → 终止 tmux → 通过 compare-and-set 一起提交 `dead` 与快照，再清理 FIFO。记录版本变化时，kill 会重新读取并按新版本重试，最多尝试提交三次。元数据更新、启动发布或 follow-up 恢复监控不会导致已捕获结果丢失。如果存在更新的 settlement archive，则保留该次结算的状态和输出，包括 `idle` → `draining` 阶段；已被 `clean` 删除的记录不会重建。Tree 模式还会跳过捕获期间已结算的后代，同一 ID 不会同时列入 `killed` 和 `missed`。捕获或归档写入失败不会阻止终止；pane 不可用时保留已有 archive。终止失败且终端仍存在时，记录和归档保持不变。没有终端的预留记录也会被标为 `dead`，取消启动发布。

启动或恢复失败、取消后的 rollback 通常删除预留记录；如果子记录或活跃的 resume 祖先关系仍需要该 lineage 链接，则保留清除了启动 PID 的 `dead` tombstone。Dead tombstone 不占活跃 session 配额。`clean` 保留仍被需要的祖先，等后代结算且终端退出后回收这些记录；archive 继续保留。

### 状态转换

```text
launch ──► running
              │
              ├── 检测到 [AHELPA:DONE] ──────► draining ──► idle
              ├── 检测到 [AHELPA:NEED_HELP] ──► error
              ├── 持续无活动 ────────────────► needs_attention
              └── tmux session 消失 ─────────► dead

idle/dead + 原生 resume token ── resume ─► needs_attention ── send/task ─► running
```

向 `needs_attention` session 发送输入后，driver 确认新用户回合已开始，才会恢复为 `running` 并继续监控。该转换有状态条件：即使输入投递已开始，并发执行的 `kill` 仍然优先，不会被重新标为运行中。如果终端消失，则转为 `dead`。

预留记录从 `running` 开始，在 launch 或 resume 准备期间带有启动进程标记。该进程仍存活且预留时间未超过三分钟启动租约（`LAUNCH_STARTUP_LEASE_MS`，从 `created_at` 计时）时，daemon 和 inline refresh 会跳过它，避免因 tmux 尚未创建或旧暗号而提前结算。租约超过最慢 driver 的预算：Codex 允许 82 秒 readiness 和 5 秒提交。启动进程退出或租约到期时，refresh 会以条件更新清除标记并恢复状态核对，即使 PID 已被复用。尚未发布的 resume 会进入 `needs_attention`，等待新任务，避免被原生会话的旧 DONE 提前结算。`wait` 把准备阶段视为待完成，FIFO 尚未创建时也遵守原有 deadline。

`still_running` 是 `wait` 的返回值，不是 session 状态。它表示等待超时前 session 还没有 settle。

## 文件交接

终端 capture 只用于调试；可靠协议是文件：

| 方向 | 机制 |
| --- | --- |
| Host → helper | `/tmp/ahelpa/ahelpa-task-<id>.md` 任务文件 |
| Helper → host | `<project>/.ahelpa/<id>/summary.md` 和 `artifacts/`（linked worktree 的 `<project>` 是主 checkout） |
| Helper → job peer | `<recipient-project>/.ahelpa/<to-id>/inbox/<seq>-from-<from-id>.md` |
| 完成信号 | stdout 中的暗号行：`[AHELPA:DONE]` 或 `[AHELPA:NEED_HELP]` |

发送给 helper 的任务指令包含读取任务和写入结果的精确路径。该指令由 `src/file-handoff.ts` 生成，并在所有 driver 间保持一致。

## Peer mail

`mail` 按 `AHELPA_PARENT_ID` 对应的现存 SQLite session 识别发送方，不使用 `AHELPA_JOB_ID` 或 owner token。收发双方必须是同一非空已保存 job 内的 running 非 reviewer。`--peers` 排除带启动预留标记的 session 和直接 parent/child（resume 链及其分支视为同一血缘节点）；显式指定这些收件人也会被拒绝。Host 对 child 使用带 token 的 `send`/`task`，child 通过 summary 和暗号协议向 host 报告。Host mail、已结算发送方和已结算收件方都会被拒绝。Daemon 未运行时，`mail` 会像 `check` 一样在投递前 inline refresh session 状态。`inbox` 列出调用 session 的全部消息及已读状态；`--read <seq>` 先将正文中每一处 `[AHELPA:` 替换为 `[AHELPA_:`，再给每行加上 `> ` 前缀后显示（末尾换行不额外生成空引用行），并标记已读。两种 mail 输入方式都会拒绝正文中能被现有暗号扫描器识别的行。

投递先写临时文件，再 rename 到收件方自己的结果目录（它的项目；linked worktree 则是主 checkout）。序号按收件人递增；孤儿序号文件会保留并跳过，跳过的序号记在 ledger notes 中。`--file` 限于 1 MiB 的有效 UTF-8；检查保存该 session 结果的 `.ahelpa` 到 inbox 和 ledger 目录的每一级，拒绝符号链接和非目录。符号链接形式的 ledger 和消息文件也会被拒绝；读取失败不标记已读。每次投递向 `<sender-project>/.ahelpa/jobs/<job>/mail.jsonl` 追加 `{ts, from, to, seq, bytes}`；同一仓库多个 linked worktree 上的 job 因此在主 checkout 中只有一份 ledger，跨越互不相关项目的 job 则在各发送方项目内各保存一份。Launch/resume 用 `readPositiveInt` 从启动方环境解析 `AHELPA_MAIL_BUDGET`，保存在预留 session 记录中；调用方自身为 helper 时，上限不得超过调用方已保存预算（旧版记录按 8）。`mail` 只使用保存的预算（旧版记录默认为 8），此设置不会导出到 helper 环境中。无效值回退到 8；解析接受至少为 1 的有限十进制整数前缀，详见[使用说明](usage.md#在-job-内交换-peer-mail)。广播按每个收件人占一个名额，切换项目或 ledger 位置不会重置预算。Resume 创建新的 session，使用全新 inbox 和尚未消耗的预算，预算按恢复调用方环境重新解析。有通信时，`wait` evidence 包含 `peerMail: { sent, received }`，不受已读状态影响。

非 reviewer 的 job 任务文件给出 job ID、发现同伴用的 `check --job <id>`、mail/inbox 命令，以及验证前和发信号前的 inbox 检查点。Peer 消息可以询问、告知或提示，但不能重新分配工作、改变验收要求或让收件方停止；超出任务范围的消息记在 `summary.md` 的 "Peer messages" 下。Reviewer 不接收 peer-mail 合同段落，也不能发送或接收。没有终端注入、inbox nudge、自动回复、共享 transcript 或 peer `NEED_HELP` 通道。

`status` 和 `check` 按与调用方的关系分类：先是直接 `child`，再是与实际 helper 调用方保存的 job 相同的其他 session（`job peer`），其余为 `other`。Host 依据 CLI 已解析的调用方 ID 显示 `child`/`other`。这些只是观察信息，不增加控制权限。

Ledger 目录名沿用现有的文件名安全 job ID 约定。Job ID 在 runtime 数据库中跨项目共享全局命名空间，因此应选择唯一 ID，例如 `ahelpa-issue-14-parser-fix`。发送方记录被清理后，SQLite 仍保留 peer-mail 元数据（序号、已读状态和计数）；session 的 `mail_sent` 计数器负责限制发送预算。

## 唤醒协议

`wait` 阻塞在命名管道（FIFO）上，而不是轮询 SQLite。

1. `launch` 创建 `/tmp/ahelpa/<id>.pipe`。
2. session settle 时，daemon 写入 JSON 事件（`{sessionId, status}`）。
3. `wait` 读取 pipe 并返回。
4. 通知后 pipe 被清理。

如果没有 reader，写入会被丢弃；SQLite 记录仍是事实来源。如果 session 已经 settle 后再调用 `wait`，它会直接从 SQLite 读到终态并立即返回。

重复准备已有 FIFO 时会复用原 inode，保持等待中的 reader 连通；并发准备共用同一管道。该路径若是普通文件或符号链接，则拒绝使用并保留原文件。

## Daemon

daemon 是可选后台进程，用于监控运行中的 session。它会在 `launch` 时自动启动，并在没有 active session 后退出。

**每 3 秒的 poll loop：**

1. 检查被监控的 tmux session 是否仍存活。
2. running 或 attention session 消失时结算为 `dead`；draining session 消失时保留成功结果，恢复为 `idle`。
3. 对 running session 捕获输出，运行 driver 暗号和活动检测。
4. 成功后请求正常退出、捕获 resume token，并在 draining 超时后回收终端。重启后的 monitor 仍遵守已记录的等待窗口。
5. 某个 session 的 capture 或 kill 失败会记录到日志。如果终端已消失，则补齐终态；否则留待之后重试。其他 session 的刷新继续执行。
6. 没有 running、draining 或 attention session 后，daemon 退出。

**刷新失败退避**：连续刷新失败时，在第 1、2、4、8……次调用重试，两次尝试之间最多跳过 99 次调用（daemon 每三秒轮询时约五分钟）。计数依据是针对该 session 的刷新调用次数，包括 inline refresh，不是经过的时间。一次刷新成功或开始新回合时重置失败次数；其他 session 仍正常刷新。跳过完整刷新时仍探测 tmux 是否存活：终端消失则立即结算，存活探测失败则静默忽略，等待下一次重试。每次完整刷新失败后也立即检查终端是否消失。退避状态只保存在当前进程，结算时清除；每次刷新还会清除已不在非 dead 会话列表中的 session 的退避状态和消息键。

**诊断日志限额**：每次追加前检查 `daemon.log`，达到 10,000,000 字节时同步轮转：`.2` 移到 `.3`、`.1` 移到 `.2`、当前日志移到 `.1`，覆盖最旧备份。保留当前文件及三个备份；因在追加前检查，文件可能超出阈值一行。文件操作错误会被忽略，大小检查或轮转失败也仍会尝试追加。同一进程内，完全相同的消息文本（含 session ID）首次直接写入，之后抑制重复，每个键最多每 60 秒写一次汇总：`<text> (repeated N times since <ISO first>)`。只有追加成功后才标记首次消息已写入或重置汇总计数：首次写入失败时下次立即重试，汇总写入失败时保留累计次数。映射最多保留 1,000 个键，超出时淘汰最早的键；session 结算时清除其键。这些限制按进程生效，并发 monitor 之间不协调。

**回合结束时机信号**：Claude 的 launch 和 resume 通过 `--settings` 加载会话目录内的 `claude-settings.json`，注册 `UserPromptSubmit`、`Stop`、`StopFailure` command hooks。Codex 的 launch 和 resume 使用仅本次调用生效的 `notify` override，不配置 native hooks。Pi 的 launch 和 resume 用 `-e` 加载会话目录内的扩展 `.ahelpa/<id>/pi-turn-hook.mjs`（`--no-extensions` 下显式指定的文件照样加载，也不写进 Pi 的设置）。它在 `agent_settled` 上触发，即一次已开始的运行最终落定时（重试、压缩和排队的输入都处理完之后，出错或按 Escape 也会触发），把原生 session id、一个随机 turn id、是否中止、最后一条助手消息的停止原因和最后一次输入的文本交给 `__turn-hook`，后者只留下输入的摘要。扩展会等 hook 跑完（最多 2 秒），这期间输入的 prompt 由 Pi 推迟处理，所以事件通常在下一次运行开始前写好；写入超过这个上限时仍可能落在它之后。Vibe 的 launch 和 resume 传 `--add-dir .ahelpa/<id>/vibe-hook`，这个目录里只有 `.vibe/hooks.toml`，内含一条只匹配主 agent 的 `post_agent` hook；它的 payload 只有会话，没有输入也没有回合标识，所以 Vibe 的事件只叫醒 daemon，driver 不开 `turnHooks`。agy 的 launch 和 resume 传 `--add-dir .ahelpa/<id>/agy-hook`，这个目录里只有 `.agents/hooks.json`，内含一个 `Stop` handler：打印 `{}`（没有 `decision`，回合照常结束）并转交 payload；agy 在 agent 循环里同步运行它。`__turn-hook` 保留会话 id、一个随机 turn id（agy 的 `executionNum` 每个回合都是 0）和 `lastUserInput` 的摘要；`fullyIdle: false` 的 Stop 直接丢弃（后台任务还在跑，结束后 agy 会自己接着这个回合）；`ERROR` 和 `USER_CANCELED` 记为 `stop_failure`。和 Vibe 一样，agy 的事件只叫醒 daemon，driver 不开 `turnHooks`：agy 会跑完所有 `Stop` handler，排在 ahelpa 之后的项目或插件 handler 可能回答 `continue`，让循环接着跑。它们都通过隐藏命令 `__turn-hook`（和 daemon 循环一样，是 `src/cli.ts` 在命令契约之前直接处理的进程入口）再次调用正在运行的 ahelpa runtime，把元数据追加到 `.ahelpa/<id>/turns.log`。stop、失败或回合完成事件还会往 daemon 的唤醒管道（`~/.ahelpa/daemon.wake`）写一行，daemon 约 250 毫秒后就去读屏，不用等下一次 3 秒轮询。这次额外的刷新只认暗号：安静计数、提醒、hook 结算和失败重试的退避都仍按轮询的节奏走，所以唤醒不会压短别的 helper 的「没有暗号」兜底；不管来多少 hook，完整轮询仍是每 3 秒一次。管道必须是 FIFO 且不是链接才会用；daemon 当时没在管道上等，这次写入就丢弃，照常由轮询兜底。Codex 用首个包含任务投递指令的通知绑定主 thread，忽略其他 thread，包括后台标题生成。原生 resume 直接绑定已记录的 thread token，普通 follow-up 无需重复任务投递指令也能通知。

首次绑定 Codex thread 前，writer 在 `CODEX_HOME`（默认 `~/.codex`）下有限查找 `session_meta.source`，拒绝已确认的子代理通知。它按 UUIDv7 创建时间及其后四秒的本地时间尝试五个精确 rollout 文件名，不扫描目录，最多解析首行的 64 KiB。元数据缺失或格式不支持时保留首个通知绑定的原有行为；原生 resume 使用显式 thread token。

下一次刷新收到有效事件、本轮尚无暗号时：已有 summary 且 composer 可接收输入，则立即执行 completion nudge。收到当前回合的有效 Stop 后，Claude 使用专用 readiness 检查：历史 `⏺` bullet 不再代表仍在工作，但最下方 column-0 composer 必须为空，且不能有活跃 spinner、中断提示或信任／权限／提问菜单。Codex 收到有效且 thread 已核实的 `agent-turn-complete` 后同理（rollout 元数据表明它是主 thread，或由 ahelpa 在 resume 时绑定）：`• Ran` 这类工作行只是历史，只有实时 spinner（`Working (…)`）、中断提示，或菜单、提问、信任、更新界面才会挡住 nudge，也只有 spinner 会让事件继续待处理。fail-open 事件（rollout 元数据不可用）仍用原有检测：它可能来自子代理，而主 thread 还在流式输出回复，Codex 流式输出时不显示 spinner。（经 `resume_agent` 恢复、最初由 CLI 创建的 thread 作为子代理时仍记录 `source: "cli"`；若它的事件先到且带任务输入，可能向仍在流式输出的主 thread 发出一次 nudge。）没有 hook 证据时，原有活动检测不变；两种 Codex 输入检测还都会拒绝 free-form 提问界面，识别依据是最后一个 `›` 行下方的中断或提交提示。Stop 早于输入就绪时保留待处理事件；持续空闲的菜单仍使用四次 poll 的兜底。没有 summary，或收到 `StopFailure`（Pi 是回合被中止或停止原因为 `error`），立即进入 `needs_attention`，失败类型记入日志。Hook 不代表成功。SQLite 可空字段 `turn_hook_offset` 和 row-version 条件更新避免重启重放及并发 monitor 重复处理；每次发送 launch 指令、host `send`／`task` 或两条 completion-nudge 分支的消息前，都通过 row-version 条件更新登记 `turn_started_at`、输入摘要及摘要历史。允许投递重叠；登记的条件更新失败，或发送失败时已有另一条登记，会在 SQLite 中把当前回合标为归属不明确。该回合的结束事件会被忽略，使用无活动兜底，避免一条投递的延迟事件结束另一条投递。SQLite 保存每条在途投递的 generation 和开始时间；投递成功或失败后，只移除自己的条目。只有没有其他在途投递时，新登记才会清除重叠造成的歧义。登记时会丢弃超过五分钟的条目，避免发送进程崩溃后永久停用快速路径；该界限超过约 88 秒的 driver 启动轮询预算和 180 秒的 launch lease。迟到成功的 host send 或 task 若发现当前状态为 `needs_attention` 或 `error`，会经 driver 确认本次提交，并按原有状态／版本条件恢复监控。发送成功只确认本次投递；记录已为 running 不能确认它。Claude 将 Stop 与原生 session 及 `prompt_id` 相同的 `UserPromptSubmit` 事件关联，其输入摘要必须匹配本次提交。Codex 要求已绑定主 thread 上最后一条 `input-messages` 的摘要匹配。Pi 的事件必须带着这个摘要，取自扩展看到的最后一次输入；不带摘要的事件只叫醒 daemon，不参与裁决。输入规范化会去除首尾空白，并把 CRLF／CR 转为 LF，Claude prompt 事件还会移除完整配对的 `<pasted_content>` 外层标记；部分或混合粘贴布局保留无活动兜底。会话记录还保留已提交摘要的历史；重复提交规范化后相同的输入时，摘要无法区分延迟旧回合，因此保守地使用无活动兜底。无法归属的事件记录为 ignored，仍保留无活动兜底。没有通知时（中断、不支持的 CLI、Kimi）以及 Vibe 和 agy 只用于叫醒的事件，保留原有无活动判断。

**Inline refresh**：daemon 未运行时，`wait`、`check`、`status`、`mail` 会在返回或投递邮件前执行同样的刷新逻辑。此时 `wait` 每秒读一次屏，但只按 daemon 的 3 秒节拍做完整刷新；其间的读屏只认暗号，所以没有 daemon 时，安静屏幕兜底和 attention 确认都不会变短。短任务不依赖常驻 daemon。tmux 的权限或连接错误不代表会话死亡，monitor 会保留状态并重试。`clean` 会保留已预留的启动记录，并在清理孤立运行文件前检查终端是否存活。

**进程管理**：PID 文件为 `~/.ahelpa/daemon.pid`，轮转诊断日志为 `~/.ahelpa/daemon.log`。分离运行的 daemon 把 stdout/stderr 写到独立的 `~/.ahelpa/daemon.stderr.log`，避免诊断日志轮转后，仍打开的崩溃输出文件被删除。该文件暂不设大小上限，只接收崩溃输出。没有 supervisor 在 daemon 崩溃后立即重启它。下一次 launch 或 resume 在 PID 存活检查认定 daemon 已停止时启动它；未检测到 daemon 时，`wait`、`check`、`status`、`mail` 使用 inline refresh。

## Drivers

### 2026-10-02 上游接口调研

| 官方资料 | 对 ahelpa 的启示 |
| --- | --- |
| [Codex App Server](https://learn.chatgpt.com/docs/app-server) | 结构化回合事件区分成功、失败与中断；部分接口需要显式开启实验能力。后续 driver 应优先使用稳定生命周期方法与原生 thread ID。 |
| [Kimi ACP](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp) 与 [Wire](https://moonshotai.github.io/kimi-cli/en/customization/wire-mode.html) | 双向 JSON-RPC 可减少终端解析。选择传输方式前，应探测本机 CLI 的协议能力；不同 Kimi 发行版的文档可能存在差异。 |
| [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup) | 原生恢复前必须确认 `loadSession` 能力，而不能默认所有 agent 均支持。 |
| [Claude hooks](https://code.claude.com/docs/en/hooks) | `Stop`、`StopFailure` 和 `SessionEnd` 是不同生命周期事件；一轮回复结束本身不能证明任务成功。 |

这些结构化传输方式不用作 helper 的传输层。自 2026-11-07 起，每个 helper 都在 tmux 里跑厂商自己的交互式 TUI，经 `send-keys` 输入，以屏幕上的暗号判定结果；Claude 的 `Stop` 这类 hook 只用来加快识别回合结束。2026-10-30 至 2026-11-07 期间，Pi、agy、Vibe 用过内部结构化桥接，后来被替换，因为人 attach 到 pane 上既看不见也没法引导 agent。规则、理由和这段经过见 [Helper 后端](backends.md#怎么接)。

### 当前终端驱动

Driver 可选的 `launchProfiles` 定义支持的角色及其默认模型/effort。`launch-profiles.ts` 在启动规划时解析一次角色和显式覆盖参数，最终值随 session 存储并返回 host。Claude 支持默认 `advisor`、`worker` 和 `reviewer`；Codex 与 Pi 支持默认 `worker` 和 `reviewer`；Kimi Code 保持既有配置，不设置角色。角色选择默认值及 reviewer 任务合同，不改变权限。Resume 直接使用记录中的设置，包括旧记录中的未知值，不重新套用当前启动预设。

Driver 封装不同 agent CLI 的终端交互差异，使 launch orchestration 保持通用。

| 职责 | 示例 |
| --- | --- |
| Session prefix | `claude`、`codex`、`kimi-code`、`deepseek-pi`、`gemini`、`mistral`、`deepseek`、`glm`、`kimi`、`minimax`、`devin`、`grok` |
| Launch command | `claude --dangerously-skip-permissions --verbose`、`codex --dangerously-bypass-approvals-and-sandbox`、`KIMI_CODE_NO_AUTO_UPDATE=1 kimi --auto` |
| 任务前准备 | 等待 CLI ready，处理 trust prompt |
| 提交后处理 | 必要时补 Enter；捕获新创建的原生 session ID |
| 状态检测 | 使用 `src/drivers/sentinels.ts` 的公共暗号匹配，由各 driver 限定在屏幕上的当前回合 |

注册表的名字目录是唯一数据来源：对外名字和小名指向内部 harness ID 加启动 profile，数据库只存 harness ID。`claude` 对应 `claude-code`，`gemini` 对应 `agy`，`kimi-code` 对应 `kimi`，`mistral` 和 `deepseek` 对应 `vibe`，`deepseek-pi`、`glm`、`kimi` 和 `minimax` 对应 `pi`，`devin` 对应 `devin`，`grok` 对应 `grok`。2026-11-22 起对外名字 `kimi` 从 Kimi Code CLI（现名 `kimi-code`）改指 Pi；已存的 Kimi Code 记录仍是 harness ID `kimi`，照旧用 Kimi Code 恢复。新会话前缀使用对外名字；resume 按存储的 harness ID、model 和 effort 恢复，并沿用旧会话前缀。旧记录不迁移。DeepSeek 的完整模型定义按会话写入 agent TOML，有无 effort 都会写。

当前支持 `claude`、`codex`、`kimi-code`、`deepseek-pi`、`gemini`、`mistral`、`deepseek`、`glm`、`kimi`、`minimax`、`devin` 和 `grok`。它们共享任务／结果文件合同及 helper 完成信号，各 driver 负责各自的启动与状态检测。Kimi Code 首次在某个目录启动时，其 driver 会自动选择 **Trust and continue**。Kimi Code 会持久保存该信任，随后可能启动目录中的项目 MCP server。Kimi Code 初始界面没有原生 session ID；第一条任务消息创建 `session_*` ID 后，ahelpa 才会记录它，并通过 `kimi --session <id>` 恢复。

`launch --safe` 会把 safe-mode hint 传给选定 driver，并把它写入 session 状态。原生 resume 会继承该姿态；`resume --safe` 可以升级默认姿态记录，但省略参数不会把 safe 记录降级。Claude Code 会省略 `--dangerously-skip-permissions`；Codex 会使用 `-s workspace-write -a never`，而不是 `--dangerously-bypass-approvals-and-sandbox`；Kimi Code 会用 `--yolo`（Ask When Needed）代替 `--auto`（Never Ask）。Kimi Code 在 safe mode 下仍会自动信任项目目录，因此它的 safe mode 不是 sandbox；Codex 的 "Folder access" 提示在 safe mode 下同样会被应答（见[安全说明](security.md)）。

Kimi Code 会设置 canonical `KIMI_CODE_NO_AUTO_UPDATE=1`，避免 CLI 自更新中断持久 tmux session。它默认不带模型参数启动，使用其 `config.toml` 中的默认模型。launch 时传入的 `--model` 必须与该文件中已配置的完整 alias 精确匹配；如果存在，resume 会沿用它。Kimi Code 不支持 `--effort`，也不支持运行中的 `ahelpa model` 切换。

Kimi Code 打印 `[AHELPA:DONE]` 后，旧 helper 仍在 draining 时 `resume` 会被拒绝。host 可以等待 daemon 回收终端且 `check` 显示 `idle`，也可以显式 `kill` 后再恢复。所有已结算记录都会保留到 `clean`；已完成及旧版 dead 记录只要带有 `agentResumeId` 就可以恢复。`clean` 仅在终端已回收后删除已结算记录及其 resume 元数据；live、draining 和 attention session 会保留。持久性指通过原生 Kimi Code session 在新 tmux session 中重新连接，而不是无限保留原 tmux process。

### Pi、agy、Vibe、Devin、Grok 的 TUI 驱动

它们和上面的 driver 一样在 tmux 里跑厂商的 TUI，结果只从屏幕读。Pi、agy、Vibe 另有回合结束 hook（见上文「回合结束时机信号」；Vibe 和 agy 的只叫醒 daemon）；Devin 和 Grok 没有。原生恢复 id 都取自 CLI 退出时打印的画面，由 daemon 在 draining 期间读取（`resumeTokenAvailableAfterSubmit: false`）。`kill` 立即关掉 tmux，绝不为缺的 id 去取；早先记下的、或 resume 出来的 helper 继承的 id 会保留（原生恢复是可选的，2026-11-08）。进程树归 tmux 管，closure gate 会检查 `kill` 之后 pane 里的进程一个不剩。2026-10-30 至 2026-11-07 期间这三个后端曾走结构化桥接，见 [Helper 后端](backends.md#偏离是怎么发生的)。

- **Pi（`deepseek-pi`、`glm`、`kimi`、`minimax`）。** `pi --tui-mode fullscreen --offline --approve --no-extensions --no-mcp -e .ahelpa/<id>/pi-turn-hook.mjs`，外加 `--model` 和 `--thinking`（由 `--effort` 传入）。`--approve` 只在本次运行信任项目文件。Pi 的用户消息在纯文本抓屏里没有任何文字标记，所以只有暗号是对话记录最后一行、编辑框边框上没有转圈时，回合才结算。Pi 放弃的回合（` Error: <状态码>: …`）或按 Esc 中止的回合结算为 `needs_attention`，原因只由状态码生成（过载、限流、认证失败、余额不足）。启动时页脚必须显示请求的模型和 thinking 级别，因为 Pi 会静默降级不支持的级别。`/quit` 退出；恢复用 `pi --session <uuid>`。在 CC-Switch 中配置并同步到 Pi 后，默认 `cc-switch-deep-seek/deepseek-flash`／`high`。同一个 driver 也服务 `glm`：走 OpenCode Go 套餐和本地 magpie 网关，默认 `magpie/opencode-go/glm-5.3`／`high`；`kimi`（`magpie/opencode-go/kimi-k3.1-pro`／`high`）和 `minimax`（`magpie/opencode-go/minimax-m4`／`high`）走同一个套餐和网关。见 [Pi 说明](../../skill/references/pi.md)。
- **agy（`gemini`）。** `AGY_CLI_DISABLE_AUTO_UPDATE=true agy --dangerously-skip-permissions --settings '{"trustedWorkspaces":[…]}' --add-dir .ahelpa/<id>/agy-hook`，外加 `--conversation`、`--model`、`--effort`。这份设置只在本次会话信任工作目录（字面路径和真实路径）。当前回合（分隔线下的 `> …` 回显）出现暗号，并且既看不到带 `esc to cancel` 的盲文转圈、也看不到后台任务计数（`N task(s)`）时，回合结算；agy 会把耗时命令转成后台任务，结束后自己接着跑。出现信任对话框或未知的 conversation id，启动或恢复直接失败。`/exit` 退出并打印 `agy --conversation=<id>`。默认 `gemini-4-neon`／`medium`。见 [agy 说明](../../skill/references/agy.md)。
- **Devin（`devin`）。** `devin --process-model in-process --permission-mode dangerous --respect-workspace-trust false --model <family>-<effort>`，resume 时外加 `-r <name>`。它没有回合结束 hook：最新 `❭ …` 回显之后是暗号、且没有 `(esc twice to interrupt)` 状态行时，回合才结算。出现对话框时屏幕上没有 column-0 composer，落入无活动兜底。Devin 把每个工具跑在它自己独立的会话里，所以关掉 tmux 并不会停掉正在运行的工具；文档规定的回合中途 kill 方法是先 `interrupt`（一次 `C-c`），closure gate 检查的也是这条路径，而不是裸 `kill`。`/exit` 打印 `devin -r <name>`；未知名称会开一个新会话，所以 resume 要求屏幕上还有此前的回合。启动错误（`Error: Unknown model`、`Error: Upgrade to Pro…`）以 devin 自己的报错信息让 launch 失败。见 [Devin 说明](../../skill/references/devin.md)。
- **Grok Build（`grok`）。** `GROK_DISABLE_AUTOUPDATER=1 GROK_SHARED_DAEMON=0 GROK_FOLDER_TRUST=0 grok --minimal --always-approve`，resume 时外加 `--resume <uuid>`。这些变量为本进程关掉更新器，给窗口一个随 pane 一起结束的自己的后台服务，并为本进程关掉文件夹信任（不保存任何内容）。模型和 effort 经 `GROK_CONFIG` 覆盖作为本会话的默认值传入，因为 `--model` 和 `--reasoning-effort` 会把选择保存进用户的 `~/.grok/config.toml`；启动时会核对页脚的模型标签和 effort。`--minimal` 把对话写进滚动缓冲区；默认的全屏视图会把最新消息钉住，在 24 行的 pane 里没有地方放回复。它没有回合结束 hook：暗号出现在最新的 `❯ …` 回显之后、且 composer 上方的状态行没有转圈时，回合才结算。出现对话框时页脚上方没有 composer，落入无活动兜底。退出时它打印 `grok --minimal --resume <uuid>`；关掉 tmux 会停掉它的 shell 工具和 MCP server。
- **Vibe（`mistral` / `deepseek`）。** pane 先写会话 agent 文件 `ahelpa-helper.toml`（权限 0600，DeepSeek 带完整模型定义），再以指向交接目录的 `VIBE_AGENT_PATHS` 启动 `vibe --trust --auto-approve --agent ahelpa-helper --add-dir .ahelpa/<id>/vibe-hook`，并关闭自动更新和更新检查；从不写 `~/.vibe`。就绪要等输入框持续显示 `· ahelpa helper · auto approve` 满 1.5 秒，因为登录框可能在输入框画出后紧接着取代它；出现登录框时启动会停下并说明原因，ahelpa 绝不代为操作。最新回合里的暗号出现在最后一个转圈行之后，回合才结算；`invalid_model` 错误结算为 `needs_attention` 并附订阅提示。`/exit` 退出并打印 `vibe --resume <id>`。见 [Vibe 说明](../../skill/references/vibe.md)。

## Nesting

Helper 可以继续启动自己的 helper，形成 session lineage。每个 child session 会记录 parent ID，但 owner 权限不传递：host 只能控制自己直接启动的 session。

Launch 和 resume 在同一个 SQLite immediate transaction 中检查实际调用方和递归限制，并预留新 session，然后才产生外部副作用。并发调用方不能同时占用最后一个名额。限制如下：

| 限制 | 默认值 | 覆盖方式 | 防止什么 |
| --- | --- | --- | --- |
| 链的深度 | 4 | `AHELPA_MAX_NESTING_DEPTH` | helper 不断向下委派 |
| 一棵树中的活跃 session 数（根 helper 及其全部后代，计入 `running`、`draining`、`needs_attention`） | 8 | `AHELPA_MAX_ACTIVE_PER_TREE` | helper 在合法深度上横向无限展开 |
| 从 `reviewer` 调用方发起 launch 或 resume | 拒绝 | 无 | 只读的 review hand 借他人之手修改，或让作者的推理进入 review |

Host 每次直接 launch 都创建独立的 helper tree；不会对 host 的不同 root 合并计数。`clean` 保留本轮所有存留 session 所需的 parent 和 resume 祖先，包括启动预留、running/draining/attention session，以及仍有终端的已结算 idle/error session。这也覆盖结算时 idle 转为 draining 的窗口，避免清理拆散树配额。后代结算、终端退出后，这些记录才可删除。Resume 保留原 parent，不会降低记录深度；实际调用方更深时，可以提高该深度。被恢复的 root 通过现有 `resumed_from` 关联留在原树中。两个限制值都会导出到每个 helper 的环境变量中。

实际调用方由 `AHELPA_PARENT_ID` 对应的现存 SQLite session 确定，不受显式 `--parent` 覆盖。Reviewer 调用方一律拒绝；helper 的 `--parent` 必须留在自己的树内，深度检查同时覆盖实际调用方和指定 parent。Host 调用方仍可指定任意 parent 追踪 ID。Job 独立于树：显式 `--job` 优先于 `--after` session 保存的 job，再优先于实际调用方保存的 job；host shell 的 `AHELPA_JOB_ID` 不作为继承来源。

## Archives

Session settle 时，最终快照会保存到 `~/.ahelpa/archive/<session-id>/`。这样 tmux session 清理后，`logs` 仍能读取输出。Archive 由 daemon 或 inline refresh 在 settlement 中写入，显式 `kill` 也会在终止终端前写入；不会自动裁剪。结算提交之后，`ask.md`、`task.md`、`summary.md` 拷到快照旁边（draining 结束和 `kill` 时再拷一次），任务和结果因此比结果目录活得久；目录走了以后，`--after` 和 `resume` 读这些副本。

## 现场的去留

helper 的结果目录、scratch 和 `--worktree` 都是干活的现场；`src/workspace.ts` 在活交出去以后让它们走，活跃会话的东西一概不碰。这些步骤都在结算事务之外，撤销不了结算。

- **scratch** 在 helper 做完时删除：结算为 `dead`、`kill`，或 `idle` 之后 draining 结束。
- **worktree 锁。** `src/worktree-lock.ts` 在 launch 和 resume 时，于 worktree 存在之后、helper 启动之前给 linked worktree 上锁（`git worktree lock --reason "ahelpa <id> running"`）；已经有锁就报告并原样留着。结算为 `idle` 或 `dead`、`kill`、draining 结束时解锁；`error` 和 `needs_attention` 保留，因为 helper 还可能继续。launch 或 resume 失败时先解锁再删 worktree，因为 git 不删上了锁的。只解原因是本会话的锁；每次上锁、解锁都是 5 秒不答就杀掉的 `git` 命令，解锁失败不抛错。
- **`--worktree`**（`<project>-worktrees/<id>`，分支 `ahelpa/<id>`；host 用 `--project` 传进来的从不碰）在这些条件下走：helper 做完了，没有别的会话在里面干活（数据库里活跃、正在 launch，或终端还在），没上锁、git 没有为它保存 submodule 仓库（`<gitdir>/modules`，和 git 自己的规则一样）、没有未提交的改动，且 `git rev-list HEAD --not --exclude=ahelpa/<id> --branches --remotes` 为空，即每个提交都推过或合并了。先拿掉 ahelpa 自己指向主 checkout 结果的链接，把目录（连同被忽略的文件）改名为 `ahelpa-worktree-<id>-<时间>` 交给废纸篓命令，之后才用 `git worktree remove` 抹掉 git 对这个已不在的 worktree 的记录（`.git/worktrees/<id>` 下它的 index 和 HEAD 日志）；文件都在废纸篓里，分支保留。废纸篓这一步失败，目录和链接都放回。解锁时若还有别的会话在这个 worktree 里（resume 出来的 helper 会复用它），锁交给那个会话。
- **结果目录。** 会话结算为 `idle` 或 `dead` 之后，daemon 安排一遍后台回收，看项目的 `.ahelpa/`（每个项目同时最多一遍；daemon 自己退出时等在途的做完，被停掉时可能留下一个改了名、留在原处的目录，该项目的下一遍回收按同样的检查把它交给废纸篓；daemon 之外的结算不安排）。归档快照说会话结束已超过一天、数据库和 tmux 里都不活跃、没有未结束的会话还要读它（运行中、正在 launch 或等 host 处理的会话的 `afterId`、`resumedFrom`）、里面没有 `KEEP` 文件的目录，先把 `ask.md`、`task.md`、`summary.md` 再拷进 archive；拷完逐字节一致（且至少有一个）的，改名为 `ahelpa-reclaimed-<id>-<时间>` 后交给平台的废纸篓命令，失败就改回原名并结束这一遍。每遍最多 20 个目录、最多 10 秒。这个行为之前的目录也这样补存副本。只考虑本运行时归档过的会话，`.ahelpa/` 里别的东西从不碰；除非 git 明确说不是仓库、或 `.ahelpa/` 下什么都没跟踪，整个项目跳过。git 运行时不带调用方的 `GIT_*` 变量。`clean` 对它删掉的记录所在的项目跑同样一遍，并解开这些记录的锁、删掉 scratch。这一遍还会再试着收项目里做完的 worktree。

保留的 SQLite 记录提供 owner 校验和 resume 设置。运行 `clean` 删除记录后，该 session 的带 token 的 `logs`、`resume` 调用不再可用；archive 仍留在磁盘上，过期的结果目录进废纸篓（见「现场的去留」）。

## 模块地图

| 模块 | 职责 |
| --- | --- |
| `cli.ts` | 进程入口：打开 DB、调用 `runCli`、返回 exit code |
| `command-contract.ts` | 命令注册：usage、flag schema、handler、dispatch |
| `commands/launch.ts` | Launch orchestration：plan + execute |
| `commands/wait.ts` | Wait orchestration：FIFO block、timeout、multi-session |
| `commands/session-ops.ts` | 已有 session 的操作 |
| `commands/peer-mail.ts` | 有界 peer 投递、inbox 列表和已读标记 |
| `daemon.ts` | 后台 monitor：poll loop、inline refresh、进程管理 |
| `settle.ts` | 原子 settlement：更新 DB、archive、notify、cleanup |
| `session-lifecycle.ts` | 状态 enum 和 capture-to-status 映射 |
| `session-access.ts` | Owner token 校验和 session lookup |
| `file-handoff.ts` | 任务/结果路径规划和 helper 指令生成 |
| `wakeup.ts` | FIFO 唤醒协议 |
| `fifo.ts` | 命名管道原语 |
| `nesting.ts` | Lineage 和 depth 校验 |
| `runtime-layout.ts` | 文件系统路径约定 |
| `tmux.ts` | tmux 命令封装 |
| `archive.ts` | Archive 读写，以及会话任务和结果的归档副本 |
| `workspace.ts` | 删 scratch、收 `--worktree`、回收过期的结果目录 |
| `worktree-lock.ts` | helper 跑着时锁住它的 linked worktree；只解本会话自己的锁 |
| `drivers/sentinels.ts` | 暗号字符串和匹配规则 |
| `drivers/types.ts` | `AgentDriver` 接口 |
| `drivers/registry.ts` | 按 agent type 查找 driver |
| `drivers/claude-code.ts` | Claude Code driver |
| `drivers/codex.ts` | Codex driver |
| `drivers/kimi.ts` | Kimi Code driver |
| `drivers/pi.ts` | Pi driver |
| `drivers/agy.ts` | agy driver |
| `drivers/vibe.ts` | Vibe driver |
