# Drive Vault Keeper

Back up an Obsidian vault to a dedicated Google Drive folder and restore it to another device without changing the file contents. Supports macOS, Windows, and Android.

## Version 1.0.4

- Resumable, chunked uploads: on interruption, ask Drive which bytes it received, then continue from the confirmed position. Sessions are saved locally so a subsequent Push can resume an unchanged file. Expired sessions restart with a stable file ID.
- Compare file contents using Drive checksums instead of treating equal byte lengths as equal content. Desktop uploads and hashes use bounded chunks. Mobile retains the configurable file-size limit.
- Verify uploaded bytes and restored files. Desktop restore writes to a temporary file, verifies it, then replaces the target; a partial download leaves the previous file in place.
- Distinguish successful, identical, size-limited and failed files; a partial run is not marked as a successful daily backup.
- Retry transient network and quota-rate errors with backoff; refresh access tokens after HTTP 401. Never retry a permanent permission denial indefinitely.
- Detect duplicate normalized paths; leave ambiguous entries untouched. A partial restore cannot prune local files. Automatic Push also leaves newer, differing remote files untouched.

### Installation

Open **Settings → Community plugins → Browse**, search **Drive Vault Keeper** and select Install/Update, then Enable. Alternatively, download the three release assets (`main.js`, `manifest.json`, `styles.css`) into `.obsidian/plugins/drive-vault-keeper` while the plugin is disabled. Do not replace `data.json`, which contains your account and settings. Re-enable the plugin.

### Usage

1. In Settings → Drive Vault Keeper enter or retain your OAuth Client ID, Client Secret and Refresh Token. Keep the refresh token and plug-in data private. Version 1.0.4 removes embedded default OAuth credentials; existing saved settings are retained, while fresh installations require their own OAuth credentials.
2. Select your Drive target folder and configure the desktop daily schedule.
3. Open the cloud dashboard. **Push** backs up from this device to Drive; **Pull** restores from Drive onto this device. These are directional operations, not a conflict-merging bidirectional sync. Manual Push/Pull can overwrite files on the destination when content differs; keep another verified copy of important files.
4. If a connection stops, run Push again. It skips verified identical files and attempts to resume an unchanged interrupted file. If a session has expired, it restarts that file. Changing the source file also starts a new session.
5. Review the final counters. Mobile size-limited files are not backed up or restored; use a desktop for them. Resolve conflicting or newer remote files manually. Enable the optional local-pruning setting only when intentional.

### Tests

Run `node --test tests/keeper.test.cjs` with Node 22 or newer. Tests use fake files and a fake Drive transport, covering partial responses, reconnects, expired sessions, checksum comparison, mobile limits, restore integrity, ambiguous paths, and token renewal. No real credentials or vault data are included.
