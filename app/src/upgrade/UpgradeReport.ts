// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Renders an IUpgradeReport as Markdown for upgrade-report.md, and as a short summary for `mct upgrade`.
 * Findings that need the creator (noEquivalent, blocked, manualReview) come first, then the version
 * raises to playtest, then the changes meant to keep behavior the same.
 */

import {
  ATTENTION_FINDING_KINDS,
  IUpgradeFinding,
  IUpgradeReport,
  UPGRADE_AREAS,
  UpgradeFindingKind,
} from "./UpgradeTypes";

const KIND_HEADINGS: { kind: UpgradeFindingKind; heading: string; intro: string }[] = [
  {
    kind: "noEquivalent",
    heading: "No modern equivalent",
    intro:
      "These use something the target version doesn't support. They were left unchanged; each says what you'd give up and what replaces it.",
  },
  {
    kind: "blocked",
    heading: "Skipped to keep content working",
    intro: "These changes were skipped because they'd change or break content the upgrade leaves alone.",
  },
  {
    kind: "manualReview",
    heading: "Needs your review",
    intro: "These were left unchanged because the upgrade couldn't prove a change keeps them working.",
  },
  {
    kind: "versionRaised",
    heading: "Version raised: playtest these",
    intro:
      "A version that Minecraft uses to decide behavior moved up to the target, so this content can act differently. Playtest it.",
  },
  {
    kind: "compensated",
    heading: "Changed with compensation",
    intro: "The text changed to keep the old behavior as closely as the target allows. Check these in game.",
  },
  {
    kind: "equivalent",
    heading: "Changed (same behavior)",
    intro: "Direct replacements with the same behavior.",
  },
];

const MAX_FINDINGS_PER_KIND = 200;

/** The first line of upgrade-report.md, which marks a file with that name as a previous run's report. */
export const REPORT_MARKDOWN_HEADING = "# Content upgrade report";

function areaTitle(id: string) {
  return UPGRADE_AREAS.find((a) => a.id === id)?.title ?? id;
}

function code(text: string) {
  const single = text.replace(/\r?\n/g, " ⏎ ");
  return single.includes("`") ? "``" + single + "``" : "`" + single + "`";
}

function where(f: IUpgradeFinding) {
  return f.path + (f.line !== undefined ? `:${f.line}` : "") + (f.location ? ` (${f.location})` : "");
}

function formatFinding(f: IUpgradeFinding): string {
  const lines = [`- **${where(f)}** [${areaTitle(f.area)}]: ${f.message}`];
  if (f.before !== undefined) lines.push(`  - Before: ${code(f.before)}`);
  if (f.after !== undefined) lines.push(`  - After: ${code(f.after)}`);
  if (f.suggestion) lines.push(`  - What to do: ${f.suggestion}`);
  return lines.join("\n");
}

const LATEST_LABELS: { [source in IUpgradeReport["target"]["latestSource"]]: string } = {
  online: " (latest stable)",
  fallback: " (the latest stable version Creator Tools could confirm)",
  bundled: " (the latest stable version this Creator Tools knows without the network)",
};

function targetLine(report: IUpgradeReport) {
  const t = report.target;
  return `Minecraft ${t.version}${t.isLatest ? LATEST_LABELS[t.latestSource] : ""}`;
}

/**
 * A short plain-text summary: the target, one line per area, and the first `maxAttention` findings
 * that need the creator. For terminal output; the full detail is in the report.
 */
export function formatReportSummary(report: IUpgradeReport, maxAttention = 20): string[] {
  const lines = [`Target: ${targetLine(report)}`];
  for (const a of report.areas) {
    const c = a.counts;
    lines.push(
      `  ${areaTitle(a.id)}: ${c.equivalent} same behavior, ${c.compensated} compensated, ` +
        `${c.versionRaised} version raised, ${c.manualReview} need review, ${c.noEquivalent} no equivalent, ` +
        `${c.blocked} skipped`
    );
  }
  lines.push(
    `Files ${report.dryRun ? "that would change" : "changed"}: ${report.changedFiles.length} of ${report.fileCount}`
  );
  if (report.minimumClientVersion) {
    lines.push(
      `Players need Minecraft ${report.minimumClientVersion} or later (from pack manifests, item and block ` +
        "format versions, and command blocks in structures; script modules can need more)."
    );
  }

  const attention = report.findings.filter((f) => ATTENTION_FINDING_KINDS.includes(f.kind));
  if (attention.length) {
    lines.push(`Left unchanged, needs your attention (${attention.length}):`);
    for (const f of attention.slice(0, maxAttention)) {
      lines.push(`  - ${where(f)}: ${f.message}`);
      if (f.suggestion) lines.push(`    What to do: ${f.suggestion}`);
    }
    if (attention.length > maxAttention) {
      // A dry run writes no report, so don't point to one.
      lines.push(`  …and ${attention.length - maxAttention} more${report.dryRun ? "" : " in the report"}.`);
    }
  }
  for (const n of report.notes) lines.push(`Note: ${n}`);
  return lines;
}

export function formatReportMarkdown(report: IUpgradeReport): string {
  const out: string[] = [];
  out.push(REPORT_MARKDOWN_HEADING);
  out.push("");
  out.push(`- Target: ${targetLine(report)}`);
  out.push(`- Mode: ${report.dryRun ? "dry run (nothing written)" : "applied to a copy; the input wasn't changed"}`);
  if (report.minimumClientVersion) {
    out.push(
      `- Players need Minecraft ${report.minimumClientVersion} or later to use the upgraded content (from pack ` +
        "manifests, item and block format versions, and command blocks in structures; script modules can need more)."
    );
  }
  if (report.detected.minEngineVersion)
    out.push(`- Lowest pack min_engine_version found: ${report.detected.minEngineVersion}`);
  if (report.detected.baseGameVersion)
    out.push(`- World template base_game_version: ${report.detected.baseGameVersion}`);
  out.push(`- Files changed: ${report.changedFiles.length} of ${report.fileCount}; the rest are copied unchanged.`);
  out.push("");

  out.push("| Area | Same behavior | Compensated | Version raised | Needs review | No equivalent | Skipped |");
  out.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const a of report.areas) {
    const c = a.counts;
    out.push(
      `| ${areaTitle(a.id)} | ${c.equivalent} | ${c.compensated} | ${c.versionRaised} | ${c.manualReview} | ` +
        `${c.noEquivalent} | ${c.blocked} |`
    );
  }
  out.push("");

  for (const { kind, heading, intro } of KIND_HEADINGS) {
    const items = report.findings.filter((f) => f.kind === kind);
    if (!items.length) continue;
    out.push(`## ${heading} (${items.length})`);
    out.push("");
    out.push(intro);
    out.push("");
    for (const f of items.slice(0, MAX_FINDINGS_PER_KIND)) out.push(formatFinding(f));
    if (items.length > MAX_FINDINGS_PER_KIND) {
      out.push(`- …and ${items.length - MAX_FINDINGS_PER_KIND} more (see .mct/upgrade-report.json).`);
    }
    out.push("");
  }

  if (report.notes.length) {
    out.push("## Notes");
    out.push("");
    for (const n of report.notes) out.push(`- ${n}`);
    out.push("");
  }

  if (report.playtestChecklist.length) {
    out.push("## Playtest checklist");
    out.push("");
    for (const item of report.playtestChecklist) out.push(`- [ ] ${item}`);
    out.push("");
  }

  return out.join("\n");
}
