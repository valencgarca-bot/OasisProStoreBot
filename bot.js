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

    // 🔗 Integración con Sonidayybot (solo cuentas y permisos asignados a @UKFlixStore / ID 8464887029)
    const SONIDAYY_API_URL = (process.env.SONIDAYY_API_URL || 'https://sonidayy.emaargroup.org').replace(/\/+$/, '');
    const SONIDAYY_API_KEY = (process.env.SONIDAYY_API_KEY || 'yKyRsGS80x2qZmMlvXmLFbXMDjP356xONLZvgfZJyFI').trim();

    const PLATAFORMAS = {
        NETFLIX: {
            key: 'NETFLIX',
            nombre: 'Netflix',
            badge: '🔴 NETFLIX',
            icon: '🔴'
        },
        DISNEY: {
            key: 'DISNEY',
            nombre: 'Disney+',
            badge: '🔵 DISNEY+',
            icon: '🔵'
        }
    };

    function normalizarPlataforma(valor) {
        const v = String(valor || '').trim().toUpperCase();
        if (v.includes('DISNEY')) return 'DISNEY';
        return 'NETFLIX';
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

        // Migración segura de índice único para permitir misma cuenta en Netflix y Disney+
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
                            (id, email, asignado_a, asignado_por, plataforma, duracion_dias, fecha_compra, fecha_vencimiento, estado,
                            alerta_2dias_enviada, alerta_vencido_enviada)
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
    // 💬 SESIONES INTERACTIVAS PARA /asignar + PARSER DE RESUMEN
    // =========================================================================
    const sesionesAsignar = new Map();

    function claveSesion(chatId, telegramId) {
        return `${chatId}:${telegramId}`;
    }

    function extraerSesionDesdeTextoResumen(textoMensaje) {
        if (!textoMensaje) return null;
        const emails = [...new Set((textoMensaje.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || []).map(e =>
        e.toLowerCase()))];
        const matchUser = textoMensaje.match(/Usuario:\s*@([a-zA-Z0-9_]{3,32})/i) || textoMensaje.match(/@([a-zA-Z0-9_]{3,32})/);
        const matchPlat = textoMensaje.match(/Plataforma:\s*([^\n]+)/i);
        const matchDias = textoMensaje.match(/Duraci[oó]n:\s*(\d{1,3})/i);

        if (!emails.length || !matchUser) return null;

        return {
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
    // 🔗 CLIENTE API SONIDAYYBOT (SOLO CUENTAS DE @UKFlixStore / 8464887029)
    // =========================================================================
    let cacheCorreosSonidayy = { timestamp: 0, emails: [], map: new Map() };

    function sonidayyApiRequest(method, apiPath, bodyObj = null) {
        return new Promise((resolve, reject) => {
            if (!SONIDAYY_API_URL || !SONIDAYY_API_KEY) {
                return reject(new Error('SONIDAYY_API_URL o SONIDAYY_API_KEY no configurados.'));
            }
            const urlObj = new URL(`${SONIDAYY_API_URL}${apiPath}`);
            const payload = bodyObj ? JSON.stringify(bodyObj) : null;
            const headers = {
                'X-Api-Key': SONIDAYY_API_KEY
            };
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
                reject(new Error('Timeout consultando Sonidayybot API'));
            });
            if (payload) req.write(payload);
            req.end();
        });
    }

    async function obtenerCorreosSonidayy(forzar = false) {
        if (!SONIDAYY_API_KEY) return { emails: [], map: new Map() };
        const ahora = Date.now();
        if (!forzar && ahora - cacheCorreosSonidayy.timestamp < 60000 && cacheCorreosSonidayy.map.size > 0) {
            return cacheCorreosSonidayy;
        }
        try {
            const resp = await sonidayyApiRequest('GET', '/api/emails');
            if (resp.statusCode === 200 && resp.data && Array.isArray(resp.data.emails)) {
                const map = new Map();
                for (const item of resp.data.emails) {
                    if (item && item.email) {
                        map.set(String(item.email).trim().toLowerCase(), item);
                    }
                }
                cacheCorreosSonidayy = { timestamp: ahora, emails: resp.data.emails, map };
                return cacheCorreosSonidayy;
            }
        } catch (err) {
            console.error('⚠️ Error obteniendo correos de Sonidayybot:', err.message);
        }
        return cacheCorreosSonidayy;
    }

    function mapearOpcionASonidayy(opcionKey) {
        const mapa = {
            temp_access: 'household',
            signin_code: 'login_code',
            new_login_request: 'tv_login',
            reset_password: 'reset',
            verification_code: 'verification_after_login'
        };
        return mapa[opcionKey] || null;
    }

    async function buscarEnSonidayyApi(correoCuenta, opcionKey) {
        const choice = mapearOpcionASonidayy(opcionKey);
        if (!choice) {
            return { success: false, error: 'Opción no compatible con Sonidayybot API.' };
        }

        const emailLimpio = correoCuenta.trim().toLowerCase();
        try {
            const resp = await sonidayyApiRequest('POST', '/api/fetch', {
                email: emailLimpio,
                choice
            });

            if (resp.statusCode === 200 && resp.data && resp.data.results && resp.data.results[emailLimpio]) {
                const entry = resp.data.results[emailLimpio];
                if (entry.found) {
                    return {
                        success: true,
                        code: entry.code || null,
                        link: entry.link || null,
                        details: entry.country ? `Región: ${entry.country}` : null
                    };
                }
                return {
                    success: false,
                    error: entry.content || 'No se encontró un mensaje coincidente en Sonidayybot.'
                };
            }

            const errMsg = (resp.data && resp.data.error) || `Error HTTP ${resp.statusCode} en Sonidayybot API.`;
            return { success: false, error: errMsg };
        } catch (err) {
            return { success: false, error: `Error conectando con Sonidayybot: ${err.message}` };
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

    function detectarTipoCorreoNetflix(textoCombinado, enlaces = []) {
        const t = textoCombinado.toLowerCase();
        const tieneEnlaceReset = enlaces.some(e => /\/password(\?|$|\/)|nftoken=/i.test(e.url));

        if (
            tieneEnlaceReset ||
            /(reset\s*(your\s*)?password|restablec[eé](\s*tu)?\s*contrase[ñn]a|redefinir\s*(a\s*)?senha|r[eé]initialiser\s*(le\s*|votre
            \s*)?mot\s*de\s*passe|إعادة\s*تعيين\s*كلمة\s*المرور|password\s*reset)/i.test(t)
        ) {
            return 'reset_password';
        }

        if (
            /(nueva\s*solicitud\s*de\s*inicio\s*de\s*sesi[oó]n|aprueba\s*la\s*nueva\s*solicitud|new\s*sign-?in\s*request|approve\s*sign
            -?in|nova\s*solicita[cç][aã]o\s*de\s*login|nouvelle\s*demande\s*de\s*connexion|طلب\s*تسجيل\s*دخول\s*جديد)/i.test(t)
        ) {
            return 'new_login_request';
        }

        if (
            /(c[oó]digo\s*de\s*acceso\s*temporal|acesso\s*tempor[aá]rio|temporary\s*access\s*code|acc[eè]s\s*temporaire|رمز\s*الوصول\s*
            المؤقت)/i.test(t)
        ) {
            return 'temp_access';
        }

        if (
            /(c[oó]digo\s*de\s*verifica[cç][aã]o|verification\s*code|code\s*de\s*v[eé]rification|رمز\s*التحقق|confirme\s*com\s*o\s*c[oó
            ]digo|ingresa\s*este\s*c[oó]digo\s*de\s*verificaci[oó]n)/i.test(t)
        ) {
            return 'verification_code';
        }

        if (
            /(c[oó]digo\s*de\s*inicio\s*de\s*sesi[oó]n|sign-?in\s*code|c[oó]digo\s*de\s*acesso|code\s*de\s*connexion|رمز\s*تسجيل\s*الدخ
            ول)/i.test(t)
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
        if (codigos6.length > 0) {
            return { success: true, code: codigos6[0], link: null };
        }

        const codigos4 = extraerCodigosNumericos(cuerpo, 4);
        if (codigos4.length > 0) {
            return { success: true, code: codigos4[0], link: null };
        }

        if (enlaces.length > 0) {
            return { success: true, code: null, link: enlaces[0].url };
        }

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

    async function revisarGmailUnaVez(correoCuenta, opcionKey, plataformaKey = 'NETFLIX') {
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
                plataforma: registroPlat ? normalizarPlataforma(registroPlat.plataforma) : normalizarPlataforma(plataformaPreferida ||
                'NETFLIX')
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
                motivo: `⚠️ <b>Cuenta vencida (${plat.badge}):</b> El período de <code>${emailLimpio}</code> venció el
                <b>${isoADMY(directo.fecha_vencimiento)}</b>. Solicita renovación al administrador.`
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
    // 🎛️ BOTONES MODERNOS POR PLATAFORMA Y ROL
    // =========================================================================
    function construirTecladoPlataformasAsignar() {
        return {
            inline_keyboard: [
                [
                    { text: '🔴 Netflix', callback_data: 'asig_plat|NETFLIX' },
                    { text: '🔵 Disney+', callback_data: 'asig_plat|DISNEY' }
                ],
                [
                    { text: '❌ Cancelar', callback_data: 'asig_cancel' }
                ]
            ]
        };
    }

    function construirTecladoConfirmarAsignar() {
        return {
            inline_keyboard: [
                [
                    { text: '✅ Confirmar asignación', callback_data: 'asig_confirm' },
                    { text: '❌ Cancelar', callback_data: 'asig_cancel' }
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
                ]
            ]
        };
    }

    function botonReintentar(opcionKey, email, plataformaKey = 'NETFLIX') {
        const plat = normalizarPlataforma(plataformaKey);
        return {
            inline_keyboard: [
                [{ text: '🔄 Consultar de nuevo', callback_data: `op|${plat}|${opcionKey}|${email}` }]
            ]
        };
    }

    // =========================================================================
    // 🧩 ASISTENTE INTERACTIVO DE /asignar
    // =========================================================================
    async function iniciarFlujoAsignar(chatId, fromUser, usuario, restoTexto = '') {
        const key = claveSesion(chatId, fromUser.id);
        const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(restoTexto);

        if (emails.length > 0 && usuarioObjetivo) {
            sesionesAsignar.set(key, {
                paso: 'ESPERANDO_PLATAFORMA',
                emails,
                usuarioObjetivo,
                plataforma: null,
                duracionDias: 30
            });
            await enviarMensaje(
                chatId,
                `👑 <b>JEFE, ENVÍAME EL CORREO QUE DESEAS ASIGNAR Y EL USUARIO AL QUE QUIERES ENTREGÁRSELO.</b>\n\n` +
                `✅ Correo(s) detectado(s): <code>${emails.join(', ')}</code>\n` +
                `✅ Usuario destino: <b>@${usuarioObjetivo}</b>\n\n` +
                `<b>3. Selecciona la plataforma:</b>`,
                construirTecladoPlataformasAsignar()
            );
            return;
        }

        sesionesAsignar.set(key, {
            paso: 'ESPERANDO_CORREO_Y_USUARIO',
            emails: emails.length ? emails : [],
            usuarioObjetivo: usuarioObjetivo || null,
            plataforma: null,
            duracionDias: 30
        });

        await enviarMensaje(
            chatId,
            `👑 <b>JEFE, ENVÍAME EL CORREO QUE DESEAS ASIGNAR Y EL USUARIO AL QUE QUIERES ENTREGÁRSELO.</b>\n\n` +
            `<b>1. 📧 Correo de la cuenta</b> y <b>2. 👤 Usuario (@cliente)</b>\n` +
            `<i>Ejemplo:</i> <code>ejemplo@gmail.com @cliente</code>`
        );
    }

    async function mostrarResumenConfirmacion(chatId, sesion, editarMsgId = null) {
        const plat = PLATAFORMAS[normalizarPlataforma(sesion.plataforma)];
        const dias = sesion.duracionDias || 30;
        const correoDisplay = sesion.emails.join(', ');
        const texto =
            `📋 <b>CONFIRMAR ASIGNACIÓN</b>\n` +
            `- 📧 Correo: <code>${correoDisplay}</code>\n` +
            `- 👤 Usuario: <b>@${sesion.usuarioObjetivo}</b>\n` +
            `- 📺 Plataforma: <b>${plat.badge}</b>\n` +
            `- 📅 Duración: <b>${dias} días</b>`;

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
            if (editarMsgId) {
                return editarMensaje(chatId, editarMsgId, htmlMsg);
            }
            return enviarMensaje(chatId, htmlMsg);
        };

        const userDestino = await dbGet(`SELECT * FROM usuarios WHERE LOWER(username) = ? AND activo = 1`, [usuarioObjetivo]);
        if (!userDestino) {
            return responderResultado(
                `⚠️ El usuario <b>@${usuarioObjetivo}</b> no existe o está inactivo.\n` +
                `Créalo primero con <code>/crear_cliente @${usuarioObjetivo}</code> y vuelve a confirmar.`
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
                    `INSERT INTO correos_asignados (email, asignado_a, asignado_por, plataforma, duracion_dias, fecha_compra,
                    fecha_vencimiento, estado)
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
                `- Administrador / Usuario: <b>@${usuarioObjetivo}</b>\n` +
                `- 📺 Plataforma: <b>${plat.badge}</b>\n` +
                `- Cantidad asignada: <b>${asignadosLista.length} correo(s)</b>\n` +
                `- Fecha de compra: <b>${ciclo.compraDMY}</b>\n` +
                `- Duración: <b>${ciclo.dias} días</b>\n` +
                `- Fecha de vencimiento: <b>${ciclo.vencimientoDMY}</b>\n` +
                `- Bloqueados (no autorizados): <b>${bloqueados}</b>` +
                bloqueCuentas
            );
        }

        for (const email of emails) {
            await dbRun(
                `INSERT INTO correos_asignados (email, asignado_a, asignado_por, plataforma, duracion_dias, fecha_compra,
                fecha_vencimiento, estado, alerta_2dias_enviada, alerta_vencido_enviada)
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
        }

        return responderResultado(
            `✅ <b>ASIGNACIÓN COMPLETADA (${plat.badge})</b>\n` +
            `- Administrador / Usuario: <b>@${usuarioObjetivo}</b>\n` +
            `- 📺 Plataforma: <b>${plat.badge}</b>\n` +
            `- Cantidad asignada: <b>${emails.length} correo(s)</b>\n` +
            `- Fecha de compra: <b>${ciclo.compraDMY}</b>\n` +
            `- Duración: <b>${ciclo.dias} días</b>\n` +
            `- Fecha de vencimiento: <b>${ciclo.vencimientoDMY}</b>\n\n` +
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
                        `- Administrador / Usuario: <b>@${reg.asignado_a}</b>\n` +
                        `- 📺 Plataforma: <b>${plat.badge}</b>\n` +
                        `- Correo: <code>${reg.email}</code>\n` +
                        `- Faltan: <b>2 días</b> (Vence: ${isoADMY(reg.fecha_vencimiento)})\n` +
                        `- Estado: <b>Pendiente de renovación.</b>\n\n` +
                        `Para renovar usa:\n<code>/renovar @${reg.asignado_a} ${reg.email}</code>`;

                    await notificarATodosLosDuenos(msgAlerta);
                    await dbRun(`UPDATE correos_asignados SET alerta_2dias_enviada = 1 WHERE id = ?`, [reg.id]);
                }

                if (dias < 0 && reg.alerta_vencido_enviada === 0) {
                    const msgVencido =
                        `🚨 <b>CUENTA VENCIDA SIN RENOVAR (${plat.badge})</b>\n` +
                        `- Administrador / Usuario: <b>@${reg.asignado_a}</b>\n` +
                        `- 📺 Plataforma: <b>${plat.badge}</b>\n` +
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
                '⛔ <b>Permiso denegado:</b> No tienes autorización para usar esta opción.'
            );
        }

        const accesoCorreo = await validarAccesoACorreo(usuario, email, platKey);
        if (!accesoCorreo.permitido) {
            return editarMensaje(chatId, messageId, accesoCorreo.motivo);
        }

        const emailLimpio = email.trim().toLowerCase();
        const sonidayyData = await obtenerCorreosSonidayy();
        const esCuentaSonidayy = sonidayyData.map.has(emailLimpio);

        const etiqueta = OPCIONES_CORREO[opcionKey].label;
        await editarMensaje(
            chatId,
            messageId,
            `⏳ <b>Buscando en ${esCuentaSonidayy ? 'Sonidayybot' : 'Gmail'} (${plat.badge})...</b>\n📧 Correo:
            <code>${email}</code>\n📌 Opción: <b>${etiqueta}</b>`
        );

        const res = esCuentaSonidayy
            ? await buscarEnSonidayyApi(emailLimpio, opcionKey)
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
            if (res.details) salida += `ℹ️ Detalle: <i>${res.details}</i>\n`;
            await editarMensaje(chatId, messageId, salida, botonReintentar(opcionKey, email, platKey));
        } else {
            await editarMensaje(
                chatId,
                messageId,
                `⚠️ <b>Sin resultado (${plat.badge})</b>\n📧 Correo: <code>${email}</code>\n📌 Opción:
                <b>${etiqueta}</b>\n\n${res.error}`,
                botonReintentar(opcionKey, email, platKey)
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

        const sesKey = claveSesion(chatId, fromUser.id);
        const sesionActiva = sesionesAsignar.get(sesKey);

        if (sesionActiva && !cmd.startsWith('/')) {
            if (sesionActiva.paso === 'ESPERANDO_CORREO_Y_USUARIO') {
                const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(texto);
                if (emails.length) sesionActiva.emails = emails;
                if (usuarioObjetivo) sesionActiva.usuarioObjetivo = usuarioObjetivo;

                if (!sesionActiva.emails.length) {
                    return enviarMensaje(chatId, '📧 Por favor envíame el <b>correo de la cuenta</b> (ej.
                    <code>ejemplo@gmail.com</code>).');
                }
                if (!sesionActiva.usuarioObjetivo) {
                    return enviarMensaje(chatId, '👤 Ahora envíame el <b>@usuario</b> al que se le asignará (ej.
                    <code>@cliente</code>).');
                }

                sesionActiva.paso = 'ESPERANDO_PLATAFORMA';
                sesionesAsignar.set(sesKey, sesionActiva);
                return enviarMensaje(
                    chatId,
                    `✅ Correo: <code>${sesionActiva.emails.join(', ')}</code>\n` +
                    `✅ Usuario: <b>@${sesionActiva.usuarioObjetivo}</b>\n\n` +
                    `<b>3. Selecciona la plataforma:</b>`,
                    construirTecladoPlataformasAsignar()
                );
            }

            if (sesionActiva.paso === 'ESPERANDO_USUARIO') {
                const { usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(texto);
                if (!usuarioObjetivo) {
                    return enviarMensaje(chatId, '👤 Envíame un <b>@usuario</b> válido (ej. <code>@cliente</code>).');
                }
                sesionActiva.usuarioObjetivo = usuarioObjetivo;
                sesionActiva.paso = 'ESPERANDO_PLATAFORMA';
                sesionesAsignar.set(sesKey, sesionActiva);
                return enviarMensaje(
                    chatId,
                    `✅ Usuario: <b>@${usuarioObjetivo}</b>\n\n<b>3. Selecciona la plataforma:</b>`,
                    construirTecladoPlataformasAsignar()
                );
            }

            if (sesionActiva.paso === 'ESPERANDO_DURACION') {
                const matchDias = texto.match(/\d{1,3}/);
                const dias = matchDias ? parseInt(matchDias[0], 10) : NaN;
                if (!dias || dias < 1 || dias > 365) {
                    return enviarMensaje(chatId, '📅 Ingresa una duración válida en días entre <b>1</b> y <b>365</b> (ejemplo:
                    <code>30</code>).');
                }
                sesionActiva.duracionDias = dias;
                sesionActiva.paso = 'ESPERANDO_CONFIRMACION';
                sesionesAsignar.set(sesKey, sesionActiva);
                return mostrarResumenConfirmacion(chatId, sesionActiva);
            }
        }

        if (cmd === '/start' || cmd === '/ayuda' || cmd === '/panel') {
            if (usuario.rol === 'OWNER') {
                return enviarMensaje(
                    chatId,
                    `👑 <b>PANEL DE DUEÑO – OASIS PROSTORE</b>\n` +
                    `Bienvenido, <b>@${usuario.username}</b>\n` +
                    `📺 Plataformas activas: <b>🔴 Netflix</b> • <b>🔵 Disney+</b>\n\n` +
                    `<b>1. Gestión de Administradores y Usuarios:</b>\n` +
                    `• <code>/crear_subadmin @usuario</code> — Crea segundo administrador\n` +
                    `• <code>/crear_cliente @usuario</code> — Crea cliente directo\n` +
                    `• <code>/eliminar_usuario @usuario</code> — Desactiva usuario\n` +
                    `• <code>/usuarios</code> — Lista todos los usuarios y roles\n\n` +
                    `<b>2. Control de Cuentas 🔴 Netflix y 🔵 Disney+:</b>\n` +
                    `• <code>/asignar</code> — Asignación interactiva paso a paso\n` +
                    `• <code>/renovar @usuario correo@gmail.com</code> — Renueva ciclo\n` +
                    `• <code>/quitar @usuario correo@gmail.com</code> — Retira acceso\n` +
                    `• <code>/cuentas</code> o <code>/cuentas @usuario</code> — Ver cuentas por plataforma\n` +
                    `• <code>/cuentas_sonidayy</code> — Ver cuentas asignadas en Sonidayybot (@UKFlixStore)`
                );
            }

            if (usuario.rol === 'SUBADMIN') {
                return enviarMensaje(
                    chatId,
                    `🛡️ <b>PANEL SEGUNDO ADMINISTRADOR – OASIS PROSTORE</b>\n` +
                    `Usuario: <b>@${usuario.username}</b>\n` +
                    `📺 Plataformas: <b>🔴 Netflix</b> • <b>🔵 Disney+</b>\n\n` +
                    `<b>Tus funciones permitidas:</b>\n` +
                    `• <code>/crear_cliente @usuario</code> — Crear tu propio cliente\n` +
                    `• <code>/mis_clientes</code> — Ver tus clientes creados\n` +
                    `• <code>/eliminar_cliente @usuario</code> — Desactivar uno de tus clientes\n` +
                    `• <code>/asignar</code> — Asignar cuentas 🔴 Netflix o 🔵 Disney+ a tus clientes\n` +
                    `• <code>/quitar @tu_cliente correo@gmail.com</code> — Quitar correo de tu cliente\n` +
                    `• <code>/mis_correos</code> — Ver tus correos activos por plataforma`
                );
            }

            return enviarMensaje(
                chatId,
                `👤 <b>OASIS PROSTORE – CLIENTE</b>\n` +
                `Usuario: <b>@${usuario.username}</b>\n` +
                `📺 Plataformas: <b>🔴 Netflix</b> • <b>🔵 Disney+</b>\n\n` +
                `• Envía el <b>correo autorizado</b> para consultar tu código.\n` +
                `• Usa <code>/mis_correos</code> para ver tus cuentas separadas por plataforma.`
            );
        }

        if (cmd === '/cuentas_sonidayy') {
            if (usuario.rol !== 'OWNER') {
                return enviarMensaje(chatId, '⛔ Solo el Dueño puede consultar las cuentas de Sonidayybot.');
            }
            const data = await obtenerCorreosSonidayy(true);
            if (!data.emails.length) {
                return enviarMensaje(chatId, '📭 No hay cuentas disponibles en Sonidayybot para @UKFlixStore.');
            }
            const lineas = data.emails.map(item => {
                const estado = item.active ? '🟢 Activa' : '🔴 Vencida';
                return `• <code>${item.email}</code> | Vence: <b>${isoADMY(item.expiry)}</b> (${estado})`;
            });
            return enviarMensajeLargo(
                chatId,
                `🔗 <b>CUENTAS DE @UKFlixStore EN SONIDAYYBOT (${data.emails.length}):</b>`,
                lineas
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
                `• <b>@${r.username}</b> | Rol: <code>${r.rol}</code> | Creado por: @${r.creado_por || 'SYSTEM'} | ${r.activo ? '✅' :
                '🚫'}`
            );
            return enviarMensajeLargo(chatId, `👥 <b>Usuarios del sistema (${rows.length}):</b>`, lineas);
        }

        if (cmd === '/renovar') {
            if (usuario.rol !== 'OWNER') {
                return enviarMensaje(chatId, '⛔ Solo el Dueño puede renovar cuentas.');
            }
            const { emails, usuarioObjetivo } = extraerEmailsYUsuarioObjetivo(restoTexto);
            if (!emails.length || !usuarioObjetivo) {
                return enviarMensaje(chatId, 'Uso: <code>/renovar @usuario correo1@gmail.com correo2@gmail.com ...</code>');
            }

            let renovados = 0;
            let noEncontrados = 0;

            for (const email of emails) {
                const actual = await dbGet(
                    `SELECT duracion_dias FROM correos_asignados WHERE LOWER(email) = ? AND LOWER(asignado_a) = ? ORDER BY id DESC
                    LIMIT 1`,
                    [email, usuarioObjetivo]
                );
                const ciclo = calcularCicloDias(actual ? actual.duracion_dias : 30);
                const resUpd = await dbRun(
                    `UPDATE correos_asignados
                     SET fecha_compra = ?, fecha_vencimiento = ?, estado = 'ACTIVO', alerta_2dias_enviada = 0, alerta_vencido_enviada =
                     0
                     WHERE LOWER(email) = ? AND LOWER(asignado_a) = ?`,
                    [ciclo.compraISO, ciclo.vencimientoISO, email, usuarioObjetivo]
                );
                if (resUpd.changes > 0) renovados++;
                else noEncontrados++;
            }

            const cicloRef = calcularCicloDias(30);
            return enviarMensaje(
                chatId,
                `🔄 <b>RENOVACIÓN COMPLETADA</b>\n` +
                `- Administrador / Usuario: <b>@${usuarioObjetivo}</b>\n` +
                `- Correos renovados: <b>${renovados}</b>\n` +
                `- No encontrados en ese usuario: <b>${noEncontrados}</b>\n` +
                `- Nueva fecha de compra: <b>${cicloRef.compraDMY}</b>\n` +
                `- Nueva fecha de vencimiento: <b>${cicloRef.vencimientoDMY}</b>\n\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                construirBloqueCuentasAsignadas(emails, 'NETFLIX')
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
                `🗑️ <b>CORREOS RETIRADOS</b>\n` +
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
                ? await dbAll(`SELECT * FROM correos_asignados WHERE LOWER(asignado_a) = ? ORDER BY plataforma ASC, fecha_vencimiento
                ASC`, [filtroUser])
                : await dbAll(`SELECT * FROM correos_asignados ORDER BY plataforma ASC, fecha_vencimiento ASC`);

            if (!rows.length) {
                return enviarMensaje(chatId, filtroUser ? `📭 @${filtroUser} no tiene correos asignados.` : '📭 No hay correos
                asignados aún.');
            }

            const netflixRows = rows.filter(r => normalizarPlataforma(r.plataforma) === 'NETFLIX');
            const disneyRows = rows.filter(r => normalizarPlataforma(r.plataforma) === 'DISNEY');

            const formatearFila = r => {
                const dias = calcularDiasRestantes(r.fecha_vencimiento);
                const estadoTxt = dias < 0 ? '🔴 VENCIDA' : dias <= 2 ? `⚠️ Vence en ${dias}d` : `🟢 ${dias}d`;
                return `• <code>${r.email}</code> → <b>@${r.asignado_a}</b> | ${isoADMY(r.fecha_compra)} →
                <b>${isoADMY(r.fecha_vencimiento)}</b> (${estadoTxt})`;
            };

            const lineas = [];
            lineas.push(`<b>🔴 NETFLIX (${netflixRows.length}):</b>`);
            if (netflixRows.length) lineas.push(...netflixRows.map(formatearFila));
            else lineas.push('<i>Sin cuentas registradas.</i>');

            lineas.push(`\n<b>🔵 DISNEY+ (${disneyRows.length}):</b>`);
            if (disneyRows.length) lineas.push(...disneyRows.map(formatearFila));
            else lineas.push('<i>Sin cuentas registradas.</i>');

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
            return iniciarFlujoAsignar(chatId, fromUser, usuario, restoTexto);
        }

        if (cmd === '/mis_correos') {
            const rows = await dbAll(
                `SELECT * FROM correos_asignados WHERE LOWER(asignado_a) = ? ORDER BY plataforma ASC, fecha_vencimiento ASC`,
                [usuario.username]
            );
            if (!rows.length) {
                return enviarMensaje(chatId, '📭 No tienes correos asignados actualmente.');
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

            return enviarMensajeLargo(chatId, `📧 <b>Tus correos autorizados (${rows.length}):</b>`, lineas);
        }

        const matchEmail = texto.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
        if (matchEmail) {
            const email = matchEmail[0].toLowerCase();

            const acceso = await validarAccesoACorreo(usuario, email);
            if (!acceso.permitido) {
                return enviarMensaje(chatId, acceso.motivo);
            }

            const plat = PLATAFORMAS[normalizarPlataforma(acceso.plataforma)];
            let infoVigencia = `\n📺 Plataforma: <b>${plat.badge}</b>`;
            if (acceso.registro) {
                infoVigencia += `\n📅 Vence: <b>${isoADMY(acceso.registro.fecha_vencimiento)}</b> (${acceso.diasRestantes} días
                restantes)`;
            }

            return enviarMensaje(
                chatId,
                `📧 Correo autorizado: <code>${email}</code>${infoVigencia}\n\nSelecciona la opción que deseas consultar:`,
                construirTecladoOpciones(usuario.rol, email, plat.key)
            );
        }

        return enviarMensaje(
            chatId,
            '✉️ Envía el <b>correo autorizado</b> para consultar tu código, o usa <code>/panel</code> para ver tus comandos.'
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

        if (cb.data === 'asig_cancel') {
            sesionesAsignar.delete(sesKey);
            await responderCallback(cb.id, 'Asignación cancelada.');
            return editarMensaje(chatId, messageId, '❌ <b>Asignación cancelada.</b>');
        }

        if (cb.data.startsWith('asig_plat|')) {
            const platKey = normalizarPlataforma(cb.data.split('|')[1]);
            let sesion = sesionesAsignar.get(sesKey);
            if (!sesion || !sesion.emails || !sesion.emails.length) {
                const extraida = extraerSesionDesdeTextoResumen(cb.message.text || '');
                if (extraida) sesion = extraida;
            }
            if (!sesion || !sesion.emails || !sesion.emails.length) {
                return responderCallback(cb.id, 'Sesión expirada. Escribe /asignar de nuevo.', true);
            }

            sesion.plataforma = platKey;
            sesion.paso = 'ESPERANDO_DURACION';
            sesionesAsignar.set(sesKey, sesion);

            await responderCallback(cb.id, `Plataforma: ${PLATAFORMAS[platKey].nombre}`);
            return editarMensaje(
                chatId,
                messageId,
                `✅ Correo: <code>${sesion.emails.join(', ')}</code>\n` +
                `✅ Usuario: <b>@${sesion.usuarioObjetivo}</b>\n` +
                `✅ Plataforma seleccionada: <b>${PLATAFORMAS[platKey].badge}</b>\n\n` +
                `<b>4. 📅 Duración de la asignación:</b>\n` +
                `Escribe la cantidad de días (por ejemplo: <code>30</code>).`
            );
        }

        if (cb.data === 'asig_confirm') {
            let sesion = sesionesAsignar.get(sesKey);
            if (!sesion || !sesion.emails || !sesion.emails.length || !sesion.usuarioObjetivo || !sesion.plataforma) {
                sesion = extraerSesionDesdeTextoResumen(cb.message.text || '');
            }
            if (!sesion || !sesion.emails || !sesion.emails.length || !sesion.usuarioObjetivo || !sesion.plataforma) {
                return responderCallback(cb.id, 'Datos incompletos. Usa /asignar.', true);
            }

            sesionesAsignar.delete(sesKey);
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
