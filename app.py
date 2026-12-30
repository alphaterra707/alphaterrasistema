from __future__ import annotations

import base64
import hashlib
import html as html_lib
import http.client
import http.cookiejar
import io
import json
import os
import re
import secrets
import shutil
import sqlite3
import ssl
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from datetime import date, timedelta
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse

ROOT = Path(__file__).resolve().parent
OBS_ORIGIN = "https://obs6.dxn2u.com"
OBS_BASE = OBS_ORIGIN + "/obs/"
OBS_LOGIN_URL = OBS_BASE + "login.php"
OBS_RELOD_URL = OBS_BASE + "module/relod_kecap.php"
OBS_INDEX_URL = OBS_BASE + "member/index.php"
OBS_MENU_URL = OBS_BASE + "member/menu.php"
OBS_LOGOUT_URL = OBS_BASE + "logout.php"

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
SESSION_COOKIE = "dxn_local_sid"
SESSION_TTL_SECONDS = 7200  # 2 horas en RAM; nunca se guarda en disco.

INFORMES: dict[str, tuple[str, str]] = {
    "inventario": ("/obs/scenters/sc_sb_rpt_dsp.php", r"c[oó]digo de producto|product code"),
    "cash": ("/obs/scenters/rpt_prd_fltr.php", r"fecha|date|c[oó]digo|transacci|miembro|member|product|pv"),
    "resumen": ("/obs/scenters/sc_cb_rpt_prd_fltr.php", r"fecha|date|miembro|member|transacci|pv|cash"),
    "ordenesVenta": ("/obs/scenters/list_so_sc.php", r"orden|sales order|so\s*no|fecha|miembro"),
    "ordenesCompra": ("/obs/scenters/sc_purch_fltr.php", r"orden|order|po\s*no|fecha"),
    "rr": ("/obs/scenters/sc_rr.php", r"recepci|receiv|transacci|rr\s*no|fecha"),
    "recepcion": ("/obs/scenters/rpt_rec_sum_product.php", r"c[oó]digo de producto|product code|recepci"),
    "socios": ("/obs/membership/mb_fnd_mbnew.php", r"miembro|member|c[oó]digo|nombre|name|patrocinador|sponsor"),
    "saldoIoc": ("/obs/ioc/ioc_balsum_sc.php", r"saldo|balance|pin|miembro|member"),
    "transaccionIoc": ("/obs/scenters/scioc_list_new.php", r"transacci|transaction|pin|fecha|miembro"),
    "dpaDownload": ("/obs/report/dpa_download.php", r"dpa|download|descarg|fecha|report|producto"),
    "iocDownload": ("/obs/ioc/scioc_download_data.php", r"ioc|download|descarg|fecha|report"),
}

COLUMNAS_STOCK = [
    "Código",
    "Producto",
    "Apertura",
    "Recepción",
    "Factura",
    "Cash Bill",
    "Recibo cliente",
    "Ajuste",
    "IOC",
    "DSP",
    "Cierre",
    "Valor inventario",
]

ALLOWED_REPORT_PREFIXES = (
    "/obs/scenters/",
    "/obs/membership/",
    "/obs/ioc/",
    "/obs/report/",
)

app = FastAPI(title="Sistema DXN local (conexión directa sin extensión)")


@dataclass
class ObsSession:
    sid: str
    cj: http.cookiejar.CookieJar = field(default_factory=http.cookiejar.CookieJar)
    cid: str = ""
    authenticated: bool = False
    last_url: str = OBS_INDEX_URL
    menu_links: dict[str, str] = field(default_factory=dict)
    last_seen: float = field(default_factory=time.monotonic)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def opener(self) -> urllib.request.OpenerDirector:
        ctx = ssl.create_default_context()
        op = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.cj),
            urllib.request.HTTPSHandler(context=ctx),
        )
        op.addheaders = [
            ("User-Agent", USER_AGENT),
            ("Accept-Language", "es-AR,es;q=0.9,en;q=0.8"),
        ]
        return op


IS_VERCEL = bool(os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV"))
DXN_OBS_COOKIE = "dxn_obs_enc"
DXN_CAP_COOKIE = "dxn_cap_enc"

# Sesión única compartida de DXN OBS6 en servidor local (en Vercel se hidrata por cookie Fernet cifrada).
SHARED_OBS_SESSION = ObsSession(sid="central")
SESSIONS_LOCK = threading.Lock()


def _fernet_sesion():
    from cryptography.fernet import Fernet

    raw_secret = (
        os.environ.get("SESSION_SECRET")
        or os.environ.get("VITE_SUPABASE_PUBLISHABLE_KEY")
        or "dxn-local-session-secret-v1"
    )
    key = base64.urlsafe_b64encode(hashlib.sha256(raw_secret.encode("utf-8")).digest())
    return Fernet(key)


def _serializar_sesion_cookie(sess: ObsSession) -> str:
    cookies_list = [
        {
            "name": c.name,
            "value": c.value,
            "domain": c.domain or "obs6.dxn2u.com",
            "path": c.path or "/",
            "secure": bool(c.secure),
        }
        for c in sess.cj
    ]
    payload = {
        "cookies": cookies_list,
        "cid": sess.cid or "",
        "authenticated": bool(sess.authenticated),
        "last_url": sess.last_url or OBS_INDEX_URL,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return _fernet_sesion().encrypt(raw).decode("ascii")


def _deserializar_sesion_cookie(token: str) -> ObsSession | None:
    if not token:
        return None
    try:
        raw = _fernet_sesion().decrypt(token.encode("ascii"), ttl=43200)
        data = json.loads(raw.decode("utf-8"))
        sess = ObsSession(sid="vercel")
        sess.cid = str(data.get("cid") or "")
        sess.authenticated = bool(data.get("authenticated"))
        sess.last_url = str(data.get("last_url") or OBS_INDEX_URL)
        for c in data.get("cookies") or []:
            ck = http.cookiejar.Cookie(
                version=0,
                name=str(c["name"]),
                value=str(c["value"]),
                port=None,
                port_specified=False,
                domain=str(c.get("domain") or "obs6.dxn2u.com"),
                domain_specified=True,
                domain_initial_dot=str(c.get("domain") or "").startswith("."),
                path=str(c.get("path") or "/"),
                path_specified=True,
                secure=bool(c.get("secure")),
                expires=None,
                discard=True,
                comment=None,
                comment_url=None,
                rest={},
            )
            sess.cj.set_cookie(ck)
        return sess
    except Exception:
        return None


def _adjuntar_cookie_sesion(resp: Response, name: str, sess: ObsSession, max_age: int = 43200) -> None:
    try:
        tok = _serializar_sesion_cookie(sess)
        resp.set_cookie(
            key=name,
            value=tok,
            max_age=max_age,
            httponly=True,
            samesite="lax",
            secure=IS_VERCEL,
            path="/",
        )
    except Exception:
        pass


def _sb_ctx_desde_request(request: Request | None) -> dict[str, str] | None:
    if request is None:
        return None
    url, apikey = obtener_config_supabase()
    token = (request.headers.get("x-supabase-token") or request.query_params.get("sb_token") or "").strip()
    if not url or not apikey or not token:
        return None
    return {"url": url, "apikey": apikey, "token": token}


_CLOUD_DXN_CACHE: dict[str, Any] = {"ts": 0.0, "token": ""}


def _guardar_sesion_compartida_sb(sb_ctx: dict[str, str] | None, sess: ObsSession) -> None:
    if not sb_ctx:
        return
    try:
        tok = _serializar_sesion_cookie(sess)
        _CLOUD_DXN_CACHE["ts"] = time.monotonic()
        _CLOUD_DXN_CACHE["token"] = tok
        _arca._sb_rest_arca(
            sb_ctx,
            "POST",
            "dxn_sesion_compartida?on_conflict=id",
            {"id": "central", "token_cifrado": tok, "actualizado_en": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
            prefer="resolution=merge-duplicates,return=minimal",
        )
    except Exception:
        pass


def _limpiar_sesion_compartida_sb(sb_ctx: dict[str, str] | None) -> None:
    _CLOUD_DXN_CACHE["ts"] = time.monotonic()
    _CLOUD_DXN_CACHE["token"] = ""
    if not sb_ctx:
        return
    try:
        _arca._sb_rest_arca(
            sb_ctx,
            "POST",
            "dxn_sesion_compartida?on_conflict=id",
            {"id": "central", "token_cifrado": "", "actualizado_en": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
            prefer="resolution=merge-duplicates,return=minimal",
        )
    except Exception:
        pass


def _cargar_sesion_compartida_sb(sb_ctx: dict[str, str] | None) -> ObsSession | None:
    ahora = time.monotonic()
    tok = ""
    if ahora - float(_CLOUD_DXN_CACHE.get("ts") or 0) < 15.0:
        tok = str(_CLOUD_DXN_CACHE.get("token") or "")
    elif sb_ctx:
        rows = _arca._sb_rest_arca(sb_ctx, "GET", "dxn_sesion_compartida?select=token_cifrado&id=eq.central&limit=1")
        if isinstance(rows, list) and rows and isinstance(rows[0], dict):
            tok = str(rows[0].get("token_cifrado") or "")
            _CLOUD_DXN_CACHE["ts"] = ahora
            _CLOUD_DXN_CACHE["token"] = tok
    if not tok:
        return None
    s = _deserializar_sesion_cookie(tok)
    if s and s.authenticated:
        s.sid = "compartida"
        return s
    return None


def obtener_o_crear_sesion(request: Request, response: Response) -> ObsSession:
    if IS_VERCEL:
        s_obs = _deserializar_sesion_cookie(request.cookies.get(DXN_OBS_COOKIE, ""))
        if s_obs and s_obs.authenticated:
            return s_obs
        s_shared = _cargar_sesion_compartida_sb(_sb_ctx_desde_request(request))
        if s_shared and s_shared.authenticated:
            return s_shared
        s_cap = _deserializar_sesion_cookie(request.cookies.get(DXN_CAP_COOKIE, ""))
        if s_cap:
            return s_cap
        return ObsSession(sid="vercel")
    with SESSIONS_LOCK:
        SHARED_OBS_SESSION.last_seen = time.monotonic()
        return SHARED_OBS_SESSION


def obtener_sesion_existente(request: Request, incluir_prelogin: bool = False) -> ObsSession | None:
    if IS_VERCEL:
        s_obs = _deserializar_sesion_cookie(request.cookies.get(DXN_OBS_COOKIE, ""))
        if s_obs and s_obs.authenticated:
            return s_obs
        if incluir_prelogin:
            s_cap = _deserializar_sesion_cookie(request.cookies.get(DXN_CAP_COOKIE, ""))
            if s_cap:
                return s_cap
        s_shared = _cargar_sesion_compartida_sb(_sb_ctx_desde_request(request))
        if s_shared and s_shared.authenticated:
            return s_shared
        return None
    with SESSIONS_LOCK:
        SHARED_OBS_SESSION.last_seen = time.monotonic()
        return SHARED_OBS_SESSION


def decodificar_html(raw: bytes, headers: Any) -> str:
    charset = None
    try:
        charset = headers.get_content_charset()
    except Exception:
        charset = None
    for enc in (charset, "utf-8", "iso-8859-1"):
        if not enc:
            continue
        try:
            return raw.decode(enc)
        except Exception:
            continue
    return raw.decode("utf-8", errors="replace")


def obs_request(
    sess: ObsSession,
    url: str,
    data: dict[str, str] | None = None,
    referer: str | None = None,
    timeout: int = 20,
) -> tuple[int, str, bytes, Any]:
    encoded = urllib.parse.urlencode(data).encode("utf-8") if data is not None else None
    headers: dict[str, str] = {}
    eff_referer = referer or (sess.last_url if sess.authenticated else OBS_BASE)
    if eff_referer:
        headers["Referer"] = eff_referer
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        headers["Origin"] = OBS_ORIGIN
    req = urllib.request.Request(url, data=encoded, headers=headers)
    try:
        with sess.opener().open(req, timeout=timeout) as resp:
            raw = resp.read()
            final = resp.geturl()
            if final.startswith(OBS_ORIGIN) and not final.endswith(("/login.php", "/index.html")):
                sess.last_url = final
            return resp.status, final, raw, resp.headers
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, e.geturl(), raw, e.headers
    except urllib.error.URLError as e:
        raise HTTPException(
            502,
            f"No se pudo conectar con DXN OBS6 ({OBS_ORIGIN}): {e.reason}",
        ) from e
    except TimeoutError as e:
        raise HTTPException(
            504,
            "Tiempo de espera agotado al conectar con DXN OBS6.",
        ) from e


def dimensiones_imagen(raw: bytes) -> tuple[int, int]:
    if raw[:6] in (b"GIF87a", b"GIF89a") and len(raw) >= 10:
        return struct.unpack("<HH", raw[6:10])
    if raw[:8] == b"\x89PNG\r\n\x1a\n" and len(raw) >= 24:
        return struct.unpack(">II", raw[16:24])
    return (100, 41)


def extraer_datos_login_html(html: str) -> tuple[str | None, str, str, bool]:
    m_img = re.search(
        r'<img[^>]*id=["\']ketchup["\'][^>]*src=["\']([^"\']+)["\']',
        html,
        re.IGNORECASE,
    ) or re.search(
        r'<img[^>]*src=["\']([^"\']+)["\'][^>]*id=["\']ketchup["\']',
        html,
        re.IGNORECASE,
    )
    ketchup_src = html_lib.unescape(m_img.group(1)) if m_img else None

    m_cid = re.search(
        r'<input[^>]*id=["\']cid["\'][^>]*value=["\']([^"\']*)["\']',
        html,
        re.IGNORECASE,
    )
    cid = html_lib.unescape(m_cid.group(1)) if m_cid else ""

    m_msg = re.search(
        r'window\.loginMessage\s*=\s*"((?:\\.|[^"\\])*)"',
        html,
    ) or re.search(
        r"window\.loginMessage\s*=\s*'((?:\\.|[^'\\])*)'",
        html,
    )
    login_msg = ""
    if m_msg:
        try:
            login_msg = json.loads('"' + m_msg.group(1).replace('"', '\\"') + '"')
        except Exception:
            login_msg = m_msg.group(1)
        login_msg = html_lib.unescape(login_msg).strip()

    show_alert = bool(re.search(r"window\.showLoginAlert\s*=\s*true", html, re.IGNORECASE))
    return ketchup_src, cid, login_msg, show_alert


def descargar_captcha(sess: ObsSession, ketchup_src: str) -> dict[str, Any]:
    captcha_url = urllib.parse.urljoin(OBS_LOGIN_URL, ketchup_src)
    status, _, img_bytes, img_headers = obs_request(
        sess, captcha_url, referer=OBS_LOGIN_URL, timeout=15
    )
    if status != 200 or len(img_bytes) < 50:
        raise HTTPException(
            502,
            f"DXN no entregó una imagen CAPTCHA válida (HTTP {status}, {len(img_bytes)} bytes).",
        )
    ct = (img_headers.get("Content-Type") or "image/gif").split(";")[0].strip().lower()
    if not ct.startswith("image/"):
        raise HTTPException(
            502,
            f"DXN devolvió Content-Type inesperado para el CAPTCHA: {ct}",
        )
    width, height = dimensiones_imagen(img_bytes)
    b64 = base64.b64encode(img_bytes).decode("ascii")
    return {
        "captcha": f"data:{ct};base64,{b64}",
        "width": width,
        "height": height,
        "bytes": len(img_bytes),
    }


def es_pagina_login(final_url: str, html: str) -> bool:
    path = urllib.parse.urlparse(final_url).path.lower()
    if path.endswith("/login.php") or path in ("/obs/", "/obs/index.html"):
        return True
    if re.search(
        r'name=["\']frm_login["\']|id=["\']ketchup["\']|<frame[^>]*src=["\']login\.php["\']',
        html,
        re.IGNORECASE,
    ):
        return True
    return False


def extraer_redireccion_html(html: str, base_url: str) -> str | None:
    m_meta = re.search(
        r'<meta[^>]*http-equiv=["\']refresh["\'][^>]*content=["\'][^"\']*url=([^"\'>;\s]+)',
        html,
        re.IGNORECASE,
    )
    if m_meta:
        return urllib.parse.urljoin(base_url, html_lib.unescape(m_meta.group(1)))
    m_js = re.search(
        r'(?:window|top|self)?\.?location(?:\.href)?\s*=\s*["\']([^"\']+)["\']',
        html,
        re.IGNORECASE,
    )
    if m_js:
        destino = html_lib.unescape(m_js.group(1)).strip()
        if destino and not destino.lower().startswith("javascript:"):
            return urllib.parse.urljoin(base_url, destino)
    return None


# ===========================================================================
# PARSER HTML (TABLAS Y FORMULARIOS DE FILTRO DE SOLO LECTURA)
# ===========================================================================

class HtmlLinkParser(HTMLParser):
    """Extrae enlaces <a href="..."> con sus parámetros de consulta desde menu.php."""

    def __init__(self) -> None:
        super().__init__()
        self.hrefs: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() != "a":
            return
        for k, v in attrs:
            if k.lower() == "href" and v:
                self.hrefs.append(html_lib.unescape(v.strip()))


def actualizar_enlaces_menu(sess: ObsSession, menu_html: str, menu_url: str) -> None:
    lp = HtmlLinkParser()
    lp.feed(menu_html)
    enlaces: dict[str, str] = {}
    for href in lp.hrefs:
        if href.lower().startswith("javascript:") or href.startswith("#"):
            continue
        full = urllib.parse.urljoin(menu_url, href)
        parsed = urllib.parse.urlparse(full)
        if parsed.scheme in ("http", "https") and parsed.netloc == urllib.parse.urlparse(OBS_ORIGIN).netloc:
            # Conservar el enlace completo (incluyendo query string) indexado por pathname.
            if parsed.path not in enlaces or parsed.query:
                enlaces[parsed.path] = full
    if enlaces:
        sess.menu_links.update(enlaces)
    print(f"[DXN] menu_url={menu_url} links_detectados={len(enlaces)} paths={sorted(enlaces.keys())}")


def cargar_menu_y_verificar(sess: ObsSession, referer: str | None = None) -> tuple[bool, str, str]:
    ref = referer or sess.last_url or OBS_INDEX_URL
    # Usar /obs/member/index.php (o menu.php si aparece en los enlaces) siempre con Referer válido de OBS6.
    destino = sess.menu_links.get("/obs/member/menu.php") or OBS_INDEX_URL
    _, menu_url, menu_raw, menu_hdr = obs_request(sess, destino, referer=ref)
    menu_html = decodificar_html(menu_raw, menu_hdr)
    if es_pagina_login(menu_url, menu_html):
        return False, menu_url, menu_html
    actualizar_enlaces_menu(sess, menu_html, menu_url)
    return True, menu_url, menu_html


class HtmlTableParser(HTMLParser):
    """Extrae tablas hoja (sin tablas/inputs anidados) y el id #kolaps."""

    def __init__(self) -> None:
        super().__init__()
        self.stack: list[dict[str, Any]] = []
        self.tables: list[dict[str, Any]] = []
        self.in_cell = False
        self.cell_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        ad = {k.lower(): (v or "") for k, v in attrs}
        if t == "table":
            if self.stack:
                self.stack[-1]["has_nested_table"] = True
            self.stack.append(
                {
                    "id": ad.get("id", ""),
                    "rows": [],
                    "has_nested_table": False,
                    "has_controls": False,
                    "current_row": None,
                }
            )
        elif t in ("input", "select", "textarea") and self.stack:
            self.stack[-1]["has_controls"] = True
        elif t == "tr" and self.stack:
            self.stack[-1]["current_row"] = []
        elif t in ("td", "th") and self.stack and self.stack[-1]["current_row"] is not None:
            self.in_cell = True
            self.cell_buf = []
        elif t == "br" and self.in_cell:
            self.cell_buf.append(" ")

    def handle_data(self, data: str) -> None:
        if self.in_cell:
            self.cell_buf.append(data)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("td", "th") and self.in_cell and self.stack:
            text = re.sub(r"\s+", " ", "".join(self.cell_buf)).strip()
            if self.stack[-1]["current_row"] is not None:
                self.stack[-1]["current_row"].append(text)
            self.in_cell = False
            self.cell_buf = []
        elif t == "tr" and self.stack:
            row = self.stack[-1]["current_row"]
            if row:
                self.stack[-1]["rows"].append(row)
            self.stack[-1]["current_row"] = None
        elif t == "table" and self.stack:
            tbl = self.stack.pop()
            self.tables.append(tbl)


class HtmlFormParser(HTMLParser):
    """Extrae el primer formulario de filtro (campos, selects, botones) de una página."""

    def __init__(self) -> None:
        super().__init__()
        self.forms: list[dict[str, Any]] = []
        self.current_form: dict[str, Any] | None = None
        self.current_select: dict[str, Any] | None = None
        self.current_option: dict[str, Any] | None = None
        self.option_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        ad = {k.lower(): (v or "") for k, v in attrs}
        if t == "form":
            self.current_form = {
                "action": ad.get("action", ""),
                "method": (ad.get("method") or "post").lower(),
                "fields": [],
            }
        elif self.current_form is None:
            return
        elif t == "input":
            itype = (ad.get("type") or "text").lower()
            name = ad.get("name", "")
            if not name:
                return
            if itype in ("checkbox", "radio") and "checked" not in ad:
                return
            self.current_form["fields"].append(
                {
                    "tag": "input",
                    "type": itype,
                    "name": name,
                    "id": ad.get("id", ""),
                    "value": ad.get("value", ""),
                }
            )
        elif t == "button":
            btype = (ad.get("type") or "submit").lower()
            name = ad.get("name", "")
            if name or ad.get("onclick") or ad.get("id"):
                self.current_form["fields"].append(
                    {
                        "tag": "button",
                        "type": btype,
                        "name": name,
                        "id": ad.get("id", ""),
                        "value": ad.get("value", ""),
                        "onclick": ad.get("onclick", ""),
                    }
                )
        elif t == "select":
            name = ad.get("name", "")
            if not name:
                return
            self.current_select = {
                "tag": "select",
                "type": "select",
                "name": name,
                "id": ad.get("id", ""),
                "value": "",
                "options": [],
            }
        elif t == "option" and self.current_select is not None:
            self.current_option = {
                "value": ad.get("value"),
                "selected": "selected" in ad,
            }
            self.option_buf = []

    def handle_data(self, data: str) -> None:
        if self.current_option is not None:
            self.option_buf.append(data)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "option" and self.current_option is not None and self.current_select is not None:
            label = re.sub(r"\s+", " ", "".join(self.option_buf)).strip()
            val = self.current_option["value"]
            if val is None:
                val = label
            self.current_select["options"].append({"value": val, "label": label})
            if self.current_option["selected"] or self.current_select["value"] == "":
                self.current_select["value"] = val
            self.current_option = None
            self.option_buf = []
        elif t == "select" and self.current_select is not None and self.current_form is not None:
            self.current_form["fields"].append(self.current_select)
            self.current_select = None
        elif t == "form" and self.current_form is not None:
            self.forms.append(self.current_form)
            self.current_form = None


def parsear_informe_html(informe_id: str, html: str) -> dict[str, Any] | None:
    parser = HtmlTableParser()
    parser.feed(html)

    if informe_id == "inventario":
        kolaps = next((t for t in parser.tables if t["id"].lower() == "kolaps"), None)
        if kolaps and len(kolaps["rows"]) >= 2:
            m_per = re.search(r"Periodo\s*:\s*\[?([^\]<\r\n]+)\]?", html, re.IGNORECASE)
            periodo = html_lib.unescape(m_per.group(1)).strip() if m_per else ""
            # Buscar la fila de encabezados real dentro de #kolaps
            hdr_idx = next(
                (
                    i
                    for i, r in enumerate(kolaps["rows"][:5])
                    if len(r) >= 6 and re.search(r"c[oó]digo|producto|product|code", " ".join(r), re.IGNORECASE)
                ),
                0,
            )
            cols_raw = kolaps["rows"][hdr_idx]
            ncols = len(cols_raw)
            filas = [
                row
                for row in kolaps["rows"][hdr_idx + 1 :]
                if len(row) >= min(6, ncols) and row[0] and (len(row) > 1 and row[1])
            ]
            if filas:
                columnas = COLUMNAS_STOCK if ncols == 12 else cols_raw
                return {
                    "periodo": periodo,
                    "columnas": columnas,
                    "filas": filas,
                }

    if informe_id == "ordenesCompra":
        for tbl in parser.tables:
            if tbl["has_nested_table"]:
                continue
            rows = tbl["rows"]
            if len(rows) < 2:
                continue
            idx = next(
                (i for i, r in enumerate(rows) if len(r) >= 10 and re.search(r"fecha.*ingreso|no\.?\s*de\s*transacci", " ".join(r), re.IGNORECASE)),
                -1,
            )
            if idx < 0:
                continue
            cols_raw = rows[idx]
            ncols = len(cols_raw)
            ordenes: list[dict[str, Any]] = []
            orden_actual: dict[str, Any] | None = None

            for r in rows[idx + 1 :]:
                if not any(c.strip() for c in r):
                    continue
                first_txt = " ".join(c.strip() for c in r[:2]).strip()
                if re.match(r"^(total|subtotal|grand\s*total)", first_txt, re.IGNORECASE):
                    continue

                if len(r) >= 14 and r[1].strip() and re.search(r"[A-Z0-9]{3,}-", r[1]):
                    # Nueva orden de compra (fila principal de 15 columnas)
                    fecha_raw = r[0].strip()
                    fecha_iso = _normalizar_fecha_dxn_opt(fecha_raw) or _fecha_desde_num_trx(r[1].strip()) or ""
                    orden_actual = {
                        "fecha": fecha_raw,
                        "fecha_iso": fecha_iso,
                        "numero": r[1].strip(),
                        "proveedor": r[2].strip(),
                        "pv": r[3].strip(),
                        "sv": r[4].strip(),
                        "subtotal": r[5].strip(),
                        "descuento": r[6].strip(),
                        "iva": r[7].strip(),
                        "envio": r[8].strip(),
                        "rounding": r[9].strip(),
                        "total": r[10].strip(),
                        "notas": r[14].strip() if len(r) > 14 else "",
                        "items": [],
                    }
                    if r[11].strip() or r[12].strip():
                        orden_actual["items"].append(
                            {
                                "codigo": r[11].strip(),
                                "nombre": r[12].strip(),
                                "cantidad": r[13].strip(),
                            }
                        )
                    ordenes.append(orden_actual)
                elif orden_actual is not None:
                    # Fila de continuación con más productos de la misma orden (rowspan en columnas 0..10)
                    if len(r) in (3, 4) and (r[0].strip() or r[1].strip()):
                        orden_actual["items"].append(
                            {
                                "codigo": r[0].strip(),
                                "nombre": r[1].strip(),
                                "cantidad": r[2].strip(),
                            }
                        )
                    elif len(r) >= 14 and (r[11].strip() or r[12].strip()):
                        orden_actual["items"].append(
                            {
                                "codigo": r[11].strip(),
                                "nombre": r[12].strip(),
                                "cantidad": r[13].strip(),
                            }
                        )

            if ordenes:
                # Ordenar de mayor a menor: fecha más reciente arriba (y Nº transacción descendente)
                ordenes.sort(key=lambda o: (o["fecha_iso"], o["numero"]), reverse=True)
                detalles_compras = {o["numero"]: o for o in ordenes}
                filas_resumen = []
                for o in ordenes:
                    cant_prods = len(o["items"])
                    unid_tot = sum(parsear_numero(it["cantidad"]) for it in o["items"])
                    unid_txt = str(int(unid_tot)) if unid_tot == int(unid_tot) else f"{unid_tot:.2f}"
                    resumen_prod = (
                        f"{o['items'][0]['nombre']} (+{cant_prods - 1} más)"
                        if cant_prods > 1
                        else (o["items"][0]["nombre"] if cant_prods == 1 else "—")
                    )
                    filas_resumen.append(
                        [
                            o["fecha"],
                            o["numero"],
                            o["proveedor"],
                            f"{cant_prods} prod. ({unid_txt} u.) · {resumen_prod}",
                            o["pv"],
                            o["sv"],
                            o["subtotal"],
                            o["iva"],
                            o["envio"],
                            o["total"],
                        ]
                    )
                return {
                    "columnas": [
                        "Fecha",
                        "Nº Transacción",
                        "Proveedor",
                        "Productos",
                        "PV",
                        "SV",
                        "Subtotal",
                        "IVA",
                        "Envío",
                        "Total",
                    ],
                    "filas": filas_resumen,
                    "detalles_compras": detalles_compras,
                }

    _, patron_src = INFORMES[informe_id]
    patron = re.compile(patron_src, re.IGNORECASE)
    candidatos: list[dict[str, Any]] = []
    for tbl in parser.tables:
        if tbl["has_nested_table"]:
            continue
        rows = tbl["rows"]
        if len(rows) < 2:
            continue
        idx = next(
            (i for i, r in enumerate(rows) if len(r) >= 3 and patron.search(" ".join(r))),
            -1,
        )
        if idx < 0:
            continue
        columnas = rows[idx]
        datos = [
            r
            for r in rows[idx + 1 :]
            if len(r) == len(columnas) and any(c for c in r[:2])
        ]
        if datos:
            candidatos.append({"columnas": columnas, "filas": datos})

    if candidatos:
        candidatos.sort(key=lambda c: len(c["filas"]), reverse=True)
        return candidatos[0]
    return None


def extraer_formulario_filtro(html: str, page_url: str) -> dict[str, Any] | None:
    fp = HtmlFormParser()
    html_sano = re.sub(r"<!\[[\s\S]*?\]>", "", html or "")
    try:
        fp.feed(html_sano)
    except AssertionError:
        html_sano = re.sub(r"<!\[[^>]*>", "", html_sano)
        fp = HtmlFormParser()
        fp.feed(html_sano)
    if not fp.forms:
        return None
    form = fp.forms[0]
    action_raw = form["action"] or ""
    if not action_raw:
        m_act = re.search(r'\.action\s*=\s*["\']([^"\']+\.php[^"\']*)["\']', html, re.IGNORECASE)
        if m_act:
            action_raw = html_lib.unescape(m_act.group(1))
    action_url = urllib.parse.urljoin(page_url, action_raw)

    # Detectar si un campo oculto cmd recibe valor por JS (como en login.php).
    js_cmds = re.findall(r'\.cmd\.value\s*=\s*["\']([^"\']+)["\']', html, re.IGNORECASE)
    for f in form["fields"]:
        if f["name"].lower() == "cmd" and not f.get("value") and js_cmds:
            f["value"] = js_cmds[0]

    return {
        "action": action_url,
        "method": form["method"],
        "fields": form["fields"],
    }


def filtrar_campos_visibles(form: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not form:
        return []
    visibles = []
    for f in form["fields"]:
        if f["type"] in ("hidden", "submit", "button", "reset", "image"):
            continue
        visibles.append(
            {
                "name": f["name"],
                "type": f["type"],
                "value": f.get("value", ""),
                "options": f.get("options", []),
            }
        )
    return visibles


# ===========================================================================
# RUTAS DE PÁGINAS
# ===========================================================================

def servir(nombre: str) -> FileResponse:
    return FileResponse(ROOT / nombre, headers={"Cache-Control": "no-store"})


@app.get("/", include_in_schema=False)
def inicio():
    if IS_VERCEL:
        return servir("stock.html")
    return servir("login.html")


@app.get("/login", include_in_schema=False)
def login_sistema():
    return servir("login.html")


@app.get("/panel", include_in_schema=False)
def panel():
    return servir("stock.html")

@app.get("/catalogo", include_in_schema=False)
def catalogo():
    return servir("catalogo_interno.html")

@app.get("/tienda", include_in_schema=False)
def tienda_publica():
    return servir("tienda.html")


# ===========================================================================
# RUTAS DE ESTADO Y AUTENTICACIÓN DIRECTA (SIN EXTENSIÓN)
# ===========================================================================

@app.get("/api/extension/status")
def extension_status():
    # Modo directo activo: no requiere extensión en Chrome ni Edge.
    return {
        "conectada": True,
        "modo": "directo",
        "sin_extension": True,
        "version": "3.0.0-directo",
    }


@app.get("/api/auth/captcha")
def auth_captcha(request: Request):
    resp_headers: dict[str, str] = {"Cache-Control": "no-store"}
    tmp_resp = Response()
    sess = obtener_o_crear_sesion(request, tmp_resp)

    with sess.lock:
        if sess.authenticated:
            # Verificar si la sesión en OBS6 sigue activa con Referer válido.
            ok_menu, _, _ = cargar_menu_y_verificar(sess, referer=sess.last_url or OBS_INDEX_URL)
            if ok_menu:
                res = JSONResponse({"ok": True, "ya_ingresado": True}, headers=resp_headers)
                for k, v in tmp_resp.raw_headers:
                    if k.lower() == b"set-cookie":
                        res.raw_headers.append((k, v))
                return res
            sess.authenticated = False

        status, final_url, raw, headers = obs_request(sess, OBS_LOGIN_URL)
        if status >= 400:
            raise HTTPException(502, f"DXN devolvió HTTP {status} al abrir login.php.")
        html = decodificar_html(raw, headers)
        ketchup_src, cid, _, _ = extraer_datos_login_html(html)
        if not ketchup_src:
            raise HTTPException(
                502,
                f"No se encontró la imagen CAPTCHA (#ketchup) en {final_url}.",
            )
        sess.cid = cid
        cap = descargar_captcha(sess, ketchup_src)

    res = JSONResponse(
        {
            "ok": True,
            "ya_ingresado": False,
            "modo": "directo",
            **cap,
        },
        headers=resp_headers,
    )
    _adjuntar_cookie_sesion(res, DXN_CAP_COOKIE, sess, max_age=900)
    for k, v in tmp_resp.raw_headers:
        if k.lower() == b"set-cookie":
            res.raw_headers.append((k, v))
    return res


@app.post("/api/auth/captcha/refresh")
def auth_captcha_refresh(request: Request):
    tmp_resp = Response()
    sess = obtener_o_crear_sesion(request, tmp_resp)

    with sess.lock:
        status, _, raw, headers = obs_request(sess, OBS_RELOD_URL, referer=OBS_LOGIN_URL)
        if status != 200:
            raise HTTPException(502, f"DXN devolvió HTTP {status} al renovar el CAPTCHA.")
        txt = decodificar_html(raw, headers)
        try:
            data = json.loads(txt)
            uid = str(data.get("uid") or "").strip()
            sess.cid = str(data.get("cid") or "")
        except Exception as e:
            raise HTTPException(
                502, f"Respuesta inesperada de DXN al renovar el CAPTCHA: {txt[:120]}"
            ) from e
        if not uid:
            raise HTTPException(502, "DXN no devolvió un nuevo identificador de CAPTCHA.")
        cap = descargar_captcha(sess, f"captcha/CaptchaImage.php?uid=54;{uid}")

    res = JSONResponse({"ok": True, **cap}, headers={"Cache-Control": "no-store"})
    _adjuntar_cookie_sesion(res, DXN_CAP_COOKIE, sess, max_age=900)
    for k, v in tmp_resp.raw_headers:
        if k.lower() == b"set-cookie":
            res.raw_headers.append((k, v))
    return res


@app.post("/api/auth/login")
async def auth_login(request: Request):
    sess = obtener_sesion_existente(request, incluir_prelogin=True)
    if sess is None:
        raise HTTPException(
            400,
            "La sesión local del CAPTCHA venció. Pulsá ↻ para obtener un nuevo CAPTCHA.",
        )

    try:
        payload = await request.json()
    except Exception as e:
        raise HTTPException(400, "Solicitud JSON inválida.") from e

    # Credenciales usadas únicamente en memoria durante este POST; nunca se guardan ni se loguean.
    usuario = str(payload.get("usuario") or "").strip()
    clave = str(payload.get("clave") or "")
    captcha = str(payload.get("captcha") or "").strip()

    if not usuario or not clave or not captcha:
        raise HTTPException(400, "Completá usuario, contraseña y los dígitos del CAPTCHA.")

    with sess.lock:
        form_data = {
            "txt_user": usuario,
            "txt_pass": clave,
            "uid": captcha,
            "cid": sess.cid,
            "cmd": "masuk",
            "usertype": "0",
        }
        status, final_url, raw, headers = obs_request(
            sess,
            OBS_LOGIN_URL,
            data=form_data,
            referer=OBS_LOGIN_URL,
            timeout=25,
        )
        # Limpiar referencias a credenciales de inmediato.
        del usuario, clave, captcha, form_data, payload

        html = decodificar_html(raw, headers)

        # Seguir posible redirección HTML/JS si no es login.php.
        if not es_pagina_login(final_url, html):
            redir = extraer_redireccion_html(html, final_url)
            if redir and redir.startswith(OBS_ORIGIN):
                status, final_url, raw, headers = obs_request(sess, redir, referer=final_url)
                html = decodificar_html(raw, headers)

        if es_pagina_login(final_url, html):
            ketchup_src, cid, login_msg, show_alert = extraer_datos_login_html(html)
            sess.cid = cid
            qs_msg = urllib.parse.parse_qs(urllib.parse.urlparse(final_url).query).get("msg", [""])[0]
            error_dxn = login_msg or qs_msg
            if not error_dxn and show_alert:
                error_dxn = "DXN indicó una alerta de sesión activa (verificá si ya tenés otra sesión abierta)."
            if not error_dxn:
                error_dxn = "DXN rechazó el ingreso. Revisá usuario, contraseña y los dígitos del CAPTCHA."

            nuevo_cap: dict[str, Any] = {}
            if ketchup_src:
                try:
                    nuevo_cap = descargar_captcha(sess, ketchup_src)
                except Exception:
                    nuevo_cap = {}

            r_err = JSONResponse(
                {"ok": False, "error": error_dxn, **nuevo_cap},
                status_code=401,
                headers={"Cache-Control": "no-store"},
            )
            _adjuntar_cookie_sesion(r_err, DXN_CAP_COOKIE, sess, max_age=900)
            return r_err

        print(
            f"[DXN] login POST -> status={status} final_url={final_url} "
            f"cookies={[c.name for c in sess.cj]} has_logout={'logout.php' in html.lower()}"
        )

        # Confirmar sesión oficial leyendo el menú y capturando los enlaces reales (con query string).
        if "logout.php" in html.lower():
            actualizar_enlaces_menu(sess, html, final_url)
        if not sess.menu_links:
            ok_menu, menu_url, menu_html = cargar_menu_y_verificar(sess, referer=final_url)
            if not ok_menu:
                ketchup_src, cid, login_msg, _ = extraer_datos_login_html(menu_html)
                sess.cid = cid
                nuevo_cap = {}
                if ketchup_src:
                    try:
                        nuevo_cap = descargar_captcha(sess, ketchup_src)
                    except Exception:
                        nuevo_cap = {}
                return JSONResponse(
                    {
                        "ok": False,
                        "error": login_msg or "DXN no confirmó la sesión. Intentá nuevamente.",
                        **nuevo_cap,
                    },
                    status_code=401,
                    headers={"Cache-Control": "no-store"},
                )

        sess.authenticated = True

    if not IS_VERCEL:
        try:
            _iniciar_indexador_recibos_async(sess)
        except Exception:
            pass

    _guardar_sesion_compartida_sb(_sb_ctx_desde_request(request), sess)
    res_ok = JSONResponse(
        {"ok": True, "redirect": "/panel", "compartida": True},
        headers={"Cache-Control": "no-store"},
    )
    _adjuntar_cookie_sesion(res_ok, DXN_OBS_COOKIE, sess, max_age=43200)
    res_ok.delete_cookie(DXN_CAP_COOKIE, path="/")
    return res_ok


@app.get("/api/auth/session")
def auth_session(request: Request, verificar: int = 0):
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        return JSONResponse({"ok": True, "ingresado": False}, headers={"Cache-Control": "no-store"})

    if verificar:
        with sess.lock:
            ok_menu, _, _ = cargar_menu_y_verificar(sess)
            if not ok_menu:
                sess.authenticated = False
                _limpiar_sesion_compartida_sb(_sb_ctx_desde_request(request))
                r_exp = JSONResponse({"ok": True, "ingresado": False}, headers={"Cache-Control": "no-store"})
                r_exp.delete_cookie(DXN_OBS_COOKIE, path="/")
                return r_exp

    es_comp = sess.sid == "compartida"
    res = JSONResponse({"ok": True, "ingresado": True, "compartida": es_comp}, headers={"Cache-Control": "no-store"})
    if IS_VERCEL and es_comp:
        # Guardar también en cookie local de esta terminal para evitar releer Supabase en cada click
        _adjuntar_cookie_sesion(res, DXN_OBS_COOKIE, sess, max_age=43200)
    return res


@app.post("/api/auth/logout")
def auth_logout(request: Request):
    global SHARED_OBS_SESSION
    sess = obtener_sesion_existente(request)
    if sess:
        with sess.lock:
            try:
                obs_request(sess, OBS_LOGOUT_URL, timeout=10)
            except Exception:
                pass
            sess.authenticated = False
            sess.cj = http.cookiejar.CookieJar()
            sess.cid = ""
            sess.menu_links = {}
    _limpiar_sesion_compartida_sb(_sb_ctx_desde_request(request))
    resp = JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    resp.delete_cookie(DXN_OBS_COOKIE, path="/")
    resp.delete_cookie(DXN_CAP_COOKIE, path="/")
    return resp


# ===========================================================================
# CONSULTA EN VIVO DE MÓDULOS (STOCK, VENTAS, COMPRAS, SOCIOS, IOC)
# ===========================================================================

def abrir_pagina_informe(sess: ObsSession, informe_id: str) -> tuple[str, str]:
    ruta, _ = INFORMES[informe_id]
    if not sess.menu_links:
        ok_menu, _, _ = cargar_menu_y_verificar(sess)
        if not ok_menu:
            sess.authenticated = False
            raise HTTPException(401, "La sesión en DXN expiró. Volvé a iniciar sesión.")

    url = sess.menu_links.get(ruta, OBS_ORIGIN + ruta)
    ref = sess.last_url or OBS_INDEX_URL
    status, final_url, raw, headers = obs_request(sess, url, referer=ref)
    html = decodificar_html(raw, headers)
    print(
        f"[DXN] informe={informe_id} req_path={urllib.parse.urlparse(url).path} "
        f"has_query={bool(urllib.parse.urlparse(url).query)} "
        f"status={status} final_url={final_url} es_login={es_pagina_login(final_url, html)}"
    )

    if es_pagina_login(final_url, html):
        # Comprobar si la sesión en index/menu sigue viva (con Referer válido).
        ok_menu, _, _ = cargar_menu_y_verificar(sess, referer=OBS_INDEX_URL)
        if not ok_menu:
            sess.authenticated = False
            raise HTTPException(401, "La sesión en DXN expiró. Volvé a iniciar sesión.")
        # Reintentar una vez con el enlace recién refrescado del menú.
        url_retry = sess.menu_links.get(ruta)
        if url_retry and url_retry != url:
            status, final_url, raw, headers = obs_request(sess, url_retry, referer=sess.last_url or OBS_INDEX_URL)
            html = decodificar_html(raw, headers)
            print(f"[DXN] retry informe={informe_id} final_url={final_url} es_login={es_pagina_login(final_url, html)}")
        if es_pagina_login(final_url, html):
            tiene_link = ruta in sess.menu_links
            raise HTTPException(
                403,
                f"La sesión en OBS6 está activa, pero DXN redirigió este informe ({ruta}) al login "
                f"(en menu.php: {'sí' if tiene_link else 'no'}). "
                f"Verificá si tu perfil tiene acceso a este informe.",
            )

    return final_url, html


def _extraer_sc_code_desde_html(html_doc: str) -> str:
    for pat in (
        r"usrnm\s*:\s*['\"](\d{5,15})['\"]",
        r"Centro de servicio\s*\((\d{5,15})\)",
        r"name=['\"]txt_scid['\"][^>]*value=['\"](\d{5,15})['\"]",
    ):
        m = re.search(pat, html_doc or "", re.IGNORECASE)
        if m:
            return m.group(1)
    return ""


def consultar_informe_interno(
    sess: ObsSession,
    informe_id: str,
    valores_usuario: dict[str, Any] | None = None,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, str]:
    valores = valores_usuario or {}
    final_url, html = abrir_pagina_informe(sess, informe_id)
    form = extraer_formulario_filtro(html, final_url)

    if form:
        action_url = form["action"]
        action_path = urllib.parse.urlparse(action_url).path
        if not action_url.startswith(OBS_ORIGIN) or not action_path.startswith(ALLOWED_REPORT_PREFIXES):
            raise HTTPException(400, "Acción de formulario fuera de rutas de consulta permitidas.")

        datos: dict[str, str] = {}
        for campo in form["fields"]:
            nombre = campo.get("name", "")
            if not nombre:
                continue
            if campo["type"] in ("submit", "button", "reset", "image"):
                if campo.get("id") == "btnOK" or campo["type"] == "submit":
                    datos[nombre] = campo.get("value", "")
                continue
            datos[nombre] = str(valores.get(nombre, campo.get("value", "")))

        # Ajustes fieles al JS de cada pantalla de OBS6 (extraídos de obs_sandbox/)
        if informe_id == "ordenesCompra":
            # sc_purch_fltr.php: valid_cek() cambia action a sc_purch_rptb.php y asigna scs="'610034508'" (entre comillas simples)
            sc_raw = (datos.get("txt_scid") or datos.get("cboscid") or "").strip().strip("'\"")
            if not sc_raw or sc_raw.lower() == "--select--":
                sc_raw = _extraer_sc_code_desde_html(html)
            if sc_raw:
                datos["scs"] = f"'{sc_raw}'"
                datos["cboscid"] = sc_raw
            action_url = urllib.parse.urljoin(final_url, "sc_purch_rptb.php")
            action_path = urllib.parse.urlparse(action_url).path
        elif informe_id == "rr":
            # sc_rr.php: jFind('1') envía POST a sc_rr.php con _stat='1' (no list_rr.php)
            datos["_stat"] = "1"
            action_url = urllib.parse.urljoin(final_url, "sc_rr.php")
            action_path = urllib.parse.urlparse(action_url).path
        elif informe_id == "ordenesVenta":
            # list_so_sc.php: validcek(1) usa cbcnt_sc_lst.php con txt_key='x' si está vacío
            if not datos.get("txt_key"):
                datos["txt_key"] = "x"
            qs_so = urllib.parse.urlencode(
                {
                    "txt_msid": datos.get("txt_msid", ""),
                    "cbo_filter": datos.get("cbo_filter", ""),
                    "cbo_active": datos.get("cbo_active", ""),
                    "cbo_search": datos.get("cbo_search", ""),
                    "txt_key": datos.get("txt_key", "x"),
                    "txtTgl1": datos.get("txt_date_from", ""),
                    "txtTgl2": datos.get("txt_date_to", ""),
                }
            )
            action_url = urllib.parse.urljoin(final_url, f"cbcnt_sc_lst.php?{qs_so}")
            action_path = urllib.parse.urlparse(action_url).path
        elif informe_id == "inventario":
            # sc_sb_rpt_dsp.php: asegurar uwes='1' / _stat si el form los trae vacíos
            if "uwes" in datos and not datos["uwes"]:
                datos["uwes"] = "1"
            if "_stat" in datos and not datos["_stat"]:
                datos["_stat"] = "1"

        print(
            f"[DXN] submit informe={informe_id} method={form['method']} "
            f"action={action_path} campos={list(datos.keys())}"
        )

        if form["method"] == "get":
            qs = urllib.parse.urlencode(datos)
            sep = "&" if "?" in action_url else "?"
            _, final_url, raw, headers = obs_request(
                sess, f"{action_url}{sep}{qs}" if qs else action_url, referer=final_url
            )
        else:
            _, final_url, raw, headers = obs_request(
                sess, action_url, data=datos, referer=final_url, timeout=30
            )
        html = decodificar_html(raw, headers)
        if es_pagina_login(final_url, html):
            sess.authenticated = False
            raise HTTPException(401, "La sesión en DXN expiró. Volvé a iniciar sesión.")

    tabla = parsear_informe_html(informe_id, html)
    if tabla:
        print(
            f"[DXN] tabla informe={informe_id} cols={tabla.get('columnas')} "
            f"filas={len(tabla.get('filas') or [])}"
        )
    else:
        tp = HtmlTableParser()
        tp.feed(html)
        resumen_tablas = [
            (t["id"], len(t["rows"]), len(t["rows"][0]) if t["rows"] else 0, t["rows"][0][:5] if t["rows"] else [])
            for t in tp.tables
            if t["rows"]
        ]
        print(f"[DXN] sin_tabla informe={informe_id} todas_tablas={resumen_tablas[:8]}")
    return tabla, form, final_url


def parsear_numero(texto: str) -> float:
    s = re.sub(r"[^\d,.\-]", "", (texto or "").strip())
    if not s or s in ("-", ".", ","):
        return 0.0
    if "," in s and "." in s:
        if s.rfind(",") > s.rfind("."):
            s = s.replace(".", "").replace(",", ".")
        else:
            s = s.replace(",", "")
    elif "," in s:
        partes = s.split(",")
        if len(partes) == 2 and len(partes[1]) <= 2:
            s = s.replace(",", ".")
        else:
            s = s.replace(",", "")
    try:
        return float(s)
    except ValueError:
        return 0.0


def buscar_indice_columna(columnas: list[str], patrones: list[str]) -> int:
    norm = [c.strip().lower() for c in columnas]
    for pat in patrones:
        rx = re.compile(pat, re.IGNORECASE)
        for i, col in enumerate(norm):
            if rx.search(col):
                return i
    return -1


def agrupar_socios_desde_tablas(
    tablas: list[tuple[str, dict[str, Any]]],
) -> list[dict[str, Any]]:
    socios: dict[str, dict[str, Any]] = {}

    for origen, tabla in tablas:
        columnas = tabla.get("columnas") or []
        filas = tabla.get("filas") or []
        if not columnas or not filas:
            continue

        idx_cod = buscar_indice_columna(
            columnas,
            [
                r"c[oó]digo\s*(de)?\s*miembro",
                r"member\s*(code|id|no)",
                r"dist(ributor)?\s*(code|id)",
                r"\bmiembro\b",
                r"\bsocio\b",
            ],
        )
        idx_nom = buscar_indice_columna(
            columnas,
            [
                r"nombre\s*(de|del)?\s*miembro",
                r"member\s*name",
                r"\bnombre\b",
                r"\bname\b",
            ],
        )
        idx_pv = buscar_indice_columna(columnas, [r"\btotal\s*pv\b", r"\bpv\b", r"punt"])
        idx_sv = buscar_indice_columna(columnas, [r"\btotal\s*sv\b", r"\bsv\b"])
        idx_monto = buscar_indice_columna(
            columnas,
            [r"total\s*(amt|amount|importe|monto|net)", r"\bamount\b", r"\bimporte\b", r"\bmonto\b", r"\bvalor\b", r"\bprecio\b", r"\bprice\b", r"\btotal\b"],
        )
        idx_fecha = buscar_indice_columna(columnas, [r"fecha", r"date"])
        idx_trx = buscar_indice_columna(
            columnas,
            [r"(?:no\.?|n[úu]m|n[°º]).*transacci", r"trx\s*no", r"bill\s*no", r"\btrx\b", r"cash\s*bill", r"recibo", r"factura", r"invoice", r"^(?!.*(?:fecha|date)).*transacci"],
        )
        idx_prod = buscar_indice_columna(columnas, [r"nombre.*producto", r"product.*name", r"\bproducto\b", r"\bproduct\b", r"descripci"])
        idx_pcod = buscar_indice_columna(columnas, [r"c[oó]digo.*producto", r"product.*code"])
        idx_cant = buscar_indice_columna(columnas, [r"\bcant", r"\bqty\b", r"quantity"])

        if idx_cod < 0 and idx_nom < 0:
            continue

        for fila in filas:
            cod = (fila[idx_cod] if idx_cod >= 0 and idx_cod < len(fila) else "").strip()
            nom = (fila[idx_nom] if idx_nom >= 0 and idx_nom < len(fila) else "").strip()
            if not cod and not nom:
                continue
            if re.match(r"^(total|subtotal|grand\s*total)", (cod + " " + nom).strip(), re.IGNORECASE):
                continue

            clave = cod or nom.upper()
            pv = parsear_numero(fila[idx_pv]) if 0 <= idx_pv < len(fila) else 0.0
            sv = parsear_numero(fila[idx_sv]) if 0 <= idx_sv < len(fila) else 0.0
            monto = parsear_numero(fila[idx_monto]) if 0 <= idx_monto < len(fila) else 0.0
            fecha = fila[idx_fecha].strip() if 0 <= idx_fecha < len(fila) else ""
            trx = fila[idx_trx].strip() if 0 <= idx_trx < len(fila) else ""
            prod = fila[idx_prod].strip() if 0 <= idx_prod < len(fila) else ""
            pcod = fila[idx_pcod].strip() if 0 <= idx_pcod < len(fila) else ""
            cant = fila[idx_cant].strip() if 0 <= idx_cant < len(fila) else ""

            if clave not in socios:
                socios[clave] = {
                    "codigo": cod,
                    "nombre": nom,
                    "pv_total": 0.0,
                    "sv_total": 0.0,
                    "monto_total": 0.0,
                    "cantidad_compras": 0,
                    "ultima_compra": fecha,
                    "compras": [],
                    "_trxs": set(),
                }

            reg = socios[clave]
            if not reg["nombre"] and nom:
                reg["nombre"] = nom
            if not reg["codigo"] and cod:
                reg["codigo"] = cod

            reg["pv_total"] += pv
            reg["sv_total"] += sv
            reg["monto_total"] += monto
            if fecha and (not reg["ultima_compra"] or fecha > reg["ultima_compra"]):
                reg["ultima_compra"] = fecha

            if trx:
                reg["_trxs"].add(trx)
                reg["cantidad_compras"] = len(reg["_trxs"])
            else:
                reg["cantidad_compras"] += 1

            reg["compras"].append(
                {
                    "origen": origen,
                    "fecha": fecha,
                    "transaccion": trx,
                    "codigo_producto": pcod,
                    "producto": prod,
                    "cantidad": cant,
                    "pv": round(pv, 2),
                    "sv": round(sv, 2),
                    "monto": round(monto, 2),
                    "detalle": dict(zip(columnas, fila)),
                }
            )

    lista = []
    for reg in socios.values():
        reg.pop("_trxs", None)
        reg["pv_total"] = round(reg["pv_total"], 2)
        reg["sv_total"] = round(reg["sv_total"], 2)
        reg["monto_total"] = round(reg["monto_total"], 2)
        lista.append(reg)

    lista.sort(key=lambda s: (s["pv_total"], s["monto_total"], s["nombre"]), reverse=True)
    return lista


@app.get("/api/informes/{informe_id}/filtros")
def informe_filtros(informe_id: str, request: Request):
    if informe_id not in INFORMES:
        raise HTTPException(404, "Informe desconocido.")
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN. Iniciá sesión primero.")

    t0 = time.monotonic()
    with sess.lock:
        final_url, html = abrir_pagina_informe(sess, informe_id)

    form = extraer_formulario_filtro(html, final_url)
    tabla = parsear_informe_html(informe_id, html)
    filtros_vis = filtrar_campos_visibles(form)

    # Completar opciones que OBS6 carga por AJAX (ej. cboscid en ordenesCompra) y rango inicial útil en Compras
    if informe_id in ("ordenesCompra", "rr", "recepcion"):
        sc_code = _extraer_sc_code_desde_html(html)
        inicio_anio = f"01/01/{date.today().year}"
        for f in filtros_vis:
            if f.get("name") == "cboscid" and sc_code:
                f["value"] = sc_code
                f["options"] = [{"value": sc_code, "label": f"{sc_code} (Tu centro)"}]
            elif f.get("name") == "txtTgl1":
                f["value"] = inicio_anio

    ms = int((time.monotonic() - t0) * 1000)

    return JSONResponse(
        {
            "ok": True,
            "id": informe_id,
            "filtros": filtros_vis,
            "tabla": tabla,
            "ms": ms,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/informes/{informe_id}/consultar")
async def informe_consultar(informe_id: str, request: Request):
    if informe_id not in INFORMES:
        raise HTTPException(404, "Informe desconocido.")
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN. Iniciá sesión primero.")

    try:
        body = await request.json()
    except Exception:
        body = {}
    valores_usuario = (
        body.get("filtros")
        if isinstance(body, dict) and isinstance(body.get("filtros"), dict)
        else {}
    )

    t0 = time.monotonic()
    with sess.lock:
        tabla, _, _ = consultar_informe_interno(sess, informe_id, valores_usuario)

    ms = int((time.monotonic() - t0) * 1000)

    if not tabla:
        return JSONResponse(
            {
                "ok": False,
                "id": informe_id,
                "error": "DXN no devolvió una tabla de resultados con los filtros actuales. Ajustá los filtros y volvé a consultar.",
                "ms": ms,
            },
            headers={"Cache-Control": "no-store"},
        )

    return JSONResponse(
        {
            "ok": True,
            "id": informe_id,
            **tabla,
            "ms": ms,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/socios/filtros")
def socios_filtros(request: Request):
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN. Iniciá sesión primero.")

    with sess.lock:
        filtros_ventas: list[dict[str, Any]] = []
        fuente_ventas = "cash"
        for cand in ("cash", "resumen"):
            try:
                u, h = abrir_pagina_informe(sess, cand)
                f = extraer_formulario_filtro(h, u)
                vis = filtrar_campos_visibles(f)
                if vis:
                    filtros_ventas = vis
                    fuente_ventas = cand
                    break
            except HTTPException:
                continue

        filtros_padron: list[dict[str, Any]] = []
        try:
            u2, h2 = abrir_pagina_informe(sess, "socios")
            f2 = extraer_formulario_filtro(h2, u2)
            filtros_padron = filtrar_campos_visibles(f2)
        except HTTPException:
            pass

    return JSONResponse(
        {
            "ok": True,
            "fuente_ventas": fuente_ventas,
            "filtros_ventas": filtros_ventas,
            "filtros_padron": filtros_padron,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/socios/directorio")
async def socios_directorio(request: Request):
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN. Iniciá sesión primero.")

    try:
        body = await request.json()
    except Exception:
        body = {}
    valores = (
        body.get("filtros")
        if isinstance(body, dict) and isinstance(body.get("filtros"), dict)
        else {}
    )
    fuente = str(body.get("fuente") or "cash") if isinstance(body, dict) else "cash"
    orden_fuentes = [fuente] + [x for x in ("cash", "resumen") if x != fuente]

    t0 = time.monotonic()
    tablas_encontradas: list[tuple[str, dict[str, Any]]] = []
    fuente_usada = ""

    with sess.lock:
        for cand in orden_fuentes:
            try:
                tabla, _, _ = consultar_informe_interno(sess, cand, valores)
                if tabla and tabla.get("filas"):
                    tablas_encontradas.append((cand, tabla))
                    fuente_usada = cand
                    break
            except HTTPException as exc:
                if exc.status_code == 401:
                    raise
                continue

    ms = int((time.monotonic() - t0) * 1000)

    if not tablas_encontradas:
        return JSONResponse(
            {
                "ok": True,
                "socios": [],
                "fuente": fuente_usada,
                "mensaje": "No se encontraron compras en DXN para los filtros seleccionados. Ajustá las fechas/filtros y volvé a consultar.",
                "ms": ms,
            },
            headers={"Cache-Control": "no-store"},
        )

    socios = agrupar_socios_desde_tablas(tablas_encontradas)
    return JSONResponse(
        {
            "ok": True,
            "socios": socios,
            "fuente": fuente_usada,
            "columnas_origen": tablas_encontradas[0][1].get("columnas", []),
            "total_filas_origen": len(tablas_encontradas[0][1].get("filas", [])),
            "ms": ms,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/socios/detalle/{codigo}")
def socios_detalle(codigo: str, request: Request):
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN. Iniciá sesión primero.")

    cod_limpio = codigo.strip()
    if not cod_limpio:
        raise HTTPException(400, "Código de socio vacío.")

    t0 = time.monotonic()
    with sess.lock:
        final_url, html = abrir_pagina_informe(sess, "socios")
        form = extraer_formulario_filtro(html, final_url)
        valores: dict[str, str] = {}
        if form:
            for f in form["fields"]:
                n = f.get("name", "")
                if f["type"] == "select" and f.get("options"):
                    # Elegir opción de búsqueda por código de miembro.
                    opt_cod = next(
                        (
                            o["value"]
                            for o in f["options"]
                            if re.search(r"c[oó]digo|code|member\s*id", o["label"], re.IGNORECASE)
                        ),
                        f["options"][0]["value"],
                    )
                    valores[n] = opt_cod
                elif f["type"] in ("text", "search"):
                    valores[n] = cod_limpio
        tabla, _, _ = consultar_informe_interno(sess, "socios", valores)

    ms = int((time.monotonic() - t0) * 1000)
    ficha: dict[str, str] = {}
    if tabla and tabla.get("filas"):
        cols = tabla["columnas"]
        # Priorizar coincidencia exacta con el código buscado.
        elegida = next(
            (r for r in tabla["filas"] if any(c.strip() == cod_limpio for c in r)),
            tabla["filas"][0],
        )
        ficha = {cols[i]: elegida[i] for i in range(min(len(cols), len(elegida)))}

    return JSONResponse(
        {
            "ok": True,
            "codigo": cod_limpio,
            "ficha": ficha,
            "ms": ms,
        },
        headers={"Cache-Control": "no-store"},
    )


def _extraer_url_detalle_cb(html_lista: str, list_url: str, numero: str) -> tuple[str | None, str]:
    """Busca en la fila de cbcnt_sc_lst.php el enlace solo-lectura de detalle/impresión del Cash Bill."""
    tr_matches = re.findall(r"<tr\b[^>]*>.*?</tr>", html_lista, re.IGNORECASE | re.DOTALL)
    fila_html = next((tr for tr in tr_matches if numero in tr), "")
    if not fila_html:
        return None, "no_row_match"

    # 1. Buscar URLs directas .php en href o onclick dentro de la fila
    candidatas: list[str] = []
    for m in re.finditer(r"""(?:href|onclick)\s*=\s*["']([^"']+)["']""", fila_html, re.IGNORECASE):
        val = html_lib.unescape(m.group(1)).strip()
        for u in re.findall(r"""([a-zA-Z0-9_./-]+\.php(?:\?[^"'\\)\s]*)?)""", val, re.IGNORECASE):
            low = u.lower()
            if any(bad in low for bad in ("cancel", "del", "revoke", "void", "batal", "logout")):
                continue
            candidatas.append(u)

    if candidatas:
        # Priorizar URLs de vista / detalle / impresión
        candidatas.sort(
            key=lambda u: (
                0
                if re.search(r"view|det|print|cetak|show|nota|bill|cb|inv|rec", u, re.IGNORECASE)
                else 1,
                len(u),
            )
        )
        return urllib.parse.urljoin(list_url, candidatas[0]), "direct_link"

    # 2. Buscar llamada a función JS en onclick / href="javascript:fn(...)" y resolverla en <script>
    fn_calls = re.findall(
        r"""(?:onclick\s*=\s*["']|href\s*=\s*["']javascript:)[^"']*?\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]*)\)""",
        fila_html,
        re.IGNORECASE,
    )
    scripts = "\n".join(re.findall(r"<script\b[^>]*>(.*?)</script>", html_lista, re.IGNORECASE | re.DOTALL))
    for fn_name, raw_args in fn_calls:
        if any(bad in fn_name.lower() for bad in ("cancel", "del", "revoke", "void", "batal")):
            continue
        args = [a.strip().strip("'\"") for a in raw_args.split(",") if a.strip()]
        m_fn = re.search(
            rf"function\s+{re.escape(fn_name)}\s*\(([^)]*)\)\s*\{{(.*?)\}}",
            scripts,
            re.IGNORECASE | re.DOTALL,
        )
        if not m_fn:
            continue
        param_names = [p.strip() for p in m_fn.group(1).split(",") if p.strip()]
        body = m_fn.group(2)
        m_php = re.search(r"""["']([a-zA-Z0-9_./-]+\.php[^"']*)["']([^;\n]*)""", body, re.IGNORECASE)
        if not m_php:
            continue
        base_php = m_php.group(1)
        tail = m_php.group(2) or ""
        # Construir URL reemplazando + param + "..."
        expr = f'"{base_php}"{tail}'
        # Cortar al primer cierre de window.open / location
        expr = re.split(r"[,;\n)]", expr)[0]
        partes = [p.strip() for p in expr.split("+")]
        out_parts: list[str] = []
        param_map = dict(zip(param_names, args))
        for p in partes:
            if (p.startswith('"') and p.endswith('"')) or (p.startswith("'") and p.endswith("'")):
                out_parts.append(p[1:-1])
            elif p in param_map:
                out_parts.append(urllib.parse.quote(param_map[p], safe=""))
        resolved = "".join(out_parts)
        if ".php" in resolved:
            return urllib.parse.urljoin(list_url, resolved), f"js_fn:{fn_name}"

    return None, f"no_link_in_row:{fila_html[:220]}"


def _parsear_comprobante_venta_html(html_det: str) -> dict[str, Any]:
    """Extrae cabecera (metadatos) y tabla de productos vendidos del comprobante HTML de DXN OBS6."""
    tp = HtmlTableParser()
    tp.feed(html_det)

    tabla_items: dict[str, Any] | None = None
    mejor_puntaje = -1
    metadatos: dict[str, str] = {}

    for t in tp.tables:
        rows = [r for r in t["rows"] if any(c.strip() for c in r)]
        if len(rows) < 2:
            continue
        # Buscar fila de encabezados de ítems
        header_idx = -1
        for i, r in enumerate(rows[:6]):
            joined = " ".join(c.lower() for c in r)
            hits = sum(
                1
                for pat in (
                    r"c[oó]digo|code|item",
                    r"producto|product|descrip|nombre|name",
                    r"cant|qty|quantity",
                    r"\bpv\b",
                    r"\bsv\b",
                    r"precio|price|valor|importe|amount|subtotal|total",
                )
                if re.search(pat, joined, re.IGNORECASE)
            )
            if hits >= 3 and len(r) >= 4:
                header_idx = i
                puntaje = hits * 10 + len(rows)
                if puntaje > mejor_puntaje:
                    mejor_puntaje = puntaje
                    cols = [c.strip() or f"Col {k + 1}" for k, c in enumerate(r)]
                    filas_limpias = []
                    for dr in rows[i + 1 :]:
                        if not any(c.strip() for c in dr):
                            continue
                        norm_r = (dr + [""] * len(cols))[: len(cols)]
                        filas_limpias.append([c.strip() for c in norm_r])
                    tabla_items = {"columnas": cols, "filas": filas_limpias}
                break

        # Extraer pares etiqueta/valor de tablas de cabecera/totales (no menú)
        if header_idx < 0:
            for r in rows:
                celdas = [c.strip() for c in r if c.strip() and c.strip() != ":"]
                if len(celdas) == 2 and len(celdas[0]) <= 45 and len(celdas[1]) <= 120:
                    k = celdas[0].rstrip(":").strip()
                    if k and not re.search(r"menu|news|logout|please wait", k, re.IGNORECASE):
                        metadatos[k] = celdas[1]
                elif len(celdas) == 4:
                    for a, b in ((0, 1), (2, 3)):
                        k = celdas[a].rstrip(":").strip()
                        if k and len(k) <= 45 and len(celdas[b]) <= 120:
                            metadatos[k] = celdas[b]

    return {
        "tabla_items": tabla_items,
        "metadatos": metadatos,
        "total_tablas": len(tp.tables),
    }


@app.get("/api/ventas/detalle/{numero}")
def venta_detalle(numero: str, request: Request, fecha: str = ""):
    """Consulta en vivo (100% solo lectura) el detalle de productos de un Cash Bill en DXN OBS6."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN. Iniciá sesión en / para consultar el detalle en vivo.")

    num_limpio = numero.strip()
    if not num_limpio:
        raise HTTPException(400, "Número de transacción vacío.")

    fecha_iso = _normalizar_fecha_dxn_opt(fecha) or _fecha_desde_num_trx(num_limpio)
    if fecha_iso:
        d_obj = _parse_iso_date(fecha_iso) or date.today()
        d_str = _fecha_a_ddmmyyyy(d_obj)
    else:
        d_str = _fecha_a_ddmmyyyy(date.today())

    t0 = time.monotonic()
    html_det = ""
    stored_path = _kardex_buscar_receipt_url_db(num_limpio)
    es_ioc_num = "-IC" in num_limpio.upper() or "-RS" in num_limpio.upper() or "IOC" in num_limpio.upper()
    candidatos_dir = []
    if stored_path:
        candidatos_dir.append(urllib.parse.urljoin(OBS_ORIGIN, stored_path))
    if es_ioc_num:
        candidatos_dir.append(f"{OBS_BASE}module/receipt.php?tt=15&t={urllib.parse.quote(num_limpio)}&d=0&b=Back&s=610034508&sc=1")
    candidatos_dir.append(f"{OBS_BASE}module/receipt.php?t={urllib.parse.quote(num_limpio)}&tt=4&b=Back")
    if es_ioc_num:
        for tt_try in ("11", "10", "12", "13", "9", "8", "1", "2"):
            candidatos_dir.append(f"{OBS_BASE}module/receipt.php?t={urllib.parse.quote(num_limpio)}&tt={tt_try}&b=Back")
    with sess.lock:
        # 1. Vía rápida directa: /obs/module/receipt.php (1 solo request ~0.4s; soporta Cash Bill e IOC)
        for direct_url in candidatos_dir:
            try:
                _, u_dir, raw_dir, hdr_dir = obs_request(sess, direct_url, referer=OBS_INDEX_URL, timeout=20)
                txt_dir = decodificar_html(raw_dir, hdr_dir)
                if es_pagina_login(u_dir, txt_dir):
                    sess.authenticated = False
                    raise HTTPException(401, "La sesión en DXN expiró. Volvé a iniciar sesión.")
                if num_limpio in txt_dir:
                    html_det = txt_dir
                    break
            except HTTPException:
                raise
            except Exception:
                continue

        # 2. Fallback vía list_so_sc.php -> cbcnt_sc_lst.php si la vía directa no aplicaba
        if not html_det:
            final_url, html_form = abrir_pagina_informe(sess, "ordenesVenta")
            form = extraer_formulario_filtro(html_form, final_url)
            if not form:
                raise HTTPException(502, "No se encontró el formulario de Lista de Orden de Ventas en DXN.")
            datos = {f["name"]: f["value"] for f in form["fields"] if f["name"]}
            datos["cbo_filter"] = "0"
            datos["cbo_active"] = ""
            datos["cbo_search"] = "1"
            datos["txt_key"] = num_limpio
            datos["txt_date_from"] = d_str
            datos["txt_date_to"] = d_str
            qs_so = urllib.parse.urlencode(
                {
                    "txt_msid": datos.get("txt_msid", ""),
                    "cbo_filter": datos.get("cbo_filter", ""),
                    "cbo_active": datos.get("cbo_active", ""),
                    "cbo_search": datos.get("cbo_search", ""),
                    "txt_key": num_limpio,
                    "txtTgl1": d_str,
                    "txtTgl2": d_str,
                }
            )
            list_url = urllib.parse.urljoin(final_url, f"cbcnt_sc_lst.php?{qs_so}")
            _, list_final_url, raw_lst, hdr_lst = obs_request(sess, list_url, data=datos, referer=final_url, timeout=25)
            html_lst = decodificar_html(raw_lst, hdr_lst)
            if es_pagina_login(list_final_url, html_lst):
                sess.authenticated = False
                raise HTTPException(401, "La sesión en DXN expiró. Volvé a iniciar sesión.")

            det_url, origen_url = _extraer_url_detalle_cb(html_lst, list_final_url, num_limpio)
            print(f"[DXN] venta_detalle num={num_limpio} origen={origen_url} det_url={det_url}")
            if not det_url:
                ms = int((time.monotonic() - t0) * 1000)
                return JSONResponse(
                    {
                        "ok": False,
                        "numero": num_limpio,
                        "error": "No se encontró el enlace de detalle del comprobante en DXN para esta transacción.",
                        "origen": origen_url,
                        "ms": ms,
                    },
                    headers={"Cache-Control": "no-store"},
                )

            _, det_final_url, raw_det, hdr_det = obs_request(sess, det_url, referer=list_final_url, timeout=25)
            html_det = decodificar_html(raw_det, hdr_det)
            if es_pagina_login(det_final_url, html_det):
                sess.authenticated = False
                raise HTTPException(401, "La sesión en DXN expiró. Volvé a iniciar sesión.")

    parsed = _parsear_comprobante_venta_html(html_det)
    try:
        # No pisar un recibo ya indexado (preserva socio, tipo='ioc' y receipt_url)
        if not _kardex_buscar_receipt_url_db(num_limpio):
            items_k = _extraer_items_kardex_desde_parsed(parsed)
            if items_k:
                meta = parsed.get("metadatos") or {}
                soc_c = ""
                soc_n = ""
                for mk, mv in meta.items():
                    if re.search(r"c[oó]digo.*miembro|member.*code|distrib", mk, re.IGNORECASE):
                        soc_c = mv.strip()
                    elif re.search(r"nombre.*miembro|member.*name", mk, re.IGNORECASE):
                        soc_n = mv.strip()
                tipo_r = "ioc" if es_ioc_num else "venta"
                r_path = f"/obs/module/receipt.php?tt=15&t={urllib.parse.quote(num_limpio)}&d=0&b=Back&s=610034508&sc=1" if es_ioc_num else f"/obs/module/receipt.php?t={urllib.parse.quote(num_limpio)}&tt=4&b=Back"
                _kardex_guardar_lote_db(
                    [(num_limpio, fecha_iso or _fecha_desde_num_trx(num_limpio) or "", soc_c, soc_n, items_k, tipo_r, r_path)]
                )
    except Exception:
        pass
    ms = int((time.monotonic() - t0) * 1000)
    print(
        f"[DXN] venta_detalle parsed num={num_limpio} tablas={parsed['total_tablas']} "
        f"items={len((parsed['tabla_items'] or {}).get('filas') or [])} meta={len(parsed['metadatos'])} ms={ms}"
    )
    return JSONResponse(
        {
            "ok": True,
            "numero": num_limpio,
            "fecha": fecha_iso or "",
            "tabla_items": parsed["tabla_items"],
            "metadatos": parsed["metadatos"],
            "ms": ms,
        },
        headers={"Cache-Control": "no-store"},
    )


def _extraer_url_pdf_en_html(html_doc: str, base_url: str, numero: str) -> tuple[str | None, str]:
    """Busca enlaces o funciones JS de impresión/PDF oficial de un Cash Bill dentro de HTML de OBS6."""
    # 1. Buscar URLs .php directas con patrón de PDF / impresión / recibo
    candidatas: list[str] = []
    for m in re.finditer(r"""(?:href|onclick|action|src)\s*=\s*["']([^"']+)["']""", html_doc, re.IGNORECASE):
        val = html_lib.unescape(m.group(1)).strip()
        for u in re.findall(r"""([a-zA-Z0-9_./-]+\.php(?:\?[^"'\\)\s]*)?)""", val, re.IGNORECASE):
            low = u.lower()
            if any(bad in low for bad in ("cancel", "del", "revoke", "void", "batal", "logout", "menu.php", "news.php", "login.php")):
                continue
            if re.search(r"pdf|print|cetak|recibo|receipt|nota|fpdf|prn|rpt|slip", low):
                candidatas.append(u)

    if candidatas:
        candidatas.sort(
            key=lambda u: (
                0 if "pdf" in u.lower() else (1 if re.search(r"print|cetak|prn", u, re.IGNORECASE) else 2),
                0 if numero in u else 1,
                len(u),
            )
        )
        return urllib.parse.urljoin(base_url, candidatas[0]), "direct_pdf_link"

    # 2. Buscar llamadas a funciones JS en botones/enlaces de impresión/PDF y resolverlas en <script>
    scripts = "\n".join(re.findall(r"<script\b[^>]*>(.*?)</script>", html_doc, re.IGNORECASE | re.DOTALL))
    # Buscar directamente en los scripts URLs .php con pdf/print/cetak
    for m_fn in re.finditer(r"function\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]*)\)\s*\{(.*?)\}", scripts, re.IGNORECASE | re.DOTALL):
        fn_name, raw_params, body = m_fn.group(1), m_fn.group(2), m_fn.group(3)
        if not re.search(r"pdf|print|cetak|recibo|receipt|prn", fn_name + " " + body, re.IGNORECASE):
            continue
        if any(bad in fn_name.lower() for bad in ("cancel", "del", "revoke", "void", "batal")):
            continue
        m_call = re.search(
            rf"\b{re.escape(fn_name)}\s*\(([^)]*)\)",
            html_doc.replace(body, ""),
            re.IGNORECASE,
        )
        args = [a.strip().strip("'\"") for a in (m_call.group(1).split(",") if m_call else []) if a.strip()]
        param_names = [p.strip() for p in raw_params.split(",") if p.strip()]
        m_php = re.search(r"""["']([a-zA-Z0-9_./-]+\.php[^"']*)["']([^;\n]*)""", body, re.IGNORECASE)
        if not m_php:
            continue
        expr = re.split(r"[,;\n)]", f'"{m_php.group(1)}"{m_php.group(2) or ""}')[0]
        partes = [p.strip() for p in expr.split("+")]
        param_map = dict(zip(param_names, args))
        out_parts: list[str] = []
        for p in partes:
            if (p.startswith('"') and p.endswith('"')) or (p.startswith("'") and p.endswith("'")):
                out_parts.append(p[1:-1])
            elif p in param_map:
                out_parts.append(urllib.parse.quote(param_map[p], safe=""))
            else:
                # Si referencia un input hidden del form (ej. document.frm.txt_id.value o $('...').value)
                m_el = re.search(r"""['"]([a-zA-Z0-9_]+)['"]""", p)
                if m_el:
                    m_inp = re.search(
                        rf"""(?:name|id)\s*=\s*["']{re.escape(m_el.group(1))}["'][^>]*value\s*=\s*["']([^"']*)["']""",
                        html_doc,
                        re.IGNORECASE,
                    )
                    if m_inp:
                        out_parts.append(urllib.parse.quote(m_inp.group(1), safe=""))
        resolved = "".join(out_parts)
        if ".php" in resolved:
            return urllib.parse.urljoin(base_url, resolved), f"js_pdf_fn:{fn_name}"

    return None, "no_pdf_link_found"


def _buscar_navegador_pdf() -> str | None:
    candidatos = [
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("chrome") or "",
        shutil.which("google-chrome") or "",
        shutil.which("msedge") or "",
        shutil.which("chromium") or "",
    ]
    for c in candidatos:
        if c and os.path.isfile(c):
            return c
    return None


def _limpiar_html_comprobante(html_crudo: str) -> str:
    limpio = re.sub(r"<iframe\b[^>]*>[\s\S]*?</iframe>", "", html_crudo or "", flags=re.IGNORECASE)
    limpio = re.sub(r"<iframe\b[^>]*\/?>", "", limpio, flags=re.IGNORECASE)
    limpio = re.sub(r"<script\b[^>]*>[\s\S]*?</script>", "", limpio, flags=re.IGNORECASE)
    estilo = """<style>
      @page { size: A4; margin: 10mm; }
      input[type="button"], input[type="submit"], button, iframe, .acciones-print, .no-print { display: none !important; }
      body { margin: 0 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    </style>"""
    if re.search(r"</head>", limpio, re.IGNORECASE):
        limpio = re.sub(r"</head>", estilo + "</head>", limpio, count=1, flags=re.IGNORECASE)
    else:
        limpio = estilo + limpio
    return limpio


def _html_a_pdf_bytes(html_crudo: str) -> bytes | None:
    """Convierte HTML de comprobante a PDF real binario usando Chrome/Edge headless sin extensiones."""
    browser = _buscar_navegador_pdf()
    if not browser:
        return None
    tmp_dir = Path(tempfile.mkdtemp(prefix="dxn_pdf_"))
    try:
        html_path = tmp_dir / "recibo.html"
        pdf_path = tmp_dir / "recibo.pdf"
        prof_dir = tmp_dir / "prof"
        html_path.write_text(_limpiar_html_comprobante(html_crudo), encoding="utf-8")
        cmd = [
            browser,
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-extensions",
            "--no-pdf-header-footer",
            f"--user-data-dir={prof_dir}",
            f"--print-to-pdf={pdf_path}",
            html_path.as_uri(),
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20, check=False)
        if pdf_path.is_file() and pdf_path.stat().st_size > 500:
            raw = pdf_path.read_bytes()
            if raw[:4] == b"%PDF":
                return raw
        return None
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


@app.post("/api/ventas/pdf-local")
async def venta_pdf_local(request: Request):
    """Convierte el HTML limpio del Recibo del Miembro (desde Supabase) a un archivo .pdf descargable real."""
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e
    html_in = str(body.get("html") or "")
    numero = re.sub(r"[^A-Za-z0-9._-]", "", str(body.get("numero") or "comprobante")) or "comprobante"
    if not html_in.strip():
        raise HTTPException(400, "HTML vacío.")
    pdf_bytes = _html_a_pdf_bytes(html_in)
    if not pdf_bytes:
        raise HTTPException(503, "No se pudo generar el PDF localmente.")
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'attachment; filename="{numero}.pdf"',
            "Cache-Control": "no-store",
        },
    )


@app.get("/api/ventas/pdf/{numero}")
def venta_pdf(numero: str, request: Request, fecha: str = "", formato: str = "pdf"):
    """Descarga el .pdf real (formato=pdf) o el HTML limpio oficial (formato=html) del Recibo del Miembro desde DXN OBS6 (solo lectura)."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN para descargar el PDF oficial.")

    num_limpio = re.sub(r"[^A-Za-z0-9._-]", "", numero.strip())
    if not num_limpio:
        raise HTTPException(400, "Número de transacción vacío.")

    fecha_iso = _normalizar_fecha_dxn_opt(fecha) or _fecha_desde_num_trx(num_limpio)
    d_str = _fecha_a_ddmmyyyy(_parse_iso_date(fecha_iso) or date.today()) if fecha_iso else _fecha_a_ddmmyyyy(date.today())

    raw_pdf = b""
    hdr_pdf: dict[str, str] = {}
    pdf_final_url = ""
    origen = ""

    stored_path = _kardex_buscar_receipt_url_db(num_limpio)
    es_ioc_pdf = "-IC" in num_limpio.upper() or "-RS" in num_limpio.upper() or "IOC" in num_limpio.upper()
    candidatos_pdf = []
    if stored_path:
        candidatos_pdf.append(urllib.parse.urljoin(OBS_ORIGIN, stored_path))
    if es_ioc_pdf:
        candidatos_pdf.append(f"{OBS_BASE}module/receipt.php?tt=15&t={urllib.parse.quote(num_limpio)}&d=0&b=Back&s=610034508&sc=1")
    candidatos_pdf.append(f"{OBS_BASE}module/receipt.php?t={urllib.parse.quote(num_limpio)}&tt=4&b=Back")
    if es_ioc_pdf:
        for tt_try in ("11", "10", "12", "13", "9", "8", "1", "2"):
            candidatos_pdf.append(f"{OBS_BASE}module/receipt.php?t={urllib.parse.quote(num_limpio)}&tt={tt_try}&b=Back")

    with sess.lock:
        # 1. Vía rápida directa: /obs/module/receipt.php (Cash Bill e IOC)
        for direct_url in candidatos_pdf:
            try:
                _, u_dir, raw_dir, hdr_dir = obs_request(sess, direct_url, referer=OBS_INDEX_URL, timeout=25)
                txt_dir = decodificar_html(raw_dir, hdr_dir)
                if not es_pagina_login(u_dir, txt_dir) and num_limpio in txt_dir:
                    raw_pdf, hdr_pdf, pdf_final_url, origen = raw_dir, hdr_dir, u_dir, "direct_receipt"
                    break
            except Exception:
                continue

        # 2. Fallback vía list_so_sc.php -> cbcnt_sc_lst.php si la vía directa no aplicaba
        if not raw_pdf:
            final_url, html_form = abrir_pagina_informe(sess, "ordenesVenta")
            form = extraer_formulario_filtro(html_form, final_url)
            if not form:
                raise HTTPException(502, "No se encontró el formulario de Lista de Orden de Ventas en DXN.")
            datos = {f["name"]: f["value"] for f in form["fields"] if f["name"]}
            datos["cbo_filter"] = "0"
            datos["cbo_active"] = ""
            datos["cbo_search"] = "1"
            datos["txt_key"] = num_limpio
            datos["txt_date_from"] = d_str
            datos["txt_date_to"] = d_str
            qs_so = urllib.parse.urlencode(
                {
                    "txt_msid": datos.get("txt_msid", ""),
                    "cbo_filter": datos.get("cbo_filter", ""),
                    "cbo_active": datos.get("cbo_active", ""),
                    "cbo_search": datos.get("cbo_search", ""),
                    "txt_key": num_limpio,
                    "txtTgl1": d_str,
                    "txtTgl2": d_str,
                }
            )
            list_url = urllib.parse.urljoin(final_url, f"cbcnt_sc_lst.php?{qs_so}")
            _, list_final_url, raw_lst, hdr_lst = obs_request(sess, list_url, data=datos, referer=final_url, timeout=25)
            html_lst = decodificar_html(raw_lst, hdr_lst)
            if es_pagina_login(list_final_url, html_lst):
                sess.authenticated = False
                raise HTTPException(401, "La sesión en DXN expiró.")

            tr_matches = re.findall(r"<tr\b[^>]*>.*?</tr>", html_lst, re.IGNORECASE | re.DOTALL)
            fila_html = next((tr for tr in tr_matches if num_limpio in tr), "")
            pdf_url, origen = _extraer_url_pdf_en_html(fila_html, list_final_url, num_limpio) if fila_html else (None, "no_row")
            ref_url = list_final_url

            if not pdf_url:
                det_url, _ = _extraer_url_detalle_cb(html_lst, list_final_url, num_limpio)
                if det_url:
                    _, det_final_url, raw_det, hdr_det = obs_request(sess, det_url, referer=list_final_url, timeout=25)
                    html_det = decodificar_html(raw_det, hdr_det)
                    if not es_pagina_login(det_final_url, html_det):
                        pdf_url, origen = _extraer_url_pdf_en_html(html_det, det_final_url, num_limpio)
                        ref_url = det_final_url

            if not pdf_url:
                raise HTTPException(404, "No se encontró el enlace del comprobante oficial en DXN.")

            _, pdf_final_url, raw_pdf, hdr_pdf = obs_request(sess, pdf_url, referer=ref_url, timeout=30)

        ctype = (hdr_pdf.get("Content-Type") or "").lower()
        print(f"[DXN] venta_pdf num={num_limpio} origen={origen} url={pdf_final_url} ctype={ctype} bytes={len(raw_pdf)}")

    if raw_pdf[:4] == b"%PDF" or "application/pdf" in ctype:
        return Response(
            content=raw_pdf,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'attachment; filename="{num_limpio}.pdf"',
                "Cache-Control": "no-store",
            },
        )

    html_out = decodificar_html(raw_pdf, hdr_pdf)
    if es_pagina_login(pdf_final_url, html_out):
        sess.authenticated = False
        raise HTTPException(401, "La sesión en DXN expiró.")

    html_limpio = _limpiar_html_comprobante(html_out)
    if formato.lower() == "html":
        return Response(
            content=html_limpio,
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-store"},
        )

    # Convertir el comprobante HTML oficial de DXN directamente a un archivo .pdf real (sin extensiones ni diálogo de impresión)
    pdf_generado = _html_a_pdf_bytes(html_out)
    if pdf_generado:
        return Response(
            content=pdf_generado,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'attachment; filename="{num_limpio}.pdf"',
                "Cache-Control": "no-store",
            },
        )

    return Response(
        content=html_limpio,
        media_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


_COMPRA_RECEIPT_TT_CACHE: str | None = None


def _obtener_html_recibo_compra(sess: ObsSession, num_limpio: str, fecha: str = "") -> tuple[str, str]:
    """Obtiene el HTML oficial del Recibo del Centro de Distribución (AR001-MI...) desde DXN OBS6 (solo lectura)."""
    global _COMPRA_RECEIPT_TT_CACHE

    orden_tt = []
    if _COMPRA_RECEIPT_TT_CACHE:
        orden_tt.append(_COMPRA_RECEIPT_TT_CACHE)
    for cand in ("1", "2", "3", "5", "6", "4", "0", ""):
        if cand not in orden_tt:
            orden_tt.append(cand)

    with sess.lock:
        for tt in orden_tt:
            qs = f"t={urllib.parse.quote(num_limpio)}&tt={tt}&b=Back" if tt != "" else f"t={urllib.parse.quote(num_limpio)}&b=Back"
            url_try = f"{OBS_BASE}module/receipt.php?{qs}"
            try:
                _, u_fin, raw_r, hdr_r = obs_request(sess, url_try, referer=OBS_INDEX_URL, timeout=20)
                txt = decodificar_html(raw_r, hdr_r)
                if es_pagina_login(u_fin, txt):
                    sess.authenticated = False
                    raise HTTPException(401, "La sesión en DXN expiró. Volvé a iniciar sesión.")
                if num_limpio in txt and re.search(r"gran\s*total|total\s*de\s*compra|nombre\s*del\s*producto", txt, re.IGNORECASE):
                    _COMPRA_RECEIPT_TT_CACHE = tt
                    print(f"[DXN] compra_recibo num={num_limpio} origen=direct_tt:{tt} url={u_fin} bytes={len(raw_r)}")
                    return txt, u_fin
            except HTTPException:
                raise
            except Exception:
                continue

        # Fallback: buscar el enlace directo en la fila de sc_purch_rptb.php para esa fecha
        fecha_iso = _normalizar_fecha_dxn_opt(fecha) or _fecha_desde_num_trx(num_limpio)
        d_str = _fecha_a_ddmmyyyy(_parse_iso_date(fecha_iso) or date.today()) if fecha_iso else _fecha_a_ddmmyyyy(date.today())
        final_url, html_form = abrir_pagina_informe(sess, "ordenesCompra")
        form = extraer_formulario_filtro(html_form, final_url)
        if form:
            datos = {f["name"]: f["value"] for f in form["fields"] if f["name"]}
            sc_raw = _extraer_sc_code_desde_html(html_form)
            if sc_raw:
                datos["scs"] = f"'{sc_raw}'"
                datos["cboscid"] = sc_raw
            datos["txtTgl1"] = d_str
            datos["txtTgl2"] = d_str
            rpt_url = urllib.parse.urljoin(final_url, "sc_purch_rptb.php")
            _, rpt_fin, raw_rpt, hdr_rpt = obs_request(sess, rpt_url, data=datos, referer=final_url, timeout=25)
            html_rpt = decodificar_html(raw_rpt, hdr_rpt)
            if es_pagina_login(rpt_fin, html_rpt):
                sess.authenticated = False
                raise HTTPException(401, "La sesión en DXN expiró.")
            det_url, origen = _extraer_url_detalle_cb(html_rpt, rpt_fin, num_limpio)
            print(f"[DXN] compra_recibo fallback num={num_limpio} origen={origen} url={det_url}")
            if det_url:
                _, u_fin, raw_det, hdr_det = obs_request(sess, det_url, referer=rpt_fin, timeout=25)
                txt_det = decodificar_html(raw_det, hdr_det)
                if not es_pagina_login(u_fin, txt_det):
                    return txt_det, u_fin

    raise HTTPException(404, f"No se encontró el recibo oficial de DXN para la orden {num_limpio}.")


@app.get("/api/compras/detalle/{numero}")
def compra_detalle(numero: str, request: Request, fecha: str = ""):
    """Lee el detalle completo con precios unitarios, PV, SV y totales de una orden de compra desde DXN OBS6 (solo lectura)."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN.")
    num_limpio = re.sub(r"[^A-Za-z0-9._-]", "", numero.strip())
    if not num_limpio:
        raise HTTPException(400, "Número de orden vacío.")
    t0 = time.monotonic()
    html_det, _ = _obtener_html_recibo_compra(sess, num_limpio, fecha)
    parsed = _parsear_comprobante_venta_html(html_det)
    ms = int((time.monotonic() - t0) * 1000)
    return JSONResponse(
        {
            "ok": True,
            "numero": num_limpio,
            "fecha": _normalizar_fecha_dxn_opt(fecha) or _fecha_desde_num_trx(num_limpio) or "",
            "tabla_items": parsed["tabla_items"],
            "metadatos": parsed["metadatos"],
            "ms": ms,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/compras/pdf/{numero}")
def compra_pdf(numero: str, request: Request, fecha: str = "", formato: str = "pdf"):
    """Descarga el .pdf real (formato=pdf) o el HTML limpio oficial (formato=html) del Recibo del Centro de Distribución desde DXN OBS6."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión activa en DXN para descargar el recibo oficial.")
    num_limpio = re.sub(r"[^A-Za-z0-9._-]", "", numero.strip())
    if not num_limpio:
        raise HTTPException(400, "Número de orden vacío.")

    html_out, _ = _obtener_html_recibo_compra(sess, num_limpio, fecha)
    html_limpio = _limpiar_html_comprobante(html_out)
    if formato.lower() == "html":
        return Response(
            content=html_limpio,
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-store"},
        )

    pdf_generado = _html_a_pdf_bytes(html_out)
    if pdf_generado:
        return Response(
            content=pdf_generado,
            media_type="application/pdf",
            headers={
                "Content-Disposition": f'attachment; filename="{num_limpio}.pdf"',
                "Cache-Control": "no-store",
            },
        )
    return Response(
        content=html_limpio,
        media_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


# ===========================================================================
# SUPABASE: CONFIGURACIÓN DESDE .env.local Y SOPORTE DE IMPORTACIÓN (.xlsx)
# ===========================================================================

def leer_env_local() -> dict[str, str]:
    valores: dict[str, str] = {}
    for candidato in (ROOT / ".env.local", ROOT.parent / ".env.local"):
        if not candidato.is_file():
            continue
        try:
            for linea in candidato.read_text(encoding="utf-8").splitlines():
                txt = linea.strip()
                if not txt or txt.startswith("#") or "=" not in txt:
                    continue
                clave, valor = txt.split("=", 1)
                clave = clave.strip()
                valor = valor.strip().strip('"').strip("'")
                if clave and clave not in valores:
                    valores[clave] = valor
        except OSError:
            continue
    return valores


def obtener_config_supabase() -> tuple[str, str]:
    env_local = leer_env_local()
    url = (os.environ.get("VITE_SUPABASE_URL") or env_local.get("VITE_SUPABASE_URL") or "").strip().rstrip("/")
    key = (
        os.environ.get("VITE_SUPABASE_PUBLISHABLE_KEY")
        or env_local.get("VITE_SUPABASE_PUBLISHABLE_KEY")
        or ""
    ).strip()
    return url, key


@app.get("/admin", include_in_schema=False)
def admin_panel():
    return servir("admin.html")


@app.get("/supabase_client.js", include_in_schema=False)
def supabase_client_js():
    cc = "public, max-age=300, stale-while-revalidate=600" if IS_VERCEL else "no-store"
    return FileResponse(
        ROOT / "supabase_client.js",
        media_type="application/javascript; charset=utf-8",
        headers={"Cache-Control": cc},
    )


@app.get("/panel_unificado.js", include_in_schema=False)
def panel_unificado_js():
    cc = "public, max-age=300, stale-while-revalidate=600" if IS_VERCEL else "no-store"
    return FileResponse(
        ROOT / "panel_unificado.js",
        media_type="application/javascript; charset=utf-8",
        headers={"Cache-Control": cc},
    )


@app.get("/api/version")
def api_version():
    p = ROOT / "VERSION.json"
    if p.is_file():
        try:
            return JSONResponse(json.loads(p.read_text(encoding="utf-8")), headers={"Cache-Control": "no-store"})
        except Exception:
            pass
    return JSONResponse({"version": "1.5.0", "fecha": "", "cambios": []}, headers={"Cache-Control": "no-store"})


@app.get("/VERSION.json", include_in_schema=False)
def version_json_static():
    return FileResponse(ROOT / "VERSION.json", media_type="application/json; charset=utf-8", headers={"Cache-Control": "no-store"})


@app.get("/api/supabase/config")
def supabase_config():
    url, key = obtener_config_supabase()
    configured = bool(url and key)
    return JSONResponse(
        {
            "configured": configured,
            "url": url if configured else "",
            "publishableKey": key if configured else "",
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/supabase/auto-session")
def supabase_auto_session(request: Request):
    """Vincula automáticamente la sesión Admin de Supabase luego de que el administrador
    ya pasó el login oficial de DXN + CAPTCHA (evita tener que loguearse dos veces).
    - En Vercel: exige cookie HttpOnly firmada con Fernet (dxn_obs_enc) emitida exclusivamente
      tras superar el login oficial + CAPTCHA en DXN OBS6 (nunca otorga acceso a visitantes
      anónimos ni escala permisos de cuentas vendedor).
    - En PC local: exige loopback + sesión DXN activa.
    Lee SUPABASE_ADMIN_EMAIL / SUPABASE_ADMIN_PASSWORD de variables de entorno o .env.local."""
    if IS_VERCEL:
        sess = _deserializar_sesion_cookie(request.cookies.get(DXN_OBS_COOKIE, ""))
        if not sess or not sess.authenticated:
            return JSONResponse({"ok": False, "motivo": "dxn_no_autenticado"}, headers={"Cache-Control": "no-store"})
    else:
        client_host = request.client.host if request.client else ""
        if client_host not in ("127.0.0.1", "::1", "localhost"):
            raise HTTPException(403, "Solo disponible en la PC local del administrador.")
        sess = obtener_sesion_existente(request)
        if not sess or not sess.authenticated:
            return JSONResponse({"ok": False, "motivo": "dxn_no_autenticado"}, headers={"Cache-Control": "no-store"})

    url, pub_key = obtener_config_supabase()
    env_local = leer_env_local()
    email = (os.environ.get("SUPABASE_ADMIN_EMAIL") or env_local.get("SUPABASE_ADMIN_EMAIL") or "").strip()
    password = os.environ.get("SUPABASE_ADMIN_PASSWORD") or env_local.get("SUPABASE_ADMIN_PASSWORD") or ""
    if not (url and pub_key and email and password):
        return JSONResponse({"ok": False, "configured": False}, headers={"Cache-Control": "no-store"})

    payload = json.dumps({"email": email, "password": password}).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/auth/v1/token?grant_type=password",
        data=payload,
        headers={
            "apikey": pub_key,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    ctx = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=15, context=ctx) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        access_tok = data.get("access_token") or ""
        if access_tok:
            _guardar_sesion_compartida_sb({"url": url, "pub_key": pub_key, "token": access_tok}, sess)
        return JSONResponse(
            {
                "ok": True,
                "access_token": access_tok,
                "refresh_token": data.get("refresh_token"),
            },
            headers={"Cache-Control": "no-store"},
        )
    except urllib.error.HTTPError as exc:
        err_txt = exc.read().decode("utf-8", errors="replace")
        return JSONResponse(
            {"ok": False, "configured": True, "error": f"Auth Supabase rechazó credenciales locales ({exc.code}): {err_txt[:140]}"},
            headers={"Cache-Control": "no-store"},
        )
    except Exception as exc:
        return JSONResponse(
            {"ok": False, "configured": True, "error": str(exc)},
            headers={"Cache-Control": "no-store"},
        )


def _verificar_admin_supabase(sb_ctx: dict[str, str] | None) -> bool:
    """Verifica con Supabase (RPC public.es_administrador usando el JWT del usuario) que el llamador es Admin activo."""
    if not sb_ctx or not sb_ctx.get("token"):
        return False
    res = _arca._sb_rest_arca(sb_ctx, "POST", "rpc/es_administrador", {})
    return res is True


@app.post("/api/admin/usuarios")
async def api_admin_crear_usuario(request: Request):
    """Crea un usuario nuevo en Supabase Auth (sin cerrar la sesión del Admin) y lo habilita en public.equipo_usuarios.
    Requiere JWT de Administrador activo en X-Supabase-Token (nunca usa service_role)."""
    sb_ctx = _sb_ctx_desde_request(request)
    if not _verificar_admin_supabase(sb_ctx):
        raise HTTPException(403, "Solo un administrador activo puede crear usuarios del equipo.")

    try:
        body = await request.json()
    except Exception as exc:
        raise HTTPException(400, "JSON inválido.") from exc

    if not isinstance(body, dict):
        raise HTTPException(400, "Datos inválidos.")

    email = str(body.get("email") or "").strip().lower()
    password = str(body.get("password") or "")
    nombre = str(body.get("nombre") or "").strip()
    rol = str(body.get("rol") or "vendedor").strip().lower()

    if not email or "@" not in email or "." not in email.split("@", 1)[-1]:
        raise HTTPException(400, "Ingresá un email válido (ej. vendedor@gmail.com).")
    if len(password) < 6:
        raise HTTPException(400, "La contraseña debe tener al menos 6 caracteres.")
    if rol not in ("vendedor", "admin"):
        raise HTTPException(400, "El rol debe ser 'vendedor' o 'admin'.")
    if not nombre:
        nombre = email.split("@", 1)[0]

    url = sb_ctx["url"]
    pub_key = sb_ctx["pub_key"]
    ctx = ssl.create_default_context()

    # 1. Crear cuenta en Supabase Auth vía /auth/v1/signup (server-side, sin tocar la sesión del navegador)
    signup_payload = json.dumps({
        "email": email,
        "password": password,
        "data": {"nombre": nombre, "rol": rol},
    }).encode("utf-8")
    req_signup = urllib.request.Request(
        f"{url}/auth/v1/signup",
        data=signup_payload,
        headers={
            "apikey": pub_key,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req_signup, timeout=20, context=ctx) as resp:
            signup_data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raw_err = exc.read().decode("utf-8", errors="replace")
        try:
            err_json = json.loads(raw_err)
            msg_err = err_json.get("msg") or err_json.get("error_description") or err_json.get("message") or raw_err
        except Exception:
            msg_err = raw_err
        low = str(msg_err).lower()
        if exc.code == 429 or "rate limit" in low:
            raise HTTPException(
                429,
                "Supabase limitó el envío de mails de confirmación por esta hora. "
                "Podés esperar unos minutos o desactivar 'Confirm email' en Supabase → Authentication → Providers → Email para crear usuarios ilimitados al instante.",
            ) from exc
        if "already registered" in low or "already exists" in low:
            raise HTTPException(
                409,
                "Ese email ya está registrado en Supabase Auth. Si ya estaba en el equipo desactivado, podés reactivarlo desde la tabla de usuarios.",
            ) from exc
        raise HTTPException(400, f"Supabase Auth rechazó el alta: {str(msg_err)[:220]}") from exc
    except Exception as exc:
        raise HTTPException(502, f"No se pudo conectar con Supabase Auth: {exc}") from exc

    user_obj = signup_data.get("user") if isinstance(signup_data.get("user"), dict) else signup_data
    user_id = str((user_obj or {}).get("id") or "").strip()
    identities = (user_obj or {}).get("identities")
    if isinstance(identities, list) and len(identities) == 0:
        raise HTTPException(
            409,
            "Ese email ya estaba registrado en Supabase Auth. Si el usuario estaba desactivado, activalo desde la tabla de abajo.",
        )
    if not user_id:
        raise HTTPException(502, "Supabase creó la solicitud pero no devolvió el ID de usuario.")

    confirmado = bool(
        signup_data.get("access_token")
        or (user_obj or {}).get("email_confirmed_at")
        or (user_obj or {}).get("confirmed_at")
    )

    # 2. Habilitar al usuario inmediatamente en public.equipo_usuarios usando el JWT del Admin (RLS equipo_admin_escritura)
    eq_row = {
        "user_id": user_id,
        "email": email,
        "nombre": nombre,
        "rol": rol,
        "activo": True,
    }
    res_eq = _arca._sb_rest_arca(
        sb_ctx,
        "POST",
        "equipo_usuarios?on_conflict=user_id",
        eq_row,
        prefer="resolution=merge-duplicates,return=representation",
    )
    if res_eq is None:
        raise HTTPException(
            500,
            "La cuenta se creó en Auth, pero no se pudo registrar en public.equipo_usuarios. Verificá los permisos de administrador.",
        )

    if confirmado:
        mensaje = f"Usuario {nombre} ({email}) creado y listo para ingresar inmediatamente con su contraseña."
    else:
        mensaje = (
            f"Usuario {nombre} ({email}) creado y habilitado como {rol}. "
            "Le llegó un correo de confirmación de Supabase: debe tocar ese link para iniciar sesión por primera vez "
            "(si querés que entren directo sin confirmar mail, desactivá 'Confirm email' en Supabase → Authentication → Providers → Email)."
        )

    return JSONResponse(
        {
            "ok": True,
            "confirmado": confirmado,
            "usuario": eq_row,
            "mensaje": mensaje,
        },
        headers={"Cache-Control": "no-store"},
    )


def _col_ref_a_indice(ref: str) -> int:
    letras = "".join(ch for ch in ref if ch.isalpha()).upper()
    idx = 0
    for ch in letras:
        idx = idx * 26 + (ord(ch) - ord("A") + 1)
    return max(idx - 1, 0)


def _excel_serial_a_iso(val: str) -> str:
    try:
        num = float(val)
        if 20000 <= num <= 80000:
            d = date(1899, 12, 30) + timedelta(days=int(num))
            return d.isoformat()
    except Exception:
        pass
    return val


def parsear_xlsx_bytes(raw: bytes) -> list[list[str]]:
    """Lee la primera hoja de un archivo .xlsx usando solo la librería estándar de Python."""
    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            root_ss = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root_ss.findall("s:si", ns):
                texto = "".join(t.text or "" for t in si.findall(".//s:t", ns))
                shared_strings.append(texto)

        date_style_ids: set[int] = set()
        if "xl/styles.xml" in zf.namelist():
            root_st = ET.fromstring(zf.read("xl/styles.xml"))
            custom_date_fmts: set[int] = set()
            for nf in root_st.findall(".//s:numFmts/s:numFmt", ns):
                code = (nf.attrib.get("formatCode") or "").lower()
                if any(tok in code for tok in ("yy", "dd", "mm")) and ":" not in code:
                    try:
                        custom_date_fmts.add(int(nf.attrib.get("numFmtId", "-1")))
                    except ValueError:
                        pass
            builtin_date_fmts = set(range(14, 23)) | {27, 30, 36, 45, 46, 47, 50, 57}
            xfs = root_st.findall(".//s:cellXfs/s:xf", ns)
            for idx_xf, xf in enumerate(xfs):
                try:
                    fmt_id = int(xf.attrib.get("numFmtId", "-1"))
                except ValueError:
                    fmt_id = -1
                if fmt_id in builtin_date_fmts or fmt_id in custom_date_fmts:
                    date_style_ids.add(idx_xf)

        sheet_names = sorted(
            n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")
        )
        if not sheet_names:
            raise ValueError("El archivo .xlsx no contiene hojas válidas.")

        root_sh = ET.fromstring(zf.read(sheet_names[0]))
        filas: list[list[str]] = []
        for row_el in root_sh.findall(".//s:sheetData/s:row", ns):
            celdas: dict[int, str] = {}
            max_col = -1
            for c_el in row_el.findall("s:c", ns):
                ref = c_el.attrib.get("r", "")
                col_idx = _col_ref_a_indice(ref) if ref else (max_col + 1)
                max_col = max(max_col, col_idx)
                ctype = c_el.attrib.get("t", "")
                style_id = int(c_el.attrib.get("s", "-1")) if c_el.attrib.get("s", "").isdigit() else -1
                val = ""
                if ctype == "inlineStr":
                    val = "".join(t.text or "" for t in c_el.findall(".//s:t", ns))
                else:
                    v_el = c_el.find("s:v", ns)
                    raw_v = (v_el.text or "") if v_el is not None else ""
                    if ctype == "s" and raw_v.isdigit():
                        idx_ss = int(raw_v)
                        val = shared_strings[idx_ss] if 0 <= idx_ss < len(shared_strings) else ""
                    elif style_id in date_style_ids and raw_v:
                        val = _excel_serial_a_iso(raw_v)
                    else:
                        val = raw_v
                celdas[col_idx] = val.strip()
            if max_col >= 0:
                fila = [celdas.get(i, "") for i in range(max_col + 1)]
                if any(cell != "" for cell in fila):
                    filas.append(fila)
        return filas


@app.get("/config.js", include_in_schema=False)
def config_js_local():
    # En local, supabase_client.js lee /api/supabase/config desde .env.local.
    # En Cloudflare Pages, build_cloudflare.py genera este archivo con las variables del deploy.
    return Response(
        content="window.__SUPABASE_CONFIG__ = window.__SUPABASE_CONFIG__ || null;\n",
        media_type="application/javascript; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/obs/inspeccionar-formularios")
def obs_inspeccionar_formularios(request: Request):
    """Inspección 100% SOLO LECTURA (solo GET, cero POST) de Cash Bill y Orden de Compra en OBS6."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(
            401,
            "No hay sesión DXN activa en el servidor. Iniciá sesión con el CAPTCHA primero.",
        )

    with sess.lock:
        if not sess.menu_links:
            ok_menu, _, _ = cargar_menu_y_verificar(sess, referer=OBS_INDEX_URL)
            if not ok_menu:
                sess.authenticated = False
                raise HTTPException(401, "La sesión DXN expiró. Renovela con el CAPTCHA.")

        rutas_menu = sorted(sess.menu_links.keys())
        candidatos = ["/obs/scenters/cbsc_new.php"]
        for p in rutas_menu:
            if re.search(r"(purch|po_|order|so_sc|cbsc)", p, re.IGNORECASE) and p not in candidatos:
                candidatos.append(p)

        formularios: list[dict[str, Any]] = []
        for ruta in candidatos[:6]:
            url = sess.menu_links.get(ruta, OBS_ORIGIN + ruta)
            try:
                st, final_url, raw, hdr = obs_request(sess, url, referer=sess.last_url or OBS_INDEX_URL)
                html = decodificar_html(raw, hdr)
                if es_pagina_login(final_url, html):
                    formularios.append({"ruta": ruta, "redirigio_login": True})
                    continue
                fp = HtmlFormParser()
                fp.feed(html)
                titulo_m = re.search(r"<title[^>]*>(.*?)</title>", html, re.IGNORECASE | re.DOTALL)
                formularios.append(
                    {
                        "ruta": ruta,
                        "final_url": urllib.parse.urlparse(final_url).path,
                        "status": st,
                        "titulo": html_lib.unescape(titulo_m.group(1)).strip() if titulo_m else "",
                        "forms": [
                            {
                                "action": urllib.parse.urlparse(urllib.parse.urljoin(final_url, f["action"] or "")).path,
                                "method": f["method"],
                                "campos": [
                                    {
                                        "name": c.get("name"),
                                        "type": c.get("type"),
                                        "id": c.get("id"),
                                        "opciones": len(c.get("options") or []),
                                    }
                                    for c in f["fields"]
                                ],
                            }
                            for f in fp.forms
                        ],
                    }
                )
            except Exception as exc:
                formularios.append({"ruta": ruta, "error": str(exc)})

    return JSONResponse(
        {
            "ok": True,
            "solo_lectura": True,
            "menu_rutas": rutas_menu,
            "formularios": formularios,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/obs/descargar-sandbox")
def obs_descargar_sandbox(request: Request):
    """Descarga una copia local SOLO LECTURA (solo GET) de Cash Bill y Órdenes de Compra
    en DXN_Stock_Real/obs_sandbox/ para construir un simulador local exacto sin tocar DXN real."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(
            401,
            "No hay sesión DXN activa en el servidor. Iniciá sesión en /login con el CAPTCHA primero.",
        )

    sandbox_dir = ROOT / "obs_sandbox"
    sandbox_dir.mkdir(parents=True, exist_ok=True)

    with sess.lock:
        if not sess.menu_links:
            ok_menu, _, _ = cargar_menu_y_verificar(sess, referer=OBS_INDEX_URL)
            if not ok_menu:
                sess.authenticated = False
                raise HTTPException(401, "La sesión DXN expiró. Renovela en /login.")

        rutas_menu = sorted(sess.menu_links.keys())
        candidatos = ["/obs/scenters/cbsc_new.php"]
        for p in rutas_menu:
            if re.search(r"(purch|po_|order|so_sc|cbsc|sc_rr)", p, re.IGNORECASE) and p not in candidatos:
                candidatos.append(p)

        descargadas: list[dict[str, Any]] = []
        scripts_descargados: set[str] = set()

        for ruta in candidatos[:10]:
            url = sess.menu_links.get(ruta, OBS_ORIGIN + ruta)
            try:
                st, final_url, raw, hdr = obs_request(sess, url, referer=sess.last_url or OBS_INDEX_URL)
                html = decodificar_html(raw, hdr)
                if es_pagina_login(final_url, html):
                    descargadas.append({"ruta": ruta, "redirigio_login": True})
                    continue

                nombre_safe = re.sub(r"[^a-zA-Z0-9_.-]+", "_", ruta.lstrip("/")) + ".html"
                (sandbox_dir / nombre_safe).write_text(html, encoding="utf-8")

                # Descargar scripts JS del mismo origen referenciados por esa pantalla (solo GET)
                js_locales: list[str] = []
                for m_js in re.finditer(r'<script[^>]+src=["\']([^"\']+)["\']', html, re.IGNORECASE):
                    src_rel = html_lib.unescape(m_js.group(1)).strip()
                    js_url = urllib.parse.urljoin(final_url, src_rel)
                    js_parsed = urllib.parse.urlparse(js_url)
                    if js_parsed.scheme in ("http", "https") and js_parsed.netloc == urllib.parse.urlparse(OBS_ORIGIN).netloc:
                        js_safe = re.sub(r"[^a-zA-Z0-9_.-]+", "_", js_parsed.path.lstrip("/"))
                        if not js_safe.endswith(".js"):
                            js_safe += ".js"
                        if js_safe not in scripts_descargados:
                            try:
                                _, _, js_raw, js_hdr = obs_request(sess, js_url, referer=final_url)
                                (sandbox_dir / js_safe).write_text(
                                    decodificar_html(js_raw, js_hdr), encoding="utf-8"
                                )
                                scripts_descargados.add(js_safe)
                            except Exception:
                                pass
                        js_locales.append(js_safe)

                fp = HtmlFormParser()
                fp.feed(html)
                descargadas.append(
                    {
                        "ruta": ruta,
                        "archivo": nombre_safe,
                        "status": st,
                        "bytes": len(html),
                        "forms": len(fp.forms),
                        "scripts": js_locales,
                    }
                )
            except Exception as exc:
                descargadas.append({"ruta": ruta, "error": str(exc)})

    indice = {
        "solo_lectura": True,
        "menu_rutas": rutas_menu,
        "archivos": descargadas,
        "scripts": sorted(scripts_descargados),
    }
    (sandbox_dir / "indice.json").write_text(
        json.dumps(indice, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return JSONResponse({"ok": True, "carpeta": "obs_sandbox", **indice}, headers={"Cache-Control": "no-store"})


# ===========================================================================
# SIMULADOR LOCAL DE OBS6 (MODO SANDBOX — NUNCA TOCA obs6.dxn2u.com)
# ===========================================================================

SANDBOX_LOCK = threading.Lock()
SANDBOX_SEQ = {"cash_bill": 0, "orden_compra": 0}


@app.get("/api/obs/miembro/{codigo}")
def obs_buscar_miembro_vivo(codigo: str, request: Request):
    """Consulta SOLO LECTURA a /obs/module/get_member_info.php usando la sesión única de OBS6."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "No hay sesión DXN activa.")
    cod = codigo.strip()
    if not cod:
        raise HTTPException(400, "Código vacío.")
    with sess.lock:
        # Leer seller_id y region si tenemos cbsc_new.php en sandbox o usar por defecto
        seller_id = ""
        cn_id = ""
        cb_path = ROOT / "obs_sandbox" / "obs_scenters_cbsc_new.php.html"
        if cb_path.is_file():
            cb_html = cb_path.read_text(encoding="utf-8", errors="replace")
            m_sc = re.search(r'id=["\']txt_scid["\'][\s\S]{0,200}<option[^>]*value=["\']([^"\']+)["\']', cb_html, re.IGNORECASE)
            m_cn = re.search(r'id=["\']cn_id["\'][^>]*value=["\']([^"\']*)["\']', cb_html, re.IGNORECASE)
            if m_sc:
                seller_id = m_sc.group(1).strip()
            if m_cn:
                cn_id = m_cn.group(1).strip()
        _, _, raw, hdr = obs_request(
            sess,
            OBS_BASE + "module/get_member_info.php",
            data={"member_id": cod, "seller_id": seller_id, "region": cn_id},
            referer=OBS_BASE + "scenters/cbsc_new.php",
            timeout=15,
        )
        txt = decodificar_html(raw, hdr).strip()
        try:
            data = json.loads(txt)
        except Exception:
            data = {"raw": txt[:300]}
    return JSONResponse({"ok": True, "codigo": cod, "miembro": data}, headers={"Cache-Control": "no-store"})


@app.get("/api/sandbox/estado")
def sandbox_estado():
    sandbox_dir = ROOT / "obs_sandbox"
    indice_path = sandbox_dir / "indice.json"
    indice = {}
    if indice_path.is_file():
        try:
            indice = json.loads(indice_path.read_text(encoding="utf-8"))
        except Exception:
            indice = {}
    return JSONResponse(
        {
            "ok": True,
            "copia_disponible": indice_path.is_file(),
            "pantallas": len(indice.get("archivos") or []),
            "scripts": len(indice.get("scripts") or []),
            "simulados": dict(SANDBOX_SEQ),
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/sandbox/ejecutar")
async def sandbox_ejecutar(request: Request):
    """Simula el despacho en cola FIFO (1 por vez con lock) usando la estructura real de
    cbsc_new.php y órdenes de compra descargada en obs_sandbox/. NUNCA envía tráfico a DXN real."""
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e

    tipo = str(body.get("tipo") or "cash_bill")
    ref_local = str(body.get("referencia_local") or "").strip() or "SIM-REF"
    socio_codigo = str(body.get("socio_codigo") or "").strip()
    socio_nombre = str(body.get("socio_nombre") or "").strip()
    medio_pago = str(body.get("medio_pago") or "Efectivo").strip()
    entrega = str(body.get("entrega") or "pickup").strip()
    observaciones = str(body.get("observaciones") or "").strip()
    items = body.get("items") if isinstance(body.get("items"), list) else []

    if tipo not in ("cash_bill", "orden_compra"):
        raise HTTPException(400, f"Tipo no soportado: {tipo}")
    if not items:
        raise HTTPException(400, "El pedido debe tener al menos un producto.")
    if tipo == "cash_bill" and not socio_codigo:
        raise HTTPException(400, "Falta el código de socio (txt_key) para simular un Cash Bill.")

    for idx, it in enumerate(items, start=1):
        cod = str(it.get("producto_codigo") or "").strip()
        cant = float(it.get("cantidad") or 0)
        if not cod or cant <= 0:
            raise HTTPException(400, f"Ítem #{idx} inválido (código o cantidad <= 0).")

    # Despacho estrictamente serializado (misma cola FIFO que usará el puente real)
    with SANDBOX_LOCK:
        t0 = time.monotonic()
        time.sleep(0.35)  # Simula tiempo de respuesta de OBS6 en serie
        SANDBOX_SEQ[tipo] += 1
        seq = SANDBOX_SEQ[tipo]
        hoy = date.today().strftime("%Y%m%d")
        pref = "SIM-CB" if tipo == "cash_bill" else "SIM-OC"
        comprobante = f"{pref}-{hoy}-{seq:04d}"

        total_pv = round(sum(float(i.get("cantidad") or 0) * float(i.get("pv_unitario") or 0) for i in items), 2)
        total_sv = round(sum(float(i.get("cantidad") or 0) * float(i.get("sv_unitario") or 0) for i in items), 2)
        total_imp = round(sum(float(i.get("cantidad") or 0) * float(i.get("precio_unitario") or 0) for i in items), 2)

        # Payload equivalente al formulario real frm_cbsc (cbsc_new.php) o compra de centro
        if tipo == "cash_bill":
            payload_obs6 = {
                "endpoint_objetivo": "/obs/scenters/cbsc_new.php?next=1",
                "form": "frm_cbsc",
                "txt_key": socio_codigo,
                "txt_member_name": socio_nombre or socio_codigo,
                "trx_date": date.today().isoformat(),
                "txt_ship": entrega,
                "txt_note": observaciones,
                "medio_pago": medio_pago,
                "lineas": [
                    {
                        "codigo": i.get("producto_codigo"),
                        "nombre": i.get("producto_nombre"),
                        "cantidad": float(i.get("cantidad") or 0),
                    }
                    for i in items
                ],
            }
        else:
            payload_obs6 = {
                "endpoint_objetivo": "/obs/scenters/sc_purch_fltr.php (orden de compra)",
                "fecha": date.today().isoformat(),
                "observaciones": observaciones,
                "lineas": [
                    {
                        "codigo": i.get("producto_codigo"),
                        "nombre": i.get("producto_nombre"),
                        "cantidad": float(i.get("cantidad") or 0),
                    }
                    for i in items
                ],
            }

        ms = int((time.monotonic() - t0) * 1000)

    return JSONResponse(
        {
            "ok": True,
            "modo": "sandbox",
            "referencia_local": ref_local,
            "dxn_comprobante": comprobante,
            "total_pv": total_pv,
            "total_sv": total_sv,
            "total_importe": total_imp,
            "payload_obs6_simulado": payload_obs6,
            "ms": ms,
        },
        headers={"Cache-Control": "no-store"},
    )


# ===========================================================================
# SINCRONIZACIÓN INCREMENTAL CON CIERRE DIARIO (WATERMARK POR FECHA)
# ===========================================================================

def _parse_iso_date(valor: str | None) -> date | None:
    if not valor:
        return None
    s = str(valor).strip()[:10]
    try:
        return date.fromisoformat(s)
    except ValueError:
        return None


def _fecha_a_ddmmyyyy(d: date) -> str:
    return d.strftime("%d/%m/%Y")


def _normalizar_fecha_dxn(texto: str, fallback: date) -> str:
    s = (texto or "").strip().split(" ")[0]
    m1 = re.match(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$", s)
    if m1:
        return f"{m1.group(1)}-{m1.group(2).zfill(2)}-{m1.group(3).zfill(2)}"
    m2 = re.match(r"^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$", s)
    if m2:
        return f"{m2.group(3)}-{m2.group(2).zfill(2)}-{m2.group(1).zfill(2)}"
    return fallback.isoformat()


def _fecha_desde_num_trx(trx: str) -> str | None:
    m = re.search(r"(?:SC|MI|OC|RR)(\d{2})(\d{2})(\d{2})", trx or "")
    if m:
        yy, mm, dd = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mm <= 12 and 1 <= dd <= 31:
            return f"{2000 + yy:04d}-{mm:02d}-{dd:02d}"
    return None


def _normalizar_fecha_dxn_opt(texto: str) -> str | None:
    s = (texto or "").strip().split(" ")[0]
    m1 = re.match(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$", s)
    if m1:
        return f"{m1.group(1)}-{m1.group(2).zfill(2)}-{m1.group(3).zfill(2)}"
    m2 = re.match(r"^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$", s)
    if m2:
        return f"{m2.group(3)}-{m2.group(2).zfill(2)}-{m2.group(1).zfill(2)}"
    return None


def _normalizar_filas_ventas_para_sync(tabla: dict[str, Any], fecha_defecto: date) -> list[dict[str, Any]]:
    columnas = tabla.get("columnas") or []
    filas = tabla.get("filas") or []
    if not columnas or not filas:
        return []

    idx_cod = buscar_indice_columna(columnas, [r"c[oó]digo\s*(de)?\s*miembro", r"member\s*(code|id|no)", r"\bmiembro\b", r"\bsocio\b"])
    idx_nom = buscar_indice_columna(columnas, [r"nombre\s*(de|del)?\s*miembro", r"member\s*name", r"\bnombre\b", r"\bname\b"])
    idx_pv = buscar_indice_columna(columnas, [r"\bpv\s*total\b", r"\btotal\s*pv\b", r"\bpv\b", r"punt"])
    idx_sv = buscar_indice_columna(columnas, [r"\bsv\s*total\b", r"\btotal\s*sv\b", r"\bsv\b"])
    # En DXN OBS6 en español, "Total Amount" (el importe en pesos) se llama "Cantidad Total"
    idx_monto = buscar_indice_columna(
        columnas,
        [
            r"cantidad\s*total",
            r"total\s*(amt|amount|importe|monto|net)",
            r"\bamount\b",
            r"\bimporte\b",
            r"\bmonto\b",
            r"\bvalor\b",
            r"\bprecio\b",
        ],
    )
    idx_fecha = buscar_indice_columna(columnas, [r"fecha", r"date"])
    idx_trx = buscar_indice_columna(
        columnas,
        [r"(?:no\.?|n[úu]m|n[°º]).*transacci", r"trx\s*no", r"bill\s*no", r"\btrx\b", r"cash\s*bill", r"recibo", r"factura", r"invoice", r"^(?!.*(?:fecha|date)).*transacci"],
    )
    idx_prod = buscar_indice_columna(columnas, [r"nombre.*producto", r"product.*name", r"\bproducto\b", r"\bproduct\b", r"descripci"])
    idx_pcod = buscar_indice_columna(columnas, [r"c[oó]digo.*producto", r"product.*code"])
    idx_cant = buscar_indice_columna(columnas, [r"total\s*cantidad", r"\bqty\b", r"quantity", r"^cantidad$"])
    if idx_cant == idx_monto:
        idx_cant = -1

    conteo_trx: dict[str, int] = {}
    for fila in filas:
        t = (fila[idx_trx].strip() if 0 <= idx_trx < len(fila) else "")
        if t:
            conteo_trx[t] = conteo_trx.get(t, 0) + 1

    seq_trx: dict[str, int] = {}
    ultima_fecha = fecha_defecto.isoformat()
    salida: list[dict[str, Any]] = []
    for fila in filas:
        cod = fila[idx_cod].strip() if 0 <= idx_cod < len(fila) else ""
        nom = fila[idx_nom].strip() if 0 <= idx_nom < len(fila) else ""
        trx = fila[idx_trx].strip() if 0 <= idx_trx < len(fila) else ""
        if not cod or not trx:
            continue
        if re.match(r"^(total|subtotal|grand\s*total)", f"{cod} {nom} {trx}".strip(), re.IGNORECASE):
            continue

        pcod = fila[idx_pcod].strip() if 0 <= idx_pcod < len(fila) else ""
        pnom = fila[idx_prod].strip() if 0 <= idx_prod < len(fila) else ""
        uid = trx
        if conteo_trx.get(trx, 0) > 1 and (pcod or pnom):
            clave_l = f"{trx}|{pcod or pnom}"
            seq_trx[clave_l] = seq_trx.get(clave_l, 0) + 1
            uid = f"{trx}::{pcod or pnom}::{seq_trx[clave_l]}"

        # DXN omite la fecha en filas consecutivas del mismo día: arrastramos ultima_fecha o la leemos del Nº de transacción
        fecha_raw = fila[idx_fecha].strip() if 0 <= idx_fecha < len(fila) else ""
        fecha_iso = _normalizar_fecha_dxn_opt(fecha_raw) or _fecha_desde_num_trx(trx) or ultima_fecha
        ultima_fecha = fecha_iso

        salida.append(
            {
                "transaccion_uid": uid,
                "numero_transaccion": trx,
                "fecha_venta": fecha_iso,
                "codigo_socio": cod,
                "nombre_socio": nom or cod,
                "producto_codigo": pcod or None,
                "producto_nombre": pnom or None,
                "cantidad": parsear_numero(fila[idx_cant]) if 0 <= idx_cant < len(fila) and fila[idx_cant].strip() else None,
                "pv": round(parsear_numero(fila[idx_pv]), 2) if 0 <= idx_pv < len(fila) else 0.0,
                "sv": round(parsear_numero(fila[idx_sv]), 2) if 0 <= idx_sv < len(fila) else 0.0,
                "importe": round(parsear_numero(fila[idx_monto]), 2) if 0 <= idx_monto < len(fila) else 0.0,
                "datos_origen": {},
            }
        )
    return salida


@app.post("/api/sync/plan")
async def sync_plan(request: Request):
    """Calcula qué fechas deben cerrarse (días pasados pendientes) + hoy,
    sin volver a consultar días que ya quedaron cerrados."""
    try:
        body = await request.json()
    except Exception:
        body = {}

    hoy = date.today()
    ayer = hoy - timedelta(days=1)
    ultimo_cerrado = _parse_iso_date(body.get("ultimo_dia_cerrado"))
    forzar_desde = _parse_iso_date(body.get("forzar_desde"))
    forzar_hasta = _parse_iso_date(body.get("forzar_hasta"))
    dias_iniciales = max(1, min(int(body.get("dias_iniciales") or 7), 60))

    if forzar_desde and forzar_hasta:
        if forzar_desde > forzar_hasta:
            forzar_desde, forzar_hasta = forzar_hasta, forzar_desde
        dias_a_cerrar: list[str] = []
        d = forzar_desde
        while d <= forzar_hasta and d <= ayer:
            dias_a_cerrar.append(d.isoformat())
            d += timedelta(days=1)
        incluir_hoy = forzar_hasta >= hoy
        return JSONResponse(
            {
                "ok": True,
                "tipo": "manual",
                "hoy": hoy.isoformat(),
                "ayer": ayer.isoformat(),
                "ultimo_dia_cerrado": ultimo_cerrado.isoformat() if ultimo_cerrado else None,
                "dias_a_cerrar": dias_a_cerrar,
                "incluir_hoy": incluir_hoy,
                "resumen": f"Re-sincronización manual {forzar_desde.isoformat()} a {forzar_hasta.isoformat()}",
            },
            headers={"Cache-Control": "no-store"},
        )

    dias_a_cerrar = []
    if ultimo_cerrado is None:
        inicio = hoy - timedelta(days=dias_iniciales)
        d = inicio
        while d <= ayer:
            dias_a_cerrar.append(d.isoformat())
            d += timedelta(days=1)
        resumen = (
            f"Primera sincronización: cerrará los últimos {len(dias_a_cerrar)} días "
            f"({inicio.isoformat()} a {ayer.isoformat()}) y refrescará HOY ({hoy.isoformat()})."
        )
    elif ultimo_cerrado < ayer:
        d = ultimo_cerrado + timedelta(days=1)
        while d <= ayer:
            dias_a_cerrar.append(d.isoformat())
            d += timedelta(days=1)
        resumen = (
            f"Último cierre: {ultimo_cerrado.isoformat()}. Cerrará {len(dias_a_cerrar)} día(s) pendiente(s) "
            f"({dias_a_cerrar[0]} a {dias_a_cerrar[-1]}) y refrescará HOY ({hoy.isoformat()}). "
            f"No se consultan días anteriores."
        )
    else:
        resumen = (
            f"Ayer ({ayer.isoformat()}) ya está cerrado. "
            f"Solo se consulta HOY ({hoy.isoformat()}) — 0 días pasados repetidos."
        )

    return JSONResponse(
        {
            "ok": True,
            "tipo": "incremental",
            "hoy": hoy.isoformat(),
            "ayer": ayer.isoformat(),
            "ultimo_dia_cerrado": ultimo_cerrado.isoformat() if ultimo_cerrado else None,
            "dias_a_cerrar": dias_a_cerrar,
            "incluir_hoy": True,
            "resumen": resumen,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/sync/leer-rango")
async def sync_leer_rango(request: Request):
    """Lee un rango acotado de fechas directamente desde DXN OBS6 (100% real, solo lectura, sin datos simulados)."""
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e

    desde = _parse_iso_date(body.get("desde")) or date.today()
    hasta = _parse_iso_date(body.get("hasta")) or desde
    incluir_stock = bool(body.get("incluir_stock", False))
    t0 = time.monotonic()

    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(
            401,
            "No hay sesión DXN activa. Iniciá sesión en / con tu CAPTCHA para sincronizar con OBS6.",
        )

    desde_str = _fecha_a_ddmmyyyy(desde)
    hasta_str = _fecha_a_ddmmyyyy(hasta)
    ventas_reales: list[dict[str, Any]] = []
    stock_real: list[dict[str, Any]] = []
    fuente_ventas = ""

    with sess.lock:
        # Priorizar 'resumen' (Detail Cash Bill, cbo_type=2) porque entrega el Gran Total con IVA
        # ('Cantidad Total') y la cantidad real de productos ('Total Cantidad'); fallback a 'cash'.
        for cand in ("resumen", "cash"):
            try:
                u, h = abrir_pagina_informe(sess, cand)
                form = extraer_formulario_filtro(h, u)
                valores_fecha: dict[str, str] = {}
                if form:
                    # Priorizar campos reales de fecha (txtTgl1 / txtTgl2 / date / fecha), NUNCA prd_from / prd_to
                    campos_fecha = [
                        f["name"]
                        for f in form["fields"]
                        if f["type"] in ("text", "date")
                        and re.search(r"tgl|date|fecha", f["name"], re.IGNORECASE)
                        and not re.search(r"prd|prod", f["name"], re.IGNORECASE)
                    ]
                    if len(campos_fecha) >= 2:
                        valores_fecha[campos_fecha[0]] = desde_str
                        valores_fecha[campos_fecha[1]] = hasta_str
                    elif len(campos_fecha) == 1:
                        valores_fecha[campos_fecha[0]] = desde_str
                    else:
                        valores_fecha["txtTgl1"] = desde_str
                        valores_fecha["txtTgl2"] = hasta_str
                if cand == "resumen":
                    valores_fecha.setdefault("cbo_type", "2")
                tabla, _, _ = consultar_informe_interno(sess, cand, valores_fecha)
                if tabla and tabla.get("filas"):
                    ventas_reales = _normalizar_filas_ventas_para_sync(tabla, desde)
                    fuente_ventas = cand
                    break
            except HTTPException as exc:
                if exc.status_code == 401:
                    raise
                continue

        if incluir_stock:
            try:
                hoy_str = _fecha_a_ddmmyyyy(date.today())
                t_inv, _, _ = consultar_informe_interno(
                    sess, "inventario", {"txtTgl1": hoy_str, "txtTgl2": hoy_str}
                )
                if t_inv and t_inv.get("filas"):
                    # Agregar por código base (unificando lotes 251* con el código principal del catálogo)
                    agg: dict[str, dict[str, Any]] = {}
                    for row in t_inv["filas"]:
                        if len(row) < 12 or not row[0] or not row[1]:
                            continue
                        raw_cod = row[0].strip()
                        nom = row[1].strip()
                        cierre = parsear_numero(row[10])
                        valor_inv = parsear_numero(row[11])
                        base_cod = raw_cod[3:] if raw_cod.startswith("251") and len(raw_cod) > 5 else raw_cod
                        if cierre <= 0 and raw_cod != base_cod:
                            continue
                        entry = agg.setdefault(
                            base_cod,
                            {"codigo": base_cod, "nombre": nom, "stock_actual": 0.0, "valor_total": 0.0},
                        )
                        entry["stock_actual"] += cierre
                        entry["valor_total"] += valor_inv
                    for info in agg.values():
                        stk = round(info["stock_actual"], 2)
                        precio = round(info["valor_total"] / stk, 2) if stk > 0 and info["valor_total"] > 0 else None
                        item_st: dict[str, Any] = {
                            "codigo": info["codigo"],
                            "nombre": info["nombre"],
                            "stock_actual": stk,
                        }
                        if precio is not None:
                            item_st["precio_unitario"] = precio
                        stock_real.append(item_st)
            except Exception as exc:
                print(f"[DXN] sync stock aviso: {exc}")

    return JSONResponse(
        {
            "ok": True,
            "modo": "real",
            "fuente_ventas": fuente_ventas,
            "desde": desde.isoformat(),
            "hasta": hasta.isoformat(),
            "ventas": ventas_reales,
            "stock": stock_real,
            "ms": int((time.monotonic() - t0) * 1000),
        },
        headers={"Cache-Control": "no-store"},
    )


# ===========================================================================
# KARDEX / HISTÓRICO DE STOCK CON TRAZABILIDAD FIFO (COMPRAS -> VENTAS -> STOCK)
# ===========================================================================

_KARDEX_CACHE_TTL = 600.0  # 10 min en RAM para no repetir consultas pesadas a DXN
_CACHE_COMPRAS_HIST: dict[str, Any] = {"ts": 0.0, "ordenes": []}
_CACHE_BALANCE_ACUM: dict[str, Any] = {"ts": 0.0, "por_codigo": {}, "lotes_por_base": {}, "inv_html": "", "inv_url": ""}


def _normalizar_codigo_base(cod: str) -> str:
    c = (cod or "").strip().upper()
    if c.startswith("251") and len(c) > 5:
        return c[3:]
    return c


def _obtener_compras_historicas_cache(sess: ObsSession, forzar: bool = False) -> list[dict[str, Any]]:
    ahora = time.monotonic()
    if not forzar and _CACHE_COMPRAS_HIST["ordenes"] and (ahora - _CACHE_COMPRAS_HIST["ts"] < _KARDEX_CACHE_TTL):
        return _CACHE_COMPRAS_HIST["ordenes"]

    hoy = date.today()
    rangos = [("01/01/2025", "31/12/2025"), ("01/01/2026", _fecha_a_ddmmyyyy(hoy))]
    por_num: dict[str, dict[str, Any]] = {}
    for d1, d2 in rangos:
        try:
            tabla, _, _ = consultar_informe_interno(sess, "ordenesCompra", {"txtTgl1": d1, "txtTgl2": d2})
            det_map = (tabla or {}).get("detalles_compras") or {}
            for num, o in det_map.items():
                por_num[num] = o
        except HTTPException as exc:
            if exc.status_code == 401:
                raise
            continue
        except Exception as exc:
            print(f"[DXN] kardex compras aviso ({d1}..{d2}): {exc}")

    ordenes = list(por_num.values())
    ordenes.sort(key=lambda o: (o.get("fecha_iso") or "", o.get("numero") or ""))
    _CACHE_COMPRAS_HIST["ts"] = ahora
    _CACHE_COMPRAS_HIST["ordenes"] = ordenes
    print(f"[DXN] kardex_compras_cache total_ordenes={len(ordenes)}")
    return ordenes


def _obtener_balance_acumulado_cache(sess: ObsSession, forzar: bool = False) -> tuple[dict[str, dict[str, Any]], dict[str, set[str]]]:
    ahora = time.monotonic()
    if not forzar and _CACHE_BALANCE_ACUM["por_codigo"] and (ahora - _CACHE_BALANCE_ACUM["ts"] < _KARDEX_CACHE_TTL):
        return _CACHE_BALANCE_ACUM["por_codigo"], _CACHE_BALANCE_ACUM["lotes_por_base"]

    hoy_str = _fecha_a_ddmmyyyy(date.today())
    por_codigo: dict[str, dict[str, Any]] = {}
    lotes_por_base: dict[str, set[str]] = {}
    inv_html_saved = ""
    inv_url_saved = ""
    try:
        # Ejecutar sc_sb_rpt_dsp.php conservando el HTML completo para poder inspeccionar el drilldown (Stock Card) de cada producto
        u_inv_form, h_inv_form = abrir_pagina_informe(sess, "inventario")
        form_inv = extraer_formulario_filtro(h_inv_form, u_inv_form)
        if form_inv:
            datos_inv = {f["name"]: f.get("value", "") for f in form_inv["fields"] if f.get("name")}
            datos_inv["txtTgl1"] = "01/01/2025"
            datos_inv["txtTgl2"] = hoy_str
            if "uwes" in datos_inv and not datos_inv["uwes"]:
                datos_inv["uwes"] = "1"
            if "_stat" in datos_inv and not datos_inv["_stat"]:
                datos_inv["_stat"] = "1"
            _, inv_url_saved, raw_inv, hdr_inv = obs_request(sess, form_inv["action"], data=datos_inv, referer=u_inv_form, timeout=35)
            inv_html_saved = decodificar_html(raw_inv, hdr_inv)
            if es_pagina_login(inv_url_saved, inv_html_saved):
                sess.authenticated = False
                raise HTTPException(401, "La sesión en DXN expiró.")
            t_inv = parsear_informe_html("inventario", inv_html_saved)
        else:
            t_inv = None

        for row in (t_inv or {}).get("filas") or []:
            if len(row) < 12 or not row[0]:
                continue
            raw_cod = row[0].strip().upper()
            base = _normalizar_codigo_base(raw_cod)
            lotes_por_base.setdefault(base, set()).add(raw_cod)
            entry = por_codigo.setdefault(
                base,
                {
                    "codigo": base,
                    "nombre": row[1].strip(),
                    "apertura": 0.0,
                    "recepcion": 0.0,
                    "factura": 0.0,
                    "cash_bill": 0.0,
                    "recibo_cliente": 0.0,
                    "ajuste": 0.0,
                    "ioc": 0.0,
                    "dsp": 0.0,
                    "cierre": 0.0,
                    "valor_inventario": 0.0,
                },
            )
            if raw_cod == base and row[1].strip():
                entry["nombre"] = row[1].strip()
            entry["apertura"] = round(entry["apertura"] + parsear_numero(row[2]), 2)
            entry["recepcion"] = round(entry["recepcion"] + parsear_numero(row[3]), 2)
            entry["factura"] = round(entry["factura"] + parsear_numero(row[4]), 2)
            entry["cash_bill"] = round(entry["cash_bill"] + parsear_numero(row[5]), 2)
            entry["recibo_cliente"] = round(entry["recibo_cliente"] + parsear_numero(row[6]), 2)
            entry["ajuste"] = round(entry["ajuste"] + parsear_numero(row[7]), 2)
            entry["ioc"] = round(entry["ioc"] + parsear_numero(row[8]), 2)
            entry["dsp"] = round(entry["dsp"] + parsear_numero(row[9]), 2)
            entry["cierre"] = round(entry["cierre"] + parsear_numero(row[10]), 2)
            entry["valor_inventario"] = round(entry["valor_inventario"] + parsear_numero(row[11]), 2)
    except HTTPException as exc:
        if exc.status_code == 401:
            raise
    except Exception as exc:
        print(f"[DXN] kardex balance aviso: {exc}")

    _CACHE_BALANCE_ACUM["ts"] = ahora
    _CACHE_BALANCE_ACUM["por_codigo"] = por_codigo
    _CACHE_BALANCE_ACUM["lotes_por_base"] = lotes_por_base
    _CACHE_BALANCE_ACUM["inv_html"] = inv_html_saved
    _CACHE_BALANCE_ACUM["inv_url"] = inv_url_saved
    return por_codigo, lotes_por_base


def _consultar_stock_card_dxn(
    sess: ObsSession,
    codigos_buscar: list[str],
) -> list[dict[str, Any]]:
    """Intenta abrir la tarjeta oficial de movimientos (Stock Card) desde los enlaces de sc_sb_rpt_dsp.php (#kolaps)."""
    inv_html = _CACHE_BALANCE_ACUM.get("inv_html") or ""
    inv_url = _CACHE_BALANCE_ACUM.get("inv_url") or (OBS_BASE + "scenters/sc_sb_rpt_dsp.php")
    if not inv_html:
        return []

    scripts = "\n".join(re.findall(r"<script\b[^>]*>(.*?)</script>", inv_html, re.IGNORECASE | re.DOTALL))
    # Loguear las funciones JS de drilldown del inventario la primera vez
    js_actions = re.findall(r"""\.action\s*=\s*["']([^"']+\.php[^"']*)["']""", scripts, re.IGNORECASE)
    tr_matches = re.findall(r"<tr\b[^>]*>.*?</tr>", inv_html, re.IGNORECASE | re.DOTALL)

    movs_card: list[dict[str, Any]] = []
    vistos: set[str] = set()

    for cod in codigos_buscar:
        fila_html = next((tr for tr in tr_matches if re.search(rf">\s*{re.escape(cod)}\s*<", tr, re.IGNORECASE)), "")
        if not fila_html:
            continue
        links_fila = re.findall(r"""(?:href|onclick)\s*=\s*["']([^"']{3,200})["']""", fila_html, re.IGNORECASE)
        print(f"[DXN] stock_card_probe cod={cod} js_actions={js_actions[:6]} links_fila={links_fila[:8]}")

        # Intentar extraer URL directa o submit POST por JS (ej. detail('FB219','610034508','...'))
        det_url, origen = _extraer_url_detalle_cb(inv_html, inv_url, cod)
        html_card = ""
        if det_url:
            _, u_c, raw_c, hdr_c = obs_request(sess, det_url, referer=inv_url, timeout=30)
            html_card = decodificar_html(raw_c, hdr_c)
        else:
            # Si usa función JS que llena hidden fields (code, scid, tgl2, id) y hace form.submit() a otro .php
            m_call = re.search(r"""onclick\s*=\s*["'][^"']*?\b([a-zA-Z_]\w*)\s*\(([^)]*)\)""", fila_html, re.IGNORECASE)
            if m_call:
                fn_name, raw_args = m_call.group(1), m_call.group(2)
                args = [a.strip().strip("'\"") for a in raw_args.split(",") if a.strip()]
                m_fn = re.search(
                    rf"function\s+{re.escape(fn_name)}\s*\(([^)]*)\)\s*\{{(.*?)\}}",
                    scripts,
                    re.IGNORECASE | re.DOTALL,
                )
                if m_fn:
                    pnames = [p.strip() for p in m_fn.group(1).split(",") if p.strip()]
                    body = m_fn.group(2)
                    pmap = dict(zip(pnames, args))
                    m_act = re.search(r"""\.action\s*=\s*["']([^"']+\.php[^"']*)["']""", body, re.IGNORECASE)
                    if m_act:
                        form_inv = extraer_formulario_filtro(inv_html, inv_url)
                        datos_post = {f["name"]: f.get("value", "") for f in (form_inv or {}).get("fields", []) if f.get("name")}
                        for m_set in re.finditer(r"""\.([a-zA-Z_]\w*)\.value\s*=\s*([^;\n]+)""", body):
                            fname, expr = m_set.group(1), m_set.group(2).strip().strip("'\"")
                            datos_post[fname] = pmap.get(expr, expr)
                        post_url = urllib.parse.urljoin(inv_url, m_act.group(1))
                        print(f"[DXN] stock_card_post cod={cod} fn={fn_name} url={post_url} args={args}")
                        _, u_c, raw_c, hdr_c = obs_request(sess, post_url, data=datos_post, referer=inv_url, timeout=30)
                        html_card = decodificar_html(raw_c, hdr_c)

        if not html_card or es_pagina_login(inv_url, html_card):
            continue

        tp = HtmlTableParser()
        tp.feed(html_card)
        dbg_t = [(len(t["rows"]), t["rows"][0][:6] if t["rows"] else [], t["rows"][1][:6] if len(t["rows"]) > 1 else []) for t in tp.tables if t["rows"]]
        print(f"[DXN] stock_card_tables cod={cod} tables={dbg_t[:6]}")

        for t in tp.tables:
            if t["has_nested_table"] or len(t["rows"]) < 2:
                continue
            hdr_i = next(
                (
                    i
                    for i, r in enumerate(t["rows"][:5])
                    if len(r) >= 4 and re.search(r"fecha|date", " ".join(r), re.IGNORECASE)
                    and re.search(r"transacci|ref|doc|miembro|member|cant|qty|out|sal|in|ent", " ".join(r), re.IGNORECASE)
                ),
                -1,
            )
            if hdr_i < 0:
                continue
            cols = t["rows"][hdr_i]
            idx_f = buscar_indice_columna(cols, [r"fecha", r"date"])
            idx_trx = buscar_indice_columna(cols, [r"(?:no\.?|n[úu]m|n[°º]).*transacci", r"trx", r"ref", r"doc", r"^(?!.*(?:fecha|date)).*transacci"])
            idx_soc_cod = buscar_indice_columna(cols, [r"c[oó]digo.*miembro", r"member.*(code|id)", r"c[oó]digo"])
            idx_soc_nom = buscar_indice_columna(cols, [r"nombre", r"name", r"desc", r"remark", r"nota"])
            idx_out = buscar_indice_columna(cols, [r"out|salida|cash|egreso|cr[eé]dito|venta|sold"])
            idx_qty = buscar_indice_columna(cols, [r"^cantidad$", r"^cant\.?$", r"\bqty\b", r"quantity"])
            ultima_f = "2025-01-01"
            for r in t["rows"][hdr_i + 1 :]:
                if len(r) < 3 or not any(c.strip() for c in r):
                    continue
                trx = r[idx_trx].strip() if 0 <= idx_trx < len(r) else ""
                if not trx or re.match(r"^(total|subtotal|balance|saldo|apertura|opening)", trx, re.IGNORECASE):
                    continue
                # Solo egresos/ventas (Cash Bill AR014-SC..., IOC, etc., excluyendo órdenes de compra AR001-MI...)
                if "-MI" in trx.upper():
                    continue
                q_out = parsear_numero(r[idx_out]) if 0 <= idx_out < len(r) else 0.0
                q_gen = parsear_numero(r[idx_qty]) if 0 <= idx_qty < len(r) else 0.0
                cant = abs(q_out) if q_out != 0 else abs(q_gen)
                if cant <= 0:
                    continue
                f_raw = r[idx_f].strip() if 0 <= idx_f < len(r) else ""
                f_iso = _normalizar_fecha_dxn_opt(f_raw) or _fecha_desde_num_trx(trx) or ultima_f
                ultima_f = f_iso
                soc_c = r[idx_soc_cod].strip() if 0 <= idx_soc_cod < len(r) else ""
                soc_n = r[idx_soc_nom].strip() if 0 <= idx_soc_nom < len(r) else ""
                ck = f"{cod}|{trx}|{f_iso}|{cant}"
                if ck in vistos:
                    continue
                vistos.add(ck)
                movs_card.append(
                    {
                        "fecha": f_raw or f_iso,
                        "fecha_iso": f_iso,
                        "numero_transaccion": trx,
                        "codigo_socio": soc_c,
                        "nombre_socio": soc_n or soc_c or trx,
                        "cantidad": round(cant, 2),
                        "pv": 0.0,
                        "sv": 0.0,
                        "importe": 0.0,
                        "codigo_lote": cod,
                    }
                )
    movs_card.sort(key=lambda v: (v["fecha_iso"], v["numero_transaccion"]))
    return movs_card


def _consultar_ventas_por_producto_dxn(
    sess: ObsSession,
    codigos_buscar: list[str],
    fecha_desde: date,
    fecha_hasta: date,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Consulta en DXN OBS6 todas las ventas del producto con comprador y cantidad:
    1) Intenta primero la Stock Card oficial de sc_sb_rpt_dsp.php;
    2) Luego consulta rpt_prd_fltr.php -> rpt_dsr_prd2.php (Por Producto) respetando el JS real."""
    card_movs = _consultar_stock_card_dxn(sess, codigos_buscar)
    if card_movs:
        return card_movs, ["Stock Card DXN"]

    final_url, html_form = abrir_pagina_informe(sess, "cash")
    form = extraer_formulario_filtro(html_form, final_url)
    if not form:
        return [], []

    scripts = "\n".join(re.findall(r"<script\b[^>]*>(.*?)</script>", html_form, re.IGNORECASE | re.DOTALL))
    # Loguear las líneas JS alrededor de rpt_dsr_prd2.php para diagnóstico exacto
    m_ctx = re.search(r".{0,250}rpt_dsr_prd2\.php.{0,250}", scripts, re.IGNORECASE | re.DOTALL)
    print(f"[DXN] kardex_prd2_js={m_ctx.group(0).strip() if m_ctx else 'none'}")

    action_prod = urllib.parse.urljoin(final_url, "rpt_dsr_prd2.php")
    # Detectar qué valor exacto asigna el JS a .prod.value (si existe)
    m_prod_val = re.search(r"""\.prod\.value\s*=\s*['"]([^'"]*)['"]""", scripts, re.IGNORECASE)
    prod_val_js = m_prod_val.group(1) if m_prod_val else "1"

    rangos: list[tuple[date, date]] = []
    yr = fecha_desde.year
    while yr <= fecha_hasta.year:
        d1 = max(fecha_desde, date(yr, 1, 1))
        d2 = min(fecha_hasta, date(yr, 12, 31))
        rangos.append((d1, d2))
        yr += 1

    ventas: list[dict[str, Any]] = []
    cols_vistas: list[str] = []
    vistos: set[str] = set()

    # Si DXN devolvió resumen por producto/precio en rpt_dsr_prd2.php (sin columna de comprador),
    # extraer ese desglose por período/precio para mostrar ventas reales (y que nunca salga 0).
    resumen_prd2: list[dict[str, Any]] = []

    for cod in codigos_buscar:
        for d1, d2 in rangos:
            datos = {f["name"]: f.get("value", "") for f in form["fields"] if f.get("name")}
            datos["prd_from"] = cod
            datos["prd_to"] = cod
            datos["txtTgl1"] = _fecha_a_ddmmyyyy(d1)
            datos["txtTgl2"] = _fecha_a_ddmmyyyy(d2)
            datos["prod"] = prod_val_js

            _, u_res, raw_res, hdr_res = obs_request(sess, action_prod, data=datos, referer=final_url, timeout=35)
            html_res = decodificar_html(raw_res, hdr_res)
            if es_pagina_login(u_res, html_res):
                sess.authenticated = False
                raise HTTPException(401, "La sesión en DXN expiró.")

            tp = HtmlTableParser()
            tp.feed(html_res)

            tabla_sel = None
            for t in tp.tables:
                if t["has_nested_table"] or len(t["rows"]) < 2:
                    continue
                for i, r in enumerate(t["rows"][:6]):
                    joined = " ".join(c.lower() for c in r)
                    if len(r) >= 4 and re.search(r"c[oó]digo.*producto|fecha|miembro|transacci", joined, re.IGNORECASE):
                        if len(t["rows"]) - i > 1:
                            tabla_sel = (r, t["rows"][i + 1 :])
                            break
                if tabla_sel:
                    break

            if not tabla_sel:
                continue

            cols, filas = tabla_sel
            if not cols_vistas:
                cols_vistas = cols

            idx_cod_prd = buscar_indice_columna(cols, [r"c[oó]digo.*producto", r"product.*code"])
            idx_fecha = buscar_indice_columna(cols, [r"fecha", r"date"])
            idx_trx = buscar_indice_columna(
                cols,
                [r"(?:no\.?|n[úu]m|n[°º]).*transacci", r"trx\s*no", r"bill\s*no", r"^(?!.*(?:fecha|date)).*transacci"],
            )
            idx_cod_soc = buscar_indice_columna(cols, [r"c[oó]digo\s*(de)?\s*miembro", r"member\s*(code|id)", r"\bmiembro\b"])
            idx_nom_soc = buscar_indice_columna(cols, [r"nombre\s*(de|del)?\s*miembro", r"member\s*name", r"\bnombre\b"])
            idx_cant = buscar_indice_columna(cols, [r"total\s*cantidad", r"^cantidad$", r"^cant\.?$", r"\bqty\b", r"quantity", r"unid"])
            idx_precio = buscar_indice_columna(cols, [r"^cantidad$", r"precio", r"price"])
            if idx_precio == idx_cant:
                idx_precio = -1
            idx_pv = buscar_indice_columna(cols, [r"\bpv\b"])
            idx_sv = buscar_indice_columna(cols, [r"\bsv\b"])
            idx_imp = buscar_indice_columna(cols, [r"cantidad\s*total", r"importe", r"amount", r"subtotal", r"total"])
            if idx_cant == idx_imp:
                idx_cant = -1

            # Caso A: rpt_dsr_prd2.php devolvió resumen por producto y precio unitario (sin columna de socio)
            if idx_trx < 0 and idx_cod_soc < 0 and idx_cod_prd >= 0:
                ultimo_cod_prd = cod
                agregadas_rango = 0
                for r in filas:
                    if len(r) < 3 or not any(c.strip() for c in r):
                        continue
                    txt_fila = " ".join(c.strip() for c in r if c.strip())
                    txt_ini = " ".join(c.strip() for c in r[:2] if c.strip())
                    if re.search(r"datos no existe|no data", txt_fila, re.IGNORECASE):
                        continue
                    if re.match(r"^(grand\s*)?(sub)?total\b", txt_ini, re.IGNORECASE):
                        continue
                    c_row = (r[idx_cod_prd].strip().upper() if idx_cod_prd < len(r) else "") or ultimo_cod_prd
                    if r[idx_cod_prd].strip():
                        ultimo_cod_prd = c_row
                    cant = parsear_numero(r[idx_cant]) if 0 <= idx_cant < len(r) else 0.0
                    if cant <= 0:
                        continue
                    p_unit = parsear_numero(r[idx_precio]) if 0 <= idx_precio < len(r) else 0.0
                    resumen_prd2.append(
                        {
                            "fecha": f"{d1.isoformat()} a {d2.isoformat()}",
                            "fecha_iso": d2.isoformat(),
                            "numero_transaccion": f"CASH-BILL-{d1.year}-{len(resumen_prd2) + 1:02d}",
                            "codigo_socio": "",
                            "nombre_socio": f"Ventas Cash Bill {d1.year} ({c_row} · $ {p_unit:,.2f} c/u)" if p_unit > 0 else f"Ventas Cash Bill {d1.year} ({c_row})",
                            "cantidad": round(cant, 2),
                            "pv": round(parsear_numero(r[idx_pv]), 2) if 0 <= idx_pv < len(r) else 0.0,
                            "sv": round(parsear_numero(r[idx_sv]), 2) if 0 <= idx_sv < len(r) else 0.0,
                            "importe": round(parsear_numero(r[idx_imp]), 2) if 0 <= idx_imp < len(r) else 0.0,
                            "codigo_lote": c_row,
                            "es_resumen_agregado": True,
                        }
                    )
                    agregadas_rango += 1
                print(f"[DXN] kardex_prd2_parsed cod={cod} {d1}..{d2} filas_agregadas={agregadas_rango}")
                continue

            ultima_fecha = d1.isoformat()
            for r in filas:
                if len(r) < 3 or not any(c.strip() for c in r):
                    continue
                joined_r = " ".join(c.strip() for c in r[:3])
                if re.match(r"^(total|subtotal|grand\s*total|producto\s*:|c[oó]digo\s*de\s*producto)", joined_r, re.IGNORECASE):
                    continue
                trx = r[idx_trx].strip() if 0 <= idx_trx < len(r) else ""
                soc_cod = r[idx_cod_soc].strip() if 0 <= idx_cod_soc < len(r) else ""
                soc_nom = r[idx_nom_soc].strip() if 0 <= idx_nom_soc < len(r) else ""
                if not trx and not soc_cod:
                    continue
                f_raw = r[idx_fecha].strip() if 0 <= idx_fecha < len(r) else ""
                f_iso = _normalizar_fecha_dxn_opt(f_raw) or _fecha_desde_num_trx(trx) or ultima_fecha
                ultima_fecha = f_iso
                cant = parsear_numero(r[idx_cant]) if 0 <= idx_cant < len(r) and r[idx_cant].strip() else 1.0
                if cant <= 0:
                    cant = 1.0
                clave_u = f"{cod}|{trx}|{soc_cod}|{f_iso}|{cant}"
                if clave_u in vistos:
                    continue
                vistos.add(clave_u)
                ventas.append(
                    {
                        "fecha": f_raw or f_iso,
                        "fecha_iso": f_iso,
                        "numero_transaccion": trx,
                        "codigo_socio": soc_cod,
                        "nombre_socio": soc_nom or soc_cod,
                        "cantidad": round(cant, 2),
                        "pv": round(parsear_numero(r[idx_pv]), 2) if 0 <= idx_pv < len(r) else 0.0,
                        "sv": round(parsear_numero(r[idx_sv]), 2) if 0 <= idx_sv < len(r) else 0.0,
                        "importe": round(parsear_numero(r[idx_imp]), 2) if 0 <= idx_imp < len(r) else 0.0,
                        "codigo_lote": cod,
                    }
                )

    if not ventas and resumen_prd2:
        ventas = resumen_prd2

    ventas.sort(key=lambda v: (v["fecha_iso"], v["numero_transaccion"]))
    return ventas, cols_vistas


# ===========================================================================
# INDEXADOR PERMANENTE DE RECIBOS OFICIALES DXN (SQLITE LOCAL + SUPABASE)
# ===========================================================================

KARDEX_DB_PATH = ROOT / "kardex_recibos_index.sqlite"
_INDEX_LOCK = threading.Lock()
_INDEX_STOP = threading.Event()
_INDEX_STATE: dict[str, Any] = {
    "corriendo": False,
    "total": 0,
    "indexados": 0,
    "pendientes": 0,
    "porcentaje": 0.0,
    "velocidad_rps": 0.0,
    "eta_seg": 0,
    "fecha_actual": "",
    "ultimo_error": "",
    "iniciado_en": 0.0,
    "actualizado_en": 0.0,
}
_TLS_HTTP = threading.local()


def _kardex_db_conn() -> sqlite3.Connection:
    db_target = KARDEX_DB_PATH if (not IS_VERCEL or KARDEX_DB_PATH.is_file()) else Path("/tmp/dxn_kardex_index.sqlite")
    conn = sqlite3.connect(str(db_target), timeout=30, check_same_thread=False)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS recibos_indexados (
            numero_transaccion TEXT PRIMARY KEY,
            fecha_iso TEXT NOT NULL,
            codigo_socio TEXT NOT NULL DEFAULT '',
            nombre_socio TEXT NOT NULL DEFAULT '',
            items_count INTEGER NOT NULL DEFAULT 0,
            indexado_en TEXT NOT NULL,
            tipo TEXT NOT NULL DEFAULT 'venta',
            receipt_url TEXT NOT NULL DEFAULT ''
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS venta_items (
            numero_transaccion TEXT NOT NULL,
            fecha_iso TEXT NOT NULL,
            codigo_socio TEXT NOT NULL DEFAULT '',
            nombre_socio TEXT NOT NULL DEFAULT '',
            codigo_lote TEXT NOT NULL,
            codigo_base TEXT NOT NULL,
            nombre_producto TEXT NOT NULL DEFAULT '',
            cantidad REAL NOT NULL,
            tipo TEXT NOT NULL DEFAULT 'venta',
            PRIMARY KEY (numero_transaccion, codigo_lote)
        )
        """
    )
    # Migración aditiva segura para bases existentes (conserva los 9.433 Cash Bills ya indexados)
    for stmt in (
        "ALTER TABLE recibos_indexados ADD COLUMN tipo TEXT NOT NULL DEFAULT 'venta'",
        "ALTER TABLE recibos_indexados ADD COLUMN receipt_url TEXT NOT NULL DEFAULT ''",
        "ALTER TABLE venta_items ADD COLUMN tipo TEXT NOT NULL DEFAULT 'venta'",
    ):
        try:
            conn.execute(stmt)
        except sqlite3.OperationalError:
            pass
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_vi_base_fecha ON venta_items(codigo_base, fecha_iso, numero_transaccion)"
    )
    return conn


def _kardex_buscar_receipt_url_db(numero: str) -> str:
    if not numero or not KARDEX_DB_PATH.is_file():
        return ""
    try:
        conn = _kardex_db_conn()
        try:
            row = conn.execute(
                "SELECT receipt_url FROM recibos_indexados WHERE numero_transaccion = ?",
                (numero,),
            ).fetchone()
            return str(row[0] or "") if row else ""
        finally:
            conn.close()
    except Exception:
        return ""


def _extraer_items_kardex_desde_parsed(parsed: dict[str, Any]) -> list[tuple[str, str, str, float]]:
    """Extrae lista limpia de (codigo_lote, codigo_base, nombre_producto, cantidad) de un recibo DXN."""
    ti = parsed.get("tabla_items") or {}
    cols = ti.get("columnas") or []
    filas = ti.get("filas") or []
    if not cols or not filas:
        return []

    idx_cod = buscar_indice_columna(cols, [r"^c[oó]digo$", r"c[oó]digo.*producto", r"product.*code", r"\bcode\b"])
    idx_nom = buscar_indice_columna(cols, [r"nombre.*producto", r"product.*name", r"descripci", r"\bproducto\b"])
    idx_cant = buscar_indice_columna(cols, [r"^cantidad$", r"^cant\.?$", r"\bqty\b", r"quantity", r"unid"])
    if idx_cod < 0:
        idx_cod = 0
    if idx_cant < 0:
        idx_cant = 2 if len(cols) > 2 else 1

    acum: dict[str, tuple[str, str, float]] = {}
    for r in filas:
        if len(r) <= max(idx_cod, idx_cant):
            continue
        cod = (r[idx_cod] or "").strip().upper()
        if not cod or not re.match(r"^[A-Z0-9][A-Z0-9._-]{1,20}$", cod):
            continue
        if re.search(r"total|subtotal|env[ií]o|e-point|iva|vat|redondeo|impuesto|grand", cod, re.IGNORECASE):
            continue
        nom = (r[idx_nom] if 0 <= idx_nom < len(r) else "").strip()
        if re.search(r"^(total|subtotal|grand\s*total|gastos\s*de\s*env)", nom, re.IGNORECASE):
            continue
        cant = parsear_numero(r[idx_cant])
        if cant <= 0:
            continue
        base = _normalizar_codigo_base(cod)
        prev = acum.get(cod)
        if prev:
            acum[cod] = (prev[0], prev[1] or nom, round(prev[2] + cant, 2))
        else:
            acum[cod] = (base, nom, round(cant, 2))
    return [(cod, base, nom, q) for cod, (base, nom, q) in acum.items()]


def _kardex_guardar_lote_db(
    lote: list[tuple],
) -> None:
    if not lote:
        return
    ahora = date.today().isoformat()
    conn = _kardex_db_conn()
    try:
        with conn:
            for entry in lote:
                if len(entry) == 5:
                    num, f_iso, soc_c, soc_n, items = entry
                    tipo, r_url = "venta", ""
                else:
                    num, f_iso, soc_c, soc_n, items, tipo, r_url = entry
                conn.execute(
                    """
                    INSERT OR REPLACE INTO recibos_indexados
                    (numero_transaccion, fecha_iso, codigo_socio, nombre_socio, items_count, indexado_en, tipo, receipt_url)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (num, f_iso, soc_c, soc_n, len(items), ahora, tipo, r_url),
                )
                conn.execute("DELETE FROM venta_items WHERE numero_transaccion = ?", (num,))
                if items:
                    conn.executemany(
                        """
                        INSERT OR REPLACE INTO venta_items
                        (numero_transaccion, fecha_iso, codigo_socio, nombre_socio, codigo_lote, codigo_base, nombre_producto, cantidad, tipo)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        [(num, f_iso, soc_c, soc_n, c_lote, c_base, nom, q, tipo) for c_lote, c_base, nom, q in items],
                    )
    finally:
        conn.close()


def _kardex_leer_ventas_producto_db(codigo_base: str, sb_ctx: dict[str, str] | None = None) -> list[dict[str, Any]]:
    rows: list[tuple[Any, ...]] = []
    if KARDEX_DB_PATH.is_file():
        conn = _kardex_db_conn()
        try:
            cur = conn.execute(
                """
                SELECT numero_transaccion, fecha_iso, codigo_socio, nombre_socio, codigo_lote, nombre_producto, cantidad, tipo
                FROM venta_items
                WHERE codigo_base = ?
                ORDER BY fecha_iso ASC, numero_transaccion ASC
                """,
                (codigo_base,),
            )
            rows = cur.fetchall()
        finally:
            conn.close()
    elif sb_ctx:
        # En Vercel: leer los movimientos del producto desde Supabase (kardex_venta_items_nube) paginado
        cod_q = urllib.parse.quote(str(codigo_base or "").upper(), safe="")
        off = 0
        while off < 10000:
            sb_rows = _arca._sb_rest_arca(
                sb_ctx,
                "GET",
                f"kardex_venta_items_nube?select=numero_transaccion,fecha_iso,codigo_socio,nombre_socio,codigo_lote,nombre_producto,cantidad,tipo&codigo_base=eq.{cod_q}&order=fecha_iso.asc,numero_transaccion.asc&limit=1000&offset={off}",
            )
            if not isinstance(sb_rows, list) or not sb_rows:
                break
            for r in sb_rows:
                rows.append((
                    str(r.get("numero_transaccion") or ""),
                    str(r.get("fecha_iso") or ""),
                    str(r.get("codigo_socio") or ""),
                    str(r.get("nombre_socio") or ""),
                    str(r.get("codigo_lote") or ""),
                    str(r.get("nombre_producto") or ""),
                    float(r.get("cantidad") or 0),
                    str(r.get("tipo") or "venta"),
                ))
            if len(sb_rows) < 1000:
                break
            off += 1000

    # Agrupar si una misma transacción tuvo el código base y un lote 251* en líneas separadas
    agrup: dict[tuple[str, str], dict[str, Any]] = {}
    for num, f_iso, soc_c, soc_n, c_lote, nom_p, cant, tipo in rows:
        k = (f_iso, num)
        if k not in agrup:
            agrup[k] = {
                "fecha": f_iso,
                "fecha_iso": f_iso,
                "numero_transaccion": num,
                "codigo_socio": soc_c,
                "nombre_socio": soc_n or soc_c,
                "cantidad": round(float(cant), 2),
                "codigo_lote": c_lote,
                "tipo": tipo or "venta",
                "es_resumen_agregado": False,
            }
        else:
            agrup[k]["cantidad"] = round(agrup[k]["cantidad"] + float(cant), 2)
    out = list(agrup.values())
    out.sort(key=lambda v: (v["fecha_iso"], v["numero_transaccion"]))
    return out


def _kardex_contar_indexados_db() -> tuple[int, str, str, int]:
    if not KARDEX_DB_PATH.is_file():
        return 0, "", "", 0
    conn = _kardex_db_conn()
    try:
        row = conn.execute(
            "SELECT COUNT(*), COALESCE(MIN(fecha_iso), ''), COALESCE(MAX(fecha_iso), ''), "
            "SUM(CASE WHEN tipo='ioc' THEN 1 ELSE 0 END) FROM recibos_indexados"
        ).fetchone()
        return int(row[0] or 0), str(row[1] or ""), str(row[2] or ""), int(row[3] or 0)
    finally:
        conn.close()


def _cargar_ventas_maestro_supabase() -> list[tuple[str, str, str, str]]:
    """Lee de Supabase el listado maestro (uid, fecha, codigo_socio, nombre_socio) paginado de a 1.000."""
    url, pub_key = obtener_config_supabase()
    env_local = leer_env_local()
    email = (os.environ.get("SUPABASE_ADMIN_EMAIL") or env_local.get("SUPABASE_ADMIN_EMAIL") or "").strip()
    password = os.environ.get("SUPABASE_ADMIN_PASSWORD") or env_local.get("SUPABASE_ADMIN_PASSWORD") or ""
    if not (url and pub_key and email and password):
        return []

    ctx = ssl.create_default_context()
    req_auth = urllib.request.Request(
        f"{url}/auth/v1/token?grant_type=password",
        data=json.dumps({"email": email, "password": password}).encode("utf-8"),
        headers={"apikey": pub_key, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req_auth, timeout=20, context=ctx) as resp:
        tok = json.loads(resp.read().decode("utf-8")).get("access_token") or ""
    if not tok:
        return []

    hdrs = {"apikey": pub_key, "Authorization": f"Bearer {tok}"}
    ventas: list[tuple[str, str, str, str]] = []
    offset = 0
    page = 1000
    while True:
        u = (
            f"{url}/rest/v1/ventas_transacciones"
            f"?select=transaccion_uid,fecha_venta,codigo_socio,nombre_socio"
            f"&order=fecha_venta.asc,transaccion_uid.asc"
            f"&limit={page}&offset={offset}"
        )
        req = urllib.request.Request(u, headers=hdrs)
        with urllib.request.urlopen(req, timeout=25, context=ctx) as resp:
            rows = json.loads(resp.read().decode("utf-8"))
        if not rows:
            break
        for r in rows:
            num = str(r.get("transaccion_uid") or "").strip()
            if not num or not num.upper().startswith("AR"):
                continue
            f_iso = str(r.get("fecha_venta") or "").strip() or _fecha_desde_num_trx(num) or ""
            ventas.append(
                (
                    num,
                    f_iso,
                    str(r.get("codigo_socio") or "").strip(),
                    str(r.get("nombre_socio") or "").strip(),
                )
            )
        if len(rows) < page:
            break
        offset += page
    return ventas


def _fetch_receipt_path_keepalive(cookie_hdr: str, path: str) -> tuple[bool, bool, str]:
    """Descarga cualquier ruta /obs/... usando HTTPS Keep-Alive por hilo.
    Retorna (ok, sesion_expirada, html)."""
    if path.startswith("http"):
        parsed_u = urllib.parse.urlparse(path)
        path = parsed_u.path + (f"?{parsed_u.query}" if parsed_u.query else "")
    headers = {
        "User-Agent": USER_AGENT,
        "Accept-Language": "es-AR,es;q=0.9,en;q=0.8",
        "Cookie": cookie_hdr,
        "Referer": OBS_INDEX_URL,
        "Connection": "keep-alive",
    }
    host = urllib.parse.urlparse(OBS_ORIGIN).hostname or "obs6.dxn2u.com"
    for intento in range(2):
        conn: http.client.HTTPSConnection | None = getattr(_TLS_HTTP, "conn", None)
        try:
            if conn is None:
                conn = http.client.HTTPSConnection(host, timeout=20, context=ssl.create_default_context())
                _TLS_HTTP.conn = conn
            conn.request("GET", path, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            loc = resp.getheader("Location") or ""
            if resp.status in (301, 302, 303) and "login" in loc.lower():
                return False, True, ""
            ctype = resp.getheader("Content-Type") or ""
            m_cs = re.search(r"charset=([A-Za-z0-9._-]+)", ctype, re.IGNORECASE)
            enc = m_cs.group(1) if m_cs else "utf-8"
            try:
                html_txt = raw.decode(enc)
            except Exception:
                html_txt = raw.decode("utf-8", errors="replace")
            if es_pagina_login(OBS_ORIGIN + path, html_txt):
                return False, True, ""
            return True, False, html_txt
        except Exception:
            try:
                if conn is not None:
                    conn.close()
            except Exception:
                pass
            _TLS_HTTP.conn = None
            if intento == 1:
                return False, False, ""
    return False, False, ""


def _fetch_receipt_keepalive(cookie_hdr: str, numero: str) -> tuple[bool, bool, str]:
    path = f"/obs/module/receipt.php?t={urllib.parse.quote(numero)}&tt=4&b=Back"
    return _fetch_receipt_path_keepalive(cookie_hdr, path)


def _extraer_todos_inputs_html(html: str) -> dict[str, str]:
    """Extrae mapa id/name -> valor por defecto de todos los input y select del HTML (dentro o fuera de <form>)."""
    vals: dict[str, str] = {}
    for m in re.finditer(r"<input\b([^>]*)>", html or "", re.IGNORECASE):
        attrs = m.group(1)
        m_id = re.search(r'\bid\s*=\s*["\']([^"\']+)["\']', attrs, re.IGNORECASE)
        m_nm = re.search(r'\bname\s*=\s*["\']([^"\']+)["\']', attrs, re.IGNORECASE)
        m_vl = re.search(r'\bvalue\s*=\s*["\']([^"\']*)["\']', attrs, re.IGNORECASE)
        v = html_lib.unescape(m_vl.group(1)) if m_vl else ""
        if m_id:
            vals[m_id.group(1)] = v
        if m_nm:
            vals[m_nm.group(1)] = v
    for m in re.finditer(r"<select\b([^>]*)>([\s\S]*?)</select>", html or "", re.IGNORECASE):
        attrs, body = m.group(1), m.group(2)
        m_id = re.search(r'\bid\s*=\s*["\']([^"\']+)["\']', attrs, re.IGNORECASE)
        m_nm = re.search(r'\bname\s*=\s*["\']([^"\']+)["\']', attrs, re.IGNORECASE)
        m_sel = re.search(r'<option\b[^>]*selected[^>]*value\s*=\s*["\']([^"\']*)["\']', body, re.IGNORECASE)
        if not m_sel:
            m_sel = re.search(r'<option\b[^>]*value\s*=\s*["\']([^"\']+)["\']', body, re.IGNORECASE)
        v = html_lib.unescape(m_sel.group(1)) if m_sel else ""
        if m_id:
            vals[m_id.group(1)] = v
        if m_nm:
            vals[m_nm.group(1)] = v
    return vals


def _listar_transacciones_ioc_dxn(sess: ObsSession) -> list[tuple[str, str, str, str, str, str]]:
    """Lista todas las ventas de paquetes IOC (2025-hoy) desde /obs/scenters/scioc_list_new.php -> /obs/ioc/list_ioc_ajax.php
    usando los parámetros exactos del JS oficial de DXN OBS6 (trx=list_sciocnew_order, status_=a, from, to, p, n).
    Retorna lista de (numero_transaccion, fecha_iso, codigo_socio, nombre_socio, 'ioc', receipt_path)."""
    with sess.lock:
        final_url, html_page = abrir_pagina_informe(sess, "transaccionIoc")

    page_vals = _extraer_todos_inputs_html(html_page)
    scenter = page_vals.get("cbo_scenter") or "610034508"
    ajax_url = urllib.parse.urljoin(final_url, "../ioc/list_ioc_ajax.php")
    hoy_str = _fecha_a_ddmmyyyy(date.today())
    desde_str = "01/01/2025"

    print(f"[DXN] ioc_lista_init url={ajax_url} scenter={scenter} rango={desde_str}..{hoy_str}")

    resultados: list[tuple[str, str, str, str, str, str]] = []
    vistos: set[str] = set()
    primer_trx_anterior = ""

    # Probar n=50 por página (estándar DXN usa 10; muchos endpoints aceptan 50 o 100 para menos requests)
    pg_size = "50"
    for pg in range(1, 300):
        datos = {
            "trx": "list_sciocnew_order",
            "s": scenter,
            "status_": "a",
            "search_": "0",
            "keysearch": "",
            "from": desde_str,
            "to": hoy_str,
            "p": str(pg),
            "n": pg_size,
            "use_revoke": "false",
            "filter_": "0",
            "otp": f"list_sciocnew_order={pg}",
        }
        with sess.lock:
            _, u_pg, raw_pg, hdr_pg = obs_request(sess, ajax_url, data=datos, referer=final_url, timeout=30)
        html_pg = decodificar_html(raw_pg, hdr_pg)
        if es_pagina_login(u_pg, html_pg):
            sess.authenticated = False
            break
        if pg == 1:
            preview = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html_pg))[:320].strip()
            print(f"[DXN] ioc_lista_pg1 bytes={len(html_pg)} preview={preview}")

        # Extraer show_receipt(trx_type, trx_id, deleted) directamente de los onclick de cada fila
        enlaces_recibo: dict[str, str] = {}
        for m_sr in re.finditer(
            r"""show_receipt\s*\(\s*['"]?([^'",)]+)['"]?\s*,\s*['"]([^'"]+)['"]\s*(?:,\s*['"]?([^'",)]*)['"]?)?\s*\)""",
            html_pg,
            re.IGNORECASE,
        ):
            tt_v = m_sr.group(1).strip()
            t_id = m_sr.group(2).strip()
            d_v = (m_sr.group(3) or "0").strip()
            enlaces_recibo[t_id.upper()] = (
                f"/obs/module/receipt.php?tt={urllib.parse.quote(tt_v)}&t={urllib.parse.quote(t_id)}"
                f"&d={urllib.parse.quote(d_v)}&b=Back&s={urllib.parse.quote(scenter)}&sc=1"
            )
        for m_lnk in re.finditer(r"""([^"'\\(\s]*receipt\.php\?[^"'\\)\s]+)""", html_pg, re.IGNORECASE):
            href = html_lib.unescape(m_lnk.group(1))
            m_t = re.search(r"[?&]t=([A-Za-z0-9_-]+)", href)
            if m_t:
                full_p = urllib.parse.urlparse(urllib.parse.urljoin(ajax_url, href))
                enlaces_recibo.setdefault(
                    m_t.group(1).upper(),
                    full_p.path + (f"?{full_p.query}" if full_p.query else ""),
                )

        tp = HtmlTableParser()
        try:
            tp.feed(re.sub(r"<!\[[\s\S]*?\]>", "", html_pg))
        except Exception:
            pass

        nuevos_pg = 0
        primer_trx_pg = ""
        for t in tp.tables:
            if t["has_nested_table"] or len(t["rows"]) < 2:
                continue
            hdr_i = next(
                (
                    i
                    for i, r in enumerate(t["rows"][:4])
                    if len(r) >= 4
                    and re.search(r"transacci|trx|order|bill|doc|no\.?|invoice", " ".join(r), re.IGNORECASE)
                    and re.search(r"fecha|date|miembro|member|nombre|name|c[oó]digo|code", " ".join(r), re.IGNORECASE)
                ),
                -1,
            )
            if hdr_i < 0:
                continue
            cols = t["rows"][hdr_i]
            if pg == 1:
                print(f"[DXN] ioc_lista_cols={cols} filas_tabla={len(t['rows']) - hdr_i - 1}")
            idx_trx = buscar_indice_columna(cols, [r"(?:no\.?|n[úu]m|n[°º]).*transacci", r"trx", r"order\s*no", r"^(?!.*(?:fecha|date)).*transacci", r"invoice"])
            idx_fecha = buscar_indice_columna(cols, [r"fecha", r"date"])
            idx_soc_c = buscar_indice_columna(cols, [r"c[oó]digo.*miembro", r"member.*(code|id)", r"distrib", r"^c[oó]digo$"])
            idx_soc_n = buscar_indice_columna(cols, [r"nombre.*miembro", r"member.*name", r"nombre", r"name"])

            for r in t["rows"][hdr_i + 1 :]:
                if len(r) < 3 or not any(c.strip() for c in r):
                    continue
                trx = r[idx_trx].strip() if 0 <= idx_trx < len(r) else ""
                if not re.match(r"^[A-Z]{2}\d{3}-", trx, re.IGNORECASE):
                    trx = next((c.strip() for c in r if re.match(r"^[A-Z]{2}\d{3}-[A-Z0-9]+$", c.strip(), re.IGNORECASE)), "")
                if not trx:
                    continue
                trx_u = trx.upper()
                if not primer_trx_pg:
                    primer_trx_pg = trx_u
                if trx_u in vistos:
                    continue
                vistos.add(trx_u)
                f_raw = r[idx_fecha].strip() if 0 <= idx_fecha < len(r) else ""
                f_iso = _normalizar_fecha_dxn_opt(f_raw) or _fecha_desde_num_trx(trx_u) or ""
                soc_c = r[idx_soc_c].strip() if 0 <= idx_soc_c < len(r) else ""
                soc_n = r[idx_soc_n].strip() if 0 <= idx_soc_n < len(r) else ""
                r_path = enlaces_recibo.get(trx_u) or f"/obs/module/receipt.php?tt=11&t={urllib.parse.quote(trx_u)}&d=0&b=Back&sc=1"
                resultados.append((trx_u, f_iso, soc_c, soc_n, "ioc", r_path))
                nuevos_pg += 1

        if nuevos_pg == 0 or (primer_trx_pg and primer_trx_pg == primer_trx_anterior):
            break
        primer_trx_anterior = primer_trx_pg

    print(f"[DXN] ioc_lista_fin total={len(resultados)} paginas_recorridas={pg}")
    return resultados


def _worker_indexador_recibos(sess: ObsSession, orden: str = "asc") -> None:
    try:
        maestro_cb = [(n, f, sc, sn, "venta", f"/obs/module/receipt.php?t={urllib.parse.quote(n)}&tt=4&b=Back") for n, f, sc, sn in _cargar_ventas_maestro_supabase()]
        maestro_ioc: list[tuple[str, str, str, str, str, str]] = []
        try:
            maestro_ioc = _listar_transacciones_ioc_dxn(sess)
        except Exception as e_ioc:
            print(f"[DXN] indexador_ioc_list_err: {e_ioc}")

        # Unificar Cash Bills + Paquetes IOC (evitando duplicados por número)
        vistos_m: set[str] = set()
        maestro: list[tuple[str, str, str, str, str, str]] = []
        for entry in maestro_cb + maestro_ioc:
            if entry[0] in vistos_m:
                continue
            vistos_m.add(entry[0])
            maestro.append(entry)

        if not maestro:
            with _INDEX_LOCK:
                _INDEX_STATE["corriendo"] = False
                _INDEX_STATE["ultimo_error"] = "No se pudo leer el listado de ventas desde Supabase/DXN."
            return

        maestro.sort(key=lambda x: (x[1], x[0]), reverse=(orden == "desc"))

        conn = _kardex_db_conn()
        try:
            ya = {r[0] for r in conn.execute("SELECT numero_transaccion FROM recibos_indexados").fetchall()}
        finally:
            conn.close()

        pendientes = [v for v in maestro if v[0] not in ya]
        total = len(maestro)
        indexados_ini = total - len(pendientes)
        t_ini = time.monotonic()

        with _INDEX_LOCK:
            _INDEX_STATE.update(
                {
                    "corriendo": bool(pendientes),
                    "total": total,
                    "indexados": indexados_ini,
                    "pendientes": len(pendientes),
                    "porcentaje": round((indexados_ini / total) * 100, 1) if total else 100.0,
                    "velocidad_rps": 0.0,
                    "eta_seg": 0,
                    "ultimo_error": "",
                    "iniciado_en": t_ini,
                    "actualizado_en": t_ini,
                }
            )

        if not pendientes:
            return

        cookie_hdr = "; ".join(f"{c.name}={c.value}" for c in sess.cj)
        if not cookie_hdr:
            with _INDEX_LOCK:
                _INDEX_STATE["corriendo"] = False
                _INDEX_STATE["ultimo_error"] = "Sin cookie de sesión DXN activa."
            return

        print(f"[DXN] indexador_recibos inicio total={total} (cb={len(maestro_cb)} ioc={len(maestro_ioc)}) ya={indexados_ini} pendientes={len(pendientes)} orden={orden}")
        procesados_run = 0
        buffer_db: list[tuple] = []
        expirada = False

        def procesar_uno(item: tuple[str, str, str, str, str, str]):
            num, f_iso, soc_c, soc_n, tipo, r_path = item
            if _INDEX_STOP.is_set() or not sess.authenticated:
                return None
            candidatos = [r_path]
            if tipo == "ioc":
                for tt_alt in ("11", "4", "10", "12", "13", "9", "8", "1", "2"):
                    alt = f"/obs/module/receipt.php?t={urllib.parse.quote(num)}&tt={tt_alt}&b=Back"
                    if alt not in candidatos:
                        candidatos.append(alt)

            html_txt = ""
            path_usado = r_path
            for cand in candidatos:
                ok, exp, h_try = _fetch_receipt_path_keepalive(cookie_hdr, cand)
                if exp:
                    return ("EXPIRED", num, f_iso, soc_c, soc_n, [], tipo, cand)
                if ok and h_try and num in h_try:
                    parsed_try = _parsear_comprobante_venta_html(h_try)
                    items_try = _extraer_items_kardex_desde_parsed(parsed_try)
                    if items_try or cand == candidatos[-1]:
                        html_txt = h_try
                        path_usado = cand
                        if items_try:
                            return ("OK", num, f_iso, soc_c, soc_n, items_try, tipo, path_usado)
            if not html_txt:
                return ("ERR", num, f_iso, soc_c, soc_n, [], tipo, path_usado)
            parsed = _parsear_comprobante_venta_html(html_txt)
            items_k = _extraer_items_kardex_desde_parsed(parsed)
            return ("OK", num, f_iso, soc_c, soc_n, items_k, tipo, path_usado)

        batch_size = 120
        with ThreadPoolExecutor(max_workers=6) as pool:
            for start in range(0, len(pendientes), batch_size):
                if _INDEX_STOP.is_set() or expirada or not sess.authenticated:
                    break
                chunk = pendientes[start : start + batch_size]
                futs = [pool.submit(procesar_uno, it) for it in chunk]
                for fut in as_completed(futs):
                    res = fut.result()
                    if not res:
                        continue
                    st, num, f_iso, soc_c, soc_n, items_k, tipo, path_usado = res
                    if st == "EXPIRED":
                        expirada = True
                        _INDEX_STOP.set()
                        continue
                    if st == "OK":
                        buffer_db.append((num, f_iso, soc_c, soc_n, items_k, tipo, path_usado))
                        procesados_run += 1
                    if len(buffer_db) >= 25:
                        _kardex_guardar_lote_db(buffer_db)
                        buffer_db.clear()
                        elapsed = max(0.2, time.monotonic() - t_ini)
                        rps = procesados_run / elapsed
                        idx_now = indexados_ini + procesados_run
                        rem = max(0, total - idx_now)
                        with _INDEX_LOCK:
                            _INDEX_STATE.update(
                                {
                                    "indexados": idx_now,
                                    "pendientes": rem,
                                    "porcentaje": round((idx_now / total) * 100, 1) if total else 100.0,
                                    "velocidad_rps": round(rps, 2),
                                    "eta_seg": int(rem / rps) if rps > 0.05 else 0,
                                    "fecha_actual": f_iso,
                                    "actualizado_en": time.monotonic(),
                                }
                            )
                if buffer_db:
                    _kardex_guardar_lote_db(buffer_db)
                    buffer_db.clear()

        if buffer_db:
            _kardex_guardar_lote_db(buffer_db)
            buffer_db.clear()

        idx_fin, _, _, ioc_fin = _kardex_contar_indexados_db()
        rem_fin = max(0, total - idx_fin)
        elapsed = max(0.2, time.monotonic() - t_ini)
        rps = procesados_run / elapsed
        with _INDEX_LOCK:
            _INDEX_STATE.update(
                {
                    "corriendo": False,
                    "indexados": idx_fin,
                    "ioc_indexados": ioc_fin,
                    "pendientes": rem_fin,
                    "porcentaje": round((idx_fin / total) * 100, 1) if total else 100.0,
                    "velocidad_rps": round(rps, 2),
                    "eta_seg": 0 if rem_fin == 0 else (int(rem_fin / rps) if rps > 0.05 else 0),
                    "ultimo_error": "La sesión DXN expiró durante la indexación; volvé a iniciar sesión para continuar." if expirada else "",
                    "actualizado_en": time.monotonic(),
                }
            )
        print(f"[DXN] indexador_recibos fin indexados={idx_fin}/{total} ioc={ioc_fin} run={procesados_run} rps={rps:.2f} expirada={expirada}")
    except Exception as e:
        print(f"[DXN] indexador_recibos error: {e}")
        with _INDEX_LOCK:
            _INDEX_STATE["corriendo"] = False
            _INDEX_STATE["ultimo_error"] = str(e)


_ULTIMA_VERIF_INDEX = 0.0


def _iniciar_indexador_recibos_async(sess: ObsSession, orden: str = "asc", forzar: bool = False) -> dict[str, Any]:
    global _ULTIMA_VERIF_INDEX
    if IS_VERCEL:
        return {"corriendo": False, "indexados": 0, "total": 0, "pendientes": 0, "porcentaje": 100.0, "modo_nube": True}
    ahora = time.monotonic()
    idx_db, _, _, ioc_db = _kardex_contar_indexados_db()
    with _INDEX_LOCK:
        if _INDEX_STATE["corriendo"]:
            return dict(_INDEX_STATE)
        if not sess or not sess.authenticated:
            return dict(_INDEX_STATE)
        # Solo saltar si YA indexó Cash Bills Y paquetes IOC (o recién verificó hace <10 min)
        if not forzar and ioc_db > 0 and idx_db > 0 and _INDEX_STATE.get("total", 0) > 0 and idx_db >= _INDEX_STATE["total"]:
            if ahora - _ULTIMA_VERIF_INDEX < 600:
                return dict(_INDEX_STATE)
        if not forzar and ioc_db > 0 and idx_db >= 9000 and _INDEX_STATE.get("pendientes", 0) == 0 and ahora - _ULTIMA_VERIF_INDEX < 600:
            return dict(_INDEX_STATE)
        if not forzar and ahora - _ULTIMA_VERIF_INDEX < 45:
            return dict(_INDEX_STATE)
        _ULTIMA_VERIF_INDEX = ahora
        _INDEX_STOP.clear()
        _INDEX_STATE["corriendo"] = True
        _INDEX_STATE["ultimo_error"] = ""
    t = threading.Thread(target=_worker_indexador_recibos, args=(sess, orden), daemon=True, name="dxn-receipt-indexer")
    t.start()
    return _obtener_estado_indexador()


def _obtener_estado_indexador() -> dict[str, Any]:
    idx_db, f_min, f_max, ioc_db = _kardex_contar_indexados_db()
    with _INDEX_LOCK:
        st = dict(_INDEX_STATE)
    if idx_db > st.get("indexados", 0):
        st["indexados"] = idx_db
        if st.get("total", 0) > 0:
            st["pendientes"] = max(0, st["total"] - idx_db)
            st["porcentaje"] = round((idx_db / st["total"]) * 100, 1)
    st["ioc_indexados"] = ioc_db
    st["fecha_min_indexada"] = f_min
    st["fecha_max_indexada"] = f_max
    return st


@app.get("/api/dashboard/resumen")
def api_dashboard_resumen(request: Request, periodo: str = "todo", producto: str = "", socio: str = ""):
    """Dashboard interactivo con cruce Producto <-> Socio y granularidad adaptativa:
    - 30d: por día (DD/MM)
    - 90d: por semana (lunes DD/MM)
    - 2026 / todo: por mes (Mes AA)
    Lee en < 25ms desde kardex_recibos_index.sqlite sin requerir sesión DXN."""
    t0 = time.monotonic()
    hoy = date.today()
    p_low = (periodo or "todo").strip().lower()
    prod_base = _normalizar_codigo_base(producto) if producto and producto.strip() else ""
    soc_cod = (socio or "").strip()

    import calendar

    fecha_desde = ""
    fecha_hasta = ""
    granularidad = "mes"
    m_ym = re.match(r"^(\d{4})-(\d{2})$", p_low)
    m_y = re.match(r"^(\d{4})$", p_low)
    if p_low == "30d":
        fecha_desde = (hoy - timedelta(days=29)).isoformat()
        granularidad = "dia"
    elif p_low == "90d":
        fecha_desde = (hoy - timedelta(days=89)).isoformat()
        granularidad = "semana"
    elif m_ym:
        yr, mo = int(m_ym.group(1)), int(m_ym.group(2))
        if 1 <= mo <= 12:
            last_d = calendar.monthrange(yr, mo)[1]
            fecha_desde = f"{yr:04d}-{mo:02d}-01"
            fecha_hasta = f"{yr:04d}-{mo:02d}-{last_d:02d}"
            granularidad = "dia"
    elif m_y:
        yr = int(m_y.group(1))
        fecha_desde = f"{yr:04d}-01-01"
        fecha_hasta = f"{yr:04d}-12-31"
        granularidad = "mes"

    if not KARDEX_DB_PATH.is_file():
        sb_ctx = _sb_ctx_desde_request(request)
        rpc_data = _arca._sb_rest_arca(
            sb_ctx,
            "POST",
            "rpc/rpc_dashboard_resumen",
            {
                "p_fecha_desde": fecha_desde,
                "p_fecha_hasta": fecha_hasta,
                "p_producto": prod_base,
                "p_socio": soc_cod,
            },
        )
        if isinstance(rpc_data, dict):
            meses_es = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"]
            buckets: dict[str, dict[str, Any]] = {}
            if granularidad == "dia":
                d_cur = _parse_iso_date(fecha_desde) or (hoy - timedelta(days=29))
                d_fin_cal = _parse_iso_date(fecha_hasta) if fecha_hasta else hoy
                if d_fin_cal and d_fin_cal.year == hoy.year and d_fin_cal.month == hoy.month:
                    d_fin_cal = min(d_fin_cal, hoy)
                d_lim = d_fin_cal or hoy
                while d_cur <= d_lim:
                    k = d_cur.isoformat()
                    buckets[k] = {
                        "clave": k,
                        "etiqueta": f"{d_cur.day:02d}/{d_cur.month:02d}",
                        "tooltip": f"{d_cur.day:02d}/{d_cur.month:02d}/{d_cur.year}",
                        "ventas": 0, "ventas_cb": 0, "ventas_ioc": 0,
                        "unidades": 0.0, "unidades_cb": 0.0, "unidades_ioc": 0.0,
                    }
                    d_cur += timedelta(days=1)
            elif granularidad == "semana":
                d_start = _parse_iso_date(fecha_desde) or (hoy - timedelta(days=89))
                lun = d_start - timedelta(days=d_start.weekday())
                while lun <= hoy:
                    dom = min(hoy, lun + timedelta(days=6))
                    k = lun.isoformat()
                    buckets[k] = {
                        "clave": k,
                        "etiqueta": f"{lun.day:02d}/{lun.month:02d}",
                        "tooltip": f"Semana {lun.day:02d}/{lun.month:02d} al {dom.day:02d}/{dom.month:02d}/{dom.year}",
                        "ventas": 0, "ventas_cb": 0, "ventas_ioc": 0,
                        "unidades": 0.0, "unidades_cb": 0.0, "unidades_ioc": 0.0,
                    }
                    lun += timedelta(days=7)
            for row_d in rpc_data.get("raw_days") or []:
                d_obj = _parse_iso_date(row_d.get("fecha_iso") or "")
                if not d_obj:
                    continue
                if granularidad == "dia":
                    k = d_obj.isoformat()
                    etq = f"{d_obj.day:02d}/{d_obj.month:02d}"
                    tip = f"{d_obj.day:02d}/{d_obj.month:02d}/{d_obj.year}"
                elif granularidad == "semana":
                    lun = d_obj - timedelta(days=d_obj.weekday())
                    dom = min(hoy, lun + timedelta(days=6))
                    k = lun.isoformat()
                    etq = f"{lun.day:02d}/{lun.month:02d}"
                    tip = f"Semana {lun.day:02d}/{lun.month:02d} al {dom.day:02d}/{dom.month:02d}/{dom.year}"
                else:
                    k = f"{d_obj.year:04d}-{d_obj.month:02d}"
                    etq = f"{meses_es[d_obj.month - 1]} {str(d_obj.year)[2:]}"
                    tip = f"{meses_es[d_obj.month - 1]} {d_obj.year}"
                b = buckets.setdefault(
                    k,
                    {
                        "clave": k, "etiqueta": etq, "tooltip": tip,
                        "ventas": 0, "ventas_cb": 0, "ventas_ioc": 0,
                        "unidades": 0.0, "unidades_cb": 0.0, "unidades_ioc": 0.0,
                    },
                )
                b["ventas"] += int(row_d.get("ventas") or 0)
                b["ventas_cb"] += int(row_d.get("ventas_cb") or 0)
                b["ventas_ioc"] += int(row_d.get("ventas_ioc") or 0)
                b["unidades"] = round(b["unidades"] + float(row_d.get("unid") or 0), 2)
                b["unidades_cb"] = round(b["unidades_cb"] + float(row_d.get("unid_cb") or 0), 2)
                b["unidades_ioc"] = round(b["unidades_ioc"] + float(row_d.get("unid_ioc") or 0), 2)
            anios_cloud = rpc_data.get("anios_disponibles") or [hoy.year]
            if hoy.year not in anios_cloud:
                anios_cloud = sorted(set([hoy.year, *anios_cloud]), reverse=True)
            return JSONResponse(
                {
                    "ok": True,
                    "periodo": p_low,
                    "granularidad": granularidad,
                    "fecha_desde": fecha_desde,
                    "fecha_hasta": fecha_hasta,
                    "anios_disponibles": anios_cloud,
                    "filtro_producto": prod_base,
                    "filtro_producto_nombre": rpc_data.get("filtro_producto_nombre") or "",
                    "filtro_socio": soc_cod,
                    "filtro_socio_nombre": rpc_data.get("filtro_socio_nombre") or "",
                    "top_productos": rpc_data.get("top_productos") or [],
                    "top_compradores_unid": rpc_data.get("top_compradores_unid") or [],
                    "serie": [buckets[k] for k in sorted(buckets.keys())],
                    "detalle_cruce": rpc_data.get("detalle_cruce") or [],
                    "totales": rpc_data.get("totales") or {"ventas_total": 0, "ventas_cb": 0, "ventas_ioc": 0, "unidades_total": 0, "unidades_cb": 0, "unidades_ioc": 0, "socios_unicos": 0, "productos_distintos": 0},
                    "ms": int((time.monotonic() - t0) * 1000),
                    "origen": "supabase",
                },
                headers={"Cache-Control": "no-store"},
            )
        return JSONResponse(
            {
                "ok": True,
                "periodo": p_low,
                "granularidad": granularidad,
                "fecha_desde": fecha_desde,
                "fecha_hasta": fecha_hasta,
                "anios_disponibles": [hoy.year],
                "filtro_producto": prod_base,
                "filtro_socio": soc_cod,
                "top_productos": [],
                "top_compradores_unid": [],
                "serie": [],
                "detalle_cruce": [],
                "totales": {"ventas_total": 0, "ventas_cb": 0, "ventas_ioc": 0, "unidades_total": 0, "unidades_cb": 0, "unidades_ioc": 0, "socios_unicos": 0, "productos_distintos": 0},
                "ms": 0,
            },
            headers={"Cache-Control": "no-store"},
        )

    def build_where(use_prod: bool = False, use_soc: bool = False) -> tuple[str, list[Any]]:
        conds: list[str] = []
        prms: list[Any] = []
        if fecha_desde:
            conds.append("fecha_iso >= ?")
            prms.append(fecha_desde)
        if fecha_hasta:
            conds.append("fecha_iso <= ?")
            prms.append(fecha_hasta)
        if use_prod and prod_base:
            conds.append("codigo_base = ?")
            prms.append(prod_base)
        if use_soc and soc_cod:
            conds.append("codigo_socio = ?")
            prms.append(soc_cod)
        return ("WHERE " + " AND ".join(conds)) if conds else "", prms

    w_both, p_both = build_where(use_prod=True, use_soc=True)
    w_soc, p_soc = build_where(use_prod=False, use_soc=True)
    w_prod, p_prod = build_where(use_prod=True, use_soc=False)

    conn = _kardex_db_conn()
    try:
        # 1. Top productos (filtrado por socio si hay socio seleccionado)
        top_rows = conn.execute(
            f"""
            SELECT
                codigo_base,
                MAX(CASE WHEN nombre_producto <> '' THEN nombre_producto ELSE codigo_base END) AS nombre,
                ROUND(SUM(cantidad), 2) AS total_unid,
                ROUND(SUM(CASE WHEN tipo = 'ioc' THEN 0 ELSE cantidad END), 2) AS unid_cb,
                ROUND(SUM(CASE WHEN tipo = 'ioc' THEN cantidad ELSE 0 END), 2) AS unid_ioc,
                COUNT(DISTINCT numero_transaccion) AS cant_ventas
            FROM venta_items
            {w_soc}
            GROUP BY codigo_base
            ORDER BY total_unid DESC
            LIMIT 35
            """,
            tuple(p_soc),
        ).fetchall()

        # 2. Top compradores (filtrado por producto si hay producto seleccionado)
        soc_rows = conn.execute(
            f"""
            SELECT
                codigo_socio,
                MAX(nombre_socio) AS nombre,
                COUNT(DISTINCT numero_transaccion) AS compras,
                COUNT(DISTINCT CASE WHEN tipo = 'ioc' THEN numero_transaccion END) AS compras_ioc,
                ROUND(SUM(cantidad), 2) AS unidades,
                MAX(fecha_iso) AS ultima_fecha
            FROM venta_items
            {w_prod}
            GROUP BY codigo_socio
            HAVING codigo_socio <> ''
            ORDER BY unidades DESC, compras DESC
            LIMIT 30
            """,
            tuple(p_prod),
        ).fetchall()

        # 3. Totales del cruce activo (periodo + producto? + socio?)
        tot_vi = conn.execute(
            f"""
            SELECT
                COUNT(DISTINCT numero_transaccion) AS ventas_total,
                COUNT(DISTINCT CASE WHEN tipo = 'ioc' THEN NULL ELSE numero_transaccion END) AS ventas_cb,
                COUNT(DISTINCT CASE WHEN tipo = 'ioc' THEN numero_transaccion ELSE NULL END) AS ventas_ioc,
                COUNT(DISTINCT CASE WHEN codigo_socio <> '' THEN codigo_socio END) AS socios_unicos,
                COUNT(DISTINCT codigo_base) AS productos_distintos,
                COALESCE(ROUND(SUM(cantidad), 2), 0) AS unid_total,
                COALESCE(ROUND(SUM(CASE WHEN tipo = 'ioc' THEN 0 ELSE cantidad END), 2), 0) AS unid_cb,
                COALESCE(ROUND(SUM(CASE WHEN tipo = 'ioc' THEN cantidad ELSE 0 END), 2), 0) AS unid_ioc
            FROM venta_items
            {w_both}
            """,
            tuple(p_both),
        ).fetchone()

        # 4. Serie temporal diaria cruda del cruce activo (luego se agrupa por día / semana / mes)
        raw_days = conn.execute(
            f"""
            SELECT
                fecha_iso,
                COUNT(DISTINCT numero_transaccion) AS ventas,
                COUNT(DISTINCT CASE WHEN tipo = 'ioc' THEN NULL ELSE numero_transaccion END) AS ventas_cb,
                COUNT(DISTINCT CASE WHEN tipo = 'ioc' THEN numero_transaccion ELSE NULL END) AS ventas_ioc,
                COALESCE(ROUND(SUM(cantidad), 2), 0) AS unid,
                COALESCE(ROUND(SUM(CASE WHEN tipo = 'ioc' THEN 0 ELSE cantidad END), 2), 0) AS unid_cb,
                COALESCE(ROUND(SUM(CASE WHEN tipo = 'ioc' THEN cantidad ELSE 0 END), 2), 0) AS unid_ioc
            FROM venta_items
            {w_both}
            GROUP BY fecha_iso
            HAVING fecha_iso <> ''
            ORDER BY fecha_iso ASC
            """,
            tuple(p_both),
        ).fetchall()

        # Años disponibles en el histórico (para el desplegable de años del Dashboard)
        anios_rows = conn.execute(
            "SELECT DISTINCT substr(fecha_iso, 1, 4) AS y FROM venta_items WHERE length(fecha_iso) >= 4 ORDER BY y DESC"
        ).fetchall()
        anios_disp = [int(r[0]) for r in anios_rows if r[0] and str(r[0]).isdigit()]
        if hoy.year not in anios_disp:
            anios_disp.insert(0, hoy.year)
        anios_disp = sorted(set(anios_disp), reverse=True)

        # Nombres descriptivos del producto/socio filtrado
        prod_nombre = ""
        if prod_base:
            rn = conn.execute(
                "SELECT MAX(nombre_producto) FROM venta_items WHERE codigo_base = ? AND nombre_producto <> ''",
                (prod_base,),
            ).fetchone()
            prod_nombre = (rn[0] if rn and rn[0] else prod_base)
        soc_nombre = ""
        if soc_cod:
            rs = conn.execute(
                "SELECT MAX(nombre_socio) FROM venta_items WHERE codigo_socio = ? AND nombre_socio <> ''",
                (soc_cod,),
            ).fetchone()
            soc_nombre = (rs[0] if rs and rs[0] else soc_cod)

        # 5. Detalle puntual cuando se cruzan AMBOS (producto + socio)
        detalle_cruce: list[dict[str, Any]] = []
        if prod_base and soc_cod:
            det_rows = conn.execute(
                f"""
                SELECT fecha_iso, numero_transaccion, tipo, ROUND(SUM(cantidad), 2) AS cant
                FROM venta_items
                {w_both}
                GROUP BY fecha_iso, numero_transaccion, tipo
                ORDER BY fecha_iso DESC, numero_transaccion DESC
                LIMIT 60
                """,
                tuple(p_both),
            ).fetchall()
            detalle_cruce = [
                {"fecha_iso": r[0], "numero_transaccion": r[1], "tipo": r[2] or "venta", "cantidad": float(r[3] or 0)}
                for r in det_rows
            ]
    finally:
        conn.close()

    # Agrupar la serie según granularidad (día / semana / mes) rellenando huecos de calendario
    meses_es = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"]
    buckets: dict[str, dict[str, Any]] = {}

    if granularidad == "dia":
        d_cur = _parse_iso_date(fecha_desde) or (hoy - timedelta(days=29))
        d_fin_cal = _parse_iso_date(fecha_hasta) if fecha_hasta else hoy
        if d_fin_cal and d_fin_cal.year == hoy.year and d_fin_cal.month == hoy.month:
            d_fin_cal = min(d_fin_cal, hoy)
        d_limite = d_fin_cal or hoy
        while d_cur <= d_limite:
            k = d_cur.isoformat()
            buckets[k] = {
                "clave": k,
                "etiqueta": f"{d_cur.day:02d}/{d_cur.month:02d}",
                "tooltip": f"{d_cur.day:02d}/{d_cur.month:02d}/{d_cur.year}",
                "ventas": 0, "ventas_cb": 0, "ventas_ioc": 0,
                "unidades": 0.0, "unidades_cb": 0.0, "unidades_ioc": 0.0,
            }
            d_cur += timedelta(days=1)
    elif granularidad == "semana":
        d_start = _parse_iso_date(fecha_desde) or (hoy - timedelta(days=89))
        # Alinear al lunes de la semana inicial
        lun = d_start - timedelta(days=d_start.weekday())
        while lun <= hoy:
            dom = min(hoy, lun + timedelta(days=6))
            k = lun.isoformat()
            buckets[k] = {
                "clave": k,
                "etiqueta": f"{lun.day:02d}/{lun.month:02d}",
                "tooltip": f"Semana {lun.day:02d}/{lun.month:02d} al {dom.day:02d}/{dom.month:02d}/{dom.year}",
                "ventas": 0, "ventas_cb": 0, "ventas_ioc": 0,
                "unidades": 0.0, "unidades_cb": 0.0, "unidades_ioc": 0.0,
            }
            lun += timedelta(days=7)

    for f_iso, v_t, v_cb, v_ioc, u_t, u_cb, u_ioc in raw_days:
        d_obj = _parse_iso_date(f_iso)
        if not d_obj:
            continue
        if granularidad == "dia":
            k = d_obj.isoformat()
            etq = f"{d_obj.day:02d}/{d_obj.month:02d}"
            tip = f"{d_obj.day:02d}/{d_obj.month:02d}/{d_obj.year}"
        elif granularidad == "semana":
            lun = d_obj - timedelta(days=d_obj.weekday())
            dom = min(hoy, lun + timedelta(days=6))
            k = lun.isoformat()
            etq = f"{lun.day:02d}/{lun.month:02d}"
            tip = f"Semana {lun.day:02d}/{lun.month:02d} al {dom.day:02d}/{dom.month:02d}/{dom.year}"
        else:
            k = f"{d_obj.year:04d}-{d_obj.month:02d}"
            etq = f"{meses_es[d_obj.month - 1]} {str(d_obj.year)[2:]}"
            tip = f"{meses_es[d_obj.month - 1]} {d_obj.year}"

        b = buckets.get(k)
        if b is None:
            b = {
                "clave": k,
                "etiqueta": etq,
                "tooltip": tip,
                "ventas": 0, "ventas_cb": 0, "ventas_ioc": 0,
                "unidades": 0.0, "unidades_cb": 0.0, "unidades_ioc": 0.0,
            }
            buckets[k] = b
        b["ventas"] += int(v_t or 0)
        b["ventas_cb"] += int(v_cb or 0)
        b["ventas_ioc"] += int(v_ioc or 0)
        b["unidades"] = round(b["unidades"] + float(u_t or 0), 2)
        b["unidades_cb"] = round(b["unidades_cb"] + float(u_cb or 0), 2)
        b["unidades_ioc"] = round(b["unidades_ioc"] + float(u_ioc or 0), 2)

    serie = [buckets[k] for k in sorted(buckets.keys())]

    unid_tot_prods = sum(float(r[2] or 0) for r in top_rows)
    top_productos = [
        {
            "codigo": r[0],
            "nombre": r[1] or r[0],
            "total_unidades": float(r[2] or 0),
            "unidades_cb": float(r[3] or 0),
            "unidades_ioc": float(r[4] or 0),
            "ventas": int(r[5] or 0),
            "porcentaje": round((float(r[2] or 0) / unid_tot_prods) * 100, 1) if unid_tot_prods > 0 else 0.0,
        }
        for r in top_rows
    ]
    top_compradores_unid = [
        {
            "codigo": r[0],
            "nombre": r[1] or r[0],
            "compras": int(r[2] or 0),
            "compras_ioc": int(r[3] or 0),
            "unidades": float(r[4] or 0),
            "ultima_fecha": r[5] or "",
        }
        for r in soc_rows
    ]

    return JSONResponse(
        {
            "ok": True,
            "periodo": p_low,
            "granularidad": granularidad,
            "fecha_desde": fecha_desde,
            "fecha_hasta": fecha_hasta,
            "anios_disponibles": anios_disp,
            "filtro_producto": prod_base,
            "filtro_producto_nombre": prod_nombre,
            "filtro_socio": soc_cod,
            "filtro_socio_nombre": soc_nombre,
            "top_productos": top_productos,
            "top_compradores_unid": top_compradores_unid,
            "serie": serie,
            "detalle_cruce": detalle_cruce,
            "totales": {
                "ventas_total": int(tot_vi[0] or 0),
                "ventas_cb": int(tot_vi[1] or 0),
                "ventas_ioc": int(tot_vi[2] or 0),
                "socios_unicos": int(tot_vi[3] or 0),
                "productos_distintos": int(tot_vi[4] or 0),
                "unidades_total": float(tot_vi[5] or 0),
                "unidades_cb": float(tot_vi[6] or 0),
                "unidades_ioc": float(tot_vi[7] or 0),
            },
            "ms": int((time.monotonic() - t0) * 1000),
        },
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/stock/kardex/probe-ioc")
def stock_kardex_probe_ioc(request: Request):
    """Diagnóstico solo-lectura (solo loopback) para inspeccionar formularios y scripts de IOC en OBS6."""
    client_host = request.client.host if request.client else ""
    if client_host not in ("127.0.0.1", "::1", "localhost"):
        raise HTTPException(403, "Solo disponible en localhost.")
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "Iniciá sesión en DXN primero.")

    out: dict[str, Any] = {}
    with sess.lock:
        for inf in ("transaccionIoc", "iocDownload", "saldoIoc"):
            try:
                u, h = abrir_pagina_informe(sess, inf)
                scripts = "\n".join(re.findall(r"<script\b[^>]*>(.*?)</script>", h, re.IGNORECASE | re.DOTALL))
                all_inputs = _extraer_todos_inputs_html(h)
                out[inf] = {
                    "url": u,
                    "len": len(h),
                    "all_inputs": all_inputs,
                    "js_full": scripts,
                }
            except Exception as e:
                out[inf] = {"error": str(e)}
    return JSONResponse({"ok": True, "probe": out}, headers={"Cache-Control": "no-store"})


@app.get("/api/stock/kardex/index-estado")
def stock_kardex_index_estado():
    """Devuelve el progreso en vivo del indexador de recibos oficiales DXN."""
    return JSONResponse({"ok": True, **_obtener_estado_indexador()}, headers={"Cache-Control": "no-store"})


@app.post("/api/stock/kardex/indexar")
async def stock_kardex_iniciar_indexado(request: Request):
    """Inicia o reanuda la indexación de recibos oficiales (solo lectura) en segundo plano."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "Iniciá sesión en DXN (/) para indexar los recibos oficiales.")
    orden = "asc"
    try:
        body = await request.json()
        if str(body.get("orden") or "").lower() == "desc":
            orden = "desc"
    except Exception:
        pass
    st = _iniciar_indexador_recibos_async(sess, orden=orden, forzar=True)
    return JSONResponse({"ok": True, **st}, headers={"Cache-Control": "no-store"})


@app.get("/api/stock/kardex/{codigo}")
def stock_kardex_producto(codigo: str, request: Request, forzar: bool = False):
    """Histórico completo de stock de un producto desde el 1er pedido hasta hoy,
    con fechas y compradores reales desde recibos oficiales DXN, FIFO estricto por fecha
    y cuadre contra stock real DXN."""
    sess = obtener_sesion_existente(request)
    if not sess or not sess.authenticated:
        raise HTTPException(401, "Iniciá sesión en DXN (/) para consultar el histórico de stock y trazabilidad en vivo.")

    base = _normalizar_codigo_base(codigo)
    if not base:
        raise HTTPException(400, "Código de producto vacío.")

    # Auto-iniciar/reanudar indexación de recibos en segundo plano si aún quedan pendientes
    _iniciar_indexador_recibos_async(sess, orden="asc", forzar=forzar)

    t0 = time.monotonic()
    with sess.lock:
        ordenes_todas = _obtener_compras_historicas_cache(sess, forzar=forzar)
        balance_map, lotes_map = _obtener_balance_acumulado_cache(sess, forzar=forzar)

        # 1. Filtrar TODOS los pedidos de compra que contuvieron este producto (incluyendo lotes 251*)
        pedidos_prod: list[dict[str, Any]] = []
        nombre_prod = (balance_map.get(base) or {}).get("nombre") or base
        codigos_encontrados = set(lotes_map.get(base) or set())
        codigos_encontrados.add(base)

        for o in ordenes_todas:
            cant_en_orden = 0.0
            for it in o.get("items") or []:
                c_it = (it.get("codigo") or "").strip().upper()
                if _normalizar_codigo_base(c_it) == base:
                    cant_en_orden += parsear_numero(it.get("cantidad") or "0")
                    codigos_encontrados.add(c_it)
                    if it.get("nombre") and nombre_prod == base:
                        nombre_prod = it["nombre"].strip()
            if cant_en_orden > 0:
                pedidos_prod.append(
                    {
                        "numero": o.get("numero") or "",
                        "fecha": o.get("fecha") or "",
                        "fecha_iso": o.get("fecha_iso") or "",
                        "proveedor": o.get("proveedor") or "DXN Argentina SRL",
                        "cantidad_comprada": round(cant_en_orden, 2),
                        "notas": o.get("notas") or "",
                    }
                )

        pedidos_prod.sort(key=lambda p: (p["fecha_iso"], p["numero"]))
        primer_fecha_iso = pedidos_prod[0]["fecha_iso"] if pedidos_prod else "2025-01-01"
        bal = balance_map.get(base) or {
            "codigo": base,
            "nombre": nombre_prod,
            "apertura": 0.0,
            "recepcion": 0.0,
            "factura": 0.0,
            "cash_bill": 0.0,
            "recibo_cliente": 0.0,
            "ajuste": 0.0,
            "ioc": 0.0,
            "dsp": 0.0,
            "cierre": 0.0,
            "valor_inventario": 0.0,
        }

    # 2. Leer ventas REALES (fecha real, Nº Venta AR014-SC..., socio real) desde SQLite local o Supabase (Vercel)
    sb_ctx = _sb_ctx_desde_request(request)
    ventas_reales = _kardex_leer_ventas_producto_db(base, sb_ctx=sb_ctx)
    idx_estado = _obtener_estado_indexador()
    if IS_VERCEL and ventas_reales:
        idx_estado["indexados"] = len(ventas_reales)
        idx_estado["total"] = len(ventas_reales)
        idx_estado["pendientes"] = 0
        idx_estado["porcentaje"] = 100.0

    # 3. Asignación FIFO ESTRICTA POR FECHA:
    #    Un pedido de compra de fecha P SOLO puede abastecer ventas con fecha V >= P.
    #    Nunca se asigna una venta a un pedido posterior ni se inventan fechas.
    lotes_fifo: list[dict[str, Any]] = []
    if bal.get("apertura", 0) > 0:
        lotes_fifo.append(
            {
                "numero": "APERTURA-2025",
                "fecha": "01-01-2025",
                "fecha_iso": "2025-01-01",
                "proveedor": "Stock inicial / Apertura",
                "cantidad_comprada": round(bal["apertura"], 2),
                "cantidad_vendida": 0.0,
                "remanente": round(bal["apertura"], 2),
                "notas": "Stock existente al inicio del período",
                "asignaciones": [],
            }
        )
    for p in pedidos_prod:
        lotes_fifo.append(
            {
                **p,
                "cantidad_vendida": 0.0,
                "remanente": round(p["cantidad_comprada"], 2),
                "asignaciones": [],
            }
        )

    sin_lote: list[dict[str, Any]] = []
    for v in ventas_reales:
        restante = float(v["cantidad"])
        for lote in lotes_fifo:
            if restante <= 0.0001:
                break
            # Regla estricta: jamás imputar una venta a un pedido con fecha posterior a la venta
            if lote["fecha_iso"] and v["fecha_iso"] and lote["fecha_iso"] > v["fecha_iso"]:
                break
            if lote["remanente"] <= 0.0001:
                continue
            tomar = min(restante, lote["remanente"])
            lote["remanente"] = round(lote["remanente"] - tomar, 2)
            lote["cantidad_vendida"] = round(lote["cantidad_vendida"] + tomar, 2)
            lote["asignaciones"].append(
                {
                    "fecha": v["fecha_iso"],
                    "numero_transaccion": v["numero_transaccion"],
                    "codigo_socio": v["codigo_socio"],
                    "nombre_socio": v["nombre_socio"],
                    "cantidad": round(tomar, 2),
                    "tipo": v.get("tipo") or "venta",
                    "es_resumen_agregado": False,
                }
            )
            restante = round(restante - tomar, 2)
        if restante > 0.0001:
            sin_lote.append(
                {
                    "fecha": v["fecha_iso"],
                    "numero_transaccion": v["numero_transaccion"],
                    "codigo_socio": v["codigo_socio"],
                    "nombre_socio": v["nombre_socio"],
                    "cantidad": round(restante, 2),
                    "tipo": v.get("tipo") or "venta",
                    "es_resumen_agregado": False,
                }
            )

    if sin_lote:
        tot_sl = round(sum(x["cantidad"] for x in sin_lote), 2)
        lotes_fifo.append(
            {
                "numero": "SIN-PEDIDO-PREVIO",
                "fecha": "—",
                "fecha_iso": "0000-00-00",
                "proveedor": "Ventas sin pedido previo registrado",
                "cantidad_comprada": 0.0,
                "cantidad_vendida": tot_sl,
                "remanente": round(-tot_sl, 2),
                "notas": "Corresponde a stock anterior al pedido o ventas ocurridas antes de la recepción registrada",
                "asignaciones": sin_lote,
            }
        )

    # 4. Kardex cronológico unificado con saldo acumulado paso a paso (100% fechas reales)
    eventos: list[dict[str, Any]] = []
    for p in pedidos_prod:
        eventos.append(
            {
                "fecha_iso": p["fecha_iso"],
                "orden_tipo": 0,  # Compras primero si ocurren el mismo día
                "tipo": "compra",
                "referencia": p["numero"],
                "codigo_contraparte": "",
                "contraparte": p["proveedor"],
                "entrada": round(p["cantidad_comprada"], 2),
                "salida": 0.0,
                "es_resumen_agregado": False,
            }
        )
    for v in ventas_reales:
        eventos.append(
            {
                "fecha_iso": v["fecha_iso"],
                "orden_tipo": 1,
                "tipo": v.get("tipo") or "venta",
                "referencia": v["numero_transaccion"],
                "codigo_contraparte": v["codigo_socio"],
                "contraparte": v["nombre_socio"],
                "entrada": 0.0,
                "salida": round(v["cantidad"], 2),
                "es_resumen_agregado": False,
            }
        )
    eventos.sort(key=lambda e: (e["fecha_iso"], e["orden_tipo"], e["referencia"]))

    saldo = round(bal.get("apertura", 0.0), 2)
    movimientos: list[dict[str, Any]] = []
    if saldo != 0:
        movimientos.append(
            {
                "fecha_iso": "2025-01-01",
                "tipo": "apertura",
                "referencia": "APERTURA",
                "codigo_contraparte": "",
                "contraparte": "Stock inicial 2025",
                "entrada": saldo,
                "salida": 0.0,
                "saldo": saldo,
                "es_resumen_agregado": False,
            }
        )
    for e in eventos:
        saldo = round(saldo + e["entrada"] - e["salida"], 2)
        movimientos.append(
            {
                "fecha_iso": e["fecha_iso"],
                "tipo": e["tipo"],
                "referencia": e["referencia"],
                "codigo_contraparte": e["codigo_contraparte"],
                "contraparte": e["contraparte"],
                "entrada": e["entrada"],
                "salida": e["salida"],
                "saldo": saldo,
                "es_resumen_agregado": False,
            }
        )

    total_comprado = round(sum(p["cantidad_comprada"] for p in pedidos_prod), 2)
    vendido_indexado = round(sum(v["cantidad"] for v in ventas_reales if (v.get("tipo") or "venta") != "ioc"), 2)
    ioc_indexado = round(sum(v["cantidad"] for v in ventas_reales if v.get("tipo") == "ioc"), 2)
    total_detallado = round(vendido_indexado + ioc_indexado, 2)
    cash_bill_oficial = round(bal.get("cash_bill", 0.0), 2)
    otros_egresos = round(
        bal.get("ioc", 0.0)
        + bal.get("dsp", 0.0)
        + bal.get("factura", 0.0)
        + bal.get("recibo_cliente", 0.0)
        - bal.get("ajuste", 0.0),
        2,
    )
    # Cuadre oficial: Apertura + Compras (Pedidos) - Cash Bill DXN - IOC/Otros DXN vs Stock real DXN
    stock_teorico = round(
        bal.get("apertura", 0.0) + total_comprado - cash_bill_oficial - otros_egresos,
        2,
    )
    stock_actual = round(bal.get("cierre", 0.0), 2)
    diferencia = round(stock_actual - stock_teorico, 2)
    ms = int((time.monotonic() - t0) * 1000)

    return JSONResponse(
        {
            "ok": True,
            "codigo": base,
            "nombre": nombre_prod,
            "codigos_lote": sorted(codigos_encontrados),
            "primer_pedido_fecha": primer_fecha_iso,
            "solo_resumen_agregado": False,
            "index_estado": idx_estado,
            "conciliacion": {
                "apertura": round(bal.get("apertura", 0.0), 2),
                "total_comprado": total_comprado,
                "total_vendido": cash_bill_oficial,
                "vendido_indexado": vendido_indexado,
                "ioc_indexado": ioc_indexado,
                "total_detallado": total_detallado,
                "otros_egresos": otros_egresos,
                "stock_teorico": stock_teorico,
                "stock_actual_dxn": stock_actual,
                "diferencia": diferencia,
                "coincide": abs(diferencia) < 0.01,
                "balance_dxn": bal,
            },
            "lotes_fifo": lotes_fifo,
            "movimientos": movimientos,
            "cols_ventas_origen": ["Recibos Oficiales DXN (receipt.php)"],
            "ms": ms,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/importar/parsear-xlsx")
async def parsear_xlsx_endpoint(archivo: UploadFile = File(...)):
    raw = await archivo.read()
    if len(raw) > 15 * 1024 * 1024:
        raise HTTPException(400, "El archivo supera el límite de 15 MB.")
    try:
        filas = parsear_xlsx_bytes(raw)
    except zipfile.BadZipFile as e:
        raise HTTPException(400, "El archivo no es un .xlsx válido.") from e
    except Exception as e:
        raise HTTPException(400, f"No se pudo leer el archivo .xlsx: {e}") from e
    return JSONResponse({"ok": True, "filas": filas}, headers={"Cache-Control": "no-store"})


# =============================================================================
# FACTURACIÓN ELECTRÓNICA ARCA (EX AFIP — WSAA + WSFEv1 + AUTOGESTIÓN .CRT)
# =============================================================================
import arca_client as _arca


@app.get("/api/arca/estado")
def arca_estado():
    cfg = _arca.cargar_config_arca()
    c_prod = _arca.estado_certificado("prod")
    c_homo = _arca.estado_certificado("homo")
    c_act = c_homo if cfg["entorno"] == "homo" else c_prod
    return JSONResponse(
        {
            "ok": True,
            "entorno_servidor": "vercel" if IS_VERCEL else "local",
            "config": cfg,
            "certificado_activo": c_act,
            "certificado_prod": c_prod,
            "certificado_homo": c_homo,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.post("/api/arca/config")
async def arca_guardar_config(request: Request):
    try:
        body = await request.json()
        cfg = _arca.guardar_config_arca(body if isinstance(body, dict) else {})
        c_act = _arca.estado_certificado(cfg["entorno"])
        return JSONResponse({"ok": True, "config": cfg, "certificado_activo": c_act}, headers={"Cache-Control": "no-store"})
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:
        raise HTTPException(500, f"No se pudo guardar la configuración ARCA: {e}") from e


@app.post("/api/arca/csr")
async def arca_generar_csr(request: Request):
    forzar = False
    try:
        body = await request.json()
        forzar = bool(body.get("forzar_nueva_clave"))
    except Exception:
        pass
    try:
        pem, csr_path = _arca.generar_nuevo_csr(forzar_nueva_clave=forzar)
        cfg = _arca.cargar_config_arca()
        return JSONResponse(
            {
                "ok": True,
                "csr_pem": pem,
                "filename": f"pedido_arca_{cfg['cuit']}.csr",
                "ruta_local": str(csr_path),
                "certificado_activo": _arca.estado_certificado(cfg["entorno"]),
            },
            headers={"Cache-Control": "no-store"},
        )
    except Exception as e:
        raise HTTPException(400, str(e)) from e


@app.post("/api/arca/certificado")
async def arca_subir_certificado(request: Request):
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e
    cert_b64 = str(body.get("cert_b64") or "").strip()
    cert_txt = str(body.get("cert_text") or "").strip()
    key_b64 = str(body.get("key_b64") or "").strip()
    entorno = str(body.get("entorno") or "").strip() or None

    try:
        if cert_b64:
            cert_bytes = base64.b64decode(cert_b64)
        elif cert_txt:
            cert_bytes = cert_txt.encode("utf-8")
        else:
            raise ValueError("Seleccioná primero el archivo .crt descargado de ARCA.")
        key_bytes = base64.b64decode(key_b64) if key_b64 else None
        est = _arca.instalar_certificado_crt(cert_bytes, entorno=entorno, key_bytes=key_bytes)
        return JSONResponse({"ok": True, "certificado": est}, headers={"Cache-Control": "no-store"})
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:
        raise HTTPException(500, f"Error instalando certificado: {e}") from e


@app.post("/api/arca/probar")
async def arca_probar_conexion(request: Request):
    entorno = None
    try:
        body = await request.json()
        entorno = str(body.get("entorno") or "").strip() or None
    except Exception:
        pass
    try:
        res = _arca.probar_conexion_arca(entorno=entorno)
        return JSONResponse(res, headers={"Cache-Control": "no-store"})
    except Exception as e:
        raise HTTPException(400, str(e)) from e


@app.post("/api/arca/emitir")
async def arca_emitir_comprobante(request: Request):
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e
    try:
        fac = _arca.emitir_comprobante_arca(body if isinstance(body, dict) else {}, sb_ctx=_sb_ctx_desde_request(request))
        return JSONResponse(fac, headers={"Cache-Control": "no-store"})
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/arca/proximo-numero")
def arca_proximo_numero(cbte_tipo: int = 6, pto_vta: int | None = None, entorno: str | None = None):
    try:
        res = _arca.obtener_proximo_numero(cbte_tipo=cbte_tipo, pto_vta=pto_vta, entorno=entorno)
        return JSONResponse(res, headers={"Cache-Control": "no-store"})
    except Exception as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/arca/facturados-map")
def arca_facturados_map(request: Request):
    return JSONResponse({"ok": True, "facturados": _arca.mapa_ventas_facturadas(sb_ctx=_sb_ctx_desde_request(request))}, headers={"Cache-Control": "no-store"})


@app.get("/api/arca/facturas")
def arca_listar_facturas(request: Request, limit: int = 150):
    return JSONResponse({"ok": True, "facturas": _arca.listar_facturas_arca(limit=limit, sb_ctx=_sb_ctx_desde_request(request))}, headers={"Cache-Control": "no-store"})


@app.post("/api/arca/preview-html")
async def arca_preview_html(request: Request):
    """Genera una vista previa HTML A4 exacta de cómo se verá la factura con todas sus líneas ANTES de emitir a ARCA."""
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e
    cfg = _arca.cargar_config_arca()
    cbte_tipo = int(body.get("cbte_tipo") or (6 if cfg["condicion_iva"] == "RI" else 11))
    pv = int(body.get("pto_vta") or cfg["punto_venta"])
    cbte_nro = int(body.get("cbte_nro_estimado") or 0)
    if cbte_nro <= 0:
        try:
            prox = _arca.obtener_proximo_numero(cbte_tipo=cbte_tipo, pto_vta=pv, entorno=cfg["entorno"])
            cbte_nro = int(prox.get("proximo") or 1)
        except Exception:
            cbte_nro = 1
    items = body.get("items") or []
    imp_total = round(sum(float(i.get("cantidad", 1)) * float(i.get("precio_unitario", 0)) for i in items), 2)
    es_c = cbte_tipo in (11, 13)
    imp_neto = imp_total if es_c else round(imp_total / 1.21, 2)
    imp_iva = 0.0 if es_c else round(imp_total - imp_neto, 2)
    letra, tipo_nombre, _ = _arca.CBTE_TIPOS.get(cbte_tipo, ("B", "Factura B", "006"))
    fac_prev = {
        "entorno": cfg["entorno"],
        "fecha": str(body.get("fecha") or date.today().isoformat()),
        "pto_vta": pv,
        "cbte_tipo": cbte_tipo,
        "cbte_nro": cbte_nro,
        "numero_formateado": f"{pv:05d}-{cbte_nro:08d}",
        "letra": letra,
        "tipo_nombre": tipo_nombre,
        "cliente_nombre": str(body.get("cliente_nombre") or "Consumidor Final").strip() or "Consumidor Final",
        "doc_tipo": int(body.get("doc_tipo") or 99),
        "doc_nro": str(body.get("doc_nro") or "0"),
        "cond_iva_receptor": int(body.get("cond_iva_receptor") or (1 if cbte_tipo in (1, 3) else 5)),
        "items": items,
        "imp_neto": imp_neto,
        "imp_iva": imp_iva,
        "imp_total": imp_total,
        "cae": "PENDIENTE DE AUTORIZACIÓN ARCA",
        "cae_vto": "—",
        "qr_url": "",
        "observaciones": str(body.get("observaciones") or ""),
    }
    html_doc = _arca.construir_html_factura_legal(fac_prev, es_preview=True)
    return JSONResponse({"ok": True, "html": html_doc, "numero_estimado": fac_prev["numero_formateado"]}, headers={"Cache-Control": "no-store"})


@app.post("/api/arca/productos-cashbills")
async def arca_productos_cashbills(request: Request):
    """Agrupa los productos reales de un conjunto de Cash Bills (desde SQLite indexado / caché / DXN)
    cuadrando exactamente al centavo con el importe total real de los Cash Bills seleccionados."""
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e
    cbs = body.get("cashbills") or []
    precios_cat = {
        _normalizar_codigo_base(k): float(v or 0)
        for k, v in (body.get("precios_catalogo") or {}).items()
    }
    if not cbs:
        return JSONResponse({"ok": True, "items": [], "total_objetivo": 0.0, "total_agrupado": 0.0}, headers={"Cache-Control": "no-store"})

    numeros = [str(c.get("numero") or "").strip() for c in cbs if str(c.get("numero") or "").strip()]
    # Consultar SQLite local (PC) o Supabase kardex_venta_items_nube (Vercel) en 1 sola query
    por_cb: dict[str, list[dict[str, Any]]] = {}
    if numeros and KARDEX_DB_PATH.is_file():
        conn = _kardex_db_conn()
        try:
            placeholders = ",".join("?" for _ in numeros)
            rows = conn.execute(
                f"SELECT numero_transaccion, codigo_base, nombre_producto, cantidad FROM venta_items WHERE numero_transaccion IN ({placeholders})",
                numeros,
            ).fetchall()
            for r in rows:
                num_t = str(r[0])
                por_cb.setdefault(num_t, []).append(
                    {
                        "codigo": str(r[1] or "").strip().upper(),
                        "nombre": str(r[2] or "").strip(),
                        "cantidad": float(r[3] or 0),
                    }
                )
        finally:
            conn.close()
    elif numeros:
        sb_ctx = _sb_ctx_desde_request(request)
        in_list = ",".join(urllib.parse.quote(n, safe="-") for n in numeros[:200])
        sb_rows = _arca._sb_rest_arca(
            sb_ctx,
            "GET",
            f"kardex_venta_items_nube?select=numero_transaccion,codigo_base,nombre_producto,cantidad&numero_transaccion=in.({in_list})&limit=5000",
        )
        for r in sb_rows or []:
            num_t = str(r.get("numero_transaccion") or "")
            por_cb.setdefault(num_t, []).append(
                {
                    "codigo": str(r.get("codigo_base") or "").strip().upper(),
                    "nombre": str(r.get("nombre_producto") or "").strip(),
                    "cantidad": float(r.get("cantidad") or 0),
                }
            )

    # Si falta alguno muy nuevo de hoy y hay sesión DXN activa, leerlo rápido desde recibo oficial
    sess = obtener_sesion_existente(request)
    agrupado: dict[str, dict[str, Any]] = {}
    sin_desglose: list[dict[str, Any]] = []
    total_objetivo = 0.0

    for cb in cbs:
        num = str(cb.get("numero") or "").strip()
        imp_real = round(float(cb.get("importe") or 0), 2)
        total_objetivo = round(total_objetivo + imp_real, 2)
        if imp_real <= 0:
            continue

        # 1) Si vino cacheado desde Supabase datos_origen.resumen_venta.items con importes exactos
        cached_it = [
            it for it in (cb.get("items_cache") or [])
            if float(it.get("cantidad") or 0) > 0 and (float(it.get("total") or 0) > 0 or float(it.get("precio_unitario") or 0) > 0)
        ]
        lineas_cb: list[tuple[str, str, float, float]] = []  # (cod, nom, cant, peso_valor)

        if cached_it:
            for it in cached_it:
                cod = _normalizar_codigo_base(it.get("codigo") or "") or str(it.get("codigo") or "DXN").strip().upper()
                nom = str(it.get("nombre") or it.get("descripcion") or cod).strip()
                cant = float(it.get("cantidad") or 1)
                val = float(it.get("total") or 0) or (cant * float(it.get("precio_unitario") or 0))
                lineas_cb.append((cod, nom, cant, max(0.01, val)))
        else:
            it_sql = por_cb.get(num) or []
            if not it_sql and sess and sess.authenticated:
                try:
                    cookie_hdr = "; ".join(f"{c.name}={c.value}" for c in sess.cj)
                    tt = "15" if "-RS" in num.upper() else "4"
                    path = f"/obs/module/receipt.php?t={urllib.parse.quote(num)}&tt={tt}&b=Back"
                    ok, _, h_txt = _fetch_receipt_path_keepalive(cookie_hdr, path)
                    if ok and h_txt and num in h_txt:
                        parsed = _parsear_comprobante_venta_html(h_txt)
                        for cod_lote, cod_base, nom_p, cant_p in _extraer_items_kardex_desde_parsed(parsed):
                            it_sql.append({
                                "codigo": cod_base or _normalizar_codigo_base(cod_lote or ""),
                                "nombre": nom_p or "",
                                "cantidad": float(cant_p or 0),
                            })
                except Exception:
                    pass
            if it_sql:
                for it in it_sql:
                    cod = _normalizar_codigo_base(it["codigo"]) or it["codigo"]
                    nom = it["nombre"] or cod
                    cant = float(it["cantidad"] or 0)
                    if cant <= 0:
                        continue
                    p_ref = precios_cat.get(cod, 0.0)
                    peso = (cant * p_ref) if p_ref > 0 else cant
                    lineas_cb.append((cod, nom, cant, max(0.01, peso)))

        if not lineas_cb:
            sin_desglose.append({
                "codigo": num,
                "nombre": f"Cash Bill {num}",
                "cantidad": 1.0,
                "precio_unitario": imp_real,
            })
            continue

        # Escalar proporcionalmente para que las líneas de ESTE Cash Bill sumen exactamente imp_real
        suma_pesos = sum(x[3] for x in lineas_cb)
        asignado = 0.0
        for idx, (cod, nom, cant, peso) in enumerate(lineas_cb):
            if idx == len(lineas_cb) - 1:
                sub = round(imp_real - asignado, 2)
            else:
                sub = round(imp_real * (peso / suma_pesos), 2)
                asignado = round(asignado + sub, 2)
            if cod not in agrupado:
                agrupado[cod] = {"codigo": cod, "nombre": nom, "cantidad": 0.0, "subtotal": 0.0}
            agrupado[cod]["cantidad"] = round(agrupado[cod]["cantidad"] + cant, 2)
            agrupado[cod]["subtotal"] = round(agrupado[cod]["subtotal"] + sub, 2)

    items_out: list[dict[str, Any]] = []
    for prod in sorted(agrupado.values(), key=lambda x: -x["subtotal"]):
        cant = prod["cantidad"]
        pu = round(prod["subtotal"] / cant, 2) if cant > 0 else prod["subtotal"]
        items_out.append({
            "codigo": prod["codigo"],
            "nombre": prod["nombre"],
            "cantidad": cant,
            "precio_unitario": pu,
        })
    items_out.extend(sin_desglose)

    # Verificar cuadre exacto contra total_objetivo (por si hay ±$0.05 por redondeo de precio unitario * cant)
    total_calc = round(sum(round(i["cantidad"] * i["precio_unitario"], 2) for i in items_out), 2)
    diff = round(total_objetivo - total_calc, 2)
    if abs(diff) >= 0.01 and items_out:
        # Si hay algún ítem con cantidad == 1, absorber ahí los centavos de redondeo sin crear línea extra
        uno = next((i for i in items_out if abs(float(i["cantidad"]) - 1.0) < 0.001 and i["precio_unitario"] + diff > 0), None)
        if uno is not None:
            uno["precio_unitario"] = round(uno["precio_unitario"] + diff, 2)
        elif abs(diff) >= 0.05:
            items_out.append({
                "codigo": "AJUSTE",
                "nombre": "Ajuste redondeo consolidado Cash Bills",
                "cantidad": 1.0,
                "precio_unitario": diff,
            })
        total_calc = round(sum(round(i["cantidad"] * i["precio_unitario"], 2) for i in items_out), 2)

    return JSONResponse(
        {
            "ok": True,
            "items": items_out,
            "total_objetivo": total_objetivo,
            "total_agrupado": total_calc,
            "sin_desglose": len(sin_desglose),
        },
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/arca/facturas/{fac_id}/pdf")
def arca_factura_pdf(request: Request, fac_id: int, formato: str = "pdf"):
    fac = _arca.obtener_factura_por_id(fac_id, sb_ctx=_sb_ctx_desde_request(request))
    if not fac:
        raise HTTPException(404, "Factura no encontrada.")
    if formato == "html":
        return HTMLResponse(_arca.construir_html_factura_legal(fac, auto_print_bar=True), headers={"Cache-Control": "no-store"})
    html_doc = _arca.construir_html_factura_legal(fac)
    pdf_bytes = _html_a_pdf_bytes(html_doc)
    if not pdf_bytes:
        # En nube (Vercel, sin Chrome local): abrir factura legal A4 con botón Imprimir / Guardar PDF
        return HTMLResponse(_arca.construir_html_factura_legal(fac, auto_print_bar=True), headers={"Cache-Control": "no-store"})
    fname = f"Factura_{fac['letra']}_{fac['numero_formateado']}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{fname}"', "Cache-Control": "no-store"},
    )


# ===========================================================================
# CORREO GMAIL / SMTP: COMPRAS Y DEVOLUCIONES POR MAIL + PDF AUTOMÁTICO (fpdf2)
# ===========================================================================
import mail_client as _mail


@app.get("/api/mail/config")
def api_mail_config_get(request: Request):
    sb_ctx = _sb_ctx_desde_request(request)
    return JSONResponse({"ok": True, "config": _mail.config_mail_publica(sb_ctx)}, headers={"Cache-Control": "no-store"})


@app.post("/api/mail/config")
async def api_mail_config_post(request: Request):
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e
    try:
        cfg = _mail.guardar_config_mail(body if isinstance(body, dict) else {}, sb_ctx=_sb_ctx_desde_request(request))
        return JSONResponse({"ok": True, "config": cfg}, headers={"Cache-Control": "no-store"})
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:
        raise HTTPException(500, f"No se pudo guardar la configuración de correo: {e}") from e


@app.post("/api/mail/probar")
async def api_mail_probar(request: Request):
    sb_ctx = _sb_ctx_desde_request(request)
    cfg = _mail.cargar_config_mail_interna(sb_ctx)
    destino = str(cfg.get("smtp_user") or "").strip()
    try:
        body = await request.json()
        if isinstance(body, dict) and body.get("destino"):
            destino = str(body["destino"]).strip()
    except Exception:
        pass
    if not destino or "@" not in destino:
        raise HTTPException(400, "Guardá primero tu dirección de correo para enviar la prueba.")
    ahora_dmy = date.today().strftime("%d/%m/%Y")
    try:
        _mail.enviar_correo_smtp(
            cfg=cfg,
            para=destino,
            asunto=f"Prueba de conexión correo — Sistema DXN ({ahora_dmy})",
            texto_plano=(
                "¡Conexión exitosa!\n\n"
                "Tu cuenta de correo ya está conectada al Sistema DXN para enviar Compras y Devoluciones con PDF automático y adjuntos.\n\n"
                f"Remitente: {cfg.get('remitente_nombre') or 'Sistema DXN'}\n"
                f"Servidor SMTP: {cfg.get('smtp_host')}:{cfg.get('smtp_port')}"
            ),
            html_cuerpo=(
                "<div style='font-family:Segoe UI,Arial,sans-serif;padding:18px;border:1px solid #fed7aa;border-radius:12px;background:#fff7f2;max-width:520px;'>"
                "<h2 style='margin:0 0 8px;color:#c24515;'>¡Correo conectado correctamente!</h2>"
                "<p style='margin:0;color:#334155;font-size:13.5px;line-height:1.55;'>"
                "Tu cuenta ya puede enviar <strong>Órdenes de Compra</strong> y <strong>Devoluciones</strong> con PDF automático y adjuntos directo desde el Sistema DXN.</p>"
                "</div>"
            ),
        )
        return JSONResponse({"ok": True, "destino": destino, "mensaje": f"Mail de prueba enviado a {destino}. Revisá tu bandeja de entrada y Enviados."}, headers={"Cache-Control": "no-store"})
    except Exception as e:
        raise HTTPException(400, str(e)) from e


@app.post("/api/mail/preview-pdf")
async def api_mail_preview_pdf(request: Request):
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e
    sb_ctx = _sb_ctx_desde_request(request)
    cfg = _mail.cargar_config_mail_interna(sb_ctx)
    tipo = "devolucion" if str(body.get("tipo") or "").lower() == "devolucion" else "compra"
    ref = str(body.get("referencia") or (("DEV-" if tipo == "devolucion" else "OC-") + date.today().strftime("%Y%m%d"))).strip()
    items = body.get("items") or []
    if not items:
        raise HTTPException(400, "Agregá al menos un producto para generar el PDF.")
    pdf_bytes = _mail.generar_pdf_orden_o_devolucion(
        tipo=tipo,
        referencia=ref,
        fecha_dmy=date.today().strftime("%d/%m/%Y"),
        items=items,
        remitente_nombre=str(cfg.get("remitente_nombre") or "Centro de Servicio DXN 610034508"),
        firma_texto=str(cfg.get("firma_texto") or ""),
        medio_pago=str(body.get("medio_pago") or ""),
        orden_relacionada=str(body.get("orden_relacionada") or ""),
        motivo=str(body.get("motivo") or ""),
        observaciones=str(body.get("observaciones") or ""),
        adjuntos_nombres=list(body.get("adjuntos_nombres") or []),
        datos_orden_dxn=body.get("datos_orden_dxn") if isinstance(body.get("datos_orden_dxn"), dict) else None,
    )
    fname = f"{'Devolucion' if tipo == 'devolucion' else 'Orden_Compra'}_{re.sub(r'[^A-Za-z0-9._-]', '_', ref)}.pdf"
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'inline; filename="{fname}"', "Cache-Control": "no-store"},
    )


@app.post("/api/mail/enviar")
async def api_mail_enviar(request: Request):
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(400, "JSON inválido.") from e
    sb_ctx = _sb_ctx_desde_request(request)
    cfg = _mail.cargar_config_mail_interna(sb_ctx)

    tipo = "devolucion" if str(body.get("tipo") or "").lower() == "devolucion" else "compra"
    para = str(body.get("para") or (cfg.get("email_devoluciones") if tipo == "devolucion" else (cfg.get("email_compras") or "sales.arg@dxn2u.com")) or "").strip()
    cc = str(body.get("cc") if body.get("cc") is not None else (cfg.get("email_cc") or "")).strip()
    items = body.get("items") or []
    if not items:
        raise HTTPException(400, "Agregá al menos un producto antes de enviar el correo.")
    if not para or "@" not in para:
        raise HTTPException(400, "Ingresá el correo destino de DXN en 'Para' (o configuralo en Configurar Gmail).")

    hoy_dmy = date.today().strftime("%d/%m/%Y")
    ref = str(body.get("referencia") or f"{'DEV' if tipo == 'devolucion' else 'OC'}-{date.today().strftime('%Y%m%d')}-{secrets.token_hex(2).upper()}").strip()
    asunto = str(body.get("asunto") or (
        f"Solicitud de Devolución {ref} — Centro DXN 610034508 ({hoy_dmy})"
        if tipo == "devolucion"
        else f"Orden de Compra {ref} — Centro DXN 610034508 ({hoy_dmy})"
    )).strip()
    medio_pago = str(body.get("medio_pago") or "").strip()
    orden_rel = str(body.get("orden_relacionada") or "").strip()
    motivo = str(body.get("motivo") or "").strip()
    obs = str(body.get("observaciones") or "").strip()
    cuerpo_intro = str(body.get("cuerpo_intro") or "").strip()
    adjuntar_pdf = bool(body.get("adjuntar_pdf", True))
    enviado_por_nom = str(body.get("enviado_por_nombre") or "").strip()

    adjuntos_smtp: list[tuple[str, bytes, str]] = []
    adjuntos_nombres: list[str] = []

    for adj in body.get("adjuntos") or []:
        if not isinstance(adj, dict):
            continue
        b64_s = str(adj.get("b64") or "").strip()
        nom = str(adj.get("nombre") or "adjunto").strip()
        mime = str(adj.get("mime") or "").strip()
        if not b64_s:
            continue
        try:
            raw_b = base64.b64decode(b64_s)
        except Exception as e:
            raise HTTPException(400, f"No se pudo leer el archivo adjunto '{nom}'.") from e
        adjuntos_smtp.append((nom, raw_b, mime))
        adjuntos_nombres.append(nom)

    if adjuntar_pdf:
        pdf_bytes = _mail.generar_pdf_orden_o_devolucion(
            tipo=tipo,
            referencia=ref,
            fecha_dmy=hoy_dmy,
            items=items,
            remitente_nombre=str(cfg.get("remitente_nombre") or "Centro de Servicio DXN 610034508"),
            firma_texto=str(cfg.get("firma_texto") or ""),
            medio_pago=medio_pago,
            orden_relacionada=orden_rel,
            motivo=motivo,
            observaciones=obs,
            adjuntos_nombres=adjuntos_nombres,
            datos_orden_dxn=body.get("datos_orden_dxn") if isinstance(body.get("datos_orden_dxn"), dict) else None,
        )
        pdf_name = f"{'Devolucion' if tipo == 'devolucion' else 'Orden_Compra'}_{re.sub(r'[^A-Za-z0-9._-]', '_', ref)}.pdf"
        adjuntos_smtp.insert(0, (pdf_name, pdf_bytes, "application/pdf"))
        adjuntos_nombres.insert(0, pdf_name)

    html_cuerpo, texto_plano = _mail.construir_email_html_y_texto(
        tipo=tipo,
        referencia=ref,
        fecha_dmy=hoy_dmy,
        items=items,
        cuerpo_intro=cuerpo_intro,
        medio_pago=medio_pago,
        orden_relacionada=orden_rel,
        motivo=motivo,
        observaciones=obs,
        firma_texto=str(cfg.get("firma_texto") or ""),
    )

    tot_u = round(sum(float(i.get("cantidad") or 0) for i in items), 2)
    tot_pv = round(sum(float(i.get("cantidad") or 0) * float(i.get("pv_unitario") or 0) for i in items), 2)
    tot_est = round(sum(float(i.get("cantidad") or 0) * float(i.get("precio_unitario") or 0) for i in items), 2)

    try:
        _mail.enviar_correo_smtp(
            cfg=cfg,
            para=para,
            cc=cc,
            asunto=asunto,
            texto_plano=texto_plano,
            html_cuerpo=html_cuerpo,
            adjuntos=adjuntos_smtp,
        )
    except Exception as e:
        _arca._sb_rest_arca(
            sb_ctx,
            "POST",
            "mail_envios",
            {
                "tipo": tipo,
                "referencia": ref,
                "para": para,
                "cc": cc,
                "asunto": asunto,
                "cuerpo_texto": texto_plano[:4000],
                "orden_relacionada": orden_rel,
                "motivo": motivo,
                "items_json": items,
                "adjuntos_nombres": adjuntos_nombres,
                "total_unidades": tot_u,
                "total_pv": tot_pv,
                "total_estimado": tot_est,
                "estado": "error",
                "error_detalle": str(e)[:500],
                "enviado_por_nombre": enviado_por_nom,
            },
            prefer="return=minimal",
        )
        raise HTTPException(400, str(e)) from e

    _arca._sb_rest_arca(
        sb_ctx,
        "POST",
        "mail_envios",
        {
            "tipo": tipo,
            "referencia": ref,
            "para": para,
            "cc": cc,
            "asunto": asunto,
            "cuerpo_texto": texto_plano[:4000],
            "orden_relacionada": orden_rel,
            "motivo": motivo,
            "items_json": items,
            "adjuntos_nombres": adjuntos_nombres,
            "total_unidades": tot_u,
            "total_pv": tot_pv,
            "total_estimado": tot_est,
            "estado": "enviado",
            "error_detalle": "",
            "enviado_por_nombre": enviado_por_nom,
        },
        prefer="return=minimal",
    )

    return JSONResponse(
        {
            "ok": True,
            "referencia": ref,
            "para": para,
            "asunto": asunto,
            "adjuntos": adjuntos_nombres,
        },
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/mail/historial")
def api_mail_historial(request: Request, limit: int = 80):
    rows = _mail.listar_historial_mails(sb_ctx=_sb_ctx_desde_request(request), limit=limit)
    return JSONResponse({"ok": True, "envios": rows}, headers={"Cache-Control": "no-store"})
