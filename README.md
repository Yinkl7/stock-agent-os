# Stock Agent OS

飞书多机器人 + 本地 Claude Code / Codex 的轻量问答与 CEO 助理派发样例。

## 本地启动

```bash
pnpm install
cp .env.example .env
# 填写已启用机器人的飞书 App ID / App Secret
pnpm run check:config
pnpm dev
```

CEO 助理、股票助手和资讯助手默认启用。暂时只接入 CEO 助理时，将股票助手的 `enabled` 设为 `false`，不需要填写停用机器人的凭证。启动前需在本机安装并登录 `claude` 或 `codex`，配置对应机器人的 `defaultCli`。AI CLI 子进程使用机器人配置的工作目录，这一版以文本问答为主，不提供读取工作目录材料的功能。

## 飞书机器人设置

每个启用的飞书自建应用都需要开启机器人能力，将应用发布到租户，并在飞书客户端将机器人加入群聊。事件与回调的订阅方式选择使用长连接接收事件，添加 `im.message.receive_v1`。至少申请以下权限并完成应用发布 / 权限审批。

- `im:message.group_at_msg:readonly` 接收群聊中 @ 机器人的消息
- `im:message:send_as_bot` 以机器人身份回复消息

第一版只接受群聊中的纯文本 @ 消息。为每个 bot 使用独立 App ID 和 App Secret。同一个 Node 进程运行配置中的多个 WebSocket 连接。

## 添加机器人

1. 按 `.env.example` 命名约定，在本机 `.env` 添加新应用凭证。
2. 在 `config/bots.json` 的 `bots` 数组增加角色。设置唯一 `id`、凭证环境变量名、`defaultCli`、独立 `workspace`、`role` 和 `systemPrompt`。
3. 若由 CEO 助理派发给新角色，保持 `enabled: true`。进程重启后，角色自动加入可派发团队。
4. 用 `pnpm run check:config` 校验本地配置，随后重启服务。`pnpm dev` 会在 `.env` 或 `config/*.json` 改变时自动重启，中断正在执行的任务。

新增角色提示词应限制职责范围，并指明事实核实边界。没有实时数据检索能力的角色不能声称获得最新行情或新闻。

## 派发模型

CEO 助理调用结构化 `dispatch_task` 输出，由本地进程将任务直接交给目标机器人的 AI CLI。它不依赖飞书机器人之间传消息，也不要求成员 bot 收到内部派发事件。成员结果在当前进程内返回 CEO 助理汇总，最终答复发回最初提问所在会话。成员 bot 被用户直接 @ 时可以独立回答。只有配置中的 `teamLeader` 能派发任务。

## 资讯检索

资讯助手通过本地 MCP 接入 DeepSeek 原生联网工具。公告查询使用 `deepseek_web_search` 搜索候选，再用 `deepseek_read_url` 读取公告正文；公司背景、行业资料等查询使用 Claude CLI 内置 `WebSearch`。检索词会交给模型和搜索服务，请勿提供敏感信息。

- @资讯助手 查询甲公司主营业务和行业背景，附来源。
- @CEO助理 列出甲公司最近 5 条公告。
- @CEO助理 检索甲公司最近公告并分析对经营的影响。

默认以提问接收时刻为截止，按北京时间筛选本次可确认的最近 10 条，包含当天已发布内容。可以指定日期范围、条数和时区。基础材料按相关性和来源质量整理。联合研判仅将本次任务的报告交给股票助手，由 CEO 汇总并附上原始链接。

程序核对搜索工具调用和正文读取结果。公告仅依据成功读取的正文摘要、标题、日期与原始链接整理。搜索时间取首次观察到搜索工具调用的时刻。发布时间优先使用正文读取结果，交易所公告 PDF 也可从官方披露路径识别日期。无法确认发布时间的资料单列补充。结果不保证覆盖全网。工具未调用、检索失败或读取证据缺失时，卡片会说明原因。

## 安全与限制

- CLI 通过参数数组启动，不经过 shell，并通过 stdin 接收用户文本。
- AI 返回受 JSON Schema 限制的 `reply` 或 `dispatch_task` 指令，本地程序再次校验字段和目标 bot。
- 子进程启动时剔除飞书凭证、配置路径和 `CLAUDECODE`。用户机器的 CLI 自身登录授权仍供该 CLI 使用。
- Claude 仅为启用的 `news-assistant` 开放 `WebSearch` 及本地 MCP 的 DeepSeek 搜索和阅读工具。其他角色使用 `--tools ""` 和空 MCP 列表。均禁用 hooks 和 slash commands，并使用非交互权限模式。
- Codex 使用只读沙箱，并关闭 shell、Web Search、Apps、插件和多 Agent 等功能。通过 `--ignore-user-config` 跳过用户 `config.toml`，仍读取本机登录授权。自定义 provider 配置不会自动加载。CLI 参数随本机版本变化，升级后应检查启动是否正常。
- 不启用会话恢复或持久化，不跨请求共享对话历史。一个任务最多派发 3 次，最多同时处理 4 个外部任务，每个 CLI 调用默认 600 秒（10 分钟）超时，输出限制 2 MB。
- AI 调用期间会把问题文本交给所选本地 CLI 当前配置的模型服务。按该 CLI 的登录与数据使用设置处理数据。
- 此项目不提供实时行情或投资建议。AI 可能出错，不能将输出作为投资决策依据。

## 测试

```bash
pnpm test
pnpm run typecheck
```

## 验证范围和试用

自动化测试使用合成凭证、假飞书传输和真实启动的假 CLI 子进程，覆盖完整派发及汇总链路。未使用真实飞书凭证连接服务。实现时核对过本机 Claude Code `2.1.61` 和 Codex CLI `0.177.4` 的命令行参数，并通过真实 DeepSeek API 和本地 Claude CLI 验证过五洲新春公告搜索与阅读链路。

服务启动会为已启用机器人创建工作目录，并等待所有连接就绪。如果任一已启用机器人启动失败，会关闭已有连接并退出，避免 CEO 派发到未就绪的成员。

可以先发送以下群聊文本验证基本问答。

```text
@CEO助理 你好，请介绍你的职责。
```

再明确要求派发，验证成员执行与 CEO 汇总。

```text
@CEO助理 请把“解释市盈率的含义及使用局限”派发给 stock-assistant，收到结果后帮我汇总。
```

也可以直接提问成员机器人。

```text
@股票助手 什么是市净率？
```

在飞书界面通过成员选择器实际 @ 机器人，直接粘贴上述文本中的名称无法生成真实提及。

任务记录与消息去重仅保存在内存，重启后清空。一次用户消息构成独立任务，后续消息不会自动携带上一条问题的上下文。多个任务并行时以任务编号区分。

此版本没有额外的用户白名单，能在机器人所在群中 @ 它的用户可以触发本机 CLI 和模型调用。试用时请将应用可用范围和群成员限制为可信人员，避免意外消耗额度。

## 配置字段

| 字段 | 含义 |
| --- | --- |
| `teamLeader` | 唯一有权派发任务的已启用机器人 id |
| `maxDispatches` | 一个用户任务内允许的总派发次数，默认 3，可设置为 1–8 |
| `cliTimeoutMs` | 每次 CLI 调用的超时毫秒数，默认 120000，可设置为 1000–600000 |
| `bots[].id` | 唯一角色标识，以小写字母或数字开头，可包含连字符和下划线 |
| `bots[].enabled` | 是否启用，默认 true。停用角色不读取其凭证 |
| `bots[].appIdEnv` / `appSecretEnv` | 本地环境变量名称 |
| `bots[].defaultCli` | `claude` 或 `codex`，按角色分别选择 |
| `bots[].workspace` | 独立工作目录，相对路径以项目根目录为准，启动时自动创建 |
| `bots[].role` | CEO 选择派发成员时看到的职责说明 |
| `bots[].systemPrompt` | 该角色的行为要求，属于可信本地配置 |

同一任务的派发依次执行，成员结果由 CEO 再次调用模型汇总。当前版本的 `dispatch_task` 是程序校验的结构化输出指令，未注册独立 MCP 工具服务器。

## 查看发送者 Open ID

当前版本收到飞书事件时会打印不含消息正文的诊断信息，例如：

```text
[飞书事件] sender_open_id=ou_xxx sender_type=user chat_id=oc_xxx message_id=om_xxx message_type=text mentioned_current_bot=true
```

其中 `sender_open_id` 就是发送者的 Open ID。机器人启动后，在群里真实 @ 任一已启用机器人并发送消息，终端会打印这一行。`mentioned_current_bot=true` 表示本条事件确实 @ 了当前连接的机器人。消息正文不会写入这条诊断日志。
