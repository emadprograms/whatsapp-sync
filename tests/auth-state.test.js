'use strict';

// Regression tests for the "groups stopped working" outage of 2026-12-01:
// creds.json was truncated to 0 bytes by an abrupt exit during a non-atomic
// write, and Baileys silently replaced it with a brand-new unpaired identity.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const EventEmitter = require('events');
const { expect } = require('chai');
const sinon = require('sinon');
const { initAuthCreds, BufferJSON } = require('@whiskeysockets/baileys');
const watcher = require('../watcher.js');

const {
    startClient,
    assertAuthStateUsable,
    AuthStateCorruptError,
    loadAuthStateSafely,
    waitForPendingAuthWrites,
    cleanupSocket,
    getReconnectAttempt,
    resetReconnectState,
} = watcher;

const WATCHER_PATH = path.join(__dirname, '..', 'watcher.js');

function makeTmpDir(prefix = 'wa-auth-test-') {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function realisticCreds() {
    // initAuthCreds() + a history list so the file has a realistic multi-KB size
    const creds = initAuthCreds();
    creds.processedHistoryMessages = Array.from({ length: 40 }, (_, k) => ({
        key: { remoteJid: '123@s.whatsapp.net', id: `MSGID${'X'.repeat(28)}${k}` },
        messageTimestamp: 1700000000 + k,
    }));
    return creds;
}

function writeCreds(dir, contents) {
    const data = typeof contents === 'string' ? contents : JSON.stringify(contents, BufferJSON.replacer);
    fs.writeFileSync(path.join(dir, 'creds.json'), data);
}

function readCredsJson(dir) {
    return JSON.parse(fs.readFileSync(path.join(dir, 'creds.json'), 'utf8'), BufferJSON.reviver);
}

describe('Auth state integrity (creds.json)', function () {
    const tmpDirs = [];
    const tmp = () => {
        const d = makeTmpDir();
        tmpDirs.push(d);
        return d;
    };

    after(function () {
        for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
    });

    describe('assertAuthStateUsable()', function () {
        it('rejects a 0-byte creds.json (the truncated-write case that broke both groups)', function () {
            const dir = tmp();
            writeCreds(dir, '');
            expect(() => assertAuthStateUsable(dir)).to.throw(AuthStateCorruptError, /creds\.json/);
        });

        it('rejects a partially written creds.json', function () {
            const dir = tmp();
            const full = JSON.stringify(realisticCreds(), BufferJSON.replacer);
            writeCreds(dir, full.slice(0, Math.floor(full.length / 2)));
            expect(() => assertAuthStateUsable(dir)).to.throw(AuthStateCorruptError);
        });

        it('rejects a whitespace-only creds.json', function () {
            const dir = tmp();
            writeCreds(dir, '  \r\n');
            expect(() => assertAuthStateUsable(dir)).to.throw(AuthStateCorruptError);
        });

        it('rejects valid JSON that has no identity keys', function () {
            const dir = tmp();
            writeCreds(dir, '{}');
            expect(() => assertAuthStateUsable(dir)).to.throw(AuthStateCorruptError, /identity keys/);
        });

        it('accepts a complete creds.json', function () {
            const dir = tmp();
            writeCreds(dir, realisticCreds());
            expect(() => assertAuthStateUsable(dir)).to.not.throw();
        });

        it('accepts a missing auth folder (first run -> fresh QR pairing)', function () {
            const dir = path.join(tmp(), 'does-not-exist');
            expect(() => assertAuthStateUsable(dir)).to.not.throw();
        });

        it('accepts an auth folder without creds.json (fresh QR pairing)', function () {
            const dir = tmp();
            expect(() => assertAuthStateUsable(dir)).to.not.throw();
        });
    });

    describe('startClient() with the default (real) auth loader', function () {
        let clock;

        beforeEach(function () {
            // fake timers: a regression must never be able to fire a real reconnect
            clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
            resetReconnectState();
        });

        afterEach(function () {
            cleanupSocket();
            resetReconnectState();
            clock.restore();
            sinon.restore();
        });

        function fakeSocket() {
            const sock = { ev: new EventEmitter(), ws: { close: sinon.stub() } };
            sock.ev.flush = sinon.stub();
            return sock;
        }

        it('refuses to start (no socket, no reconnect loop, creds untouched) when creds.json is empty', async function () {
            const dir = tmp();
            writeCreds(dir, '');
            const createSocket = sinon.stub().returns(fakeSocket());
            const fetchVersion = sinon.stub().resolves({ version: [2, 3000, 1], isLatest: true });
            const errLog = sinon.stub(console, 'error');

            const sock = await startClient({ authDir: dir, createSocket, fetchVersion });

            errLog.restore();
            expect(sock).to.be.null;
            expect(createSocket.called, 'must not connect with a fresh, unpaired identity').to.be.false;
            expect(getReconnectAttempt(), 'must not enter the reconnect loop').to.equal(0);
            expect(fs.statSync(path.join(dir, 'creds.json')).size, 'damaged creds must not be overwritten').to.equal(0);
            expect(errLog.args.flat().join(' ')).to.match(/\.baileys_auth|auth/i);
        });

        it('starts normally and hands the stored identity to the socket when creds.json is valid', async function () {
            const dir = tmp();
            const creds = realisticCreds();
            writeCreds(dir, creds);
            const fake = fakeSocket();
            const createSocket = sinon.stub().returns(fake);
            const fetchVersion = sinon.stub().resolves({ version: [2, 3000, 1], isLatest: true });

            const sock = await startClient({ authDir: dir, createSocket, fetchVersion });

            expect(sock).to.equal(fake);
            expect(createSocket.calledOnce).to.be.true;
            const passedCreds = createSocket.firstCall.args[0].auth.creds;
            expect(Buffer.from(passedCreds.noiseKey.public).equals(Buffer.from(creds.noiseKey.public))).to.be.true;
        });
    });

    describe('crash-safe creds persistence', function () {
        it('saveCreds() writes a complete creds.json and leaves no temp file behind', async function () {
            const dir = tmp();
            writeCreds(dir, realisticCreds());
            const { state, saveCreds } = await loadAuthStateSafely(dir);

            state.creds.accountSyncCounter = 7;
            await saveCreds();

            expect(readCredsJson(dir).accountSyncCounter).to.equal(7);
            expect(fs.readdirSync(dir)).to.deep.equal(['creds.json']);
        });

        it('waitForPendingAuthWrites() resolves only after an in-flight save has landed', async function () {
            const dir = tmp();
            writeCreds(dir, realisticCreds());
            const { state, saveCreds } = await loadAuthStateSafely(dir);

            state.creds.accountSyncCounter = 42;
            saveCreds(); // not awaited, like the creds.update listener
            await waitForPendingAuthWrites();

            expect(readCredsJson(dir).accountSyncCounter).to.equal(42);
        });

        it('an abrupt process exit during saveCreds() never leaves an empty or partial creds.json', function () {
            this.timeout(180000);
            const trials = 16;
            const outcomes = { valid: 0, empty: 0, invalid: 0, childFailed: 0 };
            const home = tmp();

            for (let i = 0; i < trials; i++) {
                const dir = tmp();
                writeCreds(dir, realisticCreds());
                const child = `
                    const w = require(${JSON.stringify(WATCHER_PATH)});
                    w.loadAuthStateSafely(${JSON.stringify(dir)}).then(({ state, saveCreds }) => {
                        state.creds.accountSyncCounter = 1;
                        saveCreds();
                        setTimeout(() => process.exit(0), ${i % 4}); // killed mid-write
                    });
                `;
                const result = spawnSync(process.execPath, ['-e', child], {
                    cwd: home, // keep dotenv away from the real .env
                    env: {
                        ...process.env,
                        GROUP_ID: 'test-send@g.us',
                        RECEIVE_GROUP_ID: 'test-receive@g.us',
                        USERPROFILE: home,
                        HOME: home,
                    },
                    stdio: 'ignore',
                    timeout: 60000,
                });
                if (result.status !== 0) outcomes.childFailed++;

                const raw = fs.readFileSync(path.join(dir, 'creds.json'), 'utf8');
                if (raw.length === 0) outcomes.empty++;
                else {
                    try {
                        const parsed = JSON.parse(raw);
                        if (parsed.noiseKey && parsed.signedIdentityKey) outcomes.valid++;
                        else outcomes.invalid++;
                    } catch {
                        outcomes.invalid++;
                    }
                }
            }

            expect(outcomes, JSON.stringify(outcomes)).to.deep.equal({ valid: trials, empty: 0, invalid: 0, childFailed: 0 });
        });
    });
});
