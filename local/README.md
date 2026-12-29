# The `modified` branch

Personal build of Conflict Resolver, based on upstream 0.1.6. It merges:

- `fix/startup-scan`: scan once after the vault has loaded, not once per file
- `feat/split-view`: "Open in split view" button
- `feat/movable-window`: movable window without a blocking backdrop

The 99.x version keeps Obsidian from offering upstream updates over this build.

## Updating
1. `git fetch upstream`, review the diff (network access, eval, file deletion), then merge it into `modified`.
2. Bump the version in `manifest.json`.
3. `npm ci --ignore-scripts && npm run check && node local/ui-test.cjs main.js`
4. Copy `main.js`, `manifest.json` and `styles.css` to `.obsidian/plugins/conflict-resolver/` in each vault and restart Obsidian.
