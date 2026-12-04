#!/usr/bin/env node
// Runs Minecraft Creator Tools validation on a project folder and prints a compact,
// de-duplicated summary of errors, warnings, and recommendations, ending with a one-line RESULT.
// It also checks two things the CLI doesn't: that no two packs share a UUID (PACKUUID), and that
// each pack dependency matches a pack's exact uuid and version (PACKDEP).
//
// Usage:
//   node validate-summary.mjs <project-folder> [--json] [--suite <name>]
//   node validate-summary.mjs --from <saved-validate-output.json> [--json] [--project <folder>]
//
// Set MCT_CLI to override how the CLI is launched. Otherwise the script uses the CLI from the same
// Minecraft Creator Tools package when it runs from one (skills served by `mct mcp` live in
// <package>/skills/), so validation matches that version, and falls back to
// "npx -y @minecraft/creator-tools@latest".
// Exit codes: 0 = no errors, 1 = errors found, 2 = validation could not run, was interrupted, didn't
// finish every project, or found no projects.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DOCS_BASE = "https://learn.microsoft.com/minecraft/creator/reference/content/mctoolsvalreference/";
const ERROR_TYPES = new Set(["error", "testFail", "internalProcessingError"]);
// Findings that only matter for Marketplace submission. The JSON report doesn't carry rule
// numbers, so each rule is recognized by its check and message.
const MARKETPLACE_RELATED = [
  { generatorId: "CPACKICON", index: 101, message: /pack_icon image file not found/i },
  { generatorId: "CPACKICON", index: 102, message: /multiple pack icon files/i },
  { generatorId: "CPACKICON", index: 104, message: /pack_icon must be square/i },
  { generatorId: "PRJINT", index: 101, message: /extraneous file or folder/i },
  { generatorId: "FORBFILE", index: 102, message: /File Does Not Have Allowed Extension/i },
  { generatorId: "FORBFILE", index: 103, message: /File Name Is Blocked/i },
  { generatorId: "FORBFILE", index: 104, message: /File Name Contains Invalid Character/i },
];

function marketplaceRule(item) {
  return MARKETPLACE_RELATED.find(
    (rule) =>
      item.generatorId === rule.generatorId &&
      (item.generatorIndex !== undefined ? Number(item.generatorIndex) === rule.index : rule.message.test(item.message ?? ""))
  );
}

// Older add-ons declare Script API modules by UUID instead of module_name. These aren't packs, so a
// dependency on one is fine even though no pack in the project has that UUID.
const SCRIPT_MODULE_UUIDS = new Set([
  "b26a4d4c-afdf-4690-88f8-931846312678", // @minecraft/server (mojang-minecraft)
  "6f4b6893-1bb6-42fd-b458-7fa3d0c89616", // @minecraft/server-gametest (mojang-gametest)
  "2bd50a27-ab5f-4f40-a596-3641627c635e", // @minecraft/server-ui (mojang-minecraft-ui)
]);

// Parses JSON the way Minecraft and Creator Tools accept it: with comments, trailing commas, and a
// byte order mark. Only text outside strings is changed, and an unterminated comment is an error.
function parseJsonLoose(text) {
  let out = "";
  let inString = false;
  let pendingComma = false;
  let last = "";
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    // A comment separates tokens like whitespace does.
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("Unterminated comment");
      i = end + 1;
      out += " ";
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      continue;
    }
    if (ch === ",") {
      if (pendingComma || last === "[" || last === "{" || last === "") throw new Error("Unexpected comma");
      pendingComma = true;
      continue;
    }
    // A comma is written only once the next token shows it isn't trailing.
    if (pendingComma && ch !== "}" && ch !== "]") out += ",";
    pendingComma = false;
    if (ch === '"') inString = true;
    out += ch;
    last = ch;
  }
  if (pendingComma) out += ",";
  return JSON.parse(out);
}

const asArray = (value) => (Array.isArray(value) ? value : []);

// Folders the CLI doesn't read as part of the project (see ProjectItemInference): dependencies, build
// output, libraries, and designs. The local scans skip them too.
const SKIPPED_FOLDERS = new Set(["node_modules", "design_packs", "out", "build", "dist", "lib"]);

// Findings that Bedrock accepts in practice. They are reported separately so they
// don't distract from real problems.
const LIKELY_NOISE = [
  {
    reason: "this ID is one of the project's own blocks, and blocks can be used as items (for example in recipes)",
    test: (i, ctx) => {
      const id = /`([^`]+)`/.exec(String(i.data ?? ""))?.[1];
      return i.generatorId === "UNLINK" && /item type/i.test(i.message ?? "") && !!id && ctx.blockIds.has(id);
    },
  },
  {
    reason: "item_texture.json/terrain_texture.json accept a single string for 'textures'",
    test: (i) =>
      /_texture\.json$/.test(i.path ?? "") && /string value found, but a array is required/.test(String(i.data ?? "")),
  },
  {
    reason: "render controllers don't need uv_anim",
    test: (i) => /uv_anim\) is missing and it is required/.test(String(i.data ?? "")),
  },
];

// The vanilla particle atlas, which custom particles often use. It isn't in the project, and every
// game version that runs custom particles has it. Other vanilla particle textures depend on the
// game version, so warnings about them stay where they are.
const VANILLA_PARTICLE_TEXTURES = new Set(["particles"]);

// UNLINK warnings about vanilla content (minecraft: IDs, vanilla particle textures) are usually
// expected, since vanilla content lives outside the project, but a misspelled vanilla ID produces
// the same warning. They get their own section so they're neither mixed with real problems nor hidden.
function isVanillaReference(i) {
  if (i.generatorId !== "UNLINK") return false;
  const data = String(i.data ?? "");
  if (/`minecraft:[^`]+`/.test(data)) return true;
  const texture = /`textures\/particle\/([a-z0-9_]+)`/.exec(data)?.[1];
  return /texture/i.test(i.message ?? "") && !!texture && VANILLA_PARTICLE_TEXTURES.has(texture);
}

// Collects identifiers of custom blocks defined under any blocks/ folder in the project.
function findBlockIds(folder) {
  const ids = new Set();
  const walk = (dir, depth, inBlocks) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (SKIPPED_FOLDERS.has(e.name.toLowerCase()) || e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1, inBlocks || e.name === "blocks");
      else if (inBlocks && e.name.endsWith(".json")) {
        try {
          const id = parseJsonLoose(fs.readFileSync(full, "utf8"))?.["minecraft:block"]?.description?.identifier;
          if (id) ids.add(id);
        } catch {
          // Not a parseable block definition; ignore it.
        }
      }
    }
  };
  walk(folder, 0, false);
  return ids;
}

// True when a pack folder holds anything besides its manifest and icon.
function hasContent(dir) {
  const walk = (d, depth) => {
    if (depth > 6) return false;
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return false;
    }
    return entries.some((e) => {
      if (e.name.startsWith(".")) return false;
      if (e.isDirectory()) return walk(path.join(d, e.name), depth + 1);
      return !(depth === 0 && (e.name === "manifest.json" || e.name === "pack_icon.png"));
    });
  };
  return walk(dir, 0);
}

const versionText = (v) => (Array.isArray(v) ? v.join(".") : String(v ?? "").trim());

// The CLI checks neither that two packs have different UUIDs nor that pack dependencies point at a
// pack that exists with that exact version, so a behavior pack can silently lose its resource pack
// (for example after a manifest is regenerated, copied, or version-bumped). Returns findings in the
// same shape as CLI report items.
function checkManifests(folder) {
  const manifests = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    const manifest = path.join(dir, "manifest.json");
    if (fs.existsSync(manifest)) {
      try {
        manifests.push({
          dir,
          rel: "/" + path.relative(folder, manifest).split(path.sep).join("/"),
          json: parseJsonLoose(fs.readFileSync(manifest, "utf8")),
        });
      } catch {
        // Unparseable manifests are reported by the CLI's own checks.
      }
      return;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      // Skip folders the CLI doesn't treat as part of the project: dependencies, build output, designs.
      if (e.isDirectory() && !SKIPPED_FOLDERS.has(e.name.toLowerCase()) && !e.name.startsWith("."))
        walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(folder, 0);

  const findings = [];

  // Every header and module UUID must be unique. Worlds find their packs by UUID, so the fix is to
  // remove or merge a stray copy, not to give a pack that's already in use new UUIDs.
  const uses = new Map();
  for (const m of manifests) {
    const add = (uuid, field) => {
      if (typeof uuid !== "string" || !uuid) return;
      const key = uuid.toLowerCase();
      if (!uses.has(key)) uses.set(key, []);
      uses.get(key).push({ m, field, uuid });
    };
    add(m.json?.header?.uuid, "header.uuid");
    asArray(m.json?.modules).forEach((mod, i) => add(mod?.uuid, `modules[${i}].uuid`));
  }
  const groups = new Map();
  for (const list of uses.values()) {
    if (list.length < 2) continue;
    const packs = [...new Set(list.map((u) => u.m))];
    const key = packs.map((m) => m.rel).sort().join("|");
    const group = groups.get(key) ?? { packs, fields: [] };
    group.fields.push(`${list[0].field} ${list[0].uuid}`);
    groups.set(key, group);
  }
  for (const { packs, fields } of groups.values()) {
    if (packs.length === 1) {
      findings.push({
        type: "error",
        generatorId: "PACKUUID",
        message: "A manifest uses the same UUID twice; every header and module UUID must be different",
        path: packs[0].rel,
        data: `${fields.join(", ")}; give the module its own new UUID`,
      });
      continue;
    }
    const empty = packs.filter((m) => !hasContent(m.dir));
    const stray = empty.length === 1 ? empty[0] : undefined;
    const hint = stray
      ? `${path.posix.dirname(stray.rel)}/ has little besides a manifest, so it may be a leftover copy. Look inside both folders, tell the user which one you think is the copy, and remove or merge it only if they agree. Don't change any UUIDs`
      : "find the stray or older copy, tell the user, and remove it or merge it into the real pack only if they agree. Don't change UUIDs: worlds find packs by UUID";
    findings.push({
      type: "error",
      generatorId: "PACKUUID",
      message: "Two packs share a UUID, so Minecraft loads only one of them",
      path: (stray ?? packs[0]).rel,
      data: `${fields.join(", ")} also used by ${packs
        .filter((m) => m !== (stray ?? packs[0]))
        .map((m) => m.rel)
        .join(", ")}; ${hint}`,
    });
  }

  // Bedrock matches a dependency on the exact uuid and version of the other pack's header.
  const byUuid = new Map();
  for (const m of manifests) {
    const key = String(m.json?.header?.uuid ?? "").toLowerCase();
    if (key) byUuid.set(key, [...(byUuid.get(key) ?? []), m]);
  }
  for (const m of manifests) {
    for (const dep of asArray(m.json?.dependencies)) {
      if (typeof dep?.uuid !== "string" || !dep.uuid) continue;
      if (SCRIPT_MODULE_UUIDS.has(dep.uuid.toLowerCase())) continue;
      const targets = byUuid.get(dep.uuid.toLowerCase()) ?? [];
      // Several packs with this UUID (copies, backups) make the intended target unclear; PACKUUID
      // reports them, so don't suggest a version from whichever was found last.
      if (targets.length > 1) continue;
      const target = targets[0];
      if (!target) {
        findings.push({
          type: "warning",
          generatorId: "PACKDEP",
          message: "Pack dependency doesn't match any pack in this folder",
          path: m.rel,
          data: `dependency uuid ${dep.uuid} isn't the header.uuid of any pack here. If it should point at one of this project's own packs, copy that pack's header uuid and version into it, since Bedrock matches both exactly. If it's a Script API module or a pack the player installs separately, it's fine: leave it`,
        });
      } else if (dep.version !== undefined && versionText(dep.version) !== versionText(target.json?.header?.version)) {
        findings.push({
          type: "warning",
          generatorId: "PACKDEP",
          message: "Pack dependency asks for a version the other pack doesn't have, so the packs won't activate together",
          path: m.rel,
          data: `wants version ${versionText(dep.version)} of ${target.rel}, which is ${versionText(target.json?.header?.version)}; Bedrock matches dependencies on exact uuid and version, so set the dependency's version to match`,
        });
      }
    }
  }
  return findings;
}

// One line that says whether the project is clean, so the verdict survives even when only the end
// of the output is read.
function verdict(summary) {
  const c = summary.counts;
  if (summary.incomplete) {
    return `INCOMPLETE - validation didn't finish for every project (${summary.incomplete.reason}), so these counts cover only ${
      summary.projects.join(", ") || "no project"
    }. Don't report success; report the failure and the findings above.`;
  }
  if (summary.projects.length === 0) return "NOTHING VALIDATED - no project was found, so don't report success.";
  const saved = summary.saved ? " This is a saved report, so it can't show that every project finished; run this script on the folder before you report success." : "";
  if (c.errors > 0) {
    const warnings = c.warnings ? ` and ${c.warnings} warning(s)` : "";
    return `NOT CLEAN - ${c.errors} error(s)${warnings} remain. Fix them and run this script again before you report success.${saved}`;
  }
  const cliErrors = summary.marketplaceRelated.filter((i) => i.cliSeverity === "error").reduce((n, i) => n + i.count, 0);
  const cliErrorNote = cliErrors
    ? ` The Creator Tools CLI counts ${cliErrors} of the Marketplace-related findings as errors, though Bedrock loads the pack.`
    : "";
  if (c.warnings > 0) {
    return `NO ERRORS, BUT ${c.warnings} WARNING(S) - each is usually a real problem: fix it, or tell the user why you left it. Don't call validation clean.${cliErrorNote}${saved}`;
  }
  const unlinks = summary.likelyNoise.filter((i) => i.generatorId === "UNLINK").reduce((n, i) => n + i.count, 0);
  const rest = [];
  if (c.vanillaReferences) rest.push(`${c.vanillaReferences} vanilla reference(s) to check`);
  if (c.likelyNoise) rest.push(`${c.likelyNoise} likely-noise finding(s)${unlinks ? ` (${unlinks} UNLINK)` : ""}`);
  if (c.marketplaceRelated) rest.push(`${c.marketplaceRelated} Marketplace-related finding(s)`);
  if (rest.length) {
    return `NO ERRORS OR WARNINGS. Still listed above: ${rest.join(", ")}. Report exactly that and name what's left, rather than calling validation clean.${cliErrorNote}${saved}`;
  }
  if (saved) return `NO FINDINGS IN THIS SAVED REPORT.${saved}`;
  return "CLEAN - no errors, warnings, or other findings (recommendations are optional).";
}

function parseArgs(argv) {
  const opts = { json: false, from: undefined, folder: undefined, project: undefined, suite: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--from") opts.from = argv[++i];
    else if (a === "--suite") opts.suite = argv[++i];
    else if (a === "--project") opts.project = argv[++i];
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (!opts.folder) opts.folder = a;
  }
  return opts;
}

// Quotes an argument for the Windows command line. Backslashes are literal there unless they come
// before a double quote, so only those runs (and a trailing run, which comes before the closing quote)
// are doubled, and each double quote is escaped.
function quoteForShell(arg) {
  if (!/[\s"&|<>^]/.test(arg)) {
    return arg;
  }
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function resolveCli() {
  if (process.env.MCT_CLI) {
    // A JSON array (["node", "C:/path with spaces/cli.mjs"]) keeps arguments with spaces intact.
    const value = process.env.MCT_CLI.trim();
    if (value.startsWith("[")) {
      const [command, ...args] = JSON.parse(value);
      return { command, args, useShell: false };
    }
    const [command, ...args] = value.split(/\s+/);
    return { command, args, useShell: true };
  }

  const packagedCli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "cli", "index.mjs");
  if (fs.existsSync(packagedCli)) {
    return { command: process.execPath, args: [packagedCli], useShell: false };
  }

  // On Windows, npx is a .cmd file that only runs through cmd.exe, which can expand % in a project
  // path. Node installs ship npx's script, so run that with node directly when it's there.
  const npxScript = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
  if (process.platform === "win32" && fs.existsSync(npxScript)) {
    return { command: process.execPath, args: [npxScript, "-y", "@minecraft/creator-tools@latest"], useShell: false };
  }
  return { command: "npx", args: ["-y", "@minecraft/creator-tools@latest"], useShell: true };
}

function runValidate(folder, suite) {
  const cli = resolveCli();
  // The CLI writes report files to ./out by default and reuses them as a cache on the next run.
  // Sending them to a throwaway folder (plus --force) keeps the user's project clean and results fresh.
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "mct-validate-"));
  const args = [...cli.args, "validate", ...(suite ? [suite] : []), "-i", folder, "-o", reportDir, "--json", "--force"];
  const isWindows = process.platform === "win32";
  let result;
  try {
    // npx is a .cmd file on Windows, so it needs a shell; the packaged CLI runs directly with node.
    const useShell = isWindows && cli.useShell;
    // cmd.exe expands %NAME% even inside quotes, so a path with % can't go through it safely.
    if (useShell && args.some((arg) => arg.includes("%"))) {
      throw new Error(
        'A path contains "%", which the Windows command shell would change. Set MCT_CLI to a JSON array, ' +
          'such as ["node", "C:/path/to/@minecraft/creator-tools/cli/index.mjs"], and run this script again.'
      );
    }
    result = spawnSync(cli.command, useShell ? args.map(quoteForShell) : args, {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      shell: useShell,
    });
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }

  if (result.error) {
    throw new Error(`Could not start "${[cli.command, ...cli.args].join(" ")}": ${result.error.message}`);
  }

  const stderrLines = (result.stderr || "").trim().split("\n").filter((line) => line.trim());
  const tail = stderrLines.slice(-15).join("\n");
  if (result.signal || result.status === null) {
    throw new Error(`Validation was interrupted (${result.signal ?? "no exit code"}).\n${tail}`);
  }
  // The CLI exits with 0, or 2-5 for warnings, errors, test failures, and processing errors. Anything
  // else means it didn't run to the end.
  if (![0, 2, 3, 4, 5].includes(result.status)) {
    throw new Error(`Validation failed to run (exit code ${result.status}).\n${tail}`);
  }

  const stdout = (result.stdout || "").trim();
  const start = stdout.indexOf("{");
  if (start < 0) {
    throw new Error(`Validation produced no JSON output (exit code ${result.status}).\n${tail}`);
  }
  const report = checkReport(JSON.parse(stdout.slice(start)));

  // Exit code 5 means a project's validation failed or a check couldn't finish. A failed project
  // can be missing from the JSON, so the report can't show that everything was checked.
  if (result.status === 5) {
    const failures = stderrLines.filter((line) => /Validation failed for|Worker process error for|Processing Error for| error: /.test(line));
    const hasProcessingError = report.projects.some((p) => p.items.some((i) => i.type === "internalProcessingError"));
    report.incomplete = {
      reason: failures.length
        ? failures.slice(0, 3).join("; ")
        : hasProcessingError
          ? "a check hit a processing error"
          : "the CLI exited with code 5",
    };
  }
  return report;
}

// Checks that a report has the shape this script reads, so an unexpected one fails loudly instead of
// summarizing as clean.
function checkReport(report) {
  if (!report || typeof report !== "object" || !Array.isArray(report.projects)) {
    throw new Error("Validation output isn't a report with a projects list.");
  }
  for (const project of report.projects) {
    if (!project || typeof project !== "object" || typeof project.name !== "string") {
      throw new Error("Validation output has a project without a name.");
    }
    if (!Array.isArray(project.items)) throw new Error(`Validation output for ${project.name} has no items list.`);
    if (project.items.some((item) => !item || typeof item !== "object" || typeof item.type !== "string")) {
      throw new Error(`Validation output for ${project.name} has a malformed finding.`);
    }
  }
  return report;
}

function summarize(report, ctx, localFindings = []) {
  const buckets = {
    errors: new Map(),
    warnings: new Map(),
    vanilla: new Map(),
    noise: new Map(),
    marketplace: new Map(),
    recommendations: new Map(),
  };

  const groups = [...(report.projects ?? []).map((p) => p.items ?? []), localFindings];
  for (const items of groups) {
    for (const item of items) {
      let bucket;
      let noiseReason;
      // "Found N errors in X check" lines only repeat the individual findings that follow them.
      if (item.type === "testFail" && /^Found \d+ \w+ in /.test(item.message ?? "")) continue;
      // In a marketplace run, Marketplace findings are the point, so they stay errors.
      const marketplace = ctx.suite === "marketplace" ? undefined : marketplaceRule(item);
      if (marketplace) bucket = "marketplace";
      else if (ERROR_TYPES.has(item.type)) bucket = "errors";
      else if (item.type === "warning") bucket = "warnings";
      else if (item.type === "recommendation") bucket = "recommendations";
      else continue;

      if (bucket === "warnings" && isVanillaReference(item)) {
        bucket = "vanilla";
      } else if (bucket === "warnings") {
        const noise = LIKELY_NOISE.find((n) => n.test(item, ctx));
        if (noise) {
          bucket = "noise";
          noiseReason = noise.reason;
        }
      }

      const detail = typeof item.data === "string" ? item.data : undefined;
      const key = [item.generatorId, item.generatorIndex ?? "", item.message, item.path ?? "", detail ?? ""].join("|");
      const existing = buckets[bucket].get(key);
      if (existing) {
        existing.count++;
      } else {
        buckets[bucket].set(key, {
          generatorId: item.generatorId,
          generatorIndex: item.generatorIndex ?? marketplace?.index,
          cliSeverity: ERROR_TYPES.has(item.type) ? "error" : item.type,
          message: item.message,
          path: item.path,
          detail,
          noiseReason,
          docs: item.generatorId && !item.localCheck ? DOCS_BASE + item.generatorId.toLowerCase() : undefined,
          count: 1,
        });
      }
    }
  }

  const list = (m) => [...m.values()];
  const total = (m) => list(m).reduce((n, i) => n + i.count, 0);
  return {
    projects: (report.projects ?? []).map((p) => p.name),
    incomplete: report.incomplete,
    saved: report.saved,
    counts: {
      errors: total(buckets.errors),
      warnings: total(buckets.warnings),
      vanillaReferences: total(buckets.vanilla),
      likelyNoise: total(buckets.noise),
      marketplaceRelated: total(buckets.marketplace),
      recommendations: total(buckets.recommendations),
    },
    errors: list(buckets.errors),
    warnings: list(buckets.warnings),
    vanillaReferences: list(buckets.vanilla),
    likelyNoise: list(buckets.noise),
    marketplaceRelated: list(buckets.marketplace),
    recommendations: list(buckets.recommendations),
  };
}

function printSection(title, items, { showDocs = true, showReason = false, showSeverity = false } = {}) {
  if (items.length === 0) return;
  console.log(`\n${title}`);
  for (const i of items) {
    const count = i.count > 1 ? ` (x${i.count})` : "";
    const index = i.generatorIndex !== undefined ? `${i.generatorId}${i.generatorIndex}` : i.generatorId;
    console.log(`  [${index}] ${i.message}${count}`);
    if (i.path) console.log(`      file: ${i.path}`);
    if (i.detail) console.log(`      detail: ${i.detail}`);
    if (showReason && i.noiseReason) console.log(`      why it's likely fine: ${i.noiseReason}`);
    if (showSeverity && i.cliSeverity === "error") console.log("      the CLI reports this as an error");
    if (showDocs && i.docs) console.log(`      docs: ${i.docs}`);
  }
}

// Reports a failure the same way every time: exit code 2 and a FAILED result, as JSON with --json.
function fail(opts, error) {
  const message = String(error?.message || error);
  const result = "FAILED - validation didn't run or its output couldn't be read, so don't report success.";
  if (opts.json) {
    console.log(JSON.stringify({ result, error: message }, null, 2));
  } else {
    console.error(message);
    console.log(`RESULT: ${result}`);
  }
  process.exit(2);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || (!opts.folder && !opts.from)) {
    console.log("Usage: node validate-summary.mjs <project-folder> [--json] [--suite <name>]");
    console.log("       node validate-summary.mjs --from <saved-validate-output.json> [--json] [--project <folder>]");
    process.exit(opts.help ? 0 : 2);
  }

  let report;
  try {
    report = opts.from
      ? { ...checkReport(JSON.parse(fs.readFileSync(opts.from, "utf8"))), saved: true }
      : runValidate(path.resolve(opts.folder), opts.suite);
  } catch (e) {
    fail(opts, e);
  }

  const projectFolder = opts.folder ?? opts.project;
  let localFindings = [];
  const notes = [];
  if (projectFolder && report.incomplete) {
    notes.push("Skipped the PACKUUID and PACKDEP checks because validation didn't finish.");
  } else if (projectFolder && report.projects.length > 1) {
    notes.push("Skipped the PACKUUID and PACKDEP checks: this folder holds more than one project. Run the script on each add-on's folder for them.");
  } else if (projectFolder && report.projects.length === 1) {
    try {
      localFindings = checkManifests(path.resolve(projectFolder)).map((f) => ({ ...f, localCheck: true }));
    } catch (e) {
      notes.push(`Skipped the PACKUUID and PACKDEP checks: ${e.message || e}`);
    }
  }
  let summary;
  try {
    summary = summarize(
      report,
      // Block IDs are found by scanning the folder, so they only say which project defines a block
      // when the folder holds one project. Otherwise leave block-as-item warnings where they are.
      {
        blockIds: projectFolder && report.projects.length === 1 ? findBlockIds(path.resolve(projectFolder)) : new Set(),
        suite: opts.suite,
      },
      localFindings
    );
  } catch (e) {
    fail(opts, e);
  }
  summary.notes = notes;
  summary.result = verdict(summary) + (notes.length ? " The PACKUUID and PACKDEP checks didn't run (see NOTE)." : "");

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    const c = summary.counts;
    console.log(
      `Validated ${summary.projects.join(", ") || "(no projects found)"}: ` +
        `${c.errors} error(s), ${c.warnings} warning(s), ${c.vanillaReferences} vanilla reference(s) to check, ` +
        `${c.likelyNoise} likely-noise warning(s), ${c.marketplaceRelated} Marketplace-related finding(s) that can wait, ` +
        `${c.recommendations} recommendation(s)`
    );
    printSection("ERRORS - fix these", summary.errors);
    printSection("WARNINGS - usually real problems (for example, a broken reference)", summary.warnings);
    printSection(
      "VANILLA REFERENCES - expected, but check each minecraft: ID or vanilla texture path is spelled correctly; a typo here is a real bug",
      summary.vanillaReferences,
      { showDocs: false }
    );
    printSection(
      "LIKELY NOISE - Bedrock accepts these; leave them unless the user wants a clean report",
      summary.likelyNoise,
      {
        showDocs: false,
        showReason: true,
      }
    );
    printSection(
      "CAN WAIT (Marketplace-related) - Bedrock loads the pack; fix later only for Marketplace submission or sharing",
      summary.marketplaceRelated,
      { showSeverity: true }
    );
    printSection("RECOMMENDATIONS - optional", summary.recommendations, { showDocs: false });
    if (summary.incomplete) {
      console.log(`\nINCOMPLETE - validation failed for at least one project: ${summary.incomplete.reason}`);
    } else if (summary.projects.length === 0) {
      console.log(
        "\nNo projects were found. Point this at the folder that contains behavior_packs/ and resource_packs/."
      );
    }
    for (const note of summary.notes) console.log(`\nNOTE: ${note}`);
    console.log(`\nRESULT: ${summary.result}`);
  }

  if (summary.incomplete || summary.projects.length === 0) process.exit(2);
  process.exit(summary.counts.errors > 0 ? 1 : 0);
}

main();
