(() => {
  const esLocalhost5000 =
    (location.hostname === 'localhost' || location.hostname === '127.0.0.1') &&
    location.port === '5000';

  if (!esLocalhost5000) return;
  if (window.__dxnLocalConectorMounted) return;
  window.__dxnLocalConectorMounted = true;

  const VERSION = chrome.runtime.getManifest?.().version || '2.0.0';
  const PING_URL = `${location.origin}/api/extension/ping`;
  let estadoActual = {
    version: VERSION,
    estado: 'conectada',
    captcha_listo: false,
    error: null,
  };

  function emitirEstadoDom(extra = {}) {
    document.dispatchEvent(
      new CustomEvent('dxn-extension-estado', {
        detail: {
          conectada: true,
          version: VERSION,
          ...extra,
        },
      })
    );
  }

  async function latido() {
    try {
      const resp = await fetch(PING_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(estadoActual),
        cache: 'no-store',
      });
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        console.error('[Conector OBS6] Ping rechazado por servidor local:', resp.status, txt);
      }
    } catch (err) {
      console.error('[Conector OBS6] Error enviando heartbeat a localhost:', err);
    }
  }

  async function pedir(accion, extra = {}) {
    try {
      const respuesta = await chrome.runtime.sendMessage({ accion, ...extra });
      if (!respuesta) {
        throw new Error('El service worker de la extensión no devolvió respuesta.');
      }
      return respuesta;
    } catch (err) {
      const msg = err?.message || String(err);
      console.error('[Conector OBS6] Error de mensajería (' + accion + '):', msg);
      throw new Error(
        msg.includes('Extension context invalidated')
          ? 'La extensión fue recargada. Recargá esta página (F5) para reconectar.'
          : msg
      );
    }
  }

  console.info('[Conector OBS6] Content script activo en', location.href, 'v' + VERSION);
  latido();
  const intervaloLatido = setInterval(latido, 1500);
  window.addEventListener('beforeunload', () => clearInterval(intervaloLatido), { once: true });

  // =========================================================================
  // PANTALLA DE LOGIN (/)
  // =========================================================================
  if (location.pathname === '/') {
    const form = document.querySelector('#login');
    const mensaje = document.querySelector('#mensaje');
    const boton = document.querySelector('#ingresar');
    const imagen = document.querySelector('#captcha');
    const placeholder = document.querySelector('#captcha-placeholder');
    const botonRenovar = document.querySelector('#renovar');

    if (!form || !boton || !imagen) return;

    let listo = false;
    let imagenCargada = false;
    let ocupado = false;

    function mostrarSinImagen(textoPlaceholder) {
      imagenCargada = false;
      imagen.hidden = true;
      imagen.removeAttribute('src');
      if (placeholder) {
        placeholder.textContent = textoPlaceholder;
        placeholder.hidden = false;
      }
    }

    async function cargarImagenDataUrl(dataUrl) {
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
        throw new Error('La extensión no recibió una captura PNG válida del CAPTCHA.');
      }
      imagenCargada = false;
      imagen.hidden = true;
      await new Promise((resolve, reject) => {
        const onLoad = () => {
          limpiar();
          if (imagen.naturalWidth > 0 && imagen.naturalHeight > 0) {
            resolve();
          } else {
            reject(new Error('La captura PNG del CAPTCHA tiene dimensiones 0×0.'));
          }
        };
        const onError = () => {
          limpiar();
          reject(new Error('El navegador no pudo renderizar la captura PNG del CAPTCHA.'));
        };
        const limpiar = () => {
          imagen.removeEventListener('load', onLoad);
          imagen.removeEventListener('error', onError);
        };
        imagen.addEventListener('load', onLoad, { once: true });
        imagen.addEventListener('error', onError, { once: true });
        imagen.src = dataUrl;
      });
      imagenCargada = true;
      if (placeholder) placeholder.hidden = true;
      imagen.hidden = false;
    }

    function reportarFalloCaptcha(err) {
      const texto = err?.message || String(err);
      console.error('[Conector OBS6] Fallo CAPTCHA:', texto);
      listo = false;
      boton.disabled = true;
      mostrarSinImagen('Error CAPTCHA');
      mensaje.textContent = 'No se pudo obtener el CAPTCHA oficial de DXN. Pulsá ↻ para reintentar.';
      estadoActual = {
        version: VERSION,
        estado: 'error-captcha',
        captcha_listo: false,
        error: texto,
      };
      emitirEstadoDom({ captchaEstado: 'error', error: texto });
      latido();
    }

    function reportarCaptchaListo() {
      const dims = `${imagen.naturalWidth}×${imagen.naturalHeight}`;
      listo = true;
      boton.disabled = false;
      mensaje.textContent =
        `Captura CAPTCHA lista (${dims} px). Completá usuario, contraseña y los dígitos de la imagen.`;
      estadoActual = {
        version: VERSION,
        estado: 'captcha-listo',
        captcha_listo: true,
        error: null,
      };
      emitirEstadoDom({
        captchaEstado: 'ok',
        captchaTexto: `CAPTCHA: captura lista (${dims} px)`,
        error: null,
      });
      latido();
    }

    async function iniciar() {
      if (ocupado) return;
      ocupado = true;
      boton.disabled = true;
      if (botonRenovar) botonRenovar.disabled = true;
      mostrarSinImagen('Cargando…');
      mensaje.textContent = 'Extensión conectada. Abriendo login oficial de DXN y capturando CAPTCHA…';
      estadoActual = {
        version: VERSION,
        estado: 'cargando-captcha',
        captcha_listo: false,
        error: null,
      };
      emitirEstadoDom({ captchaEstado: 'cargando', error: null });
      latido();

      try {
        const r = await pedir('preparar-login');
        if (!r.ok) {
          throw new Error(r.error || 'No se pudo preparar el login oficial de DXN.');
        }
        if (r.yaIngresado) {
          mensaje.textContent = 'Ya existe una sesión activa en DXN OBS6. Abriendo panel local…';
          estadoActual = {
            version: VERSION,
            estado: 'sesion-activa',
            captcha_listo: false,
            error: null,
          };
          latido();
          setTimeout(() => location.replace('/panel'), 350);
          return;
        }
        await cargarImagenDataUrl(r.captcha);
        reportarCaptchaListo();
      } catch (err) {
        reportarFalloCaptcha(err);
      } finally {
        ocupado = false;
        if (botonRenovar) botonRenovar.disabled = false;
      }
    }

    async function renovarCaptcha() {
      if (ocupado) return;
      if (!listo || !imagenCargada) {
        await iniciar();
        return;
      }
      ocupado = true;
      boton.disabled = true;
      if (botonRenovar) botonRenovar.disabled = true;
      mostrarSinImagen('Actualizando…');
      mensaje.textContent = 'Solicitando un nuevo CAPTCHA oficial a DXN…';
      estadoActual = {
        version: VERSION,
        estado: 'renovando-captcha',
        captcha_listo: false,
        error: null,
      };
      emitirEstadoDom({ captchaEstado: 'cargando', error: null });
      latido();

      try {
        const r = await pedir('refrescar-captcha');
        if (!r.ok) {
          throw new Error(r.error || 'No se pudo actualizar el CAPTCHA de DXN.');
        }
        if (r.yaIngresado) {
          location.replace('/panel');
          return;
        }
        await cargarImagenDataUrl(r.captcha);
        form.elements.captcha.value = '';
        await pedir('campo-login', { campo: 'captcha', valor: '' }).catch(() => {});
        reportarCaptchaListo();
      } catch (err) {
        reportarFalloCaptcha(err);
      } finally {
        ocupado = false;
        if (botonRenovar) botonRenovar.disabled = false;
      }
    }

    for (const campo of ['usuario', 'clave', 'captcha']) {
      const sincronizarCampo = async () => {
        if (!listo) return;
        try {
          await pedir('campo-login', { campo, valor: form.elements[campo].value });
        } catch (err) {
          console.error('[Conector OBS6] Error sincronizando campo:', campo, err?.message || err);
        }
      };
      form.elements[campo].addEventListener('input', sincronizarCampo);
      form.elements[campo].addEventListener('change', sincronizarCampo);
    }

    if (botonRenovar) {
      botonRenovar.addEventListener('click', () => {
        renovarCaptcha();
      });
    }

    form.addEventListener('submit', async (evento) => {
      evento.preventDefault();
      if (!listo || ocupado) return;

      const usuario = form.elements.usuario.value;
      const clave = form.elements.clave.value;
      const captcha = form.elements.captcha.value;

      if (!usuario || !clave || !captcha) {
        mensaje.textContent = 'Completá usuario, contraseña y los dígitos del CAPTCHA.';
        return;
      }

      ocupado = true;
      boton.disabled = true;
      if (botonRenovar) botonRenovar.disabled = true;
      mensaje.textContent = 'Enviando credenciales y CAPTCHA al formulario oficial de DXN…';
      emitirEstadoDom({ captchaEstado: 'ok', error: null });

      try {
        const envio = await pedir('enviar-login', { usuario, clave, captcha });
        if (!envio.ok) {
          throw new Error(envio.error || 'No se pudo enviar el formulario oficial de DXN.');
        }

        const prevSrc = envio.prevSrc || '';
        const inicioEspera = Date.now();
        const finEspera = inicioEspera + 25000;

        while (Date.now() < finEspera) {
          await new Promise((r) => setTimeout(r, 400));
          const estado = await pedir('estado-login', { prevSrc });
          if (!estado.ok) continue;

          if (estado.ingresado) {
            mensaje.textContent = 'Acceso confirmado por DXN. Abriendo panel local…';
            location.replace('/panel');
            return;
          }
          if (estado.errorDxn) {
            throw new Error('DXN respondió: ' + estado.errorDxn);
          }
          if (estado.captchaCambio && Date.now() - inicioEspera > 1200) {
            throw new Error(
              'DXN rechazó el ingreso y recargó el formulario. Revisá usuario, contraseña y CAPTCHA.'
            );
          }
        }

        throw new Error(
          'DXN no confirmó el ingreso en 25 segundos. Revisá usuario, contraseña y CAPTCHA.'
        );
      } catch (err) {
        const texto = err?.message || String(err);
        console.error('[Conector OBS6] Error en ingreso:', texto);
        mensaje.textContent = texto;
        emitirEstadoDom({ captchaEstado: 'error', error: texto });
        ocupado = false;
        form.elements.captcha.value = '';
        await iniciar();
      } finally {
        ocupado = false;
        if (botonRenovar) botonRenovar.disabled = false;
      }
    });

    iniciar();
  }

  // =========================================================================
  // PANEL LOCAL (/panel)
  // =========================================================================
  if (location.pathname === '/panel') {
    const selector = document.querySelector('#informe');
    const abrir = document.querySelector('#abrir');
    const leer = document.querySelector('#leer');
    const verificar = document.querySelector('#verificar');
    const conexion = document.querySelector('#conexion');

    if (verificar && conexion) {
      async function verificarSesion() {
        verificar.disabled = true;
        conexion.textContent = 'Verificando sesión activa en DXN OBS6…';
        try {
          const r = await pedir('verificar-sesion');
          if (!r.ok) throw new Error(r.error || 'No se pudo verificar la sesión.');
          conexion.textContent = r.ingresado
            ? 'Sesión activa confirmada en DXN OBS6.'
            : 'No hay sesión activa en DXN OBS6. Volvé a Conexión para iniciar sesión.';
        } catch (err) {
          conexion.textContent = err?.message || String(err);
        } finally {
          verificar.disabled = false;
        }
      }
      verificar.addEventListener('click', verificarSesion);
      verificar.disabled = false;
      verificarSesion();
    }

    if (selector && abrir && leer) {
      function informar(datos) {
        document.dispatchEvent(new CustomEvent('dxn-resultado', { detail: JSON.stringify(datos) }));
      }

      let ocupado = false;
      let siguiente;

      async function ejecutar(accion) {
        if (ocupado || document.hidden) return;
        clearTimeout(siguiente);
        ocupado = true;
        const id = selector.value;
        abrir.disabled = leer.disabled = true;
        informar({
          id,
          mensaje: accion === 'abrir' ? 'Abriendo el informe en OBS6…' : 'Consultando OBS6…',
        });
        try {
          const resultado = await pedir(accion, { id });
          if (!resultado?.ok) throw new Error(resultado?.error || 'El conector no respondió.');
          informar({
            id,
            ...resultado,
            mensaje:
              resultado.mensaje ||
              resultado.filas.length + ' filas · ' + (resultado.ms / 1000).toFixed(2) + ' s',
          });
          if (accion === 'leer' && id === 'inventario') {
            siguiente = setTimeout(() => ejecutar('leer'), 30000);
          }
        } catch (err) {
          informar({ id, mensaje: err?.message || String(err) });
        } finally {
          abrir.disabled = leer.disabled = false;
          ocupado = false;
        }
      }

      abrir.addEventListener('click', () => ejecutar('abrir'));
      leer.addEventListener('click', () => ejecutar('leer'));
      selector.addEventListener('change', () => {
        clearTimeout(siguiente);
        informar({
          id: selector.value,
          mensaje: 'Elegí el informe en OBS6 y volvé para leerlo.',
        });
      });
      abrir.disabled = leer.disabled = false;
    }
  }
})();
