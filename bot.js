const https = require('https');
const fs = require('fs');
const imaps = require('imap-simple');
const { simpleParser } = require('mailparser');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

// =========================================================================
// ⚙️ CONFIGURACIÓN PRINCIPAL - OASIS PROSTORE
// =========================================================================
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '9123945085:AAGnaHW6GUUG5o8NuI46rdSRdEOIMWnuzkU';
const BOT_USERNAME_DISPLAY = process.env.BOT_USERNAME_DISPLAY || '@OasisProStoreBot';

const OWNERS_DEFAULT = ['mxndtjj', 'netflixaccesocomplemx', 'oasisprostore'];
const EXTRA_OWNERS = (process.env.EXTRA_OWNERS || '')
    .split(',')
    .map(u => u.replace(/^@/, '').trim().toLowerCase())
    .filter(Boolean);
const ALL_OWNERS = [...new Set([...OWNERS_DEFAULT, ...EXTRA_OWNERS])];

const OWNER_TELEGRAM_IDS_ENV = (process.env.OWNER_TELEGRAM_IDS || '')
    .split(',')
    .map(id => Number(id.trim()))
    .filter(id => Number.isFinite(id) && id > 0);

const GMAIL_USER = process.env.GMAIL_USER || 'darciogarces@gmail.com';
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD || 'wkcidkcgtuapcnkh';

// =========================================================================
// 💾 BASE DE DATOS SQLITE (SEGURA CON O SIN DISCO EN RENDER)
// =========================================================================
const useRenderDisk = process.env.RENDER && fs.existsSync('/var/data');
const dbDirectory = useRenderDisk ? '/var/data' : __dirname;
const dbPath = path.resolve(dbDirectory, 'oasis_prostore.db');

const db = new sqlite3.Database(dbPath, (err) => {
    if (err) console.error('❌ Error SQLite:', err.message);
    else console.log('💾 Base de datos OASIS PROSTORE lista en:', dbPath);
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
        CREATE TABLE IF NOT EXISTS owner_ids (
            telegram_id INTEGER PRIMARY KEY,
            ultimo_username TEXT,
            fecha_registro DATETIME DEFAULT (datetime('now', 'localtime'))
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS usuarios (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            telegram_id INTEGER,
            rol TEXT NOT NULL DEFAULT 'CLIENT',
            creado_por TEXT,
            activo INTEGER DEFAULT 1,
            fecha_creacion DATETIME DEFAULT (datetime('now', 'localtime'))
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS correos_asignados (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT NOT NULL,
            asignado_a TEXT NOT NULL,
            asignado_por TEXT NOT NULL,
            fecha_compra TEXT NOT NULL,
            fecha_vencimiento TEXT NOT NULL,
            estado TEXT DEFAULT 'ACTIVO',
            alerta_2dias_enviada INTEGER DEFAULT 0,
            alerta_vencido_enviada INTEGER DEFAULT 0,
            UNIQUE(email, asignado_a)
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS historial_consultas (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT,
            email_consultado TEXT,
            opcion TEXT,
            resultado TEXT,
            fecha DATETIME DEFAULT (datetime('now', 'localtime'))
        )
    `);

    for (const owner of ALL_OWNERS) {
        db.run(
            `INSERT INTO usuarios (username, rol, creado_por, activo)
             VALUES (?, 'OWNER', 'SYSTEM', 1)
             ON CONFLICT(username) DO UPDATE SET rol = 'OWNER', activo = 1`,
            [owner]
        );
    }

    for (const ownerId of OWNER_TELEGRAM_IDS_ENV) {
        db.run(
            `INSERT OR IGNORE INTO owner_ids (telegram_id, ultimo_username) VALUES (?, 'ENV_OWNER')`,
            [ownerId]
        );
    }
});

// =========================================================================
// 📅 UTILIDADES DE FECHAS (CICLO DE 30 DÍAS)
// =========================================================================
function obtenerFechaActualColombia() {
    return new Date(Date.now() - 5 * 60 * 60 * 1000);
}

function formatearFechaDMY(dateObj) {
    const d = String(dateObj.getUTCDate()).padStart(2, '0');
    const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
    const y = dateObj.getUTCFullYear();
    return `${d}/${m}/${y}`;
}

function formatearFechaISO(dateObj) {
    const d = String(dateObj.getUTCDate()).padStart(2, '0');
    const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
    const y = dateObj.getUTCFullYear();
    return `${y}-${m}-${d}`;
}

function calcularCiclo30Dias() {
    const inicio = obtenerFechaActualColombia();
    const fin = new Date(inicio.getTime() + 30 * 24 * 60 * 60 * 1000);
    return {
        compraISO: formatearFechaISO(inicio),
        vencimientoISO: formatearFechaISO(fin),
        compraDMY: formatearFechaDMY(inicio),
        vencimientoDMY: formatearFechaDMY(fin)
    };
}

function isoADMY(isoStr) {
    if (!isoStr || !isoStr.includes('-')) return isoStr;
    const [y, m, d] = isoStr.split('-');
    return `${d}/${m}/${y}`;
}

function calcularDiasRestantes(vencimientoISO) {
    const hoyStr = formatearFechaISO(obtenerFechaActualColombia());
    const hoyMs = Date.parse(`${hoyStr}T00:00:00Z`);
    const vencMs = Date.parse(`${vencimientoISO}T00:00:00Z`);
    return Math.round((vencMs - hoyMs) / (24 * 60 * 60 * 1000));
}

// =========================================================================
// 🔎 EXTRACTOR MASIVO DE CORREOS Y @USUARIO (SIN LÍMITE)
// =========================================================================
function extraerEmailsYUsuarioObjetivo(textoSinComando) {
    const emailsRaw = textoSinComando.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    const emailsUnicos = [...new Set(emailsRaw.map(e => e.trim().toLowerCase()))];

    let textoRestante = textoSinComando;
    for (const em of emailsRaw) {
        textoRestante = textoRestante.split(em).join(' ');
    }

    const matchUser = textoRestante.match(/@([a-zA-Z0-9_]{3,32})/);
    const usuarioObjetivo = matchUser
        ? matchUser[1].toLowerCase()
        : (textoRestante.trim().split(/\s+/).find(t => /^[a-zA-Z0-9_]{3,32}$/.test(t)) || '').toLowerCase();

    return { emails: emailsUnicos, usuarioObjetivo };
}

function construirBloqueCuentasAsignadas(emails) {
    return emails
        .map(em => `🎬 <b>CUENTA DE NETFLIX</b>\n📧 <code>${em}</code>\n🤖 Bot: <b>${BOT_USERNAME_DISPLAY}</b>`)
        .join('\n────────────────────\n');
}

// =========================================================================
// 🎯 OPCIONES RESUMIDAS CON EMOJIS Y PERMISOS POR ROL
// =========================================================================
const OPCIONES_CORREO = {
    temp_access: {
        boton: '⏳ Acceso temporal',
        label: 'Acceso temporal',
        soloAdmin: false
    },
    signin_code: {
        boton: '🔢 Código inicio sesión',
        label: 'Código inicio sesión',
        soloAdmin: false
    },
    new_login_request: {
        boton: '📲 Nueva solicitud sesión',
        label: 'Nueva solicitud sesión',
        soloAdmin: false
    },
    reset_password: {
        boton: '🔑 Restablecer contraseña',
        label: 'Restablecer contraseña',
        soloAdmin: true
    },
    verification_code: {
        boton: '✅ Código verificación',
        label: 'Código verificación',
        soloAdmin: true
    }
};

function usuarioPuedeUsarOpcion(rol, opcionKey) {
    const op = OPCIONES_CORREO[opcionKey];
    if (!op) return false;
    if (rol === 'OWNER' || rol === 'SUBADMIN') return true;
    return !op.soloAdmin;
}

// =========================================================================
// 🧠 CLASIFICACIÓN Y EXTRACCIÓN ESTRICTA POR TIPO DE CORREO (CUALQUIER IDIOMA)
// =========================================================================
function convertirDigitosOccidentales(str) {
    return String(str || '')
        .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 1632))
        .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 1776));
}

function unirDigitosEspaciados(str) {
    return convertirDigitosOccidentales(str).replace(
        /(?<!\d)(\d(?:[\s\u00A0\u200B-\u200F\u202A-\u202E]{1,4}\d){3,7})(?!\d)/g,
        m => m.replace(/\D/g, '')
    );
}

function limpiarPieDePaginaSRC(texto) {
    return String(texto || '')
        .replace(/\bSRC\s*:\s*[^\s]+/gi, ' ')
        .replace(/SRC\s*:\s*[\s\S]*$/i, ' ')
        .replace(/Netflix\s+Services\s+[A-Za-z0-9.\s]+$/i, ' ');
}

function enlaceNetflixSeguro(value) {
    try {
        const limpio = String(value || '').replace(/[\r\n]+/g, '').trim();
        const u = new URL(limpio);
        if (u.protocol !== 'https:' || u.username || u.password) return null;
        if (u.hostname !== 'netflix.com' && !u.hostname.endsWith('.netflix.com')) return null;
        if (/\/help(\/|$|\?)/i.test(u.pathname)) return null;
        return u.href;
    } catch (_) {
        return null;
    }
}

function extraerEnlacesDeBotones(html, textPlano = '') {
    const resultados = [];
    const fuente = `${html || ''}\n${textPlano || ''}`;

    const anchorRegex = /<a\b[^>]*href=["']([\s\S]*?)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = anchorRegex.exec(fuente)) !== null) {
        const hrefLimpio = enlaceNetflixSeguro(match[1].replace(/&amp;/g, '&'));
        if (!hrefLimpio) continue;
        const etiquetaTexto = unirDigitosEspaciados(match[2].replace(/<[^>]*>/g, ' '))
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        resultados.push({ url: hrefLimpio, label: etiquetaTexto });
    }

    const rawUrls = fuente.match(/https:\/\/(?:www\.)?netflix\.com\/[^\s"'<>]+/gi) || [];
    for (const u of rawUrls) {
        const hrefLimpio = enlaceNetflixSeguro(u.replace(/&amp;/g, '&').replace(/[)\],.;]+$/, ''));
        if (hrefLimpio && !resultados.some(r => r.url === hrefLimpio)) {
            resultados.push({ url: hrefLimpio, label: '' });
        }
    }
    return resultados;
}

function extraerCodigosNumericos(textoCuerpoPrincipal, longitudPreferida = null) {
    const limpio = limpiarPieDePaginaSRC(textoCuerpoPrincipal);
    const candidatos = limpio.match(/(?<![A-Za-z0-9_#-])\d{4,8}(?![A-Za-z0-9_#-])/g) || [];
    const filtrados = candidatos.filter(num => {
        if (num.length === 4) {
            const n = parseInt(num, 10);
            if (n >= 1990 && n <= 2035) return false;
        }
        return true;
    });
    const lista = filtrados.length ? filtrados : candidatos;
    if (longitudPreferida) {
        const exactos = lista.filter(c => c.length === longitudPreferida);
        if (exactos.length) return exactos;
    }
    return lista;
}

function detectarTipoCorreoNetflix(textoCombinado, enlaces = []) {
    const t = textoCombinado.toLowerCase();
    const tieneEnlaceReset = enlaces.some(e => /\/password(\?|$|\/)|nftoken=/i.test(e.url));

    if (
        tieneEnlaceReset ||
        /(reset\s*(your\s*)?password|restablec[eé](\s*tu)?\s*contrase[ñn]a|redefinir\s*(a\s*)?senha|r[eé]initialiser\s*(le\s*|votre\s*)?mot\s*de\s*passe|إعادة\s*تعيين\s*كلمة\s*المرور|password\s*reset)/i.test(t)
    ) {
        return 'reset_password';
    }

    if (
        /(nueva\s*solicitud\s*de\s*inicio\s*de\s*sesi[oó]n|aprueba\s*la\s*nueva\s*solicitud|new\s*sign-?in\s*request|approve\s*sign-?in|nova\s*solicita[cç][aã]o\s*de\s*login|nouvelle\s*demande\s*de\s*connexion|طلب\s*تسجيل\s*دخول\s*جديد)/i.test(t)
    ) {
        return 'new_login_request';
    }

    if (
        /(c[oó]digo\s*de\s*acceso\s*temporal|acesso\s*tempor[aá]rio|temporary\s*access\s*code|acc[eè]s\s*temporaire|رمز\s*الوصول\s*المؤقت)/i.test(t)
    ) {
        return 'temp_access';
    }

    if (
        /(c[oó]digo\s*de\s*verifica[cç][aã]o|verification\s*code|code\s*de\s*v[eé]rification|رمز\s*التحقق|confirme\s*com\s*o\s*c[oó]digo|ingresa\s*este\s*c[oó]digo\s*de\s*verificaci[oó]n)/i.test(t)
    ) {
        return 'verification_code';
    }

    if (
        /(c[oó]digo\s*de\s*inicio\s*de\s*sesi[oó]n|sign-?in\s*code|c[oó]digo\s*de\s*acesso|code\s*de\s*connexion|رمز\s*تسجيل\s*الدخول)/i.test(t)
    ) {
        return 'signin_code';
    }

    return 'unknown';
}

function analizarCorreoEstricto(mail, opcionKey) {
    if (!mail) return { success: false };

    const sender = (mail.from && mail.from.value) || [];
    const esNetflix = sender.some(x => /@(?:[a-z0-9-]+\.)*netflix\.com$/i.test(x.address || ''));
    const subjectRaw = String(mail.subject || '');
    const htmlRaw = String(mail.html || '');
    const textRaw = String(mail.text || htmlRaw.replace(/<[^>]*>/g, ' '));

    if (!esNetflix && !/netflix/i.test(`${subjectRaw} ${textRaw}`)) {
        return { success: false };
    }

    const html = unirDigitosEspaciados(htmlRaw);
    const text = unirDigitosEspaciados(textRaw).replace(/\s+/g, ' ').trim();
    const subject = unirDigitosEspaciados(subjectRaw).replace(/\s+/g, ' ').trim();
    const cuerpoSinPie = limpiarPieDePaginaSRC(`${subject} ${text}`).trim();

    const enlaces = extraerEnlacesDeBotones(html, textRaw);
    const tipoCorreo = detectarTipoCorreoNetflix(cuerpoSinPie, enlaces);

    if (opcionKey === 'reset_password') {
        const botonReset =
            enlaces.find(e => /\/password(\?|$|\/)|nftoken=/i.test(e.url)) ||
            enlaces.find(e => /restablecer|reset|password|senha|mot de passe|إعادة تعيين/i.test(e.label)) ||
            enlaces.find(e => /password|reset|loginhelp/i.test(e.url));

        if (botonReset) {
            return { success: true, code: null, link: botonReset.url };
        }
        return { success: false };
    }

    if (opcionKey === 'new_login_request') {
        if (tipoCorreo !== 'new_login_request') return { success: false };
        const botonAprobar = enlaces.find(e =>
            /aprobar|approve|aprovar|approuver|موافقة/i.test(e.label)
        ) || enlaces.find(e => /approve|login|verify|travel|household/i.test(e.url)) || enlaces[0];

        if (botonAprobar) {
            return { success: true, code: null, link: botonAprobar.url };
        }
        return { success: false };
    }

    if (opcionKey === 'temp_access') {
        if (tipoCorreo !== 'temp_access') return { success: false };
        const codigos = extraerCodigosNumericos(cuerpoSinPie, 4);
        if (codigos.length > 0) {
            return { success: true, code: codigos[0], link: null };
        }
        const enlaceTemp = enlaces.find(e =>
            /travel|household|update-primary-location|temporary/i.test(e.url + ' ' + e.label)
        ) || enlaces[0];
        if (enlaceTemp) {
            return { success: true, code: null, link: enlaceTemp.url };
        }
        return { success: false };
    }

    if (opcionKey === 'signin_code') {
        if (tipoCorreo !== 'signin_code') return { success: false };
        const codigos = extraerCodigosNumericos(cuerpoSinPie, 4);
        if (codigos.length > 0) {
            return { success: true, code: codigos[0], link: null };
        }
        return { success: false };
    }

    if (opcionKey === 'verification_code') {
        if (tipoCorreo !== 'verification_code') return { success: false };
        const codigos = extraerCodigosNumericos(cuerpoSinPie, 6);
        if (codigos.length > 0) {
            return { success: true, code: codigos[0], link: null };
        }
        return { success: false };
    }

    return { success: false };
}

async function revisarGmailUnaVez(correoCuenta, opcionKey) {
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

        for (const candidate of results.slice(0, 15)) {
            const fetched = await connection.search([['UID', candidate.attributes.uid]], {
                bodies: [''],
                struct: true
            });
            if (!fetched.length) continue;

            const part = fetched[0].parts.find(p => p.which === '');
            if (!part) continue;

            const parsed = await simpleParser(part.body);
            const extraido = analizarCorreoEstricto(parsed, opcionKey);
            if (extraido.success) return extraido;
        }

        return { success: false };
    } finally {
        if (connection) {
            try { connection.end(); } catch (_) {}
        }
    }
}

async function buscarEnGmailConEspera(correoCuenta, opcionKey, maxSegundos = 16) {
    const fin = Date.now() + maxSegundos * 1000;
    while (Date.now() < fin) {
        try {
            const res = await revisarGmailUnaVez(correoCuenta, opcionKey);
            if (res.success) return res;
        } catch (err) {
            console.error('⚠️ Error IMAP:', err.message);
        }
        if (Date.now() + 3000 >= fin) break;
        await new Promise(r => setTimeout(r, 3000));
    }
    return { success: false, error: 'No se encontró un mensaje coincidente para esa opción en Gmail.' };
}

// =========================================================================
// 🔐 CONTROL DE USUARIOS, PERMISOS Y CORREOS AUTORIZADOS (BACKEND)
// =========================================================================
function normalizarUsername(username) {
    return (username || '').toString().replace(/^@/, '').trim().toLowerCase();
}

function esDuenoPorNombre(username) {
    return ALL_OWNERS.includes(normalizarUsername(username));
}

async function esDuenoPermanente(username, telegramId = null) {
    const limpio = normalizarUsername(username);
    if (limpio && esDuenoPorNombre(limpio)) {
        if (telegramId) {
            await dbRun(
                `INSERT INTO owner_ids (telegram_id, ultimo_username)
                 VALUES (?, ?)
                 ON CONFLICT(telegram_id) DO UPDATE SET ultimo_username = excluded.ultimo_username`,
                [telegramId, limpio]
            );
        }
        return true;
    }

    if (telegramId) {
        const regId = await dbGet(`SELECT telegram_id FROM owner_ids WHERE telegram_id = ?`, [telegramId]);
        if (regId) {
            if (limpio) {
                await dbRun(`UPDATE owner_ids SET ultimo_username = ? WHERE telegram_id = ?`, [limpio, telegramId]);
            }
            return true;
        }
    }

    if (limpio) {
        const regDb = await dbGet(
            `SELECT id, telegram_id FROM usuarios WHERE LOWER(username) = ? AND rol = 'OWNER' AND activo = 1`,
            [limpio]
        );
        if (regDb) {
            const idFinal = telegramId || regDb.telegram_id;
            if (idFinal) {
                await dbRun(
                    `INSERT INTO owner_ids (telegram_id, ultimo_username)
                     VALUES (?, ?)
                     ON CONFLICT(telegram_id) DO UPDATE SET ultimo_username = excluded.ultimo_username`,
                    [idFinal, limpio]
                );
            }
            return true;
        }
    }

    return false;
}

async function obtenerUsuarioDB(username, telegramId = null) {
    const limpio = normalizarUsername(username);
    const esOwner = await esDuenoPermanente(limpio, telegramId);

    if (esOwner) {
        const userFinal = limpio || `owner_${telegramId}`;
        if (telegramId) {
            const previo = await dbGet(
                `SELECT username FROM usuarios WHERE telegram_id = ? AND rol = 'OWNER'`,
                [telegramId]
            );
            if (previo && previo.username !== userFinal) {
                await dbRun(
                    `UPDATE usuarios SET username = ?, activo = 1 WHERE telegram_id = ? AND rol = 'OWNER'`,
                    [userFinal, telegramId]
                ).catch(() => {});
            }
        }

        await dbRun(
            `INSERT INTO usuarios (username, telegram_id, rol, creado_por, activo)
             VALUES (?, ?, 'OWNER', 'SYSTEM', 1)
             ON CONFLICT(username) DO UPDATE SET
                rol = 'OWNER',
                activo = 1,
                telegram_id = COALESCE(excluded.telegram_id, usuarios.telegram_id)`,
            [userFinal, telegramId]
        );

        return dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ? AND activo = 1`, [userFinal]);
    }

    if (!limpio) return null;

    if (telegramId) {
        await dbRun(
            `UPDATE usuarios SET telegram_id = ? WHERE LOWER(username) = ?`,
            [telegramId, limpio]
        );
    }

    return dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ? AND activo = 1`, [limpio]);
}

async function validarAccesoACorreo(usuario, email) {
    const emailLimpio = email.trim().toLowerCase();

    if (usuario.rol === 'OWNER') {
        return { permitido: true };
    }

    const directo = await dbGet(
        `SELECT * FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ?`,
        [emailLimpio, usuario.username.toLowerCase()]
    );

    if (!directo) {
        return {
            permitido: false,
            motivo: '⛔ <b>Acceso denegado:</b> Este correo no está asignado ni autorizado para tu usuario.'
        };
    }

    const diasRestantes = calcularDiasRestantes(directo.fecha_vencimiento);
    if (diasRestantes < 0 || directo.estado === 'VENCIDO') {
        return {
            permitido: false,
            motivo: `⚠️ <b>Cuenta vencida:</b> El período de 30 días de <code>${emailLimpio}</code> venció el <b>${isoADMY(directo.fecha_vencimiento)}</b>. Solicita renovación al dueño.`
        };
    }

    return { permitido: true, registro: directo, diasRestantes };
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

async function enviarMensajeLargo(chatId, encabezado, lineas, pie = '') {
    const MAX_LEN = 3600;
    let bloque = encabezado ? `${encabezado}\n\n` : '';

    for (const linea of lineas) {
        if ((bloque + linea + '\n').length > MAX_LEN) {
            await enviarMensaje(chatId, bloque.trim());
            bloque = '';
        }
        bloque += `${linea}\n`;
    }

    if (pie) {
        if ((bloque + '\n' + pie).length > MAX_LEN) {
            if (bloque.trim()) await enviarMensaje(chatId, bloque.trim());
            await enviarMensaje(chatId, pie.trim());
            return;
        }
        bloque += `\n${pie}`;
    }

    if (bloque.trim()) {
        await enviarMensaje(chatId, bloque.trim());
    }
}

function editarMensaje(chatId, messageId, text, replyMarkup = null) {
    const payload = { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', disable_web_page_preview: true };
    if (replyMarkup) payload.reply_markup = replyMarkup;
    return tgApi('editMessageText', payload);
}

function responderCallback(callbackQueryId, text = '', showAlert = false) {
    return tgApi('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        text,
        show_alert: showAlert
    });
}

// =========================================================================
// 🎛️ BOTONES RESUMIDOS CON EMOJIS SEGÚN ROL
// =========================================================================
function construirTecladoOpciones(rol, email) {
    if (rol === 'OWNER' || rol === 'SUBADMIN') {
        return {
            inline_keyboard: [
                [
                    { text: OPCIONES_CORREO.temp_access.boton, callback_data: `op|temp_access|${email}` },
                    { text: OPCIONES_CORREO.signin_code.boton, callback_data: `op|signin_code|${email}` }
                ],
                [
                    { text: OPCIONES_CORREO.new_login_request.boton, callback_data: `op|new_login_request|${email}` },
                    { text: OPCIONES_CORREO.reset_password.boton, callback_data: `op|reset_password|${email}` }
                ],
                [
                    { text: OPCIONES_CORREO.verification_code.boton, callback_data: `op|verification_code|${email}` }
                ]
            ]
        };
    }

    return {
        inline_keyboard: [
            [
                { text: OPCIONES_CORREO.temp_access.boton, callback_data: `op|temp_access|${email}` },
                { text: OPCIONES_CORREO.signin_code.boton, callback_data: `op|signin_code|${email}` }
            ],
            [
                { text: OPCIONES_CORREO.new_login_request.boton, callback_data: `op|new_login_request|${email}` }
            ]
        ]
    };
}

function botonReintentar(opcionKey, email) {
    return {
        inline_keyboard: [
            [{ text: '🔄 Consultar de nuevo', callback_data: `op|${opcionKey}|${email}` }]
        ]
    };
}

// =========================================================================
// 🔔 SISTEMA AUTOMÁTICO DE ALERTAS DE RENOVACIÓN
// =========================================================================
async function notificarATodosLosDuenos(mensaje) {
    const duenos = await dbAll(`
        SELECT DISTINCT telegram_id FROM (
            SELECT telegram_id FROM usuarios WHERE rol = 'OWNER' AND telegram_id IS NOT NULL
            UNION
            SELECT telegram_id FROM owner_ids WHERE telegram_id IS NOT NULL
        )
    `);
    for (const d of duenos) {
        await enviarMensaje(d.telegram_id, mensaje).catch(() => {});
    }
}

async function verificarVencimientosYAlertas() {
    try {
        const registros = await dbAll(`SELECT * FROM correos_asignados WHERE estado != 'REVOCADO'`);

        for (const reg of registros) {
            const dias = calcularDiasRestantes(reg.fecha_vencimiento);

            if (dias === 2 && reg.alerta_2dias_enviada === 0) {
                const msgAlerta =
                    `⚠️ <b>CUENTA PRÓXIMA A VENCER</b>\n` +
                    `- Administrador / Usuario: <b>@${reg.asignado_a}</b>\n` +
                    `- Correo: <code>${reg.email}</code>\n` +
                    `- Faltan: <b>2 días</b> (Vence: ${isoADMY(reg.fecha_vencimiento)})\n` +
                    `- Estado: <b>Pendiente de renovación.</b>\n\n` +
                    `Para renovar por 30 días más usa:\n<code>/renovar @${reg.asignado_a} ${reg.email}</code>`;

                await notificarATodosLosDuenos(msgAlerta);
                await dbRun(`UPDATE correos_asignados SET alerta_2dias_enviada = 1 WHERE id = ?`, [reg.id]);
            }

            if (dias < 0 && reg.alerta_vencido_enviada === 0) {
                const msgVencido =
                    `🚨 <b>CUENTA VENCIDA SIN RENOVAR</b>\n` +
                    `- Administrador / Usuario: <b>@${reg.asignado_a}</b>\n` +
                    `- Correo: <code>${reg.email}</code>\n` +
                    `- Venció el: <b>${isoADMY(reg.fecha_vencimiento)}</b>\n` +
                    `- Estado: <b>Bloqueada automáticamente hasta renovación.</b>`;

                await notificarATodosLosDuenos(msgVencido);
                await dbRun(
                    `UPDATE correos_asignados SET estado = 'VENCIDO', alerta_vencido_enviada = 1 WHERE id = ?`,
                    [reg.id]
                );
            }
        }
    } catch (err) {
        console.error('⚠️ Error revisando vencimientos:', err.message);
    }
}

setTimeout(verificarVencimientosYAlertas, 5000);
setInterval(verificarVencimientosYAlertas, 30 * 60 * 1000);

// =========================================================================
// ⚙️ EJECUCIÓN DE CONSULTA DE CÓDIGO (VALIDANDO PERMISOS EN BACKEND)
// =========================================================================
async function ejecutarConsultaBackend(chatId, messageId, fromUser, email, opcionKey) {
    const username = normalizarUsername(fromUser.username);
    const usuario = await obtenerUsuarioDB(username, fromUser.id);

    if (!usuario) {
        return editarMensaje(chatId, messageId, '⛔ No tienes acceso autorizado en OASIS PROSTORE.');
    }

    if (!usuarioPuedeUsarOpcion(usuario.rol, opcionKey)) {
        return editarMensaje(
            chatId,
            messageId,
            '⛔ <b>Permiso denegado:</b> No tienes autorización para usar esta opción.'
        );
    }

    const accesoCorreo = await validarAccesoACorreo(usuario, email);
    if (!accesoCorreo.permitido) {
        return editarMensaje(chatId, messageId, accesoCorreo.motivo);
    }

    const etiqueta = OPCIONES_CORREO[opcionKey].label;
    await editarMensaje(
        chatId,
        messageId,
        `⏳ <b>Buscando en Gmail...</b>\n📧 Correo: <code>${email}</code>\n📌 Opción: <b>${etiqueta}</b>`
    );

    const res = await buscarEnGmailConEspera(email, opcionKey, 16);
    const resultadoLog = res.success ? (res.code || res.link || 'DETECTADO') : 'SIN_RESULTADO';

    await dbRun(
        `INSERT INTO historial_consultas (username, email_consultado, opcion, resultado) VALUES (?, ?, ?, ?)`,
        [usuario.username, email, opcionKey, resultadoLog]
    ).catch(() => {});

    if (res.success) {
        let salida = `✅ <b>Resultado encontrado</b>\n📧 Correo: <code>${email}</code>\n📌 Opción: <b>${etiqueta}</b>\n\n`;
        if (res.code) salida += `🔑 Código: <code>${res.code}</code>\n`;
        if (res.link) salida += `🔗 Enlace: ${res.link}\n`;
        if (res.details) salida += `ℹ️ Detalle: <i>${res.details}</i>\n`;
        await editarMensaje(chatId, messageId, salida, botonReintentar(opcionKey, email));
    } else {
        await editarMensaje(
            chatId,
            messageId,
            `⚠️ <b>Sin resultado</b>\n📧 Correo: <code>${email}</code>\n📌 Opción: <b>${etiqueta}</b>\n\n${res.error}`,
            botonReintentar(opcionKey, email)
        );
    }
}

// =========================================================================
// 📩 MANEJO DE COMANDOS Y MENSAJES DE TELEGRAM
// =========================================================================
async function manejarMensaje(msg) {
    if (!msg || !msg.text) return;

    const chatId = msg.chat.id;
    const fromUser = msg.from || {};
    const username = normalizarUsername(fromUser.username);
    const texto = msg.text.trim();
    const primerEspacio = texto.indexOf(' ');
    const cmd = (primerEspacio === -1 ? texto : texto.slice(0, primerEspacio)).toLowerCase();
    const restoTexto = primerEspacio === -1 ? '' : texto.slice(primerEspacio + 1).trim();
    const partes = texto.split(/\s+/);

    const usuario = await obtenerUsuarioDB(username, fromUser.id);
    if (!usuario) {
        if (!username) {
            return enviarMensaje(chatId, '⚠️ Debes tener un <b>@usuario</b> configurado en Telegram para acceder.');
        }
        return enviarMensaje(chatId, `⛔ Acceso denegado para <b>@${username}</b>. Solicita alta al administrador.`);
    }

    if (cmd === '/start' || cmd === '/ayuda' || cmd === '/panel') {
        if (usuario.rol === 'OWNER') {
            return enviarMensaje(
                chatId,
                `👑 <b>PANEL DE DUEÑO – OASIS PROSTORE</b>\n` +
                `Bienvenido, <b>@${usuario.username}</b> (ID permanente protegido)\n\n` +
                `<b>1. Gestión de Administradores y Usuarios:</b>\n` +
                `• <code>/crear_subadmin @usuario</code> — Crea segundo administrador\n` +
                `• <code>/crear_cliente @usuario</code> — Crea cliente directo\n` +
                `• <code>/eliminar_usuario @usuario</code> — Desactiva usuario\n` +
                `• <code>/usuarios</code> — Lista todos los usuarios y roles\n\n` +
                `<b>2. Control Masivo de Correos Netflix (Sin límite, 30 días):</b>\n` +
                `• <code>/asignar @usuario correo1@gmail.com correo2@gmail.com ...</code>\n` +
                `• <code>/renovar @usuario correo1@gmail.com correo2@gmail.com ...</code>\n` +
                `• <code>/quitar @usuario correo1@gmail.com correo2@gmail.com ...</code>\n` +
                `• <code>/cuentas</code> o <code>/cuentas @usuario</code> — Ver todas las cuentas`
            );
        }

        if (usuario.rol === 'SUBADMIN') {
            return enviarMensaje(
                chatId,
                `🛡️ <b>PANEL SEGUNDO ADMINISTRADOR – OASIS PROSTORE</b>\n` +
                `Usuario: <b>@${usuario.username}</b>\n\n` +
                `<b>Tus funciones permitidas:</b>\n` +
                `• <code>/crear_cliente @usuario</code> — Crear tu propio cliente\n` +
                `• <code>/mis_clientes</code> — Ver tus clientes creados\n` +
                `• <code>/eliminar_cliente @usuario</code> — Desactivar uno de tus clientes\n` +
                `• <code>/asignar @tu_cliente correo1@gmail.com correo2@gmail.com ...</code>\n` +
                `• <code>/quitar @tu_cliente correo1@gmail.com correo2@gmail.com ...</code>\n` +
                `• <code>/mis_correos</code> — Ver todos tus correos activos y vencimientos`
            );
        }

        return enviarMensaje(
            chatId,
            `👤 <b>OASIS PROSTORE – CLIENTE</b>\n` +
            `Usuario: <b>@${usuario.username}</b>\n\n` +
            `• Envía el <b>correo de Netflix</b> autorizado para obtener tu código.\n` +
            `• Usa <code>/mis_correos</code> para ver tus correos activos y vencimientos.`
        );
    }

    if (cmd === '/crear_subadmin') {
        if (usuario.rol !== 'OWNER') {
            return enviarMensaje(chatId, '⛔ Solo el Dueño puede crear segundos administradores.');
        }
        const objetivo = normalizarUsername(partes[1]);
        if (!objetivo) return enviarMensaje(chatId, 'Uso: <code>/crear_subadmin @usuario</code>');
        if (esDuenoPorNombre(objetivo)) return enviarMensaje(chatId, '⚠️ Ese usuario ya es Dueño.');

        await dbRun(
            `INSERT INTO usuarios (username, rol, creado_por, activo)
             VALUES (?, 'SUBADMIN', ?, 1)
             ON CONFLICT(username) DO UPDATE SET rol = 'SUBADMIN', creado_por = ?, activo = 1`,
            [objetivo, usuario.username, usuario.username]
        );
        return enviarMensaje(chatId, `✅ Segundo administrador <b>@${objetivo}</b> creado correctamente.`);
    }

    if (cmd === '/eliminar_usuario') {
        if (usuario.rol !== 'OWNER') {
            return enviarMensaje(chatId, '⛔ Solo el Dueño puede eliminar usuarios generales.');
        }
        const objetivo = normalizarUsername(partes[1]);
        if (!objetivo || esDuenoPorNombre(objetivo)) {
            return enviarMensaje(chatId, '⚠️ No puedes eliminar a un Dueño.');
        }
        await dbRun(`UPDATE usuarios SET activo = 0 WHERE LOWER(username) = ?`, [objetivo]);
        return enviarMensaje(chatId, `🚫 Usuario <b>@${objetivo}</b> desactivado.`);
    }

    if (cmd === '/usuarios') {
        if (usuario.rol !== 'OWNER') {
            return enviarMensaje(chatId, '⛔ Solo el Dueño puede ver todos los usuarios.');
        }
        const rows = await dbAll(`SELECT username, rol, creado_por, activo FROM usuarios ORDER BY id ASC`);
        const lineas = rows.map(r =>
            `• <b>@${r.username}</b> | Rol: <code>${r.rol}</code> | Creado por: @${r.creado_por || 'SYSTEM'} | ${r.activo ? '✅' : '🚫'}`
        );
        return enviarMensajeLargo(chatId, `👥 <b>Usuarios del sistema (${rows.length}):</b>`, lineas);
    }

    if (cmd === '/renovar') {
        if (usuario.rol !== 'OWNER') {
            return enviarMensaje(chatId, '⛔ Solo el Dueño puede renovar cuentas de 30 días.');
        }
        const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(restoTexto);
        if (!emails.length || !usuarioObjetivo) {
            return enviarMensaje(chatId, 'Uso: <code>/renovar @usuario correo1@gmail.com correo2@gmail.com ...</code>');
        }

        const ciclo = calcularCiclo30Dias();
        let renovados = 0;
        let noEncontrados = 0;

        for (const email of emails) {
            const resUpd = await dbRun(
                `UPDATE correos_asignados
                 SET fecha_compra = ?, fecha_vencimiento = ?, estado = 'ACTIVO', alerta_2dias_enviada = 0, alerta_vencido_enviada = 0
                 WHERE LOWER(email) = ? AND LOWER(asignado_a) = ?`,
                [ciclo.compraISO, ciclo.vencimientoISO, email, usuarioObjetivo]
            );
            if (resUpd.changes > 0) renovados++;
            else noEncontrados++;
        }

        return enviarMensaje(
            chatId,
            `🔄 <b>RENOVACIÓN MASIVA COMPLETADA (30 DÍAS)</b>\n` +
            `- Administrador / Usuario: <b>@${usuarioObjetivo}</b>\n` +
            `- Correos renovados: <b>${renovados}</b>\n` +
            `- No encontrados en ese usuario: <b>${noEncontrados}</b>\n` +
            `- Nueva fecha de compra: <b>${ciclo.compraDMY}</b>\n` +
            `- Duración: <b>30 días</b>\n` +
            `- Fecha de vencimiento: <b>${ciclo.vencimientoDMY}</b>\n\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            construirBloqueCuentasAsignadas(emails)
        );
    }

    if (cmd === '/quitar') {
        if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') {
            return enviarMensaje(chatId, '⛔ No tienes permiso para quitar correos.');
        }

        const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(restoTexto);
        if (!emails.length || !usuarioObjetivo) {
            return enviarMensaje(chatId, 'Uso: <code>/quitar @usuario correo1@gmail.com correo2@gmail.com ...</code>');
        }

        if (usuario.rol === 'SUBADMIN') {
            const cliente = await dbGet(
                `SELECT id FROM usuarios WHERE LOWER(username) = ? AND rol = 'CLIENT' AND LOWER(creado_por) = ?`,
                [usuarioObjetivo, usuario.username]
            );
            if (!cliente) {
                return enviarMensaje(chatId, '⛔ Solo puedes quitar correos a los clientes creados por ti.');
            }
        }

        let eliminados = 0;
        let noTenidos = 0;

        for (const email of emails) {
            const delRes = await dbRun(
                `DELETE FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ?`,
                [email, usuarioObjetivo]
            );
            if (delRes.changes > 0) eliminados++;
            else noTenidos++;
        }

        return enviarMensaje(
            chatId,
            `🗑️ <b>CORREOS RETIRADOS SIN LÍMITE</b>\n` +
            `- Administrador / Usuario: <b>@${usuarioObjetivo}</b>\n` +
            `- Total procesados: <b>${emails.length}</b>\n` +
            `- Eliminados correctamente: <b>${eliminados}</b>\n` +
            `- No estaban asignados: <b>${noTenidos}</b>`
        );
    }

    if (cmd === '/cuentas') {
        if (usuario.rol !== 'OWNER') {
            return enviarMensaje(chatId, '⛔ Solo el Dueño puede ver todas las cuentas asignadas.');
        }

        const filtroUser = normalizarUsername(partes[1]);
        const rows = filtroUser
            ? await dbAll(`SELECT * FROM correos_asignados WHERE LOWER(asignado_a) = ? ORDER BY fecha_vencimiento ASC`, [filtroUser])
            : await dbAll(`SELECT * FROM correos_asignados ORDER BY fecha_vencimiento ASC`);

        if (!rows.length) {
            return enviarMensaje(chatId, filtroUser ? `📭 @${filtroUser} no tiene correos asignados.` : '📭 No hay correos asignados aún.');
        }

        const lineas = rows.map(r => {
            const dias = calcularDiasRestantes(r.fecha_vencimiento);
            const estadoTxt = dias < 0 ? '🔴 VENCIDA' : dias <= 2 ? `⚠️ Vence en ${dias}d` : `🟢 ${dias}d`;
            return `• <code>${r.email}</code> → <b>@${r.asignado_a}</b> | ${isoADMY(r.fecha_compra)} → <b>${isoADMY(r.fecha_vencimiento)}</b> (${estadoTxt})`;
        });

        const titulo = filtroUser
            ? `📋 <b>CUENTAS DE @${filtroUser} (${rows.length}):</b>`
            : `📋 <b>TODAS LAS CUENTAS ASIGNADAS (${rows.length}):</b>`;

        return enviarMensajeLargo(chatId, titulo, lineas);
    }

    if (cmd === '/crear_cliente') {
        if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') {
            return enviarMensaje(chatId, '⛔ No tienes permiso para crear clientes.');
        }
        const objetivo = normalizarUsername(partes[1]);
        if (!objetivo) return enviarMensaje(chatId, 'Uso: <code>/crear_cliente @usuario</code>');
        if (esDuenoPorNombre(objetivo)) return enviarMensaje(chatId, '⚠️ No puedes modificar un usuario Dueño.');

        const existente = await dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ?`, [objetivo]);
        if (existente && existente.rol === 'SUBADMIN') {
            return enviarMensaje(chatId, '⚠️ Ese usuario ya es Segundo Administrador.');
        }
        if (existente && usuario.rol === 'SUBADMIN' && existente.creado_por !== usuario.username && existente.activo === 1) {
            return enviarMensaje(chatId, '⛔ Ese cliente pertenece a otro administrador.');
        }

        await dbRun(
            `INSERT INTO usuarios (username, rol, creado_por, activo)
             VALUES (?, 'CLIENT', ?, 1)
             ON CONFLICT(username) DO UPDATE SET rol = 'CLIENT', creado_por = ?, activo = 1`,
            [objetivo, usuario.username, usuario.username]
        );
        return enviarMensaje(chatId, `✅ Cliente <b>@${objetivo}</b> creado bajo tu administración.`);
    }

    if (cmd === '/mis_clientes') {
        if (usuario.rol !== 'SUBADMIN' && usuario.rol !== 'OWNER') {
            return enviarMensaje(chatId, '⛔ No tienes permiso para esta consulta.');
        }
        const rows = await dbAll(
            `SELECT username, activo FROM usuarios WHERE LOWER(creado_por) = ? AND rol = 'CLIENT'`,
            [usuario.username]
        );
        if (!rows.length) return enviarMensaje(chatId, '📭 Aún no has creado clientes.');
        const lineas = rows.map(r => `• <b>@${r.username}</b> (${r.activo ? 'Activo' : 'Inactivo'})`);
        return enviarMensajeLargo(chatId, `👥 <b>Tus clientes creados (${rows.length}):</b>`, lineas);
    }

    if (cmd === '/eliminar_cliente') {
        if (usuario.rol !== 'SUBADMIN' && usuario.rol !== 'OWNER') {
            return enviarMensaje(chatId, '⛔ No tienes permiso.');
        }
        const objetivo = normalizarUsername(partes[1]);
        if (!objetivo) return enviarMensaje(chatId, 'Uso: <code>/eliminar_cliente @usuario</code>');

        const cliente = await dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ? AND rol = 'CLIENT'`, [objetivo]);
        if (!cliente) return enviarMensaje(chatId, '⚠️ Cliente no encontrado.');
        if (usuario.rol === 'SUBADMIN' && cliente.creado_por !== usuario.username) {
            return enviarMensaje(chatId, '⛔ Solo puedes eliminar los clientes que tú mismo creaste.');
        }

        await dbRun(`UPDATE usuarios SET activo = 0 WHERE id = ?`, [cliente.id]);
        return enviarMensaje(chatId, `🚫 Cliente <b>@${objetivo}</b> desactivado.`);
    }

    if (cmd === '/asignar') {
        if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') {
            return enviarMensaje(chatId, '⛔ No tienes permiso para asignar correos.');
        }

        const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(restoTexto);
        if (!emails.length || !usuarioObjetivo) {
            return enviarMensaje(chatId, 'Uso: <code>/asignar @usuario correo1@gmail.com correo2@gmail.com ...</code>');
        }

        const userDestino = await dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ? AND activo = 1`, [usuarioObjetivo]);
        if (!userDestino) {
            return enviarMensaje(chatId, `⚠️ El usuario <b>@${usuarioObjetivo}</b> no existe o está inactivo. Créalo primero.`);
        }

        if (usuario.rol === 'SUBADMIN') {
            if (userDestino.rol !== 'CLIENT' || userDestino.creado_por !== usuario.username) {
                return enviarMensaje(chatId, '⛔ Solo puedes asignar correos a los clientes creados por ti.');
            }

            const asignadosLista = [];
            let bloqueados = 0;

            for (const email of emails) {
                const accesoPropio = await validarAccesoACorreo(usuario, email);
                if (!accesoPropio.permitido) {
                    bloqueados++;
                    continue;
                }

                await dbRun(
                    `INSERT INTO correos_asignados (email, asignado_a, asignado_por, fecha_compra, fecha_vencimiento, estado)
                     VALUES (?, ?, ?, ?, ?, 'ACTIVO')
                     ON CONFLICT(email, asignado_a) DO UPDATE SET
                        fecha_compra = excluded.fecha_compra,
                        fecha_vencimiento = excluded.fecha_vencimiento,
                        estado = 'ACTIVO'`,
                    [email, usuarioObjetivo, usuario.username, accesoPropio.registro.fecha_compra, accesoPropio.registro.fecha_vencimiento]
                );
                asignadosLista.push(email);
            }

            const bloqueCuentas = asignadosLista.length
                ? `\n\n━━━━━━━━━━━━━━━━━━━━\n${construirBloqueCuentasAsignadas(asignadosLista)}`
                : '';

            return enviarMensaje(
                chatId,
                `✅ <b>CORREOS ASIGNADOS SIN LÍMITE (30 DÍAS)</b>\n` +
                `- Administrador / Usuario: <b>@${usuarioObjetivo}</b>\n` +
                `- Cantidad asignada: <b>${asignadosLista.length} correo(s)</b>\n` +
                `- Fecha de compra: <b>${isoADMY(userDestino.fecha_compra || calcularCiclo30Dias().compraISO)}</b>\n` +
                `- Duración: <b>30 días</b>\n` +
                `- Fecha de vencimiento: <b>${isoADMY(userDestino.fecha_vencimiento || calcularCiclo30Dias().vencimientoISO)}</b>\n` +
                `- Bloqueados (no autorizados por el dueño): <b>${bloqueados}</b>` +
                bloqueCuentas
            );
        }

        const ciclo = calcularCiclo30Dias();
        for (const email of emails) {
            await dbRun(
                `INSERT INTO correos_asignados (email, asignado_a, asignado_por, fecha_compra, fecha_vencimiento, estado, alerta_2dias_enviada, alerta_vencido_enviada)
                 VALUES (?, ?, ?, ?, ?, 'ACTIVO', 0, 0)
                 ON CONFLICT(email, asignado_a) DO UPDATE SET
                    asignado_por = excluded.asignado_por,
                    fecha_compra = excluded.fecha_compra,
                    fecha_vencimiento = excluded.fecha_vencimiento,
                    estado = 'ACTIVO',
                    alerta_2dias_enviada = 0,
                    alerta_vencido_enviada = 0`,
                [email, usuarioObjetivo, usuario.username, ciclo.compraISO, ciclo.vencimientoISO]
            );
        }

        return enviarMensaje(
            chatId,
            `✅ <b>CORREOS ASIGNADOS SIN LÍMITE (30 DÍAS)</b>\n` +
            `- Administrador / Usuario: <b>@${usuarioObjetivo}</b>\n` +
            `- Cantidad asignada: <b>${emails.length} correo(s)</b>\n` +
            `- Fecha de compra: <b>${ciclo.compraDMY}</b>\n` +
            `- Duración: <b>30 días</b>\n` +
            `- Fecha de vencimiento: <b>${ciclo.vencimientoDMY}</b>\n\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            construirBloqueCuentasAsignadas(emails)
        );
    }

    if (cmd === '/mis_correos') {
        const rows = await dbAll(
            `SELECT * FROM correos_asignados WHERE LOWER(asignado_a) = ? ORDER BY fecha_vencimiento ASC`,
            [usuario.username]
        );
        if (!rows.length) {
            return enviarMensaje(chatId, '📭 No tienes correos asignados actualmente.');
        }
        const lineas = rows.map(r => {
            const dias = calcularDiasRestantes(r.fecha_vencimiento);
            const estado = dias < 0 ? '🔴 Vencido' : `🟢 ${dias} días restantes`;
            return `• <code>${r.email}</code> | Vence: <b>${isoADMY(r.fecha_vencimiento)}</b> (${estado})`;
        });

        return enviarMensajeLargo(chatId, `📧 <b>Tus correos autorizados (${rows.length}):</b>`, lineas);
    }

    const matchEmail = texto.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (matchEmail) {
        const email = matchEmail[0].toLowerCase();

        const acceso = await validarAccesoACorreo(usuario, email);
        if (!acceso.permitido) {
            return enviarMensaje(chatId, acceso.motivo);
        }

        let infoVigencia = '';
        if (acceso.registro) {
            infoVigencia = `\n📅 Vence: <b>${isoADMY(acceso.registro.fecha_vencimiento)}</b> (${acceso.diasRestantes} días restantes)`;
        }

        return enviarMensaje(
            chatId,
            `📧 Correo autorizado: <code>${email}</code>${infoVigencia}\n\nSelecciona la opción que deseas consultar:`,
            construirTecladoOpciones(usuario.rol, email)
        );
    }

    return enviarMensaje(
        chatId,
        '✉️ Envía el <b>correo de Netflix</b> autorizado para consultar su código, o usa <code>/panel</code> para ver tus comandos.'
    );
}

// =========================================================================
// 🔘 MANEJO DE BOTONES INLINE (CALLBACKS)
// =========================================================================
async function manejarCallback(cb) {
    if (!cb || !cb.data || !cb.message) return;

    const chatId = cb.message.chat.id;
    const messageId = cb.message.message_id;
    const fromUser = cb.from || {};
    const username = normalizarUsername(fromUser.username);

    const usuario = await obtenerUsuarioDB(username, fromUser.id);
    if (!usuario) {
        return responderCallback(cb.id, 'Acceso no autorizado.', true);
    }

    const [accion, opcionKey, email] = cb.data.split('|');
    if (accion === 'op' && OPCIONES_CORREO[opcionKey] && email) {
        if (!usuarioPuedeUsarOpcion(usuario.rol, opcionKey)) {
            return responderCallback(cb.id, '⛔ Opción bloqueada para tu rol.', true);
        }

        const acceso = await validarAccesoACorreo(usuario, email);
        if (!acceso.permitido) {
            return responderCallback(cb.id, '⛔ Correo no autorizado o vencido.', true);
        }

        await responderCallback(cb.id, 'Buscando en Gmail...');
        await ejecutarConsultaBackend(chatId, messageId, fromUser, email, opcionKey);
    }
}

// =========================================================================
// 🔄 INICIO DEL BOT (LONG POLLING)
// =========================================================================
async function iniciarPolling() {
    let offset = 0;
    console.log(`🤖 OASIS PROSTORE Bot activo. Dueños: ${ALL_OWNERS.map(o => '@' + o).join(', ')}`);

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
