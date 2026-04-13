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
        // Allow all origins (for ease of deployment)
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
        console.log('✅ Compression enabled for production');
    } catch (e) {
        console.log('💡 Install compression for better performance: npm install compression');
    }
}

app.use(express.json({ limit: '10mb' }));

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
    console.log(`WA version: ${version.join('.')}, isLatest: ${isLatest}`);

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }), // Suppress excessive logs
        printQRInTerminal: true, // Auto prints to console
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
        },
        generateHighQualityLinkPreview: true,
        // Optional mobile spoofing below
        // browser: ['Windows', 'Chrome', '10.0.0']
    });

    sock.ev.on('creds.update', saveCreds);

    // Connection Updates
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('📱 QR Code received! Generating image...');
            try {
                qrCodeData = await qrcode.toDataURL(qr, {
                    width: 300,
                    margin: 2,
                    color: { dark: '#000000', light: '#FFFFFF' }
                });
                isAuthenticated = false;
                isReady = false;
                console.log('✅ QR Code ready!');
            } catch (error) {
                console.error('❌ Error generating QR code:', error);
            }
        }

        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('🔌 Connection closed due to error, reconnecting:', shouldReconnect);
            
            isReady = false;
            
            if (shouldReconnect) {
                setTimeout(() => initializeWhatsApp(), 5000);
            } else {
                console.log('⚠️ Logged out. Session deleted.');
                qrCodeData = null;
                isAuthenticated = false;
                // Delete session folder to generate new QR on re-initialization
                if (fs.existsSync(sessionDir)) {
                    fs.rmSync(sessionDir, { recursive: true, force: true });
                }
                setTimeout(() => initializeWhatsApp(), 5000); 
            }
        } else if (connection === 'open') {
            console.log('🎉 WhatsApp Client is ready! Connected with Baileys.');
            isReady = true;
            isAuthenticated = true;
            qrCodeData = null;
        }
    });
}

// Helper to format jid nicely
function formatPhoneToJid(phone) {
    let cleanPhone = phone.includes('@') ? phone.split('@')[0] : phone;
    let numericPhone = cleanPhone.replace(/\D/g, '');
    if (numericPhone.length === 10) {
        numericPhone = '91' + numericPhone; // append india code if exact 10
    }
    return `${numericPhone}@s.whatsapp.net`;
}

// Routes
app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'healthy',
        whatsapp: isReady ? 'connected' : 'disconnected',
        timestamp: new Date().toISOString(),
        uptime: process.uptime()
    });
});

app.get('/api/whatsapp/status', (req, res) => {
    res.json({
        connected: isAuthenticated || isReady,
        ready: isReady,
        authenticated: isAuthenticated,
        hasQR: !!qrCodeData,
        timestamp: new Date().toISOString()
    });
});

app.get('/api/whatsapp/qr-code', (req, res) => {
    if (isReady) {
        res.json({ success: true, message: 'Already connected' });
    } else if (qrCodeData) {
        res.json({ success: true, qrCode: qrCodeData });
    } else {
        res.json({ success: false, message: 'QR code not available yet' });
    }
});

app.post('/api/whatsapp/logout', async (req, res) => {
    try {
        if (sock) {
            console.log('🚪 Logout requested...');
            await sock.logout();
        }
        res.json({ success: true, message: 'Logged out successfully.' });
    } catch (error) {
        console.error('❌ Logout error:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/whatsapp/send-message', async (req, res) => {
    try {
        if (!isReady || !sock) {
            return res.status(503).json({ success: false, error: 'WhatsApp client is not ready. Please scan QR code first.' });
        }

        const { phone, message } = req.body;
        if (!phone || !message) {
            return res.status(400).json({ success: false, error: 'Phone number and message are required' });
        }

        const jid = formatPhoneToJid(phone);
        
        // Verify number exists in WhatsApp implicitly by sending
        const sentMessage = await sock.sendMessage(jid, { text: message });
        
        res.json({
            success: true,
            messageId: sentMessage?.key?.id,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        console.error('Error sending message:', error);
        res.status(500).json({ success: false, error: error.message || 'Message sending failed' });
    }
});

app.post('/api/whatsapp/send-bulk', async (req, res) => {
    try {
        if (!isReady || !sock) {
            return res.status(400).json({ success: false, error: 'WhatsApp client not ready' });
        }

        const { contacts, message } = req.body;

        if (!contacts || !Array.isArray(contacts) || !message) {
            return res.status(400).json({ success: false, error: 'Contacts array and message are required' });
        }

        const results = [];
        for (const contact of contacts) {
            try {
                const jid = formatPhoneToJid(contact.phone);
                const sentMessage = await sock.sendMessage(jid, { text: message });

                results.push({
                    contact: contact,
                    success: true,
                    messageId: sentMessage?.key?.id
                });

                // Add delay to prevent rate limiting
                await new Promise(resolve => setTimeout(resolve, 2000));
            } catch (error) {
                results.push({
                    contact: contact,
                    success: false,
                    error: error.message
                });
            }
        }

        res.json({ success: true, results, timestamp: new Date().toISOString() });
    } catch (error) {
        console.error('Error sending bulk messages:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.get('/api/whatsapp/chats', async (req, res) => {
    try {
        if (!isReady || !sock) {
            return res.status(400).json({ success: false, error: 'WhatsApp client not ready' });
        }
        
        // Given Baileys doesn't have a direct getChats like wwwebjs, we return empty for now,
        // or rely on store implementation if heavily requested. 
        res.json({ success: true, chats: [] });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// HTML Pages (retained so QR still loads nicely in browser)
app.get('/qr', (req, res) => {
    if (isReady) {
        res.send(`<!DOCTYPE html><html><head><title>WhatsApp API - Connected</title><style>body { font-family: Arial, sans-serif; text-align: center; padding: 20px; background: #f0f0f0; }.container { max-width: 500px; margin: 0 auto; background: white; padding: 30px; border-radius: 10px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }.success { color: #28a745; }.btn { background: #007bff; color: white; padding: 10px 20px; border: none; border-radius: 5px; cursor: pointer; text-decoration: none; display: inline-block; margin: 10px; }</style></head><body><div class="container"><h1 class="success">✅ WhatsApp Connected!</h1><p>Your WhatsApp API is ready.</p><a href="/" class="btn">Home</a></div></body></html>`);
    } else if (qrCodeData) {
        res.send(`<!DOCTYPE html><html><head><title>WhatsApp QR Code</title><style>body { font-family: Arial, sans-serif; text-align: center; padding: 20px; background: #f0f0f0; }.container { max-width: 500px; margin: 0 auto; background: white; padding: 30px; border-radius: 10px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }.qr-code { border: 2px solid #25D366; border-radius: 10px; padding: 20px; margin: 20px 0; background: white; }.btn { background: #25D366; color: white; padding: 10px 20px; border: none; border-radius: 5px; cursor: pointer; margin: 5px; }</style></head><body><div class="container"><h1>📱 Scan QR Code</h1><div class="qr-code"><img src="${qrCodeData}" alt="WhatsApp QR" style="max-width: 100%;"></div><button onclick="location.reload()" class="btn">🔄 Refresh Node Server</button></div></body></html>`);
    } else {
        res.send(`<!DOCTYPE html><html><head><title>Loading</title></head><body><h2>⏳ Loading QR... Refresh soon.</h2></body></html>`);
    }
});

app.get('/', (req, res) => {
    res.send('📱 WhatsApp API Server via Baileys is Running!');
});

app.listen(PORT, () => {
    console.log(`WhatsApp API Baileys Server running on port ${PORT}`);
    initializeWhatsApp();
});

// Graceful shutdown
process.on('SIGINT', async () => {
    console.log('Shutting down Server...');
    process.exit(0);
});