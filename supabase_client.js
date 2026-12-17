// Cliente oficial de Supabase (@supabase/supabase-js v2) para Sistema DXN.
// Funciona tanto en servidor local (leyendo /api/supabase/config desde .env.local)
// como publicado en Cloudflare Pages (leyendo window.__SUPABASE_CONFIG__ desde /config.js).
// No contiene claves hardcodeadas ni habilita registro público.

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

let cliente = null;
let configActual = null;

export async function obtenerConfigSupabase() {
  if (configActual) return configActual;

  // 1. Modo estático (Cloudflare Pages: config.js inyectado en build desde variables de entorno)
  if (typeof window !== 'undefined' && window.__SUPABASE_CONFIG__?.url && window.__SUPABASE_CONFIG__?.publishableKey) {
    configActual = {
      configured: true,
      url: String(window.__SUPABASE_CONFIG__.url).replace(/\/+$/, ''),
      publishableKey: String(window.__SUPABASE_CONFIG__.publishableKey),
      origen: 'cloudflare-static',
    };
    return configActual;
  }

  // 2. Modo local (FastAPI leyendo .env.local)
  const resp = await fetch('/api/supabase/config', { cache: 'no-store' });
  if (!resp.ok) {
    throw new Error(`No se pudo leer la configuración de Supabase (HTTP ${resp.status}).`);
  }
  configActual = await resp.json();
  return configActual;
}

export async function obtenerSupabase() {
  if (cliente) return cliente;
  const cfg = await obtenerConfigSupabase();
  if (!cfg.configured || !cfg.url || !cfg.publishableKey) {
    throw new Error(
      'Falta configurar VITE_SUPABASE_URL y VITE_SUPABASE_PUBLISHABLE_KEY en .env.local (o en Cloudflare Pages).'
    );
  }
  cliente = createClient(cfg.url, cfg.publishableKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });
  return cliente;
}

export async function verificarUsuarioEquipo() {
  const sb = await obtenerSupabase();
  const { data: sessionData, error: sessionErr } = await sb.auth.getSession();
  if (sessionErr) throw sessionErr;
  const session = sessionData?.session;
  if (!session?.user) {
    return {
      autenticado: false,
      autorizado: false,
      esAdmin: false,
      rol: null,
      user: null,
      motivo: 'Sin sesión activa.',
    };
  }

  // Intentar primero la tabla multiusuario equipo_usuarios (migración 003)
  const { data: eqRow, error: eqErr } = await sb
    .from('equipo_usuarios')
    .select('user_id, email, nombre, rol, activo')
    .eq('user_id', session.user.id)
    .maybeSingle();

  if (!eqErr && eqRow) {
    if (!eqRow.activo) {
      return {
        autenticado: true,
        autorizado: false,
        esAdmin: false,
        rol: eqRow.rol,
        user: session.user,
        motivo: 'Tu cuenta del equipo está desactivada por el administrador.',
      };
    }
    return {
      autenticado: true,
      autorizado: true,
      esAdmin: eqRow.rol === 'admin',
      rol: eqRow.rol,
      nombre: eqRow.nombre || eqRow.email,
      email: eqRow.email,
      user: session.user,
      perfil: eqRow,
    };
  }

  // Respaldo compatible con migración 001 (admin_usuarios) si todavía no se corrió 003
  const { data: adminRow, error: adminErr } = await sb
    .from('admin_usuarios')
    .select('user_id, email')
    .eq('user_id', session.user.id)
    .maybeSingle();

  if (adminErr) {
    const esTablaFaltante =
      adminErr.code === 'PGRST205' || /admin_usuarios/i.test(adminErr.message || '');
    return {
      autenticado: true,
      autorizado: false,
      esAdmin: false,
      rol: null,
      user: session.user,
      tablaFaltante: esTablaFaltante,
      motivo: esTablaFaltante
        ? 'Falta ejecutar las migraciones SQL en Supabase.'
        : `Error verificando permisos: ${adminErr.message}`,
    };
  }

  if (adminRow) {
    return {
      autenticado: true,
      autorizado: true,
      esAdmin: true,
      rol: 'admin',
      nombre: adminRow.email.split('@')[0],
      email: adminRow.email,
      user: session.user,
      admin: adminRow,
    };
  }

  return {
    autenticado: true,
    autorizado: false,
    esAdmin: false,
    rol: null,
    user: session.user,
    motivo: 'Esta cuenta no está habilitada en equipo_usuarios ni admin_usuarios.',
  };
}

export async function verificarAdminActual() {
  const res = await verificarUsuarioEquipo();
  return {
    autenticado: res.autenticado,
    esAdmin: res.esAdmin,
    user: res.user,
    admin: res.admin || (res.esAdmin ? res.perfil : null),
    tablaFaltante: res.tablaFaltante,
    motivo: res.esAdmin ? '' : res.motivo || 'Cuenta sin permisos de administrador.',
  };
}

export async function iniciarSesionEquipo(email, password) {
  const sb = await obtenerSupabase();
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw error;
  const estado = await verificarUsuarioEquipo();
  if (!estado.autorizado) {
    if (!estado.tablaFaltante) {
      await sb.auth.signOut();
    }
    throw new Error(estado.motivo || 'Cuenta no autorizada en el equipo.');
  }
  return estado;
}

export async function iniciarSesionAdmin(email, password) {
  const estado = await iniciarSesionEquipo(email, password);
  if (!estado.esAdmin) {
    const sb = await obtenerSupabase();
    await sb.auth.signOut();
    throw new Error('Esta pantalla requiere permisos de administrador.');
  }
  return { user: estado.user, admin: estado.admin || estado.perfil };
}

export async function cerrarSesionAdmin() {
  const sb = await obtenerSupabase();
  await sb.auth.signOut();
}

export const cerrarSesionEquipo = cerrarSesionAdmin;

export async function diagnosticarEsquema() {
  const sb = await obtenerSupabase();
  const recursos = [
    'admin_usuarios',
    'equipo_usuarios',
    'productos',
    'stock_movimientos',
    'socios',
    'importaciones',
    'ventas_transacciones',
    'v_socios_resumen',
    'cola_operaciones',
    'cola_operaciones_items',
    'puente_estado',
    'sync_control',
    'sync_dias',
  ];
  const resultados = [];
  for (const nombre of recursos) {
    const { error, count } = await sb
      .from(nombre)
      .select('*', { count: 'exact', head: true });
    if (error) {
      resultados.push({
        nombre,
        ok: false,
        codigo: error.code || 'ERR',
        detalle: error.message || String(error),
      });
    } else {
      resultados.push({
        nombre,
        ok: true,
        filas: count ?? 0,
      });
    }
  }
  return resultados;
}
