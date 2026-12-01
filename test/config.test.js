import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../server/config.js';

test('loadConfig({}) devuelve los valores por defecto sin avisos', () => {
  const c = loadConfig({});
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 4982);
  assert.equal(c.dataDir, null);
  assert.equal(c.maxEvents, 50000);
  assert.equal(c.retentionDays, 14);
  assert.equal(c.detail, 'minimo');
  assert.equal(c.token, null);
  assert.equal(c.exposedOn, '127.0.0.1');
  assert.deepEqual(c.warnings, []);
});

test('loadConfig lee los valores válidos', () => {
  const c = loadConfig({
    OBSERVE_HOST: '0.0.0.0', OBSERVE_PORT: '5000', OBSERVE_DATA_DIR: '/data', OBSERVE_MAX_EVENTS: ' 1000 ',
    OBSERVE_RETENTION_DAYS: '0', OBSERVE_DETAIL: 'completo', OBSERVE_ALLOWED_HOSTS: 'a.local,b', OBSERVE_TOKEN: 't',
    OBSERVE_BIND: '192.168.1.2',
  });
  assert.equal(c.port, 5000);
  assert.equal(c.maxEvents, 1000);
  assert.equal(c.retentionDays, 0, '0 = sin caducidad es válido');
  assert.equal(c.detail, 'completo');
  assert.deepEqual(c.extraHosts, ['a.local', 'b']);
  assert.equal(c.token, 't');
  assert.equal(c.exposedOn, '192.168.1.2');
  assert.deepEqual(c.warnings, []);
});

test('loadConfig no deja que un número mal escrito desactive los límites (QA-12)', () => {
  const c = loadConfig({ OBSERVE_MAX_EVENTS: '50k', OBSERVE_RETENTION_DAYS: '14d', OBSERVE_PORT: 'x' });
  assert.equal(c.maxEvents, 50000);
  assert.equal(c.retentionDays, 14);
  assert.equal(c.port, 4982);
  assert.equal(c.warnings.length, 3);
  assert.match(c.warnings.join('\n'), /OBSERVE_MAX_EVENTS/);
  assert.match(c.warnings.join('\n'), /OBSERVE_RETENTION_DAYS/);
  for (const bad of ['50 000', '0', '-5', '1.5', 'NaN', 'Infinity']) {
    assert.equal(loadConfig({ OBSERVE_MAX_EVENTS: bad }).maxEvents, 50000, bad);
  }
  assert.equal(loadConfig({ OBSERVE_RETENTION_DAYS: '-1' }).retentionDays, 14);
  assert.equal(loadConfig({ OBSERVE_PORT: '70000' }).port, 4982);
  // Vacío (p. ej. docker-compose con la variable sin definir) = valor por defecto, sin aviso.
  const empty = loadConfig({ OBSERVE_MAX_EVENTS: '', OBSERVE_RETENTION_DAYS: '' });
  assert.equal(empty.maxEvents, 50000);
  assert.equal(empty.retentionDays, 14);
  assert.deepEqual(empty.warnings, []);
});
