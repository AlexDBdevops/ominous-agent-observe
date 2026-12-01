// Lo que comparten los hooks de observe (eventos y tokens): URL del servidor,
// token y lectura del payload por stdin.
//
// Se instala con este mismo nombre junto a los hooks (~/.claude/hooks/), así
// que el `import './ominous-observe-common.mjs'` vale en el repo y una vez
// instalado. Sin dependencias (Node 22+).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_URL = 'http://127.0.0.1:4982';

/**
 * http solo hacia el propio equipo; fuera de él, https. Solo caracteres
 * seguros: la URL va sin comillas en el comando del hook.
 */
export function isAllowedUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\/[A-Za-z0-9.\-_:[\]/%~]+$/.test(value)) return false;
  let u;
  try { u = new URL(value); } catch { return false; }
  if (u.protocol === 'https:') return true;
  if (u.protocol !== 'http:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * URL base del servidor (argumento, OBSERVE_URL o la de por defecto), sin la
 * barra final. null si isAllowedUrl no la permite: entonces no se envía nada.
 */
export function resolveBase(arg = process.argv[2]) {
  const base = (arg || process.env.OBSERVE_URL || DEFAULT_URL).replace(/\/$/, '');
  return isAllowedUrl(base) ? base : null;
}

/** Token del servidor: OBSERVE_TOKEN o .observe-token junto al script. */
export function readToken(dir = path.dirname(fileURLToPath(import.meta.url))) {
  if (process.env.OBSERVE_TOKEN) return process.env.OBSERVE_TOKEN.trim() || null;
  try { return fs.readFileSync(path.join(dir, '.observe-token'), 'utf8').trim() || null; } catch { return null; }
}

/** Payload del hook, entero, desde stdin. */
export async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}
