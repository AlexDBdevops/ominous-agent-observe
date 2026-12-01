// Instala o quita los hooks de Claude Code que alimentan observe.
//
//   npm run hooks:install                      añade los hooks a ~/.claude/settings.json
//   npm run hooks:uninstall                    los quita
//   node scripts/hooks.mjs install --dry-run   enseña qué cambiaría, sin escribir nada
//   node scripts/hooks.mjs install --url http://127.0.0.1:5000   otro puerto
//   node scripts/hooks.mjs install --token <token>   manda Authorization: Bearer <token>
//
// - Eventos: hook `command` en segundo plano (async) en cada evento que ejecuta
//   hooks/observe-events.mjs (copiado a ~/.claude/hooks/) y manda el payload a
//   POST /api/hooks. La respuesta se descarta: observe no puede aprobar
//   herramientas ni meter contexto en la sesión (los hooks `http` sí podían).
// - Tokens: hook `command` en segundo plano (async) en PostToolUse, Stop y SubagentStop que ejecuta
//   hooks/observe-tokens.mjs (copiado a ~/.claude/hooks/) y manda solo números.
// - Los dos importan hooks/ominous-observe-common.mjs (URL, token y stdin), que
//   se copia con ellos.
// http solo hacia el propio equipo; para otro host hace falta https.
// No toca otros hooks, no duplica los que ya existen, quita los `http` de
// versiones anteriores y guarda una copia de seguridad de settings.json (con
// sus mismos permisos, solo las más recientes) antes de escribir.
// CLAUDE_CONFIG_DIR cambia la carpeta.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isAllowedUrl } from '../hooks/ominous-observe-common.mjs';

export { isAllowedUrl };

export const EVENT_HOOKS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'InstructionsLoaded', 'PreToolUse', 'PostToolUse',
  'PostToolUseFailure', 'Stop', 'SubagentStart', 'SubagentStop'];
// Tras cada herramienta (tokens casi en vivo) y al final de cada turno.
export const TOKEN_HOOKS = ['PostToolUse', 'Stop', 'SubagentStop'];
const TOOL_HOOKS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
// Cierres de sesión, turno y subagente: síncronos (con timeout corto) para que
// no se pierdan si Claude Code termina sin esperar a los procesos en segundo
// plano. Siguen sin canal de control: el script no escribe en stdout y sale con 0.
export const SYNC_EVENT_HOOKS = new Set(['SessionEnd', 'Stop', 'SubagentStop']);
export const SYNC_TIMEOUT = 5;
export const SCRIPT_NAME = 'ominous-observe-tokens.mjs';
export const EVENTS_SCRIPT_NAME = 'ominous-observe-events.mjs';
// Lo que comparten los dos hooks; va con este mismo nombre porque lo importan.
export const COMMON_SCRIPT_NAME = 'ominous-observe-common.mjs';
export const TOKEN_FILE = '.observe-token';
// Copias de seguridad de settings.json que se guardan (las más recientes).
export const KEEP_BACKUPS = 5;

// Hooks http de versiones anteriores: se quitan al instalar y al desinstalar,
// pero solo los de observe (en este equipo, o en la --url indicada). Un hook
// http de otra herramienta que también acabe en /api/hooks no se toca.
const isLoopbackUrl = (u) => {
  try {
    const host = new URL(u).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
  } catch { return false; }
};
const isOldHttpFor = (url) => (h) => h?.type === 'http' && typeof h.url === 'string' && /\/api\/hooks$/.test(h.url)
  && (isLoopbackUrl(h.url) || (typeof url === 'string' && h.url === url.replace(/\/$/, '') + '/api/hooks'));
const isCommandFor = (name) => (h) => h?.type === 'command' && typeof h.command === 'string' && h.command.includes(name);
const isTokensCommand = isCommandFor(SCRIPT_NAME);
const isEventsCommand = isCommandFor(EVENTS_SCRIPT_NAME);
const kindFor = (url) => { const isOldHttp = isOldHttpFor(url); return (h) => (isOldHttp(h) ? 'eventos (http)' : isEventsCommand(h) ? 'eventos (command)' : isTokensCommand(h) ? 'tokens (command)' : null); };

/** Comando de un hook (barras normales: vale en bash y en Windows). */
export const tokenCommand = (scriptPath, url) => `node "${scriptPath.replace(/\\/g, '/')}" ${url}`;

/** Quita de `out.hooks` los hooks que cumplan `match` (y los grupos o eventos que queden vacíos). */
function removeWhere(out, match, label, list) {
  for (const [event, groups] of Object.entries(out.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const g of groups) {
      const hooks = (g.hooks ?? []).filter((h) => {
        if (!match(h)) return true;
        list.push(`${event}: ${label(h)}`);
        return false;
      });
      if (hooks.length) kept.push({ ...g, hooks });
    }
    if (kept.length) out.hooks[event] = kept;
    else delete out.hooks[event];
  }
}

/**
 * Devuelve { settings, added } con los hooks de observe añadidos a `settings`
 * (no lo modifica). Si un hook igual ya existe en ese evento, no lo repite; si
 * es de una versión anterior, lo pone al día en su sitio. Los hooks http
 * antiguos se quitan.
 */
export function installHooks(settings, { url, scriptPath, eventsPath }) {
  const out = structuredClone(settings ?? {});
  out.hooks ??= {};
  const added = [];
  const kind = kindFor(url);
  removeWhere(out, isOldHttpFor(url), (h) => `${kind(h)} antiguo, quitado`, added);
  const ensure = (event, hook, isSame, label) => {
    const groups = (out.hooks[event] ??= []);
    for (const g of groups) {
      const i = (g.hooks ?? []).findIndex(isSame);
      if (i === -1) continue;
      if (JSON.stringify(g.hooks[i]) !== JSON.stringify(hook)) {
        g.hooks[i] = hook;
        added.push(`${event}: ${label}, actualizado`);
      }
      return;
    }
    groups.push(TOOL_HOOKS.has(event) ? { matcher: '*', hooks: [hook] } : { hooks: [hook] });
    added.push(`${event}: ${label}`);
  };
  // En segundo plano: Claude sigue trabajando sin esperar y no lee su salida.
  // Los cierres van síncronos (ver SYNC_EVENT_HOOKS).
  for (const ev of EVENT_HOOKS) {
    const sync = SYNC_EVENT_HOOKS.has(ev);
    const hook = sync
      ? { type: 'command', command: tokenCommand(eventsPath, url), timeout: SYNC_TIMEOUT }
      : { type: 'command', command: tokenCommand(eventsPath, url), async: true };
    ensure(ev, hook, isEventsCommand, sync ? 'eventos (command)' : 'eventos (command, async)');
  }
  for (const ev of TOKEN_HOOKS) ensure(ev, { type: 'command', command: tokenCommand(scriptPath, url), async: true }, isTokensCommand, 'tokens (command, async)');
  return { settings: out, added };
}

/** Devuelve { settings, removed } sin los hooks de observe, también los http antiguos. */
export function uninstallHooks(settings, { url } = {}) {
  const out = structuredClone(settings ?? {});
  const removed = [];
  const kind = kindFor(url);
  removeWhere(out, (h) => kind(h) !== null, kind, removed);
  if (out.hooks && !Object.keys(out.hooks).length) delete out.hooks;
  return { settings: out, removed };
}

/** Copias de seguridad propias (settings.json.bak-AAAAMMDD-HHMMSS[-n]), de la más antigua a la más reciente. */
function listBackups(settingsFile) {
  const base = path.basename(settingsFile);
  const re = new RegExp(`^${base.replace(/\./g, '\\.')}\\.bak-(\\d{8})-(\\d{6})(?:-(\\d+))?$`);
  let names = [];
  try { names = fs.readdirSync(path.dirname(settingsFile)); } catch { return []; }
  return names
    .map((f) => { const m = re.exec(f); return m && { f, key: [m[1] + m[2], Number(m[3] ?? 0)] }; })
    .filter(Boolean)
    .sort((a, b) => (a.key[0] < b.key[0] ? -1 : a.key[0] > b.key[0] ? 1 : a.key[1] - b.key[1]))
    .map(({ f }) => path.join(path.dirname(settingsFile), f));
}

function main() {
  const [action] = process.argv.slice(2);
  const flag = (name) => { const i = process.argv.indexOf('--' + name); return i > -1 ? (process.argv[i + 1] ?? '') : null; };
  const dryRun = process.argv.includes('--dry-run');
  const url = (flag('url') || process.env.OBSERVE_URL || 'http://127.0.0.1:4982').replace(/\/$/, '');
  const token = flag('token');
  if (!['install', 'uninstall'].includes(action) || !isAllowedUrl(url) || (token !== null && !/^[\x21-\x7e]+$/.test(token))) {
    console.error('Uso: node scripts/hooks.mjs install|uninstall [--dry-run] [--url http://127.0.0.1:4982] [--token <token>]');
    console.error('     http solo hacia 127.0.0.1, localhost o [::1]; para otro host, https.');
    process.exit(2);
  }

  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const settingsFile = path.join(configDir, 'settings.json');
  const hooksDir = path.join(configDir, 'hooks');
  const scriptPath = path.join(hooksDir, SCRIPT_NAME);
  const eventsPath = path.join(hooksDir, EVENTS_SCRIPT_NAME);
  const commonPath = path.join(hooksDir, COMMON_SCRIPT_NAME);
  const tokenFile = path.join(hooksDir, TOKEN_FILE);

  // Se lee una sola vez y con ese mismo texto se hace la copia de seguridad,
  // sin comprobar antes si existe (evita carreras con otro proceso).
  let raw = null;
  let settings = {};
  // Permisos del original: settings.json puede tener secretos en `env`.
  let fileMode = 0o600;
  try {
    raw = fs.readFileSync(settingsFile, 'utf8');
    settings = JSON.parse(raw);
    fileMode = fs.statSync(settingsFile).mode & 0o777;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`No se puede leer ${settingsFile} (${err.message}). No se ha cambiado nada.`);
      process.exit(1);
    }
  }

  const result = action === 'install' ? installHooks(settings, { url, scriptPath, eventsPath }) : uninstallHooks(settings, { url });
  const changes = action === 'install' ? result.added : result.removed;
  console.log(`${settingsFile}`);
  console.log(changes.length ? changes.map((c) => `  ${/quitado$/.test(c) || action !== 'install' ? '-' : '+'} ${c}`).join('\n') : '  (sin cambios: ya estaba así)');
  if (token !== null && action === 'install') console.log(`  token → ${tokenFile} (solo lo lee tu usuario)`);
  if (dryRun) { console.log('\n--dry-run: no se ha escrito nada.'); return; }

  const source = (name) => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', name);
  if (action === 'install') {
    // Los scripts se copian: los hooks siguen funcionando aunque muevas o borres el repo.
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.copyFileSync(source(COMMON_SCRIPT_NAME), commonPath);
    fs.copyFileSync(source('observe-events.mjs'), eventsPath);
    fs.copyFileSync(source('observe-tokens.mjs'), scriptPath);
    console.log(`  scripts de eventos y tokens → ${hooksDir}`);
    if (token !== null) {
      fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
      fs.chmodSync(tokenFile, 0o600);
    }
  } else {
    for (const f of [eventsPath, scriptPath, commonPath, tokenFile]) {
      try {
        fs.unlinkSync(f);
        console.log(`  borrado ${f}`);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    // Estado de la lectura incremental (solo números de tokens).
    fs.rmSync(path.join(hooksDir, '.observe-tokens-state'), { recursive: true, force: true });
  }

  if (changes.length) {
    fs.mkdirSync(configDir, { recursive: true });
    if (raw !== null) {
      // Nunca se pisa una copia anterior: si el nombre ya existe, se numera.
      // La copia nunca es más visible que el original ni que el propio usuario.
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
      for (let n = 0; ; n++) {
        const backup = `${settingsFile}.bak-${stamp}${n ? '-' + n : ''}`;
        try {
          fs.writeFileSync(backup, raw, { flag: 'wx', mode: fileMode & 0o600 });
          console.log(`  copia de seguridad → ${backup}`);
          break;
        } catch (err) {
          if (err.code !== 'EEXIST' || n > 100) throw err;
        }
      }
      // Solo las más recientes.
      for (const old of listBackups(settingsFile).slice(0, -KEEP_BACKUPS)) fs.rmSync(old, { force: true });
    }
    // Escritura atómica: un temporal, con los permisos del original, que lo sustituye.
    const tmp = `${settingsFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(result.settings, null, 2) + '\n', { flag: 'wx', mode: fileMode });
    fs.chmodSync(tmp, fileMode);
    fs.renameSync(tmp, settingsFile);
  }
  if (action === 'install') {
    console.log('\nListo. Las sesiones nuevas de Claude Code ya envían eventos; los tokens llegan unos segundos después de cada herramienta (necesita Node en el equipo).');
  } else {
    console.log('\nListo. Las sesiones nuevas de Claude Code ya no envían nada a observe.');
    const backups = listBackups(settingsFile);
    if (backups.length) {
      console.log(`\nQuedan ${backups.length} copias de seguridad de settings.json (pueden tener secretos de "env"); bórralas si no las necesitas:`);
      for (const b of backups) console.log(`  ${b}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
