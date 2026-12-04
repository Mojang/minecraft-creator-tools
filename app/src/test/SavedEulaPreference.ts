// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Reads and seeds the Minecraft EULA acceptance that the CLI saves in a test data folder, through LocalEnvironment,
 * the same code the CLI uses, so the file and the preference name always match what the CLI writes. Reading it
 * directly saves a CLI start that `eula --status --json` would cost; that command's output has its own tests.
 *
 * A run that must not accept the EULA starts from saveEulaNotAccepted(), and savedEulaAcceptance() throws when
 * nothing is saved. So a "not accepted" check can't pass because it read a file or preference the CLI no longer
 * uses. The accepting cases in `cliYesFlagEulaConsent` start from no saved preferences and read back "accepted" here:
 * they're the control that shows the CLI saves where this reads.
 */
import LocalEnvironment from "../local/LocalEnvironment";
import { DATA_DIR_ENV, setEnvironmentVariable } from "./TestDataDir";

/** A LocalEnvironment for `dataDir`. LocalEnvironment resolves its folders from MCTOOLS_DATA_DIR when it's created. */
function localEnvironmentFor(dataDir: string): LocalEnvironment {
  const previous = process.env[DATA_DIR_ENV];
  setEnvironmentVariable(process.env, DATA_DIR_ENV, dataDir);
  try {
    return new LocalEnvironment(false);
  } finally {
    setEnvironmentVariable(process.env, DATA_DIR_ENV, previous);
  }
}

/** Saves "not accepted" in `dataDir`, so a run that mustn't accept the EULA leaves a preference to read back. */
export async function saveEulaNotAccepted(dataDir: string): Promise<void> {
  const localEnv = localEnvironmentFor(dataDir);
  await localEnv.load();
  localEnv.iAgreeToTheMinecraftEndUserLicenseAgreementAndPrivacyStatementAtMinecraftDotNetSlashEula = false;
  await localEnv.save();
}

/**
 * The EULA acceptance saved in `dataDir`, as the CLI loads it. The environment variable doesn't count. Throws when no
 * acceptance or refusal is saved.
 */
export async function savedEulaAcceptance(dataDir: string): Promise<boolean> {
  const localEnv = localEnvironmentFor(dataDir);
  await localEnv.load();
  const accepted = localEnv.iAgreeToTheMinecraftEndUserLicenseAgreementAndPrivacyStatementAtMinecraftDotNetSlashEula;
  if (accepted === undefined) {
    throw new Error(`No EULA acceptance or refusal is saved in ${dataDir}.`);
  }

  return accepted;
}
