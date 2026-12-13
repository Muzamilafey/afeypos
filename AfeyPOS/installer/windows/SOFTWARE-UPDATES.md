# Afey POS Windows software updates

## Updates from every default-branch commit

The default update source is **Latest commit**. Afey POS checks GitHub once daily at 09:00 Africa/Nairobi; opening or refreshing the Software updates page only reads the saved result. Every commit pushed to the repository's default branch is discoverable at the next daily check; GitHub Actions and a release tag are not required. The updater pins the commit SHA, downloads the GitHub source archive over HTTPS, checks the signed request and archive structure, then runs `npm ci` and the production build in a staging folder. It swaps the app only after the build succeeds, the database backup is verified, tills are idle, and the restarted server passes its health check. Automatic installation remains off by default. Stable and beta immutable releases remain available as alternate update sources.

The commit feed offers the newest default-branch commit. A newer push replaces the feed's current candidate; the updater does not show a selectable list of historical commits. Commits that change files in a `migration` or `migrations` directory are blocked because this installer has no reviewed database migration runner. Keep the default branch production-ready: commit updates run the build and health checks during installation, but do not run the repository's test suite before becoming available.

The first install that enables commit updates must include the updated server and independent Windows updater helper. Rerun the current Administrator installer once to refresh both; after that, commit updates can use the built-in updater.

## Optional stable and beta releases

1. Protect `main` and version tags with the repository's review rules.
2. Create the `release-approval` GitHub Actions environment and require release reviewers.
3. Enable immutable releases in repository settings. The updater ignores releases unless GitHub returns `immutable: true`; the release workflow also checks this after publication.
4. Merge and review the source on `main`, set `AfeyPOS/package.json` to the intended version, create the matching `vX.Y.Z` tag on that merge, then dispatch **Approved Afey POS release** with the tag and stable/beta channel.
5. The workflow tests and builds the tagged source, packages it, generates a SHA-256 manifest and publishes the release. Stable tags must be normal semver; beta tags must be prereleases.

Do not publish the same version tag twice. Immutable releases are intentionally one-way; use a new version and tag to correct a release.

## Windows installation and operations

The Administrator installer creates `C:\AfeyPOS\updates` (or a sibling `updates` directory beside a custom install path), restricts it to Administrators and SYSTEM, saves the protected helper and local service credentials there, and registers **AfeyPOS Software Updater** as a SYSTEM scheduled task. Rerun the current installer as Administrator to add or repair the updater on an existing installation. `server\.env`, MongoDB, and uploads remain in their existing data locations.

Updates are staged on the same volume, require at least 6 GB of free space, and are blocked if a sale request or till shift is active. The helper writes a signed progress record, makes and verifies a full application-level MongoDB backup, preserves configuration and uploads, downloads only the immutable official release asset, checks its SHA-256, builds the staged app, and switches directories. A startup recovery journal restores the old app or completes a healthy new app after an interrupted activation. Backups and diagnostics remain in the update data directory until an administrator removes them.

Automatic updates are off by default. Owners and business administrators can choose stable or beta, a server-local maintenance time, or a one-time schedule in **Settings → Software Updates**. A schedule waits while tills are open and retries after temporary network failures.

The current release format rejects database migrations because this application does not yet have a reviewed updater migration runner. Do not add a migration to an update release until a backward-compatible migration executor and its rollback/recovery tests are implemented.

## Verification before enabling production updates

Run `npm test`, `npm run typecheck`, and `npm run build` on the release candidate. Then use a disposable Windows installation with separate MongoDB data to verify installation, successful activation, active-shift postponement, network interruption, dependency failure, process interruption during directory activation, automatic rollback, and a second update using the refreshed helper. Do not claim production readiness until that Windows acceptance run passes.
