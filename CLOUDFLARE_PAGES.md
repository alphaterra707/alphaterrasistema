# Despliegue en Cloudflare Pages + Puente central DXN OBS6

## Arquitectura
1. **Cloudflare Pages (acceso desde cualquier PC o celular):**
   - Cada vendedor y el administrador ingresan con su propia cuenta (Supabase Auth).
   - Múltiples personas trabajan al mismo tiempo sin cerrarse la sesión entre sí.
   - Consultan Stock, Socios, Tienda y cargan **Cash Bills (ventas)** y **Órdenes de Compra** en `cola_operaciones` (Supabase).
2. **PC principal con `Iniciar.cmd` (Puente único hacia DXN OBS6):**
   - Mantiene **una sola sesión oficial activa de DXN OBS6** (abierta por el administrador con CAPTCHA).
   - Sincroniza lecturas hacia Supabase y procesa la cola de pedidos en serie (de a uno por vez) sin que DXN cierre la sesión.

## Pasos para subir a Cloudflare Pages
1. Subí la carpeta `DXN_Stock_Real` a un repositorio Git privado (`.env.local` y `dist/` ya están excluidos en `.gitignore`).
2. En **Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git**:
   - **Root directory:** `DXN_Stock_Real` (o raíz si el repo solo contiene esa carpeta).
   - **Build command:** `python3 build_cloudflare.py`
   - **Build output directory:** `dist`
3. En **Settings → Environment variables**, cargá:
   - `VITE_SUPABASE_URL` = URL de tu proyecto Supabase
   - `VITE_SUPABASE_PUBLISHABLE_KEY` = tu publishable key de Supabase
4. Desplegá. Todos tus vendedores podrán entrar desde cualquier lugar con su email y contraseña creados por vos.
