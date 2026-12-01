# whatsapp-sync

Syncs media between two WhatsApp groups and a local folder, using [Baileys](https://github.com/WhiskeySockets/Baileys).

- **Inbound:** media posted in the "send me" group (`GROUP_ID`) is downloaded to `~/Documents/syncstaging/in`, then the message is deleted from the group.
- **Outbound:** files dropped into `~/Documents/syncstaging/out` are uploaded to the "receive me" group (`RECEIVE_GROUP_ID`), then deleted locally.

Only whitelisted file types are synced:

| Kind | Extensions |
|------|------------|
| Images | jpg, jpeg, png, gif, webp, bmp |
| Documents | pdf, doc, docx, xls, xlsx, ppt, pptx, txt, csv, rtf |
| Video | mp4, avi, mov, mkv, webm |
| Audio | mp3, wav, ogg, m4a, aac (including WhatsApp voice notes, saved as `.ogg`) |

> **Warning:** anything else is deleted, not skipped. An unsupported file dropped into `out` is removed from disk, including half-finished browser downloads (`.crdownload`, `.part`). An unsupported message in the "send me" group is deleted from the group. Don't use `out` as a download folder.

Inbound file names come from the sender. They are reduced to a plain file name (no folders, no characters Windows rejects), always end in a whitelisted extension, and never overwrite an existing file in `in`.

## Setup

Requires Node.js 18 or higher.

```sh
npm install
cp .env.example .env   # then fill in both group IDs (…@g.us)
npm start
```

On first run a `qr.png` is written to the project folder. Scan it from WhatsApp → **Settings → Linked devices → Link a device**. The login is stored in `.baileys_auth/`.

## How it works

- **One file:** `watcher.js` holds all of the app's logic.
- **Inbound:** a `messages.upsert` listener checks each item's type first, then downloads supported media with `downloadMediaMessage`. Messages are then deleted through a queue with 2 s spacing.
- **Outbound:** `OUT_DIR` is polled every 3 s, skipping files still locked by Windows. Uploads go out one at a time with a 2 s gap.
- **Failed uploads:** a file that fails to upload is retried with backoff (10 s, 20 s, 40 s, 80 s). After 5 failures it is moved to `~/Documents/syncstaging/failed` so it doesn't retry forever. Failures while disconnected don't count.
- **While disconnected:** uploads and message deletes wait and resume automatically on reconnect. A delete that keeps failing while connected is dropped after 3 tries.
- **Reconnecting:** dropped connections reconnect with exponential backoff (2 s, doubling, max 30 s). The current WhatsApp Web version is fetched at startup.
- **Login safety:** `creds.json` is written atomically (temp file + rename). Ctrl+C waits for pending writes before exiting.

## Troubleshooting

- **"login data is damaged" on start:** `.baileys_auth/creds.json` is empty or corrupt. Rename `.baileys_auth`, remove the old linked device on your phone, then run `npm start` and scan the new QR code.
- **Logged out:** delete `.baileys_auth` and restart to re-pair.
- Only run one watcher at a time. Two processes sharing `.baileys_auth` will conflict.

## Tests

```sh
npm test          # offline unit tests (mocha): reconnect, auth-state, inbound, queues
npm run test:e2e  # live end-to-end tests (Playwright)
```

The E2E suite connects to real WhatsApp with the linked device and posts real test files to both groups. Stop the watcher before running it.

## Disclaimer

Not affiliated with WhatsApp. Unofficial clients can get accounts banned; use at your own risk.

## License

See [LICENSE](LICENSE).
