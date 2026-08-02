# LowCode | FOSS Coding Agent

An agentic coding assistant for VS Code. LowCode figures out (or asks) which
language you want to work in, looks up that language's official documentation,
and writes code grounded in what it finds — asking you questions inline via
its own panel instead of blocking on native dialogs, and asking permission
before it edits files or runs commands (unless you turn on auto-approve).

## Features

- **Language detection** — infers the language from your request or your
  open workspace, and asks if it's genuinely ambiguous.
- **Documentation-grounded coding** — looks up the official docs for the
  detected language before writing code, instead of guessing at APIs.
- **Inline, non-blocking Q&A** — the agent can ask you questions or ask for
  approval right in the chat panel without stopping the rest of the editor.
- **Agentic file + terminal actions** — creates/edits files in your workspace
  and runs shell commands, with two permission modes:
  - **Ask** (default) — approve each file edit / command individually.
  - **Auto-approve** — no prompts; use with care.
- **Account required** — sign in with a LowFrame account to use the agent.

## Getting started

1. Install the extension (`.vsix`) via **Extensions → … → Install from
   VSIX…**.
2. Open the LowCode icon in the Activity Bar.
3. Log in (or create an account) with your LowFrame account.
4. Ask it to build something.

## Settings

| Setting | Description | Default |
| --- | --- | --- |
| `lowcode.apiBaseUrl` | Base URL of the LowFrame account/agent backend. | `https://lowframe-auth.897mmo0216.workers.dev/` |
| `lowcode.permissionMode` | `ask` or `auto` — whether LowCode must ask before editing files or running commands. | `ask` |

## License

MIT
