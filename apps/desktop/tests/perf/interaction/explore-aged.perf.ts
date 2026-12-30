// Temporary: somebody who has used the app for months opens it, looks for an old session and goes on working.
import { appendFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

import { KapProcess } from '@moonshot-ai/testkit/kap';
import { say } from '@moonshot-ai/testkit/model';
import { chromium, type ElectronApplication, type Page } from '@playwright/test';
import { it } from 'vitest';

import { offlineStubs } from '../../../../../tests/e2e/surfaces/offline';

import { input } from './browser';
import { lastLine } from './conversation';
import { forgetIndex, grow, seedTemplates, weigh, type Templates } from './explore-aged';
import { memory, now, still, type, visit, watch } from './explore-page';
import { pause, save, seedApart } from './explore-seed';
import { open } from './explore-tty';
import { current, withWorkload, type Workload } from './fixture';
import { embeddedServer, withPackagedApp } from './packaged';

const levels = (process.env['EXPLORE_LEVELS'] || '0,1000,9600').split(',').map(Number);
const starts = Number(process.env['EXPLORE_STARTS'] || '3');
const hook = process.env['FSHOOK'];
const env: Record<string, string | undefined> = { KIMI_CODE_PERSISTENCE_MINIDB_READMODEL: undefined, ...(hook ? { FSLOG: process.env['FSLOG'], NODE_OPTIONS: `--import=${hook}` } : {}) };
const mark = (name: string) => { if (hook) appendFileSync(process.env['FSLOG']!, `${JSON.stringify([Date.now(), 'MARK', name])}\n`); };
const ready = 'Ready for changes.';

interface Old { title: string; text: string }
async function withPage(server: KapProcess, run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--proxy-server=direct://'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1180 }, locale: 'en-US' });
    page.setDefaultTimeout(60_000);
    await page.addLocatorHandler(page.getByRole('dialog', { name: 'Welcome to Kimi Code' }), dialog => dialog.getByRole('button', { name: 'Skip', exact: true }).click());
    await page.goto(`${server.origin}/#token=${server.token}`);
    await input(page).waitFor();
    await run(page);
  } finally { await browser.close(); }
}

let asked = 0;
let answered = ready;

async function usePage(page: Page, { model }: Workload, ids: Templates, old: Old, extra: { app?: ElectronApplication; pid?: number }) {
  const row: Record<string, unknown> = {};
  await watch(page);
  const from = await now(page);
  row['typingAtStart'] = await type(page);
  row['stillAtStart'] = await still(page, from);
  row['small'] = await visit(page, ids.small, answered);
  row['long'] = await visit(page, ids.long, lastLine);
  // The list itself.
  const more = page.getByText('Show more', { exact: true }).first();
  if (await more.isVisible()) {
    const before = await page.locator('[data-session-id]').count();
    const start = performance.now();
    await more.click();
    await page.waitForFunction(count => document.querySelectorAll('[data-session-id]').length > count, before);
    row['more'] = Math.round(performance.now() - start);
  }
  await page.locator('[data-session-id]').first().hover();
  const scrolled = await now(page);
  for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, i < 25 ? 240 : -400); await pause(16); }
  row['listScroll'] = await still(page, scrolled);
  row['rows'] = await page.locator('[data-session-id]').count();
  // Look for an old session by its title.
  const searching = await now(page);
  const start = performance.now();
  await page.keyboard.press('ControlOrMeta+k');
  const field = page.getByPlaceholder('Search', { exact: false }).last();
  await page.locator('.sd-list .sd-row').first().waitFor({ timeout: 60_000 });
  row['searchOpen'] = Math.round(performance.now() - start);
  await field.pressSequentially(old.title, { delay: 60 });
  const typed = performance.now();
  const hit = page.locator('.sd-list .sd-row', { hasText: old.title }).first();
  row['searchFound'] = await hit.waitFor({ timeout: 30_000 }).then(() => Math.round(performance.now() - typed), () => -1);
  row['searchStill'] = await still(page, searching);
  if (row['searchFound'] === -1) await page.keyboard.press('Escape');
  else {
    const chosen = performance.now();
    await hit.click();
    await page.locator('.panes.chat-scroll').getByText(old.text, { exact: false }).last().waitFor();
    row['searchShown'] = Math.round(performance.now() - chosen);
  }
  await visit(page, ids.small, answered);
  // Go on working.
  const prompt = `Question ${++asked}`;
  answered = `Answer ${asked} is ready.`;
  model.script(say(answered));
  await input(page).click();
  await page.keyboard.insertText(prompt);
  await pause(300);
  const cdp = process.env['EXPLORE_PROFILE'] ? await page.context().newCDPSession(page) : undefined;
  if (cdp) { await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env['EXPLORE_THROTTLE'] || 1) }); await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 }); await cdp.send('Profiler.start'); }
  const profile = async (name: string) => { if (cdp) writeFileSync(`${process.env['EXPLORE_PROFILE']}-${asked}-${name}.cpuprofile`, JSON.stringify((await cdp.send('Profiler.stop')).profile)); };
  mark('send');
  const sent = performance.now();
  await page.keyboard.press('Enter');
  await page.locator('.panes.chat-scroll').getByText(prompt, { exact: true }).last().waitFor();
  row['sent'] = Math.round(performance.now() - sent);
  mark(`sent ${row['sent']}`);
  await profile('sent');
  await cdp?.send('Profiler.start');
  await page.getByText(answered, { exact: true }).last().waitFor();
  row['answered'] = Math.round(performance.now() - sent);
  mark(`answered ${row['answered']}`);
  await profile('answered');
  await cdp?.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  row['typing'] = await type(page);
  await pause(1000);
  row['memory'] = await memory(page, extra.app, extra.pid);
  return row;
}

async function useTerminal(entry: string, workload: Workload, ids: Templates, old: Old) {
  const row: Record<string, unknown> = {};
  const app = open(entry, workload, []);
  try {
    app.write('go');
    row['ready'] = Math.round(await app.seen(rows => rows.some(line => /(>|❯|│|┃).*\bgo\b/.test(line)), 'the first letters') - app.began);
    await app.clear();
    row['typing'] = await app.type('look at the shop first');
    await app.clear();
    await app.type('/sessions', 40);
    await pause(300);
    const opened = performance.now();
    app.write('\r');
    row['list'] = Math.round(await app.has('Next steps') - opened);
    await pause(400);
    const from = performance.now();
    for (const letter of old.title) { app.write(letter); await pause(60); }
    const typed = performance.now();
    row['found'] = Math.round(await app.seen(rows => rows.some(line => line.includes(old.title) && !/(search|filter|>)\s*:?\s*Old/i.test(line)) && !rows.some(line => line.includes('Next steps')), old.title, 30_000) - typed);
    row['findStill'] = app.still(from);
    await pause(500);
    const chosen = performance.now();
    app.write('\r');
    row['shown'] = Math.round(await app.has(old.text) - chosen);
    await pause(800);
    row['memory'] = await app.memory();
    row['exit'] = await app.close();
  } catch (error) {
    row['error'] = (error as Error).message.slice(0, 3500);
    await app.close();
  }
  const again = open(entry, workload, ['--session', ids.small]);
  try { row['resume'] = Math.round(await again.has(answered) - again.began); } catch (error) { row['resumeError'] = (error as Error).message.slice(0, 1500); }
  await again.close();
  return row;
}

it('uses a data folder that is months old', async () => {
  try { await explore(); } catch (error) { if ((error as Error).name !== 'FakeModelVerificationError') throw error; }
}, 100 * 60_000);

async function explore() {
  const surface = process.env['PERF_SURFACE'] || 'web';
  const reference = process.env['PERF_REFERENCE_ENTRY'];
  const sides = [...(reference ? [['reference', reference]] : []), ['candidate', process.env['PERF_CANDIDATE_ENTRY'] || current]] as [string, string][];
  await withWorkload('', async workload => {
    const { home, model } = workload;
    let ids!: Templates;
    await seedApart(workload, async seeding => {
      if (surface === 'packaged') {
        await withPackagedApp(sides[0]![1], workload, 'profile-seed', async packaged => { ids = await seedTemplates(await embeddedServer(packaged, home.workspace), seeding, home.workspace); });
        return;
      }
      const server = await KapProcess.start({ home, env, command: { entry: sides[0]![1] }, fetchStubs: offlineStubs() });
      try { ids = await seedTemplates(server, seeding, home.workspace); } finally { await server.close(); }
    });
    let had = 0;
    for (const level of levels) {
      const began = performance.now();
      const olds = await grow(workload, ids, had, level);
      had = Math.max(had, level);
      const mine = olds.find(item => basename(item.root) === basename(home.workspace));
      const old: Old = surface === 'terminal'
        ? (mine ? { title: mine.title, text: ready } : { title: 'Review exports', text: lastLine })
        : { title: olds[0]?.title ?? 'First steps in docs', text: olds[0] ? answered : ready };
      const size = await weigh(home.dataDir);
      await save({ surface, level, prepared: Math.round((performance.now() - began) / 1000), ...size, old: old.title });
      for (const [side, entry] of level === 1000 ? sides : sides.toReversed()) {
        // The first start works the list out again, as after an update.
        await forgetIndex(home.dataDir);
        for (let start = 0; start < starts; start++) {
          const base = { surface, level, side, start };
          try {
            if (surface === 'terminal') { await save({ ...base, ...await useTerminal(entry, workload, ids, old) }); continue; }
            if (surface === 'packaged') {
              await withPackagedApp(entry, workload, `profile-${side}`, async ({ app, page, started }) => {
                const inputShown = Math.round(performance.now() - started);
                await page.locator(`[data-session-id="${ids.small}"]`).first().waitFor({ timeout: 90_000 });
                const listShown = Math.round(performance.now() - started);
                await save({ ...base, inputShown, listShown, ...await usePage(page, workload, ids, old, { app }) });
              });
              continue;
            }
            const started = performance.now();
            const server = await KapProcess.start({ home, env, command: { entry }, fetchStubs: offlineStubs() });
            try {
              const serverReady = Math.round(performance.now() - started);
              await withPage(server, async page => {
                const inputShown = Math.round(performance.now() - started);
                await page.locator(`[data-session-id="${ids.small}"]`).first().waitFor({ timeout: 90_000 });
                const listShown = Math.round(performance.now() - started);
                await save({ ...base, serverReady, inputShown, listShown, ...await usePage(page, workload, ids, old, { pid: server.pid }) });
              });
            } finally { await server.close(); }
          } catch (error) { await save({ ...base, error: (error as Error).message.slice(0, 1500) }); }
        }
      }
    }
    void model;
  });
}
