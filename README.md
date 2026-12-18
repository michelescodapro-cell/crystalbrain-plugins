# CrystalBrain plugin for Claude Code

Memory across Claude Code sessions, kept in [CrystalBrain](https://crystalbrain.ai). The plugin adds hooks, nothing
else: no MCP server, no skill, no command.

- **Session start** (also after `/clear` and after a compaction): Claude receives, in one block of about 2,000 tokens,
  the user's standing rules (constraints), their profile card, the brains read in every search, ongoing work that
  names the project folder (goals, open questions, recent sessions), the latest memories saved in the last 14 days and
  the names of their skills. Only the ongoing work depends on the project; everything else is added whatever the
  project. A resumed or forked session
  gets nothing: its earlier context is already in the conversation.
- **After each tool call**: the call is kept in a local buffer, then sent at the end of each turn. See
  [What is sent](#what-is-sent).
- **Before a compaction and at the end of the session**: the new part of the conversation is sent to CrystalBrain,
  which keeps what is worth remembering as an episode.

## Install

In Claude Code:

```
/plugin marketplace add michelescodapro-cell/crystalbrain-plugins
/plugin install crystalbrain@crystalbrain
```

Or from a shell:

```
claude plugin marketplace add michelescodapro-cell/crystalbrain-plugins
claude plugin install crystalbrain@crystalbrain
```

Claude Code asks for the plugin's options when it is enabled (see [Settings](#settings)). Restart Claude Code: a
session already open keeps its old hooks. The hooks need Node.js 18 or later on the `PATH`.

**Use the plugin or the installer, not both.** `curl -fsSL https://crystalbrain.ai/hooks/install.sh | bash -s --
claude-code` adds the same hooks to `~/.claude/settings.json`, and refuses to run while this plugin is installed, for
you, for a project or locally. With both, every conversation would be saved twice. If you used the installer before,
remove its hooks first: `curl -fsSL https://crystalbrain.ai/hooks/install.sh | bash -s -- claude-code --uninstall`.

To try the plugin from a copy of this folder without installing it:

```
claude --plugin-dir ./plugins/crystalbrain
```

## Settings

| Setting | Where it comes from, first found wins |
| --- | --- |
| API key (Connections › API keys in CrystalBrain, starts with `mp_`) | `CRYSTALBRAIN_API_KEY`, then the plugin option `api_key` (kept in Claude Code's credential store), then `apiKey` in `~/.config/crystalbrain/config.json` |
| End user (ID or name; empty: your own memory) | `CRYSTALBRAIN_USER`, then the plugin option `user`, then `user` in the config file |
| Server | `CRYSTALBRAIN_URL`, then `url` in the config file, else `https://crystalbrain.ai`. Only `https` is accepted (or `http` to `localhost` and `127.0.0.1`), so the key never travels in clear text |

The key is never written in the hooks or in the plugin's files. To change an option later, use the `/plugin` menu;
`claude plugin configure crystalbrain@crystalbrain` shows which options are set.

**Behind a corporate proxy**, Node's `fetch` ignores `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY=1` is set in Claude Code's
environment (recent Node 22 and 24 releases). Without it CrystalBrain cannot be reached: the session start writes one
`[CrystalBrain]` line, failed sends go to `~/.crystalbrain/errors.log`, and the session goes on without memory.

## What is sent

| When | Sent to CrystalBrain | Never sent |
| --- | --- | --- |
| Session start | The project folder's name (not its path), the end user, the model | Files, prompts |
| Each tool call | The tool's name and MCP server, whether it succeeded, its duration, for a failure the first line of its error (for a command, `Exit code N`), the session, turn and call IDs, the sub-agent's name, the model | The tool's arguments and results, commands, command output, file contents |
| Before a compaction, at the end | The new turns of the conversation (at most the last 8 messages, 8,000 characters), sent only when you typed a message of 40 characters or more | Tool calls and their results, the turns already sent, Claude Code's compaction summary |

Keys, tokens, passwords (also in variables such as `DB_PASSWORD=…` and in JSON keys such as `"api_key": "…"`),
private keys and credentials in URLs are masked before anything leaves the machine, and again by CrystalBrain for
errors; in an error, home folders become `~/`. Calls to CrystalBrain's own MCP tools are not traced: CrystalBrain
already logs them. The traces appear on the dashboard's Tool calls page, the conversations as episodes in the user's
memory.

Local files: `~/.crystalbrain` (mode 700, files 600). Its `sessions` folder holds each session's model and how far its
conversation was sent (kept 30 days, as long as Claude Code keeps a transcript by default, so a resumed session never
sends the same turns again), the tool calls not sent yet and the work handed to a background send (deleted once sent;
those of a session that crashed are deleted after 7 days). A failed send is written to `~/.crystalbrain/errors.log`
and not retried.

## Uninstall

```
claude plugin uninstall crystalbrain@crystalbrain
claude plugin marketplace remove crystalbrain
```

(or the same from the `/plugin` menu in Claude Code), then delete `~/.crystalbrain/sessions`.
`~/.config/crystalbrain/config.json` holds your key only if you wrote it there or used the installer.

## Source

This folder mirrors `integrations/claude-code/` of CrystalBrain's repository. `plugins/crystalbrain/scripts/crystalbrain-hook.mjs`
is the same file as https://crystalbrain.ai/hooks/crystalbrain-hook.mjs, used by the installer for Claude Code and
Codex. `plugins/crystalbrain/.script-sha256` records the script's SHA-256 for each plugin version: a changed script
needs a new version in `plugin.json`, so that installed copies update.
