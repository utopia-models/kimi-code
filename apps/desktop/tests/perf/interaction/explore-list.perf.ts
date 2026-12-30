// Temporary: does a send get slower after the search window was opened once, with many sessions?
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { KapProcess } from '@moonshot-ai/testkit/kap';
import { say } from '@moonshot-ai/testkit/model';
import { it } from 'vitest';
import { offlineStubs } from '../../../../../tests/e2e/surfaces/offline';
import { input } from './browser';
import { forgetIndex, grow, seedTemplates, type Templates } from './explore-aged';
import { visit, watch } from './explore-page';
import { pause, save, seedApart } from './explore-seed';
import { current, withWorkload } from './fixture';
import { embeddedServer, withPackagedApp } from './packaged';

it('sends before and after a search', async () => {
  const env = { KIMI_CODE_PERSISTENCE_MINIDB_READMODEL: undefined };
  const throttle = Number(process.env['EXPLORE_THROTTLE'] || 1);
  const packaged = process.env['PERF_SURFACE'] === 'packaged';
  const reference = process.env['PERF_REFERENCE_ENTRY'];
  const sides = [['candidate', process.env['PERF_CANDIDATE_ENTRY'] || current], ...(reference ? [['reference', reference]] : [])] as [string, string][];
  await withWorkload('', async workload => {
    const { home, model } = workload;
    let ids!: Templates;
    await seedApart(workload, async seeding => {
      if (packaged) { await withPackagedApp(sides[0]![1], workload, 'profile-seed', async app => { ids = await seedTemplates(await embeddedServer(app, home.workspace), seeding, home.workspace); }); return; }
      const server = await KapProcess.start({ home, env, command: { entry: sides[0]![1] }, fetchStubs: offlineStubs() });
      try { ids = await seedTemplates(server, seeding, home.workspace); } finally { await server.close(); }
    });
    let had = 0; let asked = 0; let answered = 'Ready for changes.';
    for (const level of (process.env['EXPLORE_LEVELS'] || '100,300,1000').split(',').map(Number)) {
      const olds = await grow(workload, ids, had, level); had = Math.max(had, level);
      for (const [side, entry] of sides) {
      await forgetIndex(home.dataDir);
      const using = async (page: Page) => {
        await page.waitForFunction(() => document.hasFocus());
        await watch(page);
        await visit(page, ids.small, answered);
        const cdp = await page.context().newCDPSession(page);
        const send = async (part: string, profiling = false) => {
          const prompt = `Question ${++asked}`; answered = `Answer ${asked} is ready.`;
          model.script(say(answered));
          await input(page).click(); await page.keyboard.insertText(prompt); await pause(300);
          await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
          await page.evaluate(text => {
            const w = window as unknown as { seen?: Promise<number[]> };
            w.seen = new Promise(done => {
              let from = 0; let last = 0; let longest = 0; let shown = 0;
              addEventListener('keydown', event => { if (event.key === 'Enter') { from = event.timeStamp; last = performance.now(); } }, { capture: true, once: true });
              const look = () => { const now = performance.now(); if (from) { longest = Math.max(longest, now - last); last = now; if (!shown && document.querySelector('.panes.chat-scroll')?.textContent?.includes(text)) shown = now; if (now - from > 4000) { done([shown - from, longest, from]); return; } } requestAnimationFrame(look); };
              look();
            });
          }, prompt);
          if (profiling) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.start'); }
          await page.keyboard.press('Enter');
          const [shown, longest, pressed] = await page.evaluate(() => (window as unknown as { seen: Promise<number[]> }).seen);
          await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
          const requests = await page.evaluate(from => performance.getEntriesByType('resource').filter(entry => entry.startTime >= from - 5).slice(0, 14).map(entry => { const item = entry as PerformanceResourceTiming; return [new URL(item.name).pathname.replaceAll(/session_[\w-]+/g, 'S').slice(-42), Math.round(item.startTime - from), Math.round(item.responseStart - from), Math.round(item.responseEnd - from)]; }), pressed!);
          await save({ surface: packaged ? 'packaged' : 'web', level, side, part, shown: Math.round(shown!), longest: Math.round(longest!), requests });
          if (profiling) { const { profile } = await cdp.send('Profiler.stop'); writeFileSync(join(process.env['PERF_SAMPLES_DIR']!, `${side}-${level}-${part}.cpuprofile`), JSON.stringify(profile)); }
        };
        for (let n = 0; n < 4; n++) await send('before');
        await send('before', true);
        await page.getByRole('button', { name: 'Search', exact: false }).first().click();
        await page.locator('.sd-list .sd-row').first().waitFor();
        await pause(1500);
        if (level === 9600) {
          const old = olds[0]!;
          await page.getByPlaceholder('Search', { exact: false }).last().pressSequentially(old.title, { delay: 60 });
          await page.locator('.sd-list .sd-row', { hasText: old.title }).first().click();
          await pause(8000);
          await page.screenshot({ path: `${process.env['PERF_SAMPLES_DIR']}/old.png` });
          await save({ surface: 'list', level, part: 'old', url: page.url().replace(/token=.*/, ''), text: (await page.locator('body').innerText()).slice(-900) });
        }
        await page.keyboard.press('Escape');
        await pause(800);
        await visit(page, ids.small, answered);
        for (let n = 0; n < 4; n++) await send('after');
        await send('after', true);
      };
      try {
        if (packaged) { await withPackagedApp(entry, workload, `profile-${side}`, async ({ page }) => using(page)); continue; }
        const server = await KapProcess.start({ home, env, command: { entry }, fetchStubs: offlineStubs() });
        const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--proxy-server=direct://'] });
        try {
          const page = await browser.newPage({ viewport: { width: 1440, height: 1180 }, locale: 'en-US' });
          await page.addLocatorHandler(page.getByRole('dialog', { name: 'Welcome to Kimi Code' }), dialog => dialog.getByRole('button', { name: 'Skip', exact: true }).click());
          await page.goto(`${server.origin}/#token=${server.token}`);
          await input(page).waitFor();
          await using(page);
        } finally { await browser.close(); await server.close(); }
      } catch (error) { await save({ level, side, error: (error as Error).message.slice(0, 1500) }); }
      }
    }
  });
}, 900_000);
