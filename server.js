const express = require('express');
const cors = require('cors');
const qrcode = require('qrcode');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

console.log('Starting WhatsApp API Server using Baileys...');

const app = express();
const PORT = process.env.PORT || 3001;
const NODE_ENV = process.env.NODE_ENV || 'development';

console.log(`🌍 Environment: ${NODE_ENV}`);
console.log(`🚀 Port: ${PORT}`);

// Middleware
app.use(cors({
    origin: function (origin, callback) {
        callback(null, true);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

if (NODE_ENV === 'production') {
    try {
        const compression = require('compression');
        app.use(compression());
    } catch (e) {}
}

app.use(express.json({ limit: '50mb' }));

// WhatsApp Client State
let sock = null;
let qrCodeData = null;
let isReady = false;
let isAuthenticated = false;
const sessionDir = path.join(__dirname, 'baileys_auth_info');

async function initializeWhatsApp() {
    console.log('🔄 Initializing Baileys Client...');
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version, isLatest } = await fetchLatestBaileysVersion();
    
    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
        },
        generateHighQualityLinkPreview: true,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            try {
                qrCodeData = await qrcode.toDataURL(qr, { width: 300, margin: 2 });
                isAuthenticated = false;
                isReady = false;
            } catch (error) {}
        }

        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            isReady = false;
            if (shouldReconnect) {
                setTimeout(() => initializeWhatsApp(), 5000);
            } else {
                qrCodeData = null;
                isAuthenticated = false;
                if (fs.existsSync(sessionDir)) {
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                }
                setTimeout(() => initializeWhatsApp(), 5000); 
            }
        } else if (connection === 'open') {
            isReady = true;
            isAuthenticated = true;
            qrCodeData = null;
        }
    });
}

function formatPhoneToJid(phone) {
    let numericPhone = phone.replace(/\D/g, '');
    if (numericPhone.length === 10) numericPhone = '91' + numericPhone;
    return `${numericPhone}@s.whatsapp.net`;
}

// Routes
app.get('/api/whatsapp/status', (req, res) => {
    res.json({ connected: isAuthenticated || isReady, ready: isReady });
});

app.get('/api/whatsapp/qr-code', (req, res) => {
    if (isReady) res.json({ success: true, message: 'Already connected' });
    else if (qrCodeData) res.json({ success: true, qrCode: qrCodeData });
    else res.json({ success: false, message: 'QR code not available' });
});

app.post('/api/whatsapp/send-message', async (req, res) => {
    try {
        if (!isReady || !sock) return res.status(503).json({ success: false, error: 'Client not ready' });
        
        const { phone, message, mediaUrl, image, media, caption } = req.body;
        const jid = formatPhoneToJid(phone);
        const urlToUse = mediaUrl || image || media;
        const textToUse = caption || message;

        let mediaObj;
        if (urlToUse) {
            if (urlToUse.startsWith('data:')) {
                const base64Data = urlToUse.split(';base64,').pop();
                mediaObj = { image: Buffer.from(base64Data, 'base64'), caption: textToUse };
            } else {
                mediaObj = { image: { url: urlToUse }, caption: textToUse };
            }
            await sock.sendMessage(jid, mediaObj);
        } else {
            await sock.sendMessage(jid, { text: textToUse });
        }
        
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/whatsapp/send-bulk', async (req, res) => {
    try {
        if (!isReady || !sock) return res.status(400).json({ success: false, error: 'Client not ready' });
        const { contacts, message, mediaUrl, image, media, caption } = req.body;
        const urlToUse = mediaUrl || image || media;
        const textToUse = caption || message;

        for (const contact of contacts) {
            try {
                const jid = formatPhoneToJid(contact.phone);
                if (urlToUse) {
                    let mediaObj;
                    if (urlToUse.startsWith('data:')) {
                        const base64Data = urlToUse.split(';base64,').pop();
                        mediaObj = { image: Buffer.from(base64Data, 'base64'), caption: textToUse };
                    } else {
                        mediaObj = { image: { url: urlToUse }, caption: textToUse };
                    }
                    await sock.sendMessage(jid, mediaObj);
                } else {
                    await sock.sendMessage(jid, { text: textToUse });
                }
                await new Promise(r => setTimeout(r, 2000));
            } catch (e) {}
        }
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/qr', (req, res) => {
    if (isReady) res.send('Connected!');
    else if (qrCodeData) res.send(`<img src="${qrCodeData}">`);
    else res.send('Loading QR...');
});

app.get('/', (req, res) => res.send('WhatsApp API Server Running!'));

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    initializeWhatsApp();
});