// Panel de flota: junta las sesiones de IA de este equipo y de otros por SSH.
// OBSERVE_FLOTA_SSH=inferno,otro  (alias de ~/.ssh/config; solo red local, sin puertos nuevos)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scan } from './flota-scan.mjs';

const SCAN_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'flota-scan.mjs');

function remote(host, dias) {
  const code = fs.readFileSync(SCAN_FILE, 'utf8') +
    `\nscan({ dias: ${Number(dias)} }).then((r) => process.stdout.write(JSON.stringify(r)));\n`;
  return new Promise((resolve) => {
    const p = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, 'node --no-warnings --input-type=module -'],
      { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), 20000);
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    p.on('error', (e) => { err += e.message; });
    p.on('close', () => {
      clearTimeout(timer);
      try { resolve({ ...JSON.parse(out), alias: host }); }
      catch { resolve({ equipo: host, alias: host, sesiones: [], errores: [short(err) || 'sin respuesta por SSH'] }); }
    });
    p.stdin.end(code);
  });
}

const short = (s) => String(s).trim().split('\n').slice(-2).join(' ').slice(0, 200);

export function createFlota({ hosts = [], dias = 3, ttlMs = 15000 } = {}) {
  let cache = null;
  let pending = null;
  return async function get() {
    if (cache && Date.now() - cache.ahora < ttlMs) return cache;
    if (pending) return pending;
    pending = (async () => {
      const equipos = await Promise.all([
        scan({ dias }).then((r) => ({ ...r, alias: 'local' })),
        ...hosts.map((h) => remote(h, dias)),
      ]);
      cache = { ahora: Date.now(), dias, equipos };
      pending = null;
      return cache;
    })();
    return pending;
  };
}
