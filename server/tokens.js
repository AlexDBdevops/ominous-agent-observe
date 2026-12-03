// Tokens por herramienta. Los envía el hook hooks/observe-tokens.mjs, que lee
// el transcript en el equipo y manda solo números: el servidor nunca ve la
// conversación. Aquí se validan, se guardan por sesión y se persisten.
import fs from 'node:fs';
import path from 'node:path';

const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const MAX_TOOLS = 20000;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Mismo formato de session_id que el Store (server/store.js).
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
// Topes de memoria (SEC2-03). Cada herramienta ocupa ~140 bytes en memoria:
// MAX_TOTAL_TOOLS acota todas las sesiones a unas decenas de MB, y
// MAX_PENDING, las sesiones que el Store aún no conoce.
const MAX_TOTAL_TOOLS = 500000;
const MAX_PENDING = 50;

const count = (v) => (Number.isFinite(v) && v >= 0 && v < 1e12 ? Math.floor(v) : null);

/**
 * Valida lo que envía el hook y devuelve una copia limpia (solo los campos
 * conocidos, números enteros no negativos) o null si no es válido.
 */
export function sanitizeTokens(body) {
  if (!body || typeof body !== 'object') return null;
  const sessionId = body.session_id;
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null;
  const t = body.totals;
  if (!t || typeof t !== 'object') return null;
  const totals = {};
  for (const k of [...FIELDS, 'messages']) if ((totals[k] = count(t[k])) === null) return null;
  const byTool = {};
  const entries = Object.entries(body.byTool && typeof body.byTool === 'object' ? body.byTool : {});
  if (entries.length > MAX_TOOLS) return null;
  for (const [id, u] of entries) {
    if (!ID_RE.test(id) || !u || typeof u !== 'object') return null;
    const clean = {};
    for (const k of FIELDS) if ((clean[k] = count(u[k])) === null) return null;
    clean.shared = Math.min(1000, Math.max(1, count(u.shared) ?? 1));
    byTool[id] = clean;
  }
  return { sessionId, byTool, totals };
}

// El hook manda tokens tras cada herramienta: tokens.json (todas las sesiones)
// se guarda como mucho una vez cada SAVE_DELAY_MS, no en cada envío.
const SAVE_DELAY_MS = 3000;

export class TokenStore {
  constructor({ dataDir = null, saveDelayMs = SAVE_DELAY_MS, maxTools = MAX_TOTAL_TOOLS, maxPending = MAX_PENDING } = {}) {
    this.bySession = new Map(); // sessionId → { byTool, totals }, de la menos a la más reciente
    this.pending = new Set(); // sesiones que el Store aún no conocía al recibirlas
    this.tools = 0; // herramientas guardadas entre todas las sesiones
    this.maxTools = maxTools;
    this.maxPending = maxPending;
    this.file = dataDir ? path.join(dataDir, 'tokens.json') : null;
    this.saveDelayMs = saveDelayMs;
    this.timer = null;
    if (this.file && fs.existsSync(this.file)) {
      try {
        for (const [id, v] of Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8')))) {
          const clean = sanitizeTokens({ session_id: id, ...v });
          if (clean) this.put(id, clean);
        }
        this.enforceLimit(null);
      } catch { /* fichero dañado: se empieza de cero */ }
    }
  }

  /**
   * Sustituye los tokens de la sesión (el hook manda siempre la sesión entera).
   * Con herramientas en paralelo corren varios hooks a la vez y una foto
   * antigua puede llegar después de una nueva: si trae menos mensajes del
   * modelo que la guardada, se ignora. Devuelve si se guardó.
   *
   * known = false: el Store aún no tiene eventos de la sesión (puede ganar la
   * carrera al primer evento). Esas sesiones se guardan en un cupo pequeño
   * (maxPending) que desaloja la más antigua. Además, si se pasa del tope
   * global de herramientas, se olvidan las sesiones menos recientes (SEC2-03).
   */
  set({ sessionId, byTool, totals }, { known = true } = {}) {
    const prev = this.bySession.get(sessionId);
    if (prev && totals.messages < prev.totals.messages) return false;
    this.put(sessionId, { byTool, totals });
    this.pending.delete(sessionId);
    if (!known) {
      this.pending.add(sessionId);
      for (const id of this.pending) {
        if (this.pending.size <= this.maxPending) break;
        if (id !== sessionId) this.forget(id);
      }
    }
    this.enforceLimit(sessionId);
    this.scheduleSave();
    return true;
  }

  /** Guarda la sesión como la más reciente y lleva la cuenta de herramientas. */
  put(sessionId, { byTool, totals }) {
    this.forget(sessionId);
    this.bySession.set(sessionId, { byTool, totals });
    this.tools += Object.keys(byTool).length;
  }

  forget(sessionId) {
    const prev = this.bySession.get(sessionId);
    if (!prev) return false;
    this.tools -= Object.keys(prev.byTool).length;
    this.bySession.delete(sessionId);
    this.pending.delete(sessionId);
    return true;
  }

  /** Olvida las sesiones menos recientes hasta quedar dentro de maxTools (salvo keep). */
  enforceLimit(keep) {
    for (const id of this.bySession.keys()) {
      if (this.tools <= this.maxTools) break;
      if (id !== keep) this.forget(id);
    }
  }

  get(sessionId) {
    const t = this.bySession.get(sessionId);
    return t ? { available: true, ...t } : { available: false, byTool: {}, totals: null };
  }

  /** Olvida las sesiones que ya no tienen eventos (caducidad o límite). */
  retain(sessionIds) {
    let changed = false;
    for (const id of this.bySession.keys()) if (!sessionIds.has(id) && this.forget(id)) changed = true;
    if (changed) this.scheduleSave();
  }

  /** Programa un guardado si no hay ya uno pendiente. */
  scheduleSave() {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => {
      try {
        this.flush();
      } catch (err) {
        console.error('no se pudo guardar tokens.json:', err.message);
      }
    }, this.saveDelayMs);
    this.timer.unref();
  }

  /** Escribe ya lo pendiente (al cerrar el servidor). */
  flush() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.save();
  }

  save() {
    if (!this.file) return;
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.bySession)), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
