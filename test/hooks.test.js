import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installHooks, uninstallHooks, isAllowedUrl, isLoopbackHost, EVENT_HOOKS, TOKEN_HOOKS, SYNC_EVENT_HOOKS, SYNC_TIMEOUT, TOKENS_SCRIPT_NAME, EVENTS_SCRIPT_NAME, COMMON_SCRIPT_NAME } from '../scripts/hooks.mjs';

const url = 'http://127.0.0.1:4982';
const tokensPath = '/home/u/.claude/hooks/' + TOKENS_SCRIPT_NAME;
const eventsPath = '/home/u/.claude/hooks/' + EVENTS_SCRIPT_NAME;
const opts = { url, tokensPath, eventsPath };
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'hooks.mjs');
const EVENTS_HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'observe-events.mjs');
const TOKENS_HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks', 'observe-tokens.mjs');

// Configuración real de alguien: otros hooks, un plugin y uno nuestro (http,
// de una versión anterior) ya puesto.
const existing = {
  model: 'opus',
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'mi-linter.sh' }] }],
    Stop: [{ hooks: [{ type: 'http', url: url + '/api/hooks', timeout: 2 }] }],
  },
};

const mode = (f) => fs.statSync(f).mode & 0o777;

// Lanza un script con stdin y espera a que termine sin bloquear el proceso (el
// servidor de prueba corre en este mismo proceso).
function run(file, args, input, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env } });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.end(input);
  });
}

test('install añade eventos y tokens sin tocar lo demás ni duplicar', () => {
  const { settings, added } = installHooks(existing, opts);
  assert.equal(settings.model, 'opus');
  assert.deepEqual(settings.hooks.PreToolUse[0], existing.hooks.PreToolUse[0], 'el hook ajeno sigue igual');
  for (const ev of EVENT_HOOKS) {
    const hooks = settings.hooks[ev].flatMap((g) => g.hooks);
    // SEC-08: nada de hooks http, cuya respuesta Claude Code obedece.
    assert.equal(hooks.filter((h) => h.type === 'http').length, 0, `sin hooks http en ${ev}`);
    const evs = hooks.filter((h) => h.type === 'command' && h.command.includes(EVENTS_SCRIPT_NAME));
    assert.equal(evs.length, 1, `un solo hook de eventos en ${ev}`);
    // Los cierres van síncronos para no perderse al terminar la sesión.
    const expected = SYNC_EVENT_HOOKS.has(ev)
      ? { type: 'command', command: `node "${eventsPath}" ${url}`, timeout: SYNC_TIMEOUT }
      : { type: 'command', command: `node "${eventsPath}" ${url}`, async: true };
    assert.deepEqual(evs[0], expected, ev);
  }
  for (const ev of TOKEN_HOOKS) {
    const tok = settings.hooks[ev].flatMap((g) => g.hooks).filter((h) => h.type === 'command' && h.command.includes(TOKENS_SCRIPT_NAME));
    assert.equal(tok.length, 1, `un solo hook de tokens en ${ev}`);
    assert.deepEqual(tok[0], { type: 'command', command: `node "${tokensPath}" ${url}`, async: true });
  }
  assert.ok(added.includes('Stop: eventos (http) antiguo, quitado'), 'migra el hook http de una instalación anterior');
  assert.equal(settings.hooks.PreToolUse.at(-1).matcher, '*');
  assert.equal(existing.hooks.Stop.length, 1, 'no modifica el objeto original');
  // Instalar dos veces no cambia nada.
  assert.deepEqual(installHooks(settings, opts).added, []);
});

test('uninstall quita solo lo de observe y deja lo ajeno', () => {
  const installed = installHooks(existing, opts).settings;
  const { settings, removed } = uninstallHooks(installed, { url });
  assert.deepEqual(settings, { model: 'opus', hooks: { PreToolUse: existing.hooks.PreToolUse } });
  assert.equal(removed.length, EVENT_HOOKS.length + TOKEN_HOOKS.length);
});

test('uninstall quita también los hooks http de versiones anteriores', () => {
  const both = { hooks: { Stop: [{ hooks: [
    { type: 'http', url: 'http://127.0.0.1:5000/api/hooks', timeout: 2 },
    { type: 'command', command: `node "${eventsPath}" ${url}`, async: true },
    { type: 'command', command: 'otro.sh' },
  ] }] } };
  const { settings, removed } = uninstallHooks(both, { url });
  assert.deepEqual(settings, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'otro.sh' }] }] } });
  assert.equal(removed.length, 2);
});

test('install pone al día el hook de tokens de una versión anterior sin duplicarlo', () => {
  const old = { hooks: { Stop: [{ hooks: [
    { type: 'http', url: url + '/api/hooks', timeout: 2 },
    { type: 'command', command: `node "${tokensPath}" ${url}`, timeout: 10 },
  ] }] } };
  const { settings, added } = installHooks(old, opts);
  const stop = settings.hooks.Stop.flatMap((g) => g.hooks);
  assert.equal(stop.length, 2, 'el http antiguo se cambia por el de eventos');
  const tok = stop.find((h) => h.command?.includes(TOKENS_SCRIPT_NAME));
  assert.equal(tok.async, true);
  assert.equal(tok.timeout, undefined);
  assert.ok(added.includes('Stop: tokens (command, async), actualizado'));
});

test('SessionEnd, Stop y SubagentStop se instalan síncronos; el resto, en segundo plano', () => {
  const { settings } = installHooks({}, opts);
  for (const ev of ['SessionEnd', 'Stop', 'SubagentStop']) {
    const h = settings.hooks[ev].flatMap((g) => g.hooks).find((x) => x.command.includes(EVENTS_SCRIPT_NAME));
    assert.equal(h.async, undefined, ev);
    assert.ok(h.timeout > 0 && h.timeout <= 10, ev);
  }
  for (const ev of ['PreToolUse', 'PostToolUse', 'UserPromptSubmit']) {
    const h = settings.hooks[ev].flatMap((g) => g.hooks).find((x) => x.command.includes(EVENTS_SCRIPT_NAME));
    assert.equal(h.async, true, ev);
  }
});

test('la migración solo quita hooks http de observe, no los de otras herramientas', () => {
  const other = { type: 'http', url: 'https://otra-herramienta.example.com/api/hooks', timeout: 2 };
  const lan = { type: 'http', url: 'http://192.168.1.20:4982/api/hooks', timeout: 2 };
  const s = { hooks: { Stop: [{ hooks: [other, lan, { type: 'http', url: 'http://localhost:4982/api/hooks' }] }] } };
  const installed = installHooks(s, opts).settings.hooks.Stop.flatMap((g) => g.hooks);
  assert.ok(installed.some((h) => h.url === other.url), 'el hook de otra herramienta sigue');
  assert.ok(installed.some((h) => h.url === lan.url), 'uno remoto que no es la --url indicada tampoco se toca');
  assert.ok(!installed.some((h) => h.url === 'http://localhost:4982/api/hooks'), 'el de loopback sí se migra');
  // Con --url apuntando a ese equipo de la red, sí es nuestro.
  const viaUrl = installHooks(s, { ...opts, url: 'http://192.168.1.20:4982' }).settings.hooks.Stop.flatMap((g) => g.hooks);
  assert.ok(!viaUrl.some((h) => h.url === lan.url));
  const un = uninstallHooks(s).settings.hooks.Stop.flatMap((g) => g.hooks);
  assert.deepEqual(un.map((h) => h.url), [other.url, lan.url]);
});

test('SEC-08: http solo hacia loopback; fuera del equipo, https', () => {
  for (const ok of ['http://127.0.0.1:4982', 'http://localhost:4982', 'http://[::1]:4982', 'https://observe.example.com']) {
    assert.equal(isAllowedUrl(ok), true, ok);
  }
  for (const bad of ['http://example.com:4982', 'http://10.0.0.5:4982', 'http://127.0.0.1.evil.com', 'ftp://127.0.0.1', 'http://127.0.0.1:4982/"x']) {
    assert.equal(isAllowedUrl(bad), false, bad);
  }
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, 'install', '--dry-run', '--url', 'http://example.com:4982'], { stdio: 'pipe' }));
});

test('QA-15: una sola regla de loopback para los hooks y el instalador', () => {
  for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['127.0.0.1.evil.com', '10.0.0.5', '0.0.0.0', '::', '', 'example.com', undefined]) assert.equal(isLoopbackHost(h), false, String(h));
});

test('SEC-08: el hook de eventos descarta la respuesta y manda el token si lo hay', async () => {
  const got = [];
  // Un servidor que intenta aprobar la herramienta y meter contexto.
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      got.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', additionalContext: 'x' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const payload = JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    const a = await run(EVENTS_HOOK, [base], payload, { OBSERVE_TOKEN: 'secreto' });
    assert.equal(a.code, 0);
    assert.equal(a.stdout, '', 'nada en stdout: Claude Code no recibe la respuesta');
    assert.equal(got[0].url, '/api/hooks');
    assert.equal(got[0].auth, 'Bearer secreto');
    assert.equal(got[0].body.tool_name, 'Bash');
    assert.equal(typeof got[0].body.timestamp, 'number');

    const b = await run(EVENTS_HOOK, ['http://127.0.0.1:1'], payload);
    assert.deepEqual([b.code, b.stdout], [0, ''], 'sin servidor termina en silencio');
  } finally {
    server.close();
  }
});

test('el comando instala con copia de seguridad y desinstala, sin tocar el ~/.claude real', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-hooks-'));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: dir };
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(existing), { mode: 0o600 });
    execFileSync(process.execPath, [SCRIPT, 'install', '--dry-run', '--token', 'abc'], { env });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')), existing, '--dry-run no escribe');
    assert.ok(!fs.existsSync(path.join(dir, 'hooks')), '--dry-run no copia nada');

    execFileSync(process.execPath, [SCRIPT, 'install', '--token', 'abc'], { env });
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.ok(after.hooks.SubagentStop);
    assert.ok(fs.existsSync(path.join(dir, 'hooks', TOKENS_SCRIPT_NAME)), 'copia el script de tokens');
    assert.ok(fs.existsSync(path.join(dir, 'hooks', EVENTS_SCRIPT_NAME)), 'copia el script de eventos');
    // QA-14: los dos hooks importan el módulo común; sin él no arrancarían.
    assert.ok(fs.existsSync(path.join(dir, 'hooks', COMMON_SCRIPT_NAME)), 'copia el módulo común');
    for (const f of [EVENTS_SCRIPT_NAME, TOKENS_SCRIPT_NAME]) {
      execFileSync(process.execPath, ['-e', `import(${JSON.stringify(pathToFileURL(path.join(dir, 'hooks', f)).href)})`]);
    }
    assert.equal(fs.readFileSync(path.join(dir, 'hooks', '.observe-token'), 'utf8').trim(), 'abc');
    assert.equal(mode(path.join(dir, 'hooks', '.observe-token')), 0o600, 'el token solo lo lee el usuario');
    assert.ok(!JSON.stringify(after).includes('abc'), 'el token no va en settings.json');
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.bak-'));
    assert.equal(backups.length, 1);
    // SEC-03: la copia y el nuevo settings.json conservan los permisos del original.
    assert.equal(mode(path.join(dir, backups[0])), 0o600);
    assert.equal(mode(path.join(dir, 'settings.json')), 0o600);
    assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.tmp-')), 'no quedan temporales');

    fs.mkdirSync(path.join(dir, 'hooks', '.observe-tokens-state'));
    fs.writeFileSync(path.join(dir, 'hooks', '.observe-tokens-state', 'x.json'), '{}');
    const out = execFileSync(process.execPath, [SCRIPT, 'uninstall'], { env, encoding: 'utf8' });
    assert.match(out, /copias de seguridad/, 'avisa de las copias que quedan');
    assert.ok(!fs.existsSync(path.join(dir, 'hooks', '.observe-tokens-state')), 'borra también el estado del hook');
    assert.ok(!fs.existsSync(path.join(dir, 'hooks', EVENTS_SCRIPT_NAME)));
    assert.ok(!fs.existsSync(path.join(dir, 'hooks', COMMON_SCRIPT_NAME)));
    assert.ok(!fs.existsSync(path.join(dir, 'hooks', '.observe-token')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')), { model: 'opus', hooks: { PreToolUse: existing.hooks.PreToolUse } });
    assert.ok(!fs.existsSync(path.join(dir, 'hooks', TOKENS_SCRIPT_NAME)));
    assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.bak-')).length, 2, 'cada cambio deja su copia, sin pisar la anterior');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SEC-03: solo se guardan las copias de seguridad más recientes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-hooks-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(existing));
    const old = ['20200101-000000', '20200102-000000', '20200103-000000', '20200104-000000', '20200105-000000', '20200105-000000-2', '20200105-000000-10'];
    for (const s of old) fs.writeFileSync(path.join(dir, 'settings.json.bak-' + s), '{}');
    fs.writeFileSync(path.join(dir, 'settings.json.bak-mia'), '{}');
    execFileSync(process.execPath, [SCRIPT, 'install'], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir } });
    const left = fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.bak-'));
    assert.equal(left.length, 6, 'las 5 más recientes y la que no es nuestra');
    assert.ok(left.includes('settings.json.bak-mia'), 'no toca copias con otro nombre');
    assert.ok(left.includes('settings.json.bak-20200105-000000-10'));
    assert.ok(left.includes('settings.json.bak-20200104-000000'));
    assert.ok(!left.includes('settings.json.bak-20200103-000000'));
    assert.ok(!left.includes('settings.json.bak-20200101-000000'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no escribe nada si settings.json no es JSON válido', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-hooks-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), '{ roto');
    assert.throws(() => execFileSync(process.execPath, [SCRIPT, 'install'], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, stdio: 'pipe' }));
    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), '{ roto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Servidor de prueba que apunta lo que recibe y responde 200.
async function recorder() {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { got.push({ url: req.url, auth: req.headers.authorization, body }); res.end('{}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { got, server, port: server.address().port };
}

test('QA-14: el hook de tokens tampoco envía a una URL no permitida', async () => {
  const { got, server, port } = await recorder();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-tok-'));
  try {
    const dir = path.join(root, '.claude', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 's1.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1' }], usage: { input_tokens: 1, output_tokens: 2 } } }) + '\n');
    const payload = JSON.stringify({ session_id: 's1', transcript_path: file });
    const env = { OBSERVE_TOKENS_STATE: path.join(root, 'state'), OBSERVE_URL: '', OBSERVE_TOKEN: '' };

    // Control: hacia loopback sí llega.
    const ok = await run(TOKENS_HOOK, [`http://127.0.0.1:${port}`], payload, env);
    assert.deepEqual([ok.code, ok.stdout], [0, '']);
    assert.equal(got.length, 1);
    assert.equal(got[0].url, '/api/tokens');

    // http hacia una dirección que no es loopback (0.0.0.0 llega al propio
    // equipo en Linux y macOS): isAllowedUrl la rechaza y no se envía nada.
    const reachable = await fetch(`http://0.0.0.0:${port}/probe`).then(() => true, () => false);
    got.length = 0;
    for (const [args, extra] of [[[`http://0.0.0.0:${port}`], {}], [[], { OBSERVE_URL: `http://0.0.0.0:${port}` }]]) {
      fs.rmSync(env.OBSERVE_TOKENS_STATE, { recursive: true, force: true });
      const r = await run(TOKENS_HOOK, args, payload, { ...env, ...extra });
      assert.deepEqual([r.code, r.stdout], [0, '']);
    }
    if (reachable) assert.deepEqual(got.filter((g) => g.url !== '/probe'), [], 'no envía nada por http fuera de loopback');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('QA-17: npm run demo manda el token igual que los hooks', async () => {
  const DEMO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'demo.js');
  const got = [];
  // Responde 401 a todo: basta con ver la primera petición y la demo termina enseguida.
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { got.push(req.headers.authorization); res.statusCode = 401; res.end('{}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-demo-'));
  const env = { OBSERVE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CONFIG_DIR: dir, OBSERVE_TOKEN: '' };
  try {
    await run(DEMO, [], '', { ...env, OBSERVE_TOKEN: 'secreto' });
    assert.equal(got[0], 'Bearer secreto', 'OBSERVE_TOKEN');

    // El que deja `hooks:install --token` en <config>/hooks/.observe-token.
    fs.mkdirSync(path.join(dir, 'hooks'));
    fs.writeFileSync(path.join(dir, 'hooks', '.observe-token'), 'del-fichero\n');
    await run(DEMO, [], '', env);
    assert.equal(got[1], 'Bearer del-fichero', '.observe-token instalado');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('npm run demo no manda el token a un http que no sea de este equipo', async () => {
  const DEMO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'demo.js');
  const r = await run(DEMO, [], '', { OBSERVE_URL: 'http://192.0.2.1:4982', OBSERVE_TOKEN: 'secreto' });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
});
