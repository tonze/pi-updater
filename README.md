# pi-updater

Run `/update` in [Pi](https://pi.dev) to install Pi and extension updates
without leaving your session.

- npm: https://www.npmjs.com/package/pi-updater
- repo: https://github.com/tonze/pi-updater

<img width="800" alt="Combined Pi and extension update prompt with Update all selected" src="https://raw.githubusercontent.com/tonze/pi-updater/main/docs/images/update-prompt.png" />

*Simulated updates.*

Pi's startup banners tell you what's available. pi-updater checks in the
background and adds one line above the editor when it finds updates:

> pi-updater: run /update to install the Pi and extension updates without leaving this session.

The line names only the kind of update available. It disappears when you
send your first prompt or run `/update`.

## Installation

```bash
pi install npm:pi-updater
```

Requires Pi 1.0.0 or later. For older versions of Pi, pin pi-updater to 0.5.1:

```bash
pi install npm:pi-updater@0.5.1
```

## Usage

Run `/update` in an interactive Pi terminal. It checks again, then installs
with Pi's own `pi update` command. Pinned and local packages are excluded.

**If only Pi or only extensions have updates, installation starts immediately.**
Pi restarts in the same session when possible. Extension-only updates reload
in place.

When both have updates, use the arrow keys to choose and Enter to install:

| Choice | Command | After installation |
| --- | --- | --- |
| **Update all** (default) | `pi update --all` | Restart Pi in the current session |
| **Pi only** | `pi update --self` | Restart Pi in the current session |
| **Extensions only** | `pi update --extensions` | Reload extensions in place |

Press Esc or Ctrl+C to cancel the check or close the prompt. Once installation
starts, you can't cancel it.

If **Update all** fails after updating extensions, pi-updater shows which
extensions changed on disk and asks whether to reload them.

`PI_OFFLINE=1` disables startup and manual checks. `PI_SKIP_VERSION_CHECK`
skips only the Pi version check at startup. `/update` still checks both.

### Restarts

If Pi was updated next to the running version instead of in place, as the
pi.dev installer and some custom update commands do, pi-updater asks you
to restart Pi yourself. A `--no-session` run stays ephemeral across a restart.

The restart keeps your launch flags except for the initial prompt, attached
files and session selectors. When a saved session has messages, Pi restores
the provider, model and thinking level from the session, so the restart omits
`--provider`, `--model` and `--thinking`. Once the session is saved to disk,
it also omits `--name` to preserve a name set with `/name`.

If you started Pi with `--api-key` or pi-updater can't rebuild the arguments
safely, it asks you to restart Pi yourself.

### Demo

Run `/update --test` to try the same prompt with simulated updates, even
offline. Choosing an action only shows progress. The demo never contacts the
update service, installs packages, reloads extensions or restarts Pi.

## Limitations

RPC mode doesn't support the interactive progress view. Use `/update` in
a Pi terminal.

Pi's native updater determines which installations can update automatically.
Standalone binary installs receive download instructions. Windows self-update
supports npm and pnpm installs only.

## Updating pi-updater itself

```bash
pi update npm:pi-updater
```

## License

MIT
