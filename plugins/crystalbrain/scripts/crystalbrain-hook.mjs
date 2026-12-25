#!/usr/bin/env node
// CrystalBrain hooks for coding agents (Claude Code, Codex). One file, no dependency, Node 18 or later.
//   start    SessionStart: adds the user's session context (standing rules, profile card, ongoing work on the project)
//            and keeps a copy of the rules set on their constraints (~/.crystalbrain/rules)
//   pre      PreToolUse: checks the call against that copy, on this machine, before it runs: a rule refuses it (deny) or
//            has the person confirm it (ask; in Codex, which cannot ask, a deny). Appends the decision to the buffer.
//            No network.
//   trace    PostToolUse, PostToolUseFailure: appends the call (name, outcome, duration, first line of an error; never
//            arguments, results or command output) to a local buffer. No network.
//   flush    Stop: a detached process sends the buffer
//   compact  PreCompact: reads the conversation before it is compacted; a detached process sends it with the buffer
//   end      SessionEnd: reads the new end of the conversation; a detached process sends it with the buffer
//   send <file>, finish <file>: the detached processes (finish runs the work of flush and end)
// The agent passes the event as JSON on stdin. Installed by https://crystalbrain.ai/hooks/install.sh, or shipped by the
// CrystalBrain plugin for Claude Code (same file). Only a rule blocks a call: on any problem of its own the hook writes
// one line to stderr (pre: one line to ~/.crystalbrain/errors.log and a message to the person, once per session) and
// exits 0, and the call goes through. Settings: CRYSTALBRAIN_API_KEY, CRYSTALBRAIN_URL, CRYSTALBRAIN_USER (the
// plugin's options CLAUDE_PLUGIN_OPTION_API_KEY and CLAUDE_PLUGIN_OPTION_USER come next), else
// ~/.config/crystalbrain/config.json ({ "apiKey": "mp_…", "url": "https://crystalbrain.ai", "user": "…" }).
// Local files, in ~/.crystalbrain/sessions (0700, files 0600): <agent>-<session>.json (model, sent mark; kept 30 days),
// <agent>-<session>-<settings>.jsonl (the trace buffer), .sending files (a buffer being sent) and .job files (what a
// detached process sends); those are deleted after 7 days. In ~/.crystalbrain/rules (0700, files 0600):
// <settings>.json, the rules received by the last session start with these settings, never deleted by the hook.
// What the rules mean for privacy:
// - Before each tool call, pre checks the user's rules on this machine. It reads the tool's arguments to do so, and
//   never writes or sends them.
// - A trace holds the same fields with or without rules (never arguments, results or command output), plus a rule's
//   decision (deny or ask) and the ID of the constraint that carries the rule.
// - ~/.crystalbrain/rules keeps the titles and texts of the user's constraints that carry a rule.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENTS = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor" };
const TAIL_TURNS = 8; // the last messages sent at the end of a session
const TURN_CHARS = 1500;
const TAIL_CHARS = 8000;
const MIN_USER_CHARS = 40; // a session with nothing longer typed by the person is not sent
const ERROR_MAX = 300; // characters of a failed call's error kept (lib/traceRules.ts)
const READ_MAX = 2 * 1024 * 1024; // bytes of the transcript read at most per capture
const STALE_MS = 7 * 24 * 3600 * 1000; // buffers, .sending and job files left by a crashed session: deleted after 7 days
const STATE_MS = 30 * 24 * 3600 * 1000; // a session's sent mark: kept as long as Claude Code keeps transcripts by default
const BATCH = 100; // calls per POST /api/v1/tool-calls
const PROJECT_CHARS = 60; // of the folder name in a save title (titles hold 120 characters)

export function settings(env = process.env) {
  let file = {};
  try {
    file = JSON.parse(readFileSync(join(homedir(), ".config", "crystalbrain", "config.json"), "utf8"));
  } catch {
    /* no file: environment only */
  }
  const url = (env.CRYSTALBRAIN_URL || file.url || "https://crystalbrain.ai").replace(/\/$/, "");
  // The key goes in a header: never in clear text, except to this machine (local tests).
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" && !(protocol === "http:" && (hostname === "localhost" || hostname === "127.0.0.1"))) {
    throw new Error(`${url} is not https: the API key is only sent over https`);
  }
  return {
    apiKey: env.CRYSTALBRAIN_API_KEY || env.CLAUDE_PLUGIN_OPTION_API_KEY || file.apiKey || "",
    url,
    user: env.CRYSTALBRAIN_USER || env.CLAUDE_PLUGIN_OPTION_USER || file.user || undefined,
  };
}

// Keys, tokens, passwords and private keys are replaced before anything leaves the machine. Same rules, in the same
// order, as redact() in lib/traceRules.ts (tests/hookParity.test.ts): prefixed keys, key=value secrets (also env names
// such as DB_PASSWORD= and quoted JSON keys), private-key blocks, JWTs, Bearer/Basic credentials (16 characters or more,
// so prose such as "Bearer authentication" stays) and user:password in a URL.
export function redact(text) {
  return text
    .replace(/\b(?:sk|pk|rk|mp|ghp|gho|ghs|ghu|github_pat|xox[abprs]|AKIA|AIza)[-_A-Za-z0-9]{12,}/g, "[redacted]")
    .replace(/(?<![A-Za-z0-9])(api[_-]?key|access[_-]?token|token|secret|password|passwd|pwd)([A-Za-z0-9_-]{0,64}["']?\s*[:=]\s*)["']?[^\s"']{6,}/gi, "$1$2[redacted]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, "$1 [redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@");
}

// The first n UTF-16 units of s, without half of a character outside the BMP (an emoji) at the end: the server's
// database refuses a text holding a lone surrogate, and with it every call of the batch.
const clip = (s, n) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");

// The text kept for a failed call: only its first non-empty line (any line separator), taken before anything else (for
// Bash and PowerShell "Exit code N"; the lines after it are the command's output, never sent). Then redacted, home
// folders written ~/ (also a home folder at the end of a path), whitespace runs one space, cut to ERROR_MAX with "…".
// Empty: null. Same as cleanError() in lib/traceRules.ts.
export function cleanError(text) {
  const first = (text ?? "").split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).find((line) => line.trim()) ?? "";
  const clean = redact(first)
    .replace(/\/(?:home|Users)\/[^/\s'"`:,)]+\/?/g, "~/")
    .replace(/\b[A-Za-z]:\\Users\\[^\\\s'"`:,)]+\\?/gi, "~/")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  return clean.length > ERROR_MAX ? `${clip(clean, ERROR_MAX - 1)}…` : clean;
}

// The session as CrystalBrain stores it (tool_call.session_id, and source_ref of the session's episodes).
export function sessionRef(agent, id) {
  return `${agent}:${id}`;
}

// Which settings a buffer was written with: a buffer is sent only by a process of the same session with the same
// settings, so a trace never goes to another end user or workspace (the plugin and the installer may both be active).
export function fingerprint(cfg) {
  return createHash("sha256").update(`${cfg.url}\n${cfg.user ?? ""}\n${cfg.apiKey}`).digest("hex").slice(0, 12);
}

// A text field within the server's limit (lib/apiSchemas.ts toolCall): one odd value must not get a batch refused.
const field = (v, n) => (typeof v === "string" && v ? clip(v, n) : undefined);

// One traced call, from an allow-list of fields: tool_input and tool_response are never read.
export function traceOf(event, agent, now) {
  const name = String(event.tool_name || "");
  if (!name) return null;
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  const server = event.mcp_server?.name || m?.[1];
  if (server && /crystalbrain/i.test(server)) return null; // CrystalBrain's own tools are already in its read log
  const failed = event.hook_event_name === "PostToolUseFailure";
  return {
    tool: clip(m?.[2] ?? name, 120),
    mcp_server: (server && clip(server, 120)) || undefined,
    status: failed ? "error" : agent === "codex" ? undefined : "ok", // Codex: unknown (no failure event, no status)
    error: failed ? (cleanError(typeof event.error === "string" ? event.error : "") ?? (event.is_interrupt ? "Interrupted" : undefined)) : undefined,
    duration_ms: Number.isInteger(event.duration_ms) && event.duration_ms >= 0 && event.duration_ms <= 86_400_000 ? event.duration_ms : undefined,
    session_id: event.session_id ? clip(sessionRef(agent, event.session_id), 200) : undefined,
    turn_id: field(event.prompt_id, 200) || field(event.turn_id, 200),
    tool_use_id: field(event.tool_use_id, 200),
    agent: field(event.agent_type, 120),
    model: field(event.model, 120), // Codex: on every event; Claude Code: added from SessionStart's model when sent
    called_at: now.toISOString(), // when the call ended
  };
}

// The reports of one call merged into one, as mergeReports() in lib/traceRules.ts: a rule's decision (pre: a policy, no
// status) gives policy and policy_rule_id; the call's outcome (trace; a Codex outcome has no status but no policy either)
// gives everything else, status, error, duration_ms, called_at (the end of the call), tool, turn_id and agent included.
// Between outcomes the first one is kept, an error report always winning over another one. Without an outcome, the
// first report.
function mergeReports(reports) {
  if (reports.length === 1) return reports[0];
  let outcome;
  for (const r of reports) {
    if (r.policy && !r.status) continue; // a bare decision
    if (!outcome || (r.status === "error" && outcome.status !== "error")) outcome = r;
  }
  const decision = reports.find((r) => r.policy);
  const base = outcome ?? reports[0];
  if (!decision || decision === base) return base;
  const merged = { ...base, policy: decision.policy };
  if (decision.policy_rule_id) merged.policy_rule_id = decision.policy_rule_id;
  else delete merged.policy_rule_id;
  return merged;
}

// Calls without the ones reported twice: the reports with the same session_id and tool_use_id become one, in the place
// of the first (mergeReports). Calls without both IDs are kept. Same as dedupeCalls() in lib/traceRules.ts
// (tests/hookParity.test.ts).
export function dedupeCalls(calls) {
  const groups = [];
  const at = new Map();
  for (const c of calls) {
    const key = c.session_id && c.tool_use_id ? `${c.session_id}\n${c.tool_use_id}` : null;
    const i = key === null ? undefined : at.get(key);
    if (i === undefined) {
      if (key !== null) at.set(key, groups.length);
      groups.push([c]);
    } else groups[i].push(c);
  }
  return groups.map(mergeReports);
}

// The POST /api/v1/tool-calls jobs for buffered calls: a call reported twice is sent once (dedupeCalls: a rule's decision
// and the outcome merged, an error winning over ok), the session's model fills calls without one, 100 calls per request.
export function batches(rows, { user, agent, model }) {
  const calls = dedupeCalls(rows.map((r) => (r.model || !model ? r : { ...r, model })));
  const jobs = [];
  for (let i = 0; i < calls.length; i += BATCH) {
    jobs.push({ path: "/api/v1/tool-calls", body: { app: agent, user, calls: calls.slice(i, i + BATCH) } });
  }
  return jobs;
}

/* ---------- rules (docs/harness-lot2-spec.md § 4 and § 8) ---------- */

// Rules on constraints, enforced before each tool call: their matching, decision and reasons. The block between the two
// "hook copy" marks is lib/policyRules.ts's, word for word, without its TypeScript types (tests/hookParity.test.ts
// compares the two texts and runs both on the same cases). A rule is { id, title, text, tool, match, effect,
// valid_until, brain }, as the context pack's rules[] gives it.

// ---- hook copy: begin (lib/policyRules.ts) ----

export const RULE_TEXT_MAX = 300; // characters of a constraint's text in the pack and in a deny reason

// An alternative written as a name on the left also covers the tools on the right: Monitor runs a command as Bash does,
// PowerShell replaces Bash on Windows without Git Bash, Codex edits files with apply_patch and starts agents with
// spawn_agent (its own hook matchers treat Edit, Write and Agent the same way). Codex reports its shell commands as Bash.
export const TOOL_ALIASES = {
  Bash: ["Monitor", "PowerShell"],
  Edit: ["apply_patch"],
  Write: ["apply_patch"],
  Agent: ["spawn_agent"],
};

const SHELL_TOOLS = ["Bash", "PowerShell", "Monitor"]; // subject: tool_input.command
const PATH_TOOLS = ["Read", "Write", "Edit", "NotebookEdit"]; // subject: tool_input.file_path, else notebook_path
const PATCH_HEADERS = ["*** Add File:", "*** Update File:", "*** Delete File:", "*** Move to:"]; // apply_patch paths

// One alternative of a rule's tool against the whole name: the name starts with the first piece and ends with the last
// one, is at least as long as both, and the pieces in between are found from left to right, between those two.
// Case-sensitive. Without *, the name itself.
function globMatches(glob, name) {
  const pieces = glob.split("*");
  if (pieces.length === 1) return glob === name;
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  const end = name.length - last.length;
  let at = first.length;
  for (const piece of pieces.slice(1, -1)) {
    if (!piece) continue;
    const i = name.indexOf(piece, at);
    if (i < 0 || i + piece.length > end) return false;
    at = i + piece.length;
  }
  return true;
}

// How a rule's tool covers a tool name: "direct" when an alternative matches the name itself, "alias" when it only
// covers it through TOOL_ALIASES (for apply_patch named as Edit or Write, the subject is then the patch's paths), null
// when it does not. Spaces around an alternative do not count.
function coverage(tool, toolName) {
  let alias = false;
  for (const part of tool.split("|")) {
    const alt = part.trim();
    if (globMatches(alt, toolName)) return "direct";
    if (Object.hasOwn(TOOL_ALIASES, alt) && TOOL_ALIASES[alt].includes(toolName)) alias = true;
  }
  return alias ? "alias" : null;
}

// Whether a rule's tool covers a tool name, directly or through an alias. * alone covers every tool, MCP tools of
// plugins (mcp__plugin_<plugin>_<server>__<tool>) included.
export function toolMatches(tool, toolName) {
  return coverage(tool, toolName) !== null;
}

// A rule's match against a subject already lower-cased: each piece between the * is found from left to right, anywhere.
function matchLower(match, text) {
  let at = 0;
  for (const piece of match.split("*")) {
    if (!piece) continue;
    const i = text.indexOf(piece, at);
    if (i < 0) return false;
    at = i + piece.length;
  }
  return true;
}

// Whether a rule's match is found in a subject: anywhere in it, case ignored, * standing for any characters, every other
// character literal. A match of only * (or empty) is found in any subject.
export function matchSubject(match, subject) {
  return matchLower(match.toLowerCase(), subject.toLowerCase());
}

// A path with Windows separators written with /, so that */.ssh/* matches C:\Users\x\.ssh\id_rsa.
function slashes(path) {
  return path.replaceAll("\\", "/");
}

// The files an apply_patch (Codex) touches: the paths of its *** Add File:, *** Update File:, *** Delete File: and
// *** Move to: lines, written with /, one per line.
export function patchPaths(patch) {
  const paths = [];
  for (const line of patch.split(/\r?\n/)) {
    const l = line.trim();
    const header = PATCH_HEADERS.find((h) => l.startsWith(h));
    if (header) paths.push(slashes(l.slice(header.length).trim()));
  }
  return paths.join("\n");
}

// The subject of a call and whether it is the JSON of its input (the match is then also tried on a copy where each \\
// is /, for Windows paths inside it).
function subject(toolName, toolInput, asAlias) {
  if (toolInput === null || toolInput === undefined) return { text: "", json: false };
  const field = (...names) => {
    if (typeof toolInput !== "object") return null;
    for (const name of names) {
      const value = toolInput[name];
      if (typeof value === "string") return value;
    }
    return null;
  };
  if (toolName === "apply_patch") {
    const patch = typeof toolInput === "string" ? toolInput : (field("command") ?? "");
    return { text: asAlias ? patchPaths(patch) : patch, json: false };
  }
  if (typeof toolInput === "string") return { text: toolInput, json: false };
  if (SHELL_TOOLS.includes(toolName)) {
    const command = field("command");
    if (command !== null) return { text: command, json: false };
    // A Monitor WebSocket watch has ws instead of command: its JSON below.
  } else if (PATH_TOOLS.includes(toolName)) {
    return { text: slashes(field("file_path") ?? field("notebook_path") ?? ""), json: false };
  } else if (toolName === "WebFetch") {
    return { text: field("url") ?? "", json: false };
  } else if (toolName === "WebSearch") {
    return { text: field("query") ?? "", json: false };
  }
  return { text: JSON.stringify(toolInput) ?? "", json: true };
}

// What a rule's match is looked for in, chosen by the tool's name, never by the fields present (an MCP tool with a
// query argument is not WebSearch):
//   Bash, PowerShell, Monitor (Codex shell commands arrive as Bash)   tool_input.command
//   Read, Write, Edit, NotebookEdit                                    file_path, else notebook_path, \ written /
//   WebFetch: url. WebSearch: query.
//   apply_patch (Codex)   the whole patch (tool_input.command); when the rule names it as Edit or Write (asAlias), only
//                         its paths (patchPaths)
//   any other tool, every mcp__… included                             JSON.stringify(tool_input)
// A text tool_input is taken as it is; a null or absent one gives "".
export function subjectOf(toolName, toolInput, asAlias = false) {
  return subject(toolName, toolInput, asAlias).text;
}

// A rule past its "Stop using after" instant no longer applies, as its constraint is no longer returned (valid while
// valid_until > now, lib/contextPack.ts). A date the hook cannot read keeps the rule.
function expired(rule, now) {
  return Boolean(rule.valid_until) && Date.parse(String(rule.valid_until)) <= now;
}

// The rule that applies to a tool call, or null (the runtime's usual permissions then apply). Rules past their
// valid_until are skipped; a deny wins over an ask; between rules of the same effect the oldest constraint wins (the
// array's order). Entries that are not rules are skipped. The subject is computed once, and only when a rule covering
// the tool has a match. A match with a \ is also tried with each \ written /, as the subject writes Windows paths
// with / (C:\Users\x\.ssh\* then matches the Read of C:\Users\x\.ssh\id_rsa); the match as written is tried too,
// for a PowerShell command, which keeps its \.
export function decide(rules, toolName, toolInput, now = Date.now()) {
  if (!Array.isArray(rules) || typeof toolName !== "string") return null;
  const t = typeof now === "number" ? now : now.getTime();
  const cache = {};
  const texts = (asAlias) => {
    const key = asAlias ? "alias" : "direct";
    if (!cache[key]) {
      const s = subject(toolName, toolInput, asAlias);
      const text = s.text.toLowerCase();
      const copy = s.json ? text.replaceAll("\\\\", "/") : text;
      cache[key] = copy === text ? [text] : [text, copy];
    }
    return cache[key];
  };
  let ask = null;
  for (const rule of rules) {
    if (!rule || typeof rule.tool !== "string" || (rule.effect !== "deny" && rule.effect !== "ask")) continue;
    if (ask && rule.effect === "ask") continue; // an older ask already applies: only a deny can still win
    if (expired(rule, t)) continue;
    const how = coverage(rule.tool, toolName);
    if (how === null) continue;
    const match = typeof rule.match === "string" ? rule.match.toLowerCase() : "";
    const slashed = match.includes("\\") ? slashes(match) : null;
    if (match && !texts(how === "alias").some((text) => matchLower(match, text) || (slashed !== null && matchLower(slashed, text)))) continue;
    if (rule.effect === "deny") return { effect: "deny", rule };
    ask = rule;
  }
  return ask ? { effect: "ask", rule: ask } : null;
}

// A constraint's text as the pack sends it and a deny reason quotes it: trimmed, cut to RULE_TEXT_MAX characters with
// "…", never inside a character outside the BMP.
export function cutRuleText(text) {
  const t = typeof text === "string" ? text.trim() : "";
  return t.length > RULE_TEXT_MAX ? `${t.slice(0, RULE_TEXT_MAX - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : t;
}

// The reason of a deny, which Claude reads: the constraint's title and text, and not to work around it. A full stop
// ends the text when it has none.
export function denyReason(rule) {
  const text = cutRuleText(rule.text);
  const sentence = text && !/[.!?…]$/.test(text) ? `${text}.` : text;
  return [`Blocked by a CrystalBrain rule: "${rule.title}".`, sentence, "Do not retry it another way; tell the user."].filter(Boolean).join(" ");
}

// The reason of an ask, which the person sees in the permission prompt.
export function askReason(rule) {
  return `CrystalBrain rule: "${rule.title}"`;
}

// ---- hook copy: end ----

// The copy of the rules, one file per settings (fingerprint): a copy never applies to another workspace or end user, and
// Claude Code and Codex share it on one machine. Not in sessions/ and never swept by age: an old copy is better than
// none (with none, nothing is blocked); rules past their valid_until are skipped by decide().
function rulesFile(cfg) {
  return join(homedir(), ".crystalbrain", "rules", `${fingerprint(cfg)}.json`);
}

// { fetched_at, rules }, written to a temp file then renamed: a pre running meanwhile reads the old copy or the new one,
// never half of one.
export function writeRules(cfg, rules, now = new Date()) {
  const file = rulesFile(cfg);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify({ fetched_at: now.toISOString(), rules }), { mode: 0o600 });
  renameSync(`${file}.${process.pid}.tmp`, file);
}

// The copy's rules, or null when there is none (no session started with these settings yet). A file that is not a copy
// throws: pre reports it.
export function readRules(cfg) {
  const file = rulesFile(cfg);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new Error(`the rules copy ${file} cannot be read (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!Array.isArray(data?.rules)) throw new Error(`the rules copy ${file} holds no rules list`);
  return data.rules;
}

// Codex reads an ask but cannot ask anyone: it would let the call through. There an ask refuses the call, and the trace
// carries deny, the decision applied (docs/harness-lot2-spec.md Q2).
export function codexAskReason(rule) {
  return `Blocked: the CrystalBrain rule "${rule.title}" needs a person's confirmation, which Codex cannot ask for. Do not retry it another way; tell the user.`;
}

// What pre prints for a decision (Claude Code and Codex read the same PreToolUse output), and the decision applied.
export function preOutput(decision, agent) {
  const codexAsk = agent === "codex" && decision.effect === "ask";
  const effect = codexAsk ? "deny" : decision.effect;
  const reason = codexAsk ? codexAskReason(decision.rule) : effect === "deny" ? denyReason(decision.rule) : askReason(decision.rule);
  return { effect, output: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: effect, permissionDecisionReason: reason } } };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The trace of a rule's decision, from an allow-list of fields as traceOf: never tool_input, nor the subject the rule
// matched. When the call runs, its outcome is merged with it before sending (dedupeCalls). A CrystalBrain tool's
// decision is kept too: the call it refused never reached CrystalBrain's read log.
export function decisionOf(event, agent, effect, rule, now) {
  const name = String(event.tool_name || "");
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  const server = event.mcp_server?.name || m?.[1];
  return {
    tool: clip(m?.[2] ?? name, 120),
    mcp_server: (server && clip(server, 120)) || undefined,
    session_id: event.session_id ? clip(sessionRef(agent, event.session_id), 200) : undefined,
    turn_id: field(event.prompt_id, 200) || field(event.turn_id, 200),
    tool_use_id: field(event.tool_use_id, 200),
    agent: field(event.agent_type, 120),
    called_at: now.toISOString(), // when the rule decided; the outcome's (the end of the call) replaces it
    policy: effect,
    policy_rule_id: typeof rule?.id === "string" && UUID.test(rule.id) ? rule.id : undefined, // a bad ID would get the batch refused
  };
}

// The whole lines of a transcript, read as bytes so the sent mark stays a byte position. buf holds the file's bytes
// from readStart to the end; readStart is 0, or the byte just before the first one wanted. When that byte is "\n" the
// first line starts a line and is kept; otherwise it is partial (the 2 MB cap moved the start) and is skipped. Cuts
// happen only at 0x0A bytes, never inside a UTF-8 character. end: the byte position after the last "\n", or null when
// there is no complete new line (the mark does not move).
export function wholeLines(buf, readStart) {
  const nl = buf.indexOf(0x0a);
  const begin = readStart === 0 ? 0 : nl < 0 ? buf.length : nl + 1;
  const last = buf.lastIndexOf(0x0a);
  if (last < begin) return { text: "", end: null };
  return { text: buf.subarray(begin, last + 1).toString("utf8"), end: readStart + last + 1 };
}

// What SessionStart adds to the conversation, or null when there is nothing to add. The session line comes first and
// is written even when the pack is empty or could not be read: it gives the agent the session_id to pass to
// skill_mention and task_update over CrystalBrain's MCP server (docs/harness-lot4-spec.md § 3.1). Nothing new leaves
// the machine: the session is already in the traces and in the session's episodes.
export function sessionLine(session) {
  return session ? `Your CrystalBrain session: ${session}. Pass it as session_id to skill_mention and task_update.` : null;
}

export function contextText(r, session) {
  const block = r?.context_block ? `CrystalBrain memory for this project:\n${r.context_block}` : null;
  return [sessionLine(session), block].filter(Boolean).join("\n\n") || null;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && (p.type === "text" || p.type === "input_text" || p.type === "output_text") && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

// Blocks the agents add to a message themselves (reminders, command echoes, project instructions).
const INJECTED = /<(system-reminder|command-[a-z-]+|local-command-[a-z-]+|user_instructions|environment_context)>[\s\S]*?<\/\1>/g;

// The person's and the agent's messages, in order, from a transcript file (JSON lines). Reads Claude Code's format
// ({ type, message: { role, content } }) and Codex's ({ type: "response_item", payload: { type: "message", role, content } }).
// Tool calls, tool results and text the agent injected itself (starting with "<") are left out.
export function turns(jsonl) {
  const out = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    // Claude Code's compaction summary (isCompactSummary, kept in the transcript only): written by the model, about
    // turns already sent.
    if (o?.isMeta || o?.isSidechain || o?.isCompactSummary || o?.isVisibleInTranscriptOnly) continue;
    const m = o?.message && typeof o.message === "object" ? o.message : o?.type === "response_item" && o.payload?.type === "message" ? o.payload : null;
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const text = textOf(m.content).replace(INJECTED, "").trim();
    if (!text || text.startsWith("<")) continue;
    out.push({ role: m.role, text });
  }
  return out;
}

// The end of the conversation as plain text, or null when the person typed nothing substantial.
export function tail(list) {
  if (!list.some((t) => t.role === "user" && t.text.length >= MIN_USER_CHARS)) return null;
  const lines = [];
  let size = 0;
  for (const t of list.slice(-TAIL_TURNS).reverse()) {
    const text = t.text.length > TURN_CHARS ? `${clip(t.text, TURN_CHARS)} […]` : t.text;
    const line = `${t.role === "user" ? "User" : "Assistant"}: ${text}`;
    if (size + line.length > TAIL_CHARS) break;
    lines.unshift(line);
    size += line.length;
  }
  return redact(lines.join("\n\n"));
}

function sessionsDir() {
  const dir = join(homedir(), ".crystalbrain", "sessions");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function sessionName(agent, event) {
  return `${agent}-${String(event.session_id || "none").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100)}`;
}

function readState(agent, event) {
  try {
    return JSON.parse(readFileSync(join(sessionsDir(), `${sessionName(agent, event)}.json`), "utf8"));
  } catch {
    return {};
  }
}

function writeState(agent, event, state) {
  const file = join(sessionsDir(), `${sessionName(agent, event)}.json`);
  writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${file}.${process.pid}.tmp`, file);
}

function remove(file) {
  try {
    unlinkSync(file);
  } catch {
    /* already gone */
  }
}

function logError(message) {
  const dir = join(homedir(), ".crystalbrain");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, "errors.log"), `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

// windowsHide: no console window opens on Windows. The children outlive the hook: the agent stops waiting for it
// within seconds (Claude Code's SessionEnd hooks share 1.5 s, Codex's get 1 s by default and 3 s at most), and Claude
// Code kills the hooks still running at the end of a -p run.
export const CHILD_OPTIONS = { detached: true, stdio: "ignore", windowsHide: true };

function detach(args) {
  spawn(process.execPath, [fileURLToPath(import.meta.url), ...args], CHILD_OPTIONS).unref();
}

// The work of a detached process, in the 0700 sessions folder under a name no one can guess, created by this process
// only ("wx"): another local user can neither read it nor replace it.
export function tempFile(data) {
  const file = join(sessionsDir(), `${randomUUID()}.job`);
  writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: "wx" });
  return file;
}

// Cursor (docs/harness-lot4-spec.md § 5; docs.grok.com/build/agents-window/hooks, read on 2026-12-20): its events, in
// the shape the rest of this script reads (Claude Code's), so that traces, rules and the session work the same way.
// cursor_event keeps Cursor's own name: pre answers in Cursor's format and decides Shell and MCP calls in their own hooks.
const CURSOR_EVENTS = {
  sessionStart: "SessionStart",
  preToolUse: "PreToolUse",
  beforeShellExecution: "PreToolUse",
  beforeMCPExecution: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  stop: "Stop",
  sessionEnd: "SessionEnd",
  preCompact: "PreCompact",
};

// A Cursor tool by the name CrystalBrain's rules use (they are written with Claude Code's names): Shell is Bash, an MCP
// tool is mcp__<server>__<tool> (server "mcp" when Cursor does not name it).
export function cursorTool(name, server) {
  const n = String(name || "");
  if (n === "Shell") return "Bash";
  const m = /^MCP:(.+)$/.exec(n);
  if (m) return `mcp__${server || "mcp"}__${m[1]}`;
  return n;
}

export function cursorEvent(raw) {
  const e = raw && typeof raw === "object" ? raw : {};
  const ev = String(e.hook_event_name || "");
  const server = typeof e.mcp_server_name === "string" ? e.mcp_server_name : typeof e.server === "string" ? e.server : undefined;
  let tool_name = cursorTool(e.tool_name, server);
  let tool_input = e.tool_input;
  if (ev === "beforeShellExecution") {
    tool_name = "Bash";
    tool_input = { command: typeof e.command === "string" ? e.command : "" };
  } else if (ev === "beforeMCPExecution") {
    tool_name = `mcp__${server || "mcp"}__${String(e.tool_name || "").replace(/^MCP:/, "")}`;
  }
  // A file tool's path under the field the rules read (file_path), when Cursor names it path [not verified].
  if (tool_input && typeof tool_input === "object" && !Array.isArray(tool_input) && typeof tool_input.file_path !== "string" && typeof tool_input.path === "string") {
    tool_input = { ...tool_input, file_path: tool_input.path };
  }
  return {
    cursor_event: ev,
    hook_event_name: CURSOR_EVENTS[ev] ?? ev,
    session_id: e.session_id || e.conversation_id || undefined,
    prompt_id: e.generation_id || undefined,
    tool_name: tool_name || undefined,
    tool_input,
    tool_use_id: e.tool_use_id || undefined,
    duration_ms: Number.isInteger(e.duration) ? e.duration : e.duration_ms,
    error: typeof e.error_message === "string" && e.error_message ? e.error_message : typeof e.failure_type === "string" ? e.failure_type : undefined,
    is_interrupt: e.is_interrupt === true,
    model: typeof e.model === "string" ? e.model : undefined,
    cwd: typeof e.cwd === "string" ? e.cwd : Array.isArray(e.workspace_roots) && typeof e.workspace_roots[0] === "string" ? e.workspace_roots[0] : undefined,
    source: "startup", // Cursor's sessionStart has no resume or compact source
  };
}

// Cursor's preToolUse does not apply ask; its beforeShellExecution and beforeMCPExecution do. So Shell and MCP calls are
// decided there (deny or ask), every other tool in preToolUse, where an ask refuses the call, as in Codex (Q3 = A).
export function cursorAskReason(rule) {
  return `Blocked: the CrystalBrain rule "${rule.title}" needs a person's confirmation, which Cursor can only ask for shell commands and MCP tools. Do not retry it another way; tell the user.`;
}

export function cursorDecides(event) {
  const shellOrMcp = event.tool_name === "Bash" || String(event.tool_name || "").startsWith("mcp__");
  return event.cursor_event === "preToolUse" ? !shellOrMcp : event.cursor_event === "beforeShellExecution" || event.cursor_event === "beforeMCPExecution";
}

export function cursorPreOutput(decision, event) {
  const ask = decision.effect === "ask" && event.cursor_event === "preToolUse";
  const effect = ask ? "deny" : decision.effect;
  const reason = ask ? cursorAskReason(decision.rule) : effect === "deny" ? denyReason(decision.rule) : askReason(decision.rule);
  return { effect, output: { permission: effect, user_message: reason, agent_message: reason } };
}

// The event, decoded as a whole: a character split between two reads of the pipe (64 KiB each) stays whole, so a rule's
// match with a non-ASCII character still finds it.
async function readStdin() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const data = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(data || "{}");
  } catch {
    return {};
  }
}

async function post(cfg, path, body, ms) {
  const res = await fetch(`${cfg.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${path} answered ${res.status}${data?.error ? `: ${data.error}` : ""}`);
  return data;
}

// The only requests a job may hold: the key goes with every request.
const JOB_PATHS = ["/api/v1/save", "/api/v1/tool-calls"];

// No retry: a call sent twice is stored once, so a later retry would be safe, but traces are not worth the complexity.
async function postAll(cfg, jobs) {
  for (const job of jobs) {
    if (!JOB_PATHS.includes(job?.path)) {
      logError(`job skipped: ${JSON.stringify(job?.path ?? null).slice(0, 200)} is not ${JOB_PATHS.join(" or ")}`);
      continue;
    }
    try {
      await post(cfg, job.path, job.body, 60000);
    } catch (err) {
      logError(`${job.path} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// This session's buffered calls, claimed by an atomic rename (only one process gets a buffer), as jobs. With
// leftovers, also the .sending files of processes that died before deleting them. The caller deletes `claimed` once
// the jobs are sent or kept elsewhere.
function collect(cfg, event, agent, leftovers) {
  const dir = sessionsDir();
  const base = `${sessionName(agent, event)}-${fingerprint(cfg)}`;
  const claimed = [];
  const mine = join(dir, `${base}.${process.pid}.sending`);
  try {
    renameSync(join(dir, `${base}.jsonl`), mine);
    claimed.push(mine);
  } catch {
    /* nothing buffered */
  }
  if (leftovers) {
    for (const f of readdirSync(dir)) {
      const pid = f.startsWith(`${base}.`) ? /\.(\d+)\.sending$/.exec(f)?.[1] : undefined;
      if (pid && Number(pid) !== process.pid && !alive(Number(pid))) claimed.push(join(dir, f));
    }
  }
  const rows = [];
  for (const f of claimed) {
    for (const line of readFileSync(f, "utf8").split("\n")) {
      try {
        if (line.trim()) rows.push(JSON.parse(line));
      } catch {
        /* a line cut by a crash */
      }
    }
  }
  return { jobs: batches(rows, { user: cfg.user, agent, model: readState(agent, event).model }), claimed };
}

// The conversation since the sent mark, as one save job. The mark (a byte position in the transcript) is stored before
// sending, so compaction and the end of the session never send the same turns twice. When nothing new is worth
// sending the mark does not move: those turns are read again next time.
export function capture(cfg, event, agent, kind) {
  if (!event.transcript_path || !existsSync(event.transcript_path)) return [];
  const state = readState(agent, event);
  const size = statSync(event.transcript_path).size;
  const offset = state.offset > 0 && state.offset <= size ? state.offset : 0;
  const from = Math.max(offset, size - READ_MAX);
  const readStart = from > 0 ? from - 1 : 0;
  const buf = Buffer.alloc(size - readStart);
  const fd = openSync(event.transcript_path, "r");
  try {
    readSync(fd, buf, 0, buf.length, readStart);
  } finally {
    closeSync(fd);
  }
  const { text, end } = wholeLines(buf, readStart);
  const source = end === null ? null : tail(turns(text));
  if (!source) return [];
  writeState(agent, event, { ...state, offset: end });
  const folder = basename(event.cwd || process.cwd());
  const project = folder.length > PROJECT_CHARS ? `${clip(folder, PROJECT_CHARS - 1)}…` : folder;
  const name = AGENTS[agent] ?? agent;
  const before = kind === "before compaction";
  return [
    {
      path: "/api/v1/save",
      body: {
        type: "episode",
        title: `${name} session on ${project}${before ? " (before compaction)" : ""}`,
        content: `${name} coding session on the ${folder} project (${new Date().toISOString().slice(0, 10)}). ${before ? "The conversation before a compaction" : "The end of the conversation"} is in the source text: keep only what is worth remembering.`,
        source_text: source,
        source_ref: event.session_id ? sessionRef(agent, event.session_id) : undefined,
        user: cfg.user,
        app: agent,
      },
    },
  ];
}

// What SessionStart prints: Claude Code's and Codex's hookSpecificOutput, Cursor's additional_context.
export function startOutput(agent, text) {
  return agent === "cursor" ? { additional_context: text } : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } };
}

async function start(cfg, event, agent) {
  const dir = sessionsDir();
  const own = `${sessionName(agent, event)}.json`; // a resumed session continues from its mark
  for (const f of readdirSync(dir)) {
    if (f === own) continue;
    try {
      if (statSync(join(dir, f)).mtimeMs < Date.now() - (f.endsWith(".json") ? STATE_MS : STALE_MS)) unlinkSync(join(dir, f));
    } catch {
      /* removed meanwhile */
    }
  }
  if (event.model) writeState(agent, event, { ...readState(agent, event), model: event.model }); // tool events carry none
  // The earlier context is already in the conversation, and the rules copy stays the last session's.
  if (event.source === "resume" || event.source === "fork") return;
  const session = event.session_id ? clip(sessionRef(agent, event.session_id), 200) : null;
  let r;
  try {
    r = await post(
      cfg,
      "/api/v1/context-pack",
      // An empty value would get the request refused (a session in /, a runtime without a model): omitted instead.
      { user: cfg.user, app: agent, model: event.model || undefined, project: basename(event.cwd || process.cwd()) || undefined, budget_tokens: 2000 },
      event.source === "compact" ? 4000 : 8000, // after a compaction the agent is mid-task: wait less
    );
  } catch (err) {
    // The pack failed (network, quota, a refused key): the agent still gets its session line, and main() reports the error.
    const line = contextText(null, session);
    if (line) process.stdout.write(JSON.stringify(startOutput(agent, line)));
    throw err;
  }
  // A computed pack always holds rules (empty when none): the copy is replaced. Without it (a degraded pack over the
  // quota; an error, a timeout or a 403 threw above), the last copy stays.
  if (Array.isArray(r?.rules)) {
    try {
      writeRules(cfg, r.rules);
    } catch (err) {
      logError(`rules copy not written: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const text = contextText(r, session);
  if (text) process.stdout.write(JSON.stringify(startOutput(agent, text)));
}

// PreToolUse: the rules copy decides, on this machine, without network. Nothing is printed when no rule applies (the
// runtime's usual permissions then apply) or when there is no copy, or an empty one (with none, nothing is blocked).
// Settings come here, not in main: without a key there is simply no copy, and wrong settings are reported as below.
async function pre(event, agent) {
  let cfg, d;
  const now = new Date();
  try {
    cfg = settings();
    const rules = readRules(cfg);
    if (!rules?.length || typeof event.tool_name !== "string" || !event.tool_name) return;
    d = decide(rules, event.tool_name, event.tool_input, now);
  } catch (err) {
    rulesFailed(agent, event, err);
    return;
  }
  if (agent === "cursor" && !cursorDecides(event)) d = null; // decided in Cursor's other hook for this call
  if (!d) return;
  const { effect, output } = agent === "cursor" ? cursorPreOutput(d, event) : preOutput(d, agent);
  process.stdout.write(JSON.stringify(output));
  try {
    appendFileSync(join(sessionsDir(), `${sessionName(agent, event)}-${fingerprint(cfg)}.jsonl`), `${JSON.stringify(decisionOf(event, agent, effect, d.rule, now))}\n`, { mode: 0o600 });
  } catch (err) {
    logError(`pre: the decision was applied but not kept for the trace: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// A rules check that failed (a copy that cannot be read, wrong settings, a bug): the call goes through, and the person is
// told once per session, with one line in errors.log. The mark is in the session's state, read only on this path.
function rulesFailed(agent, event, err) {
  const state = readState(agent, event);
  if (state.rulesFailed) return;
  writeState(agent, event, { ...state, rulesFailed: true });
  const message = err instanceof Error ? err.message : String(err);
  logError(`pre failed: ${message}`);
  const text = `CrystalBrain rules were not applied: ${message}`;
  process.stdout.write(JSON.stringify(agent === "cursor" ? { user_message: text } : { systemMessage: text }));
}

function trace(cfg, event, agent) {
  const row = traceOf(event, agent, new Date());
  if (!row) return;
  appendFileSync(join(sessionsDir(), `${sessionName(agent, event)}-${fingerprint(cfg)}.jsonl`), `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

// Read here, before the compaction, then sent by a detached process. Prints nothing: Claude Code would use stdout as
// instructions for the compaction summary.
function compact(cfg, event, agent) {
  const { jobs, claimed } = collect(cfg, event, agent, false);
  jobs.push(...capture(cfg, event, agent, "before compaction"));
  if (jobs.length) detach(["send", tempFile(jobs)]);
  for (const f of claimed) remove(f); // now in the job file
}

// The detached part of flush (Stop) and end (SessionEnd, with the conversation the hook read). The buffer is deleted
// only after its POST, so a process killed before has its .sending file sent by the session's end.
async function finish(cfg, file, agent) {
  const event = JSON.parse(readFileSync(file, "utf8"));
  unlinkSync(file);
  const { jobs, claimed } = collect(cfg, event, agent, event.hook_event_name === "SessionEnd");
  jobs.push(...(event.save ?? []));
  await postAll(cfg, jobs);
  for (const f of claimed) remove(f);
}

// Codex's http_headers_helper for CrystalBrain's MCP server (install.sh codex, docs/harness-lot4-spec.md § 3.3): the
// Authorization header from the same settings as the hooks, so the key stays in ~/.config/crystalbrain/config.json
// (0600) and never goes into config.toml. Reads no stdin.
export function mcpHeaders(cfg) {
  return { Authorization: `Bearer ${cfg.apiKey}` };
}

// A job file: [{ path, body }], or the single save body that versions before 2026-12-18 wrote.
async function send(cfg, file) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  unlinkSync(file);
  await postAll(cfg, Array.isArray(data) ? data : [{ path: "/api/v1/save", body: data }]);
}

const MODES = ["start", "pre", "trace", "flush", "compact", "end", "send", "finish", "mcp-headers"];

export async function main(argv = process.argv.slice(2)) {
  const mode = argv[0];
  const agentAt = argv.indexOf("--agent");
  const agent = agentAt >= 0 && argv[agentAt + 1] ? argv[agentAt + 1] : "claude-code";
  try {
    if (!MODES.includes(mode)) throw new Error(`unknown mode "${mode}": use start, pre, trace, flush, compact, end or mcp-headers`);
    const read = async () => (agent === "cursor" ? cursorEvent(await readStdin()) : await readStdin());
    if (mode === "pre") {
      // Cursor blocks a call when a permission hook prints no valid JSON [not verified for an empty output]: {} says
      // nothing, so the usual permissions apply.
      const out = process.stdout.write.bind(process.stdout);
      let printed = false;
      if (agent === "cursor") process.stdout.write = (...a) => ((printed = true), out(...a));
      try {
        return await pre(await read(), agent); // reports its own problems
      } finally {
        if (agent === "cursor") {
          process.stdout.write = out;
          if (!printed) out("{}");
        }
      }
    }
    const cfg = settings();
    if (!cfg.apiKey) throw new Error("no API key: run the installer again or set CRYSTALBRAIN_API_KEY");
    if (mode === "mcp-headers") return void process.stdout.write(JSON.stringify(mcpHeaders(cfg)));
    if (mode === "send") return await send(cfg, argv[1]);
    if (mode === "finish") return await finish(cfg, argv[1], agent);
    const event = await read();
    if (mode === "start") await start(cfg, event, agent);
    else if (mode === "trace") trace(cfg, event, agent);
    else if (mode === "compact") {
      if (agent !== "cursor") compact(cfg, event, agent); // Cursor's transcript format is not documented: not read
    }
    else {
      // flush, end: a few ms here, the network in the child. Only what the child reads is written (a Stop event also
      // holds the agent's last message). end reads the conversation here (2 MB at most): Codex may archive or delete
      // the transcript as soon as its SessionEnd hooks return.
      const { session_id, hook_event_name } = event;
      const save = mode === "end" && agent !== "cursor" ? capture(cfg, event, agent, "session") : undefined;
      detach(["finish", tempFile({ session_id, hook_event_name, save }), "--agent", agent]);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (mode === "send" || mode === "finish") logError(`${mode} failed: ${message}`); // a detached child has no stderr
    else process.stderr.write(`[CrystalBrain] ${message}\n`);
  }
}

// Run as a script, also through a symlinked path: Node resolves links for the module's own URL, not in argv.
let invoked = "";
try {
  invoked = process.argv[1] ? realpathSync(process.argv[1]) : "";
} catch {
  /* not a file */
}
if (invoked === fileURLToPath(import.meta.url)) await main();
