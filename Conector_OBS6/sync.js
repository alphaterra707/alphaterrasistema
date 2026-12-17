const OBS = 'https://obs6.dxn2u.com';
const OBS_ENTRY_URL = OBS + '/obs/';

const informes = {
  inventario: ['/obs/scenters/sc_sb_rpt_dsp.php', /código de producto/i.source],
  cash: ['/obs/scenters/rpt_prd_fltr.php', /fecha de transacción|código de producto/i.source],
  resumen: ['/obs/scenters/sc_cb_rpt_prd_fltr.php', /fecha de transacción/i.source],
  ordenesVenta: ['/obs/scenters/list_so_sc.php', /orden|sales order/i.source],
  ordenesCompra: ['/obs/scenters/sc_purch_fltr.php', /orden|order/i.source],
  rr: ['/obs/scenters/sc_rr.php', /recepci|receiv|transacci/i.source],
  recepcion: ['/obs/scenters/rpt_rec_sum_product.php', /código de producto/i.source],
  socios: ['/obs/membership/mb_fnd_mbnew.php', /miembro|member/i.source],
  saldoIoc: ['/obs/ioc/ioc_balsum_sc.php', /saldo|balance|pin/i.source],
  transaccionIoc: ['/obs/scenters/scioc_list_new.php', /transacci|transaction|pin/i.source],
};

function esOrigenLocalValido(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return (
      u.protocol === 'http:' &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1') &&
      u.port === '5000'
    );
  } catch {
    return false;
  }
}

async function inyectarEnPestanasLocales() {
  try {
    const tabs = await chrome.tabs.query({
      url: ['http://localhost/*', 'http://127.0.0.1/*'],
    });
    for (const tab of tabs) {
      if (!tab.id || !esOrigenLocalValido(tab.url)) continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['local.js'],
        });
      } catch (err) {
        console.warn('[Conector OBS6] No se pudo inyectar en pestaña local', tab.id, err?.message || err);
      }
    }
  } catch (err) {
    console.warn('[Conector OBS6] Error buscando pestañas locales:', err?.message || err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  console.info('[Conector OBS6] Extensión instalada/actualizada.');
  inyectarEnPestanasLocales();
});

chrome.runtime.onStartup.addListener(() => {
  inyectarEnPestanasLocales();
});

// ===========================================================================
// FUNCIONES AUTOCONTENIDAS INYECTADAS EN OBS6 (NO DEPENDER DE HELPERS EXTERNOS)
// ===========================================================================

function captarCaptchaEnPagina(srcAnterior) {
  const frame = document.querySelector('frame[name="mexico"]');
  const d = frame?.contentDocument ?? document;
  if (!d) {
    return { esperando: true, motivo: 'El marco principal de DXN todavía no está disponible.' };
  }

  const tieneLogout = Array.from(d.links || []).some((a) => a.pathname === '/obs/logout.php');
  if (tieneLogout) {
    return { ok: true, yaIngresado: true };
  }

  if (d.readyState === 'loading') {
    return { esperando: true, motivo: 'El formulario de DXN todavía está cargando.' };
  }

  const img = d.querySelector('#ketchup');
  if (!img) {
    const ruta = d.location?.pathname || location.pathname || '(desconocida)';
    return {
      esperando: true,
      motivo: 'Aún no se encontró la imagen CAPTCHA (#ketchup) en ' + ruta + '.',
    };
  }

  if (srcAnterior && img.src === srcAnterior) {
    return {
      esperando: true,
      motivo: 'Esperando que DXN actualice la URL de la imagen #ketchup…',
    };
  }

  // No usar img.decode(): en pestañas en segundo plano (active: false),
  // Chromium puede suspender la decodificación de compositor indefinidamente.
  // Cuando complete === true y naturalWidth/naturalHeight > 0, drawImage funciona síncronamente.
  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
    return {
      esperando: true,
      motivo:
        'La imagen #ketchup todavía está descargando ' +
        `(complete=${img.complete}, ${img.naturalWidth}x${img.naturalHeight}).`,
    };
  }

  const canvas = d.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { errorFatal: 'No se pudo obtener el contexto 2D de canvas para copiar #ketchup.' };
  }

  try {
    ctx.drawImage(img, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');
    if (!dataUrl || !dataUrl.startsWith('data:image/png;base64,') || dataUrl.length < 100) {
      return { errorFatal: 'Canvas devolvió una captura PNG vacía o inválida para #ketchup.' };
    }
    const formOk = Boolean(
      d.querySelector('#username') &&
        d.querySelector('#password') &&
        d.querySelector('#uid') &&
        d.querySelector('#login-button')
    );
    return {
      ok: true,
      captcha: dataUrl,
      width: img.naturalWidth,
      height: img.naturalHeight,
      src: img.src,
      formOk,
    };
  } catch (err) {
    return {
      errorFatal: 'Canvas falló al convertir #ketchup a PNG: ' + (err?.message || String(err)),
    };
  }
}

async function consultarEnObs() {
  if (location.origin !== 'https://obs6.dxn2u.com') throw new Error('Sitio incorrecto.');
  const marco = document.querySelector('frame[name="mexico"]');
  const anterior = marco?.contentDocument ?? document;
  if (!anterior) return { error: 'Abrí OBS6 e iniciá sesión.' };
  const boton = anterior.querySelector('#btnOK');
  if (
    !anterior.location.pathname.endsWith('/scenters/sc_sb_rpt_dsp.php') ||
    !boton ||
    boton.disabled ||
    !anterior.querySelector('#kolaps')
  ) {
    return {
      error: 'Dejá abierto el Informe del inventario del centro de servicio en la pestaña DXN.',
    };
  }

  const inicio = performance.now();
  boton.click();
  while (performance.now() - inicio < 25000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const doc = marco ? marco.contentDocument : document;
    if (!doc || (marco && doc === anterior) || doc.readyState === 'loading') continue;
    const tabla = doc.querySelector('#kolaps');
    const periodo = doc.body?.innerText.match(/Periodo\s*:\s*\[([^\]]+)\]/i)?.[1]?.trim();
    if (!tabla || !periodo || !/\d/.test(periodo)) {
      if (doc.location.pathname.endsWith('/login.php')) {
        return { error: 'Iniciá sesión otra vez en DXN.' };
      }
      continue;
    }
    const filas = Array.from(tabla.rows)
      .slice(1)
      .map((fila) => Array.from(fila.cells, (celda) => celda.innerText.trim()))
      .filter((fila) => fila.length === 12 && fila[0] && fila[1]);
    if (!filas.length) return { error: 'DXN devolvió el informe sin productos.' };
    return { periodo, filas, dxnMs: performance.now() - inicio };
  }
  return { error: 'No llegó un informe nuevo de DXN en 25 segundos.' };
}

async function abrirEnObs(ruta) {
  const marco = document.querySelector('frame[name="mexico"]');
  const doc = marco?.contentDocument ?? document;
  if (!doc || doc.location.pathname.endsWith('/login.php')) return false;
  if (doc.location.pathname === ruta) return true;
  const enlace = (pagina, destino) => Array.from(pagina.links).find((a) => a.pathname === destino);
  const directo = enlace(doc, ruta);
  if (directo) {
    directo.click();
    return true;
  }
  const menu = enlace(doc, '/obs/member/menu.php');
  if (!menu) return false;
  menu.click();
  const inicio = performance.now();
  while (performance.now() - inicio < 7000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const siguiente = marco ? marco.contentDocument : document;
    const boton = siguiente && enlace(siguiente, ruta);
    if (boton) {
      boton.click();
      return true;
    }
  }
  return false;
}

function leerResultado(patron) {
  const doc = document.querySelector('frame[name="mexico"]')?.contentDocument ?? document;
  if (!doc || doc.location.pathname.endsWith('/login.php')) {
    return { error: 'Iniciá sesión en OBS6.' };
  }
  const texto = new RegExp(patron, 'i');
  const tablas = Array.from(doc.querySelectorAll('table')).filter(
    (t) => t.getClientRects().length && !t.querySelector('table, input, select')
  );
  const resultados = [];
  for (const tabla of tablas) {
    const filas = Array.from(tabla.rows).map((fila) =>
      Array.from(fila.cells, (c) => c.innerText.trim())
    );
    const indice = filas.findIndex((fila) => fila.length >= 3 && texto.test(fila.join(' ')));
    if (indice < 0) continue;
    const columnas = filas[indice];
    const datos = filas
      .slice(indice + 1)
      .filter((fila) => fila.length === columnas.length && fila[0] && fila[1]);
    resultados.push({ columnas, filas: datos });
  }
  return (
    resultados.sort((a, b) => b.filas.length - a.filas.length)[0] || {
      error: 'No encontré una tabla de resultados. Ejecutá primero la consulta en OBS6.',
    }
  );
}

// ===========================================================================
// PUENTE DE LOGIN Y CAPTCHA
// ===========================================================================

async function buscarOCrearPestanaObs(crearSiFalta) {
  const tabs = await chrome.tabs.query({ url: OBS + '/*' });
  const saved = await chrome.storage.session.get('loginTabId');
  let tab =
    tabs.find((t) => t.id === saved.loginTabId) ||
    tabs.find((t) => t.url === OBS_ENTRY_URL || t.url?.startsWith(OBS + '/obs/'));

  if (!tab && crearSiFalta) {
    tab = await chrome.tabs.create({ url: OBS_ENTRY_URL, active: false });
  }

  if (tab) {
    await chrome.storage.session.set({ loginTabId: tab.id });
  }
  return tab || null;
}

async function prepararCaptcha(tabId, srcAnterior = '') {
  const hasta = Date.now() + 18000;
  let ultimoMotivo = 'Tiempo de espera agotado al leer #ketchup en DXN OBS6.';

  while (Date.now() < hasta) {
    let tabInfo;
    try {
      tabInfo = await chrome.tabs.get(tabId);
    } catch {
      const msg = 'La pestaña de DXN OBS6 se cerró antes de completar la captura del CAPTCHA.';
      console.error('[Conector OBS6]', msg);
      return { ok: false, error: msg };
    }

    if (tabInfo.url && tabInfo.url.startsWith('chrome-error://')) {
      const msg =
        'No se pudo abrir https://obs6.dxn2u.com/obs/ (error de red o portal no disponible).';
      console.error('[Conector OBS6]', msg);
      return { ok: false, error: msg };
    }

    if (tabInfo.url && tabInfo.url.startsWith(OBS)) {
      try {
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId },
          func: captarCaptchaEnPagina,
          args: [srcAnterior],
        });

        if (result?.errorFatal) {
          console.error('[Conector OBS6] Error fatal CAPTCHA:', result.errorFatal);
          return { ok: false, error: result.errorFatal };
        }
        if (result?.ok) {
          return result;
        }
        if (result?.motivo) {
          ultimoMotivo = result.motivo;
        }
      } catch (err) {
        ultimoMotivo = 'executeScript falló en OBS6: ' + (err?.message || String(err));
        console.error('[Conector OBS6]', ultimoMotivo);
      }
    } else {
      ultimoMotivo = 'Esperando que cargue https://obs6.dxn2u.com/obs/…';
    }

    await new Promise((r) => setTimeout(r, 300));
  }

  console.error('[Conector OBS6] Timeout preparando CAPTCHA:', ultimoMotivo);
  return { ok: false, error: ultimoMotivo };
}

async function manejarLogin(m, sender) {
  if (!esOrigenLocalValido(sender.url)) {
    return { ok: false, error: 'Abrí la pantalla local en http://localhost:5000/.' };
  }

  if (m.accion === 'preparar-login') {
    const tab = await buscarOCrearPestanaObs(true);
    if (!tab?.id) {
      return { ok: false, error: 'No se pudo abrir la pestaña oficial de DXN OBS6.' };
    }
    return prepararCaptcha(tab.id, '');
  }

  if (m.accion === 'verificar-sesion') {
    const tab = await buscarOCrearPestanaObs(false);
    if (!tab?.id) {
      return { ok: true, ingresado: false };
    }
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const d = document.querySelector('frame[name="mexico"]')?.contentDocument ?? document;
          const ingresado = Array.from(d?.links || []).some((a) => a.pathname === '/obs/logout.php');
          return { ok: true, ingresado };
        },
      });
      return result || { ok: true, ingresado: false };
    } catch (err) {
      console.error('[Conector OBS6] Error verificando sesión:', err?.message || err);
      return { ok: false, error: 'No se pudo verificar la sesión en OBS6: ' + (err?.message || err) };
    }
  }

  const tab = await buscarOCrearPestanaObs(false);
  if (!tab?.id) {
    return {
      ok: false,
      error: 'No se encontró la pestaña oficial de DXN OBS6. Pulsá ↻ para volver a abrirla.',
    };
  }

  if (m.accion === 'campo-login') {
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (campo, valor) => {
          const d = document.querySelector('frame[name="mexico"]')?.contentDocument ?? document;
          const selector = { usuario: '#username', clave: '#password', captcha: '#uid' }[campo];
          const el = selector ? d?.querySelector(selector) : null;
          if (!el) return { ok: false, error: 'No se encontró el campo ' + selector + ' en DXN.' };
          el.value = valor;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true };
        },
        args: [m.campo, m.valor],
      });
      return result || { ok: false, error: 'No se pudo actualizar el campo en DXN.' };
    } catch (err) {
      console.error('[Conector OBS6] Error en campo-login:', err?.message || err);
      return { ok: false, error: err?.message || String(err) };
    }
  }

  if (m.accion === 'refrescar-captcha') {
    let srcAnterior = '';
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const d = document.querySelector('frame[name="mexico"]')?.contentDocument ?? document;
          const img = d?.querySelector('#ketchup');
          const btn = d?.querySelector('#reload-captcha');
          if (!btn) {
            return {
              ok: false,
              error: 'No se encontró el botón #reload-captcha en el formulario de DXN.',
            };
          }
          const prev = img?.src || '';
          btn.click();
          return { ok: true, prevSrc: prev };
        },
      });
      if (!result?.ok) {
        return { ok: false, error: result?.error || 'No se pudo refrescar el CAPTCHA en DXN.' };
      }
      srcAnterior = result.prevSrc || '';
    } catch (err) {
      console.error('[Conector OBS6] Error en refrescar-captcha:', err?.message || err);
      return { ok: false, error: 'Error al solicitar nuevo CAPTCHA: ' + (err?.message || err) };
    }
    return prepararCaptcha(tab.id, srcAnterior);
  }

  if (m.accion === 'enviar-login') {
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (usuario, clave, captcha) => {
          const d = document.querySelector('frame[name="mexico"]')?.contentDocument ?? document;
          const u = d?.querySelector('#username');
          const p = d?.querySelector('#password');
          const c = d?.querySelector('#uid');
          const btn = d?.querySelector('#login-button');
          if (!u || !p || !c || !btn) {
            return {
              ok: false,
              error: 'No se encontraron los controles del formulario oficial de DXN.',
            };
          }
          for (const [el, val] of [
            [u, usuario],
            [p, clave],
            [c, captcha],
          ]) {
            el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const prevSrc = d.querySelector('#ketchup')?.src || '';
          try {
            d.defaultView?.sessionStorage.setItem('__dxn_local_login_pending', '1');
          } catch {}
          btn.click();
          return { ok: true, prevSrc };
        },
        args: [m.usuario ?? '', m.clave ?? '', m.captcha ?? ''],
      });
      return result || { ok: false, error: 'No se pudo pulsar el botón de ingreso de DXN.' };
    } catch (err) {
      console.error('[Conector OBS6] Error en enviar-login:', err?.message || err);
      return { ok: false, error: 'Error al enviar el formulario a DXN: ' + (err?.message || err) };
    }
  }

  if (m.accion === 'estado-login') {
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: (prevSrc) => {
          const d = document.querySelector('frame[name="mexico"]')?.contentDocument ?? document;
          if (!d || d.readyState === 'loading') return { ok: true, ingresado: false };
          const ingresado = Array.from(d.links || []).some((a) => a.pathname === '/obs/logout.php');
          const win = d.defaultView || window;
          const msgParam = new URLSearchParams(d.location?.search || '').get('msg') || '';
          const errorDxn = (
            win.__dxnLastLoginAlert ||
            win.loginMessage ||
            msgParam ||
            ''
          ).trim();
          const curSrc = d.querySelector('#ketchup')?.src || '';
          const captchaCambio = Boolean(prevSrc && curSrc && curSrc !== prevSrc);
          return {
            ok: true,
            ingresado,
            errorDxn,
            captchaCambio,
            pathname: d.location?.pathname || '',
          };
        },
        args: [m.prevSrc || ''],
      });
      return result || { ok: true, ingresado: false };
    } catch {
      // Durante la navegación del POST el frame puede estar recargando temporalmente.
      return { ok: true, ingresado: false };
    }
  }

  return { ok: false, error: 'Acción de login desconocida.' };
}

// ===========================================================================
// MÓDULOS DEL PANEL (STOCK, VENTAS, COMPRAS, SOCIOS, IOC)
// ===========================================================================

async function ejecutar(mensaje, sender) {
  if (!esOrigenLocalValido(sender.url)) {
    throw new Error('Abrí la pantalla local en http://localhost:5000/.');
  }
  const cfg = Object.hasOwn(informes, mensaje.id) && informes[mensaje.id];
  if (!cfg) throw new Error('Informe desconocido.');
  const [ruta, patron] = cfg;
  const inicio = performance.now();
  const tabs = await chrome.tabs.query({ url: OBS + '/obs/*' });
  if (tabs.length !== 1) {
    throw new Error('Dejá abierta una sola pestaña de OBS6 en este navegador.');
  }
  const tabId = tabs[0].id;

  async function enObs(func, args = []) {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
    return result;
  }

  if (mensaje.accion === 'abrir') {
    if (!(await enObs(abrirEnObs, [ruta]))) {
      throw new Error('Abrí el menú de OBS6 e iniciá sesión.');
    }
    await chrome.tabs.update(tabId, { active: true });
    return {
      ok: true,
      mensaje: 'Ejecutá el informe en OBS6 y volvé a esta pantalla para leer el resultado.',
    };
  }

  if (mensaje.accion !== 'leer') throw new Error('Acción desconocida.');

  const esStock = mensaje.id === 'inventario';
  if (!esStock) {
    const actual = await enObs(
      () =>
        (document.querySelector('frame[name="mexico"]')?.contentDocument ?? document)?.location
          .pathname
    );
    const rutasExtra = {
      cash: /rpt_prd|rpt_trx|cash_bill/i,
      ordenesCompra: /sc_purch/i,
      recepcion: /rpt_rec_sum_product/i,
      socios: /mb_fnd_mb/i,
    };
    const anterior = await chrome.storage.session.get('ultimoInforme');
    if (
      actual !== ruta &&
      !(anterior.ultimoInforme === mensaje.id && actual && rutasExtra[mensaje.id]?.test(actual))
    ) {
      throw new Error(
        'Abrí este informe desde la pantalla local y ejecutalo en DXN antes de leer el resultado.'
      );
    }
  }

  const resultado = esStock ? await enObs(consultarEnObs) : await enObs(leerResultado, [patron]);
  if (!resultado || resultado.error) throw new Error(resultado?.error || 'DXN no devolvió datos.');
  const columnas = resultado.columnas || [
    'Código',
    'Producto',
    'Apertura',
    'Recepción',
    'Factura',
    'Cash Bill',
    'Recibo cliente',
    'Ajuste',
    'IOC',
    'DSP',
    'Cierre',
    'Valor inventario',
  ];
  return { ok: true, ...resultado, columnas, ms: performance.now() - inicio };
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  const accionesLogin = [
    'preparar-login',
    'campo-login',
    'enviar-login',
    'estado-login',
    'refrescar-captcha',
    'verificar-sesion',
  ];
  if (accionesLogin.includes(m.accion)) {
    manejarLogin(m, sender).then(reply, (e) => {
      console.error('[Conector OBS6] Error no controlado en login:', e?.message || e);
      reply({ ok: false, error: e?.message || String(e) });
    });
    return true;
  }

  ejecutar(m, sender).then(
    async (r) => {
      if (m.accion === 'abrir') await chrome.storage.session.set({ ultimoInforme: m.id });
      reply(r);
    },
    (e) => {
      console.error('[Conector OBS6] Error en módulo:', e?.message || e);
      reply({ ok: false, error: e?.message || String(e) });
    }
  );
  return true;
});
