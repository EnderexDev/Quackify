// npm run test:changed : runs only the checks a change can reach, picked from the changed files.
// The full set (npm run build, npm run i18n:check, cargo test --locked in src-tauri, as CI runs
// it) stays the check before a push; this one is for the loop while working.
//
//   npm run test:changed                     working tree (staged, unstaged, untracked) against HEAD
//   npm run test:changed -- --base origin/main   everything since that ref, working tree included
//   npm run test:changed -- --commit <sha>   what one commit changed (the checks and the import
//                                            graph still run on the working tree, as they would after it)
//   npm run test:changed -- --files a b      these paths (one that no longer exists runs everything)
//   add --dry to print the plan without running, --all to run every check
//
// How a file picks its checks, first rule that matches:
// - Everything runs for configuration, lockfiles, entry points, build scripts, this script, a file
//   deleted, renamed or copied, a module with an import it cannot resolve or a dynamic one that is
//   not a plain string, and any path no rule below knows.
// - build (tsc && vite build): any file in src/ (tsc includes the whole folder, vite takes CSS and
//   images from imports and url()) and public/ (copied into dist/).
// - i18n:check: any .ts/.tsx in src/. It walks the folder from disk and never imports it.
// - cargo test: anything in src-tauri/. tauri-build reads capabilities/, icons/ and tauri.conf.json
//   from disk, and generate_context! embeds dist/. No Rust test reads dist/, so a frontend change
//   alone does not run cargo. Running only the Rust tests a module reaches buys nothing: the
//   compile is the whole cost (15.9 s against 0.11 s of tests, 31/12/26).
// - listening sums (scripts/listening-sums.mjs): a module its import graph reaches, followed
//   through static and literal dynamic imports and re-exports.
// - Nothing for files no check reads: docs, the bench, and the scripts run by hand (window and Fita
//   harnesses, release, changelog). The plan names them.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

const root = path.resolve(import.meta.dirname, "..");
const rel = (p) => path.relative(root, p).split(path.sep).join("/");

const SUITES = {
  build: { label: "npm run build", cmd: "npm run build" },
  i18n: { label: "npm run i18n:check", cmd: "npm run i18n:check" },
  listening: {
    label: "listening sums",
    cmd: "node scripts/listening-sums.mjs America/Sao_Paulo && node scripts/listening-sums.mjs Europe/Berlin",
    entry: "scripts/listening-sums.mjs",
  },
  cargo: { label: "cargo test", cmd: "cargo test --locked --manifest-path src-tauri/Cargo.toml" },
};
const ALL = Object.keys(SUITES);

// Paths that run everything: configuration, lockfiles, entry points and build scripts.
const RUN_ALL = [
  /^package(-lock)?\.json$/, /^tsconfig[^/]*\.json$/, /^vite\.config\.ts$/, /^index\.html$/, /^\.gitignore$/,
  /^\.github\//, /^src\/main\.tsx$/, /^src\/vite-env\.d\.ts$/, /^scripts\/test-changed\.mjs$/,
  /^scripts\/i18n-check\.mjs$/, /^src-tauri\/Cargo\.(toml|lock)$/, /^src-tauri\/build\.rs$/,
  /^src-tauri\/tauri[^/]*\.conf\.json$/, /^src-tauri\/src\/(main|lib)\.rs$/, /^src-tauri\/vendor\/[^/]+\/Cargo\.toml$/,
];
// Paths no check reads.
const NO_CHECK = [
  /^(CHANGELOG|README)\.md$/, /^LICENSE$/, /^\.claude\//, /^\.vscode\//, /^bench\//, /^src-tauri\/target\//,
  /^scripts\/(window-test[^/]*|fita-test\.mjs|release\.mjs|changelog\.mjs|pack-setup\.mjs)$/,
];

// ---- the import graph ----------------------------------------------------------------------
const CODE = /\.(m?[jt]sx?)$/;
const EXTS = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", "/index.ts", "/index.tsx", "/index.js"];
const parsed = new Map();
/** Imports of one file: { deps: absolute paths, uncertain: reasons }. */
function scan(file) {
  if (parsed.has(file)) return parsed.get(file);
  const out = { deps: [], uncertain: [] };
  parsed.set(file, out);
  if (!CODE.test(file)) return out;
  let src;
  try { src = fs.readFileSync(file, "utf8"); } catch { out.uncertain.push("cannot be read"); return out; }
  const { module: mod, errors } = parseSync(file, src);
  if (errors.length) { out.uncertain.push(`parse error: ${errors[0].message}`); return out; }
  const specs = [];
  for (const i of mod.staticImports) specs.push(i.moduleRequest.value);
  for (const e of mod.staticExports) for (const en of e.entries) if (en.moduleRequest) specs.push(en.moduleRequest.value);
  for (const d of mod.dynamicImports) {
    const arg = src.slice(d.moduleRequest.start, d.moduleRequest.end).trim();
    const lit = arg.match(/^(["'`])([^"'`$\\]*)\1$/);
    if (lit) specs.push(lit[2]);
    else out.uncertain.push(`dynamic import(${arg})`);
  }
  for (const m of mod.importMetas) {
    const after = src.slice(m.end, m.end + 200);
    if (/^\.env\b/.test(after)) continue;
    if (/^\s*\.\s*glob\b/.test(after)) {
      // One plain string pattern; an array, a template or a variable is not followed.
      // The type argument may nest (<{ default: Record<string, string> }>).
      const glob = after.match(/^\.glob\s*(?:<[^()]*?>)?\s*\(\s*(["'])([^"'`$]+)\1\s*[,)]/);
      if (glob) {
        const hits = expandGlob(path.dirname(file), glob[2]);
        out.deps.push(...hits);
        // A whole folder counts, but the imports of its files are not walked.
        if (hits.some((h) => h.endsWith("/"))) out.uncertain.push(`import.meta.glob("${glob[2]}") (a folder, its files' imports not followed)`);
      }
      else out.uncertain.push(`import.meta.glob${after.slice(5, 60).split("\n")[0]}... (pattern not a plain string)`);
      continue;
    }
    // import.meta.url / dirname / filename / resolve: the module finds files on disk by path, which
    // the graph cannot follow. Others (hot, env with odd spacing) name no file.
    const which = after.match(/^\s*\.\s*(url|dirname|filename|resolve)\b/)?.[1];
    if (which) out.uncertain.push(`import.meta.${which} (finds files by path, not by import)`);
  }
  for (const s of specs) {
    if (!s.startsWith(".") && !s.startsWith("/")) continue; // a package: the lockfile rule covers it
    const bare = s.replace(/\?.*$/, "");
    const base = fromRoot(path.dirname(file), bare);
    const hit = EXTS.map((e) => base + e).find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (hit) out.deps.push(hit);
    else out.uncertain.push(`import "${s}" does not resolve`);
  }
  return out;
}
/** A glob's matches, or for a shape other than folder/name-with-*, the folder before the first
 *  wildcard with a trailing "/": closure() then counts every file under it. */
/** Vite reads "/x" from the project root, not the disk's. */
const fromRoot = (dir, spec) => (spec.startsWith("/") ? path.join(root, spec) : path.resolve(dir, spec));
function expandGlob(dir, pattern) {
  const full = fromRoot(dir, pattern);
  const folder = path.dirname(full);
  const name = path.basename(full);
  if (/[*?{}[\]]/.test(path.dirname(pattern)) || /[?{}[\]]|\*\*/.test(name) || !fs.existsSync(folder)) {
    const plain = full.split(path.sep);
    const cut = plain.findIndex((part) => /[*?{}[\]]/.test(part));
    return [plain.slice(0, cut < 0 ? -1 : cut).join(path.sep) + "/"];
  }
  const re = new RegExp("^" + name.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$");
  return fs.readdirSync(folder).filter((n) => re.test(n)).map((n) => path.join(folder, n));
}
/** Every file an entry reaches (and folders whose every file counts, ending in "/"), and the
 *  reasons the walk is not sure it saw them all. */
function closure(entry) {
  const seen = new Set(), uncertain = [], dirs = [];
  const stack = [path.join(root, entry)];
  while (stack.length) {
    const f = stack.pop();
    if (f.endsWith("/")) {
      const d = rel(f.slice(0, -1));
      dirs.push(!d || d.startsWith("..") ? "" : d + "/"); // the project root or above it: every path
      continue;
    }
    if (seen.has(f)) continue;
    seen.add(f);
    const s = scan(f);
    for (const u of s.uncertain) uncertain.push(`${rel(f)}: ${u}`);
    stack.push(...s.deps);
  }
  const files = new Set([...seen].map(rel));
  return { has: (p) => files.has(p) || dirs.some((d) => p.startsWith(d)), uncertain };
}

// ---- the plan ------------------------------------------------------------------------------
/** changes: [{ status: "A"|"M"|"D"|"R"|"C"|"?", path, from? }]. Returns { suites, why, all }. */
export function plan(changes) {
  const why = [];
  const suites = new Set();
  let all = false;
  const everything = (c, reason) => { all = true; why.push(`${c.path}: everything (${reason})`); };
  const closures = {};
  for (const [name, s] of Object.entries(SUITES)) if (s.entry) closures[name] = closure(s.entry);
  // A graph with an edge it could not read may reach any JS/TS module outside src-tauri.
  const guessed = (cl, p) => cl.uncertain.length > 0 && CODE.test(p) && !p.startsWith("src-tauri/");
  const reaches = (cl, p) => cl.has(p) || guessed(cl, p);

  for (const c of changes) {
    const p = c.path;
    if (c.status === "D") { everything(c, "deleted"); continue; }
    if (c.status === "R" || c.status === "C") { everything(c, `${c.status === "R" ? "renamed" : "copied"} from ${c.from}`); continue; }
    if (!fs.existsSync(path.join(root, p))) { everything(c, "no longer on disk"); continue; }
    if (RUN_ALL.some((r) => r.test(p))) { everything(c, "configuration, lockfile, entry point or build script"); continue; }
    const inGraph = Object.values(closures).some((cl) => reaches(cl, p));
    if (NO_CHECK.some((r) => r.test(p)) && !inGraph) { why.push(`${p}: no check reads it`); continue; }
    if (CODE.test(p) && !p.startsWith("src-tauri/")) {
      const u = scan(path.join(root, p)).uncertain;
      if (u.length) { everything(c, u.join("; ")); continue; }
    }
    const picked = [];
    if (p.startsWith("src/") || p.startsWith("public/")) picked.push("build");
    if (p.startsWith("src/") && /\.tsx?$/.test(p)) picked.push("i18n");
    if (p.startsWith("src-tauri/") && !p.startsWith("src-tauri/target/")) picked.push("cargo");
    for (const [name, cl] of Object.entries(closures)) {
      if (!reaches(cl, p)) continue;
      picked.push(name);
      if (!cl.has(p)) why.push(`${p}: ${name} too, its import graph is not certain (${cl.uncertain[0]})`);
    }
    if (picked.length) { picked.forEach((s) => suites.add(s)); why.push(`${p}: ${picked.join(", ")}`); continue; }
    everything(c, "no rule knows this path");
  }
  return { suites: all ? ALL : ALL.filter((s) => suites.has(s)), why, all };
}

// ---- the changed files ---------------------------------------------------------------------
function git(args, ok = false) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  if (ok) return r.status === 0;
  if (r.status !== 0 || r.error) { console.error(`git ${args.join(" ")} failed: ${r.error?.message ?? r.stderr}`); process.exit(2); }
  return r.stdout;
}
/** `git diff --name-status -z` output: NUL-separated, so no quoting of accented or spaced paths. */
function nameStatus(text) {
  const parts = text.split("\0").filter(Boolean), out = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++][0];
    if (status === "R" || status === "C") out.push({ status, from: parts[i++], path: parts[i++] });
    else out.push({ status, path: parts[i++] });
  }
  return out;
}
function value(args, flag) {
  const v = args[args.indexOf(flag) + 1];
  if (!v || v.startsWith("--")) { console.error(`${flag} needs a value (see the top of scripts/test-changed.mjs)`); process.exit(2); }
  return v;
}
function changedFiles(args) {
  const files = args.indexOf("--files");
  if (files >= 0) {
    const rest = args.slice(files + 1);
    const end = rest.findIndex((a) => a.startsWith("--"));
    // npm runs scripts from the package root; INIT_CWD is where the command was typed.
    const from = process.env.INIT_CWD ?? process.cwd();
    const list = end < 0 ? rest : rest.slice(0, end);
    if (!list.length) { console.error("--files needs at least one path"); process.exit(2); }
    return list.map((p) => ({ status: "M", path: rel(path.resolve(from, p)) }));
  }
  if (args.includes("--commit")) {
    const sha = value(args, "--commit");
    // First parent for a merge; the root commit has none and diffs against the empty tree.
    const from = git(["rev-parse", "--verify", "--quiet", `${sha}^`], true) ? `${sha}^` : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    return nameStatus(git(["diff", "--name-status", "-z", "-M", from, sha]));
  }
  const ref = args.includes("--base") ? value(args, "--base") : "HEAD";
  const tracked = nameStatus(git(["diff", "--name-status", "-z", "-M", ref]));
  // Untracked files count too: a new module is exactly what a diff against HEAD leaves out.
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean).map((p) => ({ status: "?", path: p }));
  return [...tracked, ...untracked];
}

// ---- running -------------------------------------------------------------------------------
function run(name) {
  const s = SUITES[name];
  const start = performance.now();
  return new Promise((resolve) => {
    const child = spawn(s.cmd, { cwd: root, shell: true, env: { ...process.env, FORCE_COLOR: "0" } });
    // Only the end is shown: keep the last 256 KB, and count the lines left out.
    let out = "", dropped = 0, truncated = false;
    const take = (d) => {
      out += d;
      if (out.length > 1 << 19) {
        // Cut at a line end when the last 256 KB has one, else mid-line (progress bars use \r).
        const nl = out.indexOf("\n", out.length - (1 << 18));
        // A line end too close to the end would empty the buffer, final error included.
        const next = nl >= 0 && out.length - nl > 1 << 16 ? nl + 1 : out.length - (1 << 18);
        dropped += out.slice(0, next).split("\n").length - 1;
        truncated = true;
        out = out.slice(next);
      }
    };
    let reported = false;
    child.on("error", (e) => {
      if (reported) return;
      reported = true;
      console.log(`\nFAIL ${s.label}: could not start (${e.message})`);
      resolve(false);
    });
    // Decoded per stream, so a character split between two chunks stays whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("close", (code) => {
      if (reported) return;
      reported = true;
      const secs = ((performance.now() - start) / 1000).toFixed(1);
      const lines = out.trimEnd().split("\n");
      const keep = code === 0 ? 3 : 80;
      const hidden = dropped + Math.max(0, lines.length - keep);
      const parts = [hidden && `${hidden} earlier lines`, truncated && "the start of the output"].filter(Boolean);
      const note = parts.length ? `\n(${parts.join(" and ")} not shown)` : "";
      console.log(`\n${code === 0 ? "PASS" : "FAIL"} ${s.label} (${secs} s, exit ${code})${note}\n${lines.slice(-keep).join("\n")}`);
      resolve(code === 0);
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const changes = changedFiles(args);
  const p = args.includes("--all") ? { suites: ALL, why: ["--all"], all: true } : plan(changes);
  console.log(`${changes.length} changed file(s)`);
  for (const w of p.why) console.log(`  ${w}`);
  console.log(`checks: ${p.suites.length ? p.suites.map((s) => SUITES[s].label).join(", ") : "none"}`);
  if (args.includes("--dry") || !p.suites.length) return;

  // cargo compiles dist/ in (generate_context!) and vite empties it while building: cargo waits
  // for the build when both run, and a missing dist/ is built first.
  const needsDist = p.suites.includes("cargo") && !p.suites.includes("build") && !fs.existsSync(path.join(root, "dist/index.html"));
  if (needsDist) console.log("dist/ is missing and cargo embeds it: building it first");
  const first = needsDist || p.suites.includes("build") ? ["build"] : [];
  const rest = p.suites.filter((s) => s !== "build" && s !== "cargo");
  const results = await Promise.all([
    (async () => {
      const ok = first.length ? await run("build") : true;
      if (!p.suites.includes("cargo")) return [ok];
      if (!ok) { console.log("\nSKIP cargo test: the build failed and cargo embeds dist/"); return [ok, "skipped"]; }
      return [ok, await run("cargo")];
    })(),
    ...rest.map((s) => run(s).then((ok) => [ok])),
  ]);
  const failed = results.flat().filter((r) => r === false).length;
  const skipped = results.flat().filter((r) => r === "skipped").length;
  console.log(`\n${failed ? `${failed} check(s) failed${skipped ? `, ${skipped} skipped` : ""}` : "all picked checks passed"}`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) await main();
