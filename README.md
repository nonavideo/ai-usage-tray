<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="AI Usage Tray logo" />
</p>

<h1 align="center">AI Usage Tray</h1>

<p align="center">
  A lightweight Windows system-tray app that expands to show your remaining AI subscription usage across Claude, ChatGPT / Codex, OpenCode, Gemini, and Gemini Antigravity — plus custom meters.
</p>

<p align="center">
  <img src="assets/screenshot.png" width="320" alt="AI Usage Tray screenshot" />
</p>

## Features

- **System-tray popover** (`320×490`, matte black / dark-grey UI) — left-click tray icon to expand, right-click to refresh or quit.
- **Live usage meters & reset countdowns:**
  - **Claude** — 5-hour session, weekly all-model, Sonnet/Opus, OAuth/Apps, and extra usage spend.
  - **ChatGPT / Codex** — 5-hour rolling, weekly, and code-review quotas via your logged-in session.
  - **OpenCode** — OpenCode Go (5h / weekly / monthly), Console credit balance & monthly budget, plus local `opencode stats` (today, 7-day sessions/tokens/cost, tool reliability, streak, and top models).
  - **Gemini** — 5-hour current usage & weekly limits from `gemini.google.com/usage`.
  - **Gemini Antigravity** — auto-detects the running Antigravity daemon locally (no extra login needed) for live 5-hour & weekly Gemini and Claude/GPT buckets.
- **Add & remove usage meters:**
  - Toggle any built-in or custom meter on/off in **⚙ Settings → Usage meters** (or click `⋯ → Hide` on any card).
  - Add custom meters (login-based or manual-only) with custom accent colors.
  - Built-in **Manual** fallback on every card.

## Quick start

Requires [Node.js](https://nodejs.org/) 18+ on Windows.

```powershell
git clone https://github.com/nonavideo/ai-usage-tray.git
cd ai-usage-tray
npm install
npm start
```

1. Click the **AI Usage** icon in your Windows system tray (click `^` if hidden).
2. Click **Log in** on each provider you use (or **⚙ Settings** to toggle meters on/off, paste an OpenCode API key, or add custom providers).
3. Close the login window once signed in — the meter refreshes automatically.

## Privacy & security

- **100% local:** no telemetry, no third-party servers, no analytics.
- **Isolated sessions:** each provider logs in inside its own Electron partition (`persist:ai-usage-<id>`).
- **Encrypted keys:** API keys are encrypted at rest via Electron `safeStorage` (Windows DPAPI) in `%APPDATA%\ai-usage-tray\ai-usage-store.json`.

## Notes

- Consumer subscription endpoints for Claude, ChatGPT, and Gemini are undocumented web endpoints and may occasionally change; every meter includes a `⋯ → Debug` inspector and a `Manual` tracking mode as a fallback.

## License

[MIT](LICENSE)
