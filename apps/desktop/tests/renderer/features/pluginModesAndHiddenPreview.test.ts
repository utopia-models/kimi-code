// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KimiWebApi } from '../../../src/renderer/core/api';
import { usePlugins } from '../../../src/renderer/client/composables/plugins/usePlugins';
import {
  configureUiPluginHostDelegates,
  startUiPluginHost,
  useUiPlugins,
} from '../../../src/renderer/client/plugins';
import { useHiddenSessionPromotion } from '../../../src/renderer/client/composables/useHiddenSessionPromotion';
import { useSessionViews } from '../../../src/renderer/client/composables/useSessionViews';
import { sessionsStore } from '../../../src/renderer/client/stores/sessions';
import {
  closePluginBench,
  connectPlugin,
  pluginSummary,
  resetPluginBench,
  sessionRow,
  serverPluginsOn,
  uiPluginsOn,
} from '../client/uiPluginBench';
import { closeComposer, eventually, field, installComposerBrowser, openComposer } from './helpers/composerPage';
import { msg, screen, settle } from './helpers/dom';

beforeEach(() => {
  installComposerBrowser();
});

afterEach(() => {
  closeComposer();
  closePluginBench();
});

describe('Plugin declarative session modes in Composer and hidden session preview/promotion', () => {
  it('renders declared plugin modes in the + menu, toggles via /<slashCommand> and mode pill dismiss, and syncs session profile', async () => {
    uiPluginsOn.value = true;
    serverPluginsOn.value = true;
    const summary = pluginSummary('super-agent', {
      displayName: 'SuperAgent',
      ui: {
        modes: [
          {
            id: 'orchestrator',
            title: '编排模式',
            description: '将任务派发至后台隐藏会话并行执行',
            icon: 'git-branch',
            slashCommand: 'orchestrate',
            tools: ['super_dispatch_child'],
          },
        ],
      },
      interfaceLocales: {
        en: {
          'modes.orchestrator.title': 'Orchestrator Mode',
          'modes.orchestrator.description': 'Dispatch parallel hidden subtasks',
        },
      },
    });

    const page = await openComposer({
      flags: { ui_plugins: true },
      api: {
        listPluginsState: async () => ({
          plugins: [summary],
          uiPluginsEnabled: true,
          hostVersion: '1.5.0',
        }),
      },
    });
    startUiPluginHost({ enabled: () => true });
    await usePlugins().refreshInstalledOnly();
    await settle();

    screen.getByRole('button', { name: msg('composer.addMenu') }).click();
    await settle();
    const modeItem = screen.getByRole('menuitem', {
      name: (text) => text.includes('Orchestrator Mode'),
    });
    expect(modeItem.textContent).toContain('Dispatch parallel hidden subtasks');

    modeItem.click();
    await eventually(() => expect(screen.queryByRole('menu')).toBeNull());
    await settle();

    expect(page.updateSession).toHaveBeenCalledWith(page.sessionId, {
      pluginModes: ['super-agent:orchestrator'],
    });
    const chip = document.querySelector('[data-plugin-mode="super-agent:orchestrator"]');
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain('Orchestrator Mode');
    expect(document.activeElement).toBe(field());

    const dismissLabel = msg('status.pluginModeDismiss', { title: 'Orchestrator Mode' });
    screen.getByRole('button', { name: dismissLabel }).click();
    await settle();

    expect(page.updateSession).toHaveBeenLastCalledWith(page.sessionId, {
      pluginModes: [],
    });
    expect(document.querySelector('[data-plugin-mode="super-agent:orchestrator"]')).toBeNull();

    const uiPlugins = useUiPlugins();
    expect(uiPlugins.slashCommands.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: '/orchestrate',
          desc: 'Dispatch parallel hidden subtasks',
          noArgs: true,
        }),
      ]),
    );
    await expect(uiPlugins.runSlashCommand('/orchestrate')).resolves.toBe(true);
    await settle();
    expect(page.updateSession).toHaveBeenLastCalledWith(page.sessionId, {
      pluginModes: ['super-agent:orchestrator'],
    });
    expect(document.querySelector('[data-plugin-mode="super-agent:orchestrator"]')).not.toBeNull();
  });

  it('supports ctx.workspace.listSessions({ visibility: "hidden" }), preview openSession without sidebar leakage, and promoteSession via :import', async () => {
    const hiddenSession = sessionRow('sess-bg-1', {
      title: 'Background child task',
      visibility: [],
    });
    const promotedSession = sessionRow('sess-bg-1', {
      title: 'Background child task',
      visibility: ['desktop', 'cli'],
    });
    const visibleSession = sessionRow('sess-main', {
      title: 'Main session',
      visibility: ['desktop', 'cli'],
    });

    const listSessions = vi.fn<KimiWebApi['listSessions']>(async (input) => ({
      items:
        input?.visibility === 'hidden'
          ? [hiddenSession]
          : input?.visibility === 'all'
            ? [visibleSession, hiddenSession]
            : [visibleSession],
      hasMore: false,
      nextPageToken: null,
      total: input?.visibility === 'all' ? 2 : 1,
    }));
    const createSession = vi.fn<KimiWebApi['createSession']>(async () => hiddenSession);
    const importSession = vi.fn<KimiWebApi['importSession']>(async () => promotedSession);

    resetPluginBench({
      listSessions,
      createSession,
      importSession,
    });
    sessionsStore().setSessions([visibleSession]);
    sessionsStore().setActiveSessionId(visibleSession.id);

    configureUiPluginHostDelegates({
      selectSession: async (id) => {
        if (!sessionsStore().sessions.some((s) => s.id === id)) {
          sessionsStore().setSessions([...sessionsStore().sessions, hiddenSession]);
        }
        sessionsStore().setActiveSessionId(id);
      },
    });

    const { ctx } = await connectPlugin({
      id: 'super-agent',
      permissions: { scopes: ['workspace:read', 'workspace:sessions'] },
    });

    const created = await ctx.workspace.createSession({
      title: 'Background child task',
      visibility: [],
    });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Background child task', visibility: [] }),
    );
    expect(created).toMatchObject({ id: 'sess-bg-1', visibility: [] });

    const hiddenItems = await ctx.workspace.listSessions({ visibility: 'hidden' });
    expect(listSessions).toHaveBeenCalledWith(
      expect.objectContaining({ visibility: 'hidden' }),
    );
    expect(hiddenItems).toEqual([
      expect.objectContaining({ id: 'sess-bg-1', visibility: [] }),
    ]);

    await ctx.workspace.openSession('sess-bg-1', { preview: true });
    expect(sessionsStore().activeSessionId).toBe('sess-bg-1');
    const { sessionsForView } = useSessionViews();
    expect(sessionsForView.value.map((s) => s.id)).toEqual(['sess-main']);
    const { isActiveSessionHiddenPreview } = useHiddenSessionPromotion();
    expect(isActiveSessionHiddenPreview.value).toBe(true);
    expect(importSession).not.toHaveBeenCalled();

    const promoted = await ctx.workspace.promoteSession('sess-bg-1');
    expect(importSession).toHaveBeenCalledWith('sess-bg-1', 'cli');
    expect(promoted).toMatchObject({ id: 'sess-bg-1', visibility: ['desktop', 'cli'] });
    expect(sessionsForView.value.map((s) => s.id)).toContain('sess-bg-1');
    expect(isActiveSessionHiddenPreview.value).toBe(false);
  });
});
