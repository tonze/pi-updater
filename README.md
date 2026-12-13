# pi-updater

Run `/update` in [Pi](https://pi.dev) to check for updates and choose what to
install without leaving your session.

- npm: https://www.npmjs.com/package/pi-updater
- repo: https://github.com/tonze/pi-updater

<img width="800" alt="Combined Pi and extension update prompt with Update all selected" src="https://raw.githubusercontent.com/tonze/pi-updater/main/docs/images/update-prompt.png" />

*Simulated updates.*

Pi checks for updates at startup. pi-updater checks on demand and installs
updates with Pi's native `pi update` command.

If you're upgrading pi-updater, you'll still see Pi's startup notices, but
not a second notice from the extension.

## Installation

```bash
pi install npm:pi-updater
```

Requires Pi 1.0.0 or later. For older versions of Pi, pin pi-updater to 0.5.1:

```bash
pi install npm:pi-updater@0.5.1
```

## Usage

Run `/update` in an interactive Pi terminal. It checks Pi's update service
and asks Pi's package manager for available extension updates. Pinned and
local packages are excluded.

When both have updates, use the arrow keys to choose and Enter to install:

| Choice | Command | After installation |
| --- | --- | --- |
| **Update all** (default) | `pi update --all` | Restart Pi in the current session |
| **Pi only** | `pi update --self` | Restart Pi in the current session |
| **Extensions only** | `pi update --extensions` | Reload extensions in place |

If only one has updates, the prompt offers **Update Pi** or **Update extensions**.
Press Esc or Ctrl+C to cancel the check or close the prompt. Once installation
starts, you can't cancel it.

If **Update all** fails after updating extensions, pi-updater shows which
extensions changed on disk and asks whether to reload them.

`PI_OFFLINE=1` disables the check. `PI_SKIP_VERSION_CHECK` doesn't affect
manual checks.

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
