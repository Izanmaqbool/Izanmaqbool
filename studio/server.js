// Studio: local web app that runs Gemini CLI, Codex CLI and Claude Code CLI
// on your own logged-in accounts. No API keys.
const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const agents = require('./lib/agents');

const ROOT = __dirname;
const PROJECTS = path.join(ROOT, 'projects');
const CHANNELS_DIR = path.join(ROOT, 'channels');
const PROMPTS = path.join(ROOT, 'prompts');
const CONFIG_FILE = path.join(ROOT, 'studio.config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
config.scriptAgent = config.scriptAgent || 'auto';
const PORT = Number(process.env.PORT || config.port || 3456);
const CHANNELS = JSON.parse(fs.readFileSync(path.join(CHANNELS_DIR, 'channels.json'), 'utf8'));
const EDITABLE = new Set(['research.md', 'script.md', 'qa.md', 'rules.md']);
const STEPS = ['research', 'script', 'build', 'qa', 'render'];

fs.mkdirSync(PROJECTS, { recursive: true });

// Step 2 uses Codex when it is installed and logged in, otherwise Gemini.
// "gemini" or "codex" in studio.config.json forces one.
function resolveScriptAgent(status) {
  if (config.scriptAgent === 'gemini' || config.scriptAgent === 'codex') return config.scriptAgent;
  return status && status.codex && status.codex.state === 'ok' ? 'codex' : 'gemini';
}

// ---------- doctor mode ----------
if (process.argv.includes('--doctor')) {
  const s = agents.detectAll(config);
  for (const n of ['gemini', 'codex', 'claude']) {
    const a = s[n];
    const mark = a.state === 'ok' ? 'OK      ' : a.state === 'nologin' ? 'NO LOGIN' : 'MISSING ';
    console.log(`${mark} ${n.padEnd(7)} ${a.version || ''} ${a.path || ''}`);
    if (!a.installed) console.log(`         install: ${a.install}`);
    if (a.state !== 'ok') console.log(`         login:   ${a.login}`);
  }
  console.log(`script writer: ${config.scriptAgent} -> ${resolveScriptAgent(s)}`);
  console.log(`${s.blender.installed ? 'OK      ' : 'MISSING '} blender ${s.blender.path || '(set blenderPath in studio.config.json)'}`);
  process.exit(0);
}

// ---------- helpers ----------
const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'video';
const pdir = (slug) => {
  if (!/^[a-z0-9-]+$/.test(slug)) throw Object.assign(new Error('bad project'), { status: 400 });
  return path.join(PROJECTS, slug);
};
const read = (f, d = '') => { try { return fs.readFileSync(f, 'utf8'); } catch { return d; } };
const exists = (f) => fs.existsSync(f);
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return null; } };

function loadProject(slug) {
  const f = path.join(pdir(slug), 'project.json');
  if (!exists(f)) throw Object.assign(new Error('project not found'), { status: 404 });
  return JSON.parse(read(f));
}
function saveProject(p) {
  p.updatedAt = new Date().toISOString();
  fs.writeFileSync(path.join(pdir(p.slug), 'project.json'), JSON.stringify(p, null, 2));
  broadcast({ type: 'project', project: publicProject(p) });
  return p;
}
function publicProject(p) {
  const dir = pdir(p.slug);
  return {
    ...p,
    sheet: exists(path.join(dir, 'sheet.jpg')) ? { path: path.join(dir, 'sheet.jpg'), mtime: mtime(path.join(dir, 'sheet.jpg')) } : null,
    final: exists(path.join(dir, 'final.mp4')) ? path.join(dir, 'final.mp4') : null,
    running: Object.keys(running[p.slug] || {}),
  };
}
function template(name, vars) {
  return read(path.join(PROMPTS, name + '.md')).replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] != null ? vars[k] : ''));
}
function channelName(id) { return (CHANNELS.find((c) => c.id === id) || {}).name || id; }

// ---------- live feed ----------
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}

const running = {}; // slug -> agent -> child
function log(slug, agent, stream, text) {
  try { fs.appendFileSync(path.join(pdir(slug), 'logs', agent + '.log'), text + '\n'); } catch { /* ignore */ }
  broadcast({ type: 'log', slug, agent, stream, text });
}

// Watch project folders so sheet.jpg shows up the moment Claude writes it.
const watchers = {};
function watch(slug) {
  if (watchers[slug]) return;
  let t = null;
  try {
    watchers[slug] = fs.watch(pdir(slug), (ev, file) => {
      if (!file || !/^(sheet\.jpg|final\.mp4|research\.md|script\.md|qa\.md)$/.test(file)) return;
      clearTimeout(t);
      t = setTimeout(() => {
        try { broadcast({ type: 'project', project: publicProject(loadProject(slug)) }); } catch { /* deleted */ }
      }, 400);
    });
  } catch { /* fs.watch unsupported */ }
}

// ---------- running a step ----------
async function runAgent(slug, agent, prompt, opts = {}) {
  running[slug] = running[slug] || {};
  if (running[slug][agent]) throw Object.assign(new Error(`${agent} is already running on this project`), { status: 409 });
  const dir = pdir(slug);
  const r = agents.run(agent, config, {
    cwd: dir,
    prompt,
    opts,
    onLine: (stream, text) => log(slug, agent, stream, text),
  });
  log(slug, agent, 'meta', `$ ${r.argv.join(' ')}   (cwd ${dir})`);
  if (r.child) running[slug][agent] = r.child;
  broadcast({ type: 'project', project: publicProject(loadProject(slug)) });
  if (!r.child) return r.done;
  log(slug, agent, 'meta', `  via ${r.via}`);
  const res = await r.done;
  delete running[slug][agent];
  log(slug, agent, 'meta', `exit ${res.code}`);
  return res;
}

function backup(file) {
  if (exists(file) && read(file).trim()) fs.copyFileSync(file, file.replace(/\.md$/, '.prev.md'));
}

function setStep(p, step, state) { p.steps[step] = state; saveProject(p); }

async function runStep(slug, step) {
  const p = loadProject(slug);
  const dir = pdir(slug);
  const rules = read(path.join(dir, 'rules.md'));
  const vars = {
    channel: channelName(p.channel), topic: p.topic, rules, projectDir: dir,
    blender: config.blenderPath, research: read(path.join(dir, 'research.md')),
    script: read(path.join(dir, 'script.md')), qa: read(path.join(dir, 'qa.md')),
  };
  const need = (file, what) => {
    if (!read(path.join(dir, file)).trim()) throw Object.assign(new Error(`${file} is empty: run ${what} first`), { status: 400 });
  };

  const stepKey = step === 'fix' ? 'build' : step;
  const fail = (msg) => { log(slug, 'studio', 'stderr', msg); setStep(loadProject(slug), stepKey, 'error'); };

  if (step === 'research') {
    if (!p.topic.trim()) throw Object.assign(new Error('Enter a topic first'), { status: 400 });
    setStep(p, 'research', 'running');
    const res = await runAgent(slug, 'gemini', template('research', vars));
    if (res.code !== 0 || !res.finalText) return fail('Research failed: see the Gemini tab.');
    backup(path.join(dir, 'research.md'));
    fs.writeFileSync(path.join(dir, 'research.md'), res.finalText + '\n');
    return setStep(loadProject(slug), 'research', 'done');
  }
  if (step === 'script') {
    need('research.md', 'Research');
    const writer = resolveScriptAgent(getStatus());
    if (writer === 'codex' && getStatus().codex.state === 'missing') {
      throw Object.assign(new Error('Codex is not installed. Run: npm install -g @openai/codex  (or switch the script writer to Gemini)'), { status: 400 });
    }
    setStep(p, 'script', 'running');
    let text = '';
    let res;
    if (writer === 'codex') {
      const out = path.join(dir, '.codex-last.md');
      try { fs.unlinkSync(out); } catch { /* none */ }
      res = await runAgent(slug, 'codex', template('script', vars), { lastMessageFile: '.codex-last.md' });
      text = read(out).trim();
    } else {
      res = await runAgent(slug, 'gemini', template('script', vars));
      text = res.finalText;
    }
    if (res.code !== 0 || !text) return fail(`Script failed: see the ${writer === 'codex' ? 'Codex' : 'Gemini'} tab.`);
    backup(path.join(dir, 'script.md'));
    fs.writeFileSync(path.join(dir, 'script.md'), text + '\n');
    const q = loadProject(slug);
    q.scriptWriter = writer;
    return setStep(q, 'script', 'done');
  }
  if (step === 'build' || step === 'fix') {
    need('script.md', 'Script');
    if (step === 'fix') need('qa.md', 'Gemini QA');
    const before = mtime(path.join(dir, 'sheet.jpg'));
    setStep(p, 'build', 'running');
    const prompt = step === 'fix' ? template('fix', vars) : template('build', vars);
    const res = await runAgent(slug, 'claude', prompt, { continue: step === 'fix' && p.claudeStarted });
    const q = loadProject(slug);
    q.claudeStarted = true;
    const after = mtime(path.join(dir, 'sheet.jpg'));
    if (res.code !== 0 || !after || after === before) { saveProject(q); return fail('Build finished without a new sheet.jpg: see the Claude tab.'); }
    q.steps.qa = 'idle';
    q.sheetHistory = [...(q.sheetHistory || []), { at: new Date().toISOString(), path: path.join(dir, 'sheet.jpg'), via: step }];
    return setStep(q, 'build', 'done');
  }
  if (step === 'qa') {
    if (!exists(path.join(dir, 'sheet.jpg'))) throw Object.assign(new Error('No sheet.jpg yet: run Build first'), { status: 400 });
    setStep(p, 'qa', 'running');
    const res = await runAgent(slug, 'gemini', template('qa', vars), { qa: true });
    if (res.code !== 0 || !res.finalText) return fail('QA failed: see the Gemini tab.');
    fs.writeFileSync(path.join(dir, 'qa.md'), res.finalText + '\n');
    return setStep(loadProject(slug), 'qa', 'done');
  }
  if (step === 'render') {
    if (!exists(path.join(dir, 'scene.blend')) && !exists(path.join(dir, 'sheet.jpg'))) throw Object.assign(new Error('Nothing built yet'), { status: 400 });
    setStep(p, 'render', 'running');
    const res = await runAgent(slug, 'claude', template('render', vars), { continue: !!p.claudeStarted });
    if (res.code !== 0 || !exists(path.join(dir, 'final.mp4'))) return fail('Render finished without final.mp4: see the Claude tab.');
    return setStep(loadProject(slug), 'render', 'done');
  }
  throw Object.assign(new Error('unknown step ' + step), { status: 400 });
}

// ---------- security: only this machine, only this page ----------
const okHost = (h) => new RegExp(`^(localhost|127\\.0\\.0\\.1|\\[::1\\]):${PORT}$`).test(h || '');
const okOrigin = (o) => !o || new RegExp(`^http://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${PORT}$`).test(o);
app.use((req, res, next) => {
  if (!okHost(req.headers.host) || !okOrigin(req.headers.origin)) return res.status(403).send('forbidden');
  next();
});

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(ROOT, 'public')));
app.use('/files', express.static(PROJECTS, { dotfiles: 'deny', maxAge: 0 }));

const h = (fn) => async (req, res) => {
  try { res.json(await fn(req, res)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
};

let statusCache = null;
function getStatus(refresh) {
  if (!statusCache || refresh) statusCache = { ...agents.detectAll(config), checkedAt: Date.now() };
  return statusCache;
}
app.get('/api/status', h((req) => {
  const s = getStatus(!!req.query.refresh);
  return { ...s, scriptAgent: { setting: config.scriptAgent, using: resolveScriptAgent(s) } };
}));

app.put('/api/settings', h((req) => {
  const v = req.body && req.body.scriptAgent;
  if (!['auto', 'gemini', 'codex'].includes(v)) throw Object.assign(new Error('scriptAgent must be auto, gemini or codex'), { status: 400 });
  config.scriptAgent = v;
  const onDisk = JSON.parse(read(CONFIG_FILE, '{}'));
  onDisk.scriptAgent = v;
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(onDisk, null, 2) + '\n');
  broadcast({ type: 'settings' });
  return { setting: v, using: resolveScriptAgent(getStatus()) };
}));

app.get('/api/channels', h(() => CHANNELS));
app.get('/api/channels/:id/rules', h((req) => {
  if (!CHANNELS.find((c) => c.id === req.params.id)) throw Object.assign(new Error('no channel'), { status: 404 });
  return { text: read(path.join(CHANNELS_DIR, req.params.id, 'rules.md')) };
}));
app.put('/api/channels/:id/rules', h((req) => {
  if (!CHANNELS.find((c) => c.id === req.params.id)) throw Object.assign(new Error('no channel'), { status: 404 });
  fs.writeFileSync(path.join(CHANNELS_DIR, req.params.id, 'rules.md'), String(req.body.text || ''));
  return { ok: true };
}));

app.get('/api/projects', h((req) => {
  return fs.readdirSync(PROJECTS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && exists(path.join(PROJECTS, d.name, 'project.json')))
    .map((d) => loadProject(d.name))
    .filter((p) => !req.query.channel || p.channel === req.query.channel)
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    .map((p) => ({ slug: p.slug, name: p.name, channel: p.channel, steps: p.steps, updatedAt: p.updatedAt }));
}));

app.post('/api/projects', h((req) => {
  const { name, channel, topic = '' } = req.body || {};
  if (!CHANNELS.find((c) => c.id === channel)) throw Object.assign(new Error('pick a channel'), { status: 400 });
  let slug = slugify(name || topic || 'video');
  for (let i = 2; exists(path.join(PROJECTS, slug)); i++) slug = `${slugify(name || topic)}-${i}`;
  const dir = path.join(PROJECTS, slug);
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  // Snapshot the channel rules into the project so every agent can read them.
  fs.copyFileSync(path.join(CHANNELS_DIR, channel, 'rules.md'), path.join(dir, 'rules.md'));
  for (const f of ['research.md', 'script.md', 'qa.md']) fs.writeFileSync(path.join(dir, f), '');
  const now = new Date().toISOString();
  const p = { slug, name: name || topic || slug, channel, topic, createdAt: now, updatedAt: now, steps: Object.fromEntries(STEPS.map((s) => [s, 'idle'])), claudeStarted: false };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(p, null, 2));
  watch(slug);
  return publicProject(p);
}));

app.get('/api/projects/:slug', h((req) => {
  const p = loadProject(req.params.slug);
  watch(p.slug);
  const dir = pdir(p.slug);
  const files = {};
  for (const f of EDITABLE) files[f] = read(path.join(dir, f));
  return { project: publicProject(p), files };
}));

app.patch('/api/projects/:slug', h((req) => {
  const p = loadProject(req.params.slug);
  if (typeof req.body.topic === 'string') p.topic = req.body.topic;
  if (typeof req.body.name === 'string' && req.body.name.trim()) p.name = req.body.name.trim();
  return publicProject(saveProject(p));
}));

app.put('/api/projects/:slug/files/:file', h((req) => {
  if (!EDITABLE.has(req.params.file)) throw Object.assign(new Error('not editable'), { status: 400 });
  fs.writeFileSync(path.join(pdir(req.params.slug), req.params.file), String(req.body.text ?? ''));
  return { ok: true, savedAt: Date.now() };
}));

app.post('/api/projects/:slug/run', h((req) => {
  const { slug } = req.params;
  const step = String(req.body.step || '');
  loadProject(slug);
  // Start in the background; progress arrives over the WebSocket.
  runStep(slug, step).catch((e) => {
    log(slug, 'studio', 'stderr', e.message);
    try { const p = loadProject(slug); const k = step === 'fix' ? 'build' : step; if (p.steps[k] === 'running') setStep(p, k, 'error'); } catch { /* ignore */ }
    broadcast({ type: 'error', slug, message: e.message });
  });
  return { started: step };
}));

app.post('/api/projects/:slug/steer', h(async (req) => {
  const { slug } = req.params;
  const agent = String(req.body.agent || '');
  const text = String(req.body.text || '').trim();
  if (!['gemini', 'codex', 'claude'].includes(agent)) throw Object.assign(new Error('bad agent'), { status: 400 });
  if (!text) throw Object.assign(new Error('empty command'), { status: 400 });
  const p = loadProject(slug);
  const prompt = template('steer', { channel: channelName(p.channel), topic: p.topic, text });
  log(slug, agent, 'meta', `> ${text}`);
  const opts = agent === 'claude' ? { continue: !!p.claudeStarted } : {};
  runAgent(slug, agent, prompt, opts).then(() => {
    if (agent === 'claude') { const q = loadProject(slug); q.claudeStarted = true; saveProject(q); }
  }).catch((e) => log(slug, agent, 'stderr', e.message));
  return { ok: true };
}));

app.post('/api/projects/:slug/stop', h((req) => {
  const { slug } = req.params;
  const agent = String(req.body.agent || '');
  const list = agent ? [agent] : Object.keys(running[slug] || {});
  for (const a of list) {
    const c = (running[slug] || {})[a];
    if (c) { agents.kill(c); log(slug, a, 'meta', 'stopped by you'); }
  }
  return { stopped: list };
}));

app.get('/api/projects/:slug/logs/:agent', h((req) => {
  if (!/^(gemini|codex|claude|studio)$/.test(req.params.agent)) throw Object.assign(new Error('bad agent'), { status: 400 });
  const txt = read(path.join(pdir(req.params.slug), 'logs', req.params.agent + '.log'));
  return { text: txt.length > 200000 ? txt.slice(-200000) : txt };
}));

server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/ws' || !okHost(req.headers.host) || !okOrigin(req.headers.origin)) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Studio running on http://localhost:${PORT}`);
  const s = getStatus(true);
  for (const n of ['gemini', 'codex', 'claude']) {
    const a = s[n];
    console.log(`  ${n.padEnd(7)} ${a.state === 'ok' ? 'ready' : a.state === 'nologin' ? 'installed, not logged in' : 'not installed'}${a.path ? '  ' + a.path : ''}`);
  }
  console.log(`  script writer: ${resolveScriptAgent(s)}${config.scriptAgent === 'auto' ? ' (auto)' : ''}`);
});
