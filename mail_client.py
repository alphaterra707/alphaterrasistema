"""Cliente de correo Gmail/SMTP + generador automático de PDF A4 (Compras y Devoluciones DXN).

Funciona 100% en PC local y en Vercel Serverless (sin depender de Chrome para el PDF):
- Cifra la contraseña de aplicación con Fernet (SESSION_SECRET) antes de guardarla en Supabase o disco local.
- Genera PDF A4 limpio con fpdf2 para Órdenes de Compra y Solicitudes de Devolución/Reclamo.
- Envía correo HTML + texto plano + PDF automático adjunto + archivos adjuntos del usuario (comprobantes/fotos).
- Nunca expone contraseñas al navegador ni guarda secretos en Git.
"""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import html as html_lib
import calendar
import io
import json
import math
import mimetypes
import os
import re
import smtplib
import ssl
from email.message import EmailMessage
from email.utils import formataddr
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet
from fpdf import FPDF

import arca_client as _arca

BASE_DIR = Path(__file__).resolve().parent
IS_VERCEL = bool(os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV"))
LOCAL_MAIL_CFG_PATH = (
    Path("/tmp/dxn_mail_config.json") if IS_VERCEL else (BASE_DIR / "arca_certs" / "mail_config.json")
)

PRESETS_SMTP = {
    "gmail": ("smtp.gmail.com", 587),
    "outlook": ("smtp-mail.outlook.com", 587),
    "custom": ("", 587),
}

DEFAULT_MAIL_CFG: dict[str, Any] = {
    "proveedor": "gmail",
    "smtp_host": "smtp.gmail.com",
    "smtp_port": 587,
    "smtp_user": "",
    "smtp_pass_cifrada": "",
    "remitente_nombre": "Centro de Servicio DXN 610034508",
    "email_compras": "sales.arg@dxn2u.com",
    "email_devoluciones": "",
    "email_cc": "",
    "firma_texto": "Daniel Roberto Ruiz\nCentro de Servicio DXN 610034508\nSalta 707 - San Salvador de Jujuy",
}


def _fernet_mail() -> Fernet:
    raw_secret = (
        os.environ.get("SESSION_SECRET")
        or os.environ.get("VITE_SUPABASE_PUBLISHABLE_KEY")
        or "dxn-local-session-secret-v1"
    )
    key = base64.urlsafe_b64encode(hashlib.sha256(raw_secret.encode("utf-8")).digest())
    return Fernet(key)


def _cifrar_clave(clave_plana: str) -> str:
    if not clave_plana:
        return ""
    return _fernet_mail().encrypt(clave_plana.encode("utf-8")).decode("ascii")


def _descifrar_clave(tok: str) -> str:
    if not tok:
        return ""
    try:
        return _fernet_mail().decrypt(tok.encode("ascii")).decode("utf-8")
    except Exception:
        return ""


def _limpiar_latin1(txt: Any) -> str:
    """Convierte caracteres Unicode (tildes/ñ se preservan; reemplaza guiones/emojis fuera de latin-1) para FPDF core fonts."""
    s = str(txt or "")
    reemplazos = {
        "\u2014": "-",
        "\u2013": "-",
        "\u2022": "*",
        "\u00b7": "-",
        "\u201c": '"',
        "\u201d": '"',
        "\u2018": "'",
        "\u2019": "'",
        "\u2026": "...",
        "\u2264": "<=",
        "\u2265": ">=",
        "\u2192": "->",
        "\u00d7": "x",
    }
    for k, v in reemplazos.items():
        s = s.replace(k, v)
    return s.encode("latin-1", errors="ignore").decode("latin-1")


def _fmt_ars(v: float) -> str:
    s = f"{float(v or 0):,.2f}"
    return "$ " + s.replace(",", "X").replace(".", ",").replace("X", ".")


def _fmt_num(v: float) -> str:
    s = f"{float(v or 0):,.2f}"
    return s.replace(",", "X").replace(".", ",").replace("X", ".")


def _fmt_cant(v: float) -> str:
    f = float(v or 0)
    return str(int(f)) if abs(f - int(f)) < 0.001 else f"{f:.2f}"


def cargar_config_mail_interna(sb_ctx: dict[str, str] | None = None) -> dict[str, Any]:
    cfg = dict(DEFAULT_MAIL_CFG)

    # 1. Respaldo local (PC)
    if LOCAL_MAIL_CFG_PATH.is_file():
        try:
            raw = json.loads(LOCAL_MAIL_CFG_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg.update(raw)
        except Exception:
            pass

    # 2. Supabase mail_config (fuente compartida en nube / Vercel)
    sb_rows = _arca._sb_rest_arca(sb_ctx, "GET", "mail_config?select=*&id=eq.principal&limit=1")
    if isinstance(sb_rows, list) and sb_rows and isinstance(sb_rows[0], dict):
        row = sb_rows[0]
        for k in DEFAULT_MAIL_CFG:
            if k in row and row[k] is not None:
                if k == "smtp_pass_cifrada" and not row[k] and cfg.get("smtp_pass_cifrada"):
                    continue
                cfg[k] = row[k]

    # 3. Variables de entorno opcionales (Vercel / local) como fallback si faltan datos
    if not cfg.get("smtp_user") and os.environ.get("SMTP_USER"):
        cfg["smtp_user"] = os.environ["SMTP_USER"].strip()
    if os.environ.get("SMTP_HOST"):
        cfg["smtp_host"] = os.environ["SMTP_HOST"].strip()
    if os.environ.get("SMTP_PORT"):
        try:
            cfg["smtp_port"] = int(os.environ["SMTP_PORT"])
        except ValueError:
            pass
    if not cfg.get("smtp_pass_cifrada") and os.environ.get("SMTP_PASS"):
        cfg["smtp_pass_cifrada"] = _cifrar_clave(os.environ["SMTP_PASS"].strip())

    cfg["smtp_port"] = int(cfg.get("smtp_port") or 587)
    return cfg


def config_mail_publica(sb_ctx: dict[str, str] | None = None) -> dict[str, Any]:
    cfg = cargar_config_mail_interna(sb_ctx)
    clave_ok = bool(_descifrar_clave(cfg.get("smtp_pass_cifrada") or ""))
    out = {k: v for k, v in cfg.items() if k != "smtp_pass_cifrada"}
    out["tiene_clave"] = clave_ok
    out["configurado"] = bool(out.get("smtp_user") and out.get("smtp_host") and clave_ok)
    return out


def guardar_config_mail(data: dict[str, Any], sb_ctx: dict[str, str] | None = None) -> dict[str, Any]:
    cfg = cargar_config_mail_interna(sb_ctx)
    prov = str(data.get("proveedor") or cfg.get("proveedor") or "gmail").strip().lower()
    if prov not in PRESETS_SMTP:
        prov = "custom"
    cfg["proveedor"] = prov
    if prov in ("gmail", "outlook"):
        host_def, port_def = PRESETS_SMTP[prov]
        cfg["smtp_host"] = str(data.get("smtp_host") or host_def).strip() or host_def
        cfg["smtp_port"] = int(data.get("smtp_port") or port_def)
    else:
        cfg["smtp_host"] = str(data.get("smtp_host") or cfg.get("smtp_host") or "").strip()
        cfg["smtp_port"] = int(data.get("smtp_port") or cfg.get("smtp_port") or 587)

    for campo in ("smtp_user", "remitente_nombre", "email_compras", "email_devoluciones", "email_cc", "firma_texto"):
        if campo in data and data[campo] is not None:
            cfg[campo] = str(data[campo]).strip()

    nueva_clave = str(data.get("smtp_pass") or "").strip()
    if nueva_clave:
        # En Gmail, Google muestra la contraseña de aplicación con espacios (xxxx xxxx xxxx xxxx); quitar espacios
        if prov == "gmail":
            nueva_clave = re.sub(r"\s+", "", nueva_clave)
        cfg["smtp_pass_cifrada"] = _cifrar_clave(nueva_clave)

    if not cfg.get("smtp_user") or "@" not in cfg["smtp_user"]:
        raise ValueError("Ingresá una dirección de correo válida (ej. tucorreo@gmail.com).")
    if not cfg.get("smtp_host"):
        raise ValueError("Ingresá el servidor SMTP.")

    # Guardar respaldo local (excluido de Git)
    try:
        LOCAL_MAIL_CFG_PATH.parent.mkdir(parents=True, exist_ok=True)
        LOCAL_MAIL_CFG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except Exception:
        pass

    # Guardar en Supabase (compartido en Vercel y todas las terminales)
    sb_payload = {
        "id": "principal",
        **{k: cfg.get(k) for k in DEFAULT_MAIL_CFG},
        "actualizado_en": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
    }
    sb_res = _arca._sb_rest_arca(
        sb_ctx,
        "POST",
        "mail_config?on_conflict=id",
        sb_payload,
        prefer="resolution=merge-duplicates,return=minimal",
    )
    pub = config_mail_publica(sb_ctx)
    pub["guardado_nube"] = sb_res is not None
    return pub


MESES_ES = [
    "", "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
    "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
]

DXN_CATALOGO_COMPRA_OFICIAL: list[dict[str, Any]] = [
    {"codigo": "FB093", "desc_en": "DXN Coffee 3 in 1", "desc_es": "Café 3 en 1 DXN", "iva": "21%", "precio": 47031.19, "sv": 12.60, "pv": 4.60, "min": 36},
    {"codigo": "FB094", "desc_en": "DXN Black Coffee", "desc_es": "Café Negro DXN", "iva": "21%", "precio": 45714.31, "sv": 12.30, "pv": 4.60, "min": 80},
    {"codigo": "FB215", "desc_en": "DXN Lion's Mane Coffee", "desc_es": "Café con Melena de León DXN", "iva": "21%", "precio": 48536.19, "sv": 11.60, "pv": 8.30, "min": 36},
    {"codigo": "FB219", "desc_en": "DXN Aloe Vita", "desc_es": "Bebida de Aloe Vera DXN", "iva": "21%", "precio": 16743.10, "sv": 4.50, "pv": 3.00, "min": 18},
    {"codigo": "FB223", "desc_en": "DXN Zhitea", "desc_es": "Té Zhitea DXN", "iva": "21%", "precio": 47031.19, "sv": 13.30, "pv": 5.50, "min": 24},
    {"codigo": "FB250", "desc_en": "DXN Lion's Mane Oocha", "desc_es": "Té Oocha con Melena de León DXN", "iva": "21%", "precio": 56625.55, "sv": 13.50, "pv": 8.30, "min": 22},
    {"codigo": "FB273", "desc_en": "DXN Cocoshii", "desc_es": "Bebida de Cacao Cocoshii DXN", "iva": "21%", "precio": 54556.18, "sv": 14.70, "pv": 6.00, "min": 20},
    {"codigo": "FB274", "desc_en": "DXN Shiitake Coffee 3 in 1", "desc_es": "Café con Shiitake 3 en 1 DXN", "iva": "21%", "precio": 47031.19, "sv": 12.60, "pv": 4.60, "min": 36},
    {"codigo": "FB276", "desc_en": "DXN Shiitake Coffee 3 in 1 Lite", "desc_es": "Café con Shiitake 3 en 1 Lite DXN", "iva": "21%", "precio": 45902.44, "sv": 12.40, "pv": 4.60, "min": 36},
    {"codigo": "FB277", "desc_en": "DXN Shiitake Cream Coffee", "desc_es": "Café con Crema y Shiitake DXN", "iva": "21%", "precio": 47595.56, "sv": 12.80, "pv": 5.90, "min": 36},
    {"codigo": "FB278", "desc_en": "DXN Lemonshii", "desc_es": "Té con Limón y Shiitake DXN", "iva": "21%", "precio": 34991.20, "sv": 9.50, "pv": 4.70, "min": 36},
    {"codigo": "FB281", "desc_en": "DXN Shiitake Mocha", "desc_es": "Café Moca con Shiitake DXN", "iva": "21%", "precio": 55308.68, "sv": 14.90, "pv": 6.50, "min": 36},
    {"codigo": "FB284", "desc_en": "DXN White Coffee Shino", "desc_es": "Café Blanco Shino DXN", "iva": "21%", "precio": 55496.80, "sv": 14.90, "pv": 7.00, "min": 22},
    {"codigo": "FB344", "desc_en": "DXN Shii Latte", "desc_es": "Café Latte con Shiitake DXN", "iva": "21%", "precio": 55496.80, "sv": 14.90, "pv": 7.00, "min": 22},
    {"codigo": "FB382", "desc_en": "DXN Lion's Mane Lemon Tea", "desc_es": "Té de Limón con Melena de León DXN", "iva": "21%", "precio": 41763.69, "sv": 9.90, "pv": 5.50, "min": 36},
    {"codigo": "FB395", "desc_en": "DXN Lion's Mane Coffee Latte", "desc_es": "Café Latte con Melena de León DXN", "iva": "21%", "precio": 48536.19, "sv": 11.60, "pv": 8.30, "min": 36},
    {"codigo": "FB396", "desc_en": "DXN Lion's Mane Oocha Latte", "desc_es": "Té Oocha Latte con Melena de León DXN", "iva": "21%", "precio": 57566.17, "sv": 13.70, "pv": 8.10, "min": 36},
    {"codigo": "FB603", "desc_en": "DXN Honey with Lemon", "desc_es": "Miel con Limón DXN", "iva": "21%", "precio": 40446.82, "sv": 10.00, "pv": 10.60, "min": 24},
    {"codigo": "HF263", "desc_en": "DXN Spirulina Powder 50g (doypack)", "desc_es": "Espirulina en Polvo 50g (doypack) DXN", "iva": "21%", "precio": 26713.71, "sv": 6.70, "pv": 5.60, "min": 10},
    {"codigo": "HF264", "desc_en": "DXN Spirulina Powder 50g", "desc_es": "Espirulina en Polvo 50g DXN", "iva": "21%", "precio": 26713.71, "sv": 6.70, "pv": 5.60, "min": 10},
    {"codigo": "HF265", "desc_en": "DXN Spirulina Capsule 30's", "desc_es": "Cápsulas de Espirulina x 30 DXN", "iva": "21%", "precio": 16178.73, "sv": 4.00, "pv": 3.40, "min": 10},
    {"codigo": "HF266", "desc_en": "DXN Turmeric Powder 50g (doypack)", "desc_es": "Cúrcuma en Polvo 50g (doypack) DXN", "iva": "21%", "precio": 27089.96, "sv": 6.80, "pv": 5.70, "min": 10},
    {"codigo": "HF267", "desc_en": "DXN Turmeric Powder 50g", "desc_es": "Cúrcuma en Polvo 50g DXN", "iva": "21%", "precio": 27089.96, "sv": 6.80, "pv": 5.70, "min": 10},
    {"codigo": "HF268", "desc_en": "DXN Turmeric Capsule 30's", "desc_es": "Cápsulas de Cúrcuma x 30 DXN", "iva": "21%", "precio": 16178.73, "sv": 4.10, "pv": 3.40, "min": 10},
    {"codigo": "HF269", "desc_en": "DXN Hibiscus Powder 50g (doypack)", "desc_es": "Hibisco en Polvo 50g (doypack) DXN", "iva": "21%", "precio": 30476.21, "sv": 7.60, "pv": 6.40, "min": 10},
    {"codigo": "HF270", "desc_en": "DXN Hibiscus Powder 50g", "desc_es": "Hibisco en Polvo 50g DXN", "iva": "21%", "precio": 30476.21, "sv": 7.60, "pv": 6.40, "min": 10},
    {"codigo": "HF271", "desc_en": "DXN Hibiscus Capsule 30's", "desc_es": "Cápsulas de Hibisco x 30 DXN", "iva": "21%", "precio": 18248.10, "sv": 4.60, "pv": 3.80, "min": 10},
    {"codigo": "HF272", "desc_en": "DXN Spirulina Powder 100g", "desc_es": "Espirulina en Polvo 100g DXN", "iva": "21%", "precio": 48536.19, "sv": 12.20, "pv": 10.20, "min": 10},
    {"codigo": "HF273", "desc_en": "DXN Pollen Tablet 30's", "desc_es": "Tabletas de Polen x 30 DXN", "iva": "21%", "precio": 15238.10, "sv": 3.80, "pv": 3.20, "min": 10},
    {"codigo": "PC004", "desc_en": "DXN Ganozhi Shampoo", "desc_es": "Shampú Ganozhi DXN", "iva": "21%", "precio": 36119.95, "sv": 9.10, "pv": 5.00, "min": 20},
    {"codigo": "PC005", "desc_en": "DXN Ganozhi Body Foam", "desc_es": "Gel de Baño Corporal Ganozhi DXN", "iva": "21%", "precio": 36119.95, "sv": 9.10, "pv": 5.00, "min": 20},
    {"codigo": "PC006", "desc_en": "DXN Ganozhi Toothpaste", "desc_es": "Pasta Dental Ganozhi DXN", "iva": "21%", "precio": 22386.85, "sv": 5.60, "pv": 3.00, "min": 40},
    {"codigo": "PC036", "desc_en": "DXN Ganozhi Soap", "desc_es": "Jabón Ganozhi DXN", "iva": "21%", "precio": 11475.61, "sv": 2.90, "pv": 1.50, "min": 150},
    {"codigo": "PC041", "desc_en": "DXN Toothbrush (For Adults)", "desc_es": "Cepillo Dental para Adultos DXN", "iva": "21%", "precio": 11851.86, "sv": 2.80, "pv": 1.50, "min": 30},
    {"codigo": "PC042", "desc_en": "DXN Toothbrush (For Children)", "desc_es": "Cepillo Dental para Niños DXN", "iva": "21%", "precio": 11851.86, "sv": 2.80, "pv": 1.50, "min": 30},
    {"codigo": "PC133", "desc_en": "DXN Gano Body Oil", "desc_es": "Aceite Corporal Gano DXN", "iva": "21%", "precio": 28783.09, "sv": 7.20, "pv": 3.80, "min": 20},
    {"codigo": "SC114", "desc_en": "DXN Organics Hydrating Cream", "desc_es": "Crema Hidratante Orgánica DXN", "iva": "21%", "precio": 31040.58, "sv": 7.80, "pv": 7.80, "min": 12},
    {"codigo": "SC115", "desc_en": "DXN Organics Firming Cream", "desc_es": "Crema Reafirmante Orgánica DXN", "iva": "21%", "precio": 31040.58, "sv": 7.80, "pv": 7.80, "min": 12},
    {"codigo": "SC116", "desc_en": "DXN Organics Moisturizing Cream", "desc_es": "Crema Humectante Orgánica DXN", "iva": "21%", "precio": 31040.58, "sv": 7.80, "pv": 7.80, "min": 12},
    {"codigo": "SC117", "desc_en": "DXN Ultra Nutritive Cream", "desc_es": "Crema Ultra Nutritiva DXN", "iva": "21%", "precio": 17871.85, "sv": 4.50, "pv": 4.50, "min": 24},
    {"codigo": "SC118", "desc_en": "DXN Deep Moisturizing Cream", "desc_es": "Crema Humectante Profunda DXN", "iva": "21%", "precio": 17871.85, "sv": 4.50, "pv": 4.50, "min": 24},
    {"codigo": "SC119", "desc_en": "DXN Maximum Hydration Cream", "desc_es": "Crema de Máxima Hidratación DXN", "iva": "21%", "precio": 17871.85, "sv": 4.50, "pv": 4.50, "min": 24},
    {"codigo": "SC120", "desc_en": "DXN Total Moisturizing Cream", "desc_es": "Crema Humectante Total DXN", "iva": "21%", "precio": 9594.36, "sv": 2.40, "pv": 2.40, "min": 24},
    {"codigo": "SC121", "desc_en": "DXN Smoothness and Nourishment Cream", "desc_es": "Crema Suavizante y Nutritiva DXN", "iva": "21%", "precio": 9594.36, "sv": 2.40, "pv": 2.40, "min": 24},
]


def redondeo_decenas_dxn(valor: float) -> float:
    """Regla oficial DXN Argentina: redondear en decenas (10,00).
    A partir de $ 5,00 ARS se redondea a la decena siguiente; menor a $ 5,00 a la decena menor.
    Usa aritmética exacta en centavos enteros para evitar errores de punto flotante."""
    centavos = int(round(float(valor or 0.0) * 100))
    if centavos <= 0:
        return 0.0
    decenas = centavos // 1000
    if (centavos % 1000) >= 500:
        decenas += 1
    return float(decenas * 10)


def generar_pdf_orden_compra_dxn_oficial(
    fecha_dmy: str,
    items: list[dict[str, Any]],
    datos_orden: dict[str, Any] | None = None,
    medio_pago: str = "Transferencia electrónica",
) -> bytes:
    """Replica fiel en 1 sola página A4 de la 'ORDEN DE COMPRA PARA CENTROS DE DISTRIBUCIÓN (ARGENTINA)' de DXN."""
    d = dict(datos_orden or {})
    hoy = dt.date.today()
    try:
        dd_s, mm_s, yy_s = (fecha_dmy or "").split("/")
        dia_n, mes_n, anio_n = int(dd_s), int(mm_s), int(yy_s)
    except Exception:
        dia_n, mes_n, anio_n = hoy.day, hoy.month, hoy.year
    ult_dia = calendar.monthrange(anio_n, mes_n)[1]
    mes_nom = MESES_ES[mes_n] if 1 <= mes_n <= 12 else str(mes_n)
    vigencia = str(d.get("vigencia") or f"Vigencia del 1 al {ult_dia} de {mes_nom} del {anio_n}").strip()

    nombre_dist = str(d.get("nombre") or "DANIEL ROBERTO RUIZ").strip()
    nro_dist = str(d.get("nro_distribuidor") or "610034508").strip()
    telefono = str(d.get("telefono") or "").strip()
    cuit_dni = str(d.get("cuit_dni") or "20-26988554-9").strip()
    calle = str(d.get("calle") or "SALTA 707").strip()
    localidad = str(d.get("localidad") or "SAN SALVADOR DE JUJUY").strip()
    email_dist = str(d.get("email") or "").strip()
    provincia = str(d.get("provincia") or "JUJUY").strip()
    cp = str(d.get("codigo_postal") or "4600").strip()
    cond_iva = str(d.get("condicion_iva") or "RI").strip().upper()
    agotados_txt = str(d.get("productos_agotados") or "").strip()
    cargo_envio = float(d.get("cargo_envio") if d.get("cargo_envio") is not None else 7200.0)
    metodo_pago = str(d.get("metodo_pago") or medio_pago or "Transferencia electrónica").strip()

    # Mapear cantidades y precios editados por el usuario
    items_map: dict[str, dict[str, Any]] = {}
    extras: list[dict[str, Any]] = []
    cods_oficiales = {r["codigo"] for r in DXN_CATALOGO_COMPRA_OFICIAL}
    alias_cod = {"FB343": "FB344", "PC007": "PC133"}
    for it in items or []:
        c_raw = str(it.get("codigo") or "").strip().upper()
        c_norm = alias_cod.get(c_raw, c_raw)
        cant = float(it.get("cantidad") or 0)
        if cant <= 0:
            continue
        if c_norm in cods_oficiales:
            prev = items_map.get(c_norm)
            if prev:
                prev["cantidad"] = float(prev["cantidad"]) + cant
            else:
                items_map[c_norm] = dict(it)
                items_map[c_norm]["cantidad"] = cant
        else:
            extras.append(dict(it))

    pdf = FPDF(orientation="P", unit="mm", format="A4")
    pdf.set_margins(6, 5, 6)
    pdf.set_auto_page_break(auto=False)
    pdf.add_page()

    W = 198.0
    X0 = 6.0
    NAVY = (26, 54, 93)
    BORDER = (186, 198, 212)
    PEACH = (252, 228, 214)
    BLUE_SOFT = (221, 235, 247)
    ROW_SEL = (232, 245, 233)

    # 1. Banner superior azul marino + insignia DXN Argentina
    y = 5.0
    pdf.set_fill_color(*NAVY)
    pdf.rect(X0, y, W - 32.0, 8.8, "F")
    pdf.set_xy(X0, y + 1.4)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font("Helvetica", "B", 11.2)
    pdf.cell(W - 32.0, 6.0, _limpiar_latin1("ORDEN DE COMPRA PARA CENTROS DE DISTRIBUCIÓN (ARGENTINA)"), align="C")

    # Insignia derecha DXN Argentina
    bx = X0 + W - 30.0
    pdf.set_draw_color(220, 226, 234)
    pdf.set_fill_color(255, 255, 255)
    pdf.rect(bx, y, 30.0, 8.8, "DF")
    pdf.set_fill_color(205, 32, 39)
    pdf.ellipse(bx + 11.0, y + 0.8, 8.0, 3.2, "F")
    pdf.set_xy(bx, y + 3.6)
    pdf.set_text_color(17, 65, 132)
    pdf.set_font("Helvetica", "B", 7.8)
    pdf.cell(30.0, 2.8, "DXN", align="C", ln=1)
    pdf.set_x(bx)
    pdf.set_font("Helvetica", "B", 5.3)
    pdf.cell(30.0, 2.1, "Argentina", align="C")

    # Vigencia
    y += 9.2
    pdf.set_xy(X0, y)
    pdf.set_text_color(30, 58, 95)
    pdf.set_font("Helvetica", "I", 7.2)
    pdf.cell(W, 4.0, _limpiar_latin1(vigencia), align="C")

    # 2. DATOS DEL DISTRIBUIDOR INDEPENDIENTE
    y += 4.3
    pdf.set_fill_color(*NAVY)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font("Helvetica", "B", 6.8)
    pdf.set_xy(X0, y)
    pdf.cell(W, 4.2, "  DATOS DEL DISTRIBUIDOR INDEPENDIENTE", fill=True)
    y += 4.2

    pdf.set_draw_color(*BORDER)
    pdf.set_text_color(20, 32, 48)
    lw1, vw1, lw2, vw2 = 24.0, 82.0, 25.0, 67.0
    rh_meta = 4.1
    filas_dist = [
        ("NOMBRE:", nombre_dist, "N° Distribuidor:", nro_dist),
        ("Teléfono:", telefono, "CUIT / DNI:", cuit_dni),
        ("Calle y Número:", calle, "Localidad:", localidad),
        ("Email:", email_dist, "Provincia:", provincia),
    ]
    for l1, v1, l2, v2 in filas_dist:
        pdf.set_xy(X0, y)
        pdf.set_font("Helvetica", "B", 6.7)
        pdf.cell(lw1, rh_meta, _limpiar_latin1(" " + l1), border=1)
        pdf.set_font("Helvetica", "", 6.8)
        pdf.cell(vw1, rh_meta, _limpiar_latin1(" " + v1[:52]), border=1)
        pdf.set_font("Helvetica", "B", 6.7)
        pdf.cell(lw2, rh_meta, _limpiar_latin1(" " + l2), border=1)
        pdf.set_font("Helvetica", "", 6.8)
        pdf.cell(vw2, rh_meta, _limpiar_latin1(" " + v2[:40]), border=1)
        y += rh_meta

    # Fila 5: Código Postal + Checkboxes Condición IVA
    pdf.set_xy(X0, y)
    pdf.set_font("Helvetica", "B", 6.7)
    pdf.cell(lw1, rh_meta, _limpiar_latin1(" Código Postal:"), border=1)
    pdf.set_font("Helvetica", "", 6.8)
    pdf.cell(vw1, rh_meta, _limpiar_latin1(" " + cp[:20]), border=1)
    m_cf = "[X]" if cond_iva in ("CF", "CONSUMIDOR FINAL") else "[ ]"
    m_ri = "[X]" if cond_iva in ("RI", "RESPONSABLE INSCRIPTO") else "[ ]"
    m_mo = "[X]" if cond_iva in ("MO", "MONOTRIBUTO", "MT") else "[ ]"
    pdf.set_font("Helvetica", "B", 6.4)
    pdf.cell(lw2 + vw2, rh_meta, _limpiar_latin1(f"  {m_cf} Consumidor final     {m_ri} Responsable Inscripto     {m_mo} Monotributo"), border=1)
    y += rh_meta + 1.0

    # 3. TABLA OFICIAL DE LOS 44 PRODUCTOS
    # Total width = 198 mm
    cols = [
        ("CÓDIGO", 14.0, "C"),
        ("DESCRIPCIÓN (Inglés / Español)", 89.0, "C"),
        ("IVA", 9.0, "C"),
        ("PRECIO\n(incl. IVA) ARS", 22.0, "C"),
        ("SV\n(Unit.)", 12.0, "C"),
        ("PV\n(Unit.)", 12.0, "C"),
        ("Orden\nmínima", 11.0, "C"),
        ("Unidades", 12.0, "C"),
        ("TOTAL (ARS)", 17.0, "C"),
    ]
    h_th = 6.4
    pdf.set_fill_color(*NAVY)
    pdf.set_text_color(255, 255, 255)
    pdf.set_draw_color(255, 255, 255)
    pdf.set_font("Helvetica", "B", 6.2)
    cx = X0
    for lbl, cw, al in cols:
        pdf.rect(cx, y, cw, h_th, "DF")
        lines = lbl.split("\n")
        if len(lines) == 1:
            pdf.set_xy(cx, y + 1.7)
            pdf.cell(cw, 3.0, _limpiar_latin1(lines[0]), align=al)
        else:
            pdf.set_xy(cx, y + 0.6)
            pdf.cell(cw, 2.6, _limpiar_latin1(lines[0]), align=al)
            pdf.set_xy(cx, y + 3.2)
            pdf.cell(cw, 2.6, _limpiar_latin1(lines[1]), align=al)
        cx += cw
    y += h_th

    pdf.set_draw_color(*BORDER)
    rh = 4.02
    total_ordenado_a = 0.0
    total_pv = 0.0
    total_sv = 0.0

    for idx, prod in enumerate(DXN_CATALOGO_COMPRA_OFICIAL):
        cod = prod["codigo"]
        ped = items_map.get(cod)
        cant = float(ped.get("cantidad") or 0) if ped else 0.0
        pu = float(ped.get("precio_unitario") or prod["precio"]) if (ped and float(ped.get("precio_unitario") or 0) > 0) else float(prod["precio"])
        sv_u = float(ped.get("sv_unitario") or prod["sv"]) if (ped and float(ped.get("sv_unitario") or 0) > 0) else float(prod["sv"])
        pv_u = float(ped.get("pv_unitario") or prod["pv"]) if (ped and float(ped.get("pv_unitario") or 0) > 0) else float(prod["pv"])
        sub_i = round(cant * pu, 2) if cant > 0 else 0.0
        if cant > 0:
            total_ordenado_a = round(total_ordenado_a + sub_i, 2)
            total_pv += cant * pv_u
            total_sv += cant * sv_u

        cx = X0
        if cant > 0:
            bg_row = ROW_SEL
        elif idx % 2 == 1:
            bg_row = (248, 250, 252)
        else:
            bg_row = (255, 255, 255)

        pdf.set_text_color(18, 30, 46)
        # Col 0: CÓDIGO
        pdf.set_fill_color(*bg_row)
        pdf.set_xy(cx, y)
        pdf.set_font("Helvetica", "B", 6.5)
        pdf.cell(14.0, rh, cod, border=1, align="C", fill=True)
        cx += 14.0

        # Col 1: DESCRIPCIÓN (Inglés en negrita / Español normal)
        pdf.set_xy(cx, y)
        pdf.cell(89.0, rh, "", border=1, fill=True)
        en_txt = _limpiar_latin1(prod["desc_en"])
        es_txt = _limpiar_latin1(" / " + prod["desc_es"])
        pdf.set_xy(cx + 1.0, y + 0.15)
        pdf.set_font("Helvetica", "B", 6.2)
        w_en = min(pdf.get_string_width(en_txt) + 0.6, 48.0)
        pdf.cell(w_en, rh - 0.3, en_txt, ln=0)
        pdf.set_font("Helvetica", "", 6.0)
        max_es_w = 87.2 - w_en
        while len(es_txt) > 5 and pdf.get_string_width(es_txt) > max_es_w:
            es_txt = es_txt[:-1]
        pdf.cell(max_es_w, rh - 0.3, es_txt, ln=0)
        cx += 89.0

        # Col 2: IVA
        pdf.set_xy(cx, y)
        pdf.set_font("Helvetica", "", 6.2)
        pdf.cell(9.0, rh, prod["iva"], border=1, align="C", fill=True)
        cx += 9.0

        # Col 3: PRECIO (incl. IVA) ARS
        pdf.set_xy(cx, y)
        pdf.cell(22.0, rh, _fmt_num(pu) + " ", border=1, align="R", fill=True)
        cx += 22.0

        # Col 4: SV
        pdf.set_xy(cx, y)
        pdf.cell(12.0, rh, _fmt_num(sv_u) + " ", border=1, align="R", fill=True)
        cx += 12.0

        # Col 5: PV
        pdf.set_xy(cx, y)
        pdf.cell(12.0, rh, _fmt_num(pv_u) + " ", border=1, align="R", fill=True)
        cx += 12.0

        # Col 6: Orden mínima (fondo durazno oficial)
        pdf.set_fill_color(*PEACH)
        pdf.set_xy(cx, y)
        pdf.set_font("Helvetica", "B", 6.4)
        pdf.cell(11.0, rh, str(prod["min"]), border=1, align="C", fill=True)
        cx += 11.0

        # Col 7: Unidades
        pdf.set_fill_color(*(ROW_SEL if cant > 0 else (255, 255, 255)))
        pdf.set_xy(cx, y)
        pdf.set_font("Helvetica", "B" if cant > 0 else "", 6.7)
        pdf.cell(12.0, rh, _fmt_cant(cant) if cant > 0 else "", border=1, align="C", fill=True)
        cx += 12.0

        # Col 8: TOTAL (ARS)
        pdf.set_xy(cx, y)
        pdf.set_font("Helvetica", "B" if cant > 0 else "", 6.4)
        pdf.cell(17.0, rh, (_fmt_num(sub_i) + " ") if cant > 0 else "", border=1, align="R", fill=True)
        y += rh

    # Si vino algún producto extra fuera de los 44 oficiales, sumarlo al total ordenado
    for ex in extras:
        c_ex = float(ex.get("cantidad") or 0)
        p_ex = float(ex.get("precio_unitario") or 0)
        total_ordenado_a = round(total_ordenado_a + c_ex * p_ex, 2)

    # 4. BLOQUE INFERIOR: MÉTODO DE PAGO (izq) + RESUMEN DE PAGO (der)
    y += 1.2
    total_ab = round(total_ordenado_a + cargo_envio, 2) if total_ordenado_a > 0 else 0.0
    total_red = redondeo_decenas_dxn(total_ab) if total_ab > 0 else 0.0
    es_deposito = "dep" in metodo_pago.lower()
    monto_dep = total_red if (es_deposito and total_red > 0) else 0.0
    monto_trf = total_red if (not es_deposito and total_red > 0) else 0.0

    w_izq = 124.0
    w_der = W - w_izq  # 74.0
    w_der_lbl = 36.0
    w_der_val = w_der - w_der_lbl  # 38.0
    w_izq_lbl = 64.0
    w_izq_val = w_izq - w_izq_lbl  # 60.0

    # Encabezados de ambos bloques
    pdf.set_fill_color(*NAVY)
    pdf.set_text_color(255, 255, 255)
    pdf.set_draw_color(255, 255, 255)
    pdf.set_font("Helvetica", "B", 6.5)
    pdf.set_xy(X0, y)
    pdf.cell(w_izq, 4.8, "  POR FAVOR ESCRIBA LA CANTIDAD EN EL MÉTODO DE PAGO", border=1, fill=True)
    pdf.cell(w_der, 4.8, "RESUMEN DE PAGO (ARS)", border=1, align="C", fill=True)
    y += 4.8

    pdf.set_draw_color(*BORDER)
    pdf.set_text_color(20, 32, 48)
    rh_p = 4.6
    filas_pago = [
        ("DEPÓSITO BANCARIO (ARS):", _fmt_ars(monto_dep) if monto_dep > 0 else "", "TOTAL ORDENADO (A)", _fmt_ars(total_ordenado_a) if total_ordenado_a > 0 else "", False, False),
        ("TRANSFERENCIA ELECTRÓNICA (ARS):", _fmt_ars(monto_trf) if monto_trf > 0 else "", "CARGO POR ENVÍO (B)", _fmt_ars(cargo_envio), False, True),
        ("MONTO TOTAL ABONADO (ARS):", _fmt_ars(total_red) if total_red > 0 else "", "TOTAL A PAGAR (A + B)", _fmt_ars(total_ab) if total_ab > 0 else "", False, False),
        ("Productos temporalmente agotados:", agotados_txt[:42], "REDONDEO (Decenas ARS)", _fmt_ars(total_red) if total_red > 0 else "", True, True),
    ]
    for l_i, v_i, l_d, v_d, es_gris_izq, es_azul_der in filas_pago:
        pdf.set_xy(X0, y)
        if es_gris_izq:
            pdf.set_fill_color(205, 210, 215)
        else:
            pdf.set_fill_color(255, 255, 255)
        pdf.set_font("Helvetica", "B", 6.3)
        pdf.cell(w_izq_lbl, rh_p, _limpiar_latin1(" " + l_i), border=1, fill=True)
        pdf.set_font("Helvetica", "B" if v_i and not es_gris_izq else "", 6.6)
        pdf.cell(w_izq_val, rh_p, _limpiar_latin1((v_i + " ") if v_i else ""), border=1, align="L" if es_gris_izq else "R", fill=True)

        pdf.set_fill_color(*(BLUE_SOFT if es_azul_der else (255, 255, 255)))
        pdf.set_font("Helvetica", "B", 6.3)
        pdf.cell(w_der_lbl, rh_p, _limpiar_latin1(" " + l_d), border=1, fill=False)
        pdf.set_font("Helvetica", "B", 7.0 if l_d.startswith("REDONDEO") else 6.6)
        pdf.cell(w_der_val, rh_p, _limpiar_latin1((v_d + " ") if v_d else ""), border=1, align="R", fill=es_azul_der)
        y += rh_p

    # 5. Notas oficiales DXN Argentina
    y += 1.5
    notas_dxn = [
        "* Enviar la orden de compra, comprobante de pago y DNI a sales.arg@dxn2u.com",
        "* Cada orden de compra deberá llevar UN SOLO PAGO y deberá ser EXACTO (NO DEJAR SALDOS).",
        "* Solo se aceptan depósitos bancarios/transferencias con un máximo de 7 días de antigüedad a la fecha en que se vaya a realizar la compra.",
        "* La cantidad final deberá ser redondeada en decenas (10,00). A partir de $ 5,00 ARS se redondea a la decena siguiente. Si es menor a $ 5,00 ARS se redondea a la decena menor.",
    ]
    pdf.set_font("Helvetica", "", 5.9)
    pdf.set_text_color(40, 52, 68)
    for n_txt in notas_dxn:
        pdf.set_xy(X0, y)
        pdf.cell(W, 3.1, _limpiar_latin1(n_txt))
        y += 3.1

    # 6. Firma (con imagen PNG opcional apoyada sobre la línea) y Fecha
    y = max(y + 4.0, 274.5)
    firma_b64_raw = str(d.get("firma_png_b64") or "").strip()
    if firma_b64_raw:
        try:
            if "," in firma_b64_raw and firma_b64_raw.lower().startswith("data:"):
                firma_b64_raw = firma_b64_raw.split(",", 1)[1]
            firma_bytes = base64.b64decode(firma_b64_raw)
            if len(firma_bytes) > 64:
                # Medir dimensiones reales del PNG (IHDR bytes 16..24) para centrarlo y apoyarlo sobre la línea
                max_w, max_h = 39.0, 11.2
                img_w, img_h = max_w, max_h
                if firma_bytes[:8] == b"\x89PNG\r\n\x1a\n" and len(firma_bytes) >= 24:
                    px_w = int.from_bytes(firma_bytes[16:20], "big")
                    px_h = int.from_bytes(firma_bytes[20:24], "big")
                    if px_w > 0 and px_h > 0:
                        escala = min(max_w / px_w, max_h / px_h)
                        img_w = px_w * escala
                        img_h = px_h * escala
                fx = (X0 + 117.0) + (41.0 - img_w) / 2.0
                fy = (y + 3.5) - img_h
                bio_firma = io.BytesIO(firma_bytes)
                pdf.image(bio_firma, x=fx, y=fy, w=img_w, h=img_h)
        except Exception:
            pass
    pdf.set_text_color(20, 32, 48)
    pdf.set_font("Helvetica", "B", 7.0)
    pdf.set_xy(X0 + 82.0, y)
    pdf.cell(35.0, 4.2, "FIRMA DEL DISTRIBUIDOR:")
    pdf.set_draw_color(60, 74, 92)
    pdf.line(X0 + 117.0, y + 3.8, X0 + 158.0, y + 3.8)
    pdf.set_xy(X0 + 161.0, y)
    pdf.cell(37.0, 4.2, _limpiar_latin1(f"FECHA:  {dia_n:02d}  /  {mes_n:02d}  /  {anio_n}"), align="R")

    # 7. Pie oficial DXN Argentina SRL + Cuenta Bancaria Santander Río
    y_foot = 281.0
    pdf.set_fill_color(*BLUE_SOFT)
    pdf.rect(X0, y_foot, W, 10.5, "F")
    pdf.set_text_color(22, 46, 80)
    pdf.set_xy(X0 + 1.5, y_foot + 0.9)
    pdf.set_font("Helvetica", "B", 6.1)
    pdf.cell(112.0, 3.0, _limpiar_latin1("Oficina Central: DXN ARGENTINA SRL | CUIT: 33-71206219-9"))
    pdf.cell(83.0, 3.0, _limpiar_latin1("Cuenta Bancaria: SANTANDER Río S.A. | Cta: 784-010579/8"), align="R")

    pdf.set_xy(X0 + 1.5, y_foot + 4.0)
    pdf.set_font("Helvetica", "", 5.9)
    pdf.cell(112.0, 3.0, _limpiar_latin1("Av. Leandro N. Alem 651, C1001AAP Cdad. Autónoma de Buenos Aires, Argentina"))
    pdf.set_font("Helvetica", "B", 6.1)
    pdf.cell(83.0, 3.0, "CBU: 0720784820000001057986", align="R")

    pdf.set_xy(X0 + 1.5, y_foot + 7.0)
    pdf.set_font("Helvetica", "", 5.9)
    pdf.cell(112.0, 3.0, "Email: sales.arg@dxn2u.com | Website: www.dxn2ulatam.com")
    if total_pv > 0 or total_sv > 0:
        pdf.set_font("Helvetica", "", 5.8)
        pdf.cell(83.0, 3.0, _limpiar_latin1(f"Total PV: {_fmt_num(total_pv)} | Total SV: {_fmt_num(total_sv)}"), align="R")

    raw_out = pdf.output()
    return bytes(raw_out) if isinstance(raw_out, (bytes, bytearray)) else raw_out.encode("latin-1")


def generar_pdf_orden_o_devolucion(
    tipo: str,
    referencia: str,
    fecha_dmy: str,
    items: list[dict[str, Any]],
    remitente_nombre: str = "Centro de Servicio DXN 610034508",
    firma_texto: str = "",
    medio_pago: str = "",
    orden_relacionada: str = "",
    motivo: str = "",
    observaciones: str = "",
    adjuntos_nombres: list[str] | None = None,
    datos_orden_dxn: dict[str, Any] | None = None,
) -> bytes:
    """Genera un PDF A4 limpio en Python puro (fpdf2) sin depender de Chrome.
    Para Compras genera la réplica oficial en 1 página A4 de la Orden de Compra DXN Argentina."""
    es_dev = tipo == "devolucion"
    if not es_dev:
        return generar_pdf_orden_compra_dxn_oficial(
            fecha_dmy=fecha_dmy,
            items=items,
            datos_orden=datos_orden_dxn,
            medio_pago=medio_pago,
        )
    pdf = FPDF(orientation="P", unit="mm", format="A4")
    pdf.set_auto_page_break(auto=True, margin=16)
    pdf.add_page()

    # Banda superior de color (Naranja Coral para Compra, Carmesí para Devolución)
    r_c, g_c, b_c = (194, 42, 42) if es_dev else (235, 94, 38)
    pdf.set_fill_color(r_c, g_c, b_c)
    pdf.rect(0, 0, 210, 26, "F")

    pdf.set_xy(14, 6)
    pdf.set_text_color(255, 255, 255)
    pdf.set_font("Helvetica", "B", 15)
    titulo = "SOLICITUD DE DEVOLUCION / RECLAMO" if es_dev else "ORDEN DE COMPRA - CENTRO DXN"
    pdf.cell(125, 8, _limpiar_latin1(titulo), ln=0)

    pdf.set_font("Helvetica", "B", 10)
    pdf.cell(57, 8, _limpiar_latin1(f"Ref: {referencia}"), align="R", ln=1)

    pdf.set_x(14)
    pdf.set_font("Helvetica", "", 9.5)
    sub = f"{remitente_nombre}  |  Fecha: {fecha_dmy}"
    pdf.cell(182, 6, _limpiar_latin1(sub), ln=1)

    # Bloque de datos generales
    pdf.set_text_color(30, 41, 59)
    pdf.ln(8)
    pdf.set_fill_color(250, 248, 246)
    pdf.set_draw_color(230, 224, 220)
    y_box = pdf.get_y()
    lineas_meta = [
        ("Proveedor / Destinatario:", "DXN ARGENTINA SRL (00000047)"),
        ("Centro de Servicio:", "610034508 - Daniel Roberto Ruiz (CUIT 20-26988554-9)"),
        ("Domicilio:", "SALTA 707 - SAN SALVADOR DE JUJUY"),
    ]
    if es_dev:
        if orden_relacionada:
            lineas_meta.append(("Orden / Remito / Factura:", orden_relacionada))
        if motivo:
            lineas_meta.append(("Motivo del reclamo:", motivo))
    else:
        if medio_pago:
            lineas_meta.append(("Medio de pago:", medio_pago))

    box_h = 6 * len(lineas_meta) + 6
    pdf.rect(14, y_box, 182, box_h, "DF")
    pdf.set_xy(18, y_box + 3)
    for etq, val in lineas_meta:
        pdf.set_x(18)
        pdf.set_font("Helvetica", "B", 9)
        pdf.cell(48, 6, _limpiar_latin1(etq), ln=0)
        pdf.set_font("Helvetica", "", 9)
        pdf.cell(126, 6, _limpiar_latin1(val), ln=1)

    pdf.ln(6)

    # Tabla de productos
    pdf.set_fill_color(243, 244, 246)
    pdf.set_draw_color(209, 213, 219)
    pdf.set_font("Helvetica", "B", 8.8)

    if es_dev:
        cols = [("Codigo", 24, "L"), ("Producto", 74, "L"), ("Cant.", 16, "R"), ("Lote / Vto.", 30, "L"), ("Detalle", 38, "L")]
    else:
        cols = [("Codigo", 22, "L"), ("Producto", 76, "L"), ("Cant.", 16, "R"), ("PV", 18, "R"), ("Precio ref.", 24, "R"), ("Subtotal", 26, "R")]

    pdf.set_x(14)
    for lbl, w, al in cols:
        pdf.cell(w, 8, _limpiar_latin1(lbl), border=1, align=al, fill=True)
    pdf.ln()

    pdf.set_font("Helvetica", "", 8.6)
    tot_u = 0.0
    tot_pv = 0.0
    tot_sub = 0.0
    for idx, it in enumerate(items):
        cant = float(it.get("cantidad") or 0)
        pv = float(it.get("pv_unitario") or 0)
        pu = float(it.get("precio_unitario") or 0)
        sub_i = round(cant * pu, 2)
        tot_u += cant
        tot_pv += cant * pv
        tot_sub += sub_i

        fill_row = (idx % 2 == 1)
        pdf.set_fill_color(252, 252, 253)
        pdf.set_x(14)
        cod = _limpiar_latin1(it.get("codigo") or "")[:14]
        nom = _limpiar_latin1(it.get("nombre") or "")[:44]
        if es_dev:
            lote = _limpiar_latin1(it.get("lote") or "-")[:18]
            det = _limpiar_latin1(it.get("detalle") or "-")[:24]
            vals = [(cod, 24, "L"), (nom, 74, "L"), (_fmt_cant(cant), 16, "R"), (lote, 30, "L"), (det, 38, "L")]
        else:
            vals = [
                (cod, 22, "L"),
                (nom, 76, "L"),
                (_fmt_cant(cant), 16, "R"),
                (_fmt_num(cant * pv) if pv > 0 else "-", 18, "R"),
                (_fmt_ars(pu) if pu > 0 else "-", 24, "R"),
                (_fmt_ars(sub_i) if pu > 0 else "-", 26, "R"),
            ]
        for txt_v, w, al in vals:
            pdf.cell(w, 7, txt_v, border=1, align=al, fill=fill_row)
        pdf.ln()

    # Totales
    pdf.ln(3)
    pdf.set_x(14)
    pdf.set_font("Helvetica", "B", 9.8)
    pdf.set_fill_color(255, 245, 238)
    if es_dev:
        resumen = f"Total productos a devolver: {len(items)} item(s)  |  Total unidades: {_fmt_cant(tot_u)}"
    else:
        resumen = f"Total: {len(items)} producto(s)  |  {_fmt_cant(tot_u)} unidades  |  PV: {_fmt_num(tot_pv)}  |  Subtotal ref.: {_fmt_ars(tot_sub)}"
    pdf.cell(182, 9, _limpiar_latin1(resumen), border=1, align="R", fill=True, ln=1)

    if observaciones:
        pdf.ln(5)
        pdf.set_x(14)
        pdf.set_font("Helvetica", "B", 9)
        pdf.cell(182, 5, "Observaciones / Notas:", ln=1)
        pdf.set_x(14)
        pdf.set_font("Helvetica", "", 9)
        pdf.multi_cell(182, 5, _limpiar_latin1(observaciones))

    if adjuntos_nombres:
        pdf.ln(4)
        pdf.set_x(14)
        pdf.set_font("Helvetica", "B", 8.8)
        pdf.cell(182, 5, "Archivos adjuntos en este correo:", ln=1)
        pdf.set_x(14)
        pdf.set_font("Helvetica", "", 8.6)
        pdf.multi_cell(182, 5, _limpiar_latin1(", ".join(adjuntos_nombres)))

    if firma_texto:
        pdf.ln(8)
        pdf.set_draw_color(220, 220, 220)
        pdf.line(14, pdf.get_y(), 100, pdf.get_y())
        pdf.ln(3)
        pdf.set_x(14)
        pdf.set_font("Helvetica", "", 8.8)
        pdf.set_text_color(71, 85, 105)
        pdf.multi_cell(182, 4.8, _limpiar_latin1(firma_texto))

    raw_out = pdf.output()
    return bytes(raw_out) if isinstance(raw_out, (bytes, bytearray)) else raw_out.encode("latin-1")


def construir_email_html_y_texto(
    tipo: str,
    referencia: str,
    fecha_dmy: str,
    items: list[dict[str, Any]],
    cuerpo_intro: str = "",
    medio_pago: str = "",
    orden_relacionada: str = "",
    motivo: str = "",
    observaciones: str = "",
    firma_texto: str = "",
) -> tuple[str, str]:
    es_dev = tipo == "devolucion"
    esc = html_lib.escape

    tot_u = sum(float(i.get("cantidad") or 0) for i in items)
    tot_pv = sum(float(i.get("cantidad") or 0) * float(i.get("pv_unitario") or 0) for i in items)
    tot_sub = sum(float(i.get("cantidad") or 0) * float(i.get("precio_unitario") or 0) for i in items)

    intro = cuerpo_intro.strip() or (
        "Estimados,\n\nSolicitamos gestionar la siguiente devolución / reclamo correspondiente al Centro de Servicio DXN 610034508:"
        if es_dev
        else "Estimados,\n\nEnviamos el siguiente pedido de compra para el Centro de Servicio DXN 610034508:"
    )

    # Texto plano
    lineas_txt = [intro, "", f"Referencia: {referencia} | Fecha: {fecha_dmy}"]
    if es_dev:
        if orden_relacionada:
            lineas_txt.append(f"Orden / Remito / Factura: {orden_relacionada}")
        if motivo:
            lineas_txt.append(f"Motivo: {motivo}")
    else:
        if medio_pago:
            lineas_txt.append(f"Medio de pago: {medio_pago}")
    lineas_txt.append("")
    for it in items:
        c = _fmt_cant(it.get("cantidad") or 0)
        extra = f" | Lote: {it.get('lote')}" if es_dev and it.get("lote") else ""
        extra += f" | {it.get('detalle')}" if es_dev and it.get("detalle") else ""
        lineas_txt.append(f"- {c}x {it.get('codigo', '')} - {it.get('nombre', '')}{extra}")
    lineas_txt.append("")
    if es_dev:
        lineas_txt.append(f"Total unidades a devolver: {_fmt_cant(tot_u)}")
    else:
        lineas_txt.append(f"Total unidades: {_fmt_cant(tot_u)} | PV: {_fmt_num(tot_pv)} | Total ref.: {_fmt_ars(tot_sub)}")
    if observaciones:
        lineas_txt.extend(["", f"Observaciones: {observaciones}"])
    if firma_texto:
        lineas_txt.extend(["", "--", firma_texto])
    texto_plano = "\n".join(lineas_txt)

    # HTML prolijo
    color = "#c22a2a" if es_dev else "#eb5e26"
    if es_dev:
        thead = "<tr><th style='text-align:left;padding:8px;border-bottom:2px solid #e5e7eb;'>Código</th><th style='text-align:left;padding:8px;border-bottom:2px solid #e5e7eb;'>Producto</th><th style='text-align:right;padding:8px;border-bottom:2px solid #e5e7eb;'>Cant.</th><th style='text-align:left;padding:8px;border-bottom:2px solid #e5e7eb;'>Lote / Vto.</th><th style='text-align:left;padding:8px;border-bottom:2px solid #e5e7eb;'>Detalle</th></tr>"
        filas = "".join(
            f"<tr><td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;'><strong>{esc(str(i.get('codigo','')))}</strong></td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;'>{esc(str(i.get('nombre','')))}</td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;text-align:right;'><strong>{_fmt_cant(i.get('cantidad') or 0)}</strong></td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;'>{esc(str(i.get('lote') or '—'))}</td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;'>{esc(str(i.get('detalle') or '—'))}</td></tr>"
            for i in items
        )
        resumen_html = f"<strong>Total:</strong> {len(items)} producto(s) · <strong>{_fmt_cant(tot_u)} unidades</strong>"
    else:
        thead = "<tr><th style='text-align:left;padding:8px;border-bottom:2px solid #e5e7eb;'>Código</th><th style='text-align:left;padding:8px;border-bottom:2px solid #e5e7eb;'>Producto</th><th style='text-align:right;padding:8px;border-bottom:2px solid #e5e7eb;'>Cant.</th><th style='text-align:right;padding:8px;border-bottom:2px solid #e5e7eb;'>PV</th><th style='text-align:right;padding:8px;border-bottom:2px solid #e5e7eb;'>Subtotal ref.</th></tr>"
        filas = "".join(
            f"<tr><td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;'><strong>{esc(str(i.get('codigo','')))}</strong></td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;'>{esc(str(i.get('nombre','')))}</td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;text-align:right;'><strong>{_fmt_cant(i.get('cantidad') or 0)}</strong></td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;text-align:right;'>{_fmt_num(float(i.get('cantidad') or 0)*float(i.get('pv_unitario') or 0))}</td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #f1f5f9;text-align:right;'>{_fmt_ars(float(i.get('cantidad') or 0)*float(i.get('precio_unitario') or 0))}</td></tr>"
            for i in items
        )
        resumen_html = f"<strong>Total:</strong> {len(items)} producto(s) · <strong>{_fmt_cant(tot_u)} u.</strong> · PV: <strong>{_fmt_num(tot_pv)}</strong> · Total ref.: <strong>{_fmt_ars(tot_sub)}</strong>"

    meta_bits = [f"<strong>Referencia:</strong> {esc(referencia)}", f"<strong>Fecha:</strong> {esc(fecha_dmy)}"]
    if es_dev:
        if orden_relacionada:
            meta_bits.append(f"<strong>Orden / Comprobante:</strong> {esc(orden_relacionada)}")
        if motivo:
            meta_bits.append(f"<strong>Motivo:</strong> {esc(motivo)}")
    elif medio_pago:
        meta_bits.append(f"<strong>Medio de pago:</strong> {esc(medio_pago)}")

    html_doc = f"""<!doctype html><html><body style="font-family:Segoe UI,Arial,sans-serif;color:#1e293b;margin:0;padding:16px;background:#f8fafc;">
      <div style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
        <div style="background:{color};color:#fff;padding:16px 20px;">
          <div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;opacity:.9;">Centro de Servicio DXN 610034508</div>
          <div style="font-size:18px;font-weight:800;margin-top:2px;">{'Solicitud de Devolución / Reclamo' if es_dev else 'Orden de Compra a DXN'}</div>
        </div>
        <div style="padding:18px 20px;font-size:13.5px;line-height:1.55;">
          <p style="margin-top:0;white-space:pre-line;">{esc(intro)}</p>
          <div style="background:#fff7f2;border:1px solid #fed7aa;border-radius:8px;padding:10px 14px;margin:12px 0;font-size:12.5px;">
            {' &nbsp;|&nbsp; '.join(meta_bits)}
          </div>
          <table style="width:100%;border-collapse:collapse;font-size:12.8px;margin-top:10px;">
            <thead style="background:#f8fafc;">{thead}</thead>
            <tbody>{filas}</tbody>
          </table>
          <div style="margin-top:12px;padding:10px 14px;background:#f8fafc;border-radius:8px;text-align:right;font-size:13px;">
            {resumen_html}
          </div>
          {f"<p style='margin-top:14px;'><strong>Observaciones:</strong> {esc(observaciones)}</p>" if observaciones else ""}
          {f"<div style='margin-top:18px;padding-top:12px;border-top:1px solid #e5e7eb;color:#475569;font-size:12px;white-space:pre-line;'>{esc(firma_texto)}</div>" if firma_texto else ""}
        </div>
      </div>
    </body></html>"""
    return html_doc, texto_plano


def enviar_correo_smtp(
    cfg: dict[str, Any],
    para: str,
    asunto: str,
    texto_plano: str,
    html_cuerpo: str = "",
    cc: str = "",
    adjuntos: list[tuple[str, bytes, str]] | None = None,
) -> None:
    host = str(cfg.get("smtp_host") or "").strip()
    port = int(cfg.get("smtp_port") or 587)
    user = str(cfg.get("smtp_user") or "").strip()
    clave = _descifrar_clave(cfg.get("smtp_pass_cifrada") or "")
    remitente_nom = str(cfg.get("remitente_nombre") or "Sistema DXN").strip()

    if not host or not user or not clave:
        raise ValueError("Falta configurar tu cuenta de correo (tocá 'Configurar Gmail' y guardá tu email y Contraseña de aplicación).")

    destinos_para = [x.strip() for x in re.split(r"[,;]+", para or "") if "@" in x]
    destinos_cc = [x.strip() for x in re.split(r"[,;]+", cc or "") if "@" in x]
    if not destinos_para:
        raise ValueError("Ingresá al menos una dirección de correo destinatario válida.")

    msg = EmailMessage()
    msg["From"] = formataddr((remitente_nom, user))
    msg["To"] = ", ".join(destinos_para)
    if destinos_cc:
        msg["Cc"] = ", ".join(destinos_cc)
    msg["Reply-To"] = user
    msg["Subject"] = asunto
    msg.set_content(texto_plano or "Ver contenido adjunto.")
    if html_cuerpo:
        msg.add_alternative(html_cuerpo, subtype="html")

    total_bytes = 0
    for fname, raw_b, mime in adjuntos or []:
        if not raw_b:
            continue
        total_bytes += len(raw_b)
        if total_bytes > 12 * 1024 * 1024:
            raise ValueError("Los archivos adjuntos superan el límite de 12 MB en total.")
        clean_name = re.sub(r"[^\w.\- ()]", "_", fname or "adjunto.bin")
        mt = mime or mimetypes.guess_type(clean_name)[0] or "application/octet-stream"
        maintype, _, subtype = mt.partition("/")
        msg.add_attachment(raw_b, maintype=maintype or "application", subtype=subtype or "octet-stream", filename=clean_name)

    ctx = ssl.create_default_context()
    try:
        if port == 465:
            with smtplib.SMTP_SSL(host, port, timeout=25, context=ctx) as srv:
                srv.login(user, clave)
                srv.send_message(msg)
        else:
            with smtplib.SMTP(host, port, timeout=25) as srv:
                srv.ehlo()
                srv.starttls(context=ctx)
                srv.ehlo()
                srv.login(user, clave)
                srv.send_message(msg)
    except smtplib.SMTPAuthenticationError as e:
        if "gmail" in host.lower():
            raise RuntimeError(
                "Gmail rechazó el acceso. Recordá que Gmail requiere una 'Contraseña de aplicación' de 16 dígitos "
                "(creada en myaccount.google.com/apppasswords con verificación en 2 pasos activa), NO tu clave común."
            ) from e
        raise RuntimeError("Error de autenticación SMTP: verificá usuario y contraseña.") from e
    except Exception as e:
        raise RuntimeError(f"No se pudo enviar el correo por SMTP ({host}:{port}): {e}") from e


def listar_historial_mails(sb_ctx: dict[str, str] | None = None, limit: int = 80) -> list[dict[str, Any]]:
    rows = _arca._sb_rest_arca(sb_ctx, "GET", f"mail_envios?select=*&order=creado_en.desc,id.desc&limit={int(limit)}")
    return rows if isinstance(rows, list) else []
