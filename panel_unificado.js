// Módulo unificado de Sistema DXN dentro de /panel:
// - Autenticación multiusuario del equipo (Admin / Vendedor) en Supabase
// - Cola de Pedidos oficial (Cash Bill + Órdenes de Compra) desde múltiples PCs sin cerrar sesión DXN
// - Gestión de equipo, diagnóstico Supabase e inspector solo-lectura de formularios OBS6

import {
  obtenerSupabase,
  verificarUsuarioEquipo,
  iniciarSesionEquipo,
  cerrarSesionEquipo,
  diagnosticarEsquema,
} from '/supabase_client.js';

const fmtNum = (n) =>
  Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtFecha = (iso) => (iso ? new Date(iso).toLocaleString('es-AR') : '—');
const fmtFechaArg = (val) => {
  if (val == null) return '—';
  const s = String(val).trim();
  if (!s || s === '—' || s === '0000-00-00') return '—';
  const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (mIso) return `${mIso[3]}/${mIso[2]}/${mIso[1]}`;
  const mDmy = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (mDmy) return `${mDmy[1].padStart(2, '0')}/${mDmy[2].padStart(2, '0')}/${mDmy[3]}`;
  return s;
};
const fechaClaveIso = (val) => {
  const s = String(val || '').trim();
  const mIso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (mIso) return `${mIso[1]}-${mIso[2]}-${mIso[3]}`;
  const mDmy = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (mDmy) return `${mDmy[3]}-${mDmy[2].padStart(2, '0')}-${mDmy[1].padStart(2, '0')}`;
  return '';
};

let usuarioActual = null;
let ultimoTokenSupabase = '';
let subAuthTokenIniciado = false;

// Adjuntar automáticamente el JWT del usuario Supabase en llamadas same-origin /api/ (para Vercel + RLS)
const _fetchOriginalDxn = window.fetch.bind(window);
window.fetch = async (input, init) => {
  try {
    const urlStr = typeof input === 'string' ? input : (input?.url || '');
    if (urlStr.startsWith('/api/') && ultimoTokenSupabase) {
      const opts = init ? { ...init } : {};
      const hdrs = new Headers(opts.headers || (typeof input !== 'string' ? input?.headers : undefined) || {});
      if (!hdrs.has('X-Supabase-Token')) hdrs.set('X-Supabase-Token', ultimoTokenSupabase);
      opts.headers = hdrs;
      return _fetchOriginalDxn(input, opts);
    }
  } catch {}
  return _fetchOriginalDxn(input, init);
};

async function sincronizarTokenSupabaseLocal() {
  try {
    const sb = await obtenerSupabase();
    const { data } = await sb.auth.getSession();
    ultimoTokenSupabase = data?.session?.access_token || '';
    if (!subAuthTokenIniciado) {
      subAuthTokenIniciado = true;
      sb.auth.onAuthStateChange((_ev, s) => {
        ultimoTokenSupabase = s?.access_token || '';
      });
    }
  } catch {}
}

function urlPdfFacturaArca(id) {
  const base = `/api/arca/facturas/${encodeURIComponent(id)}/pdf`;
  return ultimoTokenSupabase ? `${base}?sb_token=${encodeURIComponent(ultimoTokenSupabase)}` : base;
}

let catalogoProductos = [];
let sociosGuardados = [];
let itemsBorrador = [];
// Modo producción real únicamente (sin datos simulados ni mock)
let modoSandbox = false;
try { localStorage.removeItem('dxn_modo_sandbox'); } catch {}

// Caché en memoria (TTL 5 min) para cuidar la cuenta gratis de Supabase y evitar re-consultas al cambiar de pestaña
const CACHE_TTL_MS = 10 * 60 * 1000;
const AUTO_SYNC_INTERVAL_MS = 20 * 60 * 1000;
const PAGE_SIZE_LAZY = 100;

let cacheStock = { ts: 0, filas: null };
let cacheSocios = { ts: 0, clave: '', lista: [], total: 0, offset: 0 };
let cacheVentas = { ts: 0, clave: '', filas: [], total: 0, offset: 0 };
const cacheComprasSocio = new Map();
let catalogosPedidosCargados = false;
let equipoTabCargado = false;
let autoSyncEnCurso = false;

function invalidarCachesLectura() {
  cacheStock = { ts: 0, filas: null };
  cacheSocios = { ts: 0, clave: '', lista: [], total: 0, offset: 0 };
  cacheVentas = { ts: 0, clave: '', filas: [], total: 0, offset: 0 };
  cacheComprasSocio.clear();
}

function aplicarModoSandbox() {
  modoSandbox = false;
  document.body.classList.remove('modo-sandbox');
  const btnEnviar = el('btn-enviar-cola');
  if (btnEnviar) btnEnviar.textContent = 'Guardar en cola para DXN';
  const btnSimCola = el('btn-simular-cola');
  if (btnSimCola) btnSimCola.hidden = true;
  const btnLimpiarSim = el('btn-limpiar-sim');
  if (btnLimpiarSim) btnLimpiarSim.hidden = true;
}

function el(id) {
  return document.getElementById(id);
}

function mostrarMsg(targetId, texto, tipo = 'info') {
  const box = el(targetId);
  if (!box) return;
  if (!texto) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.textContent = texto;
  box.dataset.tipo = tipo;
  box.hidden = false;
}

function generarReferencia(tipo) {
  const pref = tipo === 'orden_compra' ? 'OC' : tipo === 'paquete_ioc' ? 'IOC' : 'CB';
  const d = new Date();
  const ymd =
    d.getFullYear().toString() +
    String(d.getMonth() + 1).padStart(2, '0') +
    String(d.getDate()).padStart(2, '0');
  const rnd = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${pref}-${ymd}-${rnd}`;
}

async function intentarAutoSesionSupabase() {
  try {
    const resp = await fetch('/api/supabase/auto-session', { method: 'POST', cache: 'no-store' });
    if (!resp.ok) return false;
    const d = await resp.json().catch(() => ({}));
    if (!d.ok || !d.access_token || !d.refresh_token) return false;
    const sb = await obtenerSupabase();
    const { error } = await sb.auth.setSession({
      access_token: d.access_token,
      refresh_token: d.refresh_token,
    });
    return !error;
  } catch {
    return false;
  }
}

function actualizarTopbarCuenta(est) {
  const saludoEl = el('topbar-saludo');
  const rolEl = el('topbar-rol');
  const avatarEl = el('topbar-avatar');
  if (!saludoEl && !rolEl && !avatarEl) return;

  if (est?.autorizado) {
    const base = String(est.nombre || '').trim() || String(est.email || '').split('@')[0] || 'Usuario';
    const partes = base.replace(/[._-]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '');
    const nombreCorto = cap(partes[0] || base);
    const iniciales = (partes.length >= 2 ? (partes[0][0] + partes[1][0]) : base.slice(0, 2)).toUpperCase();
    if (saludoEl) saludoEl.textContent = `Hola, ${nombreCorto}`;
    if (rolEl) rolEl.textContent = est.esAdmin ? 'Administrador' : 'Vendedor';
    if (avatarEl) avatarEl.textContent = iniciales || 'DX';
  } else if (est?.autenticado) {
    if (saludoEl) saludoEl.textContent = 'Sin permisos';
    if (rolEl) rolEl.textContent = 'Revisar cuenta';
    if (avatarEl) avatarEl.textContent = '!';
  } else {
    if (saludoEl) saludoEl.textContent = 'Iniciar sesión';
    if (rolEl) rolEl.textContent = 'Conectar Supabase';
    if (avatarEl) {
      avatarEl.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
    }
  }
}

function actualizarChipSyncTopbar(texto, estado = '') {
  const chip = el('top-sync-chip');
  const txt = el('top-sync-txt');
  if (txt && texto) txt.textContent = texto;
  if (chip) {
    if (estado) chip.dataset.estado = estado;
    else chip.removeAttribute('data-estado');
  }
}

async function refrescarEstadoEquipoUI(intentarAuto = true, desdeEventoDxn = false) {
  const pill = el('equipo-pill');
  const formLogin = el('form-equipo-login');
  const btnSalir = el('btn-equipo-salir');
  const btnEquipoNav = el('nav-btn-equipo');

  try {
    let est = await verificarUsuarioEquipo();
    if (!est.autenticado && intentarAuto) {
      const okAuto = await intentarAutoSesionSupabase();
      if (okAuto) est = await verificarUsuarioEquipo();
    }
    if (est.autorizado) {
      await sincronizarTokenSupabaseLocal();
      usuarioActual = est;
      window.__dxnEsVendedorSinDxn = !est.esAdmin;
      // Al conectar Supabase, re-chequear sesión DXN compartida (si otra terminal ya ingresó, hereda la sesión sin CAPTCHA!)
      if (!desdeEventoDxn) {
        window.__dxnVerificarSesion?.(false);
      }
      actualizarTopbarCuenta(est);
      actualizarChipSyncTopbar('Supabase listo', 'ok');
      pill.textContent = `${est.esAdmin ? 'Admin' : 'Vendedor'} · ${est.email}`;
      pill.dataset.estado = 'ok';
      formLogin.hidden = true;
      btnSalir.hidden = false;
      if (btnEquipoNav) btnEquipoNav.hidden = !est.esAdmin;
      mostrarMsg('equipo-login-msg', '');
      // 1. Mostrar contenido inmediatamente desde Supabase (sin bloquear ni esperar a DXN)
      await recargarVistaActualDesdeSupabase(true);
      // 2. Si es Admin, lanzar sincronización incremental REAL en segundo plano (silenciosa y con throttle)
      if (est.esAdmin) {
        autoSincronizarEnSegundoPlano();
      }
      return;
    }

    usuarioActual = null;
    actualizarTopbarCuenta(est);
    actualizarChipSyncTopbar('Sin conectar', 'warn');
    pill.textContent = est.autenticado ? 'Cuenta sin permisos en equipo' : 'Se conecta automáticamente al ingresar a DXN';
    pill.dataset.estado = est.autenticado ? 'error' : 'esperando';
    formLogin.hidden = false;
    btnSalir.hidden = true;
    if (btnEquipoNav) btnEquipoNav.hidden = true;
    if (est.autenticado && est.motivo) {
      mostrarMsg('equipo-login-msg', est.motivo, 'error');
    }
    await cargarCatalogosParaPedidos();
    await recargarVistaActualDesdeSupabase();
  } catch (err) {
    usuarioActual = null;
    actualizarTopbarCuenta(null);
    actualizarChipSyncTopbar('Sin conectar', 'warn');
    pill.textContent = 'Supabase no configurado';
    pill.dataset.estado = 'error';
    formLogin.hidden = false;
    btnSalir.hidden = true;
    mostrarMsg('equipo-login-msg', err?.message || String(err), 'error');
  }
}

async function cargarCatalogosParaPedidos() {
  try {
    const sb = await obtenerSupabase();
    if (usuarioActual) {
      const [{ data: prods }, { data: socs }] = await Promise.all([
        sb.from('productos').select('codigo, nombre, stock_actual, stock_fisico, stock_minimo, pv_unitario, sv_unitario, precio_unitario').eq('activo', true).order('nombre'),
        sb.from('socios').select('codigo_socio, nombre').order('nombre').limit(500),
      ]);
      catalogoProductos = prods || [];
      sociosGuardados = socs || [];
    } else {
      // Sin sesión Supabase aún: cargar los 41 productos desde el catálogo público para poder probar el selector
      const { data: pubProds } = await sb
        .from('catalogo_publico')
        .select('codigo, nombre, precio_unitario')
        .order('orden_tienda')
        .order('nombre');
      catalogoProductos = (pubProds || []).map((p) => ({
        ...p,
        stock_actual: 0,
        pv_unitario: 0,
        sv_unitario: 0,
      }));
      sociosGuardados = [];
    }

    const selProd = el('ped-producto');
    if (selProd) {
      selProd.replaceChildren(new Option('— Elegí un producto —', ''));
      for (const p of catalogoProductos) {
        const stEff = stockEfectivoProducto(p);
        selProd.append(
          new Option(
            `${p.codigo} — ${p.nombre} (PV ${p.pv_unitario || 0} · $${p.precio_unitario || 0} · ${stEff <= 0 ? 'SIN STOCK' : 'Stock ' + fmtCantProd(stEff)})`,
            p.codigo
          )
        );
      }
    }
    refrescarBuscadoresProducto();

    const dlSoc = el('datalist-socios');
    if (dlSoc) {
      dlSoc.replaceChildren();
      for (const s of sociosGuardados) {
        const opt = document.createElement('option');
        opt.value = s.codigo_socio;
        opt.label = `${s.codigo_socio} — ${s.nombre}`;
        dlSoc.append(opt);
      }
    }
  } catch (err) {
    console.warn('[Sistema DXN] No se pudo cargar catálogo Supabase:', err?.message || err);
  }
}

const buscadoresProductoActivos = new Map();

function normalizarTextoBusq(txt) {
  return String(txt || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function fmtCantProd(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n)) return '0';
  return Math.abs(n - Math.round(n)) < 0.005 ? String(Math.round(n)) : n.toFixed(2);
}

function stockEfectivoProducto(p) {
  if (!p) return 0;
  const cod = String(p.codigo || '').trim().toUpperCase();
  if (typeof cacheStockDatos !== 'undefined' && Array.isArray(cacheStockDatos) && cacheStockDatos.length) {
    const hit = cacheStockDatos.find((s) => String(s.codigo || '').trim().toUpperCase() === cod);
    if (hit) return Number(hit.stock_efectivo ?? hit.esperado_local ?? hit.stock_dxn ?? 0);
  }
  if (p.stock_fisico !== null && p.stock_fisico !== undefined && p.stock_fisico !== '') {
    return Number(p.stock_fisico);
  }
  return Number(p.stock_actual || 0);
}

function clasificarStockProducto(p) {
  const st = stockEfectivoProducto(p);
  const min = Math.max(Number(p?.stock_minimo || 0), 5);
  if (st <= 0) return { est: 'cero', label: 'SIN STOCK', stock: st };
  if (st <= min) return { est: 'bajo', label: `Bajo: ${fmtCantProd(st)}`, stock: st };
  return { est: 'ok', label: `Stock ${fmtCantProd(st)}`, stock: st };
}

function montarBuscadorProducto(selectId, opts = {}) {
  const sel = el(selectId);
  if (!sel || sel.dataset.comboMontado === '1') return buscadoresProductoActivos.get(selectId) || null;
  sel.dataset.comboMontado = '1';
  sel.hidden = true;

  const wrap = document.createElement('div');
  wrap.className = 'prod-combo';
  wrap.id = `${selectId}-combo`;

  const box = document.createElement('div');
  box.className = 'prod-combo-box';

  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'prod-combo-input';
  inp.autocomplete = 'off';
  inp.spellcheck = false;
  inp.placeholder = opts.placeholder || 'Escribí código o nombre del producto…';
  inp.setAttribute('aria-label', opts.ariaLabel || 'Buscar producto DXN');

  const badge = document.createElement('span');
  badge.className = 'prod-combo-badge';
  badge.hidden = true;

  const btnClear = document.createElement('button');
  btnClear.type = 'button';
  btnClear.className = 'prod-combo-clear';
  btnClear.title = 'Limpiar búsqueda';
  btnClear.textContent = '×';
  btnClear.hidden = true;

  const menu = document.createElement('div');
  menu.className = 'prod-combo-menu';
  menu.hidden = true;

  box.append(inp, badge, btnClear);
  wrap.append(box, menu);
  sel.insertAdjacentElement('afterend', wrap);

  let idxActivo = -1;
  let filtrados = [];

  const aplicarVisualSeleccion = (prod) => {
    if (!prod) {
      box.removeAttribute('data-stock-est');
      badge.hidden = true;
      return;
    }
    const cls = clasificarStockProducto(prod);
    box.dataset.stockEst = cls.est;
    badge.dataset.est = cls.est;
    badge.textContent = cls.label;
    badge.hidden = false;
  };

  const seleccionarProducto = (prod, enfocarSiguiente = true) => {
    if (!prod) {
      sel.value = '';
      inp.value = '';
      btnClear.hidden = true;
      aplicarVisualSeleccion(null);
      menu.hidden = true;
      return;
    }
    sel.value = prod.codigo;
    inp.value = `${prod.codigo} — ${prod.nombre}`;
    btnClear.hidden = false;
    aplicarVisualSeleccion(prod);
    menu.hidden = true;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    if (typeof opts.onSelect === 'function') opts.onSelect(prod);
    if (enfocarSiguiente && opts.nextFocusId) {
      const nxt = el(opts.nextFocusId);
      if (nxt) {
        nxt.focus();
        nxt.select?.();
      }
    }
  };

  const renderMenu = () => {
    const q = sel.value ? '' : normalizarTextoBusq(inp.value);
    const lista = Array.isArray(catalogoProductos) ? catalogoProductos : [];
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    filtrados = lista.filter((p) => {
      if (!tokens.length) return true;
      const hay = normalizarTextoBusq(`${p.codigo || ''} ${p.nombre || ''}`);
      return tokens.every((t) => hay.includes(t));
    });
    filtrados.sort((a, b) => {
      const sa = stockEfectivoProducto(a) > 0 ? 0 : 1;
      const sb = stockEfectivoProducto(b) > 0 ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return String(a.nombre || '').localeCompare(String(b.nombre || ''), 'es');
    });

    const conSt = filtrados.filter((p) => stockEfectivoProducto(p) > 0).length;
    const sinSt = filtrados.length - conSt;
    menu.replaceChildren();

    const head = document.createElement('div');
    head.className = 'prod-combo-head';
    head.innerHTML = `<span>${filtrados.length} producto${filtrados.length === 1 ? '' : 's'}</span><span><span style="color:#15803d;">● ${conSt} con stock</span> · <span style="color:#b91c1c;">● ${sinSt} sin stock</span></span>`;
    menu.append(head);

    if (!filtrados.length) {
      const emp = document.createElement('div');
      emp.className = 'prod-combo-empty';
      emp.textContent = lista.length ? 'No encontramos productos con ese texto.' : 'Cargando catálogo de productos…';
      menu.append(emp);
      idxActivo = -1;
      menu.hidden = false;
      return;
    }

    idxActivo = Math.min(Math.max(idxActivo, 0), filtrados.length - 1);
    filtrados.forEach((p, idx) => {
      const cls = clasificarStockProducto(p);
      const item = document.createElement('div');
      item.className = 'prod-combo-item' + (idx === idxActivo ? ' is-active' : '');
      item.dataset.est = cls.est;
      item.dataset.idx = String(idx);
      const precioTxt = Number(p.precio_unitario || 0) > 0 ? `$${fmtNum(p.precio_unitario)}` : '$0';
      const pvTxt = `PV ${p.pv_unitario || 0}`;
      item.innerHTML = `
        <div class="prod-combo-main">
          <div class="prod-combo-title">
            <span class="prod-combo-code">${escaparHtml(p.codigo || '')}</span>
            <span>${escaparHtml(p.nombre || '')}</span>
          </div>
          <div class="prod-combo-sub">${pvTxt} · ${precioTxt}</div>
        </div>
        <span class="prod-combo-badge" data-est="${cls.est}">${escaparHtml(cls.label)}</span>
      `;
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        seleccionarProducto(p, true);
      });
      menu.append(item);
    });
    menu.hidden = false;
  };

  const moverActivo = (delta) => {
    if (menu.hidden) {
      renderMenu();
      return;
    }
    if (!filtrados.length) return;
    idxActivo = (idxActivo + delta + filtrados.length) % filtrados.length;
    const rows = menu.querySelectorAll('.prod-combo-item');
    rows.forEach((r, i) => {
      r.classList.toggle('is-active', i === idxActivo);
      if (i === idxActivo) r.scrollIntoView({ block: 'nearest' });
    });
  };

  inp.addEventListener('focus', () => {
    if (sel.value) inp.select();
    idxActivo = 0;
    renderMenu();
  });

  inp.addEventListener('input', () => {
    sel.value = '';
    aplicarVisualSeleccion(null);
    btnClear.hidden = !inp.value;
    idxActivo = 0;
    renderMenu();
  });

  inp.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moverActivo(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moverActivo(-1);
    } else if (e.key === 'Enter') {
      if (!menu.hidden && filtrados.length && idxActivo >= 0 && filtrados[idxActivo]) {
        e.preventDefault();
        seleccionarProducto(filtrados[idxActivo], true);
      }
    } else if (e.key === 'Escape') {
      menu.hidden = true;
    }
  });

  btnClear.addEventListener('click', () => {
    seleccionarProducto(null, false);
    inp.focus();
    renderMenu();
  });

  document.addEventListener('click', (e) => {
    if (!wrap.contains(e.target)) menu.hidden = true;
  });

  const api = {
    limpiar(enfocar = false) {
      seleccionarProducto(null, false);
      if (enfocar) inp.focus();
    },
    refrescar() {
      if (sel.value) {
        const p = (catalogoProductos || []).find((x) => x.codigo === sel.value);
        if (p) aplicarVisualSeleccion(p);
      }
      if (!menu.hidden) renderMenu();
    },
  };
  buscadoresProductoActivos.set(selectId, api);
  return api;
}

function refrescarBuscadoresProducto() {
  for (const api of buscadoresProductoActivos.values()) {
    api.refrescar();
  }
}

function renderizarItemsBorrador() {
  const tbody = el('ped-items-body');
  if (!tbody) return;
  tbody.replaceChildren();
  let tPv = 0, tSv = 0, tImp = 0;

  itemsBorrador.forEach((it, idx) => {
    const subPv = it.cantidad * it.pv_unitario;
    const subSv = it.cantidad * it.sv_unitario;
    const subImp = it.cantidad * it.precio_unitario;
    tPv += subPv;
    tSv += subSv;
    tImp += subImp;

    const prodCat = catalogoProductos.find((x) => x.codigo === it.producto_codigo);
    const clsSt = prodCat ? clasificarStockProducto(prodCat) : null;
    const tr = tbody.insertRow();
    if (clsSt && (clsSt.est === 'cero' || it.cantidad > clsSt.stock)) {
      tr.style.background = '#fff5f5';
    }
    tr.insertCell().textContent = it.producto_codigo;
    const tdNom = tr.insertCell();
    tdNom.textContent = it.producto_nombre;
    if (clsSt) {
      const sp = document.createElement('span');
      sp.className = 'prod-combo-badge';
      sp.dataset.est = clsSt.est;
      sp.style.marginLeft = '8px';
      sp.textContent = clsSt.label;
      tdNom.append(sp);
    }
    tr.insertCell().textContent = String(it.cantidad);
    tr.insertCell().textContent = fmtNum(subPv);
    tr.insertCell().textContent = fmtNum(subSv);
    tr.insertCell().textContent = fmtNum(subImp);
    const tdAcc = tr.insertCell();
    const btnQuitar = document.createElement('button');
    btnQuitar.type = 'button';
    btnQuitar.textContent = 'Quitar';
    btnQuitar.addEventListener('click', () => {
      itemsBorrador.splice(idx, 1);
      renderizarItemsBorrador();
    });
    tdAcc.append(btnQuitar);
  });

  if (!itemsBorrador.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 7;
    td.textContent = 'Todavía no agregaste productos a este pedido.';
  }

  el('ped-tot-pv').textContent = fmtNum(tPv);
  el('ped-tot-sv').textContent = fmtNum(tSv);
  el('ped-tot-imp').textContent = fmtNum(tImp);
  el('btn-enviar-cola').disabled = (!usuarioActual && !modoSandbox) || itemsBorrador.length === 0;
}

async function cargarColaOperaciones() {
  const tbody = el('cola-body');
  if (!tbody) return;
  tbody.replaceChildren();
  if (!usuarioActual) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 9;
    td.textContent = 'Iniciá sesión con tu cuenta del equipo arriba para ver y cargar pedidos.';
    return;
  }

  try {
    const sb = await obtenerSupabase();
    const { data, error } = await sb
      .from('cola_operaciones')
      .select('id, referencia_local, tipo, estado, creado_por, creado_por_nombre, socio_codigo, socio_nombre, total_pv, total_sv, total_importe, dxn_comprobante, error_detalle, creado_en, cola_operaciones_items(producto_codigo, producto_nombre, cantidad)')
      .neq('tipo', 'orden_compra')
      .order('creado_en', { ascending: false })
      .limit(100);

    if (error) throw error;

    if (!data?.length) {
      const tr = tbody.insertRow();
      const td = tr.insertCell();
      td.colSpan = 9;
      td.textContent = 'Todavía no hay Cash Bills ni Órdenes de Compra en la cola.';
      return;
    }

    for (const op of data) {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = op.referencia_local;
      tr.insertCell().textContent = fmtFecha(op.creado_en);
      const tdTip = tr.insertCell();
      const esIocCola = String(op.referencia_local || '').startsWith('IOC-');
      if (esIocCola) {
        tdTip.innerHTML = '<span class="pill-est" style="background:#f3e8ff;color:#6b21a8;border-color:#d8b4fe;">Paquete IOC</span>';
      } else {
        tdTip.textContent = op.tipo === 'orden_compra' ? 'Orden de compra' : 'Cash Bill (Individual)';
      }
      tr.insertCell().textContent = op.creado_por_nombre || '—';
      tr.insertCell().textContent =
        op.tipo === 'cash_bill'
          ? [op.socio_codigo, op.socio_nombre].filter(Boolean).join(' — ') || '—'
          : 'Centro de Servicio';
      const resumenItems = (op.cola_operaciones_items || [])
        .map((i) => `${i.cantidad}× ${i.producto_codigo}`)
        .join(', ');
      tr.insertCell().textContent = resumenItems || '—';
      tr.insertCell().textContent = `${fmtNum(op.total_pv)} / ${fmtNum(op.total_importe)}`;

      const tdEst = tr.insertCell();
      const badge = document.createElement('span');
      badge.className = 'pill-est';
      badge.dataset.estado =
        op.estado === 'confirmado_dxn'
          ? 'ok'
          : op.estado === 'error' || op.estado === 'cancelado'
            ? 'error'
            : 'esperando';
      badge.textContent = op.dxn_comprobante ? `${op.estado} (#${op.dxn_comprobante})` : op.estado;
      if (op.error_detalle) badge.title = op.error_detalle;
      tdEst.append(badge);

      const tdAcc = tr.insertCell();
      const puedeCancelar =
        (op.estado === 'pendiente' || op.estado === 'borrador') &&
        (usuarioActual.esAdmin || op.creado_por === usuarioActual.user.id);
      if (puedeCancelar) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = 'Cancelar';
        b.addEventListener('click', async () => {
          const { error: errCan } = await sb
            .from('cola_operaciones')
            .update({ estado: 'cancelado' })
            .eq('id', op.id);
          if (errCan) mostrarMsg('ped-msg', 'No se pudo cancelar: ' + errCan.message, 'error');
          else await cargarColaOperaciones();
        });
        tdAcc.append(b);
      } else {
        tdAcc.textContent = '—';
      }
    }
  } catch (err) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 9;
    td.textContent =
      err?.code === 'PGRST205'
        ? 'Falta ejecutar la migración 003_multiusuario_y_cola_pedidos.sql en el SQL Editor de Supabase.'
        : 'Error cargando cola: ' + (err?.message || err);
  }
}

async function cargarListaEquipo() {
  const tbody = el('equipo-body');
  const badge = el('cfg-usr-count');
  if (!tbody || !usuarioActual?.esAdmin) return;
  tbody.replaceChildren();
  try {
    const sb = await obtenerSupabase();
    const { data, error } = await sb
      .from('equipo_usuarios')
      .select('*')
      .order('rol', { ascending: true })
      .order('email', { ascending: true });
    if (error) throw error;
    const lista = data || [];
    const activos = lista.filter((x) => x.activo).length;
    if (badge) {
      badge.textContent = `${activos} activo${activos === 1 ? '' : 's'} · ${lista.length} total`;
      badge.dataset.estado = 'ok';
    }
    for (const u of lista) {
      const tr = tbody.insertRow();
      const esPropio = u.user_id === usuarioActual.user.id;
      tr.insertCell().textContent = u.nombre || '—';
      tr.insertCell().textContent = u.email;

      const tdRol = tr.insertCell();
      if (!esPropio) {
        const selRol = document.createElement('select');
        selRol.style.cssText = 'padding:4px 8px;font-size:12px;border-radius:7px;';
        selRol.innerHTML = '<option value="vendedor">Vendedor</option><option value="admin">Administrador</option>';
        selRol.value = u.rol === 'admin' ? 'admin' : 'vendedor';
        selRol.addEventListener('change', async () => {
          selRol.disabled = true;
          try {
            const { error: eUpd } = await sb.from('equipo_usuarios').update({ rol: selRol.value }).eq('user_id', u.user_id);
            if (eUpd) throw eUpd;
            mostrarMsg('cfg-usr-msg', `Rol actualizado para ${u.email} (${selRol.value}).`, 'ok');
            await cargarListaEquipo();
          } catch (err) {
            mostrarMsg('cfg-usr-msg', err?.message || 'No se pudo cambiar el rol.', 'error');
            selRol.disabled = false;
          }
        });
        tdRol.append(selRol);
      } else {
        const pillRol = document.createElement('span');
        pillRol.className = 'pill-est';
        pillRol.dataset.estado = 'ok';
        pillRol.textContent = u.rol === 'admin' ? 'Administrador' : 'Vendedor';
        tdRol.append(pillRol);
      }

      const tdEst = tr.insertCell();
      const pillEst = document.createElement('span');
      pillEst.className = 'pill-est';
      pillEst.dataset.estado = u.activo ? 'ok' : 'error';
      pillEst.textContent = u.activo ? 'Activo' : 'Desactivado';
      tdEst.append(pillEst);

      const tdAcc = tr.insertCell();
      if (!esPropio) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = u.activo ? 'Desactivar' : 'Activar';
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const { error: eUpd } = await sb.from('equipo_usuarios').update({ activo: !u.activo }).eq('user_id', u.user_id);
            if (eUpd) throw eUpd;
            await cargarListaEquipo();
          } catch (err) {
            mostrarMsg('cfg-usr-msg', err?.message || 'No se pudo actualizar el estado.', 'error');
            btn.disabled = false;
          }
        });
        tdAcc.append(btn);
      } else {
        tdAcc.textContent = 'Tu cuenta';
      }
    }
  } catch (err) {
    if (badge) {
      badge.textContent = 'Error';
      badge.dataset.estado = 'error';
    }
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 5;
    td.textContent =
      err?.code === 'PGRST205'
        ? 'Ejecutá 003_multiusuario_y_cola_pedidos.sql en Supabase para habilitar la tabla equipo_usuarios.'
        : err?.message || String(err);
  }
}

async function crearUsuarioDesdeConfig(ev) {
  ev.preventDefault();
  const btn = el('cfg-usr-btn-crear');
  const nombre = (el('cfg-usr-nombre')?.value || '').trim();
  const email = (el('cfg-usr-email')?.value || '').trim().toLowerCase();
  const password = el('cfg-usr-pass')?.value || '';
  const rol = el('cfg-usr-rol')?.value || 'vendedor';
  if (!email || !password) return;
  if (btn) btn.disabled = true;
  mostrarMsg('cfg-usr-msg', 'Creando usuario en Supabase y habilitando permisos…', 'info');
  try {
    const r = await fetch('/api/admin/usuarios', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nombre, email, password, rol }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || d.error || `Error HTTP ${r.status}`);
    if (el('cfg-usr-nombre')) el('cfg-usr-nombre').value = '';
    if (el('cfg-usr-email')) el('cfg-usr-email').value = '';
    if (el('cfg-usr-pass')) el('cfg-usr-pass').value = '';
    if (el('cfg-usr-rol')) el('cfg-usr-rol').value = 'vendedor';
    mostrarMsg('cfg-usr-msg', d.mensaje || 'Usuario creado con éxito.', 'ok');
    await cargarListaEquipo();
  } catch (err) {
    mostrarMsg('cfg-usr-msg', err?.message || String(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function generarClaveRapidaUsuario() {
  const letras = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const nums = '23456789';
  let out = 'Dxn';
  for (let i = 0; i < 4; i++) out += letras[Math.floor(Math.random() * letras.length)];
  out += '!';
  for (let i = 0; i < 3; i++) out += nums[Math.floor(Math.random() * nums.length)];
  const inp = el('cfg-usr-pass');
  if (inp) {
    inp.value = out;
    inp.type = 'text';
  }
}

async function cargarConfigMailEnConfiguracion(forzar = false) {
  if (!el('cfg-mail-form')) return;
  const cfg = await cargarConfigMailCache(forzar);
  if (el('cfg-mail-prov')) el('cfg-mail-prov').value = cfg.proveedor || 'gmail';
  if (el('cfg-mail-user')) el('cfg-mail-user').value = cfg.smtp_user || '';
  if (el('cfg-mail-pass')) el('cfg-mail-pass').value = '';
  if (el('cfg-mail-remitente')) el('cfg-mail-remitente').value = cfg.remitente_nombre || 'Centro de Servicio DXN 610034508';
  if (el('cfg-mail-host')) el('cfg-mail-host').value = cfg.smtp_host || 'smtp.gmail.com';
  if (el('cfg-mail-port')) el('cfg-mail-port').value = String(cfg.smtp_port || 587);
  if (el('cfg-mail-dest-compras')) el('cfg-mail-dest-compras').value = cfg.email_compras || '';
  if (el('cfg-mail-dest-dev')) el('cfg-mail-dest-dev').value = cfg.email_devoluciones || '';
  if (el('cfg-mail-cc')) el('cfg-mail-cc').value = cfg.email_cc || '';
  if (el('cfg-mail-firma')) el('cfg-mail-firma').value = cfg.firma_texto || 'Daniel Roberto Ruiz\nCentro de Servicio DXN 610034508\nSalta 707 - San Salvador de Jujuy';
  const esCustom = (cfg.proveedor || 'gmail') === 'custom';
  if (el('cfg-mail-wrap-host')) el('cfg-mail-wrap-host').hidden = !esCustom;
  if (el('cfg-mail-wrap-port')) el('cfg-mail-wrap-port').hidden = !esCustom;
  if (el('cfg-mail-clave-est')) {
    el('cfg-mail-clave-est').textContent = cfg.tiene_clave
      ? '✅ Contraseña de aplicación guardada y cifrada.'
      : 'Pendiente: pegá aquí los 16 caracteres de Google App Passwords.';
  }
  const pill = el('cfg-mail-pill');
  if (pill) {
    if (cfg.configurado) {
      pill.textContent = `Conectado · ${cfg.smtp_user}`;
      pill.dataset.estado = 'ok';
    } else {
      pill.textContent = 'Sin configurar';
      pill.dataset.estado = 'esperando';
    }
  }
}

async function guardarConfigMailDesdeConfig(ev) {
  ev.preventDefault();
  const btn = el('cfg-mail-btn-guardar');
  if (btn) btn.disabled = true;
  mostrarMsg('cfg-mail-msg', 'Guardando configuración de correo…', 'info');
  try {
    const r = await fetch('/api/mail/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proveedor: el('cfg-mail-prov')?.value || 'gmail',
        smtp_user: (el('cfg-mail-user')?.value || '').trim(),
        smtp_pass: (el('cfg-mail-pass')?.value || '').trim(),
        remitente_nombre: (el('cfg-mail-remitente')?.value || '').trim(),
        smtp_host: (el('cfg-mail-host')?.value || '').trim(),
        smtp_port: Number(el('cfg-mail-port')?.value || 587),
        email_compras: (el('cfg-mail-dest-compras')?.value || '').trim(),
        email_devoluciones: (el('cfg-mail-dest-dev')?.value || '').trim(),
        email_cc: (el('cfg-mail-cc')?.value || '').trim(),
        firma_texto: el('cfg-mail-firma')?.value || '',
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || 'Error guardando configuración.');
    mailConfigCache = d.config;
    await cargarConfigMailEnConfiguracion(false);
    const notaNube = d.config?.guardado_nube === false
      ? ' (Aviso: revisá tu conexión a Supabase para que se comparta en todas las terminales).'
      : ' Quedó guardado en la nube para todo el sistema.';
    mostrarMsg('cfg-mail-msg', `Correo guardado.${notaNube} Tocá "Enviar mail de prueba" para verificar el envío.`, 'ok');
  } catch (err) {
    mostrarMsg('cfg-mail-msg', err?.message || String(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function probarMailDesdeConfig() {
  const btn = el('cfg-mail-btn-probar');
  if (btn) btn.disabled = true;
  mostrarMsg('cfg-mail-msg', 'Conectando al servidor de correo y enviando mail de prueba…', 'info');
  try {
    const r = await fetch('/api/mail/probar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ destino: (el('cfg-mail-user')?.value || '').trim() }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || 'Error enviando correo de prueba.');
    mostrarMsg('cfg-mail-msg', d.mensaje || '¡Mail de prueba enviado con éxito!', 'ok');
  } catch (err) {
    mostrarMsg('cfg-mail-msg', err?.message || String(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function correrDiagnosticoUnificado() {
  const out = el('diag-unificado');
  if (!out) return;
  out.textContent = 'Verificando tablas y permisos RLS en Supabase…';
  try {
    const res = await diagnosticarEsquema();
    out.textContent = res
      .map((r) => `${r.ok ? 'OK' : 'FALTA (' + r.codigo + ')'} · ${r.nombre}${r.ok ? ' (' + r.filas + ' filas)' : ' — ' + r.detalle}`)
      .join('\n');
  } catch (err) {
    out.textContent = 'Error en diagnóstico: ' + (err?.message || err);
  }
}

async function inspeccionarFormulariosObs() {
  const out = el('obs-inspector-out');
  if (!out) return;
  out.textContent = 'Inspeccionando formularios reales de DXN OBS6 en modo SOLO LECTURA (sin enviar nada)…';
  try {
    const r = await fetch('/api/obs/inspeccionar-formularios', { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(d.detail || `HTTP ${r.status}`);
    }
    out.textContent = JSON.stringify(d, null, 2);
  } catch (err) {
    out.textContent =
      'No se pudo inspeccionar OBS6 (esto corre solo en la PC puente local con sesión DXN abierta): ' +
      (err?.message || err);
  }
}

async function descargarCopiaSandboxObs() {
  const out = el('obs-inspector-out');
  mostrarMsg(
    'sandbox-top-msg',
    'Descargando copia local SOLO LECTURA de Cash Bill y Órdenes de Compra en obs_sandbox/…',
    'info'
  );
  if (out) {
    out.textContent =
      'Descargando copia local SOLO LECTURA de Cash Bill y Órdenes de Compra en obs_sandbox/ (sin enviar pedidos reales)…';
  }
  try {
    const r = await fetch('/api/obs/descargar-sandbox', { method: 'POST', cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(d.detail || `HTTP ${r.status}`);
    }
    const cant = (d.archivos || []).length;
    mostrarMsg(
      'sandbox-top-msg',
      `Copia descargada en obs_sandbox/ (${cant} pantallas + ${(d.scripts || []).length} scripts, solo lectura). Ya podés avisarme "descargado".`,
      'ok'
    );
    if (out) out.textContent = JSON.stringify(d, null, 2);
  } catch (err) {
    const msg =
      'No se pudo descargar copia sandbox (iniciá sesión DXN con CAPTCHA en /login primero): ' +
      (err?.message || err);
    mostrarMsg('sandbox-top-msg', msg, 'error');
    if (out) out.textContent = msg;
  }
}

async function simularOperacionEnSandbox(operacion) {
  const resp = await fetch('/api/sandbox/ejecutar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(operacion),
    cache: 'no-store',
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.detail || `Error HTTP ${resp.status} en simulador.`);
  }
  return data;
}

async function procesarColaEnSandbox() {
  if (!usuarioActual) {
    mostrarMsg('ped-msg', 'Iniciá sesión en Supabase arriba para procesar la cola en Sandbox.', 'error');
    return;
  }
  const logEl = el('sandbox-log');
  mostrarMsg('ped-msg', '🧪 Ejecutando cola FIFO en el simulador local (1 por vez, sin tocar DXN real)…', 'info');
  try {
    const sb = await obtenerSupabase();
    const { data: pendientes, error } = await sb
      .from('cola_operaciones')
      .select('id, referencia_local, tipo, socio_codigo, socio_nombre, medio_pago, observaciones, cola_operaciones_items(producto_codigo, producto_nombre, cantidad, pv_unitario, sv_unitario, precio_unitario)')
      .eq('estado', 'pendiente')
      .order('creado_en', { ascending: true })
      .limit(20);
    if (error) throw error;
    if (!pendientes?.length) {
      mostrarMsg('ped-msg', 'No hay operaciones pendientes en la cola para simular.', 'info');
      return;
    }

    const resultados = [];
    for (const op of pendientes) {
      await sb.from('cola_operaciones').update({ estado: 'procesando' }).eq('id', op.id);
      try {
        const sim = await simularOperacionEnSandbox({
          tipo: op.tipo,
          referencia_local: op.referencia_local,
          socio_codigo: op.socio_codigo,
          socio_nombre: op.socio_nombre,
          medio_pago: op.medio_pago,
          observaciones: op.observaciones,
          items: op.cola_operaciones_items || [],
        });
        await sb
          .from('cola_operaciones')
          .update({
            estado: 'confirmado_dxn',
            dxn_comprobante: sim.dxn_comprobante,
            dxn_respuesta: sim,
            procesado_en: new Date().toISOString(),
            error_detalle: null,
          })
          .eq('id', op.id);
        resultados.push(sim);
      } catch (errOp) {
        await sb
          .from('cola_operaciones')
          .update({
            estado: 'error',
            error_detalle: errOp?.message || String(errOp),
          })
          .eq('id', op.id);
        resultados.push({ referencia_local: op.referencia_local, error: errOp?.message || String(errOp) });
      }
    }

    if (logEl) {
      logEl.hidden = false;
      logEl.textContent = JSON.stringify(resultados, null, 2);
    }
    mostrarMsg(
      'ped-msg',
      `🧪 Simulación completada: ${resultados.length} operación(es) procesadas en serie (FIFO) con comprobantes SIM-.`,
      'ok'
    );
    await cargarColaOperaciones();
  } catch (err) {
    mostrarMsg('ped-msg', 'Error en simulador Sandbox: ' + (err?.message || err), 'error');
  }
}

async function limpiarPruebasSimuladas() {
  if (!usuarioActual?.esAdmin) {
    mostrarMsg('ped-msg', 'Solo el administrador puede limpiar filas simuladas SIM-.', 'error');
    return;
  }
  try {
    const sb = await obtenerSupabase();
    const { error } = await sb
      .from('cola_operaciones')
      .delete()
      .like('dxn_comprobante', 'SIM-%');
    if (error) throw error;
    mostrarMsg('ped-msg', 'Pruebas simuladas (SIM-) eliminadas de la cola.', 'ok');
    const logEl = el('sandbox-log');
    if (logEl) {
      logEl.hidden = true;
      logEl.textContent = '';
    }
    await cargarColaOperaciones();
  } catch (err) {
    mostrarMsg('ped-msg', 'No se pudieron limpiar las pruebas: ' + (err?.message || err), 'error');
  }
}

// ===========================================================================
// SINCRONIZACIÓN INCREMENTAL CON CIERRE DIARIO (WATERMARK POR FECHA)
// ===========================================================================

async function cargarEstadoSyncIncremental() {
  if (!usuarioActual) return;
  try {
    const sb = await obtenerSupabase();
    const [{ data: ctrl, error: e1 }, { data: dias, error: e2 }] = await Promise.all([
      sb.from('sync_control').select('*').eq('modulo', 'ventas').maybeSingle(),
      sb.from('sync_dias').select('*').eq('modulo', 'ventas').order('fecha', { ascending: false }).limit(30),
    ]);
    if (e1 && e1.code === 'PGRST205') {
      mostrarMsg('sync-eq-msg', 'Ejecutá la migración 004_sync_incremental.sql en Supabase para activar el cierre diario.', 'info');
      return;
    }
    if (e1) throw e1;
    if (e2) throw e2;

    if (el('sync-kpi-ultimo')) el('sync-kpi-ultimo').textContent = ctrl?.ultimo_dia_cerrado ? fmtFechaArg(ctrl.ultimo_dia_cerrado) : 'Sin cierres aún';
    if (el('sync-kpi-fecha')) el('sync-kpi-fecha').textContent = ctrl?.ultima_sync_en ? fmtFecha(ctrl.ultima_sync_en) : '—';
    if (el('sync-kpi-cant')) el('sync-kpi-cant').textContent = String(ctrl?.ultima_cantidad ?? 0);

    const tbody = el('sync-dias-body');
    if (tbody) {
      tbody.replaceChildren();
      if (!dias?.length) {
        const tr = tbody.insertRow();
        const td = tr.insertCell();
        td.colSpan = 7;
        td.textContent = 'Todavía no se registró ningún cierre diario.';
      } else {
        for (const d of dias) {
          const tr = tbody.insertRow();
          tr.insertCell().textContent = d.fecha;
          const tdEst = tr.insertCell();
          const p = document.createElement('span');
          p.className = 'pill-est';
          p.dataset.estado = d.estado === 'cerrado' ? 'ok' : 'esperando';
          p.textContent = d.estado;
          tdEst.append(p);
          tr.insertCell().textContent = d.modo || 'real';
          tr.insertCell().textContent = String(d.filas_leidas ?? 0);
          tr.insertCell().textContent = String(d.filas_nuevas ?? 0);
          tr.insertCell().textContent = String(d.filas_duplicadas ?? 0);
          tr.insertCell().textContent = d.cerrado_en ? fmtFecha(d.cerrado_en) : 'Día en curso';
        }
      }
    }
  } catch (err) {
    mostrarMsg('sync-eq-msg', 'Error leyendo estado de cierre diario: ' + (err?.message || err), 'error');
  }
}

async function guardarVentasYStockEnSupabase(sb, ventas, stock, opts = {}) {
  const actualizarExistentes = Boolean(opts?.actualizarExistentes);
  let nuevas = 0;
  let duplicadas = 0;

  if (ventas.length) {
    // 1. Verificar cuáles transaccion_uid ya existen para contar nuevas vs duplicadas con exactitud
    const uids = [...new Set(ventas.map((v) => v.transaccion_uid))];
    const existentes = new Set();
    for (let i = 0; i < uids.length; i += 200) {
      const { data, error } = await sb
        .from('ventas_transacciones')
        .select('transaccion_uid')
        .in('transaccion_uid', uids.slice(i, i + 200));
      if (error) throw error;
      for (const r of data || []) existentes.add(r.transaccion_uid);
    }

    const soloNuevas = ventas.filter((v) => !existentes.has(v.transaccion_uid));
    nuevas = soloNuevas.length;
    duplicadas = ventas.length - nuevas;

    const aProcesar = actualizarExistentes ? ventas : soloNuevas;

    // 2. Upsert socios de las ventas a procesar (sin guardar puntos duplicados)
    if (aProcesar.length) {
      const mapaSoc = new Map();
      for (const v of aProcesar) {
        if (!mapaSoc.has(v.codigo_socio)) {
          mapaSoc.set(v.codigo_socio, { codigo_socio: v.codigo_socio, nombre: v.nombre_socio });
        }
      }
      const listaSoc = Array.from(mapaSoc.values());
      for (let i = 0; i < listaSoc.length; i += 200) {
        const { error } = await sb.from('socios').upsert(listaSoc.slice(i, i + 200), { onConflict: 'codigo_socio' });
        if (error) throw error;
      }

      const socIdMap = new Map();
      const cods = listaSoc.map((s) => s.codigo_socio);
      for (let i = 0; i < cods.length; i += 200) {
        const { data, error } = await sb.from('socios').select('id, codigo_socio').in('codigo_socio', cods.slice(i, i + 200));
        if (error) throw error;
        for (const r of data || []) socIdMap.set(r.codigo_socio, r.id);
      }

      // Al actualizar existentes no pisamos datos_origen (para preservar detalles de factura ya cacheados)
      // Deduplicar por transaccion_uid antes del upsert para que Postgres nunca reciba dos filas iguales en un mismo lote
      const dedupFilas = new Map();
      for (const v of aProcesar) {
        const sid = socIdMap.get(v.codigo_socio);
        if (!sid || !v.transaccion_uid) continue;
        const row = { ...v, socio_id: sid };
        if (actualizarExistentes) delete row.datos_origen;
        dedupFilas.set(v.transaccion_uid, row);
      }
      const filasUpsert = Array.from(dedupFilas.values());

      for (let i = 0; i < filasUpsert.length; i += 300) {
        const { error } = await sb
          .from('ventas_transacciones')
          .upsert(filasUpsert.slice(i, i + 300), {
            onConflict: 'transaccion_uid',
            ignoreDuplicates: !actualizarExistentes,
          });
        if (error) throw error;
      }
    }
  }

  // 3. Actualizar stock_actual (y precio_unitario sin nunca enviar null) de productos reales
  if (stock.length) {
    const { data: existentes } = await sb.from('productos').select('codigo, nombre, precio_unitario');
    const mapaExist = new Map((existentes || []).map((x) => [x.codigo, x]));
    for (let i = 0; i < stock.length; i += 100) {
      const lote = stock.slice(i, i + 100).map((p) => {
        const prev = mapaExist.get(p.codigo);
        const precio =
          p.precio_unitario != null && Number(p.precio_unitario) > 0
            ? Number(p.precio_unitario)
            : Number(prev?.precio_unitario || 0);
        return {
          codigo: p.codigo,
          nombre: prev?.nombre || p.nombre,
          stock_actual: Number(p.stock_actual || 0),
          precio_unitario: precio,
        };
      });
      const { error } = await sb.from('productos').upsert(lote, { onConflict: 'codigo' });
      if (error) throw error;
    }
  }

  return { nuevas, duplicadas };
}

async function actualizarImportesTotalesConIvaSiFalta(sb) {
  // Migración automática única: si quedaron ventas guardadas con el reporte viejo (solo neto / cantidad null),
  // las actualiza una sola vez con el Gran Total final con IVA desde DXN (Detail Cash Bill, cbo_type=2).
  const { count } = await sb
    .from('ventas_transacciones')
    .select('id', { count: 'exact', head: true })
    .is('cantidad', null);
  if (!count || count <= 0) return false;

  mostrarMsg('sync-top-msg', `Actualizando importes finales con IVA en tu historial (${count.toLocaleString('es-AR')} ventas)…`, 'info');
  const hoy = new Date();
  const hoyIso = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-${String(hoy.getDate()).padStart(2, '0')}`;
  const rangos = [
    ['2025-01-01', '2025-12-31'],
    ['2026-01-01', hoyIso],
  ];
  let totalActualizadas = 0;
  for (const [desde, hasta] of rangos) {
    const resp = await fetch('/api/sync/leer-rango', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ desde, hasta, incluir_stock: false, modo: 'real' }),
      cache: 'no-store',
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) return false;
    if (data.fuente_ventas === 'resumen' && (data.ventas || []).length) {
      await guardarVentasYStockEnSupabase(sb, data.ventas, [], { actualizarExistentes: true });
      totalActualizadas += data.ventas.length;
    }
  }
  if (totalActualizadas > 0) {
    mostrarMsg(
      'sync-top-msg',
      `Listo: ${totalActualizadas.toLocaleString('es-AR')} ventas actualizadas con importe total final (IVA incluido) y cantidad de productos.`,
      'ok'
    );
    invalidarCachesLectura();
    await recargarVistaActualDesdeSupabase(true);
    return true;
  }
  return false;
}

async function autoSincronizarEnSegundoPlano() {
  if (autoSyncEnCurso || !usuarioActual?.esAdmin) return;
  autoSyncEnCurso = true;
  try {
    // 1. Verificar si hay sesión DXN activa (si no hay, igual todo el panel funciona desde Supabase)
    const sesResp = await fetch('/api/auth/session', { cache: 'no-store' }).catch(() => null);
    const ses = sesResp && sesResp.ok ? await sesResp.json().catch(() => ({})) : {};
    if (!ses?.ingresado) return;

    const sb = await obtenerSupabase();

    // 1b. Si todavía hay ventas viejas guardadas con importe neto, actualizarlas una sola vez al Gran Total con IVA
    await actualizarImportesTotalesConIvaSiFalta(sb);

    const { data: ctrl } = await sb
      .from('sync_control')
      .select('ultimo_dia_cerrado, ultima_sync_en')
      .eq('modulo', 'ventas')
      .maybeSingle();

    const hoy = new Date();
    const ayer = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() - 1);
    const ayerIso = `${ayer.getFullYear()}-${String(ayer.getMonth() + 1).padStart(2, '0')}-${String(ayer.getDate()).padStart(2, '0')}`;

    const faltanCerrarDias = !ctrl?.ultimo_dia_cerrado || ctrl.ultimo_dia_cerrado < ayerIso;
    const haceMs = ctrl?.ultima_sync_en ? Date.now() - new Date(ctrl.ultima_sync_en).getTime() : Infinity;

    if (!faltanCerrarDias && haceMs < AUTO_SYNC_INTERVAL_MS) {
      const mins = Math.max(0, Math.round(haceMs / 60000));
      actualizarChipSyncTopbar(`Al día · ${fmtFechaArg(ctrl.ultimo_dia_cerrado)}`, 'ok');
      mostrarMsg(
        'sync-top-msg',
        `Al día con DXN · cerrado hasta ${fmtFechaArg(ctrl.ultimo_dia_cerrado)} (última verificación hace ${mins} min · sin gastar cuota extra).`,
        'ok'
      );
      return;
    }

    await ejecutarSincronizacionIncremental(null, null, { silencioso: true });
  } catch {
    // No molestar al usuario si falló el chequeo silencioso
  } finally {
    autoSyncEnCurso = false;
  }
}

async function ejecutarSincronizacionIncremental(forzarDesde = null, forzarHasta = null, opts = {}) {
  const modo = 'real';
  const silencioso = Boolean(opts?.silencioso);
  const msgTarget = 'sync-top-msg';
  const msgEq = 'sync-eq-msg';

  if (!usuarioActual?.esAdmin) {
    if (!silencioso) {
      const aviso =
        'Para sincronizar con Supabase, conectá tu cuenta Admin una sola vez arriba a la derecha.';
      mostrarMsg(msgTarget, aviso, 'error');
      mostrarMsg(msgEq, aviso, 'error');
    }
    return;
  }

  const btns = [el('btn-sync-incremental'), el('btn-sync-incremental-eq'), el('btn-sync-manual')].filter(Boolean);
  btns.forEach((b) => { b.disabled = true; });
  actualizarChipSyncTopbar('Sincronizando…', 'warn');
  mostrarMsg(msgTarget, silencioso ? 'Actualizando novedades de DXN en segundo plano…' : 'Consultando días pendientes y hoy en DXN…', 'info');
  if (!silencioso) mostrarMsg(msgEq, 'Consultando días pendientes y hoy en DXN…', 'info');

  try {
    const sb = await obtenerSupabase();
    if (!forzarDesde && !forzarHasta) {
      await actualizarImportesTotalesConIvaSiFalta(sb);
    }
    const { data: ctrl, error: ctrlErr } = await sb
      .from('sync_control')
      .select('ultimo_dia_cerrado')
      .eq('modulo', 'ventas')
      .maybeSingle();
    if (ctrlErr) {
      if (ctrlErr.code === 'PGRST205') {
        throw new Error('Primero ejecutá 004_sync_incremental.sql en el SQL Editor de Supabase.');
      }
      throw ctrlErr;
    }

    const planResp = await fetch('/api/sync/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ultimo_dia_cerrado: ctrl?.ultimo_dia_cerrado || null,
        dias_iniciales: 7,
        forzar_desde: forzarDesde,
        forzar_hasta: forzarHasta,
      }),
      cache: 'no-store',
    });
    const plan = await planResp.json();
    if (!planResp.ok || !plan.ok) throw new Error(plan.detail || 'No se pudo calcular el plan de sincronización.');

    if (!silencioso) {
      mostrarMsg(msgTarget, plan.resumen, 'info');
      mostrarMsg(msgEq, plan.resumen, 'info');
    }

    let totalLeidas = 0;
    let totalNuevas = 0;
    let totalDup = 0;
    let ultimoCerradoNuevo = ctrl?.ultimo_dia_cerrado || null;

    // 1. Cerrar días pasados pendientes (solo lectura real DXN)
    if (plan.dias_a_cerrar?.length) {
      const dDesde = plan.dias_a_cerrar[0];
      const dHasta = plan.dias_a_cerrar[plan.dias_a_cerrar.length - 1];
      const rPast = await fetch('/api/sync/leer-rango', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ desde: dDesde, hasta: dHasta, incluir_stock: false, modo }),
        cache: 'no-store',
      });
      const dPast = await rPast.json().catch(() => ({}));
      if (!rPast.ok || !dPast.ok) throw new Error(dPast.detail || `Error leyendo ${dDesde}..${dHasta}`);

      const ventasPast = dPast.ventas || [];
      const { nuevas, duplicadas } = await guardarVentasYStockEnSupabase(sb, ventasPast, []);
      totalLeidas += ventasPast.length;
      totalNuevas += nuevas;
      totalDup += duplicadas;

      const ahoraIso = new Date().toISOString();
      const filasDiasCerrados = plan.dias_a_cerrar.map((f) => {
        const delDia = ventasPast.filter((v) => v.fecha_venta === f).length;
        return {
          modulo: 'ventas',
          fecha: f,
          estado: 'cerrado',
          filas_leidas: delDia,
          filas_nuevas: delDia,
          filas_duplicadas: 0,
          modo,
          ultima_sync_en: ahoraIso,
          cerrado_en: ahoraIso,
        };
      });
      const { error: eDias } = await sb.from('sync_dias').upsert(filasDiasCerrados, { onConflict: 'modulo,fecha' });
      if (eDias) throw eDias;

      if (!ultimoCerradoNuevo || dHasta > ultimoCerradoNuevo) {
        ultimoCerradoNuevo = dHasta;
      }
    }

    // 2. Refrescar HOY (día abierto) + foto actual del stock real
    let stockActualizado = 0;
    if (plan.incluir_hoy) {
      const rHoy = await fetch('/api/sync/leer-rango', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ desde: plan.hoy, hasta: plan.hoy, incluir_stock: true, modo }),
        cache: 'no-store',
      });
      const dHoy = await rHoy.json().catch(() => ({}));
      if (!rHoy.ok || !dHoy.ok) throw new Error(dHoy.detail || `Error leyendo HOY (${plan.hoy})`);

      const ventasHoy = dHoy.ventas || [];
      const stockHoy = dHoy.stock || [];
      stockActualizado = stockHoy.length;
      const { nuevas, duplicadas } = await guardarVentasYStockEnSupabase(sb, ventasHoy, stockHoy);
      totalLeidas += ventasHoy.length;
      totalNuevas += nuevas;
      totalDup += duplicadas;

      const ahoraIso = new Date().toISOString();
      await sb.from('sync_dias').upsert(
        {
          modulo: 'ventas',
          fecha: plan.hoy,
          estado: 'abierto',
          filas_leidas: ventasHoy.length,
          filas_nuevas: nuevas,
          filas_duplicadas: duplicadas,
          modo,
          ultima_sync_en: ahoraIso,
          cerrado_en: null,
        },
        { onConflict: 'modulo,fecha' }
      );
    }

    // 3. Actualizar watermark en sync_control y latido en puente_estado
    const resumenFinal =
      `Al día con DXN · ${plan.dias_a_cerrar.length} día(s) cerrado(s), HOY actualizado · ` +
      `${totalNuevas} venta(s) nueva(s) (${totalDup} ya guardadas) · stock: ${stockActualizado} prod. Cerrado hasta ${ultimoCerradoNuevo || '—'}.`;

    await sb.from('sync_control').upsert(
      {
        modulo: 'ventas',
        ultimo_dia_cerrado: ultimoCerradoNuevo,
        ultima_sync_en: new Date().toISOString(),
        ultima_cantidad: totalLeidas,
        ultimo_estado: 'ok',
        ultimo_mensaje: resumenFinal,
      },
      { onConflict: 'modulo' }
    );

    await sb.from('puente_estado').upsert(
      {
        id: 1,
        dxn_sesion_activa: true,
        ultimo_latido: new Date().toISOString(),
        mensaje: resumenFinal,
      },
      { onConflict: 'id' }
    );

    actualizarChipSyncTopbar(`Al día · ${fmtFechaArg(ultimoCerradoNuevo || plan.hoy)}`, 'ok');
    mostrarMsg(msgTarget, resumenFinal, 'ok');
    if (!silencioso) mostrarMsg(msgEq, resumenFinal, 'ok');
    if (equipoTabCargado) await cargarEstadoSyncIncremental();
    if (totalNuevas > 0 || stockActualizado > 0 || !silencioso) {
      invalidarCachesLectura();
      await recargarVistaActualDesdeSupabase(true);
    }
  } catch (err) {
    const texto = err?.message || String(err);
    actualizarChipSyncTopbar('Revisar sync', 'warn');
    mostrarMsg(msgTarget, 'Aviso de sincronización: ' + texto, 'error');
    if (!silencioso) mostrarMsg(msgEq, 'Error en sincronización: ' + texto, 'error');
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

async function limpiarDatosSyncSimulados() {
  if (!usuarioActual?.esAdmin) {
    mostrarMsg('sync-eq-msg', 'Solo el administrador puede limpiar pruebas SIM-SYNC.', 'error');
    return;
  }
  try {
    const sb = await obtenerSupabase();
    await sb.from('ventas_transacciones').delete().like('transaccion_uid', 'SIM-SYNC-%');
    await sb.from('socios').delete().like('codigo_socio', 'SIM-SOC-%');
    await sb.from('sync_dias').delete().eq('modo', 'sandbox');
    // Recalcular último día cerrado real (si existe)
    const { data: reales } = await sb
      .from('sync_dias')
      .select('fecha')
      .eq('modulo', 'ventas')
      .eq('estado', 'cerrado')
      .eq('modo', 'real')
      .order('fecha', { ascending: false })
      .limit(1);
    await sb
      .from('sync_control')
      .update({ ultimo_dia_cerrado: reales?.[0]?.fecha || null })
      .eq('modulo', 'ventas');
    mostrarMsg('sync-eq-msg', 'Datos simulados SIM-SYNC eliminados. El cierre diario volvió al último día real.', 'ok');
    mostrarMsg('sync-top-msg', 'Datos simulados SIM-SYNC eliminados.', 'ok');
    await cargarEstadoSyncIncremental();
    await recargarVistaActualDesdeSupabase();
  } catch (err) {
    mostrarMsg('sync-eq-msg', 'Error limpiando SIM-SYNC: ' + (err?.message || err), 'error');
  }
}

// ===========================================================================
// LECTURA SUPABASE-FIRST LAZY + CACHÉ EN MEMORIA (CUIDA FREE TIER SUPABASE)
// ===========================================================================

const COLS_STOCK = ['Código', 'Producto', 'Stock DXN', 'En camino', 'Stock teórico', 'Físico real (manda)', 'Dif. vs DXN', 'Precio', 'Estado'];
const COLS_VENTAS = ['Fecha', 'Nº Transacción', 'Código socio', 'Socio', 'Producto', 'Cant.', 'PV', 'SV', 'Importe'];

let cacheStockDatos = [];
let esquemaFisicoListo = true;

function normalizarCodBaseJs(cod) {
  const s = String(cod || '').trim().toUpperCase();
  return s.startsWith('251') && s.length > 5 ? s.slice(3) : s;
}

function actualizarBadgePendientes(datosStock) {
  const btn = el('btn-pendientes-recibir');
  if (!btn) return;
  const totPend = (datosStock || []).reduce((acc, p) => acc + Number(p.en_camino || 0), 0);
  btn.textContent = totPend > 0 ? `Pendientes de recibir (${fmtCant(totPend)} u.)` : 'Pendientes de recibir';
}

async function cargarStockDesdeSupabase(forzar = false) {
  const api = window.__dxnPanel;
  if (!api) return;
  const vPag = el('ventas-paginacion');
  if (vPag) vPag.hidden = true;
  if (!usuarioActual) {
    api.setInformeTabla(null, 'Conectá tu cuenta de Supabase para leer el stock guardado.');
    return;
  }
  if (!forzar && cacheStock.filas && Date.now() - cacheStock.ts < CACHE_TTL_MS) {
    actualizarBadgePendientes(cacheStockDatos);
    api.setInformeTabla(
      { columnas: COLS_STOCK, filas: cacheStock.filas },
      `${cacheStock.filas.length} productos reales (caché local · 0 consultas extra a Supabase)`
    );
    return;
  }
  api.setInformeTabla(null, 'Cargando stock desde Supabase…');
  try {
    const sb = await obtenerSupabase();
    const t0 = performance.now();

    let prods = [];
    const pendMap = new Map();
    const ultConteoMap = new Map();
    esquemaFisicoListo = true;

    const [resProds, resPend, resConteos] = await Promise.all([
      sb
        .from('productos')
        .select('codigo, nombre, categoria, stock_actual, stock_minimo, pv_unitario, sv_unitario, precio_unitario, stock_fisico, fecha_conteo_fisico, contado_por_nombre, observacion_conteo')
        .eq('activo', true)
        .order('nombre'),
      sb.from('v_stock_pendiente_recibir').select('codigo_producto, total_pendiente, ordenes_pendientes'),
      sb
        .from('stock_conteos_fisicos')
        .select('producto_codigo, stock_fisico, stock_esperado_local, stock_dxn, diferencia, creado_en, registrado_por_nombre')
        .order('creado_en', { ascending: false })
        .limit(500),
    ]);

    if (resProds.error) {
      // Fallback elegante si aún no se ejecutó la migración 005 en Supabase
      esquemaFisicoListo = false;
      const rFb = await sb
        .from('productos')
        .select('codigo, nombre, categoria, stock_actual, stock_minimo, pv_unitario, sv_unitario, precio_unitario')
        .eq('activo', true)
        .order('nombre');
      if (rFb.error) throw rFb.error;
      prods = rFb.data || [];
    } else {
      prods = resProds.data || [];
      if (resPend.error) {
        esquemaFisicoListo = false;
      } else {
        for (const r of resPend.data || []) {
          const b = normalizarCodBaseJs(r.codigo_producto);
          pendMap.set(b, (pendMap.get(b) || 0) + Number(r.total_pendiente || 0));
        }
      }
      if (!resConteos.error) {
        for (const c of resConteos.data || []) {
          const codC = String(c.producto_codigo || '').trim().toUpperCase();
          if (codC && !ultConteoMap.has(codC)) {
            ultConteoMap.set(codC, c);
          }
        }
      }
    }

    cacheStockDatos = prods.map((p) => {
      const cod = String(p.codigo || '').trim().toUpperCase();
      const base = normalizarCodBaseJs(cod);
      const stockDxn = Number(p.stock_actual || 0);
      const enCamino = Number(pendMap.get(base) || 0);
      const esperadoLocal = Math.round((stockDxn - enCamino) * 100) / 100;
      const tieneFisico = p.stock_fisico !== null && p.stock_fisico !== undefined && p.stock_fisico !== '';
      const ultC = ultConteoMap.get(cod) || null;
      const conteoBase = tieneFisico ? Number(p.stock_fisico) : null;
      // Movimientos netos (ventas − / compras llegadas +) ocurridos DESPUÉS del último conteo físico
      const teoricoAlContar = ultC != null ? Number(ultC.stock_esperado_local ?? esperadoLocal) : esperadoLocal;
      const movPostConteo = tieneFisico ? Math.round((esperadoLocal - teoricoAlContar) * 100) / 100 : 0;
      // Físico real EN VIVO: parte del conteo contado y suma/resta todos los movimientos posteriores
      const stockFisicoVivo = tieneFisico ? Math.round((conteoBase + movPostConteo) * 100) / 100 : null;
      const stockEfectivo = stockFisicoVivo != null ? stockFisicoVivo : esperadoLocal;
      const difFisica = stockFisicoVivo != null ? Math.round((stockFisicoVivo - esperadoLocal) * 100) / 100 : null;
      return {
        codigo: cod,
        codigo_base: base,
        nombre: p.nombre || '',
        categoria: p.categoria || '—',
        stock_dxn: stockDxn,
        stock_minimo: Number(p.stock_minimo || 0),
        en_camino: enCamino,
        esperado_local: esperadoLocal,
        stock_fisico_contado: conteoBase,
        mov_post_conteo: movPostConteo,
        stock_fisico: stockFisicoVivo,
        stock_efectivo: stockEfectivo,
        dif_fisica: difFisica,
        fecha_conteo_fisico: p.fecha_conteo_fisico || null,
        contado_por_nombre: p.contado_por_nombre || '',
        observacion_conteo: p.observacion_conteo || '',
        precio_unitario: Number(p.precio_unitario || 0),
      };
    });

    const filas = cacheStockDatos.map((p) => {
      let txtFis = 'Sin contar';
      if (p.stock_fisico != null) {
        const movTxt = Math.abs(p.mov_post_conteo) >= 0.01
          ? ` (mov ${p.mov_post_conteo > 0 ? '+' : ''}${fmtCant(p.mov_post_conteo)})`
          : '';
        txtFis = `${fmtCant(p.stock_fisico)}${movTxt}`;
      }
      let txtDif = '—';
      if (p.dif_fisica != null) {
        txtDif = Math.abs(p.dif_fisica) < 0.01 ? '0' : `${p.dif_fisica > 0 ? '+' : ''}${fmtCant(p.dif_fisica)}`;
      }
      // Una vez contado, manda el stock físico real en vivo (stock_efectivo)
      const stockManda = p.stock_efectivo;
      const minRef = Math.max(Number(p.stock_minimo || 0), 5);
      let estado = stockManda <= 0 ? 'Sin stock' : (stockManda <= minRef ? 'Bajo mínimo' : 'OK');
      if (p.en_camino > 0) {
        estado = stockManda <= 0 ? `Sin stock · En camino (${fmtCant(p.en_camino)})` : `En camino (${fmtCant(p.en_camino)})`;
      }
      return [
        p.codigo,
        p.nombre,
        fmtCant(p.stock_dxn),
        p.en_camino > 0 ? fmtCant(p.en_camino) : '0',
        fmtCant(p.esperado_local),
        txtFis,
        txtDif,
        fmtNum(p.precio_unitario),
        estado,
      ];
    });

    cacheStock = { ts: Date.now(), filas };
    refrescarBuscadoresProducto();
    actualizarBadgePendientes(cacheStockDatos);
    const ms = ((performance.now() - t0) / 1000).toFixed(2);
    const notaMig = esquemaFisicoListo
      ? ''
      : ' · (Ejecutá la migración 005 en Supabase para habilitar Conteo Físico y En camino)';
    api.setInformeTabla(
      { columnas: COLS_STOCK, filas },
      `${filas.length} productos reales desde Supabase · ${ms} s${notaMig}`
    );
  } catch (err) {
    api.setInformeTabla(null, 'Error leyendo Stock en Supabase: ' + (err?.message || err));
  }
}

function actualizarBarraPaginacionVentas(cargadas, total) {
  const box = el('ventas-paginacion');
  const btn = el('btn-ventas-mas');
  const info = el('ventas-pag-info');
  if (!box || !btn || !info) return;
  if (!total || cargadas >= total) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  btn.disabled = false;
  info.textContent = `Mostrando ${cargadas.toLocaleString('es-AR')} de ${total.toLocaleString('es-AR')} ventas reales (carga lazy para cuidar Supabase).`;
}

async function cargarVentasDesdeSupabase({ append = false, forzar = false } = {}) {
  const api = window.__dxnPanel;
  if (!api) return;
  if (!usuarioActual) {
    api.setInformeTabla(null, 'Conectá tu cuenta de Supabase para leer las ventas guardadas.');
    return;
  }

  const q = (api.getBuscarGeneral?.() || '').trim();
  const clave = q.toLowerCase();

  if (!append && !forzar && cacheVentas.clave === clave && cacheVentas.filas.length && Date.now() - cacheVentas.ts < CACHE_TTL_MS) {
    api.setInformeTabla(
      { columnas: COLS_VENTAS, filas: cacheVentas.filas },
      `Mostrando ${cacheVentas.filas.length.toLocaleString('es-AR')} de ${cacheVentas.total.toLocaleString('es-AR')} ventas reales (caché local)`
    );
    actualizarBarraPaginacionVentas(cacheVentas.filas.length, cacheVentas.total);
    return;
  }

  const offset = append ? cacheVentas.offset : 0;
  const btnMas = el('btn-ventas-mas');
  if (btnMas) btnMas.disabled = true;
  if (!append) api.setInformeTabla(null, q ? `Buscando "${q}" en todo el historial de ventas…` : 'Cargando últimas ventas desde Supabase…');

  try {
    const sb = await obtenerSupabase();
    const t0 = performance.now();
    let query = sb
      .from('ventas_transacciones')
      .select('fecha_venta, numero_transaccion, codigo_socio, nombre_socio, producto_codigo, producto_nombre, cantidad, pv, sv, importe', { count: 'exact' })
      .order('fecha_venta', { ascending: false })
      .order('numero_transaccion', { ascending: false });

    if (q) {
      const esc = q.replace(/[,()]/g, ' ').trim();
      query = query.or(`nombre_socio.ilike.%${esc}%,codigo_socio.ilike.%${esc}%,numero_transaccion.ilike.%${esc}%`);
    }

    const { data, count, error } = await query.range(offset, offset + PAGE_SIZE_LAZY - 1);
    if (error) throw error;

    const filas = (data || []).map((v) => [
      fmtFechaArg(v.fecha_venta),
      v.numero_transaccion || '',
      v.codigo_socio || '',
      v.nombre_socio || '',
      [v.producto_codigo, v.producto_nombre].filter(Boolean).join(' — ') || '—',
      v.cantidad != null ? String(v.cantidad) : '—',
      fmtNum(v.pv),
      fmtNum(v.sv),
      fmtNum(v.importe),
    ]);

    const total = count ?? (offset + filas.length);
    const acumuladas = append ? [...cacheVentas.filas, ...filas] : filas;
    cacheVentas = { ts: Date.now(), clave, filas: acumuladas, total, offset: offset + filas.length };

    const ms = ((performance.now() - t0) / 1000).toFixed(2);
    api.setInformeTabla(
      { columnas: COLS_VENTAS, filas },
      acumuladas.length
        ? `Mostrando ${acumuladas.length.toLocaleString('es-AR')} de ${total.toLocaleString('es-AR')} ventas reales · ${ms} s`
        : (q ? `Sin ventas que coincidan con "${q}".` : 'Todavía no hay ventas guardadas en Supabase.'),
      { append }
    );
    actualizarBarraPaginacionVentas(acumuladas.length, total);
  } catch (err) {
    api.setInformeTabla(null, 'Error leyendo Ventas en Supabase: ' + (err?.message || err));
  } finally {
    if (btnMas) btnMas.disabled = false;
  }
}

function mapSocioResumen(s) {
  return {
    id: s.id,
    origenSupabase: true,
    codigo: s.codigo_socio,
    nombre: s.nombre,
    telefono: s.telefono || null,
    email: s.email || null,
    notas: s.notas || null,
    pv_total: Number(s.total_pv || 0),
    sv_total: Number(s.total_sv || 0),
    monto_total: Number(s.total_importe || 0),
    cantidad_compras: Number(s.cantidad_compras || 0),
    primera_compra: s.primera_compra || '—',
    ultima_compra: s.ultima_compra || '—',
    compras: [],
  };
}

function actualizarBarraPaginacionSocios(cargados, total) {
  const box = el('socios-paginacion');
  const btnMas = el('btn-socios-mas');
  const btnTodos = el('btn-socios-todos');
  const info = el('socios-pag-info');
  if (!box || !btnMas || !info) return;
  if (!total || cargados >= total) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  btnMas.disabled = false;
  if (btnTodos) {
    btnTodos.disabled = false;
    btnTodos.textContent = `Cargar todos (${total.toLocaleString('es-AR')})`;
  }
  info.textContent = `Mostrando ${cargados.toLocaleString('es-AR')} de ${total.toLocaleString('es-AR')} socios (carga lazy · buscá arriba entre los ${total.toLocaleString('es-AR')}).`;
}

function ordenarQuerySocios(query, ord) {
  if (ord === 'monto') return query.order('total_importe', { ascending: false }).order('total_pv', { ascending: false });
  if (ord === 'compras') return query.order('cantidad_compras', { ascending: false }).order('total_pv', { ascending: false });
  if (ord === 'nombre') return query.order('nombre', { ascending: true });
  if (ord === 'fecha') return query.order('ultima_compra', { ascending: false, nullsFirst: false });
  return query.order('total_pv', { ascending: false }).order('total_importe', { ascending: false });
}

async function cargarSociosDesdeSupabase({ append = false, forzar = false, cargarTodos = false } = {}) {
  const api = window.__dxnPanel;
  if (!api) return;
  const btn = el('btn-cargar-socios');
  const btnMas = el('btn-socios-mas');
  const btnTodos = el('btn-socios-todos');

  if (!usuarioActual) {
    api.setSociosLista([], 'Conectá tu cuenta de Supabase para ver tus socios guardados.');
    return;
  }

  const { q = '', orden = 'pv' } = api.getSocioFiltros?.() || {};
  const clave = `${orden}|${q.toLowerCase()}`;

  if (!append && !forzar && !cargarTodos && cacheSocios.clave === clave && cacheSocios.lista.length && Date.now() - cacheSocios.ts < CACHE_TTL_MS) {
    api.setSociosLista(
      cacheSocios.lista,
      `${cacheSocios.total.toLocaleString('es-AR')} socios totales (mostrando ${cacheSocios.lista.length.toLocaleString('es-AR')} desde caché local · 0 consultas extra). Hacé clic en cualquiera para ver sus compras.`,
      { totalGlobal: cacheSocios.total }
    );
    actualizarBarraPaginacionSocios(cacheSocios.lista.length, cacheSocios.total);
    return;
  }

  if (btn) btn.disabled = true;
  if (btnMas) btnMas.disabled = true;
  if (btnTodos) btnTodos.disabled = true;
  if (!append && !cargarTodos) {
    api.setSociosLista([], q ? `Buscando "${q}" en todos tus socios…` : 'Cargando socios con historial completo desde Supabase…');
  }

  try {
    const sb = await obtenerSupabase();
    const t0 = performance.now();
    const colsResumen = 'id, codigo_socio, nombre, cantidad_compras, primera_compra, ultima_compra, total_pv, total_sv, total_importe';

    const buildQuery = () => {
      let query = sb.from('v_socios_resumen').select(colsResumen, { count: 'exact' });
      if (q) {
        const esc = q.replace(/[,()]/g, ' ').trim();
        query = query.or(`nombre.ilike.%${esc}%,codigo_socio.ilike.%${esc}%`);
      }
      return ordenarQuerySocios(query, orden);
    };

    if (cargarTodos) {
      // Paginar en bloques de 1000 para superar el límite por request de PostgREST sin cortar a los 1000
      let offsetAll = cacheSocios.clave === clave ? cacheSocios.offset : 0;
      let acum = cacheSocios.clave === clave ? [...cacheSocios.lista] : [];
      let totalAll = cacheSocios.total || 0;
      while (true) {
        const { data, count, error } = await buildQuery().range(offsetAll, offsetAll + 999);
        if (error) throw error;
        totalAll = count ?? totalAll;
        const batch = (data || []).map(mapSocioResumen);
        acum = [...acum, ...batch];
        offsetAll += batch.length;
        if (batch.length < 1000 || offsetAll >= totalAll) break;
      }
      cacheSocios = { ts: Date.now(), clave, lista: acum, total: totalAll || acum.length, offset: acum.length };
      const ms = ((performance.now() - t0) / 1000).toFixed(2);
      api.setSociosLista(
        acum,
        `${acum.length.toLocaleString('es-AR')} socios cargados (historial completo) · ${ms} s. Hacé clic en cualquiera para ver todas sus compras.`,
        { totalGlobal: cacheSocios.total }
      );
      actualizarBarraPaginacionSocios(acum.length, cacheSocios.total);
      return;
    }

    const offset = append ? cacheSocios.offset : 0;
    const { data, count, error } = await buildQuery().range(offset, offset + PAGE_SIZE_LAZY - 1);
    if (error) throw error;

    const batch = (data || []).map(mapSocioResumen);
    const total = count ?? (offset + batch.length);
    const acumulados = append ? [...cacheSocios.lista, ...batch] : batch;
    cacheSocios = { ts: Date.now(), clave, lista: acumulados, total, offset: offset + batch.length };

    const ms = ((performance.now() - t0) / 1000).toFixed(2);
    api.setSociosLista(
      batch,
      acumulados.length
        ? `${total.toLocaleString('es-AR')} socios reales con historial completo (mostrando ${acumulados.length.toLocaleString('es-AR')}) · ${ms} s. Hacé clic en cualquiera para ver sus compras.`
        : (q ? `No se encontraron socios que coincidan con "${q}".` : 'Todavía no hay socios guardados en Supabase.'),
      { totalGlobal: total, append }
    );
    actualizarBarraPaginacionSocios(acumulados.length, total);
  } catch (err) {
    api.setSociosLista([], 'Error leyendo Socios en Supabase: ' + (err?.message || err));
  } finally {
    if (btn) btn.disabled = false;
    if (btnMas) btnMas.disabled = false;
    if (btnTodos) btnTodos.disabled = false;
  }
}

window.__dxnCargarComprasSocioSupabase = async (socioId) => {
  // Carga LAZY por socio + caché en memoria (volver a abrir el mismo socio = 0 consultas extra)
  const hit = cacheComprasSocio.get(socioId);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
    return hit.items;
  }
  const sb = await obtenerSupabase();
  const { data, error } = await sb
    .from('ventas_transacciones')
    .select('fecha_venta, numero_transaccion, producto_codigo, producto_nombre, cantidad, pv, sv, importe')
    .eq('socio_id', socioId)
    .order('fecha_venta', { ascending: false })
    .limit(500);
  if (error) throw error;
  const items = (data || []).map((v) => ({
    detalle: {
      Fecha: fmtFechaArg(v.fecha_venta),
      'Nº Transacción': v.numero_transaccion || '',
      Producto: [v.producto_codigo, v.producto_nombre].filter(Boolean).join(' — ') || '—',
      Cantidad: v.cantidad != null ? String(v.cantidad) : '—',
      PV: fmtNum(v.pv),
      SV: fmtNum(v.sv),
      Importe: fmtNum(v.importe),
    },
  }));
  cacheComprasSocio.set(socioId, { ts: Date.now(), items });
  return items;
};

// ===========================================================================
// RESUMEN DETALLADO DE UNA VENTA AL HACER CLIC (MEMORIA -> SUPABASE -> DXN)
// ===========================================================================

const cacheDetalleVenta = new Map();

function parseNumFlex(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  let s = String(val || '').replace(/[^\d.,-]/g, '').trim();
  if (!s || s === '-' || s === '.' || s === ',') return 0;
  if (s.includes(',') && s.includes('.')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (s.includes(',')) {
    const p = s.split(',');
    if (p.length === 2 && p[1].length <= 2) s = s.replace(',', '.');
    else s = s.replace(/,/g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

const fmtArs = (n) => `$ ${fmtNum(n)}`;

function normalizarFacturaDXN(tablaItems, info) {
  const cols = tablaItems?.columnas || [];
  const filas = tablaItems?.filas || [];
  const idx = (pat) => cols.findIndex((c) => pat.test(String(c || '').trim()));

  const iCod = idx(/^c[oó]digo|code/i);
  const iNom = idx(/nombre.*producto|producto|product|descrip/i);
  const iCant = idx(/^cantidad$|^cant\.?$|qty|quantity/i);
  const iPrecio = idx(/precio\s*unit|unit\s*price|precio/i);
  const iSubNeto = idx(/subtotal\s*neto|importe|total\s*l[ií]nea|^total$/i);
  const iPv = idx(/^pv$/i);
  const iSv = idx(/^sv$/i);

  const esFilaResumen = (c0) =>
    /^(total|subtotal|gran\s*total|gastos?\s*de\s*env|env[ií]o|e-?point|redondeo|descuento|cantidad\s*escrita|iva\b|ioc\s*(pago|balance))/i.test(
      String(c0 || '').trim()
    );

  const items = [];
  let subtotalTabla = null;
  let ivaTotal = null;
  let envio = 0;
  let descuento = 0;
  let redondeo = 0;
  let granTotal = null;
  let cantidadEscrita = '';

  for (const r of filas) {
    const c0 = String(r[0] || '').trim();
    if (!c0) continue;

    if (esFilaResumen(c0)) {
      const val1 = r[1] || '';
      if (/^total\s*de\s*compra\s*\(/i.test(c0)) {
        subtotalTabla = parseNumFlex(val1);
      } else if (/^total\s*iva/i.test(c0) && ivaTotal === null) {
        ivaTotal = parseNumFlex(val1);
      } else if (/^gastos?\s*de\s*env/i.test(c0)) {
        envio = parseNumFlex(val1);
      } else if (/^descuento\s*\(/i.test(c0)) {
        descuento = parseNumFlex(val1);
      } else if (/^redondeo\s*\(/i.test(c0)) {
        redondeo = parseNumFlex(val1);
      } else if (/^gran\s*total/i.test(c0)) {
        granTotal = parseNumFlex(val1);
      } else if (/^cantidad\s*escrita/i.test(c0)) {
        cantidadEscrita = c0.replace(/^cantidad\s*escrita\s*/i, '').trim();
      }
      continue;
    }

    const codigo = iCod >= 0 ? String(r[iCod] || '').trim() : c0;
    const nombre = iNom >= 0 ? String(r[iNom] || '').trim() : String(r[1] || '').trim();
    const cantidad = iCant >= 0 ? parseNumFlex(r[iCant]) : 1;
    const precioUnit = iPrecio >= 0 ? parseNumFlex(r[iPrecio]) : 0;
    const totalLinea =
      iSubNeto >= 0 && String(r[iSubNeto] || '').trim() !== ''
        ? parseNumFlex(r[iSubNeto])
        : cantidad * precioUnit;
    const pv = iPv >= 0 ? parseNumFlex(r[iPv]) : 0;
    const sv = iSv >= 0 ? parseNumFlex(r[iSv]) : 0;

    if (!codigo && !nombre) continue;
    items.push({ codigo, nombre, cantidad, precioUnit, pv, sv, totalLinea });
  }

  const sumaLineas = items.reduce((acc, it) => acc + it.totalLinea, 0);
  const subtotal = sumaLineas > 0 ? sumaLineas : (subtotalTabla ?? parseNumFlex(info?.importe));
  const iva = ivaTotal ?? 0;
  const totalFinal =
    granTotal != null && granTotal > 0
      ? granTotal
      : Math.round((subtotal + iva + envio - descuento + redondeo) * 100) / 100;
  const pvTotal = items.length ? items.reduce((a, i) => a + i.pv, 0) : parseNumFlex(info?.pv);
  const svTotal = items.length ? items.reduce((a, i) => a + i.sv, 0) : parseNumFlex(info?.sv);

  return {
    items,
    subtotal,
    iva,
    envio,
    descuento,
    redondeo,
    totalFinal,
    pvTotal,
    svTotal,
    cantidadEscrita,
  };
}

function pintarModalVenta({ numero, fecha, socioCodigo, socioNombre, pv, sv, importe, tablaItems, estadoTexto, origenBadge }) {
  const modal = el('modal-venta');
  if (!modal) return;
  el('mv-titulo').textContent = numero || 'Comprobante';
  el('mv-subtitulo').textContent = fecha ? `Fecha de emisión: ${fmtFechaArg(fecha)}` : '';

  const btnCliente = el('mv-cliente-btn');
  if (btnCliente) {
    if (socioCodigo || socioNombre) {
      btnCliente.hidden = false;
      btnCliente.dataset.codigo = socioCodigo || '';
      btnCliente.dataset.nombre = socioNombre || '';
      btnCliente.replaceChildren();
      const icon = document.createElement('span');
      icon.textContent = '👤';
      const nomSpan = document.createElement('span');
      nomSpan.textContent = socioNombre || socioCodigo;
      const codSmall = document.createElement('small');
      codSmall.textContent = socioCodigo ? `(${socioCodigo})` : '';
      const flecha = document.createElement('small');
      flecha.textContent = '· Ver ficha →';
      btnCliente.append(icon, nomSpan, codSmall, flecha);
    } else {
      btnCliente.hidden = true;
    }
  }

  const pill = el('mv-origen');
  if (pill) {
    pill.textContent = origenBadge || '';
    pill.hidden = !origenBadge;
    pill.dataset.estado = origenBadge === 'Aviso' || origenBadge === 'Sin sesión DXN' ? 'error' : 'ok';
  }

  el('mv-estado').textContent = estadoTexto || '';

  const body = el('mv-items-body');
  const totBox = el('mv-totales');
  const notasBox = el('mv-notas');
  body.replaceChildren();
  totBox.replaceChildren();
  notasBox.replaceChildren();

  if (tablaItems === undefined) {
    const tr = body.insertRow();
    const td = tr.insertCell();
    td.colSpan = 7;
    td.style.color = '#5a7368';
    td.textContent = estadoTexto || 'Cargando detalle del comprobante…';
    modal.hidden = false; window.__dxnTraerAlFrente?.(modal);
    return;
  }

  const fact = normalizarFacturaDXN(tablaItems, { pv, sv, importe });

  if (fact.items.length) {
    for (const it of fact.items) {
      const tr = body.insertRow();
      tr.insertCell().textContent = it.codigo || '—';
      const tdNom = tr.insertCell();
      tdNom.textContent = it.nombre || '—';
      tdNom.style.fontWeight = '600';
      const tdCant = tr.insertCell();
      tdCant.className = 'num';
      tdCant.textContent = Number.isInteger(it.cantidad) ? String(it.cantidad) : fmtNum(it.cantidad);
      const tdPrecio = tr.insertCell();
      tdPrecio.className = 'num';
      tdPrecio.textContent = fmtArs(it.precioUnit);
      const tdPv = tr.insertCell();
      tdPv.className = 'num';
      tdPv.textContent = fmtNum(it.pv);
      const tdSv = tr.insertCell();
      tdSv.className = 'num';
      tdSv.textContent = fmtNum(it.sv);
      const tdTot = tr.insertCell();
      tdTot.className = 'num';
      tdTot.style.fontWeight = '700';
      tdTot.textContent = fmtArs(it.totalLinea);
    }
  } else {
    const tr = body.insertRow();
    const td = tr.insertCell();
    td.colSpan = 7;
    td.style.color = '#5a7368';
    td.textContent = estadoTexto || 'No hay líneas de productos disponibles para este comprobante.';
  }

  // Bloque de totales estándar de factura (Subtotal + IVA + ajustes -> TOTAL)
  const addLinea = (label, valor, clase = '') => {
    const div = document.createElement('div');
    div.className = 'linea-tot' + (clase ? ' ' + clase : '');
    const s1 = document.createElement('span');
    s1.textContent = label;
    const s2 = document.createElement('strong');
    s2.textContent = valor;
    div.append(s1, s2);
    totBox.append(div);
  };

  addLinea('Subtotal', fmtArs(fact.subtotal));
  if (fact.iva > 0) addLinea('IVA (21%)', fmtArs(fact.iva));
  if (fact.descuento > 0) addLinea('Descuento', `- ${fmtArs(fact.descuento)}`);
  if (fact.envio > 0) addLinea('Envío', fmtArs(fact.envio));
  if (Math.abs(fact.redondeo) >= 0.01) addLinea('Redondeo', fmtArs(fact.redondeo));
  addLinea('TOTAL', fmtArs(fact.totalFinal), 'total-final');

  const partesNota = [];
  if (fact.pvTotal > 0 || fact.svTotal > 0) {
    partesNota.push(`Puntaje del comprobante: PV ${fmtNum(fact.pvTotal)} · SV ${fmtNum(fact.svTotal)}`);
  }
  if (fact.cantidadEscrita) {
    partesNota.push(`Son: ${fact.cantidadEscrita}.`);
  }
  notasBox.textContent = partesNota.join(' · ');

  ventaModalActual = {
    info: { numero, fecha, socioCodigo, socioNombre, pv, sv, importe },
    fact,
  };
  modal.hidden = false; window.__dxnTraerAlFrente?.(modal);
}

let ventaModalActual = null;

function escaparHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function imprimirHtmlLimpioSinExtensiones(htmlCrudo, tituloArchivo) {
  // 1. Quitar iframes residuales de DXN (ej. gToday/ipopeng.htm donde extensiones como Ubersuggest inyectan widgets)
  //    y scripts externos rotos (prototype_151.js, etc.)
  let limpio = String(htmlCrudo || '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<iframe\b[^>]*\/?>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');

  const estiloPrint = `<style>
    @page { size: A4; margin: 10mm; }
    iframe, [id*="ubersuggest" i], [class*="ubersuggest" i], [id*="uber-" i] { display: none !important; }
    @media print {
      input[type="button"], input[type="submit"], button, .acciones-print, .no-print, iframe { display: none !important; }
      body { margin: 0 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
  </style>`;

  if (/<\/head>/i.test(limpio)) {
    limpio = limpio.replace(/<\/head>/i, estiloPrint + '</head>');
  } else {
    limpio = estiloPrint + limpio;
  }

  // 2. Imprimir desde un iframe oculto (about:srcdoc) para que ninguna extensión de Chrome (ej. Ubersuggest)
  //    se inyecte en el documento y para sugerir automáticamente el nombre del comprobante al guardar como PDF.
  const prevFrame = document.getElementById('dxn-print-iframe');
  if (prevFrame) prevFrame.remove();

  const iframe = document.createElement('iframe');
  iframe.id = 'dxn-print-iframe';
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.style.visibility = 'hidden';

  const tituloOriginal = document.title;
  iframe.onload = () => {
    try {
      if (tituloArchivo) document.title = tituloArchivo;
      iframe.contentWindow.focus();
      iframe.contentWindow.print();
    } finally {
      setTimeout(() => {
        document.title = tituloOriginal;
      }, 1500);
    }
  };
  document.body.appendChild(iframe);
  iframe.srcdoc = limpio;
}

function construirHtmlReciboLocal() {
  if (!ventaModalActual) return '';
  const { info, fact } = ventaModalActual;
  const numero = info?.numero || 'Comprobante';
  const fechaDisp = info?.fecha ? info.fecha.split('-').reverse().join('-') : '';
  const filasHtml = (fact?.items || [])
    .map(
      (it) => `<tr>
        <td>${escaparHtml(it.codigo)}</td>
        <td>${escaparHtml(it.nombre)}</td>
        <td class="num">${Number.isInteger(it.cantidad) ? it.cantidad : fmtNum(it.cantidad)}</td>
        <td class="num">${fmtNum(it.precioUnit)}</td>
        <td class="num">21,00</td>
        <td class="num">${fmtNum(it.totalLinea)}</td>
        <td class="num">${fmtNum(it.pv)}</td>
        <td class="num">${fmtNum(it.sv)}</td>
      </tr>`
    )
    .join('');

  return `<!doctype html>
<html lang="es-AR"><head><meta charset="utf-8"><title>${escaparHtml(numero)}</title>
<style>
  @page { size: A4; margin: 12mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #000; margin: 0; padding: 8px; font-size: 12px; }
  .hoja { max-width: 780px; margin: 0 auto; border: 1.5px solid #000; }
  .top-x { text-align: center; padding: 10px 12px; border-bottom: 1.5px solid #000; }
  .top-x h1 { margin: 0 0 6px; font-size: 16px; letter-spacing: .04em; }
  .caja-x { display: inline-block; border: 1.5px solid #000; font-size: 18px; font-weight: 700; width: 30px; height: 30px; line-height: 30px; text-align: center; }
  .cab-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; padding: 10px 14px; border-bottom: 1.5px solid #000; font-size: 11.5px; line-height: 1.45; }
  .titulo-rec { text-align: center; padding: 12px 14px 4px; }
  .titulo-rec .sub { display: inline-block; border-bottom: 1px solid #000; padding: 0 36px 2px; font-weight: 700; font-size: 12.5px; }
  .titulo-rec .num { font-size: 20px; font-weight: 600; margin-top: 4px; }
  .fecha-em { text-align: right; padding: 4px 16px 8px; font-size: 12px; }
  table { width: calc(100% - 24px); margin: 0 12px; border-collapse: collapse; font-size: 11.5px; }
  th, td { border: 1px solid #000; padding: 4px 6px; }
  th { background: #e5e5e5; font-weight: 700; text-align: center; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  tr.tot-row td { font-weight: 700; }
  .escrita { font-weight: 400; text-align: center; }
  .firmas { display: flex; justify-content: space-between; padding: 54px 48px 18px; font-size: 12px; }
  .firmas div { width: 190px; border-top: 1px solid #000; text-align: center; padding-top: 4px; }
</style></head><body>
  <div class="hoja">
    <div class="top-x">
      <h1>DOCUMENTO NO VALIDO COMO FACTURA</h1>
      <div class="caja-x">X</div>
    </div>
    <div class="cab-grid">
      <div>
        <strong>Vendedor</strong><br>
        DANIEL ROBERTO RUIZ<br>
        SALTA 707, ENTRE CALLE GRAL. NECOCHEA Y GRAL. LAVALLE<br>
        SAN SALVADOR DE JUJUY, Y4600ARC JUJUY - ARGENTINA<br>
        Centro de Servicio DXN (610034508)
      </div>
      <div>
        <strong>Comprador</strong><br>
        <strong>Número de Membresía:</strong> ${escaparHtml(info?.socioCodigo || '—')}<br>
        <strong>Nombre del Miembro:</strong> ${escaparHtml(info?.socioNombre || '—')}
      </div>
    </div>
    <div class="titulo-rec">
      <div class="sub">Recibo del Miembro</div>
      <div class="num">${escaparHtml(numero)}</div>
    </div>
    <div class="fecha-em">Fecha de Emisión : <strong>${escaparHtml(fechaDisp)}</strong></div>
    <table>
      <thead>
        <tr>
          <th>Código</th><th>Nombre del Producto</th><th>Cantidad</th><th>Precio Unitario</th>
          <th>Porcentaje de IVA</th><th>Subtotal Neto</th><th>PV</th><th>SV</th>
        </tr>
      </thead>
      <tbody>
        ${filasHtml}
        <tr class="tot-row"><td colspan="5" style="text-align:right;">Total de Compra (ARS)</td><td class="num">${fmtNum(fact.subtotal)}</td><td class="num">${fmtNum(fact.pvTotal)}</td><td class="num">${fmtNum(fact.svTotal)}</td></tr>
        ${fact.iva > 0 ? `<tr class="tot-row"><td colspan="5" style="text-align:right;">Total IVA (ARS)</td><td class="num">${fmtNum(fact.iva)}</td><td colspan="2"></td></tr>` : ''}
        ${fact.descuento > 0 ? `<tr class="tot-row"><td colspan="5" style="text-align:right;">Descuento (ARS)</td><td class="num">-${fmtNum(fact.descuento)}</td><td colspan="2"></td></tr>` : ''}
        ${fact.envio > 0 ? `<tr class="tot-row"><td colspan="5" style="text-align:right;">Gastos de Envío (ARS)</td><td class="num">${fmtNum(fact.envio)}</td><td colspan="2"></td></tr>` : ''}
        ${Math.abs(fact.redondeo) >= 0.01 ? `<tr class="tot-row"><td colspan="5" style="text-align:right;">Redondeo (ARS)</td><td class="num">${fmtNum(fact.redondeo)}</td><td colspan="2"></td></tr>` : ''}
        <tr class="tot-row"><td colspan="5" style="text-align:right;">Gran Total (ARS)</td><td class="num">${fmtNum(fact.totalFinal)}</td><td colspan="2"></td></tr>
        ${fact.cantidadEscrita ? `<tr><td colspan="8" class="escrita">Cantidad Escrita ${escaparHtml(fact.cantidadEscrita)}</td></tr>` : ''}
      </tbody>
    </table>
    <div class="firmas">
      <div>Emitido Por</div>
      <div>Recibido Por</div>
    </div>
  </div>
</body></html>`;
}

function descargarBlobPdf(blob, numero) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${numero}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const cacheReciboHtmlDxn = new Map();

async function obtenerReciboOficialHtml(numero, fecha) {
  if (cacheReciboHtmlDxn.has(numero)) return cacheReciboHtmlDxn.get(numero);

  // 1. Revisar si ya quedó guardado en Supabase (datos_origen.recibo_html_dxn)
  let sb = null;
  if (usuarioActual) {
    try {
      sb = await obtenerSupabase();
      const { data } = await sb
        .from('ventas_transacciones')
        .select('datos_origen')
        .eq('numero_transaccion', numero)
        .limit(1);
      const htmlGuardado = data?.[0]?.datos_origen?.recibo_html_dxn;
      if (htmlGuardado) {
        cacheReciboHtmlDxn.set(numero, htmlGuardado);
        return htmlGuardado;
      }
    } catch {}
  }

  // 2. Pedir el HTML oficial limpio de DXN (receipt.php) al servidor local
  const qs = `formato=html${fecha ? `&fecha=${encodeURIComponent(fecha)}` : ''}`;
  const resp = await fetch(`/api/ventas/pdf/${encodeURIComponent(numero)}?${qs}`, { cache: 'no-store' });
  if (!resp.ok) return null;
  const htmlOficial = await resp.text();
  if (!htmlOficial || !htmlOficial.includes(numero)) return null;

  cacheReciboHtmlDxn.set(numero, htmlOficial);

  // Guardar en Supabase para que futuras impresiones/PDFs desde cualquier PC usen el recibo oficial de DXN
  if (sb && usuarioActual?.esAdmin) {
    try {
      const { data: cur } = await sb
        .from('ventas_transacciones')
        .select('datos_origen')
        .eq('numero_transaccion', numero)
        .limit(1);
      const prev = cur?.[0]?.datos_origen || {};
      await sb
        .from('ventas_transacciones')
        .update({ datos_origen: { ...prev, recibo_html_dxn: htmlOficial } })
        .eq('numero_transaccion', numero);
    } catch {}
  }

  return htmlOficial;
}

async function abrirClienteDesdeComprobante() {
  const btn = el('mv-cliente-btn');
  const codigo = (btn?.dataset?.codigo || ventaModalActual?.info?.socioCodigo || '').trim();
  const nombre = (btn?.dataset?.nombre || ventaModalActual?.info?.socioNombre || '').trim();
  if (!codigo && !nombre) return;

  const modalVenta = el('modal-venta');
  if (btn) btn.disabled = true;
  try {
    let socioObj = null;
    if (usuarioActual && codigo) {
      const sb = await obtenerSupabase();
      const { data } = await sb
        .from('v_socios_resumen')
        .select('id, codigo_socio, nombre, telefono, email, notas, cantidad_compras, primera_compra, ultima_compra, total_pv, total_sv, total_importe')
        .eq('codigo_socio', codigo)
        .maybeSingle();
      if (data) socioObj = mapSocioResumen(data);
    }
    if (!socioObj) {
      socioObj = {
        origenSupabase: true,
        codigo,
        nombre: nombre || codigo,
        pv_total: 0,
        sv_total: 0,
        monto_total: 0,
        cantidad_compras: 0,
        primera_compra: '—',
        ultima_compra: '—',
        compras: [],
      };
    }
    if (modalVenta) modalVenta.hidden = true;
    await window.__dxnPanel?.abrirFichaSocio?.(socioObj);
  } catch (err) {
    el('mv-estado').textContent = 'No se pudo abrir la ficha del cliente: ' + (err?.message || err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

let reciboPreviewTipo = 'venta';

async function verReciboEnVivoPopup() {
  if (!ventaModalActual?.info?.numero) return;
  reciboPreviewTipo = 'venta';
  const { numero, fecha } = ventaModalActual.info;
  const btn = el('mv-btn-ver');
  const modalPrev = el('modal-recibo-preview');
  const frame = el('mrp-frame');
  const titulo = el('mrp-titulo');
  if (!modalPrev || !frame) return;

  if (btn) { btn.disabled = true; btn.textContent = 'Abriendo…'; }
  try {
    const htmlOficial = await obtenerReciboOficialHtml(numero, fecha);
    const crudo = htmlOficial || construirHtmlReciboLocal();
    const limpio = String(crudo)
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
      .replace(/<iframe\b[^>]*\/?>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const cssExtra = '<style>input[type="button"],input[type="submit"],button,.acciones-print{display:none!important;}body{background:#fff;padding:12px!important;}</style>';
    frame.srcdoc = /<\/head>/i.test(limpio) ? limpio.replace(/<\/head>/i, cssExtra + '</head>') : cssExtra + limpio;
    if (titulo) {
      titulo.textContent = htmlOficial
        ? `Recibo oficial DXN · ${numero}`
        : `Recibo (vista local · sin sesión DXN) · ${numero}`;
    }
    modalPrev.hidden = false;
  } catch (err) {
    el('mv-estado').textContent = 'No se pudo abrir la vista previa: ' + (err?.message || err);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '👁 Ver recibo'; }
  }
}

async function abrirReciboImprimible() {
  if (!ventaModalActual?.info?.numero) return;
  const { numero, fecha } = ventaModalActual.info;
  const btn = el('mv-btn-imprimir');
  if (btn) { btn.disabled = true; btn.textContent = 'Cargando oficial…'; }
  try {
    const htmlOficial = await obtenerReciboOficialHtml(numero, fecha);
    if (htmlOficial) {
      imprimirHtmlLimpioSinExtensiones(htmlOficial, numero);
      el('mv-estado').textContent = `Recibo oficial DXN ${numero} listo para imprimir (sin extensiones).`;
      return;
    }
    el('mv-estado').textContent = 'Sin sesión DXN abierta para traer el recibo oficial: usando vista imprimible local.';
    imprimirHtmlLimpioSinExtensiones(construirHtmlReciboLocal(), numero);
  } catch (err) {
    el('mv-estado').textContent = 'No se pudo obtener el recibo oficial (' + (err?.message || err) + '). Usando vista local.';
    imprimirHtmlLimpioSinExtensiones(construirHtmlReciboLocal(), numero);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🖨 Imprimir'; }
  }
}

async function descargarPdfOficialDxn() {
  if (!ventaModalActual?.info?.numero) return;
  const { numero, fecha } = ventaModalActual.info;
  const btn = el('mv-btn-pdf-dxn');
  if (btn) { btn.disabled = true; btn.textContent = 'Generando PDF…'; }
  try {
    // 1. Intentar descargar el archivo .pdf real generado a partir del comprobante oficial de DXN
    const qs = fecha ? `?fecha=${encodeURIComponent(fecha)}` : '';
    const resp = await fetch(`/api/ventas/pdf/${encodeURIComponent(numero)}${qs}`, { cache: 'no-store' });
    const ctype = (resp.headers.get('content-type') || '').toLowerCase();
    if (resp.ok && ctype.includes('application/pdf')) {
      descargarBlobPdf(await resp.blob(), numero);
      el('mv-estado').textContent = `Archivo ${numero}.pdf descargado (comprobante oficial DXN).`;
      return;
    }

    // 2. Si no hay sesión DXN abierta, usar el recibo oficial ya cacheado en Supabase (o fallback local) y convertirlo a .pdf
    const htmlCacheOficial = await obtenerReciboOficialHtml(numero, fecha).catch(() => null);
    const htmlParaPdf = htmlCacheOficial || construirHtmlReciboLocal();
    const rLoc = await fetch('/api/ventas/pdf-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ numero, html: htmlParaPdf }),
      cache: 'no-store',
    });
    const ctypeLoc = (rLoc.headers.get('content-type') || '').toLowerCase();
    if (rLoc.ok && ctypeLoc.includes('application/pdf')) {
      descargarBlobPdf(await rLoc.blob(), numero);
      el('mv-estado').textContent = htmlCacheOficial
        ? `Archivo ${numero}.pdf descargado (comprobante oficial DXN desde Supabase).`
        : `Archivo ${numero}.pdf descargado (sin sesión DXN activa: versión local).`;
      return;
    }

    // 3. Último recurso (ej. desde Cloudflare Pages sin backend local)
    await abrirReciboImprimible();
  } catch (err) {
    el('mv-estado').textContent = 'Error generando PDF (' + (err?.message || err) + '). Usá el botón Imprimir.';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⬇ Descargar PDF'; }
  }
}

async function abrirDetalleVentaPorDatos(info) {
  const numero = String(info?.numero || '').trim();
  if (!numero) return;

  // 1. Caché en memoria (0 consultas)
  const mem = cacheDetalleVenta.get(numero);
  if (mem) {
    const nProd = normalizarFacturaDXN(mem.tabla_items, info).items.length;
    pintarModalVenta({
      ...info,
      tablaItems: mem.tabla_items,
      metadatos: mem.metadatos,
      estadoTexto: `${nProd} producto(s) · cargado desde caché local.`,
      origenBadge: 'Caché local',
    });
    return;
  }

  // Abrir modal al instante con los datos básicos mientras carga el detalle
  pintarModalVenta({
    ...info,
    tablaItems: undefined,
    metadatos: { 'Nº Transacción': numero, Fecha: info.fecha || '—', Socio: [info.socioCodigo, info.socioNombre].filter(Boolean).join(' — ') || '—' },
    estadoTexto: 'Buscando detalle de productos guardados en Supabase…',
    origenBadge: 'Cargando…',
  });

  try {
    // 2. Verificar si ya está guardado en Supabase (ventas_transacciones.datos_origen)
    let sb = null;
    if (usuarioActual) {
      sb = await obtenerSupabase();
      const { data: rowsSb } = await sb
        .from('ventas_transacciones')
        .select('id, datos_origen, producto_codigo, producto_nombre, cantidad, pv, sv, importe')
        .eq('numero_transaccion', numero)
        .limit(50);

      const conResumen = (rowsSb || []).find((r) => r?.datos_origen?.resumen_venta?.tabla_items?.filas?.length);
      if (conResumen) {
        const rv = conResumen.datos_origen.resumen_venta;
        cacheDetalleVenta.set(numero, rv);
        const nProd = normalizarFacturaDXN(rv.tabla_items, info).items.length;
        pintarModalVenta({
          ...info,
          tablaItems: rv.tabla_items,
          metadatos: rv.metadatos || {},
          estadoTexto: `${nProd} producto(s) · cargado desde Supabase.`,
          origenBadge: 'Supabase',
        });
        return;
      }

      // Si las filas en Supabase ya tenían productos cargados (ej. de una importación Excel)
      const conProds = (rowsSb || []).filter((r) => r.producto_codigo || r.producto_nombre);
      if (conProds.length) {
        const rv = {
          tabla_items: {
            columnas: ['Código', 'Producto', 'Cant.', 'PV', 'SV', 'Importe'],
            filas: conProds.map((r) => [
              r.producto_codigo || '—',
              r.producto_nombre || '—',
              r.cantidad != null ? String(r.cantidad) : '—',
              fmtNum(r.pv),
              fmtNum(r.sv),
              fmtNum(r.importe),
            ]),
          },
          metadatos: { 'Nº Transacción': numero, Fecha: info.fecha || '—', Socio: [info.socioCodigo, info.socioNombre].filter(Boolean).join(' — ') },
        };
        cacheDetalleVenta.set(numero, rv);
        pintarModalVenta({
          ...info,
          tablaItems: rv.tabla_items,
          metadatos: rv.metadatos,
          estadoTexto: `${conProds.length} producto(s) guardados en Supabase.`,
          origenBadge: 'Supabase',
        });
        return;
      }
    }

    // 3. No estaba cacheado aún: consultar una sola vez en vivo a DXN OBS6 (solo lectura) y guardar en Supabase
    el('mv-estado').textContent = 'Consultando detalle oficial en DXN OBS6 (solo la primera vez, luego queda guardado en Supabase)…';
    const qs = info.fecha ? `?fecha=${encodeURIComponent(info.fecha)}` : '';
    const resp = await fetch(`/api/ventas/detalle/${encodeURIComponent(numero)}${qs}`, { cache: 'no-store' });
    const det = await resp.json().catch(() => ({}));

    if (resp.status === 401) {
      pintarModalVenta({
        ...info,
        tablaItems: null,
        metadatos: { 'Nº Transacción': numero, Fecha: info.fecha || '—', Socio: [info.socioCodigo, info.socioNombre].filter(Boolean).join(' — ') || '—' },
        estadoTexto: 'Este comprobante todavía no tiene su detalle guardado en Supabase y no hay sesión DXN abierta en esta PC. Ingresá a DXN una vez para descargarlo y quedará guardado para siempre.',
        origenBadge: 'Sin sesión DXN',
      });
      return;
    }

    if (!resp.ok || !det.ok) {
      throw new Error(det.detail || det.error || 'DXN no devolvió el detalle del comprobante.');
    }

    const resumenGuardar = {
      tabla_items: det.tabla_items || null,
      metadatos: det.metadatos || {},
      consultado_en: new Date().toISOString(),
    };
    cacheDetalleVenta.set(numero, resumenGuardar);

    // Guardar lazy en Supabase (datos_origen + actualizar importe al Gran Total con IVA)
    const factRecien = normalizarFacturaDXN(det.tabla_items, info);
    if (sb && usuarioActual?.esAdmin && det.tabla_items?.filas?.length) {
      const patch = { datos_origen: { resumen_venta: resumenGuardar } };
      if (factRecien.totalFinal > 0) patch.importe = factRecien.totalFinal;
      sb.from('ventas_transacciones')
        .update(patch)
        .eq('numero_transaccion', numero)
        .then(() => { invalidarCachesLectura(); })
        .catch(() => {});
    }

    const cantItems = normalizarFacturaDXN(det.tabla_items, info).items.length;
    pintarModalVenta({
      ...info,
      tablaItems: det.tabla_items,
      metadatos: det.metadatos || {},
      estadoTexto: cantItems
        ? `${cantItems} producto(s) · leído desde DXN (${(det.ms / 1000).toFixed(2)} s) y guardado en Supabase.`
        : 'Comprobante leído desde DXN (sin tabla de ítems separada).',
      origenBadge: 'DXN → Supabase',
    });
  } catch (err) {
    pintarModalVenta({
      ...info,
      tablaItems: null,
      metadatos: { 'Nº Transacción': numero, Fecha: info.fecha || '—', Socio: [info.socioCodigo, info.socioNombre].filter(Boolean).join(' — ') || '—' },
      estadoTexto: 'No se pudo obtener el detalle de productos: ' + (err?.message || err),
      origenBadge: 'Aviso',
    });
  }
}

window.__dxnAbrirDetalleVenta = (valores, columnas) => {
  const idx = (pat) => (columnas || []).findIndex((c) => pat.test(String(c || '')));
  const iFecha = idx(/fecha/i);
  const iTrx = idx(/transacci|bill|comprobante/i);
  const iCod = idx(/c[oó]digo\s*socio|miembro/i);
  const iNom = idx(/^socio$|nombre/i);
  const iPv = idx(/\bpv\b/i);
  const iSv = idx(/\bsv\b/i);
  const iImp = idx(/importe|total|monto/i);
  const numero = iTrx >= 0 ? valores[iTrx] : valores[1];
  abrirDetalleVentaPorDatos({
    numero,
    fecha: iFecha >= 0 ? valores[iFecha] : valores[0],
    socioCodigo: iCod >= 0 ? valores[iCod] : '',
    socioNombre: iNom >= 0 ? valores[iNom] : '',
    pv: iPv >= 0 ? valores[iPv] : '—',
    sv: iSv >= 0 ? valores[iSv] : '—',
    importe: iImp >= 0 ? valores[iImp] : '—',
  });
};

window.__dxnAbrirDetalleVentaDesdeCompra = (comp, socio) => {
  const d = comp?.detalle || {};
  const numero = d['Nº Transacción'] || d['No. de Transacción'] || comp?.transaccion || '';
  if (!numero) return;
  abrirDetalleVentaPorDatos({
    numero,
    fecha: d['Fecha'] || d['Fecha de transacción'] || comp?.fecha || '',
    socioCodigo: socio?.codigo || '',
    socioNombre: socio?.nombre || '',
    pv: d['PV'] || d['PV Total'] || '—',
    sv: d['SV'] || d['SV Total'] || '—',
    importe: d['Importe'] || d['Cantidad Total'] || '—',
  });
};

// ===========================================================================
// MODAL DETALLE DE ORDEN DE COMPRA DEL CENTRO (PRODUCTOS + PRECIOS + PDF/VER/IMPRIMIR)
// ===========================================================================

let compraModalActual = null;
const cacheDetalleCompra = new Map();
const cacheReciboHtmlCompra = new Map();

function pintarModalCompra(orden, factDetallada = null, notaEstado = '') {
  const modal = el('modal-compra');
  if (!modal) return;
  compraModalActual = { orden, factDetallada };
  el('mc-titulo').textContent = orden.numero || 'Orden de compra';
  el('mc-subtitulo').textContent = `Fecha: ${fmtFechaArg(orden.fecha_iso || orden.fecha)} · Proveedor: ${orden.proveedor || '—'}`;

  const body = el('mc-items-body');
  const totBox = el('mc-totales');
  const notasBox = el('mc-notas');
  body.replaceChildren();
  totBox.replaceChildren();
  notasBox.replaceChildren();

  const itemsDet = factDetallada?.items || [];
  let sumUnid = 0;

  if (itemsDet.length) {
    for (const it of itemsDet) {
      sumUnid += it.cantidad || 0;
      const tr = body.insertRow();
      tr.className = 'clickeable';
      tr.title = 'Hacé clic para ver a quién se vendió este producto de este pedido hasta hoy y el cuadre de stock';
      tr.addEventListener('click', () => window.__dxnAbrirKardexProducto?.(it.codigo, it.nombre, orden.numero));
      tr.insertCell().textContent = it.codigo || '—';
      const tdNom = tr.insertCell();
      tdNom.textContent = it.nombre || '—';
      tdNom.style.fontWeight = '600';
      const tdCant = tr.insertCell();
      tdCant.className = 'num';
      tdCant.textContent = Number.isInteger(it.cantidad) ? String(it.cantidad) : fmtNum(it.cantidad);
      const tdPrecio = tr.insertCell();
      tdPrecio.className = 'num';
      tdPrecio.textContent = fmtArs(it.precioUnit);
      const tdPv = tr.insertCell();
      tdPv.className = 'num';
      tdPv.textContent = fmtNum(it.pv);
      const tdSv = tr.insertCell();
      tdSv.className = 'num';
      tdSv.textContent = fmtNum(it.sv);
      const tdTot = tr.insertCell();
      tdTot.className = 'num';
      tdTot.style.fontWeight = '700';
      tdTot.textContent = fmtArs(it.totalLinea);
    }
    el('mc-estado').textContent =
      (notaEstado || `${itemsDet.length} producto(s) · ${Number.isInteger(sumUnid) ? sumUnid : fmtNum(sumUnid)} unidades · detalle oficial DXN.`) +
      ' Hacé clic en cualquier producto para ver a quién se vendió.';
  } else if ((orden.items || []).length) {
    for (const it of orden.items) {
      const q = parseNumFlex(it.cantidad);
      sumUnid += q;
      const tr = body.insertRow();
      tr.className = 'clickeable';
      tr.title = 'Hacé clic para ver a quién se vendió este producto de este pedido hasta hoy';
      tr.addEventListener('click', () => window.__dxnAbrirKardexProducto?.(it.codigo, it.nombre, orden.numero));
      tr.insertCell().textContent = it.codigo || '—';
      const tdNom = tr.insertCell();
      tdNom.textContent = it.nombre || '—';
      tdNom.style.fontWeight = '600';
      const tdCant = tr.insertCell();
      tdCant.className = 'num';
      tdCant.style.fontWeight = '700';
      tdCant.textContent = Number.isInteger(q) ? String(q) : fmtNum(q);
      for (let k = 0; k < 4; k++) {
        const td = tr.insertCell();
        td.className = 'num';
        td.textContent = '…';
      }
    }
    el('mc-estado').textContent =
      notaEstado || `${orden.items.length} producto(s) · cargando precios unitarios desde el recibo oficial de DXN…`;
  } else {
    el('mc-estado').textContent = notaEstado || 'Detalle de la orden seleccionada.';
    const tr = body.insertRow();
    const td = tr.insertCell();
    td.colSpan = 7;
    td.style.color = '#5a7368';
    td.textContent = 'Cargando detalle oficial de productos…';
  }

  const addTot = (label, numVal, cls = '') => {
    const div = document.createElement('div');
    div.className = 'linea-tot' + (cls ? ' ' + cls : '');
    const s1 = document.createElement('span');
    s1.textContent = label;
    const s2 = document.createElement('strong');
    s2.textContent = fmtArs(numVal);
    div.append(s1, s2);
    totBox.append(div);
  };

  const subtotal = factDetallada ? factDetallada.subtotal : parseNumFlex(orden.subtotal);
  const iva = factDetallada ? factDetallada.iva : parseNumFlex(orden.iva);
  const envio = factDetallada ? factDetallada.envio : parseNumFlex(orden.envio);
  const descuento = factDetallada ? factDetallada.descuento : parseNumFlex(orden.descuento);
  const redondeo = factDetallada ? factDetallada.redondeo : parseNumFlex(orden.rounding);
  const total = factDetallada ? factDetallada.totalFinal : parseNumFlex(orden.total);
  const pvTot = factDetallada ? factDetallada.pvTotal : parseNumFlex(orden.pv);
  const svTot = factDetallada ? factDetallada.svTotal : parseNumFlex(orden.sv);

  addTot('Subtotal', subtotal);
  if (envio > 0) addTot('Gastos de Envío', envio);
  if (iva > 0) addTot('IVA (21%)', iva);
  if (descuento > 0) addTot('Descuento', -Math.abs(descuento));
  if (Math.abs(redondeo) >= 0.01) addTot('Redondeo', redondeo);
  addTot('TOTAL', total, 'total-final');

  const p1 = document.createElement('div');
  p1.style.fontWeight = '600';
  p1.style.color = '#123c2a';
  p1.textContent = `Puntaje de la orden: PV ${fmtNum(pvTot)} · SV ${fmtNum(svTot)}`;
  notasBox.append(p1);
  if (factDetallada?.cantidadEscrita) {
    const pe = document.createElement('div');
    pe.style.marginTop = '4px';
    pe.textContent = `Son: ${factDetallada.cantidadEscrita}.`;
    notasBox.append(pe);
  }
  if (orden.notas) {
    const p2 = document.createElement('div');
    p2.style.marginTop = '6px';
    p2.textContent = `Notas / Depósito: ${orden.notas}`;
    notasBox.append(p2);
  }

  cargarRecepcionOrdenCompra(orden, factDetallada);
  modal.hidden = false; window.__dxnTraerAlFrente?.(modal);
}

window.__dxnAbrirDetalleCompra = async (valores, informeObj) => {
  const cols = informeObj?.columnas || [];
  const idx = (pat) => cols.findIndex((c) => pat.test(String(c || '')));
  const iTrx = idx(/transacci/i);
  const numero = String((iTrx >= 0 ? valores[iTrx] : valores[1]) || '').trim();
  const det = (informeObj?.detalles_compras && numero && informeObj.detalles_compras[numero]) || null;

  const orden = det || {
    fecha: valores[0] || '—',
    fecha_iso: '',
    numero: numero || 'Orden de compra',
    proveedor: valores[2] || 'DXN Argentina SRL',
    pv: valores[4] || '0',
    sv: valores[5] || '0',
    subtotal: valores[6] || '0',
    descuento: '0',
    iva: valores[7] || '0',
    envio: valores[8] || '0',
    rounding: '0',
    total: valores[9] || valores[valores.length - 1] || '0',
    notas: '',
    items: [],
  };

  // Si ya tenemos el detalle oficial con precios en caché, mostrar directo
  if (numero && cacheDetalleCompra.has(numero)) {
    pintarModalCompra(orden, cacheDetalleCompra.get(numero), `${cacheDetalleCompra.get(numero).items.length} producto(s) · cargado desde caché local.`);
    return;
  }

  // Mostrar de inmediato los datos que ya trajo el listado y enriquecer en vivo con precios unitarios desde DXN
  pintarModalCompra(orden, null);
  if (!numero) return;

  try {
    const qs = orden.fecha_iso ? `?fecha=${encodeURIComponent(orden.fecha_iso)}` : '';
    const r = await fetch(`/api/compras/detalle/${encodeURIComponent(numero)}${qs}`, { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.ok && d.tabla_items?.filas?.length) {
      const fact = normalizarFacturaDXN(d.tabla_items, { pv: orden.pv, sv: orden.sv, importe: orden.total });
      cacheDetalleCompra.set(numero, fact);
      if (compraModalActual?.orden?.numero === numero) {
        pintarModalCompra(
          orden,
          fact,
          `${fact.items.length} producto(s) · Recibo del Centro de Distribución (${(d.ms / 1000).toFixed(2)} s).`
        );
      }
    } else if (compraModalActual?.orden?.numero === numero) {
      el('mc-estado').textContent = `${(orden.items || []).length} producto(s) en la orden.`;
    }
  } catch {
    if (compraModalActual?.orden?.numero === numero) {
      el('mc-estado').textContent = `${(orden.items || []).length} producto(s) en la orden.`;
    }
  }
};

async function obtenerReciboOficialCompraHtml(numero, fechaIso) {
  if (cacheReciboHtmlCompra.has(numero)) return cacheReciboHtmlCompra.get(numero);
  const qs = `formato=html${fechaIso ? `&fecha=${encodeURIComponent(fechaIso)}` : ''}`;
  const resp = await fetch(`/api/compras/pdf/${encodeURIComponent(numero)}?${qs}`, { cache: 'no-store' });
  if (!resp.ok) return null;
  const htmlOficial = await resp.text();
  if (!htmlOficial || !htmlOficial.includes(numero)) return null;
  cacheReciboHtmlCompra.set(numero, htmlOficial);
  return htmlOficial;
}

function construirHtmlCompraLocalFallback() {
  const o = compraModalActual?.orden;
  const f = compraModalActual?.factDetallada;
  if (!o) return '';
  const filas = (f?.items?.length ? f.items : (o.items || []).map((it) => ({ ...it, precioUnit: 0, pv: 0, sv: 0, totalLinea: 0 })))
    .map(
      (it) =>
        `<tr><td>${escaparHtml(it.codigo)}</td><td>${escaparHtml(it.nombre)}</td><td class="num">${escaparHtml(it.cantidad)}</td><td class="num">${it.precioUnit ? fmtNum(it.precioUnit) : '—'}</td><td class="num">${it.pv ? fmtNum(it.pv) : '—'}</td><td class="num">${it.sv ? fmtNum(it.sv) : '—'}</td><td class="num">${it.totalLinea ? fmtNum(it.totalLinea) : '—'}</td></tr>`
    )
    .join('');
  return `<!doctype html><html lang="es-AR"><head><meta charset="utf-8"><title>${escaparHtml(o.numero)}</title>
  <style>
    body{font-family:Arial,Helvetica,sans-serif;color:#111;font-size:12px;padding:14px}
    h2{margin:0 0 4px} .sub{color:#444;margin-bottom:14px}
    table{width:100%;border-collapse:collapse;margin-bottom:14px}
    th,td{border:1px solid #bbb;padding:6px 8px;text-align:left} th{background:#eee}
    td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
    .tot{max-width:300px;margin-left:auto;border:1px solid #bbb;padding:10px 14px}
    .tot div{display:flex;justify-content:space-between;padding:3px 0}
    .tot .fin{border-top:2px solid #111;margin-top:6px;padding-top:6px;font-weight:700;font-size:15px}
    .notas{margin-top:14px;font-size:11.5px;color:#333}
  </style></head><body>
    <h2>Recibo del Centro de Distribución · ${escaparHtml(o.numero)}</h2>
    <div class="sub">Fecha: ${escaparHtml(o.fecha)} · Proveedor: ${escaparHtml(o.proveedor)}</div>
    <table><thead><tr><th>Código</th><th>Producto</th><th class="num">Cant.</th><th class="num">Precio</th><th class="num">PV</th><th class="num">SV</th><th class="num">Total</th></tr></thead><tbody>${filas}</tbody></table>
    <div class="tot">
      <div><span>Subtotal</span><strong>${fmtArs(f ? f.subtotal : parseNumFlex(o.subtotal))}</strong></div>
      <div><span>IVA</span><strong>${fmtArs(f ? f.iva : parseNumFlex(o.iva))}</strong></div>
      <div><span>Envío</span><strong>${fmtArs(f ? f.envio : parseNumFlex(o.envio))}</strong></div>
      <div class="fin"><span>TOTAL</span><strong>${fmtArs(f ? f.totalFinal : parseNumFlex(o.total))}</strong></div>
    </div>
    <div class="notas"><strong>PV:</strong> ${fmtNum(f ? f.pvTotal : parseNumFlex(o.pv))} · <strong>SV:</strong> ${fmtNum(f ? f.svTotal : parseNumFlex(o.sv))}${o.notas ? `<br><strong>Notas:</strong> ${escaparHtml(o.notas)}` : ''}</div>
  </body></html>`;
}

async function verReciboCompraPopup() {
  const o = compraModalActual?.orden;
  if (!o?.numero) return;
  reciboPreviewTipo = 'compra';
  const btn = el('mc-btn-ver');
  const modalPrev = el('modal-recibo-preview');
  const frame = el('mrp-frame');
  const titulo = el('mrp-titulo');
  if (!modalPrev || !frame) return;

  if (btn) { btn.disabled = true; btn.textContent = 'Abriendo…'; }
  try {
    const htmlOficial = await obtenerReciboOficialCompraHtml(o.numero, o.fecha_iso);
    const crudo = htmlOficial || construirHtmlCompraLocalFallback();
    const limpio = String(crudo)
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
      .replace(/<iframe\b[^>]*\/?>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const cssExtra = '<style>input[type="button"],input[type="submit"],button,.acciones-print{display:none!important;}body{background:#fff;padding:12px!important;}</style>';
    frame.srcdoc = /<\/head>/i.test(limpio) ? limpio.replace(/<\/head>/i, cssExtra + '</head>') : cssExtra + limpio;
    if (titulo) {
      titulo.textContent = htmlOficial
        ? `Recibo del Centro de Distribución (Oficial DXN) · ${o.numero}`
        : `Orden de compra (vista local) · ${o.numero}`;
    }
    modalPrev.hidden = false;
  } catch (err) {
    el('mc-estado').textContent = 'No se pudo abrir la vista previa: ' + (err?.message || err);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '👁 Ver recibo'; }
  }
}

async function descargarPdfCompraOficial() {
  const o = compraModalActual?.orden;
  if (!o?.numero) return;
  const btn = el('mc-btn-pdf');
  if (btn) { btn.disabled = true; btn.textContent = 'Generando PDF…'; }
  try {
    const qs = o.fecha_iso ? `?fecha=${encodeURIComponent(o.fecha_iso)}` : '';
    const resp = await fetch(`/api/compras/pdf/${encodeURIComponent(o.numero)}${qs}`, { cache: 'no-store' });
    const ctype = (resp.headers.get('content-type') || '').toLowerCase();
    if (resp.ok && ctype.includes('application/pdf')) {
      descargarBlobPdf(await resp.blob(), o.numero);
      el('mc-estado').textContent = `Archivo ${o.numero}.pdf descargado (Recibo oficial DXN).`;
      return;
    }
    const rLoc = await fetch('/api/ventas/pdf-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ numero: o.numero, html: construirHtmlCompraLocalFallback() }),
      cache: 'no-store',
    });
    if (rLoc.ok && (rLoc.headers.get('content-type') || '').toLowerCase().includes('application/pdf')) {
      descargarBlobPdf(await rLoc.blob(), o.numero);
      el('mc-estado').textContent = `Archivo ${o.numero}.pdf descargado.`;
      return;
    }
    await imprimirOrdenCompraModal();
  } catch (err) {
    el('mc-estado').textContent = 'Error generando PDF (' + (err?.message || err) + ').';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⬇ Descargar PDF'; }
  }
}

async function imprimirOrdenCompraModal() {
  const o = compraModalActual?.orden;
  if (!o?.numero) return;
  const btn = el('mc-btn-imprimir');
  if (btn) { btn.disabled = true; btn.textContent = 'Cargando oficial…'; }
  try {
    const htmlOficial = await obtenerReciboOficialCompraHtml(o.numero, o.fecha_iso);
    if (htmlOficial) {
      imprimirHtmlLimpioSinExtensiones(htmlOficial, o.numero);
      el('mc-estado').textContent = `Recibo oficial DXN ${o.numero} listo para imprimir (sin extensiones).`;
      return;
    }
    imprimirHtmlLimpioSinExtensiones(construirHtmlCompraLocalFallback(), o.numero);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🖨 Imprimir'; }
  }
}

// ===========================================================================
// HISTÓRICO / KARDEX DE STOCK CON TRAZABILIDAD FIFO (PEDIDO -> SOCIO -> CUADRE)
// ===========================================================================

const cacheKardexProducto = new Map();
let kardexActual = null; // { codigo, nombre, pedidoDestacado, data }

const fmtCant = (n) => {
  const v = Number(n || 0);
  return Number.isInteger(v) ? v.toLocaleString('es-AR') : fmtNum(v);
};

async function abrirSocioPorCodigoDirecto(codigo, nombre) {
  if (!codigo && !nombre) return;
  try {
    let socioObj = null;
    if (usuarioActual && codigo) {
      const sb = await obtenerSupabase();
      const { data } = await sb
        .from('v_socios_resumen')
        .select('id, codigo_socio, nombre, telefono, email, notas, cantidad_compras, primera_compra, ultima_compra, total_pv, total_sv, total_importe')
        .eq('codigo_socio', codigo)
        .maybeSingle();
      if (data) socioObj = mapSocioResumen(data);
    }
    if (!socioObj) {
      socioObj = {
        origenSupabase: true,
        codigo: codigo || '',
        nombre: nombre || codigo || 'Socio',
        pv_total: 0,
        sv_total: 0,
        monto_total: 0,
        cantidad_compras: 0,
        primera_compra: '—',
        ultima_compra: '—',
        compras: [],
      };
    }
    await window.__dxnPanel?.abrirFichaSocio?.(socioObj);
  } catch {}
}

function seleccionarTabKardex(tab) {
  const map = {
    lotes: ['mk-tab-lotes', 'mk-vista-lotes'],
    movs: ['mk-tab-movs', 'mk-vista-movs'],
    bal: ['mk-tab-bal', 'mk-vista-bal'],
  };
  for (const [k, [btnId, boxId]] of Object.entries(map)) {
    const b = el(btnId);
    const box = el(boxId);
    if (b) b.setAttribute('aria-selected', k === tab ? 'true' : 'false');
    if (box) box.hidden = k !== tab;
  }
}

function renderizarKardexMovimientos() {
  const tbody = el('mk-movs-body');
  if (!tbody || !kardexActual?.data) return;
  tbody.replaceChildren();

  const q = (el('mk-buscar-mov')?.value || '').trim().toLowerCase();
  const ord = el('mk-orden-mov')?.value || 'desc';
  let movs = [...(kardexActual.data.movimientos || [])];
  if (ord === 'desc') movs.reverse();
  if (q) {
    movs = movs.filter((m) =>
      `${fmtFechaArg(m.fecha_iso)} ${m.fecha_iso} ${m.tipo} ${m.referencia} ${m.codigo_contraparte} ${m.contraparte}`.toLowerCase().includes(q)
    );
  }

  if (!movs.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 7;
    td.style.color = '#5a7368';
    td.textContent = 'Sin movimientos para este filtro.';
    return;
  }

  for (const m of movs) {
    const tr = tbody.insertRow();
    tr.insertCell().textContent = fmtFechaArg(m.fecha_iso);

    const tdTipo = tr.insertCell();
    const pill = document.createElement('span');
    pill.className = 'pill-est';
    pill.dataset.estado = m.tipo === 'compra' || m.tipo === 'apertura' ? 'ok' : 'esperando';
    pill.textContent =
      m.tipo === 'compra'
        ? 'Compra'
        : m.tipo === 'apertura'
          ? 'Apertura'
          : m.tipo === 'ioc'
            ? 'Paquete IOC'
            : 'Venta';
    if (m.tipo === 'ioc') {
      pill.style.background = '#f3e8ff';
      pill.style.color = '#6b21a8';
      pill.style.borderColor = '#d8b4fe';
    }
    tdTipo.append(pill);

    const esSalidaReal = !m.es_resumen_agregado && (m.tipo === 'venta' || m.tipo === 'ioc');
    const esRealTrx = esSalidaReal && m.referencia && /^AR/i.test(m.referencia);
    const tdRef = tr.insertCell();
    if (esRealTrx) {
      const btnV = document.createElement('button');
      btnV.type = 'button';
      btnV.className = 'link-inline';
      btnV.textContent = m.referencia;
      btnV.title = m.tipo === 'ioc' ? 'Abrir comprobante de paquete IOC' : 'Abrir comprobante de esta venta';
      btnV.addEventListener('click', () =>
        abrirDetalleVentaPorDatos({
          numero: m.referencia,
          fecha: m.fecha_iso,
          socioCodigo: m.codigo_contraparte,
          socioNombre: m.contraparte,
        })
      );
      tdRef.append(btnV);
    } else {
      tdRef.textContent = m.referencia || '—';
    }

    const tdCli = tr.insertCell();
    if (esSalidaReal && m.codigo_contraparte) {
      const btnS = document.createElement('button');
      btnS.type = 'button';
      btnS.className = 'link-inline';
      btnS.textContent = [m.codigo_contraparte, m.contraparte].filter(Boolean).join(' — ');
      btnS.title = 'Ver ficha completa de este socio';
      btnS.addEventListener('click', () => abrirSocioPorCodigoDirecto(m.codigo_contraparte, m.contraparte));
      tdCli.append(btnS);
    } else {
      tdCli.textContent = m.contraparte || '—';
    }

    const tdEnt = tr.insertCell();
    tdEnt.className = 'num';
    tdEnt.style.color = m.entrada > 0 ? '#166544' : '#94a3b8';
    tdEnt.style.fontWeight = m.entrada > 0 ? '700' : '400';
    tdEnt.textContent = m.entrada > 0 ? `+${fmtCant(m.entrada)}` : '—';

    const tdSal = tr.insertCell();
    tdSal.className = 'num';
    tdSal.style.color = m.salida > 0 ? '#b91c1c' : '#94a3b8';
    tdSal.style.fontWeight = m.salida > 0 ? '700' : '400';
    tdSal.textContent = m.salida > 0 ? `−${fmtCant(m.salida)}` : '—';

    const tdBal = tr.insertCell();
    tdBal.className = 'num';
    tdBal.style.fontWeight = '700';
    tdBal.textContent = fmtCant(m.saldo);
  }
}

let kardexPollTimer = null;
function detenerPollKardex() {
  if (kardexPollTimer) {
    clearInterval(kardexPollTimer);
    kardexPollTimer = null;
  }
}

function fmtEta(seg) {
  const s = Number(seg || 0);
  if (s <= 0) return '';
  if (s < 60) return `faltan ~${s} s`;
  const m = Math.ceil(s / 60);
  return `faltan ~${m} min`;
}

function renderizarKardexModal(data, pedidoDestacado = null) {
  const conc = data.conciliacion || {};
  const bal = conc.balance_dxn || {};
  const idx = data.index_estado || {};

  el('mk-titulo').textContent = `${data.codigo} — ${data.nombre || data.codigo}`;
  el('mk-subtitulo').textContent = `Histórico desde ${fmtFechaArg(data.primer_pedido_fecha || '2025-01-01')} hasta hoy · Lotes DXN incluidos: ${(data.codigos_lote || [data.codigo]).join(', ')}`;

  // 1. KPIs de Conciliación / Cuadre
  const kpis = el('mk-kpis');
  kpis.replaceChildren();
  const dif = Number(conc.diferencia || 0);
  const coincide = Boolean(conc.coincide);
  const vendIdx = Number(conc.vendido_indexado ?? 0);
  const iocIdx = Number(conc.ioc_indexado ?? 0);
  const totDet = Number(conc.total_detallado ?? vendIdx + iocIdx);
  const totSalidasOficial = Number(conc.total_vendido || 0) + Number(conc.otros_egresos || 0);
  const prodLocal = cacheStockDatos.find((p) => p.codigo_base === data.codigo || p.codigo === data.codigo);
  const enCam = Number(prodLocal?.en_camino || 0);
  const stockTeoricoLocal = Math.round((Number(conc.stock_teorico || 0) - enCam) * 100) / 100;

  const itemsKpi = [
    ['Comprado (Pedidos)', `${fmtCant(conc.total_comprado)} u.`, '#123c2a'],
    ['Cash Bill DXN', `${fmtCant(conc.total_vendido)} u.`, '#123c2a'],
    ...(Number(conc.otros_egresos || 0) !== 0 ? [['Paquetes IOC DXN', `${fmtCant(conc.otros_egresos)} u.`, '#6b21a8']] : []),
    ['Detallado (Recibos)', `${fmtCant(totDet)} / ${fmtCant(totSalidasOficial)} u.`, totDet >= totSalidasOficial - 0.01 ? '#15803d' : '#0369a1'],
    ['Stock DXN', `${fmtCant(conc.stock_actual_dxn)} u.`, '#123c2a'],
    ...(enCam > 0 ? [['En camino (Compras)', `${fmtCant(enCam)} u.`, '#b45309']] : []),
    ['Stock teórico (Local)', `${fmtCant(stockTeoricoLocal)} u.`, '#0369a1'],
    [
      'Cuadre DXN',
      coincide ? '✅ Coincide (0)' : `⚠️ Dif: ${dif > 0 ? '+' : ''}${fmtCant(dif)} u.`,
      coincide ? '#15803d' : '#b91c1c',
    ],
  ];
  if (prodLocal) {
    if (prodLocal.stock_fisico != null) {
      const df = Math.round((prodLocal.stock_fisico - stockTeoricoLocal) * 100) / 100;
      const movTxt = Math.abs(prodLocal.mov_post_conteo || 0) >= 0.01
        ? ` (mov ${prodLocal.mov_post_conteo > 0 ? '+' : ''}${fmtCant(prodLocal.mov_post_conteo)})`
        : '';
      itemsKpi.push(['Físico real (manda)', `${fmtCant(prodLocal.stock_fisico)} u.${movTxt}`, '#d94e1f']);
      itemsKpi.push([
        'Dif. vs DXN',
        Math.abs(df) < 0.01 ? 'Exacto (0)' : `${df > 0 ? '+' : ''}${fmtCant(df)} u.`,
        Math.abs(df) < 0.01 ? '#15803d' : '#0369a1',
      ]);
    } else {
      itemsKpi.push(['Físico real (manda)', 'Sin contar', '#5a7368']);
    }
  }
  for (const [etq, val, col] of itemsKpi) {
    const div = document.createElement('div');
    div.className = 'kpi';
    const sp = document.createElement('span');
    sp.textContent = etq;
    const st = document.createElement('strong');
    st.className = 'badge-num';
    st.style.color = col;
    st.textContent = val;
    div.append(sp, st);
    kpis.append(div);
  }

  // 2. Subvista 1: Por Pedido de Compra (FIFO estricto por fecha real)
  const contLotes = el('mk-vista-lotes');
  contLotes.replaceChildren();
  if (idx.corriendo || Number(idx.pendientes || 0) > 0 || idx.ultimo_error) {
    const box = document.createElement('div');
    box.id = 'mk-index-banner';
    box.className = 'estado';
    box.style.marginBottom = '12px';
    box.style.background = idx.corriendo ? '#f0f7f4' : '#fff7f3';
    box.style.borderColor = idx.corriendo ? '#86c5a5' : '#ffd3bc';
    const pct = Number(idx.porcentaje || 0);
    const eta = fmtEta(idx.eta_seg);
    const rps = Number(idx.velocidad_rps || 0);
    const fechaAct = idx.fecha_actual ? ` · procesando fecha ${fmtFechaArg(idx.fecha_actual)}` : '';
    const errTxt = idx.ultimo_error ? ` · ${idx.ultimo_error}` : '';
    if (idx.corriendo) {
      box.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px;">
          <strong>Indexando recibos nuevos de DXN: ${Number(idx.indexados || 0).toLocaleString('es-AR')} / ${Number(idx.total || 0).toLocaleString('es-AR')} (${pct.toFixed(1)}%)</strong>
          <span style="font-size:12px;color:#3b5c4d;">${rps > 0 ? `${rps.toFixed(1)} rec/s` : 'leyendo…'}${eta ? ` · ${eta}` : ''}${fechaAct}${errTxt}</span>
        </div>
        <div style="height:8px;background:#d7ebe0;border-radius:999px;overflow:hidden;">
          <div style="height:100%;width:${Math.min(100, Math.max(2, pct))}%;background:#15803d;transition:width .3s;"></div>
        </div>
      `;
    } else {
      const pend = Number(idx.pendientes || 0);
      box.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <span><strong>${pend} comprobante(s) nuevos sin indexar todavía</strong> (${Number(idx.indexados || 0).toLocaleString('es-AR')} / ${Number(idx.total || 0).toLocaleString('es-AR')} · ${pct.toFixed(1)}%)${errTxt}</span>
          <button id="mk-btn-forzar-idx" type="button" class="dash-mini-btn">Indexar ahora</button>
        </div>
      `;
      const bf = box.querySelector('#mk-btn-forzar-idx');
      if (bf) {
        bf.addEventListener('click', async () => {
          bf.disabled = true;
          bf.textContent = 'Indexando…';
          await fetch('/api/stock/kardex/indexar', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orden: 'desc' }) }).catch(() => {});
          if (kardexActual?.codigo) {
            window.__dxnAbrirKardexProducto(kardexActual.codigo, kardexActual.nombre, kardexActual.pedidoDestacado, true);
          }
        });
      }
    }
    contLotes.append(box);
  }
  const iocPendiente = Math.max(0, Number(conc.otros_egresos || 0) - Number(conc.ioc_indexado || 0));
  if (iocPendiente > 0.01 && !idx.corriendo && Number(idx.pendientes || 0) === 0) {
    const notaIoc = document.createElement('div');
    notaIoc.className = 'estado';
    notaIoc.style.marginBottom = '10px';
    notaIoc.style.background = '#fffbeb';
    notaIoc.style.borderColor = '#fcd34d';
    notaIoc.style.color = '#78350f';
    const remPedidos = (data.lotes_fifo || []).reduce((acc, l) => acc + Math.max(0, Number(l.remanente || 0)), 0);
    notaIoc.innerHTML = `<strong>ℹ️ Por qué quedan ${fmtCant(remPedidos)} u. en los pedidos de arriba si tu Stock real es ${fmtCant(conc.stock_actual_dxn)} u.:</strong> Las <strong>${fmtCant(conc.vendido_indexado)} / ${fmtCant(conc.total_vendido)} u.</strong> de Cash Bill ya están 100% detalladas con fecha y socio real. Las <strong>${fmtCant(iocPendiente)} u.</strong> restantes corresponden a <strong>paquetes IOC</strong> (Ajustes/Devoluciones = ${fmtCant(bal.ajuste || 0)}): ${fmtCant(remPedidos)} u. − ${fmtCant(iocPendiente)} u. IOC = <strong>${fmtCant(conc.stock_actual_dxn)} u. exactas</strong>.`;
    contLotes.append(notaIoc);
  }
  const lotes = [...(data.lotes_fifo || [])].reverse(); // Más reciente arriba para fácil lectura
  if (!lotes.length) {
    contLotes.innerHTML = '<p style="color:#5a7368;font-size:13px;">No se encontraron pedidos de compra para este producto en 2025–2026.</p>';
  } else {
    let elemScroll = null;
    for (let i = 0; i < lotes.length; i++) {
      const l = lotes[i];
      const esDest = pedidoDestacado && l.numero === pedidoDestacado;
      const det = document.createElement('details');
      det.className = 'kardex-lote' + (esDest ? ' destacado' : '');
      const primerConVentasIdx = lotes.findIndex((x) => (x.asignaciones || []).length > 0);
      if (esDest || (!pedidoDestacado && i === (primerConVentasIdx >= 0 ? primerConVentasIdx : 0))) det.open = true;
      if (esDest) elemScroll = det;

      const sum = document.createElement('summary');
      const izq = document.createElement('div');
      izq.innerHTML = `<strong>${escaparHtml(l.numero)}</strong> · ${escaparHtml(fmtFechaArg(l.fecha_iso || l.fecha))} <span style="color:#5a7368;">(${escaparHtml(l.proveedor || '')})</span>`;
      const der = document.createElement('div');
      der.style.display = 'flex';
      der.style.gap = '10px';
      der.style.alignItems = 'center';
      der.style.flexWrap = 'wrap';
      const estPill = document.createElement('span');
      estPill.className = 'pill-est';
      estPill.dataset.estado = l.remanente > 0 ? 'ok' : l.remanente < 0 ? 'error' : 'esperando';
      estPill.textContent =
        l.remanente > 0
          ? `Quedan ${fmtCant(l.remanente)} u.`
          : l.remanente < 0
            ? `Excedente ${fmtCant(Math.abs(l.remanente))} u.`
            : 'Vendido 100%';
      const nums = document.createElement('span');
      nums.style.fontVariantNumeric = 'tabular-nums';
      nums.innerHTML = `Comprado: <strong>${fmtCant(l.cantidad_comprada)}</strong> · Vendido: <strong>${fmtCant(l.cantidad_vendida)}</strong> (${(l.asignaciones || []).length} ventas)`;
      der.append(nums, estPill);
      sum.append(izq, der);
      det.append(sum);

      const bodyDiv = document.createElement('div');
      bodyDiv.className = 'kardex-lote-body';
      if (l.notas) {
        const nt = document.createElement('div');
        nt.style.fontSize = '12px';
        nt.style.color = '#5a7368';
        nt.style.marginBottom = '8px';
        nt.textContent = `Nota del pedido: ${l.notas}`;
        bodyDiv.append(nt);
      }

      const asigs = [...(l.asignaciones || [])].sort((a, b) => fechaClaveIso(b.fecha).localeCompare(fechaClaveIso(a.fecha)) || String(b.numero_transaccion || '').localeCompare(String(a.numero_transaccion || '')));
      if (!asigs.length) {
        const p = document.createElement('p');
        p.style.margin = '4px 0';
        p.style.fontSize = '12.5px';
        p.style.color = '#5a7368';
        p.textContent = 'Todavía no se vendieron unidades de este pedido (está íntegro en stock).';
        bodyDiv.append(p);
      } else {
        const tbl = document.createElement('table');
        tbl.className = 'factura-tabla';
        tbl.innerHTML =
          '<thead><tr><th>Fecha</th><th>Nº Venta</th><th>Vendido a (Socio)</th><th class="num">Unidades</th></tr></thead><tbody></tbody>';
        const tb = tbl.querySelector('tbody');
        for (const a of asigs) {
          const tr = tb.insertRow();
          tr.insertCell().textContent = fmtFechaArg(a.fecha);

          const esReal = !a.es_resumen_agregado && a.numero_transaccion && /^AR/i.test(a.numero_transaccion);
          const tdTrx = tr.insertCell();
          if (esReal) {
            const btnV = document.createElement('button');
            btnV.type = 'button';
            btnV.className = 'link-inline';
            btnV.textContent = a.numero_transaccion || '—';
            btnV.title = 'Abrir comprobante de venta';
            btnV.addEventListener('click', () =>
              abrirDetalleVentaPorDatos({
                numero: a.numero_transaccion,
                fecha: a.fecha,
                socioCodigo: a.codigo_socio,
                socioNombre: a.nombre_socio,
              })
            );
            tdTrx.append(btnV);
            if (a.tipo === 'ioc') {
              const tag = document.createElement('span');
              tag.className = 'pill-est';
              tag.style.marginLeft = '6px';
              tag.style.fontSize = '10.5px';
              tag.style.padding = '1px 6px';
              tag.style.background = '#f3e8ff';
              tag.style.color = '#6b21a8';
              tag.style.borderColor = '#d8b4fe';
              tag.textContent = 'IOC';
              tdTrx.append(tag);
            }
          } else {
            tdTrx.textContent = a.numero_transaccion || '—';
          }

          const tdSoc = tr.insertCell();
          if (!a.es_resumen_agregado && a.codigo_socio) {
            const btnS = document.createElement('button');
            btnS.type = 'button';
            btnS.className = 'link-inline';
            btnS.textContent = [a.codigo_socio, a.nombre_socio].filter(Boolean).join(' — ');
            btnS.title = 'Ver ficha del socio';
            btnS.addEventListener('click', () => abrirSocioPorCodigoDirecto(a.codigo_socio, a.nombre_socio));
            tdSoc.append(btnS);
          } else {
            tdSoc.textContent = a.nombre_socio || '—';
          }

          const tdQ = tr.insertCell();
          tdQ.className = 'num';
          tdQ.style.fontWeight = '700';
          tdQ.textContent = fmtCant(a.cantidad);
        }
        bodyDiv.append(tbl);
      }
      det.append(bodyDiv);
      contLotes.append(det);
    }
    if (elemScroll) setTimeout(() => elemScroll.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
  }

  // 3. Subvista 2: Movimientos (Kardex cronológico)
  renderizarKardexMovimientos();

  // 4. Subvista 3: Balance oficial DXN (Apertura, Recepción, Cash Bill, Ajuste, IOC, DSP, Cierre)
  const balGrid = el('mk-balance-grid');
  balGrid.replaceChildren();
  for (const [etq, val] of [
    ['Apertura (01/01/2025)', fmtCant(bal.apertura)],
    ['Recepción (Compras DXN)', fmtCant(bal.recepcion)],
    ['Cash Bill (Ventas a socios)', fmtCant(bal.cash_bill)],
    ['Factura', fmtCant(bal.factura)],
    ['Recibo cliente', fmtCant(bal.recibo_cliente)],
    ['Ajuste', fmtCant(bal.ajuste)],
    ['IOC', fmtCant(bal.ioc)],
    ['DSP', fmtCant(bal.dsp)],
    ['Cierre (Stock real hoy)', fmtCant(bal.cierre)],
    ['Valor inventario actual', fmtArs(bal.valor_inventario)],
  ]) {
    const item = document.createElement('div');
    item.className = 'ficha-item';
    const sp = document.createElement('span');
    sp.textContent = etq;
    const st = document.createElement('strong');
    st.textContent = val;
    item.append(sp, st);
    balGrid.append(item);
  }
}

window.__dxnAbrirKardexProducto = async (codigo, nombre = '', pedidoDestacado = null, forzar = false) => {
  const modal = el('modal-kardex');
  if (!modal || !codigo) return;
  const codLimpio = String(codigo).trim().toUpperCase();
  const base = codLimpio.startsWith('251') && codLimpio.length > 5 ? codLimpio.slice(3) : codLimpio;

  kardexActual = { codigo: base, nombre: nombre || base, pedidoDestacado, data: null };
  el('mk-titulo').textContent = `${base}${nombre ? ` — ${nombre}` : ''}`;
  el('mk-subtitulo').textContent = pedidoDestacado
    ? `Trazabilidad enfocada en el pedido ${pedidoDestacado}…`
    : 'Consultando histórico de pedidos de compra, ventas por socio y balance en DXN…';
  el('mk-kpis').replaceChildren();
  el('mk-vista-lotes').replaceChildren();
  el('mk-movs-body').replaceChildren();
  seleccionarTabKardex('lotes');
  modal.hidden = false; window.__dxnTraerAlFrente?.(modal);

  detenerPollKardex();
  const hit = !forzar && cacheKardexProducto.get(base);
  const hitCompleto = hit && !hit.data?.index_estado?.corriendo && Number(hit.data?.index_estado?.pendientes || 0) === 0;
  if (hitCompleto && Date.now() - hit.ts < CACHE_TTL_MS) {
    kardexActual.data = hit.data;
    el('mk-estado').textContent = `Histórico listo (${hit.data.lotes_fifo?.length || 0} pedido(s), ${hit.data.movimientos?.length || 0} movimientos reales). Hacé clic en cualquier Nº de venta o socio para abrir el comprobante.`;
    renderizarKardexModal(hit.data, pedidoDestacado);
    return;
  }

  el('mk-estado').textContent = 'Consultando pedidos 2025–2026, recibos reales indexados y balance en DXN OBS6…';
  try {
    const qs = forzar ? '?forzar=true' : '';
    const r = await fetch(`/api/stock/kardex/${encodeURIComponent(base)}${qs}`, { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) {
      el('mk-estado').textContent = 'Necesitás iniciar sesión en DXN (/) una vez para consultar el histórico de compras y ventas por producto en vivo.';
      return;
    }
    if (!r.ok || !d.ok) throw new Error(d.detail || d.error || 'No se pudo armar el histórico de stock.');

    cacheKardexProducto.set(base, { ts: Date.now(), data: d });
    kardexActual.data = d;
    el('mk-estado').textContent = `Histórico calculado en ${(d.ms / 1000).toFixed(2)} s · ${d.lotes_fifo?.length || 0} pedido(s) y ${d.movimientos?.length || 0} movimientos reales. Hacé clic en cualquier Nº de venta o socio.`;
    renderizarKardexModal(d, pedidoDestacado);

    if (d.index_estado?.corriendo) {
      let ultimoIdx = Number(d.index_estado?.indexados || 0);
      kardexPollTimer = setInterval(async () => {
        if (!modal || modal.hidden || kardexActual?.codigo !== base) {
          detenerPollKardex();
          return;
        }
        try {
          const rs = await fetch('/api/stock/kardex/index-estado', { cache: 'no-store' });
          const st = await rs.json().catch(() => ({}));
          if (!st.ok) return;
          if (Number(st.indexados || 0) !== ultimoIdx || !st.corriendo) {
            ultimoIdx = Number(st.indexados || 0);
            const r2 = await fetch(`/api/stock/kardex/${encodeURIComponent(base)}`, { cache: 'no-store' });
            const d2 = await r2.json().catch(() => ({}));
            if (r2.ok && d2.ok && !modal.hidden && kardexActual?.codigo === base) {
              cacheKardexProducto.set(base, { ts: Date.now(), data: d2 });
              kardexActual.data = d2;
              renderizarKardexModal(d2, pedidoDestacado);
            }
          }
          if (!st.corriendo) {
            detenerPollKardex();
          }
        } catch {}
      }, 4000);
    }
  } catch (err) {
    el('mk-estado').textContent = 'Error consultando histórico de stock: ' + (err?.message || err);
  }
};

async function recargarVistaActualDesdeSupabase(forzar = false) {
  const mod = window.__dxnPanel?.getModuloActual?.();
  if (mod === 'Dashboard') await cargarDashboard(dashboardPeriodoActual, forzar);
  else if (mod === 'Facturación ARCA') await cargarModuloArca(forzar);
  else if (mod === 'Cotizaciones') await cargarCotizacionesModulo(forzar);
  else if (mod === 'Caja y Gastos') await cargarCajaYGastos(forzar);
  else if (mod === 'Stock') await cargarStockDesdeSupabase(forzar);
  else if (mod === 'Ventas') await cargarVentasDesdeSupabase({ forzar });
  else if (mod === 'IOC') await cargarIocDesdeSupabase({ forzar });
  else if (mod === 'Socios') await cargarSociosDesdeSupabase({ forzar });
  else if (mod === 'Pedidos (Cola)') {
    if (!catalogosPedidosCargados || forzar) {
      await cargarCatalogosParaPedidos();
      catalogosPedidosCargados = true;
    }
    await cargarColaOperaciones();
  } else if ((mod === 'Equipo' || mod === 'Configuración') && usuarioActual?.esAdmin) {
    equipoTabCargado = true;
    await Promise.all([cargarListaEquipo(), cargarConfigMailEnConfiguracion(true), cargarEstadoSyncIncremental()]);
  }
}

function abrirModalHistorialVersiones(v) {
  let modal = el('modal-historial-versiones');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'modal-historial-versiones';
    modal.className = 'modal-fondo';
    modal.style.zIndex = '90';
    modal.innerHTML = `
      <div class="modal-caja" style="width:min(760px,100%);max-height:86vh;display:flex;flex-direction:column;" role="dialog" aria-modal="true" aria-labelledby="mhv-titulo">
        <div class="modal-cab" style="margin-bottom:10px;padding-bottom:10px;">
          <div>
            <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#d94e1f;">Registro de actualizaciones</div>
            <h2 id="mhv-titulo" style="margin-top:2px;">Historial de versiones</h2>
            <small id="mhv-sub" style="display:block;color:#64748b;"></small>
          </div>
          <button id="mhv-cerrar" type="button">✕ Cerrar</button>
        </div>
        <div id="mhv-lista" style="overflow-y:auto;display:grid;gap:10px;padding-right:4px;"></div>
      </div>`;
    document.body.append(modal);
    modal.querySelector('#mhv-cerrar')?.addEventListener('click', () => { modal.hidden = true; });
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
  }
  const sub = modal.querySelector('#mhv-sub');
  const cont = modal.querySelector('#mhv-lista');
  if (sub) sub.textContent = `Versión actual: v${v.version} · Actualizada el ${fmtFechaArg(v.fecha)}`;
  if (cont) {
    cont.replaceChildren();
    const vistas = new Set();
    for (const item of v.historial || []) {
      const verKey = String(item.version || '').trim();
      if (verKey) vistas.add(verKey);
      const card = document.createElement('div');
      card.style.cssText = 'border:1px solid #eceef2;border-radius:12px;padding:12px 14px;background:#fff;';
      const bullets = (item.cambios || []).map((c) => `<li style="margin:3px 0;">${escaparHtml(c)}</li>`).join('');
      card.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
          <span class="st-pill st-pill-info" style="font-weight:750;">v${escaparHtml(verKey)}</span>
          <small style="color:#64748b;">${escaparHtml(fmtFechaArg(item.fecha || ''))}</small>
        </div>
        <ul style="margin:0;padding-left:18px;font-size:12.5px;line-height:1.5;color:#334155;">${bullets}</ul>`;
      cont.append(card);
    }
    for (const lin of v.cambios || []) {
      const m = String(lin || '').match(/^v([\d.]+)\s*[—-]\s*(.+)$/);
      const verKey = m ? m[1] : '';
      if (verKey && vistas.has(verKey)) continue;
      if (verKey) vistas.add(verKey);
      const card = document.createElement('div');
      card.style.cssText = 'border:1px solid #eceef2;border-radius:12px;padding:10px 14px;background:#fafafa;';
      card.innerHTML = m
        ? `<strong style="color:#c24515;font-size:12.5px;">v${escaparHtml(m[1])}</strong> <span style="font-size:12.5px;color:#334155;">— ${escaparHtml(m[2])}</span>`
        : `<span style="font-size:12.5px;color:#334155;">${escaparHtml(lin)}</span>`;
      cont.append(card);
    }
  }
  modal.hidden = false;
  window.__dxnTraerAlFrente?.(modal);
}

async function cargarBadgeVersion() {
  const badge = el('app-version-badge');
  if (!badge) return;
  try {
    const r = await fetch('/VERSION.json', { cache: 'no-store' });
    if (!r.ok) return;
    const v = await r.json();
    if (v?.version) {
      badge.textContent = 'v' + v.version;
      badge.title = `Sistema DXN v${v.version} (${fmtFechaArg(v.fecha)}) — Clic para ver todo el historial de versiones`;
      badge.addEventListener('click', () => abrirModalHistorialVersiones(v));
    }
  } catch {}
}

// ===========================================================================
// STOCK FÍSICO REAL EN EL LOCAL + ENTREGAS PARCIALES DE COMPRAS (SUPABASE 005)
// ===========================================================================

function hoyIsoLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function esErrorMigracion005(err) {
  const m = String(err?.message || err?.details || err || '').toLowerCase();
  return m.includes('does not exist') || m.includes('could not find') || m.includes('42p01') || m.includes('42703') || m.includes('pgrst205');
}

function itemsNormalizadosOrdenCompra(orden, factDetallada) {
  const mapa = new Map();
  const fuente = factDetallada?.items?.length ? factDetallada.items : (orden?.items || []);
  for (const it of fuente) {
    const codBase = normalizarCodBaseJs(it.codigo);
    if (!codBase) continue;
    const cant = typeof it.cantidad === 'number' ? it.cantidad : parseNumFlex(it.cantidad);
    if (cant <= 0) continue;
    const prev = mapa.get(codBase);
    if (prev) {
      prev.cantidad_pedida = Math.round((prev.cantidad_pedida + cant) * 100) / 100;
    } else {
      mapa.set(codBase, {
        codigo_producto: codBase,
        nombre_producto: it.nombre || codBase,
        cantidad_pedida: Math.round(cant * 100) / 100,
      });
    }
  }
  return Array.from(mapa.values());
}

let recepcionOrdenActual = { numero: '', fechaIso: '', items: [], estadoMap: new Map(), controlada: false };

async function cargarRecepcionOrdenCompra(orden, factDetallada = null) {
  const box = el('mc-recepcion-box');
  const tbody = el('mc-rec-body');
  const est = el('mc-rec-estado');
  const histBox = el('mc-rec-historial');
  if (!box || !tbody || !orden?.numero) return;

  mostrarMsg('mc-rec-msg', '');
  const fInp = el('mc-rec-fecha');
  if (fInp && !fInp.value) fInp.value = hoyIsoLocal();
  if (el('mc-rec-remito')) el('mc-rec-remito').value = '';

  const items = itemsNormalizadosOrdenCompra(orden, factDetallada);
  const numero = orden.numero;
  const fechaIso = fechaClaveIso(orden.fecha_iso || orden.fecha) || null;
  recepcionOrdenActual = { numero, fechaIso, items, estadoMap: new Map(), controlada: false };

  if (!usuarioActual) {
    est.textContent = 'Conectá Supabase para controlar entregas parciales de esta orden.';
    tbody.replaceChildren();
    if (histBox) histBox.replaceChildren();
    return;
  }
  if (!items.length) {
    est.textContent = 'Esperando listado de productos de la orden…';
    tbody.replaceChildren();
    return;
  }

  est.textContent = 'Consultando estado de entregas en Supabase…';
  try {
    const sb = await obtenerSupabase();
    const [rEst, rEnt] = await Promise.all([
      sb
        .from('compras_recepciones_estado')
        .select('codigo_producto, nombre_producto, cantidad_pedida, cantidad_recibida, cantidad_pendiente, estado, ultima_entrega_en')
        .eq('numero_orden', numero),
      sb
        .from('compras_recepciones_entregas')
        .select('fecha_entrega, codigo_producto, nombre_producto, cantidad_recibida, remito, registrado_por_nombre, creado_en')
        .eq('numero_orden', numero)
        .order('fecha_entrega', { ascending: false })
        .order('creado_en', { ascending: false })
        .limit(30),
    ]);

    if (rEst.error) {
      if (esErrorMigracion005(rEst.error)) {
        est.textContent = 'Falta ejecutar la migración 005_stock_fisico_y_recepciones.sql en Supabase SQL Editor para activar el control de llegadas por partes.';
        tbody.replaceChildren();
        if (histBox) histBox.replaceChildren();
        return;
      }
      throw rEst.error;
    }

    const estadoMap = new Map();
    for (const row of rEst.data || []) {
      estadoMap.set(normalizarCodBaseJs(row.codigo_producto), row);
    }
    const controlada = estadoMap.size > 0;
    recepcionOrdenActual = { numero, fechaIso, items, estadoMap, controlada };

    let totPed = 0;
    let totRec = 0;
    let totPend = 0;

    tbody.replaceChildren();
    for (const it of items) {
      const reg = estadoMap.get(it.codigo_producto);
      const ped = it.cantidad_pedida;
      const rec = reg ? Number(reg.cantidad_recibida || 0) : ped; // Si no está marcada en camino, se asume recibida 100%
      const pend = Math.max(0, Math.round((ped - rec) * 100) / 100);
      totPed += ped;
      totRec += rec;
      totPend += pend;

      const tr = tbody.insertRow();
      tr.insertCell().textContent = it.codigo_producto;
      const tdN = tr.insertCell();
      tdN.textContent = it.nombre_producto;
      tdN.style.fontWeight = '600';
      const tdP = tr.insertCell();
      tdP.className = 'num';
      tdP.textContent = fmtCant(ped);
      const tdR = tr.insertCell();
      tdR.className = 'num';
      tdR.style.color = '#15803d';
      tdR.style.fontWeight = '700';
      tdR.textContent = fmtCant(rec);
      const tdF = tr.insertCell();
      tdF.className = 'num';
      tdF.style.color = pend > 0 ? '#b45309' : '#5a7368';
      tdF.style.fontWeight = pend > 0 ? '700' : '400';
      tdF.textContent = pend > 0 ? fmtCant(pend) : '0';

      const tdIn = tr.insertCell();
      tdIn.className = 'num';
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.min = '0';
      inp.step = '1';
      inp.placeholder = pend > 0 ? `max ${fmtCant(pend)}` : '0';
      inp.dataset.codigo = it.codigo_producto;
      inp.style.width = '92px';
      inp.style.padding = '5px 8px';
      inp.style.textAlign = 'right';
      inp.style.borderRadius = '8px';
      inp.style.border = '1px solid #bfd3c8';
      tdIn.append(inp);
    }

    if (!controlada) {
      est.textContent = `Recibida 100% por defecto (${fmtCant(totPed)} u.). Si esta orden todavía está en camino o llegó por partes, apretá «⏳ Marcar toda en camino» y luego cargá lo que fue llegando.`;
    } else if (totPend > 0) {
      est.textContent = `⏳ Entrega parcial: recibidas ${fmtCant(totRec)} de ${fmtCant(totPed)} u. · Faltan recibir ${fmtCant(totPend)} u. (descontadas de tu Stock teórico (Local)).`;
    } else {
      est.textContent = `✅ Orden recibida completa (${fmtCant(totRec)} / ${fmtCant(totPed)} u.).`;
    }

    if (histBox) {
      const ents = rEnt.data || [];
      if (!ents.length) {
        histBox.textContent = '';
      } else {
        const itemsHtml = ents
          .map(
            (e) =>
              `<li><strong>${escaparHtml(fmtFechaArg(e.fecha_entrega))}</strong> · ${escaparHtml(e.codigo_producto)} (${escaparHtml(e.nombre_producto)}) · <strong>+${fmtCant(e.cantidad_recibida)} u.</strong>${e.remito ? ` · ${escaparHtml(e.remito)}` : ''}${e.registrado_por_nombre ? ` · <em>${escaparHtml(e.registrado_por_nombre)}</em>` : ''}</li>`
          )
          .join('');
        histBox.innerHTML = `<div style="font-weight:700;color:#123c2a;margin-bottom:4px;">Historial de entregas registradas (${ents.length}):</div><ul style="margin:0;padding-left:18px;line-height:1.55;">${itemsHtml}</ul>`;
      }
    }
  } catch (err) {
    est.textContent = 'Error consultando entregas: ' + (err?.message || err);
  }
}

async function marcarOrdenEnCamino() {
  const { numero, fechaIso, items } = recepcionOrdenActual;
  if (!usuarioActual || !numero || !items.length) return;
  try {
    const sb = await obtenerSupabase();
    const ahoraIso = new Date().toISOString();
    const rows = items.map((it) => ({
      numero_orden: numero,
      fecha_orden: fechaIso,
      codigo_producto: it.codigo_producto,
      nombre_producto: it.nombre_producto,
      cantidad_pedida: it.cantidad_pedida,
      cantidad_recibida: 0,
      estado: 'pendiente',
      actualizado_por: usuarioActual.id,
      actualizado_por_nombre: usuarioActual.nombre || usuarioActual.email || '',
      ultima_entrega_en: ahoraIso,
    }));
    const { error } = await sb
      .from('compras_recepciones_estado')
      .upsert(rows, { onConflict: 'numero_orden,codigo_producto' });
    if (error) throw error;
    cacheStock.ts = 0;
    mostrarMsg('mc-rec-msg', `Orden ${numero} marcada 100% en camino. Ahora cargá las unidades que ya llegaron y apretá «Guardar llegadas».`, 'ok');
    await cargarRecepcionOrdenCompra(compraModalActual?.orden, compraModalActual?.factDetallada);
    await cargarStockDesdeSupabase(true);
  } catch (err) {
    mostrarMsg('mc-rec-msg', 'No se pudo marcar en camino: ' + (err?.message || err), 'error');
  }
}

async function guardarLlegadasParcialesOrden() {
  const { numero, fechaIso, items, estadoMap, controlada } = recepcionOrdenActual;
  if (!usuarioActual || !numero || !items.length) return;
  const inputs = Array.from(el('mc-rec-body')?.querySelectorAll('input[data-codigo]') || []);
  const llegadas = [];
  for (const inp of inputs) {
    const q = Number(inp.value || 0);
    if (q > 0) llegadas.push({ codigo: inp.dataset.codigo, cantidad: q });
  }
  if (!llegadas.length) {
    mostrarMsg('mc-rec-msg', 'Ingresá al menos una cantidad en la columna «Llegaron hoy».', 'error');
    return;
  }

  const fechaEnt = el('mc-rec-fecha')?.value || hoyIsoLocal();
  const remito = (el('mc-rec-remito')?.value || '').trim();
  const quien = usuarioActual.nombre || usuarioActual.email || '';

  try {
    const sb = await obtenerSupabase();
    const ahoraIso = new Date().toISOString();
    const llegadaMap = new Map(llegadas.map((x) => [x.codigo, x.cantidad]));

    // Si la orden no estaba controlada aún y el usuario carga llegadas parciales, las líneas sin llegada quedan en 0 recibidas (en camino)
    const rowsEstado = items.map((it) => {
      const reg = estadoMap.get(it.codigo_producto);
      const prevRec = controlada ? Number(reg?.cantidad_recibida || 0) : 0;
      const suma = Number(llegadaMap.get(it.codigo_producto) || 0);
      const nuevaRec = Math.min(it.cantidad_pedida, Math.round((prevRec + suma) * 100) / 100);
      const est = nuevaRec >= it.cantidad_pedida - 0.001 ? 'completo' : nuevaRec > 0 ? 'parcial' : 'pendiente';
      return {
        numero_orden: numero,
        fecha_orden: fechaIso,
        codigo_producto: it.codigo_producto,
        nombre_producto: it.nombre_producto,
        cantidad_pedida: it.cantidad_pedida,
        cantidad_recibida: nuevaRec,
        estado: est,
        ultima_entrega_en: ahoraIso,
        actualizado_por: usuarioActual.id,
        actualizado_por_nombre: quien,
      };
    });

    const rowsEntregas = llegadas.map((l) => {
      const it = items.find((x) => x.codigo_producto === l.codigo);
      return {
        numero_orden: numero,
        codigo_producto: l.codigo,
        nombre_producto: it?.nombre_producto || l.codigo,
        cantidad_recibida: l.cantidad,
        fecha_entrega: fechaEnt,
        remito: remito || null,
        registrado_por: usuarioActual.id,
        registrado_por_nombre: quien,
      };
    });

    const { error: e1 } = await sb
      .from('compras_recepciones_estado')
      .upsert(rowsEstado, { onConflict: 'numero_orden,codigo_producto' });
    if (e1) throw e1;
    const { error: e2 } = await sb.from('compras_recepciones_entregas').insert(rowsEntregas);
    if (e2) throw e2;

    cacheStock.ts = 0;
    const totSum = llegadas.reduce((a, b) => a + b.cantidad, 0);
    mostrarMsg('mc-rec-msg', `✅ Registradas +${fmtCant(totSum)} u. recibidas el ${fmtFechaArg(fechaEnt)}. Tu Stock teórico del local ya se actualizó.`, 'ok');
    await cargarRecepcionOrdenCompra(compraModalActual?.orden, compraModalActual?.factDetallada);
    await cargarStockDesdeSupabase(true);
  } catch (err) {
    mostrarMsg('mc-rec-msg', 'Error guardando llegadas: ' + (err?.message || err), 'error');
  }
}

async function marcarOrdenRecibida100() {
  const { numero, fechaIso, items, estadoMap, controlada } = recepcionOrdenActual;
  if (!usuarioActual || !numero || !items.length) return;
  const fechaEnt = el('mc-rec-fecha')?.value || hoyIsoLocal();
  const remito = (el('mc-rec-remito')?.value || '').trim() || 'Recepción completa';
  const quien = usuarioActual.nombre || usuarioActual.email || '';

  try {
    const sb = await obtenerSupabase();
    const ahoraIso = new Date().toISOString();
    const rowsEstado = [];
    const rowsEntregas = [];

    for (const it of items) {
      const reg = estadoMap.get(it.codigo_producto);
      const prevRec = controlada ? Number(reg?.cantidad_recibida || 0) : it.cantidad_pedida;
      const falta = Math.max(0, Math.round((it.cantidad_pedida - prevRec) * 100) / 100);
      rowsEstado.push({
        numero_orden: numero,
        fecha_orden: fechaIso,
        codigo_producto: it.codigo_producto,
        nombre_producto: it.nombre_producto,
        cantidad_pedida: it.cantidad_pedida,
        cantidad_recibida: it.cantidad_pedida,
        estado: 'completo',
        ultima_entrega_en: ahoraIso,
        actualizado_por: usuarioActual.id,
        actualizado_por_nombre: quien,
      });
      if (falta > 0) {
        rowsEntregas.push({
          numero_orden: numero,
          codigo_producto: it.codigo_producto,
          nombre_producto: it.nombre_producto,
          cantidad_recibida: falta,
          fecha_entrega: fechaEnt,
          remito,
          registrado_por: usuarioActual.id,
          registrado_por_nombre: quien,
        });
      }
    }

    const { error: e1 } = await sb
      .from('compras_recepciones_estado')
      .upsert(rowsEstado, { onConflict: 'numero_orden,codigo_producto' });
    if (e1) throw e1;
    if (rowsEntregas.length) {
      const { error: e2 } = await sb.from('compras_recepciones_entregas').insert(rowsEntregas);
      if (e2) throw e2;
    }

    cacheStock.ts = 0;
    mostrarMsg('mc-rec-msg', `✅ Orden ${numero} marcada como recibida 100%.`, 'ok');
    await cargarRecepcionOrdenCompra(compraModalActual?.orden, compraModalActual?.factDetallada);
    await cargarStockDesdeSupabase(true);
  } catch (err) {
    mostrarMsg('mc-rec-msg', 'Error marcando orden completa: ' + (err?.message || err), 'error');
  }
}

// --- Modal Conteo Físico Real ---
function renderizarTablaConteoFisico() {
  const tbody = el('mcf-body');
  if (!tbody) return;
  const q = (el('mcf-buscar')?.value || '').trim().toLowerCase();
  const lista = cacheStockDatos.filter((p) => !q || `${p.codigo} ${p.nombre}`.toLowerCase().includes(q));
  tbody.replaceChildren();

  for (const p of lista) {
    const tr = tbody.insertRow();
    tr.insertCell().textContent = p.codigo;
    const tdN = tr.insertCell();
    tdN.textContent = p.nombre;
    tdN.style.fontWeight = '600';

    const tdDxn = tr.insertCell();
    tdDxn.className = 'num';
    tdDxn.textContent = fmtCant(p.stock_dxn);

    const tdCam = tr.insertCell();
    tdCam.className = 'num';
    tdCam.style.color = p.en_camino > 0 ? '#b45309' : '#94a3b8';
    tdCam.textContent = p.en_camino > 0 ? fmtCant(p.en_camino) : '0';

    const tdEsp = tr.insertCell();
    tdEsp.className = 'num';
    tdEsp.style.fontWeight = '700';
    tdEsp.style.color = '#0369a1';
    tdEsp.textContent = fmtCant(p.esperado_local);

    const tdIn = tr.insertCell();
    tdIn.className = 'num';
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.step = '1';
    inp.min = '0';
    inp.dataset.codigo = p.codigo;
    inp.dataset.original = p.stock_fisico != null ? String(p.stock_fisico) : '';
    inp.value = p.stock_fisico != null ? String(p.stock_fisico) : '';
    inp.placeholder = fmtCant(p.esperado_local);
    inp.style.width = '92px';
    inp.style.padding = '5px 8px';
    inp.style.textAlign = 'right';
    inp.style.borderRadius = '8px';
    inp.style.border = '1px solid #bfd3c8';
    tdIn.append(inp);

    const tdDif = tr.insertCell();
    tdDif.className = 'num';
    tdDif.style.fontWeight = '700';
    const pintarDif = () => {
      if (inp.value === '') {
        tdDif.textContent = '—';
        tdDif.style.color = '#94a3b8';
        return;
      }
      const dif = Math.round((Number(inp.value) - p.esperado_local) * 100) / 100;
      tdDif.textContent = Math.abs(dif) < 0.01 ? '✅ 0' : `${dif > 0 ? '+' : ''}${fmtCant(dif)}`;
      tdDif.style.color = Math.abs(dif) < 0.01 ? '#15803d' : '#b91c1c';
    };
    pintarDif();
    inp.addEventListener('input', pintarDif);

    const tdUlt = tr.insertCell();
    tdUlt.style.fontSize = '11.5px';
    tdUlt.style.color = '#5a7368';
    if (p.fecha_conteo_fisico) {
      const movNote = Math.abs(p.mov_post_conteo || 0) >= 0.01
        ? ` · Contado ${fmtCant(p.stock_fisico_contado)}, mov ${p.mov_post_conteo > 0 ? '+' : ''}${fmtCant(p.mov_post_conteo)}`
        : '';
      tdUlt.textContent = `${fmtFechaArg(p.fecha_conteo_fisico)}${p.contado_por_nombre ? ` · ${p.contado_por_nombre}` : ''}${movNote}`;
    } else {
      tdUlt.textContent = 'Sin conteo aún';
    }
  }
}

async function abrirModalConteoFisico(filtroCodigo = '') {
  const modal = el('modal-conteo-fisico');
  if (!modal) return;
  mostrarMsg('mcf-msg', '');
  if (!cacheStockDatos.length) await cargarStockDesdeSupabase(true);
  if (el('mcf-buscar')) el('mcf-buscar').value = filtroCodigo || '';
  if (el('mcf-obs')) el('mcf-obs').value = '';
  if (!esquemaFisicoListo) {
    mostrarMsg('mcf-msg', 'Falta ejecutar la migración 005_stock_fisico_y_recepciones.sql en tu Supabase SQL Editor para guardar conteos físicos.', 'error');
  }
  renderizarTablaConteoFisico();
  modal.hidden = false;
  window.__dxnTraerAlFrente?.(modal);
}

async function guardarConteoFisico() {
  if (!usuarioActual) {
    mostrarMsg('mcf-msg', 'Conectá Supabase primero.', 'error');
    return;
  }
  const inputs = Array.from(el('mcf-body')?.querySelectorAll('input[data-codigo]') || []);
  const cambios = [];
  for (const inp of inputs) {
    if (inp.value === '' || inp.value === inp.dataset.original) continue;
    const p = cacheStockDatos.find((x) => x.codigo === inp.dataset.codigo);
    if (!p) continue;
    const fis = Number(inp.value);
    if (!Number.isFinite(fis) || fis < 0) continue;
    cambios.push({ p, fis, dif: Math.round((fis - p.esperado_local) * 100) / 100 });
  }
  if (!cambios.length) {
    mostrarMsg('mcf-msg', 'No modificaste ningún valor de stock físico.', 'info');
    return;
  }

  const btn = el('mcf-btn-guardar');
  if (btn) btn.disabled = true;
  const obs = (el('mcf-obs')?.value || '').trim();
  const quien = usuarioActual.nombre || usuarioActual.email || '';
  const ahoraIso = new Date().toISOString();

  try {
    const sb = await obtenerSupabase();
    for (const c of cambios) {
      const { error } = await sb
        .from('productos')
        .update({
          stock_fisico: c.fis,
          fecha_conteo_fisico: ahoraIso,
          contado_por_nombre: quien,
          observacion_conteo: obs || null,
        })
        .eq('codigo', c.p.codigo);
      if (error) throw error;
    }

    const histRows = cambios.map((c) => ({
      producto_codigo: c.p.codigo,
      producto_nombre: c.p.nombre,
      stock_dxn: c.p.stock_dxn,
      pendiente_recibir: c.p.en_camino,
      stock_esperado_local: c.p.esperado_local,
      stock_fisico: c.fis,
      diferencia: c.dif,
      observaciones: obs || null,
      registrado_por: usuarioActual.id,
      registrado_por_nombre: quien,
    }));
    const { error: eHist } = await sb.from('stock_conteos_fisicos').insert(histRows);
    if (eHist) throw eHist;

    cacheStock.ts = 0;
    await cargarStockDesdeSupabase(true);
    renderizarTablaConteoFisico();
    if (kardexActual?.data && !el('modal-kardex')?.hidden) {
      renderizarKardexModal(kardexActual.data, kardexActual.pedidoDestacado);
    }
    mostrarMsg('mcf-msg', `✅ Conteo físico guardado para ${cambios.length} producto(s).`, 'ok');
  } catch (err) {
    mostrarMsg('mcf-msg', 'Error guardando conteo físico: ' + (err?.message || err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// --- Modal Pendientes de Recibir (Compras en camino) ---
async function abrirModalPendientesRecibir() {
  const modal = el('modal-pendientes-recibir');
  const cont = el('mpr-contenido');
  const kpis = el('mpr-kpis');
  if (!modal || !cont) return;

  mostrarMsg('mpr-msg', '');
  cont.innerHTML = '<p style="color:#5a7368;font-size:13px;">Consultando órdenes con mercadería pendiente de recibir…</p>';
  if (kpis) kpis.replaceChildren();
  modal.hidden = false;
  window.__dxnTraerAlFrente?.(modal);

  if (!usuarioActual) {
    cont.innerHTML = '<p style="color:#5a7368;font-size:13px;">Conectá Supabase para consultar tus compras pendientes de recibir.</p>';
    return;
  }

  try {
    const sb = await obtenerSupabase();
    const { data, error } = await sb
      .from('compras_recepciones_estado')
      .select('numero_orden, fecha_orden, codigo_producto, nombre_producto, cantidad_pedida, cantidad_recibida, cantidad_pendiente, estado')
      .gt('cantidad_pendiente', 0)
      .order('fecha_orden', { ascending: false })
      .order('numero_orden', { ascending: false });

    if (error) {
      if (esErrorMigracion005(error)) {
        mostrarMsg('mpr-msg', 'Falta ejecutar la migración 005_stock_fisico_y_recepciones.sql en tu Supabase SQL Editor.', 'error');
        cont.replaceChildren();
        return;
      }
      throw error;
    }

    const filas = data || [];
    const grupos = new Map();
    let totUnid = 0;
    for (const r of filas) {
      totUnid += Number(r.cantidad_pendiente || 0);
      if (!grupos.has(r.numero_orden)) {
        grupos.set(r.numero_orden, { numero_orden: r.numero_orden, fecha_orden: r.fecha_orden, items: [] });
      }
      grupos.get(r.numero_orden).items.push(r);
    }

    if (kpis) {
      for (const [etq, val] of [
        ['Órdenes en camino', String(grupos.size)],
        ['Líneas pendientes', String(filas.length)],
        ['Total unidades en camino', `${fmtCant(totUnid)} u.`],
      ]) {
        const div = document.createElement('div');
        div.className = 'kpi';
        div.innerHTML = `<span>${etq}</span><strong class="badge-num">${val}</strong>`;
        kpis.append(div);
      }
    }

    cont.replaceChildren();
    if (!grupos.size) {
      cont.innerHTML =
        '<div class="estado" style="background:#f0f7f4;border-color:#b7d8c7;">✅ No tenés unidades pendientes de recibir. Cuando hagas una compra nueva que llegue por partes, abrila en <strong>Compras</strong> y marcá <strong>«⏳ Marcar toda en camino»</strong> o cargá lo que fue llegando.</div>';
      return;
    }

    for (const g of grupos.values()) {
      const det = document.createElement('details');
      det.className = 'kardex-lote';
      det.open = true;
      const totOrd = g.items.reduce((a, b) => a + Number(b.cantidad_pendiente || 0), 0);

      const sum = document.createElement('summary');
      sum.innerHTML = `<div><strong>${escaparHtml(g.numero_orden)}</strong> · ${escaparHtml(fmtFechaArg(g.fecha_orden))}</div><div style="display:flex;gap:8px;align-items:center;"><span class="pill-est" data-estado="esperando">Faltan ${fmtCant(totOrd)} u.</span></div>`;
      det.append(sum);

      const body = document.createElement('div');
      body.className = 'kardex-lote-body';

      const tbl = document.createElement('table');
      tbl.className = 'factura-tabla';
      tbl.innerHTML =
        '<thead><tr><th>Código</th><th>Producto</th><th class="num">Pedido</th><th class="num">Recibido</th><th class="num">Pendiente</th><th class="num">Recibir ahora</th></tr></thead><tbody></tbody>';
      const tb = tbl.querySelector('tbody');

      for (const it of g.items) {
        const tr = tb.insertRow();
        tr.insertCell().textContent = it.codigo_producto;
        const tdN = tr.insertCell();
        tdN.textContent = it.nombre_producto;
        tdN.style.fontWeight = '600';
        const tdP = tr.insertCell(); tdP.className = 'num'; tdP.textContent = fmtCant(it.cantidad_pedida);
        const tdR = tr.insertCell(); tdR.className = 'num'; tdR.textContent = fmtCant(it.cantidad_recibida);
        const tdF = tr.insertCell(); tdF.className = 'num'; tdF.style.fontWeight = '700'; tdF.style.color = '#b45309'; tdF.textContent = fmtCant(it.cantidad_pendiente);

        const tdAcc = tr.insertCell();
        tdAcc.className = 'num';
        const wrap = document.createElement('div');
        wrap.style.display = 'inline-flex';
        wrap.style.gap = '6px';
        wrap.style.alignItems = 'center';
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.min = '1';
        inp.max = String(it.cantidad_pendiente);
        inp.value = String(it.cantidad_pendiente);
        inp.style.width = '68px';
        inp.style.padding = '4px 6px';
        inp.style.textAlign = 'right';
        inp.style.border = '1px solid #bfd3c8';
        inp.style.borderRadius = '8px';
        const btnOk = document.createElement('button');
        btnOk.type = 'button';
        btnOk.textContent = '+ Recibir';
        btnOk.style.padding = '4px 10px';
        btnOk.style.fontSize = '12px';
        btnOk.addEventListener('click', async () => {
          const q = Number(inp.value || 0);
          if (q <= 0) return;
          btnOk.disabled = true;
          try {
            const nuevaRec = Math.min(Number(it.cantidad_pedida), Math.round((Number(it.cantidad_recibida) + q) * 100) / 100);
            const est = nuevaRec >= Number(it.cantidad_pedida) - 0.001 ? 'completo' : 'parcial';
            const quien = usuarioActual.nombre || usuarioActual.email || '';
            const { error: e1 } = await sb
              .from('compras_recepciones_estado')
              .update({
                cantidad_recibida: nuevaRec,
                estado: est,
                ultima_entrega_en: new Date().toISOString(),
                actualizado_por: usuarioActual.id,
                actualizado_por_nombre: quien,
              })
              .eq('numero_orden', it.numero_orden)
              .eq('codigo_producto', it.codigo_producto);
            if (e1) throw e1;
            await sb.from('compras_recepciones_entregas').insert({
              numero_orden: it.numero_orden,
              codigo_producto: it.codigo_producto,
              nombre_producto: it.nombre_producto,
              cantidad_recibida: q,
              fecha_entrega: hoyIsoLocal(),
              remito: 'Recepción desde Pendientes',
              registrado_por: usuarioActual.id,
              registrado_por_nombre: quien,
            });
            cacheStock.ts = 0;
            await cargarStockDesdeSupabase(true);
            await abrirModalPendientesRecibir();
          } catch (err) {
            mostrarMsg('mpr-msg', 'Error registrando llegada: ' + (err?.message || err), 'error');
            btnOk.disabled = false;
          }
        });
        wrap.append(inp, btnOk);
        tdAcc.append(wrap);
      }

      body.append(tbl);
      det.append(body);
      cont.append(det);
    }
  } catch (err) {
    mostrarMsg('mpr-msg', 'Error leyendo pendientes de recibir: ' + (err?.message || err), 'error');
    cont.replaceChildren();
  }
}

// ===========================================================================
// MÓDULO IOC (SUPABASE-FIRST: 540 PAQUETES IOC REALES AR014-RS...)
// ===========================================================================

const COLS_IOC = ['Fecha', 'Nº Paquete IOC', 'Código socio', 'Socio', 'Cant.', 'PV', 'Importe'];
let cacheIoc = { ts: 0, clave: '', filas: [], total: 0, offset: 0 };

async function cargarIocDesdeSupabase({ append = false, forzar = false } = {}) {
  const api = window.__dxnPanel;
  if (!api) return;
  if (!usuarioActual) {
    api.setInformeTabla(null, 'Conectá tu cuenta de Supabase para ver tus Paquetes IOC guardados.');
    return;
  }
  const q = (api.getBuscarGeneral?.() || '').trim();
  const clave = `ioc|${q.toLowerCase()}`;
  const offset = append ? cacheIoc.offset : 0;

  if (!append && !forzar && cacheIoc.clave === clave && cacheIoc.filas.length && Date.now() - cacheIoc.ts < CACHE_TTL_MS) {
    api.setInformeTabla(
      { columnas: COLS_IOC, filas: cacheIoc.filas },
      `Mostrando ${cacheIoc.filas.length.toLocaleString('es-AR')} de ${cacheIoc.total.toLocaleString('es-AR')} Paquetes IOC reales (caché local)`
    );
    actualizarBarraPaginacionVentas(cacheIoc.filas.length, cacheIoc.total);
    return;
  }

  const btnMas = el('btn-ventas-mas');
  if (btnMas) btnMas.disabled = true;
  if (!append) api.setInformeTabla(null, q ? `Buscando "${q}" en Paquetes IOC…` : 'Cargando Paquetes IOC desde Supabase…');

  try {
    const sb = await obtenerSupabase();
    const t0 = performance.now();
    let query = sb
      .from('ventas_transacciones')
      .select('fecha_venta, numero_transaccion, codigo_socio, nombre_socio, cantidad, pv, importe', { count: 'exact' })
      .like('transaccion_uid', 'AR014-RS%')
      .order('fecha_venta', { ascending: false })
      .order('numero_transaccion', { ascending: false });

    if (q) {
      const esc = q.replace(/[,()]/g, ' ').trim();
      query = query.or(`nombre_socio.ilike.%${esc}%,codigo_socio.ilike.%${esc}%,numero_transaccion.ilike.%${esc}%`);
    }

    const { data, count, error } = await query.range(offset, offset + PAGE_SIZE_LAZY - 1);
    if (error) throw error;

    const filas = (data || []).map((v) => [
      fmtFechaArg(v.fecha_venta),
      v.numero_transaccion || '',
      v.codigo_socio || '',
      v.nombre_socio || '',
      v.cantidad != null ? fmtCant(v.cantidad) : '—',
      fmtNum(v.pv),
      fmtNum(v.importe),
    ]);

    const total = count ?? (offset + filas.length);
    const acumuladas = append ? [...cacheIoc.filas, ...filas] : filas;
    cacheIoc = { ts: Date.now(), clave, filas: acumuladas, total, offset: offset + filas.length };

    const ms = ((performance.now() - t0) / 1000).toFixed(2);
    api.setInformeTabla(
      { columnas: COLS_IOC, filas },
      acumuladas.length
        ? `Mostrando ${acumuladas.length.toLocaleString('es-AR')} de ${total.toLocaleString('es-AR')} Paquetes IOC reales · ${ms} s (hacé clic en cualquiera para ver el comprobante)`
        : (q ? `Sin Paquetes IOC que coincidan con "${q}".` : 'No hay Paquetes IOC guardados todavía en Supabase.'),
      { append }
    );
    actualizarBarraPaginacionVentas(acumuladas.length, total);
  } catch (err) {
    api.setInformeTabla(null, 'Error leyendo Paquetes IOC en Supabase: ' + (err?.message || err));
  } finally {
    if (btnMas) btnMas.disabled = false;
  }
}

// ===========================================================================
// DASHBOARD EJECUTIVO INTERACTIVO (CRUCE PRODUCTO <-> SOCIO + SVG MODERNO)
// ===========================================================================

let dashboardPeriodoActual = '30d';
let dashboardFiltroProd = '';
let dashboardFiltroSoc = '';
let dashboardMetrica = 'unidades'; // 'unidades' | 'ventas'
let dashboardTipoGraf = 'area';  // 'area' | 'barras'
let dashboardCache = { periodo: '', prod: '', soc: '', ts: 0, local: null, montoTotal: null };

const DASH_MESES_NOMBRE = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

function rangoFechasPeriodoDash(periodo) {
  const p = String(periodo || '').trim();
  const hoy = new Date();
  if (p === '30d') {
    const d = new Date(hoy);
    d.setDate(d.getDate() - 29);
    return { desde: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, hasta: '' };
  }
  if (p === '90d') {
    const d = new Date(hoy);
    d.setDate(d.getDate() - 89);
    return { desde: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, hasta: '' };
  }
  const mYm = p.match(/^(\d{4})-(\d{2})$/);
  if (mYm) {
    const yr = Number(mYm[1]);
    const mo = Number(mYm[2]);
    const ultimoDia = new Date(yr, mo, 0).getDate();
    return {
      desde: `${yr}-${String(mo).padStart(2, '0')}-01`,
      hasta: `${yr}-${String(mo).padStart(2, '0')}-${String(ultimoDia).padStart(2, '0')}`,
    };
  }
  const mY = p.match(/^(\d{4})$/);
  if (mY) {
    return { desde: `${mY[1]}-01-01`, hasta: `${mY[1]}-12-31` };
  }
  return { desde: '', hasta: '' };
}

function etiquetaPeriodoDash(periodo, gran) {
  const p = String(periodo || '').trim();
  const mYm = p.match(/^(\d{4})-(\d{2})$/);
  if (mYm) {
    const nom = DASH_MESES_NOMBRE[Number(mYm[2]) - 1] || mYm[2];
    return `diaria (${nom} ${mYm[1]})`;
  }
  const mY = p.match(/^(\d{4})$/);
  if (mY) return `mensual (Año ${mY[1]})`;
  if (gran === 'dia') return 'diaria (últimos 30 días)';
  if (gran === 'semana') return 'semanal (últimos 90 días)';
  return 'mensual (2025–2026)';
}

function actualizarTabsDashUI() {
  for (const p of ['30d', '90d', '2026', 'todo']) {
    const b = el(`dash-per-${p}`);
    if (b) b.setAttribute('aria-selected', p === dashboardPeriodoActual ? 'true' : 'false');
  }
  const selMes = el('dash-sel-mes');
  const selAnio = el('dash-sel-anio');
  const pStr = String(dashboardPeriodoActual || '');
  const mYm = pStr.match(/^(\d{4})-(\d{2})$/);
  const mY = pStr.match(/^(\d{4})$/);
  if (selMes) {
    selMes.value = mYm ? mYm[2] : '';
    selMes.dataset.activo = mYm ? 'true' : 'false';
  }
  if (selAnio) {
    if (mYm) selAnio.value = mYm[1];
    else if (mY) selAnio.value = mY[1];
    selAnio.dataset.activo = (mYm || (mY && mY[1] !== '2026')) ? 'true' : 'false';
  }
  if (el('dash-met-unid')) el('dash-met-unid').setAttribute('aria-selected', dashboardMetrica === 'unidades' ? 'true' : 'false');
  if (el('dash-met-vent')) el('dash-met-vent').setAttribute('aria-selected', dashboardMetrica === 'ventas' ? 'true' : 'false');
  if (el('dash-tipo-bar')) el('dash-tipo-bar').setAttribute('aria-selected', dashboardTipoGraf === 'barras' ? 'true' : 'false');
  if (el('dash-tipo-area')) el('dash-tipo-area').setAttribute('aria-selected', dashboardTipoGraf === 'area' ? 'true' : 'false');
}

function renderizarChipsFiltrosDash(localData) {
  const box = el('dash-filtros-activos');
  if (!box) return;
  box.replaceChildren();
  if (!dashboardFiltroProd && !dashboardFiltroSoc) {
    box.hidden = true;
    return;
  }
  box.hidden = false;

  const lbl = document.createElement('span');
  lbl.style.fontSize = '12px';
  lbl.style.fontWeight = '700';
  lbl.style.color = '#3b574b';
  lbl.textContent = 'Filtros activos:';
  box.append(lbl);

  if (dashboardFiltroProd) {
    const pNom = localData?.filtro_producto_nombre || dashboardFiltroProd;
    const chip = document.createElement('span');
    chip.className = 'dash-chip dash-chip-prod';
    chip.innerHTML = `📦 ${escaparHtml(dashboardFiltroProd)} — ${escaparHtml(pNom)}`;
    const xBtn = document.createElement('button');
    xBtn.type = 'button';
    xBtn.title = 'Quitar filtro de producto';
    xBtn.textContent = '✕';
    xBtn.addEventListener('click', () => {
      dashboardFiltroProd = '';
      cargarDashboard(dashboardPeriodoActual, true);
    });
    chip.append(xBtn);
    box.append(chip);

    const kBtn = document.createElement('button');
    kBtn.type = 'button';
    kBtn.className = 'dash-mini-btn';
    kBtn.textContent = '📋 Abrir Kardex';
    kBtn.addEventListener('click', () => window.__dxnAbrirKardexProducto?.(dashboardFiltroProd, pNom));
    box.append(kBtn);
  }

  if (dashboardFiltroSoc) {
    const sNom = localData?.filtro_socio_nombre || dashboardFiltroSoc;
    const chip = document.createElement('span');
    chip.className = 'dash-chip dash-chip-soc';
    chip.innerHTML = `👤 ${escaparHtml(sNom)} (${escaparHtml(dashboardFiltroSoc)})`;
    const xBtn = document.createElement('button');
    xBtn.type = 'button';
    xBtn.title = 'Quitar filtro de socio';
    xBtn.textContent = '✕';
    xBtn.addEventListener('click', () => {
      dashboardFiltroSoc = '';
      cargarDashboard(dashboardPeriodoActual, true);
    });
    chip.append(xBtn);
    box.append(chip);

    const fBtn = document.createElement('button');
    fBtn.type = 'button';
    fBtn.className = 'dash-mini-btn';
    fBtn.textContent = '👤 Ver ficha';
    fBtn.addEventListener('click', () => abrirSocioPorCodigoDirecto(dashboardFiltroSoc, sNom));
    box.append(fBtn);
  }

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'dash-mini-btn';
  clearBtn.style.marginLeft = 'auto';
  clearBtn.textContent = 'Limpiar todo';
  clearBtn.addEventListener('click', () => {
    dashboardFiltroProd = '';
    dashboardFiltroSoc = '';
    cargarDashboard(dashboardPeriodoActual, true);
  });
  box.append(clearBtn);
}

function renderizarGraficoModernoSVG() {
  const cont = el('dash-chart');
  const tip = el('dash-tooltip');
  const wrap = el('dash-chart-wrap');
  const localData = dashboardCache.local;
  if (!cont) return;
  cont.replaceChildren();
  if (tip) tip.hidden = true;

  const serie = localData?.serie || [];
  const gran = localData?.granularidad || 'mes';
  const granTxt = etiquetaPeriodoDash(dashboardPeriodoActual, gran);
  const metTxt = dashboardMetrica === 'unidades' ? 'Unidades' : 'Ventas';
  const scope = [
    dashboardFiltroProd ? `📦 ${dashboardFiltroProd}` : '',
    dashboardFiltroSoc ? `👤 ${localData?.filtro_socio_nombre || dashboardFiltroSoc}` : '',
  ].filter(Boolean).join(' · ');
  if (el('dash-chart-titulo')) {
    el('dash-chart-titulo').textContent = `Evolución ${granTxt} · ${metTxt}${scope ? ` · ${scope}` : ''}`;
  }

  if (!serie.length) {
    cont.innerHTML = '<div style="color:#64748b;font-size:13px;padding:34px 12px;text-align:center;">Sin movimientos en este período para los filtros seleccionados.</div>';
    return;
  }

  const getTot = (b) => (dashboardMetrica === 'unidades' ? Number(b.unidades || 0) : Number(b.ventas || 0));
  const getCb = (b) => (dashboardMetrica === 'unidades' ? Number(b.unidades_cb || 0) : Number(b.ventas_cb || 0));
  const getIoc = (b) => (dashboardMetrica === 'unidades' ? Number(b.unidades_ioc || 0) : Number(b.ventas_ioc || 0));

  const W = Math.max(640, (wrap?.clientWidth || 760));
  const H = 245;
  const padL = 46;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const maxVal = Math.max(1, ...serie.map(getTot));
  const niceMax = maxVal <= 5 ? Math.ceil(maxVal) : Math.ceil(maxVal * 1.12);
  const yOf = (v) => padT + innerH - (v / niceMax) * innerH;

  const n = serie.length;
  const slotW = innerW / n;
  const stepLabel = n > 24 ? Math.ceil(n / 10) : n > 14 ? 2 : 1;

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'dash-svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

  const esCoral = document.body.dataset.theme !== 'emerald';
  const pal = esCoral
    ? {
        barCbTop: '#ff7c2e',
        barCbBot: '#ff631e',
        barIocTop: '#ef3038',
        barIocBot: '#b20032',
        barTrack: '#f8e9e4',
        areaMain: '#ff631e',
        areaSec: '#b20032',
        strokeMain: '#ff631e',
        strokeSec: '#b20032',
        hoverFill: 'rgba(255, 99, 30, 0.09)',
        tipCb: '#ff9d66',
        tipIoc: '#ff7a8a',
      }
    : {
        barCbTop: '#10b981',
        barCbBot: '#059669',
        barIocTop: '#a855f7',
        barIocBot: '#7c3aed',
        barTrack: null,
        areaMain: '#10b981',
        areaSec: '#8b5cf6',
        strokeMain: '#059669',
        strokeSec: '#8b5cf6',
        hoverFill: 'rgba(16, 185, 129, 0.08)',
        tipCb: '#6ee7b7',
        tipIoc: '#d8b4fe',
      };

  // Defs: theme-aware gradients
  const defs = document.createElementNS(ns, 'defs');
  defs.innerHTML = `
    <linearGradient id="gBarCb" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.barCbTop}"/>
      <stop offset="100%" stop-color="${pal.barCbBot}"/>
    </linearGradient>
    <linearGradient id="gBarIoc" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.barIocTop}"/>
      <stop offset="100%" stop-color="${pal.barIocBot}"/>
    </linearGradient>
    <linearGradient id="gAreaTot" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.areaMain}" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="${pal.areaMain}" stop-opacity="0.01"/>
    </linearGradient>
    <linearGradient id="gAreaIoc" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${pal.areaSec}" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="${pal.areaSec}" stop-opacity="0.01"/>
    </linearGradient>
  `;
  svg.append(defs);

  // Horizontal dashed gridlines & Y ticks
  for (let i = 0; i <= 4; i++) {
    const val = Math.round((niceMax * i) / 4);
    const y = yOf(val);
    const ln = document.createElementNS(ns, 'line');
    ln.setAttribute('x1', String(padL));
    ln.setAttribute('x2', String(W - padR));
    ln.setAttribute('y1', y.toFixed(1));
    ln.setAttribute('y2', y.toFixed(1));
    ln.setAttribute('stroke', i === 0 ? '#cbd5e1' : '#e8efeb');
    ln.setAttribute('stroke-dasharray', i === 0 ? '' : '4 4');
    svg.append(ln);

    const tx = document.createElementNS(ns, 'text');
    tx.setAttribute('x', String(padL - 8));
    tx.setAttribute('y', (y + 3.5).toFixed(1));
    tx.setAttribute('text-anchor', 'end');
    tx.setAttribute('font-size', '10.5');
    tx.setAttribute('fill', '#64748b');
    tx.textContent = val.toLocaleString('es-AR');
    svg.append(tx);
  }

  const pts = serie.map((b, i) => ({
    b,
    x: padL + slotW * i + slotW / 2,
    tot: getTot(b),
    cb: getCb(b),
    ioc: getIoc(b),
  }));

  if (dashboardTipoGraf === 'area') {
    const smoothPath = (coords) => {
      if (!coords.length) return '';
      if (coords.length === 1) return `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
      let d = `M ${coords[0].x.toFixed(1)} ${coords[0].y.toFixed(1)}`;
      for (let i = 1; i < coords.length; i++) {
        const p0 = coords[i - 1];
        const p1 = coords[i];
        const cx = ((p0.x + p1.x) / 2).toFixed(1);
        d += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
      }
      return d;
    };

    const totCoords = pts.map((p) => ({ x: p.x, y: yOf(p.tot) }));
    const iocCoords = pts.map((p) => ({ x: p.x, y: yOf(p.ioc) }));
    const baseLine = yOf(0).toFixed(1);

    // Total area fill
    const pTotLine = smoothPath(totCoords);
    const areaTot = document.createElementNS(ns, 'path');
    areaTot.setAttribute('d', `${pTotLine} L ${totCoords[totCoords.length - 1].x.toFixed(1)} ${baseLine} L ${totCoords[0].x.toFixed(1)} ${baseLine} Z`);
    areaTot.setAttribute('fill', 'url(#gAreaTot)');
    svg.append(areaTot);

    const strokeTot = document.createElementNS(ns, 'path');
    strokeTot.setAttribute('d', pTotLine);
    strokeTot.setAttribute('fill', 'none');
    strokeTot.setAttribute('stroke', pal.strokeMain);
    strokeTot.setAttribute('stroke-width', '2.6');
    strokeTot.setAttribute('stroke-linecap', 'round');
    svg.append(strokeTot);

    // IOC area overlay if any IOC > 0
    if (pts.some((p) => p.ioc > 0)) {
      const pIocLine = smoothPath(iocCoords);
      const areaIoc = document.createElementNS(ns, 'path');
      areaIoc.setAttribute('d', `${pIocLine} L ${iocCoords[iocCoords.length - 1].x.toFixed(1)} ${baseLine} L ${iocCoords[0].x.toFixed(1)} ${baseLine} Z`);
      areaIoc.setAttribute('fill', 'url(#gAreaIoc)');
      svg.append(areaIoc);

      const strokeIoc = document.createElementNS(ns, 'path');
      strokeIoc.setAttribute('d', pIocLine);
      strokeIoc.setAttribute('fill', 'none');
      strokeIoc.setAttribute('stroke', pal.strokeSec);
      strokeIoc.setAttribute('stroke-width', '2');
      strokeIoc.setAttribute('stroke-dasharray', '4 3');
      svg.append(strokeIoc);
    }

    // Data points
    for (const p of pts) {
      if (p.tot <= 0 && n > 18) continue;
      const c = document.createElementNS(ns, 'circle');
      c.setAttribute('cx', p.x.toFixed(1));
      c.setAttribute('cy', yOf(p.tot).toFixed(1));
      c.setAttribute('r', p.tot > 0 ? '3.6' : '2.0');
      c.setAttribute('fill', '#fff');
      c.setAttribute('stroke', pal.strokeMain);
      c.setAttribute('stroke-width', '2.2');
      svg.append(c);
    }
  } else {
    // Modern rounded stacked gradient bars (with capsule tracks in Sage Gold!)
    const barW = Math.min(34, Math.max(6, slotW * 0.62));
    for (const p of pts) {
      const x0 = p.x - barW / 2;
      const yBase = yOf(0);
      const hCb = (p.cb / niceMax) * innerH;
      const hIoc = (p.ioc / niceMax) * innerH;
      if (pal.barTrack) {
        const track = document.createElementNS(ns, 'rect');
        track.setAttribute('x', x0.toFixed(1));
        track.setAttribute('y', String(padT));
        track.setAttribute('width', barW.toFixed(1));
        track.setAttribute('height', String(innerH));
        track.setAttribute('rx', '6');
        track.setAttribute('fill', pal.barTrack);
        svg.append(track);
      }

      if (hCb > 0.5) {
        const rCb = document.createElementNS(ns, 'rect');
        rCb.setAttribute('x', x0.toFixed(1));
        rCb.setAttribute('y', (yBase - hCb).toFixed(1));
        rCb.setAttribute('width', barW.toFixed(1));
        rCb.setAttribute('height', hCb.toFixed(1));
        rCb.setAttribute('rx', hIoc > 0.5 ? '2' : '5');
        rCb.setAttribute('fill', 'url(#gBarCb)');
        svg.append(rCb);
      }
      if (hIoc > 0.5) {
        const rIoc = document.createElementNS(ns, 'rect');
        rIoc.setAttribute('x', x0.toFixed(1));
        rIoc.setAttribute('y', (yBase - hCb - hIoc).toFixed(1));
        rIoc.setAttribute('width', barW.toFixed(1));
        rIoc.setAttribute('height', hIoc.toFixed(1));
        rIoc.setAttribute('rx', '5');
        rIoc.setAttribute('fill', 'url(#gBarIoc)');
        svg.append(rIoc);
      }
      if (p.tot > 0 && n <= 16) {
        const tv = document.createElementNS(ns, 'text');
        tv.setAttribute('x', p.x.toFixed(1));
        tv.setAttribute('y', (yBase - hCb - hIoc - 5).toFixed(1));
        tv.setAttribute('text-anchor', 'middle');
        tv.setAttribute('font-size', '10.5');
        tv.setAttribute('font-weight', '700');
        tv.setAttribute('fill', '#0f2920');
        tv.textContent = fmtCant(p.tot);
        svg.append(tv);
      }
    }
  }

  // X-axis labels + interactive hover bands
  const hoverLine = document.createElementNS(ns, 'rect');
  hoverLine.setAttribute('y', String(padT));
  hoverLine.setAttribute('height', String(innerH));
  hoverLine.setAttribute('fill', pal.hoverFill);
  hoverLine.setAttribute('rx', '6');
  hoverLine.setAttribute('visibility', 'hidden');
  svg.insertBefore(hoverLine, svg.children[1]);

  pts.forEach((p, i) => {
    if (i % stepLabel === 0 || i === n - 1) {
      const tx = document.createElementNS(ns, 'text');
      tx.setAttribute('x', p.x.toFixed(1));
      tx.setAttribute('y', String(H - 10));
      tx.setAttribute('text-anchor', 'middle');
      tx.setAttribute('font-size', '10.5');
      tx.setAttribute('fill', '#64748b');
      tx.textContent = p.b.etiqueta;
      svg.append(tx);
    }

    const hit = document.createElementNS(ns, 'rect');
    hit.setAttribute('x', (padL + slotW * i).toFixed(1));
    hit.setAttribute('y', String(padT));
    hit.setAttribute('width', slotW.toFixed(1));
    hit.setAttribute('height', String(innerH));
    hit.setAttribute('fill', 'transparent');
    hit.style.cursor = 'crosshair';
    hit.addEventListener('mouseenter', () => {
      hoverLine.setAttribute('x', (padL + slotW * i).toFixed(1));
      hoverLine.setAttribute('width', slotW.toFixed(1));
      hoverLine.setAttribute('visibility', 'visible');
      if (tip) {
        const suf = dashboardMetrica === 'unidades' ? ' u.' : ' ventas';
        tip.innerHTML = `
          <div style="font-weight:700;margin-bottom:4px;color:#fff;">${escaparHtml(p.b.tooltip || p.b.etiqueta)}</div>
          <div>Total: <strong>${fmtCant(p.tot)}${suf}</strong></div>
          <div style="color:${pal.tipCb};">● Cash Bill: <strong>${fmtCant(p.cb)}${suf}</strong></div>
          <div style="color:${pal.tipIoc};">● Paquetes IOC: <strong>${fmtCant(p.ioc)}${suf}</strong></div>
          ${dashboardMetrica === 'unidades' ? `<div style="color:#94a3b8;font-size:11px;margin-top:3px;">(${p.b.ventas} comprobantes)</div>` : `<div style="color:#94a3b8;font-size:11px;margin-top:3px;">(${fmtCant(p.b.unidades)} unidades)</div>`}
        `;
        tip.hidden = false;
        const pctX = (p.x / W) * 100;
        tip.style.left = pctX > 68 ? `calc(${pctX}% - 185px)` : `calc(${pctX}% + 12px)`;
        tip.style.top = '10px';
      }
    });
    svg.append(hit);
  });

  svg.addEventListener('mouseleave', () => {
    hoverLine.setAttribute('visibility', 'hidden');
    if (tip) tip.hidden = true;
  });

  cont.append(svg);
}

async function renderizarRankingCompradoresDashboard() {
  const tbody = el('dash-top-compradores');
  const sel = el('dash-orden-compradores');
  const thExtra = el('dash-col-extra-th');
  const thMain = el('dash-col-main-th');
  const tit = el('dash-soc-titulo');
  if (!tbody) return;

  const localData = dashboardCache.local;
  const hayFiltroProd = Boolean(dashboardFiltroProd);
  if (tit) {
    tit.textContent = hayFiltroProd
      ? `Quién compró más ${dashboardFiltroProd}${localData?.filtro_producto_nombre ? ` (${localData.filtro_producto_nombre})` : ''}`
      : 'Ranking de compradores (Socios)';
  }
  // Si hay filtro de producto activo, forzar ranking por unidades de ESE producto
  const modo = hayFiltroProd ? 'unidades' : (sel?.value || 'unidades');
  if (sel) sel.disabled = hayFiltroProd;

  tbody.replaceChildren();

  if (modo === 'unidades') {
    if (thExtra) thExtra.textContent = 'IOC';
    if (thMain) thMain.textContent = 'Unidades';
    const lista = localData?.top_compradores_unid || [];
    if (!lista.length) {
      const tr = tbody.insertRow();
      const td = tr.insertCell();
      td.colSpan = 6;
      td.style.color = '#5a7368';
      td.textContent = 'Sin compradores registrados para este período / producto.';
      return;
    }
    const maxU = Math.max(1, lista[0].unidades || 1);
    lista.slice(0, 25).forEach((s, idx) => {
      const esSel = dashboardFiltroSoc === s.codigo;
      const tr = tbody.insertRow();
      tr.className = 'clickeable' + (esSel ? ' dash-row-sel-soc' : '');
      tr.title = esSel ? 'Clic para quitar el filtro de este socio' : 'Clic para filtrar el dashboard por este socio';
      tr.addEventListener('click', () => {
        dashboardFiltroSoc = esSel ? '' : s.codigo;
        cargarDashboard(dashboardPeriodoActual, true);
      });
      tr.insertCell().innerHTML = `<span class="rank-badge${idx < 3 ? ` r${idx + 1}` : ''}">${idx + 1}</span>`;
      const pctW = Math.max(4, Math.round((s.unidades / maxU) * 100));
      const tdS = tr.insertCell();
      tdS.innerHTML = `
        <div><strong>${esSel ? '✓ ' : ''}${escaparHtml(s.nombre)}</strong></div>
        <div style="font-size:11px;color:#5a7368;">${escaparHtml(s.codigo)}${s.ultima_fecha ? ` · últ: ${escaparHtml(fmtFechaArg(s.ultima_fecha))}` : ''}</div>
        <div class="dash-bar-wrap"><div class="dash-bar-fill-soc" style="width:${pctW}%;"></div></div>
      `;
      const tdC = tr.insertCell(); tdC.className = 'num'; tdC.textContent = String(s.compras);
      const tdI = tr.insertCell(); tdI.className = 'num' + (s.compras_ioc > 0 ? ' txt-ioc' : ''); if (!s.compras_ioc) tdI.style.color = '#94a3b8'; tdI.textContent = String(s.compras_ioc || 0);
      const tdU = tr.insertCell(); tdU.className = 'num'; tdU.style.fontWeight = '700'; tdU.textContent = `${fmtCant(s.unidades)} u.`;
      const tdAcc = tr.insertCell();
      const bF = document.createElement('button');
      bF.type = 'button';
      bF.className = 'dash-mini-btn';
      bF.textContent = 'Ficha →';
      bF.addEventListener('click', (e) => {
        e.stopPropagation();
        abrirSocioPorCodigoDirecto(s.codigo, s.nombre);
      });
      tdAcc.append(bF);
    });
    return;
  }

  if (thExtra) thExtra.textContent = 'PV';
  if (thMain) thMain.textContent = 'Total ($)';

  if (!usuarioActual) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 6;
    td.style.color = '#5a7368';
    td.textContent = 'Conectá Supabase arriba para ver el ranking global por importe y PV.';
    return;
  }

  try {
    const sb = await obtenerSupabase();
    const colOrd = modo === 'pv' ? 'total_pv' : modo === 'compras' ? 'cantidad_compras' : 'total_importe';
    const { data, error } = await sb
      .from('v_socios_resumen')
      .select('id, codigo_socio, nombre, cantidad_compras, total_pv, total_sv, total_importe, primera_compra, ultima_compra')
      .order(colOrd, { ascending: false, nullsFirst: false })
      .limit(25);
    if (error) throw error;

    const lista = data || [];
    if (!lista.length) {
      const tr = tbody.insertRow();
      const td = tr.insertCell();
      td.colSpan = 6;
      td.style.color = '#5a7368';
      td.textContent = 'Sin compradores registrados en Supabase.';
      return;
    }

    const maxM = Math.max(1, Number(lista[0][colOrd] || 1));
    lista.forEach((s, idx) => {
      const esSel = dashboardFiltroSoc === s.codigo_socio;
      const tr = tbody.insertRow();
      tr.className = 'clickeable' + (esSel ? ' dash-row-sel-soc' : '');
      tr.title = esSel ? 'Clic para quitar filtro de este socio' : 'Clic para filtrar productos y gráfico por este socio';
      tr.addEventListener('click', () => {
        dashboardFiltroSoc = esSel ? '' : s.codigo_socio;
        cargarDashboard(dashboardPeriodoActual, true);
      });
      tr.insertCell().innerHTML = `<span class="rank-badge${idx < 3 ? ` r${idx + 1}` : ''}">${idx + 1}</span>`;
      const pctW = Math.max(4, Math.round((Number(s[colOrd] || 0) / maxM) * 100));
      const tdS = tr.insertCell();
      tdS.innerHTML = `
        <div><strong>${esSel ? '✓ ' : ''}${escaparHtml(s.nombre || s.codigo_socio)}</strong></div>
        <div style="font-size:11px;color:#5a7368;">${escaparHtml(s.codigo_socio)} · últ: ${escaparHtml(fmtFechaArg(s.ultima_compra))}</div>
        <div class="dash-bar-wrap"><div class="dash-bar-fill-soc" style="width:${pctW}%;"></div></div>
      `;
      const tdC = tr.insertCell(); tdC.className = 'num'; tdC.textContent = String(s.cantidad_compras || 0);
      const tdP = tr.insertCell(); tdP.className = 'num'; tdP.textContent = fmtNum(s.total_pv);
      const tdM = tr.insertCell(); tdM.className = 'num'; tdM.style.fontWeight = '700'; tdM.textContent = fmtArs(s.total_importe);
      const tdAcc = tr.insertCell();
      const bF = document.createElement('button');
      bF.type = 'button';
      bF.className = 'dash-mini-btn';
      bF.textContent = 'Ficha →';
      bF.addEventListener('click', (e) => {
        e.stopPropagation();
        abrirSocioPorCodigoDirecto(s.codigo_socio, s.nombre);
      });
      tdAcc.append(bF);
    });
  } catch (err) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 6;
    td.style.color = '#b91c1c';
    td.textContent = 'Error cargando ranking: ' + (err?.message || err);
  }
}

function renderizarDonutDashboard(tot) {
  const svgBox = el('dash-donut-svg');
  const legBox = el('dash-donut-legend');
  if (!svgBox || !legBox) return;

  const esUnid = dashboardMetrica === 'unidades';
  const cbVal = Number(esUnid ? tot?.unidades_cb : tot?.ventas_cb) || 0;
  const iocVal = Number(esUnid ? tot?.unidades_ioc : tot?.ventas_ioc) || 0;
  const total = cbVal + iocVal;
  const pctCb = total > 0 ? Math.round((cbVal / total) * 100) : 0;
  const pctIoc = total > 0 ? Math.max(0, 100 - pctCb) : 0;

  const r = 52;
  const circ = 2 * Math.PI * r;
  const lenCb = total > 0 ? (cbVal / total) * circ : 0;
  const lenIoc = total > 0 ? (iocVal / total) * circ : 0;
  const suf = esUnid ? ' u.' : '';

  const esCoral = document.body.dataset.theme !== 'emerald';
  const cCb = esCoral ? '#ff631e' : '#30bd6c';
  const cIoc = esCoral ? '#b20032' : '#8b5cf6';
  const cTrack = esCoral ? '#f7e6e1' : '#edf4f0';

  svgBox.innerHTML = `
    <svg width="150" height="150" viewBox="0 0 150 150" role="img" aria-label="Distribución Cash Bill vs Paquetes IOC">
      <circle cx="75" cy="75" r="${r}" fill="none" stroke="${cTrack}" stroke-width="17"/>
      ${total > 0 ? `
        <circle cx="75" cy="75" r="${r}" fill="none" stroke="${cCb}" stroke-width="17"
          stroke-dasharray="${lenCb.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 75 75)"/>
        <circle cx="75" cy="75" r="${r}" fill="none" stroke="${cIoc}" stroke-width="17"
          stroke-dasharray="${lenIoc.toFixed(1)} ${circ.toFixed(1)}"
          stroke-dashoffset="${(-lenCb).toFixed(1)}" transform="rotate(-90 75 75)"/>
      ` : ''}
      <text x="75" y="72" text-anchor="middle" font-size="22" font-weight="800" fill="#161d1c">${total > 0 ? `${pctCb}%` : '—'}</text>
      <text x="75" y="90" text-anchor="middle" font-size="11" font-weight="600" fill="#647873">${total > 0 ? 'Cash Bill' : 'Sin datos'}</text>
    </svg>
  `;

  legBox.innerHTML = `
    <div class="dash-donut-item">
      <small><span style="color:${cCb};">●</span> Cash Bill (${pctCb}%)</small>
      <strong>${fmtCant(cbVal)}${suf}</strong>
    </div>
    <div class="dash-donut-item">
      <small><span style="color:${cIoc};">●</span> IOC (${pctIoc}%)</small>
      <strong>${fmtCant(iocVal)}${suf}</strong>
    </div>
  `;
}

function renderizarAlertasStockDashboard() {
  const box = el('dash-alertas-stock');
  if (!box) return;
  if (!cacheStockDatos.length) {
    box.innerHTML = '<div class="dash-task-pill dash-task-mint">Conectá Supabase o abrí Stock para ver alertas de inventario en tiempo real.</div>';
    return;
  }
  const enCamino = cacheStockDatos.filter((p) => p.en_camino > 0);
  const difFisica = cacheStockDatos.filter((p) => p.dif_fisica != null && Math.abs(p.dif_fisica) >= 0.01);
  const bajoMin = cacheStockDatos.filter((p) => (p.stock_efectivo ?? p.esperado_local) <= Math.max(p.stock_minimo, 5));

  const partes = [];
  if (enCamino.length) {
    partes.push(`<div class="dash-task-pill dash-task-amber"><strong>📦 En camino (${enCamino.length})</strong><div style="margin-top:4px;">${enCamino.slice(0, 8).map((p) => `<button type="button" class="link-inline" data-kardex="${escaparHtml(p.codigo)}">${escaparHtml(p.codigo)} (${fmtCant(p.en_camino)} u.)</button>`).join(' · ')}</div></div>`);
  }
  if (difFisica.length) {
    partes.push(`<div class="dash-task-pill dash-task-sky"><strong>⚠️ Diferencia física (${difFisica.length})</strong><div style="margin-top:4px;">${difFisica.slice(0, 8).map((p) => `<button type="button" class="link-inline" data-kardex="${escaparHtml(p.codigo)}">${escaparHtml(p.codigo)} (${p.dif_fisica > 0 ? '+' : ''}${fmtCant(p.dif_fisica)})</button>`).join(' · ')}</div></div>`);
  }
  if (bajoMin.length) {
    partes.push(`<div class="dash-task-pill dash-task-mint"><strong>📉 Stock bajo ≤ 5 u. (${bajoMin.length})</strong><div style="margin-top:4px;">${bajoMin.slice(0, 10).map((p) => `<button type="button" class="link-inline" data-kardex="${escaparHtml(p.codigo)}">${escaparHtml(p.codigo)} — ${escaparHtml(p.nombre)} (${fmtCant(p.stock_efectivo ?? p.esperado_local)} u.)</button>`).join(' · ')}</div></div>`);
  }

  if (!partes.length) {
    box.innerHTML = '<div class="dash-task-pill dash-task-mint">✅ Todo el stock está saludable (sin alertas de stock bajo, pendientes ni diferencias físicas).</div>';
    return;
  }
  box.innerHTML = `<div class="dash-tasks-grid">${partes.join('')}</div>`;
  box.querySelectorAll('button[data-kardex]').forEach((b) => {
    const cod = b.dataset.kardex;
    const prod = cacheStockDatos.find((x) => x.codigo === cod);
    b.addEventListener('click', () => window.__dxnAbrirKardexProducto?.(cod, prod?.nombre || cod));
  });
}

async function cargarDashboard(periodo = dashboardPeriodoActual || '30d', forzar = false) {
  dashboardPeriodoActual = periodo;
  actualizarTabsDashUI();
  const est = el('dash-estado');
  const kpis = el('dash-kpis');
  const topProdBody = el('dash-top-productos');

  // Ahorro de cuota Vercel + Supabase: si ya tenemos el mismo período/filtro en caché (<10 min), reutilizar con 0 requests
  if (
    !forzar &&
    dashboardCache.local &&
    dashboardCache.periodo === periodo &&
    dashboardCache.prod === dashboardFiltroProd &&
    dashboardCache.soc === dashboardFiltroSoc &&
    Date.now() - dashboardCache.ts < CACHE_TTL_MS
  ) {
    renderizarGraficoModernoSVG();
    renderizarDonutDashboard(dashboardCache.local?.totales || {});
    if (est) est.textContent = 'En caché (0 consultas extra)';
    return;
  }

  if (est) est.textContent = 'Actualizando…';

  try {
    const qs = new URLSearchParams({ periodo });
    if (dashboardFiltroProd) qs.set('producto', dashboardFiltroProd);
    if (dashboardFiltroSoc) qs.set('socio', dashboardFiltroSoc);

    let localData = null;
    try {
      const rLoc = await fetch(`/api/dashboard/resumen?${qs.toString()}`, { cache: 'no-store' });
      const dLoc = await rLoc.json().catch(() => ({}));
      if (rLoc.ok && dLoc.ok) localData = dLoc;
    } catch {}

    // Actualizar opciones de años disponibles dinámicamente desde el histórico real
    if (Array.isArray(localData?.anios_disponibles) && localData.anios_disponibles.length && el('dash-sel-anio')) {
      const selA = el('dash-sel-anio');
      const valAct = selA.value;
      const existentes = [...selA.options].map((o) => o.value);
      const nuevos = localData.anios_disponibles.map((y) => String(y));
      if (existentes.join(',') !== nuevos.join(',')) {
        selA.replaceChildren(...nuevos.map((y) => new Option(y, y)));
        if (nuevos.includes(valAct)) selA.value = valAct;
        actualizarTabsDashUI();
      }
    }

    // Facturación ($) desde Supabase cuando no hay filtro de producto (exacta por período y socio!)
    let montoTotal = null;
    if (usuarioActual && !dashboardFiltroProd) {
      const sb = await obtenerSupabase();
      const rango = rangoFechasPeriodoDash(periodo);
      let suma = 0;
      let off = 0;
      while (true) {
        let q = sb.from('ventas_transacciones').select('importe').range(off, off + 999);
        if (rango.desde) q = q.gte('fecha_venta', rango.desde);
        if (rango.hasta) q = q.lte('fecha_venta', rango.hasta);
        if (dashboardFiltroSoc) q = q.eq('codigo_socio', dashboardFiltroSoc);
        const { data, error } = await q;
        if (error || !data?.length) break;
        for (const r of data) suma += Number(r.importe || 0);
        if (data.length < 1000) break;
        off += 1000;
      }
      montoTotal = suma;
      if (!cacheStockDatos.length) await cargarStockDesdeSupabase(false);
    } else if (usuarioActual && !cacheStockDatos.length) {
      await cargarStockDesdeSupabase(false);
    }

    dashboardCache = { periodo, prod: dashboardFiltroProd, soc: dashboardFiltroSoc, ts: Date.now(), local: localData, montoTotal };

    // 1. Chips de filtros activos
    renderizarChipsFiltrosDash(localData);

    // 2. Hero Wave Card + Donut Card + KPI cards
    const tot = localData?.totales || {};
    const cantVentas = Number(tot.ventas_total || 0);
    const ticketProm = cantVentas > 0 && montoTotal ? montoTotal / cantVentas : 0;

    if (el('dash-hero-unid')) el('dash-hero-unid').textContent = fmtCant(tot.unidades_total || 0);
    if (el('dash-hero-unid-lbl')) {
      el('dash-hero-unid-lbl').textContent = `${fmtCant(tot.unidades_cb || 0)} CB · ${fmtCant(tot.unidades_ioc || 0)} IOC`;
    }
    if (el('dash-hero-vent')) el('dash-hero-vent').textContent = Number(cantVentas).toLocaleString('es-AR');
    if (el('dash-hero-vent-lbl')) {
      el('dash-hero-vent-lbl').textContent = dashboardFiltroSoc
        ? `Comprobantes · ${tot.productos_distintos || 0} prod.`
        : `Comprobantes · ${Number(tot.socios_unicos || 0).toLocaleString('es-AR')} socios`;
    }
    if (el('dash-wave-big') && el('dash-wave-lbl')) {
      if (montoTotal != null) {
        el('dash-wave-big').textContent = fmtArs(montoTotal);
        el('dash-wave-lbl').textContent =
          ticketProm > 0
            ? `Facturación del período · Ticket prom. ${fmtArs(ticketProm)}`
            : 'Facturación del período (Gran Total c/IVA)';
      } else {
        el('dash-wave-big').textContent = `${fmtCant(tot.unidades_total || 0)} u.`;
        el('dash-wave-lbl').textContent = dashboardFiltroProd
          ? `${localData?.filtro_producto_nombre || dashboardFiltroProd} · ${Number(tot.socios_unicos || 0)} socios`
          : `Unidades del período · ${Number(tot.socios_unicos || 0)} socios`;
      }
    }
    renderizarDonutDashboard(tot);
    if (kpis) {
      kpis.replaceChildren();
      const cards = [
        ...(montoTotal != null
          ? [['Facturación', fmtArs(montoTotal), ticketProm > 0 ? `Ticket prom. ${fmtArs(ticketProm)}` : 'Gran Total con IVA', '#10b981']]
          : []),
        ['Unidades vendidas', `${fmtCant(tot.unidades_total || 0)} u.`, `${fmtCant(tot.unidades_cb || 0)} Cash Bill · ${fmtCant(tot.unidades_ioc || 0)} IOC`, '#0ea5e9'],
        ['Comprobantes', Number(cantVentas).toLocaleString('es-AR'), `${Number(tot.ventas_cb || 0).toLocaleString('es-AR')} CB · ${Number(tot.ventas_ioc || 0).toLocaleString('es-AR')} IOC`, '#8b5cf6'],
        ...(dashboardFiltroSoc
          ? [['Productos distintos', String(tot.productos_distintos || 0), 'Comprados por este socio', '#f59e0b']]
          : [['Socios compradores', Number(tot.socios_unicos || 0).toLocaleString('es-AR'), dashboardFiltroProd ? 'Compraron este producto' : 'Socios activos en período', '#16a34a']]),
      ];
      for (const [etq, val, sub, accent] of cards) {
        const d = document.createElement('div');
        d.className = 'dash-kpi';
        d.style.setProperty('--accent', accent);
        d.innerHTML = `<div class="dash-kpi-lbl">${escaparHtml(etq)}</div><div class="dash-kpi-val">${escaparHtml(val)}</div><div class="dash-kpi-sub">${escaparHtml(sub)}</div>`;
        kpis.append(d);
      }
    }

    // 3. Modern Interactive SVG Chart
    renderizarGraficoModernoSVG();

    // 4. Detalle de cruce exacto (cuando se seleccionaron PRODUCTO + SOCIO juntos)
    const cruceCard = el('dash-cruce-card');
    const cruceBody = el('dash-cruce-body');
    const cruceTit = el('dash-cruce-titulo');
    const detCruce = localData?.detalle_cruce || [];
    if (cruceCard && cruceBody) {
      if (dashboardFiltroProd && dashboardFiltroSoc) {
        cruceCard.hidden = false;
        if (cruceTit) {
          cruceTit.textContent = `🔎 ${localData?.filtro_socio_nombre || dashboardFiltroSoc} compró ${fmtCant(tot.unidades_total || 0)} u. de ${dashboardFiltroProd} en ${detCruce.length} compra(s)`;
        }
        cruceBody.replaceChildren();
        if (!detCruce.length) {
          const tr = cruceBody.insertRow();
          const td = tr.insertCell(); td.colSpan = 4; td.style.color = '#5a7368';
          td.textContent = 'Este socio no compró este producto en el período seleccionado.';
        } else {
          for (const d of detCruce) {
            const tr = cruceBody.insertRow();
            tr.className = 'clickeable';
            tr.addEventListener('click', () =>
              abrirDetalleVentaPorDatos({
                numero: d.numero_transaccion,
                fecha: d.fecha_iso,
                socioCodigo: dashboardFiltroSoc,
                socioNombre: localData?.filtro_socio_nombre || dashboardFiltroSoc,
              })
            );
            tr.insertCell().textContent = fmtFechaArg(d.fecha_iso);
            const tdN = tr.insertCell();
            tdN.innerHTML = `<span class="link-inline">${escaparHtml(d.numero_transaccion)}</span>`;
            const tdT = tr.insertCell();
            tdT.innerHTML = d.tipo === 'ioc'
              ? '<span class="pill-est" style="background:#f3e8ff;color:#6b21a8;border-color:#d8b4fe;">Paquete IOC</span>'
              : '<span class="pill-est" data-estado="ok">Cash Bill</span>';
            const tdQ = tr.insertCell(); tdQ.className = 'num'; tdQ.style.fontWeight = '700'; tdQ.textContent = `${fmtCant(d.cantidad)} u.`;
          }
        }
      } else {
        cruceCard.hidden = true;
      }
    }

    // 5. Top Productos Más Vendidos (clic filtra dashboard; botón Kardex abre Kardex)
    const prodTit = el('dash-prod-titulo');
    if (prodTit) {
      prodTit.textContent = dashboardFiltroSoc
        ? `Productos más comprados por ${localData?.filtro_socio_nombre || dashboardFiltroSoc}`
        : 'Productos más vendidos';
    }
    if (topProdBody) {
      topProdBody.replaceChildren();
      const prods = localData?.top_productos || [];
      if (!prods.length) {
        const tr = topProdBody.insertRow();
        const td = tr.insertCell(); td.colSpan = 5; td.style.color = '#5a7368';
        td.textContent = 'Sin productos vendidos para este período / socio.';
      } else {
        const maxU = Math.max(1, prods[0].total_unidades || 1);
        prods.slice(0, 25).forEach((p, idx) => {
          const esSel = dashboardFiltroProd === p.codigo;
          const tr = topProdBody.insertRow();
          tr.className = 'clickeable' + (esSel ? ' dash-row-sel-prod' : '');
          tr.title = esSel ? 'Clic para quitar el filtro de este producto' : 'Clic para filtrar el gráfico y ranking de compradores por este producto';
          tr.addEventListener('click', () => {
            dashboardFiltroProd = esSel ? '' : p.codigo;
            cargarDashboard(dashboardPeriodoActual, true);
          });
          tr.insertCell().innerHTML = `<span class="rank-badge${idx < 3 ? ` r${idx + 1}` : ''}">${idx + 1}</span>`;
          const pctW = Math.max(4, Math.round((p.total_unidades / maxU) * 100));
          const tdP = tr.insertCell();
          tdP.innerHTML = `
            <div><strong>${esSel ? '✓ ' : ''}${escaparHtml(p.codigo)}</strong> · ${escaparHtml(p.nombre)}</div>
            <div class="dash-bar-wrap"><div class="dash-bar-fill" style="width:${pctW}%;"></div></div>
          `;
          const tdT = tr.insertCell(); tdT.className = 'num'; tdT.style.fontWeight = '700'; tdT.textContent = `${fmtCant(p.total_unidades)} u.`;
          const tdSplit = tr.insertCell(); tdSplit.className = 'num'; tdSplit.style.fontSize = '11.5px';
          tdSplit.innerHTML = `<span class="txt-cb">${fmtCant(p.unidades_cb)}</span> / <span class="${p.unidades_ioc > 0 ? 'txt-ioc' : ''}" style="${p.unidades_ioc > 0 ? '' : 'color:#94a3b8;font-weight:600;'}">${fmtCant(p.unidades_ioc)}</span>`;
          const tdAcc = tr.insertCell();
          const bK = document.createElement('button');
          bK.type = 'button';
          bK.className = 'dash-mini-btn';
          bK.textContent = 'Kardex →';
          bK.addEventListener('click', (e) => {
            e.stopPropagation();
            window.__dxnAbrirKardexProducto?.(p.codigo, p.nombre);
          });
          tdAcc.append(bK);
        });
      }
    }

    // 6. Ranking de Compradores + Alertas
    await renderizarRankingCompradoresDashboard();
    renderizarAlertasStockDashboard();

    if (est) {
      est.textContent = `${localData?.ms ?? 0} ms`;
    }
  } catch (err) {
    if (est) est.textContent = 'Error: ' + (err?.message || err);
  }
}


// ===========================================================================
// CAJA DÍA A DÍA, CAJA GENERAL, TRANSFERENCIAS Y PLAN DE CUENTAS SENCILLO (006)
// ===========================================================================

let cajaPeriodoActual = 'mes'; // 'hoy' | '7d' | 'mes' | 'todo'
let cajaFormModo = 'ingreso';  // 'ingreso' | 'egreso' | 'transferencia'
let cacheCajas = [];
let cacheCuentas = [];
let cacheMovsCaja = [];

function fechaDesdePeriodoCaja(periodo) {
  const hoy = new Date();
  if (periodo === 'hoy') return hoyIsoLocal();
  if (periodo === '7d') {
    const d = new Date(hoy);
    d.setDate(d.getDate() - 6);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  if (periodo === 'mes') {
    return `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-01`;
  }
  return '';
}

function actualizarTabsCajaUI() {
  for (const p of ['hoy', '7d', 'mes', 'todo']) {
    const b = el(`caja-per-${p}`);
    if (b) b.setAttribute('aria-selected', p === cajaPeriodoActual ? 'true' : 'false');
  }
}

function esCajaVisible(c) {
  return Boolean(c) && c.activa !== false && c.codigo !== 'caja_general';
}

function poblarSelectoresCaja() {
  const activas = cacheCajas.filter(esCajaVisible);
  const selOrig = el('caja-f-caja');
  const selDest = el('caja-f-destino');
  const filCaja = el('caja-fil-caja');

  if (selOrig) {
    const prev = selOrig.value;
    selOrig.replaceChildren(...activas.map((c) => new Option(c.nombre, c.id)));
    if (prev && activas.some((c) => c.id === prev)) selOrig.value = prev;
  }
  if (selDest) {
    const prev = selDest.value;
    selDest.replaceChildren(...activas.map((c) => new Option(c.nombre, c.id)));
    if (prev && activas.some((c) => c.id === prev)) selDest.value = prev;
    else if (activas.length > 1) selDest.value = activas[1].id;
  }
  if (filCaja) {
    const prev = filCaja.value;
    filCaja.replaceChildren(new Option('Todas las cajas', ''), ...activas.map((c) => new Option(c.nombre, c.id)));
    filCaja.value = prev;
  }
}

function poblarSelectCuentasFormulario() {
  const sel = el('caja-f-cuenta');
  if (!sel) return;
  const tipoBuscado = cajaFormModo === 'ingreso' ? 'ingreso' : 'egreso';
  const lista = cacheCuentas.filter((c) => c.activa !== false && c.tipo === tipoBuscado);
  sel.replaceChildren(...lista.map((c) => new Option(c.nombre, c.id)));
  autoSugerirCajaSegunCuenta();
}

function autoSugerirCajaSegunCuenta() {
  if (cajaFormModo === 'transferencia') return;
  const selCta = el('caja-f-cuenta');
  const selCaja = el('caja-f-caja');
  if (!selCta || !selCaja) return;
  const cta = cacheCuentas.find((c) => c.id === selCta.value);
  if (!cta) return;
  const buscarPorCod = (cod) => cacheCajas.find((c) => c.codigo === cod && esCajaVisible(c));
  if (cta.codigo === 'ING-TRANSF') {
    const b = buscarPorCod('banco_transf');
    if (b) selCaja.value = b.id;
  } else if (cta.codigo === 'ING-EFEC') {
    const d = buscarPorCod('caja_diaria');
    if (d) selCaja.value = d.id;
  } else if (['GAS-ALQ', 'GAS-EMP', 'GAS-MERC'].includes(cta.codigo)) {
    const b = buscarPorCod('banco_transf');
    if (b) selCaja.value = b.id;
  }
}

function abrirFormularioCaja(modo) {
  cajaFormModo = modo;
  const card = el('caja-form-card');
  if (!card) return;
  card.hidden = false;
  card.dataset.modo = modo;

  const tit = el('caja-form-titulo');
  const wrapCta = el('caja-wrap-cuenta');
  const wrapDest = el('caja-wrap-destino');
  const lblOrig = el('caja-lbl-origen');
  const btnTraer = el('caja-btn-traer-ventas');
  const hint = el('caja-form-hint');

  el('caja-f-fecha').value = el('caja-f-fecha').value || hoyIsoLocal();
  el('caja-f-monto').value = '';
  el('caja-f-desc').value = '';
  mostrarMsg('caja-form-msg', '');
  poblarSelectoresCaja();

  if (modo === 'ingreso') {
    if (tit) tit.textContent = 'Registrar Ingreso';
    if (wrapCta) wrapCta.hidden = false;
    if (wrapDest) wrapDest.hidden = true;
    if (lblOrig) lblOrig.textContent = 'Entra a caja';
    if (btnTraer) btnTraer.hidden = false;
    if (hint) hint.textContent = 'Suma al saldo de la caja elegida y al total de Ingresos.';
    poblarSelectCuentasFormulario();
  } else if (modo === 'egreso') {
    if (tit) tit.textContent = 'Registrar Gasto';
    if (wrapCta) wrapCta.hidden = false;
    if (wrapDest) wrapDest.hidden = true;
    if (lblOrig) lblOrig.textContent = 'Sale de caja';
    if (btnTraer) btnTraer.hidden = true;
    if (hint) hint.textContent = 'Descuenta de la caja elegida y suma a Gastos del período.';
    poblarSelectCuentasFormulario();
  } else {
    if (tit) tit.textContent = 'Mover plata entre cajas';
    if (wrapCta) wrapCta.hidden = true;
    if (wrapDest) wrapDest.hidden = false;
    if (lblOrig) lblOrig.textContent = 'Desde caja origen';
    if (btnTraer) btnTraer.hidden = true;
    if (hint) hint.textContent = 'Pasa plata de una caja a otra sin alterar tus Ingresos ni Gastos del mes.';
    const cDia = cacheCajas.find((c) => c.codigo === 'caja_diaria' && esCajaVisible(c));
    const cBan = cacheCajas.find((c) => c.codigo === 'banco_transf' && esCajaVisible(c));
    if (cDia && el('caja-f-caja')) el('caja-f-caja').value = cDia.id;
    if (cBan && el('caja-f-destino')) el('caja-f-destino').value = cBan.id;
  }
  el('caja-f-monto')?.focus();
}

function renderizarTarjetasSaldoCajas() {
  const grid = el('caja-saldos-grid');
  if (!grid) return;
  grid.replaceChildren();

  const activas = cacheCajas.filter(esCajaVisible);
  let totalDisp = 0;

  for (const c of activas) {
    const saldo = Number(c.saldo_actual || 0);
    totalDisp += saldo;
    const card = document.createElement('div');
    card.className = 'caja-card';
    card.innerHTML = `
      <div class="caja-card-top">
        <span class="caja-card-lbl">${escaparHtml(c.nombre)}</span>
        ${usuarioActual?.esAdmin ? `<button type="button" class="caja-btn-ini" data-ini-id="${escaparHtml(c.id)}">Saldo inicial</button>` : ''}
      </div>
      <div class="caja-card-val" style="color:${saldo < 0 ? '#b91c1c' : ''};">${fmtArs(saldo)}</div>
      <div class="caja-card-sub">${escaparHtml(c.descripcion || (c.tipo === 'banco' ? 'Transferencias' : 'Efectivo'))}</div>
    `;
    const btnIni = card.querySelector('[data-ini-id]');
    if (btnIni) {
      btnIni.addEventListener('click', () => abrirModalSaldoInicial(c));
    }
    grid.append(card);
  }

  // Tarjeta Total Disponible
  const totCard = document.createElement('div');
  totCard.className = 'caja-card caja-card-total';
  const sumEfec = activas.filter((c) => c.tipo === 'efectivo').reduce((a, c) => a + Number(c.saldo_actual || 0), 0);
  const sumBanco = activas.filter((c) => c.tipo === 'banco').reduce((a, c) => a + Number(c.saldo_actual || 0), 0);
  totCard.innerHTML = `
    <div class="caja-card-top"><span class="caja-card-lbl">Total Disponible</span></div>
    <div class="caja-card-val">${fmtArs(totalDisp)}</div>
    <div class="caja-card-sub">Efectivo: ${fmtArs(sumEfec)} · Transf.: ${fmtArs(sumBanco)}</div>
  `;
  grid.append(totCard);
}

function renderizarResumenYDesgloseCaja() {
  const kpisEl = el('caja-resumen-kpis');
  const boxIng = el('caja-desglose-ing');
  const boxGas = el('caja-desglose-gas');
  const subIng = el('caja-sub-ing');
  const subGas = el('caja-sub-gas');

  const mapaCuentas = new Map(cacheCuentas.map((c) => [c.id, c]));
  const mapaCajas = new Map(cacheCajas.map((c) => [c.id, c]));

  let totIng = 0;
  let totIngEfec = 0;
  let totIngTransf = 0;
  let totGas = 0;
  const porCuentaIng = new Map();
  const porCuentaGas = new Map();

  for (const m of cacheMovsCaja) {
    const monto = Number(m.monto || 0);
    const cta = mapaCuentas.get(m.cuenta_id);
    const caja = mapaCajas.get(m.caja_id);
    const nomCta = cta?.nombre || 'Sin categoría';
    if (m.tipo === 'ingreso') {
      totIng += monto;
      if (caja?.tipo === 'banco' || m.medio_pago === 'transferencia') totIngTransf += monto;
      else totIngEfec += monto;
      porCuentaIng.set(nomCta, (porCuentaIng.get(nomCta) || 0) + monto);
    } else if (m.tipo === 'egreso') {
      totGas += monto;
      porCuentaGas.set(nomCta, (porCuentaGas.get(nomCta) || 0) + monto);
    }
  }

  const resultado = totIng - totGas;
  if (kpisEl) {
    kpisEl.innerHTML = `
      <div class="dash-kpi" style="--accent:#10b981;">
        <div class="dash-kpi-lbl">Ingresos del período</div>
        <div class="dash-kpi-val" style="color:#047857;">${fmtArs(totIng)}</div>
        <div class="dash-kpi-sub">Efectivo ${fmtArs(totIngEfec)} · Transf. ${fmtArs(totIngTransf)}</div>
      </div>
      <div class="dash-kpi" style="--accent:#ef4444;">
        <div class="dash-kpi-lbl">Gastos del período</div>
        <div class="dash-kpi-val" style="color:#b91c1c;">${fmtArs(totGas)}</div>
        <div class="dash-kpi-sub">${porCuentaGas.size} categoría(s) con gastos</div>
      </div>
      <div class="dash-kpi" style="--accent:${resultado >= 0 ? '#468f7f' : '#dc2626'};">
        <div class="dash-kpi-lbl">Resultado (Ingresos − Gastos)</div>
        <div class="dash-kpi-val" style="color:${resultado >= 0 ? '#0f2922' : '#b91c1c'};">${resultado >= 0 ? '+' : ''}${fmtArs(resultado)}</div>
        <div class="dash-kpi-sub">Los pases entre cajas no alteran este número</div>
      </div>
    `;
  }

  const pintarDesglose = (cont, subEl, mapa, total, colorBar) => {
    if (subEl) subEl.textContent = fmtArs(total);
    if (!cont) return;
    const filas = Array.from(mapa.entries()).sort((a, b) => b[1] - a[1]);
    if (!filas.length) {
      cont.innerHTML = '<div style="color:#64748b;padding:8px 0;">Sin movimientos registrados en este período.</div>';
      return;
    }
    cont.innerHTML = filas.map(([nom, val]) => {
      const pct = total > 0 ? Math.round((val / total) * 100) : 0;
      return `
        <div class="caja-cat-row">
          <div class="caja-cat-head">
            <span><strong>${escaparHtml(nom)}</strong> <small style="color:#64748b;">(${pct}%)</small></span>
            <strong class="badge-num">${fmtArs(val)}</strong>
          </div>
          <div class="dash-bar-wrap"><div style="height:100%;width:${Math.max(4, pct)}%;background:${colorBar};border-radius:999px;"></div></div>
        </div>
      `;
    }).join('');
  };

  pintarDesglose(boxIng, subIng, porCuentaIng, totIng, 'linear-gradient(90deg,#468f7f,#10b981)');
  pintarDesglose(boxGas, subGas, porCuentaGas, totGas, 'linear-gradient(90deg,#f87171,#dc2626)');
}

function renderizarTablaMovimientosCaja() {
  const tbody = el('caja-movs-body');
  if (!tbody) return;
  tbody.replaceChildren();

  const filCaja = el('caja-fil-caja')?.value || '';
  const filTipo = el('caja-fil-tipo')?.value || '';
  const q = (el('caja-fil-buscar')?.value || '').trim().toLocaleLowerCase('es');

  const mapaCajas = new Map(cacheCajas.map((c) => [c.id, c]));
  const mapaCuentas = new Map(cacheCuentas.map((c) => [c.id, c]));

  // Cuando no se filtra por una caja específica, mostrar cada transferencia interna una sola vez (desde la pata de salida) para no duplicar visualmente
  const filtrados = cacheMovsCaja.filter((m) => {
    if (!filCaja && m.tipo === 'transferencia_entrada' && m.grupo_transferencia) return false;
    if (filCaja && m.caja_id !== filCaja) return false;
    if (filTipo === 'ingreso' && m.tipo !== 'ingreso') return false;
    if (filTipo === 'egreso' && m.tipo !== 'egreso') return false;
    if (filTipo === 'transferencia' && !m.tipo.startsWith('transferencia')) return false;
    if (q) {
      const ctaNom = mapaCuentas.get(m.cuenta_id)?.nombre || '';
      const cajaNom = mapaCajas.get(m.caja_id)?.nombre || '';
      const txt = `${m.descripcion || ''} ${ctaNom} ${cajaNom} ${m.creado_por_nombre || ''}`.toLocaleLowerCase('es');
      if (!txt.includes(q)) return false;
    }
    return true;
  });

  if (!filtrados.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 7;
    td.style.color = '#5a7368';
    td.textContent = 'Todavía no hay movimientos para los filtros seleccionados.';
    return;
  }

  for (const m of filtrados) {
    const tr = tbody.insertRow();
    const caja = mapaCajas.get(m.caja_id);
    const cajaRel = mapaCajas.get(m.caja_relacionada_id);
    const cta = mapaCuentas.get(m.cuenta_id);

    tr.insertCell().textContent = fmtFechaArg(m.fecha);

    const tdTipo = tr.insertCell();
    if (m.tipo === 'ingreso') {
      tdTipo.innerHTML = '<span class="pill-est pill-ing">Ingreso</span>';
    } else if (m.tipo === 'egreso') {
      tdTipo.innerHTML = '<span class="pill-est pill-gas">Gasto</span>';
    } else {
      tdTipo.innerHTML = '<span class="pill-est pill-trf">Entre cajas</span>';
    }

    const tdCaja = tr.insertCell();
    if (m.tipo === 'transferencia_salida' && cajaRel) {
      tdCaja.innerHTML = `<strong>${escaparHtml(caja?.nombre || '—')}</strong> → <strong>${escaparHtml(cajaRel.nombre)}</strong>`;
    } else if (m.tipo === 'transferencia_entrada' && cajaRel) {
      tdCaja.innerHTML = `<strong>${escaparHtml(caja?.nombre || '—')}</strong> <small style="color:#64748b;">(desde ${escaparHtml(cajaRel.nombre)})</small>`;
    } else {
      tdCaja.textContent = caja?.nombre || '—';
    }

    const tdCta = tr.insertCell();
    tdCta.textContent = m.tipo.startsWith('transferencia') ? 'Pase interno de caja' : (cta?.nombre || '—');

    const tdDesc = tr.insertCell();
    tdDesc.innerHTML = `${escaparHtml(m.descripcion || '—')}${m.creado_por_nombre ? `<div style="font-size:10.5px;color:#64748b;">${escaparHtml(m.creado_por_nombre)}</div>` : ''}`;

    const tdImp = tr.insertCell();
    tdImp.className = 'num';
    tdImp.style.fontWeight = '750';
    if (m.tipo === 'ingreso' || (filCaja && m.tipo === 'transferencia_entrada')) {
      tdImp.style.color = '#047857';
      tdImp.textContent = '+' + fmtArs(m.monto);
    } else if (m.tipo === 'egreso' || (filCaja && m.tipo === 'transferencia_salida')) {
      tdImp.style.color = '#b91c1c';
      tdImp.textContent = '−' + fmtArs(m.monto);
    } else {
      tdImp.style.color = '#9a6b07';
      tdImp.textContent = fmtArs(m.monto);
    }

    const tdAcc = tr.insertCell();
    if (usuarioActual?.esAdmin) {
      const bDel = document.createElement('button');
      bDel.type = 'button';
      bDel.className = 'dash-mini-btn';
      bDel.textContent = 'Eliminar';
      bDel.addEventListener('click', () => eliminarMovimientoCaja(m));
      tdAcc.append(bDel);
    }
  }
}

async function cargarCajaYGastos(forzar = false) {
  actualizarTabsCajaUI();
  const avisoSql = el('caja-aviso-sql');
  if (avisoSql) avisoSql.hidden = true;
  mostrarMsg('caja-msg', '');

  if (!usuarioActual) {
    const grid = el('caja-saldos-grid');
    if (grid) {
      grid.innerHTML = '<div class="caja-card" style="grid-column:1/-1;"><div class="caja-card-lbl">Conectá tu cuenta de Supabase</div><div class="caja-card-sub">Hacé clic en <strong>Iniciar sesión</strong> arriba a la derecha para ver y registrar tus cajas, ingresos y gastos.</div></div>';
    }
    return;
  }

  try {
    const sb = await obtenerSupabase();
    const fDesde = fechaDesdePeriodoCaja(cajaPeriodoActual);
    let qMovs = sb
      .from('caja_movimientos')
      .select('id, fecha, tipo, caja_id, caja_relacionada_id, cuenta_id, medio_pago, monto, descripcion, referencia, grupo_transferencia, creado_por_nombre, creado_en')
      .order('fecha', { ascending: false })
      .order('creado_en', { ascending: false })
      .limit(400);
    if (fDesde) qMovs = qMovs.gte('fecha', fDesde);

    const [rCajas, rCuentas, rMovs] = await Promise.all([
      sb.from('v_cajas_saldo').select('*').order('orden'),
      sb.from('plan_cuentas').select('*').order('orden').order('nombre'),
      qMovs,
    ]);

    const primerErr = rCajas.error || rCuentas.error || rMovs.error;
    if (primerErr) {
      if (primerErr.code === 'PGRST205' || /v_cajas_saldo|plan_cuentas|caja_movimientos/i.test(primerErr.message || '')) {
        if (avisoSql) {
          avisoSql.hidden = false;
          avisoSql.textContent =
            'Falta activar las tablas de Caja en Supabase: abrí el SQL Editor de Supabase y ejecutá el archivo supabase/migrations/006_caja_y_plan_cuentas.sql (una sola vez). Después tocá Actualizar.';
        }
        return;
      }
      throw primerErr;
    }

    cacheCajas = rCajas.data || [];
    cacheCuentas = rCuentas.data || [];
    cacheMovsCaja = rMovs.data || [];

    poblarSelectoresCaja();
    renderizarTarjetasSaldoCajas();
    renderizarResumenYDesgloseCaja();
    renderizarTablaMovimientosCaja();
  } catch (err) {
    mostrarMsg('caja-msg', 'Error cargando Caja y Gastos: ' + (err?.message || err), 'error');
  }
}

async function guardarMovimientoCajaSubmit(ev) {
  ev.preventDefault();
  if (!usuarioActual) {
    mostrarMsg('caja-form-msg', 'Conectá tu cuenta arriba a la derecha para guardar.', 'error');
    return;
  }
  const fecha = el('caja-f-fecha').value || hoyIsoLocal();
  const cajaId = el('caja-f-caja').value;
  const monto = Number(el('caja-f-monto').value || 0);
  const desc = (el('caja-f-desc').value || '').trim();
  const btn = el('caja-form-guardar');

  if (!cajaId || !(monto > 0)) {
    mostrarMsg('caja-form-msg', 'Elegí una caja e ingresá un importe mayor a 0.', 'error');
    return;
  }

  btn.disabled = true;
  mostrarMsg('caja-form-msg', 'Guardando movimiento…', 'info');
  try {
    const sb = await obtenerSupabase();
    const autorNom = usuarioActual.nombre || usuarioActual.email || '';

    if (cajaFormModo === 'transferencia') {
      const destId = el('caja-f-destino').value;
      if (!destId || destId === cajaId) {
        throw new Error('Elegí una caja destino distinta a la caja de origen.');
      }
      const grupoId = typeof crypto?.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const cajaOrig = cacheCajas.find((c) => c.id === cajaId);
      const cajaDest = cacheCajas.find((c) => c.id === destId);
      const nota = desc || `Pase de ${cajaOrig?.nombre || 'origen'} a ${cajaDest?.nombre || 'destino'}`;
      const { error } = await sb.from('caja_movimientos').insert([
        {
          fecha,
          tipo: 'transferencia_salida',
          caja_id: cajaId,
          caja_relacionada_id: destId,
          cuenta_id: null,
          medio_pago: cajaOrig?.tipo === 'banco' ? 'transferencia' : 'efectivo',
          monto,
          descripcion: nota,
          grupo_transferencia: grupoId,
          creado_por_nombre: autorNom,
        },
        {
          fecha,
          tipo: 'transferencia_entrada',
          caja_id: destId,
          caja_relacionada_id: cajaId,
          cuenta_id: null,
          medio_pago: cajaDest?.tipo === 'banco' ? 'transferencia' : 'efectivo',
          monto,
          descripcion: nota,
          grupo_transferencia: grupoId,
          creado_por_nombre: autorNom,
        },
      ]);
      if (error) throw error;
    } else {
      const cuentaId = el('caja-f-cuenta').value || null;
      const cajaObj = cacheCajas.find((c) => c.id === cajaId);
      const { error } = await sb.from('caja_movimientos').insert({
        fecha,
        tipo: cajaFormModo,
        caja_id: cajaId,
        cuenta_id: cuentaId,
        medio_pago: cajaObj?.tipo === 'banco' ? 'transferencia' : 'efectivo',
        monto,
        descripcion: desc,
        creado_por_nombre: autorNom,
      });
      if (error) throw error;
    }

    el('caja-form-card').hidden = true;
    await cargarCajaYGastos(true);
    mostrarMsg('caja-msg', 'Movimiento guardado correctamente.', 'ok');
  } catch (err) {
    mostrarMsg('caja-form-msg', err?.message || String(err), 'error');
  } finally {
    btn.disabled = false;
  }
}

async function eliminarMovimientoCaja(m) {
  if (!usuarioActual?.esAdmin) return;
  const esTrf = Boolean(m.grupo_transferencia);
  const ok = confirm(
    esTrf
      ? `¿Eliminar este movimiento entre cajas por ${fmtArs(m.monto)}? Se eliminan automáticamente la salida y la entrada vinculadas.`
      : `¿Eliminar este movimiento (${m.tipo === 'ingreso' ? 'Ingreso' : 'Gasto'}) por ${fmtArs(m.monto)}?`
  );
  if (!ok) return;
  try {
    const sb = await obtenerSupabase();
    const q = esTrf
      ? sb.from('caja_movimientos').delete().eq('grupo_transferencia', m.grupo_transferencia)
      : sb.from('caja_movimientos').delete().eq('id', m.id);
    const { error } = await q;
    if (error) throw error;
    await cargarCajaYGastos(true);
    mostrarMsg('caja-msg', 'Movimiento eliminado.', 'ok');
  } catch (err) {
    mostrarMsg('caja-msg', 'No se pudo eliminar: ' + (err?.message || err), 'error');
  }
}

async function traerVentasDxnDelDiaACaja() {
  if (!usuarioActual) return;
  const fecha = el('caja-f-fecha')?.value || hoyIsoLocal();
  mostrarMsg('caja-form-msg', `Consultando ventas DXN del ${fmtFechaArg(fecha)}…`, 'info');
  try {
    const sb = await obtenerSupabase();
    const { data, error } = await sb
      .from('ventas_transacciones')
      .select('importe')
      .eq('fecha_venta', fecha);
    if (error) throw error;
    const rows = data || [];
    if (!rows.length) {
      mostrarMsg('caja-form-msg', `No hay ventas DXN registradas en Supabase para el ${fmtFechaArg(fecha)}.`, 'error');
      return;
    }
    const suma = rows.reduce((a, r) => a + Number(r.importe || 0), 0);
    el('caja-f-monto').value = (Math.round(suma * 100) / 100).toString();
    if (!el('caja-f-desc').value.trim()) {
      el('caja-f-desc').value = `Ventas DXN del ${fmtFechaArg(fecha)} (${rows.length} comprobantes)`;
    }
    mostrarMsg('caja-form-msg', `Listo: ${rows.length} venta(s) DXN del ${fmtFechaArg(fecha)} por un total de ${fmtArs(suma)}. Podés ajustar el importe si una parte fue efectivo y otra transferencia.`, 'ok');
  } catch (err) {
    mostrarMsg('caja-form-msg', err?.message || String(err), 'error');
  }
}

function renderizarModalPlanCuentas() {
  const lIng = el('mpc-lista-ing');
  const lGas = el('mpc-lista-gas');
  if (!lIng || !lGas) return;
  const pintar = (cont, tipo) => {
    cont.replaceChildren();
    const items = cacheCuentas.filter((c) => c.tipo === tipo);
    for (const c of items) {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 10px;border-radius:10px;background:#f7faf8;border:1px solid #e6eee9;margin-bottom:6px;font-size:12.5px;';
      row.innerHTML = `<span style="${c.activa === false ? 'text-decoration:line-through;opacity:.55;' : 'font-weight:600;'}">${escaparHtml(c.nombre)}</span>`;
      if (usuarioActual?.esAdmin) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'dash-mini-btn';
        b.textContent = c.activa === false ? 'Activar' : 'Ocultar';
        b.addEventListener('click', async () => {
          try {
            const sb = await obtenerSupabase();
            const { error } = await sb.from('plan_cuentas').update({ activa: c.activa === false }).eq('id', c.id);
            if (error) throw error;
            await cargarCajaYGastos(true);
            renderizarModalPlanCuentas();
          } catch (err) {
            mostrarMsg('mpc-msg', err?.message || String(err), 'error');
          }
        });
        row.append(b);
      }
      cont.append(row);
    }
  };
  pintar(lIng, 'ingreso');
  pintar(lGas, 'egreso');
}

function abrirModalPlanCuentas() {
  const m = el('modal-plan-cuentas');
  if (!m) return;
  mostrarMsg('mpc-msg', '');
  renderizarModalPlanCuentas();
  m.hidden = false;
}

function abrirModalSaldoInicial(caja) {
  const m = el('modal-saldo-inicial');
  if (!m) return;
  el('msi-titulo').textContent = `Saldo inicial · ${caja.nombre}`;
  el('msi-caja-id').value = caja.id;
  el('msi-valor').value = String(Number(caja.saldo_inicial || 0));
  mostrarMsg('msi-msg', '');
  m.hidden = false;
  el('msi-valor')?.focus();
}


// ===========================================================================
// COTIZACIONES (PDF / IMAGEN PNG + WHATSAPP) Y CONTACTO/ENTREGA EN SOCIOS (007)
// ===========================================================================

let socioModalActual = null;
let cotizacionEditId = null;
let cotizacionNumeroActual = '';
let cotizacionItems = [];
let cotizacionSocioSel = null;
let cacheCotizaciones = [];
let cacheSociosCot = [];

function normalizarWhatsappAr(raw) {
  let d = String(raw || '').replace(/\D+/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('549') && d.length >= 12) return d;
  if (d.startsWith('54')) {
    const rest = d.slice(2).replace(/^0+/, '');
    return rest.startsWith('9') ? '54' + rest : '549' + rest;
  }
  d = d.replace(/^0+/, '');
  // Quitar 15 local si fue puesto después del código de área (heurística estándar AR)
  if (d.length === 12 && (d.slice(2, 4) === '15' || d.slice(3, 5) === '15' || d.slice(4, 6) === '15')) {
    d = d.replace(/^(\d{2,4})15(\d{6,8})$/, '$1$2');
  }
  return '549' + d;
}

function sumarDiasIso(fechaIso, dias) {
  const base = fechaIso ? new Date(fechaIso + 'T12:00:00') : new Date();
  base.setDate(base.getDate() + dias);
  return `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
}

function generarNumeroCotizacion() {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const rnd = String(Math.floor(1000 + Math.random() * 9000));
  return `COT-${ymd}-${rnd}`;
}

// --- Contacto y Ubicación de entrega dentro de la Ficha del Socio (#modal-socio) ---
function actualizarBotonesLinksSocioModal() {
  const waVal = el('soc-inp-wa')?.value?.trim() || '';
  const mapsVal = el('soc-inp-maps')?.value?.trim() || '';
  const dirVal = el('soc-inp-dir')?.value?.trim() || '';
  const aWa = el('soc-link-wa');
  const aMaps = el('soc-link-maps');
  if (aWa) {
    const norm = normalizarWhatsappAr(waVal);
    if (norm) {
      aWa.href = `https://wa.me/${norm}`;
      aWa.hidden = false;
    } else {
      aWa.hidden = true;
    }
  }
  if (aMaps) {
    if (mapsVal && /^https?:\/\//i.test(mapsVal)) {
      aMaps.href = mapsVal;
      aMaps.hidden = false;
    } else if (dirVal) {
      aMaps.href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(dirVal)}`;
      aMaps.hidden = false;
    } else {
      aMaps.hidden = true;
    }
  }
}

async function cargarContactoEnFichaSocio(socio) {
  socioModalActual = socio || null;
  const inpWa = el('soc-inp-wa');
  const inpDir = el('soc-inp-dir');
  const inpMaps = el('soc-inp-maps');
  const inpNotas = el('soc-inp-notas');
  const msg = el('soc-contacto-msg');
  if (!inpWa) return;

  inpWa.value = socio?.whatsapp || socio?.telefono || '';
  inpDir.value = socio?.direccion_entrega || '';
  inpMaps.value = socio?.ubicacion_maps_url || '';
  inpNotas.value = socio?.notas || '';
  if (msg) msg.textContent = '';
  actualizarBotonesLinksSocioModal();

  if (!usuarioActual || (!socio?.id && !socio?.codigo)) return;
  try {
    const sb = await obtenerSupabase();
    let q = sb.from('socios').select('id, codigo_socio, nombre, telefono, whatsapp, direccion_entrega, ubicacion_maps_url, notas');
    if (socio.id) q = q.eq('id', socio.id);
    else q = q.eq('codigo_socio', socio.codigo);
    const { data, error } = await q.maybeSingle();
    if (error) {
      if (/whatsapp|direccion_entrega|ubicacion_maps_url/i.test(error.message || '')) {
        if (msg) msg.textContent = 'Ejecutá 007_cotizaciones_y_entrega_socios.sql en Supabase para guardar WhatsApp y ubicación.';
      }
      return;
    }
    if (data) {
      socioModalActual = { ...socio, ...data, codigo: data.codigo_socio };
      inpWa.value = data.whatsapp || data.telefono || '';
      inpDir.value = data.direccion_entrega || '';
      inpMaps.value = data.ubicacion_maps_url || '';
      inpNotas.value = data.notas || '';
      actualizarBotonesLinksSocioModal();
    }
  } catch {}
}

async function guardarContactoDesdeFichaSocio() {
  const msg = el('soc-contacto-msg');
  if (!usuarioActual) {
    if (msg) msg.textContent = 'Conectá tu cuenta arriba a la derecha para guardar.';
    return;
  }
  const cod = socioModalActual?.codigo_socio || socioModalActual?.codigo || '';
  const nom = socioModalActual?.nombre || el('modal-titulo')?.textContent || cod;
  if (!cod) {
    if (msg) msg.textContent = 'No se identificó el código de socio.';
    return;
  }
  const whatsapp = (el('soc-inp-wa')?.value || '').trim() || null;
  const direccion_entrega = (el('soc-inp-dir')?.value || '').trim() || null;
  const ubicacion_maps_url = (el('soc-inp-maps')?.value || '').trim() || null;
  const notas = (el('soc-inp-notas')?.value || '').trim() || null;

  const btn = el('soc-btn-guardar-contacto');
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = 'Guardando…';
  try {
    const sb = await obtenerSupabase();
    const payload = {
      codigo_socio: cod,
      nombre: nom,
      telefono: whatsapp,
      whatsapp,
      direccion_entrega,
      ubicacion_maps_url,
      notas,
    };
    const { data, error } = await sb
      .from('socios')
      .upsert(payload, { onConflict: 'codigo_socio' })
      .select('id, codigo_socio, nombre, whatsapp, direccion_entrega, ubicacion_maps_url, notas')
      .single();
    if (error) {
      if (/whatsapp|direccion_entrega|ubicacion_maps_url/i.test(error.message || '')) {
        throw new Error('Primero ejecutá 007_cotizaciones_y_entrega_socios.sql en el SQL Editor de Supabase.');
      }
      throw error;
    }
    socioModalActual = { ...socioModalActual, ...data, codigo: data.codigo_socio };
    actualizarBotonesLinksSocioModal();
    if (msg) msg.textContent = 'Contacto y ubicación guardados correctamente.';
  } catch (err) {
    if (msg) msg.textContent = 'Error: ' + (err?.message || err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function abrirCotizacionParaSocioActual() {
  const s = socioModalActual;
  const modalSoc = el('modal-socio');
  if (modalSoc) modalSoc.hidden = true;
  window.__dxnPanel?.elegirModulo?.('Cotizaciones');
  setTimeout(() => {
    resetearFormularioCotizacion();
    if (s) {
      cotizacionSocioSel = {
        id: s.id || null,
        codigo_socio: s.codigo_socio || s.codigo || '',
        nombre: s.nombre || '',
      };
      if (el('cot-socio-buscar')) el('cot-socio-buscar').value = cotizacionSocioSel.codigo_socio;
      if (el('cot-cliente-nombre')) el('cot-cliente-nombre').value = s.nombre || '';
      if (el('cot-whatsapp')) el('cot-whatsapp').value = (el('soc-inp-wa')?.value || s.whatsapp || s.telefono || '').trim();
      if (el('cot-direccion')) el('cot-direccion').value = (el('soc-inp-dir')?.value || s.direccion_entrega || '').trim();
      if (el('cot-maps-url')) el('cot-maps-url').value = (el('soc-inp-maps')?.value || s.ubicacion_maps_url || '').trim();
      if (el('cot-wrap-sync-socio')) el('cot-wrap-sync-socio').hidden = !cotizacionSocioSel.codigo_socio;
      renderizarCotizacionPreview();
    }
  }, 80);
}

// --- Lógica principal de Cotizaciones ---
function leerEstadoCotizacionActual() {
  const fecha = el('cot-fecha')?.value || hoyIsoLocal();
  const valida_hasta = el('cot-valida-hasta')?.value || sumarDiasIso(fecha, 3);
  const cliente_nombre = (el('cot-cliente-nombre')?.value || '').trim();
  const whatsapp = (el('cot-whatsapp')?.value || '').trim();
  const direccion_entrega = (el('cot-direccion')?.value || '').trim();
  const ubicacion_maps_url = (el('cot-maps-url')?.value || '').trim();
  const medio_pago = el('cot-medio-pago')?.value || 'Efectivo / Transferencia';
  const descuento_pct = Math.max(0, Math.min(100, Number(el('cot-descuento')?.value || 0)));
  const observaciones = (el('cot-obs')?.value || '').trim();

  const subtotal = cotizacionItems.reduce((a, i) => a + i.cantidad * i.precio_unitario, 0);
  const descMonto = subtotal * (descuento_pct / 100);
  const total = Math.max(0, subtotal - descMonto);
  const total_pv = cotizacionItems.reduce((a, i) => a + i.cantidad * i.pv_unitario, 0);
  const total_sv = cotizacionItems.reduce((a, i) => a + i.cantidad * i.sv_unitario, 0);

  return {
    id: cotizacionEditId,
    numero: cotizacionNumeroActual || generarNumeroCotizacion(),
    fecha,
    valida_hasta,
    socio_id: cotizacionSocioSel?.id || null,
    codigo_socio: cotizacionSocioSel?.codigo_socio || null,
    cliente_nombre: cliente_nombre || 'Cliente',
    whatsapp,
    direccion_entrega,
    ubicacion_maps_url,
    medio_pago,
    descuento_pct,
    subtotal: Math.round(subtotal * 100) / 100,
    descMonto: Math.round(descMonto * 100) / 100,
    total: Math.round(total * 100) / 100,
    total_pv: Math.round(total_pv * 100) / 100,
    total_sv: Math.round(total_sv * 100) / 100,
    observaciones,
    items: cotizacionItems.map((it) => ({
      ...it,
      subtotal: Math.round(it.cantidad * it.precio_unitario * 100) / 100,
    })),
  };
}

function renderizarItemsCotizacion() {
  const tbody = el('cot-items-body');
  const totMini = el('cot-totales-mini');
  if (!tbody) return;
  tbody.replaceChildren();
  if (!cotizacionItems.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 6;
    td.style.color = '#64748b';
    td.textContent = 'Agregá productos arriba para armar la cotización.';
  } else {
    cotizacionItems.forEach((it, idx) => {
      const tr = tbody.insertRow();
      tr.insertCell().innerHTML = `<strong>${escaparHtml(it.producto_codigo)}</strong> · ${escaparHtml(it.producto_nombre)}`;
      const tdC = tr.insertCell(); tdC.className = 'num'; tdC.textContent = fmtCant(it.cantidad);
      const tdP = tr.insertCell(); tdP.className = 'num'; tdP.textContent = fmtArs(it.precio_unitario);
      const tdPv = tr.insertCell(); tdPv.className = 'num'; tdPv.textContent = fmtNum(it.cantidad * it.pv_unitario);
      const tdS = tr.insertCell(); tdS.className = 'num'; tdS.style.fontWeight = '700'; tdS.textContent = fmtArs(it.cantidad * it.precio_unitario);
      const tdX = tr.insertCell();
      const bx = document.createElement('button');
      bx.type = 'button';
      bx.className = 'dash-mini-btn';
      bx.textContent = '✕';
      bx.addEventListener('click', () => {
        cotizacionItems.splice(idx, 1);
        renderizarItemsCotizacion();
      });
      tdX.append(bx);
    });
  }
  const st = leerEstadoCotizacionActual();
  if (totMini) {
    totMini.innerHTML = `Total: <strong style="font-size:15px;color:#0f2922;">${fmtArs(st.total)}</strong> · PV: <strong>${fmtNum(st.total_pv)}</strong> · SV: <strong>${fmtNum(st.total_sv)}</strong>`;
  }
  renderizarCotizacionPreview();
}

function renderizarCotizacionPreview() {
  const box = el('cot-preview-sheet');
  if (!box) return;
  const c = leerEstadoCotizacionActual();
  const filasHtml = c.items.length
    ? c.items.map((it) => `
        <tr>
          <td><strong>${escaparHtml(it.producto_codigo)}</strong> · ${escaparHtml(it.producto_nombre)}</td>
          <td class="num">${fmtCant(it.cantidad)}</td>
          <td class="num">${fmtArs(it.precio_unitario)}</td>
          <td class="num" style="font-weight:700;">${fmtArs(it.subtotal)}</td>
        </tr>
      `).join('')
    : '<tr><td colspan="4" style="color:#64748b;text-align:center;padding:18px;">Todavía no agregaste productos.</td></tr>';

  box.innerHTML = `
    <div class="cot-sheet-head">
      <div>
        <div style="font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;opacity:.85;font-weight:700;">Centro de Servicio DXN</div>
        <div style="font-size:20px;font-weight:800;letter-spacing:-.02em;margin-top:2px;">COTIZACIÓN</div>
      </div>
      <div style="text-align:right;font-size:11.5px;line-height:1.45;">
        <div style="font-weight:800;font-size:13px;">${escaparHtml(c.numero)}</div>
        <div>Fecha: ${escaparHtml(fmtFechaArg(c.fecha))}</div>
        <div>Válida hasta: ${escaparHtml(fmtFechaArg(c.valida_hasta))}</div>
      </div>
    </div>
    <div class="cot-sheet-body">
      <div class="cot-sheet-meta">
        <div><small style="color:#64748b;display:block;font-size:10.5px;">Cliente / Socio</small><strong>${escaparHtml(c.cliente_nombre)}</strong>${c.codigo_socio ? ` <span style="color:#64748b;">(${escaparHtml(c.codigo_socio)})</span>` : ''}</div>
        <div><small style="color:#64748b;display:block;font-size:10.5px;">WhatsApp / Pago</small><strong>${escaparHtml(c.whatsapp || '—')}</strong> · ${escaparHtml(c.medio_pago)}</div>
        ${c.direccion_entrega ? `<div style="grid-column:1/-1;"><small style="color:#64748b;display:block;font-size:10.5px;">Ubicación de entrega</small><strong>${escaparHtml(c.direccion_entrega)}</strong></div>` : ''}
      </div>

      <table class="factura-tabla" style="font-size:12px;">
        <thead>
          <tr><th>Producto</th><th class="num">Cant.</th><th class="num">Unit.</th><th class="num">Subtotal</th></tr>
        </thead>
        <tbody>${filasHtml}</tbody>
      </table>

      <div class="cot-sheet-tot">
        <div style="font-size:11.5px;color:#4a665c;">
          ${c.descuento_pct > 0 ? `<div>Subtotal: ${fmtArs(c.subtotal)} · Desc. ${c.descuento_pct}% (−${fmtArs(c.descMonto)})</div>` : ''}
          <div>Puntos acumulados: <strong>${fmtNum(c.total_pv)} PV</strong> · ${fmtNum(c.total_sv)} SV</div>
          ${c.observaciones ? `<div style="margin-top:3px;color:#334e45;">Nota: ${escaparHtml(c.observaciones)}</div>` : ''}
        </div>
        <div style="text-align:right;">
          <div style="font-size:10.5px;text-transform:uppercase;letter-spacing:.06em;color:#4a665c;font-weight:700;">Total a pagar</div>
          <div class="cot-sheet-tot-num">${fmtArs(c.total)}</div>
        </div>
      </div>
    </div>
  `;
}

// Dibuja la cotización en un Canvas 2x nítido (0 dependencias, funciona offline y en Cloudflare!)
function generarCotizacionPngBlob(c) {
  return new Promise((resolve, reject) => {
    const W = 900;
    const pad = 44;
    const rowH = 42;
    const items = c.items || [];
    const tieneDir = Boolean(c.direccion_entrega);
    const tieneObs = Boolean(c.observaciones);
    const H = Math.max(540, 315 + (tieneDir ? 44 : 0) + Math.max(1, items.length) * rowH + (c.descuento_pct > 0 ? 28 : 0) + (tieneObs ? 34 : 0) + 120);

    const dpr = 2;
    const canvas = document.createElement('canvas');
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    // Fondo blanco
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);

    // Encabezado verde salvia/esmeralda
    const esCoral = document.body.dataset.theme !== 'emerald';
    const grad = ctx.createLinearGradient(0, 0, W, 125);
    grad.addColorStop(0, esCoral ? '#ff631e' : '#27b06e');
    grad.addColorStop(1, esCoral ? '#ef3038' : '#0d7a78');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, 128);

    // Franja carmesí sutil en Naranja Coral
    if (esCoral) {
      ctx.fillStyle = '#b20032';
      ctx.fillRect(0, 128, W, 4);
    }

    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = '700 13px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText('CENTRO DE SERVICIO DXN · ARGENTINA', pad, 44);

    ctx.fillStyle = '#ffffff';
    ctx.font = '800 32px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText('COTIZACIÓN', pad, 86);

    ctx.textAlign = 'right';
    ctx.font = '800 18px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText(c.numero, W - pad, 48);
    ctx.font = '500 14px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.fillText(`Fecha: ${fmtFechaArg(c.fecha)}`, W - pad, 74);
    ctx.fillText(`Válida hasta: ${fmtFechaArg(c.valida_hasta)}`, W - pad, 96);
    ctx.textAlign = 'left';

    // Tarjeta de datos del cliente
    let y = 154;
    const metaH = tieneDir ? 108 : 66;
    ctx.fillStyle = '#f5faf7';
    ctx.strokeStyle = '#ddebe4';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(pad, y, W - pad * 2, metaH, 14);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#5f776f';
    ctx.font = '700 11px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText('CLIENTE / SOCIO', pad + 18, y + 22);
    ctx.fillText('WHATSAPP · FORMA DE PAGO', W / 2 + 10, y + 22);

    ctx.fillStyle = '#132a24';
    ctx.font = '700 16px Inter, Segoe UI, Arial, sans-serif';
    const cliTxt = `${c.cliente_nombre}${c.codigo_socio ? ` (${c.codigo_socio})` : ''}`;
    ctx.fillText(cliTxt.slice(0, 42), pad + 18, y + 46);
    ctx.font = '600 14px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText(`${c.whatsapp || '—'} · ${c.medio_pago}`.slice(0, 42), W / 2 + 10, y + 46);

    if (tieneDir) {
      ctx.fillStyle = '#5f776f';
      ctx.font = '700 11px Inter, Segoe UI, Arial, sans-serif';
      ctx.fillText('UBICACIÓN DE ENTREGA', pad + 18, y + 72);
      ctx.fillStyle = '#132a24';
      ctx.font = '600 14px Inter, Segoe UI, Arial, sans-serif';
      ctx.fillText(c.direccion_entrega.slice(0, 88), pad + 18, y + 94);
    }

    // Cabecera de tabla
    y += metaH + 26;
    ctx.fillStyle = '#eef5f1';
    ctx.beginPath();
    ctx.roundRect(pad, y, W - pad * 2, 36, 8);
    ctx.fill();

    ctx.fillStyle = '#476359';
    ctx.font = '700 12px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText('PRODUCTO', pad + 14, y + 22);
    ctx.textAlign = 'right';
    ctx.fillText('CANT.', W - pad - 250, y + 22);
    ctx.fillText('P. UNIT.', W - pad - 135, y + 22);
    ctx.fillText('SUBTOTAL', W - pad - 14, y + 22);
    ctx.textAlign = 'left';

    y += 42;
    for (const it of items) {
      ctx.fillStyle = '#132a24';
      ctx.font = '700 14px Inter, Segoe UI, Arial, sans-serif';
      const nomProd = `${it.producto_codigo} · ${it.producto_nombre}`;
      ctx.fillText(nomProd.slice(0, 46), pad + 14, y + 24);

      ctx.textAlign = 'right';
      ctx.font = '600 14px Inter, Segoe UI, Arial, sans-serif';
      ctx.fillStyle = '#334e45';
      ctx.fillText(fmtCant(it.cantidad), W - pad - 250, y + 24);
      ctx.fillText(fmtArs(it.precio_unitario), W - pad - 135, y + 24);
      ctx.fillStyle = '#0f2922';
      ctx.font = '800 14.5px Inter, Segoe UI, Arial, sans-serif';
      ctx.fillText(fmtArs(it.subtotal), W - pad - 14, y + 24);
      ctx.textAlign = 'left';

      ctx.strokeStyle = '#e9f0ec';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad, y + rowH - 2);
      ctx.lineTo(W - pad, y + rowH - 2);
      ctx.stroke();
      y += rowH;
    }

    // Bloque Total
    y += 18;
    const totH = 92 + (c.descuento_pct > 0 ? 22 : 0) + (tieneObs ? 24 : 0);
    ctx.fillStyle = '#f2f8f5';
    ctx.strokeStyle = '#d3e6dc';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(pad, y, W - pad * 2, totH, 14);
    ctx.fill();
    ctx.stroke();

    let ly = y + 30;
    ctx.fillStyle = '#476359';
    ctx.font = '600 13.5px Inter, Segoe UI, Arial, sans-serif';
    if (c.descuento_pct > 0) {
      ctx.fillText(`Subtotal: ${fmtArs(c.subtotal)}  |  Descuento ${c.descuento_pct}% (−${fmtArs(c.descMonto)})`, pad + 20, ly);
      ly += 24;
    }
    ctx.fillText(`Puntos acumulados: ${fmtNum(c.total_pv)} PV · ${fmtNum(c.total_sv)} SV`, pad + 20, ly);
    if (tieneObs) {
      ly += 24;
      ctx.fillStyle = '#2d473e';
      ctx.fillText(`Nota: ${c.observaciones.slice(0, 62)}`, pad + 20, ly);
    }

    ctx.textAlign = 'right';
    ctx.fillStyle = '#476359';
    ctx.font = '700 12px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText('TOTAL A PAGAR', W - pad - 20, y + 32);
    ctx.fillStyle = esCoral ? '#c91834' : '#0d7a78';
    ctx.font = '800 34px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText(fmtArs(c.total), W - pad - 20, y + 72);
    ctx.textAlign = 'left';

    // Pie
    ctx.fillStyle = '#7b8f88';
    ctx.font = '500 12px Inter, Segoe UI, Arial, sans-serif';
    ctx.fillText('Presupuesto informativo · Sujeto a disponibilidad de stock al momento de confirmar.', pad, H - 24);

    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('No se pudo generar la imagen PNG.'));
    }, 'image/png');
  });
}

function construirHtmlCotizacionPdf(c) {
  const filas = (c.items || []).map((it) => `
    <tr>
      <td><strong>${escaparHtml(it.producto_codigo)}</strong> · ${escaparHtml(it.producto_nombre)}</td>
      <td style="text-align:right;">${fmtCant(it.cantidad)}</td>
      <td style="text-align:right;">${fmtArs(it.precio_unitario)}</td>
      <td style="text-align:right;">${fmtNum(it.cantidad * it.pv_unitario)}</td>
      <td style="text-align:right;font-weight:700;">${fmtArs(it.subtotal)}</td>
    </tr>
  `).join('');

  return `<!doctype html><html lang="es-AR"><head><meta charset="utf-8"><title>${escaparHtml(c.numero)}</title>
  <style>
    @page { size: A4; margin: 14mm; }
    body { font-family: Inter, "Segoe UI", Arial, sans-serif; color: #162b25; margin: 0; font-size: 13px; }
    .head { background: linear-gradient(135deg, #ff631e, #ef3038); color: #fff; padding: 20px 24px; border-radius: 12px; display: flex; justify-content: space-between; align-items: flex-start; }
    .meta { margin: 16px 0; padding: 14px 16px; background: #f5faf7; border: 1px solid #d9eae1; border-radius: 10px; display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; }
    th { background: #edf5f1; text-align: left; padding: 10px; font-size: 11px; text-transform: uppercase; color: #476359; border-bottom: 2px solid #cbe0d6; }
    td { padding: 10px; border-bottom: 1px solid #e7efeb; }
    .tot { margin-top: 18px; padding: 16px 20px; background: #f2f8f5; border: 1px solid #cce2d7; border-radius: 12px; display: flex; justify-content: space-between; align-items: center; }
    .big { font-size: 26px; font-weight: 800; color: #0f382e; }
  </style></head><body>
    <div class="head">
      <div><div style="font-size:11px;letter-spacing:.1em;opacity:.85;">CENTRO DE SERVICIO DXN · ARGENTINA</div><div style="font-size:26px;font-weight:800;margin-top:4px;">COTIZACIÓN</div></div>
      <div style="text-align:right;font-size:12.5px;line-height:1.5;"><div style="font-size:16px;font-weight:800;">${escaparHtml(c.numero)}</div><div>Fecha: ${escaparHtml(fmtFechaArg(c.fecha))}</div><div>Válida hasta: ${escaparHtml(fmtFechaArg(c.valida_hasta))}</div></div>
    </div>
    <div class="meta">
      <div><small style="color:#64748b;display:block;">Cliente / Socio</small><strong>${escaparHtml(c.cliente_nombre)}</strong>${c.codigo_socio ? ` (${escaparHtml(c.codigo_socio)})` : ''}</div>
      <div><small style="color:#64748b;display:block;">WhatsApp · Forma de pago</small><strong>${escaparHtml(c.whatsapp || '—')}</strong> · ${escaparHtml(c.medio_pago)}</div>
      ${c.direccion_entrega ? `<div style="grid-column:1/-1;"><small style="color:#64748b;display:block;">Ubicación de entrega</small><strong>${escaparHtml(c.direccion_entrega)}</strong>${c.ubicacion_maps_url ? ` — ${escaparHtml(c.ubicacion_maps_url)}` : ''}</div>` : ''}
    </div>
    <table>
      <thead><tr><th>Producto</th><th style="text-align:right;">Cant.</th><th style="text-align:right;">Precio Unit.</th><th style="text-align:right;">PV</th><th style="text-align:right;">Subtotal</th></tr></thead>
      <tbody>${filas}</tbody>
    </table>
    <div class="tot">
      <div style="font-size:12.5px;color:#3d5c52;">
        ${c.descuento_pct > 0 ? `<div>Subtotal: ${fmtArs(c.subtotal)} · Descuento ${c.descuento_pct}% (−${fmtArs(c.descMonto)})</div>` : ''}
        <div>Puntos: <strong>${fmtNum(c.total_pv)} PV</strong> · ${fmtNum(c.total_sv)} SV</div>
        ${c.observaciones ? `<div style="margin-top:4px;">Nota: ${escaparHtml(c.observaciones)}</div>` : ''}
      </div>
      <div style="text-align:right;"><div style="font-size:11px;color:#476359;font-weight:700;">TOTAL A PAGAR</div><div class="big">${fmtArs(c.total)}</div></div>
    </div>
    <p style="margin-top:20px;font-size:11px;color:#64748b;">Presupuesto informativo. Precios sujetos a disponibilidad de stock al momento de confirmar el pedido.</p>
  </body></html>`;
}

function construirTextoWhatsappCotizacion(c) {
  const lineas = [
    `Hola ${c.cliente_nombre}! Te paso tu *Cotización DXN (${c.numero})*:`,
    '',
    ...c.items.map((it) => `• ${fmtCant(it.cantidad)}x ${it.producto_nombre} — ${fmtArs(it.subtotal)}`),
    '',
    ...(c.descuento_pct > 0 ? [`Subtotal: ${fmtArs(c.subtotal)} · Descuento ${c.descuento_pct}%`] : []),
    `*Total: ${fmtArs(c.total)}* (${fmtNum(c.total_pv)} PV)`,
    `Forma de pago: ${c.medio_pago}`,
    `Válida hasta: ${fmtFechaArg(c.valida_hasta)}`,
  ];
  if (c.direccion_entrega) lineas.push(`Entrega: ${c.direccion_entrega}`);
  if (c.ubicacion_maps_url) lineas.push(`Ubicación: ${c.ubicacion_maps_url}`);
  if (c.observaciones) lineas.push(`Nota: ${c.observaciones}`);
  return lineas.join('\n');
}

function descargarBlobArchivo(blob, nombre) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombre;
  document.body.append(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1500);
}

async function exportarCotizacionImagen(opts = {}) {
  const c = leerEstadoCotizacionActual();
  if (!c.items.length) {
    mostrarMsg('cot-wa-msg', 'Agregá al menos un producto antes de generar la imagen.', 'error');
    return;
  }
  mostrarMsg('cot-wa-msg', 'Generando imagen PNG de alta nitidez…', 'info');
  try {
    const blob = await generarCotizacionPngBlob(c);
    let copiado = false;
    if (opts.copiar && navigator.clipboard && typeof ClipboardItem !== 'undefined') {
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        copiado = true;
      } catch {}
    }
    if (opts.descargar) {
      descargarBlobArchivo(blob, `${c.numero}.png`);
    }
    if (opts.abrirWhatsapp) {
      const tel = normalizarWhatsappAr(c.whatsapp);
      const txt = encodeURIComponent(construirTextoWhatsappCotizacion(c));
      const waUrl = tel ? `https://wa.me/${tel}?text=${txt}` : `https://wa.me/?text=${txt}`;
      window.open(waUrl, '_blank', 'noopener');
      if (cotizacionEditId && usuarioActual) {
        const sb = await obtenerSupabase();
        await sb.from('cotizaciones').update({ estado: 'enviada' }).eq('id', cotizacionEditId);
        await cargarHistorialCotizaciones();
      }
      mostrarMsg(
        'cot-wa-msg',
        copiado
          ? `¡Listo! Se abrió WhatsApp, se descargó ${c.numero}.png y la imagen quedó copiada: solo apretá Ctrl + V en el chat.`
          : `¡Listo! Se abrió WhatsApp y se descargó ${c.numero}.png para adjuntarla al chat.`,
        'ok'
      );
    } else if (opts.copiar) {
      mostrarMsg('cot-wa-msg', copiado ? 'Imagen copiada al portapapeles. Pegala en WhatsApp con Ctrl + V.' : 'Tu navegador bloqueó copiar imagen; se descargó el PNG.', copiado ? 'ok' : 'info');
      if (!copiado) descargarBlobArchivo(blob, `${c.numero}.png`);
    } else {
      mostrarMsg('cot-wa-msg', `Imagen ${c.numero}.png descargada.`, 'ok');
    }
  } catch (err) {
    mostrarMsg('cot-wa-msg', 'Error generando imagen: ' + (err?.message || err), 'error');
  }
}

async function exportarCotizacionPdf(abrirWhatsapp = false) {
  const c = leerEstadoCotizacionActual();
  if (!c.items.length) {
    mostrarMsg('cot-wa-msg', 'Agregá al menos un producto antes de generar el PDF.', 'error');
    return;
  }
  mostrarMsg('cot-wa-msg', 'Generando PDF profesional…', 'info');
  try {
    const htmlDoc = construirHtmlCotizacionPdf(c);
    const r = await fetch('/api/ventas/pdf-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ html: htmlDoc, numero: c.numero }),
    });
    if (r.ok && (r.headers.get('content-type') || '').includes('pdf')) {
      const blob = await r.blob();
      descargarBlobArchivo(blob, `${c.numero}.pdf`);
    } else {
      const w = window.open('', '_blank');
      if (w) {
        w.document.open();
        w.document.write(htmlDoc);
        w.document.close();
        w.focus();
        setTimeout(() => w.print(), 250);
      }
    }
    if (abrirWhatsapp) {
      const tel = normalizarWhatsappAr(c.whatsapp);
      const txt = encodeURIComponent(construirTextoWhatsappCotizacion(c));
      const waUrl = tel ? `https://wa.me/${tel}?text=${txt}` : `https://wa.me/?text=${txt}`;
      window.open(waUrl, '_blank', 'noopener');
      if (cotizacionEditId && usuarioActual) {
        const sb = await obtenerSupabase();
        await sb.from('cotizaciones').update({ estado: 'enviada' }).eq('id', cotizacionEditId);
        await cargarHistorialCotizaciones();
      }
      mostrarMsg('cot-wa-msg', `PDF ${c.numero}.pdf descargado y WhatsApp abierto para adjuntarlo al chat.`, 'ok');
    } else {
      mostrarMsg('cot-wa-msg', `PDF ${c.numero}.pdf descargado.`, 'ok');
    }
  } catch (err) {
    mostrarMsg('cot-wa-msg', 'Error generando PDF: ' + (err?.message || err), 'error');
  }
}

function resetearFormularioCotizacion() {
  cotizacionEditId = null;
  cotizacionNumeroActual = generarNumeroCotizacion();
  cotizacionItems = [];
  cotizacionSocioSel = null;
  const hoy = hoyIsoLocal();
  if (el('cot-editor-titulo')) el('cot-editor-titulo').textContent = 'Nueva cotización';
  if (el('cot-num-badge')) el('cot-num-badge').textContent = cotizacionNumeroActual;
  if (el('cot-socio-buscar')) el('cot-socio-buscar').value = '';
  if (el('cot-cliente-nombre')) el('cot-cliente-nombre').value = '';
  if (el('cot-whatsapp')) el('cot-whatsapp').value = '';
  if (el('cot-direccion')) el('cot-direccion').value = '';
  if (el('cot-maps-url')) el('cot-maps-url').value = '';
  if (el('cot-fecha')) el('cot-fecha').value = hoy;
  if (el('cot-valida-hasta')) el('cot-valida-hasta').value = sumarDiasIso(hoy, 3);
  if (el('cot-descuento')) el('cot-descuento').value = '0';
  if (el('cot-obs')) el('cot-obs').value = '';
  if (el('cot-wrap-sync-socio')) el('cot-wrap-sync-socio').hidden = true;
  mostrarMsg('cot-msg', '');
  mostrarMsg('cot-wa-msg', '');
  renderizarItemsCotizacion();
}

async function guardarCotizacionEnSupabase() {
  if (!usuarioActual) {
    mostrarMsg('cot-msg', 'Conectá tu cuenta arriba a la derecha para guardar cotizaciones.', 'error');
    return;
  }
  const c = leerEstadoCotizacionActual();
  if (!el('cot-cliente-nombre')?.value?.trim()) {
    mostrarMsg('cot-msg', 'Ingresá el nombre del cliente o elegí un socio.', 'error');
    return;
  }
  if (!c.items.length) {
    mostrarMsg('cot-msg', 'Agregá al menos un producto a la cotización.', 'error');
    return;
  }
  const btn = el('cot-btn-guardar');
  if (btn) btn.disabled = true;
  mostrarMsg('cot-msg', 'Guardando cotización…', 'info');
  try {
    const sb = await obtenerSupabase();
    const row = {
      numero: c.numero,
      fecha: c.fecha,
      valida_hasta: c.valida_hasta || null,
      socio_id: c.socio_id,
      codigo_socio: c.codigo_socio,
      cliente_nombre: c.cliente_nombre,
      whatsapp: c.whatsapp || null,
      direccion_entrega: c.direccion_entrega || null,
      ubicacion_maps_url: c.ubicacion_maps_url || null,
      medio_pago: c.medio_pago,
      descuento_pct: c.descuento_pct,
      subtotal: c.subtotal,
      total: c.total,
      total_pv: c.total_pv,
      total_sv: c.total_sv,
      observaciones: c.observaciones || null,
      creado_por_nombre: usuarioActual.nombre || usuarioActual.email || '',
    };

    let cotId = cotizacionEditId;
    if (cotId) {
      const { error } = await sb.from('cotizaciones').update(row).eq('id', cotId);
      if (error) throw error;
      await sb.from('cotizaciones_items').delete().eq('cotizacion_id', cotId);
    } else {
      const { data, error } = await sb.from('cotizaciones').insert(row).select('id, numero').single();
      if (error) throw error;
      cotId = data.id;
      cotizacionEditId = cotId;
      cotizacionNumeroActual = data.numero;
    }

    const filasItems = c.items.map((it) => ({
      cotizacion_id: cotId,
      producto_codigo: it.producto_codigo,
      producto_nombre: it.producto_nombre,
      cantidad: it.cantidad,
      precio_unitario: it.precio_unitario,
      pv_unitario: it.pv_unitario,
      sv_unitario: it.sv_unitario,
      subtotal: it.subtotal,
    }));
    const { error: eIt } = await sb.from('cotizaciones_items').insert(filasItems);
    if (eIt) throw eIt;

    // Si eligió un socio y marcó guardar contacto/ubicación en su ficha, actualizar socios también!
    if (c.codigo_socio && el('cot-chk-sync-socio')?.checked && (c.whatsapp || c.direccion_entrega || c.ubicacion_maps_url)) {
      await sb.from('socios').update({
        telefono: c.whatsapp || undefined,
        whatsapp: c.whatsapp || null,
        direccion_entrega: c.direccion_entrega || null,
        ubicacion_maps_url: c.ubicacion_maps_url || null,
      }).eq('codigo_socio', c.codigo_socio);
    }

    if (el('cot-editor-titulo')) el('cot-editor-titulo').textContent = `Editando ${cotizacionNumeroActual}`;
    if (el('cot-num-badge')) el('cot-num-badge').textContent = cotizacionNumeroActual;
    mostrarMsg('cot-msg', `Cotización ${cotizacionNumeroActual} guardada correctamente.`, 'ok');
    await cargarHistorialCotizaciones();
  } catch (err) {
    const m = err?.message || String(err);
    if (err?.code === 'PGRST205' || /cotizaciones/i.test(m)) {
      mostrarMsg('cot-msg', 'Primero ejecutá supabase/migrations/007_cotizaciones_y_entrega_socios.sql en el SQL Editor de Supabase.', 'error');
    } else {
      mostrarMsg('cot-msg', 'Error guardando cotización: ' + m, 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderizarHistorialCotizaciones() {
  const tbody = el('cot-hist-body');
  if (!tbody) return;
  tbody.replaceChildren();
  const filEst = el('cot-fil-estado')?.value || '';
  const q = (el('cot-fil-buscar')?.value || '').trim().toLocaleLowerCase('es');

  const lista = cacheCotizaciones.filter((c) => {
    if (filEst && c.estado !== filEst) return false;
    if (q) {
      const txt = `${c.numero} ${c.cliente_nombre} ${c.codigo_socio || ''} ${c.whatsapp || ''} ${c.direccion_entrega || ''}`.toLocaleLowerCase('es');
      if (!txt.includes(q)) return false;
    }
    return true;
  });

  if (!lista.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 7;
    td.style.color = '#64748b';
    td.textContent = 'Todavía no hay cotizaciones guardadas.';
    return;
  }

  for (const c of lista) {
    const tr = tbody.insertRow();
    tr.className = 'clickeable';
    tr.insertCell().textContent = fmtFechaArg(c.fecha);
    tr.insertCell().innerHTML = `<strong>${escaparHtml(c.numero)}</strong>`;
    tr.insertCell().innerHTML = `<strong>${escaparHtml(c.cliente_nombre)}</strong>${c.codigo_socio ? `<div style="font-size:11px;color:#64748b;">${escaparHtml(c.codigo_socio)}</div>` : ''}`;
    tr.insertCell().innerHTML = `<div>${escaparHtml(c.whatsapp || '—')}</div>${c.direccion_entrega ? `<div style="font-size:11px;color:#5a7368;">${escaparHtml(c.direccion_entrega)}</div>` : ''}`;

    const tdEst = tr.insertCell();
    const estCls = c.estado === 'aceptada' ? 'pill-ing' : c.estado === 'enviada' ? 'pill-trf' : '';
    tdEst.innerHTML = `<span class="pill-est ${estCls}">${escaparHtml(c.estado || 'borrador')}</span>`;

    const tdTot = tr.insertCell();
    tdTot.className = 'num';
    tdTot.style.fontWeight = '750';
    tdTot.textContent = fmtArs(c.total);

    const tdAcc = tr.insertCell();
    tdAcc.style.whiteSpace = 'nowrap';
    const bAbrir = document.createElement('button');
    bAbrir.type = 'button';
    bAbrir.className = 'dash-mini-btn';
    bAbrir.textContent = 'Abrir';
    bAbrir.addEventListener('click', (e) => { e.stopPropagation(); abrirCotizacionGuardada(c); });
    tdAcc.append(bAbrir);

    if (c.estado !== 'aceptada') {
      const bOk = document.createElement('button');
      bOk.type = 'button';
      bOk.className = 'dash-mini-btn';
      bOk.style.marginLeft = '4px';
      bOk.textContent = 'Aceptada';
      bOk.addEventListener('click', async (e) => {
        e.stopPropagation();
        const sb = await obtenerSupabase();
        await sb.from('cotizaciones').update({ estado: 'aceptada' }).eq('id', c.id);
        await cargarHistorialCotizaciones();
      });
      tdAcc.append(bOk);
    }

    tr.addEventListener('click', () => abrirCotizacionGuardada(c));
  }
}

async function abrirCotizacionGuardada(c) {
  try {
    const sb = await obtenerSupabase();
    const { data: items } = await sb.from('cotizaciones_items').select('*').eq('cotizacion_id', c.id);
    cotizacionEditId = c.id;
    cotizacionNumeroActual = c.numero;
    cotizacionSocioSel = c.codigo_socio ? { id: c.socio_id, codigo_socio: c.codigo_socio, nombre: c.cliente_nombre } : null;
    cotizacionItems = (items || []).map((it) => ({
      producto_codigo: it.producto_codigo,
      producto_nombre: it.producto_nombre,
      cantidad: Number(it.cantidad || 1),
      precio_unitario: Number(it.precio_unitario || 0),
      pv_unitario: Number(it.pv_unitario || 0),
      sv_unitario: Number(it.sv_unitario || 0),
    }));
    if (el('cot-editor-titulo')) el('cot-editor-titulo').textContent = `Editando ${c.numero}`;
    if (el('cot-num-badge')) el('cot-num-badge').textContent = c.numero;
    if (el('cot-socio-buscar')) el('cot-socio-buscar').value = c.codigo_socio || '';
    if (el('cot-cliente-nombre')) el('cot-cliente-nombre').value = c.cliente_nombre || '';
    if (el('cot-whatsapp')) el('cot-whatsapp').value = c.whatsapp || '';
    if (el('cot-direccion')) el('cot-direccion').value = c.direccion_entrega || '';
    if (el('cot-maps-url')) el('cot-maps-url').value = c.ubicacion_maps_url || '';
    if (el('cot-fecha')) el('cot-fecha').value = c.fecha || hoyIsoLocal();
    if (el('cot-valida-hasta')) el('cot-valida-hasta').value = c.valida_hasta || '';
    if (el('cot-medio-pago')) el('cot-medio-pago').value = c.medio_pago || 'Efectivo / Transferencia';
    if (el('cot-descuento')) el('cot-descuento').value = String(c.descuento_pct || 0);
    if (el('cot-obs')) el('cot-obs').value = c.observaciones || '';
    if (el('cot-wrap-sync-socio')) el('cot-wrap-sync-socio').hidden = !c.codigo_socio;
    renderizarItemsCotizacion();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    mostrarMsg('cot-msg', 'No se pudo cargar la cotización: ' + (err?.message || err), 'error');
  }
}

async function cargarHistorialCotizaciones() {
  const aviso = el('cot-aviso-sql');
  if (aviso) aviso.hidden = true;
  if (!usuarioActual) return;
  try {
    const sb = await obtenerSupabase();
    const { data, error } = await sb
      .from('cotizaciones')
      .select('*')
      .order('fecha', { ascending: false })
      .order('creado_en', { ascending: false })
      .limit(120);
    if (error) {
      if (error.code === 'PGRST205' || /cotizaciones/i.test(error.message || '')) {
        if (aviso) {
          aviso.hidden = false;
          aviso.textContent = 'Para guardar historial y WhatsApp/ubicación de socios en Supabase, ejecutá una sola vez supabase/migrations/007_cotizaciones_y_entrega_socios.sql en el SQL Editor (igual ya podés armar y enviar cotizaciones en PNG/PDF).';
        }
        return;
      }
      throw error;
    }
    cacheCotizaciones = data || [];
    renderizarHistorialCotizaciones();
  } catch (err) {
    mostrarMsg('cot-msg', 'Aviso historial: ' + (err?.message || err), 'error');
  }
}

async function cargarCotizacionesModulo(forzar = false) {
  if (!cotizacionNumeroActual) resetearFormularioCotizacion();
  if (!catalogoProductos.length || forzar) {
    await cargarCatalogosParaPedidos();
  }
  const selProd = el('cot-sel-prod');
  if (selProd && catalogoProductos.length) {
    const prev = selProd.value;
    selProd.replaceChildren(new Option('— Elegí un producto DXN —', ''));
    for (const p of catalogoProductos) {
      selProd.append(new Option(`${p.codigo} — ${p.nombre} ($${fmtNum(p.precio_unitario)} · PV ${p.pv_unitario || 0} · ${Number(p.stock_actual || 0) <= 0 ? 'SIN STOCK' : 'Stock ' + p.stock_actual})`, p.codigo));
    }
    if (prev) selProd.value = prev;
  }
  refrescarBuscadoresProducto();

  if (usuarioActual) {
    try {
      const sb = await obtenerSupabase();
      const { data, error } = await sb
        .from('socios')
        .select('id, codigo_socio, nombre, telefono, whatsapp, direccion_entrega, ubicacion_maps_url')
        .order('nombre')
        .limit(800);
      if (!error && data) {
        cacheSociosCot = data;
      } else {
        // Si aún no corrió 007, usar socios básicos
        const { data: bas } = await sb.from('socios').select('id, codigo_socio, nombre, telefono').order('nombre').limit(800);
        cacheSociosCot = bas || [];
      }
      const dl = el('datalist-socios-cot');
      if (dl) {
        dl.replaceChildren();
        for (const s of cacheSociosCot) {
          const opt = document.createElement('option');
          opt.value = s.codigo_socio;
          opt.label = `${s.nombre}${s.whatsapp || s.telefono ? ' · ' + (s.whatsapp || s.telefono) : ''}`;
          dl.append(opt);
        }
      }
    } catch {}
    await cargarHistorialCotizaciones();
  }
  renderizarCotizacionPreview();
}


// ===========================================================================
// FACTURACIÓN ELECTRÓNICA ARCA (AUTOGESTIÓN CERTIFICADO + EMISIÓN CAE + PDF)
// ===========================================================================

let arcaEstadoCache = null;
let arcaItemsEmitir = [];
let arcaFacturasCache = [];
let arcaVentaDxnOrigen = '';

let arcaProximoInfo = null;
let arcaCashBillsLista = [];
let arcaCashBillsSel = new Set();
let arcaFacturadosMap = {};

function abrirModalConfigArca() {
  const m = el('modal-arca-config');
  if (m) m.hidden = false;
}

function seleccionarModoModalNuevaFactura(modo) {
  const esCb = modo !== 'emitir';
  if (el('arca-sec-cashbills')) el('arca-sec-cashbills').hidden = !esCb;
  if (el('arca-sec-emitir')) el('arca-sec-emitir').hidden = esCb;
  const bCb = el('arca-modo-cashbills');
  const bMan = el('arca-modo-manual');
  if (bCb) bCb.classList.toggle('btn-primario', esCb);
  if (bMan) bMan.classList.toggle('btn-primario', !esCb);
  if (esCb) {
    if (!arcaCashBillsLista.length) cargarCashBillsParaFacturar();
    actualizarProximoNumeroArca(Number(el('arca-cb-tipo-comp')?.value || 6));
  } else {
    actualizarProximoNumeroArca(Number(el('arca-f-tipo')?.value || 6));
  }
}

function abrirModalNuevaFacturaArca(modo = 'cashbills') {
  const m = el('modal-arca-nueva');
  if (m) m.hidden = false;
  seleccionarModoModalNuevaFactura(modo);
}

function seleccionarTabArca(tab) {
  if (tab === 'config') abrirModalConfigArca();
  else if (tab === 'emitir') abrirModalNuevaFacturaArca('emitir');
  else if (tab === 'cashbills') abrirModalNuevaFacturaArca('cashbills');
  else cargarHistorialFacturasArca();
}

async function actualizarProximoNumeroArca(cbteTipo = null) {
  const badge = el('arca-prox-badge');
  const tipo = Number(cbteTipo || el('arca-cb-tipo-comp')?.value || el('arca-f-tipo')?.value || 6);
  if (badge) badge.textContent = 'Consultando próximo N° en ARCA…';
  try {
    const r = await fetch(`/api/arca/proximo-numero?cbte_tipo=${encodeURIComponent(tipo)}`, { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) {
      arcaProximoInfo = null;
      if (badge) badge.textContent = 'Próximo N° ARCA: cargá certificado';
      actualizarResumenSeleccionCashBills();
      return null;
    }
    arcaProximoInfo = d;
    const txtProx = `Próxima ${d.tipo_nombre}: ${d.proximo_formateado}`;
    const titProx = `Último autorizado en ARCA: ${d.ultimo} → Próximo: ${d.proximo} (${d.entorno === 'homo' ? 'Homologación' : 'Producción'})`;
    for (const b of [badge, el('arca-modal-prox-badge')]) {
      if (b) { b.textContent = txtProx; b.title = titProx; }
    }
    const pvLbl = el('arca-emit-pv-lbl');
    if (pvLbl) {
      pvLbl.textContent = `Se emitirá: ${d.tipo_nombre} ${d.proximo_formateado} (último en ARCA: ${d.ultimo})`;
    }
    actualizarResumenSeleccionCashBills();
    return d;
  } catch {
    if (badge) badge.textContent = 'Próximo N° ARCA: sin conexión';
    return null;
  }
}

function setRangoCashBillsArca(desdeIso, hastaIso) {
  if (el('arca-cb-desde')) el('arca-cb-desde').value = desdeIso;
  if (el('arca-cb-hasta')) el('arca-cb-hasta').value = hastaIso;
  if (el('arca-cb-dia')) el('arca-cb-dia').value = desdeIso === hastaIso ? desdeIso : '';
  cargarCashBillsParaFacturar();
}

async function cargarCashBillsParaFacturar() {
  const tbody = el('arca-cb-body');
  if (!tbody) return;
  mostrarMsg('arca-cb-msg', '');

  const hoy = hoyIsoLocal();
  if (!el('arca-cb-desde').value) el('arca-cb-desde').value = sumarDiasIso(hoy, -6);
  if (!el('arca-cb-hasta').value) el('arca-cb-hasta').value = hoy;
  if (!el('arca-cb-fecha-emision').value) el('arca-cb-fecha-emision').value = hoy;

  const desde = el('arca-cb-desde').value;
  const hasta = el('arca-cb-hasta').value;
  tbody.innerHTML = '<tr><td colspan="7" style="color:#64748b;">Consultando Cash Bills en Supabase y estado en ARCA…</td></tr>';

  try {
    // 1. Traer mapa de ventas ya facturadas en ARCA (evita duplicados!)
    const rMap = await fetch('/api/arca/facturados-map', { cache: 'no-store' }).catch(() => null);
    const dMap = rMap && rMap.ok ? await rMap.json().catch(() => ({})) : {};
    arcaFacturadosMap = dMap.facturados || {};

    if (!usuarioActual) {
      tbody.innerHTML = '<tr><td colspan="7" style="color:#64748b;">Conectá tu cuenta de Supabase arriba a la derecha para ver los Cash Bills.</td></tr>';
      return;
    }

    const sb = await obtenerSupabase();
    const origen = el('arca-cb-origen')?.value || 'cb';
    let filas = [];
    let off = 0;
    while (off < 2000) {
      let q = sb
        .from('ventas_transacciones')
        .select('numero_transaccion, fecha_venta, codigo_socio, nombre_socio, cantidad, importe, datos_origen')
        .order('fecha_venta', { ascending: false })
        .order('numero_transaccion', { ascending: false })
        .range(off, off + 499);
      if (desde) q = q.gte('fecha_venta', desde);
      if (hasta) q = q.lte('fecha_venta', hasta);
      if (origen === 'cb') q = q.like('numero_transaccion', '%-SC%');
      const { data, error } = await q;
      if (error) throw error;
      if (!data?.length) break;
      filas = filas.concat(data);
      if (data.length < 500) break;
      off += 500;
    }

    // Deduplicar por numero_transaccion (por si hay filas múltiples)
    const mapa = new Map();
    for (const r of filas) {
      const num = String(r.numero_transaccion || '').trim();
      if (!num) continue;
      if (!mapa.has(num)) {
        mapa.set(num, {
          numero: num,
          fecha: r.fecha_venta || '',
          codigo_socio: r.codigo_socio || '',
          nombre_socio: r.nombre_socio || '',
          cantidad: Number(r.cantidad || 1),
          importe: Number(r.importe || 0),
          datos_origen: r.datos_origen || {},
        });
      }
    }
    arcaCashBillsLista = Array.from(mapa.values());
    // Conservar solo selecciones que sigan existiendo y no estén facturadas
    const validos = new Set(arcaCashBillsLista.filter((x) => !arcaFacturadosMap[x.numero]).map((x) => x.numero));
    for (const k of Array.from(arcaCashBillsSel)) {
      if (!validos.has(k)) arcaCashBillsSel.delete(k);
    }
    renderizarTablaCashBillsArca();
  } catch (err) {
    mostrarMsg('arca-cb-msg', 'Error cargando Cash Bills: ' + (err?.message || err), 'error');
    tbody.innerHTML = '<tr><td colspan="7" style="color:#b91c1c;">No se pudieron cargar los Cash Bills.</td></tr>';
  }
}

function obtenerCashBillsVisibles() {
  const soloPend = el('arca-cb-solo-pend')?.checked ?? true;
  const q = (el('arca-cb-buscar')?.value || '').trim().toLocaleLowerCase('es');
  return arcaCashBillsLista.filter((v) => {
    if (soloPend && arcaFacturadosMap[v.numero]) return false;
    if (q) {
      const txt = `${v.numero} ${v.codigo_socio} ${v.nombre_socio} ${fmtFechaArg(v.fecha)}`.toLocaleLowerCase('es');
      if (!txt.includes(q)) return false;
    }
    return true;
  });
}

function renderizarChipsDiasCashBills(visibles) {
  const bar = el('arca-cb-dias-bar');
  if (!bar) return;
  bar.replaceChildren();
  const porDia = new Map();
  for (const v of visibles) {
    if (!v.fecha || arcaFacturadosMap[v.numero]) continue;
    if (!porDia.has(v.fecha)) porDia.set(v.fecha, []);
    porDia.get(v.fecha).push(v.numero);
  }
  if (!porDia.size) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const lbl = document.createElement('span');
  lbl.style.cssText = 'font-size:11.5px;font-weight:700;color:#64748b;margin-right:2px;';
  lbl.textContent = 'Seleccionar por día:';
  bar.append(lbl);

  for (const [fIso, nums] of porDia.entries()) {
    const todosSel = nums.every((n) => arcaCashBillsSel.has(n));
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'arca-dia-chip';
    chip.dataset.sel = todosSel ? 'true' : 'false';
    chip.textContent = `${fmtFechaArg(fIso).slice(0, 5)} (${nums.length})`;
    chip.title = todosSel ? `Quitar todos los del ${fmtFechaArg(fIso)}` : `Seleccionar los ${nums.length} Cash Bills del ${fmtFechaArg(fIso)}`;
    chip.addEventListener('click', () => {
      if (todosSel) nums.forEach((n) => arcaCashBillsSel.delete(n));
      else nums.forEach((n) => arcaCashBillsSel.add(n));
      renderizarTablaCashBillsArca();
    });
    bar.append(chip);
  }
}

function actualizarResumenSeleccionCashBills() {
  const resEl = el('arca-cb-sel-resumen');
  const rngEl = el('arca-cb-sel-rango');
  const bPrev = el('arca-cb-btn-preview');
  const bCons = el('arca-cb-btn-consolidar');
  const bLote = el('arca-cb-btn-lote');
  const selItems = arcaCashBillsLista.filter((v) => arcaCashBillsSel.has(v.numero) && !arcaFacturadosMap[v.numero]);
  const cant = selItems.length;
  const tot = selItems.reduce((a, v) => a + Number(v.importe || 0), 0);

  if (resEl) resEl.textContent = `${cant} Cash Bill(s) seleccionado(s) · Total: ${fmtArs(tot)}`;
  if (bPrev) bPrev.disabled = cant === 0;
  if (bCons) bCons.disabled = cant === 0;
  if (bLote) bLote.disabled = cant === 0;

  if (rngEl) {
    if (cant === 0) {
      rngEl.textContent = arcaProximoInfo
        ? `Próxima disponible en ARCA: ${arcaProximoInfo.tipo_nombre} ${arcaProximoInfo.proximo_formateado}`
        : 'Tildá Cash Bills (1 por 1, por día o todo el período) para facturarlos en ARCA.';
    } else if (arcaProximoInfo) {
      const pvStr = String(arcaProximoInfo.pto_vta).padStart(5, '0');
      const ini = arcaProximoInfo.proximo;
      const fin = ini + cant - 1;
      const iniFmt = `${pvStr}-${String(ini).padStart(8, '0')}`;
      const finFmt = `${pvStr}-${String(fin).padStart(8, '0')}`;
      rngEl.textContent = cant === 1
        ? `Se emitirá ${arcaProximoInfo.tipo_nombre} ${iniFmt}`
        : `En 1 factura: ${iniFmt} · Si facturás 1 por 1: del ${iniFmt} al ${finFmt}`;
    } else {
      rngEl.textContent = `${cant} comprobante(s) listo(s) para facturar.`;
    }
  }
}

function renderizarTablaCashBillsArca() {
  const tbody = el('arca-cb-body');
  const chkAll = el('arca-cb-chk-all');
  if (!tbody) return;
  tbody.replaceChildren();

  const visibles = obtenerCashBillsVisibles();
  renderizarChipsDiasCashBills(visibles);

  const pendVis = visibles.filter((v) => !arcaFacturadosMap[v.numero]);
  if (chkAll) {
    chkAll.checked = pendVis.length > 0 && pendVis.every((v) => arcaCashBillsSel.has(v.numero));
  }

  if (!visibles.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell(); td.colSpan = 7; td.style.color = '#64748b';
    td.textContent = 'No hay Cash Bills para el período y filtros seleccionados.';
    actualizarResumenSeleccionCashBills();
    return;
  }

  for (const v of visibles) {
    const fac = arcaFacturadosMap[v.numero];
    const tr = tbody.insertRow();
    const tdChk = tr.insertCell();
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.style.cssText = 'width:auto;padding:0;cursor:pointer;';
    chk.disabled = Boolean(fac);
    chk.checked = !fac && arcaCashBillsSel.has(v.numero);
    chk.addEventListener('change', () => {
      if (chk.checked) arcaCashBillsSel.add(v.numero);
      else arcaCashBillsSel.delete(v.numero);
      renderizarChipsDiasCashBills(visibles);
      actualizarResumenSeleccionCashBills();
    });
    tdChk.append(chk);

    tr.insertCell().textContent = fmtFechaArg(v.fecha);
    const tdNum = tr.insertCell();
    const bDet = document.createElement('button');
    bDet.type = 'button';
    bDet.className = 'link-inline';
    bDet.textContent = v.numero;
    bDet.addEventListener('click', () => abrirDetalleVentaPorDatos({ numero: v.numero, fecha: v.fecha, socioCodigo: v.codigo_socio, socioNombre: v.nombre_socio, importe: v.importe }));
    tdNum.append(bDet);

    tr.insertCell().innerHTML = `<strong>${escaparHtml(v.nombre_socio || '—')}</strong>${v.codigo_socio ? `<div style="font-size:11px;color:#64748b;">${escaparHtml(v.codigo_socio)}</div>` : ''}`;
    const tdQ = tr.insertCell(); tdQ.className = 'num'; tdQ.textContent = fmtCant(v.cantidad);
    const tdImp = tr.insertCell(); tdImp.className = 'num'; tdImp.style.fontWeight = '700'; tdImp.textContent = fmtArs(v.importe);

    const tdEst = tr.insertCell();
    if (fac) {
      tdEst.innerHTML = `<a href="${urlPdfFacturaArca(fac.id)}" target="_blank" rel="noopener" class="st-pill st-pill-ok" style="text-decoration:none;" title="Descargar / Imprimir PDF oficial (CAE ${escaparHtml(fac.cae)})">Facturado · ${escaparHtml(fac.numero_formateado)}</a>`;
    } else {
      tdEst.innerHTML = '<span class="st-pill st-pill-bajo">Sin facturar</span>';
    }
  }
  actualizarResumenSeleccionCashBills();
}

const ARCA_MODO_DETALLE_LBL = {
  solo_cb: 'Solo Nº de Cash Bill',
  cb_cliente: 'Cash Bill + Nombre del cliente',
  productos: 'Productos agrupados',
};

async function construirItemsCashBillsSegunModo(listaCbs, modo) {
  const m = modo || 'cb_cliente';
  if (m === 'solo_cb') {
    return {
      items: listaCbs.map((v) => ({
        codigo: v.numero,
        nombre: `Cash Bill ${v.numero}`,
        cantidad: 1,
        precio_unitario: Number(v.importe || 0),
      })),
      sin_desglose: 0,
    };
  }
  if (m === 'cb_cliente') {
    return {
      items: listaCbs.map((v) => ({
        codigo: v.numero,
        nombre: `Cash Bill ${v.numero} — ${v.nombre_socio || v.codigo_socio || 'Cliente'} (${fmtFechaArg(v.fecha)})`,
        cantidad: 1,
        precio_unitario: Number(v.importe || 0),
      })),
      sin_desglose: 0,
    };
  }
  // modo === 'productos': agrupa los productos reales desde el índice SQLite / caché / DXN cuadrando exacto con el total real
  const precios_catalogo = {};
  for (const p of catalogoProductos || []) {
    if (p.codigo) precios_catalogo[p.codigo] = Number(p.precio_unitario || 0);
  }
  const cashbills = listaCbs.map((v) => ({
    numero: v.numero,
    importe: Number(v.importe || 0),
    items_cache: v.datos_origen?.resumen_venta?.items || [],
  }));
  const r = await fetch('/api/arca/productos-cashbills', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cashbills, precios_catalogo }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) {
    throw new Error(d.detail || 'No se pudieron agrupar los productos de los Cash Bills.');
  }
  return {
    items: d.items || [],
    sin_desglose: Number(d.sin_desglose || 0),
  };
}

async function abrirVistaPreviaFacturaArca() {
  if (!arcaItemsEmitir.length) {
    mostrarMsg('arca-emit-msg', 'Agregá al menos un producto o concepto para ver la vista previa de prueba.', 'error');
    return;
  }
  const btnPrev = el('arca-btn-preview');
  if (btnPrev) btnPrev.disabled = true;
  mostrarMsg('arca-emit-msg', 'Generando vista previa de prueba de la factura A4…', 'info');
  try {
    const tipo = Number(el('arca-f-tipo')?.value || 6);
    const r = await fetch('/api/arca/preview-html', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cbte_tipo: tipo,
        fecha: el('arca-f-fecha')?.value || hoyIsoLocal(),
        cond_iva_receptor: Number(el('arca-f-cond-iva')?.value || 5),
        doc_tipo: Number(el('arca-f-doc-tipo')?.value || 99),
        doc_nro: (el('arca-f-doc-nro')?.value || '').trim() || '0',
        cliente_nombre: (el('arca-f-cliente')?.value || '').trim() || 'Consumidor Final',
        observaciones: (el('arca-f-obs')?.value || '').trim(),
        cbte_nro_estimado: arcaProximoInfo && Number(arcaProximoInfo.cbte_tipo) === tipo ? Number(arcaProximoInfo.proximo || 0) : 0,
        items: arcaItemsEmitir,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || 'No se pudo generar la vista previa.');
    mostrarMsg('arca-emit-msg', '');
    const iframe = el('arca-preview-iframe');
    if (iframe) iframe.srcdoc = d.html || '';
    const sub = el('map-subtitulo');
    const total = arcaItemsEmitir.reduce((a, i) => a + Number(i.cantidad || 0) * Number(i.precio_unitario || 0), 0);
    if (sub) {
      sub.textContent = `Nº estimado ${d.numero_estimado || '—'} · ${arcaItemsEmitir.length} línea(s) · Total ${fmtArs(total)} · Todavía NO emitida en ARCA.`;
    }
    const modal = el('modal-arca-preview');
    if (modal) modal.hidden = false;
  } catch (err) {
    mostrarMsg('arca-emit-msg', err?.message || String(err), 'error');
  } finally {
    if (btnPrev) btnPrev.disabled = false;
  }
}

async function cargarCashBillsSeleccionadosEnUnaFactura({ abrirPreview = false } = {}) {
  const sel = arcaCashBillsLista
    .filter((v) => arcaCashBillsSel.has(v.numero) && !arcaFacturadosMap[v.numero])
    .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)) || a.numero.localeCompare(b.numero));
  if (!sel.length) return;

  const tipo = el('arca-cb-tipo-comp')?.value || '6';
  const fechaEm = el('arca-cb-fecha-emision')?.value || hoyIsoLocal();
  const modo = el('arca-cb-modo-detalle')?.value || 'cb_cliente';

  const bPrev = el('arca-cb-btn-preview');
  const bCons = el('arca-cb-btn-consolidar');
  const bLote = el('arca-cb-btn-lote');
  if (bPrev) bPrev.disabled = true;
  if (bCons) bCons.disabled = true;
  if (bLote) bLote.disabled = true;

  if (modo === 'productos') {
    mostrarMsg('arca-cb-msg', `Agrupando productos reales de ${sel.length} Cash Bill(s)…`, 'info');
  }

  try {
    const res = await construirItemsCashBillsSegunModo(sel, modo);
    if (el('arca-f-tipo')) el('arca-f-tipo').value = tipo;
    if (el('arca-f-fecha')) el('arca-f-fecha').value = fechaEm;

    if (sel.length === 1) {
      const v = sel[0];
      arcaVentaDxnOrigen = v.numero;
      if (el('arca-f-cliente')) el('arca-f-cliente').value = v.nombre_socio || 'Consumidor Final';
      if (el('arca-f-obs')) el('arca-f-obs').value = `Cash Bill DXN ${v.numero} (${fmtFechaArg(v.fecha)})`;
    } else {
      arcaVentaDxnOrigen = sel.map((v) => v.numero).join(',');
      const fechas = [...new Set(sel.map((v) => fmtFechaArg(v.fecha)))];
      if (el('arca-f-cliente')) el('arca-f-cliente').value = 'Consumidor Final';
      if (el('arca-f-doc-tipo')) el('arca-f-doc-tipo').value = '99';
      if (el('arca-f-doc-nro')) el('arca-f-doc-nro').value = '0';
      if (el('arca-f-cond-iva')) el('arca-f-cond-iva').value = '5';
      if (el('arca-f-obs')) el('arca-f-obs').value = `Consolidado ${sel.length} Cash Bills DXN (${fechas.slice(0, 3).join(', ')})`;
    }

    arcaItemsEmitir = res.items;
    mostrarMsg('arca-cb-msg', '');
    seleccionarTabArca('emitir');
    renderizarItemsArca();
    const extraSin = res.sin_desglose > 0 ? ` (${res.sin_desglose} sin detalle de ítems se sumaron como Cash Bill).` : '';
    mostrarMsg(
      'arca-emit-msg',
      `Se cargaron ${arcaItemsEmitir.length} línea(s) en modo "${ARCA_MODO_DETALLE_LBL[modo] || modo}" desde ${sel.length} Cash Bill(s).${extraSin}`,
      'info'
    );
    if (abrirPreview) {
      await abrirVistaPreviaFacturaArca();
    }
  } catch (err) {
    mostrarMsg('arca-cb-msg', err?.message || String(err), 'error');
  } finally {
    actualizarResumenSeleccionCashBills();
  }
}

async function facturarCashBillsUnoPorUnoEnLote() {
  const sel = arcaCashBillsLista
    .filter((v) => arcaCashBillsSel.has(v.numero) && !arcaFacturadosMap[v.numero])
    .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)) || a.numero.localeCompare(b.numero));
  if (!sel.length) return;

  const tipo = Number(el('arca-cb-tipo-comp')?.value || 6);
  const fechaEm = el('arca-cb-fecha-emision')?.value || hoyIsoLocal();
  const modo = el('arca-cb-modo-detalle')?.value || 'cb_cliente';
  const total = sel.reduce((a, v) => a + Number(v.importe || 0), 0);
  const prox = await actualizarProximoNumeroArca(tipo);
  const pvStr = String(prox?.pto_vta || arcaEstadoCache?.config?.punto_venta || 5).padStart(5, '0');
  const ini = prox?.proximo || 1;
  const fin = ini + sel.length - 1;
  const tipoNom = prox?.tipo_nombre || 'Factura';
  const env = arcaEstadoCache?.config?.entorno || 'prod';

  const ok = confirm(
    `¿Confirmás emitir ${sel.length} ${tipoNom}(s) UNA POR UNA en ARCA (${env === 'homo' ? 'HOMOLOGACIÓN' : 'PRODUCCIÓN REAL'})?\n\n` +
    `Números a emitir: ${pvStr}-${String(ini).padStart(8, '0')} al ${pvStr}-${String(fin).padStart(8, '0')}\n` +
    `Detalle en factura: ${ARCA_MODO_DETALLE_LBL[modo] || modo}\n` +
    `Importe total acumulado: ${fmtArs(total)}`
  );
  if (!ok) return;

  const btn = el('arca-cb-btn-lote');
  const btnC = el('arca-cb-btn-consolidar');
  const btnP = el('arca-cb-btn-preview');
  if (btn) btn.disabled = true;
  if (btnC) btnC.disabled = true;
  if (btnP) btnP.disabled = true;

  let emitidas = 0;
  const errores = [];
  for (let i = 0; i < sel.length; i++) {
    const v = sel[i];
    mostrarMsg('arca-cb-msg', `Emitiendo en ARCA ${i + 1} de ${sel.length} (${v.numero} · ${fmtArs(v.importe)})…`, 'info');
    try {
      const resItems = await construirItemsCashBillsSegunModo([v], modo);
      const r = await fetch('/api/arca/emitir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cbte_tipo: tipo,
          fecha: fechaEm,
          cond_iva_receptor: 5,
          doc_tipo: 99,
          doc_nro: '0',
          cliente_nombre: v.nombre_socio || 'Consumidor Final',
          observaciones: `Cash Bill DXN ${v.numero} (${fmtFechaArg(v.fecha)})`,
          venta_dxn_num: v.numero,
          items: resItems.items,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.detail || d.error || 'Rechazada por ARCA');
      emitidas++;
      arcaCashBillsSel.delete(v.numero);
    } catch (err) {
      errores.push(`${v.numero}: ${err?.message || err}`);
    }
  }

  await cargarCashBillsParaFacturar();
  await cargarHistorialFacturasArca();
  await actualizarProximoNumeroArca(tipo);
  if (errores.length) {
    mostrarMsg('arca-cb-msg', `Se emitieron ${emitidas} de ${sel.length} factura(s). Errores:\n• ${errores.join('\n• ')}`, emitidas > 0 ? 'info' : 'error');
  } else {
    mostrarMsg('arca-cb-msg', `¡Listo! Se emitieron ${emitidas} factura(s) oficiales en ARCA. Podés descargar los PDF desde la tabla principal o haciendo clic en cada etiqueta verde.`, 'ok');
  }
}

function archivoABase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error('No se pudo leer el archivo seleccionado.'));
    reader.readAsDataURL(file);
  });
}

function pintarEstadoCertificadoArca(data) {
  arcaEstadoCache = data;
  const cfg = data?.config || {};
  const cert = data?.certificado_activo || {};
  const banner = el('arca-cert-banner');
  const tit = el('arca-banner-titulo');
  const sub = el('arca-banner-sub');
  const envPill = el('arca-env-pill');
  const det = el('arca-cert-detalle');

  if (banner) banner.dataset.estado = cert.estado || 'faltante';
  if (envPill) envPill.textContent = cfg.entorno === 'homo' ? 'Homologación (Pruebas)' : 'Producción (Real)';
  if (el('arca-emit-pv-lbl')) {
    el('arca-emit-pv-lbl').textContent = `PV ${String(cfg.punto_venta || 5).padStart(5, '0')} · CUIT ${cfg.cuit || ''} · ${cfg.condicion_iva === 'MONOTRIBUTO' ? 'Monotributista' : 'Resp. Inscripto'}`;
  }

  const okPill = el('arca-cert-ok-pill');
  if (cert.estado === 'vigente') {
    if (banner) banner.hidden = true;
    if (okPill) {
      okPill.hidden = false;
      okPill.textContent = `Certificado OK · vence ${cert.valido_hasta}`;
      okPill.title = `${cert.dias_restantes} días restantes`;
    }
  } else {
    if (banner) banner.hidden = false;
    if (okPill) okPill.hidden = true;
    if (cert.estado === 'por_vencer') {
      if (tit) tit.textContent = `Certificado ARCA por vencer (${cert.dias_restantes} días · vence ${cert.valido_hasta})`;
      if (sub) sub.textContent = 'Abrí Configuración ARCA y tocá "Generar renovación (.csr nuevo)" para renovarlo sin cortar facturación.';
    } else {
      if (tit) tit.textContent = cert.estado === 'vencido' ? 'Certificado ARCA vencido' : 'Falta cargar el certificado (.crt) de ARCA';
      if (sub) sub.textContent = cert.mensaje || 'Tocá "Configuración ARCA" para subir tu archivo .crt.';
    }
  }

  // Rellenar formulario config
  if (el('arca-cfg-cuit')) el('arca-cfg-cuit').value = cfg.cuit || '';
  if (el('arca-cfg-razon')) el('arca-cfg-razon').value = cfg.razon_social || '';
  if (el('arca-cfg-iva')) el('arca-cfg-iva').value = cfg.condicion_iva || 'RI';
  if (el('arca-cfg-pv')) el('arca-cfg-pv').value = String(cfg.punto_venta || 5);
  if (el('arca-cfg-dom')) el('arca-cfg-dom').value = cfg.domicilio || '';
  if (el('arca-cfg-iibb')) el('arca-cfg-iibb').value = cfg.ingresos_brutos || '';
  if (el('arca-cfg-inicio')) el('arca-cfg-inicio').value = cfg.inicio_actividades || '';
  if (el('arca-cfg-env')) el('arca-cfg-env').value = cfg.entorno || 'prod';
  if (el('arca-cfg-alias')) el('arca-cfg-alias').value = cfg.alias || 'SistemaDXN';

  // Auto-sugerir tipo de factura según condición IVA
  const selTipo = el('arca-f-tipo');
  if (selTipo && !arcaItemsEmitir.length) {
    selTipo.value = cfg.condicion_iva === 'MONOTRIBUTO' ? '11' : '6';
  }

  if (det) {
    det.innerHTML = `
      <div><strong>Estado (${cfg.entorno === 'homo' ? 'Homologación' : 'Producción'}):</strong> ${escaparHtml(cert.mensaje || '—')}</div>
      <div><strong>Clave privada local:</strong> ${cert.tiene_clave_privada ? 'Generada y protegida en esta PC' : 'Pendiente'}${cert.tiene_clave_pendiente ? ' · <em>(renovación en curso esperando .crt nuevo)</em>' : ''}</div>
      ${cert.valido_desde ? `<div><strong>Vigencia:</strong> ${escaparHtml(cert.valido_desde)} → <strong>${escaparHtml(cert.valido_hasta)}</strong> (${cert.dias_restantes} días)</div>` : ''}
      ${cert.subject ? `<div style="font-size:11px;color:#64748b;word-break:break-all;"><strong>Titular:</strong> ${escaparHtml(cert.subject)}</div>` : ''}
    `;
  }
}

function renderizarItemsArca() {
  const tbody = el('arca-items-body');
  const totLbl = el('arca-totales-lbl');
  if (!tbody) return;
  tbody.replaceChildren();
  if (!arcaItemsEmitir.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 6;
    td.style.color = '#64748b';
    td.textContent = 'Agregá productos o conceptos arriba para facturar.';
  } else {
    arcaItemsEmitir.forEach((it, idx) => {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = it.codigo || '—';
      tr.insertCell().textContent = it.nombre || 'Producto';
      const tdC = tr.insertCell(); tdC.className = 'num'; tdC.textContent = fmtCant(it.cantidad);
      const tdP = tr.insertCell(); tdP.className = 'num'; tdP.textContent = fmtArs(it.precio_unitario);
      const tdS = tr.insertCell(); tdS.className = 'num'; tdS.style.fontWeight = '700'; tdS.textContent = fmtArs(it.cantidad * it.precio_unitario);
      const tdX = tr.insertCell();
      const bx = document.createElement('button');
      bx.type = 'button';
      bx.className = 'dash-mini-btn';
      bx.textContent = '✕';
      bx.addEventListener('click', () => { arcaItemsEmitir.splice(idx, 1); renderizarItemsArca(); });
      tdX.append(bx);
    });
  }
  const total = arcaItemsEmitir.reduce((a, i) => a + i.cantidad * i.precio_unitario, 0);
  const tipo = Number(el('arca-f-tipo')?.value || 6);
  if (totLbl) {
    if (tipo === 1 || tipo === 3) {
      const neto = Math.round((total / 1.21) * 100) / 100;
      const iva = Math.round((total - neto) * 100) / 100;
      totLbl.innerHTML = `Neto: <strong>${fmtArs(neto)}</strong> · IVA 21%: <strong>${fmtArs(iva)}</strong> · Total: <strong style="font-size:16px;">${fmtArs(total)}</strong>`;
    } else {
      totLbl.innerHTML = `Total a facturar: <strong style="font-size:16px;">${fmtArs(total)}</strong>`;
    }
  }
}

async function cargarHistorialFacturasArca() {
  const tbody = el('arca-hist-body');
  if (!tbody) return;
  try {
    const r = await fetch('/api/arca/facturas', { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) return;
    arcaFacturasCache = d.facturas || [];
    renderizarTablaHistorialArca();
  } catch {}
}

function renderizarTablaHistorialArca() {
  const tbody = el('arca-hist-body');
  if (!tbody) return;
  tbody.replaceChildren();
  const q = (el('arca-hist-buscar')?.value || '').trim().toLocaleLowerCase('es');
  const lista = arcaFacturasCache.filter((f) => {
    if (!q) return true;
    return `${f.numero_formateado} ${f.tipo_nombre} ${f.cliente_nombre} ${f.cae} ${f.doc_nro}`.toLocaleLowerCase('es').includes(q);
  });
  if (!lista.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell(); td.colSpan = 6; td.style.color = '#64748b';
    td.textContent = 'Todavía no hay facturas emitidas desde el sistema.';
    return;
  }
  for (const f of lista) {
    const tr = tbody.insertRow();
    tr.insertCell().textContent = fmtFechaArg(f.fecha);
    tr.insertCell().innerHTML = `<strong>${escaparHtml(f.tipo_nombre)} ${escaparHtml(f.numero_formateado)}</strong>${f.entorno === 'homo' ? ' <span class="pill-est pill-trf">PRUEBA</span>' : ''}`;
    tr.insertCell().innerHTML = `<strong>${escaparHtml(f.cliente_nombre)}</strong>${f.doc_nro && f.doc_nro !== '0' ? `<div style="font-size:11px;color:#64748b;">Doc: ${escaparHtml(f.doc_nro)}</div>` : ''}`;
    tr.insertCell().innerHTML = `<code>${escaparHtml(f.cae)}</code><div style="font-size:11px;color:#64748b;">Vto: ${escaparHtml(fmtFechaArg(f.cae_vto))}</div>`;
    const tdT = tr.insertCell(); tdT.className = 'num'; tdT.style.fontWeight = '750'; tdT.textContent = fmtArs(f.imp_total);
    const tdAcc = tr.insertCell();
    tdAcc.style.whiteSpace = 'nowrap';
    const aPdf = document.createElement('a');
    aPdf.href = urlPdfFacturaArca(f.id);
    aPdf.target = '_blank';
    aPdf.rel = 'noopener';
    aPdf.className = 'dash-mini-btn';
    aPdf.style.textDecoration = 'none';
    aPdf.textContent = 'PDF';
    tdAcc.append(aPdf);

    if (f.whatsapp) {
      const aWa = document.createElement('a');
      const tel = normalizarWhatsappAr(f.whatsapp);
      const txt = encodeURIComponent(`Hola ${f.cliente_nombre}! Te envío tu *${f.tipo_nombre} N° ${f.numero_formateado}* por *${fmtArs(f.imp_total)}* (CAE ${f.cae}).`);
      aWa.href = `https://wa.me/${tel}?text=${txt}`;
      aWa.target = '_blank';
      aWa.rel = 'noopener';
      aWa.className = 'dash-mini-btn';
      aWa.style.marginLeft = '5px';
      aWa.style.textDecoration = 'none';
      aWa.textContent = 'WhatsApp';
      tdAcc.append(aWa);
    }
  }
}

async function cargarModuloArca(forzar = false) {
  if (!el('arca-f-fecha').value) el('arca-f-fecha').value = hoyIsoLocal();
  if (!catalogoProductos.length || forzar) {
    await cargarCatalogosParaPedidos();
  }
  const selProd = el('arca-sel-prod');
  if (selProd && catalogoProductos.length) {
    const prev = selProd.value;
    selProd.replaceChildren(new Option('— Elegí producto DXN (o concepto libre) —', ''));
    for (const p of catalogoProductos) {
      selProd.append(new Option(`${p.codigo} — ${p.nombre} ($${fmtNum(p.precio_unitario)})`, p.codigo));
    }
    if (prev) selProd.value = prev;
  }

  try {
    const r = await fetch('/api/arca/estado', { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.ok) {
      pintarEstadoCertificadoArca(d);
      const tipoDef = d.config?.condicion_iva === 'MONOTRIBUTO' ? '11' : '6';
      if (el('arca-cb-tipo-comp') && !arcaCashBillsSel.size) el('arca-cb-tipo-comp').value = tipoDef;
      await cargarHistorialFacturasArca();
      if (d.certificado_activo?.tiene_certificado) {
        await actualizarProximoNumeroArca(Number(el('arca-cb-tipo-comp')?.value || tipoDef));
      }
    }
  } catch (err) {
    mostrarMsg('arca-cert-msg', 'No se pudo consultar el backend ARCA local: ' + (err?.message || err), 'error');
  }
  renderizarItemsArca();
}

function prellenarArcaDesdeVentaModal() {
  if (!ventaActualDetalle) return;
  const v = ventaActualDetalle;
  const modalV = el('modal-venta');
  if (modalV) modalV.hidden = true;
  window.__dxnPanel?.elegirModulo?.('Facturación ARCA');
  setTimeout(async () => {
    await cargarModuloArca(false);
    seleccionarTabArca('emitir');
    arcaVentaDxnOrigen = v.numero || '';
    if (el('arca-f-cliente')) el('arca-f-cliente').value = v.socioNombre || 'Consumidor Final';
    if (el('arca-f-obs')) el('arca-f-obs').value = v.numero ? `Venta DXN ${v.numero}` : '';
    const items = (v.items || []).filter((i) => Number(i.cantidad || 0) > 0 && Number(i.total || i.precio_unitario || 0) > 0);
    if (items.length) {
      arcaItemsEmitir = items.map((i) => {
        const cant = Number(i.cantidad || 1);
        const tot = Number(i.total || 0);
        const pu = tot > 0 && cant > 0 ? Math.round((tot / cant) * 100) / 100 : Number(i.precio_unitario || 0);
        return { codigo: i.codigo || '', nombre: i.nombre || i.descripcion || 'Producto DXN', cantidad: cant, precio_unitario: pu };
      });
    } else if (Number(v.importe || 0) > 0) {
      arcaItemsEmitir = [{ codigo: 'DXN', nombre: `Productos DXN (${v.numero || 'Venta'})`, cantidad: 1, precio_unitario: Number(v.importe) }];
    }
    renderizarItemsArca();
  }, 90);
}

// =========================================================================
// MÓDULO DEDICADO: NUEVA COMPRA A DXN (SIN MEZCLAR CON CASH BILL / VENTAS)
// =========================================================================
const DXN_CATALOGO_COMPRA_OFICIAL = [
  { codigo: 'FB093', desc_en: 'DXN Coffee 3 in 1', desc_es: 'Café 3 en 1 DXN', precio: 47031.19, sv: 12.60, pv: 4.60, min: 36 },
  { codigo: 'FB094', desc_en: 'DXN Black Coffee', desc_es: 'Café Negro DXN', precio: 45714.31, sv: 12.30, pv: 4.60, min: 80 },
  { codigo: 'FB215', desc_en: "DXN Lion's Mane Coffee", desc_es: 'Café con Melena de León DXN', precio: 48536.19, sv: 11.60, pv: 8.30, min: 36 },
  { codigo: 'FB219', desc_en: 'DXN Aloe Vita', desc_es: 'Bebida de Aloe Vera DXN', precio: 16743.10, sv: 4.50, pv: 3.00, min: 18 },
  { codigo: 'FB223', desc_en: 'DXN Zhitea', desc_es: 'Té Zhitea DXN', precio: 47031.19, sv: 13.30, pv: 5.50, min: 24 },
  { codigo: 'FB250', desc_en: "DXN Lion's Mane Oocha", desc_es: 'Té Oocha con Melena de León DXN', precio: 56625.55, sv: 13.50, pv: 8.30, min: 22 },
  { codigo: 'FB273', desc_en: 'DXN Cocoshii', desc_es: 'Bebida de Cacao Cocoshii DXN', precio: 54556.18, sv: 14.70, pv: 6.00, min: 20 },
  { codigo: 'FB274', desc_en: 'DXN Shiitake Coffee 3 in 1', desc_es: 'Café con Shiitake 3 en 1 DXN', precio: 47031.19, sv: 12.60, pv: 4.60, min: 36 },
  { codigo: 'FB276', desc_en: 'DXN Shiitake Coffee 3 in 1 Lite', desc_es: 'Café con Shiitake 3 en 1 Lite DXN', precio: 45902.44, sv: 12.40, pv: 4.60, min: 36 },
  { codigo: 'FB277', desc_en: 'DXN Shiitake Cream Coffee', desc_es: 'Café con Crema y Shiitake DXN', precio: 47595.56, sv: 12.80, pv: 5.90, min: 36 },
  { codigo: 'FB278', desc_en: 'DXN Lemonshii', desc_es: 'Té con Limón y Shiitake DXN', precio: 34991.20, sv: 9.50, pv: 4.70, min: 36 },
  { codigo: 'FB281', desc_en: 'DXN Shiitake Mocha', desc_es: 'Café Moca con Shiitake DXN', precio: 55308.68, sv: 14.90, pv: 6.50, min: 36 },
  { codigo: 'FB284', desc_en: 'DXN White Coffee Shino', desc_es: 'Café Blanco Shino DXN', precio: 55496.80, sv: 14.90, pv: 7.00, min: 22 },
  { codigo: 'FB344', desc_en: 'DXN Shii Latte', desc_es: 'Café Latte con Shiitake DXN', precio: 55496.80, sv: 14.90, pv: 7.00, min: 22 },
  { codigo: 'FB382', desc_en: "DXN Lion's Mane Lemon Tea", desc_es: 'Té de Limón con Melena de León DXN', precio: 41763.69, sv: 9.90, pv: 5.50, min: 36 },
  { codigo: 'FB395', desc_en: "DXN Lion's Mane Coffee Latte", desc_es: 'Café Latte con Melena de León DXN', precio: 48536.19, sv: 11.60, pv: 8.30, min: 36 },
  { codigo: 'FB396', desc_en: "DXN Lion's Mane Oocha Latte", desc_es: 'Té Oocha Latte con Melena de León DXN', precio: 57566.17, sv: 13.70, pv: 8.10, min: 36 },
  { codigo: 'FB603', desc_en: 'DXN Honey with Lemon', desc_es: 'Miel con Limón DXN', precio: 40446.82, sv: 10.00, pv: 10.60, min: 24 },
  { codigo: 'HF263', desc_en: 'DXN Spirulina Powder 50g (doypack)', desc_es: 'Espirulina en Polvo 50g (doypack) DXN', precio: 26713.71, sv: 6.70, pv: 5.60, min: 10 },
  { codigo: 'HF264', desc_en: 'DXN Spirulina Powder 50g', desc_es: 'Espirulina en Polvo 50g DXN', precio: 26713.71, sv: 6.70, pv: 5.60, min: 10 },
  { codigo: 'HF265', desc_en: "DXN Spirulina Capsule 30's", desc_es: 'Cápsulas de Espirulina x 30 DXN', precio: 16178.73, sv: 4.00, pv: 3.40, min: 10 },
  { codigo: 'HF266', desc_en: 'DXN Turmeric Powder 50g (doypack)', desc_es: 'Cúrcuma en Polvo 50g (doypack) DXN', precio: 27089.96, sv: 6.80, pv: 5.70, min: 10 },
  { codigo: 'HF267', desc_en: 'DXN Turmeric Powder 50g', desc_es: 'Cúrcuma en Polvo 50g DXN', precio: 27089.96, sv: 6.80, pv: 5.70, min: 10 },
  { codigo: 'HF268', desc_en: "DXN Turmeric Capsule 30's", desc_es: 'Cápsulas de Cúrcuma x 30 DXN', precio: 16178.73, sv: 4.10, pv: 3.40, min: 10 },
  { codigo: 'HF269', desc_en: 'DXN Hibiscus Powder 50g (doypack)', desc_es: 'Hibisco en Polvo 50g (doypack) DXN', precio: 30476.21, sv: 7.60, pv: 6.40, min: 10 },
  { codigo: 'HF270', desc_en: 'DXN Hibiscus Powder 50g', desc_es: 'Hibisco en Polvo 50g DXN', precio: 30476.21, sv: 7.60, pv: 6.40, min: 10 },
  { codigo: 'HF271', desc_en: "DXN Hibiscus Capsule 30's", desc_es: 'Cápsulas de Hibisco x 30 DXN', precio: 18248.10, sv: 4.60, pv: 3.80, min: 10 },
  { codigo: 'HF272', desc_en: 'DXN Spirulina Powder 100g', desc_es: 'Espirulina en Polvo 100g DXN', precio: 48536.19, sv: 12.20, pv: 10.20, min: 10 },
  { codigo: 'HF273', desc_en: "DXN Pollen Tablet 30's", desc_es: 'Tabletas de Polen x 30 DXN', precio: 15238.10, sv: 3.80, pv: 3.20, min: 10 },
  { codigo: 'PC004', desc_en: 'DXN Ganozhi Shampoo', desc_es: 'Shampú Ganozhi DXN', precio: 36119.95, sv: 9.10, pv: 5.00, min: 20 },
  { codigo: 'PC005', desc_en: 'DXN Ganozhi Body Foam', desc_es: 'Gel de Baño Corporal Ganozhi DXN', precio: 36119.95, sv: 9.10, pv: 5.00, min: 20 },
  { codigo: 'PC006', desc_en: 'DXN Ganozhi Toothpaste', desc_es: 'Pasta Dental Ganozhi DXN', precio: 22386.85, sv: 5.60, pv: 3.00, min: 40 },
  { codigo: 'PC036', desc_en: 'DXN Ganozhi Soap', desc_es: 'Jabón Ganozhi DXN', precio: 11475.61, sv: 2.90, pv: 1.50, min: 150 },
  { codigo: 'PC041', desc_en: 'DXN Toothbrush (For Adults)', desc_es: 'Cepillo Dental para Adultos DXN', precio: 11851.86, sv: 2.80, pv: 1.50, min: 30 },
  { codigo: 'PC042', desc_en: 'DXN Toothbrush (For Children)', desc_es: 'Cepillo Dental para Niños DXN', precio: 11851.86, sv: 2.80, pv: 1.50, min: 30 },
  { codigo: 'PC133', desc_en: 'DXN Gano Body Oil', desc_es: 'Aceite Corporal Gano DXN', precio: 28783.09, sv: 7.20, pv: 3.80, min: 20 },
  { codigo: 'SC114', desc_en: 'DXN Organics Hydrating Cream', desc_es: 'Crema Hidratante Orgánica DXN', precio: 31040.58, sv: 7.80, pv: 7.80, min: 12 },
  { codigo: 'SC115', desc_en: 'DXN Organics Firming Cream', desc_es: 'Crema Reafirmante Orgánica DXN', precio: 31040.58, sv: 7.80, pv: 7.80, min: 12 },
  { codigo: 'SC116', desc_en: 'DXN Organics Moisturizing Cream', desc_es: 'Crema Humectante Orgánica DXN', precio: 31040.58, sv: 7.80, pv: 7.80, min: 12 },
  { codigo: 'SC117', desc_en: 'DXN Ultra Nutritive Cream', desc_es: 'Crema Ultra Nutritiva DXN', precio: 17871.85, sv: 4.50, pv: 4.50, min: 24 },
  { codigo: 'SC118', desc_en: 'DXN Deep Moisturizing Cream', desc_es: 'Crema Humectante Profunda DXN', precio: 17871.85, sv: 4.50, pv: 4.50, min: 24 },
  { codigo: 'SC119', desc_en: 'DXN Maximum Hydration Cream', desc_es: 'Crema de Máxima Hidratación DXN', precio: 17871.85, sv: 4.50, pv: 4.50, min: 24 },
  { codigo: 'SC120', desc_en: 'DXN Total Moisturizing Cream', desc_es: 'Crema Humectante Total DXN', precio: 9594.36, sv: 2.40, pv: 2.40, min: 24 },
  { codigo: 'SC121', desc_en: 'DXN Smoothness and Nourishment Cream', desc_es: 'Crema Suavizante y Nutritiva DXN', precio: 9594.36, sv: 2.40, pv: 2.40, min: 24 },
];

const mncCantidades = new Map();
const mncPreciosEditados = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('dxn_mnc_precios_v1') || '{}');
    return new Map(Object.entries(raw).map(([k, v]) => [k, Number(v)]));
  } catch {
    return new Map();
  }
})();
let mncFiltro = 'todos';

function redondeoDecenasDxn(val) {
  const centavos = Math.round(Number(val || 0) * 100);
  if (centavos <= 0) return 0;
  let decenas = Math.floor(centavos / 1000);
  if ((centavos % 1000) >= 500) decenas += 1;
  return decenas * 10;
}

const MNC_FIRMA_STORAGE_KEY = 'dxn_mnc_firma_png_v1';

function obtenerFirmaPngGuardada() {
  try {
    return localStorage.getItem(MNC_FIRMA_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function pintarPreviewFirmaCompra() {
  const dataUrl = obtenerFirmaPngGuardada();
  const wrap = el('mnc-firma-preview-wrap');
  const img = el('mnc-firma-img');
  const btnDl = el('mnc-firma-btn-dl');
  const btnDel = el('mnc-firma-btn-quitar');
  const est = el('mnc-firma-estado');
  const tiene = Boolean(dataUrl && dataUrl.startsWith('data:image/png'));
  if (wrap) wrap.hidden = !tiene;
  if (img) img.src = tiene ? dataUrl : '';
  if (btnDl) btnDl.hidden = !tiene;
  if (btnDel) btnDel.hidden = !tiene;
  if (est) {
    est.textContent = tiene
      ? '✅ Firma PNG guardada — saldrá automáticamente en todos tus PDFs de compra.'
      : 'Copiá tu firma y pegala con Ctrl+V (o subí una foto/PNG)';
    est.style.color = tiene ? '#15803d' : '#64748b';
  }
}

function procesarImagenFirmaAPng(blobOArchivo) {
  return new Promise((resolve, reject) => {
    const quitarBlanco = el('mnc-firma-transp')?.checked !== false;
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer la imagen de la firma.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('El archivo pegado o subido no es una imagen válida.'));
      img.onload = () => {
        const maxW = 600;
        const maxH = 220;
        const esc = Math.min(1, maxW / img.width, maxH / img.height);
        const w = Math.max(1, Math.round(img.width * esc));
        const h = Math.max(1, Math.round(img.height * esc));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);

        const imgData = ctx.getImageData(0, 0, w, h);
        const data = imgData.data;
        let minX = w, minY = h, maxX = -1, maxY = -1;

        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const idx = (y * w + x) * 4;
            const r = data[idx], g = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
            if (quitarBlanco && a > 0) {
              const lum = 0.299 * r + 0.587 * g + 0.114 * b;
              if (lum > 232 && Math.max(r, g, b) - Math.min(r, g, b) < 28) {
                data[idx + 3] = 0;
              } else if (lum > 195 && Math.max(r, g, b) - Math.min(r, g, b) < 28) {
                data[idx + 3] = Math.round(((232 - lum) / 37) * a);
              }
            }
            if (data[idx + 3] > 20) {
              if (x < minX) minX = x;
              if (y < minY) minY = y;
              if (x > maxX) maxX = x;
              if (y > maxY) maxY = y;
            }
          }
        }
        ctx.putImageData(imgData, 0, 0);

        // Recortar márgenes vacíos para que la firma se apoye prolija sobre la línea del PDF
        if (maxX >= minX && maxY >= minY) {
          const pad = 6;
          const sx = Math.max(0, minX - pad);
          const sy = Math.max(0, minY - pad);
          const sw = Math.min(w - sx, (maxX - minX + 1) + pad * 2);
          const sh = Math.min(h - sy, (maxY - minY + 1) + pad * 2);
          const out = document.createElement('canvas');
          out.width = sw;
          out.height = sh;
          out.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
          resolve(out.toDataURL('image/png'));
        } else {
          resolve(canvas.toDataURL('image/png'));
        }
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(blobOArchivo);
  });
}

async function guardarFirmaDesdeBlob(blob) {
  try {
    const pngDataUrl = await procesarImagenFirmaAPng(blob);
    localStorage.setItem(MNC_FIRMA_STORAGE_KEY, pngDataUrl);
    pintarPreviewFirmaCompra();
    mostrarMsg('mnc-msg', '¡Firma convertida a PNG y guardada! Ya aparece abajo en tus PDFs oficiales de compra.', 'ok');
  } catch (err) {
    mostrarMsg('mnc-msg', err?.message || 'No se pudo procesar la firma.', 'error');
  }
}

async function pegarFirmaDesdePortapapeles() {
  try {
    if (navigator.clipboard?.read) {
      const items = await navigator.clipboard.read();
      for (const it of items) {
        const imgType = it.types.find((t) => t.startsWith('image/'));
        if (imgType) {
          const blob = await it.getType(imgType);
          await guardarFirmaDesdeBlob(blob);
          return;
        }
      }
      mostrarMsg('mnc-msg', 'No encontramos una imagen copiada en el portapapeles. Copiá primero la firma (clic derecho → Copiar imagen o captura de pantalla) y tocá Pegar o Ctrl+V.', 'error');
      return;
    }
  } catch {}
  el('mnc-firma-zona')?.focus();
  mostrarMsg('mnc-msg', 'Tocá Ctrl+V ahora para pegar tu firma copiada (o usá "Subir PNG/JPG").', 'info');
}

function leerDatosDistribuidorCompraUI() {
  return {
    nombre: (el('mnc-dist-nombre')?.value || 'DANIEL ROBERTO RUIZ').trim(),
    nro_distribuidor: (el('mnc-dist-nro')?.value || '610034508').trim(),
    cuit_dni: (el('mnc-dist-cuit')?.value || '20-26988554-9').trim(),
    telefono: (el('mnc-dist-tel')?.value || '').trim(),
    email: (el('mnc-dist-email')?.value || '').trim(),
    calle: (el('mnc-dist-calle')?.value || 'SALTA 707').trim(),
    localidad: (el('mnc-dist-loc')?.value || 'SAN SALVADOR DE JUJUY').trim(),
    provincia: (el('mnc-dist-prov')?.value || 'JUJUY').trim(),
    codigo_postal: (el('mnc-dist-cp')?.value || '4600').trim(),
    condicion_iva: el('mnc-dist-iva')?.value || 'RI',
    cargo_envio: Math.max(0, Number(el('mnc-envio')?.value ?? 7200)),
    metodo_pago: el('mnc-pago')?.value || 'Transferencia electrónica',
    productos_agotados: (el('mnc-agotados')?.value || '').trim(),
    firma_png_b64: obtenerFirmaPngGuardada(),
  };
}

function guardarDatosDistribuidorCompraLocal() {
  try {
    const { firma_png_b64: _f, ...soloDatos } = leerDatosDistribuidorCompraUI();
    localStorage.setItem('dxn_mnc_dist_v1', JSON.stringify(soloDatos));
  } catch {}
}

function cargarDatosDistribuidorCompraLocal(emailDefault = '') {
  try {
    const saved = JSON.parse(localStorage.getItem('dxn_mnc_dist_v1') || '{}');
    const setIf = (id, val) => { if (el(id) && val !== undefined && val !== null && val !== '') el(id).value = String(val); };
    setIf('mnc-dist-nombre', saved.nombre);
    setIf('mnc-dist-nro', saved.nro_distribuidor);
    setIf('mnc-dist-cuit', saved.cuit_dni);
    setIf('mnc-dist-tel', saved.telefono);
    setIf('mnc-dist-email', saved.email || emailDefault);
    setIf('mnc-dist-calle', saved.calle);
    setIf('mnc-dist-loc', saved.localidad);
    setIf('mnc-dist-prov', saved.provincia);
    setIf('mnc-dist-cp', saved.codigo_postal);
    setIf('mnc-dist-iva', saved.condicion_iva);
    if (saved.cargo_envio !== undefined && el('mnc-envio')) el('mnc-envio').value = String(saved.cargo_envio);
  } catch {}
}

function obtenerCatalogoConStockCompra() {
  const mapStock = new Map();
  for (const s of cacheStockDatos || []) {
    if (s.codigo) mapStock.set(String(s.codigo).toUpperCase(), s);
  }
  const mapCat = new Map();
  for (const p of catalogoProductos || []) {
    if (p.codigo) mapCat.set(String(p.codigo).toUpperCase(), p);
  }
  const aliasStock = { FB344: 'FB343', PC133: 'PC007' };
  return DXN_CATALOGO_COMPRA_OFICIAL.map((of) => {
    const cod = of.codigo;
    const alt = aliasStock[cod];
    const st = mapStock.get(cod) || (alt ? mapStock.get(alt) : null);
    const cp = mapCat.get(cod) || (alt ? mapCat.get(alt) : null);
    const stockDxn = st ? Number(st.stock_dxn ?? cp?.stock_actual ?? 0) : Number(cp?.stock_actual || 0);
    const enCamino = st ? Number(st.en_camino || 0) : 0;
    const stockTeo = st
      ? Number(st.stock_efectivo ?? st.esperado_local ?? Math.max(0, stockDxn - enCamino))
      : (cp?.stock_fisico != null ? Number(cp.stock_fisico) : stockDxn);
    const precioEdit = mncPreciosEditados.get(cod);
    return {
      codigo: cod,
      desc_en: of.desc_en,
      desc_es: of.desc_es,
      nombre: `${of.desc_en} / ${of.desc_es}`,
      stock_dxn: stockDxn,
      en_camino: enCamino,
      stock_teorico: stockTeo,
      precio_unitario: Number.isFinite(precioEdit) && precioEdit > 0 ? precioEdit : of.precio,
      pv_unitario: of.pv,
      sv_unitario: of.sv,
      orden_minima: of.min,
    };
  });
}

function seleccionarModoModalCompra(modo) {
  const esArmar = modo !== 'guardadas';
  if (el('mnc-sec-armar')) el('mnc-sec-armar').hidden = !esArmar;
  if (el('mnc-sec-guardadas')) el('mnc-sec-guardadas').hidden = esArmar;
  if (el('mnc-modo-armar')) el('mnc-modo-armar').classList.toggle('btn-primario', esArmar);
  if (el('mnc-modo-guardadas')) el('mnc-modo-guardadas').classList.toggle('btn-primario', !esArmar);
  if (!esArmar) cargarOrdenesCompraGuardadas();
}

function actualizarTotalesNuevaCompra(listaCatalogo) {
  const items = [];
  for (const p of listaCatalogo) {
    const c = Number(mncCantidades.get(p.codigo) || 0);
    if (c > 0) items.push({ ...p, cantidad: c });
  }
  const cantProds = items.length;
  const cantUnid = items.reduce((a, i) => a + i.cantidad, 0);
  const totalA = Math.round(items.reduce((a, i) => a + i.cantidad * i.precio_unitario, 0) * 100) / 100;
  const envioB = Math.max(0, Number(el('mnc-envio')?.value ?? 7200));
  const totalAB = totalA > 0 ? Math.round((totalA + envioB) * 100) / 100 : 0;
  const totalRed = totalAB > 0 ? redondeoDecenasDxn(totalAB) : 0;
  const pv = items.reduce((a, i) => a + i.cantidad * i.pv_unitario, 0);
  const sv = items.reduce((a, i) => a + i.cantidad * i.sv_unitario, 0);

  const bSel = el('mnc-fil-sel');
  if (bSel) bSel.textContent = `En mi pedido (${cantProds})`;
  if (el('mnc-res-a')) el('mnc-res-a').textContent = fmtArs(totalA);
  if (el('mnc-res-b')) el('mnc-res-b').textContent = fmtArs(envioB);
  if (el('mnc-res-ab')) el('mnc-res-ab').textContent = fmtArs(totalAB);
  if (el('mnc-res-red')) el('mnc-res-red').textContent = fmtArs(totalRed);

  const res = el('mnc-totales-resumen');
  const subEl = el('mnc-totales-sub');
  if (res) res.textContent = `${cantProds} producto(s) · ${fmtCant(cantUnid)} u. · Total a transferir (redondeado): ${fmtArs(totalRed)}`;
  if (subEl) {
    subEl.textContent = cantProds
      ? `Total PV: ${fmtNum(pv)} · Total SV: ${fmtNum(sv)} · Regla DXN: pago único exacto redondeado en decenas.`
      : 'Elegí cantidades (o tocá +Mín) para armar la Orden de Compra oficial DXN.';
  }
  if (el('mnc-btn-copiar')) el('mnc-btn-copiar').disabled = cantProds === 0;
  if (el('mnc-btn-pdf')) el('mnc-btn-pdf').disabled = cantProds === 0;
  if (el('mnc-btn-guardar')) el('mnc-btn-guardar').disabled = cantProds === 0;
  if (el('mnc-btn-enviar-mail')) el('mnc-btn-enviar-mail').disabled = cantProds === 0;
  return items;
}

function renderizarTablaNuevaCompra() {
  const tbody = el('mnc-prods-body');
  if (!tbody) return;
  const todos = obtenerCatalogoConStockCompra();
  for (const f of ['todos', 'cero', 'bajo', 'sel']) {
    const b = el(`mnc-fil-${f}`);
    if (b) {
      b.style.background = mncFiltro === f ? '#fff3ec' : '';
      b.style.borderColor = mncFiltro === f ? '#ff7c2e' : '';
      b.style.color = mncFiltro === f ? '#c24515' : '';
    }
  }
  const q = normalizarTextoBusq(el('mnc-buscar')?.value || '');
  const visibles = todos.filter((p) => {
    if (mncFiltro === 'cero' && p.stock_teorico > 0) return false;
    if (mncFiltro === 'bajo' && p.stock_teorico > 5) return false;
    if (mncFiltro === 'sel' && !(Number(mncCantidades.get(p.codigo) || 0) > 0)) return false;
    if (q && !normalizarTextoBusq(`${p.codigo} ${p.desc_en} ${p.desc_es}`).includes(q)) return false;
    return true;
  });

  tbody.replaceChildren();
  if (!visibles.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell();
    td.colSpan = 9;
    td.style.color = '#64748b';
    td.textContent = 'No hay productos que coincidan con este filtro.';
    actualizarTotalesNuevaCompra(todos);
    return;
  }

  for (const p of visibles) {
    const cant = Number(mncCantidades.get(p.codigo) || 0);
    const tr = tbody.insertRow();
    if (cant > 0) tr.style.background = '#ecfdf5';
    else if (p.stock_teorico <= 0) tr.classList.add('fila-sin-stock');

    tr.insertCell().innerHTML = `<strong style="font-family:ui-monospace,monospace;">${escaparHtml(p.codigo)}</strong>`;
    const tdDesc = tr.insertCell();
    tdDesc.innerHTML = `<strong>${escaparHtml(p.desc_en)}</strong> <span style="color:#64748b;">/ ${escaparHtml(p.desc_es)}</span>`;

    const tdSt = tr.insertCell();
    tdSt.className = 'num';
    if (p.stock_teorico <= 0) {
      tdSt.innerHTML = '<span class="st-pill st-pill-cero">0</span>';
    } else if (p.stock_teorico <= 5) {
      tdSt.innerHTML = `<span class="st-pill st-pill-bajo">${fmtCant(p.stock_teorico)}</span>`;
    } else {
      tdSt.innerHTML = `<span class="st-pill st-pill-ok">${fmtCant(p.stock_teorico)}</span>`;
    }

    const tdCam = tr.insertCell();
    tdCam.className = 'num';
    tdCam.textContent = p.en_camino > 0 ? fmtCant(p.en_camino) : '—';
    if (p.en_camino > 0) tdCam.style.color = '#b45309';

    const tdPr = tr.insertCell();
    tdPr.className = 'num';
    const inpPr = document.createElement('input');
    inpPr.type = 'number';
    inpPr.min = '0';
    inpPr.step = '0.01';
    inpPr.value = p.precio_unitario.toFixed(2);
    inpPr.title = 'Precio incl. IVA (ARS) — editable si DXN actualiza lista';
    inpPr.style.cssText = 'width:94px;text-align:right;padding:4px 6px;font-size:11.5px;';
    tdPr.append(inpPr);

    const tdPvSv = tr.insertCell();
    tdPvSv.className = 'num';
    tdPvSv.style.cssText = 'font-size:11px;color:#475569;white-space:nowrap;';
    tdPvSv.textContent = `${fmtNum(p.sv_unitario)} / ${fmtNum(p.pv_unitario)}`;

    const tdMin = tr.insertCell();
    tdMin.className = 'num';
    tdMin.style.cssText = 'background:#fce4d6;font-weight:750;color:#7c2d12;text-align:center;';
    tdMin.textContent = String(p.orden_minima);

    const tdQty = tr.insertCell();
    tdQty.className = 'num';
    const wrapQ = document.createElement('div');
    wrapQ.style.cssText = 'display:inline-flex;align-items:center;gap:3px;';
    const bMenos = document.createElement('button');
    bMenos.type = 'button';
    bMenos.className = 'dash-mini-btn';
    bMenos.textContent = '−';
    bMenos.style.padding = '3px 7px';
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.min = '0';
    inp.step = '1';
    inp.value = String(cant);
    inp.style.cssText = 'width:54px;text-align:center;padding:4px 5px;font-weight:700;';
    const bMas = document.createElement('button');
    bMas.type = 'button';
    bMas.className = 'dash-mini-btn';
    bMas.textContent = '+';
    bMas.style.padding = '3px 7px';
    const bMin = document.createElement('button');
    bMin.type = 'button';
    bMin.className = 'dash-mini-btn';
    bMin.textContent = `+${p.orden_minima}`;
    bMin.title = `Sumar 1 caja / orden mínima (${p.orden_minima} u.)`;
    bMin.style.cssText = 'padding:3px 6px;font-size:11px;background:#fff3ec;border-color:#fdba74;color:#c24515;font-weight:700;';

    const tdSub = tr.insertCell();
    tdSub.className = 'num';
    tdSub.style.fontWeight = '750';
    tdSub.textContent = cant > 0 ? fmtArs(cant * p.precio_unitario) : '—';

    const setVal = (v) => {
      const n = Math.max(0, Math.floor(Number(v) || 0));
      if (n > 0) mncCantidades.set(p.codigo, n);
      else mncCantidades.delete(p.codigo);
      inp.value = String(n);
      tdSub.textContent = n > 0 ? fmtArs(n * p.precio_unitario) : '—';
      tr.style.background = n > 0 ? '#ecfdf5' : '';
      actualizarTotalesNuevaCompra(todos);
    };
    inpPr.addEventListener('change', () => {
      const nv = Math.max(0, Number(inpPr.value || 0));
      if (nv > 0) {
        p.precio_unitario = nv;
        mncPreciosEditados.set(p.codigo, nv);
        try { localStorage.setItem('dxn_mnc_precios_v1', JSON.stringify(Object.fromEntries(mncPreciosEditados))); } catch {}
        const cNow = Number(mncCantidades.get(p.codigo) || 0);
        tdSub.textContent = cNow > 0 ? fmtArs(cNow * p.precio_unitario) : '—';
        actualizarTotalesNuevaCompra(todos);
      }
    });
    bMenos.addEventListener('click', () => setVal((Number(mncCantidades.get(p.codigo) || 0)) - 1));
    bMas.addEventListener('click', () => setVal((Number(mncCantidades.get(p.codigo) || 0)) + 1));
    bMin.addEventListener('click', () => setVal((Number(mncCantidades.get(p.codigo) || 0)) + p.orden_minima));
    inp.addEventListener('input', () => setVal(inp.value));
    wrapQ.append(bMenos, inp, bMas, bMin);
    tdQty.append(wrapQ);
  }
  actualizarTotalesNuevaCompra(todos);
}

async function abrirModalNuevaCompra() {
  const modal = el('modal-nueva-compra');
  if (!modal) return;
  modal.hidden = false;
  mostrarMsg('mnc-msg', '');
  seleccionarModoModalCompra('armar');
  if (!catalogoProductos.length) await cargarCatalogosParaPedidos();
  if (!cacheStockDatos.length && usuarioActual) await cargarStockDesdeSupabase(false);
  const cfgM = await cargarConfigMailCache(false);
  cargarDatosDistribuidorCompraLocal(cfgM?.smtp_user || usuarioActual?.email || '');
  pintarPreviewFirmaCompra();
  renderizarTablaNuevaCompra();
  if (el('mnc-mail-para') && !el('mnc-mail-para').value) {
    el('mnc-mail-para').value = cfgM?.email_compras || 'sales.arg@dxn2u.com';
  }
  if (el('mnc-mail-cc') && !el('mnc-mail-cc').value && cfgM?.email_cc) el('mnc-mail-cc').value = cfgM.email_cc;
  if (el('mnc-mail-asunto') && !el('mnc-mail-asunto').value) {
    el('mnc-mail-asunto').value = `Orden de Compra — Centro DXN 610034508 (${fmtFechaArg(hoyIsoLocal())})`;
  }
  const estM = el('mnc-mail-estado');
  if (estM) {
    estM.innerHTML = cfgM?.configurado
      ? `<span class="st-pill st-pill-ok">Correo conectado: ${escaparHtml(cfgM.smtp_user)}</span>`
      : '<button type="button" class="link-inline" id="mnc-link-cfg-mail">Falta configurar tu correo (clic acá)</button>';
    el('mnc-link-cfg-mail')?.addEventListener('click', abrirModalConfigMail);
  }
}

async function copiarListaNuevaCompra() {
  const todos = obtenerCatalogoConStockCompra();
  const items = todos
    .map((p) => ({ ...p, cantidad: Number(mncCantidades.get(p.codigo) || 0) }))
    .filter((i) => i.cantidad > 0);
  if (!items.length) return;
  const tot = items.reduce((a, i) => a + i.cantidad * i.precio_unitario, 0);
  const unid = items.reduce((a, i) => a + i.cantidad, 0);
  const obs = (el('mnc-obs')?.value || '').trim();
  const lineas = [
    `ORDEN DE COMPRA DXN — Centro 610034508 (${fmtFechaArg(hoyIsoLocal())})`,
    ...items.map((i) => `• ${i.cantidad}x ${i.codigo} — ${i.nombre}`),
    `Total unidades: ${fmtCant(unid)} · Total estimado: ${fmtArs(tot)}`,
    ...(obs ? [`Nota: ${obs}`] : []),
  ];
  try {
    await navigator.clipboard.writeText(lineas.join('\n'));
    mostrarMsg('mnc-msg', '¡Lista copiada al portapapeles! Ya la podés pegar donde quieras (WhatsApp o DXN).', 'ok');
  } catch {
    mostrarMsg('mnc-msg', 'No se pudo copiar automáticamente al portapapeles.', 'error');
  }
}

async function guardarOrdenCompraDirecta() {
  const todos = obtenerCatalogoConStockCompra();
  const items = todos
    .map((p) => ({ ...p, cantidad: Number(mncCantidades.get(p.codigo) || 0) }))
    .filter((i) => i.cantidad > 0);
  if (!items.length) {
    mostrarMsg('mnc-msg', 'Elegí al menos un producto con cantidad mayor a 0.', 'error');
    return;
  }
  if (!usuarioActual) {
    mostrarMsg('mnc-msg', 'Iniciá sesión de equipo (arriba a la derecha) para guardar la orden de compra en Supabase.', 'error');
    return;
  }
  const btn = el('mnc-btn-guardar');
  if (btn) btn.disabled = true;
  mostrarMsg('mnc-msg', 'Guardando orden de compra en Supabase…', 'info');
  try {
    const sb = await obtenerSupabase();
    const refLocal = generarReferencia('orden_compra');
    const tPv = items.reduce((a, i) => a + i.cantidad * i.pv_unitario, 0);
    const tSv = items.reduce((a, i) => a + i.cantidad * i.sv_unitario, 0);
    const tImp = items.reduce((a, i) => a + i.cantidad * i.precio_unitario, 0);
    const { data: opRow, error: opErr } = await sb
      .from('cola_operaciones')
      .insert({
        referencia_local: refLocal,
        tipo: 'orden_compra',
        estado: 'pendiente',
        creado_por: usuarioActual.user.id,
        creado_por_nombre: usuarioActual.nombre || usuarioActual.email,
        socio_codigo: null,
        socio_nombre: 'DXN ARGENTINA SRL',
        medio_pago: el('mnc-pago')?.value || 'Transferencia',
        observaciones: (el('mnc-obs')?.value || '').trim() || null,
        total_pv: Math.round(tPv * 100) / 100,
        total_sv: Math.round(tSv * 100) / 100,
        total_importe: Math.round(tImp * 100) / 100,
      })
      .select('id')
      .single();
    if (opErr) throw opErr;

    const filas = items.map((i) => ({
      operacion_id: opRow.id,
      producto_codigo: i.codigo,
      producto_nombre: i.nombre,
      cantidad: i.cantidad,
      pv_unitario: i.pv_unitario,
      sv_unitario: i.sv_unitario,
      precio_unitario: i.precio_unitario,
    }));
    const { error: itErr } = await sb.from('cola_operaciones_items').insert(filas);
    if (itErr) throw itErr;

    mncCantidades.clear();
    if (el('mnc-obs')) el('mnc-obs').value = '';
    renderizarTablaNuevaCompra();
    mostrarMsg('mnc-msg', `¡Orden de compra ${refLocal} guardada! La podés ver o copiar en la pestaña "Órdenes guardadas".`, 'ok');
  } catch (err) {
    mostrarMsg('mnc-msg', 'No se pudo guardar la orden de compra: ' + (err?.message || err), 'error');
  } finally {
    actualizarTotalesNuevaCompra(todos);
  }
}

async function cargarOrdenesCompraGuardadas() {
  const tbody = el('mnc-guardadas-body');
  if (!tbody) return;
  tbody.replaceChildren();
  if (!usuarioActual) {
    const tr = tbody.insertRow();
    const td = tr.insertCell(); td.colSpan = 7; td.style.color = '#64748b';
    td.textContent = 'Iniciá sesión de equipo para ver las órdenes de compra guardadas.';
    return;
  }
  try {
    const sb = await obtenerSupabase();
    const { data, error } = await sb
      .from('cola_operaciones')
      .select('*, cola_operaciones_items(*)')
      .eq('tipo', 'orden_compra')
      .order('creado_en', { ascending: false })
      .limit(50);
    if (error) throw error;
    if (!data?.length) {
      const tr = tbody.insertRow();
      const td = tr.insertCell(); td.colSpan = 7; td.style.color = '#64748b';
      td.textContent = 'Todavía no hay órdenes de compra guardadas desde el sistema.';
      return;
    }
    for (const op of data) {
      const tr = tbody.insertRow();
      tr.insertCell().innerHTML = `<strong>${escaparHtml(op.referencia_local)}</strong>`;
      tr.insertCell().textContent = fmtFecha(op.creado_en);
      tr.insertCell().textContent = op.creado_por_nombre || '—';
      const its = op.cola_operaciones_items || [];
      tr.insertCell().textContent = its.map((i) => `${i.cantidad}× ${i.producto_codigo}`).join(', ') || '—';
      const tdTot = tr.insertCell();
      tdTot.className = 'num';
      tdTot.textContent = `${fmtNum(op.total_pv)} PV · ${fmtArs(op.total_importe)}`;
      const tdEst = tr.insertCell();
      tdEst.innerHTML = `<span class="pill-est" data-estado="${op.estado === 'confirmado_dxn' ? 'ok' : op.estado === 'cancelado' ? 'error' : 'esperando'}">${escaparHtml(op.estado)}</span>`;
      const tdAcc = tr.insertCell();
      tdAcc.style.whiteSpace = 'nowrap';
      const bCop = document.createElement('button');
      bCop.type = 'button';
      bCop.className = 'dash-mini-btn';
      bCop.textContent = 'Copiar';
      bCop.addEventListener('click', async () => {
        const txt = [
          `ORDEN DE COMPRA ${op.referencia_local} (${fmtFecha(op.creado_en)})`,
          ...its.map((i) => `• ${i.cantidad}x ${i.producto_codigo} — ${i.producto_nombre}`),
          `Total est.: ${fmtArs(op.total_importe)}`,
        ].join('\n');
        try {
          await navigator.clipboard.writeText(txt);
          mostrarMsg('mnc-guard-msg', `Lista de ${op.referencia_local} copiada al portapapeles.`, 'ok');
        } catch {}
      });
      tdAcc.append(bCop);
      if (op.estado === 'pendiente' || op.estado === 'borrador') {
        const bCan = document.createElement('button');
        bCan.type = 'button';
        bCan.className = 'dash-mini-btn';
        bCan.style.marginLeft = '5px';
        bCan.textContent = 'Cancelar';
        bCan.addEventListener('click', async () => {
          const { error: e2 } = await sb.from('cola_operaciones').update({ estado: 'cancelado' }).eq('id', op.id);
          if (e2) mostrarMsg('mnc-guard-msg', e2.message, 'error');
          else cargarOrdenesCompraGuardadas();
        });
        tdAcc.append(bCan);
      }
    }
  } catch (err) {
    mostrarMsg('mnc-guard-msg', 'Error cargando órdenes guardadas: ' + (err?.message || err), 'error');
  }
}

// =========================================================================
// MÓDULO CORREO GMAIL + COMPRAS POR MAIL + DEVOLUCIONES + PDF AUTOMÁTICO
// =========================================================================
let mailConfigCache = null;
let devItemsLista = [];

async function cargarConfigMailCache(forzar = false) {
  if (!forzar && mailConfigCache) return mailConfigCache;
  try {
    const r = await fetch('/api/mail/config', { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.ok && d.config) {
      mailConfigCache = d.config;
      return mailConfigCache;
    }
  } catch {}
  return mailConfigCache || {};
}

async function leerAdjuntosInputBase64(inputEl) {
  const files = Array.from(inputEl?.files || []);
  const out = [];
  for (const f of files) {
    const b64 = await archivoABase64(f);
    out.push({ nombre: f.name, mime: f.type || '', b64 });
  }
  return out;
}

async function previsualizarPdfMail(payload) {
  const r = await fetch('/api/mail/preview-pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(d.detail || 'No se pudo generar el PDF.');
  }
  const blob = await r.blob();
  const url = URL.createObjectURL(blob);
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function previsualizarPdfNuevaCompra() {
  const todos = obtenerCatalogoConStockCompra();
  const items = todos
    .map((p) => ({ ...p, cantidad: Number(mncCantidades.get(p.codigo) || 0) }))
    .filter((i) => i.cantidad > 0);
  if (!items.length) return;
  try {
    mostrarMsg('mnc-msg', 'Generando PDF automático de la Orden de Compra…', 'info');
    guardarDatosDistribuidorCompraLocal();
    await previsualizarPdfMail({
      tipo: 'compra',
      referencia: generarReferencia('orden_compra'),
      medio_pago: el('mnc-pago')?.value || 'Transferencia electrónica',
      observaciones: (el('mnc-obs')?.value || '').trim(),
      adjuntos_nombres: Array.from(el('mnc-mail-files')?.files || []).map((f) => f.name),
      datos_orden_dxn: leerDatosDistribuidorCompraUI(),
      items,
    });
    mostrarMsg('mnc-msg', '');
  } catch (err) {
    mostrarMsg('mnc-msg', err?.message || String(err), 'error');
  }
}

async function enviarCompraPorMail() {
  const todos = obtenerCatalogoConStockCompra();
  const items = todos
    .map((p) => ({ ...p, cantidad: Number(mncCantidades.get(p.codigo) || 0) }))
    .filter((i) => i.cantidad > 0);
  if (!items.length) {
    mostrarMsg('mnc-msg', 'Elegí al menos un producto con cantidad mayor a 0.', 'error');
    return;
  }
  const para = (el('mnc-mail-para')?.value || '').trim();
  const cc = (el('mnc-mail-cc')?.value || '').trim();
  const asunto = (el('mnc-mail-asunto')?.value || '').trim();
  if (!para || !para.includes('@')) {
    mostrarMsg('mnc-msg', 'Completá el correo destino de compras DXN en el campo "Para".', 'error');
    return;
  }
  guardarDatosDistribuidorCompraLocal();
  const datosOrd = leerDatosDistribuidorCompraUI();
  const totA = Math.round(items.reduce((a, i) => a + i.cantidad * i.precio_unitario, 0) * 100) / 100;
  const totAB = Math.round((totA + datosOrd.cargo_envio) * 100) / 100;
  const totRed = redondeoDecenasDxn(totAB);
  const unid = items.reduce((a, i) => a + i.cantidad, 0);
  const ok = confirm(
    `¿Confirmás enviar esta Orden de Compra oficial DXN por Mail?\n\n` +
    `Para: ${para}${cc ? `\nCC: ${cc}` : ''}\n` +
    `Productos: ${items.length} (${fmtCant(unid)} u.)\n` +
    `Total Ordenado (A): ${fmtArs(totA)} + Envío: ${fmtArs(datosOrd.cargo_envio)}\n` +
    `REDONDEO (Decenas ARS): ${fmtArs(totRed)}\n` +
    `PDF oficial DXN: ${el('mnc-chk-pdf')?.checked ? 'Sí, adjunto' : 'No'}`
  );
  if (!ok) return;

  const btn = el('mnc-btn-enviar-mail');
  if (btn) btn.disabled = true;
  mostrarMsg('mnc-msg', 'Generando PDF oficial DXN y enviando correo…', 'info');
  try {
    const refLocal = generarReferencia('orden_compra');
    const adjuntos = await leerAdjuntosInputBase64(el('mnc-mail-files'));
    const r = await fetch('/api/mail/enviar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tipo: 'compra',
        referencia: refLocal,
        para,
        cc,
        asunto,
        medio_pago: datosOrd.metodo_pago,
        observaciones: (el('mnc-obs')?.value || '').trim(),
        adjuntar_pdf: Boolean(el('mnc-chk-pdf')?.checked),
        enviado_por_nombre: usuarioActual?.nombre || usuarioActual?.email || '',
        datos_orden_dxn: datosOrd,
        items,
        adjuntos,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || 'No se pudo enviar el correo.');

    // Guardar también en cola_operaciones (Órdenes guardadas) como constancia
    if (usuarioActual) {
      try {
        const sb = await obtenerSupabase();
        const tPv = items.reduce((a, i) => a + i.cantidad * i.pv_unitario, 0);
        const tSv = items.reduce((a, i) => a + i.cantidad * i.sv_unitario, 0);
        const { data: opRow } = await sb
          .from('cola_operaciones')
          .insert({
            referencia_local: refLocal,
            tipo: 'orden_compra',
            estado: 'pendiente',
            creado_por: usuarioActual.user.id,
            creado_por_nombre: usuarioActual.nombre || usuarioActual.email,
            socio_codigo: null,
            socio_nombre: `DXN ARGENTINA SRL (Mail -> ${para})`,
            medio_pago: el('mnc-pago')?.value || 'Transferencia',
            observaciones: `[MAIL ENVIADO ${fmtFechaArg(hoyIsoLocal())}] ${(el('mnc-obs')?.value || '').trim()}`.trim(),
            total_pv: Math.round(tPv * 100) / 100,
            total_sv: Math.round(tSv * 100) / 100,
            total_importe: Math.round(tot * 100) / 100,
          })
          .select('id')
          .single();
        if (opRow?.id) {
          await sb.from('cola_operaciones_items').insert(
            items.map((i) => ({
              operacion_id: opRow.id,
              producto_codigo: i.codigo,
              producto_nombre: i.nombre,
              cantidad: i.cantidad,
              pv_unitario: i.pv_unitario,
              sv_unitario: i.sv_unitario,
              precio_unitario: i.precio_unitario,
            }))
          );
        }
      } catch {}
    }

    mncCantidades.clear();
    if (el('mnc-obs')) el('mnc-obs').value = '';
    if (el('mnc-mail-files')) el('mnc-mail-files').value = '';
    renderizarTablaNuevaCompra();
    mostrarMsg(
      'mnc-msg',
      `¡Compra ${d.referencia} enviada por Gmail a ${d.para}! Adjuntos: ${(d.adjuntos || []).join(', ') || 'ninguno'}. Quedó copia en tu carpeta Enviados de Gmail.`,
      'ok'
    );
  } catch (err) {
    mostrarMsg('mnc-msg', err?.message || String(err), 'error');
  } finally {
    actualizarTotalesNuevaCompra(todos);
  }
}

// --- Modal Configurar Gmail ---
async function abrirModalConfigMail() {
  const modal = el('modal-mail-config');
  if (!modal) return;
  mostrarMsg('mmc-msg', '');
  const cfg = await cargarConfigMailCache(true);
  if (el('mmc-prov')) el('mmc-prov').value = cfg.proveedor || 'gmail';
  if (el('mmc-user')) el('mmc-user').value = cfg.smtp_user || '';
  if (el('mmc-pass')) el('mmc-pass').value = '';
  if (el('mmc-remitente')) el('mmc-remitente').value = cfg.remitente_nombre || 'Centro de Servicio DXN 610034508';
  if (el('mmc-host')) el('mmc-host').value = cfg.smtp_host || 'smtp.gmail.com';
  if (el('mmc-port')) el('mmc-port').value = String(cfg.smtp_port || 587);
  if (el('mmc-dest-compras')) el('mmc-dest-compras').value = cfg.email_compras || '';
  if (el('mmc-dest-dev')) el('mmc-dest-dev').value = cfg.email_devoluciones || '';
  if (el('mmc-cc')) el('mmc-cc').value = cfg.email_cc || '';
  if (el('mmc-firma')) el('mmc-firma').value = cfg.firma_texto || 'Daniel Roberto Ruiz\nCentro de Servicio DXN 610034508\nSalta 707 - San Salvador de Jujuy';
  const esCustom = (cfg.proveedor || 'gmail') === 'custom';
  if (el('mmc-wrap-host')) el('mmc-wrap-host').hidden = !esCustom;
  if (el('mmc-wrap-port')) el('mmc-wrap-port').hidden = !esCustom;
  if (el('mmc-clave-est')) {
    el('mmc-clave-est').textContent = cfg.tiene_clave
      ? '✅ Contraseña de aplicación ya guardada y cifrada.'
      : 'Pendiente: pegá aquí los 16 caracteres de Google App Passwords.';
  }
  modal.hidden = false;
  window.__dxnTraerAlFrente?.(modal);
}

async function guardarConfigMailSubmit(ev) {
  ev.preventDefault();
  const btn = el('mmc-btn-guardar');
  if (btn) btn.disabled = true;
  mostrarMsg('mmc-msg', 'Guardando configuración de correo…', 'info');
  try {
    const r = await fetch('/api/mail/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proveedor: el('mmc-prov')?.value || 'gmail',
        smtp_user: (el('mmc-user')?.value || '').trim(),
        smtp_pass: (el('mmc-pass')?.value || '').trim(),
        remitente_nombre: (el('mmc-remitente')?.value || '').trim(),
        smtp_host: (el('mmc-host')?.value || '').trim(),
        smtp_port: Number(el('mmc-port')?.value || 587),
        email_compras: (el('mmc-dest-compras')?.value || '').trim(),
        email_devoluciones: (el('mmc-dest-dev')?.value || '').trim(),
        email_cc: (el('mmc-cc')?.value || '').trim(),
        firma_texto: el('mmc-firma')?.value || '',
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || 'Error guardando configuración.');
    mailConfigCache = d.config;
    cargarConfigMailEnConfiguracion(false);
    if (el('mmc-pass')) el('mmc-pass').value = '';
    if (el('mmc-clave-est')) {
      el('mmc-clave-est').textContent = d.config?.tiene_clave
        ? '✅ Contraseña de aplicación guardada y cifrada.'
        : 'Falta ingresar la Contraseña de aplicación.';
    }
    mostrarMsg('mmc-msg', 'Configuración guardada. Tocá "Enviar mail de prueba" para confirmar que Gmail envía perfecto.', 'ok');
  } catch (err) {
    mostrarMsg('mmc-msg', err?.message || String(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function probarMailConfig() {
  const btn = el('mmc-btn-probar');
  if (btn) btn.disabled = true;
  mostrarMsg('mmc-msg', 'Conectando a Gmail SMTP y enviando mail de prueba…', 'info');
  try {
    const r = await fetch('/api/mail/probar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ destino: (el('mmc-user')?.value || '').trim() }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || 'Error enviando correo de prueba.');
    mostrarMsg('mmc-msg', d.mensaje || '¡Mail de prueba enviado con éxito!', 'ok');
  } catch (err) {
    mostrarMsg('mmc-msg', err?.message || String(err), 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// --- Modal Devoluciones + Historial de Mails ---
function seleccionarTabDevolucion(tab) {
  const esNueva = tab !== 'hist';
  if (el('mdev-sec-nueva')) el('mdev-sec-nueva').hidden = !esNueva;
  if (el('mdev-sec-hist')) el('mdev-sec-hist').hidden = esNueva;
  if (el('mdev-tab-nueva')) el('mdev-tab-nueva').classList.toggle('btn-primario', esNueva);
  if (el('mdev-tab-hist')) el('mdev-tab-hist').classList.toggle('btn-primario', !esNueva);
  if (!esNueva) cargarHistorialMailsEnviados();
}

function renderizarItemsDevolucion() {
  const tbody = el('mdev-items-body');
  if (!tbody) return;
  tbody.replaceChildren();
  if (!devItemsLista.length) {
    const tr = tbody.insertRow();
    const td = tr.insertCell(); td.colSpan = 6; td.style.color = '#64748b';
    td.textContent = 'Agregá arriba los productos a devolver o reclamar.';
  } else {
    devItemsLista.forEach((it, idx) => {
      const tr = tbody.insertRow();
      tr.insertCell().innerHTML = `<strong>${escaparHtml(it.codigo)}</strong>`;
      tr.insertCell().textContent = it.nombre;
      const tdC = tr.insertCell(); tdC.className = 'num'; tdC.style.fontWeight = '700'; tdC.textContent = fmtCant(it.cantidad);
      tr.insertCell().textContent = it.lote || '—';
      tr.insertCell().textContent = it.detalle || '—';
      const tdX = tr.insertCell();
      const bx = document.createElement('button');
      bx.type = 'button';
      bx.className = 'dash-mini-btn';
      bx.textContent = '✕';
      bx.addEventListener('click', () => { devItemsLista.splice(idx, 1); renderizarItemsDevolucion(); });
      tdX.append(bx);
    });
  }
  const unid = devItemsLista.reduce((a, i) => a + Number(i.cantidad || 0), 0);
  if (el('mdev-resumen')) el('mdev-resumen').textContent = `${devItemsLista.length} producto(s) · ${fmtCant(unid)} unidades`;
  if (el('mdev-btn-pdf')) el('mdev-btn-pdf').disabled = devItemsLista.length === 0;
  if (el('mdev-btn-enviar')) el('mdev-btn-enviar').disabled = devItemsLista.length === 0;
}

async function abrirModalDevolucion() {
  const modal = el('modal-devolucion');
  if (!modal) return;
  mostrarMsg('mdev-msg', '');
  seleccionarTabDevolucion('nueva');
  if (!catalogoProductos.length) await cargarCatalogosParaPedidos();
  const selP = el('mdev-sel-prod');
  if (selP && catalogoProductos.length) {
    selP.replaceChildren(new Option('— Elegí producto DXN —', ''));
    for (const p of catalogoProductos) {
      selP.append(new Option(`${p.codigo} — ${p.nombre}`, p.codigo));
    }
  }
  const cfgM = await cargarConfigMailCache(false);
  if (el('mdev-mail-para') && !el('mdev-mail-para').value) {
    el('mdev-mail-para').value = cfgM?.email_devoluciones || cfgM?.email_compras || '';
  }
  if (el('mdev-mail-cc') && !el('mdev-mail-cc').value && cfgM?.email_cc) el('mdev-mail-cc').value = cfgM.email_cc;
  if (el('mdev-mail-asunto') && !el('mdev-mail-asunto').value) {
    el('mdev-mail-asunto').value = `Solicitud de Devolución — Centro DXN 610034508 (${fmtFechaArg(hoyIsoLocal())})`;
  }
  renderizarItemsDevolucion();
  modal.hidden = false;
  window.__dxnTraerAlFrente?.(modal);
}

async function previsualizarPdfDevolucion() {
  if (!devItemsLista.length) return;
  try {
    mostrarMsg('mdev-msg', 'Generando PDF automático de Solicitud de Devolución…', 'info');
    await previsualizarPdfMail({
      tipo: 'devolucion',
      referencia: `DEV-${hoyIsoLocal().replace(/-/g, '')}`,
      orden_relacionada: (el('mdev-orden')?.value || '').trim(),
      motivo: el('mdev-motivo')?.value || '',
      observaciones: (el('mdev-obs')?.value || '').trim(),
      adjuntos_nombres: Array.from(el('mdev-files')?.files || []).map((f) => f.name),
      items: devItemsLista,
    });
    mostrarMsg('mdev-msg', '');
  } catch (err) {
    mostrarMsg('mdev-msg', err?.message || String(err), 'error');
  }
}

async function enviarDevolucionPorMail() {
  if (!devItemsLista.length) {
    mostrarMsg('mdev-msg', 'Agregá al menos un producto a devolver.', 'error');
    return;
  }
  const para = (el('mdev-mail-para')?.value || '').trim();
  const cc = (el('mdev-mail-cc')?.value || '').trim();
  const asunto = (el('mdev-mail-asunto')?.value || '').trim();
  if (!para || !para.includes('@')) {
    mostrarMsg('mdev-msg', 'Completá el correo destino de devoluciones DXN en "Para".', 'error');
    return;
  }
  const ok = confirm(`¿Confirmás enviar esta Solicitud de Devolución por Mail a ${para}?`);
  if (!ok) return;

  const btn = el('mdev-btn-enviar');
  if (btn) btn.disabled = true;
  mostrarMsg('mdev-msg', 'Generando PDF y enviando devolución desde tu Gmail…', 'info');
  try {
    const adjuntos = await leerAdjuntosInputBase64(el('mdev-files'));
    const r = await fetch('/api/mail/enviar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tipo: 'devolucion',
        para,
        cc,
        asunto,
        orden_relacionada: (el('mdev-orden')?.value || '').trim(),
        motivo: el('mdev-motivo')?.value || '',
        observaciones: (el('mdev-obs')?.value || '').trim(),
        adjuntar_pdf: Boolean(el('mdev-chk-pdf')?.checked),
        enviado_por_nombre: usuarioActual?.nombre || usuarioActual?.email || '',
        items: devItemsLista,
        adjuntos,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.detail || 'No se pudo enviar la devolución.');

    devItemsLista = [];
    if (el('mdev-orden')) el('mdev-orden').value = '';
    if (el('mdev-obs')) el('mdev-obs').value = '';
    if (el('mdev-files')) el('mdev-files').value = '';
    renderizarItemsDevolucion();
    mostrarMsg(
      'mdev-msg',
      `¡Devolución ${d.referencia} enviada por Gmail a ${d.para}! Adjuntos: ${(d.adjuntos || []).join(', ') || 'ninguno'}.`,
      'ok'
    );
  } catch (err) {
    mostrarMsg('mdev-msg', err?.message || String(err), 'error');
  } finally {
    if (btn) btn.disabled = devItemsLista.length === 0;
  }
}

async function cargarHistorialMailsEnviados() {
  const tbody = el('mdev-hist-body');
  if (!tbody) return;
  tbody.replaceChildren();
  try {
    const r = await fetch('/api/mail/historial', { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    const lista = d.envios || [];
    if (!lista.length) {
      const tr = tbody.insertRow();
      const td = tr.insertCell(); td.colSpan = 7; td.style.color = '#64748b';
      td.textContent = 'Todavía no se enviaron correos de Compras ni Devoluciones.';
      return;
    }
    for (const m of lista) {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = fmtFecha(m.creado_en);
      tr.insertCell().innerHTML = m.tipo === 'devolucion'
        ? '<span class="st-pill st-pill-cero">Devolución</span>'
        : '<span class="st-pill st-pill-info">Compra</span>';
      tr.insertCell().innerHTML = `<strong>${escaparHtml(m.referencia || '—')}</strong>`;
      tr.insertCell().textContent = m.para || '—';
      tr.insertCell().innerHTML = `<strong>${escaparHtml(m.asunto || '')}</strong>${m.motivo ? `<div style="font-size:11px;color:#64748b;">${escaparHtml(m.motivo)}</div>` : ''}`;
      const adjs = Array.isArray(m.adjuntos_nombres) ? m.adjuntos_nombres : [];
      tr.insertCell().textContent = adjs.length ? adjs.join(', ') : '—';
      tr.insertCell().innerHTML = m.estado === 'enviado'
        ? '<span class="st-pill st-pill-ok">Enviado</span>'
        : `<span class="st-pill st-pill-cero" title="${escaparHtml(m.error_detalle || '')}">Error</span>`;
    }
  } catch (err) {
    const tr = tbody.insertRow();
    const td = tr.insertCell(); td.colSpan = 7; td.style.color = '#b91c1c';
    td.textContent = 'Error cargando historial de correos: ' + (err?.message || err);
  }
}

export function inicializarPanelUnificado() {
  const formLogin = el('form-equipo-login');
  const btnSalir = el('btn-equipo-salir');
  const selTipo = el('ped-tipo');
  const bloqueSocio = el('ped-bloque-socio');
  const inpSocioCod = el('ped-socio-codigo');
  const inpSocioNom = el('ped-socio-nombre');
  const btnAddItem = el('btn-ped-agregar');
  const btnEnviarCola = el('btn-enviar-cola');
  const btnRefrescarCola = el('btn-refrescar-cola');
  const btnDiag = el('btn-diag-unificado');
  const btnInspeccionar = el('btn-inspeccionar-obs');
  const btnSandbox = el('btn-descargar-sandbox');
  const btnSandboxTop = el('btn-descargar-sandbox-top');
  const btnToggleSandbox = el('btn-toggle-sandbox');
  const btnSalirSandbox = el('btn-salir-sandbox');
  const btnSimCola = el('btn-simular-cola');
  const btnLimpiarSim = el('btn-limpiar-sim');
  const btnSyncTop = el('btn-sync-incremental');
  const btnSyncEq = el('btn-sync-incremental-eq');
  const btnSyncManual = el('btn-sync-manual');
  const btnLimpiarSyncSim = el('btn-limpiar-sync-sim');

  if (formLogin) {
    formLogin.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const email = formLogin.elements.email.value.trim();
      const password = formLogin.elements.password.value;
      mostrarMsg('equipo-login-msg', 'Verificando cuenta…', 'info');
      try {
        await iniciarSesionEquipo(email, password);
        formLogin.elements.password.value = '';
        await refrescarEstadoEquipoUI();
        window.__dxnToggleCuentaPopover?.(false);
      } catch (err) {
        mostrarMsg('equipo-login-msg', err?.message || String(err), 'error');
      }
    });
  }

  if (btnSalir) {
    btnSalir.addEventListener('click', async () => {
      await cerrarSesionEquipo();
      await refrescarEstadoEquipoUI(false);
      renderizarItemsBorrador();
    });
  }

  if (selTipo && bloqueSocio) {
    selTipo.addEventListener('change', () => {
      bloqueSocio.hidden = selTipo.value === 'orden_compra';
    });
  }

  if (inpSocioCod && inpSocioNom) {
    inpSocioCod.addEventListener('change', async () => {
      const cod = inpSocioCod.value.trim();
      const m = sociosGuardados.find((s) => s.codigo_socio === cod);
      if (m) {
        inpSocioNom.value = m.nombre;
        return;
      }
      if (!cod) return;
      // Consulta en vivo (solo lectura) a DXN OBS6 get_member_info.php si hay sesión DXN activa
      try {
        const r = await fetch(`/api/obs/miembro/${encodeURIComponent(cod)}`, { cache: 'no-store' });
        if (!r.ok) return;
        const d = await r.json();
        const info = d.miembro || {};
        const nom = info.name || info.member_name || info.fullname || info.nm || '';
        if (nom) inpSocioNom.value = nom;
      } catch {}
    });
  }

  if (btnAddItem) {
    btnAddItem.addEventListener('click', () => {
      const cod = el('ped-producto').value;
      const cant = Number(el('ped-cantidad').value || 0);
      if (!cod || cant <= 0) {
        mostrarMsg('ped-msg', 'Elegí un producto y una cantidad mayor a 0.', 'error');
        return;
      }
      const p = catalogoProductos.find((x) => x.codigo === cod);
      if (!p) return;
      const existente = itemsBorrador.find((i) => i.producto_codigo === cod);
      if (existente) {
        existente.cantidad += cant;
      } else {
        itemsBorrador.push({
          producto_codigo: p.codigo,
          producto_nombre: p.nombre,
          cantidad: cant,
          pv_unitario: Number(p.pv_unitario || 0),
          sv_unitario: Number(p.sv_unitario || 0),
          precio_unitario: Number(p.precio_unitario || 0),
        });
      }
      el('ped-cantidad').value = '1';
      mostrarMsg('ped-msg', '');
      renderizarItemsBorrador();
      buscadoresProductoActivos.get('ped-producto')?.limpiar(true);
    });
  }

  if (btnEnviarCola) {
    btnEnviarCola.addEventListener('click', async () => {
      if (!itemsBorrador.length) {
        mostrarMsg('ped-msg', 'Agregá al menos un producto.', 'error');
        return;
      }
      const tipo = selTipo.value;
      const socioCod = inpSocioCod.value.trim();
      const socioNom = inpSocioNom.value.trim();
      const esVentaSocio = tipo === 'cash_bill' || tipo === 'paquete_ioc';
      if (esVentaSocio && !socioCod) {
        mostrarMsg('ped-msg', tipo === 'paquete_ioc' ? 'Para un Paquete IOC ingresá el código de socio.' : 'Para un Cash Bill ingresá el código de socio.', 'error');
        return;
      }

      // En modo Sandbox sin sesión Supabase: simular directo contra /api/sandbox/ejecutar
      if (!usuarioActual) {
        if (!modoSandbox) {
          mostrarMsg('ped-msg', 'Conectá tu email de Supabase arriba a la derecha para guardar en la cola.', 'error');
          return;
        }
        btnEnviarCola.disabled = true;
        mostrarMsg('ped-msg', '🧪 Simulando pedido en Sandbox local (sin guardar en Supabase ni tocar DXN)…', 'info');
        try {
          const refLocal = generarReferencia(tipo);
          const sim = await simularOperacionEnSandbox({
            tipo,
            referencia_local: refLocal,
            socio_codigo: tipo === 'cash_bill' ? socioCod : null,
            socio_nombre: tipo === 'cash_bill' ? socioNom || socioCod : null,
            medio_pago: el('ped-pago').value || null,
            observaciones: el('ped-obs').value.trim() || null,
            items: itemsBorrador,
          });
          const logEl = el('sandbox-log');
          if (logEl) {
            logEl.hidden = false;
            logEl.textContent = JSON.stringify(sim, null, 2);
          }
          mostrarMsg(
            'ped-msg',
            `🧪 Pedido simulado OK → Comprobante ${sim.dxn_comprobante} (${sim.ms} ms). Si conectás Supabase arriba también queda guardado en la cola compartida.`,
            'ok'
          );
          itemsBorrador = [];
          renderizarItemsBorrador();
        } catch (err) {
          mostrarMsg('ped-msg', 'Error en simulador: ' + (err?.message || err), 'error');
        } finally {
          btnEnviarCola.disabled = itemsBorrador.length === 0;
        }
        return;
      }

      btnEnviarCola.disabled = true;
      mostrarMsg('ped-msg', 'Enviando operación a la cola compartida en Supabase…', 'info');
      try {
        const sb = await obtenerSupabase();
        const tPv = itemsBorrador.reduce((a, i) => a + i.cantidad * i.pv_unitario, 0);
        const tSv = itemsBorrador.reduce((a, i) => a + i.cantidad * i.sv_unitario, 0);
        const tImp = itemsBorrador.reduce((a, i) => a + i.cantidad * i.precio_unitario, 0);
        const refLocal = generarReferencia(tipo);

        const obsRaw = el('ped-obs').value.trim();
        const obsFinal = tipo === 'paquete_ioc' ? `[PAQUETE IOC]${obsRaw ? ' ' + obsRaw : ''}` : (obsRaw || null);
        const { data: opRow, error: opErr } = await sb
          .from('cola_operaciones')
          .insert({
            referencia_local: refLocal,
            tipo: tipo === 'orden_compra' ? 'orden_compra' : 'cash_bill',
            estado: 'pendiente',
            creado_por: usuarioActual.user.id,
            creado_por_nombre: usuarioActual.nombre || usuarioActual.email,
            socio_codigo: esVentaSocio ? socioCod : null,
            socio_nombre: esVentaSocio ? socioNom || socioCod : null,
            medio_pago: el('ped-pago').value || null,
            observaciones: obsFinal,
            total_pv: Math.round(tPv * 100) / 100,
            total_sv: Math.round(tSv * 100) / 100,
            total_importe: Math.round(tImp * 100) / 100,
          })
          .select('id')
          .single();
        if (opErr) throw opErr;

        const filasItems = itemsBorrador.map((it) => ({
          operacion_id: opRow.id,
          ...it,
        }));
        const { error: itErr } = await sb.from('cola_operaciones_items').insert(filasItems);
        if (itErr) throw itErr;

        itemsBorrador = [];
        inpSocioCod.value = '';
        inpSocioNom.value = '';
        el('ped-obs').value = '';
        renderizarItemsBorrador();

        if (modoSandbox) {
          mostrarMsg('ped-msg', `Operación ${refLocal} guardada. Ejecutando simulador Sandbox…`, 'info');
          await procesarColaEnSandbox();
        } else {
          mostrarMsg(
            'ped-msg',
            `Operación ${refLocal} encolada correctamente. Queda lista para despacho en serie sobre la sesión única de DXN.`,
            'ok'
          );
          await cargarColaOperaciones();
        }
      } catch (err) {
        mostrarMsg('ped-msg', 'No se pudo guardar en cola: ' + (err?.message || err), 'error');
      } finally {
        btnEnviarCola.disabled = itemsBorrador.length === 0;
      }
    });
  }

  if (btnRefrescarCola) btnRefrescarCola.addEventListener('click', cargarColaOperaciones);
  if (btnDiag) btnDiag.addEventListener('click', correrDiagnosticoUnificado);
  if (btnInspeccionar) btnInspeccionar.addEventListener('click', inspeccionarFormulariosObs);
  if (btnSandbox) btnSandbox.addEventListener('click', descargarCopiaSandboxObs);
  if (btnSandboxTop) btnSandboxTop.addEventListener('click', descargarCopiaSandboxObs);
  if (btnToggleSandbox) btnToggleSandbox.addEventListener('click', () => aplicarModoSandbox(!modoSandbox));
  if (btnSalirSandbox) btnSalirSandbox.addEventListener('click', () => aplicarModoSandbox(false));
  if (btnSimCola) btnSimCola.addEventListener('click', procesarColaEnSandbox);
  if (btnLimpiarSim) btnLimpiarSim.addEventListener('click', limpiarPruebasSimuladas);
  if (btnSyncTop) btnSyncTop.addEventListener('click', () => ejecutarSincronizacionIncremental());
  if (btnSyncEq) btnSyncEq.addEventListener('click', () => ejecutarSincronizacionIncremental());
  if (btnSyncManual) {
    btnSyncManual.addEventListener('click', () => {
      const d1 = el('sync-manual-desde')?.value;
      const d2 = el('sync-manual-hasta')?.value;
      if (!d1 || !d2) {
        mostrarMsg('sync-eq-msg', 'Elegí fecha Desde y Hasta para re-sincronizar un rango manual.', 'error');
        return;
      }
      ejecutarSincronizacionIncremental(d1, d2);
    });
  }
  if (btnLimpiarSyncSim) btnLimpiarSyncSim.addEventListener('click', limpiarDatosSyncSimulados);

  const btnLeerSupabase = el('btn-leer-supabase');
  const btnSociosSupabase = el('btn-cargar-socios');
  const btnSociosMas = el('btn-socios-mas');
  const btnSociosTodos = el('btn-socios-todos');
  const btnVentasMas = el('btn-ventas-mas');
  const btnPdfDxn = el('mv-btn-pdf-dxn');
  const btnImprimirRec = el('mv-btn-imprimir');
  const btnVerRec = el('mv-btn-ver');
  const btnClienteModal = el('mv-cliente-btn');
  const btnMrpPdf = el('mrp-btn-pdf');
  const btnMrpImp = el('mrp-btn-imprimir');
  const btnMcVer = el('mc-btn-ver');
  const btnMcPdf = el('mc-btn-pdf');
  const btnMcImp = el('mc-btn-imprimir');

  if (btnLeerSupabase) btnLeerSupabase.addEventListener('click', () => recargarVistaActualDesdeSupabase(true));
  if (btnSociosSupabase) btnSociosSupabase.addEventListener('click', () => cargarSociosDesdeSupabase({ forzar: true }));
  if (btnSociosMas) btnSociosMas.addEventListener('click', () => cargarSociosDesdeSupabase({ append: true }));
  if (btnSociosTodos) btnSociosTodos.addEventListener('click', () => cargarSociosDesdeSupabase({ cargarTodos: true }));
  if (btnVentasMas) btnVentasMas.addEventListener('click', () => (window.__dxnPanel?.getModuloActual?.() === 'IOC' ? cargarIocDesdeSupabase({ append: true }) : cargarVentasDesdeSupabase({ append: true })));
  if (btnPdfDxn) btnPdfDxn.addEventListener('click', descargarPdfOficialDxn);
  if (btnImprimirRec) btnImprimirRec.addEventListener('click', abrirReciboImprimible);
  if (btnVerRec) btnVerRec.addEventListener('click', verReciboEnVivoPopup);
  if (btnClienteModal) btnClienteModal.addEventListener('click', abrirClienteDesdeComprobante);
  if (btnMrpPdf) {
    btnMrpPdf.addEventListener('click', () =>
      reciboPreviewTipo === 'compra' ? descargarPdfCompraOficial() : descargarPdfOficialDxn()
    );
  }
  if (btnMrpImp) {
    btnMrpImp.addEventListener('click', () =>
      reciboPreviewTipo === 'compra' ? imprimirOrdenCompraModal() : abrirReciboImprimible()
    );
  }
  if (btnMcVer) btnMcVer.addEventListener('click', verReciboCompraPopup);
  if (btnMcPdf) btnMcPdf.addEventListener('click', descargarPdfCompraOficial);
  if (btnMcImp) btnMcImp.addEventListener('click', imprimirOrdenCompraModal);

  const mkTabLotes = el('mk-tab-lotes');
  const mkTabMovs = el('mk-tab-movs');
  const mkTabBal = el('mk-tab-bal');
  const mkRecargar = el('mk-btn-recargar');
  const mkBuscar = el('mk-buscar-mov');
  const mkOrden = el('mk-orden-mov');
  if (mkTabLotes) mkTabLotes.addEventListener('click', () => seleccionarTabKardex('lotes'));
  if (mkTabMovs) mkTabMovs.addEventListener('click', () => seleccionarTabKardex('movs'));
  if (mkTabBal) mkTabBal.addEventListener('click', () => seleccionarTabKardex('bal'));
  if (mkBuscar) mkBuscar.addEventListener('input', renderizarKardexMovimientos);
  if (mkOrden) mkOrden.addEventListener('change', renderizarKardexMovimientos);
  if (mkRecargar) {
    mkRecargar.addEventListener('click', () => {
      if (kardexActual?.codigo) {
        window.__dxnAbrirKardexProducto(kardexActual.codigo, kardexActual.nombre, kardexActual.pedidoDestacado, true);
      }
    });
  }
  const mkContar = el('mk-btn-contar');
  if (mkContar) {
    mkContar.addEventListener('click', () => abrirModalConteoFisico(kardexActual?.codigo || ''));
  }

  // Botones de Stock Físico Real y Pendientes de Recibir
  const btnCF = el('btn-conteo-fisico');
  const btnPR = el('btn-pendientes-recibir');
  if (btnCF) btnCF.addEventListener('click', () => abrirModalConteoFisico(''));
  if (btnPR) btnPR.addEventListener('click', abrirModalPendientesRecibir);

  const mcfModal = el('modal-conteo-fisico');
  const mcfCerrar = el('mcf-cerrar');
  const mcfGuardar = el('mcf-btn-guardar');
  const mcfBuscar = el('mcf-buscar');
  if (mcfCerrar && mcfModal) {
    mcfCerrar.addEventListener('click', () => { mcfModal.hidden = true; });
    mcfModal.addEventListener('click', (e) => { if (e.target === mcfModal) mcfModal.hidden = true; });
  }
  if (mcfGuardar) mcfGuardar.addEventListener('click', guardarConteoFisico);
  if (mcfBuscar) mcfBuscar.addEventListener('input', renderizarTablaConteoFisico);

  const mprModal = el('modal-pendientes-recibir');
  const mprCerrar = el('mpr-cerrar');
  const mprRecargar = el('mpr-btn-recargar');
  if (mprCerrar && mprModal) {
    mprCerrar.addEventListener('click', () => { mprModal.hidden = true; });
    mprModal.addEventListener('click', (e) => { if (e.target === mprModal) mprModal.hidden = true; });
  }
  if (mprRecargar) mprRecargar.addEventListener('click', abrirModalPendientesRecibir);

  const mcRecCam = el('mc-rec-btn-en-camino');
  const mcRecComp = el('mc-rec-btn-completa');
  const mcRecGuardar = el('mc-rec-btn-guardar');
  if (mcRecCam) mcRecCam.addEventListener('click', marcarOrdenEnCamino);
  if (mcRecComp) mcRecComp.addEventListener('click', marcarOrdenRecibida100);
  if (mcRecGuardar) mcRecGuardar.addEventListener('click', guardarLlegadasParcialesOrden);

  let timerSocioFiltro = null;
  document.addEventListener('dxn-socios-filtro', () => {
    clearTimeout(timerSocioFiltro);
    timerSocioFiltro = setTimeout(() => cargarSociosDesdeSupabase(), 280);
  });
  let timerVentaFiltro = null;
  document.addEventListener('dxn-ventas-filtro', () => {
    clearTimeout(timerVentaFiltro);
    timerVentaFiltro = setTimeout(() => (window.__dxnPanel?.getModuloActual?.() === 'IOC' ? cargarIocDesdeSupabase() : cargarVentasDesdeSupabase()), 300);
  });

  // Dashboard period tabs & controls
  for (const per of ['30d', '90d', '2026', 'todo']) {
    const b = el(`dash-per-${per}`);
    if (b) b.addEventListener('click', () => cargarDashboard(per, true));
  }
  const aplicarFiltroMesAnioDash = () => {
    const mes = el('dash-sel-mes')?.value || '';
    const anio = el('dash-sel-anio')?.value || String(new Date().getFullYear());
    if (mes) {
      cargarDashboard(`${anio}-${mes}`, true);
    } else {
      cargarDashboard(anio, true);
    }
  };
  if (el('dash-sel-mes')) el('dash-sel-mes').addEventListener('change', aplicarFiltroMesAnioDash);
  if (el('dash-sel-anio')) el('dash-sel-anio').addEventListener('change', aplicarFiltroMesAnioDash);
  const dashAct = el('dash-btn-actualizar');
  if (dashAct) dashAct.addEventListener('click', () => cargarDashboard(dashboardPeriodoActual, true));
  const dashOrdComp = el('dash-orden-compradores');
  if (dashOrdComp) dashOrdComp.addEventListener('change', renderizarRankingCompradoresDashboard);
  const bMetU = el('dash-met-unid');
  const bMetV = el('dash-met-vent');
  const bTipB = el('dash-tipo-bar');
  const bTipA = el('dash-tipo-area');
  if (bMetU) bMetU.addEventListener('click', () => { dashboardMetrica = 'unidades'; actualizarTabsDashUI(); renderizarGraficoModernoSVG(); renderizarDonutDashboard(dashboardCache.local?.totales || {}); });
  if (bMetV) bMetV.addEventListener('click', () => { dashboardMetrica = 'ventas'; actualizarTabsDashUI(); renderizarGraficoModernoSVG(); renderizarDonutDashboard(dashboardCache.local?.totales || {}); });
  if (bTipB) bTipB.addEventListener('click', () => { dashboardTipoGraf = 'barras'; actualizarTabsDashUI(); renderizarGraficoModernoSVG(); });
  if (bTipA) bTipA.addEventListener('click', () => { dashboardTipoGraf = 'area'; actualizarTabsDashUI(); renderizarGraficoModernoSVG(); });
  const dashIrConteo = el('dash-btn-ir-conteo');
  if (dashIrConteo) dashIrConteo.addEventListener('click', () => abrirModalConteoFisico(''));

  // Botones directos "+ Nueva venta" y "+ Nuevo Paquete IOC"
  const abrirNuevoPedidoConTipo = (tipoPed) => {
    window.__dxnPanel?.elegirModulo?.('Pedidos (Cola)');
    const sel = el('ped-tipo');
    if (sel) {
      sel.value = tipoPed;
      sel.dispatchEvent(new Event('change'));
    }
  };
  const btnNuevaCompra = el('btn-nueva-compra');
  const btnNuevaVenta = el('btn-nueva-venta');
  const btnNuevoIoc = el('btn-nuevo-ioc');
  if (btnNuevaCompra) btnNuevaCompra.addEventListener('click', abrirModalNuevaCompra);
  if (btnNuevaVenta) btnNuevaVenta.addEventListener('click', () => abrirNuevoPedidoConTipo('cash_bill'));
  if (el('btn-ver-cola-ventas')) el('btn-ver-cola-ventas').addEventListener('click', () => abrirNuevoPedidoConTipo('cash_bill'));
  if (el('btn-volver-ventas-hist')) el('btn-volver-ventas-hist').addEventListener('click', () => window.__dxnPanel?.elegirModulo?.('Ventas'));
  if (btnNuevoIoc) btnNuevoIoc.addEventListener('click', () => abrirNuevoPedidoConTipo('paquete_ioc'));
  const mnc = el('modal-nueva-compra');
  if (el('mnc-cerrar') && mnc) el('mnc-cerrar').addEventListener('click', () => { mnc.hidden = true; });
  if (mnc) mnc.addEventListener('click', (e) => { if (e.target === mnc) mnc.hidden = true; });
  if (el('mnc-modo-armar')) el('mnc-modo-armar').addEventListener('click', () => seleccionarModoModalCompra('armar'));
  if (el('mnc-modo-guardadas')) el('mnc-modo-guardadas').addEventListener('click', () => seleccionarModoModalCompra('guardadas'));
  if (el('mnc-buscar')) el('mnc-buscar').addEventListener('input', renderizarTablaNuevaCompra);
  for (const f of ['todos', 'cero', 'bajo', 'sel']) {
    const bf = el(`mnc-fil-${f}`);
    if (bf) bf.addEventListener('click', () => { mncFiltro = f; renderizarTablaNuevaCompra(); });
  }
  if (el('mnc-btn-limpiar')) el('mnc-btn-limpiar').addEventListener('click', () => { mncCantidades.clear(); mostrarMsg('mnc-msg', ''); renderizarTablaNuevaCompra(); });
  if (el('mnc-btn-copiar')) el('mnc-btn-copiar').addEventListener('click', copiarListaNuevaCompra);
  if (el('mnc-btn-pdf')) el('mnc-btn-pdf').addEventListener('click', previsualizarPdfNuevaCompra);
  if (el('mnc-btn-guardar')) el('mnc-btn-guardar').addEventListener('click', guardarOrdenCompraDirecta);
  if (el('mnc-btn-enviar-mail')) el('mnc-btn-enviar-mail').addEventListener('click', enviarCompraPorMail);
  if (el('mnc-envio')) {
    el('mnc-envio').addEventListener('input', () => {
      guardarDatosDistribuidorCompraLocal();
      actualizarTotalesNuevaCompra(obtenerCatalogoConStockCompra());
    });
  }
  if (el('mnc-btn-copiar-cbu')) {
    el('mnc-btn-copiar-cbu').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText('0720784820000001057986');
        mostrarMsg('mnc-msg', 'CBU Santander Río copiado: 0720784820000001057986', 'ok');
      } catch {}
    });
  }
  // Eventos de Firma PNG del Distribuidor (pegar Ctrl+V, subir archivo, descargar PNG o quitar)
  if (el('mnc-firma-btn-pegar')) el('mnc-firma-btn-pegar').addEventListener('click', pegarFirmaDesdePortapapeles);
  if (el('mnc-firma-file')) {
    el('mnc-firma-file').addEventListener('change', async (ev) => {
      const f = ev.target.files?.[0];
      if (f) await guardarFirmaDesdeBlob(f);
      ev.target.value = '';
    });
  }
  if (el('mnc-firma-btn-dl')) {
    el('mnc-firma-btn-dl').addEventListener('click', () => {
      const u = obtenerFirmaPngGuardada();
      if (!u) return;
      const a = document.createElement('a');
      a.href = u;
      a.download = 'firma_distribuidor_dxn.png';
      a.click();
    });
  }
  if (el('mnc-firma-btn-quitar')) {
    el('mnc-firma-btn-quitar').addEventListener('click', () => {
      try { localStorage.removeItem(MNC_FIRMA_STORAGE_KEY); } catch {}
      pintarPreviewFirmaCompra();
    });
  }
  document.addEventListener('paste', async (ev) => {
    const modal = el('modal-nueva-compra');
    if (!modal || modal.hidden) return;
    const items = Array.from(ev.clipboardData?.items || []);
    const imgItem = items.find((i) => i.type && i.type.startsWith('image/'));
    if (!imgItem) return;
    ev.preventDefault();
    const blob = imgItem.getAsFile();
    if (blob) await guardarFirmaDesdeBlob(blob);
  });

  for (const idD of ['mnc-dist-nombre', 'mnc-dist-nro', 'mnc-dist-cuit', 'mnc-dist-tel', 'mnc-dist-email', 'mnc-dist-calle', 'mnc-dist-loc', 'mnc-dist-prov', 'mnc-dist-cp', 'mnc-dist-iva']) {
    if (el(idD)) el(idD).addEventListener('change', guardarDatosDistribuidorCompraLocal);
  }
  if (el('mnc-btn-ref-guardadas')) el('mnc-btn-ref-guardadas').addEventListener('click', cargarOrdenesCompraGuardadas);

  // Eventos Configurar Gmail y Devoluciones por Mail
  if (el('btn-config-mail')) el('btn-config-mail').addEventListener('click', abrirModalConfigMail);
  if (el('btn-nueva-devolucion')) el('btn-nueva-devolucion').addEventListener('click', abrirModalDevolucion);
  const mmc = el('modal-mail-config');
  if (el('mmc-cerrar') && mmc) el('mmc-cerrar').addEventListener('click', () => { mmc.hidden = true; });
  if (mmc) mmc.addEventListener('click', (e) => { if (e.target === mmc) mmc.hidden = true; });
  if (el('mmc-prov')) {
    el('mmc-prov').addEventListener('change', () => {
      const p = el('mmc-prov').value;
      const esC = p === 'custom';
      if (el('mmc-wrap-host')) el('mmc-wrap-host').hidden = !esC;
      if (el('mmc-wrap-port')) el('mmc-wrap-port').hidden = !esC;
      if (p === 'gmail') { if (el('mmc-host')) el('mmc-host').value = 'smtp.gmail.com'; if (el('mmc-port')) el('mmc-port').value = '587'; }
      else if (p === 'outlook') { if (el('mmc-host')) el('mmc-host').value = 'smtp-mail.outlook.com'; if (el('mmc-port')) el('mmc-port').value = '587'; }
    });
  }
  if (el('mmc-form')) el('mmc-form').addEventListener('submit', guardarConfigMailSubmit);
  if (el('mmc-btn-probar')) el('mmc-btn-probar').addEventListener('click', probarMailConfig);

  // Eventos de Configuración (Usuarios + Correo del sistema)
  if (el('cfg-usr-form')) el('cfg-usr-form').addEventListener('submit', crearUsuarioDesdeConfig);
  if (el('cfg-usr-btn-gen')) el('cfg-usr-btn-gen').addEventListener('click', generarClaveRapidaUsuario);
  if (el('cfg-usr-btn-ver')) {
    el('cfg-usr-btn-ver').addEventListener('click', () => {
      const inp = el('cfg-usr-pass');
      if (inp) inp.type = inp.type === 'password' ? 'text' : 'password';
    });
  }
  if (el('cfg-mail-prov')) {
    el('cfg-mail-prov').addEventListener('change', () => {
      const p = el('cfg-mail-prov').value;
      const esC = p === 'custom';
      if (el('cfg-mail-wrap-host')) el('cfg-mail-wrap-host').hidden = !esC;
      if (el('cfg-mail-wrap-port')) el('cfg-mail-wrap-port').hidden = !esC;
      if (p === 'gmail') { if (el('cfg-mail-host')) el('cfg-mail-host').value = 'smtp.gmail.com'; if (el('cfg-mail-port')) el('cfg-mail-port').value = '587'; }
      else if (p === 'outlook') { if (el('cfg-mail-host')) el('cfg-mail-host').value = 'smtp-mail.outlook.com'; if (el('cfg-mail-port')) el('cfg-mail-port').value = '587'; }
    });
  }
  if (el('cfg-mail-form')) el('cfg-mail-form').addEventListener('submit', guardarConfigMailDesdeConfig);
  if (el('cfg-mail-btn-probar')) el('cfg-mail-btn-probar').addEventListener('click', probarMailDesdeConfig);
  if (el('cfg-mail-btn-hist')) {
    el('cfg-mail-btn-hist').addEventListener('click', async () => {
      await abrirModalDevolucion();
      seleccionarTabDevolucion('hist');
    });
  }

  const mdev = el('modal-devolucion');
  if (el('mdev-cerrar') && mdev) el('mdev-cerrar').addEventListener('click', () => { mdev.hidden = true; });
  if (mdev) mdev.addEventListener('click', (e) => { if (e.target === mdev) mdev.hidden = true; });
  if (el('mdev-tab-nueva')) el('mdev-tab-nueva').addEventListener('click', () => seleccionarTabDevolucion('nueva'));
  if (el('mdev-tab-hist')) el('mdev-tab-hist').addEventListener('click', () => seleccionarTabDevolucion('hist'));
  if (el('mdev-btn-ref-hist')) el('mdev-btn-ref-hist').addEventListener('click', cargarHistorialMailsEnviados);
  if (el('mdev-btn-add')) {
    el('mdev-btn-add').addEventListener('click', () => {
      const cod = el('mdev-sel-prod')?.value || '';
      const cant = Number(el('mdev-cant')?.value || 0);
      if (!cod || cant <= 0) {
        mostrarMsg('mdev-msg', 'Elegí un producto y cantidad mayor a 0.', 'error');
        return;
      }
      const p = catalogoProductos.find((x) => x.codigo === cod);
      devItemsLista.push({
        codigo: cod,
        nombre: p?.nombre || cod,
        cantidad: cant,
        lote: (el('mdev-lote')?.value || '').trim(),
        detalle: (el('mdev-detalle')?.value || '').trim(),
      });
      if (el('mdev-cant')) el('mdev-cant').value = '1';
      if (el('mdev-lote')) el('mdev-lote').value = '';
      if (el('mdev-detalle')) el('mdev-detalle').value = '';
      mostrarMsg('mdev-msg', '');
      renderizarItemsDevolucion();
    });
  }
  if (el('mdev-btn-limpiar')) {
    el('mdev-btn-limpiar').addEventListener('click', () => {
      devItemsLista = [];
      if (el('mdev-orden')) el('mdev-orden').value = '';
      if (el('mdev-obs')) el('mdev-obs').value = '';
      if (el('mdev-files')) el('mdev-files').value = '';
      mostrarMsg('mdev-msg', '');
      renderizarItemsDevolucion();
    });
  }
  if (el('mdev-btn-pdf')) el('mdev-btn-pdf').addEventListener('click', previsualizarPdfDevolucion);
  if (el('mdev-btn-enviar')) el('mdev-btn-enviar').addEventListener('click', enviarDevolucionPorMail);

  document.addEventListener('dxn-sesion-conectada', async () => {
    if (!usuarioActual?.autorizado) {
      await refrescarEstadoEquipoUI(true, true);
      return;
    }
    if (usuarioActual?.esAdmin) {
      autoSincronizarEnSegundoPlano();
    }
    recargarVistaActualDesdeSupabase(false);
  });

  document.addEventListener('dxn-tema-cambiado', () => {
    if (dashboardCache?.local) {
      renderizarGraficoModernoSVG();
      renderizarDonutDashboard(dashboardCache.local?.totales || {});
    }
  });

  // Eventos del módulo Facturación ARCA
  if (el('mv-btn-facturar-arca')) el('mv-btn-facturar-arca').addEventListener('click', prellenarArcaDesdeVentaModal);
  if (el('arca-btn-abrir-nueva')) el('arca-btn-abrir-nueva').addEventListener('click', () => abrirModalNuevaFacturaArca('cashbills'));
  if (el('arca-btn-ir-config-banner')) el('arca-btn-ir-config-banner').addEventListener('click', abrirModalConfigArca);
  if (el('arca-modo-cashbills')) el('arca-modo-cashbills').addEventListener('click', () => seleccionarModoModalNuevaFactura('cashbills'));
  if (el('arca-modo-manual')) el('arca-modo-manual').addEventListener('click', () => seleccionarModoModalNuevaFactura('emitir'));
  const mNueva = el('modal-arca-nueva');
  if (el('man-cerrar') && mNueva) el('man-cerrar').addEventListener('click', () => { mNueva.hidden = true; });
  if (mNueva) mNueva.addEventListener('click', (e) => { if (e.target === mNueva) mNueva.hidden = true; });
  const mCfg = el('modal-arca-config');
  if (el('mac-cerrar') && mCfg) el('mac-cerrar').addEventListener('click', () => { mCfg.hidden = true; });
  if (mCfg) mCfg.addEventListener('click', (e) => { if (e.target === mCfg) mCfg.hidden = true; });
  if (el('arca-cb-rap-hoy')) el('arca-cb-rap-hoy').addEventListener('click', () => { const h = hoyIsoLocal(); setRangoCashBillsArca(h, h); });
  if (el('arca-cb-rap-ayer')) el('arca-cb-rap-ayer').addEventListener('click', () => { const a = sumarDiasIso(hoyIsoLocal(), -1); setRangoCashBillsArca(a, a); });
  if (el('arca-cb-rap-7d')) el('arca-cb-rap-7d').addEventListener('click', () => { const h = hoyIsoLocal(); setRangoCashBillsArca(sumarDiasIso(h, -6), h); });
  if (el('arca-cb-rap-mes')) el('arca-cb-rap-mes').addEventListener('click', () => { const h = hoyIsoLocal(); setRangoCashBillsArca(h.slice(0, 8) + '01', h); });
  if (el('arca-cb-dia')) {
    el('arca-cb-dia').addEventListener('change', () => {
      const d = el('arca-cb-dia').value;
      if (d) setRangoCashBillsArca(d, d);
    });
  }
  if (el('arca-cb-btn-buscar')) el('arca-cb-btn-buscar').addEventListener('click', cargarCashBillsParaFacturar);
  if (el('arca-cb-origen')) el('arca-cb-origen').addEventListener('change', cargarCashBillsParaFacturar);
  if (el('arca-cb-solo-pend')) el('arca-cb-solo-pend').addEventListener('change', renderizarTablaCashBillsArca);
  if (el('arca-cb-buscar')) el('arca-cb-buscar').addEventListener('input', renderizarTablaCashBillsArca);
  if (el('arca-cb-chk-all')) {
    el('arca-cb-chk-all').addEventListener('change', () => {
      const visibles = obtenerCashBillsVisibles().filter((v) => !arcaFacturadosMap[v.numero]);
      if (el('arca-cb-chk-all').checked) visibles.forEach((v) => arcaCashBillsSel.add(v.numero));
      else visibles.forEach((v) => arcaCashBillsSel.delete(v.numero));
      renderizarTablaCashBillsArca();
    });
  }
  if (el('arca-cb-tipo-comp')) {
    el('arca-cb-tipo-comp').addEventListener('change', () => {
      actualizarProximoNumeroArca(Number(el('arca-cb-tipo-comp').value));
    });
  }
  if (el('arca-cb-btn-preview')) el('arca-cb-btn-preview').addEventListener('click', () => cargarCashBillsSeleccionadosEnUnaFactura({ abrirPreview: true }));
  if (el('arca-cb-btn-consolidar')) el('arca-cb-btn-consolidar').addEventListener('click', () => cargarCashBillsSeleccionadosEnUnaFactura({ abrirPreview: false }));
  if (el('arca-cb-btn-lote')) el('arca-cb-btn-lote').addEventListener('click', facturarCashBillsUnoPorUnoEnLote);
  if (el('arca-btn-preview')) el('arca-btn-preview').addEventListener('click', abrirVistaPreviaFacturaArca);
  const mPrev = el('modal-arca-preview');
  if (el('map-cerrar') && mPrev) el('map-cerrar').addEventListener('click', () => { mPrev.hidden = true; });
  if (mPrev) mPrev.addEventListener('click', (e) => { if (e.target === mPrev) mPrev.hidden = true; });
  if (el('map-btn-imprimir')) {
    el('map-btn-imprimir').addEventListener('click', () => {
      try { el('arca-preview-iframe')?.contentWindow?.print(); } catch {}
    });
  }
  if (el('map-btn-emitir-ahora')) {
    el('map-btn-emitir-ahora').addEventListener('click', () => {
      if (mPrev) mPrev.hidden = true;
      el('arca-btn-emitir')?.click();
    });
  }
  if (el('arca-btn-ir-config')) el('arca-btn-ir-config').addEventListener('click', () => seleccionarTabArca('config'));
  if (el('arca-btn-refrescar')) el('arca-btn-refrescar').addEventListener('click', () => cargarModuloArca(true));
  if (el('arca-hist-buscar')) el('arca-hist-buscar').addEventListener('input', renderizarTablaHistorialArca);

  if (el('arca-f-tipo')) {
    el('arca-f-tipo').addEventListener('change', () => {
      const t = Number(el('arca-f-tipo').value);
      if (el('arca-wrap-asoc')) el('arca-wrap-asoc').hidden = ![3, 8, 13].includes(t);
      if (t === 1 || t === 3) {
        if (el('arca-f-doc-tipo')) el('arca-f-doc-tipo').value = '80';
        if (el('arca-f-cond-iva')) el('arca-f-cond-iva').value = '1';
      }
      renderizarItemsArca();
      actualizarProximoNumeroArca(t);
    });
  }

  if (el('arca-sel-prod')) {
    el('arca-sel-prod').addEventListener('change', () => {
      const p = catalogoProductos.find((x) => x.codigo === el('arca-sel-prod').value);
      if (p) {
        if (el('arca-item-desc')) el('arca-item-desc').value = p.nombre || '';
        if (el('arca-item-precio')) el('arca-item-precio').value = String(Number(p.precio_unitario || 0));
      }
    });
  }

  if (el('arca-btn-add-item')) {
    el('arca-btn-add-item').addEventListener('click', () => {
      const cod = el('arca-sel-prod')?.value || '';
      const p = catalogoProductos.find((x) => x.codigo === cod);
      const nom = (el('arca-item-desc')?.value || '').trim() || p?.nombre || '';
      const cant = Number(el('arca-item-cant')?.value || 0);
      const precio = Number(el('arca-item-precio')?.value || 0);
      if (!nom || cant <= 0 || precio <= 0) {
        mostrarMsg('arca-emit-msg', 'Completá el producto/concepto, cantidad y precio mayor a 0.', 'error');
        return;
      }
      arcaItemsEmitir.push({ codigo: cod || 'ITEM', nombre: nom, cantidad: cant, precio_unitario: precio });
      if (el('arca-item-cant')) el('arca-item-cant').value = '1';
      if (el('arca-item-desc')) el('arca-item-desc').value = '';
      if (el('arca-sel-prod')) el('arca-sel-prod').value = '';
      mostrarMsg('arca-emit-msg', '');
      renderizarItemsArca();
    });
  }

  if (el('arca-btn-limpiar')) {
    el('arca-btn-limpiar').addEventListener('click', () => {
      arcaItemsEmitir = [];
      arcaVentaDxnOrigen = '';
      if (el('arca-f-cliente')) el('arca-f-cliente').value = '';
      if (el('arca-f-doc-nro')) el('arca-f-doc-nro').value = '';
      if (el('arca-f-wa')) el('arca-f-wa').value = '';
      if (el('arca-f-obs')) el('arca-f-obs').value = '';
      if (el('arca-cae-ok')) el('arca-cae-ok').hidden = true;
      mostrarMsg('arca-emit-msg', '');
      renderizarItemsArca();
    });
  }

  if (el('arca-btn-emitir')) {
    el('arca-btn-emitir').addEventListener('click', async () => {
      if (!arcaItemsEmitir.length) {
        mostrarMsg('arca-emit-msg', 'Agregá al menos un producto o concepto.', 'error');
        return;
      }
      const env = arcaEstadoCache?.config?.entorno || 'prod';
      const tipoSel = el('arca-f-tipo');
      const tipoNom = tipoSel?.options?.[tipoSel.selectedIndex]?.text || 'Factura';
      const total = arcaItemsEmitir.reduce((a, i) => a + i.cantidad * i.precio_unitario, 0);
      if (env === 'prod') {
        const ok = confirm(`¿Confirmás emitir ${tipoNom} REAL en ARCA (Producción) por ${fmtArs(total)}?`);
        if (!ok) return;
      }
      const btn = el('arca-btn-emitir');
      btn.disabled = true;
      if (el('arca-cae-ok')) el('arca-cae-ok').hidden = true;
      mostrarMsg('arca-emit-msg', 'Solicitando CAE oficial a ARCA…', 'info');
      try {
        const r = await fetch('/api/arca/emitir', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cbte_tipo: Number(el('arca-f-tipo').value),
            fecha: el('arca-f-fecha').value || hoyIsoLocal(),
            cond_iva_receptor: Number(el('arca-f-cond-iva').value),
            doc_tipo: Number(el('arca-f-doc-tipo').value),
            doc_nro: (el('arca-f-doc-nro').value || '').trim(),
            cliente_nombre: (el('arca-f-cliente').value || '').trim() || 'Consumidor Final',
            whatsapp: (el('arca-f-wa').value || '').trim(),
            observaciones: (el('arca-f-obs').value || '').trim(),
            cbte_asoc_nro: Number(el('arca-f-asoc-nro')?.value || 0),
            venta_dxn_num: arcaVentaDxnOrigen,
            items: arcaItemsEmitir,
          }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) throw new Error(d.detail || d.error || 'ARCA no autorizó la factura.');
        mostrarMsg('arca-emit-msg', '');
        const box = el('arca-cae-ok');
        if (box) {
          const waTel = normalizarWhatsappAr(el('arca-f-wa')?.value || '');
          const waTxt = encodeURIComponent(`Hola ${d.cliente_nombre}! Te envío tu *${d.tipo_nombre} N° ${d.numero_formateado}* por *${fmtArs(d.imp_total)}* (CAE ${d.cae}).`);
          const waHref = waTel ? `https://wa.me/${waTel}?text=${waTxt}` : `https://wa.me/?text=${waTxt}`;
          box.innerHTML = `
            <div>
              <strong style="font-size:15px;">¡${escaparHtml(d.tipo_nombre)} ${escaparHtml(d.numero_formateado)} autorizada por ARCA!</strong>
              <div style="font-size:12.5px;margin-top:3px;">CAE: <strong>${escaparHtml(d.cae)}</strong> · Vencimiento CAE: <strong>${escaparHtml(fmtFechaArg(d.cae_vto))}</strong> · Total: <strong>${fmtArs(d.imp_total)}</strong></div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <a href="${urlPdfFacturaArca(d.id)}" target="_blank" rel="noopener" class="btn-primario" style="text-decoration:none;padding:9px 14px;">Descargar / Imprimir PDF oficial (QR)</a>
              <a href="${waHref}" target="_blank" rel="noopener" class="btn-wa" style="text-decoration:none;">Enviar por WhatsApp</a>
            </div>
          `;
          box.hidden = false;
        }
        arcaItemsEmitir = [];
        arcaVentaDxnOrigen = '';
        renderizarItemsArca();
        actualizarProximoNumeroArca(Number(el('arca-f-tipo')?.value || 6));
        cargarHistorialFacturasArca();
      } catch (err) {
        mostrarMsg('arca-emit-msg', err?.message || String(err), 'error');
      } finally {
        btn.disabled = false;
      }
    });
  }

  // Configuración ARCA + Subida de Certificado (.crt) + Renovación CSR + Prueba de conexión
  if (el('arca-cfg-form')) {
    el('arca-cfg-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      mostrarMsg('arca-cfg-msg', 'Guardando datos fiscales…', 'info');
      try {
        const r = await fetch('/api/arca/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cuit: el('arca-cfg-cuit').value,
            razon_social: el('arca-cfg-razon').value,
            condicion_iva: el('arca-cfg-iva').value,
            punto_venta: Number(el('arca-cfg-pv').value),
            domicilio: el('arca-cfg-dom').value,
            ingresos_brutos: el('arca-cfg-iibb').value,
            inicio_actividades: el('arca-cfg-inicio').value,
            entorno: el('arca-cfg-env').value,
            alias: el('arca-cfg-alias').value,
          }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) throw new Error(d.detail || 'Error guardando configuración.');
        mostrarMsg('arca-cfg-msg', 'Datos fiscales guardados correctamente.', 'ok');
        await cargarModuloArca(false);
      } catch (err) {
        mostrarMsg('arca-cfg-msg', err?.message || String(err), 'error');
      }
    });
  }

  if (el('arca-btn-subir-crt')) {
    el('arca-btn-subir-crt').addEventListener('click', async () => {
      const fCrt = el('arca-file-crt')?.files?.[0];
      const fKey = el('arca-file-key')?.files?.[0];
      if (!fCrt) {
        mostrarMsg('arca-cert-msg', 'Primero elegí el archivo .crt que descargaste de ARCA.', 'error');
        return;
      }
      const btn = el('arca-btn-subir-crt');
      btn.disabled = true;
      mostrarMsg('arca-cert-msg', 'Validando certificado contra tu clave privada…', 'info');
      try {
        const cert_b64 = await archivoABase64(fCrt);
        const key_b64 = fKey ? await archivoABase64(fKey) : '';
        const r = await fetch('/api/arca/certificado', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cert_b64, key_b64, entorno: el('arca-cfg-env')?.value || '' }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) throw new Error(d.detail || 'No se pudo instalar el certificado.');
        if (el('arca-file-crt')) el('arca-file-crt').value = '';
        if (el('arca-file-key')) el('arca-file-key').value = '';
        mostrarMsg('arca-cert-msg', '¡Certificado cargado y validado! ' + (d.certificado?.mensaje || ''), 'ok');
        await cargarModuloArca(false);
      } catch (err) {
        mostrarMsg('arca-cert-msg', err?.message || String(err), 'error');
      } finally {
        btn.disabled = false;
      }
    });
  }

  const descargarCsrArca = async (forzarNuevaClave) => {
    if (forzarNuevaClave) {
      const ok = confirm('Esto genera una clave nueva en espera y un nuevo archivo .csr para renovar el certificado en ARCA. Tu certificado actual sigue funcionando hasta que subas el nuevo .crt. ¿Continuar?');
      if (!ok) return;
    }
    mostrarMsg('arca-cert-msg', 'Generando pedido .csr…', 'info');
    try {
      const r = await fetch('/api/arca/csr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forzar_nueva_clave: forzarNuevaClave }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.detail || 'No se pudo generar el .csr.');
      descargarBlobArchivo(new Blob([d.csr_pem], { type: 'application/pkcs10' }), d.filename || 'pedido_arca.csr');
      mostrarMsg('arca-cert-msg', `Listo: se descargó ${d.filename}. Subilo en ARCA → Administración de Certificados Digitales y luego cargá aquí el .crt resultante.`, 'ok');
      await cargarModuloArca(false);
    } catch (err) {
      mostrarMsg('arca-cert-msg', err?.message || String(err), 'error');
    }
  };
  if (el('arca-btn-descargar-csr')) el('arca-btn-descargar-csr').addEventListener('click', () => descargarCsrArca(false));
  if (el('arca-btn-renovar-csr')) el('arca-btn-renovar-csr').addEventListener('click', () => descargarCsrArca(true));

  if (el('arca-btn-probar')) {
    el('arca-btn-probar').addEventListener('click', async () => {
      const btn = el('arca-btn-probar');
      const out = el('arca-probe-out');
      btn.disabled = true;
      mostrarMsg('arca-cert-msg', 'Conectando con ARCA (WSAA + WSFEv1 en solo lectura, sin emitir facturas)…', 'info');
      try {
        const r = await fetch('/api/arca/probar', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entorno: el('arca-cfg-env')?.value || '' }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d.ok) throw new Error(d.detail || 'ARCA devolvió error al probar conexión.');
        if (out) {
          out.hidden = false;
          out.textContent = JSON.stringify(d, null, 2);
        }
        mostrarMsg(
          'arca-cert-msg',
          d.punto_venta_habilitado_ws
            ? `¡Conexión oficial con ARCA exitosa! Token activo y Punto de Venta ${String(d.punto_venta_configurado).padStart(5, '0')} habilitado para Web Services.`
            : `Conexión WSAA OK, pero verificá el Punto de Venta ${String(d.punto_venta_configurado).padStart(5, '0')} en el detalle de abajo.`,
          d.punto_venta_habilitado_ws ? 'ok' : 'info'
        );
      } catch (err) {
        mostrarMsg('arca-cert-msg', err?.message || String(err), 'error');
      } finally {
        btn.disabled = false;
      }
    });
  }

  // Eventos de Contacto/Entrega en Ficha del Socio y Módulo Cotizaciones
  document.addEventListener('dxn-ficha-socio-abierta', (ev) => cargarContactoEnFichaSocio(ev.detail?.socio));
  if (el('soc-btn-guardar-contacto')) el('soc-btn-guardar-contacto').addEventListener('click', guardarContactoDesdeFichaSocio);
  if (el('soc-btn-cotizar')) el('soc-btn-cotizar').addEventListener('click', abrirCotizacionParaSocioActual);
  for (const id of ['soc-inp-wa', 'soc-inp-dir', 'soc-inp-maps']) {
    if (el(id)) el(id).addEventListener('input', actualizarBotonesLinksSocioModal);
  }

  if (el('cot-sel-prod')) {
    el('cot-sel-prod').addEventListener('change', () => {
      const p = catalogoProductos.find((x) => x.codigo === el('cot-sel-prod').value);
      if (p && el('cot-precio-unit')) el('cot-precio-unit').value = String(Number(p.precio_unitario || 0));
    });
  }
  if (el('cot-socio-buscar')) {
    el('cot-socio-buscar').addEventListener('change', () => {
      const val = el('cot-socio-buscar').value.trim().toLowerCase();
      const s = cacheSociosCot.find((x) => x.codigo_socio.toLowerCase() === val || (x.nombre || '').toLowerCase() === val);
      if (s) {
        cotizacionSocioSel = s;
        if (el('cot-cliente-nombre')) el('cot-cliente-nombre').value = s.nombre || '';
        if (el('cot-whatsapp')) el('cot-whatsapp').value = s.whatsapp || s.telefono || '';
        if (el('cot-direccion')) el('cot-direccion').value = s.direccion_entrega || '';
        if (el('cot-maps-url')) el('cot-maps-url').value = s.ubicacion_maps_url || '';
        if (el('cot-wrap-sync-socio')) el('cot-wrap-sync-socio').hidden = false;
        renderizarCotizacionPreview();
      } else {
        cotizacionSocioSel = null;
        if (el('cot-wrap-sync-socio')) el('cot-wrap-sync-socio').hidden = true;
      }
    });
  }
  if (el('cot-btn-add-item')) {
    el('cot-btn-add-item').addEventListener('click', () => {
      const cod = el('cot-sel-prod')?.value;
      const cant = Number(el('cot-cant')?.value || 0);
      const precio = Number(el('cot-precio-unit')?.value || 0);
      if (!cod || cant <= 0) {
        mostrarMsg('cot-msg', 'Elegí un producto y una cantidad mayor a 0.', 'error');
        return;
      }
      const p = catalogoProductos.find((x) => x.codigo === cod);
      if (!p) return;
      const ex = cotizacionItems.find((i) => i.producto_codigo === cod && i.precio_unitario === precio);
      if (ex) ex.cantidad += cant;
      else {
        cotizacionItems.push({
          producto_codigo: p.codigo,
          producto_nombre: p.nombre,
          cantidad: cant,
          precio_unitario: precio >= 0 ? precio : Number(p.precio_unitario || 0),
          pv_unitario: Number(p.pv_unitario || 0),
          sv_unitario: Number(p.sv_unitario || 0),
        });
      }
      if (el('cot-cant')) el('cot-cant').value = '1';
      mostrarMsg('cot-msg', '');
      renderizarItemsCotizacion();
      buscadoresProductoActivos.get('cot-sel-prod')?.limpiar(true);
    });
  }
  for (const id of ['cot-cliente-nombre', 'cot-whatsapp', 'cot-direccion', 'cot-maps-url', 'cot-fecha', 'cot-valida-hasta', 'cot-medio-pago', 'cot-descuento', 'cot-obs']) {
    const f = el(id);
    if (f) f.addEventListener('input', renderizarCotizacionPreview);
    if (f) f.addEventListener('change', renderizarCotizacionPreview);
  }
  if (el('cot-btn-guardar')) el('cot-btn-guardar').addEventListener('click', guardarCotizacionEnSupabase);
  if (el('cot-btn-nueva')) el('cot-btn-nueva').addEventListener('click', resetearFormularioCotizacion);
  if (el('cot-btn-wa-img')) el('cot-btn-wa-img').addEventListener('click', () => exportarCotizacionImagen({ descargar: true, copiar: true, abrirWhatsapp: true }));
  if (el('cot-btn-wa-pdf')) el('cot-btn-wa-pdf').addEventListener('click', () => exportarCotizacionPdf(true));
  if (el('cot-btn-dl-img')) el('cot-btn-dl-img').addEventListener('click', () => exportarCotizacionImagen({ descargar: true }));
  if (el('cot-btn-copy-img')) el('cot-btn-copy-img').addEventListener('click', () => exportarCotizacionImagen({ copiar: true }));
  if (el('cot-btn-dl-pdf')) el('cot-btn-dl-pdf').addEventListener('click', () => exportarCotizacionPdf(false));
  if (el('cot-fil-estado')) el('cot-fil-estado').addEventListener('change', renderizarHistorialCotizaciones);
  if (el('cot-fil-buscar')) el('cot-fil-buscar').addEventListener('input', renderizarHistorialCotizaciones);
  if (el('cot-btn-refrescar')) el('cot-btn-refrescar').addEventListener('click', cargarHistorialCotizaciones);

  // Eventos del módulo Caja y Gastos
  const bIng = el('caja-btn-nuevo-ing');
  const bGas = el('caja-btn-nuevo-gas');
  const bTrf = el('caja-btn-nuevo-trf');
  const bPlan = el('caja-btn-plan');
  const bCajaAct = el('caja-btn-actualizar');
  const fCaja = el('caja-form-card');
  const bCajaCerrar = el('caja-form-cerrar');
  const sCajaCta = el('caja-f-cuenta');
  const bTraerV = el('caja-btn-traer-ventas');
  if (bIng) bIng.addEventListener('click', () => abrirFormularioCaja('ingreso'));
  if (bGas) bGas.addEventListener('click', () => abrirFormularioCaja('egreso'));
  if (bTrf) bTrf.addEventListener('click', () => abrirFormularioCaja('transferencia'));
  if (bPlan) bPlan.addEventListener('click', abrirModalPlanCuentas);
  if (bCajaAct) bCajaAct.addEventListener('click', () => cargarCajaYGastos(true));
  if (bCajaCerrar && fCaja) bCajaCerrar.addEventListener('click', () => { fCaja.hidden = true; });
  if (fCaja) fCaja.addEventListener('submit', guardarMovimientoCajaSubmit);
  if (sCajaCta) sCajaCta.addEventListener('change', autoSugerirCajaSegunCuenta);
  if (bTraerV) bTraerV.addEventListener('click', traerVentasDxnDelDiaACaja);

  for (const p of ['hoy', '7d', 'mes', 'todo']) {
    const bp = el(`caja-per-${p}`);
    if (bp) bp.addEventListener('click', () => { cajaPeriodoActual = p; cargarCajaYGastos(true); });
  }
  if (el('caja-fil-caja')) el('caja-fil-caja').addEventListener('change', renderizarTablaMovimientosCaja);
  if (el('caja-fil-tipo')) el('caja-fil-tipo').addEventListener('change', renderizarTablaMovimientosCaja);
  if (el('caja-fil-buscar')) el('caja-fil-buscar').addEventListener('input', renderizarTablaMovimientosCaja);

  const mpc = el('modal-plan-cuentas');
  if (el('mpc-cerrar') && mpc) el('mpc-cerrar').addEventListener('click', () => { mpc.hidden = true; });
  if (mpc) mpc.addEventListener('click', (e) => { if (e.target === mpc) mpc.hidden = true; });
  if (el('mpc-form')) {
    el('mpc-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!usuarioActual?.esAdmin) {
        mostrarMsg('mpc-msg', 'Solo el administrador puede agregar cuentas nuevas.', 'error');
        return;
      }
      const nombre = (el('mpc-nombre').value || '').trim();
      const tipo = el('mpc-tipo').value;
      if (!nombre) return;
      const slug = nombre.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '').toUpperCase().slice(0, 8);
      const codigo = `${tipo === 'ingreso' ? 'ING' : 'GAS'}-${slug || 'CTA'}-${String(Date.now()).slice(-3)}`;
      try {
        const sb = await obtenerSupabase();
        const { error } = await sb.from('plan_cuentas').insert({ codigo, nombre, tipo, orden: tipo === 'ingreso' ? 8 : 30 });
        if (error) throw error;
        el('mpc-nombre').value = '';
        await cargarCajaYGastos(true);
        renderizarModalPlanCuentas();
        mostrarMsg('mpc-msg', `Cuenta "${nombre}" agregada.`, 'ok');
      } catch (err) {
        mostrarMsg('mpc-msg', err?.message || String(err), 'error');
      }
    });
  }

  const msi = el('modal-saldo-inicial');
  if (el('msi-cerrar') && msi) el('msi-cerrar').addEventListener('click', () => { msi.hidden = true; });
  if (msi) msi.addEventListener('click', (e) => { if (e.target === msi) msi.hidden = true; });
  if (el('msi-form')) {
    el('msi-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const id = el('msi-caja-id').value;
      const valor = Number(el('msi-valor').value || 0);
      try {
        const sb = await obtenerSupabase();
        const { error } = await sb.from('cajas').update({ saldo_inicial: valor }).eq('id', id);
        if (error) throw error;
        msi.hidden = true;
        await cargarCajaYGastos(true);
        mostrarMsg('caja-msg', 'Saldo inicial actualizado.', 'ok');
      } catch (err) {
        mostrarMsg('msi-msg', err?.message || String(err), 'error');
      }
    });
  }

  document.addEventListener('dxn-modulo-cambiado', (ev) => {
    const mod = ev.detail?.modulo;
    if (mod === 'Dashboard') cargarDashboard(dashboardPeriodoActual);
    else if (mod === 'Facturación ARCA') cargarModuloArca();
    else if (mod === 'Cotizaciones') cargarCotizacionesModulo();
    else if (mod === 'Caja y Gastos') cargarCajaYGastos();
    else if (mod === 'Stock') cargarStockDesdeSupabase();
    else if (mod === 'Ventas') cargarVentasDesdeSupabase();
    else if (mod === 'IOC') cargarIocDesdeSupabase();
    else if (mod === 'Socios') cargarSociosDesdeSupabase();
    else if (mod === 'Pedidos (Cola)') recargarVistaActualDesdeSupabase(false);
    else if (mod === 'Equipo') recargarVistaActualDesdeSupabase(false);
  });

  montarBuscadorProducto('ped-producto', {
    placeholder: 'Escribí código o nombre del producto… (ej. café, spirulina, FB274)',
    nextFocusId: 'ped-cantidad',
  });
  montarBuscadorProducto('cot-sel-prod', {
    placeholder: 'Escribí código o nombre del producto DXN…',
    nextFocusId: 'cot-cant',
  });
  if (el('ped-cantidad')) {
    el('ped-cantidad').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        el('btn-ped-agregar')?.click();
      }
    });
  }
  aplicarModoSandbox();
  cargarBadgeVersion();
  renderizarItemsBorrador();
  refrescarEstadoEquipoUI();
}
