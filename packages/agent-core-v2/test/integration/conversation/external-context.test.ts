import { deferred } from '@moonshot-ai/testkit/fixtures';
import { expect, test as base, vi } from 'vitest';

import { IAcpTurnRunnerService } from '#/agent/acp/acpTurnRunnerService';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentFullCompactionService } from '#/features/compaction/fullCompaction';
import { IPluginBackendService, type StreamPluginBackendOptions } from '#/features/plugin/app/pluginBackendService';
import { APIContextOverflowError } from '#/features/providerCatalog/catalog/errors';
import { IProviderCatalogService } from '#/features/providerCatalog/catalog/providerCatalogService';

import { appServices, testkitAgentFixtures, type TestkitAgentFixtures } from '../../harness';

const streamCall = vi.fn<(input: StreamPluginBackendOptions) => Promise<unknown>>();
const test = base.extend<TestkitAgentFixtures>(testkitAgentFixtures(
  appServices((services) => services.definePartialInstance(IPluginBackendService, { streamCall })),
));

async function setup(agent: TestkitAgentFixtures['agent']) {
  streamCall.mockReset();
  await agent.restorePersisted();
  const catalog = agent.get(IProviderCatalogService);
  for (const id of ['example', 'small', 'legacy']) {
    catalog.registerRuntimeProvider({
      id, name: id, ownerPluginId: 'demo',
      transport: { kind: 'backend', pluginId: 'demo', method: 'chat' },
      models: [
        { id: 'test', maxContextSize: id === 'small' ? 2048 : 32_000, capabilities: id === 'legacy' ? [] : ['native_context', 'native_compact'] },
        { id: 'mini', maxContextSize: 2048, capabilities: ['native_context'] },
      ],
    });
  }
  await agent.rpc.setModel({ model: 'example/test' });
  return async (text: string, reason = 'completed') => {
    await agent.rpc.prompt({ input: [{ type: 'text', text }] });
    expect(await agent.untilTurnEnd()).toContainEqual(expect.objectContaining({ event: 'turn.ended', args: expect.objectContaining({ reason }) }));
  };
}

test('native context survives runner restart and manual compaction without replacing conversation history', async ({ agent }) => {
  const prompt = await setup(agent);
  streamCall.mockImplementation(async ({ args, onEvent }) => {
    if ((args as { operation: string }).operation === 'compact') {
      onEvent?.({ type: 'compaction', status: 'in_progress' });
      onEvent?.({ type: 'compaction', status: 'completed' });
      onEvent?.({ type: 'context_usage', usedTokens: 240, maxTokens: 40_000 });
      return { compacted: true, externalSessionId: 'replacement' };
    }
    onEvent?.({ type: 'usage', inputTokens: 100_000, outputTokens: 400 });
    onEvent?.({ type: 'context_usage', usedTokens: 31_900, maxTokens: 40_000 });
    return { text: 'First reply', externalSessionId: 'original' };
  });
  await prompt('First question');
  const loop = agent.get(IAgentLoopService);
  expect(streamCall).toHaveBeenCalledTimes(1);
  expect(loop.nativeContext?.usage).toEqual({ usedTokens: 31_900, maxTokens: 40_000 });
  const before = [...loop.rawHistory()];
  const completed = agent.once('compaction.completed');
  await agent.rpc.beginCompaction({});
  await completed;
  expect(loop.rawHistory()).toEqual(before);
  expect(streamCall.mock.calls[1]?.[0].args).toMatchObject({ operation: 'compact', externalSessionId: 'original' });
  expect(loop.nativeContext?.usage).toEqual({ usedTokens: 240, maxTokens: 40_000 });
  await agent.get(IAcpTurnRunnerService).closeAll();
  await prompt('Second question');
  expect(streamCall).toHaveBeenCalledTimes(3);
  expect(streamCall.mock.calls[2]?.[0].args).toMatchObject({ operation: 'turn', externalSessionId: 'replacement', priorContextText: '', resetSession: false });
});

function argsAt(index: number) {
  return streamCall.mock.calls[index]![0].args as {
    priorContextText: string;
    prompt: { text: string }[];
    sessionId: string;
  };
}

test('resumes with only the unsynced tail and rebuilds the full history once on a preflight miss', async ({ agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'original answer', externalSessionId: 'saved' })
    .mockResolvedValueOnce({ text: 'intermediate answer' })
    .mockResolvedValueOnce({ sessionMissing: true })
    .mockResolvedValueOnce({ text: 'restored answer', externalSessionId: 'fresh' });
  await prompt('original question');
  await agent.rpc.setModel({ model: 'legacy/test' });
  await prompt('intermediate question');
  expect(argsAt(1)).not.toHaveProperty('operation');
  expect(argsAt(1)).not.toHaveProperty('externalSessionId');
  await agent.rpc.setModel({ model: 'example/test' });
  await prompt('new question');
  expect(streamCall).toHaveBeenCalledTimes(4);
  expect(argsAt(2)).toMatchObject({ resetSession: false, externalSessionId: 'saved' });
  expect(argsAt(2).priorContextText).toContain('intermediate answer');
  expect(argsAt(2).priorContextText).not.toContain('original answer');
  expect(argsAt(3)).not.toHaveProperty('externalSessionId');
  expect(argsAt(3)).toMatchObject({ resetSession: true, prompt: [{ type: 'text', text: 'new question' }] });
  expect(argsAt(3).priorContextText).toMatch(/original question[\s\S]*original answer[\s\S]*intermediate answer/);
});

test('does not resend after output even if the backend reports a missing session', async ({ agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'done', externalSessionId: 'saved' })
    .mockImplementationOnce(async ({ onEvent }) => {
      onEvent?.({ type: 'text_delta', text: 'started' });
      return { sessionMissing: true };
    });
  await prompt('first');
  await prompt('second', 'failed');
  expect(streamCall).toHaveBeenCalledTimes(2);
});

test.for(['small/test', 'example/mini'])('summarizes every fragment for %s without sending the new task to the summarizer', async (target, { agent }) => {
  const prompt = await setup(agent);
  const history = `START ${'example '.repeat(2200)} END`;
  streamCall.mockResolvedValueOnce({ text: history, externalSessionId: 'saved' });
  await prompt('review the plan');
  await agent.rpc.setModel({ model: target });
  streamCall.mockImplementation(async ({ args }) => {
    if ((args as { sessionId: string }).sessionId.includes('__compaction_')) return { text: '<summary>Retain the plan.</summary>' };
    return { text: 'done', externalSessionId: 'small' };
  });
  await prompt('next task');
  const last = streamCall.mock.calls.length - 1;
  expect(last).toBeGreaterThan(2);
  const fragments = streamCall.mock.calls.slice(1, last).map((_, i) => {
    const summary = argsAt(i + 1);
    expect(summary.sessionId).not.toBe(argsAt(last).sessionId);
    expect(summary.prompt[0]?.text).not.toContain('next task');
    return summary.prompt[0]!.text.split('<transcript>')[1]!.split('</transcript>')[0];
  });
  expect(fragments.join('')).toContain(history);
  expect(argsAt(last).priorContextText).toContain('Retain the plan.');
  expect(argsAt(last).prompt).toEqual([{ type: 'text', text: 'next task' }]);
  expect(argsAt(last)).not.toHaveProperty('externalSessionId');
});

test.for(['failed', 'cancelled'] as const)('keeps history and never falls back after native compaction is %s', async (status, { agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'done', externalSessionId: 'saved' })
    .mockImplementationOnce(async ({ onEvent }) => {
      onEvent?.({ type: 'compaction', status: status === 'failed' ? 'failed' : 'cancelled' });
      return { compacted: false };
    });
  await prompt('first');
  const loop = agent.get(IAgentLoopService);
  const history = [...loop.rawHistory()];
  const cancelled = agent.once('compaction.cancelled');
  await agent.rpc.beginCompaction({});
  await cancelled;
  expect(loop.rawHistory()).toEqual(history);
  expect(streamCall).toHaveBeenCalledTimes(2);
});

test('uses a separate summary only when the backend explicitly declines before starting', async ({ agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'done', externalSessionId: 'saved' })
    .mockResolvedValueOnce({ unsupported: true })
    .mockResolvedValueOnce({ text: '<summary>Keep item 708.</summary>' })
    .mockResolvedValueOnce({ text: 'continued' });
  await prompt('remember item 708');
  const completed = agent.once('compaction.completed');
  await agent.rpc.beginCompaction({});
  await completed;
  expect(argsAt(1)).toMatchObject({ operation: 'compact', externalSessionId: 'saved' });
  expect(argsAt(2)).toMatchObject({ operation: 'turn', resetSession: true });
  expect(argsAt(2).sessionId).not.toBe(argsAt(1).sessionId);
  expect(argsAt(2)).not.toHaveProperty('externalSessionId');
  await prompt('continue');
  expect(argsAt(3)).toMatchObject({ resetSession: true });
  expect(argsAt(3).priorContextText).toContain('Keep item 708.');
  expect(streamCall).toHaveBeenCalledTimes(4);
});

test('does not compact or retry native context overflow even after restoring the runner', async ({ agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'saved', externalSessionId: 'saved' })
    .mockRejectedValueOnce(new APIContextOverflowError(400, 'Context length exceeded'));
  await prompt('first');
  await agent.get(IAcpTurnRunnerService).closeAll();
  await prompt('next', 'failed');
  expect(streamCall).toHaveBeenCalledTimes(2);
  expect(argsAt(1)).toMatchObject({ operation: 'turn', externalSessionId: 'saved' });
});

test('hands intervening turns to the native backend before compacting', async ({ agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'original answer', externalSessionId: 'saved' })
    .mockResolvedValueOnce({ text: 'new decision' })
    .mockResolvedValueOnce({ compacted: true });
  await prompt('first');
  await agent.rpc.setModel({ model: 'legacy/test' });
  await prompt('second');
  await agent.rpc.setModel({ model: 'example/test' });
  const completed = agent.once('compaction.completed');
  await agent.rpc.beginCompaction({});
  await completed;
  expect(argsAt(2)).toMatchObject({ operation: 'compact', externalSessionId: 'saved', resetSession: false });
  expect(argsAt(2).priorContextText).toContain('new decision');
  expect(argsAt(2).priorContextText).not.toContain('original answer');
});

test('interrupts a running backend tool without waiting for the next prompt', async ({ agent }) => {
  await setup(agent);
  let external: AbortSignal | undefined;
  streamCall.mockImplementationOnce(async ({ onEvent, signal }) => {
    external = signal;
    onEvent?.({ type: 'tool_start', toolName: 'Bash', toolCallId: 'running', input: { CommandLine: 'pwd' } });
    onEvent?.({ type: 'tool_update', toolCallId: 'running', outputText: 'started' });
    await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
    return { stopReason: 'cancelled' };
  });
  const started = agent.once('tool.updated');
  await agent.rpc.prompt({ input: [{ type: 'text', text: 'Run the command' }] });
  await started;
  expect(external?.aborted).toBe(false);
  expect(await agent.rpc.cancel({})).toBe(true);
  await agent.untilTurnEnd();
  expect(external?.aborted).toBe(true);
  expect(streamCall).toHaveBeenCalledTimes(1);
});

test('isolates session IDs across backend routes under one provider', async ({ agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'first reply', externalSessionId: 'previous' })
    .mockResolvedValueOnce({ text: 'second reply', externalSessionId: 'new' });
  await prompt('first');
  const catalog = agent.get(IProviderCatalogService);
  catalog.registerRuntimeProvider({
    ...catalog.getRuntimeProvider('example')!,
    transport: { kind: 'backend', pluginId: 'demo', method: 'chat', params: { route: 'other' } },
  });
  await agent.get(IAcpTurnRunnerService).closeAll();
  await prompt('second');
  expect(argsAt(1)).toMatchObject({ params: { route: 'other' } });
  expect(argsAt(1)).not.toHaveProperty('externalSessionId');
  expect(argsAt(1)).toMatchObject({ resetSession: true });
  expect(argsAt(1).priorContextText).toContain('first reply');
});

test('budgets a resumed handoff against the measured free window and rebuilds against an empty one', async ({ agent }) => {
  const prompt = await setup(agent);
  const tail = `start ${'detail '.repeat(1400)} end`;
  streamCall.mockImplementationOnce(async ({ onEvent }) => {
    onEvent?.({ type: 'context_usage', usedTokens: 7000, maxTokens: 8000 });
    return { text: 'first reply', externalSessionId: 'saved' };
  }).mockResolvedValueOnce({ text: tail })
    .mockResolvedValueOnce({ text: '<summary>Preserve the tail</summary>' })
    .mockResolvedValueOnce({ sessionMissing: true })
    .mockResolvedValueOnce({ text: 'rebuilt', externalSessionId: 'fresh' });
  await prompt('first');
  await agent.rpc.setModel({ model: 'legacy/test' });
  await prompt('second');
  await agent.rpc.setModel({ model: 'example/test' });
  await prompt('third');
  expect(argsAt(2).prompt[0]?.text).toContain(tail);
  expect(argsAt(3)).toMatchObject({ externalSessionId: 'saved', resetSession: false });
  expect(argsAt(3).priorContextText).toContain('Preserve the tail');
  expect(argsAt(4)).toMatchObject({ resetSession: true });
  expect(argsAt(4).priorContextText).toContain('first reply');
  expect(argsAt(4).priorContextText).toContain(tail);
  expect(streamCall).toHaveBeenCalledTimes(5);
});

test('keeps an unanswered task from another provider out of the new prompt after restart', async ({ agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'first reply', externalSessionId: 'saved' })
    .mockRejectedValueOnce(new Error('Disconnected after submitting the request'))
    .mockResolvedValueOnce({ text: 'last reply' });
  await prompt('start');
  await agent.rpc.setModel({ model: 'legacy/test' });
  await prompt('perform the deployment', 'failed');
  await agent.get(IAcpTurnRunnerService).closeAll();
  await agent.rpc.setModel({ model: 'example/test' });
  await prompt('check status only');
  expect(streamCall).toHaveBeenCalledTimes(3);
  expect(argsAt(2)).toMatchObject({ externalSessionId: 'saved', resetSession: false });
  expect(argsAt(2).prompt).toEqual([{ type: 'text', text: 'check status only' }]);
  expect(argsAt(2).priorContextText).toContain('perform the deployment');
  expect(argsAt(2).priorContextText).not.toContain('first reply');
});

test('delivers both steering messages in order without repeating the original task', async ({ agent }) => {
  await setup(agent);
  const release = deferred();
  streamCall.mockImplementationOnce(async ({ onEvent }) => {
    onEvent?.({ type: 'tool_start', toolName: 'Bash', toolCallId: 'work', input: { command: 'pwd' } });
    onEvent?.({ type: 'tool_update', toolCallId: 'work', outputText: 'started' });
    await release.promise;
    onEvent?.({ type: 'tool_end', toolCallId: 'work', status: 'completed', outputText: 'started\ndone' });
    return { text: 'original finished', externalSessionId: 'running' };
  }).mockResolvedValueOnce({ text: 'followed both' });
  const started = agent.once('tool.updated');
  await agent.rpc.prompt({ input: [{ type: 'text', text: 'original task' }] });
  await started;
  await agent.rpc.steer({ input: [{ type: 'text', text: 'first addition' }] });
  await agent.rpc.steer({ input: [{ type: 'text', text: 'second addition' }] });
  release.resolve();
  await agent.get(IAgentLoopService).settled();
  expect(streamCall).toHaveBeenCalledTimes(2);
  expect(argsAt(1).prompt).toEqual([{ type: 'text', text: 'first addition' }, { type: 'text', text: 'second addition' }]);
});

test('skips a queued plain compact after automatic compaction in turn zero', async ({ agent }) => {
  await setup(agent);
  const started = deferred();
  const release = deferred();
  streamCall.mockImplementationOnce(async ({ onEvent }) => {
    started.resolve();
    await release.promise;
    onEvent?.({ type: 'compaction', status: 'completed' });
    return { text: 'ready', externalSessionId: 'saved' };
  }).mockResolvedValueOnce({ compacted: true });
  await agent.rpc.prompt({ input: [{ type: 'text', text: 'start' }] });
  await started.promise;
  const service = agent.get(IAgentFullCompactionService);
  service.submitManual({ promptId: 'queued' });
  release.resolve();
  await agent.get(IAgentLoopService).settled();
  await service.settled();
  expect(argsAt(0)).toMatchObject({ operation: 'turn', turnId: 0 });
  expect(streamCall).toHaveBeenCalledTimes(1);
  expect(service.pendingManual).toBeNull();
});

test.for(['Plain handoff', '<summary>Plain handoff'])('accepts a legacy backend clean stop: %s', async (text, { agent }) => {
  const prompt = await setup(agent);
  await agent.rpc.setModel({ model: 'legacy/test' });
  streamCall.mockResolvedValueOnce({ text: 'reply' }).mockResolvedValueOnce({ text, stopReason: 'end_turn' });
  await prompt('first');
  await agent.rpc.beginCompaction({});
  await agent.get(IAgentFullCompactionService).settled();
  expect(streamCall).toHaveBeenCalledTimes(2);
  const summary = agent.context.history().find((message) => message.origin?.kind === 'compaction_summary');
  expect(JSON.stringify(summary)).toContain('Plain handoff');
  expect(JSON.stringify(summary)).not.toContain('<summary>');
});

test.for(['plain', '<summary>unfinished'])('rejects an incomplete internal handoff: %s', async (text, { agent }) => {
  const prompt = await setup(agent);
  streamCall.mockResolvedValueOnce({ text: 'history '.repeat(2400), externalSessionId: 'saved' })
    .mockResolvedValueOnce({ text, stopReason: 'end_turn' });
  await prompt('first');
  await agent.rpc.setModel({ model: 'small/test' });
  await prompt('new task', 'failed');
  expect(streamCall).toHaveBeenCalledTimes(2);
  expect(argsAt(1).sessionId).toContain('__compaction_');
  expect(argsAt(1).prompt[0]?.text).not.toContain('new task');
});
