// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Checks that the Bedrock language server starts inside real VS Code and serves
 * diagnostics, hover, completion, and reference lookups for a .mcfunction file, and that
 * rename and folder moves behave in an indexed pack, where the client, the server, and the
 * file watcher all take part. The unit tests cover the language service in-process; this
 * covers the client/server wiring.
 */

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { EXTENSION_IDS, getCreatorToolsExtension } from "./extensionId";
import { LSP_FIXTURE } from "./lspFixture";

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs: number
): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = await probe();
    if (result !== undefined) {
      return result;
    }
    await wait(250);
  }
  return undefined;
}

function hoverText(hovers: vscode.Hover[] | undefined): string {
  return (hovers ?? [])
    .flatMap((h) => h.contents)
    .map((c) => (typeof c === "string" ? c : c.value))
    .join("\n");
}

describe("Bedrock language server (real VS Code)", function () {
  this.timeout(60000);

  let tempDir: string;
  let fileUri: vscode.Uri;

  before(async () => {
    const ext = getCreatorToolsExtension();
    assert.ok(ext, `Extension (${EXTENSION_IDS.join(" or ")}) not found. Did vscdevbuild run?`);
    await ext!.activate();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mct-lsp-"));
    const functionsDir = path.join(tempDir, "functions");
    fs.mkdirSync(functionsDir);
    const filePath = path.join(functionsDir, "check.mcfunction");
    fs.writeFileSync(filePath, "say hello\nnotarealcommand foo\n\n");
    fileUri = vscode.Uri.file(filePath);

    const doc = await vscode.workspace.openTextDocument(fileUri);
    await vscode.window.showTextDocument(doc);
    assert.strictEqual(doc.languageId, "mcfunction");
  });

  after(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    // VS Code releases its watch on a closed editor's file asynchronously, so on Windows the
    // folder can briefly report ENOTEMPTY.
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it("reports an unknown command as a problem", async () => {
    const diagnostic = await waitFor(
      () => vscode.languages.getDiagnostics(fileUri).find((d) => d.range.start.line === 1),
      30000
    );
    assert.ok(diagnostic, "No diagnostic for the unknown command on line 2");
    assert.strictEqual(diagnostic!.severity, vscode.DiagnosticSeverity.Error);
    assert.ok(
      !vscode.languages.getDiagnostics(fileUri).some((d) => d.range.start.line === 0),
      "Valid 'say' command was reported as a problem"
    );
  });

  it("shows hover help for a command", async () => {
    const text = await waitFor(async () => {
      const value = hoverText(
        await vscode.commands.executeCommand<vscode.Hover[]>(
          "vscode.executeHoverProvider",
          fileUri,
          new vscode.Position(0, 1)
        )
      );
      return value.length > 0 ? value : undefined;
    }, 10000);
    assert.ok(text && /say/i.test(text), `Unexpected hover: ${text}`);
  });

  it("completes command names", async () => {
    const list = await vscode.commands.executeCommand<vscode.CompletionList>(
      "vscode.executeCompletionItemProvider",
      fileUri,
      new vscode.Position(2, 0)
    );
    const labels = list.items.map((i) => (typeof i.label === "string" ? i.label : i.label.label));
    for (const expected of ["say", "give", "execute"]) {
      assert.ok(labels.includes(expected), `Missing completion '${expected}' in ${labels.length} items`);
    }
  });

  it("looks up Bedrock reference data", async () => {
    const result = await vscode.commands.executeCommand<{ found: boolean; markdown: string } | undefined>(
      "mctools.lookupReferenceData",
      "execute",
      "command"
    );
    assert.ok(result?.found, "Reference lookup for 'execute' was not found");
    assert.ok(result!.markdown.includes("execute"));
  });
});

describe("Bedrock language server in an indexed pack (real VS Code)", function () {
  this.timeout(90000);

  const FUNCTION_NOT_FOUND = "FUNCTION_NOT_FOUND";
  const fixtureUri = (relativePath: string) =>
    vscode.Uri.file(path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, relativePath));
  const callerUri = () => fixtureUri(LSP_FIXTURE.caller);
  const scriptUri = () => fixtureUri(LSP_FIXTURE.script);

  const notFoundLines = () =>
    vscode.languages
      .getDiagnostics(callerUri())
      .filter((d) => d.code === FUNCTION_NOT_FOUND)
      .map((d) => d.range.start.line);

  before(async () => {
    const ext = getCreatorToolsExtension();
    assert.ok(ext, `Extension (${EXTENSION_IDS.join(" or ")}) not found. Did vscdevbuild run?`);
    await ext!.activate();
    assert.ok(vscode.workspace.workspaceFolders?.length, "The test run opens a workspace folder");

    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(callerUri()));
    // runTest.ts wrote the pack before VS Code started; once it's indexed, only other/moved is missing.
    const ready = await waitFor(() => (notFoundLines().join() === "2" ? true : undefined), 45000);
    assert.ok(ready, `The fixture pack wasn't indexed: functions reported missing on lines ${notFoundLines()}`);
  });

  after(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  });

  /** Requests a rename of "greet" from its caller; undefined when the rename returned nothing. */
  const renameGreet = async (): Promise<vscode.WorkspaceEdit | undefined> => {
    try {
      return await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
        "vscode.executeDocumentRenameProvider",
        callerUri(),
        new vscode.Position(0, "function g".length),
        "welcome"
      );
    } catch {
      // VS Code reports a rename that returned nothing as an error.
      return undefined;
    }
  };

  const scriptEditAt = (edit: vscode.WorkspaceEdit | undefined, document: vscode.TextDocument) => {
    const [scriptEdit] = edit?.get(scriptUri()) ?? [];
    return scriptEdit && { line: scriptEdit.range.start.line, text: document.getText(scriptEdit.range) };
  };

  it("refuses to rename into a script with unsaved changes, and renames it at the right place once saved", async () => {
    // The same rename succeeds before the script is edited and after it's saved, so refusing it in between is the
    // unsaved script's doing, not a provider failure.
    const script = await vscode.workspace.openTextDocument(scriptUri());
    assert.deepStrictEqual(scriptEditAt(await renameGreet(), script), { line: 2, text: "greet" }, "Saved script");

    const editor = await vscode.window.showTextDocument(script);
    try {
      // The client doesn't sync scripts to the server, which reads them from disk, so this line moves the call.
      assert.ok(await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), "// unsaved\n")));
      const refused = await renameGreet();
      assert.ok(!refused || refused.size === 0, "Rename returned edits computed from the saved script");

      assert.ok(await script.save());
      assert.deepStrictEqual(scriptEditAt(await renameGreet(), script), { line: 3, text: "greet" }, "Script saved");
    } finally {
      if (script.isDirty) {
        await vscode.window.showTextDocument(script);
        await vscode.commands.executeCommand("workbench.action.files.revert");
      }
    }
  });

  it("updates definitions when a folder of functions is moved outside the editor", async () => {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(callerUri()));
    // A move done by another tool can reach the watcher only as events for the folders.
    fs.renameSync(fixtureUri(LSP_FIXTURE.movedFolder).fsPath, fixtureUri(LSP_FIXTURE.movedFolderTarget).fsPath);

    const moved = await waitFor(() => (notFoundLines().join() === "1" ? true : undefined), 30000);
    assert.ok(
      moved,
      `After the move, functions reported missing on lines ${notFoundLines()}; expected only sub/moved (line 1)`
    );
  });
});
