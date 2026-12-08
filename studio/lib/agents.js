// Detects the three CLIs and runs them as child processes.
// Prompts always go in on stdin, so quoting on Windows never mangles them.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const HOME = os.homedir();

const INSTALL = {
  gemini: {
    install: 'npm install -g @google/gemini-cli',
    login: 'gemini   (then choose "Login with Google" and quit with /quit)',
  },
  codex: {
    install: 'npm install -g @openai/codex',
    login: 'codex login   (opens the browser: sign in with ChatGPT)',
  },
  claude: {
    install: 'npm install -g @anthropic-ai/claude-code',
    login: 'claude   (then run /login and sign in with your Claude account)',
  },
};

// Where each CLI stores its login after an account (not API key) sign-in.
function loginFiles(name) {
  switch (name) {
    case 'gemini':
      return [path.join(HOME, '.gemini', 'oauth_creds.json')];
    case 'codex':
      return [path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'auth.json')];
    case 'claude':
      return [
        path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), '.credentials.json'),
        path.join(HOME, '.claude.json'), // holds "oauthAccount" (macOS keeps the token in Keychain)
      ];
  }
  return [];
}

function isLoggedIn(name) {
  for (const f of loginFiles(name)) {
    try {
      const txt = fs.readFileSync(f, 'utf8');
      if (f.endsWith('.claude.json')) {
        if (/"oauthAccount"\s*:\s*\{/.test(txt)) return true;
      } else if (txt.trim().length > 2) {
        return true;
      }
    } catch { /* not there */ }
  }
  return false;
}

function which(bin) {
  const r = spawnSync(IS_WIN ? 'where' : 'which', [bin], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.split(/\r?\n/).find(Boolean) || null;
}

function version(bin) {
  try {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', shell: IS_WIN, timeout: 15000 });
    return (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] || null;
  } catch { return null; }
}

function detectAll(config) {
  const out = {};
  for (const name of ['gemini', 'codex', 'claude']) {
    const bin = config.agents[name].bin;
    const p = which(bin);
    const loggedIn = p ? isLoggedIn(name) : false;
    out[name] = {
      installed: !!p,
      path: p,
      version: p ? version(bin) : null,
      loggedIn,
      state: !p ? 'missing' : loggedIn ? 'ok' : 'nologin',
      install: INSTALL[name].install,
      login: INSTALL[name].login,
    };
  }
  const bl = which(config.blenderPath) || (fs.existsSync(config.blenderPath) ? config.blenderPath : null);
  out.blender = { installed: !!bl, path: bl };
  return out;
}

function q(a) {
  // Only matters with shell:true on Windows (needed for npm .cmd shims).
  return IS_WIN && /[\s&|<>^"]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a;
}

// Build argv for each agent. `mode` lets Claude continue its last session.
function buildArgs(name, config, opts = {}) {
  const c = config.agents[name];
  if (name === 'gemini') {
    return [...(c.extraArgs || []), ...(opts.qa ? c.qaExtraArgs || [] : [])];
  }
  if (name === 'codex') {
    const args = ['exec', ...(c.extraArgs || [])];
    if (opts.lastMessageFile) args.push('--output-last-message', opts.lastMessageFile);
    args.push('-');
    return args;
  }
  if (name === 'claude') {
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (c.permissionMode) args.push('--permission-mode', c.permissionMode);
    if (c.allowedTools && c.allowedTools.length) args.push('--allowedTools', c.allowedTools.join(','));
    if (opts.continue) args.push('--continue');
    args.push(...(c.extraArgs || []));
    return args;
  }
  throw new Error('unknown agent ' + name);
}

// Turns Claude's stream-json lines into readable feed lines.
function claudeLine(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return line; }
  if (ev.type === 'system' && ev.subtype === 'init') return `session ${ev.session_id || ''} · model ${ev.model || '?'}`;
  if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    return ev.message.content.map((b) => {
      if (b.type === 'text') return b.text;
      if (b.type === 'tool_use') {
        const i = b.input || {};
        const detail = i.command || i.file_path || i.pattern || i.description || JSON.stringify(i).slice(0, 160);
        return `→ ${b.name}: ${detail}`;
      }
      return '';
    }).filter(Boolean).join('\n');
  }
  if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
    const r = ev.message.content.find((b) => b.type === 'tool_result');
    if (r) {
      const t = typeof r.content === 'string' ? r.content : (r.content || []).map((x) => x.text || '').join('');
      const s = t.trim().split(/\r?\n/);
      return s.length ? `  ${r.is_error ? '✗' : '←'} ${s.slice(0, 4).join('\n    ')}${s.length > 4 ? `\n    … ${s.length - 4} more lines` : ''}` : null;
    }
    return null;
  }
  if (ev.type === 'result') {
    const cost = ev.total_cost_usd != null ? ` · $${ev.total_cost_usd.toFixed(3)} equiv.` : '';
    return `done (${ev.subtype}) in ${Math.round((ev.duration_ms || 0) / 1000)}s${cost}`;
  }
  return null;
}

/**
 * Run one agent. Returns { child, done: Promise<{code, stdout, finalText}> }.
 * onLine(stream, text) is called for every displayable line.
 */
function run(name, config, { cwd, prompt, opts = {}, onLine }) {
  const bin = config.agents[name].bin;
  const args = buildArgs(name, config, opts);
  const child = spawn(bin, IS_WIN ? args.map(q) : args, {
    cwd,
    shell: IS_WIN,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', CI: '1' },
    windowsHide: true,
  });

  let stdout = '';
  let finalText = '';
  const bufs = { stdout: '', stderr: '' };
  const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

  function feed(stream, chunk) {
    bufs[stream] += strip(chunk.toString('utf8'));
    let i;
    while ((i = bufs[stream].indexOf('\n')) >= 0) {
      const line = bufs[stream].slice(0, i).replace(/\r$/, '');
      bufs[stream] = bufs[stream].slice(i + 1);
      emit(stream, line);
    }
  }
  function emit(stream, line) {
    if (stream === 'stdout') {
      stdout += line + '\n';
      if (name === 'claude') {
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'result' && typeof ev.result === 'string') finalText = ev.result;
        } catch { /* not json */ }
        const pretty = claudeLine(line);
        if (pretty) onLine(stream, pretty);
        return;
      }
    }
    onLine(stream, line);
  }

  child.stdout.on('data', (c) => feed('stdout', c));
  child.stderr.on('data', (c) => feed('stderr', c));
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);

  const done = new Promise((resolve) => {
    child.on('error', (err) => {
      onLine('stderr', `failed to start ${bin}: ${err.message}`);
      resolve({ code: -1, stdout, finalText });
    });
    child.on('close', (code) => {
      for (const s of ['stdout', 'stderr']) if (bufs[s]) emit(s, bufs[s]);
      resolve({ code, stdout, finalText: name === 'claude' ? finalText : stdout.trim() });
    });
  });
  return { child, done, argv: [bin, ...args] };
}

function kill(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else child.kill('SIGTERM');
}

module.exports = { detectAll, run, kill, INSTALL, IS_WIN };
