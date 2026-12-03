import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { Store, normalize } from '../server/store.js';
import { createApp } from '../server/app.js';
import { TokenStore } from '../server/tokens.js';

let server, base, dataDir;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-store-'));
  server = createApp(new Store({ dataDir }));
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

// SEC-01
test('normalize acepta los identificadores reales de Claude Code', () => {
  const uuid = '3f2b8c1e-9a4d-4e7f-b2c6-1d5e8f9a0b3c';
  const ev = normalize({ session_id: uuid, hook_event_name: 'SubagentStart', agent_id: 'sub-explore-1', agent_type: 'Explore' });
  assert.equal(ev.sessionId, uuid);
  assert.equal(ev.agentId, 'sub-explore-1');
  assert.equal(ev.hookName, 'SubagentStart');
  assert.equal(normalize({ session_id: 'demo-ab12cd34', hook_event_name: 'Stop', agent_id: 'a1b2.c3:d4_e5' }).agentId, 'a1b2.c3:d4_e5');
});

test('normalize rechaza identificadores enormes, raros o que no son texto', () => {
  const big = 'a'.repeat(129);
  assert.equal(normalize({ session_id: big, hook_event_name: 'Stop' }), null);
  assert.equal(normalize({ session_id: 's', hook_event_name: 'Stop', agent_id: big }), null);
  assert.equal(normalize({ session_id: 's', hook_event_name: 'Stop' + 'x'.repeat(64) }), null);
  assert.equal(normalize({ session_id: 's/../x', hook_event_name: 'Stop' }), null);
  assert.equal(normalize({ session_id: 's', hook_event_name: 'Pre Tool' }), null);
  assert.equal(normalize({ session_id: { a: 1 }, hook_event_name: 'Stop' }), null);
  assert.equal(normalize({ session_id: 's', hook_event_name: ['Stop'] }), null);
  const env = { sessionId: 's', agentId: 's', hookName: 'Stop', payload: {} };
  assert.equal(normalize({ ...env, agentClass: { x: 1 } }), null);
  assert.equal(normalize({ ...env, agentClass: 'c'.repeat(65) }), null);
  assert.equal(normalize({ ...env, agentClass: 'claude-code' }).agentClass, 'claude-code');
});

test('POST /api/events con ids de cientos de KB responde 422 y no guarda nada', async () => {
  const huge = 'a'.repeat(300 * 1024);
  const r = await post('/api/events', { agentClass: 'claude-code', sessionId: huge, agentId: huge, hookName: 'Stop', payload: {} });
  assert.equal(r.status, 422);
  const list = await (await fetch(base + '/api/sessions')).json();
  assert.ok(!list.sessions.some((s) => s.id === huge));
});

test('un cuerpo de más de 2 MB se rechaza sin guardarse', async () => {
  // El servidor corta la conexión al pasar del límite: puede llegar el 413 o
  // un error de socket, pero nunca un 200.
  const status = await post('/api/hooks', { session_id: 'grande', hook_event_name: 'Stop', relleno: 'x'.repeat(2 * 1024 * 1024) })
    .then((r) => r.status, () => 'cortada');
  assert.ok(status === 413 || status === 'cortada', `estado inesperado: ${status}`);
  const list = await (await fetch(base + '/api/sessions')).json();
  assert.ok(!list.sessions.some((s) => s.id === 'grande'));
});

test('un hook legítimo de 1,5 MB (un Write grande) se acepta', async () => {
  const r = await post('/api/hooks', { session_id: 'write-grande', hook_event_name: 'PostToolUse', tool_name: 'Write',
    tool_input: { file_path: '/p/a.txt', content: 'x'.repeat(1.5 * 1024 * 1024) } });
  assert.equal(r.status, 200);
});

// SEC-11
test('normalize ignora un timestamp del cliente fuera de [now - 1 h, now + 5 min]', () => {
  const now = 1_700_000_000_000;
  const at = (timestamp) => normalize({ sessionId: 's', hookName: 'Stop', payload: {}, timestamp }, now).ts;
  assert.equal(at(9e15), now);
  assert.equal(at(now + 6 * 60e3), now);
  assert.equal(at(now - 2 * 3600e3), now);
  assert.equal(at(now + 60e3), now + 60e3);
  assert.equal(at(now - 30 * 60e3), now - 30 * 60e3);
});

test('prune poda lo caducado aunque el primer evento tenga fecha futura', () => {
  const store = new Store({ retentionDays: 1 });
  const now = Date.now();
  store.insert({ ts: 9e15, sessionId: 'futuro', agentId: 'futuro', hookName: 'Stop', payload: {} });
  store.insert({ ts: now - 3 * 86400e3, sessionId: 'viejo', agentId: 'viejo', hookName: 'Stop', payload: {} });
  store.insert({ ts: now, sessionId: 'nuevo', agentId: 'nuevo', hookName: 'Stop', payload: {} });
  assert.equal(store.prune(now), 1);
  assert.deepEqual(store.sessionIds().sort(), ['futuro', 'nuevo']);
});

// SEC-09
test('events.jsonl no crece sin tope: se compacta al pasar de 1,2 × maxEvents líneas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-compact-'));
  try {
    const store = new Store({ dataDir: dir, maxEvents: 10 });
    for (let i = 0; i < 100; i++) store.insert({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: {} });
    const lines = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
    assert.ok(lines.length <= 12, `el fichero tiene ${lines.length} líneas`);
    assert.equal(new Store({ dataDir: dir, maxEvents: 10 }).events.at(-1).ts, store.events.at(-1).ts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('load lee por partes y conserva solo las últimas maxEvents líneas, en orden', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-load-'));
  try {
    const now = Date.now();
    // Más de 1 MB, para que las líneas crucen el límite entre lecturas, con
    // caracteres de varios bytes y una línea cortada al final.
    const pad = 'ñ'.repeat(500);
    const recs = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ ts: now, sessionId: `s${i}`, agentId: 'a', hookName: 'Stop', payload: { pad } }));
    fs.writeFileSync(path.join(dir, 'events.jsonl'), recs.join('\n') + '\n{"ts":');
    const store = new Store({ dataDir: dir, maxEvents: 100, detail: 'completo' });
    assert.equal(store.events.length, 99);
    assert.equal(store.events[0].sessionId, 's2901');
    assert.equal(store.events.at(-1).sessionId, 's2999');
    assert.equal(store.events.at(-1).payload.pad, pad);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// SEC-13
test('el directorio de datos y sus ficheros solo los puede leer su dueño', { skip: process.platform === 'win32' }, () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-perm-'));
  const old = process.umask(0o022);
  try {
    const dir = path.join(parent, 'data');
    const mode = (f) => fs.statSync(f).mode & 0o777;
    const store = new Store({ dataDir: dir, maxEvents: 10 });
    store.insert({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: {} });
    assert.equal(mode(dir), 0o700);
    assert.equal(mode(path.join(dir, 'events.jsonl')), 0o600);
    store.compact();
    assert.equal(mode(path.join(dir, 'events.jsonl')), 0o600);
    const tokens = new TokenStore({ dataDir: dir });
    tokens.set({ sessionId: 's', byTool: {}, totals: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, messages: 1 } });
    tokens.flush();
    assert.equal(mode(path.join(dir, 'tokens.json')), 0o600);
  } finally {
    process.umask(old);
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// QA-01, QA-04, QA-10
test('los id de evento se mantienen al reiniciar el Store y los nuevos siguen después', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-ids-'));
  try {
    const ev = (i) => ({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: { i } });
    const store = new Store({ dataDir: dir, maxEvents: 10 });
    for (let i = 0; i < 30; i++) store.insert(ev(i));
    const before = store.events.map((e) => e.id);
    const again = new Store({ dataDir: dir, maxEvents: 10 });
    assert.deepEqual(again.events.map((e) => e.id), before);
    assert.equal(again.insert(ev(30)).id, 31);
    assert.equal(new Store({ dataDir: dir, maxEvents: 10 }).events.at(-1).id, 31);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('las líneas antiguas sin id reciben id en orden de carga y no chocan con las que lo tienen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-ids-old-'));
  try {
    const now = Date.now();
    const line = (o) => JSON.stringify({ ts: now, agentId: 'a', hookName: 'Stop', payload: {}, ...o });
    fs.writeFileSync(path.join(dir, 'events.jsonl'),
      [line({ sessionId: 'v1' }), line({ sessionId: 'v2' }), line({ sessionId: 'n1', id: 7 }), line({ sessionId: 'v3' })].join('\n') + '\n');
    const store = new Store({ dataDir: dir });
    assert.deepEqual(store.events.map((e) => e.id), [1, 2, 7, 8]);
    assert.equal(store.insert({ ts: now, sessionId: 'n2', agentId: 'a', hookName: 'Stop', payload: {} }).id, 9);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// QA-21
test('load descarta líneas JSON válidas que no son un evento y arranca igual', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-load-bad-'));
  try {
    const file = path.join(dir, 'events.jsonl');
    const good = JSON.stringify({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: {} });
    fs.writeFileSync(file, ['null', '42', '{}', '[1]', '"x"', JSON.stringify({ ts: 'ayer', sessionId: 's', hookName: 'Stop' }), good].join('\n') + '\n');
    const store = new Store({ dataDir: dir });
    assert.equal(store.events.length, 1);
    assert.deepEqual(store.sessionIds(), ['s']);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).sessionId, 's');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// QA-09
test('si compact() falla, insert no lanza ni reintenta la compactación en cada evento', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-compact-fail-'));
  const orig = console.error;
  let errors = 0;
  console.error = () => { errors++; };
  try {
    const store = new Store({ dataDir: dir, maxEvents: 10 });
    // Un directorio en el lugar del temporal hace fallar la escritura.
    fs.mkdirSync(path.join(dir, 'events.jsonl.tmp'));
    for (let i = 0; i < 30; i++) store.insert({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: {} });
    assert.equal(store.events.at(-1).id, 30);
    // Tras un fallo se espera a acumular otra tanda de líneas: con 30 eventos
    // y maxEvents=10 son unos pocos intentos, no uno por cada insert.
    assert.ok(errors >= 1 && errors <= 6, `se intentó compactar ${errors} veces`);
  } finally {
    console.error = orig;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compact() escribe por lotes y conserva todos los eventos en orden', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-compact-big-'));
  try {
    const store = new Store({ dataDir: dir, maxEvents: 5000 });
    for (let i = 0; i < 2500; i++) store.insert({ ts: Date.now(), sessionId: `s${i}`, agentId: 'a', hookName: 'Stop', payload: {} }, false);
    store.compact();
    const lines = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2500);
    assert.equal(lines[0].sessionId, 's0');
    assert.equal(lines.at(-1).sessionId, 's2499');
    assert.equal(lines.at(-1).id, 2500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('un id persistido enorme no saca nextId de los enteros seguros', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-ids-big-'));
  try {
    const line = JSON.stringify({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: {}, id: Number.MAX_SAFE_INTEGER });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), line + '\n');
    const store = new Store({ dataDir: dir });
    const a = store.insert({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: {} });
    const b = store.insert({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: {} });
    assert.ok(Number.isSafeInteger(b.id) && b.id > a.id, `${a.id} → ${b.id}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// SEC2-02
test('normalize no retiene el cuerpo original: maxEvents acota la memoria', () => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
  const store = new Store({ maxEvents: 1000 });
  const line = 'x'.repeat(1.5 * 1024 * 1024);
  const before = heap();
  for (const detail of ['minimo', 'completo']) {
    for (let i = 0; i < 100; i++) {
      // Un body nuevo en cada vuelta, como el que devuelve JSON.parse por petición.
      const body = JSON.parse(JSON.stringify({
        session_id: 's', hook_event_name: 'PreToolUse', cwd: line + i,
        tool_name: 'Bash', tool_input: { command: line + i },
      }));
      store.insert(normalize(body, Date.now(), { detail }));
    }
  }
  const grown = (heap() - before) / 1024 / 1024;
  assert.equal(store.events.length, 200);
  assert.ok(grown < 50, `el heap creció ${grown.toFixed(1)} MB con 200 eventos`);
});

// SEC2-08
test('un directorio de datos y un events.jsonl ya existentes se cierran al arrancar, también en modo completo', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-perm-old-'));
  try {
    const mode = (f) => fs.statSync(f).mode & 0o777;
    const file = path.join(dir, 'events.jsonl');
    const line = JSON.stringify({ ts: Date.now(), sessionId: 's', agentId: 's', hookName: 'Stop', payload: {}, id: 1 });
    fs.writeFileSync(file, line + '\n');
    fs.writeFileSync(file + '.tmp', '');
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(file, 0o644);
    fs.chmodSync(file + '.tmp', 0o644);
    const store = new Store({ dataDir: dir, detail: 'completo' });
    assert.equal(store.events.length, 1);
    assert.equal(mode(dir), 0o700);
    assert.equal(mode(file), 0o600);
    assert.equal(mode(file + '.tmp'), 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
