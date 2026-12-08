# Studio

A local web app that runs **Gemini CLI**, **Codex CLI** and **Claude Code CLI** as one 4-step pipeline for vertical 3D Shorts. It uses the accounts you are already logged into in each CLI. It needs no API keys.

```
1. Research (Gemini)  →  2. Script (Codex, or Gemini)  →  3. Build & QA (Claude ⇄ Gemini)  →  4. Render (Claude)
```

## Setup (Windows, macOS or Linux)

You need Node.js 18 or newer.

```bash
# 1. Check which CLIs you have
gemini --version
codex --version
claude --version

# 2. Install whatever is missing (one line each). Codex is optional.
npm install -g @google/gemini-cli
npm install -g @anthropic-ai/claude-code
npm install -g @openai/codex          # optional, later

# 3. Log in once with your account (not an API key)
gemini          # choose "Login with Google", then /quit
claude          # run /login, then /exit
codex login     # optional: signs in with ChatGPT in the browser

# 4. Start Studio
cd studio
npm install
npm run doctor  # prints what is installed and logged in
npm start       # http://localhost:3456
```

On Windows you can double-click `start-studio.bat` instead of step 4.

Set `blenderPath` in `studio.config.json` to your Blender executable. In JSON, write backslashes twice or use forward slashes: `"C:/Program Files/Blender Foundation/Blender 4.2/blender.exe"`.

On Windows, Claude Code needs [Git for Windows](https://git-scm.com/download/win) installed, because its Bash tool runs in Git Bash.

## Script writer (Codex is optional)

The **Script writer** menu at the top right of a project picks who writes `script.md` in Step 2:

- **Auto** (default): Codex if it is installed and logged in, otherwise Gemini. Install Codex later, click **recheck** under CLIs, and Auto switches to Codex.
- **Gemini** or **Codex**: always use that one.

The choice is saved as `scriptAgent` in `studio.config.json`. Both use the same prompt, `prompts/script.md`.

## Windows notes

Studio never runs the CLIs through a shell. `lib/resolve.js` finds each command on `PATH` and:

- for npm-installed CLIs (`gemini.cmd`, `codex.cmd`, `claude.cmd`), reads the `.cmd` shim and runs its JavaScript entry point with `node` directly;
- for `.exe` files (the native Claude Code installer, `blender.exe`), runs them directly;
- for any other `.bat`/`.cmd`, falls back to `cmd.exe /d /s /c` with every argument escaped.

Prompts are sent on stdin, so quotes, `&`, `%` and non-English text in a topic can't break the command line. **Stop** ends the whole process tree with `taskkill /T /F`. To use a CLI that isn't on `PATH`, put its full path in the agent's `bin` in `studio.config.json`. The first line of every run in the feed (`via node-shim: …` or `via native: …`) shows exactly what was started.

## How it works

| Step | Agent | Reads | Writes |
|------|-------|-------|--------|
| Research | `gemini` | topic + rules.md | research.md |
| Script | `codex exec`, or `gemini` | research.md + rules.md | script.md |
| Build | `claude -p` | script.md + rules.md | build_scene.py, scene.blend, sheet.jpg |
| QA | `gemini` (`@sheet.jpg`) | sheet.jpg + script.md | qa.md |
| Send Fixes | `claude -p --continue` | qa.md | new sheet.jpg |
| Render | `claude -p --continue` | scene.blend | final.mp4 |

- Each video lives in `projects/<name>/` as plain `.md` and `.json` files, with the full agent logs in `logs/`.
- When a project is created, the channel's `channels/<channel>/rules.md` is copied into it. Edit the copy in the `rules.md` tab to change one video only, or edit the channel's rules with **Edit channel rules.md** in the sidebar.
- The prompts sent to each agent are in `prompts/*.md`. Edit them freely. `{{topic}}`, `{{rules}}`, `{{research}}`, `{{script}}`, `{{qa}}`, `{{projectDir}}` and `{{blender}}` are filled in for you.
- The message box under the feed sends one instruction to the selected agent in the project folder. For Claude it continues the same session.
- When an agent rewrites research.md or script.md, the previous version is kept as `research.prev.md` or `script.prev.md`.

## Permissions

Claude runs with `--permission-mode acceptEdits` and the tools listed in `studio.config.json` (`Bash` included, because it has to run Blender). This lets it run any shell command in the project folder without asking. Remove `Bash` from `allowedTools` if you'd rather not allow that, but the Build step then can't run Blender.

The server only listens on 127.0.0.1. It refuses requests whose `Host` or `Origin` is not `localhost:3456`, so other websites can't start agents.

## Troubleshooting

- **Dot is amber ("not logged in")**: Studio looks for the login files `~/.gemini/oauth_creds.json`, `~/.codex/auth.json` and `~/.claude/.credentials.json` (or `oauthAccount` in `~/.claude.json`). Run the login command, then click **recheck**.
- **Gemini asks to trust the folder or exits at once**: run `gemini` once inside `studio/projects` and trust the folder.
- **A step failed**: the agent's tab in the feed shows the exact command and its output. You can add flags per agent with `extraArgs` in `studio.config.json`, for example `["-m", "gemini-2.5-pro"]` for Gemini.
