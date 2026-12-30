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

const rounds = Number(process.env['EXPLORE_ROUNDS'] ?? '1');
const cycles = Number(process.env['EXPLORE_CYCLES'] ?? '10');

function open(entry: string, { home }: Workload, args: string[]) {
  const screen = new VirtualTerminal(120, 40);
  const began = performance.now();
  const child = spawn(process.execPath, ['--import', NETWORK_GUARD_PRELOAD.href, entry, ...args], {
    name: 'xterm-256color', cols: 120, rows: 40, cwd: home.workspace,
    env: { ...kimiCliEnv(home, { TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: undefined, TMUX: undefined }), ...networkGuardEnv(join(home.root, 'pty-network.log'), offlineStubs()) },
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

async function use(entry: string, workload: Workload, ids: Ids, long: boolean) {
  const { model } = workload;
  const row: Record<string, unknown> = {};
  for (const [name, id, text] of [['long', ids.long, lastLine], ['deep', ids.deep, deepEnd]] as const) {
    const app = open(entry, workload, ['--session', id]);
    try {
      row[`${name}Resume`] = Math.round(await app.has(text) - app.began);
      const early = await app.type('look at this', 60);
      row[`${name}EarlyTyping`] = early;
      row[`${name}Ready`] = Math.round(performance.now() - app.began);
      await app.clear();
      await pause(2500);
      row[`${name}Memory`] = await app.memory();
      row[`${name}Typing`] = await app.type('check the layout now');
      await app.clear();
      row[`${name}Up`] = await app.wheel(64, 100);
      row[`${name}Down`] = await app.wheel(65, 160, text);
      app.write('\u001B[1;5F');
      await pause(500);
      const thinking = beforeAnswering.match(/[\S\s]{1,24}/g)!;
      const reply = `First words.\n\n${answer(90, 91)}\n\n${answer(91, 92)}\n\n${answer(92, 93)}\n\nStreamed to the end.`;
      model.script(paced(25, think(thinking, say(reply.match(/[\S\s]{1,12}/g)!))));
      await app.type(`What is left in ${name}`, 50);
      await pause(300);
      const before = model.requests('main').length;
      const start = performance.now();
      app.write('\r');
      while (model.requests('main').length === before) await pause(2);
      row[`${name}Dispatch`] = Math.round(model.requests('main').at(-1)!.receivedAt - start);
      row[`${name}Uploads`] = model.uploads().length;
      row[`${name}SentStill`] = app.still(start);
      await app.has('First words.');
      await pause(500);
      const flowing = performance.now();
      row[`${name}StreamTyping`] = await app.type('and then the tests', 90);
      await app.clear();
      row[`${name}StreamStill`] = app.still(flowing);
      row[`${name}StreamUp`] = await app.wheel(64, 40);
      row[`${name}StreamDown`] = await app.wheel(65, 80);
      app.write('\u001B[1;5F');
      await app.has('Streamed to the end.');
      await pause(1200);
      if (name === 'deep' && long) {
        const history = [];
        for (let cycle = 0; cycle < cycles; cycle++) {
          model.script(think(beforeAnswering, say(`${answer(100 + cycle, 0)}\n\nTerminal ${cycle}.`)));
          await app.type(`Question ${cycle}`, 40);
          await pause(200);
          const loop = monitorEventLoopDelay({ resolution: 5 });
          loop.enable();
          const asked = performance.now();
          app.write('\r');
          const answered = Math.round(await app.has(`Terminal ${cycle}.`) - asked);
          const sent = model.requests('main').at(-1)!;
          await pause(600);
          loop.disable();
          history.push({ answered, here: Math.round(loop.max / 1e6), dispatch: Math.round(sent.receivedAt - asked), at: Math.round(asked - app.began), ...(cycle % 5 === 4 ? { memory: await app.memory() } : {}) });
        }
        row['cycles'] = history;
        row['afterTyping'] = await app.type('check the layout again');
        await app.clear();
      }
      // Go to the small conversation and come back.
      const pick = async (title: string, wanted: string) => {
        await app.type('/sessions', 40);
        await pause(300);
        const opened = performance.now();
        app.write('\r');
        const listed = await app.has(title);
        await pause(500);
        app.write(title);
        await pause(700);
        const chosen = performance.now();
        app.write('\r');
        return { list: Math.round(listed - opened), shown: Math.round(await app.has(wanted) - chosen) };
      };
      row[`${name}ToSmall`] = await pick('Next steps', 'Ready for changes.');
      await pause(800);
      row[`${name}Back`] = await pick(name === 'long' ? 'Review exports' : 'Build exports', name === 'deep' && long ? `Terminal ${cycles - 1}.` : 'Streamed to the end.');
      await pause(500);
      row[`${name}Exit`] = await app.close();
    } catch (error) {
      row[`${name}Error`] = (error as Error).message.slice(0, 3000);
      await app.close();
    }
  }
  return row;
}

it('uses long conversations in the terminal', async () => {
  try { await explore(); } catch (error) { if ((error as Error).name !== 'FakeModelVerificationError') throw error; }
}, 60 * 60_000);

async function explore() {
  const reference = process.env['PERF_REFERENCE_ENTRY'];
  const sides = [...(reference ? [['reference', reference]] : []), ['candidate', process.env['PERF_CANDIDATE_ENTRY'] || current]] as [string, string][];
  await withWorkload('', async workload => {
    const { home } = workload;
    process.env['EXPLORE_BUSY'] = '0';
    const ids = await seedApart(workload, async seeding => {
      const server = await KapProcess.start({ home, command: { entry: sides[0]![1] }, fetchStubs: offlineStubs() });
      try { return await seedAll(server, seeding, home.workspace); } finally { await server.close(); }
    });
    const restore = await keepData(workload);
    for (let round = 0; round < rounds; round++) {
      for (const [side, entry] of round % 2 ? sides.toReversed() : sides) {
        await restore();
        await save({ surface: 'terminal', side, round, ...await use(entry, workload, ids, round === rounds - 1) });
      }
    }
  });
}
