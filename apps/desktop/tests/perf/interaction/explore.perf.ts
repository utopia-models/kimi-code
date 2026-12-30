// Temporary: everyday steps in very long conversations, absolute values and two versions side by side.
import type { KapClient } from '@moonshot-ai/testkit/kap';
import { bash, batch, grep, paced, read, say, think, type FakeModel } from '@moonshot-ai/testkit/model';
import type { ElectronApplication, Page } from '@playwright/test';
import { it } from 'vitest';

import { input, withRenderer } from './browser';
import { beforeAnswering, lastLine } from './conversation';
import { answer, deepEnd, pause, save, seedAll, seedApart, type Ids } from './explore-seed';
import { current, withSession, withWorkload, type Workload } from './fixture';
import { embeddedServer, keepData, withPackagedApp } from './packaged';
import { resources } from './resources';
import { observe, typeDraft } from './sampling';

const rounds = Number(process.env['EXPLORE_ROUNDS'] ?? '1');
const cycles = Number(process.env['EXPLORE_CYCLES'] ?? '10');
/** Notes every frame of the page, how much of the conversation is drawn, and the long tasks. */
async function watch(page: Page) {
  await page.evaluate(() => {
    const state = { frames: [] as [number, number, number][], tasks: [] as [number, number][] };
    Object.assign(window, { watched: state });
    let last = performance.now();
    const look = () => {
      const now = performance.now();
      const panel = document.querySelector('.panes.chat-scroll');
      let blank = 0;
      if (panel) {
        const box = panel.getBoundingClientRect();
        for (const part of [0.2, 0.35, 0.5, 0.65]) if (!document.elementFromPoint(box.left + box.width / 2, box.top + box.height * part)?.closest('[data-row-key]')) blank += 1;
      }
      state.frames.push([now, now - last, blank]);
      last = performance.now();
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
    new PerformanceObserver(list => { for (const entry of list.getEntries()) state.tasks.push([entry.startTime, entry.duration]); }).observe({ type: 'longtask' });
  });
}

const now = (page: Page) => page.evaluate(() => performance.now());

/** The longest still picture and the pauses since a moment. */
const still = (page: Page, from: number) => page.evaluate(start => {
  const { frames, tasks } = (window as unknown as { watched: { frames: [number, number, number][]; tasks: [number, number][] } }).watched;
  const since = frames.filter(([at]) => at > start);
  return {
    longest: Math.round(Math.max(0, ...since.map(([, gap]) => gap))), over100: since.filter(([, gap]) => gap >= 100).length, over50: since.filter(([, gap]) => gap >= 50).length,
    frames: since.length, blank: since.filter(([, , blank]) => blank >= 3).length, task: Math.round(Math.max(0, ...tasks.filter(([at]) => at > start).map(([, ms]) => ms))),
  };
}, from);

async function quiet(page: Page, from: number) {
  return page.evaluate(async start => {
    const { frames } = (window as unknown as { watched: { frames: [number, number, number][] } }).watched;
    const limit = performance.now() + 20_000;
    for (;;) {
      const busy = frames.findLast(([at, gap]) => at > start && gap >= 50)?.[0] ?? start;
      if (performance.now() - busy > 700 || performance.now() > limit) return Math.round(busy - start);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }, from);
}

/** From the click until the text is drawn, all read in the page, and until the page has been smooth for a while. */
async function visit(page: Page, id: string, text: string, wait = 1) {
  const row = page.locator(`[data-session-id="${id}"] .t`).first();
  await row.waitFor();
  await page.evaluate(wanted => {
    const mark = { clicked: 0, shown: 0 };
    Object.assign(window, { visiting: mark });
    document.addEventListener('pointerdown', () => { mark.clicked = performance.now(); }, { capture: true, once: true });
    const look = () => {
      if (mark.clicked) {
        const panel = document.querySelector('.panes.chat-scroll');
        const box = panel?.getBoundingClientRect();
        const found = [...panel?.querySelectorAll('[data-row-key]') ?? []].slice(-3).some(item => {
          const at = item.getBoundingClientRect();
          return item.textContent?.includes(wanted) && at.bottom > box!.top && at.top < box!.bottom;
        });
        if (found) { mark.shown = performance.now(); return; }
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, text);
  await row.click();
  await page.waitForFunction(() => (window as unknown as { visiting: { shown: number } }).visiting.shown > 0, undefined, { timeout: 60_000 });
  const { clicked, shown } = await page.evaluate(() => (window as unknown as { visiting: { clicked: number; shown: number } }).visiting);
  if (!wait) await pause(700);
  const settled = wait ? await quiet(page, clicked) : 0;
  return { shown: Math.round(shown - clicked), settled, longest: (await still(page, clicked)).longest };
}

async function wheel(page: Page, delta: number, count: number) {
  const panel = page.locator('.panes.chat-scroll');
  await panel.hover();
  const top = () => panel.evaluate(el => el.scrollTop);
  const before = await top();
  const from = await now(page);
  for (let i = 0; i < count; i++) {
    const due = pause(16);
    await page.mouse.wheel(0, delta);
    await due;
  }
  await pause(300);
  return { ...await still(page, from), moved: Math.round(Math.abs(await top() - before)) };
}

async function memory(page: Page, app: ElectronApplication | undefined, pid: number | undefined) {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('HeapProfiler.collectGarbage');
  await devtools.send('HeapProfiler.collectGarbage');
  await devtools.send('Performance.enable');
  const { metrics } = await devtools.send('Performance.getMetrics');
  await devtools.detach();
  const value = (name: string) => metrics.find(metric => metric.name === name)!.value;
  const processes = app ? await app.evaluate(({ app: main }) => main.getAppMetrics().map(row => [row.serviceName ?? row.type, Math.round((row.memory.privateBytes ?? row.memory.workingSetSize) / 1024)])) : [];
  const server = pid ? await resources(pid) : null;
  return { heap: Math.round(value('JSHeapUsedSize') / 1e6), nodes: value('Nodes'), processes, server: server ? Math.round(server.rssKiB / 1024) : null };
}

const box = async (page: Page) => {
  await input(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
};

async function type(page: Page) {
  await input(page).click();
  const finish = await observe(page);
  const keys = await typeDraft(page);
  const { worst, maxGap } = await finish(keys);
  await box(page);
  return { worst: Math.round(worst), maxGap: Math.round(maxGap) };
}


/** Several sessions work at once, as people with many tasks have it, while one is read and written in. */
async function busy(page: Page, model: FakeModel, server: KapClient, ids: Ids) {
  const row: Record<string, unknown> = {};
  await visit(page, ids.deep, deepEnd);
  row['before'] = { typing: await type(page), up: await wheel(page, -240, 60), down: await wheel(page, 400, 60) };
  const before = model.requests().length;
  for (const [i, id] of ids.busy.entries()) {
    const words = beforeAnswering.match(/[\S\s]{1,24}/g)!;
    const steps = Array.from({ length: 40 }, (_, step) => [
      paced(25, think(words, batch(say(`Busy ${i} step ${step}: `.concat(answer(step, 0)).match(/[\S\s]{1,16}/g)!.slice(0, 60)), read({ path: 'editor.ts', line_offset: 1 + step * 30, n_lines: 60 }), grep({ pattern: `order: ${step}[0-9] `, path: 'exports.ts', output_mode: 'content' })))),
      paced(25, think(words, bash({ command: `for i in $(seq 1 30); do echo "busy ${i} step ${step} line $i"; done`, description: `Busy ${i} check ${step}` }))),
    ]).flat();
    model.scriptFor(`Work on part 1 of the task ${i}`, ...steps, say(`Busy ${i} is done.`));
    await server.prompt(id, `Keep going with task ${i}`, { permissionMode: 'yolo' });
  }
  await pause(3000);
  const from = await now(page);
  row['typing'] = [await type(page), await type(page), await type(page)];
  row['up'] = await wheel(page, -240, 60);
  row['down'] = await wheel(page, 400, 60);
  const visits = [];
  for (const [i, id] of [...ids.busy.entries(), ...ids.busy.entries()]) visits.push(await visit(page, id, `Busy ${i}`, 0));
  row['visits'] = visits;
  row['typingInBusy'] = [await type(page), await type(page)];
  row['upInBusy'] = await wheel(page, -240, 60);
  row['downInBusy'] = await wheel(page, 400, 60);
  row['backToDeep'] = await visit(page, ids.deep, deepEnd, 0);
  const requests = model.requests();
  row['stillWorking'] = requests.filter(request => request.state === 'streaming').length;
  row['requests'] = requests.length - before;
  row['all'] = await still(page, from);
  for (const id of ids.busy) await server.cancel(id).catch(() => undefined);
  return row;
}

async function unfold(page: Page) {
  await page.locator('[data-session-id]').first().waitFor({ timeout: 60_000 });
  const more = page.getByText('Show more', { exact: true }).first();
  await pause(1500);
  if (await more.isVisible()) await more.click();
}

async function use(page: Page, model: FakeModel, ids: Ids, extra: { app?: ElectronApplication; pid?: number; long: boolean; server?: KapClient }) {
  const row: Record<string, unknown> = {};
  await watch(page);
  await unfold(page);
  if (extra.server) row['busy'] = await busy(page, model, extra.server, ids);
  if (process.env['EXPLORE_PART'] === 'busy') return row;
  await page.getByText('Next steps', { exact: true }).first().waitFor();
  row['smallCold'] = await visit(page, ids.small, 'Ready for changes.');
  row['memoryStart'] = await memory(page, extra.app, extra.pid);
  for (const [name, id, text] of [['long', ids.long, lastLine], ['deep', ids.deep, deepEnd]] as const) {
    row[`${name}Cold`] = await visit(page, id, text);
    row[`${name}Away`] = await visit(page, ids.small, 'Ready for changes.');
    row[`${name}Warm`] = await visit(page, id, text);
    row[`${name}Typing`] = await type(page);
    row[`${name}Up`] = await wheel(page, -240, 120);
    row[`${name}Down`] = await wheel(page, 400, 90);
    row[`${name}Memory`] = await memory(page, extra.app, extra.pid);
    // Ask here, look back and type while the answer arrives.
    const thinking = beforeAnswering.match(/[\S\s]{1,24}/g)!;
    const text2 = `${answer(90, 91)}\n\n${answer(91, 92)}\n\n${answer(92, 93)}\n\nStreamed to the end.`;
    model.script(paced(25, think(thinking, say(text2.match(/[\S\s]{1,12}/g)!))));
    const prompt = `What is left in ${name}?`;
    await input(page).click();
    await page.keyboard.insertText(prompt);
    await pause(400);
    const before = model.requests('main').length;
    const from = await now(page);
    const start = performance.now();
    await page.keyboard.press('Enter');
    await page.waitForFunction(wanted => [...document.querySelectorAll('.panes.chat-scroll [data-row-key]')].slice(-4).some(item => item.textContent?.includes(wanted)), prompt);
    row[`${name}Sent`] = Math.round(performance.now() - start);
    while (model.requests('main').length === before) await pause(2);
    row[`${name}Dispatch`] = Math.round(model.requests('main').at(-1)!.receivedAt - start);
    row[`${name}SentStill`] = await still(page, from);
    await page.getByText('Part 90.1', { exact: false }).first().waitFor();
    row[`${name}StreamTyping`] = await type(page);
    row[`${name}StreamUp`] = await wheel(page, -240, 40);
    row[`${name}StreamDown`] = await wheel(page, 400, 60);
    const following = await now(page);
    await page.getByText('Streamed to the end.', { exact: false }).last().waitFor({ timeout: 60_000 });
    row[`${name}StreamStill`] = await still(page, following);
    await pause(1500);
  }
  row['longToDeep'] = await visit(page, ids.long, 'Streamed to the end.');
  // Leave it open for a day: go back and forth many times, and ask something each time.
  if (extra.long) {
    const history = [];
    for (let cycle = 0; cycle < cycles; cycle++) {
      const moves = [await visit(page, ids.small, cycle === 0 ? 'Ready for changes.' : `Small ${cycle - 1}.`), await visit(page, ids.deep, cycle === 0 ? 'Streamed to the end.' : `Deep ${cycle - 1}.`)];
      for (const [name, id] of [['Deep', ids.deep], ['Small', ids.small]] as const) {
        if (name === 'Small') await visit(page, id, cycle === 0 ? 'Ready for changes.' : `Small ${cycle - 1}.`);
        model.script(think(beforeAnswering, say(`${answer(100 + cycle, 0)}\n\n${name} ${cycle}.`)));
        await input(page).click();
        await page.keyboard.insertText(`Question ${cycle}`);
        await pause(100);
        await page.keyboard.press('Enter');
        await page.getByText(`${name} ${cycle}.`, { exact: true }).last().waitFor();
        await pause(500);
      }
      history.push({ moves, typing: await type(page), ...(cycle % 5 === 4 || cycle === 0 ? { memory: await memory(page, extra.app, extra.pid) } : {}) });
    }
    row['cycles'] = history;
  }
  return row;
}

it('uses long conversations', async () => {
  await ignoreCache(explore);
}, 60 * 60_000);

async function ignoreCache(run: () => Promise<void>) {
  try { await run(); } catch (error) { if ((error as Error).name !== 'FakeModelVerificationError') throw error; }
}

async function explore() {
  const reference = process.env['PERF_REFERENCE_ENTRY'];
  const candidate = process.env['PERF_CANDIDATE_ENTRY'];
  if (process.env['PERF_SURFACE'] === 'packaged') {
    await withWorkload('', async workload => {
      const { home, model } = workload as Workload;
      let ids: Ids | undefined;
      await seedApart(workload, seeding => withPackagedApp(reference!, workload, 'profile-seed', async packaged => {
        ids = await seedAll(await embeddedServer(packaged, home.workspace), seeding, home.workspace);
        return ids;
      }));
      const restore = await keepData(workload);
      for (let round = 0; round <= rounds; round++) {
        for (const side of round % 2 ? ['candidate', 'reference'] as const : ['reference', 'candidate'] as const) {
          await restore();
          await withPackagedApp(side === 'reference' ? reference! : candidate!, workload, `profile-${side}`, async ({ app, page, started }) => {
            await page.locator('[data-session-id]').first().waitFor();
            const start = Math.round(performance.now() - started);
            if (round === 0) { await watch(page); await unfold(page); await visit(page, ids!.deep, deepEnd); return; }
            await save({ side, round, start, ...await use(page, model, ids!, { app, long: round === rounds, server: await embeddedServer({ app, page, started }, home.workspace) }) });
          });
        }
      }
    });
    return;
  }
  for (const [side, entry] of [['candidate', candidate || current], ...(reference ? [['reference', reference]] : [])] as [string, string][]) {
    await ignoreCache(() => withSession(entry, async session => {
      const ids = await seedApart(session, async seeding => {
        await session.server.restart();
        return seedAll(session.server, seeding, session.home.workspace);
      });
      await session.server.restart();
      await withRenderer(session, async page => save({ side, ...await use(page, session.model, ids, { pid: session.server.pid, long: true, server: session.server }) }));
    }));
  }
}
