/**
 * `MockPiHarness` — in-memory Pi 1.5.2 extension host for Layer 2 tests.
 *
 * It reproduces the host behaviours the orchestrator depends on:
 *   - `pi.appendEntry()` writes the branch AND synchronously invokes the
 *     matching `EntryRenderer` in TUI mode (agent-session.js:2879-2885);
 *   - `/resume` / `/fork` / `/reload` render historical entries and tool
 *     components BEFORE `session_start` (`simulateRenderBeforeBind`);
 *   - `context_with_system` receives a deep clone, like the real runner;
 *   - boundary drafts follow `emitBoundary` (last handler's entries/continue
 *     win, `valid === false` discards everything) and `_commitBoundaryDrafts`
 *     synchronously emits `entry_appended` only in TUI mode;
 *   - `pi.setModel()` checks credentials and emits `model_select`, returning
 *     `false` without emitting when auth is missing.
 *
 * Dual-host semantics (design §3.1): `dispatchInput` fires the pre-expansion
 * `input` event; `startRunWithoutBeforeAgentStart()` / `dispatchFirstRunRequest()`
 * start runs with `agent_start` but no `before_agent_start` (durable queued /
 * continued / resumed runs), in both A-1 orders; `turnEndMemoryOnly` keeps
 * turn_end drafts out of `restartFromPersisted()`, which rebuilds the session
 * from persisted entries only.
 *
 * Every harness owns an isolated temp config file under `os.tmpdir()` so no
 * test can touch `~/.pi/agent/pi-orchestrator.json`. `dispose()` clears timers
 * (through `session_shutdown`), unsubscribes handlers and removes the file.
 *
 * No module-level mutable state: all counters/maps are instance fields.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  InputEventResult,
  InputSource,
} from "@earendil-works/pi-coding-agent";

/** `ExtensionMode` is declared in the host's types.d.ts but not re-exported. */
export type ExtensionMode = "tui" | "rpc" | "json" | "print";
import type { OrchestratorConfigFile } from "../../src/core/types.ts";
import { plainStyleTheme } from "../../src/tui/theme.ts";
import { createOrchestratorExtension } from "../../index.ts";

// ---------------------------------------------------------------------------
// Public observation / configuration shapes
// ---------------------------------------------------------------------------

export interface MockNotification {
  readonly message: string;
  readonly type: "info" | "warning" | "error";
}

export interface MockSentMessage {
  readonly message: Record<string, unknown>;
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface MockMountedWidget {
  readonly key: string;
  readonly factory: (...args: unknown[]) => unknown;
  readonly options?: Readonly<Record<string, unknown>>;
  /** Component returned by the factory, when it was auto-mounted in TUI mode. */
  readonly component?: { render?(width: number): string[]; dispose?(): void };
}

export interface MockExecCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface MockEntryRendererCall {
  readonly customType: string;
  readonly entryId: string;
  readonly phase: "append" | "boundary" | "renderBeforeBind";
}

export interface MockToolRendererCall {
  readonly toolName: string;
  readonly phase: "renderBeforeBind" | "resolve";
  readonly result: unknown;
}

export interface MockToolRegistration {
  readonly name: string;
  readonly sourceInfo: { readonly path: string };
  readonly exposure: string;
  readonly definition: Readonly<Record<string, unknown>>;
}

export interface MockModel {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly api: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly thinking: boolean;
  hasAuth: boolean;
  virtual: boolean;
}

/** Input shape used by the append helpers; distinct from a persisted entry. */
export interface MockSessionEntryInput {
  type: string;
  customType?: string;
  data?: unknown;
  message?: unknown;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  summary?: string;
  firstKeptEntryId?: string | null;
  tokensBefore?: number;
}

export interface MockSessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  customType?: string;
  data?: unknown;
  message?: unknown;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  summary?: string;
  firstKeptEntryId?: string | null;
  tokensBefore?: number;
  [key: string]: unknown;
}

export interface MockBoundaryOptions {
  /** Reproduce `emitBoundary` returning `valid: false`: drafts are discarded. */
  readonly discardBoundaryDrafts?: boolean;
  /** Override the harness mode for this one commit (TUI triggers renderers). */
  readonly tui?: boolean;
  /**
   * Commit the returned drafts to the in-memory branch only: they disappear
   * on `restartFromPersisted()`, like durable, which never persists boundary
   * return values (upstream `_commitBoundaryDrafts` is memory-only).
   */
  readonly turnEndMemoryOnly?: boolean;
}

/** Ordering of `agent_start` relative to the first `context_with_system` of a run. */
export type MockRunOrder = "start-first" | "request-first";

export interface MockHarnessOptions {
  /** `tui` by default; `print` / `json` / `rpc` disable entry renderers. */
  readonly mode?: ExtensionMode;
  readonly cwd?: string;
  /** Supply an existing config path instead of an auto-created temp file. */
  readonly configPath?: string;
  /** `sourceInfo.path` assigned to tools registered through this harness. */
  readonly extensionSourcePath?: string;
  /** Skip writing the ready-to-use planner/executor config into temp dir. */
  readonly skipDefaultConfig?: boolean;
  /**
   * `start-first` (default, stable pi) emits `agent_start` before the run's
   * first `context_with_system`; `request-first` (A-1) inverts the order.
   */
  readonly runOrder?: MockRunOrder;
  /**
   * Whether `agent_end` fires at the end of every run segment (A-3, stable
   * pi, default `true`). `false` simulates a host with no per-segment
   * `agent_end`: `dispatchAgentEnd()` is a no-op, so the next segment's
   * `agent_start` compensation must still start the run (C-05b I-R11).
   */
  readonly agentEndPerSegment?: boolean;
}

export const DEFAULT_PLANNER_MODEL: MockModel = {
  provider: "planner-prov",
  id: "planner-model-1",
  name: "Mock Planner",
  api: "openai-completions",
  contextWindow: 200_000,
  maxTokens: 8_192,
  thinking: true,
  hasAuth: true,
  virtual: false,
};

export const DEFAULT_EXECUTOR_MODEL: MockModel = {
  provider: "executor-prov",
  id: "executor-model-1",
  name: "Mock Executor",
  api: "anthropic-messages",
  contextWindow: 128_000,
  maxTokens: 4_096,
  thinking: true,
  hasAuth: true,
  virtual: false,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultConfig(): OrchestratorConfigFile {
  return {
    version: 1,
    enabled: true,
    workspaceScoped: true,
    planner: {
      provider: DEFAULT_PLANNER_MODEL.provider,
      model: DEFAULT_PLANNER_MODEL.id,
      effort: "high",
    },
    executor: {
      provider: DEFAULT_EXECUTOR_MODEL.provider,
      model: DEFAULT_EXECUTOR_MODEL.id,
      effort: "low",
    },
    executorStepCap: 30,
    toolFailThreshold: 2,
    maxReviewRounds: 2,
    workspaces: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function toolCallBlocks(message: unknown): { id: string; name: string }[] {
  if (!isRecord(message) || !Array.isArray(message.content)) return [];
  const calls: { id: string; name: string }[] = [];
  for (const block of message.content) {
    if (!isRecord(block) || block.type !== "toolCall") continue;
    const id = typeof block.id === "string" ? block.id : readString(block, "callId");
    const name = readString(block, "name");
    if (id !== "" && name !== "") calls.push({ id, name });
  }
  return calls;
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

export class MockPiHarness {
  // -- Public counters / observation logs -----------------------------------
  setActiveToolsCallCount = 0;
  registerVirtualModelCallCount = 0;
  readonly notifications: MockNotification[] = [];
  readonly sentMessages: MockSentMessage[] = [];
  readonly hiddenThinkingLabelHistory: (string | undefined)[] = [];
  readonly mountedWidgets: MockMountedWidget[] = [];
  readonly execCalls: MockExecCall[] = [];
  /** Count of fake-TUI `requestRender()` calls made by mounted components. */
  tuiRenderRequests = 0;
  readonly entryRendererCalls: MockEntryRendererCall[] = [];
  readonly toolRendererCalls: MockToolRendererCall[] = [];
  readonly modelSelectEvents: Record<string, unknown>[] = [];
  readonly blockedToolCalls: { toolName: string; reason: string }[] = [];
  readonly registeredCommands: { name: string; options: Record<string, unknown> }[] = [];
  readonly registeredShortcuts: { id: string; options: Record<string, unknown> }[] = [];
  readonly setModelCalls: { provider: string; id: string }[] = [];
  readonly emittedEvents: string[] = [];

  /** Simulate `--tools` / `--exclude-tools` / `--no-tools` filtering. */
  activeToolsFilter: ((names: string[]) => string[]) | null = null;
  /** Consecutive return values of `pi.setModel()`; `true` is the default. */
  setModelResultQueue: boolean[] = [];
  /**
   * Whether `agent_start` fires before ("start-first", stable default) or
   * after ("request-first", A-1) the run's first `context_with_system`;
   * consumed by `dispatchFirstRunRequest()`.
   */
  runOrder: MockRunOrder;

  /**
   * A-3: `true` (stable default) fires `agent_end` per run segment;
   * `false` suppresses it so only the settle boundary ends a segment.
   */
  agentEndPerSegment: boolean;

  /**
   * Decision-layer observation: when set, `ctx.modelRegistry` exposes
   * `findOfType`/`classify` through these mocks so a test can count classify
   * calls without a network.
   */
  classifierMock: {
    findOfType(...args: unknown[]): unknown;
    classify(...args: unknown[]): Promise<unknown>;
  } | null = null;

  /** Whether the extension factory has been applied to this harness. */
  private extensionLoaded = false;

  /** Result of `ctx.ui.custom(...)`; `undefined` resolves immediately. */
  uiCustomResultQueue: unknown[] = [];
  /** Result of `pi.exec(...)`; a default empty success is used when empty. */
  execResultQueue: Record<string, unknown>[] = [];

  // -- Internals ------------------------------------------------------------
  readonly configPath: string;
  readonly cwd: string;
  readonly extensionSourcePath: string;
  readonly tempDir: string | null;
  private modeValue: ExtensionMode;
  private disposed = false;
  private sequence = 0;

  private readonly entries: MockSessionEntry[] = [];
  private readonly byId = new Map<string, MockSessionEntry>();
  private leafId: string | null = null;
  private readonly handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
  private readonly entryRenderers = new Map<string, (...args: unknown[]) => unknown>();
  private readonly messageRenderers = new Map<string, (...args: unknown[]) => unknown>();
  private readonly toolRenderers: ((...args: unknown[]) => unknown)[] = [];
  private readonly tools: MockToolRegistration[] = [];
  private readonly models = new Map<string, MockModel>();
  private virtualModels: MockModel[] = [];
  /** Full virtual-model definitions with their route closures (test reads). */
  readonly virtualRouteTable: {
    provider: string;
    id: string;
    route: (request: Record<string, unknown>, ctx: unknown) => unknown;
  }[] = [];
  private currentModel: MockModel | undefined;
  private thinkingLevel = "medium";
  private pendingMessages = false;
  private idle = true;
  /** Entries committed with `turnEndMemoryOnly`; dropped on restart. */
  private readonly memoryOnlyEntryIds = new Set<string>();

  readonly pi: ExtensionAPI;

  constructor(options: MockHarnessOptions = {}) {
    this.modeValue = options.mode ?? "tui";
    this.cwd = options.cwd ?? process.cwd();
    this.extensionSourcePath = options.extensionSourcePath ?? "/test/pi-orchestrator/index.ts";
    this.runOrder = options.runOrder ?? "start-first";
    this.agentEndPerSegment = options.agentEndPerSegment ?? true;

    if (options.configPath !== undefined) {
      this.configPath = options.configPath;
      this.tempDir = null;
    } else {
      this.tempDir = mkdtempSync(join(tmpdir(), "pi-orchestrator-harness-"));
      this.configPath = join(this.tempDir, "pi-orchestrator.json");
    }
    if (!options.skipDefaultConfig) {
      writeFileSync(this.configPath, `${JSON.stringify(defaultConfig(), null, 2)}\n`, "utf8");
    }

    this.models.set(this.modelKey(DEFAULT_PLANNER_MODEL), { ...DEFAULT_PLANNER_MODEL });
    this.models.set(this.modelKey(DEFAULT_EXECUTOR_MODEL), { ...DEFAULT_EXECUTOR_MODEL });
    this.currentModel = this.models.get(this.modelKey(DEFAULT_PLANNER_MODEL));

    this.pi = this.buildApi() as unknown as ExtensionAPI;
  }

  // -------------------------------------------------------------------------
  // Basic accessors
  // -------------------------------------------------------------------------

  get mode(): ExtensionMode {
    return this.modeValue;
  }

  setMode(mode: ExtensionMode): void {
    this.modeValue = mode;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  getContext(): ExtensionContext {
    return this.buildContext() as unknown as ExtensionContext;
  }

  getCommandContext(): ExtensionCommandContext {
    return this.buildContext() as unknown as ExtensionCommandContext;
  }

  getToolContext(): ExtensionToolContext {
    return this.buildContext() as unknown as ExtensionToolContext;
  }

  getSessionManager(): {
    getBranch(fromId?: string): MockSessionEntry[];
    getLeafId(): string | null;
    getLeafEntry(): MockSessionEntry | undefined;
    getEntry(id: string): MockSessionEntry | undefined;
    getEntries(): MockSessionEntry[];
  } {
    return {
      getBranch: (fromId) => this.getBranch(fromId),
      getLeafId: () => this.leafId,
      getLeafEntry: () => (this.leafId === null ? undefined : this.byId.get(this.leafId)),
      getEntry: (id) => this.byId.get(id),
      getEntries: () => [...this.entries],
    };
  }

  getBranch(fromId?: string): MockSessionEntry[] {
    const start = fromId ?? this.leafId;
    const reversed: MockSessionEntry[] = [];
    let cursor = start === null ? undefined : this.byId.get(start);
    while (cursor !== undefined) {
      reversed.push(cursor);
      cursor = cursor.parentId === null ? undefined : this.byId.get(cursor.parentId);
    }
    return reversed.reverse();
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  // -------------------------------------------------------------------------
  // Session tree manipulation (setup helpers)
  // -------------------------------------------------------------------------

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  private append(entry: MockSessionEntryInput): MockSessionEntry {
    const full: MockSessionEntry = {
      ...entry,
      id: this.nextId(entry.type),
      parentId: this.leafId,
      timestamp: new Date(Date.now() + this.sequence).toISOString(),
    };
    this.entries.push(full);
    this.byId.set(full.id, full);
    this.leafId = full.id;
    return full;
  }

  appendCustomEntry(customType: string, data: unknown): MockSessionEntry {
    return this.append({ type: "custom", customType, data });
  }

  appendUserMessage(content: string): MockSessionEntry {
    return this.append({
      type: "message",
      message: { role: "user", content: [{ type: "text", text: content }] },
    });
  }

  appendAssistantMessage(message: Record<string, unknown>): MockSessionEntry {
    return this.append({ type: "message", message });
  }

  appendToolResultMessage(message: Record<string, unknown>): MockSessionEntry {
    return this.append({ type: "message", message: { role: "toolResult", ...message } });
  }

  appendCustomMessage(customType: string, content: string, display: boolean, details?: unknown): MockSessionEntry {
    return this.append({ type: "custom_message", customType, content, display, details });
  }

  /** Simulate `/tree` selecting an earlier node: the leaf pointer moves. */
  switchBranch(entryId: string): boolean {
    const target = this.byId.get(entryId);
    if (target === undefined) return false;
    this.leafId = entryId;
    return true;
  }

  /** Simulate a compaction entry inserted at the current leaf. */
  insertCompaction(summary = "compacted summary"): MockSessionEntry {
    return this.append({
      type: "compaction",
      summary,
      firstKeptEntryId: this.leafId,
      tokensBefore: 1000,
    });
  }

  /**
   * Simulate a host restart: the session manager is rebuilt from persisted
   * entries only. Entries committed with `turnEndMemoryOnly` (and any entry
   * appended below them) are re-parented onto the nearest persisted
   * ancestor, so memory-only drafts disappear from the branch.
   */
  restartFromPersisted(): void {
    if (this.memoryOnlyEntryIds.size === 0) return;
    const kept: MockSessionEntry[] = [];
    const keptIds = new Set<string>();
    for (const entry of this.entries) {
      if (this.memoryOnlyEntryIds.has(entry.id)) continue;
      if (entry.parentId !== null && !keptIds.has(entry.parentId)) {
        // Entries are appended in order, so the nearest kept predecessor is
        // the nearest persisted ancestor of the dropped parent chain.
        entry.parentId = kept.length === 0 ? null : kept[kept.length - 1].id;
      }
      kept.push(entry);
      keptIds.add(entry.id);
    }
    this.entries.length = 0;
    this.entries.push(...kept);
    this.byId.clear();
    for (const entry of kept) this.byId.set(entry.id, entry);
    this.leafId = kept.length === 0 ? null : kept[kept.length - 1].id;
    this.memoryOnlyEntryIds.clear();
  }

  // -------------------------------------------------------------------------
  // Config / model registry setup
  // -------------------------------------------------------------------------

  writeConfig(config: OrchestratorConfigFile): void {
    writeFileSync(this.configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  }

  /** Test helper: read the raw config file text (JSON). */
  readConfigForTest(): string {
    try {
      return readFileSync(this.configPath, "utf8");
    } catch {
      return "{}";
    }
  }

  /** Test helper: apply the orchestrator extension factory once. */
  loadExtensionForTest(): void {
    if (this.extensionLoaded) return;
    this.extensionLoaded = true;
    const factory = createOrchestratorExtension({ configPath: this.configPath });
    factory(this.pi as unknown as Parameters<typeof factory>[0]);
  }

  /**
   * Test helper: expose a virtual-model route resolution exactly like the
   * host's `resolveModel` would call it. Async: the route closure may be.
   */
  async routeVirtualModelForTest(request: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const model = request.model as Record<string, unknown> | undefined;
    if (model === undefined) return undefined;
    for (const definition of this.virtualRouteTable) {
      if (definition.provider === readString(model, "provider") && definition.id === readString(model, "id")) {
        return (await definition.route(request, this.getContext())) as Record<string, unknown>;
      }
    }
    return undefined;
  }

  /** Test helper: inject a mock classifier pair into the model registry. */
  injectClassifierForTest(mock: {
    findOfType(...args: unknown[]): unknown;
    classify(...args: unknown[]): Promise<unknown>;
  }): void {
    this.classifierMock = mock;
  }

  registerModel(model: MockModel): void {
    this.models.set(this.modelKey(model), { ...model });
  }

  unregisterModel(provider: string, id: string): void {
    this.models.delete(`${provider}/${id}`);
  }

  setModelAuth(provider: string, id: string, hasAuth: boolean): void {
    const model = this.models.get(`${provider}/${id}`);
    if (model !== undefined) model.hasAuth = hasAuth;
  }

  findModel(provider: string, id: string): MockModel | undefined {
    return (
      this.models.get(`${provider}/${id}`) ??
      this.virtualModels.find((model) => model.provider === provider && model.id === id)
    );
  }

  getAvailableModels(): MockModel[] {
    return [...this.models.values()].filter((model) => model.hasAuth).concat(this.virtualModels);
  }

  get currentModelModel(): MockModel | undefined {
    return this.currentModel;
  }

  private modelKey(model: { provider: string; id: string }): string {
    return `${model.provider}/${model.id}`;
  }

  // -------------------------------------------------------------------------
  // Tool registry setup
  // -------------------------------------------------------------------------

  /** Pre-register an external tool (e.g. a sibling `todo_write` extension). */
  preRegisterExternalTool(
    name: string,
    options: { sourcePath?: string; exposure?: string; definition?: Record<string, unknown> } = {},
  ): MockToolRegistration {
    const registration: MockToolRegistration = {
      name,
      sourceInfo: { path: options.sourcePath ?? `/test/external/${name}.ts` },
      exposure: options.exposure ?? "model-only",
      definition: options.definition ?? {},
    };
    this.replaceTool(registration);
    return registration;
  }

  /**
   * Simulate a late-loaded extension registering the same tool name with a
   * different `sourceInfo.path` (P1-5 ownership verification).
   */
  loadLateToolOverride(name: string, sourcePath: string): MockToolRegistration {
    return this.preRegisterExternalTool(name, { sourcePath });
  }

  getRegisteredTool(name: string): MockToolRegistration | undefined {
    return this.tools.find((tool) => tool.name === name);
  }

  private replaceTool(registration: MockToolRegistration): void {
    const index = this.tools.findIndex((tool) => tool.name === registration.name);
    if (index >= 0) this.tools[index] = registration;
    else this.tools.push(registration);
  }

  // -------------------------------------------------------------------------
  // Command / shortcut drivers
  // -------------------------------------------------------------------------

  async runCommand(name: string, args = ""): Promise<void> {
    const command = this.registeredCommands.find((item) => item.name === name);
    if (command === undefined) throw new Error(`Command /${name} is not registered.`);
    const handler = command.options.handler as (args: string, ctx: ExtensionCommandContext) => Promise<void>;
    await handler(args, this.getCommandContext());
  }

  async runShortcut(id: string): Promise<void> {
    const shortcut = this.registeredShortcuts.find((item) => item.id === id);
    if (shortcut === undefined) throw new Error(`Shortcut ${id} is not registered.`);
    const handler = shortcut.options.handler as (ctx: ExtensionContext) => Promise<void> | void;
    await handler(this.getContext());
  }

  // -------------------------------------------------------------------------
  // Renderer simulation
  // -------------------------------------------------------------------------

  /**
   * Reproduce `/resume` / `/fork` / `/reload`: historical entries and tool
   * components are rendered BEFORE `session_start` binds the runtime.
   */
  simulateRenderBeforeBind(): void {
    for (const entry of this.getBranch()) {
      if (entry.type === "custom" && entry.customType !== undefined) {
        this.invokeEntryRenderer(entry.customType, entry, "renderBeforeBind");
      }
      if (entry.type === "message" && isRecord(entry.message)) {
        for (const call of toolCallBlocks(entry.message)) {
          this.invokeToolRenderers(call.name, "renderBeforeBind");
        }
      }
    }
  }

  private invokeEntryRenderer(
    customType: string,
    entry: MockSessionEntry,
    phase: MockEntryRendererCall["phase"],
  ): unknown {
    const renderer = this.entryRenderers.get(customType);
    if (renderer === undefined) return undefined;
    const result = renderer(entry, this.entryRenderOptions(), plainStyleTheme());
    this.entryRendererCalls.push({ customType, entryId: entry.id, phase });
    return result;
  }

  private invokeToolRenderers(toolName: string, phase: MockToolRendererCall["phase"]): void {
    for (const resolver of this.toolRenderers) {
      let result: unknown;
      try {
        result = resolver(toolName, () => undefined);
      } catch {
        result = undefined;
      }
      this.toolRendererCalls.push({ toolName, phase, result });
    }
  }

  private entryRenderOptions(): Record<string, unknown> {
    return {
      expanded: false,
      keyText: () => "",
      keyHint: () => "",
    };
  }

  private commitsEntryRenderer(tui: boolean): boolean {
    return tui;
  }

  private commitDraft(
    draft: Record<string, unknown>,
    tui: boolean,
    memoryOnly = false,
  ): MockSessionEntry | undefined {
    const customType = readString(draft, "customType");
    const type = readString(draft, "type");
    if (customType === "" && type !== "custom_message") return undefined;
    const entry = this.append({
      type: type === "custom_message" ? "custom_message" : "custom",
      customType: customType || undefined,
      content: draft.content,
      display: draft.display as boolean | undefined,
      details: draft.details,
      data: draft.data,
    });
    if (memoryOnly) this.memoryOnlyEntryIds.add(entry.id);
    if (this.commitsEntryRenderer(tui) && entry.type === "custom" && entry.customType !== undefined) {
      this.invokeEntryRenderer(entry.customType, entry, "boundary");
    }
    return entry;
  }

  // -------------------------------------------------------------------------
  // Event emission
  // -------------------------------------------------------------------------

  private async emit(event: string, base: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    this.emittedEvents.push(event);
    const handlers = [...(this.handlers.get(event) ?? [])];
    let last: Record<string, unknown> | undefined;
    const payload: Record<string, unknown> = { ...base, type: event };
    for (const handler of handlers) {
      try {
        const result = await handler(payload, this.buildContext());
        if (isRecord(result)) {
          if (result.messages !== undefined) payload.messages = result.messages;
          last = result;
        }
      } catch (error) {
        this.emitError(event, error);
      }
    }
    return last;
  }

  private emitError(event: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.notifications.push({ message: `[${event}] ${message}`, type: "error" });
  }

  /** Structured clone first, exactly like Pi's `context_with_system`. */
  async emitContextWithSystem(messages: unknown[]): Promise<unknown[]> {
    const cloned = structuredClone(messages) as unknown[];
    const result = await this.emit("context_with_system", { messages: cloned });
    if (result !== undefined && Array.isArray(result.messages)) return result.messages as unknown[];
    return cloned;
  }

  async dispatchSessionStart(reason = "startup"): Promise<void> {
    await this.emit("session_start", { reason });
  }

  async dispatchSessionShutdown(reason = "quit"): Promise<void> {
    await this.emit("session_shutdown", { reason });
  }

  async dispatchSessionTree(newLeafId = this.leafId ?? "", oldLeafId = ""): Promise<void> {
    await this.emit("session_tree", { newLeafId, oldLeafId });
  }

  async dispatchSessionCompact(): Promise<void> {
    const entry = this.insertCompaction();
    await this.emit("session_compact", { compactionEntry: entry, reason: "manual", willRetry: false });
  }

  async dispatchModelSelect(
    model: MockModel,
    previousModel: MockModel | undefined,
    source: "set" | "cycle" | "restore" = "set",
  ): Promise<void> {
    this.modelSelectEvents.push({ model, previousModel, source });
    await this.emit("model_select", { model, previousModel, source });
  }

  /**
   * Fire the `input` event (before agent processing, pre-expansion text) and
   * resolve with the last handler's result. Pure observation driver: unlike
   * the run drivers it does not flip the harness idle flag — the host only
   * leaves idle when the resulting run actually starts.
   */
  async dispatchInput(input: {
    text: string;
    source: InputSource;
    streamingBehavior?: "steer" | "followUp";
  }): Promise<InputEventResult | undefined> {
    const base: Record<string, unknown> = { text: input.text, source: input.source };
    if (input.streamingBehavior !== undefined) base.streamingBehavior = input.streamingBehavior;
    const result = await this.emit("input", base);
    return result as InputEventResult | undefined;
  }

  async dispatchBeforeAgentStart(messageType: "user" | "custom" = "user", prompt = "test prompt"): Promise<void> {
    this.idle = false;
    await this.emit("before_agent_start", { messageType, prompt });
  }

  /** P1-10: the spinner timer starts here, NOT at `before_agent_start`. */
  async dispatchAgentStart(): Promise<void> {
    this.idle = false;
    await this.emit("agent_start", {});
  }

  /**
   * Start a run WITHOUT `before_agent_start`, exactly like durable for queued
   * busy-time inputs, settle continuations and restart resumes: it only
   * emits `agent_start` (PDT event-adapter.ts:504-510).
   */
  async startRunWithoutBeforeAgentStart(): Promise<void> {
    await this.dispatchAgentStart();
  }

  /**
   * Dispatch the first request of a run according to `runOrder`:
   * `start-first` emits `agent_start` before the first `context_with_system`
   * (stable pi), `request-first` after it (A-1). Exactly one of each is
   * emitted, so both orders exercise the same run start.
   */
  async dispatchFirstRunRequest(messages: unknown[]): Promise<unknown[]> {
    if (this.runOrder === "start-first") await this.dispatchAgentStart();
    const projected = await this.emitContextWithSystem(messages);
    if (this.runOrder === "request-first") await this.dispatchAgentStart();
    return projected;
  }

  /** Safety net when `_prepareRun()` throws after `before_agent_start`. */
  async dispatchAgentEnd(): Promise<void> {
    // A-3 false (agentEndPerSegment=false): no per-segment agent_end, the
    // host stays busy until the settle boundary — idle untouched.
    if (!this.agentEndPerSegment) return;
    this.idle = true;
    await this.emit("agent_end", {});
  }

  async dispatchTurnStart(turnIndex = 0): Promise<void> {
    await this.emit("turn_start", { turnIndex, timestamp: Date.now() });
  }

  async dispatchMessageUpdate(message: unknown, assistantMessageEvent?: unknown): Promise<void> {
    await this.emit("message_update", { message, assistantMessageEvent });
  }

  async dispatchMessageEnd(message: unknown): Promise<unknown[] | undefined> {
    const result = await this.emit("message_end", { message });
    return result === undefined ? undefined : (Object.keys(result).length === 0 ? undefined : [result]);
  }

  async dispatchToolCall(event: Record<string, unknown>): Promise<{ blocked: boolean; reason: string }> {
    const result = await this.emit("tool_call", event);
    const blocked = result !== undefined && result.block === true;
    const reason = result !== undefined && typeof result.reason === "string" ? result.reason : "";
    if (blocked) this.blockedToolCalls.push({ toolName: readString(event, "toolName"), reason });
    return { blocked, reason };
  }

  async dispatchToolExecutionStart(event: Record<string, unknown>): Promise<void> {
    await this.emit("tool_execution_start", event);
  }

  async dispatchToolExecutionEnd(event: Record<string, unknown>): Promise<void> {
    await this.emit("tool_execution_end", event);
  }

  private async emitBoundary(
    event: string,
    base: Record<string, unknown>,
    options: MockBoundaryOptions = {},
  ): Promise<{ entries: MockSessionEntry[]; continue: boolean; valid: boolean }> {
    let entries: Record<string, unknown>[] = [];
    let shouldContinue = false;
    const handlers = [...(this.handlers.get(event) ?? [])];
    const tui = options.tui ?? this.modeValue === "tui";
    this.emittedEvents.push(event);

    for (const handler of handlers) {
      const payload = { ...base, entries, continue: shouldContinue, type: event };
      try {
        const result = await handler(payload, this.buildContext());
        if (isRecord(result) && Array.isArray(result.entries)) {
          entries = result.entries as Record<string, unknown>[];
        }
        if (isRecord(result) && typeof result.continue === "boolean") {
          shouldContinue = result.continue;
        }
      } catch (error) {
        this.emitError(event, error);
      }
    }

    if (options.discardBoundaryDrafts === true) {
      // Pi runner.js:811-813: valid === false discards every draft.
      return { entries: [], continue: false, valid: false };
    }

    const committed: MockSessionEntry[] = [];
    for (const draft of entries) {
      const entry = this.commitDraft(draft, tui, options.turnEndMemoryOnly === true);
      if (entry !== undefined) committed.push(entry);
    }
    return { entries: committed, continue: shouldContinue, valid: true };
  }

  dispatchTurnEnd(
    event: Record<string, unknown> = { outcome: "completed", turnIndex: 0 },
    options: MockBoundaryOptions = {},
  ): Promise<{ entries: MockSessionEntry[]; continue: boolean; valid: boolean }> {
    return this.emitBoundary("turn_end", event, options);
  }

  dispatchAgentBeforeSettle(
    event: Record<string, unknown> = { outcome: "completed" },
    options: MockBoundaryOptions = {},
  ): Promise<{ entries: MockSessionEntry[]; continue: boolean; valid: boolean }> {
    return this.emitBoundary("agent_before_settle", event, options);
  }

  async dispatchAgentSettled(aborted = false): Promise<void> {
    this.idle = true;
    await this.emit("agent_settled", { aborted });
  }

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Synchronous best-effort: let the extension clear its own timers/widgets.
    void this.emit("session_shutdown", { reason: "quit" });
    for (const widget of this.mountedWidgets) {
      if (typeof widget.component?.dispose === "function") widget.component.dispose();
    }
    this.handlers.clear();
    this.entryRenderers.clear();
    this.messageRenderers.clear();
    this.toolRenderers.length = 0;
    if (this.tempDir !== null) {
      try {
        rmSync(this.tempDir, { recursive: true, force: true });
      } catch {
        // Cleanup is best-effort; a leftover temp dir never breaks a test.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Mock ExtensionAPI / contexts
  // -------------------------------------------------------------------------

  private buildApi(): Record<string, unknown> {
    const harness = this;
    return {
      on: (event: string, handler: (...args: unknown[]) => unknown): (() => void) => {
        const list = harness.handlers.get(event) ?? [];
        list.push(handler);
        harness.handlers.set(event, list);
        return () => {
          const current = harness.handlers.get(event) ?? [];
          const index = current.indexOf(handler);
          if (index >= 0) current.splice(index, 1);
        };
      },
      registerTool: (definition: Record<string, unknown>): void => {
        const name = readString(definition, "name");
        harness.replaceTool({
          name,
          sourceInfo: { path: harness.extensionSourcePath },
          exposure: readString(definition, "exposure") || "model-only",
          definition,
        });
      },
      registerCommand: (name: string, options: Record<string, unknown>): void => {
        harness.registeredCommands.push({ name, options });
      },
      registerShortcut: (id: string, options: Record<string, unknown>): void => {
        harness.registeredShortcuts.push({ id, options });
      },
      registerFlag: (): void => {},
      getFlag: (): undefined => undefined,
      registerMessageRenderer: (customType: string, renderer: (...args: unknown[]) => unknown): void => {
        harness.messageRenderers.set(customType, renderer);
      },
      registerMarkdownTransformer: (): void => {},
      registerEntryRenderer: (customType: string, renderer: (...args: unknown[]) => unknown): void => {
        harness.entryRenderers.set(customType, renderer);
      },
      registerToolRenderer: (resolver: (...args: unknown[]) => unknown): void => {
        harness.toolRenderers.push(resolver);
      },
      sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>): void => {
        harness.sentMessages.push({ message, options });
      },
      sendUserMessage: (): void => {},
      appendEntry: (customType: string, data?: unknown): void => {
        const entry = harness.appendCustomEntry(customType, data);
        // agent-session.js:2879-2885: in TUI mode the entry renderer runs
        // synchronously, before appendEntry returns.
        if (harness.modeValue === "tui") {
          harness.invokeEntryRenderer(customType, entry, "append");
        }
      },
      setSessionName: (): void => {},
      getSessionName: (): undefined => undefined,
      setLabel: (): void => {},
      exec: async (command: string, args: string[], options?: Record<string, unknown>): Promise<Record<string, unknown>> => {
        harness.execCalls.push({ command, args, options });
        const queued = harness.execResultQueue.shift();
        return queued ?? { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
      },
      getActiveTools: (): string[] => {
        const names = harness.tools.map((tool) => tool.name);
        return harness.activeToolsFilter === null ? names : harness.activeToolsFilter([...names]);
      },
      getAllTools: (): Record<string, unknown>[] =>
        harness.tools.map((tool) => ({
          name: tool.name,
          description: "",
          parameters: tool.definition.parameters ?? {},
          promptGuidelines: undefined,
          reachesTools: undefined,
          exposure: tool.exposure,
          sourceInfo: tool.sourceInfo,
        })),
      getSettings: (): Record<string, unknown> => ({}),
      setActiveTools: (): void => {
        harness.setActiveToolsCallCount += 1;
      },
      getCommands: (): Record<string, unknown>[] => [],
      setModel: async (model: Record<string, unknown>): Promise<boolean> => {
        const provider = readString(model, "provider");
        const id = readString(model, "id");
        harness.setModelCalls.push({ provider, id });
        const queued = harness.setModelResultQueue.shift();
        const allowed = queued ?? (harness.findModel(provider, id)?.hasAuth ?? false);
        if (!allowed) return false;
        const previous = harness.currentModel;
        harness.currentModel = harness.findModel(provider, id) ?? (model as unknown as MockModel);
        if (previous !== undefined && harness.modelKey(previous) !== harness.modelKey(harness.currentModel)) {
          await harness.dispatchModelSelect(harness.currentModel, previous, "set");
        }
        return true;
      },
      getThinkingLevel: (): string => harness.thinkingLevel,
      setThinkingLevel: (level: string): void => {
        harness.thinkingLevel = level;
      },
      registerProvider: (): void => {},
      unregisterProvider: (): void => {},
      registerVirtualModel: (definition: Record<string, unknown>): void => {
        harness.registerVirtualModelCallCount += 1;
        const provider = readString(definition, "provider");
        const id = readString(definition, "id");
        const model: MockModel = {
          provider,
          id,
          name: readString(definition, "name") || id,
          api: "pi-virtual",
          contextWindow: typeof definition.contextWindow === "number" ? definition.contextWindow : 0,
          maxTokens: typeof definition.maxTokens === "number" ? definition.maxTokens : 0,
          thinking: Array.isArray(definition.thinkingLevels) && definition.thinkingLevels.length > 1,
          hasAuth: true,
          virtual: true,
        };
        harness.virtualModels = harness.virtualModels.filter(
          (item) => harness.modelKey(item) !== harness.modelKey(model),
        );
        harness.virtualModels.push(model);
        const route = definition.route;
        if (typeof route === "function") {
          const existing = harness.virtualRouteTable.findIndex((entry) => entry.provider === provider && entry.id === id);
          const entry = {
            provider,
            id,
            route: route as (request: Record<string, unknown>, ctx: unknown) => unknown,
          };
          if (existing >= 0) harness.virtualRouteTable[existing] = entry;
          else harness.virtualRouteTable.push(entry);
        }
      },
      unregisterVirtualModel: (provider: string, id: string): void => {
        harness.virtualModels = harness.virtualModels.filter(
          (item) => item.provider !== provider || item.id !== id,
        );
      },
    };
  }

  private buildContext(): Record<string, unknown> {
    const harness = this;
    const ui: Record<string, unknown> = {
      theme: plainStyleTheme(),
      notify: (message: string, type: "info" | "warning" | "error" = "info"): void => {
        harness.notifications.push({ message, type });
      },
      select: async (): Promise<string | undefined> => undefined,
      confirm: async (): Promise<boolean> => false,
      input: async (): Promise<string | undefined> => undefined,
      onTerminalInput: (): (() => void) => () => {},
      setStatus: (): void => {},
      setWorkingMessage: (): void => {},
      setWorkingVisible: (): void => {},
      setWorkingIndicator: (): void => {},
      setHiddenThinkingLabel: (label?: string): void => {
        harness.hiddenThinkingLabelHistory.push(label);
      },
      setWidget: (
        key: string,
        factory: (...args: unknown[]) => unknown,
        options?: Record<string, unknown>,
      ): void => {
        const existing = harness.mountedWidgets.findIndex((widget) => widget.key === key);
        if (existing >= 0) {
          const previous = harness.mountedWidgets[existing];
          if (typeof previous.component?.dispose === "function") previous.component.dispose();
        }
        // Real Pi invokes the factory synchronously when a widget is mounted.
        let component: MockMountedWidget["component"];
        if (harness.modeValue === "tui" && typeof factory === "function") {
          try {
            const tui = {
              requestRender: (): void => {
                harness.tuiRenderRequests += 1;
              },
            };
            const mounted = factory(tui, plainStyleTheme());
            if (isRecord(mounted)) {
              component = mounted as unknown as NonNullable<MockMountedWidget["component"]>;
            }
          } catch {
            // A broken widget must never abort host event dispatch.
          }
        }
        const mount: MockMountedWidget = { key, factory, options, component };
        if (existing >= 0) harness.mountedWidgets[existing] = mount;
        else harness.mountedWidgets.push(mount);
      },
      setFooter: (): void => {},
      setHeader: (): void => {},
      setTitle: (): void => {},
      custom: async (): Promise<unknown> => {
        const queued = harness.uiCustomResultQueue.shift();
        return queued;
      },
      pasteToEditor: (): void => {},
      setEditorText: (): void => {},
      getEditorText: (): string => "",
      editor: async (): Promise<string | undefined> => undefined,
      addAutocompleteProvider: (): void => {},
      setEditorComponent: (): void => {},
      getEditorComponent: (): undefined => undefined,
      getAllThemes: (): unknown[] => [],
      getTheme: (): undefined => undefined,
      setTheme: (): Record<string, unknown> => ({ success: false }),
      getToolsExpanded: (): boolean => false,
      setToolsExpanded: (): void => {},
    };

    const sessionManager = harness.getSessionManager();
    return {
      ui,
      mode: harness.modeValue,
      hasUI: harness.modeValue === "tui" || harness.modeValue === "rpc",
      cwd: harness.cwd,
      sessionManager,
      modelRegistry: {
        find: (provider: string, id: string) => harness.findModel(provider, id),
        getAll: () => harness.getAvailableModels(),
        getAvailable: () => harness.getAvailableModels(),
        hasConfiguredAuth: (model: Record<string, unknown>) => {
          const found = harness.findModel(readString(model, "provider"), readString(model, "id"));
          return found?.hasAuth ?? false;
        },
        findOfType: (type: string, provider: string, id: string) =>
          harness.classifierMock === null ? undefined : harness.classifierMock.findOfType(type, provider, id),
        classify: async (...args: unknown[]) => {
          if (harness.classifierMock === null) {
            return { stopReason: "error", errorMessage: "no classifier mock", answers: {} };
          }
          return harness.classifierMock.classify(...args);
        },
      },
      // Real Pi exposes `ctx.model` as a live getter (runner.js:650); a plain
      // snapshot would make an in-hook `pi.setModel()` invisible to the rest of
      // the same handler and break deferred-activation fidelity.
      get model() {
        return harness.currentModel;
      },
      scopedModels: [],
      isIdle: () => harness.idle,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: (): void => {},
      hasPendingMessages: () => harness.pendingMessages,
      shutdown: (): void => {},
      getContextUsage: (): undefined => undefined,
      compact: (): void => {},
      getSystemPrompt: (): string => "",
      getSystemPromptOptions: (): Record<string, unknown> => ({}),
      waitForIdle: async (): Promise<void> => {},
      newSession: async (): Promise<Record<string, unknown>> => ({ cancelled: false }),
      fork: async (): Promise<Record<string, unknown>> => ({ cancelled: false }),
      executeTool: async (): Promise<Record<string, unknown>> => ({ isError: true }),
      tools: [],
      getSessionDir: () => harness.tempDir ?? harness.cwd,
      setPendingMessages: (value: boolean): void => {
        harness.pendingMessages = value;
      },
    };
  }
}

export function createMockPiHarness(options: MockHarnessOptions = {}): MockPiHarness {
  return new MockPiHarness(options);
}
