// Qué se guarda de cada evento. Los hooks mandan el payload entero (salidas
// completas, contenido de ficheros, la última respuesta del modelo…); por
// defecto solo se conserva lo que la vista enseña, recortado y con los
// secretos tapados. OBSERVE_DETAIL=completo guarda el payload tal cual.

const HIDDEN = '[oculto]';

// Patrones de secretos habituales. Mejor tapar de más que guardar una clave.
const SECRETS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, HIDDEN],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, HIDDEN],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, HIDDEN],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, HIDDEN],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, HIDDEN], // JWT
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, `$1${HIDDEN}`],
  [/(\b[a-z][a-z0-9+.-]{0,63}:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${HIDDEN}@`], // usuario:clave@ en URLs
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, HIDDEN], // GitLab
  [/\bnpm_[A-Za-z0-9]{36}\b/g, HIDDEN],
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{10,}/g, HIDDEN], // Stripe
  [/(\bhooks\.slack\.com\/services\/)[A-Za-z0-9/_-]+/gi, `$1${HIDDEN}`],
  [/(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)[A-Za-z0-9+/]{8,}={0,2}/gi, `$1${HIDDEN}`],
  [/(\s--?(?:password|passwd|pass|token|secret|api[_-]?key|client[_-]?secret)\s+["']?)(?!-)[^\s"']+/gi, `$1${HIDDEN}`],
  [/(\b(?:curl|wget|http|https|ftp|lftp)\b[^\n]{0,1000}?\s(?:-u|--user|--http-user)[\s=]*["']?[^\s:"'-][^\s:"']*:)[^\s"']+/g, `$1${HIDDEN}`], // curl -u usuario:clave (no docker -u 1000:1000) gitleaks:allow
  [/(\bmysql(?:dump|admin)?\b[^\n|;&]*?\s-p)[^\s"']+/g, `$1${HIDDEN}`], // mysql -pclave
];

// Asignaciones clave=valor o "clave": valor cuya clave parece un secreto. Se
// hace en dos pasos lineales: se busca cada = o : y, desde ahí, se lee hacia
// atrás la clave (como mucho KEY_MAX caracteres) y hacia delante el valor. Una
// sola regex con la clave delante se reintentaba desde cada posición y, con
// textos como '-pwd' repetido, costaba cientos de ms por campo (SEC2-05).
const SECRET_KEY = /password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|[_-](?:key|pass|pwd|credentials?)(?![a-z])/i;
const KEY_MAX = 300;
const isKeyChar = (c) => /[A-Za-z0-9_.-]/.test(c);
const isSpace = (c) => /\s/.test(c);
const isQuote = (c) => c === '"' || c === "'";
const isValueChar = (c) => !/[\s"'&,;]/.test(c);

function redactAssignments(text) {
  let out = '';
  let last = 0;
  const ops = /[=:]/g;
  for (let m = ops.exec(text); m; m = ops.exec(text)) {
    const at = m.index;
    // Hacia atrás: espacios, una comilla opcional y la clave. Cada recorrido
    // se para en el = o : anterior, así que en total es lineal.
    let j = at;
    while (j > last && isSpace(text[j - 1])) j--;
    if (j > last && isQuote(text[j - 1])) j--;
    const keyEnd = j;
    while (j > last && keyEnd - j < KEY_MAX && isKeyChar(text[j - 1])) j--;
    if (j === keyEnd || !SECRET_KEY.test(text.slice(j, keyEnd))) continue;
    // Hacia delante: espacios, una comilla opcional y el valor (4 caracteres o más).
    let k = at + 1;
    while (k < text.length && isSpace(text[k])) k++;
    if (k < text.length && isQuote(text[k])) k++;
    const valueStart = k;
    while (k < text.length && isValueChar(text[k])) k++;
    if (k - valueStart < 4) continue;
    out += text.slice(last, valueStart) + HIDDEN;
    last = k;
    ops.lastIndex = k;
  }
  return last === 0 ? text : out + text.slice(last);
}

// Ficheros que casi solo contienen secretos: de su contenido solo se guarda el tamaño.
// .env y variantes (no .env.example/.sample/.template/.dist ni .environment.ts),
// claves, claves SSH privadas (no .pub) y ficheros de credenciales con ese nombre exacto.
const SENSITIVE_FILE = /(?:^|[\\/])(?:\.env(?:\.(?!(?:example|sample|template|dist)$)[^\\/]+)?|[^\\/]*\.(?:pem|key|p12|pfx)|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.?credentials(?:\.(?:json|ya?ml|toml|ini|xml))?)$/i;
export const isSensitiveFile = (p) => typeof p === 'string' && SENSITIVE_FILE.test(p);

export function redact(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const [re, rep] of SECRETS) out = out.replace(re, rep);
  return redactAssignments(out);
}

// Primeras `maxLines` líneas y como mucho `maxChars` caracteres.
export function clip(text, maxChars, maxLines = 12) {
  if (typeof text !== 'string') return text;
  const lines = text.split('\n');
  let out = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') + `\n… (${lines.length - maxLines} líneas más)` : text;
  if (out.length > maxChars) out = out.slice(0, maxChars) + `… [+${out.length - maxChars} car.]`;
  return out;
}

// Antes de redactar se recorta a maxChars + REDACT_MARGIN (redact nunca ve más
// de unos pocos KB, así que no hay regex que bloquee el servidor). Lo que quede
// a menos de REDACT_MARGIN del corte puede ser un secreto partido que redact ya
// no reconoce, así que nunca se enseña: el margen se mide sobre el texto ya
// redactado, porque redactar un secreto largo anterior acerca el corte.
// 4096 cubre una clave privada RSA de 4096 bits en PEM.
const REDACT_MARGIN = 4096;

// Caracteres que se redactan como mucho por evento, sumando todos sus campos.
// Un evento puede traer unos 55 campos; sin este tope, uno hecho a propósito
// hace que redact recorra cientos de KB en el hilo del servidor (SEC2-05).
// Agotado el presupuesto, de los campos que quedan solo se guarda el tamaño.
// error y tool_response (lo que enseña la tabla) tienen su propia reserva, para
// que muchos argumentos largos en tool_input no los dejen sin contenido.
const REDACT_BUDGET = 32 * 1024;
const OUTPUT_BUDGET = 2 * (2000 + REDACT_MARGIN);
const newBudget = (left = REDACT_BUDGET) => ({ left });

// Primeras `maxLines` líneas y como mucho `maxChars` caracteres, sin secretos.
function keep(text, maxChars, maxLines, budget) {
  if (typeof text !== 'string') return undefined;
  const cost = Math.min(text.length, maxChars + REDACT_MARGIN);
  if (cost > budget.left) return `[${text.length} car.]`;
  budget.left -= cost;
  const lines = text.split('\n');
  const extraLines = lines.length - maxLines;
  const head = extraLines > 0 ? lines.slice(0, maxLines).join('\n') : text;
  const more = extraLines > 0 ? `\n… (${extraLines} líneas más)` : '';
  const limit = maxChars + REDACT_MARGIN;
  if (head.length > limit) {
    const red = redact(head.slice(0, limit));
    const visible = Math.min(maxChars, Math.max(0, red.length - REDACT_MARGIN));
    return red.slice(0, visible) + `… [+${head.length - visible} car.]` + more;
  }
  let out = redact(head) + more;
  if (out.length > maxChars) out = out.slice(0, maxChars) + `… [+${out.length - maxChars} car.]`;
  return out;
}

// Campos del payload que usa la vista (además de tool_input y tool_response).
const PLAIN = ['tool_name', 'tool_use_id', 'duration_ms', 'agent_id', 'agent_type', 'source', 'reason', 'model', 'file_path', 'path', 'memory_type', 'load_reason'];
// Entradas de herramientas que son contenido de ficheros: nunca se guardan.
const CONTENT_KEYS = new Set(['content', 'old_string', 'new_string', 'new_source', 'file_text', 'edits', 'old_str', 'new_str']);

// Herramientas que escriben ficheros: su respuesta repite el contenido escrito.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// Respuesta de Write ({ type: 'create'|'update', filePath, content, … }), venga de la herramienta que venga.
const isEditResponse = (resp) => (resp.type === 'create' || resp.type === 'update') && typeof resp.filePath === 'string';

// Las claves de tool_input llegan de fuera: solo nombres de campo normales
// (nada de __proto__ ni constructor) y como mucho 40.
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RESERVED = new Set(['constructor', 'prototype']);

function minimizeInput(input, budget) {
  if (!input || typeof input !== 'object') return undefined;
  const out = new Map();
  for (const [k, v] of Object.entries(input).slice(0, 40)) {
    if (!KEY_RE.test(k) || RESERVED.has(k)) continue;
    if (CONTENT_KEYS.has(k)) {
      if (typeof v === 'string') out.set(k + '_chars', v.length); // solo el tamaño
      continue;
    }
    if (typeof v === 'string') out.set(k, keep(v, k === 'command' ? 2000 : 300, k === 'command' ? 40 : 4, budget));
    else if (typeof v === 'number' || typeof v === 'boolean') out.set(k, v);
  }
  return Object.fromEntries(out);
}

// La salida se reduce a lo que muestra la tabla (12 líneas) y al resultado.
function minimizeResponse(resp, filePath, toolName, budget) {
  if (resp == null) return undefined;
  const sensitive = isSensitiveFile(filePath) || isSensitiveFile(resp?.file?.filePath);
  if (typeof resp === 'string') return sensitive ? { stdout: HIDDEN, stdout_chars: resp.length } : keep(resp, 2000, 12, budget);
  if (typeof resp !== 'object') return undefined;
  // De lo que escribe una herramienta de edición solo se guarda el tamaño.
  if (EDIT_TOOLS.has(toolName) || isEditResponse(resp)) {
    const out = { stdout: '' };
    if (typeof resp.content === 'string') out.content_chars = resp.content.length;
    for (const k of ['is_error', 'interrupted']) if (typeof resp[k] === 'boolean') out[k] = resp[k];
    return out;
  }
  let text;
  if (typeof resp.stdout === 'string' || typeof resp.stderr === 'string') text = [resp.stdout, resp.stderr].filter(Boolean).join('\n');
  else if (typeof resp.content === 'string') text = resp.content;
  else if (typeof resp.file?.content === 'string') text = resp.file.content;
  const out = sensitive ? { stdout: HIDDEN, stdout_chars: (text ?? '').length } : { stdout: keep(text ?? '', 2000, 12, budget) };
  for (const k of ['exit_code', 'exitCode', 'returnCode', 'is_error', 'interrupted']) {
    if (typeof resp[k] === 'number' || typeof resp[k] === 'boolean') out[k] = resp[k];
  }
  return out;
}

/** Payload mínimo de un evento: lo que pinta la vista y nada más. */
export function minimizePayload(hookName, payload) {
  if (!payload || typeof payload !== 'object') return {};
  const out = {};
  const budget = newBudget();
  for (const k of PLAIN) {
    const v = payload[k];
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = keep(v, 300, 2, budget);
  }
  // Solo el principio del primer prompt hace falta (es el título de la sesión).
  if (hookName === 'UserPromptSubmit') out.prompt = keep(payload.prompt, 200, 3, budget);
  const outBudget = newBudget(OUTPUT_BUDGET);
  if (payload.error != null) out.error = keep(String(payload.error), 2000, 12, outBudget);
  const input = minimizeInput(payload.tool_input, budget);
  if (input) out.tool_input = input;
  const ti = payload.tool_input;
  const resp = minimizeResponse(payload.tool_response, ti && typeof ti === 'object' ? ti.file_path ?? ti.path ?? ti.notebook_path : undefined, payload.tool_name, outBudget);
  if (resp !== undefined) out.tool_response = resp;
  return out;
}
