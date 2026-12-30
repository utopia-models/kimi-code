// Temporary: the conversations of the exploration, and where its numbers go.
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeKimiConfig } from '@moonshot-ai/testkit/fixtures';
import type { KapClient, KapContentPart } from '@moonshot-ai/testkit/kap';
import { bash, batch, createFakeModel, edit, fakeModelConfig, grep, read, say, think, type FakeModel, type ScriptedStep } from '@moonshot-ai/testkit/model';

import { beforeAnswering, holdConversation } from './conversation';
import type { Workload } from './fixture';
import { screenshot } from './images';

const out = process.env['PERF_SAMPLES_DIR'];
export const deepEnd = 'All forty parts are done.';
export const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const answer = (turn: number, turns: number) => [1, 2, 3].map(i => `### Part ${turn}.${i}\n\n${'The export keeps the order of the settings and skips the ones that are off. '.repeat(4)}\n\n- \`setting ${i}\` is **checked**\n- the test covers it\n\n\`\`\`ts\nexport function part${turn}_${i}(items: readonly string[]) {\n  return items.filter(item => item.length > ${i});\n}\n\`\`\`\n\n| file | lines | state |\n|---|---|---|\n| src/a${i}.ts | ${turn * 12} | done |`).join('\n\n')
  + `\n\n${turn === turns ? deepEnd : `Part ${turn} is done.`}`;

/** The shape of a day of agent work: every prompt leads to many steps, with reads, searches, edits and commands. */
export async function holdDeep(server: KapClient, model: FakeModel, workspace: string, id: string, turns = 40, tokens = 760_000, name = 'exports') {
  const names = ['exports', 'editor', 'session', 'layout'];
  const lines = 4000;
  await Promise.all(names.map(name => writeFile(join(workspace, `${name}.ts`), Array.from({ length: lines }, (_, i) => `export const ${name}Setting${i + 1} = { name: 'setting ${i + 1}', enabled: ${i % 3 === 0}, order: ${i + 1} };`).join('\n'))));
  // Six reads a turn hold most of the text. A line is about 26 tokens.
  const count = Math.round(tokens / turns / 6 / 42);
  const image = screenshot(0);
  for (let turn = 1; turn <= turns; turn++) {
    const part = (name: string, i: number) => read({ path: `${name}.ts`, line_offset: 1 + (turn * 90 + i * 400) % (lines - count), n_lines: count });
    const change = (name: string, i: number) => edit({ path: `${name}.ts`, old_string: `name: 'setting ${turn * 20 + i}', enabled`, new_string: `name: 'changed ${turn * 20 + i}', reviewed: true, enabled` });
    const steps: ScriptedStep[] = [
      think(beforeAnswering, batch(say('I will read the code first.'), part('exports', 0), part('editor', 1), part('session', 2))),
      think(beforeAnswering, batch(grep({ pattern: `Setting${turn}[0-9] `, path: 'exports.ts', output_mode: 'content' }), grep({ pattern: `order: ${turn}[0-9] `, output_mode: 'content' }))),
      think(beforeAnswering, batch(say('Now the change.'), change('exports', 1), change('editor', 2))),
      think(beforeAnswering, bash({ command: `for i in $(seq 1 40); do echo "ok $i - part ${turn} keeps setting $i"; done`, description: 'Run the tests' })),
      think(beforeAnswering, batch(part('layout', 3), part('exports', 4), part('editor', 5))),
      think(beforeAnswering, batch(say('One more place needs it.'), change('session', 3))),
      think(beforeAnswering, bash({ command: `for i in $(seq 1 60); do echo "src/file$i.ts: no problems"; done`, description: 'Check the types' })),
      think(beforeAnswering, say(answer(turn, turns))),
    ];
    if (name === 'exports') model.script(...steps);
    else model.scriptFor(`Work on part 1 of the ${name}`, ...steps);
    const content: KapContentPart[] = [{ type: 'text', text: `Work on part ${turn} of the ${name}` }];
    if (turn % 8 === 0) content.push({ type: 'image', source: { kind: 'base64', media_type: 'image/png', data: image.toString('base64') } });
    await server.prompt(id, content, { permissionMode: 'yolo' });
    const end = await server.waitIdle(id, { timeoutMs: 120_000 });
    const spent = model.requests('main').at(-1)?.usage;
    if (turn % 10 === 0 && name === 'exports') process.stdout.write(`${`deep turn ${turn}: ${JSON.stringify(spent)}, ${model.requests('main').at(-1)!.rawBody?.length ?? ''} bytes`}\n`);
    if (end.last_turn_outcome !== 'completed') throw new Error(`Turn ${turn} did not complete ${JSON.stringify(end)} ${JSON.stringify(spent)}`);
  }
  if (name !== 'exports') return 0;
  const { input: fresh, cacheRead } = model.requests('main').at(-1)!.usage!;
  return fresh + cacheRead;
}

export interface Ids { long: string; deep: string; small: string; busy: string[] }

export async function seedAll(server: KapClient, model: FakeModel, workspace: string): Promise<Ids> {
  const small = (await server.createSession({ title: 'Next steps' })).id;
  model.script(say('Ready for changes.'));
  await server.prompt(small, 'What is next?');
  await server.waitIdle(small);
  const long = (await server.createSession({ title: 'Review exports' })).id;
  const first = await holdConversation(server, model, workspace, long);
  const deep = (await server.createSession({ title: 'Build exports' })).id;
  const start = performance.now();
  const second = await holdDeep(server, model, workspace, deep);
  process.stdout.write(`${`long ${first} tokens, deep ${second} tokens, deep took ${Math.round((performance.now() - start) / 1000)} s, ${model.requests('main').length} requests`}\n`);
  const busy = [];
  for (let i = 0; i < Number(process.env['EXPLORE_BUSY'] ?? '6'); i++) {
    const { id } = await server.createSession({ title: `Busy task ${i}` });
    await holdDeep(server, model, workspace, id, 10, 190_000, `task ${i}`);
    busy.push(id);
  }
  return { small, long, deep, busy };
}

export async function save(row: unknown) {
  process.stdout.write(`${`EXPLORE ${JSON.stringify(row)}`}\n`);
  if (!out) return;
  await mkdir(out, { recursive: true });
  await appendFile(join(out, 'explore.jsonl'), `${JSON.stringify(row)}\n`);
}


/** Seeds with a model of its own, so that the test does not keep a gigabyte of requests while it measures. */
export async function seedApart<T>(workload: Workload, run: (model: FakeModel) => Promise<T>) {
  const use = (model: FakeModel) => writeKimiConfig(workload.home.dataDir, { ...fakeModelConfig(model), promptPrediction: { enabled: false } });
  const model = createFakeModel();
  await model.listen();
  await use(model);
  try { return await run(model); } finally { await model.close(); await use(workload.model); }
}
