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
import { pathToFileURL } from 'node:url';
import { isAllowedUrl, readStdin, readToken, resolveBase } from './ominous-observe-common.mjs';

// scripts/hooks.mjs y quien ya los importaba de aquí.
export { isAllowedUrl, readToken };

async function main() {
  // Hora de llegada del evento: al ir en segundo plano, los POST pueden llegar
  // desordenados y el servidor usa este `timestamp` si viene.
  const now = Date.now();
  const base = resolveBase();
  if (!base) return;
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
