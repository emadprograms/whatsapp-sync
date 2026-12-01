# whatsapp-sync

Syncs media between two WhatsApp groups and a local folder, using [Baileys](https://github.com/WhiskeySockets/Baileys).

- **Inbound:** media posted in the "send me" group (`GROUP_ID`) is downloaded to `~/Documents/syncstaging/in`, then the message is deleted from the group.
- **Outbound:** files dropped into `~/Documents/syncstaging/out` are uploaded to the "receive me" group (`RECEIVE_GROUP_ID`), then deleted locally.

Only whitelisted file types are synced (common images, documents, video and audio). Anything else is discarded.

## Setup

Requires Node.js 18 or higher.

```sh
npm install
cp .env.example .env   # then fill in both group IDs (…@g.us)
npm start
```

On first run a `qr.png` is written to the project folder. Scan it from WhatsApp → **Settings → Linked devices → Link a device**. The login is stored in `.baileys_auth/`.

## Troubleshooting

- **"login data is damaged" on start:** `.baileys_auth/creds.json` is empty or corrupt. Rename `.baileys_auth`, remove the old linked device on your phone, then run `npm start` and scan the new QR code.
- **Logged out:** delete `.baileys_auth` and restart to re-pair.
- Only run one watcher at a time. Two processes sharing `.baileys_auth` will conflict.

## Tests

```sh
npm test          # offline unit tests (mocha)
npm run test:e2e  # live end-to-end tests (Playwright)
```

The E2E suite connects to real WhatsApp with the linked device and posts real test files to both groups. Stop the watcher before running it.

## Disclaimer

Not affiliated with WhatsApp. Unofficial clients can get accounts banned; use at your own risk.

## License

See [LICENSE](LICENSE).
