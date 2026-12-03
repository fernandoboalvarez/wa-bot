// =====================================================================
// Bot de WhatsApp (Baileys) para Dokploy / Docker
// Bot de WhatsApp con webhook y API HTTP para enviar mensajes.
// Toda la configuración viene de variables de entorno (ver README.md).
// =====================================================================
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestWaWebVersion,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const express = require('express');
const axios = require('axios');
const qrcode = require('qrcode-terminal');

// ---------- Configuración ----------
const BOT_NAME = process.env.BOT_NAME || 'Bot';
const AUTH_DIR = process.env.AUTH_DIR || '/app/auth';
const PAIRING_NUMBER = (process.env.PAIRING_NUMBER || '').replace(/[^0-9]/g, '');
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const WEBHOOK_TOKEN = process.env.WEBHOOK_TOKEN || '';      // opcional: se manda como Bearer
const WEBHOOK_TIMEOUT_MS = parseInt(process.env.WEBHOOK_TIMEOUT_MS || '20000', 10);
const ERROR_REPLY = process.env.ERROR_REPLY ?? '❌ Hubo un error en el servidor. Intenta más tarde.';
const API_TOKEN = process.env.API_TOKEN || '';              // protege /enviar y /estado
const PORT = parseInt(process.env.PORT || '4000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const LOG_LEVEL = process.env.LOG_LEVEL || 'warn';          // nivel del log interno de Baileys

const tag = `[${BOT_NAME}]`;
let sock = null;
let pairingRequested = false;
let reconnectTimer = null;
let shuttingDown = false;
let loggedOut = false;

// ---------- WhatsApp ----------
async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let version;
    try {
        ({ version } = await fetchLatestWaWebVersion());
        console.log(`${tag} 📡 WhatsApp Web versión: ${version.join('.')}`);
    } catch {
        console.warn(`${tag} ⚠️ No se pudo obtener la versión más reciente; uso la de Baileys.`);
    }

    sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: LOG_LEVEL }),
        printQRInTerminal: false,
        markOnlineOnConnect: false,
    });

    if (!state.creds.registered) {
        console.log(PAIRING_NUMBER
            ? `${tag} 📞 Sin sesión. Pediré código de vinculación para ${PAIRING_NUMBER}...`
            : `${tag} 📷 Sin sesión y sin PAIRING_NUMBER: mostraré un QR en los logs.`);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        const statusCode = lastDisconnect?.error?.output?.statusCode;

        if (connection || statusCode) {
            console.log(`${tag} 🔄 connection.update`, JSON.stringify({
                connection, hasQR: !!qr, statusCode, reason: lastDisconnect?.error?.message,
            }));
        }

        if (qr && !sock.authState.creds.registered) {
            if (PAIRING_NUMBER) {
                if (!pairingRequested) {
                    pairingRequested = true;
                    try {
                        const code = await sock.requestPairingCode(PAIRING_NUMBER);
                        console.log(`\n===================================`);
                        console.log(`🔑 CÓDIGO DE VINCULACIÓN ${tag}: ${code}`);
                        console.log(`===================================\n`);
                    } catch (err) {
                        console.error(`${tag} ❌ Error al pedir el código:`, err?.message || err);
                        pairingRequested = false;
                    }
                }
            } else {
                qrcode.generate(qr, { small: true });
            }
        }

        if (connection === 'open') {
            pairingRequested = false;
            loggedOut = false;
            console.log(`${tag} ✅ Conectado a WhatsApp como ${sock.user?.id}`);
        }

        if (connection === 'close') {
            if (statusCode === DisconnectReason.loggedOut) {
                loggedOut = true;
                console.error(`${tag} 🚫 Sesión cerrada desde el teléfono (logged out).`);
                console.error(`${tag}    Borra el contenido del volumen de sesión y vuelve a desplegar para vincular otra vez.`);
                return; // no reconectamos: las credenciales ya no sirven
            }
            if (shuttingDown) return;
            pairingRequested = false;
            const delay = statusCode === DisconnectReason.restartRequired ? 0 : 3000;
            console.log(`${tag} Conexión cerrada (${statusCode}). Reconectando en ${delay / 1000}s...`);
            clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => startBot().catch(fatal), delay);
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        // 'notify' = mensajes nuevos. 'append' = historial al vincular: no se responde.
        if (type !== 'notify') return;

        for (const msg of messages) {
            try {
                await handleIncoming(msg);
            } catch (err) {
                console.error(`${tag} ❌ Error procesando mensaje:`, err?.message || err);
            }
        }
    });
}

async function handleIncoming(msg) {
    if (!msg.message || msg.key.fromMe) return;

    const remoteJid = msg.key.remoteJid || '';
    // Ignorar grupos, estados, canales y difusiones
    if (/@(g\.us|broadcast|newsletter)$/.test(remoteJid)) return;

    const rawJid = msg.key.remoteJidAlt || remoteJid; // número real si llega como LID
    const numero = rawJid.split('@')[0].split(':')[0];
    const text = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
    if (!text) return;

    console.log(`${tag} 📩 Mensaje de ${numero}: ${text}`);

    if (!WEBHOOK_URL) {
        console.warn(`${tag} ⚠️ WEBHOOK_URL no configurado; mensaje ignorado.`);
        return;
    }

    try {
        const params = new URLSearchParams({ numero, texto: text });
        const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
        if (WEBHOOK_TOKEN) headers.Authorization = `Bearer ${WEBHOOK_TOKEN}`;

        const { data } = await axios.post(WEBHOOK_URL, params, { headers, timeout: WEBHOOK_TIMEOUT_MS });

        if (data?.respuesta) {
            await sock.sendMessage(rawJid, { text: data.respuesta });
        }
    } catch (error) {
        const detail = error.response
            ? `HTTP ${error.response.status} ${JSON.stringify(error.response.data).slice(0, 500)}`
            : error.message;
        console.error(`${tag} ❌ Error consultando el webhook:`, detail);
        if (ERROR_REPLY) await sock.sendMessage(rawJid, { text: ERROR_REPLY });
    }
}

// ---------- API HTTP ----------
const app = express();
app.use(express.json());

// Salud del contenedor (sin token): responde aunque WhatsApp esté desconectado
app.get('/health', (req, res) => res.json({ ok: true }));

// Token obligatorio para el resto si API_TOKEN está definido
app.use((req, res, next) => {
    if (!API_TOKEN) return next();
    const auth = req.get('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : req.get('x-api-key');
    if (token === API_TOKEN) return next();
    return res.status(401).json({ success: false, error: 'No autorizado' });
});

app.post('/enviar', async (req, res) => {
    const { numero, jid, mensaje } = req.body || {};
    if ((!numero && !jid) || !mensaje) {
        return res.status(400).json({ success: false, error: 'Faltan datos' });
    }
    if (!sock?.user) {
        return res.status(503).json({ success: false, error: 'WhatsApp desconectado' });
    }
    try {
        const target = jid || `${String(numero).replace(/[^0-9]/g, '')}@s.whatsapp.net`;
        await sock.sendMessage(target, { text: mensaje });
        res.json({ success: true, message: `Mensaje enviado desde ${BOT_NAME}` });
    } catch (error) {
        console.error(`${tag} Error enviando desde API:`, error?.message || error);
        res.status(500).json({ success: false, error: String(error?.message || error) });
    }
});

app.get('/estado', (req, res) => {
    res.json({
        success: true,
        conectado: !!sock?.user,
        sesionCerrada: loggedOut,
        user: sock?.user || null,
    });
});

const server = app.listen(PORT, HOST, () => {
    console.log(`${tag} 🔌 API escuchando en http://${HOST}:${PORT}`);
    if (!API_TOKEN) console.warn(`${tag} ⚠️ API_TOKEN vacío: /enviar queda SIN protección.`);
});

// ---------- Arranque y apagado ----------
function fatal(err) {
    console.error(`${tag} 💥 Error fatal:`, err);
    process.exit(1);
}

function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${tag} Recibí ${signal}, cerrando...`);
    clearTimeout(reconnectTimer);
    try { sock?.end(undefined); } catch { /* ignore */ }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startBot().catch(fatal);
