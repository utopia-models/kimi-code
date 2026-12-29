import { createHash, randomUUID } from 'node:crypto';

import { estimateMessagesTokens } from '@moonshot-ai/core/llm/context-usage';
import { createAssistantMessage, type ContentPart, type Message, type ToolCall } from '@moonshot-ai/core/llm/message';
import { toLlmErrorMessage } from '@moonshot-ai/core/llm/protocol/errors';
import type { LlmRequest } from '@moonshot-ai/core/llm/request';
import { contentsOf, mergeFields, requesterContents, type LlmRequestPart } from '@moonshot-ai/core/llm/requester';
import type { LlmOutcome } from '@moonshot-ai/core/llm/response';
import { emptyUsage, type TokenUsage } from '@moonshot-ai/core/llm/usage';
import type { FullLoopLlmRequester } from '@moonshot-ai/core/loop/request';
import { ToolExecutor } from '@moonshot-ai/core/tool/tool-executor';

import { createDecorator, IInstantiationService, ref, type LiveRef, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { abortable, abortError, userCancellationReason } from '#/_base/utils/abort';
import { canonicalTelemetryArgs, isPlainRecord } from '#/_base/utils/canonical-args';
import { onCoreLoopEvent } from '#/agent/loop/coreLoopEvent';
import type { NativeContext } from '#/agent/loop/loop';
import type { RequestConfigSnapshot } from '#/agent/loop/requesterContract';
import { parseImageDataUrl } from '#/agent/media/image-format-policy';
import { parseDaemonFileUrl } from '#/agent/media/mediaRef';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { ContextApplyCompaction } from '#/agent/contextMemory/contextEvents';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { PermissionApprovalRequested, PermissionApprovalResolved, type PermissionApprovalRequestedPayload } from '#/agent/toolApproval/toolApprovalService';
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
  type ExternalContextEvent,
  type BackendApprovalRequest,
  type BackendApprovalResponse,
  type BackendQuestionRequest,
  type BackendQuestionResponse,
} from '#/features/plugin/app/pluginBackendService';
import { IPluginRuntimeProviderService } from '#/features/plugin/app/runtimeProviders';
import type { Model } from '#/features/providerCatalog/catalog/model/catalog';
import type { AcpProviderTransportConfig, BackendProviderTransportConfig } from '#/features/providerCatalog/catalog/provider/provider';
import { resolveModelWireNameForEffort } from '#/features/providerCatalog/catalog/providerCatalogService';
import { interactions } from '#/human/interaction/facade';
import {
  INTERACTION_TAG_AGENT_ID,
  INTERACTION_TAG_SESSION_ID,
  INTERACTION_TAG_TOOL_CALL_ID,
  INTERACTION_TAG_TURN_ID,
  isInteractionCancellation,
} from '#/human/interaction/interaction';
import { AgentStatusUpdated } from '#/features/usage/agent/usageEvents';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import type { ToolInputDisplay } from '#/tool/toolInputDisplay';

import {
  AcpJsonRpcError,
  AcpStdioConnection,
  buildScrubbedProcessEnv,
  type AcpClientCallbacks,
  type AcpContentBlock,
  type AcpInitializeResult,
  type AcpPermissionOption,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionNewResult,
  type AcpSessionUpdatePayload,
  type AcpToolCallContent,
} from './acpStdioClient';
import {
  applyStreamEventToRunQueue,
  buildExternalToolDisplay,
  computeExternalSessionSyncPlan,
  createExternalRunQueue,
  formatMessagesAsPriorContext,
  prefixIntact,
  syncBoundary,
  isInjectedUserMessage,
  pushExternalRunItem,
  sanitizeExternalToolName,
  settleAllExternalTools,
  waitForSignalOrWake,
  wakeAllWaiters,
  type ExternalHarnessRunQueue,
  type ExternalSyncBoundary,
  type ExternalToolState,
} from './externalHarnessProjector';
import { fitHandoff, readSummary } from './externalHandoff';

type LlmGenerateControl = Parameters<FullLoopLlmRequester['generate']>[1];

const ACP_CANCEL_GRACE_MS = 1_200;
const ACP_EXTERNAL_CALL_MARKER = '__acpExternal';

export interface IAcpTurnRunnerService {
  readonly _serviceBrand: undefined;
  createRequester(model: Model, config: RequestConfigSnapshot): FullLoopLlmRequester;
  nativeContext?(model: Model, effort: string): NativeContext;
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
  readonly kind: 'acp' | 'backend';
  readonly operation: 'turn' | 'compact';
  compactionId?: string;
  compactionStatus?: string;
  unsupported?: boolean;
  compacted?: boolean;
  externalSessionId?: string;
  usageReported?: boolean;
  readonly acpSessionId?: string;
  readonly connection?: AcpStdioConnection;
}

interface ExternalCheckpoint {
  readonly externalSessionId?: string;
  readonly submitted?: ExternalSyncBoundary;
  readonly syncState: ExternalSyncBoundary;
  readonly usage?: NativeContext['usage'];
}

interface ManagedExternalProviderSession {
  readonly providerId: string;
  connection?: AcpStdioConnection;
  externalSessionId?: string;
  boundWorkDir?: string;
  currentModelId?: string;
  agentCapabilities?: AcpInitializeResult['agentCapabilities'];
  syncState: ExternalSyncBoundary;
  activeRun?: ActiveExternalTurnRun;
  needsHistoryResync?: boolean;
  checkpointKey?: string;
  submitted?: ExternalSyncBoundary;
  native?: boolean;
  usage?: NativeContext['usage'];
  compactingSince?: number;
  lastAutoCompaction?: symbol;
  compactCommand?: boolean;
  pendingCommands?: Map<string, boolean>;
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

function abortedOutcome(signal?: AbortSignal): LlmOutcome {
  return { type: 'aborted', message: null, usage: undefined, reason: signal?.reason ?? userCancellationReason() };
}

function selectedOrCancelled(optionId: string | undefined): AcpRequestPermissionResult {
  return optionId !== undefined ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } };
}

function extractUpdateChunkText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(extractUpdateChunkText).join('');
  if (!isPlainRecord(content)) return '';
  if (typeof content['text'] === 'string') return content['text'];
  return isPlainRecord(content['content']) && typeof content['content']['text'] === 'string' ? content['content']['text'] : '';
}

function extractAcpToolOutputText(contents: readonly AcpToolCallContent[], rawOutput: unknown, connection: AcpStdioConnection): string {
  const parts: string[] = [];
  for (const item of contents) {
    if (item.type === 'content' && item.content?.text) parts.push(item.content.text);
    else if (item.type === 'diff') parts.push(`Updated ${item.path}`);
    else if (item.type === 'terminal') {
      const snap = connection.terminalOutputSnapshot(item.terminalId);
      if (snap) parts.push(snap);
    }
  }
  if (parts.length > 0) return parts.join('\n');
  if (typeof rawOutput === 'string') return rawOutput;
  if (rawOutput !== undefined && rawOutput !== null) {
    try { return JSON.stringify(rawOutput); } catch { return '[unserializable output]'; }
  }
  return '';
}

function acpUsageToTokenUsage(usage: AcpPromptResult['usage']): TokenUsage {
  if (usage === undefined) return emptyUsage();
  return {
    inputOther: usage.inputTokens ?? 0,
    output: usage.outputTokens ?? 0,
    inputCacheRead: usage.cachedReadTokens ?? 0,
    inputCacheCreation: usage.cachedWriteTokens ?? 0,
  };
}

function pickPermissionOptionId(options: readonly AcpPermissionOption[], preferredKinds: readonly string[]): string | undefined {
  for (const kind of preferredKinds) {
    const hit = options.find((opt) => opt.kind === kind);
    if (hit !== undefined) return hit.optionId;
  }
  return undefined;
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
  const messages = request.content.messages;
  const last = messages.findLastIndex((message) => message.role === 'user');
  const instruction = messages[last]?.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n') ?? '';
  const system = request.profile?.systemPrompt?.trim();
  const transcript = messages.filter((msg, index) => index !== last && !isInjectedUserMessage(msg)).map(formatCompactionMessage);
  if (system) transcript.unshift(`[System Instructions]\n${system}`);
  return [
    COMPACTION_ONLY_TASK_CONSTRAINT,
    instruction,
    `<conversation_transcript>\n${transcript.filter(Boolean).join('\n\n')}\n</conversation_transcript>`,
    instruction,
  ].filter(Boolean).join('\n\n');
}

export class AcpTurnRunnerService extends Service implements IAcpTurnRunnerService {
  declare readonly _serviceBrand: undefined;

  private readonly sessions = new Map<string, ManagedExternalProviderSession>();
  private readonly externalToolsByLoopId = new Map<string, ExternalToolState>();
  private readonly activeHandlersByTask = new Map<string, { readonly callId: string; readonly handle: AgentToolExecutionHandler }>();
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
    @ref(IPluginRuntimeProviderService) private readonly runtimeProvidersRef?: LiveRef<IPluginRuntimeProviderService>,
    @ref(IPluginBackendService) private readonly pluginBackendRef?: LiveRef<IPluginBackendService>,
  ) {
    super();
    this._register({ dispose: () => void this.closeAll() });
    this._register(onCoreLoopEvent(this.eventBus, 'message.appended', (event, envelope) => {
      if (envelope.agentId !== this.scopeContext.agentId || !event.promptId || event.message?.role !== 'user') return;
      if (!isInjectedUserMessage(event.message)) this.pendingPromptIds.add(event.promptId);
    }));
    this._register(onCoreLoopEvent(this.eventBus, 'turn.ended', (event, envelope) => {
      if (envelope.agentId === this.scopeContext.agentId && event.stopReason !== 'prompt_only') this.pendingPromptIds.clear();
    }));
    const markHistoryResync = (): void => {
      for (const slot of this.sessions.values()) {
        if (slot.activeRun) void this.cancelActiveRun(slot, slot.activeRun);
        slot.needsHistoryResync = true;
        slot.submitted = undefined;
        slot.usage = undefined;
        slot.compactingSince = undefined;
        slot.syncState = { ...slot.syncState, forceReset: true };
      }
    };
    this._register(
      this.eventBus.subscribe('context.undone', (event) => {
        if ((event as unknown as { readonly agentId?: string }).agentId === this.scopeContext.agentId) {
          markHistoryResync();
        }
      }),
    );
    this._register(
      this.eventBus.subscribe(ContextApplyCompaction, (event) => {
        if (event.agentId === this.scopeContext.agentId) markHistoryResync();
      }),
    );
    const attach = (svc: IPluginRuntimeProviderService): void => {
      this._register(svc.onDidRemoveProviders(({ providerIds }) => providerIds.forEach((id) => this.closeProviderSession(id))));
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
      session.activeRun?.turnAbortController.abort(abortError('ACP runner closed'));
      if (session.connection !== undefined) closing.push(session.connection.close());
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
        providerType: model.backendTransport !== undefined ? 'backend' : 'acp',
        providerName: model.providerName,
      },
    });
  }

  private buildRequesterFromPart(
    model: Model,
    filled: LlmRequestPart,
  ): FullLoopLlmRequester {
    const complete = (rest: LlmRequestPart): LlmRequest => {
      const merged = mergeFields(filled, rest) as LlmRequestPart;
      const effort = merged.model?.thinking?.effort;
      return {
        protocol: { name: model.protocol, stream: true, base: { id: model.protocol } as unknown as LlmRequest['protocol']['base'] },
        endpoint: model.endpoint,
        model: {
          ...merged.model,
          spec: { ...model.spec, ...merged.model?.spec, name: resolveModelWireNameForEffort(model, effort) },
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
        this.buildRequesterFromPart(model, mergeFields(filled, contentsOf(part)) as LlmRequestPart)) as FullLoopLlmRequester['with'],
      request: (rest) => complete(rest as LlmRequestPart),
      generate: (rest, control) => this.runStep(complete(rest as LlmRequestPart), model, control),
    };
  }

  private async runStep(request: LlmRequest, model: Model, control: LlmGenerateControl): Promise<LlmOutcome> {
    if (model.acpTransport === undefined && model.backendTransport === undefined) {
      return { type: 'failed', error: toLlmErrorMessage(new Error(`Model "${model.id}" is missing external harness transport`)) };
    }
    const signal = control.signal;
    if (signal?.aborted) return abortedOutcome(signal);

    if (request.attributes?.kind === 'compaction') {
      return this.runIsolatedCompaction(request, model, control);
    }

    const turnId = typeof request.attributes?.turnId === 'number' ? request.attributes.turnId : 1;
    const targetModelId = resolveModelWireNameForEffort(model, request.model.thinking?.effort);
    const toStepFailure = (error: unknown): LlmOutcome =>
      signal?.aborted ? abortedOutcome(signal) : { type: 'failed', error: toLlmErrorMessage(error), rawError: error };

    const managed = this.getOrCreateSessionSlot(model.providerName);
    const messages = request.content.messages;
    const workDir = this.currentWorkDir();
    let run = managed.activeRun;
    try {
      if (run === undefined || run.turnId !== turnId || this.pendingPromptIds.size > 0 || managed.needsHistoryResync ||
          managed.boundWorkDir !== workDir || !prefixIntact(messages, managed.syncState)) {
        if (run) await this.cancelActiveRun(managed, run);
        await this.restoreBoundary(managed, model, workDir);
        signal?.throwIfAborted();
        const effort = request.model.thinking?.effort ?? 'off';
        if (managed.submitted && prefixIntact(messages, managed.submitted) &&
            messages.slice(managed.submitted.count).every(isInjectedUserMessage)) {
          throw new Error('This external prompt was already submitted. Check the previous turn before sending a new message.');
        }
        const boundary = managed.syncState;
        const limit = request.model.spec.maxInputSize ?? request.model.spec.maxContextSize;
        const shrinking = model.nativeContext && limit && boundary.inputLimit && limit < boundary.inputLimit;
        const tooLarge = shrinking && (managed.usage?.usedTokens ?? estimateMessagesTokens(messages.slice(0, boundary.count))) +
          estimateMessagesTokens(messages.slice(boundary.count)) > limit;
        const planFor = (state: ExternalSyncBoundary) => computeExternalSessionSyncPlan(messages, state, model.nativeContext, this.pendingPromptIds);
        let plan = planFor(tooLarge ? { count: 0, forceReset: true } : boundary);
        if (model.acpTransport) {
          const resumed = await this.ensureAcpConnection(managed, model.acpTransport, workDir, plan.resetSession, signal);
          if (!resumed && !plan.resetSession) plan = planFor(managed.syncState);
          if (targetModelId && managed.currentModelId !== targetModelId) {
            await this.setAcpSessionModel(managed.connection!, managed.externalSessionId!, targetModelId, signal);
            managed.currentModelId = targetModelId;
          }
        }
        const prompt = await this.buildPromptBlocksFromMessages(plan.promptMessages);
        const prepare = (text: string, usage?: NativeContext['usage']) =>
          this.prepareHandoff({ ...model, spec: request.model.spec }, text, plan.promptMessages, targetModelId, effort, signal, usage);
        const priorContextText = await prepare(plan.priorContextText, plan.resetSession ? undefined : managed.usage);
        managed.submitted = syncBoundary(messages);
        if (managed.checkpointKey) {
          await this.checkpoints.set<ExternalCheckpoint>(this.sessionContext.scope('external'), managed.checkpointKey, {
            submitted: managed.submitted, syncState: { count: 0, forceReset: true },
          });
        }
        signal?.throwIfAborted();
        managed.boundWorkDir = workDir;
        managed.needsHistoryResync = false;
        managed.syncState = { ...managed.submitted, forceReset: true };
        run = model.backendTransport
          ? this.startBackendRun(managed, model, model.backendTransport, turnId, targetModelId, effort, workDir,
              plan.resetSession, priorContextText, prompt, 'turn', () => {
                const history = messages.filter((message) => !isInjectedUserMessage(message));
                return prepare(formatMessagesAsPriorContext(history.slice(0, -plan.promptMessages.length), true));
              })
          : this.startAcpPromptRun(managed, turnId, priorContextText ? [{ type: 'text', text: priorContextText }, ...prompt] : prompt);
        this.pendingPromptIds.clear();
        managed.activeRun = run;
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

    const flushCurrentPart = (): void => {
      if (currentPartType === undefined || !currentBuffer) return;
      contentParts.push(currentPartType === 'think' ? { type: 'think', think: currentBuffer } : { type: 'text', text: currentBuffer });
      currentPartType = undefined;
      currentBuffer = '';
    };

    const emitDelta = (kind: 'think' | 'text', text: string): void => {
      if (!text) return;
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
      cancelPromise = this.cancelActiveRun(managed, activeRun);
    };
    signal?.addEventListener('abort', onStepAbort, { once: true });

    try {
      for (;;) {
        if (signal?.aborted || activeRun.cancelSent) {
          cancelPromise ??= this.cancelActiveRun(managed, activeRun);
          await cancelPromise;
          return abortedOutcome(signal);
        }
        const item = activeRun.queue.shift();
        if (item === undefined) {
          await waitForSignalOrWake(activeRun.wakeWaiters, () => activeRun.queue.length > 0 || activeRun.cancelSent, signal);
          continue;
        }
        if (item.kind === 'thought' || item.kind === 'text') {
          emitDelta(item.kind === 'thought' ? 'think' : 'text', item.text);
          continue;
        }
        if (item.kind === 'tool_call') {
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
          managed.syncState = { ...syncBoundary([...messages, message]), forceReset: true };
          return { type: 'done', message, usage: emptyUsage(), finish };
        }
        this.finishContext(managed, activeRun);
        if (item.kind === 'prompt_error') {
          managed.activeRun = undefined;
          return toStepFailure(item.error);
        }
        if (item.kind === 'prompt_done') {
          managed.activeRun = undefined;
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
            await this.commitBoundary(managed, [...messages, message], activeRun.externalSessionId,
              request.model.spec.maxInputSize ?? request.model.spec.maxContextSize);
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

  private spawnAcpTransportConnection(
    transport: AcpProviderTransportConfig,
    workDir: string,
    callbacks: AcpClientCallbacks,
  ): AcpStdioConnection {
    return new AcpStdioConnection({
      command: transport.command,
      ...(transport.args !== undefined ? { args: transport.args } : {}),
      cwd: transport.cwd ?? workDir,
      env: buildScrubbedProcessEnv(process.env, transport.scrubEnv, transport.env),
      callbacks,
    });
  }

  private async runIsolatedCompaction(request: LlmRequest, model: Model, control: LlmGenerateControl): Promise<LlmOutcome> {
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
      const { text, usage } = await this.summarize(model, targetModelId, request.model.thinking?.effort ?? 'off', workDir, promptText, signal);
      control.onEvent?.({ type: 'llm.delta.part', block: 0, part: { type: 'text', text } });
      const finish = { finishReason: 'completed' as const, rawFinishReason: 'end_turn' };
      const message = createAssistantMessage([{ type: 'text', text }], [], {
        usage, finish, model: { provider: model.providerName, model: targetModelId },
      });
      const error = request.policy?.validate?.({ message, finish, request });
      if (error) return { type: 'failed', error };
      if (!request.policy?.validate && !parseCompactionSummary(message, finish).ok) throw new Error('Invalid external summary.');
      return { type: 'done', message, usage, finish };
    } catch (error) {
      return signal?.aborted || (error instanceof Error && error.name === 'AbortError')
        ? abortedOutcome(signal) : { type: 'failed', error: toLlmErrorMessage(error), rawError: error };
    }
  }

  private async summarize(model: Model, targetModelId: string, effort: string, workDir: string, promptText: string, signal?: AbortSignal) {
    let summaryText = '';
    let usage = emptyUsage();
    let stopReason: string | undefined;
    let toolAttempted = false;
    if (model.backendTransport !== undefined) {
      const backendSvc = this.pluginBackendRef?.current ?? this.instantiation.invokeFunction((acc) => acc.get(IPluginBackendService));
      const res = await backendSvc.streamCall({
        pluginId: model.backendTransport.pluginId,
        method: model.backendTransport.method,
        hasArgs: true,
        sessionId: this.sessionContext.sessionId,
        ...(signal !== undefined ? { signal } : {}),
        args: {
          sessionId: `${this.sessionContext.sessionId}__compaction_${randomUUID()}`,
          turnId: 0,
          providerId: model.providerName,
          modelId: model.rawModelId ?? model.id,
          wireModel: targetModelId,
          effort,
          ...(model.nativeContext ? { operation: 'turn' } : {}),
          cwd: workDir,
          workspaceRoot: this.sessionContext.cwd || workDir,
          permissionMode: 'manual',
          resetSession: true,
          priorContextText: '',
          prompt: [{ type: 'text', text: promptText }],
          params: model.backendTransport.params ?? {},
        },
        onEvent: (ev) => {
          if (ev.type === 'text_delta') summaryText += ev.text;
          else if (ev.type === 'tool_start') toolAttempted = true;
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
      if (!summaryText && isPlainRecord(res) && typeof res['text'] === 'string') {
        summaryText = res['text'];
      }
      if (isPlainRecord(res) && typeof res['stopReason'] === 'string') stopReason = res['stopReason'];
    } else {
      const tempConn = this.spawnAcpTransportConnection(model.acpTransport!, workDir, {
        onSessionUpdate: (payload) => {
          if (payload.update.sessionUpdate === 'tool_call') toolAttempted = true;
          if (payload.update.sessionUpdate === 'agent_message_chunk') {
            summaryText += extractUpdateChunkText(payload.update.content);
          }
        },
        onRequestPermission: async (params) => selectedOrCancelled(pickPermissionOptionId(params.options, ['reject_once'])),
        authorizeWorkspaceWrite: async () => false,
        authorizeTerminalCommand: async () => false,
        getWorkspaceRoots: () => ({ workDir, additionalDirs: this.workspace.additionalDirs }),
      });
      try {
        await tempConn.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'kimi-code', version: '1.0.0' } }, signal);
        const created = await tempConn.request<AcpSessionNewResult>('session/new', { cwd: workDir, mcpServers: [] }, signal);
        if (!created?.sessionId) throw new Error('ACP compaction session/new did not return a sessionId');
        if (targetModelId) await this.setAcpSessionModel(tempConn, created.sessionId, targetModelId, signal);
        const onAbort = (): void => tempConn.notify('session/cancel', { sessionId: created.sessionId });
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const promptRes = await tempConn.request<AcpPromptResult>('session/prompt', {
            sessionId: created.sessionId,
            prompt: [{ type: 'text', text: promptText }],
          }, signal);
          stopReason = promptRes?.stopReason;
          usage = acpUsageToTokenUsage(promptRes?.usage);
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
      } finally {
        await tempConn.close().catch(() => undefined);
      }
    }
    signal?.throwIfAborted();
    if (stopReason === 'cancelled') throw new DOMException('External summary cancelled', 'AbortError');
    if (toolAttempted || (stopReason !== undefined && stopReason !== 'end_turn' && stopReason !== 'stop' && stopReason !== 'completed')) {
      throw new Error(`External summary did not complete: ${toolAttempted ? 'tool call' : stopReason}`);
    }
    return { text: summaryText, usage };
  }

  private async prepareHandoff(model: Model, text: string, prompt: readonly Message[], wireModel: string, effort: string, signal?: AbortSignal, usage?: NativeContext['usage']): Promise<string> {
    const configured = model.spec.maxInputSize ?? model.spec.maxContextSize;
    const limit = usage ? Math.min(configured ?? usage.maxTokens, usage.maxTokens) : configured;
    if (!model.nativeContext || !limit || !text) return text;
    return fitHandoff(text, limit, estimateMessagesTokens(prompt), async (input) => {
      signal?.throwIfAborted();
      const result = await this.summarize(model, wireModel, effort, this.currentWorkDir(), input, signal);
      return readSummary(result.text);
    }, usage?.usedTokens);
  }

  private get checkpoints(): IAtomicDocumentStore {
    return this.instantiation.invokeFunction((accessor) => accessor.get(IAtomicDocumentStore));
  }

  private async restoreBoundary(slot: ManagedExternalProviderSession, model: Model, cwd: string): Promise<void> {
    const key = model.nativeContext ? createHash('sha256').update(canonicalTelemetryArgs([
      this.sessionContext.sessionId, this.sessionContext.workspaceId, this.scopeContext.agentId, cwd,
      model.providerName, model.ownerPluginId, model.backendTransport ?? model.acpTransport,
    ])).digest('hex') + '.json' : undefined;
    if (slot.native === !!model.nativeContext && slot.checkpointKey === key && slot.boundWorkDir === cwd) return;
    const changed = slot.native !== undefined;
    const saved = key && !slot.needsHistoryResync
      ? await this.checkpoints.get<ExternalCheckpoint>(this.sessionContext.scope('external'), key) : undefined;
    slot.native = !!model.nativeContext;
    slot.checkpointKey = key;
    const valid = typeof saved?.externalSessionId === 'string' && saved.externalSessionId.trim() &&
      Number.isSafeInteger(saved.syncState?.count) && saved.syncState.count > 0 && typeof saved.syncState.digest === 'string';
    slot.syncState = valid ? saved.syncState : { count: 0, forceReset: changed || !!key || slot.needsHistoryResync };
    slot.submitted = saved?.submitted;
    slot.externalSessionId = valid ? saved.externalSessionId : undefined;
    slot.usage = valid ? saved.usage : undefined;
    if (changed && slot.connection) {
      await slot.connection.close();
      slot.connection = undefined;
    }
    slot.boundWorkDir = cwd;
  }

  private async commitBoundary(slot: ManagedExternalProviderSession, messages: readonly Message[], id?: string, inputLimit = slot.syncState.inputLimit): Promise<void> {
    const syncState = { ...syncBoundary(messages), inputLimit };
    if (slot.needsHistoryResync) return;
    if (id) slot.externalSessionId = id;
    if (slot.checkpointKey && slot.externalSessionId) {
      await this.checkpoints.set<ExternalCheckpoint>(this.sessionContext.scope('external'), slot.checkpointKey, {
        syncState, submitted: slot.submitted, externalSessionId: slot.externalSessionId, usage: slot.usage,
      });
    }
    slot.syncState = syncState;
  }

  private updateContext(slot: ManagedExternalProviderSession, run: ActiveExternalTurnRun, event: ExternalContextEvent): void {
    if (!slot.native || run.cancelSent || run.promptFinished || slot.needsHistoryResync) return;
    if (event.type === 'context_usage') {
      const { usedTokens, maxTokens } = event;
      if (!Number.isSafeInteger(usedTokens) || usedTokens < 0 || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) return;
      slot.usage = { usedTokens, maxTokens };
      run.usageReported = true;
    } else {
      run.compactionStatus = event.status;
      if (event.status === 'in_progress') {
        slot.compactingSince ??= Date.now();
        run.usageReported = false;
      } else slot.compactingSince = undefined;
      if (event.status === 'completed') {
        if (!run.usageReported) slot.usage = undefined;
        if (run.operation === 'turn') slot.lastAutoCompaction = Symbol();
      }
    }
    void this.dispatcher.dispatch(new AgentStatusUpdated({ agentId: this.scopeContext.agentId }));
  }

  private finishContext(slot: ManagedExternalProviderSession, run: ActiveExternalTurnRun): void {
    if (!slot.native) return;
    if (!run.usageReported) slot.usage = undefined;
    slot.compactingSince = undefined;
    void this.dispatcher.dispatch(new AgentStatusUpdated({ agentId: this.scopeContext.agentId }));
  }

  nativeContext(model: Model, effort: string): NativeContext {
    const slot = this.getOrCreateSessionSlot(model.providerName);
    return {
      get usage() { return slot.usage; },
      get compactingSince() { return slot.compactingSince; },
      get lastAutoCompaction() { return slot.lastAutoCompaction; },
      compact: (messages, signal, instruction) => this.compactNative(slot, model, effort, messages, signal, instruction),
    };
  }

  private async compactNative(slot: ManagedExternalProviderSession, model: Model, effort: string, messages: readonly Message[], signal: AbortSignal, instruction?: string): Promise<boolean> {
    if (model.backendTransport && !model.nativeCompact) return false;
    const cwd = this.currentWorkDir();
    await this.restoreBoundary(slot, model, cwd);
    if (slot.activeRun) throw new Error('The external session is still running.');
    const { syncState } = slot;
    const reset = !!syncState.forceReset || !syncState.count || !prefixIntact(messages, syncState);
    const prior = reset ? messages : messages.slice(syncState.count);
    const wireModel = resolveModelWireNameForEffort(model, effort);
    const prepare = (history: readonly Message[], usage?: NativeContext['usage']) =>
      this.prepareHandoff(model, formatMessagesAsPriorContext(history, true), [], wireModel, effort, signal, usage);
    if (model.acpTransport) {
      if (reset || prior.some((message) => !isInjectedUserMessage(message))) return false;
      if (!await this.ensureAcpConnection(slot, model.acpTransport, cwd, false, signal)) {
        throw new Error('Could not restore the ACP session for compaction.');
      }
      if (!slot.compactCommand) return false;
    }
    const history = model.backendTransport ? await prepare(prior, reset ? undefined : slot.usage) : '';
    if (history && slot.checkpointKey) {
      await this.checkpoints.delete(this.sessionContext.scope('external'), slot.checkpointKey);
      slot.syncState = { count: 0, forceReset: true };
      slot.needsHistoryResync = false;
    }
    signal.throwIfAborted();
    const run = model.backendTransport
      ? this.startBackendRun(slot, model, model.backendTransport, 0, wireModel, effort, cwd, reset, history,
          instruction ? [{ type: 'text', text: instruction }] : [], 'compact', () => prepare(messages))
      : this.startAcpPromptRun(slot, 0, [{ type: 'text', text: instruction ? `/compact ${instruction}` : '/compact' }], 'compact');
    slot.activeRun = run;
    try {
      await abortable(run.promptOutcomePromise, signal);
      const result = run.queue.at(-1);
      if (result?.kind === 'prompt_error') throw result.error;
      if (result?.kind !== 'prompt_done') throw new Error('Missing external compaction result.');
      if (run.compactionStatus === 'cancelled' || result.stopReason === 'cancelled') throw new DOMException('Compaction cancelled', 'AbortError');
      if (run.unsupported) return false;
      const success = run.kind === 'acp' ? run.compactionStatus === 'completed' && result.stopReason === 'end_turn'
        : run.compacted && (!run.compactionStatus || run.compactionStatus === 'completed') && (!result.stopReason || result.stopReason === 'end_turn');
      if (!success || run.toolByRawId.size) throw new Error('The external agent did not confirm successful compaction.');
      this.finishContext(slot, run);
      await this.commitBoundary(slot, messages, run.externalSessionId);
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
      managed = { providerId, syncState: { count: 0 } };
      this.sessions.set(providerId, managed);
    }
    return managed;
  }

  private publishRunningToolOutput(state: ExternalToolState): void {
    const handle = this.handlerForCall(state.loopToolCallId);
    if (!handle || !state.outputText) return;
    const previous = state.publishedOutput ?? '';
    if (!state.outputText.startsWith(previous) || state.outputText === previous) return;
    state.publishedOutput = state.outputText;
    this.eventBus.publish(
      new ToolUpdated({
        agentId: this.scopeContext.agentId,
        origin: 'loop',
        turnId: state.turnId,
        toolCallId: state.loopToolCallId,
        taskId: handle.taskId,
        status: 'running',
        detached: false,
        fields: { output: state.outputText },
        output: { offset: Buffer.byteLength(previous), text: state.outputText.slice(previous.length) },
      }),
    );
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
            display: state !== undefined ? buildExternalToolDisplay(state) : { kind: 'generic', summary: toolName, detail: ctx.args },
          },
        };
      },
      execute: async (ctx) => {
        const state = this.externalToolsByLoopId.get(ctx.call.id);
        if (state === undefined) return failedToolReturn('External tool state is unavailable.');
        if (!state.settled) this.publishRunningToolOutput(state);
        const stop = () => {
          for (const slot of this.sessions.values()) {
            const run = slot.activeRun;
            if (run?.toolByRawId.get(state.rawToolCallId) === state) void this.cancelActiveRun(slot, run);
          }
        };
        if (ctx.signal.aborted) stop();
        ctx.signal.addEventListener('abort', stop, { once: true });
        try {
          await waitForSignalOrWake(state.waiters, () => state.settled, ctx.signal, true);
        } finally {
          ctx.signal.removeEventListener('abort', stop);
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

  private startBackendRun(
    managed: ManagedExternalProviderSession,
    model: Model,
    transport: BackendProviderTransportConfig,
    turnId: number,
    wireModel: string,
    effort: string,
    workDir: string,
    resetSession: boolean,
    priorContextText: string,
    prompt: readonly AcpContentBlock[],
    operation: 'turn' | 'compact',
    rebuild: () => Promise<string>,
  ): ActiveExternalTurnRun {
    const baseQueue = createExternalRunQueue(turnId);
    const run: ActiveExternalTurnRun = { ...baseQueue, kind: 'backend', operation };
    const backendSvc = this.pluginBackendRef?.current ?? this.instantiation.invokeFunction((acc) => acc.get(IPluginBackendService));
    const agentId = this.scopeContext.agentId || 'main';
    const backendSessionId = agentId === 'main' ? this.sessionContext.sessionId : `${this.sessionContext.sessionId}:${agentId}`;
    let emittedText = false;
    let started = false;

    const finishRun = (err?: unknown, res?: unknown): void => {
      run.promptFinished = true;
      const stopReason = isPlainRecord(res) && typeof res['stopReason'] === 'string' ? res['stopReason'] : undefined;
      settleAllExternalTools(run, err !== undefined || stopReason === 'cancelled' ? 'failed' : 'completed');
      if (err !== undefined) {
        pushExternalRunItem(run, { kind: 'prompt_error', error: toErrorInstance(err) });
        return;
      }
      if (!emittedText && isPlainRecord(res) && typeof res['text'] === 'string' && res['text'].length > 0) {
        pushExternalRunItem(run, { kind: 'text', text: res['text'] });
      }
      pushExternalRunItem(run, {
        kind: 'prompt_done',
        ...(stopReason !== undefined ? { stopReason } : {}),
        usage: run.usage,
      });
    };

    const send = (reset: boolean, prior: string) => backendSvc.streamCall({
      pluginId: transport.pluginId,
      method: transport.method,
      hasArgs: true,
      sessionId: this.sessionContext.sessionId,
      signal: run.turnAbortController.signal,
      args: {
        sessionId: backendSessionId,
        agentId,
        turnId,
        providerId: model.providerName,
        modelId: model.rawModelId ?? model.id,
        wireModel,
        effort,
        cwd: workDir,
        workspaceRoot: this.sessionContext.cwd || workDir,
        permissionMode: this.permissionMode.mode,
        resetSession: reset,
        priorContextText: prior,
        ...(model.nativeContext ? { operation, ...(!reset && managed.externalSessionId ? { externalSessionId: managed.externalSessionId } : {}) } : {}),
        prompt: [...prompt],
        params: transport.params ?? {},
      },
      onEvent: (ev) => {
        started = true;
        if (ev.type === 'compaction' || ev.type === 'context_usage') return this.updateContext(managed, run, ev);
        if (ev.type === 'text_delta' && ev.text.length > 0) emittedText = true;
        applyStreamEventToRunQueue(
          run,
          ev,
          (st) => this.externalToolsByLoopId.set(st.loopToolCallId, st),
          (st) => this.publishRunningToolOutput(st),
        );
      },
      onRequestApproval: (req) => {
        started = true;
        return this.handleBackendApproval(managed, run, req);
      },
      onRequestQuestion: (req) => {
        started = true;
        return this.handleBackendQuestion(run, req);
      },
    });
    const execute = async () => {
      if (resetSession) managed.externalSessionId = undefined;
      let result = await send(resetSession, priorContextText);
      if (!model.nativeContext || !isPlainRecord(result)) return result;
      if (result['sessionMissing'] === true) {
        if (resetSession || started || !managed.externalSessionId || result['text'] || result['stopReason'] || result['compacted']) {
          throw new Error('Cannot safely resend an external prompt after execution may have started.');
        }
        managed.externalSessionId = undefined;
        managed.syncState = { count: 0, forceReset: true };
        run.turnAbortController.signal.throwIfAborted();
        const prior = await rebuild();
        run.turnAbortController.signal.throwIfAborted();
        result = await send(true, prior);
        if (!isPlainRecord(result) || result['sessionMissing'] === true) throw new Error('Could not rebuild the external session.');
      }
      const id = result['externalSessionId'];
      if (typeof id === 'string' && id.trim()) run.externalSessionId = id;
      run.compacted = result['compacted'] === true;
      if (result['unsupported'] === true) {
        if (operation !== 'compact' || started || result['text'] || result['stopReason'] || run.compacted) throw new Error('Unexpected unsupported operation result.');
        run.unsupported = true;
      }
      return result;
    };
    run.promptOutcomePromise = execute()
      .then(
        (res) => finishRun(undefined, res),
        (err: unknown) => finishRun(err),
      );
    return run;
  }

  private async ensureAcpConnection(
    managed: ManagedExternalProviderSession,
    transport: AcpProviderTransportConfig,
    workDir: string,
    forceNewSession: boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!forceNewSession && managed.connection?.isAlive && managed.externalSessionId !== undefined && managed.boundWorkDir === workDir) {
      return true;
    }
    managed.compactCommand = false;
    managed.pendingCommands = new Map();
    const createSession = async (connection: AcpStdioConnection): Promise<string> => {
      const created = await connection.request<AcpSessionNewResult>('session/new', { cwd: workDir, mcpServers: [] }, signal);
      if (typeof created?.sessionId !== 'string' || !created.sessionId) throw new Error('ACP session/new did not return a valid sessionId');
      const previousId = managed.externalSessionId;
      managed.syncState = { count: 0, forceReset: true };
      managed.externalSessionId = undefined;
      managed.usage = undefined;
      managed.lastAutoCompaction = undefined;
      managed.currentModelId = undefined;
      if (previousId && managed.checkpointKey) {
        await this.checkpoints.delete(this.sessionContext.scope('external'), managed.checkpointKey);
      }
      return created.sessionId;
    };
    if (forceNewSession && managed.connection?.isAlive && managed.boundWorkDir === workDir) {
      managed.externalSessionId = await createSession(managed.connection);
      managed.compactCommand = managed.pendingCommands.get(managed.externalSessionId) ?? false;
      managed.pendingCommands = undefined;
      return false;
    }
    if (managed.connection !== undefined) {
      await managed.connection.close().catch(() => undefined);
      managed.connection = undefined;
    }
    const previousSessionId = !forceNewSession && managed.boundWorkDir === workDir ? managed.externalSessionId : undefined;
    managed.currentModelId = undefined;

    const holder = managed;
    const connection = this.spawnAcpTransportConnection(transport, workDir, {
      onSessionUpdate: (payload) => this.handleAcpSessionUpdate(holder, payload),
      onRequestPermission: (params) => this.handleAcpRequestPermission(holder, params),
      authorizeWorkspaceWrite: (targetPath) =>
        this.authorizeClientSideAction(holder, 'Write', `Write file ${targetPath}`, { kind: 'file_io', operation: 'write', path: targetPath }, { path: targetPath }),
      authorizeTerminalCommand: (cmd, cwd) =>
        this.authorizeClientSideAction(holder, 'Bash', `Run command: ${cmd}`, { kind: 'command', command: cmd, cwd }, { command: cmd, cwd }),
      getWorkspaceRoots: () => ({ workDir: this.currentWorkDir(), additionalDirs: this.workspace.additionalDirs }),
    });

    try {
      const initResult = await connection.request<AcpInitializeResult>(
        'initialize',
        { protocolVersion: 1, clientCapabilities: { ...(managed.native ? { session: { compaction: {} } } : {}), fs: { readTextFile: true, writeTextFile: true }, terminal: true }, clientInfo: { name: 'kimi-code', version: '1.0.0' } },
        signal,
      );
      managed.agentCapabilities = initResult?.agentCapabilities;

      let establishedSessionId: string | undefined;
      const restore = managed.agentCapabilities?.sessionCapabilities?.resume ? 'session/resume'
        : managed.agentCapabilities?.loadSession ? 'session/load' : undefined;
      if (previousSessionId !== undefined && restore) {
        try {
          const restored = await connection.request(restore, { sessionId: previousSessionId, cwd: workDir, mcpServers: [] }, signal);
          if (isPlainRecord(restored) && (restored['sessionId'] === undefined || restored['sessionId'] === previousSessionId)) {
            establishedSessionId = previousSessionId;
          }
        } catch (error) {
          if (!(error instanceof AcpJsonRpcError)) throw error;
        }
      }
      const resumed = establishedSessionId !== undefined;
      establishedSessionId ??= await createSession(connection);
      managed.connection = connection;
      managed.externalSessionId = establishedSessionId;
      managed.boundWorkDir = workDir;
      managed.compactCommand = managed.pendingCommands.get(establishedSessionId) ?? false;
      managed.pendingCommands = undefined;
      return resumed;
    } catch (error) {
      await connection.close().catch(() => undefined);
      throw error;
    }
  }

  private async setAcpSessionModel(connection: AcpStdioConnection, acpSessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
    try {
      await connection.request('session/set_model', { sessionId: acpSessionId, modelId }, signal);
    } catch (error) {
      if (!(error instanceof AcpJsonRpcError && error.code === -32601)) throw error;
    }
  }

  private async buildPromptBlocksFromMessages(selected: readonly Message[]): Promise<readonly AcpContentBlock[]> {
    const blocks: AcpContentBlock[] = [];
    for (const msg of selected) {
      for (const part of msg.content) {
        if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text });
        else if (part.type === 'image_url') {
          const imageBlock = await this.convertImagePartToAcpBlock(part.imageUrl.url);
          if (imageBlock !== undefined) blocks.push(imageBlock);
        }
      }
    }
    return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
  }

  private async convertImagePartToAcpBlock(url: string): Promise<AcpContentBlock | undefined> {
    const parsedData = parseImageDataUrl(url);
    if (parsedData !== null) return { type: 'image', mimeType: parsedData.mimeType, data: parsedData.base64 };
    const daemonRef = parseDaemonFileUrl(url);
    if (daemonRef !== undefined) {
      try {
        const record = await this.instantiation.invokeFunction((acc) => acc.get(IFileService)).get(daemonRef.fileId);
        const chunks: Uint8Array[] = [];
        for await (const chunk of record.stream() as AsyncIterable<Uint8Array | string>) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        }
        return { type: 'image', mimeType: record.meta.media_type || 'image/png', data: Buffer.concat(chunks).toString('base64') };
      } catch {}
    }
    try {
      const loaded = await this.instantiation.invokeFunction((acc) => acc.get(ISessionMediaStore)).get(url);
      if (loaded !== undefined) {
        return { type: 'image', mimeType: loaded.mimeType || 'image/png', data: Buffer.from(loaded.bytes).toString('base64') };
      }
    } catch {}
    return undefined;
  }

  private startAcpPromptRun(
    managed: ManagedExternalProviderSession,
    turnId: number,
    prompt: readonly AcpContentBlock[],
    operation: ActiveExternalTurnRun['operation'] = 'turn',
  ): ActiveExternalTurnRun {
    const connection = managed.connection!;
    const acpSessionId = managed.externalSessionId!;
    const baseQueue = createExternalRunQueue(turnId);
    const run: ActiveExternalTurnRun = { ...baseQueue, kind: 'acp', acpSessionId, connection, operation };

    const finishPrompt = (err?: unknown, result?: AcpPromptResult): void => {
      run.promptFinished = true;
      settleAllExternalTools(run, err !== undefined || result?.stopReason === 'cancelled' ? 'failed' : 'completed');
      if (err !== undefined) {
        pushExternalRunItem(run, { kind: 'prompt_error', error: toErrorInstance(err) });
      } else {
        pushExternalRunItem(run, {
          kind: 'prompt_done',
          ...(result?.stopReason !== undefined ? { stopReason: result.stopReason } : {}),
          usage: acpUsageToTokenUsage(result?.usage),
        });
      }
    };
    run.promptOutcomePromise = connection
      .request<AcpPromptResult>('session/prompt', { sessionId: acpSessionId, prompt: [...prompt] })
      .then(
        (res) => finishPrompt(undefined, isPlainRecord(res) ? (res as AcpPromptResult) : {}),
        (err: unknown) => finishPrompt(err),
      );
    return run;
  }

  private handleAcpSessionUpdate(managed: ManagedExternalProviderSession, payload: AcpSessionUpdatePayload): void {
    const update = payload.update;
    const kind = update.sessionUpdate;
    if (kind === 'available_commands_update' && managed.native) {
      const commands = update['availableCommands'];
      const available = Array.isArray(commands) && commands.some((cmd) => isPlainRecord(cmd) && cmd['name'] === 'compact');
      if (managed.pendingCommands) managed.pendingCommands.set(payload.sessionId, available);
      else if (payload.sessionId === managed.externalSessionId) managed.compactCommand = available;
      return;
    }
    const run = managed.activeRun;
    if (!run || run.kind !== 'acp' || run.cancelSent || run.promptFinished || payload.sessionId !== run.acpSessionId) return;
    if (kind === 'usage_update') {
      const used = update['used'];
      const size = update['size'];
      if (typeof used === 'number' && typeof size === 'number') this.updateContext(managed, run, { type: 'context_usage', usedTokens: used, maxTokens: size });
      return;
    }
    if (kind === 'compaction_update') {
      const id = update['compactionId'];
      const status = update.status;
      if (typeof id !== 'string' || !id || (run.compactionId && id !== run.compactionId && (run.operation === 'compact' || run.compactionStatus === 'in_progress'))) return;
      if (id === run.compactionId && run.compactionStatus !== 'in_progress') return;
      if (status === 'in_progress' || status === 'completed' || status === 'failed' || status === 'cancelled') {
        run.compactionId = id;
        this.updateContext(managed, run, { type: 'compaction', status });
      }
      return;
    }
    const dispatchEvent = (ev: Parameters<typeof applyStreamEventToRunQueue>[1]): void =>
      applyStreamEventToRunQueue(
        run,
        ev,
        (st) => this.externalToolsByLoopId.set(st.loopToolCallId, st),
        (st) => this.publishRunningToolOutput(st),
      );

    if (kind === 'agent_thought_chunk' || kind === 'agent_message_chunk') {
      const text = extractUpdateChunkText(update.content);
      if (text) dispatchEvent({ type: kind === 'agent_thought_chunk' ? 'thought_delta' : 'text_delta', text });
      return;
    }
    if (kind !== 'tool_call' && kind !== 'tool_call_update') return;

    const rawAcpId = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : `acp_tc_${randomUUID()}`;
    if (run.toolByRawId.get(rawAcpId)?.settled) return;
    const hadState = run.toolByRawId.has(rawAcpId);
    const contents = Array.isArray(update.content) ? (update.content as readonly AcpToolCallContent[]) : [];
    const outputText = extractAcpToolOutputText(contents, update.rawOutput, run.connection!);
    const rawStatus = update.status === 'cancelled' ? 'failed' : update.status;
    const status = rawStatus === 'pending' || rawStatus === 'in_progress' || rawStatus === 'completed' || rawStatus === 'failed' ? rawStatus : undefined;

    if (!hadState) {
      dispatchEvent({
        type: 'tool_start',
        toolCallId: rawAcpId,
        ...(typeof update.title === 'string' && update.title ? { title: update.title } : {}),
        ...(typeof update.kind === 'string' && update.kind ? { kind: update.kind } : {}),
        ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
        ...(Array.isArray(update.locations) && update.locations.length > 0 ? { locations: update.locations } : {}),
      });
    }
    const state = run.toolByRawId.get(rawAcpId);
    if (state !== undefined) {
      if (hadState && typeof update.kind === 'string' && update.kind) state.kind = update.kind;
      if (hadState && update.rawInput !== undefined) state.rawInput = update.rawInput;
      if (hadState && Array.isArray(update.locations) && update.locations.length > 0) state.locations = update.locations;
      if (contents.length > 0) state.contents = contents;
    }
    if (status === 'completed' || status === 'failed') {
      dispatchEvent({ type: 'tool_end', toolCallId: rawAcpId, status, ...(outputText ? { outputText } : {}), isError: status === 'failed' });
    } else if (hadState || outputText || status !== undefined) {
      dispatchEvent({
        type: 'tool_update',
        toolCallId: rawAcpId,
        ...(typeof update.title === 'string' && update.title ? { title: update.title } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(outputText ? { outputText } : {}),
      });
    }
  }

  private async cancelActiveRun(managed: ManagedExternalProviderSession, run: ActiveExternalTurnRun): Promise<void> {
    if (!run.cancelSent) {
      run.cancelSent = true;
      wakeAllWaiters(run.wakeWaiters);
      run.turnAbortController.abort(abortError('Turn cancelled'));
      if (run.kind === 'acp' && run.connection && run.acpSessionId) {
        run.connection.notify('session/cancel', { sessionId: run.acpSessionId });
      }
    }
    settleAllExternalTools(run, 'failed');
    this.finishContext(managed, run);
    if (!run.promptFinished) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = await Promise.race([
        run.promptOutcomePromise.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), ACP_CANCEL_GRACE_MS);
          timer.unref?.();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      if (timedOut && !run.promptFinished) {
        run.promptFinished = true;
        if (run.connection) {
          await run.connection.close().catch(() => undefined);
          if (managed.connection === run.connection) managed.connection = undefined;
        }
      }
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
    _managed: ManagedExternalProviderSession,
    run: ActiveExternalTurnRun,
    req: BackendApprovalRequest,
  ): Promise<BackendApprovalResponse> {
    if (this.permissionMode.mode === 'auto') return { approved: true, scope: 'once' };
    if (this.bootstrap.args.nonInteractive === true) return { approved: false, reason: 'Non-interactive mode' };

    const toolName = sanitizeExternalToolName(req.toolName, req.action ?? req.description, req.command ? 'execute' : req.path ? 'edit' : 'other');
    const display: ToolInputDisplay = req.command
      ? { kind: 'command', command: req.command, ...(req.cwd ? { cwd: req.cwd } : {}) }
      : req.path
        ? { kind: 'file_io', operation: toolName === 'Read' ? 'read' : 'write', path: req.path }
        : { kind: 'generic', summary: req.description || req.action || toolName };

    const existing = req.toolCallId ? run.toolByRawId.get(req.toolCallId) : undefined;
    const response = await this.promptNativeApproval({
      turnId: run.turnId,
      toolCallId: existing?.loopToolCallId ?? `acp_${run.turnId}_${req.toolCallId ?? randomUUID()}`,
      toolName,
      action: req.action || req.description || toolName,
      display,
      toolInput: { ...(req.command ? { command: req.command } : {}), ...(req.path ? { path: req.path } : {}), ...(req.cwd ? { cwd: req.cwd } : {}) },
      signal: run.turnAbortController.signal,
    });
    if (response?.decision === 'approved') {
      return { approved: true, scope: response.scope === 'session' ? 'session' : 'once' };
    }
    const reason = response?.decision === 'rejected' ? response.feedback : undefined;
    return { approved: false, ...(reason ? { reason } : {}) };
  }

  private async handleBackendQuestion(
    run: ActiveExternalTurnRun,
    req: BackendQuestionRequest,
  ): Promise<BackendQuestionResponse> {
    if (this.bootstrap.args.nonInteractive === true || !Array.isArray(req.questions) || req.questions.length === 0) {
      return { answers: {}, dismissed: true };
    }
    const id = `question_${randomUUID()}`;
    const toolCallId = `acp_${run.turnId}_q_${randomUUID()}`;
    const signal = run.turnAbortController.signal;
    const questions: BackendQuestionRequest['questions'] = req.questions;
    const pending = interactions
      .request<QuestionRequest, unknown>({
        id,
        kind: 'question',
        payload: {
          turnId: run.turnId,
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
          [INTERACTION_TAG_TURN_ID]: run.turnId,
          [INTERACTION_TAG_TOOL_CALL_ID]: toolCallId,
        },
      })
      .then((res) => (isInteractionCancellation(res) ? null : (res as QuestionResult)));

    const raw = await abortable(pending, signal).catch(() => {
      interactions.respond(id, { cancelled: true, reason: 'turn_ended' });
      return null;
    });
    if (raw === null || raw === undefined || !isPlainRecord(raw)) return { answers: {}, dismissed: true };
    const source = isPlainRecord(raw['answers']) ? raw['answers'] : raw;
    const answers: Record<string, string> = {};
    for (const [k, v] of Object.entries(source)) {
      if (typeof v === 'string') answers[k] = v;
      else if (v === true) answers[k] = 'true';
    }
    return Object.keys(answers).length > 0 ? { answers } : { answers: {}, dismissed: true };
  }

  private async handleAcpRequestPermission(
    managed: ManagedExternalProviderSession,
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    const options = params.options;
    const allowId =
      pickPermissionOptionId(options, ['allow_once', 'allow_always']) ??
      options.find((opt) => !String(opt.kind).startsWith('reject'))?.optionId ??
      options[0]?.optionId;
    const rejectId = pickPermissionOptionId(options, ['reject_once', 'reject_always']);

    if (this.permissionMode.mode === 'auto') return selectedOrCancelled(allowId);
    if (this.bootstrap.args.nonInteractive === true) return selectedOrCancelled(rejectId);

    const run = managed.activeRun;
    const turnId = run?.turnId ?? 1;
    const rawToolId = params.toolCall?.toolCallId ?? `perm_${randomUUID()}`;
    const existing = run?.toolByRawId.get(rawToolId);
    const title = params.toolCall?.title ?? existing?.title ?? 'ACP Action';
    const kind = params.toolCall?.kind ?? existing?.kind ?? 'other';
    const rawInput = params.toolCall?.rawInput ?? existing?.rawInput;

    const response = await this.promptNativeApproval({
      turnId,
      toolCallId: existing?.loopToolCallId ?? `acp_${turnId}_${rawToolId}`,
      toolName: sanitizeExternalToolName(undefined, title, kind),
      action: title,
      display: buildExternalToolDisplay({
        title, kind, rawInput,
        locations: params.toolCall?.locations ?? existing?.locations ?? [],
        contents: params.toolCall?.content ?? existing?.contents ?? [],
      }),
      toolInput: rawInput ?? {},
      ...(run !== undefined ? { signal: run.turnAbortController.signal } : {}),
    });

    if (response === undefined || response.decision === 'cancelled') return { outcome: { outcome: 'cancelled' } };
    if (response.decision === 'approved') {
      const order = response.scope === 'session' ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'];
      return selectedOrCancelled(pickPermissionOptionId(options, order) ?? allowId);
    }
    return selectedOrCancelled(rejectId);
  }

  private async authorizeClientSideAction(
    managed: ManagedExternalProviderSession, toolName: string, action: string, display: ToolInputDisplay, toolInput: Record<string, unknown>,
  ): Promise<boolean> {
    if (this.permissionMode.mode === 'auto') return true;
    if (this.bootstrap.args.nonInteractive === true) return false;
    const run = managed.activeRun;
    const turnId = run?.turnId ?? 1;
    const res = await this.promptNativeApproval({
      turnId, toolCallId: `acp_${turnId}_client_${randomUUID()}`, toolName, action, display, toolInput,
      ...(run !== undefined ? { signal: run.turnAbortController.signal } : {}),
    });
    return res?.decision === 'approved';
  }

  private async promptNativeApproval(input: {
    readonly turnId: number; readonly toolCallId: string; readonly toolName: string;
    readonly action: string; readonly display: ToolInputDisplay; readonly toolInput: unknown; readonly signal?: AbortSignal;
  }): Promise<ApprovalResult | undefined> {
    const approvalId = `approval_${randomUUID()}`;
    const approvalRequest = {
      id: approvalId, sessionId: this.sessionContext.sessionId, agentId: this.scopeContext.agentId,
      turnId: input.turnId, toolCallId: input.toolCallId, toolName: input.toolName, action: input.action, display: input.display,
    };
    const requestedPayload: PermissionApprovalRequestedPayload = { ...approvalRequest, toolInput: input.toolInput };
    void this.dispatcher.dispatch(new PermissionApprovalRequested(requestedPayload));
    try {
      const pending = interactions.request<typeof approvalRequest, ApprovalResult>({
        id: approvalId, kind: 'approval', payload: approvalRequest,
        tags: {
          [INTERACTION_TAG_AGENT_ID]: this.scopeContext.agentId, [INTERACTION_TAG_SESSION_ID]: this.sessionContext.sessionId,
          [INTERACTION_TAG_TURN_ID]: input.turnId, [INTERACTION_TAG_TOOL_CALL_ID]: input.toolCallId,
        },
      });
      const response = input.signal !== undefined ? await abortable(pending, input.signal) : await pending;
      void this.dispatcher.dispatch(new PermissionApprovalResolved({ ...requestedPayload, ...response }));
      return response;
    } catch {
      void this.dispatcher.dispatch(new PermissionApprovalResolved({ ...requestedPayload, decision: 'cancelled' }));
      return undefined;
    }
  }

  private closeProviderSession(providerId: string): void {
    const existing = this.sessions.get(providerId);
    if (existing === undefined) return;
    this.sessions.delete(providerId);
    existing.activeRun?.turnAbortController.abort(abortError('ACP provider removed'));
    if (existing.connection !== undefined) void existing.connection.close();
  }
}
