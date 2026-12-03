// Almacén de eventos: en memoria + volcado append-only a JSONL.
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { minimizePayload } from './privacy.js';

const MAX_STRING = 16 * 1024;

// Recorta strings enormes (salidas de Read, capturas base64…) antes de guardar.
export function truncateDeep(value, max = MAX_STRING) {
  if (typeof value === 'string') {
    return value.length > max ? value.slice(0, max) + `… [+${value.length - max} car.]` : value;
  }
  if (Array.isArray(value)) return value.map((v) => truncateDeep(v, max));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateDeep(v, max);
    return out;
  }
  return value;
}

// El payload llega de fuera: un cwd que no sea texto (número, lista…) rompería
// el resumen de la sesión, así que se descarta.
const textOrNull = (v) => (typeof v === 'string' && v ? v.slice(0, 1000) : null);

// Identificadores acotados: los session_id de Claude Code son UUID y los
// agent_id, textos cortos; nada que crezca sin límite ni que no sea texto.
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HOOK_RE = /^[A-Za-z]{1,64}$/;
const CLASS_RE = /^[A-Za-z0-9._-]{1,64}$/;
const valid = (re, v) => typeof v === 'string' && re.test(v);

const CLIENT_PAST_MS = 3600e3;
const CLIENT_FUTURE_MS = 5 * 60e3;

/**
 * Normaliza a un registro interno. Acepta:
 * - el sobre de agent-observe: { agentClass, sessionId, agentId, hookName, cwd, payload, timestamp? }
 * - el payload crudo de un hook de Claude Code: { session_id, hook_event_name, cwd, ... }
 * Con detail 'minimo' (por defecto) solo se guarda lo que enseña la vista; con
 * 'completo', el payload entero (recortando strings enormes).
 */
export function normalize(body, now = Date.now(), { detail = 'minimo' } = {}) {
  if (!body || typeof body !== 'object') return null;
  const isEnvelope = body.payload && typeof body.payload === 'object' && (body.hookName || body.sessionId);
  const payload = isEnvelope ? body.payload : body;
  const sessionId = (isEnvelope ? body.sessionId : null) ?? payload.session_id ?? payload.sessionId;
  const hookName = (isEnvelope ? body.hookName : null) ?? payload.hook_event_name ?? payload.hookName;
  const agentId = (isEnvelope ? body.agentId : null) ?? payload.agent_id ?? sessionId;
  const agentClass = (isEnvelope ? body.agentClass : null) ?? 'claude-code';
  if (!valid(ID_RE, sessionId) || !valid(ID_RE, agentId) || !valid(HOOK_RE, hookName) || !valid(CLASS_RE, agentClass)) return null;
  // El reloj del cliente solo se acepta si está cerca del nuestro: una fecha
  // muy futura o muy vieja falsearía el orden y la caducidad.
  const t = body.timestamp;
  const ts = Number.isFinite(t) && t >= now - CLIENT_PAST_MS && t <= now + CLIENT_FUTURE_MS ? t : now;
  const rec = {
    ts,
    sessionId,
    agentId,
    agentClass,
    hookName,
    cwd: textOrNull((isEnvelope ? body.cwd : null) ?? payload.cwd),
    payload: detail === 'completo' ? truncateDeep(payload) : minimizePayload(hookName, payload),
  };
  // Los recortes con slice() siguen apuntando en V8 al string original (hasta
  // 2 MB por petición): sin copiarlos, cada evento retendría el cuerpo entero y
  // maxEvents dejaría de acotar la memoria. El registro ya es pequeño.
  return JSON.parse(JSON.stringify(rec));
}

const DAY = 86400e3;
const READ_CHUNK = 1024 * 1024;
// Una línea más larga que esto no la ha escrito el servidor: se descarta.
const MAX_LINE = 32 * 1024 * 1024;
const COMPACT_BATCH = 1000;

/**
 * Lee un JSONL por partes y devuelve solo sus últimas `keep` líneas no vacías,
 * sin cargar el fichero entero en un único string. `skipped` indica si se
 * descartaron líneas (por no caber o por demasiado largas).
 */
function tailLines(file, keep) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(READ_CHUNK);
  const decoder = new StringDecoder('utf8');
  let lines = [];
  let skipped = false;
  let rest = '';
  let oversize = false;
  const push = (line) => {
    if (!line.trim()) return;
    lines.push(line);
    // Se recorta por lotes para no desplazar el array en cada línea.
    if (lines.length >= keep * 2) { lines = lines.slice(-keep); skipped = true; }
  };
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      const parts = (rest + decoder.write(buf.subarray(0, n))).split('\n');
      rest = parts.pop();
      for (const part of parts) {
        if (oversize) { oversize = false; continue; } // final de una línea ya descartada
        push(part);
      }
      if (rest.length > MAX_LINE) { rest = ''; oversize = true; skipped = true; }
    }
    rest += decoder.end();
    if (!oversize) push(rest);
  } finally {
    fs.closeSync(fd);
  }
  if (lines.length > keep) { lines = lines.slice(-keep); skipped = true; }
  return { lines, skipped };
}

const isStoredEvent = (rec) =>
  rec !== null && typeof rec === 'object' && !Array.isArray(rec) &&
  Number.isFinite(rec.ts) && typeof rec.sessionId === 'string' && typeof rec.hookName === 'string';

// Si falla (p. ej. un volumen de otro usuario), se avisa y se sigue arrancando.
function restrict(file, mode) {
  try {
    fs.chmodSync(file, mode);
  } catch (err) {
    console.warn(`No se pudieron cerrar los permisos de ${file}:`, err.message);
  }
}

export class Store {
  constructor({ dataDir = null, maxEvents = 50000, retentionDays = 14, detail = 'minimo' } = {}) {
    this.events = [];
    this.retentionMs = retentionDays > 0 ? retentionDays * DAY : 0;
    this.detail = detail;
    this.bySession = new Map();
    this.nextId = 1;
    this.maxEvents = maxEvents;
    this.listeners = new Set();
    this.file = null;
    this.fileLines = 0; // líneas en events.jsonl desde la última compactación
    if (dataDir) {
      // Solo el dueño puede leer los eventos (comandos, rutas, salidas).
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      this.file = path.join(dataDir, 'events.jsonl');
      // mkdirSync y appendFileSync solo fijan el modo al crear: un directorio o
      // un fichero de una versión anterior conservaría 0755/0644.
      restrict(dataDir, 0o700);
      for (const f of [this.file, this.file + '.tmp']) if (fs.existsSync(f)) restrict(f, 0o600);
      this.load();
    }
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    // Solo caben maxEvents en memoria: los anteriores ni se procesan.
    const { lines, skipped } = tailLines(this.file, this.maxEvents);
    const since = this.retentionMs ? Date.now() - this.retentionMs : 0;
    let dropped = skipped;
    for (const line of lines) {
      let rec;
      try { rec = JSON.parse(line); } catch { dropped = true; continue; } // línea cortada a mitad de escritura
      // Una línea JSON válida que no es un evento (null, un número, un objeto
      // sin sessionId…) no debe tumbar el arranque: se descarta.
      if (!isStoredEvent(rec) || rec.ts < since) { dropped = true; continue; }
      // Eventos guardados por una versión anterior o con detail=completo: se
      // reducen igual que los nuevos.
      if (this.detail !== 'completo') rec.payload = minimizePayload(rec.hookName, rec.payload);
      this.insert(rec, false);
    }
    // Se reescribe el fichero con lo que queda: sin caducados, sin lo que no
    // cabe en memoria y, por defecto, con los payloads reducidos.
    if (dropped || this.detail !== 'completo') this.compact();
    else this.fileLines = this.events.length;
  }

  /** Quita los eventos más antiguos que la retención y reescribe el fichero. */
  prune(now = Date.now()) {
    if (!this.retentionMs) return 0;
    const since = now - this.retentionMs;
    // Se mira cada evento, no solo el primero: uno con fecha futura al
    // principio no debe impedir la poda de los demás.
    if (!this.events.some((ev) => ev.ts < since)) return 0;
    const before = this.events.length;
    this.events = this.events.filter((ev) => ev.ts >= since);
    this.bySession = new Map();
    for (const ev of this.events) {
      let list = this.bySession.get(ev.sessionId);
      if (!list) this.bySession.set(ev.sessionId, (list = []));
      list.push(ev);
    }
    if (this.file) this.compact();
    return before - this.events.length;
  }

  /**
   * Reescribe el fichero con los eventos en memoria. Se escribe por lotes para
   * no montar todo el fichero en un único string (con detail=completo podría
   * pasar del máximo de V8). Si falla, se deja el fichero como estaba, se
   * aplaza el siguiente intento y no se lanza: un insert no debe fallar por ello.
   */
  compact() {
    const tmp = this.file + '.tmp';
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'w', 0o600);
      for (let i = 0; i < this.events.length; i += COMPACT_BATCH) {
        let chunk = '';
        for (const ev of this.events.slice(i, i + COMPACT_BATCH)) chunk += JSON.stringify(ev) + '\n';
        fs.writeSync(fd, chunk);
      }
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('No se pudo compactar events.jsonl:', err);
      if (fd !== null) try { fs.closeSync(fd); } catch {}
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
    // También tras un fallo: el próximo intento espera a otras 1,2 × maxEvents
    // líneas en vez de repetirse en cada insert.
    this.fileLines = this.events.length;
  }

  insert(rec, persist = true) {
    // El id se guarda en el fichero y se conserva al cargar, para que la vista
    // pueda seguir fusionando por id tras un reinicio. Una línea antigua sin id
    // (o con uno que no avanza) recibe el siguiente libre, en orden de carga.
    // Por debajo de 2^52: un id enorme (fichero editado o dañado) no lleva nextId
    // fuera de los enteros seguros, donde los id se repetirían.
    const kept = !persist && Number.isSafeInteger(rec.id) && rec.id >= this.nextId && rec.id < 2 ** 52;
    const ev = { ...rec, id: kept ? rec.id : this.nextId };
    this.nextId = ev.id + 1;
    this.events.push(ev);
    let list = this.bySession.get(ev.sessionId);
    if (!list) this.bySession.set(ev.sessionId, (list = []));
    list.push(ev);
    if (persist && this.file) {
      fs.appendFileSync(this.file, JSON.stringify(ev) + '\n', { mode: 0o600 });
      this.fileLines++;
    }
    if (this.events.length > this.maxEvents) this.evictOldest();
    // evictOldest solo recorta la memoria: el fichero se reescribe cuando
    // acumula bastantes líneas de más, para que no crezca sin tope.
    if (persist && this.file && this.fileLines > this.maxEvents * 1.2) this.compact();
    if (persist) for (const fn of this.listeners) fn(ev);
    return ev;
  }

  // Descarta el 10 % más antiguo de golpe (no uno a uno en cada evento).
  evictOldest() {
    const keep = Math.max(1, Math.floor(this.maxEvents * 0.9));
    const removed = this.events.splice(0, this.events.length - keep);
    const perSession = new Map();
    for (const ev of removed) perSession.set(ev.sessionId, (perSession.get(ev.sessionId) ?? 0) + 1);
    // Los eventos de cada sesión están en orden: los descartados son sus primeros.
    for (const [id, n] of perSession) {
      const list = this.bySession.get(id);
      if (!list) continue;
      list.splice(0, n);
      if (list.length === 0) this.bySession.delete(id);
    }
  }

  sessionEvents(sessionId) {
    return this.bySession.get(sessionId) ?? [];
  }

  sessionIds() {
    return [...this.bySession.keys()];
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
