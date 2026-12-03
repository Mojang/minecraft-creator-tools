/**
 * CliSplash - What bare `mct` prints in an interactive terminal: the MOJANG STUDIOS wordmark, the
 * product name and tagline, and how to get started.
 *
 * - Only for a terminal (see parseCommandLine in CommandLineHelp.ts). Piped or captured bare `mct`,
 *   as scripts, agents, and tests run it, still prints root help, which lists every command and
 *   the agent skills. `mct help` and `mct --help` always print root help.
 * - MOJANG_WORDMARK was sampled from the official Mojang Studios logo onto a 60x10 pixel grid and
 *   drawn with half blocks (`▀` `▄` `█`), two pixels per cell. It uses the terminal's own foreground
 *   color, so it reads on light and dark themes and without color support. STUDIOS is spaced text,
 *   because at this size it isn't legible as pixels.
 * - Narrower than the wordmark plus its indent, the wordmark is left out rather than wrapped.
 * - Half blocks are East Asian "ambiguous width", as with the creeper in CliLogo.ts.
 */

import { Command } from "commander";
import { IHelpRenderContext, wrap } from "./CommandHelpWriter";

export const CLI_TAGLINE = "Got an idea? Let's craft it.";

// prettier-ignore
export const MOJANG_WORDMARK: readonly string[] = [
  "████████    ▄▄████▄    ███████  ▄▄████   ███████    ▄▄██████",
  "██▀▀██▀▀█▄ ▄██▀▀▀███    ▀▀▀▀██ ▄██▀▀▀▀█▄ ██▀▀▀▀▀█▄ ▄██▀▀▀▀▀▀",
  "██  ██  ██ ██     ██ ▄▄     ██ ██  ▄▄▄██ ██     ██ ██   ▄▄▄▄",
  "██  ▀▀  ██ ▀██▄▄▄███ ▀██▄▄▄▄█▀ ██  ▀▀███ ██     ██ ▀██▄▄▀███",
  "██      ██  ▀▀████▀   ▀▀████   ██     ██ ██     ██  ▀▀█▀  ██",
];

const STUDIOS = "S T U D I O S";
const INDENT = "  ";
const ESC = "\x1b[";
const RESET = `${ESC}0m`;

/** Mojang red (#F0313B) at each color depth; see CliLogo.ts for the depth values. */
function productColor(colorDepth: number): string {
  if (colorDepth >= 24) {
    return "38;2;240;49;59";
  }

  if (colorDepth >= 8) {
    return "38;5;203";
  }

  return colorDepth >= 4 ? "91" : "";
}

export function renderSplash(root: Command, context: IHelpRenderContext): string[] {
  const bold = (text: string, color = "") =>
    context.useColor ? `${ESC}1${color ? ";" + color : ""}m${text}${RESET}` : text;
  const wordmarkWidth = Math.max(...MOJANG_WORDMARK.map((row) => row.length));
  const lines = [""];

  if (context.width >= INDENT.length + wordmarkWidth) {
    const studiosIndent = " ".repeat(Math.floor((wordmarkWidth - STUDIOS.length) / 2));
    lines.push(...MOJANG_WORDMARK.map((row) => INDENT + row), INDENT + studiosIndent + bold(STUDIOS), "");
  }

  const productColorCode = productColor(context.colorDepth);
  lines.push(
    ...wrap(`${context.productName} v${context.version}`, context.width).map((line) => bold(line, productColorCode))
  );
  lines.push(...wrap(CLI_TAGLINE, context.width), "");

  const cli = root.name();
  const steps: [string, string][] = [
    [`${cli} create`, "Start a new add-on"],
    [`${cli} help`, "See all commands"],
  ];
  const labelWidth = Math.max(...steps.map(([command]) => command.length));
  lines.push(bold("GET STARTED"));
  lines.push(...steps.map(([command, description]) => `${INDENT}$ ${command.padEnd(labelWidth)}  ${description}`));

  return lines;
}
