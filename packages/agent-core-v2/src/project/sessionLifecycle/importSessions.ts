import type { ServicesAccessor } from '#/_base/di/instantiation';
import { isVisibleToClient, type VisibilityClientKind } from '#/app/clientKind/clientKind';
import { IProjectService } from '#/app/project/project';
import { ISessionIndex, ISessionIndexMirror } from '#/app/sessionIndex/sessionIndex';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { getLiveSessionById } from '#/app/sessionManager/sessionLookup';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';

import { mapBatchOrdered } from './internal/batch';
import { withColdSessionMeta } from './internal/coldSessionMeta';

type SessionImportItemResult =
  | { ok: true; visibility: readonly VisibilityClientKind[] | undefined }
  | { ok: false; reason: 'not_found' | 'error'; message: string };

export type SessionImportBatchItemOutcome = SessionImportItemResult & { id: string };

function notFound(sessionId: string): SessionImportItemResult {
  return { ok: false, reason: 'not_found', message: `session ${sessionId} does not exist` };
}

async function importSessionToTargets(
  accessor: ServicesAccessor,
  sessionId: string,
  targets: readonly VisibilityClientKind[],
): Promise<SessionImportItemResult> {
  const uniqueTargets = [...new Set(targets)];
  const manager = accessor.get(ISessionManager);
  await manager.whenResumeSettled(sessionId).catch(() => undefined);
  return manager.withLifecycleSerialization(sessionId, async () => {
    const summary = await accessor.get(ISessionIndex).get(sessionId);
    if (summary === undefined) return notFound(sessionId);
    if (uniqueTargets.every((target) => isVisibleToClient(summary.visibility, target))) {
      return { ok: true as const, visibility: summary.visibility };
    }

    await accessor.get(IProjectService).addVisibleClients(summary.projectId, uniqueTargets);

    const live = getLiveSessionById(accessor, sessionId);
    if (live !== undefined) {
      const metadata = live.accessor.get(ISessionMetadata);
      const widened = await metadata.addVisibleClients(uniqueTargets, { widenHidden: true });
      return { ok: true as const, visibility: widened ?? (await metadata.read()).visibility };
    }

    const updated = await withColdSessionMeta(accessor, sessionId, async ({ persisted, write }) => {
      if (
        persisted.visibility === undefined ||
        uniqueTargets.every((target) => persisted.visibility!.includes(target))
      ) {
        return { visibility: persisted.visibility };
      }
      const visibility = [...new Set([...persisted.visibility, ...uniqueTargets])];
      await write({ ...persisted, visibility });
      return { visibility };
    });
    if (updated === undefined) return notFound(sessionId);
    return { ok: true as const, visibility: updated.visibility };
  });
}

async function importSingleSessionWithoutDrain(
  accessor: ServicesAccessor,
  sessionId: string,
  targets: readonly VisibilityClientKind[],
): Promise<SessionImportBatchItemOutcome> {
  try {
    const outcome = await importSessionToTargets(accessor, sessionId, targets);
    return { id: sessionId, ...outcome };
  } catch (error) {
    return {
      id: sessionId,
      ok: false,
      reason: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function importSingleSession(
  accessor: ServicesAccessor,
  sessionId: string,
  targets: readonly VisibilityClientKind[],
): Promise<SessionImportBatchItemOutcome> {
  const outcome = await importSingleSessionWithoutDrain(accessor, sessionId, targets);
  if (outcome.ok) {
    await accessor.get(ISessionIndexMirror).drain();
  }
  return outcome;
}

export async function importSessionsBatch(
  accessor: ServicesAccessor,
  ids: readonly string[],
  target: VisibilityClientKind,
): Promise<SessionImportBatchItemOutcome[]> {
  return mapBatchOrdered(ids, (id) => importSingleSessionWithoutDrain(accessor, id, [target]));
}
