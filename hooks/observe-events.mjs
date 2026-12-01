#!/usr/bin/env node
// Hook de Claude Code (todos los eventos, en segundo plano con "async": true)
// que reenvía el payload del hook a POST /api/hooks de observe.
//
// Sustituye a los hooks `http`: Claude Code obedece la respuesta de un hook
// http (puede aprobar herramientas o meter contexto), y cualquiera que ocupe el
// puerto podría responder. Este script descarta la respuesta y no escribe nada
// en stdout, así que observe solo mira: no tiene canal de control.
//
// Uso (lo configura `npm run hooks:install`):
//   node observe-events.mjs [http://127.0.0.1:4982]   ← payload del hook por stdin
//
// Si existe .observe-token junto al script (u OBSERVE_TOKEN), manda
// Authorization: Bearer <token>.
//
// Sin dependencias (Node 22+). Nunca bloquea la sesión: ante cualquier fallo
// termina en silencio con código 0 y sin escribir nada en stdout.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

/** Token del servidor: OBSERVE_TOKEN o .observe-token junto al script. */
export function readToken(dir = path.dirname(fileURLToPath(import.meta.url))) {
  if (process.env.OBSERVE_TOKEN) return process.env.OBSERVE_TOKEN.trim() || null;
  try { return fs.readFileSync(path.join(dir, '.observe-token'), 'utf8').trim() || null; } catch { return null; }
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  // Hora de llegada del evento: al ir en segundo plano, los POST pueden llegar
  // desordenados y el servidor usa este `timestamp` si viene.
  const now = Date.now();
  const base = (process.argv[2] || process.env.OBSERVE_URL || 'http://127.0.0.1:4982').replace(/\/$/, '');
  if (!isAllowedUrl(base)) return;
  const hook = JSON.parse(await readStdin());
  if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return;
  const headers = { 'content-type': 'application/json' };
  const token = readToken();
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + '/api/hooks', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...hook, timestamp: now }),
    signal: AbortSignal.timeout(3000),
  });
  // La respuesta se descarta: nunca llega a Claude Code.
  await res.body?.cancel();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => {}).finally(() => process.exit(0));
}
