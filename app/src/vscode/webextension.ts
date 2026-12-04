import ExtensionManager from "./ExtensionManager";
import * as vscode from "vscode";
import { registerPackSchemaRegistry } from "./PackSchemaRegistry";

const _em = new ExtensionManager(true);

export function activate(context: vscode.ExtensionContext) {
  _em.activate(context);

  // The manifest shared with the desktop build contributes the registry URI, so the browser must serve it too.
  registerPackSchemaRegistry(context);
}

export function deactivate() {
  _em.deactivate();
}
