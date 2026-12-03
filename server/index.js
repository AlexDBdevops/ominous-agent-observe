import { Store } from './store.js';
import { createApp, isLoopbackBind } from './app.js';
import { TokenStore } from './tokens.js';
import { loadConfig } from './config.js';

const config = loadConfig(process.env);
for (const w of config.warnings) console.warn(`AVISO: ${w}`);
const { host: HOST, port: PORT, dataDir: DATA_DIR, retentionDays: RETENTION_DAYS, detail: DETAIL, token: TOKEN, exposedOn: EXPOSED_ON } = config;

const store = new Store({ dataDir: DATA_DIR, maxEvents: config.maxEvents, retentionDays: RETENTION_DAYS, detail: DETAIL });
// Tokens por herramienta: los envía el hook del equipo (POST /api/tokens).
const tokens = new TokenStore({ dataDir: DATA_DIR });
tokens.retain(new Set(store.sessionIds()));
const server = createApp(store, { tokens, extraHosts: config.extraHosts, detail: DETAIL, token: TOKEN });

if (!TOKEN && !isLoopbackBind(EXPOSED_ON)) {
  console.warn(`AVISO: observe escucha en ${EXPOSED_ON} sin OBSERVE_TOKEN. Cualquiera en la red puede leer tus sesiones e inyectar eventos (la lista de Hosts no frena a curl). Define OBSERVE_TOKEN o vuelve a 127.0.0.1.`);
}

server.listen(PORT, HOST, () => {
  console.log(`observe escuchando en http://${HOST}:${PORT} (${store.events.length} eventos cargados, detalle ${DETAIL}, retención ${RETENTION_DAYS ? RETENTION_DAYS + ' días' : 'sin límite'})`);
});

// Una promesa rechazada sin capturar cerraría el proceso (comportamiento por
// defecto de Node): se registra y el servidor sigue atendiendo.
process.on('unhandledRejection', (err) => {
  console.error('rechazo de promesa sin capturar:', err);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    // Lo que el guardado diferido aún no había escrito en tokens.json.
    try {
      tokens.flush();
    } catch (err) {
      console.error('no se pudo guardar tokens.json:', err.message);
    }
    server.close(() => process.exit(0));
    server.closeAllConnections(); // corta los streams SSE abiertos
  });
}
