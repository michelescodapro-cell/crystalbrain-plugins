# CrystalBrain plugin for Claude Code

Memory across Claude Code sessions, kept in [CrystalBrain](https://crystalbrain.ai). The plugin adds hooks and, since
0.3.0, CrystalBrain's MCP server (see [MCP server](#mcp-server)). No skill, no command.

- **Session start** (also after `/clear` and after a compaction): Claude receives its CrystalBrain session
  (`claude-code:<session id>`), which CrystalBrain's MCP tools take as `session_id`, then, in one block of about 2,000 tokens,
  the user's standing rules (constraints), their profile card, the brains read in every search, ongoing work that
  names the project folder (goals, open questions, recent sessions), the latest memories saved in the last 14 days and
  the names of their skills. Only the ongoing work depends on the project; everything else is added whatever the
  project. A resumed or forked session
  gets nothing: its earlier context is already in the conversation.
- **Before each tool call** (since 0.2.0): the call is checked, on this machine and without any network request,
  against the rules set on the user's constraints in the CrystalBrain dashboard (for example: refuse `git push` to
  `main`, or ask before a deploy). A rule refuses the call, and Claude reads why, or has you confirm it first. The
  rules come with the session start; a rule changed in the dashboard applies from the next session start, `/clear` or
  compaction. Without a copy of the rules (before the first session start that reached CrystalBrain), nothing is
  blocked, unless you turn on [Block without rules](#block-without-rules). A guardrail, not a sandbox: the same action written another way, or a path that skips the hooks, is not
  stopped. See [Rules](#rules).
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

## With Paperclip

Since 0.4.0, when [Paperclip](https://github.com/paperclipai/paperclip) runs the agent (`PAPERCLIP_AGENT_ID` is in the
environment):

- **A resumed session** receives the current rules at every wake, and its context again when the last one is more than
  a day old. Without Paperclip, a resumed session gets nothing.
- **A rule that asks refuses the call**: no one is there to confirm it, and Paperclip approves permission requests by
  itself. Claude is told to ask for an approval in Paperclip.
- **A wake is saved once, at its end, as Claude's final report**, and only when it worked on a task: Paperclip named one,
  or the agent wrote to an issue through Paperclip's API. The prompt is not sent. The issue and run IDs are.

Give each agent its own CrystalBrain agent key, in `CRYSTALBRAIN_API_KEY` in the agent's environment in Paperclip.

## Settings

| Setting | Where it comes from, first found wins |
| --- | --- |
| API key (a personal session key from Connections › API keys for your own memory, or an agent key made on an agent's page in End users; starts with `mp_`. Not a workspace key: an agent on this machine could read it and act as the workspace owner) | `CRYSTALBRAIN_API_KEY`, then the plugin option `api_key` (kept in Claude Code's credential store), then `apiKey` in `~/.config/crystalbrain/config.json` |
| End user (ID or name; empty: your own memory, or with an agent key that agent, the only user such a key accepts) | `CRYSTALBRAIN_USER`, then the plugin option `user`, then `user` in the config file |
| Block without rules (off by default) | `CRYSTALBRAIN_BLOCK_WITHOUT_RULES` (`1` or `0`), then the plugin option `block_without_rules`, then `blockWithoutRules` in the config file |
| Server | `CRYSTALBRAIN_URL`, then `url` in the config file, else `https://crystalbrain.ai`. Only `https` is accepted (or `http` to `localhost` and `127.0.0.1`), so the key never travels in clear text |

The key is never written in the hooks or in the plugin's files. To change an option later, use the `/plugin` menu;
`claude plugin configure crystalbrain@crystalbrain` shows which options are set.

**Behind a corporate proxy**, Node's `fetch` ignores `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY=1` is set in Claude Code's
environment (recent Node 22 and 24 releases). Without it CrystalBrain cannot be reached: the session start writes one
`[CrystalBrain]` line, failed sends go to `~/.crystalbrain/errors.log`, and the session goes on without memory.

## MCP server

Since 0.3.0 the plugin also connects Claude to CrystalBrain's MCP server (`https://crystalbrain.ai/api/mcp`), so that it
can search memory on demand and use CrystalBrain's other tools.

- The MCP server needs a personal session key (Connections › API keys, for your own memory) or an agent key (an agent's
  page in End users, section "Keys of this agent"): enter it as the plugin's `api_key` option. A workspace key works
  for the hooks but is refused by the MCP server, which then shows as failed in `/mcp`; the hooks are not affected.
  Avoid it anyway: an agent on your machine can read it and act as the workspace owner.
- The MCP server reads only the plugin option `api_key`, not `CRYSTALBRAIN_API_KEY` nor the config file. With the
  option empty, the server shows as failed and nothing else changes.
- If you already added CrystalBrain as a connector (claude.ai or `claude mcp add`), Claude sees CrystalBrain's tools
  twice: disable one of them in `/mcp`.
- Calls to these tools are not traced by the hooks: CrystalBrain already logs them.

## Rules

A rule is set on a constraint, on its page in the dashboard: a tool (`Bash`, `Edit|Write`, `mcp__*github*__create_issue`),
an optional pattern looked for in the call (the command, the file's path, the URL, else the tool's arguments), and what
to do: refuse the call, or ask you first. The rules reach the agents that read the constraint's brain.

- **Before each tool call**, the hook reads the call's arguments on this machine to check them against your rules. It
  never writes them anywhere and never sends them.
- A refused call does not run: Claude reads the constraint's title and text and is told not to work around it. For a
  rule that asks, Claude Code shows the confirmation prompt with the constraint's title (in `-p`, the call is refused).
- If the copy of the rules cannot be read, the call goes through, a line goes to `~/.crystalbrain/errors.log` and
  Claude Code shows `CrystalBrain rules were not applied: …` once per session.
- The check starts Node for every tool call (about 30 ms), with or without rules.

### Block without rules

Since 0.5.0, an option for machines where an agent must not work without its rules. When it is on and the copy of the
rules is missing or cannot be read (CrystalBrain never reached, no key, a new key or end user, a damaged file), every
tool call is refused, reading included. Claude is told why; to unblock it, check the connection and the key, then start a
new session. An old copy is still used, and an empty list of rules blocks nothing: only a missing copy does.

It does not stop an agent that removes the hook or edits the copy or this setting, and it cannot act when the hook does
not run (Node.js missing, more than 5 seconds). These refusals are not sent to CrystalBrain: no rule decided them.

With the installer, add `--block-without-rules` after the agent's name. It writes the config file, which every agent
installed that way on this machine reads.

## What is sent

| When | Sent to CrystalBrain | Never sent |
| --- | --- | --- |
| Session start | The project folder's name (not its path), the end user, the model (the session line Claude receives is written on this machine, nothing more is sent) | Files, prompts |
| Each tool call | The tool's name and MCP server, whether it succeeded, its duration, for a failure the first line of its error (for a command, `Exit code N`), the session, turn and call IDs, the sub-agent's name, the model; when a rule refused the call or asked about it, that decision (`deny` or `ask`) and the ID of the constraint that carries the rule | The tool's arguments and results, commands, command output, file contents, what a rule matched in the call |
| Before a compaction, at the end | The new turns of the conversation (at most the last 8 messages, 8,000 characters), sent only when you typed a message of 40 characters or more | Tool calls and their results, the turns already sent, Claude Code's compaction summary |

Keys, tokens, passwords (also in variables such as `DB_PASSWORD=…` and in JSON keys such as `"api_key": "…"`),
private keys and credentials in URLs are masked before anything leaves the machine, and again by CrystalBrain for
errors; in an error, home folders become `~/`. Calls to CrystalBrain's own MCP tools are not traced: CrystalBrain
already logs them. The traces appear on the dashboard's Tool calls page, the conversations as episodes in the user's
memory.

Local files: `~/.crystalbrain` (mode 700, files 600). Its `sessions` folder holds each session's model and how far its
conversation was sent (kept 30 days, as long as Claude Code keeps a transcript by default, so a resumed session never
sends the same turns again), the tool calls not sent yet with the rules' decisions and the work handed to a background
send (deleted once sent; those of a session that crashed are deleted after 7 days). Its `rules` folder holds the copy of
your rules that the last session start received, one file per server, key and end user: the titles and texts of your
constraints that carry a rule, with each rule. It is replaced at each session start that reaches CrystalBrain and is
never deleted by age, since an old copy is better than none. A failed send is written to `~/.crystalbrain/errors.log`
and not retried.

## Uninstall

```
claude plugin uninstall crystalbrain@crystalbrain
claude plugin marketplace remove crystalbrain
```

(or the same from the `/plugin` menu in Claude Code), then delete `~/.crystalbrain/sessions` and
`~/.crystalbrain/rules` (the copy of your rules: keep it if the installer's hooks for Codex still use it).
`~/.config/crystalbrain/config.json` holds your key only if you wrote it there or used the installer.

## Free skills

These plugins need no CrystalBrain account and add no hook. Their scripts send nothing over the network. Each one has a
README with one link to one of our apps, tagged `utm_source=<skill>` so that we know the visit came from there. The
skills themselves never mention the apps.

In Claude Code, add the marketplace once, then install the skill you want. With another agent, use the `npx` command.

```
/plugin marketplace add michelescodapro-cell/crystalbrain-plugins
```

### memory-audit

Compares what each of your coding agents (Claude Code and its auto memory, Codex, Cursor, Copilot, Gemini, Windsurf,
Cline) really loads about a project. It finds contradictions, stale facts, rules an agent never sees, and files that do
not load. A script lists the files and checks paths, commands and lockfiles; your agent compares the rules. It only
reads files, and changes one only when you say which fixes to apply.

For Claude Code's own files alone, its built-in `/doctor prompt-audit` is enough.

```
/plugin install memory-audit@crystalbrain
```

```
npx skills add michelescodapro-cell/crystalbrain-plugins --skill memory-audit
```

Then ask: "Audit my agents' memory" or "Why do Cursor and Claude behave differently here?".

### prompt-stress-test

Tests a prompt on a dozen inputs written to break it: missing data, contradictions, noise, another language, an
instruction hidden in the input. Each input runs twice in a separate agent, and judges who have not seen the prompt score
the outputs. Each failure is traced to a line of the prompt. The fix is then checked on inputs kept aside. It uses your
own agent's plan: about 24 short runs and a few judges, and 40 more runs or so with the fix.

```
/plugin install prompt-stress-test@crystalbrain
```

```
npx skills add michelescodapro-cell/crystalbrain-plugins --skill prompt-stress-test
```

Then ask: "Stress test this prompt" or "Is this system prompt ready for production?".

### anonymize-local

Masks names, contact details, identifiers and secrets in text files before you give them to a cloud AI, then puts the real
values back in the answer. A script (Node 18 or later, no dependency) finds structured data by pattern, and a local AI
(Ollama, LM Studio, llama.cpp) finds names. The script connects to this machine only, refuses Ollama's cloud models, and
never prints a masked value, so that an agent running it learns nothing. The originals stay in `~/.anonymize-local`.

No tool finds everything: read the masked copy before you send it. With the originals kept, the result is pseudonymized,
not anonymous, in the sense of the GDPR.

```
/plugin install anonymize-local@crystalbrain
```

```
npx skills add michelescodapro-cell/crystalbrain-plugins --skill anonymize-local
```

Then ask: "Anonymize contract.txt before I give it to ChatGPT". Give the path of the file; do not attach it.

## Source

This folder mirrors `integrations/claude-code/` of CrystalBrain's repository. `plugins/crystalbrain/scripts/crystalbrain-hook.mjs`
is the same file as https://crystalbrain.ai/hooks/crystalbrain-hook.mjs, used by the installer for Claude Code and
Codex. `plugins/crystalbrain/.script-sha256` records the script's SHA-256 for each plugin version: a changed script
needs a new version in `plugin.json`, so that installed copies update.
