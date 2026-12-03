'use strict';

// Inbound pipeline ("send me" group -> IN_DIR) regression tests.
// 1. Voice notes / MP3 / iPhone video were rejected (and deleted) because
//    mime.getExtension() returns oga / mpga / qt, which are not whitelisted.
// 2. One unsupported item aborted the rest of a messages.upsert batch.
// 3. The sender-supplied fileName was used unsanitised as the save path.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');
const {
    extensionForMimetype,
    sanitizeFilename,
    buildInboundFilename,
    processInboundMessages,
} = require('../watcher.js');

const GROUP = 'test-send-me@g.us';
let msgCounter = 0;

function mediaMessage(kind, content, remoteJid = GROUP) {
    msgCounter++;
    return {
        key: { remoteJid, id: `TESTMSG${String(msgCounter).padStart(5, '0')}`, fromMe: true },
        message: { [kind]: content },
    };
}

describe('Inbound media pipeline', function () {
    describe('extensionForMimetype()', function () {
        const cases = [
            ['audio/ogg; codecs=opus', 'ogg'], // WhatsApp voice note
            ['audio/mpeg', 'mp3'],
            ['video/quicktime', 'mov'], // iPhone video
            ['audio/aac', 'aac'],
            ['audio/mp4', 'm4a'],
            ['image/jpeg', 'jpeg'],
            ['image/png', 'png'],
            ['video/mp4', 'mp4'],
            ['application/pdf', 'pdf'],
            ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
            ['IMAGE/JPEG', 'jpeg'],
        ];
        for (const [mimetype, ext] of cases) {
            it(`maps ${mimetype} -> ${ext}`, function () {
                expect(extensionForMimetype(mimetype)).to.equal(ext);
            });
        }

        it('rejects non-whitelisted and missing types', function () {
            expect(extensionForMimetype('application/zip')).to.equal(null);
            expect(extensionForMimetype('application/x-msdownload')).to.equal(null);
            expect(extensionForMimetype('image/heic')).to.equal(null);
            expect(extensionForMimetype('')).to.equal(null);
            expect(extensionForMimetype(undefined)).to.equal(null);
        });
    });

    describe('sanitizeFilename()', function () {
        it('strips directory components (path traversal)', function () {
            expect(sanitizeFilename('..\\..\\evil.pdf')).to.equal('evil.pdf');
            expect(sanitizeFilename('../../etc/evil.pdf')).to.equal('evil.pdf');
            expect(sanitizeFilename('C:\\Windows\\System32\\x.pdf')).to.equal('x.pdf');
        });

        it('replaces characters Windows rejects and trims dots/spaces', function () {
            expect(sanitizeFilename('a<b>c:d"e|f?g*.pdf')).to.equal('a_b_c_d_e_f_g_.pdf');
            expect(sanitizeFilename('report.pdf. . ')).to.equal('report.pdf');
            expect(sanitizeFilename('.hidden.pdf')).to.equal('hidden.pdf');
        });

        it('prefixes Windows reserved device names', function () {
            expect(sanitizeFilename('CON.pdf')).to.equal('_CON.pdf');
            expect(sanitizeFilename('nul')).to.equal('_nul');
        });

        it('returns empty for names with nothing usable', function () {
            expect(sanitizeFilename('..')).to.equal('');
            expect(sanitizeFilename('../')).to.equal('');
            expect(sanitizeFilename('')).to.equal('');
            expect(sanitizeFilename(undefined)).to.equal('');
        });
    });

    describe('buildInboundFilename()', function () {
        it('names a voice note (no fileName) download_<id>.ogg', function () {
            expect(buildInboundFilename({ mimetype: 'audio/ogg; codecs=opus' }, 'ABCDE12345'))
                .to.equal('download_12345.ogg');
        });

        it('keeps a whitelisted sender file name', function () {
            expect(buildInboundFilename({ mimetype: 'audio/mpeg', fileName: 'song.mp3' }, 'X')).to.equal('song.mp3');
        });

        it('sanitises a traversal file name', function () {
            expect(buildInboundFilename({ mimetype: 'application/pdf', fileName: '..\\..\\Startup\\run.pdf' }, 'X'))
                .to.equal('run.pdf');
        });

        it('forces a whitelisted extension when the sender name lacks one', function () {
            expect(buildInboundFilename({ mimetype: 'application/pdf', fileName: 'report' }, 'X')).to.equal('report.pdf');
            expect(buildInboundFilename({ mimetype: 'application/pdf', fileName: 'payload.exe' }, 'X')).to.equal('payload.exe.pdf');
        });

        it('falls back to download_<id> when the sender name is unusable', function () {
            expect(buildInboundFilename({ mimetype: 'image/png', fileName: '../' }, 'AAAAA99999')).to.equal('download_99999.png');
        });

        it('returns null for unsupported types', function () {
            expect(buildInboundFilename({ mimetype: 'application/zip', fileName: 'a.zip' }, 'X')).to.equal(null);
            expect(buildInboundFilename({ mimetype: 'application/x-msdownload', fileName: 'a.exe' }, 'X')).to.equal(null);
        });
    });

    describe('processInboundMessages()', function () {
        let inDir;
        let sandbox;
        let deleted;
        let downloaded;
        const download = async (msg) => {
            downloaded.push(msg.key.id);
            return Buffer.from(`content-of-${msg.key.id}`);
        };

        beforeEach(function () {
            sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-inbound-'));
            inDir = path.join(sandbox, 'in');
            fs.mkdirSync(inDir);
            deleted = [];
            downloaded = [];
        });

        afterEach(function () {
            fs.rmSync(sandbox, { recursive: true, force: true });
        });

        const run = (messages) => processInboundMessages(messages, {
            groupId: GROUP,
            inDir,
            download,
            deleteMessage: (key) => deleted.push(key.id),
        });

        it('saves a voice note, an MP3 and an iPhone video instead of deleting them unsaved', async function () {
            const voice = mediaMessage('audioMessage', { mimetype: 'audio/ogg; codecs=opus', ptt: true });
            const mp3 = mediaMessage('documentMessage', { mimetype: 'audio/mpeg', fileName: 'song.mp3' });
            const mov = mediaMessage('videoMessage', { mimetype: 'video/quicktime' });

            const saved = await run([voice, mp3, mov]);

            expect(saved.map((p) => path.extname(p))).to.deep.equal(['.ogg', '.mp3', '.mov']);
            for (const p of saved) expect(fs.existsSync(p)).to.be.true;
            expect(deleted).to.deep.equal([voice.key.id, mp3.key.id, mov.key.id]);
        });

        it('keeps processing the batch after an unsupported item', async function () {
            const zip = mediaMessage('documentMessage', { mimetype: 'application/zip', fileName: 'a.zip' });
            const pdf = mediaMessage('documentMessage', { mimetype: 'application/pdf', fileName: 'after.pdf' });

            const saved = await run([zip, pdf]);

            expect(saved).to.have.length(1);
            expect(path.basename(saved[0])).to.equal('after.pdf');
            expect(deleted).to.deep.equal([zip.key.id, pdf.key.id]);
        });

        it('does not download unsupported media', async function () {
            const zip = mediaMessage('documentMessage', { mimetype: 'application/zip', fileName: 'big.zip' });
            await run([zip]);
            expect(downloaded).to.deep.equal([]);
            expect(fs.readdirSync(inDir)).to.deep.equal([]);
        });

        it('never writes outside IN_DIR for a traversal file name', async function () {
            const evil = mediaMessage('documentMessage', { mimetype: 'application/pdf', fileName: '..\\..\\escaped.pdf' });
            const evilPosix = mediaMessage('documentMessage', { mimetype: 'application/pdf', fileName: '../escaped2.pdf' });

            const saved = await run([evil, evilPosix]);

            expect(saved).to.have.length(2);
            for (const p of saved) expect(path.dirname(p)).to.equal(inDir);
            expect(fs.existsSync(path.join(sandbox, 'escaped.pdf'))).to.be.false;
            expect(fs.existsSync(path.join(sandbox, 'escaped2.pdf'))).to.be.false;
            expect(fs.readdirSync(inDir).sort()).to.deep.equal(['escaped.pdf', 'escaped2.pdf']);
        });

        it('does not overwrite an existing file with the same name', async function () {
            fs.writeFileSync(path.join(inDir, 'dup.pdf'), 'original');
            const dup = mediaMessage('documentMessage', { mimetype: 'application/pdf', fileName: 'dup.pdf' });

            const [savedPath] = await run([dup]);

            expect(fs.readFileSync(path.join(inDir, 'dup.pdf'), 'utf8')).to.equal('original');
            expect(path.basename(savedPath)).to.match(/^\d+_dup\.pdf$/);
        });

        it('ignores other chats and messages with neither media nor text', async function () {
            const otherChat = mediaMessage('imageMessage', { mimetype: 'image/jpeg' }, 'someone-else@g.us');
            const reaction = { key: { remoteJid: GROUP, id: 'REACT1' }, message: { reactionMessage: { text: '👍' } } };

            const saved = await run([otherChat, reaction, { key: { remoteJid: GROUP } }]);

            expect(saved).to.deep.equal([]);
            expect(deleted).to.deep.equal([]);
            expect(downloaded).to.deep.equal([]);
        });

        it('unwraps captioned documents and ephemeral messages', async function () {
            const captioned = {
                key: { remoteJid: GROUP, id: 'CAPTN00001' },
                message: { documentWithCaptionMessage: { message: { documentMessage: { mimetype: 'application/pdf', fileName: 'cap.pdf' } } } },
            };
            const ephemeral = {
                key: { remoteJid: GROUP, id: 'EPHEM00002' },
                message: { ephemeralMessage: { message: { imageMessage: { mimetype: 'image/png' } } } },
            };

            const saved = await run([captioned, ephemeral]);

            expect(saved.map((p) => path.basename(p))).to.deep.equal(['cap.pdf', 'download_00002.png']);
        });

        it('keeps the message (no delete) when the download fails', async function () {
            const pdf = mediaMessage('documentMessage', { mimetype: 'application/pdf', fileName: 'x.pdf' });
            const failing = async () => { throw new Error('media expired'); };

            const saved = await processInboundMessages([pdf], {
                groupId: GROUP, inDir, download: failing, deleteMessage: (key) => deleted.push(key.id),
            });

            expect(saved).to.deep.equal([]);
            expect(deleted).to.deep.equal([]);
        });
    });
});
