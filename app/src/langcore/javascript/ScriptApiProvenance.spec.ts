// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect } from "chai";
import { analyzeScriptApi } from "./ScriptApiProvenance";
import { scanScript } from "./ScriptCodeScan";

const IMPORT = `import { world, system, Player } from "@minecraft/server";\n`;

describe("ScriptApiProvenance", () => {
  it("accepts only receivers whose every binding traces back to @minecraft/server", () => {
    const cases: [script: string, isApi: boolean][] = [
      [`for (const player of world.getPlayers()) player.addTag("x");`, true],
      [`world.afterEvents.playerSpawn.subscribe((e) => e.player?.addTag("x"));`, true],
      [`system.runInterval(() => world.getAllPlayers().forEach(async (p) => p.addTag("x")));`, true],
      [`function grant(player: Player) { player.addTag("x"); }`, true],
      [`function grant(player) { player.addTag("x"); }`, false],
      [`const player = getPlayer(); player.addTag("x");`, false],
      [`let player = world.getPlayers()[0]; player = new Fake(); player.addTag("x");`, false],
      [`this.player.addTag("x");`, false],
      [`(cond ? world : store).addTag("x");`, false],
      [`try { run(); } catch (world) { world.addTag("x"); }`, false],
      [`for (const p of world.getPlayers()) {} try { run(); } catch ({ p }) { p.addTag("x"); }`, false],
      [`try { run(); } catch (world) {} function grant(player: Player) { player.addTag("x"); }`, true],
      [`const p = world.getPlayers()[0] as Player; p.addTag("x");`, true],
      [`const p = world.getPlayers()[0]\n++count; p.addTag("x");`, true],
      [`const e = world.getPlayers()[0]?.getEntitiesFromViewDirection()?.[0]?.entity; e.addTag("x");`, true],
      // The initializer goes on past the API chain, so its value may be a local object.
      [`const t = world.getPlayers().length ? store : other; t.addTag("x");`, false],
      [`const t = world.getPlayers()[0] ?? store; t.addTag("x");`, false],
      [`const t = world.getPlayers().length as number ? store : other; t.addTag("x");`, false],
      [`const t = world.getPlayers().length\n  !== 0 ? store : other; t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; t = world.getPlayers()[0]\n  ?? store; t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; t ??= store; t.addTag("x");`, false],
      // A default's value can come from the caller or the destructured object instead.
      [`function grant(t = world.getPlayers()[0]) { t.addTag("x"); } grant(store);`, false],
      [`const { t = world.getPlayers()[0] } = local; t.addTag("x");`, false],
      [`const dim = world.getDimension("overworld"), p = dim; p.addTag("x");`, true],
      [`const p = world.getPlayers()[0] as Player | undefined; p.addTag("x");`, true],
      [`for (let p = world.getPlayers()[0]; p; ) p.addTag("x");`, true],
      [`let t = world.getPlayers()[0]; if ((t = world.getPlayers()[1])) t.addTag("x");`, true],
      // A typed default doesn't rebind its type.
      [`function grant(p: Player = world.getPlayers()[0]) {} function g(d: Player) { d.addTag("x"); }`, true],
      [
        `const /* a comment longer than forty characters goes here */ { t = world.getPlayers()[0] } = local; t.addTag("x");`,
        false,
      ],
      [`const [...{ 0: t = world.getPlayers()[0] }] = local; t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; [t] = [store]; t.addTag("x");`, false],
      [`const e = world.getPlayers()[0]?.["getComponent"]?.("inventory"); e.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; enabled ? report() : t = store; t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; [[t]] = [[store]]; t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; ({ t, retries = 0 } = local); t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; ({ player: holder.t } = local); t.addTag("x");`, true],
      [`class Guard { target: Player = world.getPlayers()[0]; } function g(d: Player) { d.addTag("x"); }`, true],
      [`const hits: { [name: string]: Player } = {}; function g(d: Player) { d.addTag("x"); }`, true],
      [`function spawn({ p }: { p: Player } = defaults) {} function g(d: Player) { d.addTag("x"); }`, true],
      [`let t = world.getPlayers()[0]; switch (k) { case 1: t = world.getPlayers()[1]; } t.addTag("x");`, true],
      [`let t = world.getPlayers()[0]; for (t of locals) {} t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; if (c) [t] = [store]; t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; if (c) run(); else [t] = [store]; t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; [(t)] = [store]; t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; for (t /* existing */ of locals) {} t.addTag("x");`, false],
      [`let t = world.getPlayers()[0]; for ([t]of pairs) {} t.addTag("x");`, false],
      [
        `let t = world.getPlayers()[0]; class Trigger { value = c ?\n  undefined\n  : t = store; } t.addTag("x");`,
        false,
      ],
      [
        `let t = world.getPlayers()[0]; function f() { const { t, retries = 0 } = { t: store }; t.addTag("x"); }`,
        false,
      ],
      [`class Guard { #p: Player = makeLocal(); } function g(d: Player) { d.addTag("x"); }`, true],
      [
        `let t = world.getPlayers()[0]; async function f() { for await (const a of xs) [t] = [a]; } t.addTag("x");`,
        false,
      ],
      [`let t = world.getPlayers()[0]; (t) = store; t.addTag("x");`, false],
      [`let let$t = world.getPlayers()[0]; for (let$t of locals) {} let$t.addTag("x");`, false],
      [
        `world.afterEvents.playerSpawn.subscribe((e) => { const { player, initialSpawn = false } = e; player.addTag("x"); });`,
        true,
      ],
      // A parameter list with parentheses in a default still binds its names, here a local player.
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); function reward(p, delay = wait()) { p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const reward = (p, done = () => {}) => p.addTag("x");`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); class R { grant(p, done = () => {}) { p.addTag("x"); } }`,
        false,
      ],
      [`function grant(@inject("p") p: Player, done: (n: number) => void) { p.addTag("x"); }`, true],
      [
        `import { Player as player } from "@minecraft/server"; world.getPlayers().forEach((player) => { c ? 0 : player = store; player.addTag("x"); });`,
        false,
      ],
      [`world.afterEvents.playerSpawn.subscribe((e, actor) => actor.addTag("x"));`, false],
      [`function reward(p: Player | TagStore) { p.addTag("x"); }`, false],
      [`function reward(p: Player = makeStore()) { p.addTag("x"); }`, false],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); class R { grant(@inject(token()) p: TagStore) { p.addTag("x"); } }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const grant = (p): { sent: boolean } => { p.addTag("x"); return { sent: true }; };`,
        false,
      ],
      [`world.getPlayers().forEach((p) => p.addTag("a")); const r = { ["grant"](p) { p.addTag("x"); } };`, false],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const info = (p): (() => void) => () => p.addTag("x");`,
        false,
      ],
      [`const target: Entity | Player = getTarget(); function g(d: Player) { d.addTag("x"); }`, true],
      [`const p = world.getPlayers()[0]; const at = hit ? wrap(p) : (q) => q; p.addTag("x");`, true],
      [`const p = world.getPlayers()[0]; const at = hit ? resolve(p) : { x: 0 }; p.addTag("x");`, true],
      [`world.getPlayers().forEach((p) => p.addTag("a")); const handlers = { default(p) { p.addTag("x"); } };`, false],
      [`world.getPlayers().forEach((p) => p.addTag("a")); class R { @bound grant(p) { p.addTag("x"); } }`, false],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); class R { grant<T extends { id: string }>(p) { p.addTag("x"); } }`,
        false,
      ],
      [`function grant(p: null | Player extends unknown ? TagStore : Player) { p.addTag("x"); }`, false],
      [`function g(onJoin: (p: Player | Holder) => void) {} world.getPlayers().forEach((p) => p.addTag("x"));`, true],
      [`type H = (p: Holder) => void; world.getPlayers().forEach((p) => p.addTag("x"));`, true],
      [`world.getPlayers().forEach((p) => p.addTag("a")); const commands = { new(p) { p.addTag("x"); } };`, false],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); class R { @bound<Player>() grant(p) { p.addTag("x"); } }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const make = (p): (() => string)\n  | (() => void) => () => p.addTag("x");`,
        false,
      ],
      [`interface H { onSpawn: (p: Holder) => void } world.getPlayers().forEach((p) => p.addTag("x"));`, true],
      [
        `switch (k) { case "a": { for (const p of world.getPlayers()) {} break; } } world.getPlayers()[0].addTag("x");`,
        true,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); class Commands { constructor() {} new(p) { p.addTag("x"); } }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const h = (p) => void /* a comment longer than the old forty-character window */ p.addTag("x");`,
        false,
      ],
      [`type Handler = undefined | ((p: Holder) => boolean); world.getPlayers().forEach((p) => p.addTag("x"));`, true],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const commands = enabled ? {} : { new(p) { p.addTag("x"); } };`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const commands = existing || { new(p) { p.addTag("x"); } };`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); class Commands extends mixin({ priority: 1 }) { new(p) { p.addTag("x"); } }`,
        false,
      ],
      [`interface H { choose: (p: Holder) => boolean } world.getPlayers().forEach((p) => p.addTag("x"));`, true],
      [`world.getPlayers().forEach((p) => p.addTag("a")); class A { pick = c ? a : (p) => p.addTag("x"); }`, false],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const commands = admin ? guest ? {} : {} : { new(p) { p.addTag("x"); } };`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); class Commands { create = useExisting ?\n    existing : (p) => p.addTag("x"); }`,
        false,
      ],
      [`class K { static #cb: (p: Holder) => boolean; } world.getPlayers().forEach((p) => p.addTag("x"));`, true],
      [
        `interface H {\n  a?: number\n  cb: (p: Holder) => boolean\n} world.getPlayers().forEach((p) => p.addTag("x"));`,
        true,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); const commands = { ...shared, ...{ new(p) { p.addTag("x"); } } };`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); export default /* handlers used when no custom handler is registered */ { new(p) { p.addTag("x"); } };`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); class H { reward(@inject<Player>() p: TagStore) { p.addTag("x"); } }`,
        false,
      ],
      [`function stop() { return\n{ if (world) {} } } world.getPlayers()[0].addTag("x");`, true],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const spare = 0, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const intro = \`Welcome\nto the server\`, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const changed = current\n    !== previous, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const valid = store instanceof\n    TagStore, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const café = 0, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const valid = café instanceof\n    TagStore, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const f = <const T extends string>(x: T) => x, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const options = configured ?? { slots: 1 } as\n    Options, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const handler = function () {} as\n    Handler, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const caf\\u00e9 = 0, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const id = ++\n    n, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [
        `world.getPlayers().forEach((p) => p.addTag("a")); { const sum = ${Array.from({ length: 300 }, (_, n) => `a${n}`).join(" + ")}, p: LocalStore = store; p.addTag("x"); }`,
        false,
      ],
      [`const player = world.getPlayers()[0]; for (const 本地player of [store]) { 本地player.addTag("x"); }`, false],
      [`const player = world.getPlayers()[0]; for (const 𠮷player of [store]) { 𠮷player.addTag("x"); }`, false],
      [`const player = world.getPlayers()[0]; function local(\\u0070layer) { player.addTag("x"); }`, false],
      [`const player = world.getPlayers()[0]; function local({ a: \\u0070layer }) { player.addTag("x"); }`, false],
      [`let player = world.getPlayers()[0]; \\u0070layer = store; player.addTag("x");`, false],
      [
        `import { type as player } from "./store"; world.getPlayers().forEach((player) => {}); player.addTag("x");`,
        false,
      ],
      [`import{store as player}from"./store"; world.getPlayers().forEach((player) => {}); player.addTag("x");`, false],
      [
        `import"./setup.js"\nconst importé = { debug: false }\nimport { store as player } from "./store.js"\n` +
          `world.getPlayers().forEach((player) => {})\nplayer.addTag("x")`,
        false,
      ],
      [
        `function tag(this: Player) { this.addTag("a"); }\n` +
          `class TagStore { addTag(n) {} save() { this.addTag("x") } }`,
        false,
      ],
      [
        `function tag(this: Player) { this.addTag("a"); }\n` +
          `class TagStore { addTag(n) {} copyTo(target: this) { target.addTag("x") } }`,
        false,
      ],
      [
        `function local(store) { type Player = { addTag(s: string): void }; const p: Player = store; p.addTag("x") }`,
        false,
      ],
      [`function f<T, Player extends object = {}>(p: Player) { p.addTag("x"); }`, false],
      [`class S<Player> { m(p: Player) { p.addTag("x") } }`, false],
      [`const tag = <Player,>(p: Player) => p.addTag("x");`, false],
      [`class S { m<const Player>(p: Player) { p.addTag("x") } }`, false],
      [`const m = flag ? new Map<string, Player>() : undefined; function f(p: Player) { p.addTag("x") }`, true],
      [`const Local = class<Player extends Store> { save(p: Player) { p.addTag("x") } };`, false],
      [
        `const f = function <Player, F = (m: string) => void>(input: Player) { const p: Player = input; p.addTag("x") }`,
        false,
      ],
      [
        `class Local<Player extends Store & { ${"key: boolean; ".repeat(200)}}> { m(p: Player) { p.addTag("x") } }`,
        false,
      ],
      [
        `namespace Offline { namespace Player { interface Profile {} } function f(p: Player.Profile) { p.addTag("x") } }`,
        false,
      ],
      [`world.getPlayers().forEach((p) => p.addTag("a")); const o = { 0x10(p) { p.addTag("x") } };`, false],
      [`class H { caféSave<Player>(input: Player): void { const p: Player = input; p.addTag("x") } }`, false],
      [
        `class H { save<Player extends Store & { ${"key: boolean; ".repeat(200)}}>(input: Player): void ` +
          `{ const p: Player = input; p.addTag("x") } }`,
        false,
      ],
      [`namespace Offline.Player { interface Profile {} function f(p: Player.Profile) { p.addTag("x") } }`, false],
      [
        `const save = <Player,>(input: Player): keyof typeof actions => { const p: Player = input; p.addTag("x") }`,
        false,
      ],
      [`namespace Offline { import Player = Local.Profile; function f(p: Player) { p.addTag("x") } }`, false],
      [
        `let player = world.getPlayers()[0]\nconst kind = type\nplayer = world.getPlayers()[1]\nplayer.addTag("x")`,
        true,
      ],
      [`world.getPlayers().forEach(function (this: void, p) { p.addTag("x"); })`, true],
      [
        `import type /* registry */, { defaults } from "./store.js"\n` +
          `function read() { const type = world.getPlayers()[0]; return type; }\ntype.addTag("x")`,
        false,
      ],
      [
        `registry. /* helper */ import\nconst o = { debug: false }\nimport { store as player } from "./store.js"\n` +
          `world.getPlayers().forEach((player) => {})\nplayer.addTag("x")`,
        false,
      ],
      [`log("x" as const, world); const flags = { const: 1, world }; world.getPlayers()[0].addTag("x");`, true],
      [`const re = /first/\n{ for (const p of world.getPlayers()) {} } world.getPlayers()[0].addTag("x");`, true],
      [`const v = c ? (world.getPlayers()) : (q) => q; world.getPlayers()[0].addTag("x");`, true],
    ];
    for (const [script, isApi] of cases) {
      const text = IMPORT + script;
      const api = analyzeScriptApi(text, scanScript(text));
      const call = text.lastIndexOf("addTag") - 1;
      expect(api?.isApiCall(text[call - 1] === "?" ? call - 1 : call), script).to.equal(isApi);
    }
  });

  it("keeps provenance only through getters and element-preserving calls", () => {
    const text =
      IMPORT +
      `world.getPlayers().forEach((p) => p.addTag("real"));\n` +
      `const actors = world.getPlayers().map((player) => new LocalActor(player));\n` +
      `actors[0].addTag("local");\n` +
      `world.getPlayers().map((player) => new LocalActor(player)).forEach((actor) => actor.addTag("local"));\n` +
      `const actors2 = world.getPlayers().toActors();\n` +
      `actors2[0].addTag("local");\n` +
      `const mixed = world.getPlayers().concat([new LocalActor()]);\n` +
      `mixed[1].addTag("local");\n`;
    const api = analyzeScriptApi(text, scanScript(text));
    const calls = Array.from(text.matchAll(/\.addTag\("(\w+)"/g), (m) => [m[1], api?.isApiCall(m.index!)]);
    expect(calls).to.deep.equal([
      ["real", true],
      ["local", false],
      ["local", false],
      ["local", false],
      ["local", false],
    ]);
  });

  it("ignores scripts that don't import @minecraft/server", () => {
    const text = `import { world } from "@minecraft/server-ui"; world.addTag("x");`;
    expect(analyzeScriptApi(text, scanScript(text))?.isApiCall(text.indexOf(".addTag")) ?? false).to.equal(false);
  });
});
