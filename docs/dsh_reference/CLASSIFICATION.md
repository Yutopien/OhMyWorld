# DeepSeek Harness (DSH) 模块文档相关性分类全览

> **分类依据**：围绕《多智能体独立交互系统技术共识文档》中的 6 大核心目标（独立 API/模型隔离、独立人设提示词、独立插件/工具沙箱、独立技能、自主消息总线与交互拓扑/防爆熔断）进行评定。

## 目录

- [一、 强相关模块（核心骨干：必学必用，共 38 个）](#一-强相关模块核心骨干必学必用共--个)
- [二、 弱相关模块（生态支撑：按需引用与能力拓展，共 83 个）](#二-弱相关模块生态支撑按需引用与能力拓展共--个)
- [三、 不相关模块（系统周边：可直接忽略，共 186 个）](#三-不相关模块系统周边可直接忽略共--个)

---

## 一、 强相关模块（核心骨干：必学必用，共 38 个）

这些模块构成了开发本插件的**核心基础与直接技术支柱**。缺少对这些模块的理解，插件无法跑通隔离调度或智能体交互流程。

| 模块包名 | 定位/角色 | 在多智能体交互系统中的具体用途 | 文档链接 |
|---|---|---|---|
| `cordis` | **微内核框架底座** | 提供核心微内核、服务依赖注入（ctx.inject）以及作用域隔离（ctx.fork/isolate），是插件运行的宿主。 | [中文文档](packages/cordis/README.zh.md) |
| `cordis-plugin-group` | **插件分组服务** | 用于将多个相关子插件按逻辑组进行管理与批量启闭。 | [中文文档](packages/cordis-plugin-group/README.zh.md) |
| `cordis-plugin-loader` | **插件动态加载器** | 管理插件的加载、卸载与依赖拓扑解析，决定插件如何被引入系统。 | [中文文档](packages/cordis-plugin-loader/README.zh.md) |
| `dsh-agent` | **Agent 句柄与实时注册表** | 提供 ctx.agents 核心服务、创建智能体（create/resume）、获取句柄（AgentHandle）及监听 agent/* 事件。 | [中文文档](packages/dsh-agent/README.zh.md) |
| `dsh-agent-default-model` | **默认模型路由选择** | 决定新创建 Agent 的默认模型路由与回退策略。 | [中文文档](packages/dsh-agent-default-model/README.zh.md) |
| `dsh-agent-instructions` | **智能体工作区指令上下文** | 负责解析并向 Agent 上下文注入项目级规范与指导说明（如 AGENTS.md）。 | [中文文档](packages/dsh-agent-instructions/README.zh.md) |
| `dsh-agent-loop` | **Agent 驱动与推理循环** | 负责单轮/多轮推理周期的调度、LLM 调用包装、Turn/Step 状态机及 Tool Call 执行循环。 | [中文文档](packages/dsh-agent-loop/README.zh.md) |
| `dsh-agent-preset` | **声明式 Agent 预设** | 允许通过预设声明定义 Agent 包含的子插件集与初始特性。 | [中文文档](packages/dsh-agent-preset/README.zh.md) |
| `dsh-agent-preset-registry` | **Agent 预设注册表** | 管理多个 Agent 预设的注册、匹配与动态分发。 | [中文文档](packages/dsh-agent-preset-registry/README.zh.md) |
| `dsh-base` | **DSH 基础核心服务** | 定义了 DSH 的核心 Context 结构、通用能力与基础约定。 | [中文文档](packages/dsh-base/README.zh.md) |
| `dsh-credentials` | **凭据抽象与引用解析** | 凭证安全管理缝合层，实现 API Key 与机密信息的引用隔离而非明文硬编码。 | [中文文档](packages/dsh-credentials/README.zh.md) |
| `dsh-credentials-local` | **本地凭证存储提供方** | 从本地环境或加密存储中读取各渠道的 API 凭据。 | [中文文档](packages/dsh-credentials-local/README.zh.md) |
| `dsh-deepseek-llm-api-extensions` | **模型请求参数扩展** | 允许向模型请求动态注入自定义顶层参数。 | [中文文档](packages/dsh-deepseek-llm-api-extensions/README.zh.md) |
| `dsh-experimental-agent-team` | **官方团队协同实现（重点参考）** | 提供 Lead、具名 Teammates、直接信箱（Inbox）通信与共享持久任务板，是本插件的最佳参考范式。 | [中文文档](packages/dsh-experimental-agent-team/README.zh.md) |
| `dsh-experimental-tool-agent-team` | **团队协同模型工具集** | 官方暴露给模型的 9 个团队协同工具（如创建任务、发送消息、状态查询等）。 | [中文文档](packages/dsh-experimental-tool-agent-team/README.zh.md) |
| `dsh-llm` | **LLM 调用服务抽象** | 统一的多 Provider 推理发起接口、流式解析与参数封装。 | [中文文档](packages/dsh-llm/README.zh.md) |
| `dsh-llm-retry` | **推理重试与故障恢复** | 在步骤边界上处理网络或服务异常重试。 | [中文文档](packages/dsh-llm-retry/README.zh.md) |
| `dsh-persona` | **可组装 Agent 人设层** | 支持为单个 Agent 挂载专属人设定义，实现多角色身份隔离。 | [中文文档](packages/dsh-persona/README.zh.md) |
| `dsh-scope` | **作用域注册库** | 实现按 Agent 或按分组进行上下文隔离的注册表和隔离事件分发，是工具/配置物理隔离的核心机制。 | [中文文档](packages/dsh-scope/README.zh.md) |
| `dsh-session` | **会话模型与内存状态** | 管理每个 Agent 内部的事件溯源会话日志与当前内存状态。 | [中文文档](packages/dsh-session/README.zh.md) |
| `dsh-session-persistence` | **会话持久化抽象层** | 定义多智能体交互历史持久化到磁盘的通用接口规范。 | [中文文档](packages/dsh-session-persistence/README.zh.md) |
| `dsh-session-persistence-jsonl` | **JSONL 会话持久化实现** | 官方开箱即用的追加写入式持久化实现，记录完整的交互与消息流。 | [中文文档](packages/dsh-session-persistence-jsonl/README.zh.md) |
| `dsh-session-turn-outline` | **会话轮次大纲提取** | 将长上下文对话提炼为阶段性结构大纲，便于跨 Agent 上下文摘要传递。 | [中文文档](packages/dsh-session-turn-outline/README.zh.md) |
| `dsh-skill` | **技能提供方注册表** | 实现 Skills 的发现、按需解析与动态展开加载逻辑。 | [中文文档](packages/dsh-skill/README.zh.md) |
| `dsh-skill-filesystem` | **本地文件技能提供方** | 从项目目录或全局路径读取 Markdown/代码形式的自定义技能。 | [中文文档](packages/dsh-skill-filesystem/README.zh.md) |
| `dsh-subagent` | **Subagent 委派缝合层** | 定义子智能体的派生（spawn）、分叉（fork）、所有权与结果生命周期管理。 | [中文文档](packages/dsh-subagent/README.zh.md) |
| `dsh-subagent-fork-in-process` | **进程内子智能体分叉** | 实现继承父级会话历史的子智能体分叉执行机制。 | [中文文档](packages/dsh-subagent-fork-in-process/README.zh.md) |
| `dsh-subagent-spawn-in-process` | **进程内子智能体派生** | 实现进程内全新隔离子智能体的启动与执行上下文隔离。 | [中文文档](packages/dsh-subagent-spawn-in-process/README.zh.md) |
| `dsh-system-prompt` | **系统提示词组装管道** | 管理 System Prompt 的分层构建、动态段落注入与变量替换，是装配协作协议层的核心。 | [中文文档](packages/dsh-system-prompt/README.zh.md) |
| `dsh-token-meter` | **Token 计量与消耗跟踪** | 统计各次请求与各 Agent 消耗的 Token 数量，是安全熔断器（Budget Cap）的数据来源。 | [中文文档](packages/dsh-token-meter/README.zh.md) |
| `dsh-tool-cordis` | **Cordis 运行时反射工具** | 允许在运行时查询当前已安装插件与活跃服务，便于动态自省。 | [中文文档](packages/dsh-tool-cordis/README.zh.md) |
| `dsh-tool-skill` | **面向模型的技能加载工具** | 向 Agent 暴露动态加载和阅读特定技能指令的能力。 | [中文文档](packages/dsh-tool-skill/README.zh.md) |
| `dsh-tool-subagent` | **面向模型的子智能体工具** | 向主控模型暴露 subagent 工具以发起子任务派发。 | [中文文档](packages/dsh-tool-subagent/README.zh.md) |
| `dsh-tool-subagent-control` | **子智能体交互与控制工具** | 提供跨 Agent 的 send_message、interrupt_agent、list_agents 等实时控制能力。 | [中文文档](packages/dsh-tool-subagent-control/README.zh.md) |
| `dsh-tools` | **工具注册表与执行流水线** | 维护全局工具清单 ctx.tools，向模型注入 tool schemas，并负责执行前参数校验与拦截。 | [中文文档](packages/dsh-tools/README.zh.md) |
| `dsh-user-approval` | **操作审批与拦截策略** | 提供敏感操作的拦截确认机制，可用于熔断器或人机协作模式中的审核卡点。 | [中文文档](packages/dsh-user-approval/README.zh.md) |
| `dsh-workflow` | **工作流与编排引擎** | 提供由代码/模型驱动的并行扇出（fan-out）、多阶段 Pipeline 编排能力。 | [中文文档](packages/dsh-workflow/README.zh.md) |
| `dsh-workflow-ptc` | **代码化工作流执行环境** | 通过独立沙箱进程安全运行工作流编排脚本。 | [中文文档](packages/dsh-workflow-ptc/README.zh.md) |

---

## 二、 弱相关模块（生态支撑：按需引用与能力拓展，共 83 个）

这些模块分为两类：
1. **智能体执行工具集**：你的不同专员 Agent（如研发、搜索、文档专员）在工作时可能被分配调用的具体能力。
2. **开发辅助与运行时支撑**：配置 Schema 校验、底层文件沙箱、长文本溢出、会话持久化与上下文压缩等通用支撑服务。

| 模块包名 | 分类/定位 | 官方功能简述 | 文档链接 |
|---|---|---|---|
| `cosmokit` | Cordis 常用工具库（时间、对象操作、观察者模式） |  | [中文文档](packages/cosmokit/README.zh.md) |
| `dsh-atomic-write` | 文件原子写入防写坏保障 | 原子文件替换与跨进程写锁，供绝不允许在磁盘上留下不完整、被符号链接劫持或权限过宽内容的包使用。 | [中文文档](packages/dsh-atomic-write/README.zh.md) |
| `dsh-attachment` | 附件服务抽象 | 持久图片与文件附件，供用户与维护者在提示词与命令中附加、复用或排查上传内容。 | [中文文档](packages/dsh-attachment/README.zh.md) |
| `dsh-attachment-local` | 本地附件存储与引用 | DSH_HOME 下附加图片的本地存储，供用户与维护者选择或排查图片附件的存放位置。 | [中文文档](packages/dsh-attachment-local/README.zh.md) |
| `dsh-bash-local` | 本地 Bash 运行环境适配 | 面向部署方与维护者的默认 POSIX Bash 执行器说明，用于选择、配置或排查基于 shell seam 的非隔离命令执行。 | [中文文档](packages/dsh-bash-local/README.zh.md) |
| `dsh-bash-sandbox` | 沙箱 Bash 隔离环境 | 面向部署方与维护者的沙箱 Bash 执行器说明，用于选择、配置或排查受限命令执行及其拒绝与升权事实。 | [中文文档](packages/dsh-bash-sandbox/README.zh.md) |
| `dsh-compaction` | 长上下文压缩机制（用于防止 Token 爆仓） | 面向后端实现者与部署方的共享压缩约定：会话压缩做什么、何时使用，以及如何实现后端。 | [中文文档](packages/dsh-compaction/README.zh.md) |
| `dsh-compaction-basic` | 基础上下文摘要压缩 | 面向部署场景的自动会话压缩（compaction）：用于选择、调优或排查随 token 压力上升对较早历史进行摘要的方式。 | [中文文档](packages/dsh-compaction-basic/README.zh.md) |
| `dsh-compaction-image-offload` | 多模态图片移出与按需恢复 | 面向组合 compaction 的部署的图片省略执行器说明：支持图片的路由以请求超出图片预算拒绝时会发生什么。 | [中文文档](packages/dsh-compaction-image-offload/README.zh.md) |
| `dsh-compaction-tool-result-pruner` | 工具冗余输出剪裁 | 面向组合压缩（compaction）部署场景的工具输出修剪：选择大小限制或排查超大工具结果为何被缩短。 | [中文文档](packages/dsh-compaction-tool-result-pruner/README.zh.md) |
| `dsh-config-editor` | 配置项查看与编辑 | 保存当前 profile 配置，并通过 Loader 应用。 | [中文文档](packages/dsh-config-editor/README.zh.md) |
| `dsh-deque` | 高效双端队列（用于内存消息流缓冲） | 供 Host 和浏览器包使用的环形双端队列，提供摊销常数时间的队列操作、已移除条目的即时释放和有界空闲存储。 | [中文文档](packages/dsh-deque/README.zh.md) |
| `dsh-fs` | 文件系统服务约定（ctx.fs） | `ctx.fs` 文件系统服务约定：面向选择或挂载文件系统后端的部署方，以及实现后端的开发者。 | [中文文档](packages/dsh-fs/README.zh.md) |
| `dsh-fs-local` | 本地文件系统后端实现 | `ctx.fs` 的宿主文件系统后端：面向选择或排查本地文件访问的部署方与维护者。 | [中文文档](packages/dsh-fs-local/README.zh.md) |
| `dsh-fs-sandbox` | 沙箱化文件系统隔离层 | 强制沙箱的 `ctx.fs` 后端：面向把模型文件变更限制在会话工作区内的部署方与维护者。 | [中文文档](packages/dsh-fs-sandbox/README.zh.md) |
| `dsh-goal` | 长目标跟踪管理服务 | 面向选择、配置或排查同会话持久 goal 服务的用户与维护者：每会话一个持久的完成目标。 | [中文文档](packages/dsh-goal/README.zh.md) |
| `dsh-goal-round-driver` | 目标多轮推进循环驱动 | 面向选择、组合或排查自动 Goal Round 的用户与维护者的同会话续行驱动器说明。 | [中文文档](packages/dsh-goal-round-driver/README.zh.md) |
| `dsh-home-paths` | 用户主目录与 DSH 数据存储路径解析 | DeepSeek Harness 主目录与共享 agent 配置根目录的共享解析，以及用户数据路径、波浪号展开与稳定监听路径。 | [中文文档](packages/dsh-home-paths/README.zh.md) |
| `dsh-http-proxy` | 网络代理配置与路由 | Harness 的出站 HTTP 代理支持：从启动环境解析出的一份策略，如何覆盖到 Node fetch 本来会直连的每一个请求。 | [中文文档](packages/dsh-http-proxy/README.zh.md) |
| `dsh-jobs` | 异步后台作业服务 | 后台任务注册表约定，供组合、实现或排查后台工作的用户与维护者阅读：id、归属、生命周期、输出环与事件流。 | [中文文档](packages/dsh-jobs/README.zh.md) |
| `dsh-jobs-local` | 本地后台作业实现 | 进程本地后台任务注册表，供组合、容量评估或排查进程内任务的用户与维护者阅读：按所有者的准入、生命周期与销毁。 | [中文文档](packages/dsh-jobs-local/README.zh.md) |
| `dsh-launch-environment` | 启动运行环境参数检测 | 本次运行环境的不可变快照，记住每个值来自哪一层；供必须以不信任压平 process.env 的方式解析面向用户值的包使用。 | [中文文档](packages/dsh-launch-environment/README.zh.md) |
| `dsh-package-manifest` | 插件与模块包元数据解析 | 包身份、运行时要求和 DSH 插件元数据的共享 TypeScript 声明。 | [中文文档](packages/dsh-package-manifest/README.zh.md) |
| `dsh-plan-mode` | 计划模式状态机（用于流水线与主管模式） | 面向用户与维护者的计划模式说明：用于选择、配置或排查带部署引导、/plan 命令与经用户评审退出的逐 agent（智能体）规划功能。 | [中文文档](packages/dsh-plan-mode/README.zh.md) |
| `dsh-plugin-manager` | 插件安装与依赖管理 | 通过 Web 侧边栏或 agent 启停 profile 插件，并安装、删除或选择组合包。 | [中文文档](packages/dsh-plugin-manager/README.zh.md) |
| `dsh-plugin-market` | 插件市场服务 | 读取用户配置的插件市场索引的 Host 服务，提供安装状态、兼容性以及只读的 plugin_market 工具。 | [中文文档](packages/dsh-plugin-market/README.zh.md) |
| `dsh-plugin-market-index` | 插件市场索引检索 | 供 DSH 读取器和索引生成器使用的插件市场索引格式 1 校验与安装参数。 | [中文文档](packages/dsh-plugin-market-index/README.zh.md) |
| `dsh-pwsh-local` | 本地 PowerShell 运行环境适配 | 面向部署方与维护者的本地 PowerShell 执行器说明，用于选择、配置或排查基于 shell seam 的非隔离 PowerShell 命令执行。 | [中文文档](packages/dsh-pwsh-local/README.zh.md) |
| `dsh-pwsh-sandbox` | 沙箱 PowerShell 隔离环境 | 面向部署方与维护者的沙箱 PowerShell 执行器说明，用于选择、配置或排查受限 PowerShell 命令执行及其拒绝事实。 | [中文文档](packages/dsh-pwsh-sandbox/README.zh.md) |
| `dsh-sandbox` | 进程沙箱与权限管理机制 | 面向用户与维护者的进程沙箱服务约定，用于组合、使用或扩展与宿主共享文件系统和内核的子进程限制机制。 | [中文文档](packages/dsh-sandbox/README.zh.md) |
| `dsh-sandbox-local` | 本地沙箱实现 | 面向 Linux、macOS 或 Windows 上选择、配置或排查进程隔离的用户与维护者的本地各平台沙箱后端。 | [中文文档](packages/dsh-sandbox-local/README.zh.md) |
| `dsh-sandbox-policy` | 沙箱权限策略定义 | 面向需要在各项负责强制执行的能力之间组合、配置或排查文件操作策略的用户与维护者，提供共享的逐调用沙箱策略解析器与当前模型上下文。 | [中文文档](packages/dsh-sandbox-policy/README.zh.md) |
| `dsh-sandbox-windows-acl` | Windows ACL 权限修复与安全管控 | 面向 Windows 上选择、配置或排查受限令牌进程隔离的用户与维护者的 Windows 写入限制沙箱后端。 | [中文文档](packages/dsh-sandbox-windows-acl/README.zh.md) |
| `dsh-schedule` | 计划提醒与定时轮询服务 | 宿主级持久提醒与按会话绑定的共享任务管理。 | [中文文档](packages/dsh-schedule/README.zh.md) |
| `dsh-session-checkpoint-policy` | 会话检查点与快照策略 | 面向用户与维护者的语义会话持久性检查点说明，用于部署不会在崩溃时丢失模型请求或工具副作用的持久化 agent（智能体）。 | [中文文档](packages/dsh-session-checkpoint-policy/README.zh.md) |
| `dsh-session-format` | 会话多版本格式转换抽象 | 纯函数式相邻会话格式规划、无损 JSON 值检查、仅标头迁移与物理编解码分派。 | [中文文档](packages/dsh-session-format/README.zh.md) |
| `dsh-session-log-deepseek` | 会话日志格式化与结构导出 | 面向启用官方 DeepSeek 请求元数据的部署，增量上传规范会话日志。 | [中文文档](packages/dsh-session-log-deepseek/README.zh.md) |
| `dsh-session-log-export` | 会话日志导出服务 | Web 会话日志 ZIP 导出：Host 流式传输、认证下载路由、Session Header 操作与 /export 命令。 | [中文文档](packages/dsh-session-log-export/README.zh.md) |
| `dsh-session-query` | 会话历史通用查询接口 | 面向消费方与后端作者的统一会话历史查询服务：对实时与持久化会话日志的精确读取、关系追踪与提供方无关过滤。 | [中文文档](packages/dsh-session-query/README.zh.md) |
| `dsh-session-query-sqlite` | 基于 SQLite 的会话历史搜索 | 面向部署方与维护者的 SQLite FTS5 会话历史全文搜索后端，用于选择、配置或排查查询服务之上的全文搜索。 | [中文文档](packages/dsh-session-query-sqlite/README.zh.md) |
| `dsh-session-reference` | 跨会话引用与快照加载 | 跨会话快照引用与持久的不受信任模型上下文，供启用或排查 ctx.sessionReferenceResolver 的用户与维护者阅读。 | [中文文档](packages/dsh-session-reference/README.zh.md) |
| `dsh-session-stats` | 会话耗时与执行统计 | 面向客户端与维护者的全日志会话计数与墙钟时间说明，用于选择、组合或排查 sessionStats 投影单元。 | [中文文档](packages/dsh-session-stats/README.zh.md) |
| `dsh-settings` | 全局设置管理服务 | 通过 Config 派生表单查看和编辑插件的即时配置。 | [中文文档](packages/dsh-settings/README.zh.md) |
| `dsh-shell` | 终端 Shell 服务抽象 | 面向开发者与维护者的 shell 执行器 seam 说明，用于选择、组合或实现基于 ctx.shell 的命令执行。 | [中文文档](packages/dsh-shell/README.zh.md) |
| `dsh-shell-env` | Shell 环境变量管理 | 受管 DSH_* shell 环境，供选择、配置或扩展每次模型 shell 调用所运行环境的使用者与维护者阅读。 | [中文文档](packages/dsh-shell-env/README.zh.md) |
| `dsh-spill` | 长输出暂存溢出机制 | spill 存储服务：保存超大工具文本或已捕获的会话引用，并返回可用于取回内容的定位信息。 | [中文文档](packages/dsh-spill/README.zh.md) |
| `dsh-spill-local` | 本地文件溢出暂存实现 | 本地文件系统 spill 后端：spill 文本如何保存到私有会话级文件，并用 read 或 grep 取回。 | [中文文档](packages/dsh-spill-local/README.zh.md) |
| `dsh-spill-policy` | 长文本截断与溢出策略 | 工具结果保留：文字和图片共享 token 预算，并通过完整结果文件恢复省略内容。 | [中文文档](packages/dsh-spill-policy/README.zh.md) |
| `dsh-storage` | 轻量级持久存储抽象 | 存储枢纽（ctx.storage）：面向选择、挂载或排查具名存储后端与数据形式设施的组合方与维护者。 | [中文文档](packages/dsh-storage/README.zh.md) |
| `dsh-storage-domain` | 领域隔离的存储命名空间 | 领域数据形式（ctx.storageDomain）：面向在存储后端之上选择、挂载或排查经过 schema 校验、发出变更事件的 KV 领域的宿主与维护者。 | [中文文档](packages/dsh-storage-domain/README.zh.md) |
| `dsh-storage-json` | JSON 文件存储后端 | JSON 存储后端：面向在配置根目录下选择、配置或排查整单元文件与逐记录文件的宿主与维护者。 | [中文文档](packages/dsh-storage-json/README.zh.md) |
| `dsh-subprocess` | 子进程调用服务抽象 | 面向组合作者与能力消费方的子进程服务（`ctx.subprocess`）说明：启动、观察并终止受管子进程与终端会话。 | [中文文档](packages/dsh-subprocess/README.zh.md) |
| `dsh-subprocess-local` | 本地子进程驱动 | 子进程服务的本地宿主提供方：在宿主机器上运行由 OS 所有的受管范围与真实终端会话，并明确披露较弱的 fallback。 | [中文文档](packages/dsh-subprocess-local/README.zh.md) |
| `dsh-terminal` | 交互式终端服务 | 面向部署方与消费方的持久终端会话说明，用于选择、组合或扩展限定所有者范围的 ctx.terminals 服务。 | [中文文档](packages/dsh-terminal/README.zh.md) |
| `dsh-terminal-bash` | Bash 交互式终端适配 | 持久终端会话的随产品交付的 shell 后端：在共享沙箱策略下启动交互式 bash 或 pwsh，带就绪检测与有界逐行输出。 | [中文文档](packages/dsh-terminal-bash/README.zh.md) |
| `dsh-timeout` | 超时控制与取消信号管理 | 共享超时运算、截止时间融合与超时和取消分类，供需要限制调用方超时提示、启动 deadline 并在之后区分二者的能力使用。 | [中文文档](packages/dsh-timeout/README.zh.md) |
| `dsh-tool-ask-user` | 人机交互提问工具（ask_user_question） | 基于 user-questions seam 的模型侧 ask_user_question 工具；供组合或排查交互式 agent（智能体）表面的用户与维护者阅读。 | [中文文档](packages/dsh-tool-ask-user/README.zh.md) |
| `dsh-tool-bash` | Bash 命令执行工具 | 面向模型的 bash 工具，供选择、配置或排查一次性命令执行、后台任务与沙箱升权的使用者与维护者阅读。 | [中文文档](packages/dsh-tool-bash/README.zh.md) |
| `dsh-tool-bash-persistent` | 持久化 Bash 终端执行工具 | 面向模型的持久 bash 工具，供选择、配置或排查跨调用保留的按所有者隔离 shell 状态的使用者与维护者阅读。 | [中文文档](packages/dsh-tool-bash-persistent/README.zh.md) |
| `dsh-tool-fs` | 文件基础读写工具（read, write, edit） | 面向模型的 read、read_image、write 与 edit 工具：供组合或排查 agent 文件系统访问的用户与维护者使用。 | [中文文档](packages/dsh-tool-fs/README.zh.md) |
| `dsh-tool-fs-search` | 文件搜索与发现工具（glob, grep） | 面向模型的 glob 与 grep 发现工具：供组合或排查 agent（智能体）工作区搜索的用户与维护者使用。 | [中文文档](packages/dsh-tool-fs-search/README.zh.md) |
| `dsh-tool-goal` | 面向模型的目标管理工具 | 面向选择、组合或排查 get_goal、create_goal 与 update_goal 的用户与维护者的模型侧 goal 工具说明。 | [中文文档](packages/dsh-tool-goal/README.zh.md) |
| `dsh-tool-jobs` | 后台任务管理工具 | 面向模型的后台任务控制，供选择、配置或排查 job_output、job_list、job_kill 与完成通知的用户与维护者阅读。 | [中文文档](packages/dsh-tool-jobs/README.zh.md) |
| `dsh-tool-present` | 交付物产出与展示工具（present） | 通过 present 声明交付可访问的文件；配置、Session 归属与源文件打开。 | [中文文档](packages/dsh-tool-present/README.zh.md) |
| `dsh-tool-pwsh` | PowerShell 执行工具 | 面向模型的 pwsh 工具，供选择、配置或排查 Windows 上一次性 PowerShell 执行、后台任务与沙箱升权的使用者与维护者阅读。 | [中文文档](packages/dsh-tool-pwsh/README.zh.md) |
| `dsh-tool-pwsh-persistent` | 持久化 PowerShell 执行工具 | 面向模型的持久 pwsh 工具，供选择、配置或排查跨调用保留的按所有者隔离 PowerShell 状态的使用者与维护者阅读。 | [中文文档](packages/dsh-tool-pwsh-persistent/README.zh.md) |
| `dsh-tool-schedule` | 定时任务与计划调度工具 | 预设作用域的提醒管理工具（schedule_create、schedule_list、schedule_update、schedule_delete），基于宿主 ctx.schedule 服务，供选择哪些 agent 可以维护持久提醒的部署使用。 | [中文文档](packages/dsh-tool-schedule/README.zh.md) |
| `dsh-tool-str-replace-editor` | 基于文本块替换的代码编辑工具 | 基于 `ctx.fs` 的独立 str_replace_editor 工具：供为 agent（智能体）组合 Claude Code 风格文件编辑能力的用户与维护者使用。 | [中文文档](packages/dsh-tool-str-replace-editor/README.zh.md) |
| `dsh-tool-todo` | 任务清单管理工具（todo_write） | 面向 DeepSeek Harness 会话日志的模型侧 todo_write 工具：整表替换、单一会话归属与 todos 投影，供选择、配置或排查该工具的用户与维护者阅读。 | [中文文档](packages/dsh-tool-todo/README.zh.md) |
| `dsh-tool-web` | 网络请求与网页抓取工具 | 构建于 ctx.web 之上的面向模型 web 工具（web_search、web_fetch）：部署方如何启用、配置并观察模型看到的搜索与抓取工具。 | [中文文档](packages/dsh-tool-web/README.zh.md) |
| `dsh-tool-working-directory` | 工作目录切换与读取工具 | 使用同一工具读取 Session 的当前目录，或进入一个现有目录。相对路径变更基于当前目录解析。返回的绝对路径可传给其他工具。 | [中文文档](packages/dsh-tool-working-directory/README.zh.md) |
| `dsh-tool-workspace-dependencies` | 工作区依赖环境与执行器探查工具 | load_workspace_dependencies 工具：返回随包附带的 Python、Node.js 与 pnpm 的绝对路径，payload 可原地使用或安装到 Harness home。 | [中文文档](packages/dsh-tool-workspace-dependencies/README.zh.md) |
| `dsh-util-code-language` | 编程语言识别与代码块处理 | Client 代码界面与 Host read 卡片共享的唯一「扩展名 → 语法高亮语言」表。 | [中文文档](packages/dsh-util-code-language/README.zh.md) |
| `dsh-util-crypto` | 加密与哈希计算工具 | 面向替换仅安全上下文可用的 crypto.randomUUID 调用的维护者，说明跨运行时 UUID 生成。 | [中文文档](packages/dsh-util-crypto/README.zh.md) |
| `dsh-util-time` | 时间格式化与时区处理工具 | 面向在协议边界接收调用方所报时区的维护者，说明 IANA 时区校验与规范化。 | [中文文档](packages/dsh-util-time/README.zh.md) |
| `dsh-util-values` | 参数校验与值提取辅助库 | 供运行时包使用的无损 JSON 校验、分离式快照、深度冻结、结构相等与穷尽联合类型辅助函数。 | [中文文档](packages/dsh-util-values/README.zh.md) |
| `dsh-util-workspace-path` | 工作区路径规范化工具 | 浏览器安全的 Workspace 路径辅助函数：拼接相对路径、缩写 POSIX 主目录并生成显示标题。 | [中文文档](packages/dsh-util-workspace-path/README.zh.md) |
| `dsh-web-fetch-http` | HTTP 页面获取能力 | ctx.web 的匿名公共 HTTP(S) 抓取后端：部署方如何挂载有界、安全的 URL 抓取，含同源重定向与仅文本解码。 | [中文文档](packages/dsh-web-fetch-http/README.zh.md) |
| `dsh-web-search-deepseek` | 官方 Web 搜索能力 | ctx.web 的 DeepSeek 搜索提供方：部署方如何通过 Anthropic 兼容 Messages API 挂载 DeepSeek 原生 web 搜索，并逐次解析凭据。 | [中文文档](packages/dsh-web-search-deepseek/README.zh.md) |
| `dsh-working-directory` | 工作目录状态管理 | 改变一个 Session 的工作目录，同时保留已有进程各自的目录。所选目录可通过回放恢复，并出现在用户上下文中。当前目录消失时，只要原始项目仍然存在，就恢复到原始项目。 | [中文文档](packages/dsh-working-directory/README.zh.md) |
| `dsh-workspace` | 工作区路径与边界管理 | 面向选择、挂载或排查持久 workspace 记录与会话头校验成员资格的宿主的 Workspace 实体注册表（ctx.workspaceRegistry）说明。 | [中文文档](packages/dsh-workspace/README.zh.md) |
| `dsh-workspace-changes` | 工作区文件变动监听 | 用 git 工作树快照和文件工具编辑前后的整文件捕获汇总每个顶层轮次改动的文件，以 workspace/changes Session 事件宣告，并在 Session 存活期间提供摘要和逐文件对比；配置、仓库要求与覆盖规则。 | [中文文档](packages/dsh-workspace-changes/README.zh.md) |
| `schemastery` | 强类型配置 Schema 校验库（用于插件配置项类型定义） |  | [中文文档](packages/schemastery/README.zh.md) |

---

## 三、 不相关模块（系统周边：可直接忽略，共 186 个）

这些模块属于 DSH 的前端 UI、特定协议适配器（ACP/SDK/JSON-RPC）、遥测监控上报或特定外部硬件/生态扩展，**开发本插件时完全无需查阅**。

| 模块分类 | 包含模块数量 | 典型包名示例 | 为什么不相关 |
|---|---|---|---|
| 周边辅助支持或与多智能体交互逻辑解耦的独立功能 | 81 | `cordis-plugin-include`, `cordis-plugin-timer`, `dsh` 等 81 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 自动化 Agent Client Protocol (ACP) 通信协议 | 2 | `dsh-acp`, `dsh-acp-app` | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| HTTP/WebSocket 服务端 API 控制器 | 10 | `dsh-api-account-controller`, `dsh-api-gateway`, `dsh-api-job-controller` 等 10 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 品牌 Logo 与 UI 主题资产 | 1 | `dsh-brand` | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| Web/Desktop 前端 UI 界面组件与渲染逻辑 | 63 | `dsh-client-connection`, `dsh-client-file-upload`, `dsh-client-hmr` 等 63 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 语音识别/语音交互等专用硬件接入 | 5 | `dsh-experimental-api-speech-to-text`, `dsh-experimental-client-ui-voice-input`, `dsh-experimental-speech-to-text` 等 5 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 多语言翻译扩展包 | 3 | `dsh-experimental-client-ui-cot-translation`, `dsh-experimental-cot-translation-bundle`, `dsh-experimental-translator` | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 桌面系统原生文件选择对话框 | 5 | `dsh-host-directory-picker`, `dsh-host-directory-picker-auto`, `dsh-host-directory-picker-browse` 等 5 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 系统遥测、指标采集与 OpenTelemetry 上报 | 4 | `dsh-host-product-telemetry-otel`, `dsh-otel`, `dsh-session-telemetry` 等 4 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 文档格式转码等垂直业务依赖 | 4 | `dsh-office-to-pdf`, `dsh-skill-office`, `libreoffice-kit` 等 4 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 外部 JSON-RPC SDK 协议与独立服务端 | 4 | `dsh-sdk-app`, `dsh-sdk-jsonrpc-server`, `dsh-sdk-minimal` 等 4 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |
| 旧版本会话数据格式向下兼容迁移工具 | 4 | `dsh-session-format-v0-to-v1`, `dsh-session-format-v1-to-v2`, `dsh-session-format-v2-to-v3` 等 4 个包 | 属于外层展示/特定协议层，与插件的智能体内核调度逻辑解耦 |

<details>
<summary>点击展开查看所有不相关模块详细清单</summary>

- `cordis-plugin-include` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/cordis-plugin-include/README.zh.md)
- `cordis-plugin-timer` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/cordis-plugin-timer/README.zh.md)
- `dsh` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh/README.zh.md)
- `dsh-acp` (自动化 Agent Client Protocol (ACP) 通信协议) - [文档](packages/dsh-acp/README.zh.md)
- `dsh-acp-app` (自动化 Agent Client Protocol (ACP) 通信协议) - [文档](packages/dsh-acp-app/README.zh.md)
- `dsh-agent-tool-presentation` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-agent-tool-presentation/README.zh.md)
- `dsh-anonymous-user-id` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-anonymous-user-id/README.zh.md)
- `dsh-api-account-controller` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-account-controller/README.zh.md)
- `dsh-api-gateway` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-gateway/README.zh.md)
- `dsh-api-job-controller` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-job-controller/README.zh.md)
- `dsh-api-remote-access` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-remote-access/README.zh.md)
- `dsh-api-remotes` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-remotes/README.zh.md)
- `dsh-api-session-controller` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-session-controller/README.zh.md)
- `dsh-api-settings-controller` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-settings-controller/README.zh.md)
- `dsh-api-terminal-controller` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-terminal-controller/README.zh.md)
- `dsh-api-workspace-controller` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-workspace-controller/README.zh.md)
- `dsh-api-workspace-files` (HTTP/WebSocket 服务端 API 控制器) - [文档](packages/dsh-api-workspace-files/README.zh.md)
- `dsh-app-boot` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-app-boot/README.zh.md)
- `dsh-authorization` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-authorization/README.zh.md)
- `dsh-brand` (品牌 Logo 与 UI 主题资产) - [文档](packages/dsh-brand/README.zh.md)
- `dsh-chunked-list` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-chunked-list/README.zh.md)
- `dsh-client-connection` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-connection/README.zh.md)
- `dsh-client-file-upload` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-file-upload/README.zh.md)
- `dsh-client-hmr` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-hmr/README.zh.md)
- `dsh-client-locale` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-locale/README.zh.md)
- `dsh-client-modules` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-modules/README.zh.md)
- `dsh-client-product-analytics` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-product-analytics/README.zh.md)
- `dsh-client-resources` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-resources/README.zh.md)
- `dsh-client-shortcuts` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-shortcuts/README.zh.md)
- `dsh-client-ui-agent-preset` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-agent-preset/README.zh.md)
- `dsh-client-ui-approval` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-approval/README.zh.md)
- `dsh-client-ui-attachment` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-attachment/README.zh.md)
- `dsh-client-ui-brand-official` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-brand-official/README.zh.md)
- `dsh-client-ui-chat` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-chat/README.zh.md)
- `dsh-client-ui-commands` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-commands/README.zh.md)
- `dsh-client-ui-conversation` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-conversation/README.zh.md)
- `dsh-client-ui-cordis` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-cordis/README.zh.md)
- `dsh-client-ui-deepseek-model-label-1017` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-deepseek-model-label-1017/README.zh.md)
- `dsh-client-ui-deliverables` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-deliverables/README.zh.md)
- `dsh-client-ui-directory-picker-browse` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-directory-picker-browse/README.zh.md)
- `dsh-client-ui-directory-picker-native` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-directory-picker-native/README.zh.md)
- `dsh-client-ui-entry-customization` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-entry-customization/README.zh.md)
- `dsh-client-ui-goal` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-goal/README.zh.md)
- `dsh-client-ui-input-trigger` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-input-trigger/README.zh.md)
- `dsh-client-ui-jobs` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-jobs/README.zh.md)
- `dsh-client-ui-layout` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-layout/README.zh.md)
- `dsh-client-ui-message-feedback` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-message-feedback/README.zh.md)
- `dsh-client-ui-model-selection` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-model-selection/README.zh.md)
- `dsh-client-ui-open-in-app` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-open-in-app/README.zh.md)
- `dsh-client-ui-permission-presets` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-permission-presets/README.zh.md)
- `dsh-client-ui-plan` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-plan/README.zh.md)
- `dsh-client-ui-plugin-manager` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-plugin-manager/README.zh.md)
- `dsh-client-ui-plugin-market` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-plugin-market/README.zh.md)
- `dsh-client-ui-reference` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-reference/README.zh.md)
- `dsh-client-ui-renderer` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-renderer/README.zh.md)
- `dsh-client-ui-schedule` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-schedule/README.zh.md)
- `dsh-client-ui-secret-mask` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-secret-mask/README.zh.md)
- `dsh-client-ui-session` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-session/README.zh.md)
- `dsh-client-ui-settings` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings/README.zh.md)
- `dsh-client-ui-settings-account` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-account/README.zh.md)
- `dsh-client-ui-settings-agent-loop` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-agent-loop/README.zh.md)
- `dsh-client-ui-settings-general` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-general/README.zh.md)
- `dsh-client-ui-settings-models` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-models/README.zh.md)
- `dsh-client-ui-settings-plugin-inventory` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-plugin-inventory/README.zh.md)
- `dsh-client-ui-settings-plugins` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-plugins/README.zh.md)
- `dsh-client-ui-settings-session-log` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-session-log/README.zh.md)
- `dsh-client-ui-settings-shell` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-shell/README.zh.md)
- `dsh-client-ui-settings-subagent` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-subagent/README.zh.md)
- `dsh-client-ui-settings-web-search` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-settings-web-search/README.zh.md)
- `dsh-client-ui-shortcuts` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-shortcuts/README.zh.md)
- `dsh-client-ui-sidebar` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-sidebar/README.zh.md)
- `dsh-client-ui-sidebar-browser` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-sidebar-browser/README.zh.md)
- `dsh-client-ui-sidebar-documentpreview` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-sidebar-documentpreview/README.zh.md)
- `dsh-client-ui-sidebar-files` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-sidebar-files/README.zh.md)
- `dsh-client-ui-sidebar-right` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-sidebar-right/README.zh.md)
- `dsh-client-ui-sidebar-terminal` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-sidebar-terminal/README.zh.md)
- `dsh-client-ui-skill` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-skill/README.zh.md)
- `dsh-client-ui-subagent` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-subagent/README.zh.md)
- `dsh-client-ui-theme` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-theme/README.zh.md)
- `dsh-client-ui-tool` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-tool/README.zh.md)
- `dsh-client-ui-trajectory` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-trajectory/README.zh.md)
- `dsh-client-ui-user-questions` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-user-questions/README.zh.md)
- `dsh-client-ui-workflow-run` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-workflow-run/README.zh.md)
- `dsh-client-ui-workspace` (Web/Desktop 前端 UI 界面组件与渲染逻辑) - [文档](packages/dsh-client-ui-workspace/README.zh.md)
- `dsh-cmdline` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-cmdline/README.zh.md)
- `dsh-command-compact` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-command-compact/README.zh.md)
- `dsh-command-feedback` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-command-feedback/README.zh.md)
- `dsh-command-goal` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-command-goal/README.zh.md)
- `dsh-commands` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-commands/README.zh.md)
- `dsh-cordis-client-runner` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-cordis-client-runner/README.zh.md)
- `dsh-cordis-host-runner` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-cordis-host-runner/README.zh.md)
- `dsh-deepseek-account` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-deepseek-account/README.zh.md)
- `dsh-deepseek-account-platform` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-deepseek-account-platform/README.zh.md)
- `dsh-desktop-host` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-desktop-host/README.zh.md)
- `dsh-experimental-agent-team-profile` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-agent-team-profile/README.zh.md)
- `dsh-experimental-api-speech-to-text` (语音识别/语音交互等专用硬件接入) - [文档](packages/dsh-experimental-api-speech-to-text/README.zh.md)
- `dsh-experimental-auto-review` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-auto-review/README.zh.md)
- `dsh-experimental-badge-skill-bundle` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-badge-skill-bundle/README.zh.md)
- `dsh-experimental-client-ui-agent-team` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-client-ui-agent-team/README.zh.md)
- `dsh-experimental-client-ui-cot-translation` (多语言翻译扩展包) - [文档](packages/dsh-experimental-client-ui-cot-translation/README.zh.md)
- `dsh-experimental-client-ui-voice-input` (语音识别/语音交互等专用硬件接入) - [文档](packages/dsh-experimental-client-ui-voice-input/README.zh.md)
- `dsh-experimental-cot-translation-bundle` (多语言翻译扩展包) - [文档](packages/dsh-experimental-cot-translation-bundle/README.zh.md)
- `dsh-experimental-inspector` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-inspector/README.zh.md)
- `dsh-experimental-inspector-profile` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-inspector-profile/README.zh.md)
- `dsh-experimental-plugin-market-bundle` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-plugin-market-bundle/README.zh.md)
- `dsh-experimental-ralph-bundle` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-ralph-bundle/README.zh.md)
- `dsh-experimental-session-inspector` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-session-inspector/README.zh.md)
- `dsh-experimental-session-search` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-session-search/README.zh.md)
- `dsh-experimental-session-titles-bundle` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-session-titles-bundle/README.zh.md)
- `dsh-experimental-speech-to-text` (语音识别/语音交互等专用硬件接入) - [文档](packages/dsh-experimental-speech-to-text/README.zh.md)
- `dsh-experimental-speech-to-text-sensevoice` (语音识别/语音交互等专用硬件接入) - [文档](packages/dsh-experimental-speech-to-text-sensevoice/README.zh.md)
- `dsh-experimental-terminal-bundle` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-terminal-bundle/README.zh.md)
- `dsh-experimental-tool-worktree` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-tool-worktree/README.zh.md)
- `dsh-experimental-translator` (多语言翻译扩展包) - [文档](packages/dsh-experimental-translator/README.zh.md)
- `dsh-experimental-voice-input-bundle` (语音识别/语音交互等专用硬件接入) - [文档](packages/dsh-experimental-voice-input-bundle/README.zh.md)
- `dsh-experimental-worktree` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-experimental-worktree/README.zh.md)
- `dsh-file-reference` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-file-reference/README.zh.md)
- `dsh-file-reference-local` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-file-reference-local/README.zh.md)
- `dsh-fs-observation-policy` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-fs-observation-policy/README.zh.md)
- `dsh-harness-dev-context` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-harness-dev-context/README.zh.md)
- `dsh-headless` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-headless/README.zh.md)
- `dsh-hmr` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-hmr/README.zh.md)
- `dsh-host-directory-picker` (桌面系统原生文件选择对话框) - [文档](packages/dsh-host-directory-picker/README.zh.md)
- `dsh-host-directory-picker-auto` (桌面系统原生文件选择对话框) - [文档](packages/dsh-host-directory-picker-auto/README.zh.md)
- `dsh-host-directory-picker-browse` (桌面系统原生文件选择对话框) - [文档](packages/dsh-host-directory-picker-browse/README.zh.md)
- `dsh-host-directory-picker-native` (桌面系统原生文件选择对话框) - [文档](packages/dsh-host-directory-picker-native/README.zh.md)
- `dsh-host-frontend-static` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-host-frontend-static/README.zh.md)
- `dsh-host-open-in-app` (桌面系统原生文件选择对话框) - [文档](packages/dsh-host-open-in-app/README.zh.md)
- `dsh-host-plugin-inventory` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-host-plugin-inventory/README.zh.md)
- `dsh-host-product-telemetry-otel` (系统遥测、指标采集与 OpenTelemetry 上报) - [文档](packages/dsh-host-product-telemetry-otel/README.zh.md)
- `dsh-host-webserver` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-host-webserver/README.zh.md)
- `dsh-lazy-require` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-lazy-require/README.zh.md)
- `dsh-llm-deepseek` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-llm-deepseek/README.zh.md)
- `dsh-llm-deepseek-account` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-llm-deepseek-account/README.zh.md)
- `dsh-llm-deepseek-api-key` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-llm-deepseek-api-key/README.zh.md)
- `dsh-llm-pi-ai` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-llm-pi-ai/README.zh.md)
- `dsh-mcp-client` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-mcp-client/README.zh.md)
- `dsh-mcp-resources` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-mcp-resources/README.zh.md)
- `dsh-message-feedback` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-message-feedback/README.zh.md)
- `dsh-native-command` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-native-command/README.zh.md)
- `dsh-office-to-pdf` (文档格式转码等垂直业务依赖) - [文档](packages/dsh-office-to-pdf/README.zh.md)
- `dsh-otel` (系统遥测、指标采集与 OpenTelemetry 上报) - [文档](packages/dsh-otel/README.zh.md)
- `dsh-output-retention` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-output-retention/README.zh.md)
- `dsh-permission-presets` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-permission-presets/README.zh.md)
- `dsh-plugin-package-inventory-deepseek` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-plugin-package-inventory-deepseek/README.zh.md)
- `dsh-ptc-runtime` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-ptc-runtime/README.zh.md)
- `dsh-ptc-runtime-node` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-ptc-runtime-node/README.zh.md)
- `dsh-repeat-tool-reminder` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-repeat-tool-reminder/README.zh.md)
- `dsh-sdk-app` (外部 JSON-RPC SDK 协议与独立服务端) - [文档](packages/dsh-sdk-app/README.zh.md)
- `dsh-sdk-jsonrpc-server` (外部 JSON-RPC SDK 协议与独立服务端) - [文档](packages/dsh-sdk-jsonrpc-server/README.zh.md)
- `dsh-sdk-minimal` (外部 JSON-RPC SDK 协议与独立服务端) - [文档](packages/dsh-sdk-minimal/README.zh.md)
- `dsh-sdk-protocol` (外部 JSON-RPC SDK 协议与独立服务端) - [文档](packages/dsh-sdk-protocol/README.zh.md)
- `dsh-session-format-catalog` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-session-format-catalog/README.zh.md)
- `dsh-session-format-v0-to-v1` (旧版本会话数据格式向下兼容迁移工具) - [文档](packages/dsh-session-format-v0-to-v1/README.zh.md)
- `dsh-session-format-v1-to-v2` (旧版本会话数据格式向下兼容迁移工具) - [文档](packages/dsh-session-format-v1-to-v2/README.zh.md)
- `dsh-session-format-v2-to-v3` (旧版本会话数据格式向下兼容迁移工具) - [文档](packages/dsh-session-format-v2-to-v3/README.zh.md)
- `dsh-session-format-v3-to-v4` (旧版本会话数据格式向下兼容迁移工具) - [文档](packages/dsh-session-format-v3-to-v4/README.zh.md)
- `dsh-session-projection` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-session-projection/README.zh.md)
- `dsh-session-projection-cache` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-session-projection-cache/README.zh.md)
- `dsh-session-telemetry` (系统遥测、指标采集与 OpenTelemetry 上报) - [文档](packages/dsh-session-telemetry/README.zh.md)
- `dsh-session-telemetry-otel` (系统遥测、指标采集与 OpenTelemetry 上报) - [文档](packages/dsh-session-telemetry-otel/README.zh.md)
- `dsh-session-title` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-session-title/README.zh.md)
- `dsh-session-title-all-prompts-llm` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-session-title-all-prompts-llm/README.zh.md)
- `dsh-session-title-first-prompt-llm` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-session-title-first-prompt-llm/README.zh.md)
- `dsh-session-title-llm` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-session-title-llm/README.zh.md)
- `dsh-skill-badge` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-skill-badge/README.zh.md)
- `dsh-skill-office` (文档格式转码等垂直业务依赖) - [文档](packages/dsh-skill-office/README.zh.md)
- `dsh-time-context` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-time-context/README.zh.md)
- `dsh-tmux-context` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-tmux-context/README.zh.md)
- `dsh-tool-call-timeout-policy` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-tool-call-timeout-policy/README.zh.md)
- `dsh-tool-ralph` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-tool-ralph/README.zh.md)
- `dsh-tool-session-query` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-tool-session-query/README.zh.md)
- `dsh-tool-terminal` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-tool-terminal/README.zh.md)
- `dsh-tool-workflow` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-tool-workflow/README.zh.md)
- `dsh-typert-loader` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-typert-loader/README.zh.md)
- `dsh-typert-protocol` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-typert-protocol/README.zh.md)
- `dsh-typert-registry` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-typert-registry/README.zh.md)
- `dsh-user-questions` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-user-questions/README.zh.md)
- `dsh-web` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-web/README.zh.md)
- `dsh-web-app` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-web-app/README.zh.md)
- `dsh-web-deepseek-api` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-web-deepseek-api/README.zh.md)
- `dsh-web-frontend` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-web-frontend/README.zh.md)
- `dsh-win32-process` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/dsh-win32-process/README.zh.md)
- `libreoffice-kit` (文档格式转码等垂直业务依赖) - [文档](packages/libreoffice-kit/README.zh.md)
- `libreoffice-kit-win32-x64` (文档格式转码等垂直业务依赖) - [文档](packages/libreoffice-kit-win32-x64/README.zh.md)
- `node-addon-system` (周边辅助支持或与多智能体交互逻辑解耦的独立功能) - [文档](packages/node-addon-system/README.zh.md)

</details>
