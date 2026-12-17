function leerInforme() {
  if (location.origin !== 'https://obs6.dxn2u.com') return null;
  const doc = document.querySelector('frame[name="mexico"]')?.contentDocument ?? document;
  if (!doc.title && !doc.body) return null;
  const tabla = doc.querySelector('#kolaps');
  const periodo = doc.body?.innerText.match(/Periodo\s*:\s*\[([^\]]+)\]/i)?.[1]?.trim();
  if (!tabla || !periodo || !/\d/.test(periodo)) return null;
  const filas = Array.from(tabla.rows).slice(1)
    .map(fila => Array.from(fila.cells, celda => celda.innerText.trim()))
    .filter(fila => fila.length === 12 && fila[0] && fila[1]);
  return filas.length ? {periodo, filas} : null;
}
const boton = document.querySelector('#importar');
const mensaje = document.querySelector('#mensaje');
boton.addEventListener('click', async () => {
  boton.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
    if (!tab?.id || !tab.url || new URL(tab.url).origin !== 'https://obs6.dxn2u.com') {
      throw new Error('Seleccioná la pestaña de OBS6.');
    }
    const [{result: informe}] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:leerInforme});
    if (!informe) throw new Error('Ejecutá primero el informe de inventario.');
    const respuesta = await fetch('http://127.0.0.1:8766/api/importar', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(informe)
    });
    if (!respuesta.ok) throw new Error('La app local rechazó el informe.');
    const {productos} = await respuesta.json();
    mensaje.textContent = 'Importados ' + productos + ' productos. Actualizá la pantalla local.';
  } catch (error) {
    mensaje.textContent = error instanceof TypeError ? 'No se pudo conectar con la app local.' : error.message;
  } finally {
    boton.disabled = false;
  }
});
