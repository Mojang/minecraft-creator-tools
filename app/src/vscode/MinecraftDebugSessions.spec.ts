// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import {
  decideReloadOnSave,
  IMinecraftDebugSessionsOptions,
  isLoopbackHost,
  isTrackingCompleteAtActivation,
  MinecraftDebugSessions,
  STARTUP_ACTIVATION_WINDOW_MS,
  UNVERIFIED_SESSION_DESCRIPTION,
} from "./MinecraftDebugSessions";

function sessionsOf(configurations: { mode?: string; host?: string }[], options?: IMinecraftDebugSessionsOptions) {
  const sessions = new MinecraftDebugSessions(options);
  configurations.forEach((configuration, i) => sessions.add({ id: String(i), configuration }));
  return sessions;
}

describe("MinecraftDebugSessions", () => {
  it("treats only loopback hosts as this PC", () => {
    for (const host of ["localhost", "LOCALHOST.", "127.1.2.3", "[::1]"]) {
      expect(isLoopbackHost(host), host).to.equal(true);
    }
    for (const host of ["192.168.1.20", "bds.localhost", "127.0.0.256", "::ffff:127.0.0.1"]) {
      expect(isLoopbackHost(host), host).to.equal(false);
    }
  });

  it("reloads on save only when turned on, for a manually saved workspace function", () => {
    const save = {
      enabled: true,
      manualSave: true,
      filePath: "/w/bp/functions/a.MCFUNCTION",
      inWorkspace: true,
      sessions: sessionsOf([{ mode: "connect" }, { host: "127.0.0.1" }]),
    };

    expect(decideReloadOnSave(save)).to.deep.equal({ reload: true });
    expect(decideReloadOnSave({ ...save, enabled: false })).to.include({ reason: "disabled" });
    expect(decideReloadOnSave({ ...save, manualSave: false })).to.include({ reason: "notManualSave" });
    expect(decideReloadOnSave({ ...save, filePath: "/w/bp/scripts/main.js" })).to.include({ reason: "notFunction" });
    expect(decideReloadOnSave({ ...save, inWorkspace: false })).to.include({ reason: "outsideWorkspace" });
    expect(decideReloadOnSave({ ...save, sessions: sessionsOf([]) })).to.include({ reason: "noSession" });

    // Without every session in view, it never reloads on save: in a remote window, after activating while a
    // session was selected or after the window had started (just installed), or once a session turns up that
    // wasn't tracked from its start.
    const remoteWindow = sessionsOf([{ mode: "connect" }], { remoteName: "ssh-remote" });
    expect(remoteWindow.remoteHosts()).to.deep.equal(["localhost (ssh-remote)"]);
    expect(decideReloadOnSave({ ...save, sessions: remoteWindow })).to.include({ reason: "untracked" });
    expect(isTrackingCompleteAtActivation(false, 5_000)).to.equal(true);
    expect(isTrackingCompleteAtActivation(true, 5_000)).to.equal(false);
    expect(isTrackingCompleteAtActivation(false, STARTUP_ACTIVATION_WINDOW_MS + 1)).to.equal(false);
    const late = sessionsOf([{ mode: "connect" }]);
    late.markTrackingIncomplete();
    expect(decideReloadOnSave({ ...save, sessions: late })).to.include({ reason: "untracked" });
  });

  it("never reloads remote sessions on save, and asks once about each run of a listen session", () => {
    const save = { enabled: true, manualSave: true, filePath: "/w/a.mcfunction", inWorkspace: true };

    // The Debugger reloads every attached session, so one remote session stops reload on save, even if the
    // user agreed to reload it with the command.
    const remote = sessionsOf([{ mode: "connect" }, { mode: "connect", host: "bds.example.com" }]);
    remote.confirm(remote.needingConfirmation("command").ids, "command");
    expect(decideReloadOnSave({ ...save, sessions: remote })).to.deep.equal({
      reload: false,
      reason: "remoteSession",
      hosts: ["bds.example.com"],
    });

    // A listen session's game could be anywhere, so it needs the user's agreement first.
    const listen = sessionsOf([{ mode: "listen" }, { mode: "connect" }]);
    const asked = listen.needingConfirmation("save").ids;
    expect(decideReloadOnSave({ ...save, sessions: listen })).to.deep.equal({
      reload: false,
      reason: "needsConfirmation",
      sessions: { ids: asked, descriptions: [UNVERIFIED_SESSION_DESCRIPTION] },
    });
    expect(listen.markAsked(asked)).to.equal(true);
    expect(listen.markAsked(asked)).to.equal(false);

    // Agreeing to one reload from the command isn't agreeing to reload on every save.
    listen.confirm(asked, "command");
    expect(listen.needingConfirmation("command").ids).to.deep.equal([]);
    expect(decideReloadOnSave({ ...save, sessions: listen })).to.include({ reason: "needsConfirmation" });

    // VS Code keeps the ID when it restarts a session: agreement given about the earlier run does nothing,
    // and the earlier run ending late doesn't remove the restarted one.
    listen.add({ id: "0", configuration: { mode: "listen" } });
    expect(listen.confirm(asked, "save")).to.equal(0);
    expect(decideReloadOnSave({ ...save, sessions: listen })).to.include({ reason: "needsConfirmation" });
    listen.deleteLifetime(asked[0]);
    expect(listen.size).to.equal(2);

    listen.confirm(listen.needingConfirmation("save").ids, "save");
    expect(decideReloadOnSave({ ...save, sessions: listen })).to.deep.equal({ reload: true });
  });
});
