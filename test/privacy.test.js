import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact, minimizePayload } from '../server/privacy.js';
import { Store, normalize } from '../server/store.js';
import { buildRows } from '../public/derive.js';

// Secretos inventados, montados por partes para que los escáneres de secretos
// (gitleaks, secret scanning) no los confundan con claves reales del repo.
const fake = (...parts) => parts.join('');

test('redact tapa los secretos habituales y deja el resto', () => {
  const cases = [
    fake('git clone https://', 'ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789', '@github.com/x'),
    fake('export ANTHROPIC_API_KEY=', 'sk-ant-', 'api03-abcdefghijklmnopqrstuvwx'),
    fake('aws ', 'AKIA', 'ABCDEFGHIJKLMNOP'),
    fake('curl -H "Authorization: ', 'Bearer ', 'abc.def-ghi_jkl123456"'),
    fake('psql postgres://admin:', 'hunter22', '@db:5432/app'),
    fake('DB_PASSWORD', '=supersecreto npm start'),
    fake('"client_secret"', ': "zzzzzzzzzz"'),
    fake('-----BEGIN OPENSSH ', 'PRIVATE KEY-----\nAAAA\n-----END OPENSSH ', 'PRIVATE KEY-----'),
  ];
  for (const c of cases) {
    const r = redact(c);
    assert.match(r, /\[oculto\]/, c);
    assert.doesNotMatch(r, /ghp_abc|sk-ant-api03|AKIAABCD|abc\.def-ghi|hunter22|supersecreto|zzzzzzzzzz|AAAA/, c);
  }
  assert.equal(redact('git status && npm test'), 'git status && npm test');
});

test('minimizePayload guarda solo lo que enseña la vista', () => {
  const pre = minimizePayload('PreToolUse', {
    session_id: 's', transcript_path: '/u/.claude/projects/p/s.jsonl', cwd: '/p', scratchpad_dir: '/tmp/x', permission_mode: 'auto',
    tool_name: 'Write', tool_use_id: 't1', tool_input: { file_path: '/p/a.js', content: 'const token = "abc";\n'.repeat(100) },
  });
  assert.deepEqual(pre, { tool_name: 'Write', tool_use_id: 't1', tool_input: { file_path: '/p/a.js', content_chars: 2100 } });

  const post = minimizePayload('PostToolUse', {
    tool_name: 'Bash', tool_use_id: 't2', duration_ms: 12,
    tool_input: { command: 'cat .env', description: 'Ver entorno' },
    tool_response: { stdout: Array.from({ length: 50 }, (_, i) => `L${i} API_KEY=abc${i}xyz`).join('\n'), stderr: '', interrupted: false },
  });
  assert.equal(post.tool_response.stdout.split('\n').length, 13); // 12 líneas + aviso
  assert.doesNotMatch(post.tool_response.stdout, /abc\d+xyz/);
  assert.equal(post.tool_response.interrupted, false);

  const stop = minimizePayload('SubagentStop', { agent_id: 'a1', agent_type: 'Explore', last_assistant_message: 'todo el informe', agent_transcript_path: '/x' });
  assert.deepEqual(stop, { agent_id: 'a1', agent_type: 'Explore' });

  const prompt = minimizePayload('UserPromptSubmit', { prompt: 'Arregla el login\n' + 'detalle '.repeat(200) });
  assert.ok(prompt.prompt.length < 260);
});

test('con el payload mínimo la tabla se pinta igual', () => {
  const ev = (id, hookName, payload) => ({ id, ts: id, sessionId: 's', agentId: 's', hookName, payload: minimizePayload(hookName, payload) });
  const rows = buildRows([
    ev(1, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'b', tool_input: { command: 'npm test', description: 'Pasar los tests' } }),
    ev(2, 'PostToolUse', { tool_name: 'Bash', tool_use_id: 'b', duration_ms: 900, tool_response: { stdout: 'ok', exit_code: 0 } }),
    ev(3, 'PreToolUse', { tool_name: 'Edit', tool_use_id: 'e', tool_input: { file_path: '/p/src/a.js', old_string: 'x', new_string: 'y' } }),
    ev(4, 'PostToolUseFailure', { tool_name: 'Edit', tool_use_id: 'e', error: 'String not found' }),
  ], { now: 10 });
  assert.deepEqual(rows.map((r) => [r.tool, r.tag, r.label, r.durationMs, r.exit, r.error]), [
    ['Bash', 'npm', 'Pasar los tests', 900, 'exit 0', false],
    ['Edit', '', '…/src/a.js', 1, 'error', true],
  ]);
  assert.equal(rows[0].output, 'ok');
});

test('normalize guarda el payload mínimo por defecto y completo si se pide', () => {
  const body = { session_id: 's', hook_event_name: 'Stop', last_assistant_message: 'respuesta', transcript_path: '/t' };
  assert.deepEqual(normalize(body, 1).payload, {});
  assert.equal(normalize(body, 1, { detail: 'completo' }).payload.last_assistant_message, 'respuesta');
});

test('Store reduce los eventos antiguos al cargar y aplica la caducidad', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-ret-'));
  try {
    const now = Date.now();
    const old = { ts: now - 20 * 86400e3, sessionId: 'vieja', agentId: 'vieja', hookName: 'Stop', payload: {} };
    const full = { ts: now, sessionId: 'nueva', agentId: 'nueva', hookName: 'SubagentStop', payload: { agent_type: 'Plan', last_assistant_message: 'informe largo' } };
    fs.writeFileSync(path.join(dir, 'events.jsonl'), [old, full].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const store = new Store({ dataDir: dir, retentionDays: 14 });
    assert.deepEqual(store.sessionIds(), ['nueva']);
    assert.deepEqual(store.events[0].payload, { agent_type: 'Plan' });
    // El fichero se reescribe ya reducido y sin lo caducado.
    const onDisk = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
    assert.doesNotMatch(onDisk, /informe largo|vieja/);
    // prune quita lo que caduca mientras corre.
    assert.equal(store.prune(now + 15 * 86400e3), 1);
    assert.equal(store.events.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('minimizePayload ignora claves peligrosas que lleguen en tool_input', () => {
  const input = JSON.parse('{"__proto__": {"admin": true}, "constructor": "x", "file_path": "/p/a.js", "a-b": "raro"}');
  const out = minimizePayload('PreToolUse', { tool_name: 'Read', tool_input: input }).tool_input;
  assert.deepEqual(Object.keys(out), ['file_path']);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.equal(({}).admin, undefined);
});

test('SEC-02: redact tapa también claves de .env, credenciales de CLI y tokens de otros servicios', () => {
  const cases = [
    [fake('DB_', 'PASS=', 'hunter22'), 'hunter22'],
    [fake('STRIPE_', 'KEY=', 'rk_', 'live_', 'abcdefghij0123456789'), 'abcdefghij0123456789'],
    [fake('SMTP_', 'PWD: ', 'clavesmtp9'), 'clavesmtp9'],
    [fake('GOOGLE_APPLICATION_', 'CREDENTIALS=', 'credsvalor1'), 'credsvalor1'],
    [fake('psql --', 'password ', 'otraclave77 -h db'), 'otraclave77'],
    [fake('gh auth login --', 'token ', 'tokenvalor42'), 'tokenvalor42'],
    [fake('curl -H "Authorization: ', 'Basic ', 'YWRtaW46cGFzc3dvcmQ="'), 'YWRtaW46cGFzc3dvcmQ'],
    [fake('curl -u admin:', 'pass1234', ' https://x.test'), 'pass1234'],
    [fake('curl --user admin:', 'pass5678', ' https://x.test'), 'pass5678'],
    [fake('mysql -u root -p', 'Secretito9', ' app'), 'Secretito9'],
    [fake('echo ', 'glpat-', 'abcdefghij0123456789'), 'abcdefghij0123456789'],
    [fake('echo ', 'npm_', 'abcdefghijklmnopqrstuvwxyz0123456789'), 'abcdefghijklmnopqrstuvwxyz0123456789'],
    [fake('stripe ', 'sk_', 'live_', 'zyxwvutsrq9876543210'), 'zyxwvutsrq9876543210'],
    [fake('curl https://hooks.', 'slack.com/services/', 'T0000/B0000/XXXXXXXXXXXX'), 'XXXXXXXXXXXX'],
  ];
  for (const [c, secret] of cases) {
    const r = redact(c);
    assert.match(r, /\[oculto\]/, c);
    assert.ok(!r.includes(secret), `${c} → ${r}`);
  }
  // Lo normal sigue intacto.
  for (const ok of ['git push -u origin main', 'mysql -u root -p app', 'monkey: 5', 'keyboard_layout=es', 'npm test -- --pass-with-no-tests', 'docker run -u 1000:1000 alpine id', 'useradd -u 1001 app']) {
    assert.equal(redact(ok), ok);
  }
});

test('SEC-02: de los ficheros sensibles leídos solo se guarda el tamaño', () => {
  const content = fake('DATABASE_URL=postgres://u:', 'p@db/app\n', 'RARO=valorsinpatron\n');
  for (const file of ['/p/.env', '/p/.env.local', '/p/certs/server.pem', '/p/tls.key', '/u/.ssh/id_ed25519', '/u/.npmrc', '/u/.pypirc', '/u/.netrc', '/u/.aws/credentials', '/p/credentials.json']) {
    const out = minimizePayload('PostToolUse', {
      tool_name: 'Read', tool_input: { file_path: file },
      tool_response: { type: 'text', file: { filePath: file, content } },
    });
    assert.doesNotMatch(JSON.stringify(out), /valorsinpatron/, file);
    assert.equal(out.tool_response.stdout_chars, content.length, file);
  }
  const normal = minimizePayload('PostToolUse', {
    tool_name: 'Read', tool_input: { file_path: '/p/src/env.js' },
    tool_response: { type: 'text', file: { filePath: '/p/src/env.js', content: 'export const x = 1;' } },
  });
  assert.equal(normal.tool_response.stdout, 'export const x = 1;');
});

test('los ficheros de código con nombres parecidos no se ocultan', () => {
  for (const file of ['/p/.env.example', '/p/.env.sample', '/p/src/.environment.ts', '/p/src/id_utils.js', '/p/src/id_card.tsx',
    '/u/.ssh/id_ed25519.pub', '/p/src/CredentialsForm.tsx', '/p/pkg/credentials_test.go', '/p/keyboard.js']) {
    const out = minimizePayload('PostToolUse', {
      tool_name: 'Read', tool_input: { file_path: file },
      tool_response: { type: 'text', file: { filePath: file, content: 'contenido normal' } },
    });
    assert.equal(out.tool_response.stdout, 'contenido normal', file);
  }
  for (const file of ['/u/.ssh/id_rsa', '/u/.git-credentials', '/p/.credentials.json', '/p/cert.p12']) {
    const out = minimizePayload('PostToolUse', {
      tool_name: 'Read', tool_input: { file_path: file },
      tool_response: { type: 'text', file: { filePath: file, content: 'contenido normal' } },
    });
    assert.equal(out.tool_response.stdout_chars, 'contenido normal'.length, file);
  }
});

// Milisegundos que tarda fn en ejecutarse (síncrona).
const ms = (fn) => { const t = performance.now(); fn(); return performance.now() - t; };

test('QA-02: una salida enorme en una sola línea no bloquea el servidor', () => {
  // 2 MB (MAX_BODY) en una línea: lo patológico para las regex y lo realista (JSON minificado con URLs).
  const big = 'a.'.repeat(1024 * 1024);
  const urls = JSON.stringify(Array.from({ length: 30000 }, (_, i) => `https://x.test/api/v1/item-${i}?ref=abc`));
  for (const stdout of [big, urls]) {
    let out;
    const t = ms(() => { out = minimizePayload('PostToolUse', { tool_name: 'Bash', tool_response: { stdout } }); });
    assert.ok(t < 100, `minimizePayload tardó ${t.toFixed(0)} ms con ${stdout.length} caracteres`);
    assert.ok(out.tool_response.stdout.endsWith(`… [+${stdout.length - 2000} car.]`), out.tool_response.stdout.slice(-40));
  }
});

test('QA-02: redact no es cuadrática en líneas largas', () => {
  for (const s of ['a.'.repeat(20000), 'curl http '.repeat(4000), 'x-y.'.repeat(10000)]) {
    const t = ms(() => redact(s));
    assert.ok(t < 100, `redact tardó ${t.toFixed(0)} ms con ${s.length} caracteres`);
  }
});

test('QA-02: recortar antes de redactar sigue tapando un secreto que cruza el borde', () => {
  const secret = fake('ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789');
  for (const pad of [1970, 1990, 1998]) {
    const out = minimizePayload('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: 'x'.repeat(pad) + ' ' + secret + ' fin'.repeat(5000) } });
    assert.ok(!out.tool_response.stdout.includes(fake('ghp_', 'a')), `pad ${pad}`);
  }
  // Un secreto largo redactado antes del corte acorta el texto: el secreto
  // partido en el corte del pre-recorte no puede asomar en lo que se enseña.
  const jwt = fake('eyJ', 'h'.repeat(400), '.', 'p'.repeat(400), '.', 's'.repeat(400));
  const pem = fake('-----BEGIN ', 'PRIVATE KEY-----\n', 'M'.repeat(1700), '\n-----END ', 'PRIVATE KEY-----');
  for (const before of [jwt, pem, jwt + ' ' + pem]) {
    for (let at = 5900; at <= 6120; at += 7) {
      const pad = Math.max(0, at - before.length - 2);
      const stdout = before + ' ' + 'x'.repeat(pad) + ' ' + fake('gh', 'p_', 'Z'.repeat(36)) + ' fin'.repeat(3000);
      const out = minimizePayload('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: stdout.replace(/\n/g, ' ') } }).tool_response.stdout;
      assert.ok(!/ZZZZ|gh[p]_/.test(out), `secreto partido visible (antes ${before.length}, en ${at})`);
    }
  }
  // Credenciales de curl con una URL larga delante siguen tapadas.
  assert.doesNotMatch(redact('curl https://example.com/' + 'q'.repeat(400) + ' -u admin:' + fake('Super', 'Secret1')), /SuperSecret1/);
  // Las líneas que sobran se siguen contando.
  const lines = minimizePayload('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n') } });
  assert.match(lines.tool_response.stdout, /\n… \(18 líneas más\)$/);
});

test('SEC2-04: en modo minimo no se guarda el contenido que escribe Write, solo su tamaño', () => {
  const content = 'const HOST = "db.interno.example";\nconst ADMIN = "ana@example.com";\nexport default { HOST, ADMIN };\n';
  for (const tool_response of [
    { type: 'create', filePath: '/p/a.js', content, structuredPatch: [], originalFile: null },
    { type: 'update', filePath: '/p/a.js', content, structuredPatch: [{ lines: ['+' + content] }], originalFile: content },
  ]) {
    const out = minimizePayload('PostToolUse', { tool_name: 'Write', tool_input: { file_path: '/p/a.js', content }, tool_response });
    const json = JSON.stringify(out);
    for (const line of content.split('\n').filter(Boolean)) assert.ok(!json.includes(line), line);
    assert.doesNotMatch(json, /db\.interno|ana@example/);
    assert.equal(out.tool_input.content_chars, content.length);
    assert.equal(out.tool_response.content_chars, content.length);
  }
  // Aunque la herramienta no se llame Write, la forma de respuesta de edición también se reduce.
  const other = minimizePayload('PostToolUse', { tool_name: 'mcp__fs__write', tool_response: { type: 'create', filePath: '/p/b.js', content } });
  assert.doesNotMatch(JSON.stringify(other), /db\.interno|ana@example/);
  // La salida de Bash se sigue guardando.
  assert.equal(minimizePayload('PostToolUse', { tool_name: 'Bash', tool_response: { stdout: 'hola' } }).tool_response.stdout, 'hola');
});

test('SEC2-05: un evento con muchos campos de "-pwd"/"-key" no bloquea el servidor', () => {
  for (const unit of ['-pwd', '-key']) {
    const s = unit.repeat(1600);
    const tool_input = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, s]));
    const body = { session_id: 's1', hook_event_name: 'PostToolUse', tool_name: s, error: s, tool_input, tool_response: { stdout: s } };
    let rec;
    const t = ms(() => { rec = normalize(body); });
    assert.ok(t < 100, `normalize tardó ${t.toFixed(0)} ms con "${unit}"`);
    assert.ok(rec && rec.payload.tool_input);
  }
  // Por sí sola, la regex de asignaciones es lineal.
  for (const s of ['-pwd'.repeat(25000), '-key'.repeat(25000), 'a_token'.repeat(15000), ' = '.repeat(30000), 'x:'.repeat(50000)]) {
    const t = ms(() => redact(s));
    assert.ok(t < 100, `redact tardó ${t.toFixed(0)} ms con ${s.slice(0, 8)}…`);
  }
});

test('SEC2-05: la redacción de asignaciones sigue tapando las claves habituales', () => {
  const cases = [
    [fake('DB_PASSWORD', '=supersecreto npm start'), 'DB_PASSWORD=[oculto] npm start'],
    [fake('"client_secret"', ': "zzzzzzzzzz"'), '"client_secret": "[oculto]"'],
    [fake('export GITHUB_TOKEN', '=abcd1234&x=1'), 'export GITHUB_TOKEN=[oculto]&x=1'],
    [fake('aws_secret_access_key ', '= wJalrXUtnFEMI'), 'aws_secret_access_key = [oculto]'],
    [fake('my-api-key: ', "'qwerty12'"), "my-api-key: '[oculto]'"],
    [fake('db.pwd', '=hunter22'), 'db.pwd=[oculto]'],
    ['keyboard=qwerty layout: es', 'keyboard=qwerty layout: es'],
    ['token=abc', 'token=abc'],
    ['monkey=bananas', 'monkey=bananas'],
  ];
  for (const [input, expected] of cases) assert.equal(redact(input), expected, input);
});

test('SEC2-05: hay un presupuesto de caracteres a redactar por evento', () => {
  const s = 'x'.repeat(6000);
  const tool_input = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, s]));
  const out = minimizePayload('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls', ...tool_input } });
  assert.equal(out.tool_input.command, 'ls');
  // Los primeros campos se guardan recortados; cuando se agota el presupuesto, solo el tamaño.
  assert.ok(out.tool_input.k0.startsWith('xxx'));
  assert.equal(out.tool_input.k38, `[${s.length} car.]`);
});

test('SEC2-05: la salida y el error tienen presupuesto propio aunque tool_input lo agote', () => {
  const s = 'x'.repeat(6000);
  const tool_input = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, s]));
  const out = minimizePayload('PostToolUseFailure', {
    tool_name: 'mcp__srv__tool',
    tool_input,
    error: 'e'.repeat(5000),
    tool_response: { stdout: 'línea visible ' + 'y'.repeat(5000), exit_code: 1 },
  });
  assert.equal(out.tool_input.k38, `[${s.length} car.]`);
  assert.ok(out.error.startsWith('eee'), out.error.slice(0, 40));
  assert.ok(out.tool_response.stdout.startsWith('línea visible yyy'), out.tool_response.stdout.slice(0, 40));
});
