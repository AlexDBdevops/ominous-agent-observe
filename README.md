# Ominous Agent Observer

Observa en vivo lo que hacen tus sesiones de Claude Code: cada sesión, cada config cargada y cada herramienta ejecutada, en una línea de tiempo y una tabla de eventos.

> Estado: v0.1. Sin dependencias: Node y una imagen Docker.

![Demo: la portada con el árbol de sesiones, una sesión que se abre y sus eventos llegando en vivo](docs/demo.gif)

## Arranque rápido

```bash
docker compose up -d --build
```

Abre <http://127.0.0.1:4982>. Por defecto solo escucha en localhost (ver `.env.example` para cambiar puerto o interfaz). Para que Claude Code le mande sus sesiones: `npm run hooks:install` (ver [Conectar los hooks](#conectar-los-hooks-de-claude-code)).

La portada es un árbol de todo lo que se ha ejecutado: un círculo por proyecto, sus sesiones en el borde, las vivas en el centro y los subagentes como radios. Un clic abre la sesión; el logo vuelve a la portada.

Para ver la vista con datos de ejemplo sin tocar Claude Code:

```bash
npm run demo          # envía una sesión de prueba a http://127.0.0.1:4982 (con el token de los hooks, si hay)
```

Los eventos y los tokens se guardan en el volumen `observe-data` (`/data/events.jsonl` y `/data/tokens.json` dentro del container) y caducan a los 14 días. Para borrarlos ya: `docker compose down -v`.

## Conectar los hooks de Claude Code

Con el container arrancado:

```bash
npm run hooks:install
```

Añade a `~/.claude/settings.json` los hooks que alimentan la vista, sin tocar los que ya tengas, y guarda antes una copia de seguridad (`settings.json.bak-…`, con los mismos permisos que el original y solo las 5 más recientes). Instalarlo dos veces no duplica nada. Las sesiones nuevas de Claude Code ya aparecen en la vista.

- **Eventos**: en cada evento (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`, `SubagentStart`…), un hook `command` que ejecuta `hooks/observe-events.mjs` y manda el payload a `POST /api/hooks`. Va en segundo plano (`"async": true`), salvo en `SessionEnd`, `Stop` y `SubagentStop`, que son síncronos con un timeout de 5 s para que el cierre no se pierda si Claude Code termina sin esperar. El script descarta la respuesta y no escribe nada en stdout, así que observe solo mira: no puede aprobar herramientas ni meter contexto en la sesión, aunque otro proceso ocupe el puerto.
- **Tokens**: en `PostToolUse`, `Stop` y `SubagentStop`, un hook `command` en segundo plano que ejecuta `hooks/observe-tokens.mjs`. Ver más abajo.

Los dos scripts se copian a `~/.claude/hooks/`, así que siguen funcionando aunque muevas el repo. Si tenías hooks `http` de una versión anterior (los que apuntan a `/api/hooks`), `hooks:install` los quita y los cambia por los nuevos.

Otras opciones: `node scripts/hooks.mjs install --dry-run` enseña qué cambiaría sin escribir nada; `--url http://127.0.0.1:5000` usa otro puerto (`http` solo hacia `127.0.0.1`, `localhost` o `[::1]`; para otro host hace falta `https`); `--token <token>` hace que los hooks manden `Authorization: Bearer <token>` (se guarda en `~/.claude/hooks/.observe-token`, solo legible por tu usuario, y no en `settings.json`; `OBSERVE_TOKEN` lo sustituye); `CLAUDE_CONFIG_DIR` cambia la carpeta de Claude Code. Para quitarlo todo, también los hooks `http` antiguos: `npm run hooks:uninstall`, que avisa de las copias de seguridad que quedan (pueden tener secretos de `env`).

<details>
<summary>Configuración a mano (sin el instalador)</summary>

En `~/.claude/settings.json` (todas las sesiones) o en `.claude/settings.json` de un proyecto, con `E` = `{ "type": "command", "command": "node \"/ruta/a/ominous-observe-events.mjs\" http://127.0.0.1:4982", "async": true }` y `S` = lo mismo que `E` pero con `"timeout": 5` en vez de `"async": true`, y `T` = `{ "type": "command", "command": "node \"/ruta/a/ominous-observe-tokens.mjs\" http://127.0.0.1:4982", "async": true }`:

```json
{
  "hooks": {
    "SessionStart":       [{ "hooks": [E] }],
    "SessionEnd":         [{ "hooks": [S] }],
    "UserPromptSubmit":   [{ "hooks": [E] }],
    "InstructionsLoaded": [{ "hooks": [E] }],
    "PreToolUse":         [{ "matcher": "*", "hooks": [E] }],
    "PostToolUse":        [{ "matcher": "*", "hooks": [E] }, { "matcher": "*", "hooks": [T] }],
    "PostToolUseFailure": [{ "matcher": "*", "hooks": [E] }],
    "Stop":               [{ "hooks": [S] }, { "hooks": [T] }],
    "SubagentStart":      [{ "hooks": [E] }],
    "SubagentStop":       [{ "hooks": [S] }, { "hooks": [T] }]
  }
}
```

Copia `hooks/observe-events.mjs` y `hooks/observe-tokens.mjs` a esas rutas, y `hooks/ominous-observe-common.mjs` a la misma carpeta y con ese mismo nombre (los dos lo importan). No uses hooks `http`: Claude Code obedece su respuesta.

</details>

Los hooks nunca esperan al servidor ni leen su respuesta. Si el container está parado, fallan en silencio y la sesión sigue.

**Duración de cada evento**: la real, con el `duration_ms` que manda `PostToolUse` (Pre y Post se emparejan por `tool_use_id`). Si solo llega el `Pre`, se estima con el siguiente evento y se marca con `~`.

**Tokens de cada ejecución**: los hooks no traen tokens. Tras cada herramienta y al terminar cada turno, `hooks/observe-tokens.mjs` lee en tu equipo lo nuevo del transcript de la sesión (y de sus subagentes) y manda a `POST /api/tokens` **solo números**: los tokens del mensaje del modelo que lanzó cada herramienta. El container nunca ve la conversación. La tabla muestra *entrada · salida* (la entrada incluye la caché) y el desglose al expandir la fila; si un mensaje lanzó varias herramientas a la vez, comparten sus tokens y llevan `≈`. Arriba, TOKENS suma solo lo nuevo de la sesión (entrada sin caché + caché escrita · salida): la caché leída se vuelve a contar entera en cada mensaje y está en el desglose al pasar el ratón. Aparecen uno o dos segundos después de cada herramienta. Necesita Node ≥ 22 en el equipo; sin él, todo funciona salvo la columna de tokens.

**Qué se guarda**: por defecto (`OBSERVE_DETAIL=minimo`) solo lo que enseña la vista: herramienta, comando, ruta, duración, error y las primeras 12 líneas de la salida, con los secretos habituales tapados (`ghp_…`, `sk-…`, `AKIA…`, `Bearer …`, `password=…`, claves privadas). Del contenido que escriben `Write` y `Edit` solo se guarda el tamaño. Los eventos caducan a los 14 días (`OBSERVE_RETENTION_DAYS`). `OBSERVE_DETAIL=completo` guarda el payload entero, como agent-observe.

**Actividad**: como en agent-observe, un carril por agente (principal y subagentes). En modo **Auto** (por defecto) se despliega sola cuando el tráfico hace que los iconos se pisen, repartiéndolos en sub-filas, y se pliega cuando dejan de pisarse. **Desplegar**/**Plegar** lo fijan a mano y **Auto** lo devuelve al modo automático. El borde inferior se arrastra para cambiar el alto. En la URL, `?actividad=auto|desplegada|plegada`.

### Compatibilidad con agent-observe

`POST /api/events` acepta también el sobre que envía el plugin agent-observe (`{ agentClass, sessionId, agentId, hookName, cwd, payload }`), así que se puede usar el formato de eventos sin cambiarlo.

## Cómo está hecha

```mermaid
flowchart LR
  subgraph equipo ["Tu equipo"]
    CC["Claude Code"]
    HK["observe-tokens.mjs<br/>(hook async)"]
    TR[("transcripts")]
  end
  CC -. "cada evento" .-> HE["observe-events.mjs<br/>(hook async)"]
  HE -- "POST /api/hooks" --> APP
  CC -. "tras cada herramienta" .-> HK
  TR --> HK
  HK -- "POST /api/tokens<br/>(solo números)" --> APP
  subgraph container ["Container Docker"]
    APP["server/app.js<br/>HTTP + SSE"] <--> STORE["server/store.js<br/>+ privacy.js"]
    APP <--> TOK["server/tokens.js"]
  end
  STORE -.- VOL[("volumen observe-data")]
  APP -- "API y SSE" --> UI
  subgraph navegador ["Navegador"]
    UI["public/app.js"] --> DER["public/derive.js"]
  end
```

1. En cada evento de Claude Code, `observe-events.mjs` hace en segundo plano un `POST` con su payload y descarta la respuesta. `privacy.js` se queda solo con lo que enseña la vista y tapa los secretos; `store.js` lo guarda en memoria y lo añade a `events.jsonl`.
2. El servidor reenvía cada evento por SSE a las pestañas abiertas.
3. Tras cada herramienta, en segundo plano, `observe-tokens.mjs` lee lo nuevo del transcript en tu equipo y manda solo los números de tokens; el servidor los valida, los guarda en `tokens.json` y avisa por SSE.
4. La vista pide el resto (sesiones, eventos, tokens) por la API y `derive.js` lo convierte en filas, carriles y el árbol. Es lógica pura, sin DOM, y la usan también el servidor y los tests.

| Archivo | Qué hace |
|---|---|
| `server/index.js` | Arranque y configuración por variables de entorno |
| `server/app.js` | Rutas HTTP, stream SSE, archivos estáticos y comprobaciones de Host y origen |
| `server/store.js` | Eventos en memoria por sesión, con límite y caducidad, y persistencia en JSONL |
| `server/privacy.js` | Qué se guarda de cada evento y tapado de secretos |
| `server/tokens.js` | Valida y guarda los tokens que manda el hook |
| `hooks/observe-events.mjs` | Hook del equipo: reenvía cada evento sin dejar que la respuesta llegue a Claude Code |
| `hooks/observe-tokens.mjs` | Hook del equipo: tokens por herramienta a partir del transcript |
| `hooks/ominous-observe-common.mjs` | Lo que comparten los dos hooks: URL permitida, token y stdin |
| `scripts/hooks.mjs` | Instala y quita los hooks en `settings.json` |
| `public/derive.js` | Emparejado Pre/Post, duraciones, carriles de actividad, resumen y disposición del árbol |
| `public/app.js` | Interfaz: portada, cabecera, actividad, filtros y tabla |
| `scripts/demo.js` | Envía una sesión de ejemplo |
| `test/` | Tests con `node:test` |

## Seguridad

Ve lo que hacen tus sesiones (comandos, rutas y salidas), así que está pensado para quedarse en tu equipo y guardar lo mínimo:

- **Solo localhost.** Docker publica el puerto en `127.0.0.1`. Para exponerlo hay que cambiar `OBSERVE_BIND` a propósito.
- **DNS rebinding.** Solo atiende peticiones dirigidas a `localhost`, `127.0.0.1` o `[::1]`. Otros nombres hay que declararlos en `OBSERVE_ALLOWED_HOSTS`. No es autenticación: un cliente que no sea un navegador puede mandar el Host que quiera.
- **Token si lo expones.** Con `OBSERVE_TOKEN`, todo `/api/*` exige `Authorization: Bearer <token>` o la cookie que deja la vista al abrirla con `?token=<token>`. Si escucha fuera de loopback sin token, avisa al arrancar. Sin TLS el token viaja en claro.
- **Cabeceras.** CSP estricta (scripts solo de la propia app, sin marcos), `nosniff`, `Referrer-Policy: no-referrer` y `Cross-Origin-Resource-Policy: same-origin`. La vista no carga nada externo.
- **Escritura desde otras webs.** `POST` exige `content-type: application/json` y rechaza otros orígenes, así que una página no puede inyectar eventos ni tokens.
- **Sin acceso a tus conversaciones.** El container no monta nada de tu equipo. Los tokens llegan como números desde el hook, y el servidor rechaza cualquier campo que no lo sea.
- **Datos mínimos.** Por defecto solo guarda lo que se ve, con los secretos habituales tapados y sin el contenido de los ficheros que se escriben. Los eventos caducan a los 14 días.
- **Container endurecido.** Sistema de archivos de solo lectura (salvo `/data` y `/tmp`), sin capacidades de Linux, `no-new-privileges` y usuario `node`. La imagen no lleva npm, npx, yarn ni corepack. Cada PR pasa gitleaks y Trivy; con el repo público, también CodeQL, y el ruleset bloquea la fusión si deja alertas de seguridad altas o críticas.
- **Límites.** Cuerpos de hasta 2 MB, un máximo de eventos en memoria (`OBSERVE_MAX_EVENTS`) y 20 clientes en `/api/stream`; uno que acumula más de 1 MB sin leer se desconecta.

## Desarrollo

Sin dependencias: solo Node ≥ 22.

```bash
npm start     # servidor en http://127.0.0.1:4982 (solo memoria; OBSERVE_DATA_DIR=./data para persistir)
npm test
```

Para que cada commit pase antes por [gitleaks](https://github.com/gitleaks/gitleaks), activa el hook del repo una vez: `git config core.hooksPath .githooks`. Si gitleaks no está instalado, el hook avisa y deja pasar el commit; la CI lo vuelve a escanear.

| Variable | Por defecto | Uso |
|---|---|---|
| `OBSERVE_PORT` | `4982` | Puerto (en Docker: puerto publicado en el host) |
| `OBSERVE_BIND` | `127.0.0.1` | Interfaz del host en Docker. `0.0.0.0` lo expone a la red |
| `OBSERVE_HOST` | `127.0.0.1` | Interfaz de escucha fuera de Docker |
| `OBSERVE_ALLOWED_HOSTS` | — | Nombres de host extra admitidos, separados por comas (solo si lo expones en la red) |
| `OBSERVE_TOKEN` | — | Token exigido en `/api/*` (Bearer o cookie vía `?token=`). Necesario si lo expones en la red |
| `OBSERVE_DETAIL` | `minimo` | Qué se guarda de cada evento: `minimo` (lo que se ve, sin secretos) o `completo` (el payload entero) |
| `OBSERVE_RETENTION_DAYS` | `14` | Días que se guardan los eventos y sus tokens. `0` = sin caducidad |
| `OBSERVE_DATA_DIR` | — (`/data` en Docker) | Carpeta de `events.jsonl` y `tokens.json` |
| `OBSERVE_MAX_EVENTS` | `50000` | Eventos máximos en memoria |

Los números se validan al arrancar (`server/config.js`): un valor vacío o no válido (`50k`, `14d`, `-1`) usa el valor por defecto y lo avisa en el log.

API: `POST /api/hooks`, `POST /api/events`, `POST /api/tokens`, `GET /api/health`, `GET /api/sessions`, `GET /api/sessions/:id/events` (`?download=1` para exportar), `GET /api/sessions/:id/tokens`, `GET /api/stream` (SSE).

### CI

No hay despliegue: el proyecto corre en local. GitHub Actions comprueba cada PR y `main`:

- `ci`: tests en Node 22 y 24; zizmor sobre los workflows; gitleaks sobre todo el historial (los falsos positivos ya publicados están en `.gitleaksignore`); imagen Docker con prueba de humo (salud, ingesta de un hook, bloqueo de Host ajeno y de escritura sin JSON) y escaneo Trivy de vulnerabilidades altas y críticas.
- `codeql`: análisis de seguridad del código, también una vez por semana. Solo corre con el repo público (code scanning es gratis ahí; en privados necesita GitHub Advanced Security); si se omite, lo avisa en el resumen del run.
- Dependabot abre cada mes PRs para las acciones, la imagen base de Node, la de Trivy (`tools/ci/trivy/Dockerfile`) y zizmor, solo con versiones publicadas hace al menos 7 días. Todo va fijado por SHA, digest o hash.
- `.github/rulesets/main.json` protege `main`: sin borrado ni force push, PR obligatoria y `test`, `audit`, `secrets` y `docker` en verde, y sin alertas de CodeQL altas o críticas (regla `code_scanning`). Se aplica con `gh api -X POST repos/<dueño>/<repo>/rulesets --input .github/rulesets/main.json` (repo público o GitHub Pro).

Para contribuir, ver [`CONTRIBUTING.md`](CONTRIBUTING.md). Los cambios de cada versión están en [`CHANGELOG.md`](CHANGELOG.md).

## Licencia

MIT © 2026 AlexDBdevops. Ver `LICENSE`.
