import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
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
import { visibleWidth } from "@earendil-works/pi-tui";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";

const LATEST_VERSION_URL = "https://pi.dev/api/latest-version";
const UPDATE_COMMANDS = {
  self: { args: ["update", "--self"], display: "pi update --self" },
  extensions: { args: ["update", "--extensions"], display: "pi update --extensions" },
  all: { args: ["update", "--all"], display: "pi update --all" },
} as const;

type UpdateTarget = keyof typeof UPDATE_COMMANDS;

interface UpdateOffer {
  piLatest?: string;
  extensions: string[];
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

function parseVersion(version: string): ParsedVersion | undefined {
  const match = version
    .trim()
    .match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!match) return undefined;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4],
  };
}

function isNewer(candidate: string, current: string): boolean {
  const left = parseVersion(candidate);
  const right = parseVersion(current);
  if (!left || !right) return false;
  if (left.major !== right.major) return left.major > right.major;
  if (left.minor !== right.minor) return left.minor > right.minor;
  if (left.patch !== right.patch) return left.patch > right.patch;
  if (left.prerelease === right.prerelease) return false;
  if (!left.prerelease) return true;
  if (!right.prerelease) return false;
  return left.prerelease.localeCompare(right.prerelease) > 0;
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
async function checkForExtensionUpdates(ctx: ExtensionContext): Promise<string[]> {
  try {
    const updates = await createPackageManager(ctx).checkForAvailableUpdates();
    return [...new Set(updates.map((update) => update.displayName))];
  } catch {
    return [];
  }
}

/**
 * What is installed for every configured package: its package.json version
 * and, for a git checkout, its commit. Undefined when that cannot be read.
 */
async function readPackageRevisions(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<string | undefined> {
  try {
    const revisions: string[] = [];
    for (const { source, scope, installedPath } of createPackageManager(ctx).listConfiguredPackages()) {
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
        const git = await pi.exec("git", ["rev-parse", "HEAD"], { cwd: installedPath, timeout: 10_000 });
        commit = git.stdout.trim();
        if (git.code !== 0 || git.killed || !commit) throw new Error(`No commit for ${source}`);
      }
      // Two unreadable snapshots would compare equal and hide a real update.
      if (version === undefined && commit === undefined) throw new Error(`No revision for ${source}`);
      revisions.push([scope, source, version, commit].join(" "));
    }
    return revisions.join("\n");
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
  const output = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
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
      tui.start();
      tui.requestRender(true);
      done(!result.error && (result.status === null || result.status === 0));
      return { render: () => [], invalidate: () => {} };
    });
  }

  async function doInstall(
    ctx: ExtensionCommandContext,
    target: UpdateTarget,
    offer: UpdateOffer,
  ) {
    // Installing mid-run would restart or reload under the running agent.
    if (!ctx.isIdle()) {
      ctx.ui.notify("Pi is busy. Run /update when it finishes.", "warning");
      return;
    }

    const command = UPDATE_COMMANDS[target];
    // Not cancellable: closing the loader would leave `pi update` running unseen.
    const result = await ctx.ui.custom<{ output: string; unchanged: boolean } | null>((tui, theme, _kb, done) => {
      const loader = new BorderedLoader(tui, theme, `Running ${command.display}...`, {
        cancellable: false,
      });

      // `pi update` exits 0 even when stale npm metadata kept every package at
      // its old version, so compare what is installed before and after. This
      // runs under the loader, which keeps the user from starting a run.
      const install = async () => {
        const before = target === "extensions" ? await readPackageRevisions(pi, ctx) : undefined;
        const update = await runNativeUpdate(pi, target);
        const unchanged =
          update.ok && before !== undefined && before === (await readPackageRevisions(pi, ctx));
        return { update, unchanged };
      };

      install()
        .then(({ update, unchanged }) => {
          if (update.ok) {
            done({ output: update.output, unchanged });
          } else {
            ctx.ui.notify(formatInstallFailure(update.failure, command.display), "error");
            done(null);
          }
        })
        .catch((error) => {
          ctx.ui.notify(
            `Update failed: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
          done(null);
        });

      return loader;
    });

    if (!result) return;

    if (target === "extensions") {
      // Reloading after an update that installed nothing would only bring the
      // same prompt back.
      if (result.unchanged) {
        ctx.ui.notify(
          [`Extensions were not updated: ${offer.extensions.join(", ")}`, result.output]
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

    const latest = offer.piLatest ?? "latest";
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

    // No confirmation: choosing the update option was the consent, and the
    // restart relaunches straight into the current session.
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
    const actions = new Map<string, UpdateTarget>();
    if (piLatest && extensions.length) {
      actions.set("Update all", "all");
      actions.set("Pi only", "self");
      actions.set("Extensions only", "extensions");
    } else if (piLatest) {
      actions.set("Update Pi", "self");
    } else {
      actions.set("Update extensions", "extensions");
    }

    // ui.select doesn't expose the native selector's separate description.
    const target = await ctx.ui.custom<UpdateTarget | undefined>((tui, theme, _kb, done) => {
      const rows: [string, string][] = [];
      if (piLatest) rows.push(["Pi", `${VERSION} → ${piLatest}`]);
      extensions.forEach((name, i) => rows.push([i === 0 ? "Extensions" : "", name]));

      // Stack long values instead of wrapping a version or leaving a blank indent.
      const column = "Extensions".length + 3;
      const stacked = rows.some(([, value]) => column + visibleWidth(value) > tui.terminal.columns - 2);
      const description = rows.map(([label, value]) => {
        const prefix = stacked ? label && `${label}\n` : label.padEnd(column);
        return theme.fg("muted", prefix) + theme.fg("text", value);
      }).join("\n");

      return new ExtensionSelectorComponent(
        "Updates",
        [...actions.keys()],
        (choice) => done(actions.get(choice)),
        () => done(undefined),
        {
          description,
          onToggleToolsExpanded: () => ctx.ui.setToolsExpanded(!ctx.ui.getToolsExpanded()),
        },
      );
    }, { blocked: { kind: "question", message: "Updates" } });
    if (target) await install(target);
  }

  pi.registerCommand("update", {
    description: "Update Pi and extensions",
    handler: async (rawArgs, ctx) => {
      // The demo uses the real presentation with fixture data and an inert installer.
      if (rawArgs?.trim() === "--test") {
        if (!ctx.hasUI || ctx.mode !== "tui") {
          ctx.ui.notify("The update demo requires an interactive terminal.", "warning");
          return;
        }
        ctx.ui.notify("Demo only. Nothing will be changed.", "info");
        await showUpdatePrompt(ctx, {
          piLatest: "99.0.0",
          extensions: ["example-tools", "example-prompts"],
        }, async (target) => {
          const completed = await ctx.ui.custom<boolean>((tui, theme, _kb, done) => {
            const loader = new BorderedLoader(tui, theme, `Demo: ${UPDATE_COMMANDS[target].display}...`);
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

      const result = await ctx.ui.custom<{
        latest: string | undefined;
        extensions: string[];
      } | null>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(tui, theme, "Checking for updates...");
        loader.onAbort = () => done(null);
        Promise.all([fetchLatestVersion(), checkForExtensionUpdates(ctx)])
          .then(([latest, extensions]) => done({ latest, extensions }))
          .catch(() => done(null));
        return loader;
      });

      if (!result) return;

      const { latest, extensions } = result;
      if (!latest && !extensions.length) {
        ctx.ui.notify("Could not check for Pi updates.", "error");
        return;
      }

      const piLatest = latest && isNewer(latest, VERSION) ? latest : undefined;

      if (!piLatest && extensions.length === 0) {
        ctx.ui.notify("Pi and extensions are up to date.", "info");
        return;
      }

      const offer = { piLatest, extensions };
      await showUpdatePrompt(ctx, offer, (target) => doInstall(ctx, target, offer));
    },
  });
}
