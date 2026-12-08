// Turns a command name ("gemini") into something child_process.spawn can run
// WITHOUT a shell, on Windows, macOS and Linux.
//
// Windows is the tricky part: npm installs CLIs as .cmd shims
// (gemini.cmd, codex.cmd, claude.cmd). Node cannot spawn a .cmd file
// without a shell, and going through cmd.exe re-parses every argument
// (%, ^, &, quotes...). So for an npm shim we read the .cmd file, find the
// JavaScript entry point it launches, and run that with node directly.
// Native .exe files (e.g. the Claude Code native installer, blender.exe)
// are spawned directly. Only an unknown .bat/.cmd falls back to cmd.exe,
// with every argument escaped for it.
const fs = require('fs');
const path = require('path');

function envGet(env, key) {
  const k = Object.keys(env).find((x) => x.toUpperCase() === key);
  return k ? env[k] : undefined;
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

// Find the file on PATH. Returns an absolute path or null.
// On Windows, extensionless files are skipped: npm puts a bash script named
// plain "gemini" next to gemini.cmd, and Windows cannot run it.
function findOnPath(bin, { platform = process.platform, env = process.env } = {}) {
  const win = platform === 'win32';
  const exts = (envGet(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase());
  const givenExt = win && exts.includes(path.extname(bin).toLowerCase());
  const suffixes = !win || givenExt ? [''] : exts;
  const hasDir = bin.includes('/') || (win && bin.includes('\\'));
  const dirs = hasDir ? [''] : (envGet(env, 'PATH') || '').split(win ? ';' : ':').filter(Boolean);
  for (const dir of dirs) {
    const base = dir ? path.join(dir.replace(/^"(.*)"$/, '$1'), bin) : bin;
    for (const suf of suffixes) {
      if (isFile(base + suf)) return path.resolve(base + suf);
    }
  }
  return null;
}

// Read an npm cmd shim and return the JS file it runs, if it is one.
function shimTarget(cmdFile) {
  let txt;
  try { txt = fs.readFileSync(cmdFile, 'utf8'); } catch { return null; }
  // npm / cmd-shim:  "%dp0%\node_modules\@google\gemini-cli\dist\index.js" %*
  // older shims:     "%~dp0\node_modules\...\cli.js" %*
  const m = txt.match(/"%(?:~?dp0%?)\\([^"]+?\.(?:js|mjs|cjs))"/i);
  if (!m) return null;
  const target = path.join(path.dirname(cmdFile), ...m[1].split('\\'));
  if (!isFile(target)) return null;
  const localNode = path.join(path.dirname(cmdFile), 'node.exe');
  return { script: target, node: isFile(localNode) ? localNode : null };
}

// cmd.exe escaping (same rules cross-spawn uses).
const META = /([()\][%!^"`<>&|;, *?])/g;
function escapeCmdArg(arg, doubleEscape) {
  let a = `${arg}`;
  a = a.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  a = a.replace(/(?=(\\+?)?)\1$/, '$1$1');
  a = `"${a}"`;
  a = a.replace(META, '^$1');
  if (doubleEscape) a = a.replace(META, '^$1');
  return a;
}
function escapeCmdName(cmd) { return cmd.replace(META, '^$1'); }

/**
 * Returns { file, args, options, resolved, kind } for spawn(), or null if
 * the command was not found. kind: 'native' | 'node-shim' | 'cmd' | 'posix'.
 */
function resolveCommand(bin, args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const found = findOnPath(bin, { platform, env });
  if (!found) return null;

  if (platform !== 'win32') {
    return { file: found, args, options: {}, resolved: found, kind: 'posix' };
  }
  const ext = path.extname(found).toLowerCase();
  if (ext === '.exe' || ext === '.com') {
    return { file: found, args, options: { windowsHide: true }, resolved: found, kind: 'native' };
  }
  if (ext === '.cmd' || ext === '.bat') {
    const shim = shimTarget(found);
    if (shim) {
      return {
        file: shim.node || opts.nodePath || process.execPath,
        args: [shim.script, ...args],
        options: { windowsHide: true },
        resolved: found,
        kind: 'node-shim',
      };
    }
    // A batch file that forwards %* makes cmd parse the arguments twice.
    let forwards = true;
    try { forwards = fs.readFileSync(found, 'utf8').includes('%*'); } catch { /* assume it does */ }
    const line = [escapeCmdName(found), ...args.map((a) => escapeCmdArg(a, forwards))].join(' ');
    return {
      file: envGet(env, 'COMSPEC') || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      options: { windowsHide: true, windowsVerbatimArguments: true },
      resolved: found,
      kind: 'cmd',
    };
  }
  // .ps1 or anything else: let cmd.exe find it via PATHEXT
  const line = [escapeCmdName(found), ...args.map((a) => escapeCmdArg(a, false))].join(' ');
  return {
    file: envGet(env, 'COMSPEC') || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsHide: true, windowsVerbatimArguments: true },
    resolved: found,
    kind: 'cmd',
  };
}

module.exports = { resolveCommand, findOnPath, shimTarget, escapeCmdArg };
