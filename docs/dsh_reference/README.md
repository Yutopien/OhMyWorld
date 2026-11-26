# DeepSeek Harness (DSH) 核心架构文档索引

> 📌 **核心指引**：针对多智能体独立交互系统插件的开发，已将全量 307 个模块包按 **强相关（38个）**、**弱相关（83个）**、**不相关（186个）** 进行了详尽分类与用途标注，请优先查阅：**[👉 模块文档相关性分类全览 (CLASSIFICATION.md)](CLASSIFICATION.md)**。

本文档库自动提取自 DSH 桌面端底层运行环境（`app.asar`），共包含 307 个模块包的官方完整中文文档及架构说明，专用于指导多智能体插件及扩展功能的研发。

## 微内核与框架底座 (Core & Microkernel)

| 模块包名 | 中文说明 | 核心文档链接 |
|---|---|---|
| `cordis` |  | [README.md](packages/cordis/README.md) |
| `cordis-plugin-loader` |  | [README.md](packages/cordis-plugin-loader/README.md) |
| `cordis-plugin-group` |  | [README.md](packages/cordis-plugin-group/README.md) |
| `cosmokit` |  | [README.md](packages/cosmokit/README.md) |
| `schemastery` |  | [README.md](packages/schemastery/README.md) |
| `dsh-base` | 共享的 dsh 核心：为每个 dsh --profile 表层提供模型访问、工具、持久会话与安全默认值，供用户组合或定制 profile。 | [README.zh.md](packages/dsh-base/README.zh.md) |
| `dsh-scope` | 面向插件作者与维护者的作用域注册库，用于构建按 agent（智能体）或按分组隔离贡献的注册表或事件接口。 | [README.zh.md](packages/dsh-scope/README.zh.md) |
| `dsh` |  | [README.zh.md](packages/dsh/README.zh.md) |
| `dsh-app-boot` | dsh profile 与临时 Python SDK 运行时的共享 Loader 启动支持：环境层、patch、诊断与配置预览。 | [README.zh.md](packages/dsh-app-boot/README.zh.md) |
| `dsh-cmdline` | dsh app bin 的应用自有命令行：应用从启动器剩余参数中解析自己的 flag、--help 与退出行为。 | [README.zh.md](packages/dsh-cmdline/README.zh.md) |

## 智能体生命周期与执行驱动 (Agent & Loop)

| 模块包名 | 中文说明 | 核心文档链接 |
|---|---|---|
| `dsh-agent` | 面向插件、UI 与编排器的 Agent 句柄、实时注册表、进程本地发起方作用域，以及 agent/* 事件词汇。 | [README.zh.md](packages/dsh-agent/README.zh.md) |
| `dsh-agent-loop` | 面向用户与维护者的默认 agent（智能体）驱动器说明，用于选择、配置或调试 agent 的创建方式以及轮次与步骤的运行方式。 | [README.zh.md](packages/dsh-agent-loop/README.zh.md) |
| `dsh-agent-default-model` | 面向用户与维护者的部署默认模型选择说明，用于选择、配置或调试新创建的 agent（智能体）初始使用哪个模型。 | [README.zh.md](packages/dsh-agent-default-model/README.zh.md) |
| `dsh-agent-instructions` | 面向用户与维护者的工作区指令上下文说明，用于启用、设置预算或排查 AGENTS.md/CLAUDE.md 的加载与刷新。 | [README.zh.md](packages/dsh-agent-instructions/README.zh.md) |
| `dsh-agent-preset` | 在普通 Cordis YAML 中定义 Agent 的子插件列表。可同时声明多个 preset，由会话选择。声明会提前加载，修改只影响之后创建的 Agent。 | [README.zh.md](packages/dsh-agent-preset/README.zh.md) |
| `dsh-agent-preset-registry` | 通过声明式 preset 选择 Agent 的工具、提示词和技能。同一进程可以运行多种组合。配置失败会显示在列表中；现有 Agent 保留已经使用的组合。 | [README.zh.md](packages/dsh-agent-preset-registry/README.zh.md) |
| `dsh-system-prompt` | 面向用户与维护者的系统提示词组装说明，用于添加提示词段、变量、工具 schema 来源或配置面向模型的提示词。 | [README.zh.md](packages/dsh-system-prompt/README.zh.md) |
| `dsh-persona` | preset 挂载的可组装人设行，让单个 agent 拥有自己的系统提示词人设，供配置或排查它的用户与维护者阅读。 | [README.zh.md](packages/dsh-persona/README.zh.md) |

## 多智能体与协同编排 (Multi-Agent & Teams)

| 模块包名 | 中文说明 | 核心文档链接 |
|---|---|---|
| `dsh-experimental-agent-team` | 在实验性 Team 组合中运行具名 teammate，使用直接 inbox 消息和持久共享任务板。 | [README.zh.md](packages/dsh-experimental-agent-team/README.zh.md) |
| `dsh-experimental-tool-agent-team` | 九个让模型创建、发消息与协调 teammate 的工具，供挂载实验性 Team 插件的组合使用。 | [README.zh.md](packages/dsh-experimental-tool-agent-team/README.zh.md) |
| `dsh-subagent` | 面向用户与维护者的 subagent 委派 seam，用于选择提供方后端、组装委派工具或排查子 agent（智能体）运行问题。 | [README.zh.md](packages/dsh-subagent/README.zh.md) |
| `dsh-subagent-fork-in-process` | 面向用户与维护者的进程内 fork subagent 后端说明，用于选择、配置或排查以父级已完成轮次作初始内容的子 agent（智能体）。 | [README.zh.md](packages/dsh-subagent-fork-in-process/README.zh.md) |
| `dsh-subagent-spawn-in-process` | 面向用户与维护者的进程内 spawn subagent 后端说明，用于选择、配置或排查全新子级委派。 | [README.zh.md](packages/dsh-subagent-spawn-in-process/README.zh.md) |
| `dsh-tool-subagent` | 面向模型的 subagent 委派工具，供用户与维护者配置、组合或排查基于 subagent 提供方的委派。 | [README.zh.md](packages/dsh-tool-subagent/README.zh.md) |
| `dsh-tool-subagent-control` | 供用户与维护者在组合或调试可继续子级控制功能时使用的全局 send_message、interrupt_agent 与 list_agents 工具。 | [README.zh.md](packages/dsh-tool-subagent-control/README.zh.md) |
| `dsh-workflow` | 工作流编排能力：运行由模型编写的、扇出 subagent 的脚本，供选择或构建在 ctx.workflowEngine 之上的用户与维护者阅读。 | [README.zh.md](packages/dsh-workflow/README.zh.md) |
| `dsh-workflow-ptc` | 通过共享的沙箱化 PTC Node 进程运行时执行工作流编排，保留工作流钩子、subagent 路由和调用方拥有的取消能力。 | [README.zh.md](packages/dsh-workflow-ptc/README.zh.md) |

## 工具注册与执行沙箱 (Tools & Sandbox)

| 模块包名 | 中文说明 | 核心文档链接 |
|---|---|---|
| `dsh-tools` | 面向工具作者与维护者的工具注册表与执行流水线说明，用于注册、限制、呈现或调试面向模型的工具。 | [README.zh.md](packages/dsh-tools/README.zh.md) |
| `dsh-tool-cordis` | 为开发和配置已安装 Harness 插件的 agent 提供只读运行时 API 查询。 | [README.zh.md](packages/dsh-tool-cordis/README.zh.md) |
| `dsh-fs` | `ctx.fs` 文件系统服务约定：面向选择或挂载文件系统后端的部署方，以及实现后端的开发者。 | [README.zh.md](packages/dsh-fs/README.zh.md) |
| `dsh-fs-sandbox` | 强制沙箱的 `ctx.fs` 后端：面向把模型文件变更限制在会话工作区内的部署方与维护者。 | [README.zh.md](packages/dsh-fs-sandbox/README.zh.md) |
| `dsh-sandbox` | 面向用户与维护者的进程沙箱服务约定，用于组合、使用或扩展与宿主共享文件系统和内核的子进程限制机制。 | [README.zh.md](packages/dsh-sandbox/README.zh.md) |
| `dsh-tool-fs` | 面向模型的 read、read_image、write 与 edit 工具：供组合或排查 agent 文件系统访问的用户与维护者使用。 | [README.zh.md](packages/dsh-tool-fs/README.zh.md) |
| `dsh-tool-fs-search` | 面向模型的 glob 与 grep 发现工具：供组合或排查 agent（智能体）工作区搜索的用户与维护者使用。 | [README.zh.md](packages/dsh-tool-fs-search/README.zh.md) |
| `dsh-tool-bash` | 面向模型的 bash 工具，供选择、配置或排查一次性命令执行、后台任务与沙箱升权的使用者与维护者阅读。 | [README.zh.md](packages/dsh-tool-bash/README.zh.md) |
| `dsh-tool-pwsh` | 面向模型的 pwsh 工具，供选择、配置或排查 Windows 上一次性 PowerShell 执行、后台任务与沙箱升权的使用者与维护者阅读。 | [README.zh.md](packages/dsh-tool-pwsh/README.zh.md) |
| `dsh-tool-ask-user` | 基于 user-questions seam 的模型侧 ask_user_question 工具；供组合或排查交互式 agent（智能体）表面的用户与维护者阅读。 | [README.zh.md](packages/dsh-tool-ask-user/README.zh.md) |
| `dsh-tool-todo` | 面向 DeepSeek Harness 会话日志的模型侧 todo_write 工具：整表替换、单一会话归属与 todos 投影，供选择、配置或排查该工具的用户与维护者阅读。 | [README.zh.md](packages/dsh-tool-todo/README.zh.md) |
| `dsh-tool-present` | 通过 present 声明交付可访问的文件；配置、Session 归属与源文件打开。 | [README.zh.md](packages/dsh-tool-present/README.zh.md) |

## 技能体系 (Skills)

| 模块包名 | 中文说明 | 核心文档链接 |
|---|---|---|
| `dsh-skill` | skill（技能）提供方注册表，供选择、配置或排查来自任意来源的 skill 如何被合并、解析与加载的用户与维护者阅读。 | [README.zh.md](packages/dsh-skill/README.zh.md) |
| `dsh-skill-filesystem` | 本地文件系统 skill 提供方，供编写本地 skill 或配置项目、自定义与用户 skill 根目录如何被发现与监视的用户与维护者阅读。 | [README.zh.md](packages/dsh-skill-filesystem/README.zh.md) |
| `dsh-tool-skill` | 面向模型的 skill（技能）目录与加载工具，供希望了解 agent（智能体）看到的内容或配置会话 skill 目录的用户与维护者阅读。 | [README.zh.md](packages/dsh-tool-skill/README.zh.md) |
| `dsh-experimental-badge-skill-bundle` | 让 Agent 为文档、PR 等产出添加「powered by dsh」徽章。 | [README.zh.md](packages/dsh-experimental-badge-skill-bundle/README.zh.md) |

## 模型适配与凭据管理 (LLM & Credentials)

| 模块包名 | 中文说明 | 核心文档链接 |
|---|---|---|
| `dsh-llm` | 面向用户与维护者的提供方无关模型调用服务说明：流式发起请求、注册提供方适配器或解析模型元数据。 | [README.zh.md](packages/dsh-llm/README.zh.md) |
| `dsh-llm-retry` | 面向用户与维护者的重试执行器说明：在持久 agent（智能体）步骤边界上配置按提供方路由的模型请求恢复。 | [README.zh.md](packages/dsh-llm-retry/README.zh.md) |
| `dsh-credentials` | 面向用户与维护者的凭据 seam：在不把机密值写进配置的前提下解析、描述或存储凭据——引用值与持久化记录。 | [README.zh.md](packages/dsh-credentials/README.zh.md) |
| `dsh-credentials-local` | 面向用户与维护者的文件型凭据提供方：选择、配置或排查本地凭据存储及其环境分层。 | [README.zh.md](packages/dsh-credentials-local/README.zh.md) |
| `dsh-llm-deepseek` | 配置 DeepSeek Messages、推理与图片输入。 | [README.zh.md](packages/dsh-llm-deepseek/README.zh.md) |
| `dsh-llm-deepseek-api-key` | DeepSeek API-key authentication, model discovery, and the official model listing. | [README.zh.md](packages/dsh-llm-deepseek-api-key/README.zh.md) |
| `dsh-llm-deepseek-account` | DeepSeek 账号鉴权、模型列表与模型门控。 | [README.zh.md](packages/dsh-llm-deepseek-account/README.zh.md) |
| `dsh-deepseek-llm-api-extensions` | 面向提供方插件的官方 DeepSeek 请求扩展注册表，用于贡献具有生命周期归属的顶层 API 字段。 | [README.zh.md](packages/dsh-deepseek-llm-api-extensions/README.zh.md) |

## 会话管理与持久化 (Session & Persistence)

| 模块包名 | 中文说明 | 核心文档链接 |
|---|---|---|
| `dsh-session` | 面向用户与维护者的事件溯源会话日志与内存存储说明，用于构建、检查或扩展每个 agent（智能体）交互背后的持久记录。 | [README.zh.md](packages/dsh-session/README.zh.md) |
| `dsh-session-persistence` | 面向用户与维护者的持久会话存储 seam 说明，用于选择持久化后端、恢复会话，或按共享服务约定构建后端。 | [README.zh.md](packages/dsh-session-persistence/README.zh.md) |
| `dsh-session-persistence-jsonl` | 面向部署方与维护者的随产品交付 JSONL 会话持久化后端说明，用于选择、配置或排查带可选 Zstandard 压缩的逐会话持久日志。 | [README.zh.md](packages/dsh-session-persistence-jsonl/README.zh.md) |
| `dsh-session-query` | 面向消费方与后端作者的统一会话历史查询服务：对实时与持久化会话日志的精确读取、关系追踪与提供方无关过滤。 | [README.zh.md](packages/dsh-session-query/README.zh.md) |
| `dsh-session-query-sqlite` | 面向部署方与维护者的 SQLite FTS5 会话历史全文搜索后端，用于选择、配置或排查查询服务之上的全文搜索。 | [README.zh.md](packages/dsh-session-query-sqlite/README.zh.md) |
| `dsh-session-reference` | 跨会话快照引用与持久的不受信任模型上下文，供启用或排查 ctx.sessionReferenceResolver 的用户与维护者阅读。 | [README.zh.md](packages/dsh-session-reference/README.zh.md) |

## 所有提取的模块包列表 (All 300+ Extracted Packages)

<details>
<summary>点击展开查看全部模块包列表</summary>

- **`cordis`**:  ([README.md](packages/cordis/README.md))
- **`cordis-plugin-group`**:  ([README.md](packages/cordis-plugin-group/README.md))
- **`cordis-plugin-include`**:  ([README.md](packages/cordis-plugin-include/README.md))
- **`cordis-plugin-loader`**:  ([README.md](packages/cordis-plugin-loader/README.md))
- **`cordis-plugin-timer`**:  ([README.md](packages/cordis-plugin-timer/README.md))
- **`cosmokit`**:  ([README.md](packages/cosmokit/README.md))
- **`dsh`**:  ([README.zh.md](packages/dsh/README.zh.md))
- **`dsh-acp`**: 面向程序化客户端与维护者的仅自动化 ACP（Agent Client Protocol）服务器，用于通过 JSON-RPC stdio 驱动 DeepSeek Harness agent（智能体）。 ([README.zh.md](packages/dsh-acp/README.zh.md))
- **`dsh-acp-app`**: 面向启动持久 harness agent（智能体）的用户与维护者，说明纯自动化 ACP（Agent Client Protocol）stdio 应用 profile。 ([README.zh.md](packages/dsh-acp-app/README.zh.md))
- **`dsh-agent`**: 面向插件、UI 与编排器的 Agent 句柄、实时注册表、进程本地发起方作用域，以及 agent/* 事件词汇。 ([README.zh.md](packages/dsh-agent/README.zh.md))
- **`dsh-agent-default-model`**: 面向用户与维护者的部署默认模型选择说明，用于选择、配置或调试新创建的 agent（智能体）初始使用哪个模型。 ([README.zh.md](packages/dsh-agent-default-model/README.zh.md))
- **`dsh-agent-instructions`**: 面向用户与维护者的工作区指令上下文说明，用于启用、设置预算或排查 AGENTS.md/CLAUDE.md 的加载与刷新。 ([README.zh.md](packages/dsh-agent-instructions/README.zh.md))
- **`dsh-agent-loop`**: 面向用户与维护者的默认 agent（智能体）驱动器说明，用于选择、配置或调试 agent 的创建方式以及轮次与步骤的运行方式。 ([README.zh.md](packages/dsh-agent-loop/README.zh.md))
- **`dsh-agent-preset`**: 在普通 Cordis YAML 中定义 Agent 的子插件列表。可同时声明多个 preset，由会话选择。声明会提前加载，修改只影响之后创建的 Agent。 ([README.zh.md](packages/dsh-agent-preset/README.zh.md))
- **`dsh-agent-preset-registry`**: 通过声明式 preset 选择 Agent 的工具、提示词和技能。同一进程可以运行多种组合。配置失败会显示在列表中；现有 Agent 保留已经使用的组合。 ([README.zh.md](packages/dsh-agent-preset-registry/README.zh.md))
- **`dsh-agent-tool-presentation`**: 面向用户与维护者的 agent（智能体）平面呈现选择器说明，用于选择、配置或调试 agent preset 的模型看到其工具的哪种形态。 ([README.zh.md](packages/dsh-agent-tool-presentation/README.zh.md))
- **`dsh-anonymous-user-id`**: 面向用户与维护者的按 harness home 划分的匿名身份说明，用于追踪遥测、反馈确认与 DeepSeek 提供方请求如何关联记录。 ([README.zh.md](packages/dsh-anonymous-user-id/README.zh.md))
- **`dsh-api-account-controller`**: 账号页面使用经过认证的 Remote 操作和快照流。控制器提供登录状态，不返回 token 或 PKCE 私密数据。 ([README.zh.md](packages/dsh-api-account-controller/README.zh.md))
- **`dsh-api-gateway`**: 带类型的 Client 到 Host 调用与流：分派、校验、取消、重连与转发的 Host 事件。 ([README.zh.md](packages/dsh-api-gateway/README.zh.md))
- **`dsh-api-job-controller`**: Host 与 Client 的 job 控制：把一个会话看得到的名册与一个 job 的保留输出镜像到浏览器，不触碰模型的消耗型游标，并代人类停止一个 job。 ([README.zh.md](packages/dsh-api-job-controller/README.zh.md))
- **`dsh-api-remote-access`**: 非 owner Peer 的 Remote 方法级访问控制：基于角色的 policy 判定、列表过滤与每个 Peer 的访问快照。 ([README.zh.md](packages/dsh-api-remote-access/README.zh.md))
- **`dsh-api-remotes`**: 应用 Remote 装配：为 Client 消费方选择带类型的 Host 能力与转发事件。 ([README.zh.md](packages/dsh-api-remotes/README.zh.md))
- **`dsh-api-session-controller`**: Host 与 Client 会话控制：创建、恢复、提示、跟随历史并投影实时会话状态。 ([README.zh.md](packages/dsh-api-session-controller/README.zh.md))
- **`dsh-api-settings-controller`**: settings 与凭据配置界面的 Host Remote owner，涵盖脱敏读取、写入、凭据引用与原生文档打开。 ([README.zh.md](packages/dsh-api-settings-controller/README.zh.md))
- **`dsh-api-terminal-controller`**: 用户交互式终端：执行环境默认 shell、有界屏幕恢复和类型化 Remote 控制。 ([README.zh.md](packages/dsh-api-terminal-controller/README.zh.md))
- **`dsh-api-workspace-controller`**: Host 与 Client 工作区控制：修改工作区导航并跟随其完整投影。 ([README.zh.md](packages/dsh-api-workspace-controller/README.zh.md))
- **`dsh-api-workspace-files`**: 面向 Web GUI 的工作区文件服务：有界文件读取、按目标监听文件系统变化，以及 Session 工作区根内的目录列举。 ([README.zh.md](packages/dsh-api-workspace-files/README.zh.md))
- **`dsh-app-boot`**: dsh profile 与临时 Python SDK 运行时的共享 Loader 启动支持：环境层、patch、诊断与配置预览。 ([README.zh.md](packages/dsh-app-boot/README.zh.md))
- **`dsh-atomic-write`**: 原子文件替换与跨进程写锁，供绝不允许在磁盘上留下不完整、被符号链接劫持或权限过宽内容的包使用。 ([README.zh.md](packages/dsh-atomic-write/README.zh.md))
- **`dsh-attachment`**: 持久图片与文件附件，供用户与维护者在提示词与命令中附加、复用或排查上传内容。 ([README.zh.md](packages/dsh-attachment/README.zh.md))
- **`dsh-attachment-local`**: DSH_HOME 下附加图片的本地存储，供用户与维护者选择或排查图片附件的存放位置。 ([README.zh.md](packages/dsh-attachment-local/README.zh.md))
- **`dsh-authorization`**: 面向用户与维护者的授权 flow 注册表：获取配置无法提供的凭据，因为拿到它需要与人对话。 ([README.zh.md](packages/dsh-authorization/README.zh.md))
- **`dsh-base`**: 共享的 dsh 核心：为每个 dsh --profile 表层提供模型访问、工具、持久会话与安全默认值，供用户组合或定制 profile。 ([README.zh.md](packages/dsh-base/README.zh.md))
- **`dsh-bash-local`**: 面向部署方与维护者的默认 POSIX Bash 执行器说明，用于选择、配置或排查基于 shell seam 的非隔离命令执行。 ([README.zh.md](packages/dsh-bash-local/README.zh.md))
- **`dsh-bash-sandbox`**: 面向部署方与维护者的沙箱 Bash 执行器说明，用于选择、配置或排查受限命令执行及其拒绝与升权事实。 ([README.zh.md](packages/dsh-bash-sandbox/README.zh.md))
- **`dsh-brand`**: 供拥有易混淆领域值的包使用的名义字符串与数字类型及无状态构造函数。 ([README.zh.md](packages/dsh-brand/README.zh.md))
- **`dsh-chunked-list`**: 用于 projection state 的不可变的仅追加列表，提供有界追加复制、按插入顺序迭代和 Zod 检查点校验。 ([README.zh.md](packages/dsh-chunked-list/README.zh.md))
- **`dsh-client-connection`**: Web GUI 的浏览器与 Host 之间的协议层：Remote RPC、带重连的事件流投递、精确 Fetch 路由、/api HTTP 桥与浏览器信任栅栏。 ([README.zh.md](packages/dsh-client-connection/README.zh.md))
- **`dsh-client-file-upload`**: 按 Session 寻址上传浏览器文件，提供流式接收、进度、取消和供后续 prompt 使用的暂存凭证。 ([README.zh.md](packages/dsh-client-file-upload/README.zh.md))
- **`dsh-client-hmr`**: Web 客户端插件的动态图同步与开发时 bundle 重载。 ([README.zh.md](packages/dsh-client-hmr/README.zh.md))
- **`dsh-client-locale`**: 面向用户与插件作者的 web GUI 本地化说明：zh/en 偏好、浏览器派生回退、类型化命名空间字典与框架翻译席位。 ([README.zh.md](packages/dsh-client-locale/README.zh.md))
- **`dsh-client-modules`**: 面向用户与维护者的 web GUI 客户端模块系统说明：宿主侧组合启动图并提供插件 bundle，浏览器侧按需加载，用于组合或排查客户端插件。 ([README.zh.md](packages/dsh-client-modules/README.zh.md))
- **`dsh-client-product-analytics`**: 配置桌面端产品埋点、身份字段和事件时机，不采集 Web 使用情况。 ([README.zh.md](packages/dsh-client-product-analytics/README.zh.md))
- **`dsh-client-resources`**: 客户端资源模型：按协议注册的提供方把 URL 地址解析为实时值，任何 slot 组件都通过 useResource 标准钩子读取。 ([README.zh.md](packages/dsh-client-resources/README.zh.md))
- **`dsh-client-shortcuts`**: 为每台设备自定义应用键盘命令 ([README.zh.md](packages/dsh-client-shortcuts/README.zh.md))
- **`dsh-client-ui-agent-preset`**: 在 Web 中选择 Agent preset 和新任务默认值，查看各模式的说明与声明的配置。创建与修改引导至创造模式。 ([README.zh.md](packages/dsh-client-ui-agent-preset/README.zh.md))
- **`dsh-client-ui-approval`**: 通过作用域交互路径响应 Host 权限请求的浏览器批准界面。 ([README.zh.md](packages/dsh-client-ui-approval/README.zh.md))
- **`dsh-client-ui-attachment`**: 对话 UI 的附件呈现：混合草稿附件栏、文档拖放目标、历史图片画廊与原图灯箱；供 Web 附件体验的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-attachment/README.zh.md))
- **`dsh-client-ui-brand-official`**: 面向侧栏的官方 DeepSeek Harness 品牌填充，仅在官方构建中生效；供选择或替换品牌呈现的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-brand-official/README.zh.md))
- **`dsh-client-ui-chat`**: 渲染会话对话节点、历史图片、操作、本地化和滚动状态的浏览器 Chat target。 ([README.zh.md](packages/dsh-client-ui-chat/README.zh.md))
- **`dsh-client-ui-commands`**: Web GUI 的客户端命令 API：/ 命令 source、三类派发、会话级命令目录，以及面向业务包的 popupSelect 与 action 注册；供斜杠命令的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-commands/README.zh.md))
- **`dsh-client-ui-conversation`**: Target-neutral 对话装配与浏览器 shell：事件和视图注册表、逐会话 binding、输入状态、slot 与临时 composer takeover。 ([README.zh.md](packages/dsh-client-ui-conversation/README.zh.md))
- **`dsh-client-ui-cordis`**: 历史 Cordis 卡片及进程内 runner 定义的控件。 ([README.zh.md](packages/dsh-client-ui-cordis/README.zh.md))
- **`dsh-client-ui-deepseek-model-label-1017`**: 在输入框的模型选择器中为 DeepSeek Flash 显示临时的 1017 角标。 ([README.zh.md](packages/dsh-client-ui-deepseek-model-label-1017/README.zh.md))
- **`dsh-client-ui-deliverables`**: Web GUI 的改动文件、交付文件与可点击文件引用：已完成轮次末尾的改动文件卡片与交付文件卡片、逐个对比改动文件的 review tab，以及收尾正文中的行内代码链接；供产出物体验的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-deliverables/README.zh.md))
- **`dsh-client-ui-directory-picker-browse`**: 应用内目录浏览表面：填充工作区目录流程的 Miller 分栏「选择工作区目录」对话框；供 Web 拾取体验的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-directory-picker-browse/README.zh.md))
- **`dsh-client-ui-directory-picker-native`**: 原生目录选择表面：驱动本地 Desktop 或 Host 操作系统选择器的浏览器半部，用于工作区目录流程；供选择拾取交互的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-directory-picker-native/README.zh.md))
- **`dsh-client-ui-entry-customization`**: 为三个导航区域的更多菜单提供插件浏览与创造模式草稿。 ([README.zh.md](packages/dsh-client-ui-entry-customization/README.zh.md))
- **`dsh-client-ui-goal`**: Web GUI 的 goal 界面：显示当前目标并支持编辑、暂停、恢复或清除的 composer 上下文条带；供 goal 体验的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-goal/README.zh.md))
- **`dsh-client-ui-input-trigger`**: Web GUI 的输入触发流水线：光标处的 / 与 @ 检测、分组候选菜单，以及把 pick 路由到已注册 source；供斜杠命令与引用的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-input-trigger/README.zh.md))
- **`dsh-client-ui-jobs`**: 会话头部后台任务列表：可展开的流式输出面板、进行中/已结束分组，以及无保留输出的已结束任务的静态行。 ([README.zh.md](packages/dsh-client-ui-jobs/README.zh.md))
- **`dsh-client-ui-layout`**: Web GUI 的外壳布局：三栏 AppFrame（右栏作为贴边面板的轨道）、面板几何服务与主题呈现；供窗口外壳的使用者与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-layout/README.zh.md))
- **`dsh-client-ui-message-feedback`**: Web 反馈界面：已定稿助手消息动作行中的 Like/Dislike 对、两种评分与 `/feedback` 共用的反馈弹窗，以及确认和失败 toast；供反馈体验的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-message-feedback/README.zh.md))
- **`dsh-client-ui-model-selection`**: Web GUI 的模型选择：/model 弹窗与 composer 模型位共用一份按提供方分组的会话级目录；供模型路由的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-model-selection/README.zh.md))
- **`dsh-client-ui-open-in-app`**: Web \"Open In...\" 控件：会话头部在记住的应用中打开 workspace 目录的分体按钮，以及文档预览里用默认应用打开、显示单个文件位置的控件。 ([README.zh.md](packages/dsh-client-ui-open-in-app/README.zh.md))
- **`dsh-client-ui-permission-presets`**: Web GUI 的权限预设界面：通用设置中的默认行与切换当前会话的 /permission 选择器；供权限策略的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-permission-presets/README.zh.md))
- **`dsh-client-ui-plan`**: Web GUI 的 plan 模式状态徽章：显示 plan 模式已开启并可将其关闭的 composer 控件；供 plan 模式的用户与维护者阅读。 ([README.zh.md](packages/dsh-client-ui-plan/README.zh.md))
- **`dsh-client-ui-plugin-manager`**: 从 Web 侧栏管理 profile 的插件组合包、它们的行，以及插件的配置。 ([README.zh.md](packages/dsh-client-ui-plugin-manager/README.zh.md))
- **`dsh-client-ui-plugin-market`**: Web 插件页的「发现」标签页：搜索已配置的插件市场索引，查看条目并安装。 ([README.zh.md](packages/dsh-client-ui-plugin-market/README.zh.md))
- **`dsh-client-ui-reference`**: Web @file 与 @session 引用 source：候选项、排序，以及原子行内引用（统一的文件/会话选取）。 ([README.zh.md](packages/dsh-client-ui-reference/README.zh.md))
- **`dsh-client-ui-renderer`**: 浏览器 UI 渲染器：普通 Slot 与可复用 Component Factory 的 React 绑定、ctx.uiRenderer 与组装后的 dsh Web 应用根。 ([README.zh.md](packages/dsh-client-ui-renderer/README.zh.md))
- **`dsh-client-ui-schedule`**: 跨会话的 Web 任务管理页面及当前会话的提醒列表。 ([README.zh.md](packages/dsh-client-ui-schedule/README.zh.md))
- **`dsh-client-ui-secret-mask`**: Web 端已发送用户文本中可识别凭据的显示遮挡，交互消息中每个值带显示控件。 ([README.zh.md](packages/dsh-client-ui-secret-mask/README.zh.md))
- **`dsh-client-ui-session`**: 面向 Session Controller 列表、交互状态与逐会话上下文的 React 与 Slot 适配器。 ([README.zh.md](packages/dsh-client-ui-session/README.zh.md))
- **`dsh-client-ui-settings`**: 设置领域底座插件：共享配置表单、schema 服务，以及 dsh Web 客户端的规范设置 slot 类型约定。 ([README.zh.md](packages/dsh-client-ui-settings/README.zh.md))
- **`dsh-client-ui-settings-account`**: 设置中的账号页面显示 DeepSeek 登录状态，并提供浏览器授权和取消；侧边栏账号菜单提供 Platform 退出登录。 ([README.zh.md](packages/dsh-client-ui-settings-account/README.zh.md))
- **`dsh-client-ui-settings-agent-loop`**: dsh Web 客户端插件页上的 Agent 循环设置页：agent-loop 命名空间的并行工具调用上限。 ([README.zh.md](packages/dsh-client-ui-settings-agent-loop/README.zh.md))
- **`dsh-client-ui-settings-general`**: dsh Web 客户端的设置外壳、无特定功能归属文案与持久化产品引导命名空间：「通用」分区、触发控件界面框架与引导账本投影。 ([README.zh.md](packages/dsh-client-ui-settings-general/README.zh.md))
- **`dsh-client-ui-settings-models`**: dsh Web 客户端的模型设置与产品引导插件：提供商行、API 密钥管理、模型列表与 DeepSeek 首次运行弹窗。 ([README.zh.md](packages/dsh-client-ui-settings-models/README.zh.md))
- **`dsh-client-ui-settings-plugin-inventory`**: dsh Web 客户端设置中按作用域分组的只读插件清单标签页：Agent 预设组合在前，全局平面收在折叠分组里，搜索跨两组。 ([README.zh.md](packages/dsh-client-ui-settings-plugin-inventory/README.zh.md))
- **`dsh-client-ui-settings-plugins`**: dsh Web 客户端的「内置插件」设置分区：设置导航项与供功能插件注册标签页的标签行。 ([README.zh.md](packages/dsh-client-ui-settings-plugins/README.zh.md))
- **`dsh-client-ui-settings-session-log`**: 在通用设置中控制随 DeepSeek API 请求上传会话日志。 ([README.zh.md](packages/dsh-client-ui-settings-session-log/README.zh.md))
- **`dsh-client-ui-settings-shell`**: dsh Web 客户端插件页上的终端执行器设置页：shell 命名空间的命令超时与单流输出上限。 ([README.zh.md](packages/dsh-client-ui-settings-shell/README.zh.md))
- **`dsh-client-ui-settings-subagent`**: dsh Web 客户端插件页上的子智能体设置页：subagent 命名空间的委派深度与并行容量，以及 subagent-model-selection 里 Agent 可选的模型，同一页一次保存。 ([README.zh.md](packages/dsh-client-ui-settings-subagent/README.zh.md))
- **`dsh-client-ui-settings-web-search`**: dsh Web 客户端插件页上的 DeepSeek 网页搜索设置页：Search 与 Fetch API 开关、API Key、接口地址与每次搜索的上限。 ([README.zh.md](packages/dsh-client-ui-settings-web-search/README.zh.md))
- **`dsh-client-ui-shortcuts`**: 查看当前窗口可用的命令，按操作名称、英文别名或键位搜索 ([README.zh.md](packages/dsh-client-ui-shortcuts/README.zh.md))
- **`dsh-client-ui-sidebar`**: dsh Web 客户端的侧边栏外壳插件：品牌行、New Session 操作、折叠控件、可感知滚动的区域席位与底部固定的 Settings 席位。 ([README.zh.md](packages/dsh-client-ui-sidebar/README.zh.md))
- **`dsh-client-ui-sidebar-browser`**: 右侧 Sidebar 浏览器 tab：在 sandbox 中访问 HTTP(S) 页面，包括 loopback 服务。 ([README.zh.md](packages/dsh-client-ui-sidebar-browser/README.zh.md))
- **`dsh-client-ui-sidebar-documentpreview`**: 右侧 Sidebar 的文档预览：共享文件加载与控件，可选 Markdown、代码、图片、PDF、Office 和 HTML 渲染器，并以纯文本兜底。 ([README.zh.md](packages/dsh-client-ui-sidebar-documentpreview/README.zh.md))
- **`dsh-client-ui-sidebar-files`**: dsh Web 客户端右侧 Sidebar 的文件树 tab 类型：通过网络逐层列出会话工作区根目录，按资源地址把文件打开到 Sidebar。 ([README.zh.md](packages/dsh-client-ui-sidebar-files/README.zh.md))
- **`dsh-client-ui-sidebar-right`**: dsh Web 客户端的右侧 Sidebar：每会话一个停靠面、两种呈现形态、导航控制器 ctx.sidebarRight、tab 类型注册表 ctx.sidebarRightTabs 与 Tab 域。 ([README.zh.md](packages/dsh-client-ui-sidebar-right/README.zh.md))
- **`dsh-client-ui-sidebar-terminal`**: 在 Web 右侧栏打开、恢复和控制交互式 shell 标签页。 ([README.zh.md](packages/dsh-client-ui-sidebar-terminal/README.zh.md))
- **`dsh-client-ui-skill`**: dsh Web 客户端的 skill 引用与专属 skill 工具行：/ 触发的 skill source 与 skill 调用卡片。 ([README.zh.md](packages/dsh-client-ui-skill/README.zh.md))
- **`dsh-client-ui-subagent`**: dsh Web 客户端的 subagent 对话目录、续接路由 UI 与 '@' 引用 source。 ([README.zh.md](packages/dsh-client-ui-subagent/README.zh.md))
- **`dsh-client-ui-theme`**: dsh Web 客户端的主题、字号与字体设置：--dsw-* token 样式表、ThemeRuntime 状态、「通用」设置行与插件前引导。 ([README.zh.md](packages/dsh-client-ui-theme/README.zh.md))
- **`dsh-client-ui-tool`**: dsh Web 客户端的 Client 工具展示插件：完整调用树的组合、按工具名称键控的视图 slot，以及内置原子工具卡片。 ([README.zh.md](packages/dsh-client-ui-tool/README.zh.md))
- **`dsh-client-ui-trajectory`**: dsh Web 客户端的 Trajectory 视图：按轮次组织的事件记录表加交互式时间概览，注册进对话视图环。 ([README.zh.md](packages/dsh-client-ui-trajectory/README.zh.md))
- **`dsh-client-ui-user-questions`**: dsh Web 客户端的 ask_user_question 功能：附着式提问卡片、计时等待、草稿、迟到回复与 plan-review 审批卡片。 ([README.zh.md](packages/dsh-client-ui-user-questions/README.zh.md))
- **`dsh-client-ui-workflow-run`**: dsh Web 客户端的持久化工作流运行 Conversation Node：把顶层工作流运行重建为带嵌套成员折叠的独立聊天节点。 ([README.zh.md](packages/dsh-client-ui-workflow-run/README.zh.md))
- **`dsh-client-ui-workspace`**: dsh Web 客户端的共享 Workspace 浏览器与选择器插件：分组或扁平的会话行、管理操作、由 slot 组合的 Session 行 action 与目录选择。 ([README.zh.md](packages/dsh-client-ui-workspace/README.zh.md))
- **`dsh-cmdline`**: dsh app bin 的应用自有命令行：应用从启动器剩余参数中解析自己的 flag、--help 与退出行为。 ([README.zh.md](packages/dsh-cmdline/README.zh.md))
- **`dsh-command-compact`**: 面向交互式组合的按需 /compact 命令：它做什么、你会看到什么，以及如何挂载。 ([README.zh.md](packages/dsh-command-compact/README.zh.md))
- **`dsh-command-feedback`**: 会话反馈：`/feedback` 命令、Web 反馈弹窗背后的 `sessionFeedback` Host Remote，以及固定的分类表；供用户与维护者选择、组合或排查反馈采集。 ([README.zh.md](packages/dsh-command-feedback/README.zh.md))
- **`dsh-command-goal`**: 面向在 UI 命令平面中选择、组合或排查 goal 控制的用户与维护者的 /goal 斜杠命令说明。 ([README.zh.md](packages/dsh-command-goal/README.zh.md))
- **`dsh-commands`**: 交互式 UI 的面向用户斜杠命令注册表：插件拥有的命令直接针对 agent（智能体）执行，不产生模型消息；供组合或扩展命令面的用户与维护者阅读。 ([README.zh.md](packages/dsh-commands/README.zh.md))
- **`dsh-compaction`**: 面向后端实现者与部署方的共享压缩约定：会话压缩做什么、何时使用，以及如何实现后端。 ([README.zh.md](packages/dsh-compaction/README.zh.md))
- **`dsh-compaction-basic`**: 面向部署场景的自动会话压缩（compaction）：用于选择、调优或排查随 token 压力上升对较早历史进行摘要的方式。 ([README.zh.md](packages/dsh-compaction-basic/README.zh.md))
- **`dsh-compaction-image-offload`**: 面向组合 compaction 的部署的图片省略执行器说明：支持图片的路由以请求超出图片预算拒绝时会发生什么。 ([README.zh.md](packages/dsh-compaction-image-offload/README.zh.md))
- **`dsh-compaction-tool-result-pruner`**: 面向组合压缩（compaction）部署场景的工具输出修剪：选择大小限制或排查超大工具结果为何被缩短。 ([README.zh.md](packages/dsh-compaction-tool-result-pruner/README.zh.md))
- **`dsh-config-editor`**: 保存当前 profile 配置，并通过 Loader 应用。 ([README.zh.md](packages/dsh-config-editor/README.zh.md))
- **`dsh-cordis-client-runner`**: 动态 Cordis 包的浏览器半说明，供选择、组合或排查页面如何应答运行请求并装载浏览器半代码的用户与维护者阅读。 ([README.zh.md](packages/dsh-cordis-client-runner/README.zh.md))
- **`dsh-cordis-host-runner`**: 动态 Cordis 包的 host 半说明，供选择、组合或排查注册表、沙箱与运行往返的 agent（智能体）与维护者阅读。 ([README.zh.md](packages/dsh-cordis-host-runner/README.zh.md))
- **`dsh-credentials`**: 面向用户与维护者的凭据 seam：在不把机密值写进配置的前提下解析、描述或存储凭据——引用值与持久化记录。 ([README.zh.md](packages/dsh-credentials/README.zh.md))
- **`dsh-credentials-local`**: 面向用户与维护者的文件型凭据提供方：选择、配置或排查本地凭据存储及其环境分层。 ([README.zh.md](packages/dsh-credentials-local/README.zh.md))
- **`dsh-deepseek-account`**: 账号使用方可读取本地登录状态、发起或取消浏览器登录，并在保留 API Key 的情况下退出。Host 模型使用方仅能为提供者配置的推理来源解析账号凭证。 ([README.zh.md](packages/dsh-deepseek-account/README.zh.md))
- **`dsh-deepseek-account-platform`**: 通过系统浏览器登录，并将账号凭证保存在现有本地凭证存储中。本地取消会阻止迟到的回调和兑换响应使用户登录。 ([README.zh.md](packages/dsh-deepseek-account-platform/README.zh.md))
- **`dsh-deepseek-llm-api-extensions`**: 面向提供方插件的官方 DeepSeek 请求扩展注册表，用于贡献具有生命周期归属的顶层 API 字段。 ([README.zh.md](packages/dsh-deepseek-llm-api-extensions/README.zh.md))
- **`dsh-deque`**: 供 Host 和浏览器包使用的环形双端队列，提供摊销常数时间的队列操作、已移除条目的即时释放和有界空闲存储。 ([README.zh.md](packages/dsh-deque/README.zh.md))
- **`dsh-desktop-host`**:  ([README.md](packages/dsh-desktop-host/README.md))
- **`dsh-experimental-agent-team`**: 在实验性 Team 组合中运行具名 teammate，使用直接 inbox 消息和持久共享任务板。 ([README.zh.md](packages/dsh-experimental-agent-team/README.zh.md))
- **`dsh-experimental-agent-team-profile`**: 在一个实验性组合包中启用团队协作、工具与 Web 成员和任务看板。 ([README.zh.md](packages/dsh-experimental-agent-team-profile/README.zh.md))
- **`dsh-experimental-api-speech-to-text`**: 通过带认证的 Web Remote 提供有界临时转写。 ([README.zh.md](packages/dsh-experimental-api-speech-to-text/README.zh.md))
- **`dsh-experimental-auto-review`**: 为 Web profile 添加实验性逐调用 Auto review，在工具以 Full access 执行前使用当前 agent 的模型审查。 ([README.zh.md](packages/dsh-experimental-auto-review/README.zh.md))
- **`dsh-experimental-badge-skill-bundle`**: 让 Agent 为文档、PR 等产出添加「powered by dsh」徽章。 ([README.zh.md](packages/dsh-experimental-badge-skill-bundle/README.zh.md))
- **`dsh-experimental-client-ui-agent-team`**: 使用并排查实验性 Web Agent Teams roster、共享任务板与 teammate 导航面板。 ([README.zh.md](packages/dsh-experimental-client-ui-agent-team/README.zh.md))
- **`dsh-experimental-client-ui-cot-translation`**: 对展开的思考内容进行机器翻译，同时保留原文和已保存结果。 ([README.zh.md](packages/dsh-experimental-client-ui-cot-translation/README.zh.md))
- **`dsh-experimental-client-ui-voice-input`**: 录制语音并将可确认的转写文字插入会话草稿。 ([README.zh.md](packages/dsh-experimental-client-ui-voice-input/README.zh.md))
- **`dsh-experimental-cot-translation-bundle`**: 从插件页面启用已展示思考内容的机器翻译。 ([README.zh.md](packages/dsh-experimental-cot-translation-bundle/README.zh.md))
- **`dsh-experimental-inspector`**: 面向 Host 与浏览器 Client Cordis 运行时的实验性 Chrome DevTools 检查，包括 Console 求值、Sources、Network 采集、Elements 树和独立于 CDP 的查询 API。 ([README.zh.md](packages/dsh-experimental-inspector/README.zh.md))
- **`dsh-experimental-inspector-profile`**: 用于原始 Session 日志与聊天节点检查的可选 Web profile 层。 ([README.zh.md](packages/dsh-experimental-inspector-profile/README.zh.md))
- **`dsh-experimental-plugin-market-bundle`**: 从插件管理页启用实验性的自定义插件市场。 ([README.zh.md](packages/dsh-experimental-plugin-market-bundle/README.zh.md))
- **`dsh-experimental-ralph-bundle`**: 使用新智能体执行用户明确要求的循环工作。 ([README.zh.md](packages/dsh-experimental-ralph-bundle/README.zh.md))
- **`dsh-experimental-session-inspector`**: 原始 Session 日志与 Chat group/node 虚拟表格，支持流式分片子行、分页和更新高亮。 ([README.zh.md](packages/dsh-experimental-session-inspector/README.zh.md))
- **`dsh-experimental-session-search`**: 为智能体提供搜索和读取当前工作区历史会话的工具。 ([README.zh.md](packages/dsh-experimental-session-search/README.zh.md))
- **`dsh-experimental-session-titles-bundle`**: 在收到新的用户提示时更新会话标题。 ([README.zh.md](packages/dsh-experimental-session-titles-bundle/README.zh.md))
- **`dsh-experimental-speech-to-text`**: 具名实验性转写 Provider 及取消操作的所有权。 ([README.zh.md](packages/dsh-experimental-speech-to-text/README.zh.md))
- **`dsh-experimental-speech-to-text-sensevoice`**: 按需准备和运行本地 CPU SenseVoice 工作进程。 ([README.zh.md](packages/dsh-experimental-speech-to-text-sensevoice/README.zh.md))
- **`dsh-experimental-terminal-bundle`**: 让 shell 进程在多次工具调用之间保持运行。 ([README.zh.md](packages/dsh-experimental-terminal-bundle/README.zh.md))
- **`dsh-experimental-tool-agent-team`**: 九个让模型创建、发消息与协调 teammate 的工具，供挂载实验性 Team 插件的组合使用。 ([README.zh.md](packages/dsh-experimental-tool-agent-team/README.zh.md))
- **`dsh-experimental-tool-worktree`**: 创建新的本地 Git 工作树并改变当前 Session 目录的模型工具。 ([README.zh.md](packages/dsh-experimental-tool-worktree/README.zh.md))
- **`dsh-experimental-translator`**: 通过匿名端点或可选的原生 Flash 进行机器翻译，并复用 Session 中保存的结果。 ([README.zh.md](packages/dsh-experimental-translator/README.zh.md))
- **`dsh-experimental-voice-input-bundle`**: 从插件管理页启用实验性语音输入。 ([README.zh.md](packages/dsh-experimental-voice-input-bundle/README.zh.md))
- **`dsh-experimental-worktree`**: 按照调用 Session 的文件策略创建并进入保留的 Git 工作树。 ([README.zh.md](packages/dsh-experimental-worktree/README.zh.md))
- **`dsh-file-reference`**: 面向宿主驱动 UI 的文件引用发现与 @file mention 语法，供选择该 seam 或为其搭配提供方的用户与维护者阅读。 ([README.zh.md](packages/dsh-file-reference/README.zh.md))
- **`dsh-file-reference-local`**: 面向用户与维护者的本地工作区 @file 补全提供方，用于启用、调整规模或排查 ctx.fileReferences 的发现能力。 ([README.zh.md](packages/dsh-file-reference-local/README.zh.md))
- **`dsh-fs`**: `ctx.fs` 文件系统服务约定：面向选择或挂载文件系统后端的部署方，以及实现后端的开发者。 ([README.zh.md](packages/dsh-fs/README.zh.md))
- **`dsh-fs-local`**: `ctx.fs` 的宿主文件系统后端：面向选择或排查本地文件访问的部署方与维护者。 ([README.zh.md](packages/dsh-fs-local/README.zh.md))
- **`dsh-fs-observation-policy`**: 编辑前读取的文件系统策略插件：面向选择或排查受防护写入/编辑行为的部署方与维护者。 ([README.zh.md](packages/dsh-fs-observation-policy/README.zh.md))
- **`dsh-fs-sandbox`**: 强制沙箱的 `ctx.fs` 后端：面向把模型文件变更限制在会话工作区内的部署方与维护者。 ([README.zh.md](packages/dsh-fs-sandbox/README.zh.md))
- **`dsh-goal`**: 面向选择、配置或排查同会话持久 goal 服务的用户与维护者：每会话一个持久的完成目标。 ([README.zh.md](packages/dsh-goal/README.zh.md))
- **`dsh-goal-round-driver`**: 面向选择、组合或排查自动 Goal Round 的用户与维护者的同会话续行驱动器说明。 ([README.zh.md](packages/dsh-goal-round-driver/README.zh.md))
- **`dsh-harness-dev-context`**: 面向 Web GUI 用户与维护者的模型上下文：给出 DeepSeek Harness checkout 与 GUI URL，且两者都不会改变系统提示词。 ([README.zh.md](packages/dsh-harness-dev-context/README.zh.md))
- **`dsh-headless`**: dsh 的一次性任务模式：从命令行运行单个任务并打印最终答案，供用户脚本化或自动化 dsh。 ([README.zh.md](packages/dsh-headless/README.zh.md))
- **`dsh-hmr`**: 通过统一协调队列热重载插件代码和 profile 配置。 ([README.zh.md](packages/dsh-hmr/README.zh.md))
- **`dsh-home-paths`**: DeepSeek Harness 主目录与共享 agent 配置根目录的共享解析，以及用户数据路径、波浪号展开与稳定监听路径。 ([README.zh.md](packages/dsh-home-paths/README.zh.md))
- **`dsh-host-directory-picker`**: 面向 web GUI 宿主的工作区目录选择 seam：原生与浏览后端所实现的服务约定、能力词汇与错误码。 ([README.zh.md](packages/dsh-host-directory-picker/README.zh.md))
- **`dsh-host-directory-picker-auto`**: 目录选择 seam 的自适应选择器：在启动时判定一次 web GUI 宿主的处境，并挂载匹配的原生或浏览后端。 ([README.zh.md](packages/dsh-host-directory-picker-auto/README.zh.md))
- **`dsh-host-directory-picker-browse`**: 目录选择 seam 的应用内浏览后端：为 web GUI 宿主提供单层目录列举与子目录创建，也能服务于远程客户端。 ([README.zh.md](packages/dsh-host-directory-picker-browse/README.zh.md))
- **`dsh-host-directory-picker-native`**: 目录选择 seam 的原生 OS 选择器后端：为坐在 web GUI 宿主屏幕前的操作者每次打开一个平台选择器。 ([README.zh.md](packages/dsh-host-directory-picker-native/README.zh.md))
- **`dsh-host-frontend-static`**: Web 壳的 SPA dist 服务器：占据 webserver 回退席位，以遍历拒绝与 SPA index 回退服务已构建的前端。 ([README.zh.md](packages/dsh-host-frontend-static/README.zh.md))
- **`dsh-host-open-in-app`**: open-in-app 的主机半边：在 macOS、Windows、Linux 上把已安装的编辑器、Git GUI、终端与文件管理器解析为已验证的启动器，并以三条 webServer 路由提供目录、图标与启动端点。 ([README.zh.md](packages/dsh-host-open-in-app/README.zh.md))
- **`dsh-host-plugin-inventory`**: 当前 Cordis Loader 插件状态的只读投影，并附带每个 agent preset（智能体预设）的组合：面向 web GUI 宿主客户端的 pluginInventory 服务及其 pluginInventory/list Remote。 ([README.zh.md](packages/dsh-host-plugin-inventory/README.zh.md))
- **`dsh-host-product-telemetry-otel`**: 配置显式产品使用事件、OTLP/HTTP 路由、批量发送与退出等待上限。 ([README.zh.md](packages/dsh-host-product-telemetry-otel/README.zh.md))
- **`dsh-host-webserver`**: web GUI 宿主的 HTTP 服务器：具名路由与 upgrade 注册、可选的 TLS 监听、index 转换，以及服务 Web 壳 SPA dist 的唯一回退席位。 ([README.zh.md](packages/dsh-host-webserver/README.zh.md))
- **`dsh-http-proxy`**: Harness 的出站 HTTP 代理支持：从启动环境解析出的一份策略，如何覆盖到 Node fetch 本来会直连的每一个请求。 ([README.zh.md](packages/dsh-http-proxy/README.zh.md))
- **`dsh-jobs`**: 后台任务注册表约定，供组合、实现或排查后台工作的用户与维护者阅读：id、归属、生命周期、输出环与事件流。 ([README.zh.md](packages/dsh-jobs/README.zh.md))
- **`dsh-jobs-local`**: 进程本地后台任务注册表，供组合、容量评估或排查进程内任务的用户与维护者阅读：按所有者的准入、生命周期与销毁。 ([README.zh.md](packages/dsh-jobs-local/README.zh.md))
- **`dsh-launch-environment`**: 本次运行环境的不可变快照，记住每个值来自哪一层；供必须以不信任压平 process.env 的方式解析面向用户值的包使用。 ([README.zh.md](packages/dsh-launch-environment/README.zh.md))
- **`dsh-lazy-require`**: 按调用方解析并惰性加载 CommonJS 兼容的 Host 依赖，使应用启动时不初始化尚未使用的依赖。 ([README.zh.md](packages/dsh-lazy-require/README.zh.md))
- **`dsh-llm`**: 面向用户与维护者的提供方无关模型调用服务说明：流式发起请求、注册提供方适配器或解析模型元数据。 ([README.zh.md](packages/dsh-llm/README.zh.md))
- **`dsh-llm-deepseek`**: 配置 DeepSeek Messages、推理与图片输入。 ([README.zh.md](packages/dsh-llm-deepseek/README.zh.md))
- **`dsh-llm-deepseek-account`**: DeepSeek 账号鉴权、模型列表与模型门控。 ([README.zh.md](packages/dsh-llm-deepseek-account/README.zh.md))
- **`dsh-llm-deepseek-api-key`**: DeepSeek API-key authentication, model discovery, and the official model listing. ([README.zh.md](packages/dsh-llm-deepseek-api-key/README.zh.md))
- **`dsh-llm-pi-ai`**: 面向用户与维护者的 pi-ai 多提供方适配器说明：通过 pi-ai 目录与手工声明网关路由 harness LLM（大语言模型）服务。 ([README.zh.md](packages/dsh-llm-pi-ai/README.zh.md))
- **`dsh-llm-retry`**: 面向用户与维护者的重试执行器说明：在持久 agent（智能体）步骤边界上配置按提供方路由的模型请求恢复。 ([README.zh.md](packages/dsh-llm-retry/README.zh.md))
- **`dsh-mcp-client`**: 面向部署方与维护者的 MCP 客户端桥接说明，用于选择、配置或排查连接到外部 MCP 服务器、并将其工具注册到 ctx.tools 的插件。 ([README.zh.md](packages/dsh-mcp-client/README.zh.md))
- **`dsh-mcp-resources`**: 通过共享工具、显式服务器选择和 agent 作用域访问，按需发现与读取 MCP 资源。 ([README.zh.md](packages/dsh-mcp-resources/README.zh.md))
- **`dsh-message-feedback`**: 在权威 Session 日志中保存已完成 assistant 消息的评分、分类与备注。 ([README.zh.md](packages/dsh-message-feedback/README.zh.md))
- **`dsh-native-command`**: 宿主原生命令与路径打开工具，提供无 shell 执行、取消、桌面探测与 WSL 路径交接。 ([README.zh.md](packages/dsh-native-command/README.zh.md))
- **`dsh-office-to-pdf`**: 通过独立发布的 LibreOffice kit 在 Host 转换 Office 文档。 ([README.zh.md](packages/dsh-office-to-pdf/README.zh.md))
- **`dsh-otel`**: 通过共享 Cordis OTel 服务创建独立的 OTLP 上报通道。 ([README.zh.md](packages/dsh-otel/README.zh.md))
- **`dsh-output-retention`**: 为必须限制返回上下文量的工具提供有界的面向模型输出：项与文本 retainer，以及标准化的省略页脚。 ([README.zh.md](packages/dsh-output-retention/README.zh.md))
- **`dsh-package-manifest`**: 包身份、运行时要求和 DSH 插件元数据的共享 TypeScript 声明。 ([README.zh.md](packages/dsh-package-manifest/README.zh.md))
- **`dsh-permission-presets`**: 面向用户的权限预设：供选择、配置或排查把沙箱模式与审批策略捆绑在一起的 Permissions 选择器的用户与维护者阅读。 ([README.zh.md](packages/dsh-permission-presets/README.zh.md))
- **`dsh-persona`**: preset 挂载的可组装人设行，让单个 agent 拥有自己的系统提示词人设，供配置或排查它的用户与维护者阅读。 ([README.zh.md](packages/dsh-persona/README.zh.md))
- **`dsh-plan-mode`**: 面向用户与维护者的计划模式说明：用于选择、配置或排查带部署引导、/plan 命令与经用户评审退出的逐 agent（智能体）规划功能。 ([README.zh.md](packages/dsh-plan-mode/README.zh.md))
- **`dsh-plugin-manager`**: 通过 Web 侧边栏或 agent 启停 profile 插件，并安装、删除或选择组合包。 ([README.zh.md](packages/dsh-plugin-manager/README.zh.md))
- **`dsh-plugin-market`**: 读取用户配置的插件市场索引的 Host 服务，提供安装状态、兼容性以及只读的 plugin_market 工具。 ([README.zh.md](packages/dsh-plugin-market/README.zh.md))
- **`dsh-plugin-market-index`**: 供 DSH 读取器和索引生成器使用的插件市场索引格式 1 校验与安装参数。 ([README.zh.md](packages/dsh-plugin-market-index/README.zh.md))
- **`dsh-plugin-package-inventory-deepseek`**: 面向发送官方 DeepSeek 请求的部署，说明活跃 Loader 包清单元数据。 ([README.zh.md](packages/dsh-plugin-package-inventory-deepseek/README.zh.md))
- **`dsh-ptc-runtime`**: 抽象 PTC 执行 seam（`ctx.ptcRuntime`），供用户与维护者组合、消费或构建后端，以针对宿主提供的绑定运行一段模型编写的程序。 ([README.zh.md](packages/dsh-ptc-runtime/README.zh.md))
- **`dsh-ptc-runtime-node`**: 在全新 Node 进程中运行 TypeScript 程序，使用会话文件系统沙箱、受管清理以及可配置的执行与输出限制。 ([README.zh.md](packages/dsh-ptc-runtime-node/README.zh.md))
- **`dsh-pwsh-local`**: 面向部署方与维护者的本地 PowerShell 执行器说明，用于选择、配置或排查基于 shell seam 的非隔离 PowerShell 命令执行。 ([README.zh.md](packages/dsh-pwsh-local/README.zh.md))
- **`dsh-pwsh-sandbox`**: 面向部署方与维护者的沙箱 PowerShell 执行器说明，用于选择、配置或排查受限 PowerShell 命令执行及其拒绝事实。 ([README.zh.md](packages/dsh-pwsh-sandbox/README.zh.md))
- **`dsh-repeat-tool-reminder`**: 建议性循环卫生 guard：当 agent（智能体）重复完全相同的工具调用时提醒模型，供选择、配置或排查此插件的用户与维护者阅读。 ([README.zh.md](packages/dsh-repeat-tool-reminder/README.zh.md))
- **`dsh-sandbox`**: 面向用户与维护者的进程沙箱服务约定，用于组合、使用或扩展与宿主共享文件系统和内核的子进程限制机制。 ([README.zh.md](packages/dsh-sandbox/README.zh.md))
- **`dsh-sandbox-local`**: 面向 Linux、macOS 或 Windows 上选择、配置或排查进程隔离的用户与维护者的本地各平台沙箱后端。 ([README.zh.md](packages/dsh-sandbox-local/README.zh.md))
- **`dsh-sandbox-policy`**: 面向需要在各项负责强制执行的能力之间组合、配置或排查文件操作策略的用户与维护者，提供共享的逐调用沙箱策略解析器与当前模型上下文。 ([README.zh.md](packages/dsh-sandbox-policy/README.zh.md))
- **`dsh-sandbox-windows-acl`**: 面向 Windows 上选择、配置或排查受限令牌进程隔离的用户与维护者的 Windows 写入限制沙箱后端。 ([README.zh.md](packages/dsh-sandbox-windows-acl/README.zh.md))
- **`dsh-schedule`**: 宿主级持久提醒与按会话绑定的共享任务管理。 ([README.zh.md](packages/dsh-schedule/README.zh.md))
- **`dsh-scope`**: 面向插件作者与维护者的作用域注册库，用于构建按 agent（智能体）或按分组隔离贡献的注册表或事件接口。 ([README.zh.md](packages/dsh-scope/README.zh.md))
- **`dsh-sdk-app`**: 面向启动 JSON-RPC harness 运行时的用户与维护者，说明 SDK stdio 应用 profile。 ([README.zh.md](packages/dsh-sdk-app/README.zh.md))
- **`dsh-sdk-jsonrpc-server`**: 面向让进程外 SDK 客户端在 DeepSeek Harness 运行时中打开会话并驱动 agent 的部署的 stdio JSON-RPC 服务插件。 ([README.zh.md](packages/dsh-sdk-jsonrpc-server/README.zh.md))
- **`dsh-sdk-minimal`**: 独立 SDK profile，提供持久 shell、图片读取、自动上下文压缩和 Session 工作目录工具，用于不含共享 base bundle 的极简跨平台 coding agent（编程智能体）。 ([README.zh.md](packages/dsh-sdk-minimal/README.zh.md))
- **`dsh-sdk-protocol`**: 面向客户端与服务端实现者的 SDK 协议格式（wire format）说明：Harness 运行时与其 SDK 客户端之间使用的按换行分帧 JSON-RPC 传输，以及具名的请求、结果与通知类型。 ([README.zh.md](packages/dsh-sdk-protocol/README.zh.md))
- **`dsh-session`**: 面向用户与维护者的事件溯源会话日志与内存存储说明，用于构建、检查或扩展每个 agent（智能体）交互背后的持久记录。 ([README.zh.md](packages/dsh-session/README.zh.md))
- **`dsh-session-checkpoint-policy`**: 面向用户与维护者的语义会话持久性检查点说明，用于部署不会在崩溃时丢失模型请求或工具副作用的持久化 agent（智能体）。 ([README.zh.md](packages/dsh-session-checkpoint-policy/README.zh.md))
- **`dsh-session-format`**: 纯函数式相邻会话格式规划、无损 JSON 值检查、仅标头迁移与物理编解码分派。 ([README.zh.md](packages/dsh-session-format/README.zh.md))
- **`dsh-session-format-catalog`**: 供持久化读取方使用的构建期静态第一方 Session 格式编解码器与相邻迁移装配。 ([README.zh.md](packages/dsh-session-format-catalog/README.zh.md))
- **`dsh-session-format-v0-to-v1`**: 冻结的已发布 v0 会话标头、事件与打包行解码器，以及到 v1 的恒等转换。 ([README.zh.md](packages/dsh-session-format-v0-to-v1/README.zh.md))
- **`dsh-session-format-v1-to-v2`**: 冻结的已发布 v1 Session 读取器，以及把 Assistant 流嵌入已发布 v2 事件的基数变化迁移。 ([README.zh.md](packages/dsh-session-format-v1-to-v2/README.zh.md))
- **`dsh-session-format-v2-to-v3`**: 完整的 V2 到 V3 会话转换：系统头节点、经过审计的引用、PTC 与预设名称、规范信封、保留与拒绝规则。 ([README.zh.md](packages/dsh-session-format-v2-to-v3/README.zh.md))
- **`dsh-session-format-v3-to-v4`**: 完整的 V3 到 V4 Session 转换与原生接纳：工具角色结果、生产者来源、父目录、引用重映射及拒绝规则。 ([README.zh.md](packages/dsh-session-format-v3-to-v4/README.zh.md))
- **`dsh-session-log-deepseek`**: 面向启用官方 DeepSeek 请求元数据的部署，增量上传规范会话日志。 ([README.zh.md](packages/dsh-session-log-deepseek/README.zh.md))
- **`dsh-session-log-export`**: Web 会话日志 ZIP 导出：Host 流式传输、认证下载路由、Session Header 操作与 /export 命令。 ([README.zh.md](packages/dsh-session-log-export/README.zh.md))
- **`dsh-session-persistence`**: 面向用户与维护者的持久会话存储 seam 说明，用于选择持久化后端、恢复会话，或按共享服务约定构建后端。 ([README.zh.md](packages/dsh-session-persistence/README.zh.md))
- **`dsh-session-persistence-jsonl`**: 面向部署方与维护者的随产品交付 JSONL 会话持久化后端说明，用于选择、配置或排查带可选 Zstandard 压缩的逐会话持久日志。 ([README.zh.md](packages/dsh-session-persistence-jsonl/README.zh.md))
- **`dsh-session-projection`**: 面向开发者与维护者的会话投影注册表说明，用于向客户端载体提供日志派生逐会话状态的完整当前值，或维护驱动约定。 ([README.zh.md](packages/dsh-session-projection/README.zh.md))
- **`dsh-session-projection-cache`**: 面向部署方与维护者的持久会话投影缓存说明，用于选择、配置或排查持久检查点、零 I/O 列表读取与加速的冷投影折叠。 ([README.zh.md](packages/dsh-session-projection-cache/README.zh.md))
- **`dsh-session-query`**: 面向消费方与后端作者的统一会话历史查询服务：对实时与持久化会话日志的精确读取、关系追踪与提供方无关过滤。 ([README.zh.md](packages/dsh-session-query/README.zh.md))
- **`dsh-session-query-sqlite`**: 面向部署方与维护者的 SQLite FTS5 会话历史全文搜索后端，用于选择、配置或排查查询服务之上的全文搜索。 ([README.zh.md](packages/dsh-session-query-sqlite/README.zh.md))
- **`dsh-session-reference`**: 跨会话快照引用与持久的不受信任模型上下文，供启用或排查 ctx.sessionReferenceResolver 的用户与维护者阅读。 ([README.zh.md](packages/dsh-session-reference/README.zh.md))
- **`dsh-session-stats`**: 面向客户端与维护者的全日志会话计数与墙钟时间说明，用于选择、组合或排查 sessionStats 投影单元。 ([README.zh.md](packages/dsh-session-stats/README.zh.md))
- **`dsh-session-telemetry`**: 面向部署方与后端作者的会话遥测捕获 seam 说明，用于选择上报后端、挂载脱敏规则或实现后端约定。 ([README.zh.md](packages/dsh-session-telemetry/README.zh.md))
- **`dsh-session-telemetry-otel`**: 面向部署方的 OpenTelemetry 会话遥测后端说明，用于选择模式、配置导出器或排查哪些数据离开本机。 ([README.zh.md](packages/dsh-session-telemetry-otel/README.zh.md))
- **`dsh-session-title`**: 面向用户与维护者的日志支持型会话标题说明，用于选择标题来源、配置服务或排查标题状态。 ([README.zh.md](packages/dsh-session-title/README.zh.md))
- **`dsh-session-title-all-prompts-llm`**: 面向用户与维护者的全消息 LLM（大语言模型）会话标题提供方说明，用于选择标题策略或排查自动标题生成。 ([README.zh.md](packages/dsh-session-title-all-prompts-llm/README.zh.md))
- **`dsh-session-title-first-prompt-llm`**: 面向用户与维护者的首消息 LLM（大语言模型）会话标题提供方说明，用于选择标题策略或排查自动标题生成。 ([README.zh.md](packages/dsh-session-title-first-prompt-llm/README.zh.md))
- **`dsh-session-title-llm`**: 面向会话标题提供方的共享模型执行策略：路由、上限、取消、请求记录与流式组装。 ([README.zh.md](packages/dsh-session-title-llm/README.zh.md))
- **`dsh-session-turn-outline`**: 面向组合或调试 turnOutline 投影单元的客户端与维护者的全量轮次大纲说明，支撑整会话轮次导航。 ([README.zh.md](packages/dsh-session-turn-outline/README.zh.md))
- **`dsh-settings`**: 通过 Config 派生表单查看和编辑插件的即时配置。 ([README.zh.md](packages/dsh-settings/README.zh.md))
- **`dsh-shell`**: 面向开发者与维护者的 shell 执行器 seam 说明，用于选择、组合或实现基于 ctx.shell 的命令执行。 ([README.zh.md](packages/dsh-shell/README.zh.md))
- **`dsh-shell-env`**: 受管 DSH_* shell 环境，供选择、配置或扩展每次模型 shell 调用所运行环境的使用者与维护者阅读。 ([README.zh.md](packages/dsh-shell-env/README.zh.md))
- **`dsh-skill`**: skill（技能）提供方注册表，供选择、配置或排查来自任意来源的 skill 如何被合并、解析与加载的用户与维护者阅读。 ([README.zh.md](packages/dsh-skill/README.zh.md))
- **`dsh-skill-badge`**: 随包附带的「powered by dsh」徽章 skill（技能），供启用、使用或排查该可选徽章提供方的用户与维护者阅读。 ([README.zh.md](packages/dsh-skill-badge/README.zh.md))
- **`dsh-skill-filesystem`**: 本地文件系统 skill 提供方，供编写本地 skill 或配置项目、自定义与用户 skill 根目录如何被发现与监视的用户与维护者阅读。 ([README.zh.md](packages/dsh-skill-filesystem/README.zh.md))
- **`dsh-skill-office`**: 为文档工作流提供渐进加载的 Office 创作与 CLI 操作技能。 ([README.zh.md](packages/dsh-skill-office/README.zh.md))
- **`dsh-spill`**: spill 存储服务：保存超大工具文本或已捕获的会话引用，并返回可用于取回内容的定位信息。 ([README.zh.md](packages/dsh-spill/README.zh.md))
- **`dsh-spill-local`**: 本地文件系统 spill 后端：spill 文本如何保存到私有会话级文件，并用 read 或 grep 取回。 ([README.zh.md](packages/dsh-spill-local/README.zh.md))
- **`dsh-spill-policy`**: 工具结果保留：文字和图片共享 token 预算，并通过完整结果文件恢复省略内容。 ([README.zh.md](packages/dsh-spill-policy/README.zh.md))
- **`dsh-storage`**: 存储枢纽（ctx.storage）：面向选择、挂载或排查具名存储后端与数据形式设施的组合方与维护者。 ([README.zh.md](packages/dsh-storage/README.zh.md))
- **`dsh-storage-domain`**: 领域数据形式（ctx.storageDomain）：面向在存储后端之上选择、挂载或排查经过 schema 校验、发出变更事件的 KV 领域的宿主与维护者。 ([README.zh.md](packages/dsh-storage-domain/README.zh.md))
- **`dsh-storage-json`**: JSON 存储后端：面向在配置根目录下选择、配置或排查整单元文件与逐记录文件的宿主与维护者。 ([README.zh.md](packages/dsh-storage-json/README.zh.md))
- **`dsh-subagent`**: 面向用户与维护者的 subagent 委派 seam，用于选择提供方后端、组装委派工具或排查子 agent（智能体）运行问题。 ([README.zh.md](packages/dsh-subagent/README.zh.md))
- **`dsh-subagent-fork-in-process`**: 面向用户与维护者的进程内 fork subagent 后端说明，用于选择、配置或排查以父级已完成轮次作初始内容的子 agent（智能体）。 ([README.zh.md](packages/dsh-subagent-fork-in-process/README.zh.md))
- **`dsh-subagent-spawn-in-process`**: 面向用户与维护者的进程内 spawn subagent 后端说明，用于选择、配置或排查全新子级委派。 ([README.zh.md](packages/dsh-subagent-spawn-in-process/README.zh.md))
- **`dsh-subprocess`**: 面向组合作者与能力消费方的子进程服务（`ctx.subprocess`）说明：启动、观察并终止受管子进程与终端会话。 ([README.zh.md](packages/dsh-subprocess/README.zh.md))
- **`dsh-subprocess-local`**: 子进程服务的本地宿主提供方：在宿主机器上运行由 OS 所有的受管范围与真实终端会话，并明确披露较弱的 fallback。 ([README.zh.md](packages/dsh-subprocess-local/README.zh.md))
- **`dsh-system-prompt`**: 面向用户与维护者的系统提示词组装说明，用于添加提示词段、变量、工具 schema 来源或配置面向模型的提示词。 ([README.zh.md](packages/dsh-system-prompt/README.zh.md))
- **`dsh-terminal`**: 面向部署方与消费方的持久终端会话说明，用于选择、组合或扩展限定所有者范围的 ctx.terminals 服务。 ([README.zh.md](packages/dsh-terminal/README.zh.md))
- **`dsh-terminal-bash`**: 持久终端会话的随产品交付的 shell 后端：在共享沙箱策略下启动交互式 bash 或 pwsh，带就绪检测与有界逐行输出。 ([README.zh.md](packages/dsh-terminal-bash/README.zh.md))
- **`dsh-time-context`**: 按步骤提供时钟上下文，包含当前时间、浏览器时区与经过时长，供调优本插件的用户与维护者阅读。 ([README.zh.md](packages/dsh-time-context/README.zh.md))
- **`dsh-timeout`**: 共享超时运算、截止时间融合与超时和取消分类，供需要限制调用方超时提示、启动 deadline 并在之后区分二者的能力使用。 ([README.zh.md](packages/dsh-timeout/README.zh.md))
- **`dsh-tmux-context`**: 可选的按轮次 tmux 位置上下文，供启用或调优 agent（智能体）的会话、window 与 pane 感知的用户与维护者阅读。 ([README.zh.md](packages/dsh-tmux-context/README.zh.md))
- **`dsh-token-meter`**: 面向用户与维护者的具备回放感知的 token 与上下文压力计量说明：评估提示词规模或构建压缩（compaction）与占用显示。 ([README.zh.md](packages/dsh-token-meter/README.zh.md))
- **`dsh-tool-ask-user`**: 基于 user-questions seam 的模型侧 ask_user_question 工具；供组合或排查交互式 agent（智能体）表面的用户与维护者阅读。 ([README.zh.md](packages/dsh-tool-ask-user/README.zh.md))
- **`dsh-tool-bash`**: 面向模型的 bash 工具，供选择、配置或排查一次性命令执行、后台任务与沙箱升权的使用者与维护者阅读。 ([README.zh.md](packages/dsh-tool-bash/README.zh.md))
- **`dsh-tool-bash-persistent`**: 面向模型的持久 bash 工具，供选择、配置或排查跨调用保留的按所有者隔离 shell 状态的使用者与维护者阅读。 ([README.zh.md](packages/dsh-tool-bash-persistent/README.zh.md))
- **`dsh-tool-call-timeout-policy`**: 为配合取消的工具调用设置协作式时间上限，并在超时流程完成后映射为清晰的模型错误，供选择或排查此插件的用户与维护者阅读。 ([README.zh.md](packages/dsh-tool-call-timeout-policy/README.zh.md))
- **`dsh-tool-cordis`**: 为开发和配置已安装 Harness 插件的 agent 提供只读运行时 API 查询。 ([README.zh.md](packages/dsh-tool-cordis/README.zh.md))
- **`dsh-tool-fs`**: 面向模型的 read、read_image、write 与 edit 工具：供组合或排查 agent 文件系统访问的用户与维护者使用。 ([README.zh.md](packages/dsh-tool-fs/README.zh.md))
- **`dsh-tool-fs-search`**: 面向模型的 glob 与 grep 发现工具：供组合或排查 agent（智能体）工作区搜索的用户与维护者使用。 ([README.zh.md](packages/dsh-tool-fs-search/README.zh.md))
- **`dsh-tool-goal`**: 面向选择、组合或排查 get_goal、create_goal 与 update_goal 的用户与维护者的模型侧 goal 工具说明。 ([README.zh.md](packages/dsh-tool-goal/README.zh.md))
- **`dsh-tool-jobs`**: 面向模型的后台任务控制，供选择、配置或排查 job_output、job_list、job_kill 与完成通知的用户与维护者阅读。 ([README.zh.md](packages/dsh-tool-jobs/README.zh.md))
- **`dsh-tool-present`**: 通过 present 声明交付可访问的文件；配置、Session 归属与源文件打开。 ([README.zh.md](packages/dsh-tool-present/README.zh.md))
- **`dsh-tool-pwsh`**: 面向模型的 pwsh 工具，供选择、配置或排查 Windows 上一次性 PowerShell 执行、后台任务与沙箱升权的使用者与维护者阅读。 ([README.zh.md](packages/dsh-tool-pwsh/README.zh.md))
- **`dsh-tool-pwsh-persistent`**: 面向模型的持久 pwsh 工具，供选择、配置或排查跨调用保留的按所有者隔离 PowerShell 状态的使用者与维护者阅读。 ([README.zh.md](packages/dsh-tool-pwsh-persistent/README.zh.md))
- **`dsh-tool-ralph`**: 面向模型的 ralph 工具：固定前台 agent loop（智能体循环），让全新 agent 围绕一个不可变目标迭代，供选择或配置此类迭代的用户与维护者阅读。 ([README.zh.md](packages/dsh-tool-ralph/README.zh.md))
- **`dsh-tool-schedule`**: 预设作用域的提醒管理工具（schedule_create、schedule_list、schedule_update、schedule_delete），基于宿主 ctx.schedule 服务，供选择哪些 agent 可以维护持久提醒的部署使用。 ([README.zh.md](packages/dsh-tool-schedule/README.zh.md))
- **`dsh-tool-session-query`**: 面向 agent（智能体）开发者与维护者、经工作区授权且面向模型的会话历史工具，用于选择、配置或排查既往会话搜索、追踪与事件读取。 ([README.zh.md](packages/dsh-tool-session-query/README.zh.md))
- **`dsh-tool-skill`**: 面向模型的 skill（技能）目录与加载工具，供希望了解 agent（智能体）看到的内容或配置会话 skill 目录的用户与维护者阅读。 ([README.zh.md](packages/dsh-tool-skill/README.zh.md))
- **`dsh-tool-str-replace-editor`**: 基于 `ctx.fs` 的独立 str_replace_editor 工具：供为 agent（智能体）组合 Claude Code 风格文件编辑能力的用户与维护者使用。 ([README.zh.md](packages/dsh-tool-str-replace-editor/README.zh.md))
- **`dsh-tool-subagent`**: 面向模型的 subagent 委派工具，供用户与维护者配置、组合或排查基于 subagent 提供方的委派。 ([README.zh.md](packages/dsh-tool-subagent/README.zh.md))
- **`dsh-tool-subagent-control`**: 供用户与维护者在组合或调试可继续子级控制功能时使用的全局 send_message、interrupt_agent 与 list_agents 工具。 ([README.zh.md](packages/dsh-tool-subagent-control/README.zh.md))
- **`dsh-tool-terminal`**: 面向需要跨调用终端状态的 agent（智能体）的 6 个持久终端工具，带所有者隔离、有界结果与可选后台发送。 ([README.zh.md](packages/dsh-tool-terminal/README.zh.md))
- **`dsh-tool-todo`**: 面向 DeepSeek Harness 会话日志的模型侧 todo_write 工具：整表替换、单一会话归属与 todos 投影，供选择、配置或排查该工具的用户与维护者阅读。 ([README.zh.md](packages/dsh-tool-todo/README.zh.md))
- **`dsh-tool-web`**: 构建于 ctx.web 之上的面向模型 web 工具（web_search、web_fetch）：部署方如何启用、配置并观察模型看到的搜索与抓取工具。 ([README.zh.md](packages/dsh-tool-web/README.zh.md))
- **`dsh-tool-workflow`**: 面向模型的工作流工具：运行扇出 subagent 的 JavaScript 编排脚本，供选择或配置模型驱动编排的用户与维护者阅读。 ([README.zh.md](packages/dsh-tool-workflow/README.zh.md))
- **`dsh-tool-working-directory`**: 使用同一工具读取 Session 的当前目录，或进入一个现有目录。相对路径变更基于当前目录解析。返回的绝对路径可传给其他工具。 ([README.zh.md](packages/dsh-tool-working-directory/README.zh.md))
- **`dsh-tool-workspace-dependencies`**: load_workspace_dependencies 工具：返回随包附带的 Python、Node.js 与 pnpm 的绝对路径，payload 可原地使用或安装到 Harness home。 ([README.zh.md](packages/dsh-tool-workspace-dependencies/README.zh.md))
- **`dsh-tools`**: 面向工具作者与维护者的工具注册表与执行流水线说明，用于注册、限制、呈现或调试面向模型的工具。 ([README.zh.md](packages/dsh-tools/README.zh.md))
- **`dsh-typert-loader`**: 生成的 Typert 产物所用的 Loader 集成：已挂载的包如何自动把宿主侧反射与 schema 贡献给运行时注册表。 ([README.zh.md](packages/dsh-typert-loader/README.zh.md))
- **`dsh-typert-protocol`**: 共享的 Typert Remote 协议：业务包、生成产物、Host Gateway 与 Client API 使用的装饰器、wire 描述符、编解码器与提供方约定。 ([README.zh.md](packages/dsh-typert-protocol/README.zh.md))
- **`dsh-typert-registry`**: 运行时 Typert 注册表：保存生成的包反射、惰性 Zod schema factory 与 Remote 调用描述符，并按需为消费方解析。 ([README.zh.md](packages/dsh-typert-registry/README.zh.md))
- **`dsh-user-approval`**: 与通道无关的一次性审批 seam；供组合应答者、设置策略或排查以拒绝方式关闭的权限决定的用户与维护者阅读。 ([README.zh.md](packages/dsh-user-approval/README.zh.md))
- **`dsh-user-questions`**: 基于 waterfall 的问答服务，用于工具、权限插件、本地 answerer 与 Agent-scoped Web 交互。 ([README.zh.md](packages/dsh-user-questions/README.zh.md))
- **`dsh-util-code-language`**: Client 代码界面与 Host read 卡片共享的唯一「扩展名 → 语法高亮语言」表。 ([README.zh.md](packages/dsh-util-code-language/README.zh.md))
- **`dsh-util-crypto`**: 面向替换仅安全上下文可用的 crypto.randomUUID 调用的维护者，说明跨运行时 UUID 生成。 ([README.zh.md](packages/dsh-util-crypto/README.zh.md))
- **`dsh-util-time`**: 面向在协议边界接收调用方所报时区的维护者，说明 IANA 时区校验与规范化。 ([README.zh.md](packages/dsh-util-time/README.zh.md))
- **`dsh-util-values`**: 供运行时包使用的无损 JSON 校验、分离式快照、深度冻结、结构相等与穷尽联合类型辅助函数。 ([README.zh.md](packages/dsh-util-values/README.zh.md))
- **`dsh-util-workspace-path`**: 浏览器安全的 Workspace 路径辅助函数：拼接相对路径、缩写 POSIX 主目录并生成显示标题。 ([README.zh.md](packages/dsh-util-workspace-path/README.zh.md))
- **`dsh-web`**: web 访问服务（ctx.web）：部署方与插件作者如何通过可互换的提供方搜索 web 与抓取 URL，以及统一的选择策略与错误词汇。 ([README.zh.md](packages/dsh-web/README.zh.md))
- **`dsh-web-app`**: dsh 的浏览器 GUI：交互式聊天、模型与设置管理、会话历史，供运行 dsh web 表层的用户使用。 ([README.zh.md](packages/dsh-web-app/README.zh.md))
- **`dsh-web-deepseek-api`**: DeepSeek Search 与 Fetch API 提供者、共享的鉴权与传输层、端点配置及标准化结果。 ([README.zh.md](packages/dsh-web-deepseek-api/README.zh.md))
- **`dsh-web-fetch-http`**: ctx.web 的匿名公共 HTTP(S) 抓取后端：部署方如何挂载有界、安全的 URL 抓取，含同源重定向与仅文本解码。 ([README.zh.md](packages/dsh-web-fetch-http/README.zh.md))
- **`dsh-web-frontend`**:  ([README.md](packages/dsh-web-frontend/README.md))
- **`dsh-web-search-deepseek`**: ctx.web 的 DeepSeek 搜索提供方：部署方如何通过 Anthropic 兼容 Messages API 挂载 DeepSeek 原生 web 搜索，并逐次解析凭据。 ([README.zh.md](packages/dsh-web-search-deepseek/README.zh.md))
- **`dsh-win32-process`**: 面向实现或排查 Windows ACL 沙箱与普通子进程 Job runner 的维护者，说明底层 Win32 进程原语。 ([README.zh.md](packages/dsh-win32-process/README.zh.md))
- **`dsh-workflow`**: 工作流编排能力：运行由模型编写的、扇出 subagent 的脚本，供选择或构建在 ctx.workflowEngine 之上的用户与维护者阅读。 ([README.zh.md](packages/dsh-workflow/README.zh.md))
- **`dsh-workflow-ptc`**: 通过共享的沙箱化 PTC Node 进程运行时执行工作流编排，保留工作流钩子、subagent 路由和调用方拥有的取消能力。 ([README.zh.md](packages/dsh-workflow-ptc/README.zh.md))
- **`dsh-working-directory`**: 改变一个 Session 的工作目录，同时保留已有进程各自的目录。所选目录可通过回放恢复，并出现在用户上下文中。当前目录消失时，只要原始项目仍然存在，就恢复到原始项目。 ([README.zh.md](packages/dsh-working-directory/README.zh.md))
- **`dsh-workspace`**: 面向选择、挂载或排查持久 workspace 记录与会话头校验成员资格的宿主的 Workspace 实体注册表（ctx.workspaceRegistry）说明。 ([README.zh.md](packages/dsh-workspace/README.zh.md))
- **`dsh-workspace-changes`**: 用 git 工作树快照和文件工具编辑前后的整文件捕获汇总每个顶层轮次改动的文件，以 workspace/changes Session 事件宣告，并在 Session 存活期间提供摘要和逐文件对比；配置、仓库要求与覆盖规则。 ([README.zh.md](packages/dsh-workspace-changes/README.zh.md))
- **`libreoffice-kit`**:  ([README.zh.md](packages/libreoffice-kit/README.zh.md))
- **`libreoffice-kit-win32-x64`**:  ([README.md](packages/libreoffice-kit-win32-x64/README.md))
- **`node-addon-system`**: 预编译 Landlock 启动器与异步 POSIX flock 的 JavaScript 入口。 ([README.zh.md](packages/node-addon-system/README.zh.md))
- **`schemastery`**:  ([README.md](packages/schemastery/README.md))

</details>
