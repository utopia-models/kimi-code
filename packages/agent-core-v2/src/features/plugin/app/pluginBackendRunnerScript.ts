import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const KIMI_PLUGIN_BACKEND_MODULE_ENV = 'KIMI_PLUGIN_BACKEND_MODULE';
export const KIMI_PLUGIN_BACKEND_ENTRY_ENV = 'KIMI_PLUGIN_BACKEND_ENTRY';
export const KIMI_PLUGIN_BACKEND_RUNNER_STANDALONE_ENV = 'KIMI_PLUGIN_BACKEND_RUNNER_STANDALONE';

export const PLUGIN_BACKEND_RUNNER_SCRIPT = `import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
const isRec = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPub = (n) => typeof n === 'string' && n.length > 0 && n !== 'then' && n !== 'activate' && !n.startsWith('_');
function collect(mod) {
  const out = Object.create(null);
  const add = (src, skip) => { if (isRec(src)) for (const [k, v] of Object.entries(src)) if (k !== skip && isPub(k) && typeof v === 'function') out[k] = v; };
  add(mod, 'default');
  if (isRec(mod) && isRec(mod.default)) { if (isRec(mod.default.methods)) add(mod.default.methods, ''); add(mod.default, 'methods'); }
  return out;
}
function pickActivate(mod) {
  if (isRec(mod) && typeof mod.activate === 'function') return mod.activate;
  if (isRec(mod) && isRec(mod.default) && typeof mod.default.activate === 'function') return mod.default.activate.bind(mod.default);
  return undefined;
}
export async function runPluginBackendServer(entryPath, io) {
  const input = io?.stdin ?? process.stdin, output = io?.stdout ?? process.stdout;
  const writeRaw = output.write.bind(output);
  if (!io) process.stdout.write = process.stderr.write.bind(process.stderr);
  const mod = await import(pathToFileURL(entryPath).href);
  const handlers = collect(mod);
  const activateFn = pickActivate(mod);
  const active = new Map(), pendingCtrl = new Map(), pendingHost = new Map();
  const settingsListeners = new Set(), registeredAgents = new Map(), openSessions = new Map();
  let ctrlSeq = 0, hostSeq = 0, activated = false, currentSettings = {};
  const send = (p) => { try { writeRaw(\`\${JSON.stringify(p) ?? 'null'}\\n\`); } catch {} };
  const rejectCtrlForCall = (callKey, reason) => {
    for (const [reqId, entry] of Array.from(pendingCtrl)) {
      if (entry.callKey === callKey) { pendingCtrl.delete(reqId); entry.reject(new Error(reason)); }
    }
  };
  const rejectHostForSession = (handleId, reason) => {
    for (const [reqId, entry] of Array.from(pendingHost)) {
      if (entry.handleId === handleId) { pendingHost.delete(reqId); entry.reject(new Error(reason)); }
    }
  };
  const requestHost = (kind, payload, opts) => {
    const reqId = \`h_\${++hostSeq}\`;
    return new Promise((resolve, reject) => {
      pendingHost.set(reqId, { resolve, reject, handleId: opts?.handleId });
      send({ type: 'host.request', reqId, kind, payload, ...(opts?.handleId ? { handleId: opts.handleId } : {}) });
    });
  };
  const closeSessionHandle = async (handleId) => {
    const hs = openSessions.get(handleId);
    if (!hs || hs.closed) return;
    hs.closed = true;
    openSessions.delete(handleId);
    hs.activeSendCtrl?.abort(Object.assign(new Error('Session closed'), { name: 'AbortError' }));
    rejectHostForSession(handleId, 'Session closed');
    if (typeof hs.controller?.close === 'function') {
      try { await hs.controller.close(); } catch {}
    }
  };
  const closeSessionsByProvider = async (providerId) => {
    const ids = [];
    for (const [hid, hs] of openSessions) if (hs.providerId === providerId) ids.push(hid);
    await Promise.allSettled(ids.map(closeSessionHandle));
  };
  const host = Object.freeze({
    async getSettings() {
      const fresh = await requestHost('getSettings', {});
      if (isRec(fresh)) currentSettings = { ...fresh };
      return { ...currentSettings };
    },
    onSettingsChange(listener) {
      if (typeof listener !== 'function') throw new TypeError('host.onSettingsChange requires a listener function');
      settingsListeners.add(listener);
      return { dispose() { settingsListeners.delete(listener); } };
    },
    async setDiagnostics(items) {
      if (!Array.isArray(items)) throw new TypeError('host.setDiagnostics requires an array');
      await requestHost('setDiagnostics', { items });
    },
    agents: Object.freeze({
      async register(spec) {
        if (!isRec(spec) || typeof spec.openSession !== 'function') {
          throw new TypeError('host.agents.register requires a spec with openSession(session)');
        }
        const rawId = typeof spec.id === 'string' ? spec.id.trim() : '';
        const rawName = typeof spec.name === 'string' ? spec.name.trim() : '';
        if (!rawId || !rawName || !Array.isArray(spec.models)) {
          throw new TypeError('host.agents.register requires id, name, and models');
        }
        const res = await requestHost('agents.register', { id: rawId, name: rawName, models: spec.models });
        const providerId = isRec(res) && typeof res.providerId === 'string' && res.providerId ? res.providerId : rawId;
        if (registeredAgents.has(providerId)) await closeSessionsByProvider(providerId);
        const record = { spec, disposed: false };
        registeredAgents.set(providerId, record);
        return {
          dispose() {
            if (record.disposed) return;
            record.disposed = true;
            if (registeredAgents.get(providerId) === record) {
              registeredAgents.delete(providerId);
              void closeSessionsByProvider(providerId);
              void requestHost('agents.unregister', { id: providerId }).catch(() => {});
            }
          },
        };
      },
      async unregister(id) {
        const cleanId = typeof id === 'string' ? id.trim() : '';
        if (!cleanId) throw new TypeError('host.agents.unregister requires a non-empty id');
        const prev = registeredAgents.get(cleanId);
        if (prev) { prev.disposed = true; registeredAgents.delete(cleanId); }
        await closeSessionsByProvider(cleanId);
        await requestHost('agents.unregister', { id: cleanId });
      },
    }),
  });
  const onMsg = async (m) => {
    if (!isRec(m)) return;
    if (m.type === 'cancel') {
      if (m.id != null) {
        const key = String(m.id);
        active.get(key)?.abort(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
        rejectCtrlForCall(key, 'Backend call cancelled');
      }
      return;
    }
    if (m.type === 'control.response') {
      const entry = pendingCtrl.get(typeof m.reqId === 'string' ? m.reqId : '');
      if (!entry) return;
      pendingCtrl.delete(String(m.reqId));
      if (m.ok === true) entry.resolve(m.result);
      else entry.reject(new Error(typeof m.message === 'string' && m.message ? m.message : 'Host control request failed'));
      return;
    }
    if (m.type === 'host.response') {
      const entry = pendingHost.get(typeof m.reqId === 'string' ? m.reqId : '');
      if (!entry) return;
      pendingHost.delete(String(m.reqId));
      if (m.ok === true) entry.resolve(m.result);
      else entry.reject(new Error(typeof m.message === 'string' && m.message ? m.message : 'Host request failed'));
      return;
    }
    if (m.type === 'host.event') {
      if (m.event === 'settings.change' && isRec(m.settings)) {
        currentSettings = { ...m.settings };
        for (const fn of Array.from(settingsListeners)) {
          try { fn({ ...currentSettings }); } catch {}
        }
      }
      return;
    }
    if (!Object.hasOwn(m, 'id') || m.id == null) return;
    const id = m.id;
    if (m.type === 'ping') { send({ id, ok: true, methods: Object.keys(handlers) }); return; }
    if (m.type === 'init') {
      if (isRec(m.settings)) currentSettings = { ...m.settings };
      try {
        if (!activated && typeof activateFn === 'function') {
          activated = true;
          await activateFn(host);
        }
        send({ id, ok: true, result: { activated: Boolean(activateFn), methods: Object.keys(handlers) } });
      } catch (e) {
        send({ id, ok: false, code: 'ACTIVATE_ERROR', message: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    if (m.type === 'shutdown') {
      await Promise.allSettled(Array.from(openSessions.keys()).map(closeSessionHandle));
      send({ id, ok: true, result: null });
      return;
    }
    if (m.type === 'agent.session.open') {
      const handleId = typeof m.handleId === 'string' ? m.handleId : '';
      const providerId = typeof m.providerId === 'string' ? m.providerId : '';
      const reg = registeredAgents.get(providerId);
      if (!handleId || !reg || reg.disposed) {
        send({ id, ok: false, code: 'AGENT_NOT_REGISTERED', message: \`Agent provider "\${providerId}" is not registered\` });
        return;
      }
      const hs = {
        handleId,
        providerId,
        externalSessionId: typeof m.externalSessionId === 'string' && m.externalSessionId ? m.externalSessionId : undefined,
        controller: null,
        activeSendCtrl: null,
        closed: false,
      };
      const session = {
        sessionId: typeof m.sessionId === 'string' ? m.sessionId : '',
        agentId: typeof m.agentId === 'string' && m.agentId ? m.agentId : 'main',
        get externalSessionId() { return hs.externalSessionId; },
        emit(event) {
          if (!hs.closed && isRec(event) && typeof event.type === 'string') {
            send({ type: 'agent.session.event', handleId, event });
          }
        },
        requestApproval(req) {
          if (hs.closed || hs.activeSendCtrl?.signal.aborted) {
            return Promise.resolve({ approved: false, reason: 'Session cancelled' });
          }
          return requestHost('session.approval', isRec(req) ? req : { description: String(req || 'Approval requested') }, { handleId });
        },
        requestQuestion(req) {
          if (hs.closed || hs.activeSendCtrl?.signal.aborted) {
            return Promise.resolve({ answers: {}, dismissed: true });
          }
          return requestHost('session.question', isRec(req) ? req : { questions: [] }, { handleId });
        },
      };
      try {
        const controller = await reg.spec.openSession(session);
        if (!isRec(controller) || typeof controller.send !== 'function') {
          throw new Error(\`openSession for "\${providerId}" must return a controller with send(turn)\`);
        }
        hs.controller = controller;
        openSessions.set(handleId, hs);
        send({
          id,
          ok: true,
          result: {
            hasSteer: typeof controller.steer === 'function',
            hasCompact: typeof controller.compact === 'function',
            hasCancel: typeof controller.cancel === 'function',
            hasClose: typeof controller.close === 'function',
          },
        });
      } catch (e) {
        send({ id, ok: false, code: 'OPEN_SESSION_ERROR', message: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
      if (m.type === 'agent.session.send') {
      const handleId = typeof m.handleId === 'string' ? m.handleId : '';
      const hs = openSessions.get(handleId);
      if (!hs || hs.closed || !hs.controller) {
        send({ id, ok: false, code: 'SESSION_CLOSED', message: 'External agent session is closed' });
        return;
      }
      const sendCtrl = new AbortController(), key = String(id);
      hs.activeSendCtrl = sendCtrl;
      active.set(key, sendCtrl);
      try {
        if (isRec(m.turn) && m.turn.resetSession === true) hs.externalSessionId = undefined;
        const turnArg = isRec(m.turn) ? { ...m.turn, signal: sendCtrl.signal } : { signal: sendCtrl.signal };
        const res = await hs.controller.send(turnArg);
        if (isRec(res)) {
          if (res.sessionMissing === true) hs.externalSessionId = undefined;
          else if (typeof res.externalSessionId === 'string' && res.externalSessionId.trim()) {
            hs.externalSessionId = res.externalSessionId.trim();
          }
        }
        send({ id, ok: true, result: res === undefined ? {} : res });
      } catch (e) {
        send({ id, ok: false, code: 'SEND_ERROR', message: e instanceof Error ? e.message : String(e) });
      } finally {
        if (hs.activeSendCtrl === sendCtrl) hs.activeSendCtrl = null;
        active.delete(key);
        rejectHostForSession(handleId, 'Turn settled');
      }
      return;
    }
    if (m.type === 'agent.session.steer') {
      const handleId = typeof m.handleId === 'string' ? m.handleId : '';
      const hs = openSessions.get(handleId);
      if (!hs || hs.closed || typeof hs.controller?.steer !== 'function') {
        send({ id, ok: true, result: { handled: false } });
        return;
      }
      try {
        const res = await hs.controller.steer(isRec(m.input) ? m.input : { prompt: [] });
        send({ id, ok: true, result: isRec(res) ? res : { handled: true } });
      } catch (e) {
        send({ id, ok: false, code: 'STEER_ERROR', message: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    if (m.type === 'agent.session.compact') {
      const handleId = typeof m.handleId === 'string' ? m.handleId : '';
      const hs = openSessions.get(handleId);
      if (!hs || hs.closed || typeof hs.controller?.compact !== 'function') {
        send({ id, ok: true, result: { unsupported: true } });
        return;
      }
      const compactCtrl = new AbortController(), key = String(id);
      hs.activeSendCtrl = compactCtrl;
      active.set(key, compactCtrl);
      try {
        const res = await hs.controller.compact(typeof m.instruction === 'string' ? m.instruction : undefined);
        if (isRec(res) && typeof res.externalSessionId === 'string' && res.externalSessionId.trim()) {
          hs.externalSessionId = res.externalSessionId.trim();
        }
        send({ id, ok: true, result: res === undefined ? {} : res });
      } catch (e) {
        send({ id, ok: false, code: 'COMPACT_ERROR', message: e instanceof Error ? e.message : String(e) });
      } finally {
        if (hs.activeSendCtrl === compactCtrl) hs.activeSendCtrl = null;
        active.delete(key);
        rejectHostForSession(handleId, 'Compaction settled');
      }
      return;
    }
    if (m.type === 'agent.session.cancel') {
      const handleId = typeof m.handleId === 'string' ? m.handleId : '';
      const hs = openSessions.get(handleId);
      if (hs && !hs.closed) {
        hs.activeSendCtrl?.abort(Object.assign(new Error('Turn cancelled'), { name: 'AbortError' }));
        rejectHostForSession(handleId, 'Turn cancelled');
        if (typeof hs.controller?.cancel === 'function') {
          try { await hs.controller.cancel(); } catch {}
        }
      }
      send({ id, ok: true, result: null });
      return;
    }
    if (m.type === 'agent.session.close') {
      const handleId = typeof m.handleId === 'string' ? m.handleId : '';
      await closeSessionHandle(handleId);
      send({ id, ok: true, result: null });
      return;
    }
    const name = typeof m.method === 'string' ? m.method.trim() : '';
    const fn = isPub(name) && Object.hasOwn(handlers, name) ? handlers[name] : undefined;
    if (!fn) { send({ id, ok: false, code: 'METHOD_NOT_FOUND', message: \`Backend method "\${name}" was not found\` }); return; }
    const args = m.hasArgs === true ? m.args : (Object.hasOwn(m, 'args') ? m.args : {});
    const ctx = isRec(m.ctx) ? { ...m.ctx } : {}, ctrl = new AbortController(), key = String(id);
    active.set(key, ctrl);
    const requestHostControl = (kind, payload) => {
      if (ctrl.signal.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      const reqId = \`c_\${++ctrlSeq}\`;
      return new Promise((resolve, reject) => {
        pendingCtrl.set(reqId, { callKey: key, resolve, reject });
        send({ id, reqId, type: 'control.request', kind, payload });
      });
    };
    const control = {
      signal: ctrl.signal,
      emit(event) { if (!ctrl.signal.aborted && isRec(event) && typeof event.type === 'string') send({ id, type: 'event', event }); },
      requestApproval(req) { return requestHostControl('approval', isRec(req) ? req : { description: String(req || 'Approval requested') }); },
      requestQuestion(req) { return requestHostControl('question', isRec(req) ? req : { questions: [] }); },
    };
    try { const r = await fn(args, ctx, control); send({ id, ok: true, result: r === undefined ? null : r }); }
    catch (e) { send({ id, ok: false, code: 'EXECUTION_ERROR', message: e instanceof Error ? e.message : String(e) }); }
    finally { active.delete(key); rejectCtrlForCall(key, 'Backend call settled'); }
  };
  await new Promise((resolve) => {
    const dec = new StringDecoder('utf8');
    let buf = '', inflight = 0, ended = false;
    const done = () => {
      if (ended && inflight === 0) {
        input.off('data', onData); input.off('end', onEnd);
        for (const [reqId, entry] of Array.from(pendingCtrl)) { pendingCtrl.delete(reqId); entry.reject(new Error('Stdin closed')); }
        for (const [reqId, entry] of Array.from(pendingHost)) { pendingHost.delete(reqId); entry.reject(new Error('Stdin closed')); }
        resolve(undefined);
      }
    };
    const onLine = (raw) => {
      const line = raw.endsWith('\\r') ? raw.slice(0, -1) : raw;
      if (!line) return;
      let parsed;
      try { parsed = JSON.parse(line); } catch { send({ id: null, ok: false, code: 'PARSE_ERROR', message: 'Invalid JSON' }); return; }
      inflight += 1; void onMsg(parsed).finally(() => { inflight -= 1; done(); });
    };
    const drain = () => { for (;;) { const i = buf.indexOf('\\n'); if (i === -1) break; const l = buf.slice(0, i); buf = buf.slice(i + 1); onLine(l); } };
    const onData = (c) => { buf += typeof c === 'string' ? c : dec.write(c); drain(); };
    const onEnd = () => { buf += dec.end(); drain(); if (buf) { const t = buf; buf = ''; onLine(t); } ended = true; done(); };
    input.on('data', onData); input.on('end', onEnd); input.on?.('error', onEnd); input.resume?.();
  });
}
if (process.env['KIMI_PLUGIN_BACKEND_RUNNER_STANDALONE'] === '1') {
  const entry = process.env['KIMI_PLUGIN_BACKEND_ENTRY'] || process.argv[2];
  if (!entry) { process.stderr.write('Missing plugin backend entry\\n'); process.exit(1); }
  runPluginBackendServer(entry).then(() => process.exit(0), (e) => { process.stderr.write(\`\${e instanceof Error ? e.stack || e.message : String(e)}\\n\`); process.exit(1); });
}
`;

export const resolvePluginBackendRunnerScriptPath = (kimiHomeDir: string): string =>
  path.join(kimiHomeDir, 'plugin-data', '_runtime', 'plugin-backend-runner.mjs');

export function ensurePluginBackendRunnerScriptSync(kimiHomeDir: string): string {
  const runnerPath = resolvePluginBackendRunnerScriptPath(kimiHomeDir);
  try {
    if (existsSync(runnerPath) && readFileSync(runnerPath, 'utf8') === PLUGIN_BACKEND_RUNNER_SCRIPT) {
      return runnerPath;
    }
    const dir = path.dirname(runnerPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
    writeFileSync(runnerPath, PLUGIN_BACKEND_RUNNER_SCRIPT, { encoding: 'utf8', mode: 0o600 });
  } catch {}
  return runnerPath;
}
