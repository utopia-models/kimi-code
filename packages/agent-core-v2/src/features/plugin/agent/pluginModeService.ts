import {
  createDecorator,
  ref,
  type LiveRef,
  type ServiceIdentifier,
  type ServicesAccessor,
} from '#/_base/di/instantiation';
import { combinedDisposable } from '#/_base/di/lifecycle';
import { Service } from '#/_base/di/service';
import { Emitter, type Event } from '#/_base/event';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentReminderService } from '#/features/reminder/reminderService';
import { AgentStatusUpdated } from '#/features/usage/agent/usageEvents';
import { qualifyMcpToolName } from '#/mcpCore/tool-naming';
import { MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { sessionMetadataDataKey } from '#/session/sessionMetadata/sessionMetadataService';
import { ISessionStateService } from '#/session/state/sessionState';
import { IEventDispatcher } from '#/state/eventDispatcher';

import { IPluginService } from '../app/plugin';
import { normalizePluginId, type EnabledPluginMode } from '../app/types';
import { IPluginUiGovernanceService } from '../app/uiGovernance';

export const PLUGIN_MODES_METADATA_KEY = 'plugin_modes';
export const PLUGIN_MODES_REMINDER_VARIANT = 'plugin_modes';

const MODE_KEY_PARTS_RE = /^([A-Za-z0-9_.-]+(?:@[A-Za-z0-9_.-]+)?):([A-Za-z0-9_.:-]+)$/;

export function normalizePluginModeKey(raw: string): string | undefined {
  const trimmed = raw.trim();
  const match = MODE_KEY_PARTS_RE.exec(trimmed);
  if (match === null) return undefined;
  return `${normalizePluginId(match[1]!)}:${match[2]!.trim()}`;
}

export function normalizePluginModeKeys(modes: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(modes)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of modes) {
    if (typeof item !== 'string') continue;
    const key = normalizePluginModeKey(item);
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function expandModeToolPatterns(mode: EnabledPluginMode): readonly string[] {
  const patterns = new Set<string>();
  for (const rawTool of mode.tools) {
    const trimmed = rawTool.trim();
    if (trimmed.length === 0) continue;
    patterns.add(trimmed);
    if (!trimmed.startsWith('mcp__')) {
      patterns.add(`${mode.pluginId}_${trimmed}`);
      const sepMatch = /^([A-Za-z0-9_.-]+)[:/]([A-Za-z0-9_.:-]+)$/.exec(trimmed);
      if (sepMatch !== null) {
        const runtimeServer = mode.mcpServerMap[sepMatch[1]!];
        if (runtimeServer !== undefined) {
          patterns.add(qualifyMcpToolName(runtimeServer, sepMatch[2]!));
        }
      }
      for (const runtimeServer of mode.mcpRuntimeServerNames) {
        patterns.add(qualifyMcpToolName(runtimeServer, trimmed));
      }
    }
  }
  return [...patterns];
}

export interface ISessionPluginModeService {
  readonly _serviceBrand: undefined;

  readonly activeModes: readonly string[];
  readonly onDidChange: Event<readonly string[]>;
  setActiveModes(modes: readonly string[]): Promise<readonly string[]>;
  ensurePluginsLoaded(): Promise<void>;
  enabledWorkspaceModesSync(): readonly EnabledPluginMode[];
  enabledWorkspaceModes(): Promise<readonly EnabledPluginMode[]>;
  isRuntimeToolAllowed(pluginId: string, toolName: string, exposedName: string): boolean;
  disabledToolPatterns(): readonly string[];
}

export const ISessionPluginModeService: ServiceIdentifier<ISessionPluginModeService> =
  createDecorator<ISessionPluginModeService>('sessionPluginModeService');

export class SessionPluginModeService extends Service implements ISessionPluginModeService {
  declare readonly _serviceBrand: undefined;

  private active: readonly string[] = [];
  private restoredPromise: Promise<void> | null = null;
  private readonly onDidChangeEmitter = this._register(new Emitter<readonly string[]>());
  readonly onDidChange: Event<readonly string[]> = this.onDidChangeEmitter.event;

  constructor(
    @ISessionContext private readonly sessionCtx: ISessionContext,
    @ISessionMetadata private readonly sessionMetadata: ISessionMetadata,
    @ISessionStateService private readonly sessionStates: ISessionStateService,
    @IPluginService private readonly plugins: IPluginService,
    @ref(IPluginUiGovernanceService)
    private readonly governanceRef?: LiveRef<IPluginUiGovernanceService>,
  ) {
    super();
    const initialMeta = this.sessionStates.has(sessionMetadataDataKey)
      ? this.sessionStates.get(sessionMetadataDataKey)
      : undefined;
    if (initialMeta !== undefined) {
      this.active = normalizePluginModeKeys(
        initialMeta.custom?.[PLUGIN_MODES_METADATA_KEY] as readonly unknown[] | undefined,
      );
    }
    this.restoredPromise = this.restoreFromMetadata();
    this._register(
      this.sessionMetadata.onDidChangeMetadata((event) => {
        if (event.changed.includes('custom')) {
          void this.restoreFromMetadata();
        }
      }),
    );
    this._register(
      this.plugins.onDidReload(() => {
        this.onDidChangeEmitter.fire(this.active);
      }),
    );
    this._register(
      this.plugins.onDidMutate(() => {
        this.onDidChangeEmitter.fire(this.active);
      }),
    );
    const attachGovernance = (): void => {
      const gov = this.governanceRef?.current;
      if (gov === undefined) return;
      this._register(
        gov.onDidChange((event) => {
          if (event.kind === 'governance' || event.kind === 'remove') {
            this.onDidChangeEmitter.fire(this.active);
          }
        }),
      );
    };
    attachGovernance();
  }

  private get governance(): IPluginUiGovernanceService | undefined {
    return this.governanceRef?.current;
  }

  get activeModes(): readonly string[] {
    return this.active;
  }

  async ensurePluginsLoaded(): Promise<void> {
    if (this.restoredPromise !== null) {
      await this.restoredPromise.catch(() => undefined);
    }
    await Promise.all([
      this.governance?.warmCache().catch(() => undefined),
      this.plugins.enabledModes?.().catch(() => undefined),
    ]);
  }

  async setActiveModes(modes: readonly string[]): Promise<readonly string[]> {
    if (this.restoredPromise !== null) {
      await this.restoredPromise.catch(() => undefined);
    }
    const normalized = normalizePluginModeKeys(modes);
    const changed = !sameStringList(this.active, normalized);
    this.active = normalized;
    if (changed) {
      this.onDidChangeEmitter.fire(this.active);
    }
    await this.persistToMetadata(normalized);
    return this.active;
  }

  private isPluginAllowedInWorkspace(pluginId: string): boolean {
    if (this.governance?.isPluginActiveInWorkspaceSync === undefined) return true;
    return this.governance.isPluginActiveInWorkspaceSync(
      pluginId,
      this.sessionCtx.workspaceId,
      'modes',
    );
  }

  enabledWorkspaceModesSync(): readonly EnabledPluginMode[] {
    const raw = this.plugins.enabledModesSync?.() ?? [];
    return raw.filter((mode) => this.isPluginAllowedInWorkspace(mode.pluginId));
  }

  async enabledWorkspaceModes(): Promise<readonly EnabledPluginMode[]> {
    await this.governance?.warmCache().catch(() => undefined);
    const raw = (await this.plugins.enabledModes?.()) ?? this.plugins.enabledModesSync?.() ?? [];
    return raw.filter((mode) => this.isPluginAllowedInWorkspace(mode.pluginId));
  }

  isRuntimeToolAllowed(pluginId: string, toolName: string, exposedName: string): boolean {
    const normalizedPluginId = normalizePluginId(pluginId);
    const modes = this.enabledWorkspaceModesSync().filter(
      (mode) => mode.pluginId === normalizedPluginId,
    );
    if (modes.length === 0) return true;
    const claiming = modes.filter(
      (mode) => mode.tools.includes(toolName) || mode.tools.includes(exposedName),
    );
    if (claiming.length === 0) return true;
    const activeSet = new Set(this.active);
    return claiming.some((mode) => activeSet.has(mode.key));
  }

  disabledToolPatterns(): readonly string[] {
    const modes = this.enabledWorkspaceModesSync();
    if (modes.length === 0) return [];
    const activeSet = new Set(this.active);
    const allowed = new Set<string>();
    const inactiveClaimed = new Set<string>();
    for (const mode of modes) {
      if (mode.tools.length === 0) continue;
      const expanded = expandModeToolPatterns(mode);
      if (activeSet.has(mode.key)) {
        for (const pattern of expanded) allowed.add(pattern);
      } else {
        for (const pattern of expanded) inactiveClaimed.add(pattern);
      }
    }
    if (inactiveClaimed.size === 0) return [];
    const blocked: string[] = [];
    for (const pattern of inactiveClaimed) {
      if (!allowed.has(pattern)) blocked.push(pattern);
    }
    return blocked;
  }

  private async restoreFromMetadata(): Promise<void> {
    try {
      await this.sessionMetadata.ready;
      const meta = await this.sessionMetadata.read();
      const persisted = normalizePluginModeKeys(
        meta.custom?.[PLUGIN_MODES_METADATA_KEY] as readonly unknown[] | undefined,
      );
      if (!sameStringList(this.active, persisted)) {
        this.active = persisted;
        this.onDidChangeEmitter.fire(this.active);
      }
    } catch {
    } finally {
      this.restoredPromise = null;
    }
  }

  private async persistToMetadata(modes: readonly string[]): Promise<void> {
    try {
      await this.sessionMetadata.ready;
      const current = await this.sessionMetadata.read();
      const existing = normalizePluginModeKeys(
        current.custom?.[PLUGIN_MODES_METADATA_KEY] as readonly unknown[] | undefined,
      );
      if (sameStringList(existing, modes)) return;
      const nextCustom: Record<string, unknown> = { ...current.custom };
      if (modes.length > 0) {
        nextCustom[PLUGIN_MODES_METADATA_KEY] = [...modes];
      } else {
        delete nextCustom[PLUGIN_MODES_METADATA_KEY];
      }
      await this.sessionMetadata.update({ custom: nextCustom }, { touchUpdatedAt: false });
    } catch {}
  }
}

export interface IAgentPluginModeService {
  readonly _serviceBrand: undefined;
  readonly activeModes: readonly string[];
  readonly hasConfiguredModes: boolean;
  setActiveModes(modes: readonly string[]): Promise<readonly string[]>;
}

export const IAgentPluginModeService: ServiceIdentifier<IAgentPluginModeService> =
  createDecorator<IAgentPluginModeService>('agentPluginModeService');

export async function setAgentPluginModes(
  accessor: ServicesAccessor,
  modes: readonly string[],
): Promise<readonly string[]> {
  return accessor.get(IAgentPluginModeService).setActiveModes(modes);
}

export class AgentPluginModeService extends Service implements IAgentPluginModeService {
  declare readonly _serviceBrand: undefined;

  private lastPublished: string | undefined;
  private configured = false;

  constructor(
    @IAgentScopeContext private readonly agentCtx: IAgentScopeContext,
    @ISessionPluginModeService private readonly sessionModes: ISessionPluginModeService,
    @IAgentLoopService private readonly loop: IAgentLoopService,
    @IAgentReminderService reminder: IAgentReminderService,
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
  ) {
    super();

    this._register(
      this.loop.beforeStart('plugin.modes', async () => {
        await this.sessionModes.ensurePluginsLoaded();
      }),
    );

    if (this.agentCtx.agentId !== MAIN_AGENT_ID) return;

    if (this.sessionModes.activeModes.length > 0) {
      this.configured = true;
    }

    this._register(
      this.sessionModes.onDidChange((modes) => {
        if (modes.length > 0) this.configured = true;
        this.broadcastIfChanged();
      }),
    );

    this._register(
      this.dispatcher.afterRestore('pluginModes', async () => {
        await this.sessionModes.ensurePluginsLoaded();
        this.broadcastIfChanged();
      }),
    );

    const reminderSub = reminder.register(PLUGIN_MODES_REMINDER_VARIANT, async () => {
      await this.sessionModes.ensurePluginsLoaded();
      const activeKeys = this.sessionModes.activeModes;
      if (activeKeys.length === 0) return undefined;
      const availableByKey = new Map(
        (await this.sessionModes.enabledWorkspaceModes()).map((mode) => [mode.key, mode]),
      );
      const sections: string[] = [];
      for (const key of activeKeys) {
        const mode = availableByKey.get(key);
        if (mode?.systemReminder === undefined || mode.systemReminder.length === 0) continue;
        sections.push(
          `<plugin_mode id="${mode.key}" title="${mode.title}">\n${mode.systemReminder}\n</plugin_mode>`,
        );
      }
      if (sections.length === 0) return undefined;
      return ['# Active Plugin Modes', '', ...sections].join('\n\n');
    });
    this._register(combinedDisposable(reminderSub));
  }

  get activeModes(): readonly string[] {
    if (this.agentCtx.agentId !== MAIN_AGENT_ID) return [];
    return this.sessionModes.activeModes;
  }

  get hasConfiguredModes(): boolean {
    if (this.agentCtx.agentId !== MAIN_AGENT_ID) return false;
    return this.configured || this.sessionModes.activeModes.length > 0;
  }

  async setActiveModes(modes: readonly string[]): Promise<readonly string[]> {
    if (this.agentCtx.agentId !== MAIN_AGENT_ID) return [];
    this.configured = true;
    const next = await this.sessionModes.setActiveModes(modes);
    this.broadcastIfChanged();
    return next;
  }

  private broadcastIfChanged(): void {
    const current = this.activeModes;
    const serialized = JSON.stringify(current);
    if (this.lastPublished === serialized) return;
    this.lastPublished = serialized;
    void this.dispatcher.dispatch(
      new AgentStatusUpdated({
        agentId: this.agentCtx.agentId,
        pluginModes: [...current],
      }),
    );
  }
}
