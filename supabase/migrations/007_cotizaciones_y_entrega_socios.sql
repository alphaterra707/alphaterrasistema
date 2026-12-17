-- ============================================================================
-- SISTEMA DXN — Migración 007: Cotizaciones + WhatsApp y Ubicación de Socios
-- Archivo: supabase/migrations/007_cotizaciones_y_entrega_socios.sql
--
-- 100% aditiva e idempotente (no borra ni modifica datos existentes).
-- Agrega:
--   1) Campos de WhatsApp y ubicación de entrega en public.socios
--   2) Tablas public.cotizaciones y public.cotizaciones_items para armar,
--      guardar y enviar presupuestos en PDF o Imagen por WhatsApp.
-- ============================================================================

-- 1. WhatsApp y ubicación de entrega en socios
ALTER TABLE public.socios
  ADD COLUMN IF NOT EXISTS whatsapp text,
  ADD COLUMN IF NOT EXISTS direccion_entrega text,
  ADD COLUMN IF NOT EXISTS ubicacion_maps_url text;

DROP POLICY IF EXISTS socios_equipo_update_contacto ON public.socios;
CREATE POLICY socios_equipo_update_contacto ON public.socios
  FOR UPDATE TO authenticated
  USING (public.es_usuario_equipo())
  WITH CHECK (public.es_usuario_equipo());

-- 2. Cotizaciones (presupuestos para socios y clientes)
CREATE TABLE IF NOT EXISTS public.cotizaciones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  numero text NOT NULL UNIQUE,
  fecha date NOT NULL DEFAULT CURRENT_DATE,
  valida_hasta date,
  estado text NOT NULL DEFAULT 'borrador' CHECK (estado IN ('borrador', 'enviada', 'aceptada', 'vencida')),
  socio_id uuid REFERENCES public.socios(id) ON DELETE SET NULL,
  codigo_socio text,
  cliente_nombre text NOT NULL,
  whatsapp text,
  direccion_entrega text,
  ubicacion_maps_url text,
  medio_pago text,
  descuento_pct numeric(5, 2) NOT NULL DEFAULT 0,
  subtotal numeric(14, 2) NOT NULL DEFAULT 0,
  total numeric(14, 2) NOT NULL DEFAULT 0,
  total_pv numeric(12, 2) NOT NULL DEFAULT 0,
  total_sv numeric(12, 2) NOT NULL DEFAULT 0,
  observaciones text,
  creado_por uuid DEFAULT auth.uid() REFERENCES auth.users(id),
  creado_por_nombre text NOT NULL DEFAULT '',
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cotizaciones_fecha ON public.cotizaciones (fecha DESC, creado_en DESC);
CREATE INDEX IF NOT EXISTS idx_cotizaciones_socio ON public.cotizaciones (codigo_socio);

DROP TRIGGER IF EXISTS trg_cotizaciones_upd ON public.cotizaciones;
CREATE TRIGGER trg_cotizaciones_upd
  BEFORE UPDATE ON public.cotizaciones
  FOR EACH ROW
  EXECUTE FUNCTION public.set_actualizado_en();

-- 3. Ítems de cada cotización
CREATE TABLE IF NOT EXISTS public.cotizaciones_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cotizacion_id uuid NOT NULL REFERENCES public.cotizaciones(id) ON DELETE CASCADE,
  producto_codigo text NOT NULL,
  producto_nombre text NOT NULL,
  cantidad numeric(12, 2) NOT NULL DEFAULT 1,
  precio_unitario numeric(14, 2) NOT NULL DEFAULT 0,
  pv_unitario numeric(12, 2) NOT NULL DEFAULT 0,
  sv_unitario numeric(12, 2) NOT NULL DEFAULT 0,
  subtotal numeric(14, 2) NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_cot_items_cot ON public.cotizaciones_items (cotizacion_id);

-- 4. Permisos explícitos para usuarios autenticados
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cotizaciones TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cotizaciones_items TO authenticated;

-- 5. RLS
ALTER TABLE public.cotizaciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cotizaciones_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cotizaciones_equipo_select ON public.cotizaciones;
CREATE POLICY cotizaciones_equipo_select ON public.cotizaciones
  FOR SELECT TO authenticated USING (public.es_usuario_equipo());

DROP POLICY IF EXISTS cotizaciones_equipo_insert ON public.cotizaciones;
CREATE POLICY cotizaciones_equipo_insert ON public.cotizaciones
  FOR INSERT TO authenticated WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS cotizaciones_equipo_update ON public.cotizaciones;
CREATE POLICY cotizaciones_equipo_update ON public.cotizaciones
  FOR UPDATE TO authenticated USING (public.es_usuario_equipo()) WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS cotizaciones_admin_delete ON public.cotizaciones;
CREATE POLICY cotizaciones_admin_delete ON public.cotizaciones
  FOR DELETE TO authenticated USING (public.es_administrador());

DROP POLICY IF EXISTS cot_items_equipo_select ON public.cotizaciones_items;
CREATE POLICY cot_items_equipo_select ON public.cotizaciones_items
  FOR SELECT TO authenticated USING (public.es_usuario_equipo());

DROP POLICY IF EXISTS cot_items_equipo_insert ON public.cotizaciones_items;
CREATE POLICY cot_items_equipo_insert ON public.cotizaciones_items
  FOR INSERT TO authenticated WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS cot_items_equipo_update ON public.cotizaciones_items;
CREATE POLICY cot_items_equipo_update ON public.cotizaciones_items
  FOR UPDATE TO authenticated USING (public.es_usuario_equipo()) WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS cot_items_equipo_delete ON public.cotizaciones_items;
CREATE POLICY cot_items_equipo_delete ON public.cotizaciones_items
  FOR DELETE TO authenticated USING (public.es_usuario_equipo());
