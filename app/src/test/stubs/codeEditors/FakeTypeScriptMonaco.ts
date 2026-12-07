// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { TypeScriptEmitMonaco } from "../../../UX/codeEditors/TypeScriptEmitter";

export interface IFakeTypeScriptMonacoOptions {
  /** How many emits fail, counting from the first. */
  failingEmits?: number;
  workerError?: string;
  /** Emits never answer, like requests to a worker Monaco has stopped. */
  hang?: boolean;
  /** Holds the first emit's answer until this settles; its source is read when the emit starts. */
  firstEmitGate?: Promise<void>;
  /** Called once the first emit has read its source. */
  onFirstEmitStarted?: () => void;
  /** URIs of models shown in an editor. */
  attachedModels?: string[];
}

/**
 * A stand-in for Monaco whose TypeScript worker behaves like the real one: it compiles only
 * files that have a model, and throws "Could not find source file" for any other URI.
 */
export function createFakeTypeScriptMonaco(options?: IFakeTypeScriptMonacoOptions) {
  // Model text by URI; setting text through a model, as an editor would, bumps its version.
  const models = new Map<string, string>();
  const modelObjects = new Map<string, object>();
  const versions = new Map<string, number>();
  let emitCalls = 0;

  const toUri = (value: string) => ({ toString: () => value });
  const toModel = (key: string) => {
    let model = modelObjects.get(key);

    if (!model) {
      model = {
        isAttachedToEditor: () => options?.attachedModels?.includes(key) ?? false,
        getValue: () => models.get(key),
        setValue: (value: string) => {
          models.set(key, value);
          versions.set(key, (versions.get(key) ?? 1) + 1);
        },
        getVersionId: () => versions.get(key) ?? 1,
      };
      modelObjects.set(key, model);
    }

    return model;
  };

  const monaco = {
    Uri: { parse: toUri },
    editor: {
      getModel: (uri: { toString(): string }) => (models.has(uri.toString()) ? toModel(uri.toString()) : null),
      createModel: (value: string, language: string, uri: { toString(): string }) => {
        models.set(uri.toString(), value);
        return toModel(uri.toString());
      },
    },
    languages: {
      typescript: {
        getTypeScriptWorker: async () => async () => ({
          getEmitOutput: async (fileName: string) => {
            const call = ++emitCalls;

            if (options?.hang) {
              return new Promise(() => {});
            }

            const source = models.get(fileName);

            if (call === 1) {
              options?.onFirstEmitStarted?.();
              await options?.firstEmitGate;
            }

            if (call <= (options?.failingEmits ?? 0)) {
              throw new Error(options?.workerError ?? "worker crashed");
            }

            if (source === undefined) {
              throw new Error("Could not find source file: '" + fileName + "'.");
            }

            return { outputFiles: [{ name: fileName.replace(/\.ts$/, ".js"), text: "// emitted\n" + source }] };
          },
        }),
      },
    },
  };

  return {
    monaco: monaco as unknown as TypeScriptEmitMonaco,
    models,
    /** Changes a model's text the way an editor would. */
    editModel: (uri: string, value: string) => (toModel(uri) as { setValue(value: string): void }).setValue(value),
    getEmitCalls: () => emitCalls,
  };
}
