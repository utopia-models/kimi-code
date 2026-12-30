import { computed } from 'vue';
import type { AppSession } from '../../core/api';
import { useHostProfile } from '../../core/composables';
import { isVisibleToClient } from '../../core/lib';
import { getClientApi } from '../client/api';
import { sessionListStore } from '../stores/sessionList';
import { sessionsStore } from '../stores/sessions';
import { workspacesStore } from '../stores/workspaces';
import { useSessionSelection } from './useSessionSelection';

export async function promoteHiddenSession(
  sessionId: string,
  options?: { readonly activate?: boolean; readonly selectSession?: (id: string) => Promise<unknown> },
): Promise<AppSession> {
  const api = getClientApi();
  const visibilityKind = useHostProfile().visibilityKind.value;
  const promoted = await api.importSession(sessionId, visibilityKind);
  sessionListStore().notePoolInsert(promoted.id);
  sessionsStore().upsertSessionSorted(promoted);
  if (
    promoted.workspaceId !== undefined &&
    !workspacesStore().workspaces.some((ws) => ws.id === promoted.workspaceId)
  ) {
    const fresh = await api.listWorkspaces().catch(() => undefined);
    const matched = fresh?.find((ws) => ws.id === promoted.workspaceId);
    if (matched !== undefined) {
      workspacesStore().upsertWorkspacePreserveOrder(matched);
    }
  }
  if (options?.activate !== false) {
    const select = options?.selectSession ?? useSessionSelection().selectSession;
    await select(promoted.id);
  }
  return promoted;
}

export function useHiddenSessionPromotion() {
  const { visibilityKind } = useHostProfile();
  const isActiveSessionHiddenPreview = computed<boolean>(() => {
    const sid = sessionsStore().activeSessionId;
    if (!sid) return false;
    const session = sessionsStore().sessions.find((s) => s.id === sid);
    if (!session) return false;
    return !isVisibleToClient(session.visibility, visibilityKind.value);
  });

  return {
    isActiveSessionHiddenPreview,
    promoteSession: promoteHiddenSession,
  };
}
