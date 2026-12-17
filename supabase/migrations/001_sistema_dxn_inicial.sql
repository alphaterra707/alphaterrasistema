-- ============================================================================
-- SISTEMA DXN — Migración inicial aditiva para Supabase (PostgreSQL)
-- Archivo: supabase/migrations/001_sistema_dxn_inicial.sql
--
-- Características:
--   - 100% aditiva e idempotente (no borra tablas ni datos existentes).
--   - Un único administrador autorizado en public.admin_usuarios.
--   - RLS activo en todas las tablas; acceso denegado a rol anon y a usuarios
--     no registrados como administrador.
--   - Los socios son clientes del negocio (no usuarios ni genealogía DXN).
--   - Los totales de PV, SV, importe, primera y última compra se calculan
--     siempre desde public.ventas_transacciones mediante la vista
--     public.v_socios_resumen (sin duplicar puntos ni desincronizarse).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Función genérica para actualizar marca de tiempo actualizado_en
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_actualizado_en()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.actualizado_en := now();
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Tabla de administradores autorizados (acceso único de administrador)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_usuarios (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL UNIQUE,
  creado_en timestamptz NOT NULL DEFAULT now()
);

-- Función auxiliar para políticas RLS (verifica sesión activa + lista admin)
CREATE OR REPLACE FUNCTION public.es_administrador()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.admin_usuarios a
      WHERE a.user_id = auth.uid()
    );
$$;

REVOKE ALL ON FUNCTION public.es_administrador() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.es_administrador() TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Stock: productos y movimientos
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.productos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  codigo text NOT NULL UNIQUE,
  nombre text NOT NULL,
  categoria text,
  stock_actual numeric(12, 2) NOT NULL DEFAULT 0,
  stock_minimo numeric(12, 2) NOT NULL DEFAULT 0,
  pv_unitario numeric(12, 2) NOT NULL DEFAULT 0,
  sv_unitario numeric(12, 2) NOT NULL DEFAULT 0,
  precio_unitario numeric(14, 2) NOT NULL DEFAULT 0,
  activo boolean NOT NULL DEFAULT true,
  notas text,
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_productos_nombre ON public.productos (nombre);

DROP TRIGGER IF EXISTS trg_productos_actualizado_en ON public.productos;
CREATE TRIGGER trg_productos_actualizado_en
  BEFORE UPDATE ON public.productos
  FOR EACH ROW
  EXECUTE FUNCTION public.set_actualizado_en();

CREATE TABLE IF NOT EXISTS public.stock_movimientos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  producto_id uuid NOT NULL REFERENCES public.productos(id) ON DELETE RESTRICT,
  fecha timestamptz NOT NULL DEFAULT now(),
  tipo text NOT NULL CHECK (tipo IN ('ingreso', 'egreso', 'ajuste', 'venta', 'recepcion', 'apertura')),
  cantidad numeric(12, 2) NOT NULL,
  stock_resultante numeric(12, 2),
  referencia text,
  observaciones text,
  creado_en timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_stock_movimientos_producto_fecha
  ON public.stock_movimientos (producto_id, fecha DESC);

-- ----------------------------------------------------------------------------
-- 4. Socios (clientes que compraron en el negocio — sin totales duplicados)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.socios (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  codigo_socio text NOT NULL UNIQUE,
  nombre text NOT NULL,
  telefono text,
  email text,
  notas text,
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_socios_nombre ON public.socios (nombre);

DROP TRIGGER IF EXISTS trg_socios_actualizado_en ON public.socios;
CREATE TRIGGER trg_socios_actualizado_en
  BEFORE UPDATE ON public.socios
  FOR EACH ROW
  EXECUTE FUNCTION public.set_actualizado_en();

-- ----------------------------------------------------------------------------
-- 5. Auditoría de importaciones de reportes
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.importaciones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fecha_importacion timestamptz NOT NULL DEFAULT now(),
  nombre_archivo text NOT NULL,
  tipo_reporte text NOT NULL DEFAULT 'ventas',
  estado text NOT NULL CHECK (estado IN ('completada', 'con_duplicados', 'con_errores', 'fallida')),
  total_filas integer NOT NULL DEFAULT 0,
  filas_insertadas integer NOT NULL DEFAULT 0,
  filas_duplicadas integer NOT NULL DEFAULT 0,
  filas_error integer NOT NULL DEFAULT 0,
  socios_creados integer NOT NULL DEFAULT 0,
  resumen jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_importaciones_fecha
  ON public.importaciones (fecha_importacion DESC);

-- ----------------------------------------------------------------------------
-- 6. Transacciones de ventas importadas (fuente única de verdad de totales)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ventas_transacciones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Identificador único de transacción para garantizar re-importación idempotente sin duplicados
  transaccion_uid text NOT NULL UNIQUE,
  numero_transaccion text NOT NULL,
  fecha_venta date NOT NULL,
  socio_id uuid NOT NULL REFERENCES public.socios(id) ON DELETE RESTRICT,
  codigo_socio text NOT NULL,
  nombre_socio text NOT NULL,
  producto_codigo text,
  producto_nombre text,
  cantidad numeric(12, 2),
  pv numeric(12, 2) NOT NULL DEFAULT 0,
  sv numeric(12, 2) NOT NULL DEFAULT 0,
  importe numeric(14, 2) NOT NULL DEFAULT 0,
  importacion_id uuid REFERENCES public.importaciones(id) ON DELETE SET NULL,
  datos_origen jsonb NOT NULL DEFAULT '{}'::jsonb,
  creado_en timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ventas_socio_fecha
  ON public.ventas_transacciones (socio_id, fecha_venta DESC);
CREATE INDEX IF NOT EXISTS idx_ventas_fecha
  ON public.ventas_transacciones (fecha_venta DESC);
CREATE INDEX IF NOT EXISTS idx_ventas_codigo_socio
  ON public.ventas_transacciones (codigo_socio);
CREATE INDEX IF NOT EXISTS idx_ventas_importacion
  ON public.ventas_transacciones (importacion_id);

-- ----------------------------------------------------------------------------
-- 7. Vista calculada de perfiles de socios (totales siempre desde ventas_transacciones)
--    security_invoker = true asegura que respete las políticas RLS del usuario autenticado.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_socios_resumen
WITH (security_invoker = true) AS
SELECT
  s.id,
  s.codigo_socio,
  s.nombre,
  s.telefono,
  s.email,
  s.notas,
  s.creado_en,
  s.actualizado_en,
  COUNT(v.id)::integer AS cantidad_transacciones,
  COUNT(DISTINCT v.numero_transaccion)::integer AS cantidad_compras,
  MIN(v.fecha_venta) AS primera_compra,
  MAX(v.fecha_venta) AS ultima_compra,
  COALESCE(SUM(v.pv), 0)::numeric(14, 2) AS total_pv,
  COALESCE(SUM(v.sv), 0)::numeric(14, 2) AS total_sv,
  COALESCE(SUM(v.importe), 0)::numeric(14, 2) AS total_importe
FROM public.socios s
LEFT JOIN public.ventas_transacciones v ON v.socio_id = s.id
GROUP BY s.id;

-- ----------------------------------------------------------------------------
-- 8. Seguridad: Row Level Security (RLS) y permisos estrictos
-- ----------------------------------------------------------------------------
ALTER TABLE public.admin_usuarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.productos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_movimientos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.socios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.importaciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ventas_transacciones ENABLE ROW LEVEL SECURITY;

-- Quitar acceso directo al rol anon (solo usuarios autenticados + RLS de administrador)
REVOKE ALL ON TABLE public.admin_usuarios FROM anon;
REVOKE ALL ON TABLE public.productos FROM anon;
REVOKE ALL ON TABLE public.stock_movimientos FROM anon;
REVOKE ALL ON TABLE public.socios FROM anon;
REVOKE ALL ON TABLE public.importaciones FROM anon;
REVOKE ALL ON TABLE public.ventas_transacciones FROM anon;
REVOKE ALL ON TABLE public.v_socios_resumen FROM anon;

GRANT SELECT ON TABLE public.admin_usuarios TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.productos TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.stock_movimientos TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.socios TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.importaciones TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ventas_transacciones TO authenticated;
GRANT SELECT ON TABLE public.v_socios_resumen TO authenticated;

-- Políticas idempotentes para admin_usuarios (solo lectura del propio registro)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'admin_usuarios' AND policyname = 'admin_leer_propio'
  ) THEN
    CREATE POLICY admin_leer_propio
      ON public.admin_usuarios
      FOR SELECT
      TO authenticated
      USING (user_id = auth.uid());
  END IF;
END
$$;

-- Políticas idempotentes de acceso exclusivo del administrador en las 5 tablas de negocio
DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'productos',
    'stock_movimientos',
    'socios',
    'importaciones',
    'ventas_transacciones'
  ]
  LOOP
    pol := 'solo_admin_' || tbl;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = tbl AND policyname = pol
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (public.es_administrador()) WITH CHECK (public.es_administrador())',
        pol,
        tbl
      );
    END IF;
  END LOOP;
END
$$;

-- ============================================================================
-- PASO FINAL MANUAL (ejecutar luego de crear tu único usuario administrador
-- en Authentication -> Users en el panel de Supabase):
--
-- INSERT INTO public.admin_usuarios (user_id, email)
-- SELECT id, email
-- FROM auth.users
-- WHERE email = 'TU_EMAIL_ADMIN@ejemplo.com'
-- ON CONFLICT (user_id) DO NOTHING;
-- ============================================================================
