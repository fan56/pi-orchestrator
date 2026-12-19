# `@aiwayds/pi-orchestrator` Batch 1 架构设计文档

> **文档状态**：Batch 1 实施基线（已完成 `agy` 复审修订，可直接按 §10 实施拆解派发）
> **目标包名**：`@aiwayds/pi-orchestrator`（仓库根目录：`./`）
> **目标平台**：`@earendil-works/pi-coding-agent@1.5.2` + `@earendil-works/pi-tui` + `@earendil-works/pi-ai`
> **权威基线**：
> - 领域术语表：`./CONTEXT.md`
> - ADR-0001：`./docs/adr/0001-public-extension-api-only.md`
> - ADR-0002：`./docs/adr/0002-single-session-tool-folding-over-subsession-and-text-muting.md`
> - ADR-0003：`./docs/adr/0003-compact-completion-banner-reusing-native-reply.md`
> - ADR-0004：`./docs/adr/0004-context-level-tool-visibility-and-tool-call-gate.md`

---

## 1. 现状盘点、范围界定与硬约束

### 1.1 现状盘点（已核实的平台与参考基线事实）

以下结论均直接核实自本机 `@earendil-works/pi-coding-agent@1.5.2` 源码与参考实现，无猜测项：

1. **包与依赖规范**（`docs/packages.md:100-116`）：Pi 宿主直接提供 `@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-coding-agent`、`@earendil-works/pi-tui`、`typebox`。扩展包必须将它们声明在 `peerDependencies`（范围 `"*"`），绝不放入 `dependencies`，否则触发扩展警告并引发 ESM 实例分裂。本机 `@aiwayds/pi-topic-memory`、`@aiwayds/pi-think-panel`、`@aiwayds/pi-sidebar-panel` 均遵循此约定。
2. **虚拟模型契约**（`dist/core/virtual-models.d.ts:70-88`、`dist/core/agent-session.js:275-283, 512-540`）：
   - `createVirtualModel()` 默认 `thinkingLevels: ["off"]`；必须显式声明全 7 档。
   - 独立虚拟 provider（`provider: "orchestrator"`）自动无凭证可用，无需假 API key。
   - `route()` 若返回非 `undefined` 的 `state`，Pi 会自动追加 `pi.virtual-model-state` custom entry（`agent-session.js:527-532`）；返回 `state: undefined` 保持单真源。
   - 压缩与分支摘要走 `request.reason === "direct"`（`agent-session.js:279`）。
3. **请求级上下文与工具声明机制**（`dist/core/extensions/types.d.ts:448-524, 704-711`、`dist/core/agent-session.js:234-235, 605, 1178-1286, 1409-1446, 1525, 1589`、`pi-agent-core/dist/agent-loop.js:64-126, 224-273`、`dist/core/extensions/runner.js:1043-1071`）：
   - 反复调用 `pi.setActiveTools()` 会污染会话日志并击穿 prompt cache，且破坏 `/resume` 的 `_restoreToolsFromTranscript()`。
   - `ToolDefinition.prepareLoadout` 的 `hiddenDeclarations` 仅在 `_setActiveTools` / `_prepareRun` / `prepareNextTurnWithContext` 刷新；**在 `agent_before_settle` 返回 `continue: true` 调用 `agent.continue()` 时，`agent-loop.js:64-77, 97` 中 `lastCompletedTurn === undefined`，`prepareNextTurn` 不触发，导致 `prepareLoadout` 在续接第一发请求不会重算**（详述见第 5.1 节与 ADR-0004）。
   - `context_with_system` 在**每次** LLM 请求前（含 `agent.continue()`）于 `structuredClone(messages)` 上执行，可安全投影 `messages[0].sections` 并过滤各条 system 消息的 `toolsAdded`/`toolsRemoved`（同时裁剪 `index > 0` 的空壳中段 system 消息），完全不写日志、不碰 `activeTools`。需注意 `_installAgentForcedPromptProjection` 运行在 `context_with_system` **之后**（`agent-session.js:234-235, 1438-1444`），若其他扩展在 `before_agent_start` 返回 `systemPrompt` 强制覆写全局提示词，会覆盖角色段落但保留过滤后的 `toolsAdded`。
   - `ToolDefinition.exposure: "model-only"` 确保工具可声明给模型，但**永远不进入 `_getCallableTools()`**（`agent-session.js:1225`），杜绝 `codemode` 或嵌套工具绕过。
4. **生命周期钩子边界**（`agent-session.js:578-587, 670-695, 811-812, 1514-1536, 1630-1653, 1749-1760, 2349-2367, 2879-2885, 2901-2906`、`types.d.ts:1101, 1228-1270`）：
   - `before_agent_start` 仅在整轮 `_prepareRun()` 触发一次，轮内角色切换与流式期用户 steer/follow-up 均不触发。
   - Abort 时跳过 `agent_before_settle`，直接进 `finally` 触发 `agent_settled(aborted: true)`。
   - `turn_end` 返回 `{ continue: false }` 仅表示“不强制续接”，**不能中止**仍含 `hasMoreToolCalls` 的工具循环（`agent-session.js:578-587`、`agent-loop.js:184-195`）。
   - Boundary 返回 `continue: true` 时末尾 LLM 消息不能是 `assistant`，必须附带 `display: false` 的 `custom_message` 才能满足 `canContinue === true`。
   - `session_before_compact` 仅支持返回 `{ cancel?, compaction? }`，**不支持修改 `customInstructions`**（`types.d.ts:1157-1160`、`agent-session.js:2359-2366`）。
   - **`entry_appended` 不是公开 `ExtensionEvent`**（`types.d.ts:1101, 1228-1270`）：`pi.appendEntry()` 同步写入 `sessionManager` 并向内部订阅者（`InteractiveMode`）同步通知以调用 `EntryRenderer`（`agent-session.js:2879-2885`），但不会分发给扩展；`_commitBoundaryDrafts` 亦然（`agent-session.js:690-695`），且非 TUI 模式不调用 `EntryRenderer`。
   - `pi.registerTool()` 在 `session_start` 阶段动态调用合法，会自动触发 `_refreshToolRegistry()` 并激活新注册的 `model-only` 工具（`loader.js:237-247`、`agent-session.js:2966-3049`）；但 `--tools` / `--exclude-tools` / `--no-tools` 白名单同样会过滤 `orchestrator_handoff`（`agent-session.js:2979`）。
   - `pi.registerVirtualModel()` 每次调用均会触发全量异步 `refresh()`（`model-runtime.js:703-723`）；`pi.setModel()` 在凭证失效时返回 `false` 而不抛错（`agent-session.js:2901-2906`）。
5. **命令执行与 TUI 边界**（`dist/core/exec.js:14-23, 69-72, 109-117`、`pi-tui/dist/tui.d.ts:10-94`、`pi-tui/dist/tui-alt-screen.js:16-18`、`pi-tui/dist/tui-main-screen.js:102-160`、`dist/modes/interactive/interactive-mode.js:385-388, 1704-1708, 2950-2965, 3242-3260, 5532-5543`、`components/tool-execution.js:15, 56-58, 174-196`、`components/custom-entry.js:43-56`）：
   - `pi.exec()` 使用 `spawn(..., { shell: false })`，支持 `cwd`、`timeout`、`signal`、`maxBuffer`，**不支持 `env` 参数**（需通过 `/usr/bin/env -u ...` 加固环境变量）；且输出超过 `maxBuffer` 时会 `killProcess()`（`killed: true`）并将 `code: 0` 强改写为 `code: 1`，必须先判 `result.truncated`。
   - `Component.handleMouse?(event: TuiMouseEvent)` 是 `@earendil-works/pi-tui` 公开标准接口，支持 `event.type === "wheel"` 滚轮事件，但**仅在 `fullscreen` 模式下开启终端鼠标追踪**，`regular` 模式将鼠标交给终端原生滚动/划词。
   - `/resume`、`/fork`（`{ renderBeforeBind: true }`）与 `/reload`（`beforeSessionStart`）均**先渲染历史消息与工具组件、后触发 `session_start`**；实时流式 `ToolExecutionComponent` 在首帧含 `toolCall` 块的 `message_update` 时即创建（早于 `tool_call`），而扩展 `message_update` 钩子先于 `InteractiveMode` 监听器执行（`agent-session.js:811-812`）。
   - `registerEntryRenderer` 首次返回 `undefined` 时该 entry 不会加入 `chatContainer`（0 行隐藏）；`CustomEntryComponent` 每次 `rebuild()` 会自动前置 `Spacer(1)`，且 `EntryRenderOptions` 仅含 `{ expanded, keyText, keyHint }`（无 `outputPad`）。
   - `registerToolRenderer` 返回 `renderShell: "self"` 时，`ToolExecutionComponent` 在同一 `toolCallId` 的 `renderCall`/`renderResult` 间共享 `context.state`，且当渲染结果 `contentLines.length === 0 && imageComponents.length === 0` 时返回 `[]`（严格 0 行）；含图片块时需主动降级为原生显示。
   - `pi-powerline-footer` 占用了 `setFooter`、`setEditorComponent` 与 `belowEditor`，且忽略 `setStatus()`；Dock 必须使用 `ctx.ui.setWidget("orchestrator:dock", factory, { placement: "aboveEditor" })`。

### 1.2 Batch 1 vs Batch 2 范围边界

| 能力维度 | Batch 1（本次设计与交付） | Batch 2（显式延后，本次不实现） |
|---|---|---|
| 语言与文案 | 全英文 TUI 文案、命令提示与内置系统提示词 | 多语言 / i18n 中英文切换 |
| 编排核心 | 单会话 Virtual Model（`orchestrator/orchestrator`）、Planner/Executor 状态机、严格 Guardrail、Review Round 流转、全分支折叠 | 无变更（Batch 1 完整交付） |
| 中间输出控制 | 按 `toolCallId` 严格 0 行折叠全部工具调用 + 激活期 `setHiddenThinkingLabel("")` + Executor 静默提示词（ADR-0002） | 已落地默认开 `muteIntermediateText`（`registerMarkdownTransformer`，ADR-0005，`false` 可关闭） |
| 最终答复展示 | 保留 Pi 原生最终回复 + 紧凑 Completion Banner（ADR-0003） | 无变更（遵循 ADR-0003） |
| 配置文件 | 集中存储 `~/.pi/agent/pi-orchestrator.json`（含 `workspaces[normalizedCwd]` Workspace Override） | 仓库内 `<cwd>/.pi/orchestrator.json` 发现（需 `ctx.isProjectTrusted()` 门禁） |
| 内置工具 | `orchestrator_handoff`、`git_inspect`、`todo_write`、`ask_user_question`（后二者冲突探测退让；四者仅编排激活期暴露给模型） | 可选与 `pi-sidebar-panel` 联动（`todo` 工具事件适配） |
| TUI 界面 | Dock、原位 Phase Card、Completion Banner、三页签 Inspector Overlay（`Alt+O` / `/orchestrator view`）、Config Overlay（`/orchestrator config`） | 自定义快捷键配置、Sidebar Panel 联动 |

### 1.3 硬约束与已核实假设

- **硬约束 C1（ADR-0001）**：仅使用 `@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-tui` 公开导出 API；禁止 fork、monkey-patch 内部原型、或修改宿主安装目录。
- **硬约束 C2（禁止 `setActiveTools` 抖动）**：扩展全生命周期**绝不调用 `pi.setActiveTools()`**，保证零 `toolsAdded`/`toolsRemoved` 日志污染、零 prompt cache 额外击穿、以及 `/resume` 工具集完整性。
- **硬约束 C3（零外部运行时依赖）**：除宿主提供的 `peerDependencies`（含 `typebox`）与 Node.js 内置模块（`node:fs/promises`、`node:path`、`node:os`、`node:crypto`）外，Batch 1 不引入任何第三方 runtime `dependencies`（不用 `zod`/`schemastery`，使用手写纯 TypeScript 运行时守卫校验 JSON 与持久化记录，减轻安装包体积并避免依赖冲突）。
- **硬约束 C4（双 TUI 模式与非 TUI 降级）**：完整兼容 `fullscreen` 与 `regular` 两种交互模式；在 `ctx.mode !== "tui"`（`print`/`json`/`rpc`）时不挂载 Dock 与 TUI Overlay，核心编排状态机、工具与持久化仍正常工作。
- **已核实假设 A1**：目标运行环境为 macOS/Linux POSIX 终端，存在 `/usr/bin/env`；`git` 优先从标准路径（`/opt/homebrew/bin/git`、`/usr/local/bin/git`、`/usr/bin/git`）解析，若均未找到则降级传 `"git"` 由 `/usr/bin/env` 按 `PATH` 查找（兼容 Nix 与自定义 Homebrew 前缀）。
- **已核实假设 A2**：单进程单会话下 `ctx.sessionManager.getBranch()` 条目数在 $10^2 \sim 10^4$ 量级，$O(N)$ 全分支重建耗时 < 5ms，渲染路径全部 $O(1)$ 读取内存折叠快照。

---

## 2. 应用架构：包结构与模块分层

### 2.1 目录树规划

```text
./
├── CONTEXT.md                          # 已有，只读，领域统一语言
├── docs/
│   ├── adr/                            # 已有，ADR 0001..0004
│   └── architecture.md                 # 本架构设计文档
├── package.json                        # Pi 包清单（Batch 1 实施阶段创建）
├── tsconfig.json                       # TypeScript 类型检查配置
├── index.ts                            # 扩展唯一入口（薄装配层，注册钩子/模型/命令/渲染器）
├── src/
│   ├── core/                           # 【纯逻辑核】零 pi/tui/fs 运行时依赖，100% Node 单测可跑
│   │   ├── types.ts                    # 领域类型、常量、持久化 Payload 与 State 定义
│   │   ├── schema.ts                   # 纯 TS 运行时校验守卫（持久化条目 + 配置文件）
│   │   ├── fold.ts                     # 纯函数折叠器 foldOrchestratorBranch + 增量 apply
│   │   ├── policy.ts                   # Planner 工具严格白名单与参数校验（含 pi-topic-memory）
│   │   ├── prompts.ts                  # Planner/Executor 角色提示词与隐式 Notice 模板
│   │   ├── config-model.ts             # Config 合并、normalizedCwd 匹配、校验与 diff 纯逻辑
│   │   └── git-policy.ts               # git_inspect 只读子命令白名单与参数/路径校验纯逻辑
│   ├── infra/                          # 【基础设施层】仅依赖 Node fs/path + core
│   │   └── config-store.ts             # ~/.pi/agent/pi-orchestrator.json 原子读写、损坏兜底、缓存
│   ├── runtime/                        # 【Pi 编排适配层】依赖 core + infra + pi-coding-agent 类型
│   │   ├── session-runtime.ts          # 会话内存控制器（状态/索引/stepRole/pending 标志/重建）
│   │   ├── virtual-model.ts            # orchestrator/orchestrator 虚拟模型注册与路由
│   │   ├── hooks.ts                    # 全部 pi.on(...) 生命周期与请求投影接线
│   │   ├── tool-visibility.ts          # context_with_system 工具声明隐藏投影逻辑
│   │   └── commands.ts                 # /orchestrator on|off|status|view|config 命令与补全
│   ├── tools/                          # 【内置工具层】依赖 core + runtime + pi-coding-agent/typebox
│   │   ├── registry.ts                 # 冲突探测与分阶段注册（加载期核心 + session_start 退让）
│   │   ├── handoff.ts                  # orchestrator_handoff（sequential, model-only）
│   │   ├── git-inspect.ts              # git_inspect（pi.exec + /usr/bin/env 加固, model-only）
│   │   ├── todo-write.ts               # todo_write（冲突退让, model-only）
│   │   └── ask-user-question.ts        # ask_user_question（基于 ctx.ui, 冲突退让, model-only）
│   └── tui/                            # 【TUI 表现层】依赖 core + pi-tui + pi-coding-agent theme
│       ├── text.ts                     # 文本裁剪（先 truncateToWidth 再上 ANSI）、Markdown 降平、时钟
│       ├── theme.ts                    # 基于 Pi Theme 的语义色适配器（无硬编码色值）
│       ├── dock.ts                     # 单行 Dock（aboveEditor widget + tui Proxy 捕获 + spinner）
│       ├── cards.ts                    # 原位 Phase Card 与紧凑 Completion Banner EntryRenderer
│       ├── tool-folding.ts             # registerToolRenderer 0 行折叠与图片结果降级
│       ├── inspector.ts                # 三页签可滚动 Inspector Overlay（键盘 + handleMouse 滚轮）
│       ├── config-overlay.ts           # 全局 + Workspace Override 配置 Overlay 与搜索式模型选择器
│       └── ask-overlay.ts              # ask_user_question 多题交互 Overlay（单选/多选/自定义输入）
└── test/
    ├── unit/                           # 纯单测（node --test，覆盖 core/* 与 tui 纯布局函数）
    ├── integration/                    # 伪造 ExtensionAPI / ExtensionContext 集成测试
    └── smoke/                          # 真实 pi CLI 冒烟脚本与人工验收剧本
```

### 2.2 `package.json` 关键字段契约

```jsonc
{
  "name": "@aiwayds/pi-orchestrator",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "description": "Planner -> Executor -> Review orchestration extension for pi-coding-agent",
  "keywords": ["pi-package", "pi", "extension", "orchestrator"],
  "pi": {
    "extensions": ["./index.ts"]
  },
  "files": ["index.ts", "src", "CONTEXT.md", "README.md", "CHANGELOG.md", "LICENSE"],
  "peerDependencies": {
    "@earendil-works/pi-agent-core": "*",
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-coding-agent": "*",
    "@earendil-works/pi-tui": "*",
    "typebox": "*"
  },
  "devDependencies": {
    "@earendil-works/pi-agent-core": "1.5.2",
    "@earendil-works/pi-ai": "1.5.2",
    "@earendil-works/pi-coding-agent": "1.5.2",
    "@earendil-works/pi-tui": "1.5.2",
    "@types/node": "^22.0.0",
    "typebox": "*",
    "typescript": "^5.8.0"
  },
  "engines": { "node": ">=22.19.0" },
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test:unit": "node --test test/unit/*.test.ts",
    "test:integration": "node --test test/integration/*.test.ts"
  }
}
```

#### `tsconfig.json` 工程契约（与 Node ≥ 22.19.0 原生 `.test.ts` 双通）

`pi-coding-agent@1.5.2` 本身要求 `node >= 22.19.0`；为确保 `tsc --noEmit` 与 `node --test test/unit/*.test.ts`（Node 原生类型剥离执行，无构建步骤）严格双通：

```jsonc
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "strict": true,
    "erasableSyntaxOnly": true,
    "skipLibCheck": true
  },
  "include": ["index.ts", "src/**/*.ts", "test/**/*.ts"]
}
```

- 全仓统一使用 `.ts` 相对导入（如 `import { ... } from "./types.ts"`）；
- 严禁使用不可擦除语法（`enum`、构造函数参数属性 `constructor(public x: number)`、`namespace`）；
- WP-01 验收必须执行空 `smoke.test.ts` 验证 `npm run typecheck` 与 `npm run test:unit` 双通。

### 2.3 依赖方向与解耦红线

严格单向分层，禁止反向依赖与循环依赖：

```text
          index.ts (Composition Root)
         /       |         \         \
        v        v          v         v
    runtime/   tools/     tui/     infra/
        \       |  \       |         /
         \      |   v      v        /
          \     |  (interfaces)    /
           v    v                 v
                 src/core/ (Pure Domain Core)
```

1. **`src/core/`**：禁止 import 任何 `@earendil-works/pi-coding-agent`（仅允许 `import type` 最小结构子类型或自建结构化接口）、禁止 import `@earendil-works/pi-tui`、禁止 import `node:fs`/`node:child_process`。确保全部领域规则可毫秒级离线单测。
2. **`src/infra/`**：仅依赖 `src/core/` 与 Node 标准库，不依赖 Pi 运行时。
3. **`src/tui/`**：通过只读回调/getter 读取 `OrchestratorState` 与 `cardsByEntryId`，通过命令回调写回配置，**绝不直接修改编排状态机或调用 `pi.appendEntry`**。
4. **`src/tools/`**：仅通过 `OrchestratorSessionRuntime` 暴露的窄接口触发 Handoff 与读写状态，不直接操作 TUI 组件（`ask_user_question` 仅通过 `ctx.ui` 调起 `tui/ask-overlay.ts`）。
5. **`src/runtime/`**：协调 `core/`、`infra/` 与 Pi 生命周期钩子，触发 `tuiController.requestRender()` 刷新视图。
6. **全闭包零模块级可变状态**：禁止在任何模块顶层定义可变全局状态（`runtime`、`cardsByEntryId`、`mutedToolCallIds`、`toolsProbed`、`hydrated`、spinner 定时器、配置缓存等全部封装在 `export default function (pi)` 扩展工厂闭包实例内）。因 `agent-session-runtime.js:136-248` 在 `/new`、`/resume`、`/fork` 时会重建运行时并重执行扩展工厂，而 jiti 可能复用模块缓存，全闭包设计可彻底杜绝跨会话串态或跳过工具探测。

---

## 3. 数据架构与持久化契约

### 3.1 会话持久化条目（3 种精确 Schema）

仅写入 2 种不进入 LLM 上下文的 `CustomEntry`（`pi.appendEntry` 或 boundary `type: "custom"`）与 1 种隐式进入 LLM 上下文的 `CustomMessageEntry`（`display: false`，绝不渲染到聊天流）。所有条目均带 `v: 1` 版本号以支持未来无损演进。

#### 1) `orchestrator:role`（`CustomEntry`，不进 LLM 上下文）

记录每次角色/阶段变迁的**全量替换快照（whole-value replace）**及被关闭阶段的冻结卡片与统计指标：

```ts
export const ENTRY_ROLE = "orchestrator:role" as const;
export const ENTRY_PHASE_SEAL = "orchestrator:phase-seal" as const;
export const MSG_NOTICE = "orchestrator:notice" as const;

export type OrchestratorRole = "planner" | "executor";

export type OrchestratorReason =
  | "activate"       // /orchestrator on 或手动选入虚拟模型
  | "off"            // /orchestrator off
  | "handoff"        // Planner 调用 orchestrator_handoff 交接给 Executor
  | "review"         // Executor 正常停步，交回 Planner 复核
  | "progress"       // Executor 达到 executorStepCap，回退 Planner 进度复核
  | "tool-failures"  // Executor 达到 consecutiveFailures >= toolFailThreshold，回退 Planner
  | "user"           // 编排激活期间收到新用户消息，重置为 Planner 新阶段
  | "model-changed"  // 用户手动切换为其他物理模型，退出编排
  | "done";          // Planner 复核通过（或 Review 期间被 Abort 补发），本轮编排完成

export interface RoleSelection {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string; // 空字符串省略，等同于继承虚拟模型 thinkingLevel
}

export interface RoleActivity {
  readonly toolCalls: number;
  readonly toolFailures: number;
  readonly reasoningBlocks: number;
  readonly byTool: Readonly<Record<string, number>>;
}

export interface PhaseToolCall {
  readonly callId: string;
  readonly name: string;
  readonly content: string; // 单行摘要，<= 240 chars
  readonly status: "running" | "done" | "error";
}

export interface PhaseAskItem {
  readonly id: string;
  readonly question: string;
  readonly answer: string | null;
  readonly status: "pending" | "answered" | "cancelled" | "error";
}

export interface PhaseAskBatch {
  readonly callId: string;
  readonly items: readonly PhaseAskItem[];
}

export interface PhaseTodoItem {
  readonly no: number; // 1-based
  readonly text: string;
  readonly status: "pending" | "in_progress" | "completed";
}

export interface PhaseReply {
  readonly entryId: string; // 对应 assistant SessionMessageEntry.id
  readonly text: string;    // 截断至 <= 4000 chars
}

export interface PhaseCardSnapshot {
  readonly openEntryId: string; // 开启本阶段的 orchestrator:role entry.id
  readonly role: OrchestratorRole;
  readonly startedAt: number;   // epoch ms
  readonly latestTool: PhaseToolCall | null;
  readonly asks: readonly PhaseAskBatch[];
  readonly todos: readonly PhaseTodoItem[];
  /**
   * 内存态最多保留最近 12 条（单条 <= 4000 chars，供 Inspector Tab 2 展示）；
   * 持久化落盘（RoleEntryData.closedCard / PhaseSealEntryData.card）时省略大块正文
   * （写 replies: [] 或至多保留 1 条 <= 400 chars 简短预览），避免 JSONL 重复膨胀，
   * 完整历史回复由 foldOrchestratorBranch 从同分支 assistant 消息按阶段归属重建（单真源）。
   */
  readonly replies: readonly PhaseReply[];
}

export interface RoleEntryData {
  readonly v: 1;
  readonly role: OrchestratorRole | null; // null = 非激活
  readonly reason: OrchestratorReason;
  readonly plan: string | null;           // <= 8000 chars
  readonly planTruncated?: boolean;
  readonly notes: string | null;          // Planner 打回时的 review notes
  readonly reviewRound: number;           // 首次 handoff = 0，后续打回 +1
  readonly prev: OrchestratorRole | null;
  readonly selection: RoleSelection | null;
  /** 本条记录所关闭的上一阶段的统计快照（done 时为整轮 turn 汇总） */
  readonly phase?: RoleActivity;
  /** 关闭阶段的步数（done 时为 turnSteps 总执行步数） */
  readonly phaseSteps?: number;
  /** done 时记录：是否为 Review 阶段 Abort 补发、以及整轮耗时(ms) */
  readonly aborted?: boolean;
  readonly durationMs?: number;
  /** 仅用于 Inspector Tab 2 完整归档（Completion Banner 本身不重复渲染正文，遵循 ADR-0003） */
  readonly summary?: string;              // <= 4000 chars
  /** 被本条记录关闭的上一阶段卡片冻结快照（落盘时省略大块 replies，仅存 replies: [] 或 <= 400 chars 预览） */
  readonly closedCard?: PhaseCardSnapshot;
}
```

#### 2) `orchestrator:phase-seal`（`CustomEntry`，不进 LLM 上下文）

当 Planner 在未触发 Handoff 的情况下直接回答用户（无角色切换、无 Completion Banner），在 `agent_before_settle` 或新用户消息到来前封口当前打开的 Planner Phase Card：

```ts
export interface PhaseSealEntryData {
  readonly v: 1;
  readonly openEntryId: string; // 被封口的 Planner Phase Card 对应的 role entry.id
  readonly card: PhaseCardSnapshot;
  readonly phase: RoleActivity;
  readonly closedAt: number;
}
```

#### 3) `orchestrator:notice`（`CustomMessageEntry`，`display: false`）

用于向 LLM 注入隐式角色锚点消息并满足 `agent_before_settle`/`turn_end` 的 `continue: true` 上下文可继续约束（`agent-session.js:676`）：

```ts
export interface OrchestratorNoticeDetails {
  readonly v: 1;
  readonly kind: "handoff" | "review" | "progress" | "tool-failures" | "model-changed";
  readonly reviewRound?: number;
  readonly steps?: number;
  readonly failures?: number;
}

// 写入形态（CustomMessageEntryDraft 或 pi.sendMessage）：
// {
//   type: "custom_message",
//   customType: "orchestrator:notice",
//   content: string,        // 英文单行角色锚点，见 4.3 节 NOTICES
//   display: false,         // 强制 false：绝不渲染到 chatContainer
//   details: OrchestratorNoticeDetails
// }
```

> **为什么不再需要 `pi.virtual-model-state`？** 虚拟模型 `route()` 始终返回 `state: undefined`，所有持久化状态均以 `orchestrator:role` 为唯一真源（Single Source of Truth），避免双写分叉。

### 3.2 纯函数折叠器 `foldOrchestratorBranch(entries)` 与索引设计

所有会话恢复（`/resume`、`/fork`、`/tree`、`/compact`、`/reload`）均通过读取 **`ctx.sessionManager.getBranch()`**（而非会截断旧记录的 `buildContextEntries()`）执行一次确定性 $O(N)$ 折叠，输出统一结果：

```ts
export interface OrchestratorPhaseCardEntry {
  readonly kind: "phase";
  readonly entryId: string;       // = CustomEntry.id
  readonly time: number;
  closeTime: number | null;
  readonly role: OrchestratorRole;
  readonly prev: OrchestratorRole | "off";
  readonly reason: OrchestratorReason;
  readonly reviewRound: number;
  readonly plan: string;
  readonly modelLabel: string;    // "model · effort" 或 "model"
  closed: boolean;
  closedReason: OrchestratorReason | "direct" | "";
  card: PhaseCardSnapshot;
  phase: RoleActivity | null;
  phaseSteps: number | null;
  cardRevision: number;           // 单调递增版本号，每次卡片内容变更 +1，供组件宽度缓存失效校验
  streamPreview?: string;         // 仅内存态实时流式末行预览，落盘不持久化
}

export interface OrchestratorBannerEntry {
  readonly kind: "banner";        // 紧凑 Completion Banner（ADR-0003）
  readonly entryId: string;       // = reason === "done" 的 CustomEntry.id
  readonly time: number;
  readonly reason: "done";
  readonly aborted: boolean;
  readonly reviewRound: number;
  readonly modelLabel: string;
  readonly durationMs: number | null;
  readonly summary: string;       // 供 Inspector Tab 2 展示
  readonly phase: RoleActivity | null;
  readonly phaseSteps: number | null;
}

export type OrchestratorCardEntry = OrchestratorPhaseCardEntry | OrchestratorBannerEntry;

export interface OrchestratorFoldOutput {
  readonly state: OrchestratorState;
  readonly cardsByEntryId: Map<string, OrchestratorCardEntry>;
  readonly mutedToolCallIds: Set<string>;
}
```

#### 折叠与增量更新规则

1. **输入条目处理顺序（逐条遍历 `getBranch()`）**：
   - `entry.type === "custom" && entry.customType === "orchestrator:role"`：经 `parseRoleEntryData(entry.data)` 校验；非法载荷静默跳过，绝不抛错破坏会话加载。合法载荷执行 whole-value replace：
     - 若存在 `openPhase`，按 `closedCard.openEntryId`（或当前唯一 `openPhase`）就地封口（`closed = true`, `closedReason = record.reason`, 填入 `closedCard`/`phase`/`phaseSteps`/`closeTime`；注意合并 `closedCard` 时若落盘已省略 `replies`，**保留**已从分支 `assistant` 消息折叠还原的 `openPhase.card.replies` 不被空数组覆盖，同时递增 `cardRevision`）。
     - 若 `record.role !== null && record.reason !== "done"`：创建 `OrchestratorPhaseCardEntry` 并以 `entry.id` 为键写入 `cardsByEntryId`，设为当前 `openPhase`；Executor 新建卡片时用 `planTodosOf(record.plan)` 初始化 `todos`。
     - 若 `record.reason === "done"`：创建 `OrchestratorBannerEntry` 并以 `entry.id` 为键写入 `cardsByEntryId`，`openPhase = undefined`。
     - 若 `record.role === null`（`off` / `model-changed`）：不生成可视卡片，`openPhase = undefined`。
     - **强制重置步数与失败计数**：每当处理 `reason ∈ {"handoff", "user", "activate", "off", "model-changed"}` 时，**强制清零 `executorSteps = 0` 与 `consecutiveFailures = 0`**（防止 Review Round 1+ 再次 `handoff` 时残留上一轮的步数/失败计数导致 Executor 一步未跑即被弹回 Planner）。
     - 更新 `phaseTransitions`（沿用 `CONTEXT.md` 术语，避免使用 `switches`）、`history`（最近 20 条）、`turnStartedAt`（`user`/`activate` 时重置）、`activity`（`user`/`activate`/`off` 时清零）、`phase`（每次 role entry 清零）、`sessionTodos`。
   - `entry.type === "custom" && entry.customType === "orchestrator:phase-seal"`：将 `cardsByEntryId.get(seal.openEntryId)` 封口（`closed = true`, `closedReason = "direct"`, 回填 `card`/`phase`/`closeTime`，同样保留折叠还原的 `replies` 并递增 `cardRevision`），若等于当前 `activeCard` 则置 `activeCard = null`。
   - `entry.type === "message" && entry.message.role === "assistant"`（仅当当前折叠态 `state.role !== null`）：
     - 扫描 `message.content`：
       - `type === "thinking"`（Pi 的思考块类型；兼容 `"reasoning"`）：累加 `reasoningBlocks`；
       - `type === "toolCall"`：将 `block.id` 加入 **`mutedToolCallIds`**！累加 `activity`/`phase`/`sessionActivity` 工具计数；若 `name === "bash"` 或 `"powershell"` 记录 `shellCallIds`；若 `name === "todo_write"` 解析 `todos` 更新 `sessionTodos` 与 Executor `activeCard.todos`；若 `name === "ask_user_question"` 记录 `asks` batch；更新 `activeCard.latestTool`（`status: "running"`）。
       - `type === "text"`：提取非空正文追加到 `activeCard.replies`（内存态 cap 12 条，单条 ≤ 4000 chars，单真源重建）；若 `state.role === "planner"` 更新 `lastStepText`（用于 `done` 时归档给 Inspector）。
     - 若 `state.role === "executor"`：每条有效响应（`stopReason !== "error" && stopReason !== "aborted"`）的 Executor assistant step 计为 1 步（历史重建口径：`executorSteps += 1`, `turnSteps += 1`, `sessionSteps += 1`，且激活首个全 pending 的 todo；实时运行期与 `turn_start` 保持同一单调口径，不重复双计）。
   - `entry.type === "message" && entry.message.role === "toolResult"`（仅当 `state.role !== null` 或 `mutedToolCallIds.has(toolCallId)`）：
     - 将 `toolCallId` 确保记录于 `mutedToolCallIds`；
     - 判断失败 `isExecutorFailure(toolResult, shellCallIds)`（规则见 4.3 节）；
     - 更新 `activeCard.latestTool.status`（`done` / `error`）；若为 `ask_user_question` 结果，从 `details` 或 `content` JSON 回填 `asks` 答案与状态（`answered`/`cancelled`/`error`）；
     - 若 `state.role === "executor"`：失败则 `consecutiveFailures += 1` 且累加 `toolFailures`，成功则 `consecutiveFailures = 0`。
   - `entry.type === "compaction"`：不重置任何编排状态（`getBranch()` 保留全路径）。

2. **增量运行、统一写入同步协议与全量重建的一致性保证**：
   - **不订阅 `entry_appended`**（该事件非 Pi 公开 `ExtensionEvent`）。运行期收到公开事件（`tool_execution_start`/`end`、`message_update`/`end`、`turn_start`）时，仅对内存状态做 $O(1)$ 增量更新、递增受影响卡片的 `cardRevision` 并触发 `tui.requestRender()`，满足渲染热路径 $O(1)$ 要求。
   - **统一写入路径状态同步协议**（同时覆盖 TUI 与 `print`/`json`/`rpc` 非 TUI 模式）：
     - **直接写入路径（`pi.appendEntry`）**：先调用 `pi.appendEntry(customType, data)`；TUI 模式下 `agent-session.js:2879-2885` 同步写入并同步触发 `EntryRenderer`，`EntryRenderer` 通过 `ensureCardForEntry(entry)` 同步物化卡片并写入 `cardsByEntryId`；紧随 `pi.appendEntry` 返回后，读取 `ctx.sessionManager.getBranch().at(-1)` 获取真实 `entry.id`，调用幂等的 **`runtime.applyCommittedEntry(entry)`**（按已提交 `entry.id` 去重防双写）完成非 TUI 与 TUI 统一更新。
     - **Boundary 草稿路径（`turn_end` / `agent_before_settle` 返回 `{ entries }`）**：返回草稿前先将逻辑目标态写入内存（含重置 `executorSteps`/`consecutiveFailures` 等变更）并置 **`pendingBoundarySync = true`**（确保后续 `route()` / `context_with_system` 在无 TUI 时立刻看到新角色）；TUI 下 `_commitBoundaryDrafts` 同步触发 `EntryRenderer(entry)` 时绑定真实 `entry.id`；在紧邻的 `turn_start` / `context_with_system` / `agent_settled` 入口检测到 `pendingBoundarySync === true` 时，从 `ctx.sessionManager.getBranch()` 尾段执行一次轻量对账（既覆盖非 TUI 模式，也兜底其他扩展导致 `runner.js:813` `valid === false` 丢弃草稿的异常情况）。
   - 在 `session_start`（`startup`/`reload`/`new`/`resume`/`fork`）、`session_tree`、`session_compact` 触发时，执行一次全量 `foldOrchestratorBranch(ctx.sessionManager.getBranch())` 替换内存态，并**复用既有 `cardsByEntryId` Map 引用（清空后填入或更新内容、递增 `cardRevision`）**，首次 `session_start` 折叠完成后将 **`runtime.hydrated = true`** 并调用 `tui.requestRender()`，使 `/resume`、`/fork`、`/reload` 在 `session_start` 前已挂载的 `EntryRenderer` 与动态 `ToolRenderer` 原位收敛至 100% 确定性一致。
   - **实时流式 `mutedToolCallIds` 首帧预登记**：在 `message_update` 钩子中（`agent-session.js:811-812` 保证扩展钩子先于 `InteractiveMode` 监听器执行），只要 `state.role !== null`，立即扫描 `event.message.content` 将所有 `type === "toolCall"` 的 `block.id` 写入 `mutedToolCallIds`（远早于 `tool_call` / `tool_execution_start`），确保 `InteractiveMode` 创建 `ToolExecutionComponent` 第一帧即严格 0 行折叠，绝不闪烁（`tool_call`/`tool_execution_start`/`message_end` 保留补录兜底）。

### 3.3 集中配置文件 `~/.pi/agent/pi-orchestrator.json` 契约

Batch 1 遵循集中配置决策，所有全局默认与 Workspace Override 均存于 `~/.pi/agent/pi-orchestrator.json`（路径优先遵循 `getAgentDir()`，即 `path.join(getAgentDir(), "pi-orchestrator.json")`，从而自动兼容 `PI_CODING_AGENT_DIR` 环境变量）。

#### JSON Schema（TypeScript 定义）

```ts
export interface RouteConfig {
  readonly provider: string; // "" 表示未配置
  readonly model: string;    // "" 表示未配置
  readonly effort: string;   // "" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
}

export interface WorkspaceOverride {
  readonly enabled?: boolean;
  readonly planner?: Partial<RouteConfig>;
  readonly executor?: Partial<RouteConfig>;
  readonly executorStepCap?: number;
  readonly toolFailThreshold?: number;
  readonly maxReviewRounds?: number;
}

export interface OrchestratorConfigFile {
  readonly version: 1;
  readonly enabled: boolean;              // 默认 true（全局总开关）
  readonly workspaceScoped: boolean;      // 默认 true（是否启用 workspaces[cwd] 覆盖）
  readonly planner: RouteConfig;          // 默认 { provider: "", model: "", effort: "" }
  readonly executor: RouteConfig;         // 默认 { provider: "", model: "", effort: "" }
  readonly executorStepCap: number;       // 默认 30，范围 [5, 500]
  readonly toolFailThreshold: number;     // 默认 2，范围 [1, 20]
  readonly maxReviewRounds: number;       // 默认 2，范围 [1, 10]
  readonly workspaces: Readonly<Record<string, WorkspaceOverride>>;
}
```

#### 解析、校验、热生效与容错规则

1. **Workspace 路径规范化**：`normalizeWorkspacePath(cwd)` 剥离尾部 `/` 与 `\`（根路径 `/` 保留）；查询 `workspaces` 时优先精确匹配，其次按规范化键匹配（与 `dsh-orchestrator/lib/workspace.js` 一致）。写入时一律以规范化路径作为 key；若某 workspace override 的所有叶子字段均回退到全局值，自动删除该 workspace 条目。
2. **字段合并与边界校验**：
   - `effectiveConfig = global ⊕ (workspaceScoped ? workspaces[normalizedCwd] : undefined)`，其中 `planner` 与 `executor` 按字段级合并（允许 workspace 只覆盖 `effort` 或 `model`）。
   - **强制校验（保存前 + 激活前双重校验）**：
     - 当 `enabled === true` 或任一路由字段非空时，`planner` 与 `executor` 的 `provider`、`model` 均不能为空；
     - `planner.provider !== "orchestrator"` 且 `executor.provider !== "orchestrator"`（禁止自递归）；
     - `!(planner.provider === executor.provider && planner.model === executor.model && planner.effort === executor.effort)`（Planner 与 Executor 必须不同；允许同物理模型不同 `effort`，例如 `opus/high` vs `opus/low`——若需更严格可按同 `provider+model+effort` 一致性判定，与 `dsh-orchestrator` `sameSelection` 保持完全一致）；
     - 整数范围：`executorStepCap ∈ [5, 500]`、`toolFailThreshold ∈ [1, 20]`、`maxReviewRounds ∈ [1, 10]`；
     - `effort` 必须为 `""` 或 7 档合法值之一。
3. **热生效与原子写入**：
   - **原子写**：先 `mkdir(dir, { recursive: true })`，再写临时文件 `pi-orchestrator.json.<pid>.<random>.tmp`（`mode: 0o600`），`fsync` 后 `rename` 覆盖目标文件，杜绝进程崩溃产生半截 JSON。
   - **并发写保护**：内存中记录文件 `mtimeMs + size`（乐观锁 revision）；Config Overlay 保存前校验磁盘文件是否已被其他 Pi 进程修改，若冲突则提示重新加载或再次按 `s` 确认覆盖（不静默丢他人修改）。
   - **热读取**：每次关键生命周期点（激活、新轮、handoff、review、`route()`）检查 `statSync`/`mtimeMs` 缓存，文件变更自动重读热生效；仅当重新计算出的 `{ contextWindow, maxTokens }` **实际发生变化**时才再次调用 `pi.registerVirtualModel()` 刷新元信息（严禁在 `route()` 或无变更的 stat 检查中无条件调用，因 `model-runtime.js:703-723` 每次 `registerVirtualModel()` 都会触发全量异步 `refresh()`）。
4. **损坏与缺失兜底**：
   - 文件不存在 → 返回默认空配置（不报错，不主动建空文件直到用户首次保存）。
   - JSON 语法损坏或顶层非对象 → **不覆盖原文件**，将原文件备份/保留，内存降级为安全默认值，并通过 `ctx.ui.notify("Invalid pi-orchestrator.json; using defaults. Fix or save via /orchestrator config.", "warning")` 告警一次（按文件 mtime 去重）。
   - 单个字段越界或类型非法 → 该字段回退默认安全值，合法字段照常保留。

---

## 4. 编排状态机与生命周期编排（应用与系统层）

### 4.1 虚拟模型注册与路由设计

使用 `pi.registerVirtualModel()` 注册独立虚拟模型：

```ts
export const VIRTUAL_PROVIDER = "orchestrator";
export const VIRTUAL_MODEL_ID = "orchestrator";
export const ALL_THINKING_LEVELS = [
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
] as const;
```

- **元数据计算与注册时机**：
  - `provider: "orchestrator"`, `id: "orchestrator"`, `name: "Orchestrator"`
  - `thinkingLevels: ALL_THINKING_LEVELS`（显式声明 7 档，突破默认 `["off"]` 限制）
  - `input: ["text", "image"]`
  - **加载期同步注册**：扩展工厂函数加载期同步调用一次 `pi.registerVirtualModel(...)`（确保 `sdk.js:91-97` 在 `/resume` 时立即识别并恢复 `orchestrator/orchestrator` 模型选择）。
  - `contextWindow` / `maxTokens`：取生效配置中 Planner 与 Executor 物理模型的较小正值（任一未配或找不到时取另一方；均未配时设为 `0`）。在 `session_start` 或配置热更新后，**仅当 `{ contextWindow, maxTokens }` 实际发生变化时**才再次调用 `pi.registerVirtualModel()` 原位更新，避免触发 `model-runtime.js:703-723` 的全量异步 `refresh()`。
- **`route(request, ctx)` 精确逻辑**：
  1. 解析当前 `ctx.cwd` 的生效配置 `cfg = configStore.resolve(ctx.cwd)`。
  2. 决定目标角色：
     - 若 `request.reason === "direct"`（compaction / branch summary / 扩展直调）→ 固定取 **`planner`**；
     - 否则读取会话当前折叠态 `role = runtime.getState().role`：若 `role === "executor"` 取 **`executor`**，其余情况（`"planner"` 或刚切入尚未写 entry）取 **`planner`**。
  3. 校验配置：
     - 目标路由 `provider`/`model` 为空或 `provider === "orchestrator"` → 抛出明确英文错误：`Orchestrator ${targetRole} model is not configured. Run /orchestrator config.`
     - `const physical = ctx.modelRegistry.find(route.provider, route.model)`；若 `undefined` → 抛出：`Orchestrator ${targetRole} model "${route.provider}/${route.model}" was not found in the model catalog. Run /orchestrator config.`
     - 若 `!ctx.modelRegistry.hasConfiguredAuth(physical)` → 抛出：`No credentials configured for "${route.provider}" (${targetRole} model). Run /login ${route.provider} or update /orchestrator config.`
  4. 决定 `thinkingLevel`：若 `route.effort !== ""` 返回 `route.effort`，否则透传 `request.thinkingLevel`（Pi `ModelRuntime` 自动按物理模型能力钳制）。
  5. 返回 `{ model: physical, thinkingLevel, state: undefined }`（**强制 `state: undefined`**）。

### 4.2 Pi 生命周期钩子职责矩阵与竞态防护

| Pi 钩子 | 触发时机 | 精确职责 | 竞态与边界防护 |
|---|---|---|---|
| `session_start` | `startup` / `reload` / `new` / `resume` / `fork` | 1. 加载配置，仅在 `{ contextWindow, maxTokens }` 变化时刷新虚拟模型元信息；<br>2. 执行冲突探测并动态注册不存在的 `git_inspect`/`todo_write`/`ask_user_question`（受闭包内 `toolsProbed` 保护，单实例仅一次）；<br>3. 对 `ctx.sessionManager.getBranch()` 全量折叠重建 `state`/`cardsByEntryId`/`mutedToolCallIds`；<br>4. 置 **`runtime.hydrated = true`** 并调用 `tui.requestRender()`，使在 `session_start` 之前预挂载的动态 `ToolRenderer`（`/resume`、`/fork`、`/reload`）原地收敛为 0 行；<br>5. 若 `ctx.mode === "tui"` 挂载 `aboveEditor` Dock Widget；若当前已处于激活态（`state.role !== null`）设置 `ctx.ui.setHiddenThinkingLabel("")`；<br>6. 同步校验：`ctx.model` 与折叠态一致性（若恢复后 `ctx.model` 是虚拟模型但未激活则保持非激活等待激活或通知；若折叠态激活但 `ctx.model` 非虚拟模型，保持只读不误覆盖历史，等待下次 `before_agent_start` 处理）。 | 清理上一会话的 spinner 定时器与 `stepRole`/`pendingActivate`/`pendingOff`/`pendingBoundarySync` 临时态，避免串会话污染。 |
| `model_select` | 用户或扩展切模型（`set` / `cycle` / `restore`） | - `source === "restore"`：不做状态切换，由 `session_start` 折叠决定。<br>- `source === "set" \|\| source === "cycle"`：<br>  1. 切入 `orchestrator/orchestrator`：保存 `previousModel` 供 `/orchestrator off` 恢复；校验配置（`enabled`、双模型已配且不同、均有凭证）**且硬校验 `pi.getActiveTools().includes("orchestrator_handoff")`**（防 `--tools`/`--exclude-tools`/`--no-tools` 禁用导致无法交接）。校验通过则写入 `orchestrator:role(planner, "activate")`（清零 `executorSteps`/`consecutiveFailures`）、`applyCommittedEntry` 同步内存态、设置 `setHiddenThinkingLabel("")`、刷新 Dock；校验失败则 `notify(..., "warning")` 且不写激活 entry（停留在非激活态）。<br>  2. 从 `orchestrator/orchestrator` 切走：若当前 `state.role !== null`，写入 `orchestrator:role(null, "model-changed")`（清零 `executorSteps`/`consecutiveFailures`）、`applyCommittedEntry` 同步内存态、恢复 `setHiddenThinkingLabel(undefined)`、停止 spinner、刷新 Dock。 | 使用 `internalModelSwitch` 标志位保护 `/orchestrator on/off` 内部切换，**一律置于 `try { ... } finally { internalModelSwitch = false; }`** 中防止异常泄漏；恢复物理模型时检查 `await pi.setModel(...)` 返回值并执行回退链（`previousModel` → Planner 物理模型 → 首个非虚拟可用模型 → 失败 `notify` 提示手动 `/model`）。 |
| `before_agent_start` | 整轮 `_prepareRun()` 之前（仅触发 1 次；流式 steer/follow-up **不**触发） | 1. 若挂了 `pendingOff`：清除标志，写入 `orchestrator:role(null, "off")` + `applyCommittedEntry`，恢复 `setHiddenThinkingLabel(undefined)`，按回退链 `await pi.setModel(...)` 恢复物理模型。<br>2. 若 `state.role === null` 且（`ctx.model` 是虚拟模型或挂了 `pendingActivate`）：尝试完整校验（含 `pi.getActiveTools().includes("orchestrator_handoff")`）并激活（写 `planner/"activate"` + `applyCommittedEntry`）；**校验失败时不返回 `message`**（避免向 transcript 写入脏 custom message 并导致双错误），仅 `ctx.ui.notify(..., "warning")` 提示，交由后续 `route()` 抛出清晰的单一错误。<br>3. 若已激活（`state.role !== null`）：<br>   - 若 `ctx.model` 已被手动切走 → 写 `role: null, reason: "model-changed"` + `applyCommittedEntry` 退出。<br>   - 若 `event.messageType === "user"`：若 `state.role === "executor"` 标记 `interrupted = true`（记入新记录的 `prev: "executor"`）；若存在未封口的 Planner 阶段卡先写 `orchestrator:phase-seal` + `applyCommittedEntry`；写入 `orchestrator:role(planner, "user", { plan: null, notes: null })`（清零 `executorSteps`/`consecutiveFailures`）+ `applyCommittedEntry` 开启本轮新 Planner Phase Card。 | `pendingActivate`/`pendingOff` 在此处统一消费，杜绝残留到后续轮次复活或误关编排；启动 Dock spinner。 |
| `context_with_system` | **每次** LLM 请求前（含首轮、工具续步、`agent.continue()`） | 0. 若 `pendingBoundarySync === true`，先对 `ctx.sessionManager.getBranch()` 尾段执行一次轻量对账并清除标志。<br>1. **工具声明暴露投影**（详见 5.1 节）：仅对经 **`sourceInfo.path`** 核验仍归属本扩展的 `ownedTools` 计算 `hiddenSet`，对所有 `role === "system"` 消息的 `toolsAdded`/`toolsRemoved` 过滤掉 `hiddenSet`；对所有 **`index > 0` 的中段 `system` 消息**，若过滤后同时满足 `content === ""`（或空块数组）、无 `sections`、无 `toolsAdded`、无 `toolsRemoved`，**直接从本次出站 `messages` 中剔除该空壳消息**。<br>2. **角色 System Prompt 注入**（仅当 `state.role !== null`）：构造 `plannerSection(...)` 或 `executorSection(...)`。若 `messages[0]?.role === "system"`，优先写入 `messages[0].sections["orchestrator_role"]`，若 `messages[0].sections` 不存在（旧会话或上游无 `sections` 场景）则追加到 `messages[0].content` 尾部；若 `messages[0]?.role !== "system"` 则前置一条新 system 消息。 | **严禁删除或替换 `messages[0]` 位置**（防止触发 `runner.js:1052` 报错）；纯内存操作 `structuredClone` 副本，零持久化副作用。<br>**已知平台边界（见 ADR-0004）**：`_installAgentForcedPromptProjection` 运行在 `context_with_system` **之后**（`agent-session.js:234-235, 1438-1444`）；若第三方扩展在 `before_agent_start` 返回 `{ systemPrompt }` 强制覆写全局提示词，会覆盖此处写入的角色提示词（但保留过滤后的 `toolsAdded`）。本扩展禁止在 `before_agent_start` 返回 `systemPrompt` 对抗，否则破坏轮内角色切换。 |
| `turn_start` | 每个 LLM 步（turn）开始时 | 0. 若 `pendingBoundarySync === true`，先对 `ctx.sessionManager.getBranch()` 尾段执行一次轻量对账并清除标志。<br>1. **锁定本步角色快照**：`stepRole = state.role`（供本步内所有 `tool_call`、`tool_execution_end`、`turn_end` 检查使用，彻底封堵同条 assistant 消息并发 `[orchestrator_handoff, write]` 越权及当轮误触 Executor Guardrail）。<br>2. 清空本步 `shellCallIds`。<br>3. 若 `stepRole === "executor"`：递增 `executorSteps`、`turnSteps`、`sessionSteps`，自动激活首个全 pending 的 todo 项，递增卡片 `cardRevision` 并刷新 Dock 与 Phase Card。 | 若 `before_agent_start` 刚激活了 Planner，`turn_start` 读到的已是 `"planner"`；如果某步开始前 `stepRole` 仍未锁定，回落读取 `state.role`。 |
| `tool_call` | 每次工具调用前（**覆盖普通调用与带 `parentToolCallId` 的嵌套调用**） | 1. **非激活期工具隔离门禁**：若 `state.role === null` 且 `toolName` 为经 `sourceInfo.path` 核验归属本扩展的 `ownedTools` 之一 → 立即返回 `{ block: true, reason: "Orchestrator tool is only available while orchestration is active." }`。<br>2. **Executor 禁止调用 `orchestrator_handoff`**：若 `stepRole === "executor"` 且 `toolName === "orchestrator_handoff"` → 返回 `{ block: true, reason: "Executor cannot call orchestrator_handoff; finish without tool calls to return control to the Planner." }`。<br>3. **Planner 严格白名单门禁**：若 `stepRole === "planner"`，调用纯函数 `plannerDenialReason(event.toolName, event.input)`；若非 `undefined` 立即返回 `{ block: true, reason }`。<br>4. 若通过且 `state.role !== null`：兜底确保 `event.toolCallId` 已登记在 `mutedToolCallIds` 中。 | 全程基于 **`stepRole`** 而非实时 `state.role` 判定！即使 Planner 在同一步先执行了 `orchestrator_handoff` 改写 `state.role = "executor"`，同批次后面的 `write`/`bash` 仍按 `stepRole === "planner"` 被拒绝。 |
| `tool_execution_start` | 工具实际开始执行 | 若 `state.role !== null` 且非嵌套调用（`!event.parentToolCallId`）：将 `toolCallId` 兜底加入 `mutedToolCallIds`，更新 `activeCard.latestTool`（`status: "running"`）及 `activity`/`phase`/`sessionActivity` 计数；若 `toolName === "bash" \|\| toolName === "powershell"` 记录到 `shellCallIds`；若 `toolName === "todo_write"` 同步更新 `sessionTodos`/`activeCard.todos`；若 `toolName === "ask_user_question"` 追加 `asks` batch；递增 `cardRevision` 并调用 `tui.requestRender()`。 | 嵌套调用（带 `parentToolCallId`）不覆盖主卡片 `latestTool`，但仍受 `tool_call` 白名单硬拦截。 |
| `tool_execution_update` | 工具流式局部输出 | 若 `state.role !== null` 且 `!event.parentToolCallId`：节流刷新 Dock spinner/局部进度（Batch 1 保持轻量，不把大段 stdout 塞进单行 `latestTool.content`）。 | 无状态突变，仅可选节流重绘。 |
| `tool_execution_end` | 工具执行结束 | 若 `state.role !== null` 且 `!event.parentToolCallId`：按 4.3 节优先级判定 `isExecutorFailure`（先判取消/中断豁免 → 再判 `isError === true` → 再对 `bash`/`powershell` 且 `isError === false` 判 `structuredContent?.exit_code` 及文本末尾最后一次 exit code 匹配）；更新 `activeCard.latestTool.status`（`done`/`error`）；若为 `ask_user_question` 回填 `asks` 结果；**仅当 `stepRole === "executor"`（严禁判定实时 `state.role`）**时更新 `consecutiveFailures`（失败 +1，成功清零）；递增 `cardRevision` 并刷新 Phase Card 与 Dock。 | 严格按 `stepRole === "executor"` 判定，确保同一步 `[orchestrator_handoff, write]` 中 Planner 被拦调用绝不污染 Executor 的 `consecutiveFailures`。 |
| `message_update` / `message_end` | 助手流式增量与消息定稿（含流式期用户 steer/follow-up） | - **`message_update`**：只要 `state.role !== null`：<br>  1. **立即扫描 `event.message.content` 将所有 `type === "toolCall"` 的 `block.id` 写入 `mutedToolCallIds`**（因 `agent-session.js:811-812` 保证扩展钩子先于 `InteractiveMode` 监听器执行，保证 `ToolExecutionComponent` 首帧即 0 行折叠零闪烁）；<br>  2. 若为 `text_delta`，更新 `openPhase.streamPreview` 末行、递增 `cardRevision` 并节流（≤ 80ms）调用 `tui.requestRender()`。<br>- **`message_end`**：<br>  1. 当 `event.message.role === "user"` 且 `state.role !== null`（流式期 steer/follow-up 注入）：**保持当前角色原地接收用户中途纠正**（不强切回 Planner 丢弃 Plan）；<br>  2. 当 `event.message.role === "assistant"` 且 `state.role !== null`：清空 `streamPreview`、统计 `thinking` 块数、记录 `activeCard.replies`、若为 Planner 更新 `lastStepText`、将所有 `toolCall.id` 补录进 `mutedToolCallIds`；递增 `cardRevision` 并刷新视图。 | 不修改 `message` 对象（返回 `undefined`），保证原生消息流与 `/copy` 完整无损。 |
| `turn_end` | 每步结束（Boundary 钩子） | 1. **消费 `pendingOff`（方案 A）**：若挂了 `pendingOff`，清除标志，将内存目标态置 `role = null`（清零 `executorSteps`/`consecutiveFailures`）并置 `pendingBoundarySync = true`，恢复 `setHiddenThinkingLabel(undefined)`，按回退链 `await pi.setModel(fallbackPhysicalModel)`（`try ... finally` 保护 `internalModelSwitch`），返回 `entries: [roleEntry(null, "off")]`（**不传 `continue: true`**）。此后若本步仍有 `toolResult` 需收尾，Pi 直接以物理模型且隐藏编排工具/提示词自然收尾，不再触发任何编排钩子。<br>2. 若 `event.outcome !== "completed"`（`aborted`/`error`）：不做步数/失败上限跳转（若为失败重试不把该步计入 `executorStepCap`）。<br>3. **仅当 `stepRole === "executor"`（严禁判定实时 `state.role`）**时检查 Guardrail 阈值：<br>   - `state.consecutiveFailures >= cfg.toolFailThreshold` → 内存写入目标态（`planner`, `"tool-failures"`）并置 `pendingBoundarySync = true`，返回 `entries: [roleEntry("planner", "tool-failures"), hiddenNotice(NOTICES.failures(n))]`, `continue: true`；<br>   - 否则若 `state.executorSteps >= cfg.executorStepCap` → 内存写入目标态（`planner`, `"progress"`）并置 `pendingBoundarySync = true`，返回 `entries: [roleEntry("planner", "progress"), hiddenNotice(NOTICES.progress(steps))]`, `continue: true`。 | 1) 不误以为 `continue: false` 可中止 `hasMoreToolCalls` 工具循环；<br>2) 严格判定 `stepRole === "executor"`，彻底杜绝 Planner `handoff` 当轮误触 Executor Guardrail；<br>3) 先更新内存目标态 + `pendingBoundarySync = true`，确保无 TUI 模式与异常丢弃草稿场景均能准确同步。 |
| `agent_before_settle` | 整轮正常结束、即将 settle 前（Abort 时**不触发**） | 仅在 `event.outcome === "completed"` 且 `state.role !== null` 且 `!pendingOff` 且 `!ctx.hasPendingMessages()` 且 `ctx.model` 仍为虚拟模型时触发（所有返回 `entries` 的分支均先写内存目标态并置 `pendingBoundarySync = true`）：<br>1. `state.role === "executor"` → Executor 无工具调用主动交付，返回 `entries: [roleEntry("planner", "review"), hiddenNotice(NOTICES.review)]`, `continue: true`。<br>2. `state.role === "planner"` 且 `state.plan !== null` 且 `state.reason !== "done"` → Planner 复核通过，返回 `entries: [roleEntry("planner", "done", { summary: formatSummary(lastStepText), durationMs })]`, `continue: false`（触发渲染紧凑 Completion Banner）。<br>3. `state.role === "planner"` 且 `state.plan === null` 且 `state.activeCard !== null` → Direct answer 无计划，返回 `entries: [phaseSealEntry]`, `continue: false`（静默封口 Planner Phase Card，不发 Completion Banner）。 | 当 `ctx.hasPendingMessages()` 为 true（用户已键入 steer/follow-up）时让步给用户输入，不抢先结束或切角色。 |
| `agent_settled` | 整轮彻底 settle（**含 `aborted: true`**） | 0. 若 `pendingBoundarySync === true`，对 `ctx.sessionManager.getBranch()` 尾段做一次轻量对账并清除标志。<br>1. 停止 Dock spinner，清空 `streamPreview`，设置 `running = false`。<br>2. **Abort 补发完成横幅（覆盖全部复核态）**：若 `event.aborted === true && state.role === "planner" && state.plan !== null && state.reason !== "done" && !pendingOff`（覆盖 `"review"`、`"progress"`、`"tool-failures"` 全部复核阶段）→ 调用 `pi.appendEntry("orchestrator:role", doneWithAbortedSummary)` + `applyCommittedEntry` 补发 Completion Banner（标明 `aborted: true`，`summary: NOTICES.abortedSummary`）。<br>3. **兜底消费 `pendingOff` / `pendingActivate`**：若本步因 abort/error 跳过或未在 `turn_end` 消费 `pendingOff`，在此处执行 `off` 落盘、`applyCommittedEntry`、恢复 `setHiddenThinkingLabel(undefined)` 与回退链恢复物理模型。<br>4. 刷新 Dock 与卡片。 | 精确承接 `agent-session.js:1514-1536` 的 Abort 跳过 `agent_before_settle` 行为，避免 Review/Progress/Tool-Failures 复核阶段按 Esc 后整轮无 Completion Banner，同时为 `pendingOff` 方案 A 提供绝对兜底。 |
| `session_tree` / `session_compact` | 切换树分支 / 压缩完成 | 调用 `rebuildFromBranch(ctx)` 全量重建 `state`、`cardsByEntryId`、`mutedToolCallIds`；同步 `setHiddenThinkingLabel` 与 Dock 可见性；触发 `tui.requestRender()`。 | 树切到非激活节点自动隐藏 Dock 并恢复默认 thinking label；切回激活节点自动恢复全部历史 Phase Card 与工具 0 行折叠。 |
| `session_before_compact` | 压缩开始前 | 只读观测（Batch 1 不返回 `cancel` 或自定义 `compaction`），保持 Pi 默认压缩流程与 `direct` → Planner 路由。 | 不尝试篡改 `customInstructions`（`pi@1.5.2` 公开类型不支持）。 |
| `session_shutdown` | `quit` / `reload` / `new` / `resume` / `fork` | 清除 spinner 定时器、调用 `ctx.ui.setHiddenThinkingLabel(undefined)`、清除 Dock widget、释放事件订阅。 | 确保 `/reload` 或退出时无残留定时器、无内存泄漏、不留脏 thinking label。 |

### 4.3 完整状态迁移表与边界失败模式

#### 核心状态迁移表

| 当前状态（`role` / `plan`） | 触发事件 | 守卫条件 | 下一状态（`role` / `reason`） | 持久化与 UI 效果 |
|---|---|---|---|---|
| `null`（Inactive） | `/orchestrator on` 或选入虚拟模型 | 配置完整 ∧ Planner ≠ Executor ∧ 双模型有凭证 ∧ `orchestrator_handoff` 在 `getActiveTools()` | `planner` / `activate`（清 `executorSteps`/`consecutiveFailures`） | 写 `orchestrator:role` + `applyCommittedEntry`；开 Planner Phase Card；显示 Dock；`setHiddenThinkingLabel("")` |
| `planner` / 任意 | 空闲态新用户消息（`before_agent_start`） | 仍选虚拟模型 | `planner` / `user`（清 `plan`/`notes`/`reviewRound`/`executorSteps`/`consecutiveFailures`） | 若有未封口 Planner 卡先写 `phase-seal`；开新 Planner Phase Card |
| `executor` / 有 Plan | 空闲态新用户消息（如 Esc 中断后发新消息，经 `before_agent_start`） | 仍选虚拟模型 | `planner` / `user`（`prev="executor"`, 清 `plan`/`executorSteps`/`consecutiveFailures`） | 冻结 Executor Phase Card；开新 Planner Phase Card；Prompt 注入 interrupted 提示 |
| `executor` / 有 Plan | 流式期用户 steer / follow-up（`message_end`，不经 `before_agent_start`） | 仍选虚拟模型 | **保持 `executor` 原地纠偏**（不切回 Planner，不丢弃 Plan） | 允许用户中途直接纠正正在执行的 Executor；如需回到 Planner，先按 Esc 中断再发新消息 |
| `planner` / `plan=null` | `agent_before_settle(completed)` | 无 pending 消息 | `planner`（保持激活，`activeCard=null`） | boundary 写 `orchestrator:phase-seal` 封口卡片；**不发** Completion Banner |
| `planner` / 任意 | `orchestrator_handoff(plan, notes?)` | `stepRole==="planner"` ∧ `reviewRound < maxReviewRounds` ∧ `# ` 标题 | `executor` / `handoff`（`reviewRound`: 首次 0，否则 +1；**清零 `executorSteps`/`consecutiveFailures`**） | 冻结 Planner 卡；写 `orchestrator:role` + `applyCommittedEntry` 开 Executor 卡；`steer` 注入隐式 `NOTICES.handoff`；**本步 `stepRole` 维持 `planner`** |
| `executor` / 有 Plan | `turn_end(completed)` | **`stepRole === "executor"`** ∧ `consecutiveFailures >= toolFailThreshold` | `planner` / `tool-failures` | 冻结 Executor 卡；先置内存目标态 + `pendingBoundarySync = true`，boundary 写 `role` + 隐式 `NOTICES.failures` + `continue: true` |
| `executor` / 有 Plan | `turn_end(completed)` | **`stepRole === "executor"`** ∧ `executorSteps >= executorStepCap` | `planner` / `progress` | 冻结 Executor 卡；先置内存目标态 + `pendingBoundarySync = true`，boundary 写 `role` + 隐式 `NOTICES.progress` + `continue: true` |
| `executor` / 有 Plan | `agent_before_settle(completed)` | 无 pending 消息 | `planner` / `review` | 冻结 Executor 卡；先置内存目标态 + `pendingBoundarySync = true`，boundary 写 `role` + 隐式 `NOTICES.review` + `continue: true` |
| `planner` / 有 Plan | `agent_before_settle(completed)` | `reason !== "done"` ∧ 无 pending 消息 | `planner` / `done` | 冻结 Review Planner 卡；boundary 写 `done` entry；渲染紧凑 Completion Banner（ADR-0003） |
| `planner` / 有 Plan（`reason ∈ {"review", "progress", "tool-failures"}`） | `agent_settled(aborted: true)` | `reason !== "done"` ∧ 未挂 `pendingOff` | `planner` / `done`（`aborted: true`） | 补写 `done` entry + `applyCommittedEntry`；渲染带 `Aborted` 标注的 Completion Banner |
| 任意激活态 | `/orchestrator off`（空闲） | — | `null` / `off`（清 `executorSteps`/`consecutiveFailures`） | 冻结活跃卡；写 `off` + `applyCommittedEntry`；按回退链 `await pi.setModel(...)` 切回物理模型（`try/finally` 保护 `internalModelSwitch`）；隐藏 Dock；恢复 thinking label |
| 任意激活态 | `/orchestrator off`（流式中，方案 A） | `!ctx.isIdle()` | 挂 `pendingOff` → 下个 `turn_end` 落为 `null`/`off`（abort/error 跳过时由 `agent_settled` 兜底） | 立即 `notify("Orchestrator will turn off after the current step.")`；在 `turn_end` 返回 `[roleEntry(null, "off")]`（不传 `continue: true`）并按回退链恢复物理模型与 thinking label，若本步仍有 `toolResult` 则以物理模型自然收尾 |
| 任意激活态 | 用户手动切物理模型（`model_select`） | `source !== "restore"` | `null` / `model-changed`（清 `executorSteps`/`consecutiveFailures`） | 冻结活跃卡；写 `model-changed` + `applyCommittedEntry`；隐藏 Dock；恢复 thinking label |

#### 边界失败模式与恢复策略

1. **Abort（用户按 Esc）**：
   - Planner 首轮规划期 Abort → 保持 Planner 激活态，停止 spinner，Phase Card 保持可见并在下条用户消息到达时封口。
   - Executor 执行期 Abort → 保持 Executor 状态（用户随后发新消息经 `before_agent_start` 触发 `interrupted: true` 回到 Planner）。
   - Planner 复核期（`reason ∈ {"review", "progress", "tool-failures"}` 且 `plan !== null`）Abort → `agent_settled(aborted: true)` 补发 Completion Banner，避免执行成果无收尾横幅。
2. **工具报错、Bash/PowerShell 非零退出码与取消豁免（`isExecutorFailure` 统一优先级）**：
   - **优先级 1（取消/中断豁免）**：若 `details?.cancelled === true` 或文本匹配 `/\b(?:abort(?:ed)?|cancel(?:l?ed)?|ASK_CANCELLED)\b/i`（覆盖 Pi `bash.js:294-295` `"Command aborted"` 及 `interactive-mode.js:1770`）→ 返回 **`false`**（不计入 `consecutiveFailures`，但卡片仍展示取消状态）。
   - **优先级 2（原生错误标记）**：若 `isError === true` → 返回 **`true`**（Pi 1.5.2 内置 `bash`/`powershell` 在非零退出码时直接返回 `isError: true` + `structuredContent: { exit_code }` + `Command exited with code N`）。
   - **优先级 3（外部包装兼容）**：对 `bash` / `powershell` 且 `isError === false`：优先检查 `typeof structuredContent?.exit_code === "number" && structuredContent.exit_code !== 0`；其次检查文本末尾最后一次匹配 `/(?:Command exited with code\s+(-?\d+)|\[(?:exit code|Command finished with exit code):?\s*(-?\d+)\])/g` 且捕获值非 0 → 返回 `true`。任一次工具成功立刻清零 `consecutiveFailures`。
3. **Provider 错误 / 缺凭证 / 缺配置**：
   - 激活前预检即拦截并给出可操作指引（`/orchestrator config` 或 `/login <provider>`）；
   - 运行中凭证失效由 `route()` 抛出清晰英文错误，Pi 将其作为错误响应展示，状态机不损坏，用户修复凭证或改配后可继续。
4. **Prompt 约束与英文隐式 Notice**：
   - 严格沿用 `dsh-orchestrator/lib/prompts.js` 结构，针对 Pi 工具名（`read`/`grep`/`find`/`ls`/`git_inspect`/`todo_write`/`ask_user_question`/`topic_*`）与 ADR-0002 做两项关键升级：
     - **Executor 静默约束**：在 `executorSection` 中明确指示 *"Do not emit narration or commentary between tool calls; invoke tools directly and only write a concise summary when blocked or when all steps are done."*，配合工具 0 行折叠使纯工具步达成严格 0 行；
     - **全英文 `NOTICES`**（Batch 1 规范）：包括 `abortedSummary`: `"Orchestration completed: Executor delivered the work, and the Planner's final reply was interrupted during review."`

---

## 5. 内置工具设计与“仅激活期暴露”源码核查结论

### 5.1 【核心核查结论】不调用 `pi.setActiveTools()` 实现“仅编排激活时暴露工具”的精确机制

经直接核查 `@earendil-works/pi-coding-agent@1.5.2` 源码，结论如下：

#### 事实 1：为什么不能用 `pi.setActiveTools()`
- `dist/core/agent-session.js:1178-1192` + `pi-agent-core/dist/agent-loop.js:224-250`：改变 `activeTools` 会触发 `declareToolChanges` 向持久化 transcript 追加 `toolsAdded`/`toolsRemoved` 系统消息（击穿 prompt cache）。
- `dist/core/agent-session.js:1453-1477`：`/resume` 时 `_restoreToolsFromTranscript()` 会回放这些系统消息，若中途退出会永久污染工具集。

#### 事实 2：为什么不能单靠 `ToolDefinition.prepareLoadout` + `hiddenDeclarations`
- `dist/core/extensions/types.d.ts:448-469, 519-524` 定义了 `prepareLoadout` → `{ hiddenDeclarations?: readonly string[] }`；
- `dist/core/agent-session.js:1237-1286` 的 `_applyToolLoadout()` 收集 `hiddenDeclarations`，`dist/core/agent-session.js:1409-1429` 的 `_installHiddenDeclarationsProjection()` 在请求发出前将其从所有 system 消息的 `toolsAdded`/`toolsRemoved` 中剥离。
- **但源码存在一个致命触发盲区**：`_applyToolLoadout()` 仅被 `_setActiveTools`（`agent-session.js:1188`）、`_prepareRun`（`agent-session.js:1589`）和 `prepareNextTurnWithContext`（`agent-session.js:605`）调用。而在 `agent_before_settle` 返回 `{ continue: true }` 续接 Executor → Planner Review 时，`agent-session.js:1525` 调用 `this.agent.continue()` → `agent-loop.js:64-77, 97`（`if (lastCompletedTurn)` 在 `runAgentLoopContinue` 首步为 **`false`**），**`prepareNextTurn` 根本不会被调用！** 这会导致 Review 首步 `_hiddenDeclarations` 仍停留在 Executor 的旧值（`orchestrator_handoff` 仍被隐藏）。

#### 事实 3：100% 精确无盲区的公开 API 方案（本架构采用）

**三层组合：`exposure: "model-only"` + `context_with_system` 工具声明投影 + `tool_call` 硬门禁**

1. **工具注册层（`exposure: "model-only"` + 无 `promptSnippet`/`promptGuidelines`）**：
   - 源码证据：`types.d.ts:405-415`、`agent-session.js:1222-1226`、`agent-session.js:3051-3058`。
   - `"model-only"` 工具在注册时默认激活，但**永不进入 `_getCallableTools()`**，彻底阻止 `codemode` 或其他工具经 `ctx.executeTool()` 列举或绕过调用。
   - 不设置 `promptSnippet` 与 `promptGuidelines`，避免在 Pi 默认系统提示词的 `Available tools` / `Guidelines` 段泄露工具名（`system-prompt.js:84-87`）；工具用法说明仅在激活期通过 `context_with_system` 注入的 `orchestrator_role` 段落提供。
2. **请求投影层（`context_with_system` 过滤 `toolsAdded` / `toolsRemoved`）**：
   - 源码证据：`types.d.ts:704-711`、`runner.js:1014-1072`、`sdk.js:277-282`、`agent-loop.js:265-273`、`pi-ai/dist/utils/transcript.js:41-52, 208-217`。
   - **每次**出站 LLM 请求（包括首轮、工具续步、以及 `agent.continue()` 续接第一发）都必经 `streamAssistantResponse` → `transformContext` → `context_with_system`，且收到的是深拷贝 `structuredClone(messages)`（`runner.js:1016`），绝不写日志、绝不修改 `activeTools`。
   - 暴露矩阵（仅作用于由 `pi-orchestrator` 自身注册的工具集合 `ownedTools`；若外部扩展已提供 `todo_write` / `ask_user_question`，绝不干涉其可见性）：

| 编排状态 | `orchestrator_handoff` | `git_inspect` | 自注册 `todo_write` | 自注册 `ask_user_question` |
|---|---|---|---|---|
| **非激活（`role === null`）** | 隐藏（从请求 schema 剥离） | 隐藏 | 隐藏 | 隐藏 |
| **Planner（`role === "planner"`）** | **暴露** | **暴露** | **暴露** | **暴露** |
| **Executor（`role === "executor"`）** | 隐藏（从请求 schema 剥离） | **暴露** | **暴露** | **暴露** |

   - **投影算法**（与 `agent-session.js:1416-1427` 同构，并补齐归属核验与空壳中段 system 裁剪）：
     1. **按 `sourceInfo.path` 核验工具归属**：计算 `hiddenSet` 前，对照 `pi.getAllTools()` 中各工具的 `sourceInfo?.path` 核验该工具仍归属本扩展（防止后加载扩展在 `session_start` 覆盖同名 `todo_write` / `ask_user_question` 后被误隐藏）。
     2. **始终保留 `messages[0]`**：满足 `runner.js:1052` 不变式；对 `messages[0]` 过滤 `toolsAdded`/`toolsRemoved` 后，仅当 `state.role !== null` 时注入 `orchestrator_role`（若 `messages[0]?.role === "system"` 则按 `sections` 优先、无 `sections` 时追加 `content`；若 `messages[0]?.role !== "system"` 则前置一条新 system 消息）。
     3. **剔除 `index > 0` 的空壳中段 `system` 消息**：在已存在的普通会话 `/resume` 时，`session_start` 动态注册工具会让 `declareToolChanges` 追加仅含这几个工具的 mid-conversation `system` 消息（`index > 0`, `content: ""`, `toolsAdded: [...]`）。非激活期过滤 `hiddenSet` 后，对所有 `index > 0` 的 `system` 消息，若同时满足 `content === ""`（或空块数组）、无 `sections`、无 `toolsAdded`、无 `toolsRemoved`，**直接从本次出站 `messages` 剔除**（绝不影响持久化 transcript，且避免污染普通会话缓存前缀）。
3. **执行门禁层（`tool_call` + `execute()` 双重兜底）**：
   - 源码证据：`runner.js:965-980`、`agent-session.js:381-401, 459`。
   - 即使模型凭历史记忆或幻觉发出隐藏工具调用，`tool_call` 钩子也会基于 `stepRole` 在执行前直接 `{ block: true, reason }` 短路拦截；`execute()` 内部再做一次角色不变式校验。

> **已知透明边界（详录于 ADR-0004）**：
> 1. 由于不调用 `setActiveTools()`，这几个自注册工具在非激活期仍会出现在 `pi.getActiveTools()` 与原始 transcript 的 `toolsAdded` 中（这与 Pi 官方 `hiddenDeclarations` 的设计语义 `types.d.ts:465-467` 完全一致），但**在出站给任何 LLM Provider 的请求载荷与系统提示词中严格不可见**。
> 2. Pi 的 `_installAgentForcedPromptProjection`（`agent-session.js:234-235, 1438-1444`）运行在 `context_with_system` **之后**：若第三方扩展在 `before_agent_start` 返回 `{ systemPrompt }` 强制覆写全局提示词，会覆盖此处注入的 `orchestrator_role` 段落（但保留已过滤的 `toolsAdded`）。本扩展明确不在 `before_agent_start` 返回 `systemPrompt` 对抗，避免破坏轮内角色切换。

### 5.2 冲突探测退让策略

| 工具名 | 注册时机 | 冲突探测策略 | 原因 |
|---|---|---|---|
| `orchestrator_handoff` | 扩展工厂函数加载期 | 编排专属工具，直接注册 | 无命名冲突风险，需在首轮加载期即就绪 |
| `git_inspect` | `session_start`（单次幂等探测） | 检查 `pi.getAllTools()` 是否已存在 `git_inspect`；若已存在则不注册（记录 `ownedTools` 不含之），仅纳入白名单 | 避免与外部 git 只读扩展冲突（注意：`pi.getAllTools()` 在加载期未初始化，必须延迟至 `session_start`，见 `loader.js:132, 237-247` 与 `agent-session.js:2966-3049`） |
| `todo_write` | `session_start`（单次幂等探测） | 若 `pi.getAllTools()` 已存在 `todo_write` 则跳过注册，仅做 Phase Card 折叠监听 | 尊重用户独立安装的 todo 扩展 |
| `ask_user_question` | `session_start`（单次幂等探测） | 若 `pi.getAllTools()` 已存在 `ask_user_question` 则跳过注册，仅做结果回填监听 | 尊重用户独立安装的问答扩展 |

> **实现注意（工厂闭包隔离）**：`toolsProbed` 与 `ownedTools` 必须是 `export default function (pi)` **工厂闭包内的实例态**，严禁写成模块顶层 `let` 全局变量。因 `agent-session-runtime.js:136-248` 在 `/new`、`/resume`、`/fork` 时会重建运行时并重执行扩展工厂，若在 jiti 模块缓存复用下使用模块级全局变量，会导致新会话跳过工具注册或串会话。单实例生命周期内，闭包 `toolsProbed` 保证只探测并注册一次；工具隐藏前再按 `sourceInfo.path` 核验归属，防止覆盖后加载扩展注册的同名工具。

### 5.3 四个内置工具规格定义（TypeBox 参数 / 返回 / 安全边界）

#### 1) `orchestrator_handoff`
- **元属性**：`exposure: "model-only"`, `executionMode: "sequential"`（防止与同条消息其他工具并发竞态）。
- **入参 Schema（TypeBox）**：
  - `plan: Type.String()`（必填，Markdown 计划，必须以 `/^#\s+\S/` 开头，超 8000 字符截断并标记 `planTruncated: true`）
  - `notes: Type.Optional(Type.String())`（打回复核时的修改说明，首次 handoff 省略）
- **核心逻辑与校验**：
  1. 校验 `state.role === "planner"`（否则报错）；
  2. 校验 `state.reviewRound < cfg.maxReviewRounds`（否则报错要求直接向用户汇报）；
  3. 校验 `plan.trim()` 符合 `# ` 标题格式；
  4. 校验生效配置的 Executor 路由存在且有凭证；
  5. 冻结当前 Planner Phase Card（将 `latestTool` 若为 `orchestrator_handoff` 置为 `"done"`，落盘 `closedCard` 省略大块 `replies`），调用 `pi.appendEntry("orchestrator:role", { role: "executor", reason: "handoff", plan, planTruncated, notes, selection: executor, ... })` 并紧随其后执行 `applyCommittedEntry`（同时强制清零 `executorSteps = 0` 与 `consecutiveFailures = 0`）；
  6. 调用 `pi.sendMessage({ customType: "orchestrator:notice", content: NOTICES.handoff, display: false, details: { v: 1, kind: "handoff", reviewRound } }, { deliverAs: "steer" })`；
  7. **绝不修改当前 `stepRole`**（保持 `"planner"` 至下一次 `turn_start`，确保同批次后续 `tool_call`、`tool_execution_end`、`turn_end` 仍按 `"planner"` 判定）。
- **返回值**：`content: [{ type: "text", text: "Handoff accepted — ..." }]`，`details: { reviewRound, truncated }`。

#### 2) `git_inspect`
- **元属性**：`exposure: "model-only"`, `annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }`。
- **入参 Schema（TypeBox）**：
  - `args: Type.Array(Type.String())`（必填，git 子命令与参数数组，无 shell 语法，最多 32 项）
  - `cwd: Type.Optional(Type.String())`（工作区内相对或绝对子目录，默认 `ctx.cwd`）
  - `timeoutMs: Type.Optional(Type.Number())`（默认并上限 `15_000` ms）
- **安全边界（复用并加固 `dsh-orchestrator/lib/git-inspect.js`）**：
  - 允许子命令白名单：`status`, `log`, `diff`, `show`, `rev-parse`, `ls-files`, `ls-tree`, `describe`, `shortlog`, `cat-file`, `for-each-ref`, `whatchanged`, `branch`；明确拒绝 `grep`/`blame`/所有写命令。
    - **`branch` 严格白名单**：仅允许只读列举 flags（`-a`/`--all`/`-r`/`--remotes`/`-v`/`-vv`/`--verbose`/`--show-current`/`--list`/`--contains`/`--no-contains`/`--merged`/`--no-merged`/`--points-at`/`--sort=`/`--format=`/`--abbrev=`/`--no-color`）；若出现任何非 flag 位置参数则必须显式带有 `--list`（或直接禁止位置参数），彻底封堵 `git branch <new-branch>` 写操作。
    - **`cat-file` 严格白名单**：首参限定为 `-p` / `-t` / `-s` / `--batch-check`（或 `--batch-check=`），明确禁止 `--filters` 与 `--textconv`。
    - **`DIFF_SUBCOMMANDS`**：明确包含 `diff`、`show`、`log`、`whatchanged`，调用时强制追加 `--no-ext-diff` 与 `--no-textconv`。
  - 首项禁止 `-` 开头（杜绝全局 `-c`/`-C` 注入）；参数黑名单拦截 `--config-env`/`--exec-path`/`--output`/`-O`/`--open`/`--ext-diff`/`--textconv`/`--filters`/`--contents`/`--no-index`/`--exclude-from`/`--exclude-per-directory=`。
  - **路径逃逸校验**：禁止绝对路径（`/` 或 `\` 开头）、`~` 开头、以及含 `..` 路径段（`/(?:^|[\\/])\.\.(?:[\\/]|$)/`），**放行相对路径中的 `/` 与 `origin/main` 等合法 ref**（如 `git diff HEAD -- src/core/fold.ts`、`git show origin/main:index.ts`）。
  - `insideWorkspace(ctx.cwd, args.cwd)` 使用 `realpath` 解析符号链接并校验仍在工作区内。
  - **经由 `pi.exec()` 执行并完成完整环境/配置加固**（核实 `exec.js:19-23, 69-72, 114-116` 无 `env` 选项且超 `maxBuffer` 强杀改 `code: 1`）：
    - 定位 git 可执行文件：按 `/opt/homebrew/bin/git` → `/usr/local/bin/git` → `/usr/bin/git` 顺序 `access(..., X_OK)`；若 3 个固定路径均未找到，降级传 `"git"` 由 `/usr/bin/env` 按 `PATH` 解析（兼容 Nix 与自定义 Homebrew 前缀）。
    - 调用 `pi.exec("/usr/bin/env", [...UNSET_ENV_FLAGS, "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "GIT_PAGER=cat", "PAGER=cat", "NO_COLOR=1", gitBin, "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "color.ui=never", "-c", "credential.helper=", "-c", "diff.external=", "-c", "core.sshCommand=false", "-c", "protocol.ext.allow=never", "--no-pager", sub, ...(DIFF_SUBCOMMANDS.has(sub) ? ["--no-ext-diff", "--no-textconv"] : []), ...rest], { cwd: safeCwd, timeout: Math.min(timeoutMs ?? 15_000, 15_000), signal, maxBuffer: 512 * 1024 })`。
      其中 `UNSET_ENV_FLAGS` 完整清理以下 16 个高危变量（逐项 `-u <VAR>`）：`GIT_EXTERNAL_DIFF`、`GIT_CONFIG_PARAMETERS`、`GIT_CONFIG_COUNT`、`GIT_CONFIG`、`GIT_CONFIG_GLOBAL`、`GIT_CONFIG_SYSTEM`、`GIT_EXEC_PATH`、`GIT_SSH`、`GIT_SSH_COMMAND`、`GIT_ASKPASS`、`SSH_ASKPASS`、`GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_COMMON_DIR`、`GIT_DIFF_OPTS`。
    - **截断与错误判定顺序**：`maxBuffer` 设为 `512 * 1024`（512 KiB）。返回处理时**先判 `result.truncated`**——若截断则按 64,000 chars stdout / 8,000 chars stderr 裁剪并附明确 `[Output truncated]` 提示，返回 **`isError: false`**（绝不误判超时或计入 Executor `consecutiveFailures`）；仅当 `!result.truncated && (result.killed || result.code !== 0)` 时才判定为超时/中止/命令错误（结合独立 `signal?.aborted` 与本地超时标记区分 abort vs timeout）。

#### 3) `todo_write`
- **元属性**：`exposure: "model-only"`, `executionMode: "sequential"`。
- **入参 Schema（TypeBox）**：
  - `todos: Type.Array(Type.Object({ content: Type.String(), status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]), priority: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")])) }))`
- **行为与安全边界**：纯会话态（不写磁盘），最多保留 100 项、单条 content 裁剪至 500 chars；校验最多 1 项 `in_progress`（若模型传多项不报错，返回提示由模型收敛）；返回紧凑文本摘要 + `details: { todos }`，供折叠器与 Dock `☑ Tasks X/Y`、Executor Phase Card 实时同步。

#### 4) `ask_user_question`
- **元属性**：`exposure: "model-only"`, `executionMode: "sequential"`。
- **入参 Schema（TypeBox）**：
  - `questions: Type.Array(Type.Object({ id: Type.String(), question: Type.String(), options: Type.Optional(Type.Array(Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) }))), multiSelect: Type.Optional(Type.Boolean()), allowCustom: Type.Optional(Type.Boolean()) }))`（1~8 题）
- **交互与降级逻辑**：
  - 当 `!ctx.hasUI`（`print`/`json` 无头模式）→ 不阻塞，返回 `isError: false` 的 JSON `{ cancelled: true, reason: "non-interactive", answers: [] }` 提示模型基于最佳假设继续或汇报待确认项；
  - 当 `ctx.mode === "tui"` → 调用 `ctx.ui.custom(..., { overlay: true, overlayOptions: { width: "80%", maxHeight: "80%", anchor: "center" }, blocked: { kind: "question", message: "Orchestrator is waiting for your answer" } })` 呈现多题单选/多选/自定义输入面板；
  - 当 `ctx.mode === "rpc"`（`hasUI === true` 但无终端自定义组件）→ 退化为逐题调用 `ctx.ui.select()` / `ctx.ui.input()`；
  - 用户按 Esc 取消 → 返回带 `details: { cancelled: true, answers: [] }` 的结果，Phase Card 的 `asks` 状态标为 `cancelled`（不计入 `consecutiveFailures`）；正常提交返回 JSON `{ answers: [{ id, selected, custom }] }` 与结构化 `details`，回填进 Phase Card 的 `asks` 区域。

### 5.4 Planner 工具严格白名单（Pi 适配版）

`src/core/policy.ts` 采用**纯函数正向白名单**（未列出即拒绝），与 `dsh-orchestrator/lib/policy.js` 保持一致并精确对齐 Pi 1.5.2 内置工具名：

- **允许（无额外参数限制）**：
  - Pi 内置只读文件工具：`read`、`grep`、`find`、`ls`
  - 常见只读扩展工具：`glob`、`read_image`、`web_search`、`web_fetch`、`skill`
  - `pi-topic-memory` 只读工具：`topic_search`、`topic_open`、`topic_history`
  - 编排内置工具：`git_inspect`、`todo_write`、`ask_user_question`、`orchestrator_handoff`
- **允许（带纯函数参数守卫）**：
  - `topic_observe`：`kind ∈ {"decision","finding","constraint","question"}` 且 `text.length <= 1000`
  - `topic_save`：`status` 缺省或 `∈ {"draft","stable","deprecated"}`、`conclusion.length <= 8000`、`triggers.length <= 12`
- **明确拒绝（分组给出简洁英文拒绝理由，不重复打印完整白名单浪费 token）**：
  - 执行命令/脚本类：`bash`、`powershell`、`codemode`、`run_code`
  - 修改文件类：`edit`、`write`、`apply_patch`
  - MCP 与工具扩展类：所有 `mcp__*`、`tool_search`、以及未在白名单的任何第三方写/代理工具

---

## 6. 前端 TUI 交互与视觉架构（全英文 Batch 1，双模式）

所有 TUI 渲染必须遵守 **ANSI 安全铁律**：所有纯文本先经 `@earendil-works/pi-tui` 的 `truncateToWidth(plain, budget)` / `visibleWidth(plain)` 完成列宽裁剪，再拼接 `theme.fg(...)` / `theme.bg(...)` / `theme.bold(...)` 样式；禁止硬编码 24-bit 颜色码，全部从 `ctx.ui.theme` 语义令牌派生（`accent`/`success`/`warning`/`error`/`muted`/`dim`/`text`/`toolPendingBg` 等）。

### 6.1 单行 Dock（`aboveEditor` Widget）

- **挂载契约**：`ctx.ui.setWidget("orchestrator:dock", (tui, theme) => dockComponent, { placement: "aboveEditor" })`。
- **`tui` Proxy 捕获**：在 Dock factory 中捕获稳定 `tui` Proxy 引用存入 `TuiController`，供全扩展（Phase Card 原位刷新、spinner 驱动、流式预览节流刷新）复用，无需额外 0 行假 widget。
- **非激活态 0 行**：当 `state.role === null` 时 `render(width)` 返回 `[]`（严格 0 行）。
- **自适应单行布局（全英文文案）**：
  - **全宽（`innerWidth >= 106`）**：
    `⇄ Orchestrator  Plan  ⠋ Running  ☑ Tasks 3/5  Tools 12  4 steps         glm-5.4 · ⚡ max`
  - **紧凑（`80 <= innerWidth < 106`）**：省略品牌名与 `steps`：
    `Plan  ⠋ Running  ☑ Tasks 3/5  Tools 12            glm-5.4 · ⚡ max`
  - **窄屏（`innerWidth < 80`）**：角色缩短为 `Plan` / `Exec`，省略 `Tools` 与 `steps`，超宽时整体 plain 裁剪：
    `Exec  ⠋ Running  ☑ 3/5            glm-5.4 · ⚡ max`
  - 状态标签枚举：运行中 `⠋ Running`（Braille 10 帧，100ms 间隔）、完成空闲 `✓ Done`、普通空闲 `● Idle`；任务徽章优先 `☑ Tasks X/Y`，无 todo 时按阶段显示 `◷ Planning` / `✓ Plan ready` / `↺ Reviewing` / `✓ Done` / `○ Idle`；有工具失败时 `Tools N` 使用 `error` 语义色高亮。
- **Spinner 定时器管理**：仅在 `state.role !== null && running && state.reason !== "done"` 时启动单个 `setInterval(100ms)` 推进帧号并 `tui.requestRender()`；空闲、`agent_settled`、退出编排、`session_shutdown` 时立即 `clearInterval`。
- **双模式表现**：`fullscreen` 模式下自动固定在底部输入区上方；`regular` 模式下紧贴编辑器上方。

### 6.2 原位实时 Phase Card 与紧凑 Completion Banner

均通过 `pi.registerEntryRenderer("orchestrator:role", renderer)` 与 `pi.registerEntryRenderer("orchestrator:phase-seal", () => undefined)` 实现。

#### 同步惰性物化与渲染约束（防首次渲染竞态与缓存陈旧）
当 `EntryRenderer("orchestrator:role")` 被同步调用时：
1. 若 `data.role === null`（`off` / `model-changed`）→ 返回 `undefined`（Pi 不加入 `chatContainer`，严格 0 行）。
2. 从 `cardsByEntryId.get(entry.id)` 查找卡片记录；若尚未落入索引（因为 `pi.appendEntry` 或 `_commitBoundaryDrafts` 同步触发了渲染器），立即调用 `runtime.ensureCardForEntry(entry)` 同步物化并写入 `cardsByEntryId`。
3. 返回持有 `entry.id` 与 `getCard: () => cardsByEntryId.get(entry.id)` 的轻量 `Component`：
   - **禁止输出前置空行**：因 `CustomEntryComponent.rebuild()` 会自动前置 `new Spacer(1)`（`custom-entry.js:43-56`），且 `EntryRenderOptions` 仅提供 `{ expanded, keyText, keyHint }`（不含 `outputPad`），Phase Card 与 Completion Banner 均不得自行输出前置空行；
   - **实时读取与 `cardRevision` 缓存绑定**：`CustomEntryComponent` 不会自动失效子组件缓存，因此 `render(width)` 必须每次读取最新快照；若按宽度做行缓存，缓存键**必须绑定 `(width, card.cardRevision)`**（或直接无缓存轻量渲染），防止 `tui.requestRender()` 命中旧缓存不刷新；
   - 主题切换或 `Ctrl+O` 触发 `CustomEntryComponent.rebuild()` 时，渲染器再次查询同一 `cardsByEntryId` Map，状态零丢失。

#### Phase Card 视觉结构（左竖条卡片，全英文）

- **Planner Phase Card**（`accent` 色左竖条 `┃`）：
  ```text
   ╭─ ● PLANNER Planning ────────────────────────── claude-opus-4-6 · high · 14:32:08
   ┃ › git_inspect diff --stat HEAD~1 [done]
   ┃ ? Clarifications (2 answered)
   ┃   Target package scope? → Private @aiwayds/pi-orchestrator
   ┃ ▸ Reply Inspecting current extension hooks and designing state transitions…
   ┃ 4 tools · 0 failures · 2 thinking                                  (封口后显示)
   ╰─────────────────────────────────────────────────────────────────────────────────
  ```
- **Executor Phase Card**（`success` 色左竖条 `┃`，含实时 Todo 清单）：
  ```text
   ╭─ EXECUTOR Executing ────────────────────────────── gpt-5.3-codex · R0 · 14:33:12
   ┃ Plan Checklist                                                               2/4
   ┃   ✓ 1. Create core fold and schema guards  [done]
   ┃   ◐ 2. Wire virtual model routing and hooks  [active]
   ┃   ○ 3. Implement TUI dock and phase cards  [pending]
   ┃ › bash npm run test:unit [running]
   ┃ 3 steps · 9 tools · 0 failures · 1 thinking                        (封口后显示)
   ╰─────────────────────────────────────────────────────────────────────────────────
  ```
- **直接回答（Direct Answer）行为**：遵循 ADR-0002 / ADR-0003，因为 Pi 原生助手回复正文**未静音**，Planner 直接回答封口后 Phase Card **不**重复展开完整 Markdown 正文（仅展示工具/提问/单行预览与封口统计），避免重复阅读。

#### 紧凑 Completion Banner（ADR-0003，全英文）

当 `reason === "done"` 时渲染紧凑 3 行收尾横幅，**紧跟在 Pi 原生渲染的 Planner 最终回复下方，不重复渲染正文**：

```text
 ╭─ ✓ ORCHESTRATION COMPLETE ─────────────────── claude-opus-4-6 · R1 · 14:35:04
 ┃ 2 rounds · 6 steps · 14 tools · 0 failures · 1m 52s    Alt+O: Inspect (/orchestrator view)
 ╰───────────────────────────────────────────────────────────────────────────────────────────
```
- 若 `aborted === true`，标题替换为 `✓ ORCHESTRATION COMPLETE (Reply Interrupted)`（`warning` 语义色），统计行照常展示。
- 窄屏时优先保留状态 + 核心数字，将 `Alt+O: Inspect` 折叠到第二行或省略。

### 6.3 工具 0 行折叠与 Hidden Thinking Label 生命周期

- **工具折叠器**：`pi.registerToolRenderer((toolName, next) => ...)`：
  - **已核实的 Pi 1.5.2 双重时序约束**：
    1. `/resume`、`/fork`（`interactive-mode.js:385-388, 1704-1708` `{ renderBeforeBind: true }`）与 `/reload`（`interactive-mode.js:5532-5543`, `agent-session.js:3129-3130`）均在 **`session_start` 之前**实例化全部历史 `ToolExecutionComponent`；此时 `mutedToolCallIds` 尚未折叠完成，若解析期直接放行 `next()`，组件会被永久固定为 `renderShell: "default"` 的原生 `contentBox`（`tool-execution.js:56-58`），此后即使 `session_start` 触发 `tui.requestRender()` 也无法折叠，导致历史工具调用炸屏展开。
    2. 实时流式输出中，`InteractiveMode` 在收到首帧含 `toolCall` 块的 `message_update` 时即 `new ToolExecutionComponent(...)` 挂载渲染（`interactive-mode.js:2950-2965`），远早于 `tool_call` / `tool_execution_start`。
  - **四段式无闪烁、抗 `renderBeforeBind` 折叠架构**：
    1. **`hydrated` 门禁**：`runtime` 维护 `hydrated: boolean`（初始 `false`，首次 `session_start` 全分支折叠完成后置 `true`）。`registerToolRenderer(toolName, next)` **仅在 `runtime.hydrated && state.role === null && !runtime.isToolNameMutedInSession(toolName)` 时直通 `next()`**；在 `!runtime.hydrated` 期间以及已激活或该 `toolName` 在当前会话存在静音记录时，**统一接管返回 `renderShell: "self"` 包装器**。
    2. **渲染期动态判定 `Component`**：包装器返回的组件在 **`render(width)` 内实时检查 `runtime.mutedToolCallIds.has(toolCallId)`**；当命中静音且当前工具结果不含 `type === "image"` 块时直接返回 `[]`，利用 `tool-execution.js:174-179`（`contentLines.length === 0 && imageComponents.length === 0 => return []`）在 `session_start` 折叠完成并触发 `tui.requestRender()` 后原地折叠至严格 0 行。
    3. **基于 `context.state` 的单一共享 `Box` 容器**：`tool-execution.js:15` 保证同一 `toolCallId` 的 `renderCall` 与 `renderResult` 共享同一个 `context.state`。非静音回退（包括 `!hydrated` 后证实为普通调用、混合会话中普通调用、或含图片块主动降级显示）在 `context.state` 上持有**单一** `Box` 容器与状态（最新 call/result 委托组件与 pending/success/error 背景语义色）：**`renderCall` 返回该单一动态容器，`renderResult` 仅更新 `context.state` 并返回空组件**，避免 `selfRenderContainer` 叠出两个独立 `Box` 外壳。
    4. **实时流式 `message_update` 首帧预登记**：在 `message_update` 钩子中（`agent-session.js:811-812` 保证扩展钩子先于 `InteractiveMode` 监听器执行），只要 `state.role !== null`，立即扫描 `event.message.content` 将所有 `type === "toolCall"` 的 `block.id` 写入 `mutedToolCallIds`，保证第一帧即严格 0 行折叠，彻底杜绝参数流式期间闪现工具框。
- **Hidden Thinking Label 生命周期**：
  - 编排激活（`activate` 或 `session_start` 恢复到激活态）→ `ctx.ui.setHiddenThinkingLabel("")`；
  - 退出编排（`off`、`model-changed`、`session_tree` 切到非激活分支、`session_shutdown`）→ `ctx.ui.setHiddenThinkingLabel(undefined)` 恢复默认。

### 6.4 三页签可滚动 Inspector Overlay

- **触发方式**：快捷键 `Alt+O`（`pi.registerShortcut("alt+o", ...)`）或命令 `/orchestrator view`。
- **容器契约**：`ctx.ui.custom(factory, { overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" } })`。
- **三页签信息架构（全英文）**：
  1. `1:Plan & Notes`：当前角色/模型/Review Round 顶栏、完整 Plan Markdown、截断提示（如有）、Review Notes Markdown、Todo 清单（`sessionTodos`）。
  2. `2:Phase Replies`：按时间顺序展示所有 Phase Card 的 Clarifications Q&A、完整 Markdown 回复列表（由折叠器从同分支 `assistant` 消息单真源重建）、阶段统计，以及 `done` 归档的最终 Summary Markdown。
  3. `3:Activity & Timeline`：本轮 Turn 统计（步数/工具总数/失败数/思考块/按工具频次降序）、全会话累计统计、**`Handoff & Phase Timeline`**（最近 20 条，含 `HH:MM:SS`、角色、原因；沿用 `CONTEXT.md` 术语）。
- **交互与滚动**：
  - 键盘：`Tab`/`Shift+Tab`/`←`/`→`/`1`/`2`/`3` 切页；`↑`/`↓`/`j`/`k` 单行滚；`PgUp`/`PgDn`/`[`/`]` 翻页；`g`/`G` 顶底；`Esc`/`q` 关闭。
  - **鼠标滚轮（`fullscreen` 模式生效）**：实现 `Component.handleMouse(event: TuiMouseEvent)`，当 `event.type === "wheel"` 时按 `event.wheelDelta`（默认 3 行/格）调用 `scrollBy(delta)` 并返回 `{ handled: true, render: true }`，防止滚轮穿透滚动底层对话。**平台模式边界**：`tui-alt-screen.js:16-18` 仅在 `fullscreen` 模式下开启终端鼠标追踪，`regular` 模式（`tui-main-screen.js:102-160`）不开启鼠标上报而将鼠标交给终端原生滚动/划词，故 `regular` 模式以键盘导航滚动为主。
  - 视口高度从 `tui.terminal.rows` 动态计算（`Math.max(8, Math.floor(rows * 0.85) - 6)`），同时兼容 `fullscreen` 与 `regular`，按宽度缓存 `Container.render(wrap)` 结果（LRU 4 槽）避免高频重排。

### 6.5 全局 + Workspace Override 配置 Overlay（`/orchestrator config`）

- **容器契约**：`ctx.ui.custom(factory, { overlay: true, overlayOptions: { width: "86%", maxHeight: "85%", anchor: "center" } })`。
- **字段清单（全英文）**：
  1. `Workspace Overrides`：`On` / `Off`（切换时 scope 重置为 `Global`）
  2. `Edit Scope`：`Global` / `<current normalized cwd>` / 已保存的其他 workspace 路径列表（仅当 `Workspace Overrides: On` 可编辑，弹出作用域选择列表）
  3. `Enabled`：`On` / `Off`
  4. `Planner Model`：`provider/model (effort)` → 弹出**搜索式模型 + Effort 选择器**
  5. `Executor Model`：`provider/model (effort)` → 弹出**搜索式模型 + Effort 选择器**
  6. `Executor Step Cap`：整数输入编辑（`5–500`, default `30`）
  7. `Tool Fail Threshold`：整数输入编辑（`1–20`, default `2`）
  8. `Max Review Rounds`：整数输入编辑（`1–10`, default `2`）
- **搜索式模型/Effort 选择器**：
  - 数据源：`ctx.modelRegistry.getAvailable()`，严格**过滤掉 `model.provider === "orchestrator"` 及所有虚拟模型**（`model.api === "pi-virtual"`）；
  - 使用 `@earendil-works/pi-tui` 的 `fuzzyFilter` 实现实时关键字搜索（匹配 `provider/id` 与 `name`）；
  - 选中模型后若该模型支持 reasoning，二级选择 `effort`（`default (inherit)` + 模型支持的档位），不支持 reasoning 则直接设 `effort: ""`。
- **保存与退出防护**：
  - `s` 保存：执行全量校验（双模型必填、非虚拟模型、Planner ≠ Executor、三项数值合法）→ 校验失败在底部状态行标红显示首条错误；校验通过执行原子写并立即热更新虚拟模型元信息与 Dock；
  - `r` 放弃当前草稿更改；
  - `Esc`：若存在未保存草稿（`dirty === true`），首次按 `Esc` 不关闭，状态行提示 `"Unsaved changes. Press Esc again to discard, or 's' to save."`；二次按 `Esc` 才丢弃关闭。

### 6.6 命令面板与兄弟扩展防冲突契约

- **斜杠命令**：`pi.registerCommand("orchestrator", { description: "Orchestrator loop: on | off | status | view | config", getArgumentCompletions, handler })`：
  - `on`：执行完整激活前校验（配置完整、Planner ≠ Executor、双模型有凭证、且 **`pi.getActiveTools().includes("orchestrator_handoff")`**）；校验通过后，空闲立即写 `activate` + `applyCommittedEntry` 并在 `try { internalModelSwitch = true; await pi.setModel(virtualModel); } finally { internalModelSwitch = false; }` 中切入虚拟模型（检查 `setModel` 返回值）；运行中挂 `pendingActivate`。
  - `off`：空闲立即写 `off` + `applyCommittedEntry`，并在 `try ... finally` 保护 `internalModelSwitch` 下按回退链执行 `await pi.setModel(...)`（依次尝试 `previousModel` → Planner 物理模型 → `ctx.modelRegistry.getAvailable()` 首个非虚拟模型；均返回 `false` 时 `ctx.ui.notify(..., "warning")` 提示用户手动 `/model`），恢复 `setHiddenThinkingLabel(undefined)` 并隐藏 Dock；运行中挂 `pendingOff`（由下个 `turn_end` 按方案 A 消费、`agent_settled` 兜底）。
  - `status`（及无参数默认）：通过 `ctx.ui.notify` / 轻量消息展示当前状态、生效模型、Review Round、步数、以及 `showCacheMissNotices` 友好提示（若宿主开启了该设置则提示可在 `/settings` 关闭）。
  - `view`：打开三页签 Inspector Overlay（若无任何编排记录也允许打开并显示空态提示）。
  - `config`：打开配置 Overlay。
- **兄弟扩展防冲突契约**：
  - **`pi-powerline-footer`**：绝不调用 `setFooter`、`setEditorComponent`、`setWidget(..., { placement: "belowEditor" })`；绝不依赖 `setStatus()` 展示核心状态。
  - **`pi-think-panel`**：共用 `aboveEditor`，key 严格隔离（`"orchestrator:dock"` vs `"think-panel:viewport"`）；不修改用户 `hideThinkingBlock` 设置；退出编排与 `session_shutdown` 必须恢复 `setHiddenThinkingLabel(undefined)`。
  - **`pi-sidebar-panel`**：Dock 绝不使用 Overlay（不遮挡右侧栏、不阻塞 `switchTuiMode`）；模态 Overlay 关闭即自动归还焦点；Batch 1 不做 `todo` 联动。
  - **`pi-topic-memory`**：其 5 个 `topic_*` 工具纳入 Planner 白名单，`topic_save`/`topic_observe` 带载荷守卫，确保规划与复核阶段可正常读写长期记忆。

---

## 7. 关键取舍对比与 ADR 追踪

| 决策点 | 选定方案 | 被否备选方案 | 否定理由 | 追溯 |
|---|---|---|---|---|
| 平台集成边界 | 纯公开 Extension API | Fork Pi / 运行期原型补丁 | 升级负担重、内部形态易碎 | ADR-0001 |
| 执行隔离与静音 | 单会话虚拟模型 + 工具 0 行折叠 + 提示词静默 | A) `registerMarkdownTransformer` 全局置空<br>B) `createAgentSession()` Executor 子会话 | A) 实时消息无 `messageId` 导致 resize 串态 + 1 行 Spacer 残留；<br>B) jiti 缓存污染兄弟扩展、丢动态 Provider 与 MCP、steering 割裂 | ADR-0002 |
| 最终答复呈现 | 保留原生助手回复 + 紧凑 Completion Banner | 在 Completion Card 内重绘全量 Markdown 总结 | 屏幕正文重复展示两遍、破坏原生 `/copy` 与选中体验 | ADR-0003 |
| 内置工具激活期暴露 | `exposure: "model-only"` + `context_with_system` 声明过滤（含中段空壳 system 裁剪与 `sourceInfo.path` 归属核验）+ `tool_call` `stepRole` 硬门禁 | A) 反复调用 `pi.setActiveTools()`<br>B) 仅靠 `ToolDefinition.prepareLoadout` | A) 写脏日志、击穿 cache、破坏 `/resume`；<br>B) `agent_before_settle` 续接走 `agent.continue()` 时不触发 `prepareNextTurn`，导致 `prepareLoadout` 漏更新 | ADR-0004 & 本文第 5.1 节 |
| `git_inspect` 环境加固 | 走 `pi.exec("/usr/bin/env", ["-u", ...])` | 直接 `node:child_process.spawn` 绕过 `pi.exec` | 绕过 `pi.exec` 失去宿主统一的 `maxBuffer`/`signal`/UTF-8 `StringDecoder` 管理；`/usr/bin/env` 方案同时满足加固与统一执行契约 | 本文第 5.3 节 |
| 配置文件落盘与校验 | 单文件 `~/.pi/agent/pi-orchestrator.json` + 手写纯 TS 守卫 | A) 引入 `zod` 依赖<br>B) Batch 1 同时读写 `<cwd>/.pi/orchestrator.json` | A) 避免引入 runtime 依赖膨胀与冲突；<br>B) 避免向业务仓写脏文件及处理 untrusted project 复杂度 | 本文第 3.3 节 |

---

## 8. 测试与验证架构

采用三层测试金字塔，确保离线逻辑可秒级回归、Pi 契约无回归、真实终端交互可验收：

### Layer 1：纯单元测试（`test/unit/*.test.ts`，`node --test`，0ms 外部依赖）
- `fold.test.ts`：覆盖全部 9 种 `OrchestratorReason`、`handoff`/`user`/`activate`/`off`/`model-changed` 强制清零 `executorSteps` 与 `consecutiveFailures`、Phase Card 开/更/封口（落盘 `closedCard` 省略 `replies` 时保留同分支 `assistant` 重建的 `replies`）、直接回答 `phase-seal`、Abort 补发、非法 JSON 载荷跳过、`/tree` 分支截断、`compaction` 跨越、`mutedToolCallIds` 精确收集、`isExecutorFailure`（取消/中断 `"Command aborted"` 豁免、`isError: true`、`structuredContent.exit_code` 及 `Command exited with code N` 末值匹配）。
- `policy.test.ts`：验证 Planner 白名单正向放行（含 Pi `find`/`ls` 与 `pi-topic-memory` 5 工具）、`topic_observe`/`topic_save` 载荷越界拒绝、`bash`/`edit`/`write`/`mcp__*` 拒绝。
- `git-policy.test.ts`：验证允许子命令、`branch` 严格白名单（拒绝 `git branch evil-name` 位置参数建分支）、`cat-file` 首参白名单（拒绝 `--filters`/`--textconv`）、`DIFF_SUBCOMMANDS`（`diff`/`show`/`log`/`whatchanged`）、`-c`/`-O`/`--output`/`--ext-diff`/`--no-index` 拦截，以及路径校验（拒绝绝对路径、`~`、`..` 段，放行相对路径 `/` 如 `src/core/fold.ts` 与 `origin/main`）。
- `config-model.test.ts`：验证全局 + `workspaces[normalizedCwd]` 字段级合并、尾部斜杠容忍、空 override 清理、Planner === Executor 拒检、虚拟自递归拒检、边界值校验。
- `tui-layout.test.ts`：验证 Dock 在 140/100/70/40 列宽下的纯文本裁剪与无超宽、Phase Card / Completion Banner 无前置空行与 `cardRevision` 缓存失效、极窄宽度的列宽上限、Inspector 三页签快照构建（含 `Handoff & Phase Timeline`）。

### Layer 2：伪造 Pi 上下文集成测试（`test/integration/*.test.ts`）
构建轻量内存 `MockPiHarness`（模拟 `ExtensionAPI`、`SessionManager`、`ModelRegistry`、钩子调度顺序、`renderBeforeBind` 预挂载与 `structuredClone`）：
- **工具暴露全链路与空壳裁剪验证**：验证非激活期 `context_with_system` 输出中自注册工具从 `toolsAdded` 彻底消失且 `index > 0` 的空壳中段 `system` 消息被裁剪（`messages[0]` 始终保留）；Planner 阶段 4 个全显；Executor 阶段仅 `orchestrator_handoff` 消失；`agent_before_settle` 切回 Planner Review 后首步 `orchestrator_handoff` 立即重新出现；验证 `sourceInfo.path` 归属核验（被后加载扩展覆盖的同名工具不被误隐藏）；全程 `setActiveTools` 调用次数 === `0`。
- **并发越权与当轮 Guardrail 隔离验证**：模拟同一 assistant turn 发出 `[orchestrator_handoff(plan), write(...)]`（含 Review Round 1+ 场景），验证 `handoff` 成功后清零 `executorSteps`/`consecutiveFailures`，同批次 `write` 仍因 `stepRole === "planner"` 被 `tool_call` 拦截且 `tool_execution_end`/`turn_end` 严守 `stepRole === "executor"` 不计入 Executor 失败也不误触发 Guardrail 弹回 Planner；下一 `turn_start` 后 Executor 调用 `write` 放行；验证带 `parentToolCallId` 的嵌套调用同样被拦截。
- **时序与非 TUI 对账验证**：
  - 复现 `renderBeforeBind`（`/resume`/`/fork`/`/reload` 在 `session_start` 前调用 `registerToolRenderer`），验证 `!hydrated` 接管 + `session_start` 置 `hydrated = true` 后动态组件原地折叠为 `[]`、非静音调用共享单一 `Box`；
  - 验证 `message_update` 含 `toolCall` 首帧即预登记 `mutedToolCallIds`；
  - 验证非 TUI 模式下 `applyCommittedEntry` + `pendingBoundarySync` 尾段对账（含 `runner` 丢弃草稿异常场景），不依赖 `entry_appended`；
  - 验证流式期 `/orchestrator off` 走 `pendingOff` 方案 A（`turn_end` 消费 + `agent_settled` 兜底）及 `pi.setModel()` 返回 `false` 时的回退链与 `internalModelSwitch` `try/finally` 复位；
  - 验证 `agent_settled(aborted: true)` 覆盖 `review`/`progress`/`tool-failures` 三种复核态；验证流式期 steer/follow-up 保持原地角色；验证 `before_agent_start` 配置无效只 `notify` 不返脏 `message`。
- **冲突退让、CLI 过滤与配置存储验证**：模拟已存在外部 `todo_write` 时仅注册 `ask_user_question` 且不隐藏外部 `todo_write`；模拟 `getActiveTools()` 缺失 `orchestrator_handoff` 时拒绝激活；模拟 `registerVirtualModel` 仅在 `{ contextWindow, maxTokens }` 变化时重注册；验证工厂多实例隔离（零模块级可变态）；验证原子写、损坏 JSON 备份降级与并发 `mtime` 冲突检测。

### Layer 3：真实 `pi` CLI 冒烟与人工验收剧本（`test/smoke/`）
1. **无头 CLI 冒烟**（`pi -e ./ --mode json` 或加载校验）：验证扩展零 error/warning 加载、`orchestrator/orchestrator` 进入模型目录、`pi` 无 peerDependencies 警告。
2. **交互式双模式验收剧本（`fullscreen` + `regular`）**：
   - 场景 1：打开 `/orchestrator config` 配置不同 Planner / Executor → 保存 → `/orchestrator on` → 提问纯问答任务 → 验证直接回答、Planner Phase Card 封口、**无** Completion Banner、**无**重复正文。
   - 场景 2：下达修改+测试任务 → 验证 Planner 调 `git_inspect` / `ask_user_question` → Handoff → Executor 多步工具调用首帧零闪烁严格 0 行折叠进 Executor Phase Card + Todo 实时推进 → Review 通过 → 保留原生最终回复 + 下方紧凑 Completion Banner。
   - 场景 3：验证 Review 打回第 2 轮、故意触发 2 次连续失败回退 Planner、Review/Progress/Tool-Failures 复核期间按 Esc 补发 Completion Banner。
   - 场景 4：按 `Alt+O` 与执行 `/orchestrator view` 验证三页签切换与键盘导航滚动，在 **`fullscreen` 模式**验证鼠标滚轮滚动（`regular` 模式不开启鼠标上报，以键盘滚动为主）；验证 `/resume`、`/fork`、`/reload`、`/tree`、`/compact` 后卡片与 0 行折叠准确还原。
   - 场景 5：同时加载 `pi-powerline-footer`、`pi-think-panel`、`pi-sidebar-panel`、`pi-topic-memory`，在 `fullscreen` 和 `regular` 模式反复 resize 终端，验证无槽位覆盖、无历史串态、退出编排后恢复普通工具外观与默认 thinking label。

---

## 9. 风险、开放问题与架构自评审

### 9.1 关键风险与缓解

| 风险 | 严重度 | 缓解策略 |
|---|---|---|
| **R1**：混合会话与 `renderBeforeBind`（`/resume`/`/fork`/`/reload`）下，`ToolRendererResolver` 不带 `toolCallId` 且早于 `session_start` 调用，未静音工具在 `renderShell: "self"` 内需手工还原样式 | 中 | 引入 `hydrated` 门禁（`!hydrated` 期间统一返回动态 `renderShell: "self"` 包装器，`hydrated` 后仅对激活态或含静音记录的 `toolName` 介入）；非静音 `toolCallId` 通过 `context.state` 共享单一 `Box(1, 1, bgFn)` 委托 `next()`，避免双 `Box` 嵌套，并在 Layer 2 与真机验收中重点比对视觉一致性。 |
| **R2**：单会话物理模型切换在 `showCacheMissNotices: true` 时产生不可拦截的系统提示 | 低 | 属 Pi 平台已知行为（ADR-0002）；在 `/orchestrator status` 与 README 明确告知用户可在 `/settings` 关闭。 |
| **R3**：macOS 终端未启用 Option-as-Meta 时 `Alt+O` 输出 `ø` | 低 | 始终保留 `/orchestrator view` 作为一等入口，在 Completion Banner 中同时提示 `Alt+O: Inspect (/orchestrator view)`。 |
| **R4**：用户配置了非 POSIX 环境（如 Windows）缺少 `/usr/bin/env` | 低 | Batch 1 目标为 macOS/Linux；若检测到 `/usr/bin/env` 不可访问，降级直接 `pi.exec(gitBin, ["-c", ...])`（依靠 git 自身的 `--no-ext-diff --no-textconv -c core.fsmonitor= -c diff.external= -c core.sshCommand=false -c protocol.ext.allow=never ...` 兜底）并记 warning。 |
| **R5**：用户在 CLI 显式指定 `--tools` / `--exclude-tools` / `--no-tools` 时，Pi 的 `_isAllowedTool`（`agent-session.js:2979`）不仅会过滤 `session_start` 动态注册的 `todo_write`/`ask_user_question`/`git_inspect`，也会过滤加载期注册的 `orchestrator_handoff` | 中 | 激活前硬检查 `pi.getActiveTools().includes("orchestrator_handoff")`，缺失时直接拒绝激活并给出明确 CLI 工具过滤提示；对于可选辅助工具（`todo_write`/`ask_user_question`/`git_inspect`），`runtime` 记录实际存活于 `pi.getAllTools()` 且归属本扩展的集合，缺失时自动降级不影响主循环。 |
| **R6**：第三方扩展在 `before_agent_start` 返回 `{ systemPrompt }` 强制覆写全局提示词时，Pi 的 `_installAgentForcedPromptProjection` 运行在 `context_with_system` 之后，会覆盖编排角色提示词 | 低 | 属 Pi 1.5.2 平台执行顺序边界（已登记于 ADR-0004）；过滤后的 `toolsAdded` 仍受保护，本扩展不在 `before_agent_start` 返回 `systemPrompt` 对抗（避免破坏轮内角色切换），在 README 兼容性章节说明。 |

### 9.2 待澄清/确认点（均附推荐答案，设计已按推荐展开）

1. **Planner 与 Executor 相同物理模型不同 `effort` 是否视为合法不同配置？**
   - **推荐（本设计已采纳）**：**允许**（比较三元组 `provider + model + effort`，与 `dsh-orchestrator` 的 `sameSelection` 保持完全一致）。例如同一高端模型用 `high` 做规划复核、`low` 做执行是高性价比常见用法。
   - *依赖标注*：仅影响 `src/core/config-model.ts` 中 `sameRouteConfig` 一行判断，若用户要求物理模型 ID 必须不同可零成本收紧。
2. **编排激活但尚未配置模型时，从 `/model` 切入 `orchestrator/orchestrator` 的交互**：
   - **推荐（本设计已采纳）**：允许选中，发 `warning` 通知引导运行 `/orchestrator config`，停留在非激活态，待配置完整后再自动或经 `/orchestrator on` 激活（不强行弹走用户当前焦点）。
3. **ADR-0004 已补录**：
   - 已将本文第 5.1 节关于“以 `exposure: "model-only"` + `context_with_system` 工具声明投影 + `tool_call` `stepRole` 硬门禁替代 `setActiveTools()` 与单用 `prepareLoadout`”的源码级决策及 `before_agent_start` `systemPrompt` 已知平台边界正式落盘为 `./docs/adr/0004-context-level-tool-visibility-and-tool-call-gate.md`（Status: `accepted`）。

### 9.3 架构自评审（薄弱点、隐藏耦合、单点故障）

1. **薄弱点 1（`registerToolRenderer` 混合回放与 `!hydrated` 视觉保真度）**：由于 Pi 1.5.2 `ToolRendererResolver` 无法按 `toolCallId` 决定是否接管 `renderShell`，且 `/resume`/`/fork`/`/reload` 早于 `session_start` 实例化历史组件，未静音的普通工具调用在 `renderShell: "self"` 下必须通过 `context.state` 共享单一 `Box` 复刻 Pi 的工具外壳。这是 Batch 1 TUI 层最需要真机像素级对比的薄弱点。
2. **薄弱点 2（`executorSteps` 实时计数 vs 历史折叠一致性）**：实时运行期在 `turn_start` 累加 `executorSteps`，而历史重建时 transcript 中没有显式的 `turn_start` entry，只能按 `assistant` message 条数重建。若某次 Executor LLM 请求因网络错误 `stopReason === "error"` 失败重试，需确保历史折叠仅统计 `stopReason !== "error" && stopReason !== "aborted"` 的有效步，且实时计数在 `turn_end` 遇到 `outcome !== "completed"` 时不把失败重试计入 `executorStepCap`，保证两者 100% 对齐。
3. **隐藏耦合（`EntryRenderer` 同步重入与非公开 `entry_appended`）**：`pi.appendEntry()` 与 `_commitBoundaryDrafts()` 仅向内部订阅者（`InteractiveMode`）同步发射通知触发 `EntryRenderer`，不向扩展暴露 `entry_appended` 事件且非 TUI 模式不调用 `EntryRenderer`。本设计强制采用 `ensureCardForEntry` 同步惰性物化 + `applyCommittedEntry` 幂等提交 + `pendingBoundarySync` 尾段对账协议，实施时必须在 Layer 2 集成测试（TUI 与非 TUI 双路径）中锁定此不变量。
4. **单点故障（`tui` Proxy 捕获依赖 Dock 挂载）**：原位刷新依赖 Dock widget factory 交付的 `tui` Proxy。若因某种异常（如非 TUI 模式或 widget 未挂载）`tui` 为 `undefined`，`tuiController.requestRender()` 必须做安全空操作（no-op），绝不能抛出 `TypeError` 阻塞编排状态机。

---

## 10. Batch 1 实施拆解（18 工作包真并行拓扑）

按真实依赖拓扑划分为 7 个波次（Wave 0 / 1a / 1b / 2a / 2b / 3 / 4），消除所有伪并行与跨波次隐式依赖；同一波次内工作包严格零相互依赖、可真并行派发，每个工作包控制在 ≤30 分钟内完成并具备独立验收标准。

### Wave 0：工程脚手架与双通验证（串行前置）

| WP | 名称 | 依赖 | 输出文件 | 完成标准 |
|---|---|---|---|---|
| **WP-01** | 工程清单、TS 契约与双通验证 | 无 | `package.json`, `tsconfig.json`, 空入口 `index.ts`, `test/unit/smoke.test.ts` | `engines.node` 为 `">=22.19.0"`；`peerDependencies` 严格 `"*"` 且无宿主包落入 `dependencies`；`tsconfig.json` 启用 `NodeNext` + `allowImportingTsExtensions` + `erasableSyntaxOnly` + `strict`；`npm run typecheck` 与 `npm run test:unit`（跑通 `smoke.test.ts`）双通 |

### Wave 1a：零依赖领域地基（2 路真并行）

| WP | 名称 | 依赖 | 输出文件 | 完成标准 |
|---|---|---|---|---|
| **WP-02** | 领域类型与运行时校验守卫 | WP-01 | `src/core/types.ts`, `src/core/schema.ts`, `test/unit/schema.test.ts` | 完整定义 3 种持久化条目（含 `cardRevision`、`phaseTransitions`、`closedCard` 省略大块 `replies`）、状态快照与合法性守卫；非法载荷单测全过 |
| **WP-06** | `git_inspect` 只读策略纯逻辑 | WP-01 | `src/core/git-policy.ts`, `test/unit/git-policy.test.ts` | 完整实现子命令白名单、`branch` 无位置参数/显式 `--list` 校验、`cat-file` 首参白名单、`DIFF_SUBCOMMANDS`（`diff`/`show`/`log`/`whatchanged`）、forbidden flags 与路径逃逸校验（拒绝绝对/`~`/`..`，放行相对 `/` 与 `origin/main`）；单测全过 |

### Wave 1b：核心纯逻辑 + TUI 基础工具（4 路真并行）

| WP | 名称 | 依赖 | 输出文件 | 完成标准 |
|---|---|---|---|---|
| **WP-03** | 全分支纯函数折叠器 | WP-02 | `src/core/fold.ts`, `test/unit/fold.test.ts` | 覆盖全部 9 种 reason、`handoff`/`user`/`activate`/`off`/`model-changed` 清零 `executorSteps`/`consecutiveFailures`、`phase-seal`、Abort、`closedCard` 合并保留同分支 `assistant` 重建的 `replies`、`mutedToolCallIds`、`isExecutorFailure`（取消豁免 + `isError` + `structuredContent.exit_code` + `Command exited with code N`）；单测全过 |
| **WP-04** | Planner 白名单与角色提示词 | WP-02 | `src/core/policy.ts`, `src/core/prompts.ts`, `test/unit/policy.test.ts` | 覆盖 Pi 工具名 + `pi-topic-memory` 5 工具载荷校验 + Executor 静默指令 + 全英文 `NOTICES`；单测全过 |
| **WP-05** | 配置模型、校验与原子文件存储 | WP-02 | `src/core/config-model.ts`, `src/infra/config-store.ts`, `test/unit/config-model.test.ts` | 覆盖 `workspaces[normalizedCwd]` 合并、Planner≠Executor 校验、原子写入、损坏不覆盖降级与 revision 冲突检测 |
| **WP-11a** | TUI 文本裁剪与语义主题基础工具 | WP-01 | `src/tui/text.ts`, `src/tui/theme.ts` | 零 runtime 依赖，提前就绪解除对 `ask-overlay.ts`（Wave 2b）与 Wave 3 的阻塞；实现先 `truncateToWidth` 再 ANSI 着色、Markdown 降平、时钟格式化与 Pi Theme 语义色适配 |

### Wave 2a：会话运行态中枢与工具可见性投影（串行前置）

| WP | 名称 | 依赖 | 输出文件 | 完成标准 |
|---|---|---|---|---|
| **WP-07** | 会话运行态与工具暴露投影 | WP-03, WP-04, WP-05 | `src/runtime/session-runtime.ts`, `src/runtime/tool-visibility.ts` | 全闭包零模块级可变态；实现 `hydrated` 标志、`ensureCardForEntry` 惰性物化、`applyCommittedEntry` + `pendingBoundarySync` 对账协议、`cardRevision` 递增；实现 `context_with_system` 投影（`sourceInfo.path` 归属核验、`messages[0]` 保留与 `orchestrator_role` 注入、`index > 0` 空壳中段 `system` 裁剪） |

### Wave 2b：虚拟模型、生命周期钩子与内置工具（4 路真并行）

| WP | 名称 | 依赖 | 输出文件 | 完成标准 |
|---|---|---|---|---|
| **WP-08a** | 虚拟模型路由与斜杠命令 | WP-07 | `src/runtime/virtual-model.ts`, `src/runtime/commands.ts` | 加载期同步注册虚拟模型且仅 `{ contextWindow, maxTokens }` 变化时重注册；7 档 thinkingLevels、`direct`→Planner、`state: undefined`；`/orchestrator` 5 子命令与补全；激活前检查 `getActiveTools().includes("orchestrator_handoff")`；`pi.setModel()` 返回值回退链与 `try/finally` 保护 `internalModelSwitch` |
| **WP-08b** | 生命周期钩子与编排状态机接线 | WP-07 | `src/runtime/hooks.ts` | 覆盖全部 14 个公开钩子（零 `entry_appended` 订阅）：`message_update` 首帧预登记 `mutedToolCallIds`、`tool_call`/`tool_execution_end`/`turn_end` 严守 `stepRole`、`pendingOff` 方案 A + `agent_settled` 兜底、`agent_settled(aborted)` 覆盖 `review`/`progress`/`tool-failures`、流式 steer 原地纠偏、`before_agent_start` 配置无效仅 `notify` 不返脏 `message` |
| **WP-09** | `orchestrator_handoff` 与 `git_inspect` 工具 | WP-06, WP-07 | `src/tools/handoff.ts`, `src/tools/git-inspect.ts` | 均声明 `exposure: "model-only"`；`handoff` 为 `sequential` 并通过 `applyCommittedEntry` 同步且清零步数/失败计数；`git_inspect` 经 `pi.exec("/usr/bin/env", ...)` 全量 16 项 `-u` + `-c` 加固、`maxBuffer: 512 * 1024`、`truncated` 优先返回 `isError: false`、固定路径缺失降级 `"git"` |
| **WP-10** | `todo_write`、`ask_user_question`、交互面板与注册器 | WP-07, WP-11a | `src/tools/todo-write.ts`, `src/tools/ask-user-question.ts`, `src/tools/registry.ts`, `src/tui/ask-overlay.ts` | 闭包内 `toolsProbed` 单次幂等冲突探测退让；`ask_user_question` 支持 TUI Overlay（复用 `WP-11a` `text.ts`/`theme.ts`）/ RPC 退化 / 无头降级 |

### Wave 3：TUI 交互与表现层（4 路真并行）

| WP | 名称 | 依赖 | 输出文件 | 完成标准 |
|---|---|---|---|---|
| **WP-11b** | 单行 Dock 与 TUI 布局单测 | WP-07, WP-11a | `src/tui/dock.ts`, `test/unit/tui-layout.test.ts` | `<106`/`<80` 自适应降级、非激活 0 行、`tui` Proxy 捕获、spinner 定时器清理；布局单测全过 |
| **WP-12** | Phase Card、Completion Banner 与工具 0 行折叠 | WP-07, WP-11a | `src/tui/cards.ts`, `src/tui/tool-folding.ts` | `EntryRenderer` 无前置空行 + `cardRevision` 缓存绑定 + 抗 `rebuild()` + 非可视返回 `undefined`；Completion Banner 遵循 ADR-0003；`ToolRenderer` 实现 `hydrated` 门禁 + 渲染期动态 `Component` + `context.state` 共享单一 `Box` + 图片结果降级 |
| **WP-13** | 三页签可滚动 Inspector Overlay | WP-07, WP-11a | `src/tui/inspector.ts` | 支持 3 页签全英文展示（Tab 3 标题 `Handoff & Phase Timeline`）、全套键盘导航与 `fullscreen` 生效的 `handleMouse` 滚轮、`tui.terminal.rows` 自适应与宽度缓存 |
| **WP-14** | 全局 + Workspace 配置 Overlay | WP-05, WP-07, WP-11a | `src/tui/config-overlay.ts` | 支持 Global/cwd 作用域切换、排除虚拟模型的 `fuzzyFilter` 搜索式模型/effort 选择器、数值校验、未保存 `Esc` 二次确认、revision 冲突提示与热生效 |

### Wave 4：总装配、全量集成测试与真机验收（串行收尾）

| WP | 名称 | 依赖 | 输出文件 | 完成标准 |
|---|---|---|---|---|
| **WP-15a** | 入口总装配与 `MockPiHarness` | WP-08a..WP-14 | `index.ts`, `test/integration/harness.ts` | `index.ts` 全闭包零模块级可变态完成全部注册接线；`MockPiHarness` 仿真 `ExtensionAPI`/`SessionManager`/`ModelRegistry`/`renderBeforeBind` 与边界提交协议；`npm run typecheck` 通过 |
| **WP-15b** | 全量 Layer 2 集成测试套件 | WP-15a | `test/integration/*.test.ts` | 覆盖 `renderBeforeBind` 折叠、`message_update` 预登记、非 TUI 边界对账、并发越权与当轮 Guardrail 隔离、`pendingOff` 方案 A、续接首步工具暴露、中段空壳裁剪与 `sourceInfo.path` 归属核验；Layer 1 + Layer 2 全绿且 `setActiveTools` 调用 === 0 |
| **WP-16** | 真实 `pi` CLI 冒烟、双模式验收与文档 | WP-15b | `test/smoke/smoke.mjs`, `README.md` | 真实 `pi -e` 零警告加载；完成第 8 节 5 个双模式验收场景（含 `fullscreen` 滚轮与兄弟扩展防冲突实测）与 `README.md` 编写 |

---

## 11. Dual-host run model

The orchestrator runs unchanged on regular pi (`>= 1.8.0`) and on pi-durable-tui `0.16.0`. The two hosts differ in when `before_agent_start` fires, whether a `turn_end` return value is honored and persisted, and whether continuations are capped. One code path serves both hosts: run identity is tracked explicitly, state-bearing writes are routed through boundaries both hosts persist, and the only host-dependent decisions live in the continuation-budget module (ADR-0006, ADR-0007).

### 11.1 Run chain tracking

A **run chain** spans one user task: every run segment from the first start of its work to the host's settle. Settle continuations (executor→review), retry/overflow continuations, restart resumes, and queued-input segments all start a new segment *without* a `before_agent_start` event, on both hosts. The `SessionRuntime` therefore tracks the chain with instance-level fields:

- `chainActive` — a chain is in progress; set at `before_agent_start` / `agent_start`, cleared at `agent_settled` and session events.
- `runStarted` / `segmentAnnounced` — whether the current segment has had its full start handling / has announced a start; the pair tolerates a failed `_prepareRun` (a trailing `agent_end` without `agent_settled`) and per-segment `agent_end` semantics.
- `chainContinues` / `queuedInputsInChain` — continuations spent in this chain and busy-time inputs that may each cost the host one continuation.
- `finalReview` — the current review is the final one; handoff closed.
- `undeliveredRunInputs` — bounded list of busy-time inputs that have not reached any request context; exists only to power the end-of-chain notification.

All fields reset at `agent_settled` and session events via `resetRunTracking()`. Nothing is persisted; the host's own continuation counter is likewise an in-process value that resets with it.

### 11.2 Run-start compensation: reconcile only, never write

An idempotent, synchronous `ensureRunStarted` compensation runs at `agent_start` (unconditional, marks the chain), at `turn_start` (before role lock), and at `context_with_system` (chain-only). It reconciles in-memory state — notably `isRunning`, so the Dock shows running across review segments — and nothing else: it never writes entries and never performs a user-turn transition. Busy-time inputs therefore keep the current role on both hosts, which matches the stable 0.2.1 behavior (there, a busy-time input is digested inside the current run and 0.2.1 never wrote a `user` entry for it). Compensation is idempotent per segment, so segments that do emit `before_agent_start` are unaffected and stable output stays byte-identical (ADR-0006).

### 11.3 Guardrail dual path

The step cap and consecutive-failure check share one pure predicate, evaluated at two boundaries:

- On non-durable hosts, `turn_end` keeps the 0.2.1 behavior: the guardrail returns `{ entries, continue: true }`, so an over-limit Executor returns to the Planner within the same step.
- On pi-durable-tui, the `turn_end` return value is dropped and its staged entries never persist, so `turn_end` carries no state there (it returns `undefined` and writes nothing; the streaming `/orchestrator off` entry is direct-written via `appendEntry` instead). The same predicate is evaluated in `agent_before_settle`, whose entries persist through the settle boundary on both hosts. This is also stable's fallback path and cannot double-fire, because a `turn_end` guardrail already switched the role to Planner.

The trade-off: on durable the guardrail takes effect when the executor run ends, not mid-step. This is documented in the README's known-differences list.

### 11.4 Continuation budget and the final review

pi-durable-tui aborts a chain with `continuation limit reached (5)` once five consecutive continuations are consumed. The orchestrator closes out on its own instead: a pure decision module computes the remaining review budget per chain — unlimited on regular pi, and `max(1, 5 − queued-input reservations)` on durable. Each busy-time queued input conservatively reserves one continuation; the reservation is refunded when the input is confirmed to have entered a request context, and at each settle boundary the `agent_before_settle` handler zeroes the remaining reservation before the final-review and budget decisions read it — unless `ctx.hasPendingMessages()` says the host still holds queued input, in which case the handler early-exits and the reservation stands. An input sent while a run is in progress is silently dropped by the host (§11.6), so it never costs the host a continuation; zeroing at the settle boundary keeps such a dropped input from occupying the budget.

Before every `continue:true` the settle handler checks whether the upcoming review is the last the budget allows. If so it becomes the **final review**: the hidden boundary notice tells the Planner to verify and report instead of handing off, the UI warns once, the role prompt carries a final-review instruction, and `orchestrator_handoff` calls by the Planner are refused by a hard `tool_call` gate on both hosts. The done entry at that boundary is direct-written via `appendEntry`, so a host that rejects the boundary cannot drop it; a message arriving during the final review is reported once with a request to resend. On regular pi the budget is infinite, the final-review branch is unreachable, and behavior is identical to 0.2.1.

### 11.5 Host identification: scope of use

`isDurableHost()` reads `PI_DURABLE_SESSION_ID` fresh on every call, never cached. The variable is written *after* `session_start`, so it must only be consulted from events after that point — not at extension load time, not inside `session_start`, and never as a session identifier. Two kinds of decisions depend on it, at four call sites: the `turn_end` short-circuit, consulted twice in the `turn_end` handler, and the continuation budget, consulted twice in the `agent_before_settle` handler; every other use is observational — the `Host:` status line, a diagnostic log prefix, and the observed `toolRendererEngaged` value behind the `Tool folding:` status line. It never gates renderer or tool registration (ADR-0007).

### 11.6 Undelivered run input notification

Measured on pi-durable-tui 0.16.0: a user message sent while a run is in progress is acknowledged by the host but silently dropped — it never enters a request, never starts a run, and never reaches the session store (verified with and without extensions loaded, so it is host behavior). The orchestrator observes busy-time inputs, clears the marker when an input is confirmed present in a request context, and at `agent_settled` emits one warning listing the original text (whitespace-folded, truncated) of every input that was never processed, then clears the list. It does not start a new run, does not re-inject, and cannot deliver on the user's behalf; the only remedy is the resend requested in the notice. Slash-prefixed inputs, which the host expands, are matched by timestamp instead of exact text.

## Tail State

The orchestrator keeps the system prompt byte-invariant for the whole session and moves every dynamic piece into a per-request tail notice on the last user message. This is what lets both hosts keep a stable provider-visible request shape (dual-host run model above; see the README's [Using it on pi-durable-tui](../README.md#using-it-on-pi-durable-tui) section for the user-facing view). ADR-0008 records the decision and its rejected alternatives; ADR-0009 covers the serial task-graph ledger that feeds the review tail.

1. **Static prompt section.** The role section injected into the head system message is `staticOrchestratorPrompt()`, which returns the module constant `ORCHESTRATOR_STATIC_PROMPT` (`src/core/prompts.ts:402-405`) — no runtime state is interpolated, so the section is byte-identical on every request of the session (`src/runtime/hooks.ts:1465-1470`). While inactive the section is not injected at all.

2. **Dynamic state rides the tail.** Everything that varies — role, plan, review round, thresholds, decision-style text, extra tools, hints — is rendered by `tailNotice` as a `<orchestrator-state>` notice and appended to the end of the anchor message: the last text-bearing `user` message, else the first message after `messages[0]` (`findTailAnchor`, `src/runtime/tool-visibility.ts:154-170`). The tail is merged into that message's content in place — the tail merge itself adds no message and removes none (`projectContextWithSystem`, `src/runtime/tool-visibility.ts:334-389`; the surrounding projection can still prepend a fresh system head when `messages[0]` is not a system message (`:343-344`) and prune `index > 0` system messages left as empty shells by the tool filter (`:374-383`)).

3. **Phase-stable fields.** The tail carries phase-level fields only: the varying numbers it contains (step cap, failure threshold, review round ceiling) are thresholds of the current phase, not per-step counters (`src/core/prompts.ts:433-447` "numbers are thresholds, not counters"; `src/runtime/hooks.ts:610-672`). Decision-layer text is a phase-persistent slot, not a one-shot field: the classify notice / goal hint render on every planner first-pass request until the next `classifyUserTurn` cycle, the review hint on every review-phase request until the next `prefetchReviewHint` cycle, and reading them in `context_with_system` does not clear them (`src/runtime/hooks.ts:1438-1464`, slots reset at `src/runtime/hooks.ts:804-805` and `:846`). Within one phase, every request therefore carries a byte-identical tail. When an asynchronous decision result arrives mid-phase, the slot is set once when its call resolves (classify `src/runtime/hooks.ts:815-822`, goal `:826-837`, review `:847-854` — classify and goal are two independent calls, so with both enabled the tail can change twice within one phase), and a parked hint can never flicker the tail repeatedly. Which slots a request reads is per-phase: the review branch reads only the review hint, the planner first-pass branch only the classify notice / goal hint, and an Executor-phase request reads none of them — so a review hint parked before the review request still reaches the review phase, while a first-pass hint stays parked in its slot (cleared at the next `classifyUserTurn`) and is never copied into a review request (`src/runtime/hooks.ts:1450-1464`; `test/integration/combos-and-decision.test.ts:374`).

4. **`<task_results>` is review-only.** The authoritative task ledger is read live from the open task run and rendered only in the planner review branch of the tail — the first-pass branch has no `taskResults` field (`src/runtime/hooks.ts:624-627`; `src/core/prompts.ts:548-576` vs. `:527-547`).

5. **Provider-shape evidence.** `test/unit/tail-state-provider-shape.test.ts` projects the same conversation at step k and step k+1 (only an assistant/toolResult pair added) through pi-ai's real provider converters (`anthropic-messages`, `openai-completions`, `google-generative-ai`, `bedrock-converse-stream`) and asserts: step k's message JSON is a byte prefix of step k+1's after stripping cache markers, `<orchestrator-state` sits in the same (user) message in both steps — merged, never a new message — and no adjacent user messages exist (Bedrock rejects that shape). This pins the wire shape offline; it does not measure cache-hit behaviour on real model providers.

## Maintainer facts

Facts a maintainer needs to know about the import graph and naming introduced here; none of them are behaviour changes.

1. **Runtime → tools value import.** `src/runtime/hooks.ts` imports `skillRunPlan` from `src/tools/handoff.ts` as a runtime value (`src/runtime/hooks.ts:94-99`). This is the first runtime-layer value import from `src/tools/handoff.ts` — and the first tools-layer value import in `hooks.ts` — but not the first runtime→tools value import: the earlier precedent is `src/runtime/decision-style-ask.ts` importing `askUserQuestions` from `src/tools/ask-user-question.ts`. There is no cycle: `handoff.ts` does not import `hooks.ts` (its only runtime-layer reference is `import type { SessionRuntime }`, `src/tools/handoff.ts:45`). Every other hooks→tools reference is `import type` only — `CommitHandoffOptions`, `commitHandoff as CommitHandoffFn`, `HandoffResultDetails` (`src/runtime/hooks.ts:100-104`) — and the same-named `OrchestratorHookCallbacks` interface declared in `handoff.ts` (`src/tools/handoff.ts:151-158`) is not imported anywhere. The design rule "hooks.ts does not import tools/" is thereby narrowed to *type-only* injection for callbacks; the recorded rationale lives in the comment at the import site.

2. **Host-floor dependency on `parseSkillBlock`.** `parseSkillBlock` is statically imported from the host package root `@earendil-works/pi-coding-agent` (`src/runtime/hooks.ts:48-52`). Both supported hosts (1.8.0 and 1.10.0) export it from `dist/index.d.ts`, so the dynamic-import fallback for older hosts was never built: if a future host removes that export, the extension fails at load time instead of degrading.

3. **Duplicate exported name `OrchestratorHookCallbacks`.** Two modules each export an interface of that name: `src/runtime/hooks.ts:134-169` (the composition-root callback contract) and `src/tools/handoff.ts:151-158` (a one-member shape around the programmatic `commitHandoff` commit callback). `handoff.ts`'s interface is not imported anywhere — `hooks.ts` reaches the tools layer only through the `skillRunPlan` value import and the `import type` aliases above — so the collision is inert; it is known and intentionally not renamed.
