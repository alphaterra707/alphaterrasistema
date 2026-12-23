-- ============================================================================
-- SISTEMA DXN — Migración 009: Sesión DXN Compartida Multi-Terminal (Cifrada)
-- Archivo: supabase/migrations/009_sesion_dxn_compartida.sql
--
-- 100% aditiva e idempotente.
-- Permite que múltiples PCs / celulares del equipo trabajen simultáneamente en
-- Vercel compartiendo la única sesión temporal de DXN OBS6 sin pisarse ni
-- cerrarse entre sí.
--
-- Seguridad:
--   - NUNCA guarda usuario, contraseña ni CAPTCHA de DXN.
--   - Guarda únicamente la cookie temporal de sesión DXN cifrada con Fernet
--     (ilegible sin SESSION_SECRET privado del servidor Vercel).
--   - Protegida por RLS: solo usuarios activos de public.equipo_usuarios.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.dxn_sesion_compartida (
  id text PRIMARY KEY DEFAULT 'central',
  token_cifrado text NOT NULL DEFAULT '',
  iniciado_por uuid DEFAULT auth.uid() REFERENCES auth.users(id),
  iniciado_por_nombre text NOT NULL DEFAULT '',
  actualizado_en timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.dxn_sesion_compartida (id, token_cifrado)
VALUES ('central', '')
ON CONFLICT (id) DO NOTHING;

REVOKE ALL ON public.dxn_sesion_compartida FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON public.dxn_sesion_compartida TO authenticated;

ALTER TABLE public.dxn_sesion_compartida ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS dxn_sesion_equipo_all ON public.dxn_sesion_compartida;
CREATE POLICY dxn_sesion_equipo_all ON public.dxn_sesion_compartida
  FOR ALL TO authenticated
  USING ((SELECT public.es_usuario_equipo()))
  WITH CHECK ((SELECT public.es_usuario_equipo()));
