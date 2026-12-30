// Temporary: everyday steps in very long conversations in the terminal, absolute values and two versions side by side.
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import { VirtualTerminal } from '@moonshot-ai/pi-tui/testing';
import { childProcessTree, kimiCliEnv, NETWORK_GUARD_PRELOAD, networkGuardEnv, stopLeftoverProcesses } from '@moonshot-ai/testkit/fixtures';
import { KapProcess } from '@moonshot-ai/testkit/kap';
import { paced, say, think } from '@moonshot-ai/testkit/model';
import { spawn } from 'node-pty-for-tests';
import { it } from 'vitest';

import { offlineStubs } from '../../../../../tests/e2e/surfaces/offline';

import { beforeAnswering, lastLine } from './conversation';
import { answer, deepEnd, pause, save, seedAll, seedApart, type Ids } from './explore-seed';
import { current, withWorkload, type Workload } from './fixture';
import { keepData } from './packaged';
import { resources } from './resources';

export function open(entry: string, { home }: Workload, args: string[]) {
  const screen = new VirtualTerminal(120, 40);
  const began = performance.now();
  const child = spawn(process.execPath, ['--import', NETWORK_GUARD_PRELOAD.href, entry, ...args], {
    name: 'xterm-256color', cols: 120, rows: 40, cwd: home.workspace,
    env: { ...kimiCliEnv(home, { KIMI_CODE_PERSISTENCE_MINIDB_READMODEL: undefined, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: undefined, TMUX: undefined }), ...networkGuardEnv(join(home.root, 'pty-network.log'), offlineStubs()) },
  });
  const state = { exitedAt: 0, frames: [] as number[], bytes: 0, view: [] as string[] };
  screen.onReply(reply => { if (!state.exitedAt) child.write(reply); });
  child.onExit(() => { state.exitedAt = performance.now(); });
  let shown = '';
  child.onData(text => {
    state.bytes += text.length;
    screen.write(text);
    void screen.flush().then(() => {
      state.view = screen.getViewport();
      const joined = state.view.join('\n');
      if (joined !== shown) { shown = joined; state.frames.push(performance.now()); }
    });
  });
  const seen = async (test: (rows: string[]) => boolean, what: string, timeout = 60_000) => {
    const limit = performance.now() + timeout;
    while (!test(state.view)) {
      if (performance.now() > limit || state.exitedAt) throw new Error(`The terminal did not show ${what}:\n${state.view.filter(row => row.trim()).join('\n')}`);
      await pause(2);
    }
    return performance.now();
  };
  const has = (text: string) => seen(rows => rows.some(row => row.includes(text)), text);
  /** The longest time without a new picture. */
  const still = (from: number, to = performance.now()) => {
    const at = [from, ...state.frames.filter(time => time > from && time <= to)];
    return { longest: Math.round(Math.max(0, ...at.slice(1).map((time, i) => time - at[i]!))), pictures: at.length - 1 };
  };
  /** Types like a person and tells the slowest letter. */
  const type = async (text: string, every = 90) => {
    const start = performance.now() + 20;
    const times = [...text].map(async (letter, i) => {
      await pause(start + i * every - performance.now());
      const sent = performance.now();
      child.write(letter);
      return await seen(rows => rows.some(row => row.includes(text.slice(0, i + 1))), text.slice(0, i + 1)) - sent;
    });
    const waits = await Promise.all(times);
    return { worst: Math.round(Math.max(...waits)), median: Math.round(waits.toSorted((a, b) => a - b)[Math.floor(waits.length / 2)]!) };
  };
  const wheel = async (button: 64 | 65, count: number, end?: string) => {
    const from = performance.now();
    const before = state.view.join('\n');
    for (let i = 0; i < count && !(end && state.view.some(row => row.includes(end))); i++) { child.write(`\u001B[<${button};20;12M`); await pause(25); }
    const stopped = performance.now();
    await pause(900);
    return { ...still(from, stopped), after: Math.round(Math.max(0, (state.frames.at(-1) ?? 0) - stopped)), moved: state.view.join('\n') !== before };
  };
  const clear = async () => { child.write('\u0015'); await pause(250); };
  const close = async () => {
    const from = performance.now();
    let gone = 0;
    if (!state.exitedAt) {
      const tree = await childProcessTree(child.pid);
      child.write('/exit'); await pause(300); child.write('\r');
      const limit = performance.now() + 15_000;
      const alive = () => { try { process.kill(child.pid, 0); return true; } catch { return false; } };
      while (alive() && performance.now() < limit) await pause(5);
      gone = performance.now();
      while (!state.exitedAt && performance.now() < limit) await pause(5);
      if (!state.exitedAt) { child.kill(); await pause(500); }
      await stopLeftoverProcesses(tree);
    }
    return { gone: Math.round(gone - from - 300), reported: Math.round(state.exitedAt - from - 300) };
  };
  return { began, child, state, has, seen, still, type, wheel, clear, close, write: (text: string) => child.write(text), memory: async () => { const used = await resources(child.pid); return used ? Math.round(used.rssKiB / 1024) : null; } };
}
