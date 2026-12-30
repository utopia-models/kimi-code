// Temporary: what does the server do between a question and its echo when there are many sessions?
import { appendFileSync } from 'node:fs';
import { KapProcess } from '@moonshot-ai/testkit/kap';
import { say } from '@moonshot-ai/testkit/model';
import { it } from 'vitest';
import { offlineStubs } from '../../../../../tests/e2e/surfaces/offline';
import { forgetIndex, grow, seedTemplates, type Templates } from './explore-aged';
import { pause, seedApart } from './explore-seed';
import { current, withWorkload } from './fixture';

it('asks with many sessions', async () => {
  const log = process.env['FSLOG']!;
  const env = { KIMI_CODE_PERSISTENCE_MINIDB_READMODEL: undefined };
  await withWorkload('', async workload => {
    const { home, model } = workload;
    let ids!: Templates;
    await seedApart(workload, async seeding => {
      const server = await KapProcess.start({ home, env, command: { entry: current }, fetchStubs: offlineStubs() });
      try { ids = await seedTemplates(server, seeding, home.workspace); } finally { await server.close(); }
    });
    let had = 0;
    for (const level of (process.env['EXPLORE_LEVELS'] || '0,1000').split(',').map(Number)) {
      await grow(workload, ids, had, level); had = level;
      await forgetIndex(home.dataDir);
      for (let start = 0; start < 2; start++) {
        const server = await KapProcess.start({ home, env: { ...env, FSLOG: log, NODE_OPTIONS: `--import=${process.env['FSHOOK']}` }, command: { entry: current }, fetchStubs: offlineStubs() });
        const mark = (name: string) => appendFileSync(log, `${JSON.stringify([Date.now(), 'MARK', `${level} ${start} ${name}`])}\n`);
        try {
          await pause(4000);
          for (let n = 0; n < 3; n++) {
            model.script(say(`Answer ${n}`));
            mark(`ask ${n}`);
            const from = performance.now();
            await server.prompt(ids.small, `Question ${n}`);
            mark(`accepted ${n} after ${Math.round(performance.now() - from)}`);
            await server.waitIdle(ids.small);
            mark(`idle ${n} after ${Math.round(performance.now() - from)}`);
            await pause(1500);
          }
          mark('end');
        } finally { await server.close(); }
      }
    }
  });
}, 900_000);
