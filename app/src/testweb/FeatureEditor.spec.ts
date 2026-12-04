/**
 * Checks that picking "Feature Rule" in the Content Wizard opens the new item in the
 * Feature Editor (the tree/diagram pipeline view), not the raw JSON editor.
 *
 * The test waits only for UI conditions. The Feature Editor shows a "Loading feature
 * pipeline..." placeholder until the project's item relations are processed; its toolbar
 * renders only after that, so the toolbar is the signal that the editor has loaded.
 */

import { test, expect, ConsoleMessage } from "@playwright/test";
import { processMessage, enterEditor } from "./WebTestUtilities";

// Relation processing behind the loading placeholder can take this long on a cold CI runner.
const FEATURE_PIPELINE_LOAD_TIMEOUT_MS = 30000;

test.describe("MCTools Web Editor - Feature Editor Tests @focused", () => {
  const consoleErrors: { url: string; error: string }[] = [];
  const consoleWarnings: { url: string; error: string }[] = [];

  test.beforeEach(async ({ page }) => {
    consoleErrors.length = 0;
    consoleWarnings.length = 0;

    page.on("console", (msg: ConsoleMessage) => {
      processMessage(msg, page, consoleErrors, consoleWarnings);
    });
  });

  test("should display feature editor when creating a feature rule", async ({ page }) => {
    expect(await enterEditor(page, { editMode: "focused" })).toBe(true);

    await page.getByRole("button", { name: "Add new content" }).click();

    const wizard = page.locator(".cwiz-launcher");
    await expect(wizard).toBeVisible();

    await wizard
      .locator(".cwiz-section-item")
      .filter({ has: page.getByText("Feature Rule", { exact: true }) })
      .click();

    const nameDialog = page.getByRole("dialog", { name: /^Add new .*feature rule$/i });
    await expect(nameDialog).toBeVisible();
    await nameDialog.getByRole("button", { name: "Add", exact: true }).click();
    await expect(nameDialog).toBeHidden();

    const featureEditorToolbar = page.locator(".fe-toolBarArea");
    await expect(featureEditorToolbar).toBeVisible({ timeout: FEATURE_PIPELINE_LOAD_TIMEOUT_MS });
    await expect(featureEditorToolbar.getByRole("button", { name: "Tree", exact: true })).toBeVisible();
    await expect(featureEditorToolbar.getByRole("button", { name: "Diagram", exact: true })).toBeVisible();
    await expect(page.locator(".fe-contentArea").getByText("Feature Rule", { exact: true }).first()).toBeVisible();
    await expect(page.locator(".monaco-editor")).toHaveCount(0);

    expect(consoleErrors.length).toBeLessThanOrEqual(10);
  });
});
