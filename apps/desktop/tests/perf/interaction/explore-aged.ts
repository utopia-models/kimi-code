// Temporary: turns the data of a new user into that of somebody who has used the app for months.
import { randomUUID } from 'node:crypto';
import { appendFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { KapClient } from '@moonshot-ai/testkit/kap';
import { say, type FakeModel } from '@moonshot-ai/testkit/model';

import { holdConversation } from './conversation';
import { holdDeep } from './explore-seed';
import type { Workload } from './fixture';

export const projectCount = 15;
const names = ['shop', 'api', 'docs', 'infra', 'mobile', 'billing', 'search', 'design', 'tools', 'reports', 'login', 'import', 'mail', 'charts'];

export interface Templates { small: string; middle: string; long: string }

/** A short, a middle and a long conversation, and one session in each project. The others are copies of these. */
export async function seedTemplates(server: KapClient, model: FakeModel, workspace: string) {
  const talk = async (cwd: string, title: string) => {
    const { id } = await server.createSession({ title, cwd });
    model.script(say('Ready for changes.'));
    await server.prompt(id, 'What is next?');
    await server.waitIdle(id);
    return id;
  };
  for (const name of names) {
    const cwd = join(workspace, '..', 'projects', name);
    await mkdir(cwd, { recursive: true });
    await talk(cwd, `First steps in ${name}`);
  }
  const middle = (await server.createSession({ title: 'Middle' })).id;
  await holdDeep(server, model, workspace, middle, 10, 190_000, 'task 0');
  const long = (await server.createSession({ title: 'Review exports' })).id;
  await holdConversation(server, model, workspace, long);
  const small = await talk(workspace, 'Next steps');
  return { small, middle, long };
}

async function each<T>(items: readonly T[], run: (item: T, index: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: 24 }, async () => { while (next < items.length) { const i = next++; await run(items[i]!, i); } }));
}

/** Copies the templates until there are `count` sessions. Of the first thousand one in fifty is long and one in ten is middle, the rest is short. */
export async function grow({ home }: Workload, templates: Templates, from: number, count: number) {
  const root = join(home.dataDir, 'sessions');
  const { projects } = JSON.parse(await readFile(join(home.dataDir, 'projects.json'), 'utf8')) as { projects: Record<string, { root: string }> };
  const ids = Object.keys(projects);
  const where = new Map<string, string>();
  for (const project of ids) for (const id of await readdir(join(root, project)).catch(() => [])) where.set(id, join(root, project, id));
  const lines: string[] = [];
  const old: { n: number; title: string; root: string }[] = [];
  await each(Array.from({ length: Math.max(0, count - from) }, (_, i) => from + i), async n => {
    const template = n < 1000 && n % 50 === 0 ? templates.long : n < 1000 && n % 10 === 1 ? templates.middle : templates.small;
    // Half of the work is in three projects.
    const project = ids[n % 2 ? (n >> 1) % 3 : (n >> 1) % ids.length]!;
    const id = `session_${randomUUID()}`;
    const target = join(root, project, id);
    await cp(where.get(template)!, target, { recursive: true });
    const file = join(target, 'state.json');
    const state = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown> & { agents: Record<string, { homedir: string }>; createdAt: number; updatedAt: number };
    // Seven sessions a day, the newest an hour ago.
    const at = Date.now() - 3_600_000 - n * 3.4 * 3_600_000;
    state['id'] = id;
    state['cwd'] = projects[project]!.root;
    state['title'] = `Old task ${String(n).padStart(4, '0')} about ${names[n % names.length]}`;
    state.createdAt = Math.round(at - 1_800_000);
    state.updatedAt = Math.round(at);
    for (const [name, agent] of Object.entries(state.agents)) agent.homedir = join(target, 'agents', name);
    await writeFile(file, JSON.stringify(state));
    if (template === templates.small) old.push({ n, title: String(state['title']), root: projects[project]!.root });
    lines.push(JSON.stringify({ sessionId: id, sessionDir: target, workDir: projects[project]!.root, clientKind: state['clientKind'], visibility: state['visibility'] }));
  });
  if (lines.length) await appendFile(join(home.dataDir, 'session_index.jsonl'), `${lines.join('\n')}\n`);
  await forgetIndex(home.dataDir);
  return old.toSorted((a, b) => b.n - a.n);
}

/** What a version has worked out about the sessions, so that its next start does it again. */
export async function forgetIndex(dataDir: string) {
  for (const part of ['database', 'sessions/.index-cache', 'sessions/.index-dirty']) await rm(join(dataDir, part), { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

export async function weigh(dataDir: string, part = 'sessions') {
  let bytes = 0;
  let files = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (item.isDirectory()) await walk(join(dir, item.name));
      else { files += 1; bytes += (await stat(join(dir, item.name))).size; }
    }
  };
  await walk(join(dataDir, part));
  return { files, megabytes: Math.round(bytes / 1e6) };
}
