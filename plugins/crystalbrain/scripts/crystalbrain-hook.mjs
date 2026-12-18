#!/usr/bin/env node
// CrystalBrain hooks for coding agents (Claude Code, Codex). One file, no dependency, Node 18 or later.
//   start    SessionStart: adds the user's session context (standing rules, profile card, ongoing work on the project)
//   trace    PostToolUse, PostToolUseFailure: appends the call (name, outcome, duration, first line of an error; never
//            arguments, results or command output) to a local buffer. No network.
//   flush    Stop: a detached process sends the buffer
//   compact  PreCompact: reads the conversation before it is compacted; a detached process sends it with the buffer
//   end      SessionEnd: reads the new end of the conversation; a detached process sends it with the buffer
//   send <file>, finish <file>: the detached processes (finish runs the work of flush and end)
// The agent passes the event as JSON on stdin. Installed by https://crystalbrain.ai/hooks/install.sh, or shipped by the
// CrystalBrain plugin for Claude Code (same file). Never blocks the agent: on any problem it writes one line to stderr
// and exits 0. Settings: CRYSTALBRAIN_API_KEY, CRYSTALBRAIN_URL, CRYSTALBRAIN_USER (the plugin's options
// CLAUDE_PLUGIN_OPTION_API_KEY and CLAUDE_PLUGIN_OPTION_USER come next), else ~/.config/crystalbrain/config.json
// ({ "apiKey": "mp_…", "url": "https://crystalbrain.ai", "user": "…" }).
// Local files, in ~/.crystalbrain/sessions (0700, files 0600): <agent>-<session>.json (model, sent mark; kept 30 days),
// <agent>-<session>-<settings>.jsonl (the trace buffer), .sending files (a buffer being sent) and .job files (what a
// detached process sends); those are deleted after 7 days.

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
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGENTS = { "claude-code": "Claude Code", codex: "Codex" };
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

// The POST /api/v1/tool-calls jobs for buffered calls: a call reported twice is sent once (an error wins over ok), the
// session's model fills calls without one, 100 calls per request.
export function batches(rows, { user, agent, model }) {
  const calls = [];
  const at = new Map();
  for (const r of rows) {
    const c = r.model || !model ? r : { ...r, model };
    const key = c.session_id && c.tool_use_id ? `${c.session_id}\n${c.tool_use_id}` : null;
    const i = key ? at.get(key) : undefined;
    if (i === undefined) {
      if (key) at.set(key, calls.length);
      calls.push(c);
    } else if (c.status === "error" && calls[i].status !== "error") calls[i] = c;
  }
  const jobs = [];
  for (let i = 0; i < calls.length; i += BATCH) {
    jobs.push({ path: "/api/v1/tool-calls", body: { app: agent, user, calls: calls.slice(i, i + BATCH) } });
  }
  return jobs;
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

// What SessionStart adds to the conversation, or null when CrystalBrain holds nothing to add.
export function contextText(r) {
  return r?.context_block ? `CrystalBrain memory for this project:\n${r.context_block}` : null;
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

async function readStdin() {
  if (process.stdin.isTTY) return {};
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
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
  if (event.source === "resume" || event.source === "fork") return; // the earlier context is already in the conversation
  const r = await post(
    cfg,
    "/api/v1/context-pack",
    // An empty value would get the request refused (a session in /, a runtime without a model): omitted instead.
    { user: cfg.user, app: agent, model: event.model || undefined, project: basename(event.cwd || process.cwd()) || undefined, budget_tokens: 2000 },
    event.source === "compact" ? 4000 : 8000, // after a compaction the agent is mid-task: wait less
  );
  const text = contextText(r);
  if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }));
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

// A job file: [{ path, body }], or the single save body that versions before 2026-12-18 wrote.
async function send(cfg, file) {
  const data = JSON.parse(readFileSync(file, "utf8"));
  unlinkSync(file);
  await postAll(cfg, Array.isArray(data) ? data : [{ path: "/api/v1/save", body: data }]);
}

const MODES = ["start", "trace", "flush", "compact", "end", "send", "finish"];

export async function main(argv = process.argv.slice(2)) {
  const mode = argv[0];
  const agentAt = argv.indexOf("--agent");
  const agent = agentAt >= 0 && argv[agentAt + 1] ? argv[agentAt + 1] : "claude-code";
  try {
    if (!MODES.includes(mode)) throw new Error(`unknown mode "${mode}": use start, trace, flush, compact or end`);
    const cfg = settings();
    if (!cfg.apiKey) throw new Error("no API key: run the installer again or set CRYSTALBRAIN_API_KEY");
    if (mode === "send") return await send(cfg, argv[1]);
    if (mode === "finish") return await finish(cfg, argv[1], agent);
    const event = await readStdin();
    if (mode === "start") await start(cfg, event, agent);
    else if (mode === "trace") trace(cfg, event, agent);
    else if (mode === "compact") compact(cfg, event, agent);
    else {
      // flush, end: a few ms here, the network in the child. Only what the child reads is written (a Stop event also
      // holds the agent's last message). end reads the conversation here (2 MB at most): Codex may archive or delete
      // the transcript as soon as its SessionEnd hooks return.
      const { session_id, hook_event_name } = event;
      const save = mode === "end" ? capture(cfg, event, agent, "session") : undefined;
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
