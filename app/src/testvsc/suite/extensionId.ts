import * as vscode from "vscode";

// The internal manifest is named mctools-int-vsc; the externalized public build is mctools-vsc.
export const EXTENSION_IDS = ["mojang-studios.mctools-vsc", "mojang-studios.mctools-int-vsc"];

export function getCreatorToolsExtension(): vscode.Extension<unknown> | undefined {
  for (const id of EXTENSION_IDS) {
    const ext = vscode.extensions.getExtension(id);
    if (ext) {
      return ext;
    }
  }
  return undefined;
}
