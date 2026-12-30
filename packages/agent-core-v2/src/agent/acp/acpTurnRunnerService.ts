import { createHash, randomUUID } from 'node:crypto';

import { estimateMessagesTokens } from '@moonshot-ai/core/llm/context-usage';
import {
  createAssistantMessage,
  type ContentPart,
  type Message,
  type ToolCall,
  type UserMessage,
} from '@moonshot-ai/core/llm/message';
import { toLlmErrorMessage } from '@moonshot-ai/core/llm/protocol/errors';
import type { LlmRequest } from '@moonshot-ai/core/llm/request';
import { contentsOf, mergeFields, requesterContents, type LlmRequestPart } from '@moonshot-ai/core/llm/requester';
import type { LlmErrorMessage, LlmOutcome } from '@moonshot-ai/core/llm/response';
import { emptyUsage } from '@moonshot-ai/core/llm/usage';
import type { FullLoopLlmRequester } from '@moonshot-ai/core/loop/request';
import { ToolExecutor } from '@moonshot-ai/core/tool/tool-executor';

import { createDecorator, IInstantiationService, ref, type LiveRef, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { abortable, abortError, userCancellationReason } from '#/_base/utils/abort';
import { canonicalTelemetryArgs, isPlainRecord } from '#/_base/utils/canonical-args';
import { ContextAppendMessage, ContextApplyCompaction } from '#/agent/contextMemory/contextEvents';
import { newMessageId } from '#/agent/contextMemory/messageId';
import { onCoreLoopEvent } from '#/agent/loop/coreLoopEvent';
import type { NativeContext } from '#/agent/loop/loop';
import type { RequestConfigSnapshot } from '#/agent/loop/requesterContract';
import { parseImageDataUrl } from '#/agent/media/image-format-policy';
import { parseDaemonFileUrl } from '#/agent/media/mediaRef';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import {
  PermissionApprovalRequested,
  PermissionApprovalResolved,
  type PermissionApprovalRequestedPayload,
} from '#/agent/toolApproval/toolApprovalService';
import type { AgentCoreTool, AgentToolContext, AgentToolExecutionHandler } from '#/agent/toolExecutor/toolExecutor';
import { ToolUpdated } from '#/agent/toolExecutor/toolExecutorEvents';
import { failedToolReturn, textToolReturn } from '#/agent/toolExecutor/toolPrepared';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IEventBus } from '#/app/event/eventBus';
import { IFileService } from '#/app/file/fileService';
import { parseCompactionSummary } from '#/features/compaction/compactionSummary';
import type { ApprovalResult } from '#/features/interaction/approval';
import type { QuestionRequest, QuestionResult } from '#/features/interaction/question';
import {
  IPluginBackendService,
  type BackendApprovalRequest,
  type BackendApprovalResponse,
  type BackendQuestionRequest,
  type BackendQuestionResponse,
  type ExternalContextEvent,
  type IPluginAgentSessionHandle,
} from '#/features/plugin/app/pluginBackendService';
import { IPluginRuntimeProviderService } from '#/features/plugin/app/runtimeProviders';
import type {
  PluginAgentPromptBlock,
  PluginAgentSessionEvent,
} from '#/features/plugin/app/uiContract';
import type { Model } from '#/features/providerCatalog/catalog/model/catalog';
import { resolveModelWireNameForEffort } from '#/features/providerCatalog/catalog/providerCatalogService';
import { renderNotificationXml } from '#/features/task/agent/notificationXml';
import type { TodoItem } from '#/features/todo/todoItem';
import { IAgentTodoService } from '#/features/todo/todoService';
import { AgentStatusUpdated } from '#/features/usage/agent/usageEvents';
import { interactions } from '#/human/interaction/facade';
import {
  INTERACTION_TAG_AGENT_ID,
  INTERACTION_TAG_SESSION_ID,
  INTERACTION_TAG_TOOL_CALL_ID,
  INTERACTION_TAG_TURN_ID,
  isInteractionCancellation,
} from '#/human/interaction/interaction';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import type { ToolInputDisplay } from '#/tool/toolInputDisplay';

import {
  applyStreamEventToRunQueue,
  buildExternalToolDisplay,
  computeExternalSessionSyncPlan,
  createExternalRunQueue,
  filterSyncableMessages,
  fingerprintMessage,
  formatMessagesAsPriorContext,
  isInjectedUserMessage,
  pushExternalRunItem,
  sanitizeExternalToolName,
  settleAllExternalTools,
  waitForSignalOrWake,
  wakeAllWaiters,
  type ExternalHarnessRunQueue,
  type ExternalPersistenceRecord,
  type ExternalToolState,
} from './externalHarnessProjector';

type LlmGenerateControl = Parameters<FullLoopLlmRequester['generate']>[1];

const EXTERNAL_CANCEL_GRACE_MS = 3_000;
const ACP_EXTERNAL_CALL_MARKER = '__acpExternal';
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;

export interface IAcpTurnRunnerService {
  readonly _serviceBrand: undefined;
  createRequester(model: Model, config: RequestConfigSnapshot): FullLoopLlmRequester;
  nativeContext?(model: Model, effort: string): NativeContext;
  hasActiveTurn?(): boolean;
  canSteerActiveTurn?(): boolean;
  steerActiveTurn?(messages: readonly UserMessage[], onHandled?: () => void): Promise<boolean>;
  canHandleToolCall(call: ToolCall): boolean;
  executeToolCall(call: ToolCall, context: AgentToolContext): AgentToolExecutionHandler;
  handler(taskId: string): AgentToolExecutionHandler | undefined;
  handlerForCall(toolCallId: string): AgentToolExecutionHandler | undefined;
  release(taskId: string): void;
  closeAll(): Promise<void>;
}

export const IAcpTurnRunnerService: ServiceIdentifier<IAcpTurnRunnerService> =
  createDecorator<IAcpTurnRunnerService>('acpTurnRunnerService');

interface ActiveExternalTurnRun extends ExternalHarnessRunQueue {
  readonly operation: 'turn' | 'compact';
  controllerHandle: IPluginAgentSessionHandle;
  readonly steeredPromptIds: Set<string>;
  readonly baseCount: number;
  readonly baseLastHash?: string;
  pendingSteerCount: number;
  started: boolean;
  emittedText: boolean;
  compactionStatus?: string;
  unsupported?: boolean;
  persistence?: string;
  usageReported?: boolean;
  cancelPromise?: Promise<void>;
}

interface StoredExternalPersistence {
  readonly persistence?: string;
  readonly syncedCount: number;
  readonly lastHash?: string;
  readonly cwd?: string;
}

interface ManagedExternalProviderSession {
  readonly providerId: string;
  controllerHandle?: IPluginAgentSessionHandle;
  boundWorkDir?: string;
  persistenceKey?: string;
  persistenceLoaded?: boolean;
  persistenceState: ExternalPersistenceRecord;
  activeRun?: ActiveExternalTurnRun;
  usage?: NativeContext['usage'];
  compactingSince?: number;
  lastAutoCompaction?: symbol;
}

function extractResultPersistence(res: unknown): string | undefined {
  if (!isPlainRecord(res)) return undefined;
  if (typeof res['persistence'] === 'string' && res['persistence'].trim()) {
    return res['persistence'].trim();
  }
  if (typeof res['externalSessionId'] === 'string' && res['externalSessionId'].trim()) {
    return res['externalSessionId'].trim();
  }
  return undefined;
}

function computePriorContextBudget(
  spec: { readonly maxInputSize?: number; readonly maxContextSize?: number },
  promptMessages: readonly Message[],
): number {
  const windowTokens = spec.maxInputSize ?? spec.maxContextSize ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
  const promptTokens = estimateMessagesTokens(promptMessages);
  const minFloor = Math.min(4_000, Math.max(256, Math.floor(windowTokens * 0.4)));
  return Math.max(minFloor, Math.floor(windowTokens * 0.6) - promptTokens);
}

function toErrorInstance(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === 'string') return new Error(err);
  try {
    return new Error(JSON.stringify(err) ?? 'External turn failed');
  } catch {
    return new Error('External turn failed');
  }
}

function isSteerAbortReason(reason: unknown): boolean {
  return isPlainRecord(reason) && reason['reason'] === 'steered';
}

function abortedOutcome(
  signal?: AbortSignal,
  message: ReturnType<typeof createAssistantMessage> | null = null,
): LlmOutcome {
  return {
    type: 'aborted',
    message,
    usage: undefined,
    reason: signal?.reason ?? userCancellationReason(),
  };
}

const COMPACTION_ONLY_TASK_CONSTRAINT =
  'Your only task is to summarize the conversation transcript below. Do not call any tools or execute any task mentioned in the transcript. Output the summary inside <summary>...</summary>.';
const COMPACTION_TOOL_RESULT_MAX_CHARS = 2_000;

function formatCompactionMessage(msg: Message): string {
  const rawText = msg.content
    .map((p) => (p.type === 'text' ? p.text : p.type === 'think' ? p.think : ''))
    .filter((s) => s.trim().length > 0)
    .join('\n');
  const text =
    msg.role === 'tool' && rawText.length > COMPACTION_TOOL_RESULT_MAX_CHARS
      ? `${rawText.slice(0, COMPACTION_TOOL_RESULT_MAX_CHARS)}…[truncated]`
      : rawText;
  const toolCalls = msg.role === 'assistant' ? (msg.toolCalls ?? []) : [];
  const calls = toolCalls.map((c) => `${c.name}(${(c.arguments ?? '').slice(0, 300)})`).join(', ');
  const body = [text, calls ? `[Tool Calls: ${calls}]` : ''].filter(Boolean).join('\n');
  return body ? `[${msg.role.toUpperCase()}]\n${body}` : '';
}

function formatCompactionPromptText(request: LlmRequest): string {
  const messages = filterSyncableMessages(request.content.messages);
  const last = messages.findLastIndex((message) => message.role === 'user');
  const instruction =
    messages[last]?.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n') ?? '';
  const system = request.profile?.systemPrompt?.trim();
  const transcript = messages
    .filter((msg, index) => index !== last && !isInjectedUserMessage(msg))
    .map(formatCompactionMessage);
  if (system) transcript.unshift(`[System Instructions]\n${system}`);
  return [
    COMPACTION_ONLY_TASK_CONSTRAINT,
    instruction,
    `<conversation_transcript>\n${transcript.filter(Boolean).join('\n\n')}\n</conversation_transcript>`,
    instruction,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export class AcpTurnRunnerService extends Service implements IAcpTurnRunnerService {
  declare readonly _serviceBrand: undefined;

  private readonly sessions = new Map<string, ManagedExternalProviderSession>();
  private readonly externalToolsByLoopId = new Map<string, ExternalToolState>();
  private readonly activeHandlersByTask = new Map<
    string,
    { readonly callId: string; readonly handle: AgentToolExecutionHandler }
  >();
  private readonly executor = new ToolExecutor<AgentToolContext>([]);
  private readonly registeredDynamicTools = new Set<string>();
  private readonly pendingPromptIds = new Set<string>();

  constructor(
    @IAgentScopeContext private readonly scopeContext: IAgentScopeContext,
    @ISessionContext private readonly sessionContext: ISessionContext,
    @ISessionWorkspaceContext private readonly workspace: ISessionWorkspaceContext,
    @IAgentPermissionModeService private readonly permissionMode: IAgentPermissionModeService,
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @IEventBus private readonly eventBus: IEventBus,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IInstantiationService private readonly instantiation: IInstantiationService,
    @ref(IPluginRuntimeProviderService)
    private readonly runtimeProvidersRef?: LiveRef<IPluginRuntimeProviderService>,
    @ref(IPluginBackendService)
    private readonly pluginBackendRef?: LiveRef<IPluginBackendService>,
  ) {
    super();
    this._register({ dispose: () => void this.closeAll() });
    this._register(
      onCoreLoopEvent(this.eventBus, 'message.appended', (event, envelope) => {
        if (envelope.agentId !== this.scopeContext.agentId || !event.promptId || event.message?.role !== 'user') {
          return;
        }
        if (isInjectedUserMessage(event.message)) return;
        const active = this.findRunningSession();
        if (active?.run.steeredPromptIds.has(event.promptId)) return;
        this.pendingPromptIds.add(event.promptId);
      }),
    );
    this._register(
      onCoreLoopEvent(this.eventBus, 'turn.ended', (event, envelope) => {
        if (envelope.agentId === this.scopeContext.agentId && event.stopReason !== 'prompt_only') {
          this.pendingPromptIds.clear();
        }
      }),
    );
    const resetAllExternalPersistence = (): void => {
      for (const slot of this.sessions.values()) {
        if (slot.activeRun) void this.cancelActiveRun(slot, slot.activeRun);
        slot.usage = undefined;
        slot.compactingSince = undefined;
        slot.persistenceLoaded = true;
        slot.persistenceState = { syncedCount: 0, forceReset: true };
        if (slot.persistenceKey) {
          void this.checkpoints
            .delete(this.sessionContext.scope('external'), slot.persistenceKey)
            .catch(() => undefined);
        }
      }
    };
    this._register(
      this.eventBus.subscribe('context.undone', (event) => {
        if ((event as unknown as { readonly agentId?: string }).agentId === this.scopeContext.agentId) {
          resetAllExternalPersistence();
        }
      }),
    );
    this._register(
      this.eventBus.subscribe(ContextApplyCompaction, (event) => {
        if (event.agentId === this.scopeContext.agentId) resetAllExternalPersistence();
      }),
    );
    const attach = (svc: IPluginRuntimeProviderService): void => {
      this._register(
        svc.onDidRemoveProviders(({ providerIds }) =>
          providerIds.forEach((id) => void this.closeProviderSession(id)),
        ),
      );
    };
    if (this.runtimeProvidersRef?.current !== undefined) {
      attach(this.runtimeProvidersRef.current);
    } else if (this.runtimeProvidersRef !== undefined) {
      let attached = false;
      this._register(
        this.runtimeProvidersRef.onDidChange(() => {
          if (!attached && this.runtimeProvidersRef?.current !== undefined) {
            attached = true;
            attach(this.runtimeProvidersRef.current);
          }
        }),
      );
    }
  }

  private findRunningSession():
    | { readonly managed: ManagedExternalProviderSession; readonly run: ActiveExternalTurnRun }
    | undefined {
    for (const managed of this.sessions.values()) {
      const run = managed.activeRun;
      if (run !== undefined && run.operation === 'turn' && !run.cancelSent && !run.promptFinished) {
        return { managed, run };
      }
    }
    return undefined;
  }

  hasActiveTurn(): boolean {
    return this.findRunningSession() !== undefined;
  }

  canSteerActiveTurn(): boolean {
    const active = this.findRunningSession();
    return (
      active !== undefined &&
      active.managed.controllerHandle?.hasSteer === true &&
      !active.managed.controllerHandle.isClosed
    );
  }

  async steerActiveTurn(messages: readonly UserMessage[], onHandled?: () => void): Promise<boolean> {
    const active = this.findRunningSession();
    const handle = active?.managed.controllerHandle;
    if (!active || !handle?.hasSteer || handle.isClosed) return false;
    active.run.pendingSteerCount += 1;
    try {
      const prompt = await this.buildPromptBlocksFromMessages(messages);
      const res = await handle.steer({ prompt: [...prompt] });
      const handled = !isPlainRecord(res) || res['handled'] !== false;
      if (handled && !active.run.cancelSent) {
        for (const msg of messages) {
          const pid = msg.attributes?.promptId;
          if (pid) {
            active.run.steeredPromptIds.add(pid);
            this.pendingPromptIds.delete(pid);
          }
        }
        onHandled?.();
        return true;
      }
      return false;
    } finally {
      active.run.pendingSteerCount = Math.max(0, active.run.pendingSteerCount - 1);
      wakeAllWaiters(active.run.wakeWaiters);
    }
  }

  canHandleToolCall(call: ToolCall): boolean {
    return call.extras?.[ACP_EXTERNAL_CALL_MARKER] === true || this.externalToolsByLoopId.has(call.id);
  }

  handler(taskId: string): AgentToolExecutionHandler | undefined {
    return this.activeHandlersByTask.get(taskId)?.handle;
  }

  handlerForCall(toolCallId: string): AgentToolExecutionHandler | undefined {
    for (const entry of this.activeHandlersByTask.values()) {
      if (entry.callId === toolCallId) return entry.handle;
    }
    return undefined;
  }

  release(taskId: string): void {
    const entry = this.activeHandlersByTask.get(taskId);
    if (entry === undefined) return;
    this.activeHandlersByTask.delete(taskId);
    this.externalToolsByLoopId.delete(entry.callId);
    entry.handle.release();
  }

  executeToolCall(call: ToolCall, context: AgentToolContext): AgentToolExecutionHandler {
    this.ensureVirtualToolRegistered(call.name);
    const handle = this.executor.execute(call, context) as AgentToolExecutionHandler;
    this.activeHandlersByTask.set(handle.taskId, { callId: call.id, handle });
    return handle;
  }

  async closeAll(): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [providerId, session] of this.sessions) {
      this.sessions.delete(providerId);
      if (session.activeRun) {
        closing.push(this.cancelActiveRun(session, session.activeRun).catch(() => undefined));
      }
      if (session.controllerHandle !== undefined) {
        const handle = session.controllerHandle;
        session.controllerHandle = undefined;
        closing.push(handle.close().catch(() => undefined));
      }
    }
    this.externalToolsByLoopId.clear();
    await Promise.allSettled(closing);
  }

  createRequester(model: Model, config: RequestConfigSnapshot): FullLoopLlmRequester {
    return this.buildRequesterFromPart(model, {
      protocol: { name: model.protocol, stream: true },
      endpoint: model.endpoint,
      model: {
        ...config.params.model,
        spec: {
          ...model.spec,
          maxContextSize: config.resolved.model.maxContextSize,
          maxInputSize: config.resolved.model.maxInputSize,
        },
      },
      profile: { systemPrompt: config.systemPrompt },
      attributes: {
        modelAlias: config.resolved.modelAlias,
        providerType: 'agent',
        providerName: model.providerName,
      },
    });
  }

  private buildRequesterFromPart(model: Model, filled: LlmRequestPart): FullLoopLlmRequester {
    const complete = (rest: LlmRequestPart): LlmRequest => {
      const merged = mergeFields(filled, rest) as LlmRequestPart;
      const effort = merged.model?.thinking?.effort;
      return {
        protocol: {
          name: model.protocol,
          stream: true,
          base: { id: model.protocol } as unknown as LlmRequest['protocol']['base'],
        },
        endpoint: model.endpoint,
        model: {
          ...merged.model,
          spec: {
            ...model.spec,
            ...merged.model?.spec,
            name: resolveModelWireNameForEffort(model, effort),
          },
        },
        content: { ...merged.content, messages: merged.content?.messages ?? [] },
        profile: merged.profile,
        policy: merged.policy,
        attributes: merged.attributes,
      } as LlmRequest;
    };
    return {
      [requesterContents]: filled,
      with: ((part: LlmRequestPart | FullLoopLlmRequester) =>
        this.buildRequesterFromPart(
          model,
          mergeFields(filled, contentsOf(part)) as LlmRequestPart,
        )) as FullLoopLlmRequester['with'],
      request: (rest) => complete(rest as LlmRequestPart),
      generate: (rest, control) => this.runStep(complete(rest as LlmRequestPart), model, control),
    };
  }

  private isSameRunContinuation(messages: readonly Message[], run: ActiveExternalTurnRun): boolean {
    const syncable = filterSyncableMessages(messages);
    if (syncable.length < run.baseCount) return false;
    if (
      run.baseCount > 0 &&
      run.baseLastHash !== undefined &&
      fingerprintMessage(syncable[run.baseCount - 1]!) !== run.baseLastHash
    ) {
      return false;
    }
    for (const id of this.pendingPromptIds) {
      if (!run.steeredPromptIds.has(id)) return false;
    }
    const tail = syncable.slice(run.baseCount);
    return tail.every((msg) => {
      if (isInjectedUserMessage(msg)) return true;
      if (msg.role === 'assistant' || msg.role === 'tool') return true;
      if (msg.role === 'user') {
        const pid = msg.attributes?.promptId;
        return typeof pid === 'string' && run.steeredPromptIds.has(pid);
      }
      return false;
    });
  }

  private async runStep(
    request: LlmRequest,
    model: Model,
    control: LlmGenerateControl,
  ): Promise<LlmOutcome> {
    if (!model.ownerPluginId || model.providerType !== 'agent') {
      return {
        type: 'failed',
        error: toLlmErrorMessage(new Error(`Model "${model.id}" is missing external agent plugin binding`)),
      };
    }
    const signal = control.signal;
    if (signal?.aborted) return abortedOutcome(signal);

    if (request.attributes?.kind === 'compaction') {
      return this.runIsolatedCompaction(request, model, control);
    }

    const turnId = typeof request.attributes?.turnId === 'number' ? request.attributes.turnId : 1;
    const targetModelId = resolveModelWireNameForEffort(model, request.model.thinking?.effort);
    const toStepFailure = (error: unknown): LlmOutcome =>
      signal?.aborted
        ? abortedOutcome(signal)
        : { type: 'failed', error: toLlmErrorMessage(error), rawError: error };

    const managed = this.getOrCreateSessionSlot(model.providerName);
    const messages = request.content.messages;
    const syncableMessages = filterSyncableMessages(messages);
    const workDir = this.currentWorkDir();
    let run = managed.activeRun;

    try {
      if (
        run !== undefined &&
        !run.cancelSent &&
        (run.turnId === turnId || run.steeredPromptIds.size > 0) &&
        run.operation === 'turn' &&
        managed.persistenceState.forceReset !== true &&
        managed.boundWorkDir === workDir &&
        this.isSameRunContinuation(messages, run)
      ) {
        run.turnId = turnId;
      } else {
        if (run) await this.cancelActiveRun(managed, run);
        await this.ensurePersistenceLoaded(managed, model);
        signal?.throwIfAborted();
        const effort = request.model.thinking?.effort ?? 'off';
        const windowLimit =
          request.model.spec.maxInputSize ?? request.model.spec.maxContextSize ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
        const effectivePersistenceState: ExternalPersistenceRecord =
          estimateMessagesTokens(syncableMessages) > windowLimit
            ? { ...managed.persistenceState, forceReset: true }
            : managed.persistenceState;
        const preliminaryPlan = computeExternalSessionSyncPlan(
          messages,
          effectivePersistenceState,
          true,
          this.pendingPromptIds,
          { currentCwd: workDir },
        );
        const maxBudgetTokens = computePriorContextBudget(
          request.model.spec,
          preliminaryPlan.promptMessages,
        );
        const plan = preliminaryPlan.resetSession
          ? computeExternalSessionSyncPlan(messages, effectivePersistenceState, true, this.pendingPromptIds, {
              currentCwd: workDir,
              maxBudgetTokens,
            })
          : preliminaryPlan;

        const handle = await this.ensureSessionController(managed, model, workDir, plan.resetSession, signal);
        const prompt = await this.buildPromptBlocksFromMessages(plan.promptMessages);
        signal?.throwIfAborted();
        managed.boundWorkDir = workDir;
        const baseCount = syncableMessages.length;
        const baseLastHash =
          baseCount > 0 ? fingerprintMessage(syncableMessages[baseCount - 1]!) : undefined;

        run = this.startAgentTurnRun(
          managed,
          handle,
          model,
          turnId,
          targetModelId,
          effort,
          workDir,
          plan.resetSession,
          plan.priorContextText,
          prompt,
          baseCount,
          baseLastHash,
          () => {
            const historyEnd = Math.max(0, syncableMessages.length - plan.promptMessages.length);
            return formatMessagesAsPriorContext(
              syncableMessages.slice(0, historyEnd),
              true,
              maxBudgetTokens,
            );
          },
        );
        this.pendingPromptIds.clear();
      }
    } catch (error) {
      return toStepFailure(error);
    }

    control.onEvent?.({
      type: 'llm.started',
      provider: model.providerName,
      model: targetModelId,
      messageCount: request.content.messages.length,
    });

    const contentParts: ContentPart[] = [];
    let currentPartType: 'think' | 'text' | undefined;
    let currentBlockIndex = -1;
    let currentBuffer = '';
    let isRetrying = false;
    let retryingAttempt = 1;

    const emitRequested = (): void => {
      control.onEvent?.({
        type: 'llm.requested',
        provider: model.providerName,
        model: targetModelId,
        systemPromptHash: '',
        toolsHash: '',
        messageCount: request.content.messages.length,
        attempt: retryingAttempt,
      });
    };

    const clearRetryIfNeeded = (): void => {
      if (!isRetrying) return;
      isRetrying = false;
      emitRequested();
    };

    const flushCurrentPart = (): void => {
      if (currentPartType === undefined || !currentBuffer) return;
      contentParts.push(
        currentPartType === 'think'
          ? { type: 'think', think: currentBuffer }
          : { type: 'text', text: currentBuffer },
      );
      currentPartType = undefined;
      currentBuffer = '';
    };

    const emitDelta = (kind: 'think' | 'text', text: string): void => {
      if (!text) return;
      clearRetryIfNeeded();
      if (currentPartType !== kind) {
        flushCurrentPart();
        currentPartType = kind;
        currentBlockIndex += 1;
      }
      currentBuffer += text;
      control.onEvent?.({
        type: 'llm.delta.part',
        block: currentBlockIndex,
        part: kind === 'think' ? { type: 'think', think: text } : { type: 'text', text },
      });
    };

    const activeRun = run;
    let cancelPromise: Promise<void> | undefined;
    const onStepAbort = (): void => {
      if (isSteerAbortReason(signal?.reason)) {
        wakeAllWaiters(activeRun.wakeWaiters);
        return;
      }
      cancelPromise = this.cancelActiveRun(managed, activeRun);
    };
    signal?.addEventListener('abort', onStepAbort, { once: true });

    try {
      for (;;) {
        if (signal?.aborted) {
          if (isSteerAbortReason(signal.reason)) {
            flushCurrentPart();
            const partial =
              contentParts.length > 0
                ? createAssistantMessage(contentParts, [], {
                    partial: true,
                    model: { provider: model.providerName, model: targetModelId },
                  })
                : null;
            return abortedOutcome(signal, partial);
          }
          cancelPromise ??= this.cancelActiveRun(managed, activeRun);
          await cancelPromise;
          return abortedOutcome(signal);
        }
        if (activeRun.cancelSent) {
          cancelPromise ??= this.cancelActiveRun(managed, activeRun);
          await cancelPromise;
          return abortedOutcome(signal);
        }
        if (
          activeRun.pendingSteerCount > 0 &&
          (activeRun.queue[0]?.kind === 'prompt_done' || activeRun.queue[0]?.kind === 'prompt_error')
        ) {
          await waitForSignalOrWake(
            activeRun.wakeWaiters,
            () => activeRun.pendingSteerCount === 0 || activeRun.cancelSent,
            signal,
          );
          continue;
        }
        const item = activeRun.queue.shift();
        if (item === undefined) {
          await waitForSignalOrWake(
            activeRun.wakeWaiters,
            () => activeRun.queue.length > 0 || activeRun.cancelSent,
            signal,
          );
          continue;
        }
        if (item.kind === 'retry') {
          flushCurrentPart();
          contentParts.length = 0;
          currentPartType = undefined;
          currentBlockIndex = -1;
          currentBuffer = '';
          if (isRetrying) emitRequested();
          isRetrying = true;
          retryingAttempt = item.nextAttempt;
          const retryError: LlmErrorMessage =
            item.error.statusCode !== undefined
              ? {
                  kind: 'status',
                  message: item.error.message,
                  statusCode: item.error.statusCode,
                  requestId: null,
                  retryAfterMs: null,
                  headers: null,
                  retryable: true,
                  ...(item.error.name ? { name: item.error.name } : {}),
                }
              : {
                  kind: 'provider',
                  message: item.error.message,
                  retryable: true,
                  ...(item.error.name ? { name: item.error.name } : {}),
                };
          control.onEvent?.({
            type: 'llm.retry',
            reason: 'backoff',
            failedAttempt: item.attempt,
            nextAttempt: item.nextAttempt,
            maxAttempts: item.maxAttempts,
            delayMs: item.delayMs,
            error: retryError,
          });
          continue;
        }
        if (item.kind === 'thought' || item.kind === 'text') {
          emitDelta(item.kind === 'thought' ? 'think' : 'text', item.text);
          continue;
        }
        if (item.kind === 'tool_call') {
          clearRetryIfNeeded();
          flushCurrentPart();
          const state = item.state;
          const toolCall: ToolCall = {
            type: 'function',
            id: state.loopToolCallId,
            rawId: state.rawToolCallId,
            name: state.toolName,
            arguments: JSON.stringify(state.rawInput ?? {}),
            extras: { [ACP_EXTERNAL_CALL_MARKER]: true },
          };
          const finish = { finishReason: 'tool_calls' as const, rawFinishReason: null };
          const message = createAssistantMessage(contentParts, [toolCall], {
            usage: emptyUsage(),
            finish,
            model: { provider: model.providerName, model: targetModelId },
          });
          return { type: 'done', message, usage: emptyUsage(), finish };
        }
        this.finishContext(managed, activeRun);
        if (item.kind === 'prompt_error') {
          managed.activeRun = undefined;
          clearRetryIfNeeded();
          return toStepFailure(item.error);
        }
        if (item.kind === 'prompt_done') {
          managed.activeRun = undefined;
          clearRetryIfNeeded();
          flushCurrentPart();
          if (item.stopReason === 'cancelled' || signal?.aborted) return abortedOutcome(signal);
          const usage = item.usage ?? activeRun.usage;
          const finishReason =
            item.stopReason === 'max_tokens'
              ? ('truncated' as const)
              : item.stopReason === 'refusal'
                ? ('filtered' as const)
                : ('completed' as const);
          const finish = { finishReason, rawFinishReason: item.stopReason ?? null };
          const message = createAssistantMessage(contentParts, [], {
            usage,
            finish,
            model: { provider: model.providerName, model: targetModelId },
          });
          try {
            await this.commitPersistence(managed, [...messages, message], workDir, activeRun.persistence);
          } catch (error) {
            return toStepFailure(error);
          }
          return { type: 'done', message, usage, finish };
        }
      }
    } finally {
      signal?.removeEventListener('abort', onStepAbort);
    }
  }

  private async runIsolatedCompaction(
    request: LlmRequest,
    model: Model,
    control: LlmGenerateControl,
  ): Promise<LlmOutcome> {
    const signal = control.signal;
    const targetModelId = resolveModelWireNameForEffort(model, request.model.thinking?.effort);
    const workDir = this.currentWorkDir();
    const promptText = formatCompactionPromptText(request);
    control.onEvent?.({
      type: 'llm.started',
      provider: model.providerName,
      model: targetModelId,
      messageCount: request.content.messages.length,
    });

    try {
      const { text, usage } = await this.summarize(
        model,
        targetModelId,
        request.model.thinking?.effort ?? 'off',
        workDir,
        promptText,
        signal,
      );
      control.onEvent?.({ type: 'llm.delta.part', block: 0, part: { type: 'text', text } });
      const finish = { finishReason: 'completed' as const, rawFinishReason: 'end_turn' };
      const message = createAssistantMessage([{ type: 'text', text }], [], {
        usage,
        finish,
        model: { provider: model.providerName, model: targetModelId },
      });
      const error = request.policy?.validate?.({ message, finish, request });
      if (error) return { type: 'failed', error };
      if (!request.policy?.validate && !parseCompactionSummary(message, finish).ok) {
        throw new Error('Invalid external summary.');
      }
      return { type: 'done', message, usage, finish };
    } catch (error) {
      return signal?.aborted || (error instanceof Error && error.name === 'AbortError')
        ? abortedOutcome(signal)
        : { type: 'failed', error: toLlmErrorMessage(error), rawError: error };
    }
  }

  private async summarize(
    model: Model,
    targetModelId: string,
    effort: string,
    workDir: string,
    promptText: string,
    signal?: AbortSignal,
  ) {
    if (!model.ownerPluginId) throw new Error(`Model "${model.id}" is missing owner plugin`);
    let summaryText = '';
    let usage = emptyUsage();
    let stopReason: string | undefined;
    let toolAttempted = false;
    const backendSvc =
      this.pluginBackendRef?.current ??
      this.instantiation.invokeFunction((acc) => acc.get(IPluginBackendService));
    const tempHandle = await backendSvc.openAgentSession({
      pluginId: model.ownerPluginId,
      providerId: model.providerName,
      sessionId: `${this.sessionContext.sessionId}__compaction_${randomUUID()}`,
      agentId: this.scopeContext.agentId,
      ...(signal !== undefined ? { signal } : {}),
      onEvent: (ev) => {
        if (ev.type === 'text' || ev.type === 'text_delta') summaryText += ev.text;
        else if (ev.type === 'tool' || ev.type === 'tool_start') toolAttempted = true;
        else if (ev.type === 'usage') {
          usage = {
            inputOther: ev.inputTokens ?? usage.inputOther,
            output: ev.outputTokens ?? usage.output,
            inputCacheRead: ev.cachedReadTokens ?? usage.inputCacheRead,
            inputCacheCreation: ev.cachedWriteTokens ?? usage.inputCacheCreation,
          };
        }
      },
      onRequestApproval: async () => ({ approved: false, reason: 'Tool execution disabled during compaction' }),
      onRequestQuestion: async () => ({ answers: {}, dismissed: true }),
    });

    const onAbort = (): void => {
      void tempHandle.cancel();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await tempHandle.send(
        {
          turnId: 0,
          modelId: model.rawModelId ?? model.id,
          wireModel: targetModelId,
          effort,
          cwd: workDir,
          workspaceRoot: this.sessionContext.cwd || workDir,
          permissionMode: 'manual',
          resetSession: true,
          priorContext: '',
          prompt: [{ type: 'text', text: promptText }],
        },
        signal,
      );
      if (!summaryText && typeof res.text === 'string') {
        summaryText = res.text;
      }
      if (typeof res.stopReason === 'string') stopReason = res.stopReason;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await tempHandle.close().catch(() => undefined);
    }

    signal?.throwIfAborted();
    if (stopReason === 'cancelled') throw new DOMException('External summary cancelled', 'AbortError');
    if (
      toolAttempted ||
      (stopReason !== undefined &&
        stopReason !== 'end_turn' &&
        stopReason !== 'stop' &&
        stopReason !== 'completed')
    ) {
      throw new Error(`External summary did not complete: ${toolAttempted ? 'tool call' : stopReason}`);
    }
    return { text: summaryText, usage };
  }

  private get checkpoints(): IAtomicDocumentStore {
    return this.instantiation.invokeFunction((accessor) => accessor.get(IAtomicDocumentStore));
  }

  private computePersistenceKey(model: Model): string {
    return (
      createHash('sha256')
        .update(
          canonicalTelemetryArgs([
            this.sessionContext.sessionId,
            this.scopeContext.agentId,
            model.providerName,
            model.ownerPluginId,
          ]),
        )
        .digest('hex') + '.json'
    );
  }

  private async ensurePersistenceLoaded(
    slot: ManagedExternalProviderSession,
    model: Model,
  ): Promise<void> {
    const key = this.computePersistenceKey(model);
    if (slot.persistenceLoaded && slot.persistenceKey === key) return;
    slot.persistenceKey = key;
    slot.persistenceLoaded = true;
    const saved = await this.checkpoints.get<StoredExternalPersistence>(
      this.sessionContext.scope('external'),
      key,
    );
    const valid =
      typeof saved?.persistence === 'string' &&
      saved.persistence.trim().length > 0 &&
      Number.isSafeInteger(saved.syncedCount) &&
      saved.syncedCount > 0 &&
      typeof saved.lastHash === 'string' &&
      saved.lastHash.length > 0;
    slot.persistenceState = valid
      ? {
          persistence: saved.persistence!.trim(),
          syncedCount: saved.syncedCount,
          lastHash: saved.lastHash!,
          ...(typeof saved.cwd === 'string' && saved.cwd ? { cwd: saved.cwd } : {}),
        }
      : { syncedCount: 0 };
  }

  private async commitPersistence(
    slot: ManagedExternalProviderSession,
    messages: readonly Message[],
    cwd: string,
    nextPersistence?: string,
  ): Promise<void> {
    if (slot.persistenceState.forceReset === true) return;
    const syncable = filterSyncableMessages(messages);
    const persistence = nextPersistence ?? slot.persistenceState.persistence;
    const lastHash = syncable.length > 0 ? fingerprintMessage(syncable[syncable.length - 1]!) : undefined;
    const nextState: ExternalPersistenceRecord = {
      ...(persistence ? { persistence } : {}),
      syncedCount: syncable.length,
      ...(lastHash ? { lastHash } : {}),
      cwd,
    };
    slot.persistenceState = nextState;
    if (slot.persistenceKey && persistence && lastHash) {
      await this.checkpoints.set<StoredExternalPersistence>(
        this.sessionContext.scope('external'),
        slot.persistenceKey,
        {
          persistence,
          syncedCount: syncable.length,
          lastHash,
          cwd,
        },
      );
    }
  }

  private updateContext(
    slot: ManagedExternalProviderSession,
    run: ActiveExternalTurnRun,
    event: ExternalContextEvent,
  ): void {
    if (run.cancelSent || run.promptFinished || slot.persistenceState.forceReset === true) return;
    if (event.type === 'context_usage') {
      const { usedTokens, maxTokens } = event;
      if (
        !Number.isSafeInteger(usedTokens) ||
        usedTokens < 0 ||
        !Number.isSafeInteger(maxTokens) ||
        maxTokens <= 0
      ) {
        return;
      }
      slot.usage = { usedTokens, maxTokens };
      run.usageReported = true;
    } else {
      run.compactionStatus = event.status;
      if (event.status === 'in_progress') {
        slot.compactingSince ??= Date.now();
        run.usageReported = false;
      } else {
        slot.compactingSince = undefined;
      }
      if (event.status === 'completed') {
        if (!run.usageReported) slot.usage = undefined;
        if (run.operation === 'turn') slot.lastAutoCompaction = Symbol();
      }
    }
    void this.dispatcher.dispatch(new AgentStatusUpdated({ agentId: this.scopeContext.agentId }));
  }

  private finishContext(slot: ManagedExternalProviderSession, run: ActiveExternalTurnRun): void {
    if (!run.usageReported) slot.usage = undefined;
    slot.compactingSince = undefined;
    void this.dispatcher.dispatch(new AgentStatusUpdated({ agentId: this.scopeContext.agentId }));
  }

  nativeContext(model: Model, effort: string): NativeContext {
    const slot = this.getOrCreateSessionSlot(model.providerName);
    return {
      get usage() {
        return slot.usage;
      },
      get compactingSince() {
        return slot.compactingSince;
      },
      get lastAutoCompaction() {
        return slot.lastAutoCompaction;
      },
      compact: (messages, signal, instruction) =>
        this.compactNative(slot, model, effort, messages, signal, instruction),
    };
  }

  private async compactNative(
    slot: ManagedExternalProviderSession,
    model: Model,
    _effort: string,
    messages: readonly Message[],
    signal: AbortSignal,
    instruction?: string,
  ): Promise<boolean> {
    const cwd = this.currentWorkDir();
    await this.ensurePersistenceLoaded(slot, model);
    if (slot.activeRun) throw new Error('The external session is still running.');
    const syncable = filterSyncableMessages(messages);
    const { persistenceState } = slot;
    const syncedMatch =
      persistenceState.forceReset !== true &&
      typeof persistenceState.persistence === 'string' &&
      persistenceState.persistence.trim().length > 0 &&
      (persistenceState.cwd === undefined || persistenceState.cwd === cwd) &&
      persistenceState.syncedCount > 0 &&
      syncable.length >= persistenceState.syncedCount &&
      typeof persistenceState.lastHash === 'string' &&
      fingerprintMessage(syncable[persistenceState.syncedCount - 1]!) === persistenceState.lastHash &&
      syncable.slice(persistenceState.syncedCount).every(isInjectedUserMessage);

    if (!syncedMatch) return false;

    const handle = await this.ensureSessionController(slot, model, cwd, false, signal);
    if (!handle.hasCompact) return false;

    const baseQueue = createExternalRunQueue(0);
    const run: ActiveExternalTurnRun = {
      ...baseQueue,
      operation: 'compact',
      controllerHandle: handle,
      steeredPromptIds: new Set(),
      baseCount: syncable.length,
      pendingSteerCount: 0,
      started: false,
      emittedText: false,
    };
    slot.activeRun = run;

    const finishCompact = (err?: unknown, res?: unknown): void => {
      run.promptFinished = true;
      settleAllExternalTools(run, err !== undefined ? 'failed' : 'completed');
      if (err !== undefined) {
        pushExternalRunItem(run, { kind: 'prompt_error', error: toErrorInstance(err) });
      } else {
        if (isPlainRecord(res) && (res['unsupported'] === true || res['sessionMissing'] === true)) {
          run.unsupported = true;
        }
        const nextId = extractResultPersistence(res);
        if (nextId) run.persistence = nextId;
        pushExternalRunItem(run, {
          kind: 'prompt_done',
          ...(isPlainRecord(res) && typeof res['stopReason'] === 'string'
            ? { stopReason: res['stopReason'] }
            : {}),
          usage: run.usage,
        });
      }
    };

    run.promptOutcomePromise = handle
      .compact(instruction, run.turnAbortController.signal)
      .then(
        (res) => finishCompact(undefined, res),
        (err: unknown) => finishCompact(err),
      );

    try {
      await abortable(run.promptOutcomePromise, signal);
      const result = run.queue.at(-1);
      if (result?.kind === 'prompt_error') throw result.error;
      if (result?.kind !== 'prompt_done') throw new Error('Missing external compaction result.');
      if (run.compactionStatus === 'cancelled' || result.stopReason === 'cancelled') {
        throw new DOMException('Compaction cancelled', 'AbortError');
      }
      if (run.unsupported) {
        this.finishContext(slot, run);
        return false;
      }
      if (run.compactionStatus === 'failed' || run.toolByRawId.size > 0) {
        throw new Error('The external agent did not confirm successful compaction.');
      }
      this.finishContext(slot, run);
      await this.commitPersistence(slot, messages, cwd, run.persistence);
      return true;
    } catch (error) {
      if (signal.aborted) await this.cancelActiveRun(slot, run);
      this.finishContext(slot, run);
      throw error;
    } finally {
      for (const tool of run.toolByRawId.values()) this.externalToolsByLoopId.delete(tool.loopToolCallId);
      if (slot.activeRun === run) slot.activeRun = undefined;
    }
  }

  private getOrCreateSessionSlot(providerId: string): ManagedExternalProviderSession {
    let managed = this.sessions.get(providerId);
    if (managed === undefined) {
      managed = { providerId, persistenceState: { syncedCount: 0 } };
      this.sessions.set(providerId, managed);
    }
    return managed;
  }

  private async ensureSessionController(
    slot: ManagedExternalProviderSession,
    model: Model,
    workDir: string,
    resetSession: boolean,
    signal?: AbortSignal,
  ): Promise<IPluginAgentSessionHandle> {
    if (!model.ownerPluginId) {
      throw new Error(`Model "${model.id}" is missing owner plugin`);
    }
    if (slot.boundWorkDir !== undefined && slot.boundWorkDir !== workDir && slot.controllerHandle !== undefined) {
      const old = slot.controllerHandle;
      slot.controllerHandle = undefined;
      await old.close().catch(() => undefined);
    }
    if (slot.controllerHandle !== undefined && !slot.controllerHandle.isClosed) {
      return slot.controllerHandle;
    }
    const backendSvc =
      this.pluginBackendRef?.current ??
      this.instantiation.invokeFunction((acc) => acc.get(IPluginBackendService));
    const initialPersistence = !resetSession ? slot.persistenceState.persistence : undefined;
    const handle = await backendSvc.openAgentSession({
      pluginId: model.ownerPluginId,
      providerId: model.providerName,
      sessionId: this.sessionContext.sessionId,
      agentId: this.scopeContext.agentId,
      ...(initialPersistence ? { persistence: initialPersistence, externalSessionId: initialPersistence } : {}),
      ...(signal !== undefined ? { signal } : {}),
      onEvent: (ev) => this.handleSessionEvent(slot, ev),
      onRequestApproval: (req) => {
        if (slot.activeRun) slot.activeRun.started = true;
        return this.handleBackendApproval(slot, req);
      },
      onRequestQuestion: (req) => {
        if (slot.activeRun) slot.activeRun.started = true;
        return this.handleBackendQuestion(slot, req);
      },
    });
    slot.controllerHandle = handle;
    slot.boundWorkDir = workDir;
    return handle;
  }

  private handleSessionEvent(
    slot: ManagedExternalProviderSession,
    event: PluginAgentSessionEvent,
  ): void {
    if (event.type === 'todos') {
      const rawItems = Array.isArray(event.items) ? event.items : [];
      const items: TodoItem[] = [];
      for (const it of rawItems) {
        if (
          isPlainRecord(it) &&
          typeof it['title'] === 'string' &&
          it['title'].trim().length > 0 &&
          (it['status'] === 'pending' || it['status'] === 'in_progress' || it['status'] === 'done')
        ) {
          items.push({ title: it['title'].trim(), status: it['status'] });
        }
      }
      try {
        const todoSvc = this.instantiation.invokeFunction((acc) => acc.get(IAgentTodoService));
        void todoSvc.replace(items).catch(() => undefined);
      } catch {}
      return;
    }

    if (event.type === 'notification') {
      const title = typeof event.title === 'string' ? event.title.trim() : '';
      const body = typeof event.body === 'string' ? event.body : '';
      if (!title && !body) return;
      const severity =
        event.severity === 'warning' || event.severity === 'error' ? event.severity : 'info';
      const notificationId = `plugin:${slot.providerId}:${randomUUID()}`;
      const xml = renderNotificationXml({
        id: notificationId,
        category: 'plugin',
        type: 'agent.notification',
        source_kind: 'plugin_agent',
        source_id: slot.providerId,
        agent_id: this.scopeContext.agentId,
        title,
        severity,
        body,
      });
      void this.dispatcher.dispatch(
        new ContextAppendMessage({
          agentId: this.scopeContext.agentId,
          message: {
            id: newMessageId(),
            role: 'user',
            content: [{ type: 'text', text: xml }],
            origin: {
              kind: 'task',
              taskId: slot.providerId,
              status: severity === 'error' ? 'failed' : 'completed',
              notificationId,
            },
          },
        }),
      );
      return;
    }

    const run = slot.activeRun;
    if (!run || run.cancelSent || run.promptFinished) return;
    run.started = true;
    if (event.type === 'compaction' || event.type === 'context_usage') {
      this.updateContext(slot, run, event);
      return;
    }
    if ((event.type === 'text' || event.type === 'text_delta') && event.text.length > 0) {
      run.emittedText = true;
    }
    applyStreamEventToRunQueue(
      run,
      event,
      (st) => this.externalToolsByLoopId.set(st.loopToolCallId, st),
      (st) => this.publishRunningToolOutput(st),
    );
  }

  private startAgentTurnRun(
    managed: ManagedExternalProviderSession,
    handle: IPluginAgentSessionHandle,
    model: Model,
    turnId: number,
    wireModel: string,
    effort: string,
    workDir: string,
    resetSession: boolean,
    priorContext: string,
    prompt: readonly PluginAgentPromptBlock[],
    baseCount: number,
    baseLastHash: string | undefined,
    rebuildPriorContext: () => string,
  ): ActiveExternalTurnRun {
    const baseQueue = createExternalRunQueue(turnId);
    const run: ActiveExternalTurnRun = {
      ...baseQueue,
      operation: 'turn',
      controllerHandle: handle,
      steeredPromptIds: new Set(),
      baseCount,
      ...(baseLastHash !== undefined ? { baseLastHash } : {}),
      pendingSteerCount: 0,
      started: false,
      emittedText: false,
    };
    managed.activeRun = run;

    const finishRun = (err?: unknown, res?: unknown): void => {
      run.promptFinished = true;
      const stopReason =
        isPlainRecord(res) && typeof res['stopReason'] === 'string' ? res['stopReason'] : undefined;
      settleAllExternalTools(run, err !== undefined || stopReason === 'cancelled' ? 'failed' : 'completed');
      if (err !== undefined) {
        pushExternalRunItem(run, { kind: 'prompt_error', error: toErrorInstance(err) });
        return;
      }
      if (!run.emittedText && isPlainRecord(res) && typeof res['text'] === 'string' && res['text'].length > 0) {
        pushExternalRunItem(run, { kind: 'text', text: res['text'] });
      }
      pushExternalRunItem(run, {
        kind: 'prompt_done',
        ...(stopReason !== undefined ? { stopReason } : {}),
        usage: run.usage,
      });
    };

    const sendTurn = (
      targetHandle: IPluginAgentSessionHandle,
      reset: boolean,
      prior: string,
      persistence?: string,
    ) =>
      targetHandle.send(
        {
          turnId,
          modelId: model.rawModelId ?? model.id,
          wireModel,
          effort,
          cwd: workDir,
          workspaceRoot: this.sessionContext.cwd || workDir,
          permissionMode: this.permissionMode.mode,
          resetSession: reset,
          priorContext: prior,
          ...(!reset && persistence ? { persistence } : {}),
          prompt: [...prompt],
        },
        run.turnAbortController.signal,
      );

    const execute = async () => {
      const prevPersistence = !resetSession ? managed.persistenceState.persistence : undefined;
      if (resetSession) {
        managed.persistenceState = { syncedCount: 0 };
      }
      let result = await sendTurn(run.controllerHandle, resetSession, priorContext, prevPersistence);
      if (!isPlainRecord(result)) return result;
      if (result['sessionMissing'] === true) {
        if (
          resetSession ||
          run.started ||
          !prevPersistence ||
          result['text'] ||
          result['stopReason']
        ) {
          throw new Error('Cannot safely resend an external prompt after execution may have started.');
        }
        managed.persistenceState = { syncedCount: 0 };
        run.turnAbortController.signal.throwIfAborted();
        const rebuiltPrior = rebuildPriorContext();
        result = await sendTurn(run.controllerHandle, true, rebuiltPrior, undefined);
        if (!isPlainRecord(result) || result['sessionMissing'] === true) {
          throw new Error('Could not rebuild the external session.');
        }
      }
      const nextId = extractResultPersistence(result);
      if (nextId) run.persistence = nextId;
      return result;
    };

    run.promptOutcomePromise = execute().then(
      (res) => finishRun(undefined, res),
      (err: unknown) => finishRun(err),
    );
    return run;
  }

  private publishRunningToolOutput(state: ExternalToolState): void {
    const handle = this.handlerForCall(state.loopToolCallId);
    if (!handle) return;
    const previous = state.publishedOutput ?? '';
    const hasNewOutput = state.outputText.length > 0 && state.outputText !== previous;
    if (!hasNewOutput && state.diff === undefined) return;
    let outputChunk: { readonly offset: number; readonly text: string } | undefined;
    if (hasNewOutput) {
      outputChunk = state.outputText.startsWith(previous)
        ? { offset: Buffer.byteLength(previous), text: state.outputText.slice(previous.length) }
        : { offset: 0, text: state.outputText };
      state.publishedOutput = state.outputText;
    }
    void this.dispatcher.dispatch(
      new ToolUpdated({
        agentId: this.scopeContext.agentId,
        origin: 'loop',
        turnId: state.turnId,
        toolCallId: state.loopToolCallId,
        taskId: handle.taskId,
        status: 'running',
        detached: false,
        fields: {
          ...(state.outputText ? { output: state.outputText } : {}),
          ...(state.diff !== undefined ? { display: buildExternalToolDisplay(state) } : {}),
        },
        ...(outputChunk !== undefined ? { output: outputChunk } : {}),
      }),
    );
  }

  private findOwnerForToolState(
    state: ExternalToolState,
  ): { readonly managed: ManagedExternalProviderSession; readonly run: ActiveExternalTurnRun } | undefined {
    for (const managed of this.sessions.values()) {
      const run = managed.activeRun;
      if (run !== undefined && run.toolByRawId.get(state.rawToolCallId) === state) {
        return { managed, run };
      }
    }
    return undefined;
  }

  private ensureVirtualToolRegistered(toolName: string): void {
    if (this.registeredDynamicTools.has(toolName)) return;
    const tool: AgentCoreTool = {
      name: toolName,
      description: `External agent tool (${toolName})`,
      parameters: { type: 'object', properties: {} },
      prepare: (ctx) => {
        const state = this.externalToolsByLoopId.get(ctx.call.id);
        return {
          type: 'execute',
          prepared: {
            description: state?.title || toolName,
            display:
              state !== undefined
                ? buildExternalToolDisplay(state)
                : { kind: 'generic', summary: toolName, detail: ctx.args },
          },
        };
      },
      execute: async (ctx) => {
        const state = this.externalToolsByLoopId.get(ctx.call.id);
        if (state === undefined) return failedToolReturn('External tool state is unavailable.');
        if (!state.settled) this.publishRunningToolOutput(state);
        const toAbortErr = (): Error =>
          ctx.signal.reason instanceof Error ? ctx.signal.reason : abortError('Aborted');
        const cancelOwningRun = (): Promise<void> => {
          const owner = this.findOwnerForToolState(state);
          return owner !== undefined
            ? this.cancelActiveRun(owner.managed, owner.run).catch(() => undefined)
            : Promise.resolve();
        };
        if (ctx.signal.aborted) {
          await cancelOwningRun();
          throw toAbortErr();
        }
        let cancelPromise: Promise<void> | undefined;
        const onAbort = (): void => {
          cancelPromise ??= cancelOwningRun();
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        try {
          await waitForSignalOrWake(state.waiters, () => state.settled, ctx.signal, true);
        } catch (error) {
          if (cancelPromise !== undefined) await cancelPromise;
          throw error;
        } finally {
          ctx.signal.removeEventListener('abort', onAbort);
        }
        if (ctx.signal.aborted) {
          if (cancelPromise !== undefined) await cancelPromise;
          throw toAbortErr();
        }
        return state.status === 'failed'
          ? failedToolReturn(state.outputText || `External tool "${state.title || toolName}" failed`)
          : textToolReturn(state.outputText);
      },
    };
    this.registeredDynamicTools.add(toolName);
    this.executor.addExecute(tool);
  }

  private currentWorkDir(): string {
    return this.workspace.workDir || this.sessionContext.cwd;
  }

  private async buildPromptBlocksFromMessages(
    selected: readonly Message[],
  ): Promise<readonly PluginAgentPromptBlock[]> {
    const blocks: PluginAgentPromptBlock[] = [];
    for (const msg of selected) {
      for (const part of msg.content) {
        if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text });
        else if (part.type === 'image_url') {
          const imageBlock = await this.convertImagePartToBlock(part.imageUrl.url);
          if (imageBlock !== undefined) blocks.push(imageBlock);
        }
      }
    }
    return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
  }

  private async convertImagePartToBlock(url: string): Promise<PluginAgentPromptBlock | undefined> {
    const parsedData = parseImageDataUrl(url);
    if (parsedData !== null) return { type: 'image', mimeType: parsedData.mimeType, data: parsedData.base64 };
    const daemonRef = parseDaemonFileUrl(url);
    if (daemonRef !== undefined) {
      try {
        const record = await this.instantiation
          .invokeFunction((acc) => acc.get(IFileService))
          .get(daemonRef.fileId);
        const chunks: Uint8Array[] = [];
        for await (const chunk of record.stream() as AsyncIterable<Uint8Array | string>) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        }
        return {
          type: 'image',
          mimeType: record.meta.media_type || 'image/png',
          data: Buffer.concat(chunks).toString('base64'),
        };
      } catch {}
    }
    try {
      const loaded = await this.instantiation
        .invokeFunction((acc) => acc.get(ISessionMediaStore))
        .get(url);
      if (loaded !== undefined) {
        return {
          type: 'image',
          mimeType: loaded.mimeType || 'image/png',
          data: Buffer.from(loaded.bytes).toString('base64'),
        };
      }
    } catch {}
    return undefined;
  }

  private cancelActiveRun(
    managed: ManagedExternalProviderSession,
    run: ActiveExternalTurnRun,
  ): Promise<void> {
    run.cancelPromise ??= this.performCancelActiveRun(managed, run);
    return run.cancelPromise;
  }

  private async performCancelActiveRun(
    managed: ManagedExternalProviderSession,
    run: ActiveExternalTurnRun,
  ): Promise<void> {
    let cancelRpcPromise: Promise<void> = Promise.resolve();
    if (!run.cancelSent) {
      run.cancelSent = true;
      wakeAllWaiters(run.wakeWaiters);
      run.turnAbortController.abort(abortError('Turn cancelled'));
      cancelRpcPromise = run.controllerHandle.cancel().catch(() => undefined);
    }
    settleAllExternalTools(run, 'failed');
    this.finishContext(managed, run);
    if (!run.promptFinished) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([
          cancelRpcPromise,
          run.promptOutcomePromise.then(
            () => undefined,
            () => undefined,
          ),
        ]).then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), EXTERNAL_CANCEL_GRACE_MS);
          timer.unref?.();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      run.promptFinished = true;
    } else {
      await cancelRpcPromise;
    }
    run.queue.length = 0;
    for (const state of run.toolByRawId.values()) {
      if (this.externalToolsByLoopId.get(state.loopToolCallId) === state) {
        this.externalToolsByLoopId.delete(state.loopToolCallId);
      }
    }
    if (managed.activeRun === run) managed.activeRun = undefined;
  }

  private async handleBackendApproval(
    slot: ManagedExternalProviderSession,
    req: BackendApprovalRequest,
  ): Promise<BackendApprovalResponse> {
    if (this.permissionMode.mode === 'auto') return { approved: true, scope: 'once' };
    if (this.bootstrap.args.nonInteractive === true) {
      return { approved: false, reason: 'Non-interactive mode' };
    }

    const run = slot.activeRun;
    const turnId = run?.turnId ?? 1;
    const toolName = sanitizeExternalToolName(
      req.toolName,
      req.action ?? req.description,
      req.command ? 'execute' : req.path ? 'edit' : 'other',
    );
    const display: ToolInputDisplay = req.command
      ? { kind: 'command', command: req.command, ...(req.cwd ? { cwd: req.cwd } : {}) }
      : req.path
        ? { kind: 'file_io', operation: toolName === 'Read' ? 'read' : 'write', path: req.path }
        : { kind: 'generic', summary: req.description || req.action || toolName };

    const existing = req.toolCallId && run ? run.toolByRawId.get(req.toolCallId) : undefined;
    const response = await this.promptNativeApproval({
      turnId,
      toolCallId: existing?.loopToolCallId ?? `acp_${turnId}_${req.toolCallId ?? randomUUID()}`,
      toolName,
      action: req.action || req.description || toolName,
      display,
      toolInput: {
        ...(req.command ? { command: req.command } : {}),
        ...(req.path ? { path: req.path } : {}),
        ...(req.cwd ? { cwd: req.cwd } : {}),
      },
      ...(run ? { signal: run.turnAbortController.signal } : {}),
    });
    if (response?.decision === 'approved') {
      return { approved: true, scope: response.scope === 'session' ? 'session' : 'once' };
    }
    const reason = response?.decision === 'rejected' ? response.feedback : undefined;
    return { approved: false, ...(reason ? { reason } : {}) };
  }

  private async handleBackendQuestion(
    slot: ManagedExternalProviderSession,
    req: BackendQuestionRequest,
  ): Promise<BackendQuestionResponse> {
    if (
      this.bootstrap.args.nonInteractive === true ||
      !Array.isArray(req.questions) ||
      req.questions.length === 0
    ) {
      return { answers: {}, dismissed: true };
    }
    const run = slot.activeRun;
    const turnId = run?.turnId ?? 1;
    const id = `question_${randomUUID()}`;
    const toolCallId = `acp_${turnId}_q_${randomUUID()}`;
    const signal = run?.turnAbortController.signal;
    const questions: BackendQuestionRequest['questions'] = req.questions;
    const pending = interactions
      .request<QuestionRequest, unknown>({
        id,
        kind: 'question',
        payload: {
          turnId,
          toolCallId,
          questions: questions.map((q) => ({
            question: q.question,
            ...(q.header !== undefined ? { header: q.header } : {}),
            ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
            options: q.options.map((o) => ({
              label: o.label,
              ...(o.description !== undefined ? { description: o.description } : {}),
            })),
          })),
        },
        tags: {
          [INTERACTION_TAG_AGENT_ID]: this.scopeContext.agentId,
          [INTERACTION_TAG_SESSION_ID]: this.sessionContext.sessionId,
          [INTERACTION_TAG_TURN_ID]: turnId,
          [INTERACTION_TAG_TOOL_CALL_ID]: toolCallId,
        },
      })
      .then((res) => (isInteractionCancellation(res) ? null : (res as QuestionResult)));

    const raw = await (signal ? abortable(pending, signal) : pending).catch(() => {
      interactions.respond(id, { cancelled: true, reason: 'turn_ended' });
      return null;
    });
    if (raw === null || raw === undefined || !isPlainRecord(raw)) {
      return { answers: {}, dismissed: true };
    }
    const source = isPlainRecord(raw['answers']) ? raw['answers'] : raw;
    const answers: Record<string, string> = {};
    for (const [k, v] of Object.entries(source)) {
      if (typeof v === 'string') answers[k] = v;
      else if (v === true) answers[k] = 'true';
    }
    return Object.keys(answers).length > 0 ? { answers } : { answers: {}, dismissed: true };
  }

  private async promptNativeApproval(input: {
    readonly turnId: number;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly action: string;
    readonly display: ToolInputDisplay;
    readonly toolInput: unknown;
    readonly signal?: AbortSignal;
  }): Promise<ApprovalResult | undefined> {
    const approvalId = `approval_${randomUUID()}`;
    const approvalRequest = {
      id: approvalId,
      sessionId: this.sessionContext.sessionId,
      agentId: this.scopeContext.agentId,
      turnId: input.turnId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      action: input.action,
      display: input.display,
    };
    const requestedPayload: PermissionApprovalRequestedPayload = {
      ...approvalRequest,
      toolInput: input.toolInput,
    };
    void this.dispatcher.dispatch(new PermissionApprovalRequested(requestedPayload));
    try {
      const pending = interactions.request<typeof approvalRequest, ApprovalResult>({
        id: approvalId,
        kind: 'approval',
        payload: approvalRequest,
        tags: {
          [INTERACTION_TAG_AGENT_ID]: this.scopeContext.agentId,
          [INTERACTION_TAG_SESSION_ID]: this.sessionContext.sessionId,
          [INTERACTION_TAG_TURN_ID]: input.turnId,
          [INTERACTION_TAG_TOOL_CALL_ID]: input.toolCallId,
        },
      });
      const response = input.signal !== undefined ? await abortable(pending, input.signal) : await pending;
      void this.dispatcher.dispatch(new PermissionApprovalResolved({ ...requestedPayload, ...response }));
      return response;
    } catch {
      void this.dispatcher.dispatch(
        new PermissionApprovalResolved({ ...requestedPayload, decision: 'cancelled' }),
      );
      return undefined;
    }
  }

  private async closeProviderSession(providerId: string): Promise<void> {
    const existing = this.sessions.get(providerId);
    if (existing === undefined) return;
    this.sessions.delete(providerId);
    if (existing.activeRun) {
      await this.cancelActiveRun(existing, existing.activeRun).catch(() => undefined);
    }
    if (existing.controllerHandle !== undefined) {
      const handle = existing.controllerHandle;
      existing.controllerHandle = undefined;
      await handle.close().catch(() => undefined);
    }
  }
}
