// Configuración del servidor a partir de las variables de entorno. Un número
// mal escrito (p. ej. OBSERVE_MAX_EVENTS=50k) no debe convertirse en NaN y
// desactivar en silencio los límites: se usa el valor por defecto y se avisa.

// Entero dentro de [min, max]; vacío o sin definir = valor por defecto.
function intVar(env, name, def, min, max, warnings) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const s = String(raw).trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (Number.isSafeInteger(n) && n >= min && n <= max) return n;
  const range = max === Number.MAX_SAFE_INTEGER ? `mayor o igual que ${min}` : `entre ${min} y ${max}`;
  warnings.push(`${name}=${JSON.stringify(raw)} no es un entero ${range}: se usa ${def}`);
  return def;
}

/**
 * Lee y valida la configuración. Devuelve los valores y la lista de avisos
 * (variables no válidas que se han sustituido por su valor por defecto).
 */
export function loadConfig(env) {
  const warnings = [];
  const host = env.OBSERVE_HOST || '127.0.0.1';
  return {
    host,
    port: intVar(env, 'OBSERVE_PORT', 4982, 1, 65535, warnings),
    dataDir: env.OBSERVE_DATA_DIR || null,
    maxEvents: intVar(env, 'OBSERVE_MAX_EVENTS', 50000, 1, Number.MAX_SAFE_INTEGER, warnings),
    // Días que se guardan los eventos (0 = sin caducidad).
    retentionDays: intVar(env, 'OBSERVE_RETENTION_DAYS', 14, 0, 36500, warnings),
    // 'minimo' (por defecto): solo lo que enseña la vista. 'completo': el payload entero.
    detail: env.OBSERVE_DETAIL === 'completo' ? 'completo' : 'minimo',
    // Nombres de host extra admitidos (p. ej. si se expone en la red con OBSERVE_BIND).
    extraHosts: (env.OBSERVE_ALLOWED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean),
    // Token opcional para la API y la vista. Imprescindible si se expone en la red.
    token: env.OBSERVE_TOKEN || null,
    // En Docker se escucha en 0.0.0.0 dentro del container; lo que cuenta es la
    // interfaz publicada en el host (OBSERVE_BIND), que docker-compose pasa aquí.
    exposedOn: env.OBSERVE_BIND || host,
    warnings,
  };
}
