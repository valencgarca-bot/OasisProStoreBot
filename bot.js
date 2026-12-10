const https = require('https');
const imaps = require('imap-simple');
const { simpleParser } = require('mailparser');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

// =========================================================================
// ⚙️ CONFIGURACIÓN DEL BOT, ADMIN Y TU CORREO GMAIL
// =========================================================================
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '9123945085:AAGnaHW6GUUG5o8NuI46rdSRdEOIMWnuzkU';
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'netflixaccesocomplemx').replace(/^@/, '').toLowerCase();

const GMAIL_USER = process.env.GMAIL_USER || 'darciogarces@gmail.com';
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD || 'wkcidkcgtuapcnkh';

// =========================================================================
// 💾 BASE DE DATOS LIGERA (USUARIOS AUTORIZADOS E HISTORIAL)
// =========================================================================
const dbDirectory = process.env.RENDER ? '/var/data' : __dirname;
const dbPath = path.resolve(dbDirectory, 'codigos_gmail_bot.db');
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) console.error('❌ Error SQLite:', err.message);
    else console.log('💾 Base de datos lista en:', dbPath);
});

const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
});
const dbAll = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
});
const dbRun = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
        err ? reject(err) : resolve(this);
    });
});

db.serialize(() => {
    db.run(`
        CREATE TABLE IF NOT EXISTS usuarios_autorizados (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            activo INTEGER DEFAULT 1,
            creado_en DATETIME DEFAULT (datetime('now', 'localtime'))
        )
    `);
    db.run(`
        CREATE TABLE IF NOT EXISTS historial_codigos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            telegram_id INTEGER,
            username TEXT,
            email_consultado TEXT,
            tipo_codigo TEXT,
            resultado TEXT,
            fecha DATETIME DEFAULT (datetime('now', 'localtime'))
        )
    `);
    db.run(`INSERT OR IGNORE INTO usuarios_autorizados (username, activo) VALUES (?, 1)`, [ADMIN_USERNAME]);
});

// =========================================================================
// 📧 BÚSQUEDA EXCLUSIVA DE CÓDIGOS EN TU GMAIL (IMAP)
// =========================================================================
function enlaceNetflixSeguro(value) {
    try {
        const u = new URL(value);
        return u.protocol === 'https:' && !u.username && !u.password &&
            (u.hostname === 'netflix.com' || u.hostname.endsWith('.netflix.com')) ? u.href : null;
    } catch (_) {
        return null;
    }
}

function extraerCodigoDeCorreo(mail, tipo) {
    if (!mail) return { success: false };

    const received = new Date(mail.date).getTime();
    if (!Number.isFinite(received) || received < Date.now() - 10 * 60000 || received > Date.now() + 60000) {
        return { success: false };
    }

    const sender = (mail.from && mail.from.value) || [];
    if (!sender.some(x => /@(?:[a-z0-9-]+\.)*netflix\.com$/i.test(x.address || ''))) {
        return { success: false };
    }

    const html = String(mail.html || '');
    const text = mail.text || html.replace(/<[^>]*>/g, ' ');
    let code = null;
    let link = null;

    if (tipo !== 'reset_link') {
        const pattern = tipo === 'signin_6digit'
            ? /\b(\d{6})\b/
            : tipo === 'signin_4digit'
                ? /\b(\d{4})\b/
                : /\b(\d{4,6})\b/;
        const match = text.match(pattern);
        if (match) code = match[1];
    }

    if (tipo === 'household' || tipo === 'reset_link') {
        const urls = (html + '\n' + text).match(/https:\/\/[^\s"'<>]+/gi) || [];
        link = urls
            .map(x => enlaceNetflixSeguro(x.replace(/&amp;/g, '&')))
            .find(x => x && (tipo === 'reset_link'
                ? /password|loginhelp/i
                : /travel|household|update-primary-location/i).test(x)) || null;
    }

    return { success: !!(code || link), code, link };
}

async function revisarGmailUnaVez(correoCuenta, tipo) {
    const config = {
        imap: {
            user: GMAIL_USER,
            password: GMAIL_APP_PASSWORD,
            host: 'imap.gmail.com',
            port: 993,
            tls: true,
            tlsOptions: { rejectUnauthorized: false },
            authTimeout: 15000
        }
    };

    let connection = null;
    try {
        connection = await imaps.connect(config);
        await connection.openBox('INBOX');

        let results = await connection.search([['X-GM-RAW', `"${correoCuenta}"`]], {
            bodies: ['HEADER.FIELDS (DATE)']
        });

        if (results.length === 0) {
            results = await connection.search([['TEXT', correoCuenta]], {
                bodies: ['HEADER.FIELDS (DATE)']
            });
        }

        if (results.length === 0) return { success: false };

        results.sort((a, b) => {
            const dateA = new Date(a.attributes.date || 0).getTime();
            const dateB = new Date(b.attributes.date || 0).getTime();
            return dateB !== dateA ? dateB - dateA : b.attributes.uid - a.attributes.uid;
        });

        for (const candidate of results.slice(0, 8)) {
            const received = new Date(candidate.attributes.date).getTime();
            if (Number.isFinite(received) && received < Date.now() - 10 * 60000) continue;

            const fetched = await connection.search([['UID', candidate.attributes.uid]], {
                bodies: [''],
                struct: true
            });
            if (!fetched.length) continue;

            const part = fetched[0].parts.find(p => p.which === '');
            if (!part) continue;

            const parsed = await simpleParser(part.body);
            const extraido = extraerCodigoDeCorreo(parsed, tipo);
            if (extraido.success) return extraido;
        }

        return { success: false };
    } finally {
        if (connection) {
            try { connection.end(); } catch (_) {}
        }
    }
}

async function buscarCodigoEnGmailConEspera(correoCuenta, tipo, maxSegundos = 55) {
    const fin = Date.now() + maxSegundos * 1000;
    while (Date.now() < fin) {
        try {
            const res = await revisarGmailUnaVez(correoCuenta, tipo);
            if (res.success) return res;
        } catch (err) {
            console.error('⚠️ Error IMAP:', err.message);
        }
        if (Date.now() + 5000 >= fin) break;
        await new Promise((r) => setTimeout(r, 5000));
    }
    return { success: false, error: 'No se encontró ningún código reciente en tu Gmail.' };
}

// =========================================================================
// 🔐 PERMISOS POR @USUARIO DE TELEGRAM
// =========================================================================
function normalizarUsername(username) {
    return (username || '').toString().replace(/^@/, '').trim().toLowerCase();
}

function esAdminTelegram(username) {
    return normalizarUsername(username) === ADMIN_USERNAME;
}

async function estaAutorizado(username) {
    const limpio = normalizarUsername(username);
    if (!limpio) return false;
    if (limpio === ADMIN_USERNAME) return true;
    const row = await dbGet(
        `SELECT id FROM usuarios_autorizados WHERE LOWER(username) = ? AND activo = 1`,
        [limpio]
    );
    return !!row;
}

// =========================================================================
// 🤖 TELEGRAM BOT API
// =========================================================================
function tgApi(method, bodyObj = null) {
    return new Promise((resolve, reject) => {
        const payload = bodyObj ? JSON.stringify(bodyObj) : null;
        const req = https.request(
            {
                hostname: 'api.telegram.org',
                port: 443,
                path: `/bot${BOT_TOKEN}/${method}`,
                method: 'POST',
                headers: payload ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                } : {},
                timeout: 70000
            },
            (res) => {
                let raw = '';
                res.on('data', (chunk) => { raw += chunk; });
                res.on('end', () => {
                    try {
                        resolve({ statusCode: res.statusCode, data: JSON.parse(raw) });
                    } catch (_) {
                        resolve({ statusCode: res.statusCode, data: null });
                    }
                });
            }
        );
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Timeout Telegram API'));
        });
        if (payload) req.write(payload);
        req.end();
    });
}

function enviarMensaje(chatId, text, replyMarkup = null) {
    const payload = { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return tgApi('sendMessage', payload);
}

function editarMensaje(chatId, messageId, text, replyMarkup = null) {
    const payload = { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return tgApi('editMessageText', payload);
}

function responderCallback(callbackQueryId, text = '') {
    return tgApi('answerCallbackQuery', { callback_query_id: callbackQueryId, text });
}

const TIPOS_CODIGO = {
    signin_6digit: '🔢 Código 6 dígitos',
    signin_4digit: '📺 Código 4 dígitos (TV)',
    household: '🏠 Hogar / Viaje',
    reset_link: '🔑 Restablecer contraseña'
};

function menuTipos(email) {
    return {
        inline_keyboard: [
            [
                { text: '🔢 Cód. 6 dígitos', callback_data: `tipo|signin_6digit|${email}` },
                { text: '📺 Cód. 4 dígitos', callback_data: `tipo|signin_4digit|${email}` }
            ],
            [
                { text: '🏠 Hogar / Viaje', callback_data: `tipo|household|${email}` },
                { text: '🔑 Contraseña', callback_data: `tipo|reset_link|${email}` }
            ]
        ]
    };
}

function botonRepetir(codeType, email) {
    return {
        inline_keyboard: [
            [{ text: '🔄 Buscar de nuevo', callback_data: `tipo|${codeType}|${email}` }]
        ]
    };
}

async function ejecutarConsulta(chatId, messageId, fromUser, email, codeType) {
    const etiqueta = TIPOS_CODIGO[codeType] || codeType;
    const uname = normalizarUsername(fromUser.username) || String(fromUser.id);

    await editarMensaje(
        chatId,
        messageId,
        `⏳ <b>Buscando en Gmail...</b>\n📧 Correo: <code>${email}</code>\n📌 Tipo: <b>${etiqueta}</b>`
    );

    const res = await buscarCodigoEnGmailConEspera(email, codeType, 55);
    const resultadoTexto = res.success ? (res.code || res.link) : 'SIN_RESULTADO';

    await dbRun(
        `INSERT INTO historial_codigos (telegram_id, username, email_consultado, tipo_codigo, resultado) VALUES (?, ?, ?, ?, ?)`,
        [fromUser.id, uname, email, codeType, resultadoTexto]
    ).catch(() => {});

    if (res.success) {
        let msg = `✅ <b>Código encontrado</b>\n📧 Correo: <code>${email}</code>\n📌 Tipo: <b>${etiqueta}</b>\n\n`;
        if (res.code) msg += `🔑 Código: <code>${res.code}</code>\n`;
        if (res.link) msg += `🔗 Enlace: ${res.link}\n`;
        await editarMensaje(chatId, messageId, msg, botonRepetir(codeType, email));
    } else {
        await editarMensaje(
            chatId,
            messageId,
            `⚠️ <b>Sin resultado</b>\n📧 Correo: <code>${email}</code>\n📌 Tipo: <b>${etiqueta}</b>\n\n${res.error}`,
            botonRepetir(codeType, email)
        );
    }
}

async function manejarMensaje(msg) {
    if (!msg || !msg.text) return;

    const chatId = msg.chat.id;
    const fromUser = msg.from || {};
    const username = normalizarUsername(fromUser.username);
    const texto = msg.text.trim();

    if (!username) {
        return enviarMensaje(chatId, '⚠️ Debes tener un <b>@usuario</b> en Telegram para usar este bot.');
    }

    if (!(await estaAutorizado(username))) {
        return enviarMensaje(chatId, `⛔ No tienes acceso autorizado (<b>@${username}</b>).`);
    }

    const esAdmin = esAdminTelegram(username);

    if (texto.toLowerCase().startsWith('/activar ')) {
        if (!esAdmin) return enviarMensaje(chatId, '⛔ Solo el administrador puede activar usuarios.');
        const objetivo = normalizarUsername(texto.split(/\s+/)[1]);
        if (!objetivo) return enviarMensaje(chatId, 'Uso: <code>/activar @usuario</code>');
        await dbRun(
            `INSERT INTO usuarios_autorizados (username, activo) VALUES (?, 1)
             ON CONFLICT(username) DO UPDATE SET activo = 1`,
            [objetivo]
        );
        return enviarMensaje(chatId, `✅ Usuario <b>@${objetivo}</b> activado.`);
    }

    if (texto.toLowerCase().startsWith('/desactivar ')) {
        if (!esAdmin) return enviarMensaje(chatId, '⛔ Solo el administrador puede desactivar usuarios.');
        const objetivo = normalizarUsername(texto.split(/\s+/)[1]);
        if (!objetivo || objetivo === ADMIN_USERNAME) {
            return enviarMensaje(chatId, '⚠️ No puedes desactivar al administrador principal.');
        }
        await dbRun(`UPDATE usuarios_autorizados SET activo = 0 WHERE LOWER(username) = ?`, [objetivo]);
        return enviarMensaje(chatId, `🚫 Usuario <b>@${objetivo}</b> desactivado.`);
    }

    if (texto.toLowerCase() === '/usuarios') {
        if (!esAdmin) return enviarMensaje(chatId, '⛔ Solo el administrador puede ver los usuarios.');
        const rows = await dbAll(`SELECT username, activo FROM usuarios_autorizados ORDER BY id ASC`);
        const lista = rows.map(r => `• @${r.username} (${r.activo ? 'Activo' : 'Inactivo'})`).join('\n') || 'Vacía';
        return enviarMensaje(chatId, `👥 <b>Usuarios autorizados:</b>\n${lista}`);
    }

    if (texto.toLowerCase() === '/start' || texto.toLowerCase() === '/ayuda') {
        let ayuda =
            `🤖 <b>Bot de Códigos (Gmail)</b>\n` +
            `Usuario: <b>@${username}</b> ${esAdmin ? '(👑 Admin activo)' : ''}\n\n` +
            `Envía el <b>correo electrónico</b> de la cuenta y elige el código que necesitas.`;

        if (esAdmin) {
            ayuda += `\n\n<b>Comandos Admin:</b>\n` +
                `• <code>/activar @usuario</code>\n` +
                `• <code>/desactivar @usuario</code>\n` +
                `• <code>/usuarios</code>`;
        }
        return enviarMensaje(chatId, ayuda);
    }

    const matchEmail = texto.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (matchEmail) {
        const email = matchEmail[0].toLowerCase();
        return enviarMensaje(
            chatId,
            `📧 Correo: <code>${email}</code>\nSelecciona qué código quieres extraer:`,
            menuTipos(email)
        );
    }

    return enviarMensaje(chatId, '✉️ Envíame el <b>correo electrónico</b> para buscar su código en Gmail.');
}

async function manejarCallback(cb) {
    if (!cb || !cb.data || !cb.message) return;

    const chatId = cb.message.chat.id;
    const messageId = cb.message.message_id;
    const fromUser = cb.from || {};
    const username = normalizarUsername(fromUser.username);

    if (!(await estaAutorizado(username))) {
        return responderCallback(cb.id, 'Acceso no autorizado.');
    }

    const [accion, codeType, email] = cb.data.split('|');
    if (accion === 'tipo' && TIPOS_CODIGO[codeType] && email) {
        await responderCallback(cb.id, 'Buscando en Gmail...');
        await ejecutarConsulta(chatId, messageId, fromUser, email, codeType);
    }
}

// =========================================================================
// 🔄 INICIO DEL BOT (POLLING)
// =========================================================================
async function iniciarPolling() {
    let offset = 0;
    console.log(`🤖 Bot iniciado. Correo Gmail: ${GMAIL_USER} | Admin: @${ADMIN_USERNAME}`);

    while (true) {
        try {
            const resp = await tgApi('getUpdates', {
                offset,
                timeout: 30,
                allowed_updates: ['message', 'callback_query']
            });

            const updates = (resp.data && resp.data.ok && Array.isArray(resp.data.result))
                ? resp.data.result
                : [];

            for (const upd of updates) {
                offset = upd.update_id + 1;
                if (upd.message) await manejarMensaje(upd.message);
                else if (upd.callback_query) await manejarCallback(upd.callback_query);
            }
        } catch (err) {
            console.error('⚠️ Error polling:', err.message);
            await new Promise((r) => setTimeout(r, 3000));
        }
    }
}

iniciarPolling();
