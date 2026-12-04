// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import IFile from "../storage/IFile";
import Storage from "../storage/Storage";
import { loadCreatedFile } from "./CreatedFileLoad";

const path = "/bp/entities/cow.json";

describe("loadCreatedFile", () => {
  const failures: { name: string; prepare: (storage: Storage) => { reload: () => Promise<void> } }[] = [
    {
      name: "ensureFileFromRelativePath",
      prepare: (storage) => {
        storage.rootFolder.ensureFileFromRelativePath = () => Promise.reject(new Error("insert failed"));
        return { reload: async () => {} };
      },
    },
    { name: "reload", prepare: () => ({ reload: () => Promise.reject(new Error("reload failed")) }) },
  ];

  for (const failure of failures) {
    it(`contains a rejected ${failure.name} without announcing or keeping the file`, async () => {
      const storage = new Storage();
      const { reload } = failure.prepare(storage);
      const added: IFile[] = [];

      await loadCreatedFile(storage.rootFolder, path, {
        listDirectoryFiles: async () => undefined,
        reload,
        notifyFileAdded: (file) => added.push(file),
      });

      expect(added).to.deep.equal([]);
      expect(storage.rootFolder.getFolderFromRelativePathLocal("/bp/entities")?.files["cow.json"]).to.equal(undefined);
    });
  }

  it("announces the file exactly once when a later event loads it after a reload failure", async () => {
    const storage = new Storage();
    const added: string[] = [];
    let failReload = true;
    const ops = {
      listDirectoryFiles: async () => undefined,
      reload: async () => {
        if (failReload) {
          throw new Error("reload failed");
        }
      },
      notifyFileAdded: (file: IFile) => added.push(file.storageRelativePath),
    };

    await loadCreatedFile(storage.rootFolder, path, ops);
    failReload = false;
    await loadCreatedFile(storage.rootFolder, path, ops);

    expect(added).to.deep.equal([path]);
  });

  it("loads the files of a folder created as one event, without announcing ones already loaded", async () => {
    const storage = new Storage();
    const root = storage.rootFolder;
    const added: string[] = [];
    const folderFiles = [path, "/bp/entities/pig.json", "/bp/entities/sheep.json"];
    const ops = {
      listDirectoryFiles: async () => undefined as string[] | undefined,
      reload: async () => {},
      notifyFileAdded: (file: IFile) => added.push(file.storageRelativePath),
    };
    await loadCreatedFile(root, path, ops);

    // Like a folder on disk, loading one file reads the whole folder, so its siblings are in the tree before they load.
    const ensure = root.ensureFileFromRelativePath.bind(root);
    root.ensureFileFromRelativePath = async (relativePath: string) => {
      for (const sibling of folderFiles) await ensure(sibling);
      return ensure(relativePath);
    };
    ops.listDirectoryFiles = async () => folderFiles;
    await loadCreatedFile(root, "/bp/entities", ops);

    expect(added).to.deep.equal(folderFiles);
  });
});
