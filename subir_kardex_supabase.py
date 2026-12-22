"""Sube una sola vez tus datos locales de SQLite (Kardex + Facturas ARCA) a Supabase.

Requisitos previos:
  1. Haber ejecutado supabase/migrations/008_arca_y_kardex_nube.sql en Supabase SQL Editor.
  2. Tener .env.local con VITE_SUPABASE_URL y VITE_SUPABASE_PUBLISHABLE_KEY.

Uso interactivo (no guarda ni imprime contraseñas):
  py -3.10 subir_kardex_supabase.py
"""

from __future__ import annotations

import getpass
import json
import sqlite3
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
KARDEX_DB = ROOT / "kardex_recibos_index.sqlite"
ARCA_DB = ROOT / "arca_facturas.sqlite"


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


def login_supabase(url: str, apikey: str, email: str, password: str) -> str:
    body = json.dumps({"email": email, "password": password}).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/auth/v1/token?grant_type=password",
        data=body,
        headers={"apikey": apikey, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        data = json.loads(r.read().decode("utf-8"))
        tok = data.get("access_token")
        if not tok:
            raise RuntimeError("Supabase no devolvió access_token.")
        return tok


def post_batch(url: str, apikey: str, token: str, table: str, on_conflict: str, rows: list[dict]) -> None:
    if not rows:
        return
    body = json.dumps(rows, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/rest/v1/{table}?on_conflict={on_conflict}",
        data=body,
        headers={
            "apikey": apikey,
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Prefer": "resolution=merge-duplicates,return=minimal",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=45):
            return
    except urllib.error.HTTPError as e:
        err = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Error HTTP {e.code} subiendo lote a {table}: {err[:300]}") from e


def main() -> None:
    env = leer_env_local()
    url = (env.get("VITE_SUPABASE_URL") or "").rstrip("/")
    apikey = env.get("VITE_SUPABASE_PUBLISHABLE_KEY") or ""
    if not url or not apikey:
        raise SystemExit("Falta VITE_SUPABASE_URL o VITE_SUPABASE_PUBLISHABLE_KEY en .env.local")

    email = input("Email de tu cuenta admin de Supabase: ").strip()
    password = getpass.getpass("Contraseña de Supabase: ")
    token = login_supabase(url, apikey, email, password)
    print("Login Supabase OK.")

    if KARDEX_DB.is_file():
        conn = sqlite3.connect(str(KARDEX_DB))
        try:
            rec_rows = conn.execute(
                "SELECT numero_transaccion, fecha_iso, codigo_socio, nombre_socio, items_count, tipo, receipt_url FROM recibos_indexados"
            ).fetchall()
            print(f"Subiendo {len(rec_rows)} recibos a kardex_recibos_nube...")
            batch = []
            for idx, r in enumerate(rec_rows, 1):
                batch.append(
                    {
                        "numero_transaccion": r[0],
                        "fecha_iso": r[1] or "",
                        "codigo_socio": r[2] or "",
                        "nombre_socio": r[3] or "",
                        "items_count": int(r[4] or 0),
                        "tipo": r[5] or "venta",
                        "receipt_url": r[6] or "",
                    }
                )
                if len(batch) >= 500:
                    post_batch(url, apikey, token, "kardex_recibos_nube", "numero_transaccion", batch)
                    print(f"  recibos: {idx}/{len(rec_rows)}")
                    batch = []
            if batch:
                post_batch(url, apikey, token, "kardex_recibos_nube", "numero_transaccion", batch)
                print(f"  recibos: {len(rec_rows)}/{len(rec_rows)}")

            it_rows = conn.execute(
                "SELECT numero_transaccion, fecha_iso, codigo_socio, nombre_socio, codigo_lote, codigo_base, nombre_producto, cantidad, tipo FROM venta_items"
            ).fetchall()
            print(f"Subiendo {len(it_rows)} ítems a kardex_venta_items_nube...")
            # Deduplicar por clave única (numero_transaccion, codigo_lote, tipo) dentro de cada lote
            dedup: dict[tuple[str, str, str], dict] = {}
            for r in it_rows:
                k = (str(r[0]), str(r[4] or r[5] or ""), str(r[8] or "venta"))
                if k in dedup:
                    dedup[k]["cantidad"] = round(dedup[k]["cantidad"] + float(r[7] or 0), 2)
                else:
                    dedup[k] = {
                        "numero_transaccion": k[0],
                        "fecha_iso": r[1] or "",
                        "codigo_socio": r[2] or "",
                        "nombre_socio": r[3] or "",
                        "codigo_lote": k[1],
                        "codigo_base": str(r[5] or "").upper(),
                        "nombre_producto": r[6] or "",
                        "cantidad": float(r[7] or 0),
                        "tipo": k[2],
                    }
            all_items = list(dedup.values())
            for i in range(0, len(all_items), 500):
                chunk = all_items[i : i + 500]
                post_batch(url, apikey, token, "kardex_venta_items_nube", "numero_transaccion,codigo_lote,tipo", chunk)
                print(f"  ítems: {min(i + len(chunk), len(all_items))}/{len(all_items)}")
        finally:
            conn.close()

    if ARCA_DB.is_file():
        conn = sqlite3.connect(str(ARCA_DB))
        conn.row_factory = sqlite3.Row
        try:
            facs = conn.execute("SELECT * FROM facturas_arca ORDER BY id ASC").fetchall()
            if facs:
                print(f"Subiendo {len(facs)} facturas ARCA a arca_facturas...")
                rows_f = []
                for f in facs:
                    try:
                        its = json.loads(f["items_json"] or "[]")
                    except Exception:
                        its = []
                    rows_f.append(
                        {
                            "entorno": f["entorno"],
                            "fecha": f["fecha"],
                            "pto_vta": int(f["pto_vta"]),
                            "cbte_tipo": int(f["cbte_tipo"]),
                            "cbte_nro": int(f["cbte_nro"]),
                            "letra": f["letra"],
                            "tipo_nombre": f["tipo_nombre"],
                            "cliente_nombre": f["cliente_nombre"],
                            "doc_tipo": int(f["doc_tipo"]),
                            "doc_nro": str(f["doc_nro"]),
                            "cond_iva_receptor": int(f["cond_iva_receptor"]),
                            "items_json": its,
                            "imp_neto": float(f["imp_neto"]),
                            "imp_iva": float(f["imp_iva"]),
                            "imp_total": float(f["imp_total"]),
                            "cae": f["cae"],
                            "cae_vto": f["cae_vto"],
                            "qr_url": f["qr_url"],
                            "venta_dxn_num": f["venta_dxn_num"] or "",
                            "whatsapp": f["whatsapp"] or "",
                            "observaciones": f["observaciones"] or "",
                        }
                    )
                post_batch(url, apikey, token, "arca_facturas", "entorno,pto_vta,cbte_tipo,cbte_nro", rows_f)
                print("  facturas ARCA OK.")
        finally:
            conn.close()

    print("MIGRACIÓN COMPLETADA CON ÉXITO.")


if __name__ == "__main__":
    main()
