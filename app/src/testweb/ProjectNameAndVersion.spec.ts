/**
 * ProjectNameAndVersion.spec.ts
 *
 * Checks the Name and Version fields of Project Settings end to end: a creator renames a project and
 * bumps its version, goes back to the home page and reopens it, reloads the page and reopens it again,
 * then downloads it as an add-on.
 *
 *   - Name and Title are separate: typing a name doesn't change the title.
 *   - Going Home right after editing doesn't undo the edits: the home page lists the project under its
 *     new name, and Settings still shows the new name and version.
 *   - The edits save themselves (no Save click) and are still there after a full page reload.
 *   - The downloaded .mcaddon is named after the project's name, and its pack manifests carry the new
 *     version in `header.version` (and in the behavior pack's dependency on the resource pack) and the
 *     title in `header.name`.
 */

import { test, expect, ConsoleMessage, Page } from "@playwright/test";
import { promises as fs } from "fs";
import JSZip from "jszip";
import {
  getTemplateCreateButton,
  preferBrowserStorageInProjectDialog,
  processMessage,
  selectEditMode,
  waitForEditorReady,
} from "./WebTestUtilities";

const DIR = "debugoutput/screenshots/project-name-and-version";

const originalTitle = "name_version_proj";
const newName = "Renamed Pack";

function nameInput(page: Page) {
  return page.locator('input[aria-labelledby="ppe-namelabel"]');
}

function titleInput(page: Page) {
  return page.locator('input[aria-labelledby="ppe-titlelabel"]');
}

function versionInput(page: Page, part: "major" | "minor" | "patch") {
  return page.locator(".ppe-versionInputs input").nth(part === "major" ? 0 : part === "minor" ? 1 : 2);
}

async function openProjectSettings(page: Page) {
  const projectSettings = page.locator("text=/^Project Settings$/").first();
  await expect(projectSettings).toBeVisible({ timeout: 10000 });
  await projectSettings.click();
  await expect(nameInput(page)).toBeVisible({ timeout: 10000 });
}

/** Opens the project from the home page's project list, where it should be listed under its new name. */
async function openFromHome(page: Page) {
  const projectEntry = page.getByText(newName, { exact: true }).first();
  await expect(projectEntry, "The home page should list the project under its new name").toBeVisible({
    timeout: 30000,
  });
  await projectEntry.click();
  expect(await waitForEditorReady(page, 60000)).toBe(true);
  expect(await selectEditMode(page)).toBe(true);
}

/**
 * Returns how many files saved in the browser's IndexedDB have a key matching `keyPattern` and text matching
 * `textPattern`, so a test can wait for edits to be saved before it reloads the page.
 */
async function countSavedFiles(page: Page, keyPattern: RegExp, textPattern: RegExp): Promise<number> {
  return await page.evaluate(
    async ({ keySource, textSource }) => {
      const keyRegex = new RegExp(keySource, "i");
      const textRegex = new RegExp(textSource);
      let count = 0;

      for (const dbInfo of (await indexedDB.databases()) ?? []) {
        if (!dbInfo.name) {
          continue;
        }

        const db: IDBDatabase = await new Promise((resolve, reject) => {
          const request = indexedDB.open(dbInfo.name!, dbInfo.version);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });

        for (const storeName of Array.from(db.objectStoreNames)) {
          const store = db.transaction(storeName, "readonly").objectStore(storeName);
          const keys: IDBValidKey[] = await new Promise((resolve) => {
            const request = store.getAllKeys();
            request.onsuccess = () => resolve(request.result);
          });

          for (const key of keys) {
            if (!keyRegex.test(String(key))) {
              continue;
            }

            const value: unknown = await new Promise((resolve) => {
              const request = store.get(key);
              request.onsuccess = () => resolve(request.result);
            });

            if (typeof value === "string" && textRegex.test(value)) {
              count++;
            }
          }
        }

        db.close();
      }

      return count;
    },
    { keySource: keyPattern.source, textSource: textPattern.source }
  );
}

async function expectEditedSettings(page: Page) {
  await openProjectSettings(page);
  await expect(nameInput(page)).toHaveValue(newName);
  await expect(titleInput(page)).toHaveValue(originalTitle);
  await expect(versionInput(page, "major")).toHaveValue("2");
  await expect(versionInput(page, "minor")).toHaveValue("3");
  await expect(versionInput(page, "patch")).toHaveValue("4");
}

test.describe("Project Settings name and version @focused", () => {
  const consoleErrors: { url: string; error: string }[] = [];
  const consoleWarnings: { url: string; error: string }[] = [];

  test.beforeEach(async ({ page }) => {
    consoleErrors.length = 0;
    consoleWarnings.length = 0;
    page.on("console", (msg: ConsoleMessage) => {
      processMessage(msg, page, consoleErrors, consoleWarnings);
    });
  });

  test("a renamed, re-versioned project keeps its settings after reopening and exports them", async ({ page }) => {
    test.setTimeout(240000);

    await page.goto("/");
    await page.locator("#root > *").first().waitFor({ state: "attached", timeout: 15000 });

    const createNew = getTemplateCreateButton(page, "addonStarter");
    await expect(createNew).toBeVisible({ timeout: 30000 });
    await createNew.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Title").fill(originalTitle);
    await dialog.getByLabel("Creator Name").fill("name_version_creator");
    await preferBrowserStorageInProjectDialog(page);
    await dialog.getByTestId("submit-button").click();
    await expect(dialog).toBeHidden();
    expect(await waitForEditorReady(page, 60000)).toBe(true);
    expect(await selectEditMode(page)).toBe(true);

    await openProjectSettings(page);
    await nameInput(page).fill(newName);
    await versionInput(page, "major").fill("2");
    await versionInput(page, "minor").fill("3");
    await versionInput(page, "patch").fill("4");

    await expect(nameInput(page)).toHaveValue(newName);
    await expect(titleInput(page)).toHaveValue(originalTitle);

    // straight back Home without waiting for the edits to save; the project list reads every project's settings
    await page.getByRole("button", { name: /home/i }).first().click();
    await openFromHome(page);
    await expectEditedSettings(page);
    await page.screenshot({ path: `${DIR}/01-settings-after-home.png` });

    // the edits save themselves: wait for the settings and both pack manifests to reach browser storage, then reload
    await expect
      .poll(() => countSavedFiles(page, /\.json$/, /"name":\s*"Renamed Pack"/), { timeout: 15000 })
      .toBeGreaterThan(0);
    await expect
      .poll(() => countSavedFiles(page, /manifest\.json$/, /"version":\s*\[\s*2,\s*3,\s*4\s*\]/), {
        timeout: 15000,
      })
      .toBeGreaterThanOrEqual(2);

    await page.goto("/", { waitUntil: "load" });
    await openFromHome(page);
    await expectEditedSettings(page);
    await page.screenshot({ path: `${DIR}/02-settings-after-reload.png` });

    await page
      .getByRole("treeitem", { name: /Dashboard/i })
      .first()
      .click();
    const exportAddonButton = page
      .locator("button")
      .filter({ hasText: /Download \.mcaddon/i })
      .first();
    await expect(exportAddonButton).toBeVisible({ timeout: 15000 });

    const downloadPromise = page.waitForEvent("download");
    await exportAddonButton.click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(newName + ".mcaddon");

    const zip = await JSZip.loadAsync(await fs.readFile(await download.path()));
    const manifestPaths = Object.keys(zip.files).filter((entry) => /^[^/]+\/manifest\.json$/.test(entry));
    expect(manifestPaths.length).toBe(2);

    for (const manifestPath of manifestPaths) {
      const manifest = JSON.parse(await zip.file(manifestPath)!.async("string"));
      expect(manifest.header.version, manifestPath + " header.version").toEqual([2, 3, 4]);
      expect(manifest.header.name, manifestPath + " header.name").toBe(originalTitle);

      for (const dependency of manifest.dependencies ?? []) {
        if (dependency.uuid) {
          expect(dependency.version, manifestPath + " dependency on the other pack").toEqual([2, 3, 4]);
        }
      }
    }

    expect(consoleErrors).toEqual([]);
  });
});
