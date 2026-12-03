// Servidor HTTP: recibe hooks, sirve la API, el stream SSE y la vista estática.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalize } from './store.js';
import { sanitizeTokens } from './tokens.js';
import { summarizeSession, NO_TOKENS } from '../public/derive.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const MAX_BODY = 2 * 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

// Cabeceras en todas las respuestas. Los scripts solo pueden venir de esta
// app; app.js pinta colores y posiciones con atributos style= dentro de
// innerHTML, así que solo esos atributos admiten estilos en línea
// (style-src-attr), no las etiquetas <style>.
const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:", "connect-src 'self'", "object-src 'none'",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};

// Stream SSE: tope de clientes y de datos pendientes por cliente (uno que no
// lee no acumula eventos en memoria sin fin).
const MAX_STREAM_CLIENTS = 20;
const MAX_STREAM_BUFFER = 1024 * 1024;

// Token opcional (OBSERVE_TOKEN): cabecera Authorization: Bearer, o la cookie
// que deja la vista al abrirla con ?token=.
const TOKEN_COOKIE = 'observe_token';
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

function tokenMatches(given, expectedDigest) {
  return typeof given === 'string' && given !== '' && crypto.timingSafeEqual(digest(given), expectedDigest);
}

function bearer(req) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
  return m ? m[1] : null;
}

function cookie(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

// ¿Escucha solo en loopback? ('0.0.0.0', '::' o una IP de la red no lo son.)
export function isLoopbackBind(host) {
  const h = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('payload demasiado grande'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'prohibido' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'no encontrado' });
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    res.end(data);
  });
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// Nombre de host sin puerto, en minúsculas ('127.0.0.1:4982' → '127.0.0.1').
function hostname(hostHeader) {
  const h = String(hostHeader ?? '').trim().toLowerCase();
  return h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.split(':')[0];
}

export function isAllowedHost(hostHeader, allowed) {
  return allowed.includes(hostname(hostHeader));
}

// Mismo origen exacto (host y puerto): una página en localhost:3000 no es esta app.
export function isSameOrigin(origin, hostHeader) {
  try {
    return new URL(origin).host.toLowerCase() === String(hostHeader ?? '').toLowerCase();
  } catch {
    return false;
  }
}

export function createApp(store, { tokens = null, extraHosts = [], detail = 'minimo', token = null, maxStreamClients = MAX_STREAM_CLIENTS, pruneEveryMs = 3600e3 } = {}) {
  const tokenDigest = token ? digest(token) : null;
  const allowedHosts = [...LOCAL_HOSTS, ...extraHosts.map(hostname).filter(Boolean)];
  const tokensOf = (id) => (tokens ? tokens.get(id) : NO_TOKENS);

  // Resumen por sesión, recalculado solo si sus eventos cambiaron
  // (la vista pide /api/sessions tras cada evento).
  const summaries = new Map();
  const summaryOf = (id) => {
    const events = store.sessionEvents(id);
    const last = events[events.length - 1];
    const hit = summaries.get(id);
    if (hit && hit.len === events.length && hit.last === last) return hit.summary;
    const summary = summarizeSession(id, events);
    summaries.set(id, { len: events.length, last, summary });
    return summary;
  };

  const clients = new Set();

  const send = (msg) => {
    for (const res of clients) {
      if (res.writableLength > MAX_STREAM_BUFFER) {
        clients.delete(res);
        res.destroy();
      } else {
        res.write(msg);
      }
    }
  };
  const broadcast = (event, data) => send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  store.subscribe((ev) => broadcast('hook', ev));

  // Caducidad: cada hora se quitan los eventos más viejos que la retención
  // configurada, y los tokens de toda sesión que ya no esté en el Store (por
  // caducidad o porque el límite de eventos la desalojó).
  const prune = setInterval(() => {
    try {
      store.prune();
    } catch (err) {
      console.error('no se pudo podar los eventos:', err.message);
    }
    if (tokens) tokens.retain(new Set(store.sessionIds()));
  }, pruneEveryMs);
  prune.unref();

  const keepAlive = setInterval(() => send(': ping\n\n'), 25000);
  keepAlive.unref();

  async function ingest(req, res, rawHook) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return sendJson(res, err.status ?? 400, { ok: false, error: err.status ? err.message : 'JSON inválido' });
    }
    const rec = normalize(body, Date.now(), { detail });
    if (!rec) return sendJson(res, 422, { ok: false, error: 'faltan o no son válidos session_id, hook_event_name, agent_id o agentClass' });
    const ev = store.insert(rec);
    // Claude Code interpreta el JSON de un hook HTTP como salida del hook:
    // a /api/hooks se responde {} para no alterar nada.
    return sendJson(res, 200, rawHook ? {} : { ok: true, id: ev.id });
  }

  // Tokens que envía el hook hooks/observe-tokens.mjs (solo números).
  async function ingestTokens(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return sendJson(res, err.status ?? 400, { ok: false, error: err.status ? err.message : 'JSON inválido' });
    }
    const clean = sanitizeTokens(body);
    if (!clean) return sendJson(res, 422, { ok: false, error: 'tokens no válidos' });
    if (!tokens) return sendJson(res, 503, { ok: false, error: 'tokens desactivados' });
    // Una sesión que el Store no conoce va al cupo acotado de pendientes (SEC2-03).
    if (!tokens.set(clean, { known: store.bySession.has(clean.sessionId) })) return sendJson(res, 200, { ok: true, ignored: 'foto más antigua que la guardada' });
    broadcast('tokens', { sessionId: clean.sessionId });
    return sendJson(res, 200, { ok: true, tools: Object.keys(clean.byTool).length });
  }

  // Cualquier excepción que escape del manejador (asíncrono) acabaría como
  // rechazo no capturado y Node cerraría el proceso: se responde 500.
  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) sendJson(res, 500, { error: 'error interno' });
      else res.destroy();
    });
  });

  async function handle(req, res) {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    // Un request-target como `//` o `http://[` hace que new URL lance:
    // se rechaza antes de mirar Host o token (SEC2-01).
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendJson(res, 400, { error: 'ruta no válida' });
    }
    const p = url.pathname;

    // Protección contra DNS rebinding y peticiones de otras webs: solo se
    // atiende si el Host es uno permitido, y una web ajena (Origin distinto)
    // nunca puede escribir eventos.
    if (!isAllowedHost(req.headers.host, allowedHosts)) return sendJson(res, 403, { error: 'host no permitido' });

    if (tokenDigest) {
      // Abrir la vista con ?token= deja una cookie (la usan fetch y
      // EventSource) y quita el token de la URL.
      if (req.method === 'GET' && !p.startsWith('/api/') && tokenMatches(url.searchParams.get('token'), tokenDigest)) {
        res.writeHead(303, {
          location: '/',
          'cache-control': 'no-store',
          'set-cookie': `${TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
        });
        return res.end();
      }
      if (p.startsWith('/api/') && !tokenMatches(bearer(req) ?? cookie(req, TOKEN_COOKIE), tokenDigest)) {
        // El healthcheck de Docker sigue funcionando, pero sin datos.
        if (req.method === 'GET' && p === '/api/health') return sendJson(res, 200, { ok: true });
        return sendJson(res, 401, { error: 'token requerido' });
      }
    }
    if (req.method === 'POST') {
      if (req.headers.origin && !isSameOrigin(req.headers.origin, req.headers.host)) {
        return sendJson(res, 403, { error: 'origen no permitido' });
      }
      // Exigir JSON obliga a los navegadores a hacer preflight CORS, que nunca se aprueba.
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
        return sendJson(res, 415, { ok: false, error: 'se espera content-type: application/json' });
      }
    }

    try {
      if (req.method === 'POST' && p === '/api/hooks') return await ingest(req, res, true);
      if (req.method === 'POST' && p === '/api/events') return await ingest(req, res, false);
      if (req.method === 'POST' && p === '/api/tokens') return await ingestTokens(req, res);

      if (req.method === 'GET' && p === '/api/health') {
        return sendJson(res, 200, { ok: true, events: store.events.length, sessions: store.bySession.size });
      }

      if (req.method === 'GET' && p === '/api/sessions') {
        for (const id of summaries.keys()) if (!store.bySession.has(id)) summaries.delete(id);
        const list = store.sessionIds().map(summaryOf).sort((a, b) => b.lastTs - a.lastTs);
        return sendJson(res, 200, { now: Date.now(), sessions: list });
      }

      const m = p.match(/^\/api\/sessions\/([^/]+)\/events$/);
      if (req.method === 'GET' && m) {
        const id = decodeURIComponent(m[1]);
        const events = store.sessionEvents(id);
        if (url.searchParams.get('download') === '1') {
          const safe = id.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '_');
          res.setHeader('content-disposition', `attachment; filename="observe-${safe}.json"`);
        }
        return sendJson(res, 200, { events, tokens: tokensOf(id) });
      }

      const t = p.match(/^\/api\/sessions\/([^/]+)\/tokens$/);
      if (req.method === 'GET' && t) {
        return sendJson(res, 200, tokensOf(decodeURIComponent(t[1])));
      }

      if (req.method === 'GET' && p === '/api/stream') {
        if (clients.size >= maxStreamClients) return sendJson(res, 503, { error: 'demasiados clientes en el stream' });
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        });
        res.write(': conectado\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }

      if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(res, p);

      return sendJson(res, 404, { error: 'no encontrado' });
    } catch (err) {
      if (err instanceof URIError) return sendJson(res, 400, { error: 'ruta no válida' });
      console.error(err);
      return sendJson(res, 500, { error: 'error interno' });
    }
  }
}
