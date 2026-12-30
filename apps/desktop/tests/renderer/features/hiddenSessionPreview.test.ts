// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatDock from '../../../src/renderer/components/chat/ChatDock.vue';
import type { KimiWebApi } from '../../../src/renderer/core/api';
import { initClientApi, resetClientApi, resetKimiClientDeps, setKimiClientDeps } from '../../../src/renderer/client/client';
import {
  configureUiPluginHostDelegates,
} from '../../../src/renderer/client/plugins';
import { useHiddenSessionPromotion } from '../../../src/renderer/client/composables/useHiddenSessionPromotion';
import { useSessionViews } from '../../../src/renderer/client/composables/useSessionViews';
import { modelsStore, permissionsStore, sessionsStore } from '../../../src/renderer/client/stores';
import { appSession, createFakeKimiWebApi, showOnlyWorkspace } from '../../../src/renderer/client/testing';
import {
  closePluginBench,
  connectPlugin,
  resetPluginBench,
  sessionRow,
} from '../client/uiPluginBench';
import { closeComposer, installComposerBrowser, MODELS, WORKSPACE } from './helpers/composerPage';
import { cleanup, containing, msg, render, screen, settle } from './helpers/dom';

const idleDockProps = {
  dockPanel: null,
  bashTasks: [],
  subagentTasks: [],
  bashRunning: 0,
  subagentRunning: 0,
  todoDoneCount: 0,
  hasDockWork: false,
  todos: [],
};

beforeEach(() => {
  installComposerBrowser();
});

afterEach(() => {
  cleanup();
  closeComposer();
  closePluginBench();
  resetClientApi();
  resetKimiClientDeps();
});

describe('Hidden session preview banner and promotion', () => {
  it('renders the preview banner in ChatDock for visibility: [] sessions and promotes into the session list on click', async () => {
    const visibleSession = appSession({
      id: 'sess-visible',
      workspaceId: WORKSPACE,
      cwd: '/ws-1',
      title: 'Main task',
      model: MODELS[0]!.id,
      visibility: ['desktop', 'cli'],
    });
    const hiddenSession = appSession({
      id: 'sess-hidden',
      workspaceId: WORKSPACE,
      cwd: '/ws-1',
      title: 'Background investigation',
      model: MODELS[0]!.id,
      visibility: [],
    });
    const promotedSession = appSession({
      id: 'sess-hidden',
      workspaceId: WORKSPACE,
      cwd: '/ws-1',
      title: 'Background investigation',
      model: MODELS[0]!.id,
      visibility: ['desktop', 'cli'],
    });

    const importSession = vi.fn<KimiWebApi['importSession']>(async () => promotedSession);
    initClientApi(
      createFakeKimiWebApi({
        importSession,
        getSession: async (id) => (id === 'sess-hidden' ? promotedSession : visibleSession),
        listModels: async () => MODELS,
        refreshAllProviders: async () => ({ changed: [], unchanged: [], failed: [] }),
      }),
    );
    setKimiClientDeps({ t: msg as never });
    modelsStore().setModels(MODELS);
    modelsStore().setDefaultModel(MODELS[0]!.id);
    showOnlyWorkspace(WORKSPACE);
    sessionsStore().setSessions([visibleSession, hiddenSession]);
    permissionsStore().foldDaemonMode(hiddenSession.id, 'manual');
    sessionsStore().setActiveSessionId(hiddenSession.id);

    render(ChatDock, idleDockProps);
    await settle();

    const { sessionsForView } = useSessionViews();
    expect(sessionsForView.value.map((s) => s.id)).toEqual(['sess-visible']);

    const statusBanner = screen.getByRole('status', {
      name: containing(msg('warnings.hiddenSessionPreview.banner')),
    });
    expect(statusBanner.textContent).toContain(msg('warnings.hiddenSessionPreview.banner'));

    const promoteBtn = screen.getByRole('button', {
      name: msg('warnings.hiddenSessionPreview.promoteAction'),
    });
    promoteBtn.click();
    await settle();

    expect(importSession).toHaveBeenCalledWith('sess-hidden', 'cli');
    expect(sessionsForView.value.map((s) => s.id)).toContain('sess-hidden');
    expect(document.querySelector('.hidden-session-preview-banner')).toBeNull();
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
