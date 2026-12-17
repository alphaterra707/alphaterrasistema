"""Genera la carpeta estática dist/ lista para desplegar en Cloudflare Pages.

Uso en Cloudflare Pages:
  - Build command: python build_cloudflare.py
  - Build output directory: dist
  - Environment variables (en el panel de Cloudflare Pages, nunca en Git):
      VITE_SUPABASE_URL
      VITE_SUPABASE_PUBLISHABLE_KEY
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"


def leer_env_local() -> dict[str, str]:
    vals: dict[str, str] = {}
    p = ROOT / ".env.local"
    if p.is_file():
        for line in p.read_text(encoding="utf-8").splitlines():
            t = line.strip()
            if not t or t.startswith("#") or "=" not in t:
                continue
            k, v = t.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    return vals


def main() -> None:
    env_local = leer_env_local()
    url = (os.environ.get("VITE_SUPABASE_URL") or env_local.get("VITE_SUPABASE_URL") or "").strip().rstrip("/")
    key = (
        os.environ.get("VITE_SUPABASE_PUBLISHABLE_KEY")
        or env_local.get("VITE_SUPABASE_PUBLISHABLE_KEY")
        or ""
    ).strip()

    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir(parents=True, exist_ok=True)

    # Mantener la misma estructura de rutas que app.py:
    # / -> tienda pública, /panel -> panel unificado multiusuario
    if (ROOT / "tienda.html").is_file():
        shutil.copy2(ROOT / "tienda.html", DIST / "index.html")
        shutil.copy2(ROOT / "tienda.html", DIST / "tienda.html")
    else:
        shutil.copy2(ROOT / "stock.html", DIST / "index.html")
    shutil.copy2(ROOT / "stock.html", DIST / "panel.html")
    shutil.copy2(ROOT / "supabase_client.js", DIST / "supabase_client.js")
    shutil.copy2(ROOT / "panel_unificado.js", DIST / "panel_unificado.js")
    if (ROOT / "VERSION.json").is_file():
        shutil.copy2(ROOT / "VERSION.json", DIST / "VERSION.json")

    # Generar config.js con las variables de entorno del build (nunca versionar dist/)
    cfg_payload = json.dumps({"url": url, "publishableKey": key}, ensure_ascii=False)
    (DIST / "config.js").write_text(
        f"window.__SUPABASE_CONFIG__ = {cfg_payload};\n",
        encoding="utf-8",
    )

    # Redirecciones limpias en Cloudflare Pages
    (DIST / "_redirects").write_text(
        "/panel /panel.html 200\n/admin /panel.html 302\n/tienda /tienda.html 200\n",
        encoding="utf-8",
    )

    print(f"Build Cloudflare Pages listo en {DIST} (configured={bool(url and key)})")


if __name__ == "__main__":
    main()
