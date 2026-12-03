'use strict';

// Typed text in the "send me" group -> Calibri .docx in IN_DIR.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');
const { unzipSync, strFromU8 } = require('fflate');
const {
    getMessageText,
    buildTextFilename,
    detectLineDirection,
    splitDirectionalRuns,
    buildTextDocument,
    saveInboundDocument,
    processInboundMessages,
} = require('../watcher.js');

const GROUP = 'test-send-me@g.us';
let counter = 0;

function message(content, remoteJid = GROUP) {
    counter++;
    return { key: { remoteJid, id: `TEXTMSG${counter}`, fromMe: true }, message: content };
}

const typed = (text, remoteJid) => message({ conversation: text }, remoteJid);

function parts(buffer) {
    const files = unzipSync(new Uint8Array(buffer));
    return {
        document: strFromU8(files['word/document.xml']),
        styles: strFromU8(files['word/styles.xml']),
    };
}

const decode = (s) => s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// [{ bidi, text, runs: [{ rtl, text }] }] read back from word/document.xml
function readParagraphs(xml) {
    const body = xml.slice(xml.indexOf('<w:body>'));
    return [...body.matchAll(/<w:p\/>|<w:p(?: [^>]*)?>(.*?)<\/w:p>/gs)].map((match) => {
        const inner = match[1] || '';
        const properties = (inner.match(/<w:pPr>(.*?)<\/w:pPr>/s) || [])[1] || '';
        const runs = [...inner.matchAll(/<w:r>(.*?)<\/w:r>/gs)].map(([, run]) => ({
            rtl: /<w:rtl\/>|<w:rtl w:val="(true|1|on)"\/>/.test(run),
            text: [...run.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>|<w:tab\/>/g)]
                .map((t) => (t[0] === '<w:tab/>' ? '\t' : decode(t[1])))
                .join(''),
        }));
        return {
            bidi: /<w:bidi\/>|<w:bidi w:val="(true|1|on)"\/>/.test(properties),
            text: runs.map((r) => r.text).join(''),
            runs,
        };
    });
}

const paragraphsOf = async (text) => readParagraphs(parts(await buildTextDocument(text)).document);

describe('Typed text -> DOCX', function () {
    let inDir;
    let deleted;
    let options;

    beforeEach(function () {
        inDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-text-'));
        deleted = [];
        options = { groupId: GROUP, inDir, deleteMessage: (key) => deleted.push(key) };
    });

    afterEach(function () {
        fs.rmSync(inDir, { recursive: true, force: true });
    });

    describe('inbound pipeline', function () {
        const accepted = {
            'plain text': { conversation: 'Buy milk' },
            'link or reply': { extendedTextMessage: { text: 'Buy milk', contextInfo: {} } },
            'disappearing message': { ephemeralMessage: { message: { extendedTextMessage: { text: 'Buy milk' } } } },
        };
        for (const [label, content] of Object.entries(accepted)) {
            it(`saves a .docx for ${label} and then deletes the message`, async function () {
                const msg = message(content);
                const saved = await processInboundMessages([msg], options);
                expect(saved).to.deep.equal([path.join(inDir, 'Buy milk.docx')]);
                expect(fs.readdirSync(inDir)).to.deep.equal(['Buy milk.docx']);
                expect(deleted).to.deep.equal([msg.key]);
            });
        }

        it('saves Arabic text under an Arabic file name', async function () {
            const [saved] = await processInboundMessages([typed('مرحبا بكم\nHello')], options);
            expect(path.basename(saved)).to.equal('مرحبا بكم Hello.docx');
            const result = readParagraphs(parts(fs.readFileSync(saved)).document);
            expect(result.map((p) => [p.bidi, p.text])).to.deep.equal([[true, 'مرحبا بكم'], [false, 'Hello']]);
        });

        it('has the file on disk before the delete is requested', async function () {
            let sizeAtDelete = 0;
            options.deleteMessage = () => {
                sizeAtDelete = fs.statSync(path.join(inDir, 'Hello.docx')).size;
            };
            await processInboundMessages([typed('Hello')], options);
            expect(sizeAtDelete).to.be.greaterThan(0);
        });

        it('creates nothing for other chats, reactions, edits, deletions or blank text', async function () {
            const ignored = [
                typed('Hello', 'someone-else@g.us'),
                message({ reactionMessage: { text: '👍', key: {} } }),
                message({ protocolMessage: { type: 0, key: {} } }),
                message({ protocolMessage: { type: 14, editedMessage: { conversation: 'new' } } }),
                message({ editedMessage: { message: { protocolMessage: { editedMessage: { conversation: 'new' } } } } }),
                typed('   \n  '),
            ];
            expect(await processInboundMessages(ignored, options)).to.deep.equal([]);
            expect(fs.readdirSync(inDir)).to.deep.equal([]);
            expect(deleted).to.deep.equal([]);
        });

        it('does not turn a media caption into a document', async function () {
            options.download = async () => Buffer.from('image');
            const msg = message({ imageMessage: { mimetype: 'image/png', caption: 'a caption' } });
            const saved = await processInboundMessages([msg], options);
            expect(saved).to.have.length(1);
            expect(path.extname(saved[0])).to.equal('.png');
            expect(getMessageText(msg)).to.equal(null);
        });

        it('keeps the message when building the document fails, and finishes the batch', async function () {
            const good = typed('second');
            options.buildDocument = async (text) => {
                if (text === 'first') throw new Error('boom');
                return buildTextDocument(text);
            };
            await processInboundMessages([typed('first'), good], options);
            expect(fs.readdirSync(inDir)).to.deep.equal(['second.docx']);
            expect(deleted).to.deep.equal([good.key]);
        });

        it('keeps the message when the file cannot be saved', async function () {
            options.inDir = path.join(inDir, 'missing-folder');
            expect(await processInboundMessages([typed('Hello')], options)).to.deep.equal([]);
            expect(deleted).to.deep.equal([]);
            expect(fs.readdirSync(inDir)).to.deep.equal([]);
        });

        it('gives every message its own file without overwriting', async function () {
            const saved = await processInboundMessages([typed('same'), typed('same'), typed('same')], options);
            expect(new Set(saved).size).to.equal(3);
            expect(fs.readdirSync(inDir)).to.have.length(3);
            for (const file of saved) expect(fs.statSync(file).size).to.be.greaterThan(0);
        });

        it('never overwrites, even when the prefixed names are taken too', async function () {
            for (const name of ['a.docx', '5_a.docx']) fs.writeFileSync(path.join(inDir, name), 'old');
            const target = await saveInboundDocument(inDir, 'a.docx', Buffer.from('new'), 5);
            expect(path.basename(target)).to.equal('5_2_a.docx');
            expect(fs.readFileSync(path.join(inDir, 'a.docx'), 'utf8')).to.equal('old');
            expect(fs.readFileSync(path.join(inDir, '5_a.docx'), 'utf8')).to.equal('old');
        });

        it('refuses a name that would leave the folder and leaves nothing behind', async function () {
            let error;
            await saveInboundDocument(inDir, '..\\..\\x.docx', Buffer.from('x')).catch((e) => { error = e; });
            expect(error).to.be.an('error');
            expect(fs.readdirSync(inDir)).to.deep.equal([]);
        });
    });

    describe('buildTextFilename()', function () {
        const now = new Date(2026, 11, 3, 14, 30, 5);
        const cases = [
            ['uses the first 8 words', 'one two three four five six seven eight nine ten', 'one two three four five six seven eight.docx'],
            ['keeps Arabic', 'مرحبا بكم في المكتب', 'مرحبا بكم في المكتب.docx'],
            ['joins lines', 'Shopping\nmilk', 'Shopping milk.docx'],
            ['drops characters Windows rejects', 'Where are you? and/or <now>', 'Where are you and or now.docx'],
            ['handles a link', 'https://example.com/a/b', 'https example.com a b.docx'],
            ['cannot traverse folders', '..\\..\\evil', 'evil.docx'],
            ['prefixes reserved device names', 'CON', '_CON.docx'],
            ['removes invisible direction marks', '\u200Fمرحبا\u200F', 'مرحبا.docx'],
            ['falls back for emoji only', '😀😀', 'note_2026-12-03_14-30-05.docx'],
            ['falls back for punctuation only', '???', 'note_2026-12-03_14-30-05.docx'],
        ];
        for (const [label, text, expected] of cases) {
            it(label, function () {
                expect(buildTextFilename(text, now)).to.equal(expected);
            });
        }

        it('cuts long text at 80 characters without splitting an emoji', function () {
            const name = buildTextFilename(`a${'😀'.repeat(200)}`, now);
            expect(Array.from(name.replace(/\.docx$/, ''))).to.have.length(80);
            expect(name.isWellFormed()).to.equal(true);
        });
    });

    describe('direction', function () {
        it('is decided by the first letter', function () {
            expect(detectLineDirection('مرحبا hello')).to.equal('rtl');
            expect(detectLineDirection('hello مرحبا')).to.equal('ltr');
            expect(detectLineDirection('123. (مرحبا)')).to.equal('rtl');
            expect(detectLineDirection('٤٥ hello')).to.equal('ltr');
            expect(detectLineDirection('123 !? 😀')).to.equal(null);
        });

        it('switches line by line', async function () {
            const result = await paragraphsOf('مرحبا\nHello\nشكرا');
            expect(result.map((p) => p.bidi)).to.deep.equal([true, false, true]);
        });

        it('gives lines without letters the direction around them', async function () {
            const result = await paragraphsOf('123\nمرحبا\n\n456\nHello\n789');
            expect(result.map((p) => p.bidi)).to.deep.equal([true, true, true, true, false, false]);
        });

        it('defaults to left-to-right when the message has no letters', async function () {
            expect((await paragraphsOf('12345'))[0].bidi).to.equal(false);
        });

        it('keeps English words and numbers left-to-right inside an Arabic line', function () {
            const runs = splitDirectionalRuns('نستخدم Node.js بنسبة 10% اليوم.', 'rtl');
            expect(runs.filter((r) => r.direction === 'ltr').map((r) => r.text)).to.deep.equal(['Node.js', '10%']);
            expect(runs[runs.length - 1]).to.deep.equal({ text: ' اليوم.', direction: 'rtl' });
        });

        it('keeps an Arabic phrase together inside an English line', function () {
            const runs = splitDirectionalRuns('He said صباح الخير؟ today.', 'ltr');
            expect(runs).to.deep.equal([
                { text: 'He said ', direction: 'ltr' },
                { text: 'صباح الخير؟', direction: 'rtl' },
                { text: ' today.', direction: 'ltr' },
            ]);
        });

        it('keeps Arabic vowel marks with their letters', function () {
            const text = 'مُحَمَّدٌ';
            expect(splitDirectionalRuns(text, 'rtl')).to.deep.equal([{ text, direction: 'rtl' }]);
        });

        it('does not split a word at the Arabic elongation stroke', function () {
            const text = 'م\u0640\u0640\u0640رحبا';
            expect(splitDirectionalRuns(text, 'rtl')).to.deep.equal([{ text, direction: 'rtl' }]);
        });

        it('treats Arabic ligature symbols as right-to-left', function () {
            expect(detectLineDirection('\uFDFD')).to.equal('rtl');
        });

        it('reads a spaced number range from the right inside Arabic', function () {
            const runs = splitDirectionalRuns('من 5 - 10 أيام', 'rtl');
            expect(runs.filter((r) => r.direction === 'ltr').map((r) => r.text)).to.deep.equal(['5', '10']);
        });

        it('keeps spaced phone numbers and English ranges in typed order', function () {
            const phone = splitDirectionalRuns('اتصل +966 50 123 4567 الآن', 'rtl');
            expect(phone.filter((r) => r.direction === 'ltr').map((r) => r.text)).to.deep.equal(['+966 50 123 4567']);
            expect(splitDirectionalRuns('pages 5 - 10', 'ltr')).to.have.length(1);
        });

        it('marks only Arabic runs as right-to-left in the file', async function () {
            const [paragraph] = await paragraphsOf('مرحبا Ahmed');
            expect(paragraph.bidi).to.equal(true);
            expect(paragraph.runs).to.deep.equal([
                { rtl: true, text: 'مرحبا ' },
                { rtl: false, text: 'Ahmed' },
            ]);
        });
    });

    describe('document content', function () {
        it('uses Calibri 14 pt for both Latin and Arabic text', async function () {
            const { styles } = parts(await buildTextDocument('مرحبا hello'));
            const defaults = styles.match(/<w:rPrDefault>.*?<\/w:rPrDefault>/s)[0];
            for (const slot of ['ascii', 'hAnsi', 'cs', 'eastAsia']) {
                expect(defaults).to.include(`w:${slot}="Calibri"`);
            }
            expect(defaults).to.include('<w:sz w:val="28"/>');
            expect(defaults).to.include('<w:szCs w:val="28"/>');
            expect(defaults).to.not.include('Arial');
        });

        it('holds exactly the typed text', async function () {
            const text = [
                '  Leading spaces  and  double spaces  ',
                '',
                '*bold* _italic_ <w:p>&amp; "quotes" \'single\' ]]>',
                'مرحباً بكم في ٢٠٢٦ — (اختبار) 😀👨‍👩‍👧',
                'col1\tcol2',
                'https://example.com/?a=1&b=2',
            ].join('\n');
            const result = await paragraphsOf(text);
            expect(result.map((p) => p.text).join('\n')).to.equal(text);
        });

        it('keeps words the library uses for page-number fields as plain text', async function () {
            const lines = ['CURRENT', 'TOTAL_PAGES', 'TOTAL_PAGES_IN_SECTION', 'SECTION', '\tCURRENT'];
            const { document } = parts(await buildTextDocument(lines.join('\n')));
            expect(document).to.not.include('instrText');
            expect(readParagraphs(document).map((p) => p.text)).to.deep.equal(lines);
        });

        it('treats Windows line endings as one break', async function () {
            const result = await paragraphsOf('a\r\nb\rc');
            expect(result.map((p) => p.text)).to.deep.equal(['a', 'b', 'c']);
        });

        it('strips only characters XML cannot hold', async function () {
            const [paragraph] = await paragraphsOf('a\u0000b\u0007c\uD800d');
            expect(paragraph.text).to.equal('abc�d');
        });
    });
});
