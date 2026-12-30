// Temporary: what the exploration does and reads in the page.
import type { ElectronApplication, Page } from '@playwright/test';

import { input } from './browser';
import { pause } from './explore-seed';
import { resources } from './resources';
import { observe, typeDraft } from './sampling';

/** Notes every frame of the page, how much of the conversation is drawn, and the long tasks. */
export async function watch(page: Page) {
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

export const now = (page: Page) => page.evaluate(() => performance.now());

/** The longest still picture and the pauses since a moment. */
export const still = (page: Page, from: number) => page.evaluate(start => {
  const { frames, tasks } = (window as unknown as { watched: { frames: [number, number, number][]; tasks: [number, number][] } }).watched;
  const since = frames.filter(([at]) => at > start);
  return {
    longest: Math.round(Math.max(0, ...since.map(([, gap]) => gap))), over100: since.filter(([, gap]) => gap >= 100).length, over50: since.filter(([, gap]) => gap >= 50).length,
    frames: since.length, blank: since.filter(([, , blank]) => blank >= 3).length, task: Math.round(Math.max(0, ...tasks.filter(([at]) => at > start).map(([, ms]) => ms))),
  };
}, from);

export async function quiet(page: Page, from: number) {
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
export async function visit(page: Page, id: string, text: string, wait = 1) {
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

export async function wheel(page: Page, delta: number, count: number) {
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

export async function memory(page: Page, app: ElectronApplication | undefined, pid: number | undefined) {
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

export const box = async (page: Page) => {
  await input(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
};

export async function type(page: Page) {
  await input(page).click();
  const finish = await observe(page);
  const keys = await typeDraft(page);
  const { worst, maxGap } = await finish(keys);
  await box(page);
  return { worst: Math.round(worst), maxGap: Math.round(maxGap) };
}
