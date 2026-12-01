const {
    makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestWaWebVersion,
    BufferJSON,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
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

function cleanupSocket() {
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

function queueMessageDeletion(key) {
    deletionQueue.push(key);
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
    const saved = [];

    for (const msg of messages || []) {
        if (!msg?.message) continue;

        const chatId = msg.key?.remoteJid;
        console.log(`[DEBUG] Message chatId: ${chatId} | FromMe: ${msg.key?.fromMe}`);

        // Only listen to "send me" group
        if (chatId !== groupId) continue;

        const mediaData = getMessageMedia(msg);
        if (!mediaData) continue;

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

async function processDeletionQueue() {
    if (isProcessingDeletions) return;
    isProcessingDeletions = true;

    while (deletionQueue.length > 0) {
        if (!sock) {
            console.warn('⚠️ Client not connected, pausing deletion queue...');
            break;
        }
        const key = deletionQueue.shift();
        try {
            await sock.sendMessage(key.remoteJid, { delete: key });
            console.log('🗑️ Deleted message via queue');
        } catch (err) {
            console.warn('⚠️ Could not delete message via queue:', err.message);
        }
        await new Promise((r) => setTimeout(r, 2000)); // Rate limit buffer
    }

    isProcessingDeletions = false;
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
            printQRInTerminal: true,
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

function startOutboundPolling() {
    if (outboundPollingInterval) clearInterval(outboundPollingInterval);

    console.log(`📂 Polling OUT_DIR for files: ${OUT_DIR}`);

    outboundPollingInterval = setInterval(() => {
        try {
            const files = fs.readdirSync(OUT_DIR);
            
            for (const file of files) {
                if (!isAllowedFile(file)) {
                    // Delete ignored garbage files that are polluting OUT_DIR
                    try { fs.unlinkSync(path.join(OUT_DIR, file)); } catch(e) {}
                    continue;
                }
                
                const filePath = path.join(OUT_DIR, file);
                
                // Check if the file is already in the queue to avoid duplicates
                const isAlreadyQueued = outboundQueue.some(item => item.filename === file);
                if (isAlreadyQueued) continue;

                // Check if the OS still has the file locked (e.g., still copying, or antivirus scan)
                if (isFileLocked(filePath)) {
                    continue; // Skip it for now, we'll try again in the next tick
                }
                
                console.log(`🔍 Picked up new file for upload: ${file}`);
                outboundQueue.push({ filePath, filename: file });
            }
            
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
}

// --- OUTBOUND SYNC HANDLER (OUT_DIR -> "receive me") ---
async function processOutboundFile(filePath, filename) {
    try {
        if (!sock) {
            console.warn(`⚠️ Cannot upload ${filename}: WhatsApp client is disconnected. Will retry later.`);
            return;
        }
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
        await sock.sendMessage(receiveMeGroupId, messagePayload);
        console.log(`✅ Uploaded to WhatsApp: ${filename}`);

        // Delete from out folder
        fs.unlinkSync(filePath);
        console.log(`🗑️ Deleted from out folder: ${filename}`);
    } catch (err) {
        console.error(`❌ Failed to upload ${filePath}:`, err);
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
    isAllowedFile,
    extensionForMimetype,
    sanitizeFilename,
    buildInboundFilename,
    processInboundMessages,
    getReconnectAttempt: () => reconnectAttempt,
    resetReconnectState: () => {
        if (reconnectTimeout) clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
        reconnectAttempt = 0;
        isConnecting = false;
    }
};

