// Temporary: everyday steps in very long conversations, absolute values and two versions side by side.
import type { KapClient } from '@moonshot-ai/testkit/kap';
import { bash, batch, grep, paced, read, say, think, type FakeModel } from '@moonshot-ai/testkit/model';
import type { ElectronApplication, Page } from '@playwright/test';
import { it } from 'vitest';

import { input, withRenderer } from './browser';
import { beforeAnswering, lastLine } from './conversation';
import { memory, now, still, type, visit, watch, wheel } from './explore-page';
import { answer, deepEnd, pause, save, seedAll, seedApart, type Ids } from './explore-seed';
import { current, withSession, withWorkload, type Workload } from './fixture';
import { embeddedServer, keepData, withPackagedApp } from './packaged';

const rounds = Number(process.env['EXPLORE_ROUNDS'] ?? '1');
const cycles = Number(process.env['EXPLORE_CYCLES'] ?? '10');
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
