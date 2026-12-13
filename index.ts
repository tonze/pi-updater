import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  VERSION,
  BorderedLoader,
  DefaultPackageManager,
  ExtensionSelectorComponent,
  SettingsManager,
  getAgentDir,
  parseArgs,
} from "@earendil-works/pi-coding-agent";
import {
  Container, Spacer, Text, visibleWidth, colorToOklch, colorToRgb, foregroundAnsi,
  mixColors, oklchColor, rgbColor, styleText, type Color, type TUI,
} from "@earendil-works/pi-tui";
import { compare, valid } from "semver";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

const LATEST_VERSION_URL = "https://pi.dev/api/latest-version";
const UPDATE_COMMANDS = {
  self: { args: ["update", "--self"], display: "pi update --self" },
  extensions: { args: ["update", "--extensions"], display: "pi update --extensions" },
  all: { args: ["update", "--all"], display: "pi update --all" },
} as const;

type UpdateTarget = keyof typeof UPDATE_COMMANDS;

type ExtensionUpdate = Awaited<ReturnType<DefaultPackageManager["checkForAvailableUpdates"]>>[number];

interface UpdateOffer {
  piLatest?: string;
  extensions: string[];
}

function isNewer(candidate: string, current: string): boolean {
  // Match Pi's isNewerPackageVersion, including its non-semver fallback.
  const left = valid(candidate.trim());
  const right = valid(current.trim());
  return left && right ? compare(left, right) > 0 : candidate.trim() !== current.trim();
}

function progress(target: UpdateTarget, { piLatest, extensions }: UpdateOffer): string {
  const parts: string[] = [];
  if (target !== "extensions") parts.push(`Pi ${VERSION} → ${piLatest}`);
  if (target !== "self") {
    parts.push(`${extensions.length} extension${extensions.length === 1 ? "" : "s"}`);
  }
  return `Updating ${parts.join(" and ")}...`;
}

function rgb(ansi: string) {
  const match = /^\x1b\[38;2;(\d+);(\d+);(\d+)m$/.exec(ansi);
  return match && rgbColor(+match[1], +match[2], +match[3]);
}

// Preserve the accent hue, but go beyond body text in the direction of
// stronger contrast. L=0 and L=1 are OKLCH's lightness limits, not swatches.
function peak({ accent, text }: { accent: Color; text: Color }) {
  const a = colorToOklch(accent);
  const body = colorToOklch(text).l;
  const limit = body > a.l ? 1 : 0;
  return oklchColor(body + 0.45 * (limit - body), a.c * 0.45, a.h);
}

// Pi exposes appearance but not the terminal canvas RGB on Theme. Use the
// white reference luminance for light mode; tinted paper gives less contrast.
let cachedCrest: { accent: string; color: Color } | undefined;
function lightCrest(accent: Color) {
  const key = foregroundAnsi(accent, "truecolor");
  if (cachedCrest?.accent === key) return cachedCrest.color;
  const a = colorToOklch(accent);
  const white = oklchColor(1, 0, a.h);
  const linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  let low = 0, high = 1;
  for (let i = 0; i < 10; i++) {
    const amount = (low + high) / 2;
    const { r, g, b } = colorToRgb(mixColors(accent, white, amount, "oklch"));
    const y = 0.2126 * linear(r / 255) + 0.7152 * linear(g / 255) + 0.0722 * linear(b / 255);
    if (1.05 / (y + 0.05) >= 3.1) low = amount;
    else high = amount;
  }
  const color = mixColors(accent, white, low, "oklch");
  cachedCrest = { accent: key, color };
  return color;
}

// Sweep across /update for 1.2 seconds, then rest for 2.4 seconds.
function sweep(theme: Theme, ms: number): { ansi: string; next?: number } {
  const command = "/update";
  const accent = theme.getColorMode() === "truecolor" && rgb(theme.getFgAnsi("accent"));
  const phase = ms % 3600;
  if (!accent || phase >= 1200) {
    return { ansi: theme.bold(theme.fg("accent", command)), next: accent ? 3600 - phase : undefined };
  }
  const center = -2.5 + 11 * phase / 1200;
  const highlight = theme.appearance === "light"
    ? lightCrest(accent)
    : peak({ accent, text: rgb(theme.getFgAnsi("text")) ?? theme.colors.text });
  const ansi = [...command].map((letter, i) => {
    const distance = Math.min(2.5, Math.abs(i - center));
    const weight = 0.5 * (1 + Math.cos(Math.PI * distance / 2.5));
    const fg = mixColors(accent, highlight, weight, "oklch");
    return styleText(letter, { fg }, "truecolor");
  }).join("");
  return { ansi: theme.bold(ansi), next: Math.min(50, 1200 - phase) };
}

function shineWidget(ui: TUI, theme: Theme) {
  const start = performance.now();
  const row = new Text("", 1, 0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Redrawing other widgets must not postpone our next frame.
  let dirty = true;
  function advance() {
    dirty = true;
    ui.requestRender();
  }
  return {
    render(width: number) {
      if (dirty) {
        const frame = sweep(theme, performance.now() - start);
        row.setText(theme.fg("warning", "pi-updater:") + " " + frame.ansi
          + theme.fg("muted", " installs them without leaving the session."));
        dirty = false;
        if (frame.next !== undefined) {
          timer = setTimeout(advance, frame.next);
          timer.unref();
        }
      }
      return row.render(width);
    },
    invalidate() {
      clearTimeout(timer);
      dirty = true;
      row.invalidate();
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}

function piUserAgent(): string {
  const runtime = process.versions.bun
    ? `bun/${process.versions.bun}`
    : `node/${process.version}`;
  return `pi/${VERSION} (${process.platform}; ${runtime}; ${process.arch})`;
}

async function fetchLatestVersion(): Promise<string | undefined> {
  try {
    const res = await fetch(LATEST_VERSION_URL, {
      headers: {
        "User-Agent": piUserAgent(),
        accept: "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { version?: string };
    if (typeof data.version !== "string" || !data.version.trim()) return undefined;
    return data.version.trim();
  } catch {
    return undefined;
  }
}

function createPackageManager(ctx: ExtensionContext): DefaultPackageManager {
  const cwd = ctx.cwd;
  // SettingsManager.create assumes a trusted project by default, so pass
  // pi's trust decision; otherwise an untrusted project's settings apply.
  const projectTrusted = ctx.isProjectTrusted();
  const agentDir = getAgentDir();
  return new DefaultPackageManager({
    cwd,
    agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted }),
  });
}

/**
 * Check for outdated extension packages using pi's own package manager —
 * the same code path behind pi's startup "Package Updates Available" banner.
 * Network or npm failures and a stale ctx mean no extension offer.
 */
async function checkForExtensionUpdates(ctx: ExtensionContext): Promise<ExtensionUpdate[]> {
  try {
    return await createPackageManager(ctx).checkForAvailableUpdates();
  } catch {
    return [];
  }
}

async function checkUpdates(ctx: ExtensionContext, skipPi = false) {
  const [latest, extensions] = await Promise.all([
    skipPi ? undefined : fetchLatestVersion(),
    checkForExtensionUpdates(ctx),
  ]);
  const piLatest = latest && isNewer(latest, VERSION) ? latest : undefined;
  return { latest, piLatest, extensions };
}

function extensionNames(updates: ExtensionUpdate[]): string[] {
  return [...new Set(updates.map((update) => update.displayName))];
}

function packageKey(pkg: { scope: string; source: string }): string {
  return `${pkg.scope}:${pkg.source}`;
}

// An unreadable package prevents an "unchanged" verdict, but shouldn't hide
// updates we can verify for other packages after a partial failure.
async function readPackageRevisions(pi: ExtensionAPI, ctx: ExtensionContext) {
  try {
    const revisions = new Map<string, { name: string; version?: string; commit?: string }>();
    let complete = true;
    for (const pkg of createPackageManager(ctx).listConfiguredPackages()) {
      const { installedPath } = pkg;
      if (!installedPath) continue;
      let version: string | undefined;
      try {
        const manifest = JSON.parse(readFileSync(join(installedPath, "package.json"), "utf-8"));
        if (typeof manifest.version === "string") version = manifest.version;
      } catch {
        // No readable package.json: the commit below still identifies a git package.
      }
      let commit: string | undefined;
      if (existsSync(join(installedPath, ".git"))) {
        try {
          const git = await pi.exec("git", ["rev-parse", "HEAD"], { cwd: installedPath, timeout: 10_000 });
          if (git.code === 0 && !git.killed) commit = git.stdout.trim();
        } catch {
          // A readable manifest can still show a version change.
        }
        if (!commit) complete = false;
      }
      if (!version && !commit) complete = false;
      // A lookup can fail during the check but succeed during installation.
      // Use a local name rather than exposing a raw git URL in the reload prompt.
      const name = pkg.source.startsWith("npm:") ? pkg.source.slice(4) : basename(installedPath);
      revisions.set(packageKey(pkg), { name, version, commit });
    }
    return { revisions, complete };
  } catch {
    return undefined;
  }
}

/**
 * Version of the pi package a restart would launch: the package that owns
 * process.argv[1] now. npm replaces that package in place and pnpm repoints
 * its symlink, so the version changes. Installs that keep versions side by
 * side (pi.dev installer, custom update commands) leave it unchanged.
 */
function readRestartPiVersion(): string | undefined {
  try {
    let dir = dirname(realpathSync(process.argv[1]));
    while (!existsSync(join(dir, "package.json"))) {
      const parent = dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
    const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

function isBunFsPath(path: string): boolean {
  return path.includes("$bunfs") || path.includes("~BUN") || path.includes("%7EBUN");
}

/**
 * Command that re-invokes the currently running pi, regardless of what
 * `pi` on PATH points to. For Node installs this is `node <entrypoint>`;
 * for Bun standalone binaries the executable itself is pi.
 */
function currentPiCommand(args: string[]): { program: string; args: string[] } {
  const entry = process.argv[1];
  if (entry && !isBunFsPath(entry)) {
    return { program: process.execPath, args: [entry, ...args] };
  }
  return { program: process.execPath, args };
}

// The restart passes the current session itself.
const SESSION_FLAGS = new Set(["--continue", "-c", "--resume", "-r", "--no-session"]);
const SESSION_FLAGS_WITH_VALUE = new Set(["--session", "--session-id", "--fork"]);

/**
 * The arguments pi was started with, minus what must not apply twice: the
 * first prompt and attached files, and the flags that select a session.
 * A saved conversation restores its model, thinking level and name.
 * Return undefined when the arguments cannot be replayed safely.
 */
function restartFlags(argv: string[], restoresSessionState: boolean, restoresSessionName: boolean): string[] | undefined {
  const original = parseArgs(argv);
  // A key may rely on a scoped model that pi will not select on resume.
  if (original.apiKey !== undefined) return undefined;
  const droppedWithValue = new Set(SESSION_FLAGS_WITH_VALUE);
  if (restoresSessionState) {
    for (const flag of ["--provider", "--model", "--thinking"]) {
      droppedWithValue.add(flag);
    }
  }
  if (restoresSessionName) {
    droppedWithValue.add("--name");
    droppedWithValue.add("-n");
  }
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (droppedWithValue.has(arg)) {
      i++;
      continue;
    }
    if (SESSION_FLAGS.has(arg)) continue;
    // Pi's own parser decides what is prompt text or a file: argument i is
    // one exactly when it adds a message or a file to the parse.
    const before = parseArgs(argv.slice(0, i));
    const after = parseArgs(argv.slice(0, i + 1));
    if (after.messages.length > before.messages.length || after.fileArgs.length > before.fileArgs.length) continue;
    kept.push(arg);
  }
  original.messages.length = 0;
  original.fileArgs.length = 0;
  const expected: Partial<ReturnType<typeof parseArgs>> = original;
  for (const field of ["session", "sessionId", "fork", "continue", "resume", "noSession",
    ...(restoresSessionState ? ["provider", "model", "thinking"] : []),
    ...(restoresSessionName ? ["name"] : [])]) {
    delete expected[field as keyof typeof expected];
  }
  // Removing a flag-like value can make its option swallow the next flag.
  // Check the full parse, including empty prompts, diagnostics and extension flags.
  if (!isDeepStrictEqual(parseArgs(kept), expected)) return undefined;
  return kept;
}

interface InstallFailure {
  code: number;
  output: string;
}

type NativeUpdateResult = { ok: true; output: string } | { ok: false; failure: InstallFailure };

function formatInstallFailure(failure: InstallFailure, display: string): string {
  return `\`${display}\` failed (exit ${failure.code})${failure.output ? `: ${failure.output}` : ""}`;
}

async function runNativeUpdate(
  pi: ExtensionAPI,
  target: UpdateTarget,
): Promise<NativeUpdateResult> {
  const cmd = currentPiCommand([...UPDATE_COMMANDS[target].args]);
  const result = await pi.exec(cmd.program, cmd.args, { timeout: 300_000 });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  // A timed-out process is killed and can report exit code 0; treat it as failure.
  if (result.killed || result.code !== 0) {
    return {
      ok: false,
      failure: {
        code: result.code,
        output: result.killed ? ["Update timed out after 5 minutes.", output].filter(Boolean).join("\n") : output,
      },
    };
  }
  return { ok: true, output };
}

export default function (pi: ExtensionAPI) {
  const widgetKey = "pi-updater";
  let startup: ExtensionContext | undefined;

  function dismissHint() {
    const ctx = startup;
    startup = undefined;
    ctx?.ui.setWidget(widgetKey, undefined);
  }

  pi.on("session_start", (event, ctx) => {
    if (event.reason !== "startup" || !ctx.hasUI || ctx.mode !== "tui" || process.env.PI_OFFLINE) return;
    // Pi suffixes duplicate extension commands with :1, :2, etc.
    if (!pi.getCommands().some((cmd) => cmd.source === "extension" && cmd.name === "update")) return;
    startup = ctx;
    void checkUpdates(ctx, !!process.env.PI_SKIP_VERSION_CHECK).then(({ piLatest, extensions }) => {
      if (startup !== ctx || (!piLatest && !extensions.length)) return;
      ctx.ui.setWidget(widgetKey, shineWidget, { placement: "aboveEditor" });
    });
  });
  pi.on("input", dismissHint);
  pi.on("session_shutdown", dismissHint);

  function canAutoRestart(ctx: ExtensionContext): boolean {
    return ctx.hasUI && !!process.stdin.isTTY && !!process.stdout.isTTY;
  }

  function restartArguments(ctx: ExtensionContext): string[] | undefined {
    if (!canAutoRestart(ctx)) return undefined;
    const sessionFile = ctx.sessionManager.getSessionFile();
    const restoresSessionState = !!sessionFile && ctx.sessionManager.buildSessionProjection().messages.length > 0;
    // A persisted name survives even when /tree moves before the first message.
    const restoresSessionName = !!sessionFile && existsSync(sessionFile);
    const flags = restartFlags(process.argv.slice(2), restoresSessionState, restoresSessionName);
    if (!flags) return undefined;
    // Put session arguments before any trailing "--". Never show arguments:
    // they can contain credentials supplied to extensions.
    return [...(sessionFile ? ["--session", sessionFile] : ["--no-session"]), ...flags];
  }

  async function restartPi(ctx: ExtensionContext, args: string[]): Promise<boolean> {
    // A removed launch folder must not leave the terminal stopped.
    let cwd: string;
    try {
      cwd = process.cwd();
    } catch {
      return false;
    }
    const cmd = currentPiCommand(args);
    return ctx.ui.custom<boolean>((tui, _theme, _kb, done) => {
      tui.stop();
      const result = spawnSync(cmd.program, cmd.args, {
        // Original CLI paths are relative to the launch folder, not the resumed session.
        cwd,
        stdio: "inherit",
        windowsHide: false,
      });
      // After a successful handoff the parent only has to shut down.
      const ok = !result.error && (result.status === null || result.status === 0);
      if (ok) {
        // Fullscreen Pi renders its components once more as a transcript on
        // shutdown. Drop the stopped parent's view, not the child's output.
        tui.clear();
      } else {
        tui.start();
        tui.requestRender(true);
      }
      done(ok);
      return { render: () => [], invalidate: () => {} };
    });
  }

  async function doInstall(
    ctx: ExtensionCommandContext,
    target: UpdateTarget,
    offer: UpdateOffer,
    updates: ExtensionUpdate[],
  ) {
    // Installing mid-run would restart or reload under the running agent.
    if (!ctx.isIdle()) {
      ctx.ui.notify("Pi is busy. Run /update when it finishes.", "warning");
      return;
    }

    const command = UPDATE_COMMANDS[target];
    // Pi can update packages before a self-update fails. Take both snapshots
    // under the non-cancellable loader, before the user can start another run.
    const install = async () => {
      const before = target !== "self" ? await readPackageRevisions(pi, ctx) : undefined;
      const update = await runNativeUpdate(pi, target);
      const compare = target === "extensions" || (target === "all" && !update.ok);
      const after = before && compare ? await readPackageRevisions(pi, ctx) : undefined;
      return { update, before, after };
    };
    const result = await ctx.ui.custom<Awaited<ReturnType<typeof install>> | null>((tui, theme, _kb, done) => {
      const loader = new BorderedLoader(tui, theme, progress(target, offer), {
        cancellable: false,
      });
      install().then(done).catch((error) => {
        ctx.ui.notify(`Update failed: ${error instanceof Error ? error.message : String(error)}`, "error");
        done(null);
      });
      return loader;
    });

    if (!result) return;
    const { update, before, after } = result;
    if (!update.ok) {
      ctx.ui.notify(formatInstallFailure(update.failure, command.display), "error");
      if (before && after) {
        const names = new Map(updates.map(pkg => [packageKey(pkg), pkg.displayName]));
        const changed = new Set<string>();
        for (const [key, from] of before.revisions) {
          const to = after.revisions.get(key);
          if ((from.version && to?.version && from.version !== to.version)
            || (from.commit && to?.commit && from.commit !== to.commit)) {
            changed.add(names.get(key) ?? from.name);
          }
        }
        // Let the user read the failure before a reload clears the screen.
        if (changed.size && await ctx.ui.confirm("Reload updated extensions?", [...changed].join(", "))) {
          await ctx.reload();
        }
      }
      return;
    }

    if (target === "extensions") {
      // Reloading after an update that installed nothing would only bring the
      // same prompt back.
      if (before?.complete && after?.complete && isDeepStrictEqual(before.revisions, after.revisions)) {
        ctx.ui.notify(
          [`Extensions were not updated: ${offer.extensions.join(", ")}`, update.output]
            .filter(Boolean)
            .join("\n\n"),
          "warning",
        );
        return;
      }
      ctx.ui.notify("Extensions updated. Reloading...", "info");
      await ctx.reload();
      return;
    }

    const latest = offer.piLatest;
    const restartTip = ctx.sessionManager.getSessionFile()
      ? "Tip: run `pi -c` to continue this session."
      : "Tip: run `pi --no-session` to continue without a saved session.";

    // Restarting relaunches process.argv[1], so only do it when that now
    // leads to a different version than the one running.
    const updatedInPlace = (readRestartPiVersion() ?? VERSION) !== VERSION;

    const args = updatedInPlace ? restartArguments(ctx) : undefined;
    if (!args) {
      ctx.ui.notify(
        `Updated Pi to ${latest}. Restart Pi manually.\n${restartTip}`,
        "info",
      );
      return;
    }

    const ok = await restartPi(ctx, args);
    if (ok) {
      ctx.shutdown();
      return;
    }

    ctx.ui.notify(
      `Updated Pi to ${latest}. Auto-restart failed. Restart Pi manually.\n${restartTip}`,
      "error",
    );
  }

  async function showUpdatePrompt(
    ctx: ExtensionContext,
    offer: UpdateOffer,
    install: (target: UpdateTarget) => Promise<void>,
  ) {
    const { piLatest, extensions } = offer;
    if (!piLatest) return install("extensions");
    if (!extensions.length) return install("self");

    const actions = new Map<string, UpdateTarget>([
      ["Update all", "all"],
      ["Pi only", "self"],
      ["Extensions only", "extensions"],
    ]);
    const target = await ctx.ui.custom<UpdateTarget | undefined>((_tui, theme, _kb, done) => {
      const rows: [string, string][] = [["Pi", `${VERSION} → ${piLatest}`]];
      extensions.forEach((name, i) => rows.push([i === 0 ? "Extensions" : "", name]));

      const selector = new ExtensionSelectorComponent(
        "Updates",
        [...actions.keys()],
        (choice) => done(actions.get(choice)),
        () => done(undefined),
        { onToggleToolsExpanded: () => ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded()) },
      );
      // Pi's description option is a fixed string. Insert a responsive Text
      // before its choices instead, keeping the native selection across resizes.
      const column = "Extensions".length + 3;
      const details = new class extends Text {
        render(width: number) {
          const stacked = rows.some(([, value]) => column + visibleWidth(value) > width - 2);
          this.setText(rows.map(([label, value]) => {
            const prefix = stacked ? label && `${label}\n` : label.padEnd(column);
            return theme.fg("muted", prefix) + theme.fg("text", value);
          }).join("\n"));
          return super.render(width);
        }
      }("", 1, 0);
      const list = selector.children.findIndex((child) => child instanceof Container);
      selector.children.splice(list, 0, details, new Spacer(1));
      return selector;
    }, { blocked: { kind: "question", message: "Updates" } });
    if (target) await install(target);
  }

  pi.registerCommand("update", {
    description: "Install updates in this session. Choose when both Pi and extensions need updating.",
    handler: async (rawArgs, ctx) => {
      dismissHint();
      const args = rawArgs.trim();
      if (args && args !== "--test") {
        ctx.ui.notify("Usage: /update or /update --test", "warning");
        return;
      }
      if (!ctx.hasUI || ctx.mode !== "tui") {
        ctx.ui.notify("/update requires an interactive terminal.", "warning");
        return;
      }
      // The demo uses the real presentation with fixture data and an inert installer.
      if (args === "--test") {
        ctx.ui.notify("Demo only. Nothing will be changed.", "info");
        const demo = { piLatest: "99.0.0", extensions: ["example-tools", "example-prompts"] };
        await showUpdatePrompt(ctx, demo, async (target) => {
          const completed = await ctx.ui.custom<boolean>((tui, theme, _kb, done) => {
            const loader = new BorderedLoader(tui, theme, `Demo: ${progress(target, demo)}`);
            const timer = setTimeout(() => done(true), 1500);
            loader.onAbort = () => {
              clearTimeout(timer);
              done(false);
            };
            return loader;
          });
          const status = completed ? "Demo complete. Nothing changed." : "Demo cancelled. Nothing changed.";
          ctx.ui.notify(status, "info");
        });
        return;
      }

      if (process.env.PI_OFFLINE) {
        ctx.ui.notify("Disable PI_OFFLINE to check for updates.", "warning");
        return;
      }

      const result = await ctx.ui.custom<Awaited<ReturnType<typeof checkUpdates>> | null>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(tui, theme, "Checking for updates...");
        loader.onAbort = () => done(null);
        checkUpdates(ctx).then(done).catch(() => done(null));
        return loader;
      });

      if (!result) return;

      const { latest, piLatest, extensions } = result;
      if (!latest && !extensions.length) {
        ctx.ui.notify("Could not check for Pi updates.", "error");
        return;
      }

      if (!piLatest && extensions.length === 0) {
        ctx.ui.notify("Pi and extensions are up to date.", "info");
        return;
      }

      const offer = { piLatest, extensions: extensionNames(extensions) };
      await showUpdatePrompt(ctx, offer, (target) => doInstall(ctx, target, offer, extensions));
    },
  });
}
