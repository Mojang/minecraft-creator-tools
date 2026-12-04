/**
 * Checks the status area's progress bar: while Check for Problems validates the project,
 * the status bar shows a pickaxe progress bar (`.sa-progressOuter`, role="progressbar"),
 * and it goes away within its 2-second grace period once validation finishes (it used to
 * linger until the 20-second message fade-out).
 *
 * Validation progress only appears in Full mode; Focused mode hides validation activity
 * from the status area. Opening Check for Problems starts validation in the project worker.
 */

import { test, expect, ConsoleMessage } from "@playwright/test";
import { enterEditor, processMessage, waitForInspectorValidationComplete } from "./WebTestUtilities";

test.describe("StatusArea Progress Bar Tests @focused", () => {
  const consoleErrors: { url: string; error: string }[] = [];
  const consoleWarnings: { url: string; error: string }[] = [];

  test.beforeEach(async ({ page }) => {
    consoleErrors.length = 0;
    consoleWarnings.length = 0;

    page.on("console", (msg: ConsoleMessage) => {
      processMessage(msg, page, consoleErrors, consoleWarnings);
    });
  });

  test("should show subtle progress bar during validation", async ({ page }) => {
    expect(await enterEditor(page, { editMode: "full" })).toBe(true);

    const progressBar = page.locator(".sa-progressOuter");

    await page.getByRole("treeitem", { name: "Check for Problems", exact: true }).click();
    await expect(page.locator("h2.pid-title")).toBeVisible();

    // The bar must show while the Inspector is still validating, not only during the grace
    // period afterwards, so match both in one query. Its title follows the worker's steps
    // ("Loading project...", "Running validation..."), so it isn't a stable signal.
    await expect(page.locator('body:has(.pid-validating) .sa-progressOuter[role="progressbar"]')).toBeVisible();
    await page.screenshot({ path: "debugoutput/screenshots/status-area-progress-bar.png", fullPage: true });

    await waitForInspectorValidationComplete(page);
    await expect(progressBar).toBeHidden();
    await page.screenshot({ path: "debugoutput/screenshots/status-area-after-validation.png", fullPage: true });

    expect(consoleErrors.length).toBeLessThanOrEqual(10);
  });
});
