import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Configuración de seguridad del repo: hook de gitleaks, CI y ruleset.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const HOOK = path.join(ROOT, '.githooks', 'pre-commit');
const ruleset = () => JSON.parse(read('.github/rulesets/main.json'));
const requiredChecks = () => ruleset().rules.find((r) => r.type === 'required_status_checks')
  .parameters.required_status_checks.map((c) => c.context);

// Ejecuta el hook con un PATH que solo contiene `bin` (o nada)
function runHook(bin) {
  return spawnSync('/bin/sh', [HOOK], { cwd: ROOT, env: { PATH: bin }, encoding: 'utf8' });
}

test('SEC-07: el pre-commit avisa y deja pasar si gitleaks no está instalado', () => {
  assert.ok(fs.statSync(HOOK).mode & 0o111, 'el hook es ejecutable');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'nogl-'));
  const r = runHook(empty);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /gitleaks no está instalado/);
});

test('SEC-07: el pre-commit escanea lo preparado y bloquea si gitleaks encuentra algo', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-'));
  const log = path.join(bin, 'args');
  fs.writeFileSync(path.join(bin, 'gitleaks'), `#!/bin/sh\necho "$@" > ${log}\nexit 1\n`, { mode: 0o755 });
  const r = runHook(bin);
  assert.equal(r.status, 1);
  const args = fs.readFileSync(log, 'utf8');
  for (const a of ['git', '--staged', '--redact', '--exit-code 1']) assert.ok(args.includes(a), a);
});

test('SEC-07: la CI escanea todo el historial con gitleaks fijado y el ruleset lo exige', () => {
  const ci = read('.github/workflows/ci.yml');
  const job = ci.slice(ci.indexOf('\n  secrets:'));
  assert.ok(ci.includes('\n  secrets:'), 'hay job secrets');
  assert.match(job, /fetch-depth: 0/);
  assert.match(job, /GITLEAKS_SHA256: [0-9a-f]{64}/);
  assert.match(job, /sha256sum -c/);
  assert.ok(requiredChecks().includes('secrets'));
});

test('SEC-06: la imagen de Trivy va fijada por digest en un Dockerfile que vigila Dependabot', () => {
  const ref = read('tools/ci/trivy/Dockerfile').match(/^FROM (\S+)/m)[1];
  assert.match(ref, /^aquasec\/trivy:[\d.]+@sha256:[0-9a-f]{64}$/);
  const ci = read('.github/workflows/ci.yml');
  assert.doesNotMatch(ci, /aquasec\/trivy:/, 'la CI no repite la etiqueta mutable');
  assert.match(ci, /tools\/ci\/trivy\/Dockerfile/);
  assert.match(read('.github/dependabot.yml'), /directory: \/tools\/ci\/trivy/);
});

test('SEC-15: CodeQL bloquea alertas altas y avisa cuando se omite', () => {
  const rule = ruleset().rules.find((r) => r.type === 'code_scanning');
  assert.ok(rule, 'regla code_scanning en el ruleset');
  assert.deepEqual(rule.parameters.code_scanning_tools.map((t) => [t.tool, t.security_alerts_threshold]), [['CodeQL', 'high_or_higher']]);
  const codeql = read('.github/workflows/codeql.yml');
  assert.match(codeql, /visibility != 'public'[\s\S]*GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(read('README.md'), /Cada PR pasa Trivy y CodeQL\./);
});
