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

// 📣 Canales autorizados para lectura en tiempo real (IDs -100... o @username separados por coma)
const ALLOWED_CHANNELS = (process.env.CHANNEL_CODIGOS_IDS || process.env.CHANNEL_CODIGOS_ID || '')
    .split(',')
    .map(c => c.replace(/^@/, '').trim().toLowerCase())
    .filter(Boolean);

// 🤖 IA opcional para refinamiento de extracción en mensajes del canal
const AI_API_KEY = (process.env.AI_API_KEY || '').trim();
const AI_BASE_URL = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const AI_MODEL = (process.env.AI_MODEL || 'gpt-4o-mini').trim();

// 📧 Cuentas Gmail / IMAP (principal + secundaria)
const GMAIL_ACCOUNTS = [
    {
        user: process.env.GMAIL_USER || 'darciogarces@gmail.com',
        password: process.env.GMAIL_APP_PASSWORD || 'wkcidkcgtuapcnkh'
    },
    {
        user: process.env.GMAIL_USER_2 || 'gilgilbertocontas@gmail.com',
        password: process.env.GMAIL_APP_PASSWORD_2 || 'bkqofwabduhwlrot'
    }
];

if (process.env.GMAIL_EXTRA_ACCOUNTS) {
    for (const par of process.env.GMAIL_EXTRA_ACCOUNTS.split(';')) {
        const [u, p] = par.split(':').map(s => (s || '').trim());
        if (u && p && !GMAIL_ACCOUNTS.some(c => c.user.toLowerCase() === u.toLowerCase())) {
            GMAIL_ACCOUNTS.push({ user: u, password: p });
        }
    }
}

// 🔗 Integración externa
const SONIDAYY_API_URL = (process.env.SONIDAYY_API_URL || 'https://sonidayy.emaargroup.org').replace(/\/+$/, '');
const SONIDAYY_API_KEY = (process.env.SONIDAYY_API_KEY || 'yKyRsGS80x2qZmMlvXmLFbXMDjP356xONLZvgfZJyFI').trim();

// 💰 TARIFAS Y GANANCIAS POR CUENTA (EN DÓLARES USD)
const PLATAFORMAS = {
    NETFLIX: {
        key: 'NETFLIX',
        nombre: 'Netflix',
        badge: '🔴 NETFLIX',
        icon: '🔴',
        costoUSD: 5.5,
        ventaUSD: 9.0,
        gananciaUSD: 3.5
    },
    DISNEY: {
        key: 'DISNEY',
        nombre: 'Disney+',
        badge: '🔵 DISNEY+',
        icon: '🔵',
        costoUSD: 5.0,
        ventaUSD: 6.0,
        gananciaUSD: 1.0
    }
};

function normalizarPlataforma(valor) {
    const v = String(valor || '').trim().toUpperCase();
    if (v.includes('DISNEY')) return 'DISNEY';
    return 'NETFLIX';
}

function fmtUSD(num) {
    return `$${Number(num || 0).toFixed(2)} USD`;
}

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
            plataforma TEXT NOT NULL DEFAULT 'NETFLIX',
            duracion_dias INTEGER NOT NULL DEFAULT 30,
            fecha_compra TEXT NOT NULL,
            fecha_vencimiento TEXT NOT NULL,
            estado TEXT DEFAULT 'ACTIVO',
            alerta_2dias_enviada INTEGER DEFAULT 0,
            alerta_vencido_enviada INTEGER DEFAULT 0,
            UNIQUE(email, asignado_a, plataforma)
        )
    `);

    db.run(`ALTER TABLE correos_asignados ADD COLUMN plataforma TEXT NOT NULL DEFAULT 'NETFLIX'`, () => {});
    db.run(`ALTER TABLE correos_asignados ADD COLUMN duracion_dias INTEGER NOT NULL DEFAULT 30`, () => {});

    db.get(`SELECT sql FROM sqlite_master WHERE type='table' AND name='correos_asignados'`, (err, row) => {
        if (!err && row && row.sql && !/UNIQUE\s*\(\s*email\s*,\s*asignado_a\s*,\s*plataforma\s*\)/i.test(row.sql)) {
            db.serialize(() => {
                db.run(`
                    CREATE TABLE IF NOT EXISTS correos_asignados_new (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        email TEXT NOT NULL,
                        asignado_a TEXT NOT NULL,
                        asignado_por TEXT NOT NULL,
                        plataforma TEXT NOT NULL DEFAULT 'NETFLIX',
                        duracion_dias INTEGER NOT NULL DEFAULT 30,
                        fecha_compra TEXT NOT NULL,
                        fecha_vencimiento TEXT NOT NULL,
                        estado TEXT DEFAULT 'ACTIVO',
                        alerta_2dias_enviada INTEGER DEFAULT 0,
                        alerta_vencido_enviada INTEGER DEFAULT 0,
                        UNIQUE(email, asignado_a, plataforma)
                    )
                `);
                db.run(`
                    INSERT OR IGNORE INTO correos_asignados_new
                        (id, email, asignado_a, asignado_por, plataforma, duracion_dias, fecha_compra, fecha_vencimiento, estado, alerta_2dias_enviada, alerta_vencido_enviada)
                    SELECT
                        id, email, asignado_a, asignado_por,
                        COALESCE(NULLIF(plataforma, ''), 'NETFLIX'),
                        COALESCE(duracion_dias, 30),
                        fecha_compra, fecha_vencimiento, estado, alerta_2dias_enviada, alerta_vencido_enviada
                    FROM correos_asignados
                `);
                db.run(`DROP TABLE correos_asignados`);
                db.run(`ALTER TABLE correos_asignados_new RENAME TO correos_asignados`);
            });
        }
    });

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

    db.run(`
        CREATE TABLE IF NOT EXISTS ventas_ganancias (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT NOT NULL,
            asignado_a TEXT NOT NULL,
            registrado_por TEXT NOT NULL,
            plataforma TEXT NOT NULL,
            tipo_movimiento TEXT NOT NULL DEFAULT 'VENTA',
            costo_usd REAL NOT NULL,
            venta_usd REAL NOT NULL,
            ganancia_usd REAL NOT NULL,
            fecha_iso TEXT NOT NULL,
            creado_en DATETIME DEFAULT (datetime('now', 'localtime'))
        )
    `);

    // 📣 Tablas aditivas para lectura y entrega automática desde canal de Telegram
    db.run(`
        CREATE TABLE IF NOT EXISTS canal_mensajes_codigo (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_id TEXT NOT NULL,
            chat_username TEXT,
            message_id INTEGER NOT NULL,
            texto_raw TEXT NOT NULL,
            emails_json TEXT NOT NULL DEFAULT '[]',
            codigo_extraido TEXT,
            enlace_extraido TEXT,
            fecha_unix INTEGER NOT NULL,
            creado_en DATETIME DEFAULT (datetime('now', 'localtime')),
            UNIQUE(chat_id, message_id)
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS canal_codigos_entregados (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_id TEXT NOT NULL,
            message_id INTEGER NOT NULL,
            email TEXT NOT NULL,
            codigo TEXT,
            enlace TEXT,
            plataforma TEXT NOT NULL DEFAULT 'NETFLIX',
            entregado_a_telegram_id INTEGER,
            fecha_unix INTEGER NOT NULL,
            creado_en DATETIME DEFAULT (datetime('now', 'localtime')),
            UNIQUE(chat_id, message_id, email, codigo)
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
// 💰 REGISTRO Y SINCRONIZACIÓN DE GANANCIAS GUIADO POR FECHA DE COMPRA
// =========================================================================
function normalizarFechaISO(valorFecha) {
    const s = String(valorFecha || '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) {
        const [d, m, y] = s.split('/');
        return `${y}-${m}-${d}`;
    }
    return formatearFechaISO(obtenerFechaActualColombia());
}

async function registrarMovimientoGanancia({ email, asignadoA, registradoPor, plataformaKey, tipoMovimiento = 'VENTA', fechaISO = null }) {
    const plat = PLATAFORMAS[normalizarPlataforma(plataformaKey)];
    const fechaFinal = normalizarFechaISO(fechaISO || formatearFechaISO(obtenerFechaActualColombia()));

    await dbRun(
        `INSERT INTO ventas_ganancias
            (email, asignado_a, registrado_por, plataforma, tipo_movimiento, costo_usd, venta_usd, ganancia_usd, fecha_iso)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            String(email).trim().toLowerCase(),
            normalizarUsername(asignadoA),
            normalizarUsername(registradoPor || 'SYSTEM'),
            plat.key,
            tipoMovimiento,
            plat.costoUSD,
            plat.ventaUSD,
            plat.gananciaUSD,
            fechaFinal
        ]
    );

    return plat;
}

async function sincronizarHistorialDesdeAsignaciones(registradoPor = 'SYSTEM') {
    const todas = await dbAll(`
        SELECT email, asignado_a, asignado_por, plataforma, fecha_compra, estado
        FROM correos_asignados
        WHERE estado != 'REVOCADO'
    `);

    let importadas = 0;
    for (const c of todas) {
        const emailLimpio = String(c.email || '').trim().toLowerCase();
        const userLimpio = normalizarUsername(c.asignado_a);
        const platKey = normalizarPlataforma(c.plataforma);
        const fechaCompraISO = normalizarFechaISO(c.fecha_compra);

        const yaExiste = await dbGet(
            `SELECT id FROM ventas_ganancias
             WHERE LOWER(email) = ? AND LOWER(asignado_a) = ? AND plataforma = ? AND fecha_iso = ?
             LIMIT 1`,
            [emailLimpio, userLimpio, platKey, fechaCompraISO]
        );

        if (!yaExiste) {
            await registrarMovimientoGanancia({
                email: emailLimpio,
                asignadoA: userLimpio,
                registradoPor: c.asignado_por || registradoPor,
                plataformaKey: platKey,
                tipoMovimiento: 'VENTA',
                fechaISO: fechaCompraISO
            });
            importadas++;
        }
    }
    return importadas;
}

async function obtenerResumenGanancias() {
    await sincronizarHistorialDesdeAsignaciones('SYSTEM');

    const ahoraCol = obtenerFechaActualColombia();
    const hoyISO = formatearFechaISO(ahoraCol);
    const hace7DiasISO = formatearFechaISO(new Date(ahoraCol.getTime() - 6 * 24 * 60 * 60 * 1000));
    const mesPrefijo = hoyISO.slice(0, 7);

    const porPlataforma = await dbAll(`
        SELECT
            plataforma,
            COUNT(*) AS cantidad,
            COALESCE(SUM(costo_usd), 0) AS total_costo,
            COALESCE(SUM(venta_usd), 0) AS total_venta,
            COALESCE(SUM(ganancia_usd), 0) AS total_ganancia
        FROM ventas_ganancias
        GROUP BY plataforma
    `);

    const hoyRow = await dbGet(
        `SELECT COUNT(*) AS cantidad, COALESCE(SUM(venta_usd), 0) AS venta, COALESCE(SUM(ganancia_usd), 0) AS ganancia
         FROM ventas_ganancias WHERE fecha_iso = ?`,
        [hoyISO]
    );

    const semanaRow = await dbGet(
        `SELECT COUNT(*) AS cantidad, COALESCE(SUM(venta_usd), 0) AS venta, COALESCE(SUM(ganancia_usd), 0) AS ganancia
         FROM ventas_ganancias WHERE fecha_iso >= ? AND fecha_iso <= ?`,
        [hace7DiasISO, hoyISO]
    );

    const mesRow = await dbGet(
        `SELECT COUNT(*) AS cantidad, COALESCE(SUM(venta_usd), 0) AS venta, COALESCE(SUM(ganancia_usd), 0) AS ganancia
         FROM ventas_ganancias WHERE fecha_iso LIKE ?`,
        [`${mesPrefijo}%`]
    );

    const ultimasFechas = await dbAll(`
        SELECT fecha_iso, COUNT(*) AS cantidad, COALESCE(SUM(venta_usd), 0) AS venta, COALESCE(SUM(ganancia_usd), 0) AS ganancia
        FROM ventas_ganancias
        GROUP BY fecha_iso
        ORDER BY fecha_iso DESC
        LIMIT 5
    `);

    const activasRow = await dbAll(`
        SELECT plataforma, COUNT(*) AS activas
        FROM correos_asignados
        WHERE estado = 'ACTIVO'
        GROUP BY plataforma
    `);

    const mapPlat = new Map();
    for (const r of porPlataforma) mapPlat.set(normalizarPlataforma(r.plataforma), r);

    const mapActivas = new Map();
    for (const r of activasRow) mapActivas.set(normalizarPlataforma(r.plataforma), Number(r.activas || 0));

    const nf = mapPlat.get('NETFLIX') || { cantidad: 0, total_costo: 0, total_venta: 0, total_ganancia: 0 };
    const ds = mapPlat.get('DISNEY') || { cantidad: 0, total_costo: 0, total_venta: 0, total_ganancia: 0 };

    return {
        hoyISO,
        mesPrefijo,
        netflix: {
            cantidad: Number(nf.cantidad || 0),
            activas: mapActivas.get('NETFLIX') || 0,
            costo: Number(nf.total_costo || 0),
            venta: Number(nf.total_venta || 0),
            ganancia: Number(nf.total_ganancia || 0)
        },
        disney: {
            cantidad: Number(ds.cantidad || 0),
            activas: mapActivas.get('DISNEY') || 0,
            costo: Number(ds.total_costo || 0),
            venta: Number(ds.total_venta || 0),
            ganancia: Number(ds.total_ganancia || 0)
        },
        totalCuentas: Number(nf.cantidad || 0) + Number(ds.cantidad || 0),
        totalCosto: Number(nf.total_costo || 0) + Number(ds.total_costo || 0),
        totalVenta: Number(nf.total_venta || 0) + Number(ds.total_venta || 0),
        totalGanancia: Number(nf.total_ganancia || 0) + Number(ds.total_ganancia || 0),
        hoyCantidad: Number(hoyRow?.cantidad || 0),
        hoyVenta: Number(hoyRow?.venta || 0),
        hoyGanancia: Number(hoyRow?.ganancia || 0),
        semanaCantidad: Number(semanaRow?.cantidad || 0),
        semanaVenta: Number(semanaRow?.venta || 0),
        semanaGanancia: Number(semanaRow?.ganancia || 0),
        mesCantidad: Number(mesRow?.cantidad || 0),
        mesVenta: Number(mesRow?.venta || 0),
        mesGanancia: Number(mesRow?.ganancia || 0),
        ultimasFechas: ultimasFechas || []
    };
}

// =========================================================================
// 💬 SESIONES INTERACTIVAS PARA TODOS LOS BOTONES Y COMANDOS
// =========================================================================
const sesionesChat = new Map();

function claveSesion(chatId, telegramId) {
    return `${chatId}:${telegramId}`;
}

function pieFinConversacion() {
    return `\n\n━━━━━━━━━━━━━━━━━━━━\n💡 Presiona /start para volver a ver todas las opciones.`;
}

function tecladoVolverMenu() {
    return {
        inline_keyboard: [
            [{ text: '🏠 Volver al menú (/start)', callback_data: 'menu|inicio' }]
        ]
    };
}

function tecladoCancelarFlujo() {
    return {
        inline_keyboard: [
            [{ text: '❌ Cancelar', callback_data: 'flujo_cancel' }]
        ]
    };
}

function extraerSesionDesdeTextoResumen(textoMensaje) {
    if (!textoMensaje) return null;
    const emails = [...new Set((textoMensaje.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || []).map(e => e.toLowerCase()))];
    const matchUser = textoMensaje.match(/Usuario:\s*@([a-zA-Z0-9_]{3,32})/i) || textoMensaje.match(/@([a-zA-Z0-9_]{3,32})/);
    const matchPlat = textoMensaje.match(/Plataforma:\s*([^\n]+)/i);
    const matchDias = textoMensaje.match(/Duraci[oó]n:\s*(\d{1,3})/i);

    if (!emails.length || !matchUser) return null;

    return {
        tipo: 'ASIGNAR',
        emails,
        usuarioObjetivo: matchUser[1].toLowerCase(),
        plataforma: matchPlat ? normalizarPlataforma(matchPlat[1]) : 'NETFLIX',
        duracionDias: matchDias ? parseInt(matchDias[1], 10) : 30
    };
}

// =========================================================================
// 📅 UTILIDADES DE FECHAS (CICLO CONFIGURABLE, POR DEFECTO 30 DÍAS)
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

function calcularCicloDias(dias = 30) {
    const diasNum = Math.max(1, Math.min(365, parseInt(dias, 10) || 30));
    const inicio = obtenerFechaActualColombia();
    const fin = new Date(inicio.getTime() + diasNum * 24 * 60 * 60 * 1000);
    return {
        dias: diasNum,
        compraISO: formatearFechaISO(inicio),
        vencimientoISO: formatearFechaISO(fin),
        compraDMY: formatearFechaDMY(inicio),
        vencimientoDMY: formatearFechaDMY(fin)
    };
}

function isoADMY(isoStr) {
    if (!isoStr || !isoStr.includes('-')) return isoStr;
    const [y, m, d] = isoStr.slice(0, 10).split('-');
    return `${d}/${m}/${y}`;
}

function calcularDiasRestantes(vencimientoISO) {
    const hoyStr = formatearFechaISO(obtenerFechaActualColombia());
    const hoyMs = Date.parse(`${hoyStr}T00:00:00Z`);
    const vencMs = Date.parse(`${vencimientoISO}T00:00:00Z`);
    return Math.round((vencMs - hoyMs) / (24 * 60 * 60 * 1000));
}

// =========================================================================
// 🔎 EXTRACTOR DE CORREOS Y @USUARIO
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

function construirBloqueCuentasAsignadas(emails, plataformaKey = 'NETFLIX') {
    const plat = PLATAFORMAS[normalizarPlataforma(plataformaKey)];
    return emails
        .map(em =>
            `${plat.icon} <b>CUENTA DE ${plat.nombre.toUpperCase()}</b>\n` +
            `📺 Plataforma: <b>${plat.badge}</b>\n` +
            `📧 <code>${em}</code>\n` +
            `🤖 Bot: <b>${BOT_USERNAME_DISPLAY}</b>`
        )
        .join('\n────────────────────\n');
}

// =========================================================================
// 🎯 OPCIONES RESUMIDAS CON EMOJIS Y PERMISOS POR ROL
// =========================================================================
const OPCIONES_CORREO = {
    temp_access: { boton: '⏳ Acceso temporal', label: 'Acceso temporal', soloAdmin: false },
    signin_code: { boton: '🔢 Código inicio sesión', label: 'Código inicio sesión', soloAdmin: false },
    new_login_request: { boton: '📲 Nueva solicitud sesión', label: 'Nueva solicitud sesión', soloAdmin: false },
    reset_password: { boton: '🔑 Restablecer contraseña', label: 'Restablecer contraseña', soloAdmin: true },
    verification_code: { boton: '✅ Código verificación', label: 'Código verificación', soloAdmin: true }
};

function usuarioPuedeUsarOpcion(rol, opcionKey) {
    const op = OPCIONES_CORREO[opcionKey];
    if (!op) return false;
    if (rol === 'OWNER' || rol === 'SUBADMIN') return true;
    return !op.soloAdmin;
}

// =========================================================================
// 🔗 CLIENTE API EXTERNA
// =========================================================================
let cacheCorreosExternos = { timestamp: 0, emails: [], map: new Map() };

function apiExternaRequest(method, apiPath, bodyObj = null) {
    return new Promise((resolve, reject) => {
        if (!SONIDAYY_API_URL || !SONIDAYY_API_KEY) {
            return reject(new Error('Credenciales de API externa no configuradas.'));
        }
        const urlObj = new URL(`${SONIDAYY_API_URL}${apiPath}`);
        const payload = bodyObj ? JSON.stringify(bodyObj) : null;
        const headers = { 'X-Api-Key': SONIDAYY_API_KEY };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }

        const req = https.request(
            {
                hostname: urlObj.hostname,
                port: urlObj.port || 443,
                path: urlObj.pathname + urlObj.search,
                method,
                headers,
                timeout: 35000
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
            reject(new Error('Timeout consultando API externa'));
        });
        if (payload) req.write(payload);
        req.end();
    });
}

async function obtenerCorreosExternos(forzar = false) {
    if (!SONIDAYY_API_KEY) return { emails: [], map: new Map() };
    const ahora = Date.now();
    if (!forzar && ahora - cacheCorreosExternos.timestamp < 60000 && cacheCorreosExternos.map.size > 0) {
        return cacheCorreosExternos;
    }
    try {
        const resp = await apiExternaRequest('GET', '/api/emails');
        if (resp.statusCode === 200 && resp.data && Array.isArray(resp.data.emails)) {
            const map = new Map();
            for (const item of resp.data.emails) {
                if (item && item.email) {
                    map.set(String(item.email).trim().toLowerCase(), item);
                }
            }
            cacheCorreosExternos = { timestamp: ahora, emails: resp.data.emails, map };
            return cacheCorreosExternos;
        }
    } catch (err) {
        console.error('⚠️ Error obteniendo correos de API externa:', err.message);
    }
    return cacheCorreosExternos;
}

function mapearOpcionAChoice(opcionKey) {
    const mapa = {
        temp_access: 'household',
        signin_code: 'login_code',
        new_login_request: 'tv_login',
        reset_password: 'reset',
        verification_code: 'verification_after_login'
    };
    return mapa[opcionKey] || null;
}

async function buscarEnApiExterna(correoCuenta, opcionKey) {
    const choice = mapearOpcionAChoice(opcionKey);
    if (!choice) {
        return { success: false, error: 'Opción no compatible para esta consulta.' };
    }

    const emailLimpio = correoCuenta.trim().toLowerCase();
    try {
        const resp = await apiExternaRequest('POST', '/api/fetch', {
            email: emailLimpio,
            choice
        });

        if (resp.statusCode === 200 && resp.data && resp.data.results && resp.data.results[emailLimpio]) {
            const entry = resp.data.results[emailLimpio];
            if (entry.found) {
                return { success: true, code: entry.code || null, link: entry.link || null, details: null };
            }
            return { success: false, error: 'No se encontró un mensaje coincidente para esa opción.' };
        }

        return { success: false, error: 'No se encontró un mensaje coincidente para esa opción.' };
    } catch (_) {
        return { success: false, error: 'No se pudo completar la consulta en este momento.' };
    }
}

// =========================================================================
// 🧠 CLASIFICACIÓN Y EXTRACCIÓN POR PLATAFORMA (NETFLIX Y DISNEY+)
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

function enlaceSeguroPlataforma(value) {
    try {
        const limpio = String(value || '').replace(/[\r\n]+/g, '').trim();
        const u = new URL(limpio);
        if (u.protocol !== 'https:' || u.username || u.password) return null;
        const hostOk =
            u.hostname === 'netflix.com' ||
            u.hostname.endsWith('.netflix.com') ||
            u.hostname === 'disneyplus.com' ||
            u.hostname.endsWith('.disneyplus.com') ||
            u.hostname === 'disney.com' ||
            u.hostname.endsWith('.disney.com');
        if (!hostOk) return null;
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
        const hrefLimpio = enlaceSeguroPlataforma(match[1].replace(/&amp;/g, '&'));
        if (!hrefLimpio) continue;
        const etiquetaTexto = unirDigitosEspaciados(match[2].replace(/<[^>]*>/g, ' '))
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        resultados.push({ url: hrefLimpio, label: etiquetaTexto });
    }

    const rawUrls = fuente.match(/https:\/\/(?:www\.)?(?:netflix|disneyplus|disney)\.[a-z.]+\/[^\s"'<>]+/gi) || [];
    for (const u of rawUrls) {
        const hrefLimpio = enlaceSeguroPlataforma(u.replace(/&amp;/g, '&').replace(/[)\],.;]+$/, ''));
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

// =========================================================================
// 📣 WATCHER DE CANAL DE TELEGRAM EN TIEMPO REAL (ADITIVO)
// =========================================================================
function esCanalAutorizado(chat) {
    if (!chat || chat.type !== 'channel') return false;
    if (!ALLOWED_CHANNELS.length) return true;
    const idStr = String(chat.id || '').trim().toLowerCase();
    const userStr = normalizarUsername(chat.username || '');
    return ALLOWED_CHANNELS.includes(idStr) || (userStr && ALLOWED_CHANNELS.includes(userStr));
}

function extraerCodigoCanalLocal(texto) {
    const limpio = limpiarPieDePaginaSRC(unirDigitosEspaciados(texto || ''));
    const urls = limpio.match(/https:\/\/[^\s"'<>]+/gi) || [];
    const link = urls
        .map(u => enlaceSeguroPlataforma(u.replace(/[)\],.;]+$/, '')))
        .find(Boolean) || null;

    const etiqueta = limpio.match(
        /(?:sign-?in\s*code|verification\s*code|access\s*code|c[oó]digo(?:\s+de\s+(?:verificaci[oó]n|inicio|acceso))?|code|pin|otp)[^\d]{0,16}(\d{4,8})\b/i
    );
    if (etiqueta) return { code: etiqueta[1], link };

    const codigos = extraerCodigosNumericos(limpio, null);
    return { code: codigos[0] || null, link };
}

function llamarIARefinamientoCanal(texto, emails, local) {
    return new Promise((resolve) => {
        if (!AI_API_KEY) return resolve(null);
        try {
            const urlObj = new URL(`${AI_BASE_URL}/chat/completions`);
            const payload = JSON.stringify({
                model: AI_MODEL,
                temperature: 0,
                response_format: { type: 'json_object' },
                messages: [
                    {
                        role: 'system',
                        content: 'Extrae el correo electrónico, código de verificación/acceso y enlace oficial (Netflix/Disney+) de un mensaje de canal. Responde solo JSON: {"emails": string[], "code": string|null, "link": string|null}. Nunca inventes datos.'
                    },
                    {
                        role: 'user',
                        content: `Emails base: ${emails.join(', ') || 'ninguno'}\nCódigo local: ${local.code || 'ninguno'}\nMensaje:\n${String(texto).slice(0, 2000)}`
                    }
                ]
            });

            const req = https.request(
                {
                    hostname: urlObj.hostname,
                    port: urlObj.port || 443,
                    path: urlObj.pathname + urlObj.search,
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${AI_API_KEY}`,
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(payload)
                    },
                    timeout: 12000
                },
                (res) => {
                    let raw = '';
                    res.on('data', c => { raw += c; });
                    res.on('end', () => {
                        try {
                            const parsed = JSON.parse(raw);
                            const content = parsed?.choices?.[0]?.message?.content;
                            if (!content) return resolve(null);
                            const obj = JSON.parse(content);
                            resolve({
                                emails: Array.isArray(obj.emails) ? obj.emails.map(e => String(e).trim().toLowerCase()) : [],
                                code: obj.code ? String(obj.code).trim() : null,
                                link: obj.link ? enlaceSeguroPlataforma(obj.link) : null
                            });
                        } catch (_) {
                            resolve(null);
                        }
                    });
                }
            );
            req.on('error', () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
            req.write(payload);
            req.end();
        } catch (_) {
            resolve(null);
        }
    });
}

async function procesarPostCanalEnTiempoReal(post) {
    if (!post || !esCanalAutorizado(post.chat)) return;

    const texto = String(post.text || post.caption || '').trim();
    if (!texto) return;

    const emailsBase = [...new Set((texto.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || []).map(e => e.toLowerCase()))];
    const local = extraerCodigoCanalLocal(texto);
    const aiRes = await llamarIARefinamientoCanal(texto, emailsBase, local);

    const emails = [...new Set([...emailsBase, ...(aiRes?.emails || [])].filter(e => e.includes('@')))];
    const codigoFinal = aiRes?.code || local.code || null;
    const enlaceFinal = aiRes?.link || local.link || null;
    const chatIdStr = String(post.chat.id);
    const messageId = Number(post.message_id);
    const fechaUnix = Number(post.date || Math.floor(Date.now() / 1000));

    await dbRun(
        `INSERT INTO canal_mensajes_codigo
            (chat_id, chat_username, message_id, texto_raw, emails_json, codigo_extraido, enlace_extraido, fecha_unix)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, message_id) DO UPDATE SET
            texto_raw = excluded.texto_raw,
            emails_json = excluded.emails_json,
            codigo_extraido = COALESCE(excluded.codigo_extraido, canal_mensajes_codigo.codigo_extraido),
            enlace_extraido = COALESCE(excluded.enlace_extraido, canal_mensajes_codigo.enlace_extraido)`,
        [chatIdStr, normalizarUsername(post.chat.username || ''), messageId, texto, JSON.stringify(emails), codigoFinal, enlaceFinal, fechaUnix]
    ).catch(() => {});

    if (!emails.length || (!codigoFinal && !enlaceFinal)) return;

    const plataforma = /disney\+?|disney\s*plus|disneyplus\.com/i.test(texto) ? 'DISNEY' : 'NETFLIX';

    for (const email of emails) {
        const yaEnviado = await dbGet(
            `SELECT id FROM canal_codigos_entregados
             WHERE chat_id = ? AND message_id = ? AND LOWER(email) = ? AND COALESCE(codigo, '') = COALESCE(?, '')
             LIMIT 1`,
            [chatIdStr, messageId, email, codigoFinal]
        );
        if (yaEnviado) continue;

        const asignaciones = await dbAll(
            `SELECT ca.asignado_a, ca.plataforma, ca.fecha_vencimiento, u.telegram_id
             FROM correos_asignados ca
             LEFT JOIN usuarios u ON LOWER(u.username) = LOWER(ca.asignado_a) AND u.activo = 1
             WHERE LOWER(ca.email) = ? AND ca.estado = 'ACTIVO'`,
            [email]
        );

        let entregadoA = null;
        for (const asig of asignaciones) {
            if (!asig.telegram_id) continue;
            const badge = (asig.plataforma || plataforma) === 'DISNEY' ? '🔵 DISNEY+' : '🔴 NETFLIX';
            let msg =
                `⚡ <b>CÓDIGO AUTOMÁTICO (${badge}) – ${BOT_USERNAME_DISPLAY}</b>\n` +
                `📧 Correo: <code>${email}</code>\n`;
            if (codigoFinal) msg += `🔑 Código: <code>${codigoFinal}</code>\n`;
            if (enlaceFinal) msg += `🔗 Enlace: ${enlaceFinal}\n`;
            msg += `📅 Vence: <b>${isoADMY(asig.fecha_vencimiento)}</b>`;

            const resp = await enviarMensaje(asig.telegram_id, msg).catch(() => null);
            if (resp?.data?.ok) entregadoA = asig.telegram_id;
        }

        if (!entregadoA) {
            const aviso =
                `📣 <b>Código de canal sin Telegram vinculado</b>\n` +
                `📧 Correo: <code>${email}</code>\n` +
                (codigoFinal ? `🔑 Código: <code>${codigoFinal}</code>\n` : '') +
                (enlaceFinal ? `🔗 Enlace: ${enlaceFinal}\n` : '') +
                `👥 Asignados activos: ${asignaciones.map(a => '@' + a.asignado_a).join(', ') || 'ninguno'}`;
            await notificarATodosLosDuenos(aviso).catch(() => {});
        }

        await dbRun(
            `INSERT OR IGNORE INTO canal_codigos_entregados
                (chat_id, message_id, email, codigo, enlace, plataforma, entregado_a_telegram_id, fecha_unix)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [chatIdStr, messageId, email, codigoFinal, enlaceFinal, plataforma, entregadoA, fechaUnix]
        ).catch(() => {});

        await dbRun(
            `INSERT INTO historial_consultas (username, email_consultado, opcion, resultado) VALUES (?, ?, ?, ?)`,
            [asignaciones[0]?.asignado_a || 'CHANNEL_AUTO', email, `CHANNEL:${plataforma}`, codigoFinal || enlaceFinal || 'DETECTADO']
        ).catch(() => {});
    }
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

function analizarCorreoDisney(mail, opcionKey) {
    const sender = (mail.from && mail.from.value) || [];
    const esDisney = sender.some(x => /@(?:[a-z0-9-]+\.)*(?:disneyplus|disney)\.com$/i.test(x.address || ''));
    const subjectRaw = String(mail.subject || '');
    const htmlRaw = String(mail.html || '');
    const textRaw = String(mail.text || htmlRaw.replace(/<[^>]*>/g, ' '));

    if (!esDisney && !/disney\+?|disney\s*plus/i.test(`${subjectRaw} ${textRaw}`)) {
        return { success: false };
    }

    const html = unirDigitosEspaciados(htmlRaw);
    const text = unirDigitosEspaciados(textRaw).replace(/\s+/g, ' ').trim();
    const subject = unirDigitosEspaciados(subjectRaw).replace(/\s+/g, ' ').trim();
    const cuerpo = `${subject} ${text}`.trim();
    const enlaces = extraerEnlacesDeBotones(html, textRaw);

    if (opcionKey === 'reset_password') {
        const linkReset = enlaces.find(e => /password|reset|account|login/i.test(e.url + ' ' + e.label)) || enlaces[0];
        if (linkReset) return { success: true, code: null, link: linkReset.url };
        return { success: false };
    }

    if (opcionKey === 'new_login_request') {
        const linkAprobar = enlaces.find(e => /approve|aprobar|login|verify|device/i.test(e.url + ' ' + e.label)) || enlaces[0];
        if (linkAprobar) return { success: true, code: null, link: linkAprobar.url };
        const codigos = extraerCodigosNumericos(cuerpo, 6);
        if (codigos.length > 0) return { success: true, code: codigos[0], link: null };
        return { success: false };
    }

    const codigos6 = extraerCodigosNumericos(cuerpo, 6);
    if (codigos6.length > 0) return { success: true, code: codigos6[0], link: null };

    const codigos4 = extraerCodigosNumericos(cuerpo, 4);
    if (codigos4.length > 0) return { success: true, code: codigos4[0], link: null };

    if (enlaces.length > 0) return { success: true, code: null, link: enlaces[0].url };

    return { success: false };
}

function analizarCorreoEstricto(mail, opcionKey, plataformaKey = 'NETFLIX') {
    if (!mail) return { success: false };
    const plat = normalizarPlataforma(plataformaKey);

    if (plat === 'DISNEY') {
        return analizarCorreoDisney(mail, opcionKey);
    }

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

        if (botonReset) return { success: true, code: null, link: botonReset.url };
        return { success: false };
    }

    if (opcionKey === 'new_login_request') {
        if (tipoCorreo !== 'new_login_request') return { success: false };
        const botonAprobar = enlaces.find(e =>
            /aprobar|approve|aprovar|approuver|موافقة/i.test(e.label)
        ) || enlaces.find(e => /approve|login|verify|travel|household/i.test(e.url)) || enlaces[0];

        if (botonAprobar) return { success: true, code: null, link: botonAprobar.url };
        return { success: false };
    }

    if (opcionKey === 'temp_access') {
        if (tipoCorreo !== 'temp_access') return { success: false };
        const codigos = extraerCodigosNumericos(cuerpoSinPie, 4);
        if (codigos.length > 0) return { success: true, code: codigos[0], link: null };
        const enlaceTemp = enlaces.find(e =>
            /travel|household|update-primary-location|temporary/i.test(e.url + ' ' + e.label)
        ) || enlaces[0];
        if (enlaceTemp) return { success: true, code: null, link: enlaceTemp.url };
        return { success: false };
    }

    if (opcionKey === 'signin_code') {
        if (tipoCorreo !== 'signin_code') return { success: false };
        const codigos = extraerCodigosNumericos(cuerpoSinPie, 4);
        if (codigos.length > 0) return { success: true, code: codigos[0], link: null };
        return { success: false };
    }

    if (opcionKey === 'verification_code') {
        if (tipoCorreo !== 'verification_code') return { success: false };
        const codigos = extraerCodigosNumericos(cuerpoSinPie, 6);
        if (codigos.length > 0) return { success: true, code: codigos[0], link: null };
        return { success: false };
    }

    return { success: false };
}

async function revisarCuentaImap(cuenta, correoCuenta, opcionKey, plataformaKey = 'NETFLIX') {
    const config = {
        imap: {
            user: cuenta.user,
            password: cuenta.password,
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
            const extraido = analizarCorreoEstricto(parsed, opcionKey, plataformaKey);
            if (extraido.success) return extraido;
        }

        return { success: false };
    } finally {
        if (connection) {
            try { connection.end(); } catch (_) {}
        }
    }
}

async function revisarGmailUnaVez(correoCuenta, opcionKey, plataformaKey = 'NETFLIX') {
    const resultados = await Promise.allSettled(
        GMAIL_ACCOUNTS.map(cuenta => revisarCuentaImap(cuenta, correoCuenta, opcionKey, plataformaKey))
    );

    for (const r of resultados) {
        if (r.status === 'fulfilled' && r.value && r.value.success) {
            return r.value;
        }
    }
    return { success: false };
}

async function buscarEnGmailConEspera(correoCuenta, opcionKey, plataformaKey = 'NETFLIX', maxSegundos = 16) {
    const fin = Date.now() + maxSegundos * 1000;
    while (Date.now() < fin) {
        try {
            const res = await revisarGmailUnaVez(correoCuenta, opcionKey, plataformaKey);
            if (res.success) return res;
        } catch (err) {
            console.error('⚠️ Error IMAP:', err.message);
        }
        if (Date.now() + 3000 >= fin) break;
        await new Promise(r => setTimeout(r, 3000));
    }
    return { success: false, error: 'No se encontró un mensaje coincidente para esa opción.' };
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

async function validarAccesoACorreo(usuario, email, plataformaPreferida = null) {
    const emailLimpio = email.trim().toLowerCase();

    if (usuario.rol === 'OWNER') {
        const registroPlat = plataformaPreferida
            ? await dbGet(
                `SELECT * FROM correos_asignados WHERE LOWER(email) = ? AND plataforma = ? ORDER BY id DESC LIMIT 1`,
                [emailLimpio, normalizarPlataforma(plataformaPreferida)]
            )
            : await dbGet(
                `SELECT * FROM correos_asignados WHERE LOWER(email) = ? ORDER BY id DESC LIMIT 1`,
                [emailLimpio]
            );
        return {
            permitido: true,
            registro: registroPlat || null,
            diasRestantes: registroPlat ? calcularDiasRestantes(registroPlat.fecha_vencimiento) : null,
            plataforma: registroPlat ? normalizarPlataforma(registroPlat.plataforma) : normalizarPlataforma(plataformaPreferida || 'NETFLIX')
        };
    }

    const directo = plataformaPreferida
        ? await dbGet(
            `SELECT * FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ? AND plataforma = ?`,
            [emailLimpio, usuario.username.toLowerCase(), normalizarPlataforma(plataformaPreferida)]
        )
        : await dbGet(
            `SELECT * FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ? ORDER BY id DESC LIMIT 1`,
            [emailLimpio, usuario.username.toLowerCase()]
        );

    if (!directo) {
        return {
            permitido: false,
            motivo: '⛔ <b>Acceso denegado:</b> Este correo no está asignado ni autorizado para tu usuario en esta plataforma.'
        };
    }

    const diasRestantes = calcularDiasRestantes(directo.fecha_vencimiento);
    if (diasRestantes < 0 || directo.estado === 'VENCIDO') {
        const plat = PLATAFORMAS[normalizarPlataforma(directo.plataforma)];
        return {
            permitido: false,
            motivo: `⚠️ <b>Cuenta vencida (${plat.badge}):</b> El período de <code>${emailLimpio}</code> venció el <b>${isoADMY(directo.fecha_vencimiento)}</b>. Solicita renovación al administrador.`
        };
    }

    return {
        permitido: true,
        registro: directo,
        diasRestantes,
        plataforma: normalizarPlataforma(directo.plataforma)
    };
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

async function enviarMensajeLargo(chatId, encabezado, lineas, pie = '', replyMarkupFinal = null) {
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
            await enviarMensaje(chatId, pie.trim(), replyMarkupFinal);
            return;
        }
        bloque += `\n${pie}`;
    }

    if (bloque.trim()) {
        await enviarMensaje(chatId, bloque.trim(), replyMarkupFinal);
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
// 🎛️ MENÚ PRINCIPAL CON BOTONES POR ROL
// =========================================================================
function construirMenuPrincipal(usuario) {
    if (usuario.rol === 'OWNER') {
        return {
            texto:
                `👑 <b>PANEL DE DUEÑO – OASIS PROSTORE</b>\n` +
                `Bienvenido, <b>@${usuario.username}</b>\n` +
                `📺 Plataformas: <b>🔴 Netflix</b> • <b>🔵 Disney+</b>\n\n` +
                `Selecciona una opción o envía directamente un <b>correo</b>:`,
            teclado: {
                inline_keyboard: [
                    [
                        { text: '➕ Crear cliente', callback_data: 'menu|crear_cliente' },
                        { text: '🛡️ Crear subadmin', callback_data: 'menu|crear_subadmin' }
                    ],
                    [
                        { text: '📧 Asignar correo', callback_data: 'menu|asignar' },
                        { text: '🔄 Renovar cuenta', callback_data: 'menu|renovar' }
                    ],
                    [
                        { text: '🗑️ Quitar correo', callback_data: 'menu|quitar' },
                        { text: '🚫 Desactivar usuario', callback_data: 'menu|eliminar_usuario' }
                    ],
                    [
                        { text: '📋 Ver cuentas', callback_data: 'menu|cuentas' },
                        { text: '👥 Ver usuarios', callback_data: 'menu|usuarios' }
                    ],
                    [
                        { text: '💰 Mis ganancias (USD)', callback_data: 'menu|ganancias' }
                    ]
                ]
            }
        };
    }

    if (usuario.rol === 'SUBADMIN') {
        return {
            texto:
                `🛡️ <b>PANEL ADMINISTRADOR – OASIS PROSTORE</b>\n` +
                `Usuario: <b>@${usuario.username}</b>\n` +
                `📺 Plataformas: <b>🔴 Netflix</b> • <b>🔵 Disney+</b>\n\n` +
                `Selecciona una opción o envía directamente un <b>correo</b>:`,
            teclado: {
                inline_keyboard: [
                    [
                        { text: '➕ Crear cliente', callback_data: 'menu|crear_cliente' },
                        { text: '👥 Mis clientes', callback_data: 'menu|mis_clientes' }
                    ],
                    [
                        { text: '📧 Asignar correo', callback_data: 'menu|asignar' },
                        { text: '🗑️ Quitar correo', callback_data: 'menu|quitar' }
                    ],
                    [
                        { text: '🚫 Desactivar cliente', callback_data: 'menu|eliminar_cliente' },
                        { text: '📬 Mis correos', callback_data: 'menu|mis_correos' }
                    ]
                ]
            }
        };
    }

    return {
        texto:
            `👤 <b>OASIS PROSTORE – CLIENTE</b>\n` +
            `Usuario: <b>@${usuario.username}</b>\n` +
            `📺 Plataformas: <b>🔴 Netflix</b> • <b>🔵 Disney+</b>\n\n` +
            `Envía tu <b>correo autorizado</b> para sacar el código o elige una opción:`,
        teclado: {
            inline_keyboard: [
                [
                    { text: '📬 Mis correos activos', callback_data: 'menu|mis_correos' }
                ]
            ]
        }
    };
}

function construirTecladoPlataformasAsignar() {
    return {
        inline_keyboard: [
            [
                { text: '🔴 Netflix', callback_data: 'asig_plat|NETFLIX' },
                { text: '🔵 Disney+', callback_data: 'asig_plat|DISNEY' }
            ],
            [
                { text: '❌ Cancelar', callback_data: 'flujo_cancel' }
            ]
        ]
    };
}

function construirTecladoConfirmarAsignar() {
    return {
        inline_keyboard: [
            [
                { text: '✅ Confirmar asignación', callback_data: 'asig_confirm' },
                { text: '❌ Cancelar', callback_data: 'flujo_cancel' }
            ]
        ]
    };
}

function construirTecladoOpciones(rol, email, plataformaKey = 'NETFLIX') {
    const plat = normalizarPlataforma(plataformaKey);
    if (rol === 'OWNER' || rol === 'SUBADMIN') {
        return {
            inline_keyboard: [
                [
                    { text: OPCIONES_CORREO.temp_access.boton, callback_data: `op|${plat}|temp_access|${email}` },
                    { text: OPCIONES_CORREO.signin_code.boton, callback_data: `op|${plat}|signin_code|${email}` }
                ],
                [
                    { text: OPCIONES_CORREO.new_login_request.boton, callback_data: `op|${plat}|new_login_request|${email}` },
                    { text: OPCIONES_CORREO.reset_password.boton, callback_data: `op|${plat}|reset_password|${email}` }
                ],
                [
                    { text: OPCIONES_CORREO.verification_code.boton, callback_data: `op|${plat}|verification_code|${email}` }
                ],
                [
                    { text: '🏠 Volver al menú (/start)', callback_data: 'menu|inicio' }
                ]
            ]
        };
    }

    return {
        inline_keyboard: [
            [
                { text: OPCIONES_CORREO.temp_access.boton, callback_data: `op|${plat}|temp_access|${email}` },
                { text: OPCIONES_CORREO.signin_code.boton, callback_data: `op|${plat}|signin_code|${email}` }
            ],
            [
                { text: OPCIONES_CORREO.new_login_request.boton, callback_data: `op|${plat}|new_login_request|${email}` }
            ],
            [
                { text: '🏠 Volver al menú (/start)', callback_data: 'menu|inicio' }
            ]
        ]
    };
}

function botonReintentar(opcionKey, email, plataformaKey = 'NETFLIX') {
    const plat = normalizarPlataforma(plataformaKey);
    return {
        inline_keyboard: [
            [{ text: '🔄 Consultar de nuevo', callback_data: `op|${plat}|${opcionKey}|${email}` }],
            [{ text: '🏠 Volver al menú (/start)', callback_data: 'menu|inicio' }]
        ]
    };
}

// =========================================================================
// 🧩 FLUJOS INTERACTIVOS PASO A PASO (SIN COMANDOS LARGOS)
// =========================================================================
async function iniciarFlujoAsignar(chatId, fromUser, usuario, restoTexto = '', editarMsgId = null) {
    const key = claveSesion(chatId, fromUser.id);
    const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(restoTexto);

    const responder = (txt, markup) =>
        editarMsgId ? editarMensaje(chatId, editarMsgId, txt, markup) : enviarMensaje(chatId, txt, markup);

    if (emails.length > 0 && usuarioObjetivo) {
        sesionesChat.set(key, {
            tipo: 'ASIGNAR',
            paso: 'ESPERANDO_PLATAFORMA',
            emails,
            usuarioObjetivo,
            plataforma: null,
            duracionDias: 30
        });
        return responder(
            `📧 Correo(s): <code>${emails.join(', ')}</code>\n` +
            `👤 Usuario destino: <b>@${usuarioObjetivo}</b>\n\n` +
            `<b>Selecciona la plataforma:</b>`,
            construirTecladoPlataformasAsignar()
        );
    }

    sesionesChat.set(key, {
        tipo: 'ASIGNAR',
        paso: 'ESPERANDO_CORREO',
        emails: [],
        usuarioObjetivo: null,
        plataforma: null,
        duracionDias: 30
    });

    return responder(
        `📧 <b>ASIGNAR CORREO</b>\n\n` +
        `Envíame el <b>correo</b> de la cuenta que deseas asignar\n` +
        `<i>(ejemplo:</i> <code>ejemplo@gmail.com</code><i>)</i>:`,
        tecladoCancelarFlujo()
    );
}

async function mostrarResumenConfirmacion(chatId, sesion, editarMsgId = null) {
    const plat = PLATAFORMAS[normalizarPlataforma(sesion.plataforma)];
    const dias = sesion.duracionDias || 30;
    const correoDisplay = sesion.emails.join(', ');
    const cant = sesion.emails.length;
    const gananciaEst = (plat.gananciaUSD * cant).toFixed(2);
    const texto =
        `📋 <b>CONFIRMAR ASIGNACIÓN</b>\n` +
        `- 📧 Correo: <code>${correoDisplay}</code>\n` +
        `- 👤 Usuario: <b>@${sesion.usuarioObjetivo}</b>\n` +
        `- 📺 Plataforma: <b>${plat.badge}</b>\n` +
        `- 📅 Duración: <b>${dias} días</b>\n` +
        `- 💰 Ganancia estimada: <b>+$${gananciaEst} USD</b>`;

    if (editarMsgId) {
        return editarMensaje(chatId, editarMsgId, texto, construirTecladoConfirmarAsignar());
    }
    return enviarMensaje(chatId, texto, construirTecladoConfirmarAsignar());
}

async function guardarAsignacionConfirmada(chatId, usuario, sesion, editarMsgId = null) {
    const emails = sesion.emails || [];
    const usuarioObjetivo = normalizarUsername(sesion.usuarioObjetivo);
    const plataformaKey = normalizarPlataforma(sesion.plataforma);
    const plat = PLATAFORMAS[plataformaKey];
    const ciclo = calcularCicloDias(sesion.duracionDias || 30);

    const responderResultado = (htmlMsg) => {
        const finalMsg = htmlMsg + pieFinConversacion();
        if (editarMsgId) {
            return editarMensaje(chatId, editarMsgId, finalMsg, tecladoVolverMenu());
        }
        return enviarMensaje(chatId, finalMsg, tecladoVolverMenu());
    };

    const userDestino = await dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ? AND activo = 1`, [usuarioObjetivo]);
    if (!userDestino) {
        return responderResultado(
            `⚠️ El usuario <b>@${usuarioObjetivo}</b> no existe o está inactivo.\n` +
            `Créalo primero desde el botón <b>➕ Crear cliente</b> y vuelve a asignar.`
        );
    }

    if (usuario.rol === 'SUBADMIN') {
        if (userDestino.rol !== 'CLIENT' || userDestino.creado_por !== usuario.username) {
            return responderResultado('⛔ Solo puedes asignar correos a los clientes creados por ti.');
        }

        const asignadosLista = [];
        let bloqueados = 0;

        for (const email of emails) {
            const accesoPropio = await validarAccesoACorreo(usuario, email, plataformaKey);
            if (!accesoPropio.permitido || !accesoPropio.registro) {
                bloqueados++;
                continue;
            }

            const finSub = accesoPropio.registro.fecha_vencimiento < ciclo.vencimientoISO
                ? accesoPropio.registro.fecha_vencimiento
                : ciclo.vencimientoISO;

            await dbRun(
                `INSERT INTO correos_asignados (email, asignado_a, asignado_por, plataforma, duracion_dias, fecha_compra, fecha_vencimiento, estado)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVO')
                 ON CONFLICT(email, asignado_a, plataforma) DO UPDATE SET
                    duracion_dias = excluded.duracion_dias,
                    fecha_compra = excluded.fecha_compra,
                    fecha_vencimiento = excluded.fecha_vencimiento,
                    estado = 'ACTIVO'`,
                [email, usuarioObjetivo, usuario.username, plataformaKey, ciclo.dias, ciclo.compraISO, finSub]
            );
            asignadosLista.push(email);
        }

        const bloqueCuentas = asignadosLista.length
            ? `\n\n━━━━━━━━━━━━━━━━━━━━\n${construirBloqueCuentasAsignadas(asignadosLista, plataformaKey)}`
            : '';

        return responderResultado(
            `✅ <b>ASIGNACIÓN COMPLETADA (${plat.badge})</b>\n` +
            `- Usuario: <b>@${usuarioObjetivo}</b>\n` +
            `- 📺 Plataforma: <b>${plat.badge}</b>\n` +
            `- Cantidad asignada: <b>${asignadosLista.length} correo(s)</b>\n` +
            `- Compra: <b>${ciclo.compraDMY}</b> | Vence: <b>${ciclo.vencimientoDMY}</b>\n` +
            `- Bloqueados: <b>${bloqueados}</b>` +
            bloqueCuentas
        );
    }

    for (const email of emails) {
        await dbRun(
            `INSERT INTO correos_asignados (email, asignado_a, asignado_por, plataforma, duracion_dias, fecha_compra, fecha_vencimiento, estado, alerta_2dias_enviada, alerta_vencido_enviada)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVO', 0, 0)
             ON CONFLICT(email, asignado_a, plataforma) DO UPDATE SET
                asignado_por = excluded.asignado_por,
                duracion_dias = excluded.duracion_dias,
                fecha_compra = excluded.fecha_compra,
                fecha_vencimiento = excluded.fecha_vencimiento,
                estado = 'ACTIVO',
                alerta_2dias_enviada = 0,
                alerta_vencido_enviada = 0`,
            [email, usuarioObjetivo, usuario.username, plataformaKey, ciclo.dias, ciclo.compraISO, ciclo.vencimientoISO]
        );

        await registrarMovimientoGanancia({
            email,
            asignadoA: usuarioObjetivo,
            registradoPor: usuario.username,
            plataformaKey,
            tipoMovimiento: 'VENTA',
            fechaISO: ciclo.compraISO
        });
    }

    const gananciaTotalOperacion = plat.gananciaUSD * emails.length;

    return responderResultado(
        `✅ <b>ASIGNACIÓN COMPLETADA (${plat.badge})</b>\n` +
        `- Usuario: <b>@${usuarioObjetivo}</b>\n` +
        `- 📺 Plataforma: <b>${plat.badge}</b>\n` +
        `- Cantidad asignada: <b>${emails.length} correo(s)</b>\n` +
        `- 💰 Ganancia registrada: <b>+${fmtUSD(gananciaTotalOperacion)}</b> (${fmtUSD(plat.gananciaUSD)} c/u)\n` +
        `- Compra: <b>${ciclo.compraDMY}</b> | Vence: <b>${ciclo.vencimientoDMY}</b>\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        construirBloqueCuentasAsignadas(emails, plataformaKey)
    );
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
            const plat = PLATAFORMAS[normalizarPlataforma(reg.plataforma)];

            if (dias === 2 && reg.alerta_2dias_enviada === 0) {
                const msgAlerta =
                    `⚠️ <b>CUENTA PRÓXIMA A VENCER (${plat.badge})</b>\n` +
                    `- Usuario: <b>@${reg.asignado_a}</b>\n` +
                    `- Correo: <code>${reg.email}</code>\n` +
                    `- Faltan: <b>2 días</b> (Vence: ${isoADMY(reg.fecha_vencimiento)})\n` +
                    `- Estado: <b>Pendiente de renovación.</b>`;

                await notificarATodosLosDuenos(msgAlerta);
                await dbRun(`UPDATE correos_asignados SET alerta_2dias_enviada = 1 WHERE id = ?`, [reg.id]);
            }

            if (dias < 0 && reg.alerta_vencido_enviada === 0) {
                const msgVencido =
                    `🚨 <b>CUENTA VENCIDA SIN RENOVAR (${plat.badge})</b>\n` +
                    `- Usuario: <b>@${reg.asignado_a}</b>\n` +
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
setTimeout(() => sincronizarHistorialDesdeAsignaciones('SYSTEM').catch(() => {}), 3000);
setInterval(verificarVencimientosYAlertas, 30 * 60 * 1000);

// =========================================================================
// ⚙️ EJECUCIÓN DE CONSULTA DE CÓDIGO (VALIDANDO PERMISOS EN BACKEND)
// =========================================================================
async function ejecutarConsultaBackend(chatId, messageId, fromUser, email, opcionKey, plataformaKey = 'NETFLIX') {
    const username = normalizarUsername(fromUser.username);
    const usuario = await obtenerUsuarioDB(username, fromUser.id);
    const platKey = normalizarPlataforma(plataformaKey);
    const plat = PLATAFORMAS[platKey];

    if (!usuario) {
        return editarMensaje(chatId, messageId, '⛔ No tienes acceso autorizado en OASIS PROSTORE.');
    }

    if (!usuarioPuedeUsarOpcion(usuario.rol, opcionKey)) {
        return editarMensaje(
            chatId,
            messageId,
            '⛔ <b>Permiso denegado:</b> No tienes autorización para usar esta opción.' + pieFinConversacion(),
            tecladoVolverMenu()
        );
    }

    const accesoCorreo = await validarAccesoACorreo(usuario, email, platKey);
    if (!accesoCorreo.permitido) {
        return editarMensaje(chatId, messageId, accesoCorreo.motivo + pieFinConversacion(), tecladoVolverMenu());
    }

    const emailLimpio = email.trim().toLowerCase();
    const correosData = await obtenerCorreosExternos();
    const esCuentaExterna = correosData.map.has(emailLimpio);

    const etiqueta = OPCIONES_CORREO[opcionKey].label;
    await editarMensaje(
        chatId,
        messageId,
        `⏳ <b>Buscando código (${plat.badge})...</b>\n📧 Correo: <code>${email}</code>\n📌 Opción: <b>${etiqueta}</b>`
    );

    const res = esCuentaExterna
        ? await buscarEnApiExterna(emailLimpio, opcionKey)
        : await buscarEnGmailConEspera(email, opcionKey, platKey, 16);
    const resultadoLog = res.success ? (res.code || res.link || 'DETECTADO') : 'SIN_RESULTADO';

    await dbRun(
        `INSERT INTO historial_consultas (username, email_consultado, opcion, resultado) VALUES (?, ?, ?, ?)`,
        [usuario.username, email, `${platKey}:${opcionKey}`, resultadoLog]
    ).catch(() => {});

    if (res.success) {
        let salida =
            `✅ <b>Resultado encontrado (${plat.badge})</b>\n` +
            `📧 Correo: <code>${email}</code>\n` +
            `📌 Opción: <b>${etiqueta}</b>\n\n`;
        if (res.code) salida += `🔑 Código: <code>${res.code}</code>\n`;
        if (res.link) salida += `🔗 Enlace: ${res.link}\n`;
        salida += pieFinConversacion();
        await editarMensaje(chatId, messageId, salida, botonReintentar(opcionKey, email, platKey));
    } else {
        await editarMensaje(
            chatId,
            messageId,
            `⚠️ <b>Sin resultado (${plat.badge})</b>\n📧 Correo: <code>${email}</code>\n📌 Opción: <b>${etiqueta}</b>\n\n${res.error}${pieFinConversacion()}`,
            botonReintentar(opcionKey, email, platKey)
        );
    }
}

// =========================================================================
// 📊 ACCIONES DIRECTAS DE LISTADO Y GANANCIAS (BOTONES Y COMANDOS)
// =========================================================================
async function accionVerGanancias(chatId, editarMsgId = null) {
    const r = await obtenerResumenGanancias();

    const bloqueFechas = r.ultimasFechas.length
        ? `\n\n📆 <b>Últimas fechas con ventas:</b>\n` +
          r.ultimasFechas
              .map(f => `• <b>${isoADMY(f.fecha_iso)}</b>: ${f.cantidad} cta(s) → Venta <b>${fmtUSD(f.venta)}</b> | Ganancia <b>+${fmtUSD(f.ganancia)}</b>`)
              .join('\n')
        : '';

    const texto =
        `💰 <b>REPORTE DE GANANCIAS – OASIS PROSTORE</b>\n\n` +
        `<b>📊 Tarifas por cuenta:</b>\n` +
        `• 🔴 <b>Netflix:</b> Inversión <code>$5.50</code> → Venta <code>$9.00</code> = <b>+$3.50 USD</b> c/u\n` +
        `• 🔵 <b>Disney+:</b> Inversión <code>$5.00</code> → Venta <code>$6.00</code> = <b>+$1.00 USD</b> c/u\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🔴 <b>NETFLIX (${r.netflix.cantidad} vendidas | ${r.netflix.activas} activas)</b>\n` +
        `• Total vendido: <b>${fmtUSD(r.netflix.venta)}</b>\n` +
        `• Total invertido: <b>${fmtUSD(r.netflix.costo)}</b>\n` +
        `• Ganancia neta: <b>+${fmtUSD(r.netflix.ganancia)}</b>\n\n` +
        `🔵 <b>DISNEY+ (${r.disney.cantidad} vendidas | ${r.disney.activas} activas)</b>\n` +
        `• Total vendido: <b>${fmtUSD(r.disney.venta)}</b>\n` +
        `• Total invertido: <b>${fmtUSD(r.disney.costo)}</b>\n` +
        `• Ganancia neta: <b>+${fmtUSD(r.disney.ganancia)}</b>\n\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `🏆 <b>TOTAL GENERAL (${r.totalCuentas} cuentas)</b>\n` +
        `• Ventas totales: <b>${fmtUSD(r.totalVenta)}</b>\n` +
        `• Inversión total: <b>${fmtUSD(r.totalCosto)}</b>\n` +
        `• 💵 <b>GANANCIA NETA TOTAL: +${fmtUSD(r.totalGanancia)}</b>\n\n` +
        `📅 <b>Hoy (${isoADMY(r.hoyISO)}):</b> ${r.hoyCantidad} cta(s) → Venta <b>${fmtUSD(r.hoyVenta)}</b> | Ganancia <b>+${fmtUSD(r.hoyGanancia)}</b>\n` +
        `📆 <b>Últimos 7 días:</b> ${r.semanaCantidad} cta(s) → Venta <b>${fmtUSD(r.semanaVenta)}</b> | Ganancia <b>+${fmtUSD(r.semanaGanancia)}</b>\n` +
        `🗓️ <b>Este mes (${r.mesPrefijo}):</b> ${r.mesCantidad} cta(s) → Venta <b>${fmtUSD(r.mesVenta)}</b> | Ganancia <b>+${fmtUSD(r.mesGanancia)}</b>` +
        bloqueFechas +
        pieFinConversacion();

    const teclado = {
        inline_keyboard: [
            [{ text: '🔄 Recalcular por fechas', callback_data: 'ganancias|sync' }],
            [{ text: '🏠 Volver al menú (/start)', callback_data: 'menu|inicio' }]
        ]
    };

    if (editarMsgId) {
        return editarMensaje(chatId, editarMsgId, texto, teclado);
    }
    return enviarMensaje(chatId, texto, teclado);
}

async function accionVerCuentas(chatId, usuario, filtroUser = '') {
    const limpio = normalizarUsername(filtroUser);
    const rows = limpio
        ? await dbAll(`SELECT * FROM correos_asignados WHERE LOWER(asignado_a) = ? ORDER BY plataforma ASC, fecha_vencimiento ASC`, [limpio])
        : await dbAll(`SELECT * FROM correos_asignados ORDER BY plataforma ASC, fecha_vencimiento ASC`);

    if (!rows.length) {
        return enviarMensaje(
            chatId,
            (limpio ? `📭 @${limpio} no tiene correos asignados.` : '📭 No hay correos asignados aún.') + pieFinConversacion(),
            tecladoVolverMenu()
        );
    }

    const netflixRows = rows.filter(r => normalizarPlataforma(r.plataforma) === 'NETFLIX');
    const disneyRows = rows.filter(r => normalizarPlataforma(r.plataforma) === 'DISNEY');

    const formatearFila = r => {
        const dias = calcularDiasRestantes(r.fecha_vencimiento);
        const estadoTxt = dias < 0 ? '🔴 VENCIDA' : dias <= 2 ? `⚠️ Vence en ${dias}d` : `🟢 ${dias}d`;
        return `• <code>${r.email}</code> → <b>@${r.asignado_a}</b> | <b>${isoADMY(r.fecha_vencimiento)}</b> (${estadoTxt})`;
    };

    const lineas = [];
    lineas.push(`<b>🔴 NETFLIX (${netflixRows.length}):</b>`);
    if (netflixRows.length) lineas.push(...netflixRows.map(formatearFila));
    else lineas.push('<i>Sin cuentas registradas.</i>');

    lineas.push(`\n<b>🔵 DISNEY+ (${disneyRows.length}):</b>`);
    if (disneyRows.length) lineas.push(...disneyRows.map(formatearFila));
    else lineas.push('<i>Sin cuentas registradas.</i>');

    const titulo = limpio
        ? `📋 <b>CUENTAS DE @${limpio} (${rows.length}):</b>`
        : `📋 <b>TODAS LAS CUENTAS ASIGNADAS (${rows.length}):</b>`;

    return enviarMensajeLargo(chatId, titulo, lineas, pieFinConversacion().trim(), tecladoVolverMenu());
}

async function accionVerUsuarios(chatId) {
    const rows = await dbAll(`SELECT username, rol, creado_por, activo FROM usuarios ORDER BY id ASC`);
    const lineas = rows.map(r =>
        `• <b>@${r.username}</b> | Rol: <code>${r.rol}</code> | Por: @${r.creado_por || 'SYSTEM'} | ${r.activo ? '✅' : '🚫'}`
    );
    return enviarMensajeLargo(chatId, `👥 <b>Usuarios del sistema (${rows.length}):</b>`, lineas, pieFinConversacion().trim(), tecladoVolverMenu());
}

async function accionVerMisClientes(chatId, usuario) {
    const rows = await dbAll(
        `SELECT username, activo FROM usuarios WHERE LOWER(creado_por) = ? AND rol = 'CLIENT'`,
        [usuario.username]
    );
    if (!rows.length) {
        return enviarMensaje(chatId, '📭 Aún no has creado clientes.' + pieFinConversacion(), tecladoVolverMenu());
    }
    const lineas = rows.map(r => `• <b>@${r.username}</b> (${r.activo ? 'Activo' : 'Inactivo'})`);
    return enviarMensajeLargo(chatId, `👥 <b>Tus clientes creados (${rows.length}):</b>`, lineas, pieFinConversacion().trim(), tecladoVolverMenu());
}

async function accionVerMisCorreos(chatId, usuario) {
    const rows = await dbAll(
        `SELECT * FROM correos_asignados WHERE LOWER(asignado_a) = ? ORDER BY plataforma ASC, fecha_vencimiento ASC`,
        [usuario.username]
    );
    if (!rows.length) {
        return enviarMensaje(chatId, '📭 No tienes correos asignados actualmente.' + pieFinConversacion(), tecladoVolverMenu());
    }

    const netflixRows = rows.filter(r => normalizarPlataforma(r.plataforma) === 'NETFLIX');
    const disneyRows = rows.filter(r => normalizarPlataforma(r.plataforma) === 'DISNEY');

    const fmt = r => {
        const dias = calcularDiasRestantes(r.fecha_vencimiento);
        const estado = dias < 0 ? '🔴 Vencido' : `🟢 ${dias} días restantes`;
        return `• <code>${r.email}</code> | Vence: <b>${isoADMY(r.fecha_vencimiento)}</b> (${estado})`;
    };

    const lineas = [];
    lineas.push(`<b>🔴 NETFLIX (${netflixRows.length}):</b>`);
    if (netflixRows.length) lineas.push(...netflixRows.map(fmt));
    else lineas.push('<i>Sin correos de Netflix.</i>');

    lineas.push(`\n<b>🔵 DISNEY+ (${disneyRows.length}):</b>`);
    if (disneyRows.length) lineas.push(...disneyRows.map(fmt));
    else lineas.push('<i>Sin correos de Disney+.</i>');

    return enviarMensajeLargo(chatId, `📬 <b>Tus correos autorizados (${rows.length}):</b>`, lineas, pieFinConversacion().trim(), tecladoVolverMenu());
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
    const cmd = (primerEspacio === -1 ? texto : texto.slice(0, primerEspacio)).toLowerCase().split('@')[0];
    const restoTexto = primerEspacio === -1 ? '' : texto.slice(primerEspacio + 1).trim();
    const partes = texto.split(/\s+/);

    const usuario = await obtenerUsuarioDB(username, fromUser.id);
    if (!usuario) {
        if (!username) {
            return enviarMensaje(chatId, '⚠️ Debes tener un <b>@usuario</b> configurado en Telegram para acceder.');
        }
        return enviarMensaje(chatId, `⛔ Acceso denegado para <b>@${username}</b>. Solicita alta al administrador.`);
    }

    const sesKey = claveSesion(chatId, fromUser.id);

    if (cmd === '/start' || cmd === '/ayuda' || cmd === '/panel') {
        sesionesChat.delete(sesKey);
        const menu = construirMenuPrincipal(usuario);
        return enviarMensaje(chatId, menu.texto, menu.teclado);
    }

    const sesionActiva = sesionesChat.get(sesKey);
    if (sesionActiva && !cmd.startsWith('/')) {
        if (sesionActiva.tipo === 'CREAR_CLIENTE') {
            const objetivo = normalizarUsername(texto);
            if (!objetivo || !/^[a-z0-9_]{3,32}$/.test(objetivo)) {
                return enviarMensaje(chatId, '⚠️ Envíame un <b>@usuario</b> válido (ej. <code>@nicolita2112</code>):', tecladoCancelarFlujo());
            }
            if (esDuenoPorNombre(objetivo)) {
                sesionesChat.delete(sesKey);
                return enviarMensaje(chatId, '⚠️ No puedes modificar un usuario Dueño.' + pieFinConversacion(), tecladoVolverMenu());
            }
            const existente = await dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ?`, [objetivo]);
            if (existente && existente.rol === 'SUBADMIN') {
                sesionesChat.delete(sesKey);
                return enviarMensaje(chatId, '⚠️ Ese usuario ya es Segundo Administrador.' + pieFinConversacion(), tecladoVolverMenu());
            }
            if (existente && usuario.rol === 'SUBADMIN' && existente.creado_por !== usuario.username && existente.activo === 1) {
                sesionesChat.delete(sesKey);
                return enviarMensaje(chatId, '⛔ Ese cliente pertenece a otro administrador.' + pieFinConversacion(), tecladoVolverMenu());
            }

            await dbRun(
                `INSERT INTO usuarios (username, rol, creado_por, activo)
                 VALUES (?, 'CLIENT', ?, 1)
                 ON CONFLICT(username) DO UPDATE SET rol = 'CLIENT', creado_por = ?, activo = 1`,
                [objetivo, usuario.username, usuario.username]
            );
            sesionesChat.delete(sesKey);
            return enviarMensaje(chatId, `✅ <b>Cliente @${objetivo} creado correctamente, Jefe.</b>` + pieFinConversacion(), tecladoVolverMenu());
        }

        if (sesionActiva.tipo === 'CREAR_SUBADMIN') {
            const objetivo = normalizarUsername(texto);
            if (!objetivo || !/^[a-z0-9_]{3,32}$/.test(objetivo)) {
                return enviarMensaje(chatId, '⚠️ Envíame un <b>@usuario</b> válido:', tecladoCancelarFlujo());
            }
            if (esDuenoPorNombre(objetivo)) {
                sesionesChat.delete(sesKey);
                return enviarMensaje(chatId, '⚠️ Ese usuario ya es Dueño.' + pieFinConversacion(), tecladoVolverMenu());
            }
            await dbRun(
                `INSERT INTO usuarios (username, rol, creado_por, activo)
                 VALUES (?, 'SUBADMIN', ?, 1)
                 ON CONFLICT(username) DO UPDATE SET rol = 'SUBADMIN', creado_por = ?, activo = 1`,
                [objetivo, usuario.username, usuario.username]
            );
            sesionesChat.delete(sesKey);
            return enviarMensaje(chatId, `✅ <b>Segundo administrador @${objetivo} creado correctamente, Jefe.</b>` + pieFinConversacion(), tecladoVolverMenu());
        }

        if (sesionActiva.tipo === 'ELIMINAR_USUARIO' || sesionActiva.tipo === 'ELIMINAR_CLIENTE') {
            const objetivo = normalizarUsername(texto);
            if (!objetivo || esDuenoPorNombre(objetivo)) {
                sesionesChat.delete(sesKey);
                return enviarMensaje(chatId, '⚠️ Usuario inválido o protegido.' + pieFinConversacion(), tecladoVolverMenu());
            }
            if (sesionActiva.tipo === 'ELIMINAR_CLIENTE') {
                const cliente = await dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ? AND rol = 'CLIENT'`, [objetivo]);
                if (!cliente) {
                    sesionesChat.delete(sesKey);
                    return enviarMensaje(chatId, '⚠️ Cliente no encontrado.' + pieFinConversacion(), tecladoVolverMenu());
                }
                if (usuario.rol === 'SUBADMIN' && cliente.creado_por !== usuario.username) {
                    sesionesChat.delete(sesKey);
                    return enviarMensaje(chatId, '⛔ Solo puedes eliminar los clientes que tú creaste.' + pieFinConversacion(), tecladoVolverMenu());
                }
            }
            await dbRun(`UPDATE usuarios SET activo = 0 WHERE LOWER(username) = ?`, [objetivo]);
            sesionesChat.delete(sesKey);
            return enviarMensaje(chatId, `🚫 <b>Usuario @${objetivo} desactivado correctamente.</b>` + pieFinConversacion(), tecladoVolverMenu());
        }

        if (sesionActiva.tipo === 'ASIGNAR') {
            if (sesionActiva.paso === 'ESPERANDO_CORREO') {
                const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(texto);
                if (!emails.length) {
                    return enviarMensaje(chatId, '📧 Envíame un <b>correo válido</b> (ej. <code>ejemplo@gmail.com</code>):', tecladoCancelarFlujo());
                }
                sesionActiva.emails = emails;
                if (usuarioObjetivo) {
                    sesionActiva.usuarioObjetivo = usuarioObjetivo;
                    sesionActiva.paso = 'ESPERANDO_PLATAFORMA';
                    sesionesChat.set(sesKey, sesionActiva);
                    return enviarMensaje(
                        chatId,
                        `✅ Correo: <code>${emails.join(', ')}</code>\n✅ Usuario: <b>@${usuarioObjetivo}</b>\n\n<b>Selecciona la plataforma:</b>`,
                        construirTecladoPlataformasAsignar()
                    );
                }

                sesionActiva.paso = 'ESPERANDO_USUARIO';
                sesionesChat.set(sesKey, sesionActiva);
                return enviarMensaje(chatId, `✅ Correo: <code>${emails.join(', ')}</code>\n\n👤 Ahora envíame el <b>@usuario</b> al que se le asignará:`, tecladoCancelarFlujo());
            }

            if (sesionActiva.paso === 'ESPERANDO_USUARIO') {
                const { usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(texto);
                if (!usuarioObjetivo) {
                    return enviarMensaje(chatId, '👤 Envíame un <b>@usuario</b> válido:', tecladoCancelarFlujo());
                }
                sesionActiva.usuarioObjetivo = usuarioObjetivo;
                sesionActiva.paso = 'ESPERANDO_PLATAFORMA';
                sesionesChat.set(sesKey, sesionActiva);
                return enviarMensaje(
                    chatId,
                    `✅ Correo: <code>${sesionActiva.emails.join(', ')}</code>\n✅ Usuario: <b>@${usuarioObjetivo}</b>\n\n<b>Selecciona la plataforma:</b>`,
                    construirTecladoPlataformasAsignar()
                );
            }

            if (sesionActiva.paso === 'ESPERANDO_DURACION') {
                const matchDias = texto.match(/\d{1,3}/);
                const dias = matchDias ? parseInt(matchDias[0], 10) : NaN;
                if (!dias || dias < 1 || dias > 365) {
                    return enviarMensaje(chatId, '📅 Ingresa una duración válida entre <b>1</b> y <b>365</b> días:', tecladoCancelarFlujo());
                }
                sesionActiva.duracionDias = dias;
                sesionActiva.paso = 'ESPERANDO_CONFIRMACION';
                sesionesChat.set(sesKey, sesionActiva);
                return mostrarResumenConfirmacion(chatId, sesionActiva);
            }
        }

        if (sesionActiva.tipo === 'RENOVAR') {
            if (sesionActiva.paso === 'ESPERANDO_USUARIO') {
                const { usuarioObjetivo, emails } = extraerEmailsYUsuarioObjetivo(texto);
                if (!usuarioObjetivo) {
                    return enviarMensaje(chatId, '👤 Envíame el <b>@usuario</b> dueño de la cuenta:', tecladoCancelarFlujo());
                }
                sesionActiva.usuarioObjetivo = usuarioObjetivo;
                if (emails.length) {
                    sesionActiva.emails = emails;
                } else {
                    sesionActiva.paso = 'ESPERANDO_CORREO';
                    sesionesChat.set(sesKey, sesionActiva);
                    return enviarMensaje(chatId, `✅ Usuario: <b>@${usuarioObjetivo}</b>\n\n📧 Ahora envíame el <b>correo</b> a renovar:`, tecladoCancelarFlujo());
                }
            } else if (sesionActiva.paso === 'ESPERANDO_CORREO') {
                const { emails } = extraerEmailsYUsuarioObjetivo(texto);
                if (!emails.length) {
                    return enviarMensaje(chatId, '📧 Envíame un <b>correo válido</b>:', tecladoCancelarFlujo());
                }
                sesionActiva.emails = emails;
            }

            let renovados = 0;
            let gananciaRenov = 0;
            for (const email of sesionActiva.emails) {
                const actual = await dbGet(
                    `SELECT duracion_dias, plataforma FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ? ORDER BY id DESC LIMIT 1`,
                    [email, sesionActiva.usuarioObjetivo]
                );
                const ciclo = calcularCicloDias(actual ? actual.duracion_dias : 30);
                const resUpd = await dbRun(
                    `UPDATE correos_asignados
                     SET fecha_compra = ?, fecha_vencimiento = ?, estado = 'ACTIVO', alerta_2dias_enviada = 0, alerta_vencido_enviada = 0
                     WHERE LOWER(email) = ? AND LOWER(asignado_a) = ?`,
                    [ciclo.compraISO, ciclo.vencimientoISO, email, sesionActiva.usuarioObjetivo]
                );
                if (resUpd.changes > 0) {
                    renovados++;
                    const plat = await registrarMovimientoGanancia({
                        email,
                        asignadoA: sesionActiva.usuarioObjetivo,
                        registradoPor: usuario.username,
                        plataformaKey: actual ? actual.plataforma : 'NETFLIX',
                        tipoMovimiento: 'RENOVACION',
                        fechaISO: ciclo.compraISO
                    });
                    gananciaRenov += plat.gananciaUSD;
                }
            }

            sesionesChat.delete(sesKey);
            const cicloRef = calcularCicloDias(30);
            return enviarMensaje(
                chatId,
                `🔄 <b>RENOVACIÓN COMPLETADA</b>\n- Usuario: <b>@${sesionActiva.usuarioObjetivo}</b>\n- Renovados: <b>${renovados}</b>\n- 💰 Ganancia registrada: <b>+${fmtUSD(gananciaRenov)}</b>\n- Nuevo vencimiento: <b>${cicloRef.vencimientoDMY}</b>` + pieFinConversacion(),
                tecladoVolverMenu()
            );
        }

        if (sesionActiva.tipo === 'QUITAR') {
            if (sesionActiva.paso === 'ESPERANDO_USUARIO') {
                const { usuarioObjetivo, emails } = extraerEmailsYUsuarioObjetivo(texto);
                if (!usuarioObjetivo) {
                    return enviarMensaje(chatId, '👤 Envíame el <b>@usuario</b> al que le quitarás el correo:', tecladoCancelarFlujo());
                }
                if (usuario.rol === 'SUBADMIN') {
                    const cliente = await dbGet(
                        `SELECT id FROM usuarios WHERE LOWER(username) = ? AND rol = 'CLIENT' AND LOWER(creado_por) = ?`,
                        [usuarioObjetivo, usuario.username]
                    );
                    if (!cliente) {
                        sesionesChat.delete(sesKey);
                        return enviarMensaje(chatId, '⛔ Solo puedes quitar correos a clientes creados por ti.' + pieFinConversacion(), tecladoVolverMenu());
                    }
                }
                sesionActiva.usuarioObjetivo = usuarioObjetivo;
                if (emails.length) {
                    sesionActiva.emails = emails;
                } else {
                    sesionActiva.paso = 'ESPERANDO_CORREO';
                    sesionesChat.set(sesKey, sesionActiva);
                    return enviarMensaje(chatId, `✅ Usuario: <b>@${usuarioObjetivo}</b>\n\n📧 Ahora envíame el <b>correo</b> que deseas quitar:`, tecladoCancelarFlujo());
                }
            } else if (sesionActiva.paso === 'ESPERANDO_CORREO') {
                const { emails } = extraerEmailsYUsuarioObjetivo(texto);
                if (!emails.length) {
                    return enviarMensaje(chatId, '📧 Envíame un <b>correo válido</b>:', tecladoCancelarFlujo());
                }
                sesionActiva.emails = emails;
            }

            let eliminados = 0;
            for (const email of sesionActiva.emails) {
                const delRes = await dbRun(
                    `DELETE FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ?`,
                    [email, sesionActiva.usuarioObjetivo]
                );
                if (delRes.changes > 0) eliminados++;
            }

            sesionesChat.delete(sesKey);
            return enviarMensaje(chatId, `🗑️ <b>CORREOS RETIRADOS</b>\n- Usuario: <b>@${sesionActiva.usuarioObjetivo}</b>\n- Eliminados: <b>${eliminados}</b>` + pieFinConversacion(), tecladoVolverMenu());
        }
    }

    if (cmd === '/ganancias') {
        if (usuario.rol !== 'OWNER') return enviarMensaje(chatId, '⛔ Solo el Dueño puede consultar las ganancias.');
        return accionVerGanancias(chatId);
    }

    if (cmd === '/crear_subadmin') {
        if (usuario.rol !== 'OWNER') return enviarMensaje(chatId, '⛔ Solo el Dueño puede crear subadmins.');
        const objetivo = normalizarUsername(partes[1]);
        if (!objetivo) {
            sesionesChat.set(sesKey, { tipo: 'CREAR_SUBADMIN' });
            return enviarMensaje(chatId, '🛡️ Envíame el <b>@usuario</b> del nuevo segundo administrador:', tecladoCancelarFlujo());
        }
        if (esDuenoPorNombre(objetivo)) return enviarMensaje(chatId, '⚠️ Ese usuario ya es Dueño.');
        await dbRun(
            `INSERT INTO usuarios (username, rol, creado_por, activo)
             VALUES (?, 'SUBADMIN', ?, 1)
             ON CONFLICT(username) DO UPDATE SET rol = 'SUBADMIN', creado_por = ?, activo = 1`,
            [objetivo, usuario.username, usuario.username]
        );
        return enviarMensaje(chatId, `✅ Segundo administrador <b>@${objetivo}</b> creado correctamente, Jefe.` + pieFinConversacion(), tecladoVolverMenu());
    }

    if (cmd === '/crear_cliente') {
        if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') {
            return enviarMensaje(chatId, '⛔ No tienes permiso para crear clientes.');
        }
        const objetivo = normalizarUsername(partes[1]);
        if (!objetivo) {
            sesionesChat.set(sesKey, { tipo: 'CREAR_CLIENTE' });
            return enviarMensaje(chatId, '👤 Envíame el <b>@usuario</b> del cliente que deseas crear:', tecladoCancelarFlujo());
        }
        if (esDuenoPorNombre(objetivo)) return enviarMensaje(chatId, '⚠️ No puedes modificar un usuario Dueño.');
        await dbRun(
            `INSERT INTO usuarios (username, rol, creado_por, activo)
             VALUES (?, 'CLIENT', ?, 1)
             ON CONFLICT(username) DO UPDATE SET rol = 'CLIENT', creado_por = ?, activo = 1`,
            [objetivo, usuario.username, usuario.username]
        );
        return enviarMensaje(chatId, `✅ Cliente <b>@${objetivo}</b> creado correctamente, Jefe.` + pieFinConversacion(), tecladoVolverMenu());
    }

    if (cmd === '/eliminar_usuario') {
        if (usuario.rol !== 'OWNER') return enviarMensaje(chatId, '⛔ Solo el Dueño puede desactivar usuarios.');
        const objetivo = normalizarUsername(partes[1]);
        if (!objetivo) {
            sesionesChat.set(sesKey, { tipo: 'ELIMINAR_USUARIO' });
            return enviarMensaje(chatId, '🚫 Envíame el <b>@usuario</b> que deseas desactivar:', tecladoCancelarFlujo());
        }
        if (esDuenoPorNombre(objetivo)) return enviarMensaje(chatId, '⚠️ No puedes eliminar a un Dueño.');
        await dbRun(`UPDATE usuarios SET activo = 0 WHERE LOWER(username) = ?`, [objetivo]);
        return enviarMensaje(chatId, `🚫 Usuario <b>@${objetivo}</b> desactivado.` + pieFinConversacion(), tecladoVolverMenu());
    }

    if (cmd === '/eliminar_cliente') {
        if (usuario.rol !== 'SUBADMIN' && usuario.rol !== 'OWNER') return enviarMensaje(chatId, '⛔ No tienes permiso.');
        const objetivo = normalizarUsername(partes[1]);
        if (!objetivo) {
            sesionesChat.set(sesKey, { tipo: 'ELIMINAR_CLIENTE' });
            return enviarMensaje(chatId, '🚫 Envíame el <b>@usuario</b> de tu cliente a desactivar:', tecladoCancelarFlujo());
        }
        const cliente = await dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ? AND rol = 'CLIENT'`, [objetivo]);
        if (!cliente) return enviarMensaje(chatId, '⚠️ Cliente no encontrado.');
        if (usuario.rol === 'SUBADMIN' && cliente.creado_por !== usuario.username) {
            return enviarMensaje(chatId, '⛔ Solo puedes eliminar los clientes que tú creaste.');
        }
        await dbRun(`UPDATE usuarios SET activo = 0 WHERE id = ?`, [cliente.id]);
        return enviarMensaje(chatId, `🚫 Cliente <b>@${objetivo}</b> desactivado.` + pieFinConversacion(), tecladoVolverMenu());
    }

    if (cmd === '/asignar') {
        if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') {
            return enviarMensaje(chatId, '⛔ No tienes permiso para asignar correos.');
        }
        return iniciarFlujoAsignar(chatId, fromUser, usuario, restoTexto);
    }

    if (cmd === '/renovar') {
        if (usuario.rol !== 'OWNER') return enviarMensaje(chatId, '⛔ Solo el Dueño puede renovar cuentas.');
        const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(restoTexto);
        if (!emails.length || !usuarioObjetivo) {
            sesionesChat.set(sesKey, { tipo: 'RENOVAR', paso: 'ESPERANDO_USUARIO', usuarioObjetivo: null, emails: [] });
            return enviarMensaje(chatId, '🔄 Envíame el <b>@usuario</b> al que le renovarás la cuenta:', tecladoCancelarFlujo());
        }
        let renovados = 0;
        let gananciaRenov = 0;
        for (const email of emails) {
            const actual = await dbGet(
                `SELECT duracion_dias, plataforma FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ? ORDER BY id DESC LIMIT 1`,
                [email, usuarioObjetivo]
            );
            const ciclo = calcularCicloDias(actual ? actual.duracion_dias : 30);
            const resUpd = await dbRun(
                `UPDATE correos_asignados
                 SET fecha_compra = ?, fecha_vencimiento = ?, estado = 'ACTIVO', alerta_2dias_enviada = 0, alerta_vencido_enviada = 0
                 WHERE LOWER(email) = ? AND LOWER(asignado_a) = ?`,
                [ciclo.compraISO, ciclo.vencimientoISO, email, usuarioObjetivo]
            );
            if (resUpd.changes > 0) {
                renovados++;
                const plat = await registrarMovimientoGanancia({
                    email,
                    asignadoA: usuarioObjetivo,
                    registradoPor: usuario.username,
                    plataformaKey: actual ? actual.plataforma : 'NETFLIX',
                    tipoMovimiento: 'RENOVACION',
                    fechaISO: ciclo.compraISO
                });
                gananciaRenov += plat.gananciaUSD;
            }
        }
        const cicloRef = calcularCicloDias(30);
        return enviarMensaje(
            chatId,
            `🔄 <b>RENOVACIÓN COMPLETADA</b>\n- Usuario: <b>@${usuarioObjetivo}</b>\n- Renovados: <b>${renovados}</b>\n- 💰 Ganancia registrada: <b>+${fmtUSD(gananciaRenov)}</b>\n- Nuevo vencimiento: <b>${cicloRef.vencimientoDMY}</b>` + pieFinConversacion(),
            tecladoVolverMenu()
        );
    }

    if (cmd === '/quitar') {
        if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') {
            return enviarMensaje(chatId, '⛔ No tienes permiso para quitar correos.');
        }
        const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(restoTexto);
        if (!emails.length || !usuarioObjetivo) {
            sesionesChat.set(sesKey, { tipo: 'QUITAR', paso: 'ESPERANDO_USUARIO', usuarioObjetivo: null, emails: [] });
            return enviarMensaje(chatId, '🗑️ Envíame el <b>@usuario</b> al que le quitarás el correo:', tecladoCancelarFlujo());
        }
        let eliminados = 0;
        for (const email of emails) {
            const delRes = await dbRun(
                `DELETE FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ?`,
                [email, usuarioObjetivo]
            );
            if (delRes.changes > 0) eliminados++;
        }
        return enviarMensaje(chatId, `🗑️ <b>CORREOS RETIRADOS</b>\n- Usuario: <b>@${usuarioObjetivo}</b>\n- Eliminados: <b>${eliminados}</b>` + pieFinConversacion(), tecladoVolverMenu());
    }

    if (cmd === '/usuarios') {
        if (usuario.rol !== 'OWNER') return enviarMensaje(chatId, '⛔ Solo el Dueño puede ver todos los usuarios.');
        return accionVerUsuarios(chatId);
    }

    if (cmd === '/cuentas') {
        if (usuario.rol !== 'OWNER') return enviarMensaje(chatId, '⛔ Solo el Dueño puede ver todas las cuentas asignadas.');
        return accionVerCuentas(chatId, usuario, partes[1] || '');
    }

    if (cmd === '/mis_clientes') {
        if (usuario.rol !== 'SUBADMIN' && usuario.rol !== 'OWNER') return enviarMensaje(chatId, '⛔ No tienes permiso.');
        return accionVerMisClientes(chatId, usuario);
    }

    if (cmd === '/mis_correos') {
        return accionVerMisCorreos(chatId, usuario);
    }

    const matchEmail = texto.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    if (matchEmail) {
        const email = matchEmail[0].toLowerCase();

        const acceso = await validarAccesoACorreo(usuario, email);
        if (!acceso.permitido) {
            return enviarMensaje(chatId, acceso.motivo + pieFinConversacion(), tecladoVolverMenu());
        }

        const plat = PLATAFORMAS[normalizarPlataforma(acceso.plataforma)];
        let infoVigencia = `\n📺 Plataforma: <b>${plat.badge}</b>`;
        if (acceso.registro) {
            const diasTxt = (typeof acceso.diasRestantes === 'number' && !Number.isNaN(acceso.diasRestantes))
                ? ` (${acceso.diasRestantes} días restantes)`
                : '';
            infoVigencia += `\n📅 Vence: <b>${isoADMY(acceso.registro.fecha_vencimiento)}</b>${diasTxt}`;
        }

        return enviarMensaje(
            chatId,
            `📧 Correo autorizado: <code>${email}</code>${infoVigencia}\n\nSelecciona la opción que deseas consultar:`,
            construirTecladoOpciones(usuario.rol, email, plat.key)
        );
    }

    return enviarMensaje(
        chatId,
        '✉️ Envía un <b>correo autorizado</b> para consultar tu código o presiona /start para abrir todas las opciones.',
        tecladoVolverMenu()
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

    const sesKey = claveSesion(chatId, fromUser.id);

    if (cb.data === 'ganancias|sync') {
        if (usuario.rol !== 'OWNER') return responderCallback(cb.id, 'Solo Dueño.', true);
        const importadas = await sincronizarHistorialDesdeAsignaciones(usuario.username);
        await responderCallback(cb.id, `Sincronizadas: ${importadas} cuenta(s).`, true);
        return accionVerGanancias(chatId, messageId);
    }

    if (cb.data === 'flujo_cancel' || cb.data === 'asig_cancel') {
        sesionesChat.delete(sesKey);
        await responderCallback(cb.id, 'Operación cancelada.');
        return editarMensaje(chatId, messageId, '❌ <b>Operación cancelada.</b>' + pieFinConversacion(), tecladoVolverMenu());
    }

    if (cb.data.startsWith('menu|')) {
        const accion = cb.data.split('|')[1];
        sesionesChat.delete(sesKey);

        if (accion === 'inicio') {
            await responderCallback(cb.id);
            const menu = construirMenuPrincipal(usuario);
            return editarMensaje(chatId, messageId, menu.texto, menu.teclado);
        }
        if (accion === 'ganancias') {
            if (usuario.rol !== 'OWNER') return responderCallback(cb.id, 'Solo Dueño.', true);
            await responderCallback(cb.id, 'Calculando por fechas...');
            return accionVerGanancias(chatId, messageId);
        }
        if (accion === 'crear_cliente') {
            if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') return responderCallback(cb.id, 'Sin permiso.', true);
            sesionesChat.set(sesKey, { tipo: 'CREAR_CLIENTE' });
            await responderCallback(cb.id);
            return editarMensaje(chatId, messageId, '➕ <b>CREAR CLIENTE</b>\n\nEnvíame el <b>@usuario</b> del cliente que deseas crear:', tecladoCancelarFlujo());
        }
        if (accion === 'crear_subadmin') {
            if (usuario.rol !== 'OWNER') return responderCallback(cb.id, 'Solo Dueño.', true);
            sesionesChat.set(sesKey, { tipo: 'CREAR_SUBADMIN' });
            await responderCallback(cb.id);
            return editarMensaje(chatId, messageId, '🛡️ <b>CREAR SEGUNDO ADMINISTRADOR</b>\n\nEnvíame el <b>@usuario</b> del subadmin:', tecladoCancelarFlujo());
        }
        if (accion === 'eliminar_usuario') {
            if (usuario.rol !== 'OWNER') return responderCallback(cb.id, 'Solo Dueño.', true);
            sesionesChat.set(sesKey, { tipo: 'ELIMINAR_USUARIO' });
            await responderCallback(cb.id);
            return editarMensaje(chatId, messageId, '🚫 <b>DESACTIVAR USUARIO</b>\n\nEnvíame el <b>@usuario</b> que deseas desactivar:', tecladoCancelarFlujo());
        }
        if (accion === 'eliminar_cliente') {
            if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') return responderCallback(cb.id, 'Sin permiso.', true);
            sesionesChat.set(sesKey, { tipo: 'ELIMINAR_CLIENTE' });
            await responderCallback(cb.id);
            return editarMensaje(chatId, messageId, '🚫 <b>DESACTIVAR CLIENTE</b>\n\nEnvíame el <b>@usuario</b> de tu cliente:', tecladoCancelarFlujo());
        }
        if (accion === 'asignar') {
            if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') return responderCallback(cb.id, 'Sin permiso.', true);
            await responderCallback(cb.id);
            return iniciarFlujoAsignar(chatId, fromUser, usuario, '', messageId);
        }
        if (accion === 'renovar') {
            if (usuario.rol !== 'OWNER') return responderCallback(cb.id, 'Solo Dueño.', true);
            sesionesChat.set(sesKey, { tipo: 'RENOVAR', paso: 'ESPERANDO_USUARIO', usuarioObjetivo: null, emails: [] });
            await responderCallback(cb.id);
            return editarMensaje(chatId, messageId, '🔄 <b>RENOVAR CUENTA</b>\n\nEnvíame el <b>@usuario</b> dueño de la cuenta a renovar:', tecladoCancelarFlujo());
        }
        if (accion === 'quitar') {
            if (usuario.rol !== 'OWNER' && usuario.rol !== 'SUBADMIN') return responderCallback(cb.id, 'Sin permiso.', true);
            sesionesChat.set(sesKey, { tipo: 'QUITAR', paso: 'ESPERANDO_USUARIO', usuarioObjetivo: null, emails: [] });
            await responderCallback(cb.id);
            return editarMensaje(chatId, messageId, '🗑️ <b>QUITAR CORREO</b>\n\nEnvíame el <b>@usuario</b> al que le quitarás el correo:', tecladoCancelarFlujo());
        }
        if (accion === 'cuentas') {
            if (usuario.rol !== 'OWNER') return responderCallback(cb.id, 'Solo Dueño.', true);
            await responderCallback(cb.id);
            return accionVerCuentas(chatId, usuario);
        }
        if (accion === 'usuarios') {
            if (usuario.rol !== 'OWNER') return responderCallback(cb.id, 'Solo Dueño.', true);
            await responderCallback(cb.id);
            return accionVerUsuarios(chatId);
        }
        if (accion === 'mis_clientes') {
            await responderCallback(cb.id);
            return accionVerMisClientes(chatId, usuario);
        }
        if (accion === 'mis_correos') {
            await responderCallback(cb.id);
            return accionVerMisCorreos(chatId, usuario);
        }
    }

    if (cb.data.startsWith('asig_plat|')) {
        const platKey = normalizarPlataforma(cb.data.split('|')[1]);
        let sesion = sesionesChat.get(sesKey);
        if (!sesion || !sesion.emails || !sesion.emails.length) {
            const extraida = extraerSesionDesdeTextoResumen(cb.message.text || '');
            if (extraida) sesion = extraida;
        }
        if (!sesion || !sesion.emails || !sesion.emails.length) {
            return responderCallback(cb.id, 'Sesión expirada. Presiona /start.', true);
        }

        sesion.tipo = 'ASIGNAR';
        sesion.plataforma = platKey;
        sesion.paso = 'ESPERANDO_DURACION';
        sesionesChat.set(sesKey, sesion);

        await responderCallback(cb.id, `Plataforma: ${PLATAFORMAS[platKey].nombre}`);
        return editarMensaje(
            chatId,
            messageId,
            `✅ Correo: <code>${sesion.emails.join(', ')}</code>\n✅ Usuario: <b>@${sesion.usuarioObjetivo}</b>\n✅ Plataforma: <b>${PLATAFORMAS[platKey].badge}</b>\n\n📅 Escribe la <b>cantidad de días</b> (por ejemplo: <code>30</code>):`,
            tecladoCancelarFlujo()
        );
    }

    if (cb.data === 'asig_confirm') {
        let sesion = sesionesChat.get(sesKey);
        if (!sesion || !sesion.emails || !sesion.emails.length || !sesion.usuarioObjetivo || !sesion.plataforma) {
            sesion = extraerSesionDesdeTextoResumen(cb.message.text || '');
        }
        if (!sesion || !sesion.emails || !sesion.emails.length || !sesion.usuarioObjetivo || !sesion.plataforma) {
            return responderCallback(cb.id, 'Datos incompletos. Presiona /start.', true);
        }

        sesionesChat.delete(sesKey);
        await responderCallback(cb.id, 'Guardando asignación...');
        await guardarAsignacionConfirmada(chatId, usuario, sesion, messageId);
        return;
    }

    const partesCb = cb.data.split('|');
    if (partesCb[0] === 'op') {
        let plataformaKey = 'NETFLIX';
        let opcionKey = null;
        let email = null;

        if (partesCb.length >= 4 && PLATAFORMAS[partesCb[1]]) {
            plataformaKey = partesCb[1];
            opcionKey = partesCb[2];
            email = partesCb.slice(3).join('|');
        } else {
            opcionKey = partesCb[1];
            email = partesCb.slice(2).join('|');
        }

        if (OPCIONES_CORREO[opcionKey] && email) {
            if (!usuarioPuedeUsarOpcion(usuario.rol, opcionKey)) {
                return responderCallback(cb.id, '⛔ Opción bloqueada para tu rol.', true);
            }

            const acceso = await validarAccesoACorreo(usuario, email, plataformaKey);
            if (!acceso.permitido) {
                return responderCallback(cb.id, '⛔ Correo no autorizado o vencido.', true);
            }

            await responderCallback(cb.id, 'Buscando...');
            await ejecutarConsultaBackend(chatId, messageId, fromUser, email, opcionKey, plataformaKey);
        }
    }
}

// =========================================================================
// 🔄 INICIO DEL BOT (LONG POLLING + CANAL EN TIEMPO REAL)
// =========================================================================
async function iniciarPolling() {
    let offset = 0;
    console.log(`🤖 OASIS PROSTORE Bot activo. Dueños: ${ALL_OWNERS.map(o => '@' + o).join(', ')}`);

    while (true) {
        try {
            const resp = await tgApi('getUpdates', {
                offset,
                timeout: 30,
                allowed_updates: ['message', 'callback_query', 'channel_post', 'edited_channel_post']
            });

            const updates = (resp.data && resp.data.ok && Array.isArray(resp.data.result))
                ? resp.data.result
                : [];

            for (const upd of updates) {
                offset = upd.update_id + 1;
                if (upd.channel_post) await procesarPostCanalEnTiempoReal(upd.channel_post);
                else if (upd.edited_channel_post) await procesarPostCanalEnTiempoReal(upd.edited_channel_post);
                else if (upd.message) await manejarMensaje(upd.message);
                else if (upd.callback_query) await manejarCallback(upd.callback_query);
            }
        } catch (err) {
            console.error('⚠️ Error polling:', err.message);
            await new Promise((r) => setTimeout(r, 3000));
        }
    }
}

iniciarPolling();
