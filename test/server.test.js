import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, normalize } from '../server/store.js';
import { createApp, isLoopbackBind } from '../server/app.js';
import { TokenStore } from '../server/tokens.js';

let server, base, dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-test-'));
  server = createApp(new Store({ dataDir }), { tokens: new TokenStore({ dataDir }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const post = (p, body) =>
  fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('normalize acepta payload crudo y sobre de agent-observe', () => {
  const raw = normalize({ session_id: 's', hook_event_name: 'PreToolUse', cwd: '/x', tool_name: 'Bash' }, 5);
  assert.equal(raw.sessionId, 's');
  assert.equal(raw.hookName, 'PreToolUse');
  assert.equal(raw.ts, 5);
  const env = normalize({ agentClass: 'claude-code', sessionId: 's2', agentId: 'a', hookName: 'Stop', cwd: '/y', payload: { session_id: 's2' }, timestamp: 9 }, 10);
  assert.equal(env.sessionId, 's2');
  assert.equal(env.agentId, 'a');
  assert.equal(env.ts, 9);
  assert.equal(normalize({ foo: 1 }), null);
});

test('recibe hooks, lista sesiones y persiste en JSONL', async () => {
  let r = await post('/api/hooks', { session_id: 'abc12345xyz', hook_event_name: 'UserPromptSubmit', cwd: '/p/demo', prompt: 'Hola' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {}, 'a Claude Code se le responde {}');
  r = await post('/api/events', { agentClass: 'claude-code', sessionId: 'abc12345xyz', agentId: 'abc12345xyz', hookName: 'PreToolUse', cwd: '/p/demo', payload: { tool_name: 'Bash', tool_input: { command: 'ls' } } });
  assert.equal(r.status, 200);

  // El servidor es compartido: se mira solo esta sesión para no depender del orden de los tests.
  const list = await (await fetch(base + '/api/sessions')).json();
  const mine = list.sessions.filter((s) => s.id === 'abc12345xyz');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].title, 'Hola');

  const detail = await (await fetch(base + '/api/sessions/abc12345xyz/events')).json();
  assert.equal(detail.events.length, 2);

  const lines = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8').trim().split('\n')
    .filter((l) => JSON.parse(l).sessionId === 'abc12345xyz');
  assert.equal(lines.length, 2);
  const reloaded = new Store({ dataDir });
  assert.equal(reloaded.sessionEvents('abc12345xyz').length, 2);
});

test('rechaza JSON inválido y eventos incompletos', async () => {
  const bad = await fetch(base + '/api/hooks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  assert.equal(bad.status, 400);
  const incomplete = await post('/api/hooks', { hook_event_name: 'Stop' });
  assert.equal(incomplete.status, 422);
});

test('una web ajena no puede escribir eventos (CSRF)', async () => {
  const body = JSON.stringify({ session_id: 'csrf', hook_event_name: 'Stop' });
  // text/plain es una petición "simple" que el navegador manda sin preflight.
  const plain = await fetch(base + '/api/hooks', { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
  assert.equal(plain.status, 415);
  const foreign = await fetch(base + '/api/hooks', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body,
  });
  assert.equal(foreign.status, 403);
  // Otra app en localhost pero en otro puerto tampoco es este origen.
  const otherPort = await fetch(base + '/api/hooks', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' }, body,
  });
  assert.equal(otherPort.status, 403);
  const list = await (await fetch(base + '/api/sessions')).json();
  assert.ok(!list.sessions.some((s) => s.id === 'csrf'));
});

test('rechaza Hosts ajenos (DNS rebinding)', async () => {
  const http = await import('node:http');
  const status = (host) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: new URL(base).port, path: '/api/sessions', headers: { host } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }).on('error', reject);
  });
  assert.equal(await status('attacker.example:4982'), 403);
  assert.equal(await status('localhost:4982'), 200);
  assert.equal(await status('127.0.0.1:4982'), 200);
});

test('sirve la vista y bloquea path traversal', async () => {
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  const page = await home.text();
  assert.match(page, /observe/);
  assert.match(page, /<meta name="darkreader-lock">/, 'Dark Reader no repinta el tema propio');
  const evil = await fetch(base + '/..%2fpackage.json');
  assert.notEqual(evil.status, 200);
});

test('en modo mínimo recorta la salida de una herramienta a 2000 caracteres', async () => {
  await post('/api/hooks', { session_id: 'big', hook_event_name: 'PostToolUse', tool_name: 'Read', tool_response: 'x'.repeat(100000) });
  const d = await (await fetch(base + '/api/sessions/big/events')).json();
  assert.ok(d.events[0].payload.tool_response.length <= 2100);
});

test('QA-13: en modo completo recorta cada string a 16 KB, también dentro de arrays y objetos', async () => {
  const app = await startApp({ detail: 'completo' });
  try {
    const huge = 'x'.repeat(100000);
    const r = await fetch(app.url + '/api/hooks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'bigfull', hook_event_name: 'PreToolUse', tool_name: 'Write',
        tool_input: { content: huge, edits: [{ old_string: huge, nested: [huge] }] } }),
    });
    assert.equal(r.status, 200);
    const d = await (await fetch(app.url + '/api/sessions/bigfull/events')).json();
    const input = d.events[0].payload.tool_input;
    const suffix = `… [+${100000 - 16 * 1024} car.]`;
    for (const s of [input.content, input.edits[0].old_string, input.edits[0].nested[0]]) {
      assert.equal(s.length, 16 * 1024 + suffix.length);
      assert.ok(s.endsWith(suffix));
    }
  } finally {
    app.stop();
  }
});

test('Store descarta los eventos más antiguos por lotes y mantiene las sesiones coherentes', () => {
  const store = new Store({ maxEvents: 10 });
  for (let i = 0; i < 25; i++) store.insert({ ts: i, sessionId: i % 2 ? 'a' : 'b', hookName: 'Stop', payload: {} });
  assert.ok(store.events.length <= 10);
  const perSession = store.sessionEvents('a').length + store.sessionEvents('b').length;
  assert.equal(perSession, store.events.length);
  assert.equal(store.events.at(-1).ts, 24);
  assert.ok(store.sessionEvents('a').every((e) => store.events.includes(e)));
});

test('POST /api/tokens guarda los números, avisa por el stream y rechaza lo que no lo es', { timeout: 5000 }, async () => {
  const ctrl = new AbortController();
  const stream = await fetch(base + '/api/stream', { signal: ctrl.signal });
  const reader = stream.body.getReader();
  const body = { session_id: 'tok1', byTool: { toolu_x: { input: 1, output: 5, cacheRead: 10, cacheWrite: 0, shared: 1 } },
    totals: { input: 1, output: 5, cacheRead: 10, cacheWrite: 0, messages: 1 } };
  assert.equal((await post('/api/tokens', body)).status, 200);
  let seen = '';
  const decoder = new TextDecoder();
  while (!seen.includes('event: tokens')) {
    const { done, value } = await reader.read();
    if (done) assert.fail('stream cerrado sin event: tokens');
    seen += decoder.decode(value, { stream: true });
  }
  assert.match(seen, /"sessionId":"tok1"/);
  ctrl.abort();
  const t = await (await fetch(base + '/api/sessions/tok1/tokens')).json();
  assert.equal(t.available, true);
  assert.equal(t.byTool.toolu_x.output, 5);
  assert.equal((await post('/api/tokens', { ...body, totals: { ...body.totals, input: 'mucho' } })).status, 422);
  // Una foto más antigua (menos mensajes) que llega tarde no pisa la nueva.
  await post('/api/tokens', { ...body, totals: { ...body.totals, messages: 3 } });
  const stale = await (await post('/api/tokens', { ...body, byTool: {}, totals: { ...body.totals, messages: 2 } })).json();
  assert.ok(stale.ignored);
  assert.equal((await (await fetch(base + '/api/sessions/tok1/tokens')).json()).totals.messages, 3);
  // Desde otra web no se puede escribir.
  const r = await fetch(base + '/api/tokens', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify(body) });
  assert.equal(r.status, 403);
});

test('un cwd que no es texto no rompe la lista de sesiones', async () => {
  assert.equal((await post('/api/hooks', { session_id: 'cwdraro', hook_event_name: 'Stop', cwd: 123 })).status, 200);
  const r = await fetch(base + '/api/sessions');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).sessions.find((s) => s.id === 'cwdraro').project, 'sin proyecto');
});

// Arranca otra instancia con opciones propias y devuelve su URL base.
async function startApp(opts) {
  const s = createApp(new Store({}), opts);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, stop: () => { s.closeAllConnections(); s.close(); } };
}

test('SEC-05: envía cabeceras de seguridad en la vista y en la API', async () => {
  for (const p of ['/', '/app.js', '/api/sessions']) {
    const r = await fetch(base + p);
    await r.arrayBuffer();
    const csp = r.headers.get('content-security-policy') ?? '';
    for (const d of ["default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) {
      assert.ok(csp.includes(d), `${p}: falta ${d} en la CSP`);
    }
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer', p);
    assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin', p);
  }
  // La vista no carga recursos externos que la CSP bloquearía.
  const page = await (await fetch(base + '/')).text();
  assert.doesNotMatch(page, /(href|src)="https?:/i);
});

test('SEC-10: /api/stream rechaza clientes por encima del tope', async () => {
  const app = await startApp({ maxStreamClients: 2 });
  try {
    const ctrl = new AbortController();
    const a = await fetch(app.url + '/api/stream', { signal: ctrl.signal });
    const b = await fetch(app.url + '/api/stream', { signal: ctrl.signal });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const c = await fetch(app.url + '/api/stream');
    assert.equal(c.status, 503);
    await c.arrayBuffer();
    ctrl.abort();
  } finally {
    app.stop();
  }
});

test('SEC-04: con OBSERVE_TOKEN la API exige el token (Bearer o cookie)', async () => {
  const token = 'prueba-' + 'x'.repeat(24);
  const app = await startApp({ token });
  const json = { 'content-type': 'application/json' };
  const body = JSON.stringify({ session_id: 'tk', hook_event_name: 'Stop' });
  const status = async (p, init) => { const r = await fetch(app.url + p, init); await r.arrayBuffer(); return r.status; };
  try {
    // Sin token: ni leer ni escribir ni stream.
    assert.equal(await status('/api/sessions'), 401);
    assert.equal(await status('/api/stream'), 401);
    assert.equal(await status('/api/hooks', { method: 'POST', headers: json, body }), 401);
    assert.equal(await status('/api/sessions', { headers: { authorization: 'Bearer otro' } }), 401);
    // Con Bearer.
    const auth = { authorization: `Bearer ${token}` };
    assert.equal(await status('/api/hooks', { method: 'POST', headers: { ...json, ...auth }, body }), 200);
    const list = await (await fetch(app.url + '/api/sessions', { headers: auth })).json();
    assert.ok(list.sessions.some((s) => s.id === 'tk'));
    // La vista con ?token= deja una cookie HttpOnly y quita el token de la URL.
    const r = await fetch(app.url + '/?token=' + token, { redirect: 'manual' });
    await r.arrayBuffer();
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/');
    const cookie = r.headers.get('set-cookie') ?? '';
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    const pair = cookie.split(';')[0];
    assert.equal(await status('/api/sessions', { headers: { cookie: pair } }), 200);
    const ctrl = new AbortController();
    const stream = await fetch(app.url + '/api/stream', { headers: { cookie: pair }, signal: ctrl.signal });
    assert.equal(stream.status, 200);
    ctrl.abort();
    // Un token falso en la URL no deja cookie.
    const bad = await fetch(app.url + '/?token=malo', { redirect: 'manual' });
    await bad.arrayBuffer();
    assert.equal(bad.headers.get('set-cookie'), null);
    // El healthcheck sigue respondiendo, pero sin datos.
    const h = await fetch(app.url + '/api/health');
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true });
  } finally {
    app.stop();
  }
});

test('SEC-04: detecta si se escucha fuera de loopback', () => {
  for (const h of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.0.0.2']) assert.equal(isLoopbackBind(h), true, h);
  for (const h of ['0.0.0.0', '::', '192.168.1.20', '', 'mi-equipo.local']) assert.equal(isLoopbackBind(h), false, h);
});

// SEC2-01: una petición con un request-target que new URL no acepta no debe
// tirar el proceso; se responde 400 y el servidor sigue atendiendo.
test('request-target inválido responde 400 sin tumbar el servidor', async () => {
  const net = await import('node:net');
  const raw = (target) =>
    new Promise((resolve, reject) => {
      const { port } = server.address();
      const s = net.connect(port, '127.0.0.1', () => {
        s.end(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      });
      let out = '';
      s.on('data', (d) => (out += d));
      s.on('end', () => resolve(out));
      s.on('error', reject);
    });
  for (const target of ['//', 'http://[', '/%E0%A4%A', '/api/sessions/%E0%A4%A/events']) {
    const out = await raw(target);
    assert.match(out, /^HTTP\/1\.1 400 /, `target ${target}`);
  }
  const res = await fetch(base + '/api/health');
  assert.equal(res.status, 200);
});

// Un rechazo de promesa sin capturar se registra y no cierra el proceso.
test('index.js registra un unhandledRejection sin terminar el proceso', async () => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const index = pathToFileURL(path.resolve(import.meta.dirname, '../server/index.js')).href;
  const probe = createApp(new Store({}));
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const code = `await import(${JSON.stringify(index)});
    Promise.reject(new Error('rechazo-de-prueba'));
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 300);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, OBSERVE_PORT: String(port), OBSERVE_DATA_DIR: '', OBSERVE_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (c) => (err += c));
  const exit = await new Promise((r) => child.on('close', r));
  assert.match(err, /rechazo-de-prueba/);
  assert.equal(exit, 0, `el proceso terminó con ${exit}: ${err}`);
});
