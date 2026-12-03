const {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestWaWebVersion,
    BufferJSON,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const crypto = require('crypto');
const { Document, Packer, Paragraph, TextRun, Tab } = require('docx');
const fs = require('fs');
const path = require('path');
const mime = require('mime');
const QRCode = require('qrcode');
require('dotenv').config();

// === GLOBAL ERROR HANDLING ===
process.on('uncaughtException', (err) => {
    console.error('💥 Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('⚠️ Unhandled Rejection at:', promise, 'reason:', reason);
});

// === DIRECTORY SETUP ===
const basePath = path.join(
    process.env.USERPROFILE || process.env.HOME,
    'Documents',
    'syncstaging'
);
const IN_DIR = path.join(basePath, 'in');
const OUT_DIR = path.join(basePath, 'out');
// Outbound files that keep failing to upload are parked here instead of retrying forever
const FAILED_DIR = path.join(basePath, 'failed');

if (!fs.existsSync(IN_DIR)) fs.mkdirSync(IN_DIR, { recursive: true });
if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

const sendMeGroupId = process.env.GROUP_ID;
const receiveMeGroupId = process.env.RECEIVE_GROUP_ID;

if (!sendMeGroupId || !receiveMeGroupId) {
    console.error('❌ Error: GROUP_ID or RECEIVE_GROUP_ID is missing from .env');
    process.exit(1);
}

// Global socket and reconnection references
let sock;
// `sock` outlives its connection (it is only replaced on reconnect), so track the
// live state separately: true between connection 'open' and 'close'.
let isConnected = false;
let outboundPollingInterval = null;
let reconnectTimeout = null;
let reconnectAttempt = 0;
let isConnecting = false;

function calculateReconnectDelay(attempt, baseDelay = 2000, maxDelay = 30000) {
    const safeAttempt = Math.max(0, attempt || 0);
    return Math.min(baseDelay * Math.pow(2, safeAttempt), maxDelay);
}

function shouldReconnectOnError(error) {
    const statusCode = error?.output?.statusCode;
    if (statusCode === DisconnectReason.loggedOut) {
        return false;
    }
    return true;
}

// Errors Baileys throws when the socket closed under a send (Boom 428 / 408)
function isConnectionError(err) {
    const status = err?.output?.statusCode;
    return status === DisconnectReason.connectionClosed || status === DisconnectReason.connectionLost;
}

function cleanupSocket() {
    isConnected = false;
    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
    }
    if (outboundPollingInterval) {
        clearInterval(outboundPollingInterval);
        outboundPollingInterval = null;
    }
    if (sock) {
        try {
            if (sock.ev && typeof sock.ev.flush === 'function') {
                sock.ev.flush();
            }
            if (sock.ws && typeof sock.ws.close === 'function') {
                sock.ws.close();
            }
            if (sock.ev && typeof sock.ev.removeAllListeners === 'function') {
                sock.ev.removeAllListeners();
            }
        } catch (e) {
            // Ignore socket cleanup errors
        }
    }
}

function scheduleReconnect(reason) {
    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
    }

    const delay = calculateReconnectDelay(reconnectAttempt);
    console.log(`🔄 Scheduling reconnect attempt #${reconnectAttempt + 1} in ${delay / 1000}s... (Reason: ${reason || 'unknown'})`);
    reconnectAttempt++;

    reconnectTimeout = setTimeout(async () => {
        reconnectTimeout = null;
        try {
            await startClient();
        } catch (err) {
            console.error('❌ Reconnect attempt failed:', err?.message || err);
            scheduleReconnect(err?.message || 'connection failed');
        }
    }, delay);
}

// --- CRASH-SAFE AUTH STATE ---
// creds.json holds the linked device's identity keys and cannot be regenerated.
// Baileys' useMultiFileAuthState writes it in place (truncate, then write), so an
// exit/kill mid-write leaves a 0-byte file — and Baileys then silently swaps in a
// brand-new unpaired identity, so nothing reaches either group and nothing is logged.
const AUTH_DIR = '.baileys_auth';

class AuthStateCorruptError extends Error {}

const pendingAuthWrites = new Set();

function trackAuthWrite(promise) {
    pendingAuthWrites.add(promise);
    const done = () => pendingAuthWrites.delete(promise);
    promise.then(done, done);
    return promise;
}

async function waitForPendingAuthWrites(timeoutMs = 5000) {
    if (pendingAuthWrites.size === 0) return;
    let timer;
    await Promise.race([
        Promise.allSettled([...pendingAuthWrites]),
        new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    clearTimeout(timer);
}

// Refuse a damaged creds.json instead of letting Baileys replace it with fresh creds
// (which would also mix a new identity with stale sessions / group sender keys).
function assertAuthStateUsable(folder) {
    const credsPath = path.join(folder, 'creds.json');
    let raw;
    try {
        raw = fs.readFileSync(credsPath, 'utf8');
    } catch (err) {
        if (err && err.code === 'ENOENT') return; // first run: fresh QR pairing
        throw new AuthStateCorruptError(`${credsPath} could not be read: ${err?.message || err}`);
    }
    let creds;
    try {
        creds = JSON.parse(raw);
    } catch (err) {
        const size = typeof raw === 'string' ? raw.length : 0;
        throw new AuthStateCorruptError(`${credsPath} is empty or corrupt (${size} bytes): ${err.message}`);
    }
    if (!creds || typeof creds !== 'object' || !creds.noiseKey || !creds.signedIdentityKey) {
        throw new AuthStateCorruptError(`${credsPath} does not contain WhatsApp identity keys`);
    }
}

async function renameWithRetry(from, to, attempts = 5) {
    for (let i = 0; ; i++) {
        try {
            return await fs.promises.rename(from, to);
        } catch (err) {
            // Windows: the target can be briefly locked by antivirus/indexer
            const transient = ['EPERM', 'EBUSY', 'EACCES'].includes(err.code);
            if (!transient || i >= attempts - 1) throw err;
            await new Promise((r) => setTimeout(r, 50 * (i + 1)));
        }
    }
}

// Atomic replace: write + fsync a temp file, then rename over creds.json.
// A kill at any point leaves either the previous or the new complete file.
function createAtomicCredsSaver(folder, creds) {
    const target = path.join(folder, 'creds.json');
    const tmp = `${target}.tmp`;
    let chain = Promise.resolve();
    return function saveCreds() {
        chain = chain
            .then(async () => {
                const handle = await fs.promises.open(tmp, 'w');
                try {
                    await handle.writeFile(JSON.stringify(creds, BufferJSON.replacer));
                    await handle.sync();
                } finally {
                    await handle.close();
                }
                await renameWithRetry(tmp, target);
            })
            .catch((err) => console.error('❌ Failed to save WhatsApp credentials:', err?.message || err));
        return trackAuthWrite(chain);
    };
}

async function loadAuthStateSafely(folder) {
    assertAuthStateUsable(folder);
    const { state } = await useMultiFileAuthState(folder);
    return {
        state: {
            creds: state.creds,
            keys: {
                get: (type, ids) => state.keys.get(type, ids),
                // track session / sender-key writes so shutdown can wait for them
                set: (data) => trackAuthWrite(state.keys.set(data)),
            },
        },
        saveCreds: createAtomicCredsSaver(folder, state.creds),
    };
}

// Graceful shutdown
async function gracefulShutdown() {
    console.log('\n🛑 Shutting down gracefully...');
    cleanupSocket();
    await waitForPendingAuthWrites(); // never exit in the middle of an auth-state write
    process.exit(0);
}
process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

// --- HELPER TO EXTRACT MEDIA FROM MESSAGE ---
function getMessageMedia(msg) {
    if (!msg.message) return null;
    
    // Sometimes baileys wraps messages, e.g., ephemeralMessage or documentWithCaptionMessage
    if (msg.message.ephemeralMessage) {
        return getMessageMedia({ message: msg.message.ephemeralMessage.message });
    }
    if (msg.message.documentWithCaptionMessage) {
        return getMessageMedia({ message: msg.message.documentWithCaptionMessage.message });
    }
    if (msg.message.viewOnceMessage) {
        return getMessageMedia({ message: msg.message.viewOnceMessage.message });
    }
    if (msg.message.viewOnceMessageV2) {
        return getMessageMedia({ message: msg.message.viewOnceMessageV2.message });
    }

    // Look for standard media keys anywhere in the message object
    const mediaKeys = ['imageMessage', 'videoMessage', 'documentMessage', 'audioMessage'];
    for (const key of mediaKeys) {
        if (msg.message[key]) {
            return { type: key, content: msg.message[key] };
        }
    }
    
    return null;
}

// --- DELETION QUEUE ---
const deletionQueue = [];
let isProcessingDeletions = false;

// Strict file whitelist for both inbound and outbound
const ALLOWED_EXTENSIONS = new Set([
    // Images
    '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp',
    // Documents
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv', '.rtf',
    // Video
    '.mp4', '.avi', '.mov', '.mkv', '.webm',
    // Audio
    '.mp3', '.wav', '.ogg', '.m4a', '.aac'
]);

function isAllowedFile(filename) {
    if (!filename || filename.startsWith('.')) return false;
    const ext = path.extname(filename).toLowerCase();
    return ALLOWED_EXTENSIONS.has(ext);
}

// mime.getExtension() returns IANA-preferred extensions that differ from the common
// ones in the whitelist: WhatsApp voice notes (audio/ogg; codecs=opus) -> "oga",
// MP3 (audio/mpeg) -> "mpga", iPhone video (video/quicktime) -> "qt", audio/aac -> null.
const MIME_EXTENSION_ALIASES = { oga: 'ogg', opus: 'ogg', mpga: 'mp3', qt: 'mov', jpe: 'jpg' };
const MIMETYPE_EXTENSIONS = { 'audio/aac': 'aac', 'audio/x-aac': 'aac' };

// Whitelisted extension (without dot) for a WhatsApp mimetype, or null.
function extensionForMimetype(mimetype) {
    const baseType = String(mimetype || '').split(';')[0].trim().toLowerCase();
    if (!baseType) return null;
    let ext = MIMETYPE_EXTENSIONS[baseType] || mime.getExtension(baseType);
    if (!ext) return null;
    ext = MIME_EXTENSION_ALIASES[ext] || ext;
    return ALLOWED_EXTENSIONS.has(`.${ext}`) ? ext : null;
}

const WINDOWS_RESERVED_NAMES = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

// Reduce a sender-supplied file name to a safe single path component (no directories,
// no characters Windows rejects). Returns '' if nothing usable is left.
function sanitizeFilename(name) {
    let safe = String(name || '').split(/[\\/]/).pop();
    safe = safe.replace(/[\x00-\x1f<>:"|?*]/g, '_').replace(/[. ]+$/, '').replace(/^[. ]+/, '').trim();
    if (!safe) return '';
    if (WINDOWS_RESERVED_NAMES.test(safe)) safe = `_${safe}`;
    return safe.slice(0, 200);
}

// Safe IN_DIR file name for an inbound media message, or null if its type is not
// whitelisted. The result always ends in a whitelisted extension.
function buildInboundFilename(content, messageId) {
    const sanitized = sanitizeFilename(content?.fileName);
    if (sanitized && isAllowedFile(sanitized)) return sanitized;

    const ext = extensionForMimetype(content?.mimetype);
    if (!ext) return null;
    if (sanitized) return `${sanitized}.${ext}`;
    const uniqueId = messageId ? String(messageId).slice(-5) : Date.now();
    return `download_${uniqueId}.${ext}`;
}

// Path inside inDir that does not overwrite an existing file.
function uniqueInboundPath(inDir, filename) {
    let filePath = path.join(inDir, filename);
    if (fs.existsSync(filePath)) {
        filePath = path.join(inDir, `${Date.now()}_${filename}`);
    }
    const root = path.resolve(inDir) + path.sep;
    if (!path.resolve(filePath).startsWith(root)) {
        throw new Error(`Refusing to write outside IN_DIR: ${filePath}`);
    }
    return filePath;
}

// --- TYPED TEXT -> DOCX ---

// Text the user typed, or null. Media captions, reactions, edits and deletions use
// other message types and therefore give null.
function getMessageText(msg) {
    const message = msg?.message;
    if (!message) return null;
    if (message.ephemeralMessage) {
        return getMessageText({ message: message.ephemeralMessage.message });
    }
    const text = message.conversation || message.extendedTextMessage?.text;
    return typeof text === 'string' && text.trim() ? text : null;
}

const TEXT_NAME_MAX_WORDS = 8;
const TEXT_NAME_MAX_LENGTH = 80;

const pad2 = (n) => String(n).padStart(2, '0');

// File name from the first words of the text, e.g. "Buy milk and eggs.docx".
function buildTextFilename(text, now = new Date()) {
    const words = String(text)
        .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '') // invisible direction controls
        .replace(/[\p{Cc}\\/<>:"|?*]/gu, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, TEXT_NAME_MAX_WORDS)
        .join(' ');
    // Cut by code point so an emoji is never split in half
    const shortened = Array.from(words).slice(0, TEXT_NAME_MAX_LENGTH).join('');
    const base = /[\p{L}\p{N}]/u.test(shortened) ? sanitizeFilename(shortened) : '';
    if (base) return `${base}.docx`;

    const date = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
    const time = `${pad2(now.getHours())}-${pad2(now.getMinutes())}-${pad2(now.getSeconds())}`;
    return `note_${date}_${time}.docx`;
}

const RTL_LETTER = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const ARABIC_LETTER = /(?=\p{L})\p{Script=Arabic}/u;
// Arabic comma, semicolon, question mark, full stop and Arabic-Indic digits
const ARABIC_MARKS_AND_DIGITS = /[\u060C\u061B\u061F\u06D4\u0660-\u066C\u06F0-\u06F9]/;
const NUMBER_SEPARATOR = /^[.,:/\-]$/;
const NUMBER_AFFIX = /^[%‰°$€£+\-#]$/;

// 'rtl' / 'ltr' for characters that fix a direction on their own, otherwise null
function strongDirection(char) {
    if (char === '\u200F' || char === '\u061C') return 'rtl';
    if (char === '\u200E') return 'ltr';
    // The tatweel (elongation stroke) and Arabic ligature symbols are not letters of
    // the Arabic script to Unicode properties, but they read right-to-left
    if (char === '\u0640' || /(?=\p{S})\p{Script=Arabic}/u.test(char)) return 'rtl';
    if (!/\p{L}/u.test(char)) return null;
    return RTL_LETTER.test(char) ? 'rtl' : 'ltr';
}

// Direction of a line, decided by its first letter; null if it has none.
function detectLineDirection(line) {
    for (const char of line) {
        const direction = strongDirection(char);
        if (direction) return direction;
    }
    return null;
}

// Direction per line. A line without letters follows the line above; leading ones
// follow the first letter in the message.
function lineDirections(lines) {
    const detected = lines.map(detectLineDirection);
    let current = detected.find(Boolean) || 'ltr';
    return detected.map((direction) => {
        current = direction || current;
        return current;
    });
}

// Split a line into runs of one direction, so Word treats Arabic as right-to-left and
// keeps English words and numbers left-to-right. The run texts add up to the line.
function splitDirectionalRuns(line, paragraphDirection) {
    const chars = Array.from(line);
    const isDigit = chars.map((c) => /\p{Nd}/u.test(c) && !ARABIC_MARKS_AND_DIGITS.test(c));
    const classes = chars.map((c, i) => {
        if (ARABIC_MARKS_AND_DIGITS.test(c)) return 'rtl';
        return isDigit[i] ? 'ltr' : strongDirection(c);
    });

    // "3.5", "12:30", "10%" and "$20" stay together as one left-to-right number
    chars.forEach((c, i) => {
        const between = NUMBER_SEPARATOR.test(c) && isDigit[i - 1] && isDigit[i + 1];
        const attached = NUMBER_AFFIX.test(c) && (isDigit[i - 1] || isDigit[i + 1]);
        if (between || attached) classes[i] = 'ltr';
    });

    // Combining marks (Arabic harakat, accents) belong to the character before them
    for (let i = 1; i < chars.length; i++) {
        if (/\p{M}/u.test(chars[i])) classes[i] = classes[i - 1];
    }

    // Spaces and punctuation join their neighbours when both sides agree,
    // otherwise they take the direction of the paragraph
    let lastLetter = paragraphDirection;
    for (let i = 0; i < classes.length; i++) {
        if (classes[i]) {
            if (strongDirection(chars[i])) lastLetter = classes[i];
            continue;
        }
        let end = i;
        while (end < classes.length && !classes[end]) end++;
        const before = i > 0 ? classes[i - 1] : paragraphDirection;
        const after = end < classes.length ? classes[end] : paragraphDirection;
        // In Arabic context "5 - 10" must read from the right, while numbers separated
        // only by spaces (phone numbers) stay in the order they were typed
        const arabicRange = lastLetter === 'rtl' && isDigit[i - 1] && isDigit[end]
            && !/^\s+$/.test(chars.slice(i, end).join(''));
        let direction = before === after ? before : paragraphDirection;
        if (arabicRange) direction = 'rtl';
        classes.fill(direction, i, end);
        i = end - 1;
    }

    const runs = [];
    chars.forEach((c, i) => {
        const last = runs[runs.length - 1];
        if (last && last.direction === classes[i]) last.text += c;
        else runs.push({ text: c, direction: classes[i] });
    });
    return runs;
}

// Word runs for one directional segment. Text is passed as "text", never as a child
// string: docx turns child strings such as "CURRENT" into page-number fields.
function buildTextRuns({ text, direction }) {
    const style = {};
    if (direction === 'rtl') {
        style.rightToLeft = true;
        if (ARABIC_LETTER.test(text)) style.language = { bidirectional: 'ar-SA' };
    }
    return text.split('\t').flatMap((part, i) => [
        ...(i > 0 ? [new TextRun({ ...style, children: [new Tab()] })] : []),
        ...(part ? [new TextRun({ ...style, text: part })] : []),
    ]);
}

const DOC_FONT = 'Calibri';
const DOC_FONT_HALF_POINTS = 28; // 14 pt

// A .docx (Buffer) holding exactly the typed text, one paragraph per line.
async function buildTextDocument(text) {
    const lines = String(text)
        .toWellFormed()
        .replace(/[\x00-\x08\x0E-\x1F\uFFFE\uFFFF]/g, '') // characters XML cannot hold
        .split(/\r\n|[\n\r\v\f\u2028\u2029]/);
    const directions = lineDirections(lines);

    const doc = new Document({
        styles: {
            default: {
                document: {
                    run: {
                        font: { ascii: DOC_FONT, hAnsi: DOC_FONT, cs: DOC_FONT, eastAsia: DOC_FONT },
                        size: DOC_FONT_HALF_POINTS,
                        sizeComplexScript: DOC_FONT_HALF_POINTS,
                    },
                },
            },
        },
        sections: [{
            // No explicit alignment: Word aligns to the start side, which is the right
            // margin for a right-to-left paragraph and the left margin otherwise.
            children: lines.map((line, i) => new Paragraph({
                bidirectional: directions[i] === 'rtl',
                // Also sets the direction of the paragraph mark, so empty lines match
                run: directions[i] === 'rtl' ? { rightToLeft: true } : undefined,
                children: splitDirectionalRuns(line, directions[i]).flatMap(buildTextRuns),
            })),
        }],
    });

    return Packer.toBuffer(doc);
}

// Save without ever overwriting a file or leaving a half-written one: write a temporary
// file, reserve a free name, then rename over the reservation.
async function saveInboundDocument(inDir, filename, buffer, now = Date.now()) {
    const tmp = path.join(inDir, `.${crypto.randomBytes(6).toString('hex')}.tmp`);
    const root = path.resolve(inDir) + path.sep;
    let reserved = null;
    try {
        fs.writeFileSync(tmp, buffer, { flag: 'wx' });
        for (let attempt = 0; !reserved; attempt++) {
            const prefix = attempt === 0 ? '' : attempt === 1 ? `${now}_` : `${now}_${attempt}_`;
            const candidate = path.join(inDir, `${prefix}${filename}`);
            if (!path.resolve(candidate).startsWith(root)) {
                throw new Error(`Refusing to write outside IN_DIR: ${candidate}`);
            }
            try {
                fs.closeSync(fs.openSync(candidate, 'wx'));
                reserved = candidate;
            } catch (err) {
                if (err.code !== 'EEXIST' || attempt >= 1000) throw err;
            }
        }
        await renameWithRetry(tmp, reserved);
        return reserved;
    } catch (err) {
        for (const leftover of [tmp, reserved]) {
            if (leftover) fs.rmSync(leftover, { force: true });
        }
        throw err;
    }
}

function queueMessageDeletion(key) {
    deletionQueue.push({ key, attempts: 0 });
    processDeletionQueue();
}

// --- INBOUND SYNC ("send me" -> IN_DIR) ---
async function processInboundMessages(messages, options = {}) {
    const groupId = options.groupId || sendMeGroupId;
    const inDir = options.inDir || IN_DIR;
    const download = options.download || ((msg) => downloadMediaMessage(
        msg,
        'buffer',
        {},
        {
            logger: pino({ level: 'silent' }),
            reuploadRequest: sock?.updateMediaMessage,
        }
    ));
    const deleteMessage = options.deleteMessage || queueMessageDeletion;
    const buildDocument = options.buildDocument || buildTextDocument;
    const saved = [];

    for (const msg of messages || []) {
        if (!msg?.message) continue;

        const chatId = msg.key?.remoteJid;
        console.log(`[DEBUG] Message chatId: ${chatId} | FromMe: ${msg.key?.fromMe}`);

        // Only listen to "send me" group
        if (chatId !== groupId) continue;

        const mediaData = getMessageMedia(msg);
        if (!mediaData) {
            const text = getMessageText(msg);
            if (!text) continue;

            console.log('📝 Detected text in "send me" group. Creating document...');
            try {
                const buffer = await buildDocument(text);
                const filePath = await saveInboundDocument(inDir, buildTextFilename(text, options.now), buffer);
                console.log(`✅ Saved document to IN_DIR: ${filePath}`);
                saved.push(filePath);

                // Only after the file is safely on disk
                deleteMessage(msg.key);
            } catch (err) {
                console.error('❌ Failed to save typed message as a document (message kept):', err);
            }
            continue;
        }

        // Decide on the type before downloading anything
        const filename = buildInboundFilename(mediaData.content, msg.key.id);
        if (!filename) {
            console.log(`⚠️ Ignoring unsupported inbound file type: ${mediaData.content?.mimetype || 'unknown'}`);
            // Delete the unsupported message so it doesn't pile up
            deleteMessage(msg.key);
            continue; // keep processing the rest of the batch
        }

        console.log('📩 Detected media in "send me" group. Downloading...');
        try {
            const buffer = await download(msg);
            if (!buffer) continue;

            const filePath = uniqueInboundPath(inDir, filename);
            fs.writeFileSync(filePath, buffer);
            console.log(`✅ Saved file to IN_DIR: ${filePath}`);
            saved.push(filePath);

            deleteMessage(msg.key);
        } catch (err) {
            console.error('❌ Failed to process incoming media:', err);
        }
    }

    return saved;
}

const MAX_DELETE_ATTEMPTS = 3;
const DELETE_SPACING_MS = 2000; // Rate limit buffer between deletes

// Deletes are only attempted while connected. While disconnected the queue pauses
// with every key kept, and it resumes when the connection opens again. A delete
// that fails while connected is retried, up to MAX_DELETE_ATTEMPTS.
async function processDeletionQueue() {
    if (isProcessingDeletions) return;
    isProcessingDeletions = true;

    try {
        while (deletionQueue.length > 0) {
            if (!isConnected || !sock) {
                console.warn(`⚠️ Client not connected, pausing deletion queue (${deletionQueue.length} pending)...`);
                break; // resumed from setupPostConnectionLogic()
            }
            const entry = deletionQueue[0];
            try {
                await sock.sendMessage(entry.key.remoteJid, { delete: entry.key });
                deletionQueue.shift();
                console.log('🗑️ Deleted message via queue');
            } catch (err) {
                if (!isConnected || isConnectionError(err)) {
                    // Dropped mid-send: keep it for the next connection, don't count it
                    console.warn('⚠️ Connection lost while deleting; will retry after reconnect');
                    break;
                }
                entry.attempts++;
                if (entry.attempts >= MAX_DELETE_ATTEMPTS) {
                    deletionQueue.shift();
                    console.warn(`⚠️ Giving up deleting message after ${entry.attempts} attempts:`, err?.message || err);
                } else {
                    // Move to the back so one bad key doesn't block the rest
                    deletionQueue.push(deletionQueue.shift());
                    console.warn(`⚠️ Could not delete message (attempt ${entry.attempts}/${MAX_DELETE_ATTEMPTS}):`, err?.message || err);
                }
            }
            await new Promise((r) => setTimeout(r, DELETE_SPACING_MS));
        }
    } finally {
        isProcessingDeletions = false;
    }
}

// --- CORE CONNECTION FUNCTION ---
async function startClient(deps = {}) {
    if (isConnecting) {
        console.log('⏳ Already attempting to connect, skipping redundant call...');
        return sock;
    }
    isConnecting = true;

    const createSocket = deps.createSocket || makeWASocket;
    const loadAuthState = deps.loadAuthState || loadAuthStateSafely;
    const fetchVersion = deps.fetchVersion || fetchLatestWaWebVersion;
    const authDir = deps.authDir || AUTH_DIR;

    try {
        cleanupSocket();
        console.log('⏳ Initializing WhatsApp client (Baileys)...');
        
        // Auth state mapping
        const { state, saveCreds } = await loadAuthState(authDir);
        const { version, isLatest, error: versionError } = await fetchVersion({
            signal: AbortSignal.timeout(10000),
        });
        if (!isLatest) {
            console.warn(
                `⚠️ Could not fetch latest WA Web version, using fallback ${Array.isArray(version) ? version.join('.') : version}:`,
                versionError?.message || versionError || 'unknown error'
            );
        } else {
            console.log(`ℹ️ Using WA Web version: ${version.join('.')}`);
        }

        sock = createSocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }), // Hide noisy Baileys logs
            syncFullHistory: false, // Don't download all old chats to save RAM
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', (update) => {
            const { connection, lastDisconnect, qr } = update;
            
            if (qr) {
                console.log('Generating QR code image...');
                const qrPath = path.join(process.cwd(), 'qr.png');
                QRCode.toFile(
                    qrPath,
                    qr,
                    { errorCorrectionLevel: 'H' },
                    (err) => {
                        if (err) console.error('Failed to save QR code image', err);
                        else console.log(`✅ QR Code saved to ${qrPath}! Please scan it.`);
                    }
                );
            }

            if (connection === 'close') {
                isConnected = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = shouldReconnectOnError(lastDisconnect?.error);
                console.log(
                    `❌ Connection closed${statusCode ? ` (status: ${statusCode})` : ''}. Reconnecting: ${shouldReconnect}`,
                    lastDisconnect?.error?.message || lastDisconnect?.error
                );
                if (shouldReconnect) {
                    scheduleReconnect(lastDisconnect?.error?.message || 'connection closed');
                } else {
                    console.log('❌ You are logged out. Please delete .baileys_auth folder and restart to scan QR code.');
                    cleanupSocket();
                    process.exit(1);
                }
            } else if (connection === 'open') {
                isConnected = true;
                console.log('✅ Client is ready and connected!');
                reconnectAttempt = 0; // Reset exponential backoff on successful connect
                if (reconnectTimeout) {
                    clearTimeout(reconnectTimeout);
                    reconnectTimeout = null;
                }
                setupPostConnectionLogic();
            }
        });

        // --- INBOUND SYNC LISTENER ("send me" -> IN_DIR) ---
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            console.log(`[DEBUG] Received messages.upsert of type: ${type}`);
            await processInboundMessages(messages);
        });

        return sock;
    } catch (err) {
        if (err instanceof AuthStateCorruptError) {
            // Retrying cannot help and a fresh identity would silently break both groups.
            console.error(`❌ WhatsApp login data is damaged: ${err.message}`);
            console.error(
                `❌ This link cannot be recovered. Stop the app, rename or delete the "${authDir}" folder, ` +
                'then run "npm start" again and scan the new QR code (qr.png) in WhatsApp > Linked devices.'
            );
            if (require.main === module) process.exit(1);
            return null;
        }
        console.error('❌ Failed to initialize WhatsApp client:', err.message || err);
        scheduleReconnect(err.message || 'initialization failed');
        return null;
    } finally {
        isConnecting = false;
    }
}

const outboundQueue = [];
let isProcessingOutbound = false;

async function processOutboundQueue() {
    if (isProcessingOutbound) return;
    isProcessingOutbound = true;

    while (outboundQueue.length > 0) {
        const { filePath, filename } = outboundQueue.shift();
        if (fs.existsSync(filePath)) {
            await processOutboundFile(filePath, filename);
            // Wait 2 seconds between uploads to strictly avoid WhatsApp rate limits
            await new Promise((r) => setTimeout(r, 2000));
        }
    }

    isProcessingOutbound = false;
}

function isFileLocked(filePath) {
    try {
        // Try to open the file for reading and writing. If it's locked by Windows/Antivirus, this will throw EBUSY/EPERM.
        const fd = fs.openSync(filePath, 'r+');
        fs.closeSync(fd);
        return false;
    } catch (err) {
        return true;
    }
}

// --- OUTBOUND RETRY BACKOFF ---
// A file that fails to upload while connected (e.g. too large for WhatsApp) is retried
// with exponential backoff. After MAX_UPLOAD_ATTEMPTS it is moved to FAILED_DIR, so it
// is not retried forever. Failures while disconnected are not counted.
const MAX_UPLOAD_ATTEMPTS = 5;
const UPLOAD_RETRY_BASE_MS = 10000;
const UPLOAD_RETRY_MAX_MS = 10 * 60 * 1000;
const outboundFailures = new Map(); // filename -> { attempts, nextAttemptAt }
const uploadedPendingDelete = new Set(); // sent, but the local delete failed (file locked)

function uploadRetryDelay(attempts) {
    return Math.min(UPLOAD_RETRY_BASE_MS * Math.pow(2, Math.max(0, attempts - 1)), UPLOAD_RETRY_MAX_MS);
}

function parkFailedFile(filePath, filename, failedDir) {
    fs.mkdirSync(failedDir, { recursive: true });
    let target = path.join(failedDir, filename);
    if (fs.existsSync(target)) target = path.join(failedDir, `${Date.now()}_${filename}`);
    fs.renameSync(filePath, target);
    return target;
}

function recordOutboundFailure(filePath, filename, err, options = {}) {
    const now = options.now ?? Date.now();
    const failedDir = options.failedDir || FAILED_DIR;
    const entry = outboundFailures.get(filename) || { attempts: 0, nextAttemptAt: 0 };
    entry.attempts++;

    if (entry.attempts >= MAX_UPLOAD_ATTEMPTS) {
        outboundFailures.delete(filename);
        try {
            const target = parkFailedFile(filePath, filename, failedDir);
            console.error(`❌ Giving up on ${filename} after ${entry.attempts} failed uploads. Moved to ${target}`);
        } catch (moveErr) {
            console.error(`❌ Giving up on ${filename}, but could not move it out of OUT_DIR:`, moveErr?.message || moveErr);
        }
        return 'parked';
    }

    const delay = uploadRetryDelay(entry.attempts);
    entry.nextAttemptAt = now + delay;
    outboundFailures.set(filename, entry);
    console.warn(
        `⚠️ Upload of ${filename} failed (attempt ${entry.attempts}/${MAX_UPLOAD_ATTEMPTS}); retrying in ${delay / 1000}s:`,
        err?.message || err
    );
    return 'retry';
}

// One OUT_DIR scan: deletes non-whitelisted files and queues uploadable ones.
// Returns the file names newly queued.
function scanOutboundDir(outDir = OUT_DIR, now = Date.now()) {
    const files = fs.readdirSync(outDir);
    const present = new Set(files);
    const picked = [];

    // Forget failure history for files that were removed or renamed
    for (const name of outboundFailures.keys()) {
        if (!present.has(name)) outboundFailures.delete(name);
    }
    for (const name of uploadedPendingDelete) {
        if (!present.has(name)) uploadedPendingDelete.delete(name);
    }

    for (const file of files) {
        const filePath = path.join(outDir, file);

        // Already uploaded; only the local delete is outstanding
        if (uploadedPendingDelete.has(file)) {
            try {
                fs.unlinkSync(filePath);
                uploadedPendingDelete.delete(file);
                console.log(`🗑️ Deleted from out folder: ${file}`);
            } catch (e) { /* still locked; try next scan */ }
            continue;
        }

        if (!isAllowedFile(file)) {
            // Delete ignored garbage files that are polluting OUT_DIR (directories are left alone)
            try {
                if (fs.statSync(filePath).isFile()) fs.unlinkSync(filePath);
            } catch (e) { /* ignore */ }
            continue;
        }

        // Check if the file is already in the queue to avoid duplicates
        if (outboundQueue.some((item) => item.filename === file)) continue;

        // Waiting out a retry backoff after a failed upload
        const failure = outboundFailures.get(file);
        if (failure && failure.nextAttemptAt > now) continue;

        // Check if the OS still has the file locked (e.g., still copying, or antivirus scan)
        if (isFileLocked(filePath)) continue;

        console.log(`🔍 Picked up new file for upload: ${file}`);
        outboundQueue.push({ filePath, filename: file });
        picked.push(file);
    }

    return picked;
}

function startOutboundPolling() {
    if (outboundPollingInterval) clearInterval(outboundPollingInterval);

    console.log(`📂 Polling OUT_DIR for files: ${OUT_DIR}`);

    outboundPollingInterval = setInterval(() => {
        try {
            scanOutboundDir();
            if (outboundQueue.length > 0) processOutboundQueue();
        } catch (error) {
            console.error('⚠️ Error polling OUT_DIR:', error.message);
        }
    }, 3000); // Check every 3 seconds
}

function setupPostConnectionLogic() {
    console.log(`✅ Bound to "send me" group: ${sendMeGroupId}`);
    console.log(`✅ Bound to "receive me" group: ${receiveMeGroupId}`);
    console.log(`📂 Saving to IN_DIR: ${IN_DIR}`);

    startOutboundPolling();
    // Resume deletes that were queued while disconnected
    if (deletionQueue.length > 0) processDeletionQueue();
}

// --- OUTBOUND SYNC HANDLER (OUT_DIR -> "receive me") ---
// Returns 'uploaded' | 'disconnected' | 'retry' | 'parked'.
async function processOutboundFile(filePath, filename, options = {}) {
    if (!isConnected || !sock) {
        console.warn(`⚠️ Cannot upload ${filename}: WhatsApp client is disconnected. Will retry later.`);
        return 'disconnected';
    }
    try {
        console.log(`📤 Uploading file: ${filename}`);
        const buffer = fs.readFileSync(filePath);
        
        const mimetype = mime.getType(filePath) || 'application/octet-stream';
        
        let messagePayload = {};
        if (mimetype.startsWith('image/')) {
            messagePayload = { image: buffer, caption: filename };
        } else if (mimetype.startsWith('video/')) {
            messagePayload = { video: buffer, caption: filename };
        } else if (mimetype.startsWith('audio/')) {
            messagePayload = { audio: buffer }; // Audio doesn't support captions in the same way, but Baileys handles it
        } else {
            messagePayload = { document: buffer, mimetype: mimetype, fileName: filename };
        }

        // Upload to receive me group
        await sock.sendMessage(options.groupId || receiveMeGroupId, messagePayload);
        console.log(`✅ Uploaded to WhatsApp: ${filename}`);
        outboundFailures.delete(filename);

        // Delete from out folder. If Windows still holds the file, remember that it was
        // already sent so the next scan only retries the delete, not the upload.
        try {
            fs.unlinkSync(filePath);
            console.log(`🗑️ Deleted from out folder: ${filename}`);
        } catch (unlinkErr) {
            uploadedPendingDelete.add(filename);
            console.warn(`⚠️ Uploaded ${filename} but could not delete it yet (${unlinkErr.code || unlinkErr.message}); will retry the delete`);
        }
        return 'uploaded';
    } catch (err) {
        if (!isConnected || isConnectionError(err)) {
            console.warn(`⚠️ Connection lost while uploading ${filename}; will retry after reconnect`);
            return 'disconnected';
        }
        return recordOutboundFailure(filePath, filename, err, options);
    }
}

async function startWatcher() {
    await startClient();
    return sock; // Export socket for testing
}

if (require.main === module) {
    startWatcher();
}

module.exports = {
    startWatcher,
    startClient,
    getSocket: () => sock,
    calculateReconnectDelay,
    shouldReconnectOnError,
    cleanupSocket,
    scheduleReconnect,
    AuthStateCorruptError,
    assertAuthStateUsable,
    loadAuthStateSafely,
    createAtomicCredsSaver,
    waitForPendingAuthWrites,
    getMessageMedia,
    getMessageText,
    buildTextFilename,
    detectLineDirection,
    splitDirectionalRuns,
    buildTextDocument,
    saveInboundDocument,
    isAllowedFile,
    extensionForMimetype,
    sanitizeFilename,
    buildInboundFilename,
    processInboundMessages,
    isConnectionError,
    queueMessageDeletion,
    processDeletionQueue,
    getPendingDeletions: () => deletionQueue.map((entry) => ({ ...entry })),
    processOutboundFile,
    scanOutboundDir,
    uploadRetryDelay,
    MAX_DELETE_ATTEMPTS,
    MAX_UPLOAD_ATTEMPTS,
    // Test hooks: inject a fake socket / connection state and reset queue state
    __setConnectionForTests: (fakeSock, connected) => {
        sock = fakeSock;
        isConnected = !!connected;
    },
    __clearOutboundQueueForTests: () => {
        outboundQueue.length = 0;
    },
    __resetQueuesForTests: () => {
        deletionQueue.length = 0;
        outboundQueue.length = 0;
        outboundFailures.clear();
        uploadedPendingDelete.clear();
    },
    getReconnectAttempt: () => reconnectAttempt,
    resetReconnectState: () => {
        if (reconnectTimeout) clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
        reconnectAttempt = 0;
        isConnecting = false;
    }
};

