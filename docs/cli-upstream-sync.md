# CLI Upstream Sync

The Electron app vendors `ReagentX/imessage-exporter` in `exporter-cli`. Upstream does not provide the app-specific contact/group picker protocol, so this repo keeps a small patch series that is replayed after each upstream refresh.

## One-command sync

From the repo root:

```bash
./sync-cli latest
```

On Windows:

```powershell
.\sync-cli.ps1 latest
```

Use an explicit upstream tag when you want a pinned update:

```bash
./sync-cli 5.0.1
```

The sync command:

- clones the requested upstream tag into a temp directory
- replaces `exporter-cli` with that clean upstream tree
- writes `exporter-cli/.standalone-upstream.json`
- applies `scripts/cli-sync/patches/*.patch`
- regenerates `Cargo.lock`
- runs `node scripts/check-cli-contract.mjs`

If a patch does not apply, the command leaves `.rej` files in `exporter-cli`. Resolve them, delete the `.rej` files, then run:

```bash
node scripts/check-cli-contract.mjs
cd exporter-cli && cargo test -p imessage-exporter
```

## Required Electron CLI contract

The Electron app depends on these fork-only CLI behaviors:

- `--list-contacts` prints machine-readable chat rows:
  - `CONTACT|contact_id|message_count|first_date|last_date|chat_ids|display_name`
  - `GROUP|name|message_count|first_date|last_date|participants|chat_ids|participant_handles`
- GUI exports pass list-contact `chat_ids` back to the CLI via `--chat-ids`, so selected rows export by exact `chat.ROWID` instead of re-matching names or phone numbers
- export progress emits stdout lines prefixed with `PROGRESS_JSON: `
- `--video-stills` exports a picture of each video in place of the video, which would dominate upload size. The CLI cannot decode video, so for each one it prints `VIDEO_STILL_JSON: {"source":…,"output":…}` on stdout and waits for a line on stdin: `ok` once the app has written the JPEG to `output`, anything else when there is none. A video without a picture is written as `Attachment missing!`, never as a path or file name, which would be printed in the book
- `--start-date` and `--end-date` work on every database: Macs before High Sierra and iPhones before iOS 11 store message dates in seconds, newer ones in nanoseconds. Upstream only compares nanoseconds, which drops every message from an old database
- `--end-date` is exclusive (messages sent before that day), so the app passes the day after the one the customer picked
- when an `Archive` folder of `.ichat` transcripts sits beside `chat.db`, messages missing from the database are read from it. They are merged into a temporary copy of the database, so listing and export work as usual and the customer's files are never changed. Conversations found only in transcripts get chat IDs derived from the conversation, because the app lists and exports in separate runs
- no-match filtered exports emit `No chatrooms were found with the supplied contacts.`

Run the contract check any time CLI code changes:

```bash
node scripts/check-cli-contract.mjs
```

## Refreshing the patch after a successful port

After manually resolving an upstream sync and confirming the app contract still works, regenerate the patch from the synced upstream tag recorded in `exporter-cli/.standalone-upstream.json`:

```bash
node scripts/cli-sync/create-electron-contract-patch.mjs
```

If you intentionally need to compare against a different upstream tag, pass that tag with `--force`.

Commit the updated `exporter-cli`, metadata file, and refreshed patch together. The next upstream update will replay that patch against the new tag.
