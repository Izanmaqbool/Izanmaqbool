// Studio frontend: plain JS, no build step.
const $ = (id) => document.getElementById(id);
const AGENTS = ['gemini', 'codex', 'claude', 'studio'];
const AGENT_NAME = { gemini: 'Gemini', codex: 'Codex', claude: 'Claude', studio: 'Studio' };
const STAGES = [
  { key: 'research', label: 'Research', agent: 'Gemini' },
  { key: 'script', label: 'Script', agent: 'Gemini or Codex' },
  { key: 'buildqa', label: 'Build & QA', agent: 'Claude + Gemini' },
  { key: 'render', label: 'Render', agent: 'Claude' },
];

const S = {
  channels: [],
  channel: localStorage.getItem('studio.channel') || 'moodie-military',
  projects: [],
  project: null,
  files: {},
  doc: 'research.md',
  dirty: false,
  stage: null,
  feedAgent: 'gemini',
  logs: { gemini: '', codex: '', claude: '', studio: '' },
  status: null,
  scriptUsing: 'gemini',
};

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
function flash(msg) { $('runHint').textContent = msg; }

// ---------- CLI status ----------
async function loadStatus(refresh) {
  $('cliList').innerHTML = '<div class="muted small" style="padding:3px 6px">checking…</div>';
  const s = await api('GET', '/api/status' + (refresh ? '?refresh=1' : ''));
  S.status = s;
  applyScriptAgent(s.scriptAgent);
  const label = { ok: 'ready', nologin: 'not logged in', missing: 'missing' };
  $('cliList').innerHTML = '';
  for (const n of ['gemini', 'codex', 'claude']) {
    const a = s[n];
    // Codex is optional: Gemini writes the script when it is missing.
    const optional = n === 'codex' && a.state !== 'ok' && s.scriptAgent.using === 'gemini';
    const row = document.createElement('div');
    row.className = 'cli';
    row.title = a.path ? `${a.path}\n${a.version || ''}` : optional ? 'Optional. Gemini writes the script until Codex is installed.' : 'not found on PATH';
    row.innerHTML = `<i class="dot ${optional ? 'optional' : a.state}"></i><span class="label">${n}</span><span class="state">${optional ? 'optional' : label[a.state]}</span>`;
    $('cliList').appendChild(row);
    if (a.state !== 'ok') {
      const help = document.createElement('div');
      help.className = 'cli-help';
      help.innerHTML = (a.installed ? '' : `<code>${esc(a.install)}</code><br>`) + `<code>${esc(a.login.split('   ')[0])}</code>`;
      help.title = a.login;
      $('cliList').appendChild(help);
    }
  }
  const b = document.createElement('div');
  b.className = 'cli';
  b.title = s.blender.path || 'Set blenderPath in studio.config.json';
  b.innerHTML = `<i class="dot ${s.blender.installed ? 'ok' : 'missing'}"></i><span class="label">blender</span><span class="state">${s.blender.installed ? 'found' : 'not found'}</span>`;
  $('cliList').appendChild(b);
}
function applyScriptAgent(sa) {
  if (!sa) return;
  S.scriptUsing = sa.using;
  const codex = S.status && S.status.codex;
  const sel = $('scriptAgent');
  sel.value = sa.setting;
  sel.querySelector('[value=auto]').textContent = `Auto (${sa.using === 'codex' ? 'Codex' : 'Gemini'})`;
  const missing = codex && codex.state === 'missing';
  sel.querySelector('[value=codex]').textContent = missing ? 'Codex (not installed)' : codex && codex.state === 'nologin' ? 'Codex (not logged in)' : 'Codex';
  sel.querySelector('[value=codex]').disabled = !!missing && sa.setting !== 'codex';
  if (S.project) renderProject();
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- channels + projects ----------
async function loadChannels() {
  S.channels = await api('GET', '/api/channels');
  if (!S.channels.find((c) => c.id === S.channel)) S.channel = S.channels[0].id;
  renderChannels();
}
function renderChannels() {
  $('channels').innerHTML = '';
  for (const c of S.channels) {
    const b = document.createElement('button');
    b.className = 'channel' + (c.id === S.channel ? ' active' : '');
    b.textContent = c.name;
    b.onclick = () => { S.channel = c.id; localStorage.setItem('studio.channel', c.id); renderChannels(); loadProjects(); };
    $('channels').appendChild(b);
  }
  $('newChannel').innerHTML = S.channels.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
}

async function loadProjects() {
  S.projects = await api('GET', '/api/projects?channel=' + encodeURIComponent(S.channel));
  renderProjects();
}
function renderProjects() {
  $('projects').innerHTML = '';
  if (!S.projects.length) $('projects').innerHTML = '<div class="muted small" style="padding:4px 8px">No videos yet.</div>';
  for (const p of S.projects) {
    const b = document.createElement('button');
    b.className = 'project' + (S.project && S.project.slug === p.slug ? ' active' : '');
    const pips = ['research', 'script', 'build', 'qa', 'render'].map((k) => `<i class="pip ${p.steps[k]}"></i>`).join('');
    b.innerHTML = `<span class="name">${esc(p.name)}</span><span class="pips">${pips}</span>`;
    b.onclick = () => openProject(p.slug);
    $('projects').appendChild(b);
  }
}

async function openProject(slug) {
  if (S.dirty && !confirm('Discard unsaved edits?')) return;
  const { project, files } = await api('GET', '/api/projects/' + slug);
  S.project = project;
  S.files = files;
  S.dirty = false;
  S.stage = null;
  localStorage.setItem('studio.project', slug);
  if (project.channel !== S.channel) { S.channel = project.channel; renderChannels(); await loadProjects(); }
  $('empty').classList.add('hidden');
  $('work').classList.remove('hidden');
  $('topic').value = project.topic || '';
  showDoc(S.doc);
  renderProject();
  renderProjects();
  await Promise.all(AGENTS.map(async (a) => {
    const { text } = await api('GET', `/api/projects/${slug}/logs/${a}`);
    S.logs[a] = text;
  }));
  renderLog();
}

// ---------- stage logic ----------
function stageState(p, key) {
  const s = p.steps;
  if (key !== 'buildqa') return s[key];
  if (s.build === 'running' || s.qa === 'running') return 'running';
  if (s.build === 'error' || s.qa === 'error') return 'error';
  if (s.build === 'done' && s.qa === 'done') return 'done';
  if (s.build === 'done') return 'built';
  return 'idle';
}
function defaultStage(p) {
  for (const st of STAGES) if (stageState(p, st.key) !== 'done') return st.key;
  return 'render';
}
// What "Run Step" does for each stage.
function stepFor(stage, p) {
  if (stage === 'buildqa') return p.steps.build === 'done' ? 'qa' : 'build';
  return stage;
}
const STEP_TEXT = {
  research: 'Gemini researches the topic with your channel rules and writes research.md.',
  script: '{writer} reads research.md and rules, and writes a 35–40 s script.md.',
  build: 'Claude reads script.md, builds the Blender scene and renders sheet.jpg.',
  qa: 'Gemini looks at sheet.jpg and lists visual bugs in qa.md.',
  render: 'Claude renders the full animation to final.mp4.',
};
const STEP_LABEL = { research: 'Run Research', script: 'Write Script', build: 'Build Scene', qa: 'Run QA', render: 'Render' };

function renderProject() {
  const p = S.project;
  if (!p) return;
  $('projName').textContent = p.name;
  $('projPath').textContent = `projects/${p.slug}/`;
  const stage = S.stage || defaultStage(p);
  $('progress').innerHTML = '';
  STAGES.forEach((st, i) => {
    const state = stageState(p, st.key);
    const li = document.createElement('li');
    li.className = `${state} ${stage === st.key ? 'selected' : ''}`;
    const mark = { done: 'done', running: 'running…', error: 'failed', built: 'built', idle: '' }[state];
    li.innerHTML = `<span class="num">${i + 1}.</span><span>${st.label}</span><span class="st">${mark}</span>`;
    li.title = st.key === 'script' ? AGENT_NAME[S.scriptUsing] : st.agent;
    li.onclick = () => { S.stage = st.key; renderProject(); };
    $('progress').appendChild(li);
  });

  const step = stepFor(stage, p);
  const busy = p.running.length > 0;
  $('runStep').textContent = STEP_LABEL[step];
  $('runStep').disabled = p.running.includes(agentFor(step));
  $('stopAll').classList.toggle('hidden', !busy);
  flash(busy ? `Running: ${p.running.map((a) => AGENT_NAME[a]).join(', ')}. Live output is in the feed.` : STEP_TEXT[step].replace('{writer}', AGENT_NAME[S.scriptUsing]));

  // sheet
  if (p.sheet) {
    const url = `/files/${p.slug}/sheet.jpg?t=${p.sheet.mtime}`;
    const img = $('sheetBox').querySelector('img');
    if (!img || img.dataset.src !== url) {
      $('sheetBox').innerHTML = `<img alt="sheet.jpg" data-src="${url}" src="${url}">`;
      $('sheetBox').querySelector('img').onclick = (e) => e.target.classList.toggle('zoom');
    }
    $('sheetMeta').textContent = `${p.sheet.path} · ${new Date(p.sheet.mtime).toLocaleTimeString()}`;
  } else {
    $('sheetBox').innerHTML = '<div class="muted small">The contact sheet appears here as soon as Claude writes sheet.jpg.</div>';
    $('sheetMeta').textContent = '';
  }
  const claudeBusy = p.running.includes('claude');
  const geminiBusy = p.running.includes('gemini');
  $('btnQa').disabled = !p.sheet || geminiBusy;
  $('btnFix').disabled = !p.sheet || claudeBusy || !(S.files['qa.md'] || '').trim();
  $('btnRender').disabled = !p.sheet || claudeBusy;
  $('finalMeta').textContent = p.final ? `final.mp4 → ${p.final}` : '';

  for (const b of $('feedTabs').querySelectorAll('.tab')) b.classList.toggle('running', p.running.includes(b.dataset.agent));
}
function agentFor(step) { return { research: 'gemini', script: S.scriptUsing, build: 'claude', qa: 'gemini', render: 'claude', fix: 'claude' }[step]; }

async function run(step) {
  const p = S.project;
  if (!p) return;
  try {
    if (S.dirty) await saveDoc();
    if ($('topic').value !== p.topic) await api('PATCH', `/api/projects/${p.slug}`, { topic: $('topic').value });
    selectFeed(agentFor(step));
    await api('POST', `/api/projects/${p.slug}/run`, { step });
  } catch (e) { flash(e.message); }
}

// ---------- editor ----------
function showDoc(file) {
  S.doc = file;
  for (const b of $('docTabs').querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.file === file);
  $('doc').value = S.files[file] || '';
  S.dirty = false;
  $('saveState').textContent = '';
}
async function saveDoc() {
  if (!S.project) return;
  const text = $('doc').value;
  await api('PUT', `/api/projects/${S.project.slug}/files/${S.doc}`, { text });
  S.files[S.doc] = text;
  S.dirty = false;
  $('saveState').textContent = 'saved ' + new Date().toLocaleTimeString();
  renderProject();
}
async function refreshFiles() {
  const { files } = await api('GET', '/api/projects/' + S.project.slug);
  for (const f of Object.keys(files)) {
    if (f === S.doc && S.dirty) continue; // never overwrite what you are typing
    S.files[f] = files[f];
    if (f === S.doc) $('doc').value = files[f];
  }
}

// ---------- feed ----------
function selectFeed(agent) {
  S.feedAgent = agent;
  for (const b of $('feedTabs').querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.agent === agent);
  $('steerText').placeholder = agent === 'studio' ? 'Pick an agent tab to send a message' : `Message ${AGENT_NAME[agent]}…`;
  $('steerText').disabled = agent === 'studio';
  renderLog();
}
function lineHtml(line) {
  const cls = /^(\$ |exit -?\d+|> |stopped by you)/.test(line) ? 'meta' : '';
  return cls ? `<span class="${cls}">${esc(line)}</span>` : esc(line);
}
function renderLog() {
  const el = $('log');
  const text = S.logs[S.feedAgent] || '';
  el.innerHTML = text ? text.split('\n').map(lineHtml).join('\n') : `<span class="meta">No output from ${AGENT_NAME[S.feedAgent]} yet.</span>`;
  el.scrollTop = el.scrollHeight;
}
function appendLog(agent, stream, text) {
  S.logs[agent] = (S.logs[agent] || '') + text + '\n';
  if (S.logs[agent].length > 300000) S.logs[agent] = S.logs[agent].slice(-200000);
  if (agent !== S.feedAgent) return;
  const el = $('log');
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  if (el.firstChild && el.firstChild.textContent.startsWith('No output')) el.innerHTML = '';
  const span = document.createElement('span');
  if (stream === 'stderr') span.className = 'err';
  span.innerHTML = lineHtml(text) + '\n';
  el.appendChild(span);
  if (atBottom) el.scrollTop = el.scrollHeight;
}

// ---------- websocket ----------
function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'log' && S.project && m.slug === S.project.slug) appendLog(m.agent, m.stream, m.text);
    if (m.type === 'project') {
      const i = S.projects.findIndex((p) => p.slug === m.project.slug);
      if (i >= 0) { S.projects[i] = { ...S.projects[i], steps: m.project.steps, name: m.project.name }; renderProjects(); }
      if (S.project && m.project.slug === S.project.slug) {
        S.project = m.project;
        refreshFiles().then(renderProject);
      }
    }
    if (m.type === 'settings') loadStatus(false);
    if (m.type === 'error' && S.project && m.slug === S.project.slug) flash(m.message);
  };
  ws.onclose = () => setTimeout(connect, 1500);
}

// ---------- wiring ----------
$('runStep').onclick = () => run(stepFor(S.stage || defaultStage(S.project), S.project));
$('btnQa').onclick = () => run('qa');
$('btnFix').onclick = () => run('fix');
$('btnRender').onclick = () => {
  if (confirm('Approve this sheet and start the full render with Claude?')) run('render');
};
$('stopAll').onclick = () => api('POST', `/api/projects/${S.project.slug}/stop`, {});
$('stopAgent').onclick = () => S.project && api('POST', `/api/projects/${S.project.slug}/stop`, { agent: S.feedAgent });
$('topic').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('runStep').click(); });
$('topic').addEventListener('change', () => S.project && api('PATCH', `/api/projects/${S.project.slug}`, { topic: $('topic').value }));

for (const b of $('docTabs').querySelectorAll('.tab')) {
  b.onclick = () => {
    if (S.dirty && !confirm('Discard unsaved edits?')) return;
    showDoc(b.dataset.file);
  };
}
$('doc').addEventListener('input', () => { S.dirty = true; $('saveState').textContent = 'unsaved'; });
$('saveDoc').onclick = () => saveDoc().catch((e) => flash(e.message));
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); if (S.project) saveDoc(); }
});

for (const b of $('feedTabs').querySelectorAll('.tab')) b.onclick = () => selectFeed(b.dataset.agent);
$('clearFeed').onclick = () => { S.logs[S.feedAgent] = ''; renderLog(); };
$('toggleFeed').onclick = () => {
  const c = $('app').classList.toggle('feed-collapsed');
  $('toggleFeed').textContent = c ? '⟨' : '⟩';
  localStorage.setItem('studio.feedCollapsed', c ? '1' : '');
};
if (localStorage.getItem('studio.feedCollapsed')) $('toggleFeed').click();

$('steer').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('steerText').value.trim();
  if (!text || !S.project || S.feedAgent === 'studio') return;
  try {
    await api('POST', `/api/projects/${S.project.slug}/steer`, { agent: S.feedAgent, text });
    $('steerText').value = '';
  } catch (err) { appendLog(S.feedAgent, 'stderr', err.message); }
};

$('newVideo').onclick = () => {
  $('newChannel').value = S.channel;
  $('newName').value = '';
  $('newTopic').value = '';
  $('newDialog').showModal();
  $('newName').focus();
};
$('newDialog').addEventListener('close', async () => {
  if ($('newDialog').returnValue !== 'create') return;
  try {
    const p = await api('POST', '/api/projects', { name: $('newName').value, topic: $('newTopic').value, channel: $('newChannel').value });
    S.channel = p.channel;
    localStorage.setItem('studio.channel', p.channel);
    renderChannels();
    await loadProjects();
    await openProject(p.slug);
  } catch (e) { alert(e.message); }
});

$('editRules').onclick = async () => {
  const { text } = await api('GET', `/api/channels/${S.channel}/rules`);
  $('rulesChannel').textContent = S.channel;
  $('rulesText').value = text;
  $('rulesDialog').showModal();
};
$('rulesDialog').addEventListener('close', async () => {
  if ($('rulesDialog').returnValue === 'save') await api('PUT', `/api/channels/${S.channel}/rules`, { text: $('rulesText').value });
});

$('refreshStatus').onclick = () => loadStatus(true);
$('scriptAgent').onchange = async () => {
  try {
    const sa = await api('PUT', '/api/settings', { scriptAgent: $('scriptAgent').value });
    applyScriptAgent(sa);
    loadStatus(false);
  } catch (e) { flash(e.message); }
};

(async function init() {
  connect();
  loadStatus(false);
  await loadChannels();
  await loadProjects();
  const last = localStorage.getItem('studio.project');
  if (last && S.projects.find((p) => p.slug === last)) openProject(last);
  selectFeed('gemini');
})();
