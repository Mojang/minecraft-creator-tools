import type * as MonacoType from "monaco-editor";
import IFile from "../../storage/IFile";
import StorageUtilities from "../../storage/StorageUtilities";

/**
 * Emits JavaScript for a project TypeScript file with Monaco's TypeScript worker.
 *
 * The worker compiles only files that have a Monaco model; `getEmitOutput` throws
 * "Could not find source file" for any other URI. A scripts folder can list a `.ts`
 * file with no content (for example, an entry left behind after a rename), and the
 * file's path can change while its model loads, so callers can't assume a model
 * exists. Each attempt checks the file still has source at the same path, creates its
 * model if it's missing (or refreshes a model no editor shows if it holds other text),
 * and the emit is retried once if the worker fails or doesn't answer. It never compiles
 * a model an editor shows with text that isn't the file's, and drops the output if the
 * model changed while the worker compiled it: models are keyed by path, so the model can
 * also serve another project's file at the same path, or another file whose name maps to
 * the same URI. A caller can cancel the emit; once cancelled it changes no model. It
 * returns a status instead of throwing, so a failed emit can't become an unhandled
 * rejection.
 *
 * The time limit matters because Monaco never settles requests to a worker it stops
 * (it restarts the TypeScript worker when compiler options change).
 */

export type TypeScriptEmitMonaco = Pick<typeof MonacoType, "Uri" | "editor" | "languages">;

export enum TypeScriptEmitStatus {
  /** JavaScript was emitted. */
  emitted,
  /** The worker compiled the file but emitted nothing, as for a declaration (`.d.ts`) file. */
  noOutput,
  /** The file has no text content to compile. */
  noSource,
  /** The file was renamed or moved before the emit could finish. */
  moved,
  /** The model holds other text, or changed while compiling, so the output might not match the file. */
  outOfSync,
  /** The caller cancelled the emit. */
  cancelled,
  /** The worker failed, so the file's compiled JavaScript wasn't updated. */
  failed,
}

export interface ITypeScriptEmitResult {
  status: TypeScriptEmitStatus;
  javaScript?: string;
  error?: string;
  /** The model URI that was compiled. */
  sourceUri?: string;
  /** The file text that was compiled. */
  source?: string;
}

const EMIT_ATTEMPTS = 2;

/** How long one emit attempt may take, including a cold worker start on a slow device. */
export const DEFAULT_EMIT_TIMEOUT_MS = 30000;

/** The Monaco model URI for a project script file. Spaces become `__` so the URI stays readable. */
export function getMonacoUriForFile(file: IFile): string {
  let baseUri = "file://fs" + StorageUtilities.ensureStartsWithDelimiter(file.storageRelativePath);

  baseUri = baseUri.replace(/ /gi, "__");

  return encodeURI(baseUri);
}

export interface ITypeScriptEmitOptions {
  timeoutMs?: number;
  /** Checked before each attempt changes a model, and after each answer. */
  isCancelled?: () => boolean;
}

export async function emitTypeScriptFile(
  monaco: TypeScriptEmitMonaco,
  file: IFile,
  options?: ITypeScriptEmitOptions
): Promise<ITypeScriptEmitResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_EMIT_TIMEOUT_MS;
  const isCancelled = options?.isCancelled ?? (() => false);

  try {
    if (!file.isContentLoaded) {
      await file.loadContent();
    }
  } catch (e: any) {
    return {
      status: TypeScriptEmitStatus.failed,
      error: e?.message ?? String(e),
      sourceUri: getMonacoUriForFile(file),
    };
  }

  // Bound to the path after loading, so a rename while loading uses the new path, and a
  // rename between attempts can't make a retry compile, and report, a different file. The
  // storage path is compared because the URI maps some different names to the same URI.
  const sourcePath = file.storageRelativePath;
  const sourceUri = getMonacoUriForFile(file);
  let error = "";

  for (let attempt = 0; attempt < EMIT_ATTEMPTS; attempt++) {
    if (isCancelled()) {
      return { status: TypeScriptEmitStatus.cancelled, sourceUri };
    }

    if (file.storageRelativePath !== sourcePath) {
      return { status: TypeScriptEmitStatus.moved, sourceUri };
    }

    // Check the file, not an existing model: a model left over from before a rename or delete
    // still holds the old source and would emit stale JavaScript. Read it per attempt, so a
    // retry compiles the current text rather than restoring text a newer edit replaced.
    const source = file.content;

    if (typeof source !== "string") {
      return { status: TypeScriptEmitStatus.noSource, sourceUri };
    }

    try {
      const modelUri = monaco.Uri.parse(sourceUri);
      let model = monaco.editor.getModel(modelUri);

      if (!model) {
        model = monaco.editor.createModel(source, "typescript", modelUri);
      } else if (!model.isAttachedToEditor()) {
        // A retained model for this path can hold an earlier file's text. Compared like
        // getValue() reports text, so an unchanged model isn't reset (which clears its undo).
        if (normalizeText(model.getValue()) !== normalizeText(source)) {
          model.setValue(source);
        }
      } else if (normalizeText(model.getValue()) !== normalizeText(source)) {
        // A model an editor shows is what the creator sees, so it isn't overwritten here.
        return { status: TypeScriptEmitStatus.outOfSync, sourceUri };
      }

      const compiledModel = model;
      const compiledVersion = model.getVersionId();
      const output = await withTimeout(requestEmit(monaco, modelUri), timeoutMs);

      if (isCancelled()) {
        return { status: TypeScriptEmitStatus.cancelled, sourceUri };
      }

      if (monaco.editor.getModel(modelUri) !== compiledModel || compiledModel.getVersionId() !== compiledVersion) {
        return { status: TypeScriptEmitStatus.outOfSync, sourceUri };
      }

      if (output.outputFiles.length === 0) {
        return { status: TypeScriptEmitStatus.noOutput, sourceUri };
      }

      return { status: TypeScriptEmitStatus.emitted, javaScript: output.outputFiles[0].text, sourceUri, source };
    } catch (e: any) {
      // A worker restarted by a compiler-option change can miss a model it hasn't synced yet, or
      // never answer, so the next attempt asks for a freshly synced worker.
      error = e?.message ?? String(e);
    }
  }

  return { status: TypeScriptEmitStatus.failed, error, sourceUri };
}

/** Monaco's `getValue()` leaves out a leading byte order mark and turns every line ending into the model's. */
function normalizeText(text: string) {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

async function requestEmit(monaco: TypeScriptEmitMonaco, modelUri: MonacoType.Uri) {
  const getWorker = await monaco.languages.typescript.getTypeScriptWorker();
  const client = await getWorker(modelUri);

  return client.getEmitOutput(modelUri.toString());
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<never>((resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("The TypeScript compiler didn't respond within " + timeoutMs + " ms.")),
      timeoutMs
    );
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
