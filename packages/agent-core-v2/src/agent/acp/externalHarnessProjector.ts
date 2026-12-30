import { createHash } from 'node:crypto';

import { estimateTextTokens, truncateTextToTokens } from '@moonshot-ai/core/llm/context-usage';
import type { Message } from '@moonshot-ai/core/llm/message';
import { emptyUsage, type TokenUsage } from '@moonshot-ai/core/llm/usage';

import { abortError } from '#/_base/utils/abort';
import { isPlainRecord } from '#/_base/utils/canonical-args';
import type { ExternalHarnessStreamEvent } from '#/features/plugin/app/pluginBackendService';
import type { ToolInputDisplay } from '#/tool/toolInputDisplay';

export interface ExternalToolLocation {
  readonly path: string;
  readonly line?: number;
}

export interface ExternalToolState {
  readonly loopToolCallId: string;
  readonly rawToolCallId: string;
  readonly turnId: number;
  toolName: string;
  title: string;
  kind: string;
  rawInput: unknown;
  locations: readonly ExternalToolLocation[];
  diff?: { readonly path: string; readonly oldText?: string; readonly newText: string };
  outputText: string;
  publishedOutput?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  settled: boolean;
  readonly waiters: Array<() => void>;
}

export type ExternalStepQueueItem =
  | { readonly kind: 'thought'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tool_call'; readonly state: ExternalToolState }
  | {
      readonly kind: 'retry';
      readonly attempt: number;
      readonly nextAttempt: number;
      readonly maxAttempts: number;
      readonly delayMs: number;
      readonly error: { readonly name?: string; readonly message: string; readonly statusCode?: number };
    }
  | { readonly kind: 'prompt_done'; readonly stopReason?: string; readonly usage?: TokenUsage }
  | { readonly kind: 'prompt_error'; readonly error: Error };

export interface ExternalHarnessRunQueue {
  turnId: number;
  readonly queue: ExternalStepQueueItem[];
  readonly toolByRawId: Map<string, ExternalToolState>;
  readonly wakeWaiters: Array<() => void>;
  readonly turnAbortController: AbortController;
  usage: TokenUsage;
  cancelSent: boolean;
  promptFinished: boolean;
  promptOutcomePromise: Promise<void>;
}

export interface ExternalPersistenceRecord {
  readonly persistence?: string;
  readonly syncedCount: number;
  readonly lastHash?: string;
  readonly cwd?: string;
  readonly forceReset?: boolean;
}

export interface ExternalSessionSyncState {
  readonly syncedFingerprints: readonly string[];
  readonly forceReset?: boolean;
}

export interface ExternalSessionSyncPlan {
  readonly resetSession: boolean;
  readonly priorContextText: string;
  readonly promptMessages: readonly Message[];
}

const KIND_TO_TOOL_NAME: Readonly<Record<string, string>> = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Edit',
  move: 'Edit',
  search: 'Grep',
  execute: 'Bash',
  fetch: 'FetchURL',
};

const PRIOR_CONTEXT_HEADER =
  '<prior_conversation_context>\nThe following conversation turns occurred earlier in this session (or were summarized via context compaction). Use them only as background. Do not repeat earlier tasks or tool calls. Respond only to the latest message:\n\n';
const PRIOR_CONTEXT_FOOTER = '\n</prior_conversation_context>';
const OMITTED_TURNS_MARKER = '[...earlier conversation turns omitted to fit context budget...]';

export function wakeAllWaiters(waiters: Array<() => void>): void {
  for (const wake of waiters.splice(0, waiters.length)) wake();
}

export function waitForSignalOrWake(
  waiters: Array<() => void>,
  isDone: () => boolean,
  signal?: AbortSignal,
  rejectOnAbort = false,
): Promise<void> {
  if (isDone()) return Promise.resolve();
  const toAbortErr = (): Error =>
    signal?.reason instanceof Error ? signal.reason : abortError('Aborted');
  if (signal?.aborted) return rejectOnAbort ? Promise.reject(toAbortErr()) : Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
      const idx = waiters.indexOf(onWake);
      if (idx >= 0) waiters.splice(idx, 1);
    };
    const onWake = (): void => {
      if (isDone()) {
        cleanup();
        resolve();
      }
    };
    const onAbort = (): void => {
      cleanup();
      if (rejectOnAbort) reject(toAbortErr());
      else resolve();
    };
    waiters.push(onWake);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function sanitizeExternalToolName(
  explicitName: string | undefined,
  title: string | undefined,
  kind: string | undefined,
): string {
  const cleanExplicit = explicitName?.trim();
  if (cleanExplicit && /^[A-Za-z0-9_.:-]+$/.test(cleanExplicit)) return cleanExplicit;
  const token = title?.trim().split(/\s+/)[0];
  if (token && /^[A-Za-z0-9_.:-]+$/.test(token)) return token;
  return KIND_TO_TOOL_NAME[kind ?? ''] ?? 'agent_tool';
}

function extractStringField(input: unknown, keys: readonly string[]): string | undefined {
  if (!isPlainRecord(input)) return undefined;
  for (const key of keys) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

export function buildExternalToolDisplay(state: {
  readonly title: string;
  readonly kind: string;
  readonly rawInput: unknown;
  readonly locations: readonly ExternalToolLocation[];
  readonly diff?: { readonly path: string; readonly oldText?: string; readonly newText: string };
}): ToolInputDisplay {
  if (state.diff !== undefined) {
    return {
      kind: 'diff',
      path: state.diff.path,
      before: state.diff.oldText ?? '',
      after: state.diff.newText,
    };
  }
  const cmd = extractStringField(state.rawInput, ['command', 'cmd', 'script', 'CommandLine', 'commandLine']);
  if (state.kind === 'execute' || cmd !== undefined) {
    const cwd = extractStringField(state.rawInput, ['cwd', 'workdir']);
    return {
      kind: 'command',
      command: cmd ?? (state.title.trim() || 'command'),
      ...(cwd !== undefined ? { cwd } : {}),
    };
  }
  const filePath =
    state.locations[0]?.path ?? extractStringField(state.rawInput, ['path', 'file_path', 'filePath']);
  if (filePath !== undefined && (state.kind === 'read' || state.kind === 'edit' || state.kind === 'delete')) {
    return { kind: 'file_io', operation: state.kind === 'read' ? 'read' : 'write', path: filePath };
  }
  return {
    kind: 'generic',
    summary: state.title.trim() || 'External Tool',
    ...(state.rawInput !== undefined ? { detail: state.rawInput } : {}),
  };
}

export function createExternalRunQueue(turnId: number): ExternalHarnessRunQueue {
  return {
    turnId,
    queue: [],
    toolByRawId: new Map(),
    wakeWaiters: [],
    turnAbortController: new AbortController(),
    usage: emptyUsage(),
    cancelSent: false,
    promptFinished: false,
    promptOutcomePromise: Promise.resolve(),
  };
}

export function pushExternalRunItem(run: ExternalHarnessRunQueue, item: ExternalStepQueueItem): void {
  run.queue.push(item);
  wakeAllWaiters(run.wakeWaiters);
}

export function settleAllExternalTools(
  run: ExternalHarnessRunQueue,
  terminalStatus: 'completed' | 'failed' = 'completed',
): void {
  for (const state of run.toolByRawId.values()) {
    if (!state.settled) {
      if (state.status !== 'failed') state.status = terminalStatus;
      state.settled = true;
      wakeAllWaiters(state.waiters);
    }
  }
}

export function applyStreamEventToRunQueue(
  run: ExternalHarnessRunQueue,
  event: ExternalHarnessStreamEvent,
  registerToolState: (state: ExternalToolState) => void,
  onRunningToolOutputChanged: (state: ExternalToolState) => void,
): void {
  if (
    run.promptFinished ||
    run.cancelSent ||
    event.type === 'context_usage' ||
    event.type === 'compaction' ||
    event.type === 'todos' ||
    event.type === 'notification'
  ) {
    return;
  }
  if (event.type === 'reasoning' || event.type === 'thought_delta') {
    if (event.text) pushExternalRunItem(run, { kind: 'thought', text: event.text });
    return;
  }
  if (event.type === 'text' || event.type === 'text_delta') {
    if (event.text) pushExternalRunItem(run, { kind: 'text', text: event.text });
    return;
  }
  if (event.type === 'retry') {
    const attempt = Number.isFinite(event.attempt) && event.attempt > 0 ? Math.trunc(event.attempt) : 1;
    const nextAttempt =
      typeof event.nextAttempt === 'number' && Number.isFinite(event.nextAttempt) && event.nextAttempt > 0
        ? Math.trunc(event.nextAttempt)
        : attempt + 1;
    const maxAttempts =
      Number.isFinite(event.maxAttempts) && event.maxAttempts > 0
        ? Math.trunc(event.maxAttempts)
        : Math.max(attempt, nextAttempt);
    const delayMs = Number.isFinite(event.delayMs) && event.delayMs >= 0 ? event.delayMs : 0;
    const rawErr: Record<string, unknown> = isPlainRecord(event.error) ? event.error : {};
    pushExternalRunItem(run, {
      kind: 'retry',
      attempt,
      nextAttempt,
      maxAttempts,
      delayMs,
      error: {
        ...(typeof rawErr['name'] === 'string' && rawErr['name'].trim()
          ? { name: rawErr['name'].trim() }
          : {}),
        message:
          typeof rawErr['message'] === 'string' && rawErr['message'] ? rawErr['message'] : 'Retrying request',
        ...(typeof rawErr['statusCode'] === 'number' && Number.isFinite(rawErr['statusCode'])
          ? { statusCode: Math.trunc(rawErr['statusCode']) }
          : {}),
      },
    });
    return;
  }
  if (event.type === 'usage') {
    run.usage = {
      inputOther: event.inputTokens ?? run.usage.inputOther,
      output: event.outputTokens ?? run.usage.output,
      inputCacheRead: event.cachedReadTokens ?? run.usage.inputCacheRead,
      inputCacheCreation: event.cachedWriteTokens ?? run.usage.inputCacheCreation,
    };
    return;
  }

  const rawId =
    (typeof event.id === 'string' && event.id.trim()) ||
    ('toolCallId' in event && typeof event.toolCallId === 'string' && event.toolCallId.trim()) ||
    '';
  if (!rawId) return;
  let state = run.toolByRawId.get(rawId);
  if (state?.settled) return;
  const isNew = state === undefined;
  let outputChanged = false;
  let displayChanged = false;

  if (event.type === 'tool') {
    if (state === undefined) {
      const rawKind = event.kind || 'other';
      const rawTitle = event.title || '';
      state = {
        loopToolCallId: `acp_${run.turnId}_${rawId}`,
        rawToolCallId: rawId,
        turnId: run.turnId,
        toolName: sanitizeExternalToolName(event.name, rawTitle, rawKind),
        title: rawTitle,
        kind: rawKind,
        rawInput: event.input,
        locations: event.locations ?? [],
        ...(event.diff !== undefined ? { diff: event.diff } : {}),
        outputText: typeof event.outputText === 'string' ? event.outputText : '',
        status: 'in_progress',
        settled: false,
        waiters: [],
      };
      run.toolByRawId.set(rawId, state);
      registerToolState(state);
    } else {
      if (event.kind) state.kind = event.kind;
      if (event.title) state.title = event.title;
      if (event.name) state.toolName = sanitizeExternalToolName(event.name, state.title, state.kind);
      if (event.input !== undefined) state.rawInput = event.input;
      if (event.locations && event.locations.length > 0) state.locations = event.locations;
      if (event.diff !== undefined) {
        state.diff = event.diff;
        displayChanged = true;
      }
      if (typeof event.outputText === 'string' && event.outputText !== state.outputText) {
        state.outputText = event.outputText;
        outputChanged = true;
      }
    }
    if (event.isError === true || event.status === 'failed') {
      state.status = 'failed';
    } else if (event.status !== undefined) {
      state.status = event.status;
    }
  } else {
    if (state === undefined) {
      const rawKind = event.type === 'tool_start' && event.kind ? event.kind : 'other';
      const rawTitle = (event.type === 'tool_start' || event.type === 'tool_update') && event.title ? event.title : '';
      const explicitName = event.type === 'tool_start' ? (event.name ?? event.toolName) : undefined;
      state = {
        loopToolCallId: `acp_${run.turnId}_${rawId}`,
        rawToolCallId: rawId,
        turnId: run.turnId,
        toolName: sanitizeExternalToolName(explicitName, rawTitle, rawKind),
        title: rawTitle,
        kind: rawKind,
        rawInput: event.type === 'tool_start' ? event.input : undefined,
        locations: event.type === 'tool_start' && event.locations ? event.locations : [],
        outputText: '',
        status: 'in_progress',
        settled: false,
        waiters: [],
      };
      run.toolByRawId.set(rawId, state);
      registerToolState(state);
    } else {
      if ((event.type === 'tool_start' || event.type === 'tool_update') && event.title) state.title = event.title;
      if (event.type === 'tool_start') {
        if (event.kind) state.kind = event.kind;
        if (event.input !== undefined) state.rawInput = event.input;
        if (event.locations && event.locations.length > 0) state.locations = event.locations;
        const nextExplicit = event.name ?? event.toolName;
        if (nextExplicit) state.toolName = sanitizeExternalToolName(nextExplicit, state.title, state.kind);
      }
    }
    if (event.type === 'tool_update' && event.diff !== undefined) {
      state.diff = event.diff;
      displayChanged = true;
    }
    if (
      (event.type === 'tool_update' || event.type === 'tool_end') &&
      typeof event.outputText === 'string' &&
      event.outputText.length > 0 &&
      event.outputText !== state.outputText
    ) {
      state.outputText = event.outputText;
      outputChanged = true;
    }
    if (event.type === 'tool_update' && event.status !== undefined) state.status = event.status;
    if (event.type === 'tool_end') {
      state.status = event.isError === true || event.status === 'failed' ? 'failed' : 'completed';
    }
  }

  if (isNew) {
    pushExternalRunItem(run, { kind: 'tool_call', state });
  } else if ((outputChanged || displayChanged) && state.status !== 'completed' && state.status !== 'failed') {
    onRunningToolOutputChanged(state);
  }

  if (!state.settled && (state.status === 'completed' || state.status === 'failed')) {
    state.settled = true;
    wakeAllWaiters(state.waiters);
  }
}

const SYSTEM_REMINDER_ONLY_RE = /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/;
const PLUGIN_AGENT_NOTIFICATION_RE =
  /^\s*<notification\b[^>]*\bsource_kind="plugin_agent"[^>]*>[\s\S]*<\/notification>\s*$/;

export function isPluginAgentNotificationMessage(msg: Message): boolean {
  if (msg.role !== 'user') return false;
  const origin =
    (msg as { readonly origin?: { readonly kind?: string; readonly notificationId?: string } }).origin ??
    (msg.attributes?.origin as { readonly kind?: string; readonly notificationId?: string } | undefined);
  if (origin?.kind === 'task' && typeof origin.notificationId === 'string' && origin.notificationId.startsWith('plugin:')) {
    return true;
  }
  return (
    msg.content.length > 0 &&
    msg.content.every((part) => part.type === 'text' && PLUGIN_AGENT_NOTIFICATION_RE.test(part.text))
  );
}

export function isInjectedUserMessage(msg: Message): boolean {
  if (msg.role !== 'user') return false;
  if (isPluginAgentNotificationMessage(msg)) return true;
  const origin =
    (msg as { readonly origin?: { readonly kind?: string } }).origin ??
    (msg.attributes?.origin as { readonly kind?: string } | undefined);
  if (origin?.kind === 'injection') return true;
  return (
    msg.content.length > 0 &&
    msg.content.every((part) => part.type === 'text' && SYSTEM_REMINDER_ONLY_RE.test(part.text))
  );
}

export function filterSyncableMessages(messages: readonly Message[]): readonly Message[] {
  return messages.some(isPluginAgentNotificationMessage)
    ? messages.filter((msg) => !isPluginAgentNotificationMessage(msg))
    : messages;
}

export function fingerprintMessage(msg: Message): string {
  const hash = createHash('sha1');
  hash.update(msg.role);
  hash.update('\0');
  hash.update(msg.role === 'tool' ? (msg.toolCallId ?? '') : '');
  hash.update('\0');
  if (msg.role === 'assistant') {
    for (const tc of msg.toolCalls ?? []) {
      hash.update(`${tc.id}:${tc.name}:${tc.arguments ?? ''}\0`);
    }
  }
  for (const part of msg.content) {
    if (part.type === 'text') hash.update(`t:${part.text}\0`);
    else if (part.type === 'think') hash.update(`k:${part.think}\0`);
    else if (part.type === 'image_url') {
      hash.update('i:');
      hash.update(part.imageUrl.url);
      hash.update('\0');
    } else hash.update(`${part.type}:${JSON.stringify(part)}\0`);
  }
  return hash.digest('hex').slice(0, 16);
}

function summarizeMessageForPriorContext(msg: Message, native: boolean): string {
  if (isInjectedUserMessage(msg)) return '';
  const lines = msg.content.flatMap((part) =>
    part.type === 'text' ? [part.text] : part.type === 'think' ? [] : [`[${part.type} attachment]`],
  );
  if (msg.role === 'assistant') {
    for (const call of msg.toolCalls) {
      const args = call.arguments ?? '';
      lines.push(`[Tool Call: ${call.name}(${native ? args : args.slice(0, 240)})]`);
    }
  }
  const role = msg.role === 'tool' ? 'Tool Result' : msg.role === 'user' ? 'User' : 'Assistant';
  const body = lines.join('\n');
  const text = !native && msg.role === 'tool' && body.length > 1200 ? `${body.slice(0, 1200)}…[truncated]` : body;
  return text ? `[${role}]\n${text}` : '';
}

interface FormattedHistoryEntry {
  readonly msg: Message;
  readonly text: string;
  readonly isRealUser: boolean;
}

function wrapPriorContextBody(body: string, maxBudgetTokens?: number): string {
  if (!body) return '';
  const full = `${PRIOR_CONTEXT_HEADER}${body}${PRIOR_CONTEXT_FOOTER}`;
  if (maxBudgetTokens === undefined || estimateTextTokens(full) <= maxBudgetTokens) return full;
  const wrapperOverhead = estimateTextTokens(`${PRIOR_CONTEXT_HEADER}${PRIOR_CONTEXT_FOOTER}`) + 8;
  const clampedBody = truncateTextToTokens(body, Math.max(64, maxBudgetTokens - wrapperOverhead), true);
  return `${PRIOR_CONTEXT_HEADER}${clampedBody}${PRIOR_CONTEXT_FOOTER}`;
}

export function formatMessagesAsPriorContext(
  messages: readonly Message[],
  native = false,
  maxBudgetTokens?: number,
): string {
  const entries: FormattedHistoryEntry[] = [];
  for (const msg of messages) {
    const text = summarizeMessageForPriorContext(msg, native);
    if (!text) continue;
    entries.push({
      msg,
      text,
      isRealUser: msg.role === 'user' && msg.attributes?.origin?.kind !== 'compaction_summary',
    });
  }
  if (entries.length === 0) return '';

  const rawBody = entries.map((e) => e.text).join('\n\n');
  const full = `${PRIOR_CONTEXT_HEADER}${rawBody}${PRIOR_CONTEXT_FOOTER}`;
  if (maxBudgetTokens === undefined || estimateTextTokens(full) <= maxBudgetTokens) {
    return full;
  }

  const wrapperTokens =
    estimateTextTokens(`${PRIOR_CONTEXT_HEADER}${PRIOR_CONTEXT_FOOTER}`) +
    estimateTextTokens(OMITTED_TURNS_MARKER) +
    16;
  const innerBudget = Math.max(128, maxBudgetTokens - wrapperTokens);

  const turns: FormattedHistoryEntry[][] = [];
  for (const entry of entries) {
    if (entry.isRealUser || turns.length === 0) {
      turns.push([entry]);
    } else {
      turns.at(-1)!.push(entry);
    }
  }

  if (turns.length === 1) {
    const singleTurnText = turns[0]!.map((e) => e.text).join('\n\n');
    return wrapPriorContextBody(truncateTextToTokens(singleTurnText, innerBudget), maxBudgetTokens);
  }

  let firstTurnIdx = turns.findIndex((t) => t[0]!.isRealUser);
  if (firstTurnIdx < 0) firstTurnIdx = 0;
  const firstTurn = turns[firstTurnIdx]!;
  const firstUserCap = Math.max(64, Math.floor(innerBudget * 0.35));
  const pinnedFirstUser =
    estimateTextTokens(firstTurn[0]!.text) > firstUserCap
      ? truncateTextToTokens(firstTurn[0]!.text, firstUserCap)
      : firstTurn[0]!.text;

  let remaining = Math.max(64, innerBudget - estimateTextTokens(pinnedFirstUser) - 4);
  const selectedTailTurns: string[] = [];
  let omitted = firstTurnIdx > 0;

  for (let i = turns.length - 1; i > firstTurnIdx; i -= 1) {
    const groupText = turns[i]!.map((e) => e.text).join('\n\n');
    const groupTokens = estimateTextTokens(groupText) + 4;
    if (groupTokens <= remaining) {
      selectedTailTurns.unshift(groupText);
      remaining -= groupTokens;
    } else {
      if (selectedTailTurns.length === 0) {
        const latestItems = turns[i]!;
        const latestHead = latestItems[0]!;
        const headCap = Math.max(32, Math.floor(remaining * 0.4));
        const clampedHead =
          estimateTextTokens(latestHead.text) > headCap
            ? truncateTextToTokens(latestHead.text, headCap)
            : latestHead.text;
        const restText = latestItems
          .slice(1)
          .map((e) => e.text)
          .join('\n\n');
        const restBudget = Math.max(32, remaining - estimateTextTokens(clampedHead) - 4);
        const clampedRest = restText ? truncateTextToTokens(restText, restBudget, true) : '';
        selectedTailTurns.unshift(clampedRest ? `${clampedHead}\n\n${clampedRest}` : clampedHead);
      }
      omitted = true;
      break;
    }
  }

  const firstTurnRest = firstTurn
    .slice(1)
    .map((e) => e.text)
    .join('\n\n');
  let includeFirstRest = false;
  if (!omitted && firstTurnRest) {
    if (estimateTextTokens(firstTurnRest) + 4 <= remaining) {
      includeFirstRest = true;
    } else {
      omitted = true;
    }
  }

  const sections = [
    pinnedFirstUser,
    ...(includeFirstRest ? [firstTurnRest] : []),
    ...(omitted ? [OMITTED_TURNS_MARKER] : []),
    ...selectedTailTurns,
  ];
  return wrapPriorContextBody(sections.join('\n\n'), maxBudgetTokens);
}

export function computeExternalSessionSyncPlan(
  rawMessages: readonly Message[],
  prev: ExternalPersistenceRecord | ExternalSessionSyncState,
  native = true,
  pendingPromptIds?: ReadonlySet<string>,
  options?: { readonly currentCwd?: string; readonly maxBudgetTokens?: number },
): ExternalSessionSyncPlan {
  const messages = filterSyncableMessages(rawMessages);
  let last = messages.length - 1;
  while (last >= 0 && isInjectedUserMessage(messages[last]!)) last -= 1;
  const current = messages[last];
  if (last < 0 || current?.role !== 'user' || current.attributes?.origin?.kind === 'compaction_summary') {
    throw new Error('Cannot safely start the external session without a user prompt.');
  }
  let start = last;
  while (start > 0) {
    const previous = messages[start - 1]!;
    if (previous.role !== 'user' || previous.attributes?.origin?.kind === 'compaction_summary') break;
    if (!isInjectedUserMessage(previous) && !pendingPromptIds?.has(previous.attributes?.promptId ?? '')) break;
    start -= 1;
  }

  let canResume = false;
  if ('syncedFingerprints' in prev) {
    const count = prev.syncedFingerprints.length;
    canResume =
      prev.forceReset !== true &&
      count > 0 &&
      start >= count &&
      !prev.syncedFingerprints.some((hash, i) => fingerprintMessage(messages[i]!) !== hash) &&
      messages.slice(count, start).every(isInjectedUserMessage);
  } else {
    const hasPersistence = typeof prev.persistence === 'string' && prev.persistence.trim().length > 0;
    const cwdMatches =
      options?.currentCwd === undefined || prev.cwd === undefined || prev.cwd === options.currentCwd;
    canResume =
      prev.forceReset !== true &&
      hasPersistence &&
      cwdMatches &&
      prev.syncedCount > 0 &&
      start >= prev.syncedCount &&
      typeof prev.lastHash === 'string' &&
      prev.lastHash.length > 0 &&
      fingerprintMessage(messages[prev.syncedCount - 1]!) === prev.lastHash &&
      messages.slice(prev.syncedCount, start).every(isInjectedUserMessage);
  }

  if (canResume) {
    return {
      resetSession: false,
      priorContextText: '',
      promptMessages: messages.slice(start).filter((m) => !isInjectedUserMessage(m)),
    };
  }

  return {
    resetSession: true,
    priorContextText: formatMessagesAsPriorContext(
      messages.slice(0, start),
      native,
      options?.maxBudgetTokens,
    ),
    promptMessages: messages.slice(start).filter((m) => !isInjectedUserMessage(m)),
  };
}
