-- ============================================================================
-- SISTEMA DXN — Migración 004: Sincronización incremental con cierre diario
-- Archivo: supabase/migrations/004_sync_incremental.sql
--
-- 100% aditiva e idempotente (no borra tablas ni datos existentes).
-- Permite que cada día pasado quede "cerrado" una sola vez para no volver a
-- consultar el historial completo a DXN OBS6 en cada actualización.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.sync_control (
  modulo text PRIMARY KEY CHECK (modulo IN ('ventas', 'stock', 'compras')),
  ultimo_dia_cerrado date,
  ultima_sync_en timestamptz,
  ultima_cantidad integer NOT NULL DEFAULT 0,
  ultimo_estado text NOT NULL DEFAULT 'pendiente',
  ultimo_mensaje text NOT NULL DEFAULT ''
);

INSERT INTO public.sync_control (modulo)
VALUES ('ventas'), ('stock'), ('compras')
ON CONFLICT (modulo) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.sync_dias (
  modulo text NOT NULL CHECK (modulo IN ('ventas', 'stock', 'compras')),
  fecha date NOT NULL,
  estado text NOT NULL CHECK (estado IN ('abierto', 'cerrado')),
  filas_leidas integer NOT NULL DEFAULT 0,
  filas_nuevas integer NOT NULL DEFAULT 0,
  filas_duplicadas integer NOT NULL DEFAULT 0,
  modo text NOT NULL DEFAULT 'real' CHECK (modo IN ('real', 'sandbox')),
  ultima_sync_en timestamptz NOT NULL DEFAULT now(),
  cerrado_en timestamptz,
  PRIMARY KEY (modulo, fecha)
);

CREATE INDEX IF NOT EXISTS idx_sync_dias_fecha_desc
  ON public.sync_dias (modulo, fecha DESC);

ALTER TABLE public.sync_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_dias ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.sync_control FROM anon;
REVOKE ALL ON TABLE public.sync_dias FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sync_control TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sync_dias TO authenticated;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='sync_control' AND policyname='sync_control_equipo_select') THEN
    CREATE POLICY sync_control_equipo_select
      ON public.sync_control FOR SELECT TO authenticated
      USING (public.es_usuario_equipo());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='sync_control' AND policyname='sync_control_admin_all') THEN
    CREATE POLICY sync_control_admin_all
      ON public.sync_control FOR ALL TO authenticated
      USING (public.es_administrador())
      WITH CHECK (public.es_administrador());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='sync_dias' AND policyname='sync_dias_equipo_select') THEN
    CREATE POLICY sync_dias_equipo_select
      ON public.sync_dias FOR SELECT TO authenticated
      USING (public.es_usuario_equipo());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='sync_dias' AND policyname='sync_dias_admin_all') THEN
    CREATE POLICY sync_dias_admin_all
      ON public.sync_dias FOR ALL TO authenticated
      USING (public.es_administrador())
      WITH CHECK (public.es_administrador());
  END IF;
END
$$;
