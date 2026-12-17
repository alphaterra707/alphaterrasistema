const form = document.querySelector('#login');
const mensaje = document.querySelector('#mensaje');
const boton = document.querySelector('#ingresar');
const imagen = document.querySelector('#captcha');
let disponible = false;
async function enviar(mensaje) {
  return chrome.runtime.sendMessage(mensaje);
}
async function iniciar() {
  try {
    const resultado = await enviar({accion:'preparar-login'});
    if (!resultado.ok) throw new Error(resultado.error);
    imagen.src = resultado.captcha;
    disponible = true;
    boton.disabled = false;
    mensaje.textContent = 'Conexión lista. Completá tus datos y el CAPTCHA.';
  } catch (error) {
    mensaje.textContent = error.message || 'No se pudo abrir el formulario oficial de DXN.';
  }
}
for (const nombre of ['usuario','clave','captcha']) {
  form.elements[nombre].addEventListener('input', async () => {
    if (!disponible) return;
    try {
      await enviar({accion:'campo-login', campo:nombre, valor:form.elements[nombre].value});
    } catch {
      mensaje.textContent = 'Se perdió la conexión con OBS6. Actualizá la página.';
    }
  });
}
document.querySelector('#renovar').addEventListener('click', async () => {
  try {
    const resultado = await enviar({accion:'refrescar-captcha'});
    if (!resultado.ok) throw new Error(resultado.error);
    imagen.src = resultado.captcha;
    form.elements.captcha.value = '';
    await enviar({accion:'campo-login', campo:'captcha', valor:''});
  } catch (error) {
    mensaje.textContent = error.message;
  }
});
form.addEventListener('submit', async evento => {
  evento.preventDefault();
  if (!disponible) return;
  boton.disabled = true;
  mensaje.textContent = 'Enviando el acceso a DXN…';
  try {
    const resultado = await enviar({accion:'enviar-login'});
    if (!resultado.ok) throw new Error(resultado.error);
    mensaje.textContent = 'Verificando el acceso…';
    const fin = Date.now() + 20000;
    while (Date.now() < fin) {
      await new Promise(resolve => setTimeout(resolve, 350));
      const estado = await enviar({accion:'estado-login'});
      if (estado.ok && estado.ingresado) {
        location.replace('/panel');
        return;
      }
      if (estado.error) throw new Error(estado.error);
    }
    throw new Error('DXN no confirmó el acceso. Revisá los datos y el CAPTCHA.');
  } catch (error) {
    mensaje.textContent = error.message;
    const r = await enviar({accion:'refrescar-captcha'});
    if (r.ok) {
      imagen.src = r.captcha;
      form.elements.captcha.value = '';
      await enviar({accion:'campo-login', campo:'captcha', valor:''});
    }
    boton.disabled = false;
  }
});
iniciar();
