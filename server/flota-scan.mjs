// Escáner de sesiones de IA de un equipo: Claude Code (consola, app de escritorio
// y SDK), opencode, Gemini CLI y Codex. Solo lee metadatos (fechas, carpeta,
// título, modelo, tokens): nunca la conversación. Sin dependencias.
// Se usa importado (equipo local) o por SSH en otro equipo (ver flota.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHUNK = 64 * 1024;

function readEdges(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const headLen = Math.min(size, CHUNK);
    const head = Buffer.alloc(headLen);
    fs.readSync(fd, head, 0, headLen, 0);
    let tail = head;
    if (size > CHUNK) {
      tail = Buffer.alloc(CHUNK);
      fs.readSync(fd, tail, 0, CHUNK, size - CHUNK);
    }
    return { head: head.toString('utf8'), tail: tail.toString('utf8') };
  } finally {
    fs.closeSync(fd);
  }
}

const lines = (txt) => txt.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const short = (s, n = 90) => (s ? String(s).replace(/\s+/g, ' ').trim().slice(0, n) : '');

function walk(dir, depth, out = []) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) walk(p, depth - 1, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function recentFiles(files, since, ext) {
  const res = [];
  for (const f of files) {
    if (ext && !f.endsWith(ext)) continue;
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    if (st.mtimeMs >= since) res.push({ f, st });
  }
  return res;
}

// Claude Code: ~/.claude/projects/<carpeta>/<sesión>.jsonl (los subagentes van en subcarpetas).
function claude(home, since) {
  const root = path.join(home, '.claude', 'projects');
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  for (const d of dirs) {
    const files = recentFiles(walk(path.join(root, d.name), 0), since, '.jsonl');
    for (const { f, st } of files) {
      const { head, tail } = readEdges(f, st.size);
      const h = lines(head);
      const t = lines(tail);
      const first = h.find((r) => r.timestamp) ?? {};
      const meta = h.find((r) => r.cwd || r.entrypoint) ?? {};
      const titleRec = [...t].reverse().find((r) => r.type === 'ai-title' || r.type === 'summary' || r.type === 'custom-title');
      const last = [...t].reverse().find((r) => r.timestamp) ?? {};
      const model = [...t].reverse().find((r) => r.message?.model && r.message.model !== '<synthetic>')?.message?.model;
      const ep = meta.entrypoint || 'cli';
      out.push({
        herramienta: 'claude',
        origen: ep === 'claude-desktop' ? 'app (hilos)' : ep === 'cli' ? 'consola' : ep,
        id: path.basename(f, '.jsonl'),
        titulo: short(titleRec?.aiTitle ?? titleRec?.summary ?? titleRec?.customTitle ?? titleRec?.title),
        carpeta: meta.cwd ?? d.name,
        modelo: model ?? '',
        inicio: Date.parse(first.timestamp) || st.birthtimeMs,
        ultimo: Math.max(Date.parse(last.timestamp) || 0, st.mtimeMs),
      });
    }
  }
  return out;
}

// Codex: ~/.codex/sessions/AAAA/MM/DD/rollout-*.jsonl; la primera línea es session_meta.
function codex(home, since) {
  const files = recentFiles(walk(path.join(home, '.codex', 'sessions'), 3), since, '.jsonl');
  return files.map(({ f, st }) => {
    const { head } = readEdges(f, st.size);
    const meta = lines(head).find((r) => r.type === 'session_meta')?.payload ?? {};
    return {
      herramienta: 'codex',
      origen: meta.originator ?? meta.source ?? '',
      id: meta.id ?? path.basename(f, '.jsonl'),
      titulo: '',
      carpeta: meta.cwd ?? '',
      modelo: meta.model ?? meta.model_provider ?? '',
      inicio: Date.parse(meta.timestamp) || st.birthtimeMs,
      ultimo: st.mtimeMs,
    };
  });
}

// Gemini CLI: ~/.gemini/tmp/<proyecto>/chats/session-*.json(l).
function gemini(home, since) {
  const files = recentFiles(walk(path.join(home, '.gemini', 'tmp'), 2), since)
    .filter(({ f }) => /[\\/]chats[\\/]session-.*\.jsonl?$/.test(f));
  return files.map(({ f, st }) => {
    const { head } = readEdges(f, st.size);
    let meta = lines(head)[0] ?? {};
    if (!meta.sessionId) { try { meta = JSON.parse(head); } catch { /* .json grande: solo fechas */ } }
    return {
      herramienta: 'gemini',
      origen: 'consola',
      id: meta.sessionId ?? path.basename(f).replace(/\.jsonl?$/, ''),
      titulo: '',
      carpeta: path.basename(path.dirname(path.dirname(f))),
      modelo: '',
      inicio: Date.parse(meta.startTime) || st.birthtimeMs,
      ultimo: Math.max(Date.parse(meta.lastUpdated) || 0, st.mtimeMs),
    };
  });
}

// opencode: base SQLite ~/.local/share/opencode/opencode.db (tabla session), solo lectura.
async function opencode(home, since) {
  const file = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
  if (!fs.existsSync(file)) return [];
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return [{ herramienta: 'opencode', error: 'este Node no trae node:sqlite' }]; }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("select 1 from sqlite_master where type='table' and name='session'").get()) return [];
    const rows = db.prepare(`select id, parent_id, title, directory, model, agent, cost,
        tokens_input, tokens_output, time_created, time_updated
      from session where time_updated >= ? order by time_updated desc limit 300`).all(since);
    return rows.map((r) => ({
      herramienta: 'opencode',
      origen: r.parent_id ? 'subagente' : (r.agent || 'consola'),
      id: r.id,
      titulo: short(r.title),
      carpeta: r.directory,
      modelo: short(r.model, 40),
      inicio: r.time_created,
      ultimo: r.time_updated,
      tokens: (r.tokens_input || 0) + (r.tokens_output || 0),
      coste: r.cost || 0,
    }));
  } finally {
    db.close();
  }
}

export async function scan({ dias = 3, home = os.homedir() } = {}) {
  const since = Date.now() - dias * 86400e3;
  const fuentes = { claude, codex, gemini, opencode };
  const sesiones = [];
  const errores = [];
  for (const [nombre, fn] of Object.entries(fuentes)) {
    try { sesiones.push(...(await fn(home, since))); } catch (err) { errores.push(`${nombre}: ${err.message}`); }
  }
  return { equipo: os.hostname(), ahora: Date.now(), sesiones: sesiones.filter((s) => !s.error), errores };
}
