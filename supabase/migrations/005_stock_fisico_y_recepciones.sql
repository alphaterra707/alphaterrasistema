-- ============================================================================
-- SISTEMA DXN — Migración 005: Stock Físico Real y Recepciones Parciales
-- Archivo: supabase/migrations/005_stock_fisico_y_recepciones.sql
--
-- 100% aditiva e idempotente (no borra tablas ni datos existentes).
-- Permite controlar:
--   1) Entregas parciales de Órdenes de Compra DXN (ya que OBS6 marca
--      "Auto Received" al 100% al depositar, aunque físicamente llegue por partes).
--   2) Stock esperado en el local = Stock DXN - En camino (Pendiente de recibir).
--   3) Conteo físico real en el local + diferencia real vs esperado + auditoría.
-- ============================================================================

-- 1. Columnas aditivas de conteo físico en public.productos
ALTER TABLE public.productos
  ADD COLUMN IF NOT EXISTS stock_fisico numeric(12, 2),
  ADD COLUMN IF NOT EXISTS fecha_conteo_fisico timestamptz,
  ADD COLUMN IF NOT EXISTS contado_por_nombre text,
  ADD COLUMN IF NOT EXISTS observacion_conteo text;

-- 2. Historial / auditoría de conteos físicos del local
CREATE TABLE IF NOT EXISTS public.stock_conteos_fisicos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  producto_codigo text NOT NULL,
  producto_nombre text NOT NULL DEFAULT '',
  stock_dxn numeric(12, 2) NOT NULL DEFAULT 0,
  pendiente_recibir numeric(12, 2) NOT NULL DEFAULT 0,
  stock_esperado_local numeric(12, 2) NOT NULL DEFAULT 0,
  stock_fisico numeric(12, 2) NOT NULL,
  diferencia numeric(12, 2) NOT NULL DEFAULT 0,
  observaciones text,
  registrado_por uuid DEFAULT auth.uid() REFERENCES auth.users(id),
  registrado_por_nombre text NOT NULL DEFAULT '',
  creado_en timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_stock_conteos_codigo_fecha
  ON public.stock_conteos_fisicos (producto_codigo, creado_en DESC);

-- 3. Estado de recepción física por Orden de Compra DXN y Producto
--    Solo se guardan aquí las órdenes que quieras controlar (las órdenes viejas
--    que no estén en esta tabla se consideran recibidas al 100%).
CREATE TABLE IF NOT EXISTS public.compras_recepciones_estado (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  numero_orden text NOT NULL,
  fecha_orden date,
  codigo_producto text NOT NULL,
  nombre_producto text NOT NULL DEFAULT '',
  cantidad_pedida numeric(12, 2) NOT NULL DEFAULT 0,
  cantidad_recibida numeric(12, 2) NOT NULL DEFAULT 0,
  cantidad_pendiente numeric(12, 2) GENERATED ALWAYS AS (GREATEST(0, cantidad_pedida - cantidad_recibida)) STORED,
  estado text NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'parcial', 'completo')),
  ultima_entrega_en timestamptz,
  observaciones text,
  actualizado_por uuid DEFAULT auth.uid() REFERENCES auth.users(id),
  actualizado_por_nombre text NOT NULL DEFAULT '',
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now(),
  UNIQUE (numero_orden, codigo_producto)
);

CREATE INDEX IF NOT EXISTS idx_cre_orden ON public.compras_recepciones_estado (numero_orden);
CREATE INDEX IF NOT EXISTS idx_cre_pendiente ON public.compras_recepciones_estado (codigo_producto) WHERE cantidad_pendiente > 0;

DROP TRIGGER IF EXISTS trg_compras_recepciones_estado_upd ON public.compras_recepciones_estado;
CREATE TRIGGER trg_compras_recepciones_estado_upd
  BEFORE UPDATE ON public.compras_recepciones_estado
  FOR EACH ROW
  EXECUTE FUNCTION public.set_actualizado_en();

-- 4. Historial de cada llegada parcial (cajas / remitos recibidos)
CREATE TABLE IF NOT EXISTS public.compras_recepciones_entregas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  numero_orden text NOT NULL,
  codigo_producto text NOT NULL,
  nombre_producto text NOT NULL DEFAULT '',
  cantidad_recibida numeric(12, 2) NOT NULL,
  fecha_entrega date NOT NULL DEFAULT CURRENT_DATE,
  remito text,
  observaciones text,
  registrado_por uuid DEFAULT auth.uid() REFERENCES auth.users(id),
  registrado_por_nombre text NOT NULL DEFAULT '',
  creado_en timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cre_entregas_orden_fecha
  ON public.compras_recepciones_entregas (numero_orden, fecha_entrega DESC, creado_en DESC);

-- 5. Vista ligera: total pendiente de recibir por producto (en camino)
CREATE OR REPLACE VIEW public.v_stock_pendiente_recibir
WITH (security_invoker = true) AS
SELECT
  codigo_producto,
  SUM(cantidad_pendiente)::numeric(12, 2) AS total_pendiente,
  COUNT(DISTINCT numero_orden)::int AS ordenes_pendientes
FROM public.compras_recepciones_estado
WHERE cantidad_pendiente > 0
GROUP BY codigo_producto;

REVOKE ALL ON public.v_stock_pendiente_recibir FROM PUBLIC;
GRANT SELECT ON public.v_stock_pendiente_recibir TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.stock_conteos_fisicos TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.compras_recepciones_estado TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.compras_recepciones_entregas TO authenticated;

-- 6. RLS (Admin + Vendedores activos pueden leer/registrar; solo Admin elimina)
ALTER TABLE public.stock_conteos_fisicos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.compras_recepciones_estado ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.compras_recepciones_entregas ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stock_conteos_equipo_select ON public.stock_conteos_fisicos;
CREATE POLICY stock_conteos_equipo_select ON public.stock_conteos_fisicos
  FOR SELECT TO authenticated USING (public.es_usuario_equipo());

DROP POLICY IF EXISTS stock_conteos_equipo_insert ON public.stock_conteos_fisicos;
CREATE POLICY stock_conteos_equipo_insert ON public.stock_conteos_fisicos
  FOR INSERT TO authenticated WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS stock_conteos_admin_delete ON public.stock_conteos_fisicos;
CREATE POLICY stock_conteos_admin_delete ON public.stock_conteos_fisicos
  FOR DELETE TO authenticated USING (public.es_administrador());

DROP POLICY IF EXISTS compras_rec_est_equipo_select ON public.compras_recepciones_estado;
CREATE POLICY compras_rec_est_equipo_select ON public.compras_recepciones_estado
  FOR SELECT TO authenticated USING (public.es_usuario_equipo());

DROP POLICY IF EXISTS compras_rec_est_equipo_insert ON public.compras_recepciones_estado;
CREATE POLICY compras_rec_est_equipo_insert ON public.compras_recepciones_estado
  FOR INSERT TO authenticated WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS compras_rec_est_equipo_update ON public.compras_recepciones_estado;
CREATE POLICY compras_rec_est_equipo_update ON public.compras_recepciones_estado
  FOR UPDATE TO authenticated USING (public.es_usuario_equipo()) WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS compras_rec_est_admin_delete ON public.compras_recepciones_estado;
CREATE POLICY compras_rec_est_admin_delete ON public.compras_recepciones_estado
  FOR DELETE TO authenticated USING (public.es_administrador());

DROP POLICY IF EXISTS compras_rec_ent_equipo_select ON public.compras_recepciones_entregas;
CREATE POLICY compras_rec_ent_equipo_select ON public.compras_recepciones_entregas
  FOR SELECT TO authenticated USING (public.es_usuario_equipo());

DROP POLICY IF EXISTS compras_rec_ent_equipo_insert ON public.compras_recepciones_entregas;
CREATE POLICY compras_rec_ent_equipo_insert ON public.compras_recepciones_entregas
  FOR INSERT TO authenticated WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS compras_rec_ent_admin_delete ON public.compras_recepciones_entregas;
CREATE POLICY compras_rec_ent_admin_delete ON public.compras_recepciones_entregas
  FOR DELETE TO authenticated USING (public.es_administrador());

-- Permitir también que vendedores activos actualicen stock_fisico en productos (ya permitido si existe policy, agregamos segura)
DROP POLICY IF EXISTS productos_equipo_update_fisico ON public.productos;
CREATE POLICY productos_equipo_update_fisico ON public.productos
  FOR UPDATE TO authenticated USING (public.es_usuario_equipo()) WITH CHECK (public.es_usuario_equipo());
