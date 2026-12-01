'use strict';

// Deletion queue + outbound retry regression tests.
// 1. `sock` outlives its connection, so the old `!sock` guards never fired:
//    deletes attempted while disconnected were shifted off the queue and lost.
// 2. A file that permanently failed to upload was retried every 3 s forever.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');
const sinon = require('sinon');
const { Boom } = require('@hapi/boom');
const {
    queueMessageDeletion,
    processDeletionQueue,
    getPendingDeletions,
    processOutboundFile,
    scanOutboundDir,
    uploadRetryDelay,
    isConnectionError,
    MAX_DELETE_ATTEMPTS,
    MAX_UPLOAD_ATTEMPTS,
    __setConnectionForTests,
    __resetQueuesForTests,
    __clearOutboundQueueForTests,
} = require('../watcher.js');

const connectionClosed = () => new Boom('Connection Closed', { statusCode: 428 });

function fakeSocket(sendImpl) {
    return { sendMessage: sinon.spy(sendImpl || (async () => ({}))) };
}

describe('Queues while disconnected / failing', function () {
    let clock;

    beforeEach(function () {
        __resetQueuesForTests();
        __setConnectionForTests(undefined, false);
    });

    afterEach(function () {
        if (clock) clock.restore();
        clock = null;
        __resetQueuesForTests();
        __setConnectionForTests(undefined, false);
        sinon.restore();
    });

    describe('isConnectionError()', function () {
        it('recognises Baileys connection-closed / connection-lost errors only', function () {
            expect(isConnectionError(connectionClosed())).to.be.true;
            expect(isConnectionError(new Boom('lost', { statusCode: 408 }))).to.be.true;
            expect(isConnectionError(new Boom('bad request', { statusCode: 400 }))).to.be.false;
            expect(isConnectionError(new Error('plain'))).to.be.false;
        });
    });

    describe('deletion queue', function () {
        const key = (id) => ({ remoteJid: 'g@g.us', id, fromMe: true });

        it('keeps deletes queued while disconnected (does not drop them)', async function () {
            const sockStub = fakeSocket();
            __setConnectionForTests(sockStub, false); // socket object exists, connection is down

            queueMessageDeletion(key('A'));
            await processDeletionQueue();

            expect(sockStub.sendMessage.called).to.be.false;
            expect(getPendingDeletions().map((e) => e.key.id)).to.deep.equal(['A']);
        });

        it('sends the queued deletes once connected again', async function () {
            clock = sinon.useFakeTimers();
            __setConnectionForTests(fakeSocket(), false);
            queueMessageDeletion(key('A'));
            queueMessageDeletion(key('B'));
            await processDeletionQueue();

            const sockStub = fakeSocket();
            __setConnectionForTests(sockStub, true);
            const run = processDeletionQueue();
            await clock.tickAsync(5000);
            await run;

            expect(sockStub.sendMessage.callCount).to.equal(2);
            expect(sockStub.sendMessage.firstCall.args[1]).to.deep.equal({ delete: key('A') });
            expect(getPendingDeletions()).to.deep.equal([]);
        });

        it('keeps the delete without counting an attempt when the socket drops mid-send', async function () {
            const sockStub = fakeSocket(async () => { throw connectionClosed(); });
            __setConnectionForTests(sockStub, true);

            queueMessageDeletion(key('A'));
            clock = sinon.useFakeTimers();
            await clock.tickAsync(5000);

            const pending = getPendingDeletions();
            expect(pending).to.have.length(1);
            expect(pending[0].attempts).to.equal(0);
        });

        it(`gives up on a delete after ${MAX_DELETE_ATTEMPTS} real failures without blocking the others`, async function () {
            clock = sinon.useFakeTimers();
            const sockStub = fakeSocket(async (jid, { delete: k }) => {
                if (k.id === 'BAD') throw new Boom('forbidden', { statusCode: 403 });
                return {};
            });
            __setConnectionForTests(sockStub, true);

            queueMessageDeletion(key('BAD'));
            queueMessageDeletion(key('GOOD'));
            await clock.tickAsync(30000);

            const ids = sockStub.sendMessage.getCalls().map((c) => c.args[1].delete.id);
            expect(ids.filter((id) => id === 'BAD')).to.have.length(MAX_DELETE_ATTEMPTS);
            expect(ids.indexOf('GOOD')).to.equal(1); // GOOD was not stuck behind BAD
            expect(getPendingDeletions()).to.deep.equal([]);
        });
    });

    describe('outbound uploads', function () {
        let sandbox;
        let outDir;
        let failedDir;

        beforeEach(function () {
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-outbound-'));
            outDir = path.join(sandbox, 'out');
            failedDir = path.join(sandbox, 'failed');
            fs.mkdirSync(outDir);
        });

        afterEach(function () {
            fs.rmSync(sandbox, { recursive: true, force: true });
        });

        const drop = (name, content = 'data') => {
            const p = path.join(outDir, name);
            fs.writeFileSync(p, content);
            return p;
        };
        const opts = (extra = {}) => ({ groupId: 'receive@g.us', failedDir, ...extra });

        it('uploads, then deletes the local file', async function () {
            const sockStub = fakeSocket();
            __setConnectionForTests(sockStub, true);
            const p = drop('doc.pdf');

            expect(await processOutboundFile(p, 'doc.pdf', opts())).to.equal('uploaded');
            expect(sockStub.sendMessage.firstCall.args[0]).to.equal('receive@g.us');
            expect(sockStub.sendMessage.firstCall.args[1]).to.include({ fileName: 'doc.pdf', mimetype: 'application/pdf' });
            expect(fs.existsSync(p)).to.be.false;
        });

        it('does not try to upload while disconnected and keeps the file', async function () {
            const sockStub = fakeSocket();
            __setConnectionForTests(sockStub, false);
            const p = drop('doc.pdf');

            expect(await processOutboundFile(p, 'doc.pdf', opts())).to.equal('disconnected');
            expect(sockStub.sendMessage.called).to.be.false;
            expect(fs.existsSync(p)).to.be.true;
        });

        it('does not count a socket drop mid-upload as a failure', async function () {
            __setConnectionForTests(fakeSocket(async () => { throw connectionClosed(); }), true);
            const p = drop('doc.pdf');

            for (let i = 0; i < MAX_UPLOAD_ATTEMPTS + 2; i++) {
                expect(await processOutboundFile(p, 'doc.pdf', opts())).to.equal('disconnected');
            }
            expect(fs.existsSync(p)).to.be.true;
            expect(scanOutboundDir(outDir)).to.deep.equal(['doc.pdf']); // no backoff applied
        });

        it('backs off after a failed upload instead of retrying on every scan', async function () {
            __setConnectionForTests(fakeSocket(async () => { throw new Error('file too large'); }), true);
            const p = drop('big.mp4');
            const now = Date.now();

            expect(await processOutboundFile(p, 'big.mp4', opts({ now }))).to.equal('retry');
            expect(fs.existsSync(p)).to.be.true;

            expect(scanOutboundDir(outDir, now + 3000)).to.deep.equal([]); // next 3 s poll: skipped
            __clearOutboundQueueForTests();
            expect(scanOutboundDir(outDir, now + uploadRetryDelay(1) + 1)).to.deep.equal(['big.mp4']);
        });

        it(`moves a file to the failed folder after ${MAX_UPLOAD_ATTEMPTS} failed uploads`, async function () {
            __setConnectionForTests(fakeSocket(async () => { throw new Error('file too large'); }), true);
            const p = drop('big.mp4', 'payload');

            const results = [];
            for (let i = 0; i < MAX_UPLOAD_ATTEMPTS; i++) {
                results.push(await processOutboundFile(p, 'big.mp4', opts()));
            }

            expect(results.slice(0, -1).every((r) => r === 'retry')).to.be.true;
            expect(results[results.length - 1]).to.equal('parked');
            expect(fs.existsSync(p)).to.be.false;
            expect(fs.readFileSync(path.join(failedDir, 'big.mp4'), 'utf8')).to.equal('payload');
            expect(scanOutboundDir(outDir)).to.deep.equal([]);
        });

        it('uses exponential backoff capped at 10 minutes', function () {
            expect(uploadRetryDelay(1)).to.equal(10000);
            expect(uploadRetryDelay(2)).to.equal(20000);
            expect(uploadRetryDelay(3)).to.equal(40000);
            expect(uploadRetryDelay(20)).to.equal(10 * 60 * 1000);
        });

        it('deletes non-whitelisted files but leaves folders alone', function () {
            drop('keep.pdf');
            drop('junk.exe');
            drop('download.pdf.crdownload');
            fs.mkdirSync(path.join(outDir, 'subfolder'));

            const picked = scanOutboundDir(outDir);

            expect(picked).to.deep.equal(['keep.pdf']);
            expect(fs.readdirSync(outDir).sort()).to.deep.equal(['keep.pdf', 'subfolder']);
        });

        it('does not queue the same file twice', function () {
            drop('a.pdf');
            expect(scanOutboundDir(outDir)).to.deep.equal(['a.pdf']);
            expect(scanOutboundDir(outDir)).to.deep.equal([]);
        });
    });

});
