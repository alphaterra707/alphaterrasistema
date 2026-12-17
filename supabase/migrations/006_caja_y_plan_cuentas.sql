-- ============================================================================
-- SISTEMA DXN — Migración 006: Caja Diaria, Caja General y Plan de Cuentas
-- Archivo: supabase/migrations/006_caja_y_plan_cuentas.sql
--
-- 100% aditiva e idempotente (no modifica ni borra tablas existentes).
-- Plan de cuentas simple para control real del día a día:
--   - Cajas: Caja Día a Día (efectivo), Caja General (efectivo), Banco / Transferencias
--   - Plan de cuentas: Ingresos (Efectivo, Transferencia, IOC, Otros) y
--     Gastos (Alquiler, Empleados, Mercadería DXN, Servicios, Impuestos, Envíos, Varios, Retiros)
--   - Movimientos: Ingreso, Gasto y Transferencia interna entre cajas (sin distorsionar resultados)
-- ============================================================================

-- 1. Cajas
CREATE TABLE IF NOT EXISTS public.cajas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  codigo text NOT NULL UNIQUE,
  nombre text NOT NULL,
  tipo text NOT NULL DEFAULT 'efectivo' CHECK (tipo IN ('efectivo', 'banco')),
  descripcion text NOT NULL DEFAULT '',
  saldo_inicial numeric(14, 2) NOT NULL DEFAULT 0,
  orden int NOT NULL DEFAULT 1,
  activa boolean NOT NULL DEFAULT true,
  creado_en timestamptz NOT NULL DEFAULT now(),
  actualizado_en timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_cajas_upd ON public.cajas;
CREATE TRIGGER trg_cajas_upd
  BEFORE UPDATE ON public.cajas
  FOR EACH ROW
  EXECUTE FUNCTION public.set_actualizado_en();

INSERT INTO public.cajas (codigo, nombre, tipo, descripcion, orden) VALUES
  ('caja_diaria',  'Caja Día a Día',          'efectivo', 'Efectivo diario del local (ventas del día y gastos chicos)', 1),
  ('caja_general', 'Caja General',            'efectivo', 'Efectivo guardado / administración (retiros y pagos grandes)', 2),
  ('banco_transf', 'Banco / Transferencias',  'banco',    'Ingresos y pagos por transferencia bancaria o billetera virtual', 3)
ON CONFLICT (codigo) DO NOTHING;

-- 2. Plan de Cuentas sencillo (Ingresos y Gastos)
CREATE TABLE IF NOT EXISTS public.plan_cuentas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  codigo text NOT NULL UNIQUE,
  nombre text NOT NULL,
  tipo text NOT NULL CHECK (tipo IN ('ingreso', 'egreso')),
  orden int NOT NULL DEFAULT 10,
  activa boolean NOT NULL DEFAULT true,
  creado_en timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.plan_cuentas (codigo, nombre, tipo, orden) VALUES
  -- Ingresos
  ('ING-EFEC',   'Ventas en Efectivo',            'ingreso', 1),
  ('ING-TRANSF', 'Ventas por Transferencia',      'ingreso', 2),
  ('ING-IOC',    'Ventas Paquetes IOC',           'ingreso', 3),
  ('ING-OTROS',  'Otros Ingresos',                'ingreso', 4),
  -- Gastos
  ('GAS-ALQ',    'Alquiler',                      'egreso',  10),
  ('GAS-EMP',    'Sueldos y Empleados',           'egreso',  11),
  ('GAS-MERC',   'Compra de Mercadería DXN',      'egreso',  12),
  ('GAS-SERV',   'Servicios (Luz, Agua, Internet)','egreso', 13),
  ('GAS-IMP',    'Impuestos y Contador',          'egreso',  14),
  ('GAS-ENV',    'Fletes y Envíos',               'egreso',  15),
  ('GAS-VAR',    'Gastos Varios / Insumos',       'egreso',  16),
  ('GAS-RET',    'Retiros Personales',            'egreso',  17)
ON CONFLICT (codigo) DO NOTHING;

-- 3. Movimientos de Caja
CREATE TABLE IF NOT EXISTS public.caja_movimientos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  fecha date NOT NULL DEFAULT CURRENT_DATE,
  tipo text NOT NULL CHECK (tipo IN ('ingreso', 'egreso', 'transferencia_salida', 'transferencia_entrada')),
  caja_id uuid NOT NULL REFERENCES public.cajas(id),
  caja_relacionada_id uuid REFERENCES public.cajas(id),
  cuenta_id uuid REFERENCES public.plan_cuentas(id),
  medio_pago text NOT NULL DEFAULT 'efectivo' CHECK (medio_pago IN ('efectivo', 'transferencia', 'otro')),
  monto numeric(14, 2) NOT NULL CHECK (monto > 0),
  descripcion text NOT NULL DEFAULT '',
  referencia text,
  grupo_transferencia uuid,
  creado_por uuid DEFAULT auth.uid() REFERENCES auth.users(id),
  creado_por_nombre text NOT NULL DEFAULT '',
  creado_en timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_caja_mov_fecha ON public.caja_movimientos (fecha DESC, creado_en DESC);
CREATE INDEX IF NOT EXISTS idx_caja_mov_caja  ON public.caja_movimientos (caja_id, fecha DESC);
CREATE INDEX IF NOT EXISTS idx_caja_mov_grupo ON public.caja_movimientos (grupo_transferencia) WHERE grupo_transferencia IS NOT NULL;

-- 4. Vista de Saldos en vivo por Caja (saldo_inicial + entradas - salidas)
CREATE OR REPLACE VIEW public.v_cajas_saldo
WITH (security_invoker = true) AS
SELECT
  c.id,
  c.codigo,
  c.nombre,
  c.tipo,
  c.descripcion,
  c.saldo_inicial,
  c.orden,
  c.activa,
  COALESCE(SUM(CASE WHEN m.tipo IN ('ingreso', 'transferencia_entrada') THEN m.monto ELSE 0 END), 0)::numeric(14, 2) AS total_entradas,
  COALESCE(SUM(CASE WHEN m.tipo IN ('egreso', 'transferencia_salida')   THEN m.monto ELSE 0 END), 0)::numeric(14, 2) AS total_salidas,
  (c.saldo_inicial + COALESCE(SUM(
    CASE
      WHEN m.tipo IN ('ingreso', 'transferencia_entrada') THEN m.monto
      WHEN m.tipo IN ('egreso', 'transferencia_salida')   THEN -m.monto
      ELSE 0
    END
  ), 0))::numeric(14, 2) AS saldo_actual
FROM public.cajas c
LEFT JOIN public.caja_movimientos m ON m.caja_id = c.id
GROUP BY c.id
ORDER BY c.orden, c.nombre;

-- 5. Permisos explícitos para usuarios autenticados
REVOKE ALL ON public.v_cajas_saldo FROM PUBLIC;
GRANT SELECT ON public.v_cajas_saldo TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cajas TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.plan_cuentas TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.caja_movimientos TO authenticated;

-- 6. RLS (Equipo activo lee y registra movimientos; Admin configura cajas, cuentas y elimina)
ALTER TABLE public.cajas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_cuentas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.caja_movimientos ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS cajas_equipo_select ON public.cajas;
CREATE POLICY cajas_equipo_select ON public.cajas
  FOR SELECT TO authenticated USING (public.es_usuario_equipo());

DROP POLICY IF EXISTS cajas_admin_all ON public.cajas;
CREATE POLICY cajas_admin_all ON public.cajas
  FOR ALL TO authenticated USING (public.es_administrador()) WITH CHECK (public.es_administrador());

DROP POLICY IF EXISTS plan_cuentas_equipo_select ON public.plan_cuentas;
CREATE POLICY plan_cuentas_equipo_select ON public.plan_cuentas
  FOR SELECT TO authenticated USING (public.es_usuario_equipo());

DROP POLICY IF EXISTS plan_cuentas_admin_all ON public.plan_cuentas;
CREATE POLICY plan_cuentas_admin_all ON public.plan_cuentas
  FOR ALL TO authenticated USING (public.es_administrador()) WITH CHECK (public.es_administrador());

DROP POLICY IF EXISTS caja_mov_equipo_select ON public.caja_movimientos;
CREATE POLICY caja_mov_equipo_select ON public.caja_movimientos
  FOR SELECT TO authenticated USING (public.es_usuario_equipo());

DROP POLICY IF EXISTS caja_mov_equipo_insert ON public.caja_movimientos;
CREATE POLICY caja_mov_equipo_insert ON public.caja_movimientos
  FOR INSERT TO authenticated WITH CHECK (public.es_usuario_equipo());

DROP POLICY IF EXISTS caja_mov_admin_delete ON public.caja_movimientos;
CREATE POLICY caja_mov_admin_delete ON public.caja_movimientos
  FOR DELETE TO authenticated USING (public.es_administrador());

DROP POLICY IF EXISTS caja_mov_admin_update ON public.caja_movimientos;
CREATE POLICY caja_mov_admin_update ON public.caja_movimientos
  FOR UPDATE TO authenticated USING (public.es_administrador()) WITH CHECK (public.es_administrador());
