# Testing locally

## Automated checks

```bash
npm ci
npm test
npm run typecheck
```

The tests run Pi's selector with simulated updates. They check that loading
the extension leaves startup to Pi, then exercise `/update`, cancellation,
the demo, installation, reload and restart. Network calls and installation
are mocked.

`npm run typecheck` checks against the Pi version in `package-lock.json`. Also verify extension loading and type compatibility against current Pi when changing the extension APIs.

## Setup

Uninstall the npm version and install from the local checkout:

```bash
pi uninstall npm:pi-updater
pi install /Users/toms/dev/pi-updater
```

Or load it directly without touching installed packages:

```bash
pi -ne -e /Users/toms/dev/pi-updater/index.ts
```

## Test the full UI flow

```
/update --test
```

Check the heading, version, package names and keyboard hints. Try all three
choices. Each simulates the corresponding native command for 1.5 seconds.
Esc or Ctrl+C closes the prompt or cancels demo progress.

The demo makes no network requests and never installs, reloads or restarts. It works with `PI_OFFLINE=1` and requires an interactive terminal. For a recording without real startup checks:

```bash
PI_OFFLINE=1 pi -ne -e /Users/toms/dev/pi-updater/index.ts --no-session
```

Then run `/update --test`.

## Screen recording

To hide skills/extensions on startup, set in `~/.pi/agent/settings.json`:

```json
{
  "quietStartup": true
}
```

## Restore npm version

```bash
pi uninstall /Users/toms/dev/pi-updater
pi install npm:pi-updater
```

## Releasing

1. Choose an unpublished version (`npm view pi-updater version` shows the current release). Update `package.json` and both root version fields in `package-lock.json`. Move the `Unreleased` changelog entries under that version and the release date.
2. Run `npm test`, `npm run typecheck`, and `npm pack --dry-run`. There is no build step: the package ships TypeScript directly. Check that the archive contains only `package.json`, `index.ts`, `README.md`, and `CHANGELOG.md`.
3. Commit the release changes on a branch and open a PR. Reference the reports with `Fixes #<issue>` and include the validation results. Squash-merge after reviewing the diff and checks.
4. Switch back to `main`, run `git pull --ff-only`, and confirm the working tree is clean. Publish from the merged commit. Check `npm whoami`; use `npm login` if needed. The account must have publish access to `pi-updater`.
5. Run `npm publish` and complete any authentication prompt. An accepted upload can remain in npm validation before becoming public. Verify both `npm view pi-updater@<version> version` and `npm view pi-updater version` report the new version. Download the published package and verify its contents. Do not republish merely because validation is taking time; published versions cannot be reused.
6. Tag the merged release commit as `v<version>` and push that tag. Do not move an existing release tag to include later documentation changes.
7. Create a GitHub Release from that tag, using the reviewed changelog entries as its notes. Mark it **Latest**: `gh release create v<version> --verify-tag --title v<version> --notes-file <release-notes-file> --latest`. A pushed Git tag alone does not update GitHub's Releases sidebar.
8. Verify the public npm version, pushed tag, and published GitHub Release all match. Only then call the release complete or announce it. Users can update with `pi update npm:pi-updater`, then `/reload`.
