# memory-audit

Compares what each of your coding agents (Claude Code and its auto memory, Codex, Cursor, Copilot, Gemini, Windsurf,
Cline) really loads about a project. It finds contradictions, stale facts, rules an agent never sees, and files that do
not load. A script lists the files and checks paths, commands and lockfiles; your agent compares the rules. It only
reads files, and changes one only when you say which fixes to apply.

For Claude Code's own files alone, its built-in `/doctor prompt-audit` is enough.

## Use

Install the plugin, then ask: "Audit my agents' memory" or "Why do Cursor and Claude behave differently here?".

## Your data

No account, no hook, no server. The scanner is a Node script without dependencies. It reads the project's instruction
files and the agents' own memory files, and opens no network connection. Your agent reads those files too, so its model
provider sees them as in any session.

## Who makes it

The team behind
[CrystalBrain](https://crystalbrain.ai/tools/coding-agent-memory?utm_source=memory-audit&utm_medium=readme), one memory
shared by your AI apps and agents. The skill works without it, and its last message carries one link to it. MIT licence.
