import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { buildRows, buildLanes, packDots, subcommand, classifyTool, summarizeSession, layoutTree, formatDuration, formatTokens, mergeEvents, throttle, sortEvents, insertEvent, diffKeyed } from '../public/derive.js';

let id = 0;
const ev = (ts, hookName, payload = {}) => ({ id: ++id, ts, sessionId: 's1', agentId: 's1', hookName, cwd: '/p/demo', payload });

test('subcommand extrae el primer comando real', () => {
  assert.equal(subcommand('cd /x && git status'), 'git');
  assert.equal(subcommand('FOO=1 sudo docker compose up'), 'docker');
  assert.equal(subcommand('/usr/bin/grep -rn x .'), 'grep');
  assert.equal(subcommand('node.exe script.js'), 'node');
  assert.equal(subcommand(undefined), '');
});

test('classifyTool respeta los tipos e iconos del diseño', () => {
  assert.deepEqual(classifyTool('Bash'), { kind: 'bash', icon: 'zap' });
  assert.deepEqual(classifyTool('Edit'), { kind: 'edit', icon: 'pen' });
  assert.deepEqual(classifyTool('Write'), { kind: 'edit', icon: 'pen' });
  assert.deepEqual(classifyTool('Read'), { kind: 'read', icon: 'book' });
  assert.deepEqual(classifyTool('ToolSearch'), { kind: 'tool', icon: 'wrench' });
  assert.deepEqual(classifyTool('TaskStop'), { kind: 'tool', icon: 'wrench' });
});

test('empareja Pre/Post por tool_use_id y usa la duración real', () => {
  const rows = buildRows([
    ev(1000, 'SessionStart', { source: 'startup' }),
    ev(2000, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'a', tool_input: { command: 'git status', description: 'Ver estado' } }),
    ev(5000, 'PostToolUse', { tool_name: 'Bash', tool_use_id: 'a', tool_response: { stdout: 'limpio', stderr: '' } }),
  ], { now: 6000 });
  assert.equal(rows.length, 2);
  const [session, bash] = rows;
  assert.equal(session.tool, 'Session');
  assert.equal(bash.tag, 'git');
  assert.equal(bash.label, 'Ver estado');
  assert.equal(bash.durationMs, 3000);
  assert.equal(bash.estimated, false);
  assert.equal(bash.running, false);
  assert.equal(bash.output, 'limpio');
});

test('un Pre sin Post al final de la sesión está en curso', () => {
  const rows = buildRows([
    ev(1000, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'b', tool_input: { command: 'docker build .' } }),
  ], { now: 4000 });
  assert.equal(rows[0].running, true);
  assert.equal(rows[0].durationMs, 3000);
});

test('sin Post y con el turno cerrado, la duración se estima con el siguiente evento', () => {
  const rows = buildRows([
    ev(1000, 'PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a/b/c.js' } }),
    ev(4000, 'Stop', {}),
  ], { now: 10000 });
  assert.equal(rows[0].running, false);
  assert.equal(rows[0].durationMs, 3000);
  assert.equal(rows[0].estimated, true);
  assert.equal(rows[0].label, '…/b/c.js');
});

test('PostToolUseFailure marca error', () => {
  const rows = buildRows([
    ev(1000, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'c', tool_input: { command: 'false' } }),
    ev(1500, 'PostToolUseFailure', { tool_name: 'Bash', tool_use_id: 'c', error: 'exit 1' }),
  ], { now: 2000 });
  assert.equal(rows[0].error, true);
  assert.equal(rows[0].output, 'exit 1');
});

test('InstructionsLoaded aparece como Config', () => {
  const rows = buildRows([ev(1000, 'InstructionsLoaded', { file_path: 'C:\\p\\demo\\CLAUDE.md' })]);
  assert.equal(rows[0].tool, 'Config');
  assert.equal(rows[0].icon, 'file');
});

test('summarizeSession toma el primer prompt como título', () => {
  const s = summarizeSession('abcdef1234', [
    ev(1000, 'SessionStart'),
    ev(2000, 'UserPromptSubmit', { prompt: 'Revisa los   permisos\nde la API' }),
    ev(3000, 'UserPromptSubmit', { prompt: 'otro' }),
  ]);
  assert.equal(s.title, 'Revisa los permisos de la API');
  assert.equal(s.hash, 'abcdef12');
  assert.equal(s.project, 'demo');
  assert.equal(s.count, 3);
});

test('formatDuration', () => {
  assert.equal(formatDuration(450), '450ms');
  assert.equal(formatDuration(8000), '8s');
  assert.equal(formatDuration(92000), '1m 32s');
  assert.equal(formatDuration(null), '—');
});

test('usa duration_ms del PostToolUse como duración real', () => {
  const rows = buildRows([
    ev(1000, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'd', tool_input: { command: 'ls' } }),
    ev(1900, 'PostToolUse', { tool_name: 'Bash', tool_use_id: 'd', tool_response: {}, duration_ms: 742 }),
  ]);
  assert.equal(rows[0].durationMs, 742);
});

test('packDots reparte en sub-filas los iconos que se pisan', () => {
  // 0 y 10 se pisan (gap 24); 50 cabe en la primera fila; 55 vuelve a pisar
  const { rows, slot } = packDots([0, 10, 50, 55], 24);
  assert.equal(rows, 2);
  assert.deepEqual(slot, [0, 1, 0, 1]);
  assert.deepEqual(packDots([0, 30, 60], 24), { rows: 1, slot: [0, 0, 0] });
  assert.equal(packDots([], 24).rows, 1);
});

test('buildLanes: principal primero y subagentes con su tipo', () => {
  const lanes = buildLanes('s1', [
    { ...ev(1000, 'PreToolUse'), agentId: 's1' },
    { ...ev(2000, 'SubagentStart', { agent_id: 'sub-b', agent_type: 'Explore' }), agentId: 'sub-b' },
    { ...ev(3000, 'PreToolUse', { agent_id: 'sub-c' }), agentId: 'sub-cccccccccc' },
  ]);
  assert.deepEqual(lanes.map((l) => l.name), ['principal', 'Explore', 'sub-cccc']);
  assert.equal(lanes[0].main, true);
});

test('una sesión reanudada tras SessionEnd vuelve a tener herramientas en curso', () => {
  const evs = [
    ev(1000, 'SessionStart'), ev(2000, 'SessionEnd'), ev(3000, 'SessionStart'),
    ev(4000, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'r1', tool_input: { command: 'ls' } }),
  ];
  assert.equal(buildRows(evs, { now: 5000 }).find((r) => r.isTool).running, true);
  assert.equal(summarizeSession('s1', evs).ended, false);
});

test('el Stop del agente principal no termina las herramientas de un subagente', () => {
  const rows = buildRows([
    { ...ev(1000, 'PreToolUse', { tool_name: 'Bash', tool_use_id: 'sb', tool_input: { command: 'sleep 60' } }), agentId: 'sub-1' },
    ev(2000, 'Stop'),
  ], { now: 3000 });
  assert.equal(rows[0].running, true);
});

test('el título ignora los avisos automáticos que llegan como prompt', () => {
  const s = summarizeSession('s9', [
    ev(1000, 'UserPromptSubmit', { prompt: '<task-notification><task-id>x</task-id></task-notification>' }),
    ev(2000, 'UserPromptSubmit', { prompt: 'Arregla el login' }),
  ]);
  assert.equal(s.title, 'Arregla el login');
});

test('el resumen lista los subagentes de la sesión', () => {
  const s = summarizeSession('s1', [
    ev(1000, 'SessionStart'),
    { ...ev(2000, 'SubagentStart', { agent_type: 'Explore' }), agentId: 'a1' },
    { ...ev(3000, 'SubagentStop', {}), agentId: 'a2' },
  ]);
  assert.deepEqual(s.agents, [{ id: 'a1', name: 'Explore', done: false }, { id: 'a2', name: 'a2', done: true }]);
});

test('layoutTree: proyectos sin solaparse, vivas en el centro y subagentes como radios', () => {
  const ses = (id, project, live, agents = 0) =>
    ({ id, project, live, agents: Array.from({ length: agents }, (_, i) => ({ id: id + i, name: '' })) });
  const list = [
    ses('a', 'uno', true, 3), ses('b', 'uno', false), ses('c', 'uno', false, 12),
    ses('d', 'dos', false), ...Array.from({ length: 20 }, (_, i) => ses('e' + i, 'tres', false)),
  ];
  const t = layoutTree(list, (s) => s.live);
  assert.equal(t.projects.length, 3);
  for (const p of t.projects) {
    for (const q of t.projects) if (p !== q) assert.ok(Math.hypot(p.x - q.x, p.y - q.y) >= p.r + q.r, `${p.name} pisa ${q.name}`);
    assert.ok(p.x - p.r > 0 && p.y - p.r > 0 && p.x + p.r < t.width && p.y + p.r < t.height, `${p.name} se sale`);
  }
  const uno = t.projects.find((p) => p.name === 'uno');
  const a = uno.sessions.find((s) => s.id === 'a');
  assert.deepEqual([a.live, a.x, a.y, a.agents.length], [true, uno.x, uno.y, 3]);
  const b = uno.sessions.find((s) => s.id === 'b');
  assert.ok(Math.abs(Math.hypot(b.x - uno.x, b.y - uno.y) - uno.r) < 1e-6, 'las no vivas van en el borde');
  const c = uno.sessions.find((s) => s.id === 'c');
  assert.deepEqual([c.agents.length, c.more], [10, 2]);  // Con muchas sesiones el círculo crece para que no se pisen.
  assert.ok(t.projects.find((p) => p.name === 'tres').r > t.projects.find((p) => p.name === 'dos').r);
  assert.deepEqual(layoutTree([], () => false), { width: 0, height: 0, projects: [] });
});

test('el resumen aguanta un cwd que no es texto o es la raíz', () => {
  const at = (cwd) => summarizeSession('s', [{ ...ev(1000, 'Stop'), cwd, payload: {} }]);
  assert.equal(at(123).project, 'sin proyecto');
  assert.equal(at(['x']).project, 'sin proyecto');
  assert.equal(at('/').project, '/');
  assert.equal(at('C:\\').project, 'C:');
  // Un cwd raro no tapa el bueno de otro evento de la misma sesión.
  const s = summarizeSession('s', [{ ...ev(1, 'Stop'), cwd: 5, payload: {} }, { ...ev(2, 'Stop'), cwd: '/p/demo', payload: {} }]);
  assert.equal(s.project, 'demo');
});

test('QA-20: formatTokens cambia de unidad después de redondear', () => {
  assert.equal(formatTokens(999499), '999k');
  assert.equal(formatTokens(999500), '1M');
  assert.equal(formatTokens(999999), '1M');
  assert.equal(formatTokens(999.4), '999');
  assert.equal(formatTokens(999.6), '1k');
});

test('QA-11: un PostToolUse con ts anterior a su PreToolUse se empareja por tool_use_id', () => {
  const rows = buildRows([
    ev(1000, 'PreToolUse', { tool_name: 'Read', tool_use_id: 't1', tool_input: { file_path: '/a/b.js' } }),
    ev(990, 'PostToolUse', { tool_name: 'Read', tool_use_id: 't1', tool_response: { content: 'x' }, duration_ms: 3 }),
  ], { now: 2000 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].running, false);
  assert.equal(rows[0].durationMs, 3);
  assert.equal(rows[0].output, 'x');
});

test('QA-11: sin duration_ms y con el Post antes del Pre la duración no es negativa', () => {
  const rows = buildRows([
    ev(1000, 'PreToolUse', { tool_name: 'Glob', tool_use_id: 't2', tool_input: { pattern: '*.js' } }),
    ev(990, 'PostToolUse', { tool_name: 'Glob', tool_use_id: 't2', tool_response: 'a.js' }),
  ], { now: 2000 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].durationMs, 0);
});

// QA-01/04/10: tras reiniciar el servidor los id vuelven a empezar. La vista
// sustituye sus eventos por la instantánea y solo añade lo recibido en vivo
// desde la reconexión, deduplicado por id.
const at = (id, name) => ({ id, ts: id * 100, sessionId: 's1', hookName: name, payload: {} });

test('QA-04: mergeEvents usa la instantánea y añade solo lo nuevo en vivo', () => {
  const snapshot = [at(1, 'a'), at(2, 'b'), at(3, 'c')];
  const live = [at(3, 'c'), at(4, 'd'), at(4, 'd')]; // el 3 ya viene en la instantánea
  assert.deepEqual(mergeEvents(snapshot, live).map((e) => e.hookName), ['a', 'b', 'c', 'd']);
  assert.deepEqual(mergeEvents([], live).map((e) => e.id), [3, 4]);
  assert.deepEqual(mergeEvents(snapshot, []).map((e) => e.id), [1, 2, 3]);
});

test('QA-10: tras reiniciar sin dataDir, los eventos viejos no tapan los nuevos con el mismo id', () => {
  // Antes del reinicio la vista tenía id 1..3; el proceso nuevo empieza otra vez en 1.
  const before = [at(1, 'viejo1'), at(2, 'viejo2'), at(3, 'viejo3')];
  const liveAfter = [at(1, 'nuevo1'), at(2, 'nuevo2')];
  const merged = mergeEvents([], liveAfter);
  assert.deepEqual(merged.map((e) => e.hookName), ['nuevo1', 'nuevo2']);
  assert.ok(!merged.some((e) => before.includes(e)));
});

test('QA-06/QA-19: con eventos cada 100 ms durante 5 s la petición se hace igualmente', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let calls = 0;
    const kick = throttle(() => { calls++; }, 300);
    for (let t = 0; t < 5000; t += 100) { kick(); mock.timers.tick(100); }
    assert.ok(calls >= 10, `solo ${calls} peticiones en 5 s`);
    mock.timers.tick(300);
    const after = calls;
    mock.timers.tick(1000);
    assert.equal(calls, after, 'sin eventos no se vuelve a pedir');
    // Un solo evento: una sola petición, 300 ms después (flanco final).
    calls = 0;
    kick();
    mock.timers.tick(299);
    assert.equal(calls, 0);
    mock.timers.tick(1);
    assert.equal(calls, 1);
  } finally {
    mock.timers.reset();
  }
});

// Sesión sintética larga: herramientas Bash, Read y Edit con su Pre y su Post,
// un prompt cada 20 herramientas y algún subagente.
function longSession(tools) {
  const out = [];
  let n = 0, ts = 1_000_000;
  const push = (hookName, payload = {}, agentId = 's1') => out.push({ id: ++n, ts: ts += 50, sessionId: 's1', agentId, hookName, cwd: '/p/demo', payload });
  push('SessionStart', { source: 'startup' });
  for (let k = 0; k < tools; k++) {
    if (k % 20 === 0) push('UserPromptSubmit', { prompt: `paso ${k}` });
    const name = ['Bash', 'Read', 'Edit'][k % 3];
    const agent = k % 7 === 0 ? 'sub' + (k % 3) : 's1';
    push('PreToolUse', { tool_name: name, tool_use_id: 'u' + k, tool_input: { command: 'git status', file_path: `/p/demo/f${k}.js` } }, agent);
    push('PostToolUse', { tool_name: name, tool_use_id: 'u' + k, tool_response: { stdout: 'ok', stderr: '' } }, agent);
  }
  return out;
}

test('QA-03: insertEvent deja los eventos ordenados por ts e id y no repite', () => {
  const events = sortEvents([at(3, 'c'), at(1, 'a')].map((e) => ({ ...e, ts: e.id * 10 })));
  assert.deepEqual(events.map((e) => e.id), [1, 3]);
  assert.equal(insertEvent(events, { id: 4, ts: 40 }), true); // en orden: al final
  assert.equal(insertEvent(events, { id: 2, ts: 20 }), true); // llega tarde: en su sitio
  assert.equal(insertEvent(events, { id: 5, ts: 20 }), true); // mismo ts: detrás por id
  assert.equal(insertEvent(events, { id: 3, ts: 30 }), false); // ya estaba
  assert.deepEqual(events.map((e) => e.id), [1, 2, 5, 3, 4]);
});

test('QA-03: con { sorted: true } buildRows y buildLanes no vuelven a ordenar', () => {
  const events = longSession(300);
  const shuffled = [...events].reverse();
  const opts = { now: 1e12, tokens: null };
  // Mismo resultado que ordenando ellas mismas…
  assert.deepEqual(buildRows(sortEvents(shuffled), { ...opts, sorted: true }), buildRows(shuffled, opts));
  assert.deepEqual(buildLanes('s1', sortEvents(shuffled), { sorted: true }), buildLanes('s1', shuffled));
  // …y respetan el orden recibido: no hay una segunda ordenación.
  const rev = buildRows(shuffled, { ...opts, sorted: true });
  assert.ok(rev[0].ts > rev[rev.length - 1].ts);
});

test('QA-03: en una sesión de miles de eventos, uno nuevo solo cambia su fila', (t) => {
  const events = longSession(5000); // 10 251 eventos, 5001 filas
  assert.ok(events.length > 10_000);
  const keyed = (evs) => buildRows(evs, { now: 1e12, sorted: true }).map((r) => [r.id, JSON.stringify(r)]);
  const painted = new Map(keyed(events));

  // Llega el Pre de una herramienta nueva: una fila nueva y nada más.
  const last = events[events.length - 1];
  insertEvent(events, { id: last.id + 1, ts: last.ts + 50, sessionId: 's1', agentId: 's1', hookName: 'PreToolUse', cwd: '/p/demo', payload: { tool_name: 'Bash', tool_use_id: 'nuevo', tool_input: { command: 'npm test' } } });
  let next = keyed(events);
  let d = diffKeyed(painted, next);
  assert.deepEqual(d, { changed: [last.id + 1], removed: [] });
  for (const [id, html] of next) painted.set(id, html);

  // Llega su Post: solo cambia esa misma fila.
  insertEvent(events, { id: last.id + 2, ts: last.ts + 900, sessionId: 's1', agentId: 's1', hookName: 'PostToolUse', cwd: '/p/demo', payload: { tool_name: 'Bash', tool_use_id: 'nuevo', tool_response: { stdout: 'ok' } } });
  next = keyed(events);
  d = diffKeyed(painted, next);
  assert.deepEqual(d, { changed: [last.id + 1], removed: [] });

  // Una fila que deja de pintarse (filtro, rango) se quita.
  d = diffKeyed(painted, next.slice(1));
  assert.deepEqual(d.removed, [next[0][0]]);
  t.diagnostic(`${events.length} eventos, ${next.length} filas: 1 fila repintada por evento (antes, todas)`);
});
