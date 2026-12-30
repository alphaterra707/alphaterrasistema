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
import json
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
    "email_compras": "",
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
) -> bytes:
    """Genera un PDF A4 limpio en Python puro (fpdf2) sin depender de Chrome."""
    es_dev = tipo == "devolucion"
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
