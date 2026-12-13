import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import * as util from "node:util";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as semver from "semver";
import { ExtensionSelectorComponent, initTheme, parseArgs } from "@earendil-works/pi-coding-agent";
import * as tuiModule from "@earendil-works/pi-tui";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";

initTheme("dark");

// Exercise the real selector and argument parser without network, filesystem, or installer I/O.
const source = ts.transpileModule(
  readFileSync(new URL("../index.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setup({ env = {}, current = "0.87.0", invocation = "update", hasUI = true, width = 80, cancelKey = "\x1b",
  appearance, choice, abortLoader = false, mode = "tui", installResult, onSelector,
  partialInstall = false, confirmReload = false, restartError,
  projectTrusted = true, idle = true, installedVersion, restartStatus,
  changedPackage = "npm", unreadableRevision, entryMissing = false, cwdError,
  argv = [], sessionFile = "/test/session.json", sessionHasMessages = false,
  sessionPersisted = sessionHasMessages } = {}) {
  const version = deferred();
  const extensions = deferred();
  const notices = [];
  const widgets = [];
  const styles = [];
  const prompts = [];
  const confirmations = [];
  const effects = [];
  const executions = [];
  const restarts = [];
  const loaders = [];
  const loaderInstances = [];
  const settingsCreates = [];
  const timers = new Set();
  const handlers = new Map();
  const commands = new Map();
  let installed = false;
  const tui = {
    terminal: { columns: width },
    stop() { effects.push("tui stop"); },
    clear() { effects.push("tui clear"); },
    start() { effects.push("tui start"); },
    requestRender() { effects.push("render"); },
  };
  let now = 0;
  let widget;
  const ui = {
    theme: {
      appearance,
      getColorMode: () => appearance ? "truecolor" : "256color",
      getFgAnsi: token => token === "accent" ? "\x1b[38;2;122;95;186m" : "\x1b[38;2;240;240;240m",
      fg: (color, text) => { styles.push([color, text]); return text; },
      bold: text => { styles.push(["bold", text]); return text; },
    },
    setWidget: (key, factory, opts) => {
      widget?.dispose();
      widget = factory?.(tui, ui.theme);
      const lines = widget?.render(width).map(l => util.stripVTControlCharacters(l).trim());
      widgets.push({ key, lines, placement: opts?.placement });
    },
    notify: (message, type) => notices.push({ message, type }),
    confirm: async (title, message) => {
      confirmations.push({ title, message });
      return confirmReload;
    },
    custom: (factory, options) => new Promise((done) => {
      const component = factory(tui, ui.theme, {}, done);
      if (component instanceof ExtensionSelectorComponent) {
        assert.equal(options.blocked.kind, "question");
        const lines = component.render(width);
        assert.ok(lines.every((line) => visibleWidth(line) <= width));
        const plain = lines.map((line) => util.stripVTControlCharacters(line).trimEnd());
        prompts.push(plain);
        if (onSelector) return onSelector(component);
        if (!choice) return component.handleInput(cancelKey);
        const first = plain.findIndex((line) => line.startsWith(" → "));
        const index = plain.findIndex((line) => line.slice(3) === choice);
        assert.ok(first >= 0 && index >= first, `Missing choice: ${choice}`);
        for (let i = first; i < index; i++) component.handleInput("\x1b[B");
        component.handleInput("\r");
      } else if (abortLoader) {
        component.onAbort();
      }
    }),
  };
  const ctx = {
    hasUI,
    ui,
    cwd: "/test/project",
    mode,
    isIdle: () => idle,
    isProjectTrusted: () => projectTrusted,
    reload: async () => { effects.push("reload"); },
    shutdown: () => { effects.push("shutdown"); },
    sessionManager: {
      getSessionFile: () => sessionFile,
      buildSessionProjection: () => ({ messages: sessionHasMessages ? [{ role: "user" }] : [] }),
    },
  };
  const modules = {
    semver,
    "@earendil-works/pi-tui": tuiModule,
    "@earendil-works/pi-coding-agent": {
      ExtensionSelectorComponent,
      VERSION: current,
      getAgentDir: () => "/test/agent",
      parseArgs,
      BorderedLoader: class {
        constructor(_tui, _theme, message, options) {
          loaders.push(message);
          loaderInstances.push({ loader: this, options: options && { ...options } });
        }
      },
      SettingsManager: {
        create: (cwd, agentDir, options) => {
          settingsCreates.push({ cwd, agentDir, options: { ...options } });
          return {};
        },
      },
      DefaultPackageManager: class {
        checkForAvailableUpdates() { effects.push("extension check"); return extensions.promise; }
        listConfiguredPackages() {
          return [
            { source: "npm:example-extension", scope: "user", installedPath: "/test/agent/npm/example-extension" },
            { source: "git:example.com/other-extension", scope: "user", installedPath: "/test/agent/git/other-extension" },
            { source: "npm:not-installed", scope: "user" },
          ];
        }
      },
    },
    "node:fs": {
      readFileSync: (file) => {
        if (file === "/test/pi/package.json") {
          effects.push("package read");
          if (!installedVersion) throw new Error("ENOENT");
          return JSON.stringify({ version: installedVersion });
        }
        if (file === "/test/agent/npm/example-extension/package.json") {
          if (unreadableRevision === "manifest") return "\uFEFF{}";
          return JSON.stringify({ version: installed && changedPackage === "npm" ? "1.1.0" : "1.0.0" });
        }
        // The git package keeps its package.json version across commits.
        if (file === "/test/agent/git/other-extension/package.json") return JSON.stringify({ version: "2.0.0" });
        effects.push(`read ${file}`);
        throw new Error(`Unexpected read: ${file}`);
      },
      rmSync: (file) => effects.push(`remove ${file}`),
      writeFileSync: (file) => effects.push(`write ${file}`),
      existsSync: (file) => (sessionPersisted && file === sessionFile)
        || ["/test/agent/git/other-extension/.git", "/test/pi/package.json"].includes(file),
      // The entrypoint is a symlink into the package, as with npm and pnpm bin links.
      realpathSync: (file) => {
        assert.equal(file, "/test/pi.js");
        if (entryMissing) throw new Error("ENOENT");
        return "/test/pi/dist/bundle/cli.js";
      },
    },
    "node:path": path,
    "node:util": util,
    "node:child_process": {
      spawnSync: (program, args, options) => {
        effects.push("restart");
        assert.equal(options.env, undefined, "restart should inherit the user's environment");
        restarts.push({ program, args: Array.from(args), cwd: options.cwd });
        if (restartError) return { error: restartError, status: null };
        if (restartStatus === undefined) throw new Error("Unexpected restart");
        return { status: restartStatus };
      },
    },
  };
  const exports = {};
  const sandbox = {
    exports,
    require: (name) => {
      assert.ok(Object.hasOwn(modules, name), `Unexpected import: ${name}`);
      return modules[name];
    },
    process: { env: { ...env }, versions: process.versions, version: process.version,
      platform: process.platform, arch: process.arch, stdin: { isTTY: true }, stdout: { isTTY: true },
      execPath: "/test/node", argv: ["/test/node", "/test/pi.js", ...argv], cwd: () => { if (cwdError) throw cwdError; return "/test/launch"; } },
    AbortSignal,
    fetch: () => { effects.push("fetch"); return version.promise; },
    performance: { now: () => now },
    setTimeout: (callback, delay) => {
      if (delay !== 1500) {
        const timer = { callback, delay, unref() {} };
        timers.add(timer);
        return timer;
      }
      timers.add(callback);
      queueMicrotask(() => { if (timers.delete(callback)) callback(); });
      return callback;
    },
    clearTimeout: (timer) => timers.delete(timer),
  };
  runInNewContext(source, sandbox, { filename: "index.js" });
  exports.default({
    on: (event, handler) => handlers.set(event, handler),
    getCommands: () => [{ source: "extension", name: invocation }, { source: "prompt", name: "update" }],
    registerCommand: (name, command) => commands.set(name, command),
    exec: async (program, args, options) => {
      if (program === "git") {
        assert.deepEqual([Array.from(args), options.cwd], [["rev-parse", "HEAD"], "/test/agent/git/other-extension"]);
        if (unreadableRevision === "git") return { code: 128, stdout: "", stderr: "fatal", killed: false };
        return { code: 0, stdout: installed && changedPackage === "git" ? "bbbbbbb\n" : "aaaaaaa\n", stderr: "" };
      }
      effects.push("install");
      executions.push({ program, args: Array.from(args), options: { ...options } });
      if (!installResult) throw new Error("Unexpected install");
      assert.deepEqual(sandbox.process.env, env);
      installed = partialInstall || (installResult.code === 0 && !installResult.killed);
      return installResult;
    },
  });

  return {
    prompts, notices, effects, executions, restarts, loaders, loaderInstances, timers, settingsCreates,
    handlers, commands, confirmations, widgets, styles,
    get widget() { return widget; },
    advance(ms) {
      now += ms;
      const [timer] = timers;
      timers.delete(timer);
      timer.callback();
    },
    emit: (type, reason = "startup") => handlers.get(type)({ type, reason }, ctx),
    env: sandbox.process.env,
    command: (args = "") => commands.get("update").handler(args, ctx),
    resolveVersion: (latest) => version.resolve({ ok: true, json: async () => ({ version: latest }) }),
    rejectVersion: () => version.reject(new Error("Network unavailable")),
    resolveExtensions: (names) => extensions.resolve(names.map((displayName) => ({
      displayName,
      scope: "user",
      source: displayName === "example.com/other-extension" ? `git:${displayName}` : `npm:${displayName}`,
    }))),
  };
}

const hint = "pi-updater: /update installs them without leaving the session.";

test("startup waits for both checks without blocking and uses plain bold accent outside truecolor", async () => {
  const check = setup();
  assert.equal(check.emit("session_start"), undefined);
  await setImmediate();
  assert.deepEqual(check.effects, ["fetch", "extension check"]);
  check.resolveVersion("99.0.0");
  await setImmediate();
  assert.deepEqual(check.widgets, []);
  check.resolveExtensions(["one", "two"]);
  await setImmediate();
  assert.deepEqual(check.widgets, [{ key: "pi-updater", lines: [hint], placement: "aboveEditor" }]);
  assert.deepEqual(check.styles, [
    ["accent", "/update"], ["bold", "/update"], ["warning", "pi-updater:"],
    ["muted", " installs them without leaving the session."],
  ]);
  assert.equal(check.timers.size, 0);
  assert.deepEqual(check.notices, []);
  assert.deepEqual(check.loaders, []);
});

for (const appearance of ["dark", "light"]) {
  test(`the ${appearance} sweep animates just /update and stops on dismissal`, async () => {
    const check = setup({ appearance });
    check.emit("session_start");
    check.resolveVersion("99.0.0");
    check.resolveExtensions([]);
    await setImmediate();
    const first = check.widget.render(80)[0];
    assert.equal(check.timers.size, 1);
    assert.equal([...check.timers][0].delay, 50);
    check.advance(600);
    const crest = check.widget.render(80)[0];
    assert.notEqual(crest, first);
    assert.equal(util.stripVTControlCharacters(crest).trim(), hint);
    assert.match(crest, /pi-updater: \x1b\[38;2;/);
    check.advance(600);
    check.widget.render(80);
    assert.equal([...check.timers][0].delay, 2400);
    check.widget.invalidate();
    assert.equal(check.timers.size, 0);
    check.widget.render(80);
    assert.equal(check.timers.size, 1);
    check.emit("input");
    assert.equal(check.timers.size, 0);
  });
}

test("only a TUI startup with an unambiguous /update runs background checks", async () => {
  for (const [options, reason] of [
    [{ env: { PI_OFFLINE: "1" } }], [{ mode: "rpc" }], [{ hasUI: false }], [{ invocation: "update:1" }],
    [{}, "reload"], [{}, "resume"], [{}, "new"], [{}, "fork"],
  ]) {
    const check = setup(options);
    check.emit("session_start", reason);
    await setImmediate();
    assert.deepEqual(check.effects, []);
    assert.deepEqual(check.widgets, []);
  }
});

test("PI_SKIP_VERSION_CHECK only skips the startup version check", async () => {
  const check = setup({ env: { PI_SKIP_VERSION_CHECK: "1" } });
  check.emit("session_start");
  check.resolveExtensions(["example"]);
  await setImmediate();
  assert.deepEqual(check.effects, ["extension check"]);
  assert.equal(check.widgets[0].lines[0], hint);
});

for (const action of ["input", "session_shutdown", "/update", "/update --test"]) {
  test(`${action} removes the startup widget and invalidates pending checks`, async () => {
    for (const late of [false, true]) {
      const check = setup();
      check.emit("session_start");
      const finish = async () => {
        check.resolveVersion("99.0.0");
        check.resolveExtensions(["one"]);
        await setImmediate();
      };
      if (!late) await finish();
      const result = action.startsWith("/") ? check.command(action.slice(7)) : check.emit(action);
      if (late) await finish();
      await result;
      assert.equal(check.widgets.filter(w => w.lines).length, late ? 0 : 1);
      assert.equal(check.widgets.at(-1)?.lines, undefined);
      if (action === "/update") assert.deepEqual(check.effects, ["fetch", "extension check", "fetch", "extension check"]);
    }
  });
}

test("failed startup checks are silent", async () => {
  const check = setup();
  check.emit("session_start");
  check.rejectVersion();
  check.resolveExtensions([]);
  await setImmediate();
  assert.deepEqual(check.widgets, []);
  assert.deepEqual(check.notices, []);
});

for (const [current, latest, newer] of [
  ["1.11.0-beta.9", "1.11.0-beta.10", true],
  ["1.11.0-beta.10", "1.11.0-beta.9", false],
  ["1.11.0-beta.10", "1.11.0", true],
  ["1.11.0", "1.11.0-beta.10", false],
  ["1.11.0+build.1", "v1.11.0+build.2", false],
  ["1.11.0", "1.11.0", false],
  ["custom", "1.11.0", true],
]) {
  test(`Pi version order: ${current} → ${latest}`, async () => {
    const check = setup({ current });
    check.emit("session_start");
    check.resolveVersion(latest);
    check.resolveExtensions([]);
    await setImmediate();
    assert.equal(check.widgets.length, Number(newer));
  });
}

for (const projectTrusted of [false, true]) {
  test(`extension checks follow Pi's project trust decision: trusted ${projectTrusted}`, async () => {
    const check = setup({ projectTrusted });
    const command = check.command();
    check.resolveVersion("0.87.0");
    check.resolveExtensions([]);
    await command;
    assert.deepEqual(check.settingsCreates, [
      { cwd: "/test/project", agentDir: "/test/agent", options: { projectTrusted } },
    ]);
  });
}

test("each /update checks both sources even when automatic version checks are disabled", async () => {
  const check = setup({ env: { PI_SKIP_VERSION_CHECK: "1" } });
  check.resolveVersion("0.87.0");
  check.resolveExtensions([]);
  await check.command();
  await check.command();
  assert.deepEqual(check.effects, ["fetch", "extension check", "fetch", "extension check"]);
  assert.deepEqual(check.notices.at(-1), { message: "Pi and extensions are up to date.", type: "info" });
  assert.deepEqual(check.prompts, []);
});

test("unknown arguments cannot start a real update", async () => {
  for (const args of ["--help", "--extensions", "--test extra"]) {
    const check = setup();
    check.resolveVersion("99.0.0");
    check.resolveExtensions([]);
    await check.command(args);
    assert.deepEqual(check.notices, [{ message: "Usage: /update or /update --test", type: "warning" }]);
    assert.deepEqual(check.effects, []);
  }
});

test("offline /update does not check or install", async () => {
  const check = setup({ env: { PI_OFFLINE: "1" } });
  await check.command();
  assert.deepEqual(check.notices, [{ message: "Disable PI_OFFLINE to check for updates.", type: "warning" }]);
  assert.deepEqual(check.effects, []);
  assert.deepEqual(check.loaders, []);
});

test("a failed version check reports an error without a package offer", async () => {
  const check = setup();
  const command = check.command();
  check.rejectVersion();
  check.resolveExtensions([]);
  await command;
  assert.deepEqual(check.notices, [{ message: "Could not check for Pi updates.", type: "error" }]);
  assert.deepEqual(check.prompts, []);
});

test("cancelling the check doesn't report a network error or show late results", async () => {
  const check = setup({ abortLoader: true });
  await check.command();
  check.resolveVersion("99.0.0");
  check.resolveExtensions(["example-tools"]);
  await setImmediate();
  assert.deepEqual(check.notices, []);
  assert.deepEqual(check.prompts, []);
});

for (const cancelKey of ["\x1b", "\x03"]) {
  test(`combined selector waits for both checks and cancels with ${JSON.stringify(cancelKey)}`, async () => {
    const check = setup({ cancelKey });
    const command = check.command();
    check.resolveVersion("99.0.0");
    await setImmediate();
    assert.deepEqual(check.prompts, []);
    check.resolveExtensions(["@scope/tools", "example-prompts", "@scope/tools"]);
    await command;
    const rule = "─".repeat(80);
    assert.deepEqual(check.prompts[0], [
      rule, "", " Updates", "", " Pi           0.87.0 → 99.0.0",
      " Extensions   @scope/tools", "              example-prompts", "",
      " → Update all", "   Pi only", "   Extensions only", "",
      " ↑↓ navigate  enter select  escape/ctrl+c cancel", "", rule,
    ]);
    assert.deepEqual(check.executions, []);
    assert.deepEqual(check.notices, []);
  });
}

test("the selector shows and uses Pi's configured cancel key", async (t) => {
  const keys = getKeybindings();
  const original = keys.getUserBindings();
  t.after(() => keys.setUserBindings(original));
  keys.setUserBindings({ "tui.select.cancel": ["ctrl+g"] });
  const check = setup({ cancelKey: "\x07" });
  await check.command("--test");
  assert.match(check.prompts[0].at(-3), /ctrl\+g cancel/);
  assert.deepEqual(check.loaders, []);
});

test("a failed Pi check still permits direct extension updates", async () => {
  const check = setup({ installResult: success });
  const command = check.command();
  check.rejectVersion();
  check.resolveExtensions(["@scope/example"]);
  await command;
  assert.deepEqual(check.prompts, []);
  assert.equal(check.loaders.at(-1), "Updating 1 extension...");
  assert.ok(check.effects.includes("reload"));
});

test("combined progress names the version and counts distinct extensions", async () => {
  const check = setup({ choice: "Update all", installResult: success });
  const command = check.command();
  check.resolveVersion("99.0.0");
  check.resolveExtensions(["one", "two", "three", "one"]);
  await command;
  assert.equal(check.loaders.at(-1), "Updating Pi 0.87.0 → 99.0.0 and 3 extensions...");
});

test("narrow selectors stack details, wrap long package names and keep the choices", async () => {
  const check = setup({ width: 28 });
  const command = check.command();
  const name = "example.org/漢字/very-long-extension-name";
  check.resolveVersion("99.0.0");
  check.resolveExtensions([name, "another"]);
  await command;
  const lines = check.prompts[0];
  assert.deepEqual(lines.slice(2, 7), [" Updates", "", " Pi", " 0.87.0 → 99.0.0", " Extensions"]);
  assert.equal(lines.slice(7, 9).map(line => line.trim()).join(""), name);
  assert.deepEqual(lines.slice(9, 14), [" another", "", " → Update all", "   Pi only", "   Extensions only"]);
});

test("resizing an open chooser reflows the details and preserves the selected action", async () => {
  const check = setup({
    width: 74,
    installResult: { code: 1, stdout: "", stderr: "test failure" },
    onSelector(selector) {
      const render = (width) => selector.render(width).map(line => util.stripVTControlCharacters(line).trimEnd());
      selector.handleInput("\x1b[B");
      const wide = render(74);
      assert.equal(wide[6], "              catppuccin-pi-theme");
      const narrow = render(32);
      assert.deepEqual(narrow.slice(4, 9), [" Pi", " 0.87.0 → 99.0.0", " Extensions", " @aefree/pi-themes", " catppuccin-pi-theme"]);
      assert.ok(narrow.includes(" → Pi only"));
      assert.deepEqual(render(74), wide);
      selector.handleInput("\r");
    },
  });
  const command = check.command();
  check.resolveVersion("99.0.0");
  check.resolveExtensions(["@aefree/pi-themes", "catppuccin-pi-theme"]);
  await command;
  assert.equal(check.executions[0].args.at(-1), "--self");
});

for (const [choice, latest, extensions, flags] of [
  ["Update all", "99.0.0", ["example-extension"], ["--all"]],
  ["Pi only", "99.0.0", ["example-extension"], ["--self"]],
  ["Extensions only", "99.0.0", ["example-extension"], ["--extensions"]],
  ["Update Pi", "99.0.0", [], ["--self"]],
  ["Update extensions", "0.87.0", ["example-extension"], ["--extensions"]],
]) {
  test(`ordinary updates still invoke the native installer: ${choice} ${flags}`, async () => {
    const check = setup({ choice, installResult: { code: 1, stdout: "progress", stderr: "fixture failure" } });
    const command = check.command();
    check.resolveVersion(latest);
    check.resolveExtensions(extensions);
    await command;
    assert.equal(check.prompts.length, latest === "99.0.0" && extensions.length ? 1 : 0);
    assert.deepEqual(check.executions, [{
      program: "/test/node", args: ["/test/pi.js", "update", ...flags], options: { timeout: 300_000 },
    }]);
    assert.deepEqual(check.env, {});
    assert.equal(check.notices.at(-1).type, "error");
    assert.match(check.notices.at(-1).message, /progress\nfixture failure$/);
    assert.deepEqual(check.confirmations, []);
    assert.ok(!check.effects.some((effect) => ["reload", "restart", "shutdown"].includes(effect)));
  });
}

for (const [changedPackage, expected, confirmReload, unreadableRevision] of [
  ["npm", "example-extension", true, "git"],
  ["git", "example.com/other-extension", false, "manifest"],
  ["npm", "example-extension", false],
]) {
  test(`partial Update all: report only the changed ${changedPackage} package, reload: ${confirmReload}`, async () => {
    const check = setup({
      choice: "Update all", partialInstall: true, changedPackage, confirmReload, unreadableRevision,
      installResult: { code: 1, stdout: "Updating Pi", stderr: "npm timed out" },
    });
    const command = check.command();
    check.resolveVersion("99.0.0");
    check.resolveExtensions(["example-extension", "example.com/other-extension"]);
    await command;
    assert.deepEqual(check.notices, [{ message: "`pi update --all` failed (exit 1): Updating Pi\nnpm timed out", type: "error" }]);
    assert.deepEqual(check.confirmations, [{ title: "Reload updated extensions?", message: expected }]);
    assert.equal(check.effects.includes("reload"), confirmReload);
    assert.deepEqual(check.restarts, []);
    assert.equal(check.effects.filter(effect => effect === "extension check").length, 1);
  });
}

for (const latest of ["0.87.0", "99.0.0"]) {
  test(`partial failure after updating a package missed by the initial check: Pi ${latest}`, async () => {
    const check = setup({
      choice: "Update all", partialInstall: true, changedPackage: "npm", confirmReload: true,
      installResult: { code: 1, stdout: "", stderr: "git failed" },
    });
    check.resolveVersion(latest);
    check.resolveExtensions(["example.com/other-extension"]);
    await check.command();
    assert.deepEqual(check.confirmations, [{ title: "Reload updated extensions?", message: "example-extension" }]);
    assert.equal(check.effects.at(-1), "reload");
  });
}

const success = { code: 0, stdout: "", stderr: "" };

for (const [choice, extensions] of [["Update Pi", []], ["Update all", ["example-extension"]]]) {
  test(`pi updates restart only when the installation on disk changed: ${choice}`, async () => {
    for (const options of [{ installedVersion: "0.87.0" }, {}, { installedVersion: "99.0.0", entryMissing: true }]) {
      const check = setup({ choice, installResult: success, ...options });
      const command = check.command();
      check.resolveVersion("99.0.0");
      check.resolveExtensions(extensions);
      await command;
      assert.equal(check.executions.length, 1);
      assert.equal(check.effects.includes("package read"), !options.entryMissing);
      assert.ok(!check.effects.some((effect) => ["reload", "restart", "shutdown"].includes(effect)));
      assert.deepEqual(check.notices.at(-1), {
        message: "Updated Pi to 99.0.0. Restart Pi manually.\nTip: run `pi -c` to continue this session.",
        type: "info",
      });
    }

    const check = setup({ choice, installResult: success, installedVersion: "99.0.0", restartStatus: 0 });
    const command = check.command();
    check.resolveVersion("99.0.0");
    check.resolveExtensions(extensions);
    await command;
    assert.deepEqual(check.effects.slice(-4), ["tui stop", "restart", "tui clear", "shutdown"]);
    assert.ok(!check.effects.includes("reload"));
  });
}

test("extension updates that changed nothing warn with the output and skip reload", async () => {
  const check = setup({
    choice: "Update extensions",
    installResult: { code: 0, stdout: "  Warning: example-extension is still outdated\n", stderr: "" },
    changedPackage: "none",
  });
  const command = check.command();
  check.resolveVersion("0.87.0");
  check.resolveExtensions(["example-extension"]);
  await command;
  await setImmediate();
  assert.deepEqual(check.executions.map(({ args }) => args), [["/test/pi.js", "update", "--extensions"]]);
  assert.deepEqual(check.notices.at(-1), {
    message: "Extensions were not updated: example-extension\n\nWarning: example-extension is still outdated",
    type: "warning",
  });
  assert.ok(!check.effects.some((effect) => ["reload", "restart", "shutdown"].includes(effect)));
});

for (const changedPackage of ["npm", "git"]) {
  test(`extension updates that changed a package reload from /update: ${changedPackage}`, async () => {
    // The offered package stays outdated; an installed revision still changed.
    const manual = setup({ choice: "Update extensions", installResult: success, changedPackage });
    const command = manual.command();
    manual.resolveVersion("0.87.0");
    manual.resolveExtensions(["example-extension"]);
    await command;
    assert.equal(manual.effects.at(-1), "reload");
    assert.ok(!manual.effects.includes("restart"));
    // Installed revisions are compared locally, without a second update check.
    assert.equal(manual.effects.filter((effect) => effect === "extension check").length, 1);
  });
}

for (const unreadableRevision of ["manifest", "git"]) {
  test(`an unreadable installed revision counts as changed: ${unreadableRevision}`, async () => {
    const check = setup({
      choice: "Update extensions", installResult: success, changedPackage: "none", unreadableRevision,
    });
    const command = check.command();
    check.resolveVersion("0.87.0");
    check.resolveExtensions(["example-extension"]);
    await command;
    assert.equal(check.effects.at(-1), "reload");
    assert.ok(!check.notices.some(({ type }) => type === "warning"));
  });
}

async function restartAfterPiUpdate({ expectedRestart = true, ...options }) {
  const check = setup({
    choice: "Update Pi", installResult: success, installedVersion: "99.0.0", restartStatus: 0, ...options,
  });
  const command = check.command();
  check.resolveVersion("99.0.0");
  check.resolveExtensions([]);
  await command;
  assert.equal(check.restarts.length, expectedRestart ? 1 : 0);
  if (expectedRestart) {
    assert.equal(check.restarts[0].program, "/test/node");
    assert.equal(check.restarts[0].args[0], "/test/pi.js");
  } else {
    assert.ok(!check.effects.includes("shutdown"));
    assert.equal(check.notices.at(-1).type, "info");
    assert.match(check.notices.at(-1).message, /^Updated Pi to 99\.0\.0\. Restart Pi manually\./);
  }
  return check;
}

test("the restart keeps startup flags and drops prompt text, files, session selectors and model flags", async () => {
  const check = await restartAfterPiUpdate({
    sessionHasMessages: true,
    argv: [
      "-c", "--model", "anthropic/claude", "--provider", "anthropic", "--thinking", "high",
      "--no-mcp", "-e", "./ext.ts", "--plan-mode", "strict",
      "--session-id", "abc", "--fork", "old.jsonl", "-r", "--resume", "--continue",
      "--no-session", "--session", "other.jsonl",
      "@notes.md", "fix the bug", "--", "more text", "@more.md",
    ],
  });
  assert.deepEqual(check.restarts[0].args.slice(1), [
    "--session", "/test/session.json", "--no-mcp", "-e", "./ext.ts", "--plan-mode", "strict", "--",
  ]);
});

test("restart resolves original relative paths from the launch folder, not the resumed session folder", async () => {
  const check = await restartAfterPiUpdate({ argv: ["-r", "-e", "./ext.ts", "--session-dir", "./sessions"] });
  assert.equal(check.restarts[0].cwd, "/test/launch");
  assert.deepEqual(check.restarts[0].args.slice(1), [
    "--session", "/test/session.json", "-e", "./ext.ts", "--session-dir", "./sessions",
  ]);
});

test("a removed launch folder falls back to manual restart without stopping the terminal", async () => {
  const check = setup({
    choice: "Update Pi", installResult: success, installedVersion: "99.0.0",
    cwdError: Object.assign(new Error("cwd removed"), { code: "ENOENT" }),
  });
  const command = check.command();
  check.resolveVersion("99.0.0");
  check.resolveExtensions([]);
  await command;
  assert.equal(check.restarts.length, 0);
  assert.match(check.notices.at(-1).message, /Auto-restart failed/);
  assert.ok(!check.effects.includes("tui stop"));
});

for (const [argv, kept] of [
  // A flag value equal to the prompt text stays; the prompt goes.
  [["--name", "fix", "fix"], ["--name", "fix"]],
  // After a real "--" everything is prompt text; the "--" itself is harmless at the end.
  [["--no-mcp", "--", "fix", "-x"], ["--no-mcp", "--"]],
  // A "--" that is a flag value is not a separator.
  [["--name", "--", "--no-mcp"], ["--name", "--", "--no-mcp"]],
  [["-p", "fix", "--verbose"], ["-p", "--verbose"]],
]) {
  test(`the restart follows pi's argument grammar: ${argv.join(" ")}`, async () => {
    const check = await restartAfterPiUpdate({ argv });
    assert.deepEqual(check.restarts[0].args.slice(1), ["--session", "/test/session.json", ...kept]);
  });
}

for (const nameFlag of ["--name", "-n"]) {
  test(`restart preserves a persisted name on a branch without messages: ${nameFlag}`, async () => {
    const check = await restartAfterPiUpdate({
      argv: [nameFlag, "Initial", "--model", "claude"],
      sessionHasMessages: false, sessionPersisted: true,
    });
    assert.deepEqual(check.restarts[0].args.slice(1), [
      "--session", "/test/session.json", "--model", "claude",
    ]);
  });
}

for (const sessionHasMessages of [false, true]) {
  for (const sessionFile of [null, "/test/session.json"]) {
    for (const nameFlag of ["--name", "-n"]) {
      test(`restart restores saved state only: messages ${sessionHasMessages}, file ${sessionFile}, name ${nameFlag}`, async () => {
        const flags = ["--provider", "anthropic", "--model", "claude", "--thinking", "high", nameFlag, "Initial"];
        const check = await restartAfterPiUpdate({ argv: flags, sessionHasMessages, sessionFile });
        const selector = sessionFile ? ["--session", sessionFile] : ["--no-session"];
        const kept = sessionFile && sessionHasMessages ? [] : flags;
        assert.deepEqual(check.restarts[0].args.slice(1), [...selector, ...kept]);
      });
    }
  }
  for (const modelFlags of [["--model", "claude"], ["--models", "anthropic/*"], []]) {
    test(`an API key requires manual restart: messages ${sessionHasMessages}, flags ${modelFlags.join(" ")}`, async () => {
      const check = await restartAfterPiUpdate({
        argv: [...modelFlags, "--api-key", "test-placeholder"], sessionHasMessages, expectedRestart: false,
      });
      assert.ok(!check.notices.some(({ message }) => message.includes("test-placeholder")));
    });
  }
}

for (const argv of [
  ["--name", "-c"],
  ["--name", "-c", "--no-approve"],
  ["--system-prompt", "-c", "--no-mcp"],
  ["--plan-mode", "strict", "--system-prompt", "-c", "--plan-mode", "loose"],
  // A removed value can expose prompt text, not just swallow a safety flag.
  ["--system-prompt", "-c", "--session", "old.jsonl", "do not replay"],
]) {
  test(`unsafe argument removal requires manual restart: ${argv.join(" ")}`, async () => {
    await restartAfterPiUpdate({ argv, expectedRestart: false });
  });
}

test("a spawn error restores the old terminal and redraws instead of shutting down", async () => {
  const check = await restartAfterPiUpdate({ restartError: new Error("ENOENT") });
  assert.deepEqual(check.effects.slice(-4), ["tui stop", "restart", "tui start", "render"]);
  assert.match(check.notices.at(-1).message, /Auto-restart failed/);
});

test("a failed ephemeral restart uses the manual tip without showing its arguments", async () => {
  const check = await restartAfterPiUpdate({
    argv: ["--no-session", "--system-prompt", "private text", "fix"], sessionFile: null, restartStatus: 1,
  });
  assert.deepEqual(check.restarts[0].args.slice(1), ["--no-session", "--system-prompt", "private text"]);
  assert.deepEqual(check.notices.at(-1), {
    message: "Updated Pi to 99.0.0. Auto-restart failed. Restart Pi manually.\n"
      + "Tip: run `pi --no-session` to continue without a saved session.",
    type: "error",
  });
  assert.ok(!check.notices.some(({ message }) => message.includes("private text")));
});

test("install and restart preserve user-defined check preferences", async () => {
  const env = { PI_SKIP_VERSION_CHECK: "1" };
  const check = await restartAfterPiUpdate({ env });
  assert.deepEqual(check.env, env);
});

test("the install loader cannot be cancelled; the check loader can", async () => {
  const check = setup({ choice: "Update Pi", installResult: success, installedVersion: "0.87.0" });
  const command = check.command();
  check.resolveVersion("99.0.0");
  check.resolveExtensions([]);
  await command;
  assert.deepEqual(check.loaders, ["Checking for updates...", "Updating Pi 0.87.0 → 99.0.0..."]);
  const [checking, install] = check.loaderInstances;
  assert.equal(checking.options, undefined);
  assert.equal(typeof checking.loader.onAbort, "function");
  assert.deepEqual(install.options, { cancellable: false });
  assert.equal(install.loader.onAbort, undefined);
});

test("a busy session refuses to install from /update", async () => {
  const check = setup({ idle: false, choice: "Update Pi", installResult: success });
  const command = check.command();
  check.resolveVersion("99.0.0");
  check.resolveExtensions([]);
  await command;
  assert.equal(check.prompts.length, 0);
  assert.deepEqual(check.executions, []);
  assert.deepEqual(check.notices.at(-1), {
    message: "Pi is busy. Run /update when it finishes.", type: "warning",
  });
  assert.ok(!check.effects.some((effect) => ["install", "reload", "restart", "shutdown"].includes(effect)));
});

for (const [choice, message] of [
  ["Update all", "Updating Pi 0.87.0 → 99.0.0 and 2 extensions..."],
  ["Pi only", "Updating Pi 0.87.0 → 99.0.0..."],
  ["Extensions only", "Updating 2 extensions..."],
  [null, undefined],
]) {
  test(`demo shows all three update types without side effects: ${choice ?? "dismiss"}`, async () => {
    const check = setup({ choice });
    await check.command("--test");
    assert.deepEqual(check.prompts[0].slice(2, -4), [
      " Updates", "", " Pi           0.87.0 → 99.0.0",
      " Extensions   example-tools", "              example-prompts", "",
      " → Update all", "   Pi only", "   Extensions only",
    ]);
    const demoNotice = { message: "Demo only. Nothing will be changed.", type: "info" };
    if (message) {
      assert.deepEqual(check.loaders, [`Demo: ${message}`]);
      assert.deepEqual(check.notices, [demoNotice, { message: "Demo complete. Nothing changed.", type: "info" }]);
    } else {
      assert.equal(check.loaders.length, 0);
      assert.deepEqual(check.notices, [demoNotice]);
    }
    assert.equal(check.timers.size, 0);
    assert.deepEqual(check.effects, []);
  });
}

test("demo progress can be cancelled without a late completion or side effects", async () => {
  const check = setup({ choice: "Update all", abortLoader: true });
  await check.command("--test");
  await setImmediate();
  assert.equal(check.timers.size, 0);
  assert.equal(check.notices.length, 2);
  assert.deepEqual(check.notices[1], { message: "Demo cancelled. Nothing changed.", type: "info" });
  assert.deepEqual(check.effects, []);
});

test("demo works offline without fetching or changing any state", async () => {
  const check = setup({ env: { PI_OFFLINE: "1" }, choice: "Update all" });
  await check.command("--test");
  assert.equal(check.prompts.length, 1);
  assert.match(check.notices.at(-1).message, /^Demo complete/);
  assert.deepEqual(check.effects, []);
});

for (const options of [{ hasUI: false }, { mode: "rpc" }]) {
  test(`updates and demos require an interactive terminal: ${JSON.stringify(options)}`, async () => {
    const check = setup(options);
    await check.command();
    await check.command("--test");
    assert.equal(check.prompts.length, 0);
    assert.equal(check.loaders.length, 0);
    assert.deepEqual(check.notices, Array(2).fill({ message: "/update requires an interactive terminal.", type: "warning" }));
    assert.deepEqual(check.effects, []);
  });
}
