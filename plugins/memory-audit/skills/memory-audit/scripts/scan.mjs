#!/usr/bin/env node
// Lists the instruction and memory files of coding agents for one project, which agent loads each of them, and the
// references that look broken. Read only, no network, no dependency, Node 18+. Usage: node scan.mjs [project folder]
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const root = realpathSync(resolve(process.argv[2] ?? "."));
const home = homedir();
const SKIP = new Set(["node_modules", ".git", "vendor", "dist", "build", "out", "target", "coverage", ".next", ".venv", "venv", "__pycache__", "Pods"]);
const MAX_FILES = 200_000;

// ---------------------------------------------------------------- the project's tree
const tree = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (SKIP.has(e.name) || tree.length >= MAX_FILES) continue;
    const path = join(dir, e.name);
    tree.push(relative(root, path).split(sep).join("/"));
    if (e.isDirectory()) try { walk(path); } catch { /* unreadable folder */ }
  }
})(root);
const inTree = new Set(tree);
const baseNames = new Set(tree.map((p) => basename(p)));

// ---------------------------------------------------------------- who loads what (checked in December 2026)
const files = [];
const add = (path, loadedBy, note) => { if (existsSync(path) && lstatSync(realpathSync(path)).isFile()) files.push({ path, loadedBy, note }); };
const has = (name) => inTree.has(name);
const claudeOwn = has("CLAUDE.md") || has(".claude/CLAUDE.md") || has("CLAUDE.local.md");
for (const p of tree) {
  const name = basename(p), nested = p.includes("/"), full = join(root, p);
  if (name === "CLAUDE.md" && (!nested || p === ".claude/CLAUDE.md")) add(full, "Claude Code, Copilot (agent, review, CLI)");
  else if (name === "CLAUDE.md") add(full, "Claude Code", "only when it reads files in that folder");
  else if (name === "CLAUDE.local.md") add(full, "Claude Code", "one person's file");
  else if (/^\.claude\/rules\/.*\.md$/.test(p)) add(full, "Claude Code, Copilot CLI");
  else if (name === "AGENTS.md") add(full, `Codex, Cursor, Copilot, Windsurf, Cline${claudeOwn ? "" : ", Claude Code"}`, [claudeOwn && "Claude Code skips it by default because a CLAUDE.md exists, unless that file imports it", nested && "nested: loaded only for work in that folder"].filter(Boolean).join("; "));
  else if (name === "AGENTS.override.md") add(full, "Codex", "replaces the AGENTS.md of the same folder, for Codex only");
  else if (/^\.cursor\/rules\/.*\.mdc$/.test(p)) add(full, "Cursor", /^alwaysApply:\s*true/m.test(readFileSync(full, "utf8")) ? "always applied" : "applied by glob or description");
  else if (/^\.cursor\/rules\/.*\.md$/.test(p)) add(full, "nobody", "Cursor's editor ignores .md in .cursor/rules: it needs .mdc");
  else if (p === ".cursorrules") add(full, "Cursor (old format), Cline");
  else if (p === ".github/copilot-instructions.md") add(full, "Copilot");
  else if (/^\.github\/instructions\/.*\.instructions\.md$/.test(p)) add(full, "Copilot", "applied by path");
  else if (name === "GEMINI.md") add(full, "Gemini CLI, Copilot (agent, review, CLI)");
  else if (/^\.(windsurf|devin)\/rules\/.*\.md$/.test(p) || /^\.(windsurf|devin)\/global_rules\.md$/.test(p)) add(full, "Windsurf");
  else if (p === ".windsurfrules") add(full, "Windsurf, Cline");
  else if (p === ".clinerules" || /^\.(clinerules|cline\/rules)\/.*\.(md|txt)$/.test(p)) add(full, "Cline");
}
const under = (dir, re) => { try { return readdirSync(dir, { recursive: true }).map(String).filter((f) => re.test(f)).map((f) => join(dir, f)); } catch { return []; } };
add(join(home, ".claude/CLAUDE.md"), "Claude Code", "every project");
for (const f of under(join(home, ".claude/rules"), /\.md$/)) add(f, "Claude Code", "every project");
add(join(home, ".codex/AGENTS.md"), "Codex", "every project");
add(join(home, ".codex/AGENTS.override.md"), "Codex", "every project, replaces ~/.codex/AGENTS.md");
add(join(home, ".agents/AGENTS.md"), "Cline", "every project");
add(join(home, ".copilot/copilot-instructions.md"), "Copilot CLI", "every project");
add(join(home, ".gemini/GEMINI.md"), "Gemini CLI", "every project");
add(join(home, ".codeium/windsurf/memories/global_rules.md"), "Windsurf", "every project");
add(join(home, ".devin/global_rules.md"), "Windsurf", "every project");
const memory = join(home, ".claude/projects", root.replace(/[^A-Za-z0-9]/g, "-"), "memory");
for (const f of under(memory, /\.md$/)) add(f, "Claude Code", basename(f) === "MEMORY.md" ? "auto memory, loaded every session" : "auto memory, read when needed");

// ---------------------------------------------------------------- the checks
const label = (path) => (path.startsWith(root + sep) ? relative(root, path) : path.replace(home, "~")).split(sep).join("/");
const manifests = tree.filter((p) => basename(p) === "package.json");
const scripts = new Set();
for (const m of manifests) try { Object.keys(JSON.parse(readFileSync(join(root, m), "utf8")).scripts ?? {}).forEach((s) => scripts.add(s)); } catch { /* invalid package.json */ }
const LOCKS = { npm: ["package-lock.json", "npm-shrinkwrap.json"], pnpm: ["pnpm-lock.yaml"], yarn: ["yarn.lock"], bun: ["bun.lock", "bun.lockb"] };
const managers = Object.keys(LOCKS).filter((m) => LOCKS[m].some((l) => baseNames.has(l)));
const SECRET = /\b(?:sk-[\w-]{16,}|[rs]k_(?:live|test)_\w{10,}|gh[pousr]_\w{16,}|github_pat_\w{20,}|glpat-[\w-]{15,}|xox[abeprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]{8,}\.[\w-]{8,}\.)|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|api[_ -]?key|secret|token)["'`]?\s*[:=]\s*["'`]?(?=[^\s"'`]*\d)[^\s"'`<>${}]{12,}/i;
const candidates = [], traps = [];
const seen = new Map();
let rootBytes = 0;

for (const f of files) {
  const text = readFileSync(f.path, "utf8");
  const where = label(f.path);
  f.lines = text.split("\n").length;
  f.bytes = Buffer.byteLength(text);
  const real = realpathSync(f.path);
  if (real !== f.path && lstatSync(f.path).isSymbolicLink()) f.note = [f.note, `link to ${label(real)}`].filter(Boolean).join("; ");
  const twin = seen.get(text.trim());
  if (twin && text.trim()) traps.push(`${where}: same content as ${twin}${real === f.path ? " (a copy: they will drift apart)" : ""}`);
  else seen.set(text.trim(), where);

  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, (m) => m.replace(/[^\n]/g, " ")).replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
  const imports = [...prose.matchAll(/(?:^|\s)@((?:~|\.{1,2})?\/?[\w./-]+\.\w+)/gm)];
  for (const [, target] of imports) {
    const path = resolve(dirname(f.path), target.replace(/^~/, home));
    if (!existsSync(path)) candidates.push(`${where}:${lineOf(prose, `@${target}`)}: imports ${target}, which does not exist`);
  }
  if (imports.length && basename(f.path) === "AGENTS.md") traps.push(`${where}: uses @imports. Codex and Cursor read them as plain text`);
  if (basename(f.path) === "MEMORY.md" && (f.lines > 200 || f.bytes > 25_000)) traps.push(`${where}: ${f.lines} lines, ${f.bytes} bytes. Claude Code loads the first 200 lines or 25 KB`);
  if (["AGENTS.md", "AGENTS.override.md"].includes(where)) rootBytes += f.bytes;

  text.split("\n").forEach((line, i) => {
    const at = `${where}:${i + 1}`;
    if (SECRET.test(line)) candidates.push(`${at}: looks like a secret (value not shown)`);
    for (const [, manager, run, name] of line.matchAll(/\b(npm|pnpm|yarn|bun) (run |run-script )?([a-z](?:[\w:.-]*\w)?)/g)) {
      if (manifests.length && run && !scripts.has(name)) candidates.push(`${at}: script "${name}" is in no package.json`);
      if (managers.length && !managers.includes(manager) && (run || /^(install|i|ci|add|test|start|build|dev|lint)$/.test(name))) candidates.push(`${at}: says ${manager}, the lockfile is ${managers.join(" and ")}'s`);
    }
    for (const [, ref] of line.matchAll(/`([^`\s]+)`/g)) {
      const path = ref.replace(/^\.\//, "").replace(/(?::\d+)+$|[/.,]$/g, "");
      if (!/^[\w.@()[\]-]+(\/[\w.@()[\]-]+)+$/.test(path) || path.startsWith("@") || path.split("/").some((d) => SKIP.has(d)) || /^[\w-]+\.(com|org|io|ai|dev|net)\//.test(path)) continue;
      const local = relative(root, resolve(dirname(f.path), path)).split(sep).join("/");
      if (inTree.has(path) || inTree.has(local) || existsSync(join(root, path)) || tree.some((p) => p.endsWith(`/${path}`))) continue;
      // "a/b" in backticks is often a branch, a package or a pair of words: a path has an extension or a known first folder.
      if (/\.\w{1,5}$/.test(path) || inTree.has(path.split("/")[0])) candidates.push(`${at}: path ${path} does not exist`);
    }
  });
}
function lineOf(text, needle) { return text.slice(0, text.indexOf(needle)).split("\n").length; }

if (rootBytes > 32 * 1024) traps.push(`AGENTS.md: ${rootBytes} bytes. Codex stops at 32 KiB by default`);
if (has("AGENTS.md") && claudeOwn && !["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"].some((p) => has(p) && (/@(\.\.?\/)*AGENTS\.md/.test(readFileSync(join(root, p), "utf8")) || realpathSync(join(root, p)) === realpathSync(join(root, "AGENTS.md"))))) traps.push("AGENTS.md: Claude Code does not load it by default (a CLAUDE.md exists and does not import it)");
if (!has("GEMINI.md") && has(".gemini")) traps.push("GEMINI.md: missing while .gemini/ exists. Gemini CLI does not read AGENTS.md unless context.fileName names it in its settings");

const section = (title, list, empty) => console.log(`\n## ${title}\n${list.length ? [...new Set(list)].map((l) => `- ${l}`).join("\n") : empty}`);
console.log(`# Scan of ${root}`);
section(`Files (${files.length})`, files.map((f) => `${label(f.path)} | ${f.lines} lines, ${f.bytes} bytes | loaded by: ${f.loadedBy}${f.note ? ` | ${f.note}` : ""}`), "No instruction or memory file found.");
section("Loading problems", traps, "None.");
section("Possibly stale or unsafe (confirm each one in its context)", candidates, "None.");
if (tree.length >= MAX_FILES) console.log(`\nStopped at ${MAX_FILES} files: the listing is incomplete.`);
