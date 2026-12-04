import { test, expect, ConsoleMessage } from "@playwright/test";
import { promises as fs } from "fs";
import JSZip from "jszip";
import {
  fillRequiredProjectDialogFields,
  getTemplateCreateButton,
  preferBrowserStorageInProjectDialog,
  processMessage,
  selectEditMode,
  waitForEditorReady,
} from "./WebTestUtilities";

test.describe("MCTools Web Editor - Download and Export Tests @focused", () => {
  const consoleErrors: { url: string; error: string }[] = [];
  const consoleWarnings: { url: string; error: string }[] = [];

  function getDashboardAddonExportButton(page: Parameters<typeof selectEditMode>[0]) {
    return page
      .locator("button")
      .filter({ hasText: /Download \.mcaddon/i })
      .first();
  }

  test.beforeEach(async ({ page }) => {
    consoleErrors.length = 0;
    consoleWarnings.length = 0;

    await page.goto("/");
    await page.locator("#root > *").first().waitFor({ state: "attached", timeout: 15000 });

    page.on("console", (msg: ConsoleMessage) => {
      processMessage(msg, page, consoleErrors, consoleWarnings);
    });
  });

  test("should identify and test file upload functionality", async ({ page }) => {
    // Look for the file upload area mentioned in the body text
    const uploadText = page.locator("text=/Upload a zip/i");
    const fileInputs = page.locator('input[type="file"]');

    await page.screenshot({ path: "debugoutput/screenshots/upload-functionality.png", fullPage: true });

    if ((await uploadText.count()) > 0) {
      await expect(uploadText).toBeVisible();
      console.log("Found upload text");
    }

    if ((await fileInputs.count()) > 0) {
      console.log(`Found ${await fileInputs.count()} file inputs`);
      const firstFileInput = fileInputs.first();
      await expect(firstFileInput).toBeAttached();
    }

    expect(consoleErrors.length).toBeLessThanOrEqual(0);
    // Allow MUI focus trap warnings ("Body element does not contain trap zone element")
    const nonMuiWarnings = consoleWarnings.filter(
      (w) => !w.error.includes("Body element does not contain trap zone element")
    );
    expect(nonMuiWarnings.length).toBeLessThanOrEqual(0);
  });

  test("should test project creation and editor access", async ({ page }) => {
    // Use the correct workflow to create project and access editor
    const addOnStarterNewButton = page.getByRole("button", { name: "Create New" }).first();

    if ((await addOnStarterNewButton.count()) > 0) {
      await expect(addOnStarterNewButton).toBeVisible();
      console.log("Add-On Starter New button found and visible");

      // Click to create project
      await addOnStarterNewButton.click();
      await expect(page.locator(".MuiDialog-root, dialog, [role='dialog']").first()).toBeVisible({ timeout: 5000 });

      // Handle project creation dialog
      const okButton = await page.getByTestId("submit-button").first();
      if ((await okButton.count()) > 0) {
        await preferBrowserStorageInProjectDialog(page);
        await fillRequiredProjectDialogFields(page);
        await okButton.click();
        expect(await waitForEditorReady(page, 60000)).toBe(true);

        // Select Focused mode to dismiss welcome panel and hide Inspector
        expect(await selectEditMode(page)).toBe(true);

        // Verify we're in the editor
        const editorToolbar = page.locator("button:has-text('Save')").or(page.locator("button:has-text('View')"));
        if ((await editorToolbar.count()) > 0) {
          console.log("Successfully entered editor interface");
          await expect(editorToolbar.first()).toBeVisible();
        }
      }
    }

    // Also verify other new/create buttons exist on the homepage
    const allNewButtons = page.locator("button:has-text('New')");
    if ((await allNewButtons.count()) > 0) {
      console.log(`Found ${await allNewButtons.count()} New buttons for project creation`);
    }

    expect(consoleErrors.length).toBeLessThanOrEqual(0);
    // Allow MUI focus trap warnings ("Body element does not contain trap zone element")
    const nonMuiWarnings2 = consoleWarnings.filter(
      (w) => !w.error.includes("Body element does not contain trap zone element")
    );
    expect(nonMuiWarnings2.length).toBeLessThanOrEqual(0);
  });

  test("should test download functionality from within editor context", async ({ page }) => {
    const createNew = getTemplateCreateButton(page, "addonStarter");
    await expect(createNew).toBeVisible({ timeout: 30000 });
    await createNew.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Title").fill("automated_test_proj");
    await dialog.getByLabel("Creator Name").fill("automated_test_creator");

    // Folder Name sits under Advanced Options.
    await dialog.getByText("Advanced Options").click();
    await dialog.getByLabel("Folder Name").fill("automated_test_sn");
    await dialog.getByLabel("Description").fill("automated_test_desc");

    await preferBrowserStorageInProjectDialog(page);
    await dialog.getByTestId("submit-button").click();
    await expect(dialog).toBeHidden();
    expect(await waitForEditorReady(page, 60000)).toBe(true);
    expect(await selectEditMode(page)).toBe(true);

    const exportAddonButton = getDashboardAddonExportButton(page);
    await expect(exportAddonButton).toBeVisible();

    const downloadPromise = page.waitForEvent("download");
    await exportAddonButton.click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("automated_test_proj.mcaddon");

    // The add-on holds the built packs, each folder with its manifest at the top: one behavior
    // pack and one resource pack. A zip of the raw project folder would have behavior_packs/,
    // package.json and .ts sources instead.
    const zip = await JSZip.loadAsync(await fs.readFile(await download.path()));
    const entries = Object.keys(zip.files);
    expect(entries).not.toContainEqual(expect.stringMatching(/(^|\/)(package\.json|behavior_packs\/)|\.ts$/));

    const manifestPaths = entries.filter((entry) => /^[^/]+\/manifest\.json$/.test(entry));
    const packModuleTypes: string[][] = [];
    for (const manifestPath of manifestPaths) {
      const manifest = JSON.parse(await zip.file(manifestPath)!.async("string"));
      packModuleTypes.push(manifest.modules.map((module: { type: string }) => module.type).sort());
    }
    expect(packModuleTypes.sort()).toEqual([["data", "script"], ["resources"]]);

    expect(consoleErrors.length).toBeLessThanOrEqual(0);
    // Allow MUI focus trap warnings, and the script package check's warning on runners that
    // can't reach registry.npmjs.org.
    const nonMuiWarnings3 = consoleWarnings.filter(
      (w) =>
        !w.error.includes("Body element does not contain trap zone element") &&
        !w.error.includes("Latest script package checks are unavailable")
    );
    expect(nonMuiWarnings3.length).toBeLessThanOrEqual(0);
  });

  test("should test navigation to different sections", async ({ page }) => {
    // Test navigation to different parts of the application
    const toolsHeading = page.getByRole("heading", { name: /Advanced tools and examples/i }).first();
    const toolsToggle = page.getByRole("button", { name: /advanced tools/i }).first();
    const docsLink = page.locator("text=/Docs/i");

    // Test Tools section - just verify it exists
    if ((await toolsHeading.count()) > 0) {
      await expect(toolsHeading).toBeVisible();
      console.log("Advanced tools heading found");
    } else if ((await toolsToggle.count()) > 0) {
      await expect(toolsToggle).toBeVisible();
      console.log("Advanced tools toggle found");
    }

    // Test documentation link (external) - just verify it exists
    if ((await docsLink.count()) > 0) {
      const firstDocsLink = docsLink.first();
      if (await firstDocsLink.isVisible()) {
        const href = await firstDocsLink.getAttribute("href");
        console.log(`Docs link points to: ${href}`);
        expect(href).toBeTruthy();
      }
    }

    expect(consoleErrors.length).toBeLessThanOrEqual(0);
    // Allow MUI focus trap warnings ("Body element does not contain trap zone element")
    const nonMuiWarnings4 = consoleWarnings.filter(
      (w) => !w.error.includes("Body element does not contain trap zone element")
    );
    expect(nonMuiWarnings4.length).toBeLessThanOrEqual(0);
  });
});
