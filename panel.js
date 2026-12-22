/* Piezas compartidas por las tres pantallas del panel
   (admin.html = pedidos, crm.html = clientes, proveedor.html = Martín). */

let session = JSON.parse(localStorage.getItem('rec4_session') || 'null');
let onReady = null;
let requiereAdmin = true;   // proveedor.html lo pone en false

const fmt = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR');
const usd = (n) => 'US$ ' + (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function esc(s){
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c]));
}

// "Metal Receta Diseño (MS18)" -> { linea:'Metal Receta Diseño', modelo:'MS18' }
function splitNombre(name){
  const s = String(name || '').trim();
  const m = s.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if(m) return { linea: m[1].trim() || 'Sin línea', modelo: m[2].trim() };
  return { linea: s || 'Sin línea', modelo: '' };
}

function fechaCorta(f){
  if(!f) return '—';
  const d = new Date(String(f).length <= 10 ? f + 'T12:00:00' : f);
  if(isNaN(d)) return '—';
  return d.toLocaleDateString('es-AR', { day:'2-digit', month:'2-digit', year:'2-digit' });
}
function diasDesde(f){
  if(!f) return null;
  const d = new Date(String(f).length <= 10 ? f + 'T12:00:00' : f);
  if(isNaN(d)) return null;
  return Math.floor((Date.now() - d.getTime()) / 86400000);
}
function hoyISO(){
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}

async function api(path, opts = {}){
  const headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  if(session && session.token) headers['Authorization'] = 'Bearer ' + session.token;
  const r = await fetch(path, Object.assign({}, opts, { headers }));
  const data = await r.json().catch(() => ({}));
  if(!r.ok) throw new Error(data.error || ('Error ' + r.status));
  return data;
}

const esSesion = (e) => /sesi|admin|403|401/i.test(String(e && e.message));

function saveSession(s){ session = s; localStorage.setItem('rec4_session', JSON.stringify(s)); }
function logout(){ localStorage.removeItem('rec4_session'); location.reload(); }

async function onCredential(resp){
  const msg = document.getElementById('gateMsg');
  msg.textContent = '';
  try{
    const data = await api('/api/auth', { method:'POST', body: JSON.stringify({ credential: resp.credential }) });
    if(requiereAdmin && !data.user.admin){ msg.textContent = 'Esa cuenta no tiene acceso al panel.'; return; }
    saveSession(data);
    mostrarPanel();
  }catch(e){ msg.textContent = e.message; }
}

async function initGoogle(){
  const msg = document.getElementById('gateMsg');
  try{
    const cfg = await api('/api/config');
    if(!cfg.googleClientId){ msg.textContent = 'Falta configurar GOOGLE_CLIENT_ID en Vercel.'; return; }
    const start = () => {
      google.accounts.id.initialize({ client_id: cfg.googleClientId, callback: onCredential });
      google.accounts.id.renderButton(document.getElementById('gbtn'),
        { theme:'filled_black', size:'large', text:'signin_with', shape:'pill' });
    };
    if(window.google && google.accounts) start();
    else { const t = setInterval(() => { if(window.google && google.accounts){ clearInterval(t); start(); } }, 150); }
  }catch(e){ msg.textContent = e.message; }
}

function mostrarPanel(){
  document.getElementById('gate').style.display = 'none';
  document.getElementById('panel').style.display = 'block';
  document.getElementById('who').innerHTML =
    esc(session.user.name || session.user.email) + ' <button onclick="logout()">Salir</button>';
  if(onReady) onReady();
}

// Arranque común: si ya hay sesión válida entra directo, si no muestra el login.
function bootPanel(cb, opts){
  onReady = cb;
  if(opts && opts.admin === false) requiereAdmin = false;
  if(session && session.user && (!requiereAdmin || session.user.admin)) mostrarPanel();
  else initGoogle();
}

/* ---------------- modal y toast ---------------- */
function abrirModal(html){
  document.getElementById('modalBody').innerHTML = html;
  document.getElementById('ov').classList.add('open');
  document.getElementById('modal').classList.add('open');
  const primero = document.querySelector('#modalBody input, #modalBody textarea, #modalBody select');
  if(primero) setTimeout(() => primero.focus(), 60);
}
function cerrarModal(){
  document.getElementById('ov').classList.remove('open');
  document.getElementById('modal').classList.remove('open');
}
document.addEventListener('keydown', (e) => { if(e.key === 'Escape') cerrarModal(); });

let toastT = null;
function showToast(msg){
  let el = document.getElementById('toastEl');
  if(!el){
    el = document.createElement('div');
    el.id = 'toastEl'; el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => el.classList.remove('on'), 2200);
}

/* ---------------- imprimir ---------------- */
// Facturas, PDF de pedidos y etiquetas se abren ADENTRO del panel, en una
// hoja encima de todo. Con una ventana nueva Chrome la bloqueaba cuando el
// documento tardaba en armarse (la factura espera los datos de ARCA).
function imprimir(html){
  cerrarVisor();
  const caja = document.createElement('div');
  caja.id = 'visor';
  caja.style.cssText = 'position:fixed;inset:0;z-index:200;background:rgba(28,27,25,.55);display:flex;flex-direction:column;padding:14px';
  caja.innerHTML = `<div style="display:flex;gap:8px;justify-content:flex-end;margin-bottom:10px">
      <button class="b p" style="flex:none" onclick="document.getElementById('visorDoc').contentWindow.print()">Imprimir / Guardar PDF</button>
      <button class="b" style="flex:none" onclick="cerrarVisor()">Cerrar</button></div>
    <iframe id="visorDoc" style="flex:1;border:0;border-radius:12px;background:#fff;width:100%"></iframe>`;
  document.body.appendChild(caja);
  // El botón propio del documento sobra: el visor ya tiene el suyo.
  document.getElementById('visorDoc').srcdoc = html.replace('<body>', '<body><style>.noprint{display:none!important}</style>');
  // Chrome nombra el PDF con el título de la página de arriba, no con el del
  // documento del visor: sin esto todos se guardan como "Pedidos · REC Eyewear".
  document.title = new DOMParser().parseFromString(html, 'text/html').title || TITULO_PANEL;
}
const TITULO_PANEL = document.title;
function cerrarVisor(){ const v = document.getElementById('visor'); if(v) v.remove(); document.title = TITULO_PANEL; }
document.addEventListener('keydown', (e) => { if(e.key === 'Escape') cerrarVisor(); });
const HOJA = `*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:0 auto;padding:18px;font-size:12px}
h1{font-size:18px;margin:0;letter-spacing:.5px;text-transform:uppercase}
.meta{font-size:11px;color:#555;margin-top:3px}
.head{border-bottom:2px solid #111;padding-bottom:9px;margin-bottom:16px}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:5px 4px;border-bottom:1px solid #eee}
th{font-size:10px;text-transform:uppercase;letter-spacing:.4px;color:#666;border-bottom:1px solid #bbb}
td.q,th.q{text-align:right;width:46px;white-space:nowrap}
td.m,th.m{text-align:right;width:92px;white-space:nowrap}
h2{font-size:13px;margin:16px 0 5px;padding-bottom:4px;border-bottom:1px solid #ccc;display:flex;justify-content:space-between}
.tot{margin-top:18px;border-top:2px solid #111;padding-top:11px;display:flex;justify-content:space-between;font-size:15px;font-weight:700}
@media print{body{padding:0}.noprint{display:none}}
.noprint{margin-bottom:14px}.noprint button{font-size:13px;padding:10px 14px;border:1px solid #111;background:#111;color:#fff;border-radius:7px;cursor:pointer;width:100%}`;

/* ---------------- resumen de cuenta ---------------- */
// Un solo papel para el cliente con todos sus pedidos y todo lo que pagó, y
// cuánto debe en total. Se pide con cualquiera de sus pedidos. No lleva notas
// de cobros ni nada interno: es para mostrárselo a él.
const plataCuenta = (n) => (n < 0 ? '−' : '') + fmt(Math.abs(n));

// Un pago repartido entre varios pedidos (un cheque que cubre dos) se guardó
// como varios cobros cargados en el mismo momento: acá vuelve a ser uno solo.
function juntarPagos(pagos){
  const out = [];
  pagos.forEach(p => {
    const g = !p.garantia && out.find(x => !x.garantia && x.fecha === p.fecha && x.medio === p.medio && x.nota === p.nota
      && !x.usd && !p.usd && !x.pedidos.includes(p.order_id) && Math.abs(new Date(x.created_at) - new Date(p.created_at)) < 15000);
    if(g){ g.monto += Number(p.monto); g.pedidos.push(p.order_id); }
    else out.push({ ...p, monto: Number(p.monto), pedidos: [p.order_id] });
  });
  return out;
}

function movimientosCuenta({ pedidos, pagos }){
  const movs = [
    ...pedidos.map(p => ({ fecha: p.fecha, orden: 0, id: p.id, debe: Number(p.total), haber: 0,
      txt: `Pedido #${p.id} · ${p.unidades} ${p.unidades === 1 ? 'unidad' : 'unidades'}` })),
    ...juntarPagos(pagos).map(p => {
      const de = p.pedidos.map(n => '#' + n).join(', ');
      const medio = p.medio && p.medio !== 'Otro' ? p.medio : 'Pago';
      return { fecha: p.fecha, orden: 1, id: p.id, debe: 0, haber: p.monto,
        txt: p.garantia ? `Descuento por garantía · pedido ${de}`
          : medio + (p.usd ? ` ${usd(p.usd)} a ${fmt(p.cotiz)}` : '') + ` · ${p.pedidos.length > 1 ? 'pedidos' : 'pedido'} ${de}` };
    }),
  ].sort((a,b) => a.fecha.localeCompare(b.fecha) || a.orden - b.orden || a.id - b.id);
  let saldo = 0;
  movs.forEach(m => { saldo += m.debe - m.haber; m.saldo = saldo; });
  return { movs, saldo };
}

function resumenCuentaHtml(d){
  const { cliente:c, pedidos } = d;
  const { movs, saldo } = movimientosCuenta(d);
  const impagos = pedidos.filter(p => p.total > p.cobrado);
  const deMas = pedidos.reduce((a,p) => a + Math.max(0, p.cobrado - p.total), 0);
  const nombre = c.razon_social || c.name || c.email || '—';
  const compro = movs.reduce((a,m) => a + m.debe, 0);
  const garantia = d.pagos.filter(p => p.garantia).reduce((a,p) => a + Number(p.monto), 0);
  const pago = movs.reduce((a,m) => a + m.haber, 0) - garantia;
  const chico = 'border-top:none;margin-top:4px;padding-top:0;font-size:13px;font-weight:400';
  // Sin puntos: Chrome toma lo que sigue a un punto ("S.A.") como la extensión del archivo.
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Resumen de cuenta - ${esc(nombre.replace(/\./g, '').trim())}</title>
<style>@page{size:A4;margin:14mm 12mm}${HOJA}body{max-width:190mm}tr{break-inside:avoid}td.m,th.m{width:100px}
.cli{background:#f5f5f5;border:1px solid #e2e2e2;border-radius:6px;padding:11px 13px;margin-bottom:16px;line-height:1.7}</style></head><body>
<div class="noprint"><button onclick="window.print()">Imprimir / Guardar PDF</button></div>
<div class="head"><h1>Resumen de cuenta</h1><div class="meta">REC Eyewear · al ${new Date().toLocaleDateString('es-AR')}</div></div>
<div class="cli"><b>${esc(nombre)}</b>${c.dni_cuit ? ' · DNI/CUIT ' + esc(c.dni_cuit) : ''}<br>${esc(c.telefono||'')} ${esc(c.email||'')}</div>
<table><thead><tr><th>Fecha</th><th>Movimiento</th><th class="m">Compra</th><th class="m">Pago</th><th class="m">Saldo</th></tr></thead><tbody>
${movs.map(m => `<tr><td style="white-space:nowrap">${fechaCorta(m.fecha)}</td><td>${esc(m.txt)}</td><td class="m">${m.debe ? fmt(m.debe) : ''}</td><td class="m">${m.haber ? fmt(m.haber) : ''}</td><td class="m">${plataCuenta(m.saldo)}</td></tr>`).join('')}
</tbody></table>
<div class="tot" style="font-size:13px;font-weight:400"><span>Total comprado</span><span>${fmt(compro)}</span></div>
${garantia ? `<div class="tot" style="${chico}"><span>Descuentos por garantía</span><span>−${fmt(garantia)}</span></div>` : ''}
<div class="tot" style="${chico}"><span>Total pagado</span><span>${pago ? '−' : ''}${fmt(pago)}</span></div>
<div class="tot" style="border-top:1px solid #111;margin-top:8px;font-size:17px"><span>${saldo < 0 ? 'Saldo a favor' : 'Total a pagar'}</span><span>${fmt(Math.abs(saldo))}</span></div>
${saldo > 0 && impagos.length ? `<h2 style="margin-top:26px"><span>Pedidos pendientes de pago</span></h2>
<table><thead><tr><th>Pedido</th><th>Fecha</th><th class="m">Total</th><th class="m">Pagado</th><th class="m">Falta</th></tr></thead><tbody>
${impagos.map(p => `<tr><td>#${p.id}</td><td>${fechaCorta(p.fecha)}</td><td class="m">${fmt(p.total)}</td><td class="m">${p.cobrado ? fmt(p.cobrado) : '—'}</td><td class="m"><b>${fmt(p.total - p.cobrado)}</b></td></tr>`).join('')}
${deMas ? `<tr><td colspan="4">A favor de otros pedidos</td><td class="m"><b>−${fmt(deMas)}</b></td></tr>` : ''}
</tbody></table>` : ''}
<p style="margin-top:24px;font-size:10px;color:#888;text-align:center">Precios en pesos. Este comprobante no es factura.</p>
</body></html>`;
}

async function resumenCuenta(pedidoId){
  try{ imprimir(resumenCuentaHtml(await api('/api/crm?cuenta=' + pedidoId))); }
  catch(e){ alert(e.message); }
}
