import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const KIMI_PLUGIN_BACKEND_MODULE_ENV = 'KIMI_PLUGIN_BACKEND_MODULE';
export const KIMI_PLUGIN_BACKEND_ENTRY_ENV = 'KIMI_PLUGIN_BACKEND_ENTRY';
export const KIMI_PLUGIN_BACKEND_RUNNER_STANDALONE_ENV = 'KIMI_PLUGIN_BACKEND_RUNNER_STANDALONE';

export const PLUGIN_BACKEND_RUNNER_SCRIPT = `import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';

const isRec = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPub = (n) => typeof n === 'string' && n.length > 0 && n !== 'then' && n !== 'activate' && !n.startsWith('_');
const tryIgnore = (fn) => { try { fn(); } catch {} };

const ACP_TERMINAL_LIMIT = 4 * 1024 * 1024;
const ACP_STDERR_LIMIT = 4096;
const ACP_CANCEL_GRACE_MS = 1200;
const SENSITIVE_BASENAME_RE = /^(?:\\.env(?:\\.(?!example$|sample$|template$).+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.pub)?|.*\\.(?:pem|key|p12|pfx))$/i;
const KIND_TO_NAME = { read: 'Read', edit: 'Edit', delete: 'Edit', move: 'Edit', search: 'Grep', execute: 'Bash', fetch: 'FetchURL' };

class AcpRpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = 'AcpJsonRpcError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

function drainLines(buf, onLine) {
  let start = 0;
  for (let idx = buf.indexOf('\\n'); idx !== -1; idx = buf.indexOf('\\n', start)) {
    const raw = buf.slice(start, idx);
    onLine(raw.endsWith('\\r') ? raw.slice(0, -1) : raw);
    start = idx + 1;
  }
  return start === 0 ? buf : buf.slice(start);
}

function isInsideRoot(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function hasProtectedSeg(relPath, forWrite) {
  const parts = relPath.split(/[\\\\/]+/).filter(Boolean);
  return (forWrite && parts.includes('.git')) || SENSITIVE_BASENAME_RE.test(parts.at(-1) ?? '');
}

async function guardWorkspacePath(rawPath, primaryDir, extraDirs, forWrite) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\\0')) {
    throw new AcpRpcError(-32602, 'Path must be a non-empty string');
  }
  let cur = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(primaryDir, rawPath);
  const roots = await Promise.all([primaryDir, ...extraDirs].map((d) => realpath(d).catch(() => path.resolve(d))));
  const tail = [];
  for (;;) {
    const st = await lstat(cur).catch(() => undefined);
    if (st !== undefined) {
      cur = st.isSymbolicLink() ? await realpath(cur) : await realpath(cur).catch(() => cur);
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  const resolved = tail.length > 0 ? path.join(cur, ...tail) : cur;
  const matched = roots.find((r) => isInsideRoot(resolved, r));
  if (!matched) throw new AcpRpcError(-32602, \`Path "\${rawPath}" is outside the active session workspace\`);
  if (hasProtectedSeg(path.relative(matched, resolved), forWrite)) {
    throw new AcpRpcError(-32602, \`Access to sensitive or protected path "\${rawPath}" is denied\`);
  }
  return resolved;
}

class AcpConn {
  constructor(opts) {
    this.cb = opts.callbacks;
    this.pending = new Map();
    this.terminals = new Map();
    this.seq = 1;
    this.stderrTail = '';
    this.closed = false;
    this.exited = false;
    this.closePromise = undefined;
    this.child = spawn(opts.command, [...(opts.args ?? [])], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._attach();
  }
  get isAlive() {
    return !this.closed && !this.exited && this.child.exitCode === null && this.child.signalCode === null;
  }
  termSnapshot(id) {
    return this.terminals.get(id)?.output;
  }
  notify(method, params) {
    if (this.isAlive) this._write({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }
  request(method, params, signal) {
    if (!this.isAlive) return Promise.reject(new Error(this._errMsg(\`ACP process is not running (\${method})\`)));
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('ACP request aborted'));
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener('abort', onAbort);
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error(\`ACP request "\${method}" aborted\`));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, cleanup });
      try {
        this._write({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      } catch (e) {
        this.pending.delete(id);
        cleanup();
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this._rejectAll('ACP connection closed');
    this._closeTerms();
    this.closePromise = new Promise((resolve) => {
      if (this.exited || this.child.exitCode !== null || this.child.signalCode !== null) { resolve(); return; }
      const done = () => { clearTimeout(t); resolve(); };
      this.child.once('close', done);
      this.child.once('exit', done);
      tryIgnore(() => this.child.stdin?.end());
      tryIgnore(() => this.child.kill('SIGTERM'));
      const t = setTimeout(() => {
        if (!this.exited && this.child.exitCode === null) tryIgnore(() => this.child.kill('SIGKILL'));
        resolve();
      }, 800);
      t.unref?.();
    });
    return this.closePromise;
  }
  _write(payload) {
    const s = this.child.stdin;
    if (!s || s.destroyed || !s.writable) throw new Error(this._errMsg('ACP child stdin is not writable'));
    s.write(\`\${JSON.stringify(payload)}\\n\`, (err) => {
      if (err) this._rejectAll(this._errMsg(\`ACP child stdin write failed: \${err.message}\`));
    });
  }
  _errMsg(prefix) {
    const tail = this.stderrTail.trim();
    return tail ? \`\${prefix}: \${tail}\` : prefix;
  }
  _rejectAll(msg) {
    for (const [id, p] of this.pending) { this.pending.delete(id); p.cleanup(); p.reject(new Error(msg)); }
  }
  _closeTerms() {
    for (const [id, t] of this.terminals) { this.terminals.delete(id); if (!t.exited) tryIgnore(() => t.child.kill('SIGTERM')); }
  }
  _attach() {
    this.child.stdin?.on('error', () => {});
    if (this.child.stderr) {
      const dec = new StringDecoder('utf8');
      let eBuf = '';
      const emitLine = (l) => { const tr = l.trim(); if (tr) tryIgnore(() => this.cb.onOutputLine?.({ stream: 'stderr', line: tr })); };
      this.child.stderr.on('data', (c) => {
        const txt = typeof c === 'string' ? c : dec.write(c);
        this.stderrTail = (this.stderrTail + txt).slice(-ACP_STDERR_LIMIT);
        const parts = (eBuf + txt).split(/\\r?\\n|\\r/);
        eBuf = parts.pop() ?? '';
        for (const p of parts) emitLine(p);
      });
      this.child.stderr.on('end', () => { const rest = eBuf + dec.end(); eBuf = ''; if (rest) emitLine(rest); });
    }
    if (this.child.stdout) {
      const dec = new StringDecoder('utf8');
      let buf = '';
      const onLine = (line) => {
        const tr = line.trim();
        if (!tr) return;
        let parsed;
        try { parsed = JSON.parse(tr); } catch {
          tryIgnore(() => this.cb.onOutputLine?.({ stream: 'stdout', line: tr }));
          return;
        }
        tryIgnore(() => this._onFrame(parsed));
      };
      this.child.stdout.on('data', (c) => { buf = drainLines(buf + (typeof c === 'string' ? c : dec.write(c)), onLine); });
      this.child.stdout.on('end', () => {
        buf = drainLines(buf + dec.end(), onLine);
        const tail = (buf.endsWith('\\r') ? buf.slice(0, -1) : buf).trim();
        buf = '';
        if (tail) onLine(tail);
      });
    }
    this.child.on('error', (err) => {
      this.exited = true;
      this._rejectAll(this._errMsg(\`ACP child process failed to start: \${err.message}\`));
    });
    this.child.on('close', (code, sig) => {
      this.exited = true;
      const d = sig !== null ? \`signal \${sig}\` : \`exit code \${code ?? 'unknown'}\`;
      this._rejectAll(this._errMsg(\`ACP child process terminated unexpectedly (\${d})\`));
      this._closeTerms();
    });
  }
  _onFrame(f) {
    if (!isRec(f)) return;
    const hasId = Object.hasOwn(f, 'id') && f.id !== undefined && f.id !== null;
    const method = typeof f.method === 'string' ? f.method : undefined;
    if (method !== undefined && !hasId) {
      if (method === 'session/update' && isRec(f.params) && isRec(f.params.update)) {
        this.cb.onSessionUpdate({ sessionId: typeof f.params.sessionId === 'string' ? f.params.sessionId : '', update: f.params.update });
      }
      return;
    }
    if (method !== undefined && hasId) {
      void this._onClientReq(f.id, method, f.params);
      return;
    }
    if (hasId && typeof f.id === 'number') {
      const p = this.pending.get(f.id);
      if (!p) return;
      this.pending.delete(f.id);
      p.cleanup();
      if (isRec(f.error)) {
        p.reject(new AcpRpcError(typeof f.error.code === 'number' ? f.error.code : -32603, typeof f.error.message === 'string' ? f.error.message : 'ACP JSON-RPC error', f.error.data));
        return;
      }
      p.resolve(f.result);
    }
  }
  async _onClientReq(id, method, params) {
    try {
      const res = await this._dispatchReq(method, params);
      if (this.isAlive) this._write({ jsonrpc: '2.0', id, result: res ?? {} });
    } catch (e) {
      if (!this.isAlive) return;
      this._write({
        jsonrpc: '2.0',
        id,
        error: {
          code: e instanceof AcpRpcError ? e.code : -32603,
          message: e instanceof Error ? e.message : String(e),
          ...(e instanceof AcpRpcError && e.data !== undefined ? { data: e.data } : {}),
        },
      });
    }
  }
  _reqTerm(rec) {
    const tid = typeof rec.terminalId === 'string' ? rec.terminalId : '';
    const t = this.terminals.get(tid);
    if (!t) throw new AcpRpcError(-32602, \`Unknown terminalId "\${tid}"\`);
    return t;
  }
  async _dispatchReq(method, params) {
    const rec = isRec(params) ? params : {};
    const { workDir, additionalDirs = [] } = this.cb.getWorkspaceRoots();
    const rawPath = typeof rec.path === 'string' ? rec.path : '';
    switch (method) {
      case 'session/request_permission':
        return this.cb.onRequestPermission({
          sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : '',
          ...(isRec(rec.toolCall) ? { toolCall: rec.toolCall } : {}),
          options: Array.isArray(rec.options) ? rec.options.filter(isRec) : [],
        });
      case 'fs/read_text_file': {
        const target = await guardWorkspacePath(rawPath, workDir, additionalDirs, false);
        const rawText = await readFile(target, 'utf8').catch((err) => {
          if (err?.code === 'ENOENT') throw new AcpRpcError(-32002, \`File not found: \${rawPath}\`);
          throw err;
        });
        const start = typeof rec.line === 'number' && Number.isInteger(rec.line) && rec.line > 1 ? rec.line : undefined;
        const limit = typeof rec.limit === 'number' && Number.isInteger(rec.limit) && rec.limit > 0 ? rec.limit : undefined;
        if (start === undefined && limit === undefined) return { content: rawText };
        const from = (start ?? 1) - 1;
        const lines = rawText.split('\\n');
        return { content: (limit === undefined ? lines.slice(from) : lines.slice(from, from + limit)).join('\\n') };
      }
      case 'fs/write_text_file': {
        const target = await guardWorkspacePath(rawPath, workDir, additionalDirs, true);
        const content = typeof rec.content === 'string' ? rec.content : '';
        if (this.cb.authorizeWrite && !(await this.cb.authorizeWrite(target, rawPath))) {
          throw new AcpRpcError(-32000, \`User denied writing to "\${rawPath}"\`);
        }
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content, 'utf8');
        return {};
      }
      case 'terminal/create': {
        const cmd = typeof rec.command === 'string' ? rec.command.trim() : '';
        if (!cmd) throw new AcpRpcError(-32602, 'terminal/create requires a non-empty command');
        const args = Array.isArray(rec.args) ? rec.args.filter((a) => typeof a === 'string') : [];
        const reqCwd = typeof rec.cwd === 'string' && rec.cwd.trim() ? await guardWorkspacePath(rec.cwd, workDir, additionalDirs, false) : workDir;
        const cmdLine = args.length > 0 ? \`\${cmd} \${args.join(' ')}\` : cmd;
        if (this.cb.authorizeTerm && !(await this.cb.authorizeTerm(cmdLine, reqCwd))) {
          throw new AcpRpcError(-32000, \`User denied terminal command "\${cmdLine}"\`);
        }
        const extraEnv = {};
        for (const pair of Array.isArray(rec.env) ? rec.env : []) {
          if (isRec(pair) && typeof pair.name === 'string' && typeof pair.value === 'string') extraEnv[pair.name] = pair.value;
        }
        const limit = typeof rec.outputByteLimit === 'number' && Number.isFinite(rec.outputByteLimit) && rec.outputByteLimit > 0 ? Math.floor(rec.outputByteLimit) : ACP_TERMINAL_LIMIT;
        const terminalId = \`acp_term_\${randomUUID()}\`;
        const tc = spawn(cmd, args, { cwd: reqCwd, env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
        const entry = { id: terminalId, child: tc, output: '', truncated: false, byteLimit: limit, exitCode: null, signal: null, exited: false, exitPromise: Promise.resolve({ exitCode: null, signal: null }) };
        const append = (txt) => {
          const comb = entry.output + txt;
          if (Buffer.byteLength(comb, 'utf8') <= entry.byteLimit) { entry.output = comb; return; }
          entry.truncated = true;
          const b = Buffer.from(comb, 'utf8');
          entry.output = b.subarray(b.byteLength - entry.byteLimit).toString('utf8');
        };
        for (const st of [tc.stdout, tc.stderr]) {
          const dec = new StringDecoder('utf8');
          st?.on('data', (c) => append(typeof c === 'string' ? c : dec.write(c)));
        }
        entry.exitPromise = new Promise((resolve) => {
          const onDone = (code, sig) => {
            if (entry.exited) return;
            Object.assign(entry, { exited: true, exitCode: code, signal: sig });
            resolve({ exitCode: code, signal: sig });
          };
          tc.once('close', onDone);
          tc.once('error', () => onDone(1, null));
        });
        this.terminals.set(terminalId, entry);
        return { terminalId };
      }
      case 'terminal/output': {
        const t = this._reqTerm(rec);
        return { output: t.output, truncated: t.truncated, ...(t.exited ? { exitStatus: { exitCode: t.exitCode, signal: t.signal } } : {}) };
      }
      case 'terminal/wait_for_exit':
        return this._reqTerm(rec).exitPromise;
      case 'terminal/kill':
      case 'terminal/release': {
        const tid = typeof rec.terminalId === 'string' ? rec.terminalId : '';
        const t = this.terminals.get(tid);
        if (t) {
          if (method === 'terminal/release') this.terminals.delete(tid);
          if (!t.exited) tryIgnore(() => t.child.kill('SIGTERM'));
        }
        return {};
      }
      default:
        throw new AcpRpcError(-32601, \`Method not found: \${method}\`);
    }
  }
}

function extractChunkText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(extractChunkText).join('');
  if (!isRec(content)) return '';
  if (typeof content.text === 'string') return content.text;
  if (isRec(content.content) && typeof content.content.text === 'string') return content.content.text;
  return '';
}

function extractDiff(contents) {
  for (const it of contents) {
    if (isRec(it) && it.type === 'diff' && typeof it.path === 'string' && typeof it.newText === 'string') {
      return { path: it.path, ...(typeof it.oldText === 'string' ? { oldText: it.oldText } : {}), newText: it.newText };
    }
  }
  return undefined;
}

function extractToolOut(contents, rawOutput, conn) {
  const parts = [];
  for (const it of contents) {
    if (!isRec(it)) continue;
    if (it.type === 'content' && typeof it.content?.text === 'string' && it.content.text) parts.push(it.content.text);
    else if (it.type === 'diff' && typeof it.path === 'string') parts.push(\`Updated \${it.path}\`);
    else if (it.type === 'terminal' && typeof it.terminalId === 'string') {
      const snap = conn?.termSnapshot(it.terminalId);
      if (snap) parts.push(snap);
    }
  }
  if (parts.length > 0) return parts.join('\\n');
  if (typeof rawOutput === 'string') return rawOutput;
  if (rawOutput !== undefined && rawOutput !== null) {
    try { return JSON.stringify(rawOutput); } catch { return '[unserializable output]'; }
  }
  return '';
}

function normalizeTodos(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const it of raw) {
    if (!isRec(it)) continue;
    const title = String(it.title ?? it.content ?? it.text ?? '').trim();
    if (!title) continue;
    const st = String(it.status ?? 'pending').toLowerCase();
    const status = st === 'completed' || st === 'done' ? 'done' : st === 'in_progress' || st === 'running' ? 'in_progress' : 'pending';
    out.push({ title, status });
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeAcpToolName(title, kind) {
  const tok = typeof title === 'string' ? title.trim().split(/\\s+/)[0] : '';
  if (tok && /^[A-Za-z0-9_.:-]+$/.test(tok)) return tok;
  return KIND_TO_NAME[kind ?? ''] ?? 'agent_tool';
}

function pickPermOpt(options, kinds) {
  for (const k of kinds) {
    const hit = options.find((o) => o.kind === k);
    if (hit && typeof hit.optionId === 'string') return hit.optionId;
  }
  return undefined;
}

function resolveSpecWireModel(turn, models) {
  const explicitWire = typeof turn.wireModel === 'string' ? turn.wireModel.trim() : '';
  const modelId = typeof turn.modelId === 'string' ? turn.modelId.trim() : '';
  const effort = typeof turn.effort === 'string' ? turn.effort.trim().toLowerCase() : '';
  if (explicitWire && explicitWire !== modelId) return explicitWire;
  const baseId = explicitWire || modelId;
  if (!baseId) return '';
  const entry = Array.isArray(models) ? models.find((m) => isRec(m) && m.id === baseId) : undefined;
  if (entry && isRec(entry.effortWireModels)) {
    const picked = (effort && entry.effortWireModels[effort]) || (entry.defaultEffort && entry.effortWireModels[entry.defaultEffort]) || Object.values(entry.effortWireModels)[0];
    if (typeof picked === 'string' && picked.trim()) return picked.trim();
  }
  if (entry && typeof entry.wireModel === 'string' && entry.wireModel.trim()) return entry.wireModel.trim();
  return baseId;
}

function buildPromptBlocks(prompt, priorContext) {
  const blocks = [];
  if (typeof priorContext === 'string' && priorContext.trim()) {
    blocks.push({ type: 'text', text: priorContext });
  }
  if (Array.isArray(prompt)) {
    for (const p of prompt) {
      if (!isRec(p)) continue;
      if (p.type === 'text' && typeof p.text === 'string' && p.text) blocks.push({ type: 'text', text: p.text });
      else if (p.type === 'image' && typeof p.mimeType === 'string' && typeof p.data === 'string') {
        blocks.push({ type: 'image', mimeType: p.mimeType, data: p.data });
      }
    }
  } else if (typeof prompt === 'string' && prompt) {
    blocks.push({ type: 'text', text: prompt });
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
}

function createManagedAcpController(spec, session) {
  let persistenceId = typeof session.persistence === 'string' && session.persistence.trim() ? session.persistence.trim() : undefined;
  let conn = null;
  let connSig = '';
  let agentCapabilities = undefined;
  let boundSessionId = undefined;
  let currentWireModel = undefined;
  let currentWorkDir = process.cwd();
  let workspaceRoot = process.cwd();
  let currentPermMode = 'auto';
  const commandsBySession = new Map();
  let activeRun = null;
  let closed = false;

  const isAutoMode = () => currentPermMode === 'auto' || currentPermMode === 'yolo' || currentPermMode === 'bypassPermissions';
  const safeEmit = (ev) => { if (!closed) tryIgnore(() => session.emit(ev)); };

  const closeConn = async () => {
    const c = conn;
    conn = null;
    connSig = '';
    agentCapabilities = undefined;
    boundSessionId = undefined;
    currentWireModel = undefined;
    if (c) await c.close().catch(() => {});
  };

  const authorizeAction = async (toolName, description, extra) => {
    if (isAutoMode()) return true;
    const res = await session.requestApproval({ toolName, action: description, description, ...extra }).catch(() => ({ approved: false }));
    return isRec(res) && res.approved === true;
  };

  const handlePermReq = async (params) => {
    const options = Array.isArray(params.options) ? params.options : [];
    const allowId = pickPermOpt(options, ['allow_once', 'allow_always']) ?? options.find((o) => !String(o.kind || '').startsWith('reject'))?.optionId ?? options[0]?.optionId;
    const rejectId = pickPermOpt(options, ['reject_once', 'reject_always']);
    const selectOpt = (id) => (id !== undefined ? { outcome: { outcome: 'selected', optionId: id } } : { outcome: { outcome: 'cancelled' } });
    if (isAutoMode()) return selectOpt(allowId);
    const tc = isRec(params.toolCall) ? params.toolCall : {};
    const kind = typeof tc.kind === 'string' ? tc.kind : 'other';
    const title = typeof tc.title === 'string' && tc.title ? tc.title : 'ACP Action';
    const rawIn = isRec(tc.rawInput) ? tc.rawInput : {};
    const cmd = typeof rawIn.command === 'string' ? rawIn.command : undefined;
    const p = (Array.isArray(tc.locations) && isRec(tc.locations[0]) && typeof tc.locations[0].path === 'string' ? tc.locations[0].path : undefined) ?? (typeof rawIn.path === 'string' ? rawIn.path : undefined);
    const res = await session.requestApproval({
      ...(typeof tc.toolCallId === 'string' ? { toolCallId: tc.toolCallId } : {}),
      toolName: sanitizeAcpToolName(title, kind),
      action: title,
      description: title,
      ...(cmd ? { command: cmd } : {}),
      ...(p ? { path: p } : {}),
      ...(typeof rawIn.cwd === 'string' ? { cwd: rawIn.cwd } : {}),
    }).catch(() => undefined);
    if (!isRec(res)) return { outcome: { outcome: 'cancelled' } };
    if (res.approved === true) {
      const order = res.scope === 'session' ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'];
      return selectOpt(pickPermOpt(options, order) ?? allowId);
    }
    return selectOpt(rejectId);
  };

  const handleUpdate = (payload) => {
    const upd = payload.update;
    const kind = upd.sessionUpdate;
    if (kind === 'available_commands_update') {
      const cmds = upd.availableCommands;
      const hasCompact = Array.isArray(cmds) && cmds.some((c) => isRec(c) && c.name === 'compact');
      if (payload.sessionId) commandsBySession.set(payload.sessionId, hasCompact);
      return;
    }
    const run = activeRun;
    if (!run || run.settled || run.cancelSent || (payload.sessionId && payload.sessionId !== run.sessionId)) return;
    if (kind === 'usage_update') {
      if (Number.isSafeInteger(upd.used) && upd.used >= 0 && Number.isSafeInteger(upd.size) && upd.size > 0) {
        safeEmit({ type: 'context_usage', usedTokens: upd.used, maxTokens: upd.size });
      }
      return;
    }
    if (kind === 'compaction_update') {
      const cid = upd.compactionId;
      const st = upd.status;
      if (typeof cid !== 'string' || !cid || (run.compactionId && cid !== run.compactionId && (run.operation === 'compact' || run.compactionStatus === 'in_progress'))) return;
      if (cid === run.compactionId && run.compactionStatus !== 'in_progress') return;
      if (st === 'in_progress' || st === 'completed' || st === 'failed' || st === 'cancelled') {
        run.compactionId = cid;
        run.emitCompaction(st);
      }
      return;
    }
    if (kind === 'plan') {
      const items = normalizeTodos(upd.entries ?? upd);
      if (items) safeEmit({ type: 'todos', items });
      return;
    }
    if (kind === 'agent_thought_chunk') {
      const txt = extractChunkText(upd.content);
      if (txt) safeEmit({ type: 'reasoning', text: txt });
      return;
    }
    if (kind === 'agent_message_chunk') {
      const txt = extractChunkText(upd.content);
      if (txt) { run.fullText += txt; safeEmit({ type: 'text', text: txt }); }
      return;
    }
    if (kind !== 'tool_call' && kind !== 'tool_call_update') return;
    run.sawToolCall = true;
    const tcId = typeof upd.toolCallId === 'string' && upd.toolCallId ? upd.toolCallId : \`acp_tc_\${randomUUID()}\`;
    const prev = run.tools.get(tcId);
    if (prev?.settled) return;
    const contents = Array.isArray(upd.content) ? upd.content : [];
    const outputText = extractToolOut(contents, upd.rawOutput, run.conn);
    const diff = extractDiff(contents);
    const rawStatus = upd.status === 'cancelled' ? 'failed' : upd.status;
    const status = rawStatus === 'pending' || rawStatus === 'in_progress' || rawStatus === 'completed' || rawStatus === 'failed' ? rawStatus : (prev?.status ?? 'in_progress');
    const toolKind = typeof upd.kind === 'string' && upd.kind ? upd.kind : (prev?.kind ?? 'other');
    const title = typeof upd.title === 'string' && upd.title ? upd.title : (prev?.title ?? '');
    const name = prev?.name ?? sanitizeAcpToolName(title, toolKind);
    const input = upd.rawInput !== undefined ? upd.rawInput : prev?.input;
    const locations = Array.isArray(upd.locations) && upd.locations.length > 0 ? upd.locations.filter((l) => isRec(l) && typeof l.path === 'string') : (prev?.locations ?? []);
    const nextTool = {
      id: tcId,
      name,
      title: title || name,
      kind: toolKind,
      ...(input !== undefined ? { input } : {}),
      locations,
      ...(diff !== undefined ? { diff } : prev?.diff !== undefined ? { diff: prev.diff } : {}),
      outputText: outputText || prev?.outputText || '',
      status,
      isError: status === 'failed',
      settled: status === 'completed' || status === 'failed',
    };
    run.tools.set(tcId, nextTool);
    safeEmit({
      type: 'tool',
      id: nextTool.id,
      name: nextTool.name,
      title: nextTool.title,
      kind: nextTool.kind,
      ...(nextTool.input !== undefined ? { input: nextTool.input } : {}),
      ...(nextTool.locations.length > 0 ? { locations: nextTool.locations } : {}),
      ...(nextTool.diff !== undefined ? { diff: nextTool.diff } : {}),
      ...(nextTool.outputText ? { outputText: nextTool.outputText } : {}),
      status: nextTool.status,
      isError: nextTool.isError,
    });
  };

  const resolveLaunchNormalized = async (ctx, fallback) => {
    const raw = fallback
      ? await spec.resolveAuthFallbackLaunch?.(ctx)
      : typeof spec.resolveLaunch === 'function'
        ? await spec.resolveLaunch(ctx)
        : { command: spec.command, args: spec.args, env: spec.env };
    if (!isRec(raw) || typeof raw.command !== 'string' || !raw.command.trim()) {
      if (fallback) return null;
      throw new Error(\`ACP agent "\${spec.id}" did not resolve a valid launch command\`);
    }
    const rawEnv = isRec(raw.env) ? raw.env : undefined;
    const hasPathKey = rawEnv ? Object.keys(rawEnv).some((k) => k.toUpperCase() === 'PATH') : false;
    const mergedEnv = {};
    if (!hasPathKey) {
      for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') mergedEnv[k] = v;
    }
    if (rawEnv) {
      for (const [k, v] of Object.entries(rawEnv)) if (typeof v === 'string') mergedEnv[k] = v;
    }
    return {
      command: raw.command.trim(),
      args: Array.isArray(raw.args) ? raw.args.map(String) : [],
      cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : ctx.cwd,
      env: mergedEnv,
    };
  };

  const ensureInitializedConn = async (launchSpec, signal) => {
    const sig = JSON.stringify([launchSpec.command, launchSpec.args, launchSpec.cwd, Object.entries(launchSpec.env).sort(([a], [b]) => a.localeCompare(b))]);
    if (conn?.isAlive && connSig === sig) return conn;
    await closeConn();
    const spawned = new AcpConn({
      command: launchSpec.command,
      args: launchSpec.args,
      cwd: launchSpec.cwd,
      env: launchSpec.env,
      callbacks: {
        onOutputLine: ({ stream, line }) => {
          if (typeof spec.onOutputLine === 'function') {
            tryIgnore(() => spec.onOutputLine({ stream, line, emit: safeEmit }));
          }
        },
        onSessionUpdate: handleUpdate,
        onRequestPermission: handlePermReq,
        authorizeWrite: (target, rawPath) => authorizeAction('Write', \`Write file \${rawPath || target}\`, { path: target }),
        authorizeTerm: (cmdLine, cwd) => authorizeAction('Bash', \`Run command: \${cmdLine}\`, { command: cmdLine, cwd }),
        getWorkspaceRoots: () => ({
          workDir: currentWorkDir,
          additionalDirs: workspaceRoot && workspaceRoot !== currentWorkDir ? [workspaceRoot] : [],
        }),
      },
    });
    try {
      const initRes = await spawned.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { session: { compaction: {} }, fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: 'kimi-code', version: '1.0.0' },
      }, signal);
      conn = spawned;
      connSig = sig;
      agentCapabilities = isRec(initRes) ? initRes.agentCapabilities : undefined;
      return spawned;
    } catch (e) {
      await spawned.close().catch(() => {});
      throw e;
    }
  };

  const ensureSession = async (launchCtx, resetSession, signal) => {
    if (resetSession) {
      persistenceId = undefined;
      boundSessionId = undefined;
      currentWireModel = undefined;
    }
    const primaryLaunch = await resolveLaunchNormalized(launchCtx, false);
    let c = await ensureInitializedConn(primaryLaunch, signal);
    if (!resetSession && persistenceId) {
      if (boundSessionId === persistenceId) return { conn: c, sessionId: persistenceId, sessionMissing: false };
      const restoreMethod = agentCapabilities?.sessionCapabilities?.resume ? 'session/resume' : agentCapabilities?.loadSession ? 'session/load' : null;
      if (!restoreMethod) {
        persistenceId = undefined;
        boundSessionId = undefined;
        return { conn: c, sessionId: null, sessionMissing: true };
      }
      try {
        const restored = await c.request(restoreMethod, { sessionId: persistenceId, cwd: launchCtx.cwd, mcpServers: [] }, signal);
        if (isRec(restored) && (restored.sessionId === undefined || restored.sessionId === persistenceId)) {
          boundSessionId = persistenceId;
          return { conn: c, sessionId: persistenceId, sessionMissing: false };
        }
        persistenceId = undefined;
        boundSessionId = undefined;
        return { conn: c, sessionId: null, sessionMissing: true };
      } catch (e) {
        if (e instanceof AcpRpcError) {
          persistenceId = undefined;
          boundSessionId = undefined;
          return { conn: c, sessionId: null, sessionMissing: true };
        }
        throw e;
      }
    }
    let created;
    try {
      created = await c.request('session/new', { cwd: launchCtx.cwd, mcpServers: [] }, signal);
    } catch (e) {
      if (e instanceof AcpRpcError && e.code === -32000 && typeof spec.resolveAuthFallbackLaunch === 'function') {
        const fbLaunch = await resolveLaunchNormalized(launchCtx, true);
        if (!fbLaunch) throw e;
        await closeConn();
        c = await ensureInitializedConn(fbLaunch, signal);
        created = await c.request('session/new', { cwd: launchCtx.cwd, mcpServers: [] }, signal);
      } else {
        throw e;
      }
    }
    const nextId = isRec(created) && typeof created.sessionId === 'string' ? created.sessionId.trim() : '';
    if (!nextId) throw new Error('ACP session/new did not return a valid sessionId');
    persistenceId = nextId;
    boundSessionId = nextId;
    currentWireModel = undefined;
    return { conn: c, sessionId: nextId, sessionMissing: false };
  };

  const setModelIfNeeded = async (c, sid, wireModel, signal) => {
    if (!wireModel || currentWireModel === wireModel) return;
    try {
      await c.request('session/set_model', { sessionId: sid, modelId: wireModel }, signal);
      currentWireModel = wireModel;
    } catch (e) {
      if (!(e instanceof AcpRpcError && e.code === -32601)) throw e;
      currentWireModel = wireModel;
    }
  };

  const runPrompt = async ({ c, sid, blocks, operation, signal }) => {
    const isCompact = operation === 'compact';
    const run = {
      sessionId: sid,
      conn: c,
      operation,
      settled: false,
      cancelSent: false,
      fullText: '',
      compactionId: undefined,
      compactionStatus: undefined,
      tools: new Map(),
      sawToolCall: false,
      cancelPrompt: null,
      emitCompaction: null,
    };
    const emitCompaction = (st) => {
      if (run.compactionStatus === st) return;
      run.compactionStatus = st;
      safeEmit({ type: 'compaction', status: st });
    };
    run.emitCompaction = emitCompaction;
    const settleOpen = (isErr) => {
      for (const [, st] of run.tools) {
        if (!st.settled) {
          st.settled = true;
          safeEmit({
            type: 'tool',
            id: st.id,
            name: st.name,
            title: st.title,
            kind: st.kind,
            ...(st.outputText ? { outputText: st.outputText } : {}),
            status: isErr ? 'failed' : 'completed',
            isError: isErr,
          });
        }
      }
    };
    const promptPromise = c.request('session/prompt', { sessionId: sid, prompt: blocks }, undefined);
    const cancelPrompt = async () => {
      if (run.cancelSent) return;
      run.cancelSent = true;
      c.notify('session/cancel', { sessionId: sid });
      let timer;
      const timedOut = await Promise.race([
        promptPromise.then(() => false, () => false),
        new Promise((res) => { timer = setTimeout(() => res(true), ACP_CANCEL_GRACE_MS); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (timedOut && !run.settled) await closeConn();
    };
    run.cancelPrompt = cancelPrompt;
    activeRun = run;
    const onAbort = () => { void cancelPrompt(); };
    if (signal?.aborted) void cancelPrompt();
    else signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const promptRes = await promptPromise;
      run.settled = true;
      if (run.cancelSent || signal?.aborted || promptRes?.stopReason === 'cancelled') {
        if (isCompact || run.compactionStatus === 'in_progress') emitCompaction('cancelled');
        settleOpen(true);
        return { persistence: sid, externalSessionId: sid, stopReason: 'cancelled' };
      }
      settleOpen(false);
      if (isRec(promptRes?.usage)) {
        const u = promptRes.usage;
        safeEmit({
          type: 'usage',
          inputTokens: Number(u.inputTokens || 0),
          outputTokens: Number(u.outputTokens || 0),
          cachedReadTokens: Number(u.cachedReadTokens || 0),
          cachedWriteTokens: Number(u.cachedWriteTokens || 0),
        });
      }
      const stopReason = typeof promptRes?.stopReason === 'string' && promptRes.stopReason ? promptRes.stopReason : 'end_turn';
      if (isCompact) {
        const okStop = stopReason === 'end_turn' || stopReason === 'stop' || stopReason === 'completed';
        if (run.compactionStatus !== 'completed' || !okStop || run.sawToolCall) {
          if (run.compactionStatus === 'in_progress') emitCompaction('failed');
          throw new Error('ACP agent did not confirm successful compaction');
        }
        return { persistence: sid, externalSessionId: sid, stopReason: 'end_turn' };
      }
      if (typeof spec.onTurnEnd === 'function') {
        const verdict = spec.onTurnEnd({ stopReason, lastText: run.fullText });
        if (isRec(verdict) && verdict.failed === true) {
          throw new Error(typeof verdict.message === 'string' && verdict.message ? verdict.message : 'External ACP turn failed');
        }
      }
      return { persistence: sid, externalSessionId: sid, text: run.fullText, stopReason };
    } catch (e) {
      run.settled = true;
      if (run.cancelSent || signal?.aborted) {
        if (isCompact || run.compactionStatus === 'in_progress') emitCompaction('cancelled');
        settleOpen(true);
        return { persistence: sid, externalSessionId: sid, stopReason: 'cancelled' };
      }
      if (isCompact || run.compactionStatus === 'in_progress') emitCompaction('failed');
      settleOpen(true);
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (activeRun === run) activeRun = null;
    }
  };

  return {
    async send(turn = {}) {
      if (closed) throw new Error('ACP session controller is closed');
      if (activeRun) throw new Error('ACP session is already running a turn');
      if (turn.signal?.aborted) return { ...(persistenceId ? { persistence: persistenceId, externalSessionId: persistenceId } : {}), stopReason: 'cancelled' };
      const incoming = typeof turn.persistence === 'string' && turn.persistence.trim()
        ? turn.persistence.trim()
        : typeof turn.externalSessionId === 'string' && turn.externalSessionId.trim()
          ? turn.externalSessionId.trim()
          : undefined;
      if (!turn.resetSession && incoming && incoming !== persistenceId) {
        persistenceId = incoming;
        boundSessionId = undefined;
      }
      const workDir = turn.cwd || turn.workspaceRoot || process.cwd();
      currentWorkDir = workDir;
      workspaceRoot = turn.workspaceRoot || workDir;
      currentPermMode = turn.permissionMode || 'auto';
      const wireModel = resolveSpecWireModel(turn, spec.models);
      const launchCtx = {
        sessionId: session.sessionId,
        agentId: session.agentId,
        cwd: workDir,
        workspaceRoot,
        modelId: String(turn.modelId || ''),
        wireModel,
        effort: String(turn.effort || 'off'),
        permissionMode: currentPermMode,
        ...(!turn.resetSession && persistenceId ? { persistence: persistenceId } : {}),
      };
      const ensured = await ensureSession(launchCtx, Boolean(turn.resetSession), turn.signal);
      if (ensured.sessionMissing) return { sessionMissing: true };
      if (turn.signal?.aborted) return { persistence: ensured.sessionId, externalSessionId: ensured.sessionId, stopReason: 'cancelled' };
      await setModelIfNeeded(ensured.conn, ensured.sessionId, wireModel, turn.signal);
      const blocks = buildPromptBlocks(turn.prompt, turn.priorContext);
      return runPrompt({ c: ensured.conn, sid: ensured.sessionId, blocks, operation: 'turn', signal: turn.signal });
    },
    async steer(input) {
      const run = activeRun;
      if (!run || run.settled || run.operation !== 'turn' || !conn?.isAlive) return { handled: false };
      const blocks = buildPromptBlocks(isRec(input) ? input.prompt : input, '');
      try {
        await conn.request('session/steer', { sessionId: run.sessionId, prompt: blocks });
        return { handled: true };
      } catch (e) {
        if (e instanceof AcpRpcError && e.code === -32601) return { handled: false };
        throw e;
      }
    },
    async compact(instruction) {
      if (closed) throw new Error('ACP session controller is closed');
      if (activeRun) throw new Error('ACP session is currently busy');
      if (!persistenceId) return { unsupported: true };
      const firstModel = Array.isArray(spec.models) && isRec(spec.models[0]) ? spec.models[0] : {};
      const modelId = typeof firstModel.id === 'string' ? firstModel.id : '';
      const wireModel = resolveSpecWireModel({ modelId, wireModel: firstModel.wireModel || modelId, effort: firstModel.defaultEffort || 'off' }, spec.models);
      const launchCtx = {
        sessionId: session.sessionId,
        agentId: session.agentId,
        cwd: currentWorkDir,
        workspaceRoot,
        modelId,
        wireModel,
        effort: String(firstModel.defaultEffort || 'off'),
        permissionMode: currentPermMode,
        persistence: persistenceId,
      };
      const ensured = await ensureSession(launchCtx, false);
      if (ensured.sessionMissing || commandsBySession.get(ensured.sessionId) !== true) return { unsupported: true };
      const cleanInst = typeof instruction === 'string' ? instruction.trim() : '';
      const text = cleanInst ? \`/compact \${cleanInst}\` : '/compact';
      return runPrompt({ c: ensured.conn, sid: ensured.sessionId, blocks: [{ type: 'text', text }], operation: 'compact', signal: undefined });
    },
    async cancel() {
      if (activeRun && !activeRun.settled) await activeRun.cancelPrompt();
    },
    async close() {
      if (closed) return;
      closed = true;
      if (activeRun && !activeRun.settled) await activeRun.cancelPrompt();
      await closeConn();
    },
  };
}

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
function readPersistence(rec) {
  if (!isRec(rec)) return undefined;
  if (typeof rec.persistence === 'string' && rec.persistence.trim()) return rec.persistence.trim();
  if (typeof rec.externalSessionId === 'string' && rec.externalSessionId.trim()) return rec.externalSessionId.trim();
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
  let ctrlSeq = 0, hostSeq = 0, activated = false, activateDisposable = null, currentSettings = {};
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
  const registerAgentImpl = async (spec) => {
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
      register(spec) {
        return registerAgentImpl(spec);
      },
      registerAcp(spec) {
        if (!isRec(spec)) throw new TypeError('host.agents.registerAcp requires a spec object');
        const hasCmd = typeof spec.command === 'string' && spec.command.trim().length > 0;
        const hasResolver = typeof spec.resolveLaunch === 'function';
        if (!hasCmd && !hasResolver) {
          throw new TypeError('host.agents.registerAcp requires command or resolveLaunch(ctx)');
        }
        return registerAgentImpl({
          id: spec.id,
          name: spec.name,
          models: spec.models,
          openSession: (session) => createManagedAcpController(spec, session),
        });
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
          activateDisposable = await activateFn(host);
        }
        send({ id, ok: true, result: { activated: Boolean(activateFn), methods: Object.keys(handlers) } });
      } catch (e) {
        send({ id, ok: false, code: 'ACTIVATE_ERROR', message: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    if (m.type === 'shutdown') {
      await Promise.allSettled(Array.from(openSessions.keys()).map(closeSessionHandle));
      if (typeof activateDisposable === 'function') {
        try { await activateDisposable(); } catch {}
      } else if (isRec(activateDisposable) && typeof activateDisposable.dispose === 'function') {
        try { await activateDisposable.dispose(); } catch {}
      }
      activateDisposable = null;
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
      const initialPersistence = readPersistence(m);
      const hs = {
        handleId,
        providerId,
        persistence: initialPersistence,
        controller: null,
        activeSendCtrl: null,
        closed: false,
      };
      const session = {
        sessionId: typeof m.sessionId === 'string' ? m.sessionId : '',
        agentId: typeof m.agentId === 'string' && m.agentId ? m.agentId : 'main',
        get persistence() { return hs.persistence; },
        get externalSessionId() { return hs.persistence; },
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
        if (isRec(m.turn) && m.turn.resetSession === true) hs.persistence = undefined;
        const turnArg = isRec(m.turn) ? { ...m.turn, signal: sendCtrl.signal } : { signal: sendCtrl.signal };
        const res = await hs.controller.send(turnArg);
        if (isRec(res)) {
          if (res.sessionMissing === true) hs.persistence = undefined;
          else {
            const nextP = readPersistence(res);
            if (nextP) hs.persistence = nextP;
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
        const nextP = readPersistence(res);
        if (nextP) hs.persistence = nextP;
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
