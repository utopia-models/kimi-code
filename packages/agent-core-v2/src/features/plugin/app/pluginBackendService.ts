import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { createDecorator, type LiveRef, ref, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { parseBooleanEnv } from '#/_base/utils/env';
import { type EnvironmentResolver, IEnvironmentService } from '#/app/environment/environment';
import { IFlagService } from '#/app/flag/flag';
import { IProjectService } from '#/app/project/project';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { Error2, ErrorCodes } from '#/errors';
import type { IHostProcess } from '#/os/interface/hostProcess';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { UI_PLUGINS_FLAG_ENV, UI_PLUGINS_FLAG_ID } from './flag';
import { IPluginService } from './plugin';
import { PLUGIN_BACKEND_RUNNER_SCRIPT } from './pluginBackendRunnerScript';
import { IPluginRuntimeProviderService } from './runtimeProviders';
import {
  normalizePluginId,
  type PluginBackendRuntimeEntry,
  type PluginDiagnostic,
  type PluginInfo,
} from './types';
import type {
  PluginAgentApprovalRequest,
  PluginAgentApprovalResponse,
  PluginAgentCompactResult,
  PluginAgentQuestionRequest,
  PluginAgentQuestionResponse,
  PluginAgentSessionEvent,
  PluginAgentSteerInput,
  PluginAgentSteerResult,
  PluginAgentTurnInput,
  PluginAgentTurnResult,
  RegisterPluginAgentInput,
} from './uiContract';
import { IPluginUiGovernanceService } from './uiGovernance';

export type ExternalContextEvent =
  | { readonly type: 'context_usage'; readonly usedTokens: number; readonly maxTokens: number }
  | { readonly type: 'compaction'; readonly status: 'in_progress' | 'completed' | 'failed' | 'cancelled' };

export type ExternalHarnessStreamEvent = PluginAgentSessionEvent;

export type BackendApprovalRequest = PluginAgentApprovalRequest;
export type BackendApprovalResponse = PluginAgentApprovalResponse;
export type BackendQuestionRequest = PluginAgentQuestionRequest;
export type BackendQuestionResponse = PluginAgentQuestionResponse;

export interface CallPluginBackendOptions {
  readonly pluginId: string;
  readonly method: string;
  readonly args?: unknown;
  readonly hasArgs?: boolean;
  readonly sessionId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface StreamPluginBackendOptions extends CallPluginBackendOptions {
  readonly caller?: 'ui' | 'harness';
  readonly onEvent?: (event: ExternalHarnessStreamEvent) => void;
  readonly onRequestApproval?: (req: BackendApprovalRequest) => Promise<BackendApprovalResponse>;
  readonly onRequestQuestion?: (req: BackendQuestionRequest) => Promise<BackendQuestionResponse>;
}

export interface OpenPluginAgentSessionInput {
  readonly pluginId: string;
  readonly providerId: string;
  readonly sessionId: string;
  readonly agentId: string;
  readonly persistence?: string;
  readonly externalSessionId?: string;
  readonly onEvent: (event: PluginAgentSessionEvent) => void;
  readonly onRequestApproval: (req: BackendApprovalRequest) => Promise<BackendApprovalResponse>;
  readonly onRequestQuestion: (req: BackendQuestionRequest) => Promise<BackendQuestionResponse>;
  readonly signal?: AbortSignal;
}

export interface IPluginAgentSessionHandle {
  readonly handleId: string;
  readonly pluginId: string;
  readonly providerId: string;
  readonly hasSteer: boolean;
  readonly hasCompact: boolean;
  readonly hasCancel: boolean;
  readonly isClosed: boolean;
  send(
    turn: Omit<PluginAgentTurnInput, 'signal'>,
    signal?: AbortSignal,
  ): Promise<PluginAgentTurnResult>;
  steer(input: PluginAgentSteerInput): Promise<PluginAgentSteerResult>;
  compact(instruction: string | undefined, signal?: AbortSignal): Promise<PluginAgentCompactResult>;
  cancel(): Promise<void>;
  close(): Promise<void>;
}

export interface IPluginBackendService {
  readonly _serviceBrand: undefined;
  call(input: CallPluginBackendOptions): Promise<unknown>;
  streamCall(input: StreamPluginBackendOptions): Promise<unknown>;
  openAgentSession(input: OpenPluginAgentSessionInput): Promise<IPluginAgentSessionHandle>;
  reconcile(): Promise<void>;
  stopPlugin(pluginId: string): Promise<void>;
  stopAll(): Promise<void>;
}

export const IPluginBackendService: ServiceIdentifier<IPluginBackendService> = createDecorator<IPluginBackendService>('pluginBackendService');

type RunnerIo = { readonly stdin?: NodeJS.ReadableStream; readonly stdout?: NodeJS.WritableStream };
type PendingBackendRpc = {
  readonly method: string;
  readonly plainError?: boolean;
  readonly resolve: (v: unknown) => void;
  readonly reject: (e: Error) => void;
  readonly cleanup: () => void;
  readonly onEvent?: (event: ExternalHarnessStreamEvent) => void;
  readonly onRequestApproval?: (req: BackendApprovalRequest) => Promise<BackendApprovalResponse>;
  readonly onRequestQuestion?: (req: BackendQuestionRequest) => Promise<BackendQuestionResponse>;
};
type HostSessionEntry = {
  readonly handleId: string;
  readonly providerId: string;
  readonly onEvent: (event: PluginAgentSessionEvent) => void;
  readonly onRequestApproval: (req: BackendApprovalRequest) => Promise<BackendApprovalResponse>;
  readonly onRequestQuestion: (req: BackendQuestionRequest) => Promise<BackendQuestionResponse>;
  closed: boolean;
};
type PooledProc = {
  readonly pluginId: string;
  readonly sig: string;
  readonly proc: IHostProcess;
  readonly lease: Awaited<ReturnType<EnvironmentResolver['acquireWhenReady']>>;
  readonly pending: Map<string, PendingBackendRpc>;
  readonly sessions: Map<string, HostSessionEntry>;
  stderrTail: string;
  closed: boolean;
  stopping?: Promise<void>;
};

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPubMethod = (n: string): boolean => n.length > 0 && n !== 'then' && n !== 'activate' && !n.startsWith('_');
const abortErr = (r?: unknown): Error =>
  r instanceof Error && r.name === 'AbortError' ? r : Object.assign(new Error('Plugin backend call aborted'), { name: 'AbortError' });
const fail = (msg: string): Error2 => new Error2(ErrorCodes.VALIDATION_FAILED, msg);

function safeWriteProcStdin(h: PooledProc, payload: Record<string, unknown>, onErr?: (err: Error) => void): void {
  if (h.closed) {
    onErr?.(fail(`Backend for "${h.pluginId}" is closed`));
    return;
  }
  try {
    h.proc.stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
      if (err) onErr?.(fail(err.message));
    });
  } catch (err) {
    onErr?.(fail(err instanceof Error ? err.message : String(err)));
  }
}

let runnerModPromise: Promise<{ runPluginBackendServer: (entryPath: string, io?: RunnerIo) => Promise<void> }> | undefined;
export async function runPluginBackendServer(entryPath: string, io?: RunnerIo): Promise<void> {
  runnerModPromise ??= import(`data:text/javascript;base64,${Buffer.from(PLUGIN_BACKEND_RUNNER_SCRIPT, 'utf8').toString('base64')}`);
  return (await runnerModPromise).runPluginBackendServer(entryPath, io);
}

export class PluginBackendService extends Service implements IPluginBackendService {
  declare readonly _serviceBrand: undefined;
  private readonly procs = new Map<string, PooledProc>();
  private readonly inflight = new Map<string, Promise<PooledProc>>();
  private readonly reaping = new Set<Promise<void>>();
  private reconcileQueue: Promise<void> = Promise.resolve();
  private seq = 0;
  private disposed = false;

  constructor(
    @IPluginService private readonly plugins: IPluginService,
    @IEnvironmentService private readonly envResolver: EnvironmentResolver,
    @ref(IPluginUiGovernanceService) private readonly govRef?: LiveRef<IPluginUiGovernanceService>,
    @ref(IFlagService) private readonly flagsRef?: LiveRef<IFlagService>,
    @ref(IPluginRuntimeProviderService) private readonly runtimeProvidersRef?: LiveRef<IPluginRuntimeProviderService>,
    @ref(ISessionManager) private readonly sessionsRef?: LiveRef<ISessionManager>,
    @ref(ISessionIndex) private readonly indexRef?: LiveRef<ISessionIndex>,
    @ref(IProjectService) private readonly projectsRef?: LiveRef<IProjectService>,
  ) {
    super();
    this._register(
      this.plugins.onDidMutate((e) => {
        if (e.mutation.kind === 'disable' || e.mutation.kind === 'remove' || e.mutation.kind === 'update') {
          void this.enqueueReconcile(async () => {
            await this.stopPlugin(e.mutation.id);
          });
        }
      }),
    );
    this._register(
      this.plugins.onDidReload((e) => {
        e.waitUntil(
          this.enqueueReconcile(async () => {
            await this.stopAll();
            await this.reconcileInternal();
          }),
        );
      }),
    );
    const bind = <T>(r: LiveRef<T> | undefined, fn: (v: T) => void) => {
      if (r?.current) fn(r.current);
      else if (r) {
        let ok = false;
        this._register(r.onDidChange(() => { if (!ok && r.current) { ok = true; fn(r.current); } }));
      }
    };
    bind(govRef, (g) =>
      this._register(
        g.onDidChange((e) => {
          if (e.kind === 'settings') {
            void this.pushSettingsToRunningPlugin(e.pluginId);
            return;
          }
          if (e.kind === 'remove') {
            void this.enqueueReconcile(() => this.stopPlugin(e.pluginId));
            return;
          }
          if (e.kind === 'install' || e.kind === 'governance') {
            void this.reconcile();
          }
        }),
      ),
    );
    bind(flagsRef, (f) => {
      if (f.onDidChangeFlags) {
        this._register(
          f.onDidChangeFlags(() => {
            if (!f.enabled(UI_PLUGINS_FLAG_ID)) void this.enqueueReconcile(() => this.stopAll());
            else void this.reconcile();
          }),
        );
      }
      if (f.enabled(UI_PLUGINS_FLAG_ID)) void this.reconcile();
    });
    if (!flagsRef && parseBooleanEnv(process.env[UI_PLUGINS_FLAG_ENV]) === true) {
      void this.reconcile();
    }
    this.unitBook.register(() => {
      this.disposed = true;
      return this.stopAll();
    }, 'plugin-backend-shutdown');
  }

  private isUiPluginsEnabled(): boolean {
    if (this.flagsRef?.current) return this.flagsRef.current.enabled(UI_PLUGINS_FLAG_ID);
    return parseBooleanEnv(process.env[UI_PLUGINS_FLAG_ENV]) === true;
  }

  private enqueueReconcile(work: () => Promise<void>): Promise<void> {
    const next = this.reconcileQueue.then(work, work);
    this.reconcileQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  reconcile(): Promise<void> {
    return this.enqueueReconcile(() => this.reconcileInternal());
  }

  private async reconcileInternal(): Promise<void> {
    if (this.disposed) return;
    if (!this.isUiPluginsEnabled()) {
      await this.stopAll();
      return;
    }
    let summaries: Awaited<ReturnType<IPluginService['listPlugins']>>;
    try {
      summaries = await this.plugins.listPlugins();
    } catch {
      return;
    }

    const eligibleIds = new Set<string>();
    for (const summary of summaries) {
      if (!summary.enabled || summary.state !== 'ok') continue;
      let info: PluginInfo;
      let entry: PluginBackendRuntimeEntry | undefined;
      try {
        [info, entry] = await Promise.all([
          this.plugins.getPluginInfo({ id: summary.id, refreshLocalModifications: false }),
          this.plugins.backendEntry?.(summary.id) ?? Promise.resolve(undefined),
        ]);
      } catch {
        continue;
      }
      if (!entry || !entry.enabled) continue;
      const gov = this.govRef?.current;
      const governanceUi = info.manifest?.ui ?? { trustLevel: 'local-process' as const };
      const localTrusted =
        info.managed === true ||
        (gov ? await gov.isLocalProcessTrusted(info.id, governanceUi, info.trustLevel ?? 'local-process') : true);
      if (!localTrusted) continue;
      const activationEvents = info.manifest?.activationEvents ?? info.manifest?.ui?.activationEvents ?? [];
      const hasOnStartup = activationEvents.includes('onStartup');
      const declaredProvidersScope = (info.manifest?.ui?.permissions?.scopes ?? []).includes('providers:register');
      const hasProvidersScope =
        info.managed === true
          ? declaredProvidersScope
          : gov
            ? await gov.hasActiveScope(info.id, info.manifest?.ui, 'providers:register')
            : false;
      if (!hasProvidersScope && !hasOnStartup) continue;

      eligibleIds.add(info.id);
      try {
        await this.acquire(info.id, entry, info);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.plugins.setRuntimeDiagnostics?.(info.id, [{ severity: 'error', message }]);
        await gov?.appendDiagnostic(info.id, { kind: 'runtime-error', message }).catch(() => undefined);
      }
    }

    for (const runningId of Array.from(this.procs.keys())) {
      if (eligibleIds.has(runningId)) continue;
      const entry = await this.plugins.backendEntry?.(runningId).catch(() => undefined);
      if (!entry || !entry.enabled) {
        await this.stopPlugin(runningId);
      }
    }
  }

  private async pushSettingsToRunningPlugin(rawPluginId: string): Promise<void> {
    const pluginId = normalizePluginId(rawPluginId.trim());
    const proc = this.procs.get(pluginId);
    if (!proc || proc.closed) return;
    const gov = this.govRef?.current;
    if (!gov) return;
    try {
      const info = await this.plugins.getPluginInfo({ id: pluginId, refreshLocalModifications: false });
      const settings = await gov.getResolvedSettings(info.id, info.manifest?.ui);
      safeWriteProcStdin(proc, { type: 'host.event', event: 'settings.change', settings: { ...settings } });
    } catch {}
  }

  call(input: CallPluginBackendOptions): Promise<unknown> {
    return this.invokeBackend(input, false);
  }

  streamCall(input: StreamPluginBackendOptions): Promise<unknown> {
    return this.invokeBackend(input, true);
  }

  async openAgentSession(input: OpenPluginAgentSessionInput): Promise<IPluginAgentSessionHandle> {
    if (this.disposed) throw fail('Server is shutting down');
    if (input.signal?.aborted) throw abortErr(input.signal.reason);
    if (!this.isUiPluginsEnabled()) {
      throw fail('UI plugins experimental flag "ui_plugins" is disabled');
    }
    const pluginId = normalizePluginId(input.pluginId.trim());
    const providerId = input.providerId.trim();
    const [info, entry] = await Promise.all([
      this.plugins.getPluginInfo({ id: pluginId, refreshLocalModifications: false }),
      this.plugins.backendEntry?.(pluginId) ?? Promise.resolve(undefined),
    ]);
    if (!info.enabled || info.state !== 'ok') throw fail(`Plugin "${pluginId}" is not enabled`);
    if (!entry || !entry.enabled) {
      throw fail(`Backend on plugin "${pluginId}" is disabled until local-process trust is approved`);
    }
    const handle = await this.acquire(pluginId, entry, info);
    if (input.signal?.aborted) throw abortErr(input.signal.reason);

    const handleId = `as_${randomUUID()}`;
    const sessionEntry: HostSessionEntry = {
      handleId,
      providerId,
      onEvent: input.onEvent,
      onRequestApproval: input.onRequestApproval,
      onRequestQuestion: input.onRequestQuestion,
      closed: false,
    };
    handle.sessions.set(handleId, sessionEntry);

    let caps: Record<string, unknown>;
    const initialPersistence = input.persistence ?? input.externalSessionId;
    try {
      const rawCaps = await this.rpc(
        handle,
        {
          type: 'agent.session.open',
          handleId,
          providerId,
          sessionId: input.sessionId,
          agentId: input.agentId,
          ...(initialPersistence !== undefined
            ? { persistence: initialPersistence, externalSessionId: initialPersistence }
            : {}),
        },
        `openSession(${providerId})`,
        30_000,
        input.signal,
        { plainError: true },
      );
      caps = isRec(rawCaps) ? rawCaps : {};
    } catch (err) {
      handle.sessions.delete(handleId);
      throw err;
    }

    const hasSteer = caps['hasSteer'] === true;
    const hasCompact = caps['hasCompact'] === true;
    const hasCancel = caps['hasCancel'] === true;

    return {
      handleId,
      pluginId,
      providerId,
      hasSteer,
      hasCompact,
      hasCancel,
      get isClosed() {
        return sessionEntry.closed || handle.closed;
      },
      send: async (turn, signal) => {
        const res = await this.rpc(
          handle,
          { type: 'agent.session.send', handleId, turn },
          `send(${providerId})`,
          0,
          signal,
          { plainError: true },
        );
        return (isRec(res) ? res : {}) as PluginAgentTurnResult;
      },
      steer: async (steerInput) => {
        if (!hasSteer || sessionEntry.closed || handle.closed) return { handled: false };
        const res = await this.rpc(
          handle,
          { type: 'agent.session.steer', handleId, input: steerInput },
          `steer(${providerId})`,
          15_000,
          undefined,
          { plainError: true },
        );
        return (isRec(res) ? res : { handled: true }) as PluginAgentSteerResult;
      },
      compact: async (instruction, signal) => {
        if (!hasCompact) return { unsupported: true };
        const res = await this.rpc(
          handle,
          {
            type: 'agent.session.compact',
            handleId,
            ...(instruction !== undefined ? { instruction } : {}),
          },
          `compact(${providerId})`,
          0,
          signal,
          { plainError: true },
        );
        return (isRec(res) ? res : {}) as PluginAgentCompactResult;
      },
      cancel: async () => {
        if (sessionEntry.closed || handle.closed) return;
        await this.rpc(
          handle,
          { type: 'agent.session.cancel', handleId },
          `cancel(${providerId})`,
          5_000,
          undefined,
          { plainError: true },
        ).catch(() => undefined);
      },
      close: async () => {
        if (sessionEntry.closed) return;
        sessionEntry.closed = true;
        handle.sessions.delete(handleId);
        if (handle.closed) return;
        await this.rpc(
          handle,
          { type: 'agent.session.close', handleId },
          `close(${providerId})`,
          5_000,
          undefined,
          { plainError: true },
        ).catch(() => undefined);
      },
    };
  }

  private async invokeBackend(input: StreamPluginBackendOptions, streaming: boolean): Promise<unknown> {
    if (this.disposed) throw fail('Server is shutting down');
    if (input.signal?.aborted) throw abortErr(input.signal.reason);
    if (!this.isUiPluginsEnabled()) {
      throw fail('UI plugins experimental flag "ui_plugins" is disabled');
    }
    const pluginId = normalizePluginId(input.pluginId.trim()), method = input.method.trim();
    if (!pluginId || !isPubMethod(method)) throw fail(`Invalid backend method "${method}" on plugin "${pluginId}"`);
    const entry = await this.plugins.backendEntry?.(pluginId);
    if (!entry || !entry.enabled) {
      const info = await this.plugins.getPluginInfo({ id: pluginId, refreshLocalModifications: false });
      if (!info.enabled || info.state !== 'ok') throw fail(`Plugin "${pluginId}" is not enabled`);
      if (!entry) throw fail(`Plugin "${pluginId}" does not declare a backend`);
      throw fail(`Backend on plugin "${pluginId}" is disabled until local-process trust is approved`);
    }
    const handle = await this.acquire(pluginId, entry);
    if ((input.signal as AbortSignal | undefined)?.aborted) throw abortErr(input.signal?.reason);
    const sCtx = await this.resolveSession(input.sessionId);
    const timeoutMs = streaming
      ? (input.timeoutMs && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.floor(input.timeoutMs) : 0)
      : (input.timeoutMs && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.min(Math.floor(input.timeoutMs), 600_000) : 120_000);
    const hasArgs = input.hasArgs ?? input.args !== undefined;
    const caller = input.caller ?? (streaming ? 'harness' : 'ui');
    return this.rpc(
      handle,
      { type: 'call', method, ...(hasArgs ? { args: input.args, hasArgs: true } : {}), ctx: { caller, pluginId, pluginRoot: entry.pluginRoot, ...sCtx } },
      method,
      timeoutMs,
      input.signal,
      input,
    );
  }

  async stopPlugin(id: string): Promise<void> {
    const key = normalizePluginId(id);
    await this.inflight.get(key)?.catch(() => undefined);
    const cur = this.procs.get(key);
    if (cur) {
      this.procs.delete(key);
      await this.killHandle(cur, `Plugin "${key}" backend stopped`);
    } else {
      this.runtimeProvidersRef?.current?.unregisterPluginProviders(key);
    }
    if (this.reaping.size > 0) await Promise.allSettled(this.reaping);
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled([...new Set([...this.procs.keys(), ...this.inflight.keys()])].map((id) => this.stopPlugin(id)));
    if (this.reaping.size > 0) await Promise.allSettled(this.reaping);
  }

  private async resolveSession(raw?: string): Promise<Record<string, string>> {
    const sid = raw?.trim() ?? '';
    if (!sid) return {};
    const live = this.sessionsRef?.current?.get(sid);
    if (live) {
      try {
        const sc = live.accessor.get(ISessionContext);
        let cwd = sc.cwd;
        try { cwd = live.accessor.get(ISessionWorkspaceContext).workDir || cwd; } catch {}
        const proj = await this.projectsRef?.current?.get(sc.workspaceId).catch(() => undefined);
        return { sessionId: sc.sessionId, cwd, workspaceRoot: proj?.root ?? cwd };
      } catch {}
    }
    const idx = await this.indexRef?.current?.get(sid).catch(() => undefined);
    if (!idx) return {};
    const proj = await this.projectsRef?.current?.get(idx.projectId).catch(() => undefined);
    const cwd = idx.cwd ?? proj?.root;
    return cwd ? { sessionId: idx.id, cwd, workspaceRoot: proj?.root ?? cwd } : {};
  }

  private async acquire(pluginId: string, entry: PluginBackendRuntimeEntry, info?: PluginInfo): Promise<PooledProc> {
    const sig = JSON.stringify([entry.command, entry.args, entry.cwd, Object.entries(entry.env).toSorted(([a], [b]) => a.localeCompare(b)), entry.resolvedEntry]);
    const existing = this.procs.get(pluginId);
    if (existing && !existing.closed && existing.sig === sig) return existing;
    const active = this.inflight.get(pluginId);
    if (active) { const w = await active; if (!w.closed && w.sig === sig) return w; }
    const task = (async () => {
      if (this.disposed) throw fail('Server is shutting down');
      const cur = this.procs.get(pluginId);
      if (cur && !cur.closed && cur.sig === sig) return cur;
      if (cur) { this.procs.delete(pluginId); await this.killHandle(cur, 'Backend restarted'); }
      const spawned = await this.spawnProc(pluginId, entry, sig, info);
      if (this.disposed) { await this.killHandle(spawned, 'Server is shutting down'); throw fail('Server is shutting down'); }
      this.procs.set(pluginId, spawned);
      return spawned;
    })();
    this.inflight.set(pluginId, task);
    try { return await task; } finally { if (this.inflight.get(pluginId) === task) this.inflight.delete(pluginId); }
  }

  private async handleHostRequest(
    h: PooledProc,
    reqId: string,
    kind: string,
    payload: unknown,
    handleId?: string,
  ): Promise<void> {
    try {
      let result: unknown = null;
      if (kind === 'getSettings') {
        const gov = this.govRef?.current;
        if (!gov) {
          result = {};
        } else {
          const info = await this.plugins.getPluginInfo({ id: h.pluginId, refreshLocalModifications: false });
          result = { ...(await gov.getResolvedSettings(info.id, info.manifest?.ui)) };
        }
      } else if (kind === 'setDiagnostics') {
        const rawItems = isRec(payload) && Array.isArray(payload['items']) ? payload['items'] : [];
        const items: PluginDiagnostic[] = [];
        for (const it of rawItems) {
          if (
            isRec(it) &&
            (it['severity'] === 'info' || it['severity'] === 'warn' || it['severity'] === 'error') &&
            typeof it['message'] === 'string' &&
            it['message'].trim().length > 0
          ) {
            items.push({ severity: it['severity'], message: it['message'].trim() });
          } else {
            throw new Error('Diagnostic item must have severity ("info" | "warn" | "error") and non-empty message');
          }
        }
        this.plugins.setRuntimeDiagnostics?.(h.pluginId, items);
        result = { ok: true };
      } else if (kind === 'agents.register') {
        const svc = this.runtimeProvidersRef?.current;
        if (!svc) throw new Error('Runtime provider service is unavailable');
        const regRes = await svc.registerProvider(h.pluginId, payload as RegisterPluginAgentInput);
        result = { providerId: regRes.providerId, modelIds: [...regRes.modelIds] };
      } else if (kind === 'agents.unregister') {
        const svc = this.runtimeProvidersRef?.current;
        const providerId = isRec(payload) && typeof payload['id'] === 'string' ? payload['id'] : '';
        const removed = svc ? await svc.unregisterProvider(h.pluginId, providerId) : false;
        result = { ok: true, removed };
      } else if (kind === 'session.approval') {
        const se = handleId ? h.sessions.get(handleId) : undefined;
        if (!se || se.closed) result = { approved: false, reason: 'Session closed' };
        else result = await se.onRequestApproval((isRec(payload) ? payload : { description: 'Approval requested' }) as unknown as BackendApprovalRequest);
      } else if (kind === 'session.question') {
        const se = handleId ? h.sessions.get(handleId) : undefined;
        if (!se || se.closed) result = { answers: {}, dismissed: true };
        else result = await se.onRequestQuestion((isRec(payload) ? payload : { questions: [] }) as unknown as BackendQuestionRequest);
      } else {
        throw new Error(`Unsupported host request kind "${kind}"`);
      }
      safeWriteProcStdin(h, { type: 'host.response', reqId, ok: true, result });
    } catch (err) {
      safeWriteProcStdin(h, {
        type: 'host.response',
        reqId,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async spawnProc(
    pluginId: string,
    entry: PluginBackendRuntimeEntry,
    sig: string,
    cachedInfo?: PluginInfo,
  ): Promise<PooledProc> {
    const lease = await this.envResolver.acquireWhenReady({ environmentId: 'local' }, ['process']);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, entry.env);
    let proc: IHostProcess;
    try { proc = lease.track(await lease.environment.process!.spawn(entry.command, entry.args, { cwd: entry.cwd, env })); }
    catch (e) { lease.dispose(); throw fail(`Failed to start backend for "${pluginId}": ${e instanceof Error ? e.message : String(e)}`); }
    const h: PooledProc = { pluginId, sig, lease, proc, pending: new Map(), sessions: new Map(), stderrTail: '', closed: false };
    const dec = new StringDecoder('utf8');
    let buf = '';
    const handleControlReq = async (callId: string, reqId: string, kind: string, payload: unknown, w: PendingBackendRpc): Promise<void> => {
      try {
        let result: unknown;
        if (kind === 'approval') {
          if (!w.onRequestApproval) result = { approved: false, reason: 'Approval handler unavailable' };
          else result = await w.onRequestApproval((isRec(payload) ? payload : { description: 'Approval requested' }) as unknown as BackendApprovalRequest);
        } else if (kind === 'question') {
          if (!w.onRequestQuestion) result = { answers: {}, dismissed: true };
          else result = await w.onRequestQuestion((isRec(payload) ? payload : { questions: [] }) as unknown as BackendQuestionRequest);
        } else {
          throw new Error(`Unsupported control request kind "${kind}"`);
        }
        safeWriteProcStdin(h, { id: callId, reqId, type: 'control.response', ok: true, result });
      } catch (err) {
        safeWriteProcStdin(h, { id: callId, reqId, type: 'control.response', ok: false, message: err instanceof Error ? err.message : String(err) });
      }
    };
    const onLine = (raw: string): void => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (!line) return;
      let msg: unknown;
      try { msg = JSON.parse(line); } catch { return; }
      if (!isRec(msg)) return;
      if (msg['type'] === 'host.request') {
        const reqId = typeof msg['reqId'] === 'string' ? msg['reqId'] : '';
        const kind = typeof msg['kind'] === 'string' ? msg['kind'] : '';
        const handleId = typeof msg['handleId'] === 'string' ? msg['handleId'] : undefined;
        if (reqId) void this.handleHostRequest(h, reqId, kind, msg['payload'], handleId);
        return;
      }
      if (msg['type'] === 'agent.session.event') {
        const handleId = typeof msg['handleId'] === 'string' ? msg['handleId'] : '';
        const se = h.sessions.get(handleId);
        if (se && !se.closed && isRec(msg['event']) && typeof msg['event']['type'] === 'string') {
          try { se.onEvent(msg['event'] as unknown as PluginAgentSessionEvent); } catch {}
        }
        return;
      }
      if (typeof msg['id'] !== 'string' && typeof msg['id'] !== 'number') return;
      const callKey = String(msg['id']);
      const w = h.pending.get(callKey);
      if (!w) return;
      if (msg['type'] === 'event') {
        if (isRec(msg['event']) && typeof msg['event']['type'] === 'string') {
          try { w.onEvent?.(msg['event'] as unknown as ExternalHarnessStreamEvent); } catch {}
        }
        return;
      }
      if (msg['type'] === 'control.request') {
        const reqId = typeof msg['reqId'] === 'string' ? msg['reqId'] : '';
        const kind = typeof msg['kind'] === 'string' ? msg['kind'] : '';
        if (reqId) void handleControlReq(callKey, reqId, kind, msg['payload'], w);
        return;
      }
      h.pending.delete(callKey); w.cleanup();
      if (msg['ok'] === true) w.resolve(Object.hasOwn(msg, 'result') ? msg['result'] : null);
      else {
        const errMsg = typeof msg['message'] === 'string' && msg['message'] ? msg['message'] : `Backend call "${w.method}" failed`;
        w.reject(w.plainError ? new Error(errMsg) : fail(errMsg));
      }
    };
    const drain = () => { for (;;) { const i = buf.indexOf('\n'); if (i === -1) break; const l = buf.slice(0, i); buf = buf.slice(i + 1); onLine(l); } };
    const onClose = (exited: boolean) => {
      if (h.closed) return;
      h.closed = true;
      if (this.procs.get(pluginId) === h) this.procs.delete(pluginId);
      for (const se of h.sessions.values()) se.closed = true;
      h.sessions.clear();
      this.runtimeProvidersRef?.current?.unregisterPluginProviders(pluginId);
      buf += dec.end(); drain(); if (buf) { const t = buf; buf = ''; onLine(t); }
      const msg = `Backend process for "${pluginId}" exited${h.stderrTail.trim() ? `: ${h.stderrTail.trim()}` : ''}`;
      for (const [id, w] of Array.from(h.pending)) {
        h.pending.delete(id);
        w.cleanup();
        w.reject(w.plainError ? new Error(msg) : fail(msg));
      }
      if (exited) { void proc.dispose(); lease.dispose(); } else void this.killHandle(h, msg);
    };
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', (c: Buffer | string) => { if (!h.closed) { buf += typeof c === 'string' ? c : dec.write(c); drain(); } });
    proc.stdout.on('end', () => onClose(false));
    proc.stdout.on('close', () => onClose(false));
    proc.stdout.on('error', () => onClose(false));
    proc.stderr.on('data', (c: Buffer | string) => { h.stderrTail = (h.stderrTail + (typeof c === 'string' ? c : c.toString('utf8'))).slice(-4096); });
    proc.stderr.on('error', () => {});
    void proc.wait().then(() => onClose(true), () => onClose(true));
    try {
      let initialSettings: Record<string, unknown> = {};
      const gov = this.govRef?.current;
      if (gov && cachedInfo) {
        initialSettings = { ...(await gov.getResolvedSettings(cachedInfo.id, cachedInfo.manifest?.ui).catch(() => ({}))) };
      }
      await this.rpc(h, { type: 'init', settings: initialSettings }, '__init__', 30_000);
    } catch (e) {
      await this.killHandle(h, 'Startup failed');
      throw e;
    }
    return h;
  }

  private rpc(
    h: PooledProc,
    frame: Record<string, unknown>,
    method: string,
    timeoutMs: number,
    signal?: AbortSignal,
    hooks?: Pick<StreamPluginBackendOptions, 'onEvent' | 'onRequestApproval' | 'onRequestQuestion'> & {
      readonly plainError?: boolean;
    },
  ): Promise<unknown> {
    if (h.closed || this.disposed) {
      const msg = `Backend for "${h.pluginId}" is closed`;
      return Promise.reject(hooks?.plainError ? new Error(msg) : fail(msg));
    }
    const id = `r_${++this.seq}`;
    return new Promise((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const cancel = () => safeWriteProcStdin(h, { type: 'cancel', id });
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            if (h.pending.delete(id)) {
              cleanup();
              cancel();
              const msg = `Backend method "${method}" timed out after ${timeoutMs}ms`;
              reject(hooks?.plainError ? new Error(msg) : fail(msg));
            }
          }, timeoutMs)
        : undefined;
      timer?.unref?.();
      const cleanup = () => { if (timer !== undefined) clearTimeout(timer); if (onAbort && signal) signal.removeEventListener('abort', onAbort); };
      if (signal) {
        onAbort = () => { if (h.pending.delete(id)) { cleanup(); cancel(); reject(abortErr(signal.reason)); } };
        if (signal.aborted) { cleanup(); reject(abortErr(signal.reason)); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      h.pending.set(id, {
        method,
        ...(hooks?.plainError ? { plainError: true } : {}),
        resolve,
        reject,
        cleanup,
        ...(hooks?.onEvent !== undefined ? { onEvent: hooks.onEvent } : {}),
        ...(hooks?.onRequestApproval !== undefined ? { onRequestApproval: hooks.onRequestApproval } : {}),
        ...(hooks?.onRequestQuestion !== undefined ? { onRequestQuestion: hooks.onRequestQuestion } : {}),
      });
      safeWriteProcStdin(h, { id, ...frame }, (err) => {
        if (h.pending.delete(id)) { cleanup(); reject(hooks?.plainError ? new Error(err.message) : err); }
      });
    });
  }

  private killHandle(h: PooledProc, reason: string): Promise<void> {
    if (h.stopping) return h.stopping;
    const hadOpenSessions = h.sessions.size > 0 && !h.closed;
    const task = (async () => {
      if (hadOpenSessions) {
        await this.rpc(h, { type: 'shutdown' }, '__shutdown__', 1_500).catch(() => undefined);
      }
      h.closed = true;
      for (const se of h.sessions.values()) se.closed = true;
      h.sessions.clear();
      this.runtimeProvidersRef?.current?.unregisterPluginProviders(h.pluginId);
      for (const [id, w] of Array.from(h.pending)) {
        h.pending.delete(id);
        w.cleanup();
        w.reject(w.plainError ? new Error(reason) : fail(reason));
      }
      try { h.proc.stdin.end(); } catch {}
      const wait = (ms: number) => Promise.race([h.proc.wait().then(() => true, () => true), new Promise<false>((r) => { const t = setTimeout(() => r(false), ms); t.unref?.(); })]);
      try { if (!(await wait(250))) { await h.proc.kill(); if (!(await wait(800))) await h.proc.kill('SIGKILL'); } } catch {}
      void h.proc.dispose(); h.lease.dispose();
    })();
    h.stopping = task;
    this.reaping.add(task);
    void task.finally(() => this.reaping.delete(task));
    return task;
  }
}
