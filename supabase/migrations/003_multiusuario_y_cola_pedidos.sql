-- ============================================================================
-- SISTEMA DXN — Migración 003: Multiusuario (Admin + Vendedores) y Cola de Pedidos
-- Archivo: supabase/migrations/003_multiusuario_y_cola_pedidos.sql
--
-- 100% aditiva e idempotente (no borra tablas ni datos existentes).
-- Permite múltiples usuarios simultáneos (sin patearse la sesión de DXN)
-- y encolar Cash Bills (ventas) y Órdenes de Compra para despacho en serie
-- sobre la única sesión oficial de DXN OBS6 en el servidor puente.
-- ============================================================================

-- 1. Usuarios del equipo con roles (admin / vendedor)
CREATE TABLE IF NOT EXISTS public.equipo_usuarios (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL UNIQUE,
  nombre text NOT NULL DEFAULT '',
  rol text NOT NULL DEFAULT 'vendedor' CHECK (rol IN ('admin', 'vendedor')),
  activo boolean NOT NULL DEFAULT true,
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_equipo_usuarios_actualizado_en ON public.equipo_usuarios;
CREATE TRIGGER trg_equipo_usuarios_actualizado_en
  BEFORE UPDATE ON public.equipo_usuarios
  FOR EACH ROW
  EXECUTE FUNCTION public.set_actualizado_en();

-- Migrar automáticamente administradores existentes de admin_usuarios -> equipo_usuarios
INSERT INTO public.equipo_usuarios (user_id, email, nombre, rol, activo)
SELECT a.user_id, a.email, split_part(a.email, '@', 1), 'admin', true
FROM public.admin_usuarios a
ON CONFLICT (user_id) DO UPDATE SET rol = 'admin', activo = true;

-- 2. Funciones auxiliares de RLS (admin y miembro activo del equipo)
CREATE OR REPLACE FUNCTION public.es_administrador()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      EXISTS (SELECT 1 FROM public.admin_usuarios a WHERE a.user_id = auth.uid())
      OR EXISTS (
        SELECT 1 FROM public.equipo_usuarios e
        WHERE e.user_id = auth.uid() AND e.rol = 'admin' AND e.activo = true
      )
    );
$$;

CREATE OR REPLACE FUNCTION public.es_usuario_equipo()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      public.es_administrador()
      OR EXISTS (
        SELECT 1 FROM public.equipo_usuarios e
        WHERE e.user_id = auth.uid() AND e.activo = true
      )
    );
$$;

REVOKE ALL ON FUNCTION public.es_administrador() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.es_administrador() TO authenticated;
REVOKE ALL ON FUNCTION public.es_usuario_equipo() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.es_usuario_equipo() TO authenticated;

-- 3. Cola unificada de operaciones (Cash Bill y Órdenes de Compra)
CREATE TABLE IF NOT EXISTS public.cola_operaciones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  referencia_local text NOT NULL UNIQUE,
  tipo text NOT NULL CHECK (tipo IN ('cash_bill', 'orden_compra')),
  estado text NOT NULL DEFAULT 'pendiente'
    CHECK (estado IN ('borrador', 'pendiente', 'procesando', 'confirmado_dxn', 'error', 'cancelado')),
  creado_por uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id),
  creado_por_nombre text NOT NULL DEFAULT '',
  socio_codigo text,
  socio_nombre text,
  medio_pago text,
  observaciones text,
  total_pv numeric(14, 2) NOT NULL DEFAULT 0,
  total_sv numeric(14, 2) NOT NULL DEFAULT 0,
  total_importe numeric(14, 2) NOT NULL DEFAULT 0,
  dxn_comprobante text,
  dxn_respuesta jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_detalle text,
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now(),
  procesado_en timestamptz
);

CREATE INDEX IF NOT EXISTS idx_cola_operaciones_estado_fecha
  ON public.cola_operaciones (estado, creado_en ASC);
CREATE INDEX IF NOT EXISTS idx_cola_operaciones_creado_por
  ON public.cola_operaciones (creado_por, creado_en DESC);

DROP TRIGGER IF EXISTS trg_cola_operaciones_actualizado_en ON public.cola_operaciones;
CREATE TRIGGER trg_cola_operaciones_actualizado_en
  BEFORE UPDATE ON public.cola_operaciones
  FOR EACH ROW
  EXECUTE FUNCTION public.set_actualizado_en();

CREATE TABLE IF NOT EXISTS public.cola_operaciones_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operacion_id uuid NOT NULL REFERENCES public.cola_operaciones(id) ON DELETE CASCADE,
  producto_codigo text NOT NULL,
  producto_nombre text NOT NULL,
  cantidad numeric(12, 2) NOT NULL CHECK (cantidad > 0),
  pv_unitario numeric(12, 2) NOT NULL DEFAULT 0,
  sv_unitario numeric(12, 2) NOT NULL DEFAULT 0,
  precio_unitario numeric(14, 2) NOT NULL DEFAULT 0,
  subtotal_pv numeric(14, 2) GENERATED ALWAYS AS (round(cantidad * pv_unitario, 2)) STORED,
  subtotal_sv numeric(14, 2) GENERATED ALWAYS AS (round(cantidad * sv_unitario, 2)) STORED,
  subtotal_importe numeric(14, 2) GENERATED ALWAYS AS (round(cantidad * precio_unitario, 2)) STORED
);

CREATE INDEX IF NOT EXISTS idx_cola_items_operacion
  ON public.cola_operaciones_items (operacion_id);

-- 4. Estado del puente central DXN (para mostrar online/offline en Cloudflare Pages)
CREATE TABLE IF NOT EXISTS public.puente_estado (
  id integer PRIMARY KEY CHECK (id = 1),
  dxn_sesion_activa boolean NOT NULL DEFAULT false,
  ultimo_latido timestamptz NOT NULL DEFAULT now(),
  mensaje text NOT NULL DEFAULT 'Sin iniciar'
);

-- 5. RLS y permisos estrictos multiusuario
ALTER TABLE public.equipo_usuarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cola_operaciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cola_operaciones_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.puente_estado ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.equipo_usuarios FROM anon;
REVOKE ALL ON TABLE public.cola_operaciones FROM anon;
REVOKE ALL ON TABLE public.cola_operaciones_items FROM anon;
REVOKE ALL ON TABLE public.puente_estado FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.equipo_usuarios TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cola_operaciones TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cola_operaciones_items TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.puente_estado TO authenticated;

-- Políticas para equipo_usuarios
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='equipo_usuarios' AND policyname='equipo_leer_propio_o_admin') THEN
    CREATE POLICY equipo_leer_propio_o_admin
      ON public.equipo_usuarios FOR SELECT TO authenticated
      USING (user_id = auth.uid() OR public.es_administrador());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='equipo_usuarios' AND policyname='equipo_admin_escritura') THEN
    CREATE POLICY equipo_admin_escritura
      ON public.equipo_usuarios FOR ALL TO authenticated
      USING (public.es_administrador())
      WITH CHECK (public.es_administrador());
  END IF;
END
$$;

-- Permitir a vendedores activos leer productos, socios y ventas para cargar pedidos
DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['productos', 'socios', 'ventas_transacciones']
  LOOP
    pol := 'equipo_leer_' || tbl;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = tbl AND policyname = pol
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.es_usuario_equipo())',
        pol,
        tbl
      );
    END IF;
  END LOOP;
END
$$;

-- Políticas para cola_operaciones
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cola_operaciones' AND policyname='cola_equipo_select') THEN
    CREATE POLICY cola_equipo_select
      ON public.cola_operaciones FOR SELECT TO authenticated
      USING (public.es_usuario_equipo());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cola_operaciones' AND policyname='cola_equipo_insert') THEN
    CREATE POLICY cola_equipo_insert
      ON public.cola_operaciones FOR INSERT TO authenticated
      WITH CHECK (public.es_usuario_equipo() AND creado_por = auth.uid() AND estado IN ('borrador', 'pendiente'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cola_operaciones' AND policyname='cola_vendedor_cancelar_propia') THEN
    CREATE POLICY cola_vendedor_cancelar_propia
      ON public.cola_operaciones FOR UPDATE TO authenticated
      USING (public.es_usuario_equipo() AND creado_por = auth.uid() AND estado IN ('borrador', 'pendiente'))
      WITH CHECK (creado_por = auth.uid() AND estado IN ('borrador', 'pendiente', 'cancelado'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cola_operaciones' AND policyname='cola_admin_total') THEN
    CREATE POLICY cola_admin_total
      ON public.cola_operaciones FOR ALL TO authenticated
      USING (public.es_administrador())
      WITH CHECK (public.es_administrador());
  END IF;
END
$$;

-- Políticas para cola_operaciones_items
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cola_operaciones_items' AND policyname='cola_items_equipo_select') THEN
    CREATE POLICY cola_items_equipo_select
      ON public.cola_operaciones_items FOR SELECT TO authenticated
      USING (public.es_usuario_equipo());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cola_operaciones_items' AND policyname='cola_items_equipo_insert') THEN
    CREATE POLICY cola_items_equipo_insert
      ON public.cola_operaciones_items FOR INSERT TO authenticated
      WITH CHECK (
        public.es_usuario_equipo()
        AND EXISTS (
          SELECT 1 FROM public.cola_operaciones o
          WHERE o.id = operacion_id AND o.creado_por = auth.uid() AND o.estado IN ('borrador', 'pendiente')
        )
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cola_operaciones_items' AND policyname='cola_items_admin_total') THEN
    CREATE POLICY cola_items_admin_total
      ON public.cola_operaciones_items FOR ALL TO authenticated
      USING (public.es_administrador())
      WITH CHECK (public.es_administrador());
  END IF;
END
$$;

-- Políticas para puente_estado
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='puente_estado' AND policyname='puente_equipo_select') THEN
    CREATE POLICY puente_equipo_select
      ON public.puente_estado FOR SELECT TO authenticated
      USING (public.es_usuario_equipo());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='puente_estado' AND policyname='puente_admin_write') THEN
    CREATE POLICY puente_admin_write
      ON public.puente_estado FOR ALL TO authenticated
      USING (public.es_administrador())
      WITH CHECK (public.es_administrador());
  END IF;
END
$$;
