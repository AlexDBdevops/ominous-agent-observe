// Vista de flota: sesiones de IA de todos los equipos (GET /api/flota cada 15 s).
const ACTIVA = 3 * 60e3;
const RECIENTE = 30 * 60e3;
let datos = null;
let ventana = 86400e3;

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const hace = (ms) => {
  const m = Math.round(ms / 60e3);
  if (m < 1) return 'ahora';
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `hace ${h} h` : `hace ${Math.round(h / 24)} d`;
};
const hora = (t) => new Date(t).toLocaleString('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const dur = (ms) => { const m = Math.round(ms / 60e3); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const carpeta = (c) => String(c ?? '').replace(/^C--Users-/, 'C:\\Users\\').split(/[\\/]/).slice(-2).join('\\');
const estado = (s, now) => (now - s.ultimo < ACTIVA ? 'activa' : now - s.ultimo < RECIENTE ? 'reciente' : 'parada');

function filtrar(lista, now) {
  const tool = $('#f-tool').value;
  const txt = $('#f-texto').value.trim().toLowerCase();
  return lista.filter((s) => (!ventana || now - s.ultimo < ventana)
    && (!tool || s.herramienta === tool)
    && (!txt || `${s.titulo} ${s.carpeta} ${s.origen}`.toLowerCase().includes(txt)))
    .sort((a, b) => b.ultimo - a.ultimo);
}

function pintar() {
  if (!datos) return;
  const now = Date.now();
  const todas = datos.equipos.flatMap((e) => filtrar(e.sesiones, now));
  const n = (f) => todas.filter(f).length;
  $('#kpis').innerHTML = [
    ['activas ahora', n((s) => estado(s, now) === 'activa')],
    ['en la ventana', todas.length],
    ...['claude', 'opencode', 'gemini', 'codex'].map((t) => [t, n((s) => s.herramienta === t)]),
  ].map(([k, v]) => `<div class="kpi"><b>${v}</b><span>${k}</span></div>`).join('');

  $('#equipos').innerHTML = datos.equipos.map((e) => {
    const lista = filtrar(e.sesiones, now);
    const filas = lista.map((s) => {
      const st = estado(s, now);
      return `<tr>
        <td><span class="estado ${st}"><i></i>${st}</span></td>
        <td><span class="tool ${esc(s.herramienta)}">${esc(s.herramienta)}</span></td>
        <td class="dim">${esc(s.origen)}</td>
        <td class="tit">${esc(s.titulo) || '<span class="dim">—</span>'}</td>
        <td class="dim" title="${esc(s.carpeta)}">${esc(carpeta(s.carpeta))}</td>
        <td class="dim">${esc(s.modelo)}</td>
        <td class="dim">${hora(s.inicio)}</td>
        <td class="dim">${dur(s.ultimo - s.inicio)}</td>
        <td>${hace(now - s.ultimo)}</td>
      </tr>`;
    }).join('');
    const errs = (e.errores ?? []).map((x) => `<div class="err">⚠ ${esc(x)}</div>`).join('');
    return `<section class="equipo">
      <h2>${esc(e.equipo)} <small>${e.alias === 'local' ? 'este equipo' : 'por SSH · ' + esc(e.alias)} · ${lista.length} sesiones</small></h2>
      ${errs}
      ${filas ? `<table class="ft"><thead><tr><th>estado</th><th>IA</th><th>origen</th><th>título</th><th>carpeta</th><th>modelo</th><th>inicio</th><th>duración</th><th>última actividad</th></tr></thead><tbody>${filas}</tbody></table>` : '<div class="sub">Sin sesiones en esta ventana.</div>'}
    </section>`;
  }).join('');
  $('#actualizado').textContent = `actualizado ${new Date(datos.ahora).toLocaleTimeString('es-ES')}`;
}

async function cargar() {
  try {
    const r = await fetch('/api/flota');
    datos = await r.json();
  } catch (err) {
    $('#actualizado').textContent = `sin conexión con el servidor (${err.message})`;
  }
  pintar();
}

document.querySelectorAll('[data-ventana]').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('[data-ventana]').forEach((x) => x.classList.toggle('on', x === b));
  ventana = Number(b.dataset.ventana);
  pintar();
}));
$('#f-tool').addEventListener('change', pintar);
$('#f-texto').addEventListener('input', pintar);
cargar();
setInterval(cargar, 15000);
