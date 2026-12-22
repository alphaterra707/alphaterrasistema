"""Cliente oficial ARCA (ex AFIP) WSAA + WSFEv1 para Sistema DXN.

Características:
- 100% autogestionable desde el panel web (generación de CSR de renovación sin cortar
  la facturación vigente, carga directa de archivo .crt con validación criptográfica
  contra la clave privada, alerta de vencimiento y prueba de conexión solo-lectura).
- Nunca guarda claves ni certificados en Git (todo vive en arca_certs/ excluida en .gitignore).
- Soporta Responsable Inscripto (Factura A/B, NC A/B con IVA 21%) y Monotributo (Factura C, NC C).
- Incluye CondicionIVAReceptorId (RG 5616) y código QR oficial obligatorio (RG 4892).
"""

from __future__ import annotations

import base64
import datetime as dt
import io
import json
import os
import re
import urllib.parse
import sqlite3
import ssl
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any

import qrcode
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.serialization import pkcs7
from cryptography.x509.oid import NameOID

BASE_DIR = Path(__file__).resolve().parent
IS_VERCEL = bool(os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV"))
CERTS_DIR = (Path("/tmp/dxn_arca_certs") if IS_VERCEL else (BASE_DIR / "arca_certs"))
CONFIG_PATH = CERTS_DIR / "config_arca.json"
KEY_ACTIVE_PATH = CERTS_DIR / "arca_privada.key"
KEY_PENDING_PATH = CERTS_DIR / "arca_privada_pendiente.key"
CSR_PATH = CERTS_DIR / "pedido_arca.csr"
FACTURAS_DB_PATH = (Path("/tmp/dxn_arca_facturas.sqlite") if IS_VERCEL else (BASE_DIR / "arca_facturas.sqlite"))

WSAA_URLS = {
    "prod": "https://wsaa.afip.gov.ar/ws/services/LoginCms",
    "homo": "https://wsaahomo.afip.gov.ar/ws/services/LoginCms",
}
WSFE_URLS = {
    "prod": "https://servicios1.afip.gov.ar/wsfev1/service.asmx",
    "homo": "https://wswhomo.afip.gov.ar/wsfev1/service.asmx",
}

CBTE_TIPOS = {
    1: ("A", "Factura A", "001"),
    3: ("A", "Nota de Crédito A", "003"),
    6: ("B", "Factura B", "006"),
    8: ("B", "Nota de Crédito B", "008"),
    11: ("C", "Factura C", "011"),
    13: ("C", "Nota de Crédito C", "013"),
}

COND_IVA_LABELS = {
    1: "IVA Responsable Inscripto",
    4: "IVA Sujeto Exento",
    5: "Consumidor Final",
    6: "Responsable Monotributo",
}

DEFAULT_CONFIG: dict[str, Any] = {
    "cuit": "20269885549",
    "razon_social": "Daniel Roberto Ruiz",
    "condicion_iva": "RI",  # "RI" | "MONOTRIBUTO"
    "punto_venta": 5,
    "domicilio": "SALTA 707 - SAN SALVADOR DE JUJUY",
    "ingresos_brutos": "",
    "inicio_actividades": "",
    "entorno": "prod",  # "prod" | "homo"
    "alias": "SistemaDXN",
}


def _ssl_context_arca() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    try:
        ctx.set_ciphers("DEFAULT@SECLEVEL=1")
    except Exception:
        pass
    return ctx


def _limpiar_digitos(val: Any) -> str:
    return re.sub(r"\D+", "", str(val or ""))


def _fmt_cuit(cuit: str) -> str:
    d = _limpiar_digitos(cuit)
    if len(d) == 11:
        return f"{d[:2]}-{d[2:10]}-{d[10:]}"
    return d


def _decodificar_env_pem(val: str) -> bytes:
    t = (val or "").strip()
    if not t:
        return b""
    if "-----BEGIN " in t:
        return t.replace("\\n", "\n").encode("utf-8")
    return base64.b64decode(re.sub(r"\s+", "", t))


def _hidratar_desde_env() -> None:
    """En Vercel (o cuando se configuran variables privadas), hidrata cert/key/config desde env a CERTS_DIR."""
    CERTS_DIR.mkdir(parents=True, exist_ok=True)
    cfg_env = (os.environ.get("ARCA_CONFIG_JSON") or "").strip()
    if cfg_env and not CONFIG_PATH.is_file():
        try:
            parsed = json.loads(cfg_env)
            if isinstance(parsed, dict):
                CONFIG_PATH.write_text(json.dumps(parsed, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        except Exception:
            pass
    key_env = (os.environ.get("ARCA_KEY_PROD_B64") or os.environ.get("ARCA_KEY_B64") or "").strip()
    if key_env and not KEY_ACTIVE_PATH.is_file():
        try:
            raw_k = _decodificar_env_pem(key_env)
            if raw_k:
                KEY_ACTIVE_PATH.write_bytes(raw_k)
        except Exception:
            pass
    for env_key, fname in (
        ("ARCA_CERT_PROD_B64", "arca_prod.crt"),
        ("ARCA_CERT_HOMO_B64", "arca_homo.crt"),
    ):
        c_env = (os.environ.get(env_key) or "").strip()
        dst = CERTS_DIR / fname
        if c_env and not dst.is_file():
            try:
                raw_c = _decodificar_env_pem(c_env)
                if raw_c:
                    dst.write_bytes(raw_c)
            except Exception:
                pass


def _asegurar_dir() -> None:
    _hidratar_desde_env()


def _sb_rest_arca(
    sb_ctx: dict[str, str] | None,
    method: str,
    path: str,
    body: Any = None,
    prefer: str = "",
) -> Any | None:
    """Llamada REST ligera a Supabase usando el JWT del usuario logueado (respeta RLS 100%, nunca service_role)."""
    if not sb_ctx:
        return None
    url = (sb_ctx.get("url") or "").strip().rstrip("/")
    apikey = (sb_ctx.get("apikey") or "").strip()
    token = (sb_ctx.get("token") or "").strip()
    if not url or not apikey or not token:
        return None
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {
        "apikey": apikey,
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    if prefer:
        headers["Prefer"] = prefer
    req = urllib.request.Request(f"{url}/rest/v1/{path.lstrip('/')}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            raw = r.read().decode("utf-8", errors="replace").strip()
            return json.loads(raw) if raw else []
    except Exception:
        return None


def cargar_config_arca() -> dict[str, Any]:
    _asegurar_dir()
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.is_file():
        try:
            raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg.update(raw)
        except Exception:
            pass
    cfg["cuit"] = _limpiar_digitos(cfg.get("cuit") or DEFAULT_CONFIG["cuit"])
    cfg["entorno"] = "homo" if str(cfg.get("entorno")).lower() == "homo" else "prod"
    cfg["condicion_iva"] = "MONOTRIBUTO" if str(cfg.get("condicion_iva")).upper() == "MONOTRIBUTO" else "RI"
    try:
        cfg["punto_venta"] = max(1, int(cfg.get("punto_venta") or 5))
    except Exception:
        cfg["punto_venta"] = 5
    return cfg


def guardar_config_arca(data: dict[str, Any]) -> dict[str, Any]:
    cfg = cargar_config_arca()
    for campo in ("razon_social", "domicilio", "ingresos_brutos", "inicio_actividades", "alias"):
        if campo in data and data[campo] is not None:
            cfg[campo] = str(data[campo]).strip()
    if "cuit" in data and data["cuit"]:
        cuit_limpio = _limpiar_digitos(data["cuit"])
        if len(cuit_limpio) != 11:
            raise ValueError("El CUIT debe tener exactamente 11 dígitos.")
        cfg["cuit"] = cuit_limpio
    if "punto_venta" in data and data["punto_venta"] is not None:
        pv = int(data["punto_venta"])
        if pv < 1 or pv > 99999:
            raise ValueError("El Punto de Venta debe estar entre 1 y 99999.")
        cfg["punto_venta"] = pv
    if "entorno" in data:
        cfg["entorno"] = "homo" if str(data["entorno"]).lower() == "homo" else "prod"
    if "condicion_iva" in data:
        cfg["condicion_iva"] = "MONOTRIBUTO" if str(data["condicion_iva"]).upper() == "MONOTRIBUTO" else "RI"
    _asegurar_dir()
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return cfg


def _cert_path(entorno: str) -> Path:
    return CERTS_DIR / ("arca_homo.crt" if entorno == "homo" else "arca_prod.crt")


def _ta_path(entorno: str) -> Path:
    return CERTS_DIR / ("ta_homo.json" if entorno == "homo" else "ta_prod.json")


def _cargar_certificado_bytes(raw: bytes) -> x509.Certificate:
    txt = raw.strip()
    if b"-----BEGIN CERTIFICATE-----" in txt:
        return x509.load_pem_x509_certificate(txt)
    return x509.load_der_x509_certificate(txt)


def _pub_coincide(cert: x509.Certificate, key_path: Path) -> bool:
    if not key_path.is_file():
        return False
    try:
        key = serialization.load_pem_private_key(key_path.read_bytes(), password=None)
        return cert.public_key().public_numbers() == key.public_key().public_numbers()
    except Exception:
        return False


def estado_certificado(entorno: str | None = None) -> dict[str, Any]:
    cfg = cargar_config_arca()
    env = entorno or cfg["entorno"]
    cp = _cert_path(env)
    info: dict[str, Any] = {
        "entorno": env,
        "tiene_clave_privada": KEY_ACTIVE_PATH.is_file(),
        "tiene_clave_pendiente": KEY_PENDING_PATH.is_file(),
        "tiene_csr": CSR_PATH.is_file(),
        "tiene_certificado": cp.is_file(),
        "estado": "faltante",  # "vigente" | "por_vencer" | "vencido" | "invalido" | "faltante"
        "dias_restantes": None,
        "valido_desde": None,
        "valido_hasta": None,
        "subject": "",
        "issuer": "",
        "coincide_clave": False,
        "mensaje": "Todavía no se cargó el certificado (.crt) de ARCA para este entorno.",
    }
    if not cp.is_file():
        return info
    try:
        cert = _cargar_certificado_bytes(cp.read_bytes())
        ahora = dt.datetime.now(dt.timezone.utc)
        desde = getattr(cert, "not_valid_before_utc", None) or cert.not_valid_before.replace(tzinfo=dt.timezone.utc)
        hasta = getattr(cert, "not_valid_after_utc", None) or cert.not_valid_after.replace(tzinfo=dt.timezone.utc)
        dias = (hasta - ahora).days
        coincide = _pub_coincide(cert, KEY_ACTIVE_PATH)
        info.update(
            {
                "valido_desde": desde.astimezone().strftime("%d/%m/%Y"),
                "valido_hasta": hasta.astimezone().strftime("%d/%m/%Y"),
                "dias_restantes": dias,
                "subject": cert.subject.rfc4514_string(),
                "issuer": cert.issuer.rfc4514_string(),
                "coincide_clave": coincide,
            }
        )
        if not coincide:
            info["estado"] = "invalido"
            info["mensaje"] = "El certificado cargado no coincide con la clave privada actual."
        elif dias < 0:
            info["estado"] = "vencido"
            info["mensaje"] = f"Certificado VENCIDO el {info['valido_hasta']}. Generá un nuevo pedido (.csr) y subí el nuevo .crt desde ARCA."
        elif dias <= 60:
            info["estado"] = "por_vencer"
            info["mensaje"] = f"Atención: el certificado vence en {dias} día(s) ({info['valido_hasta']}). Ya podés renovarlo sin cortar la facturación."
        else:
            info["estado"] = "vigente"
            info["mensaje"] = f"Certificado vigente hasta el {info['valido_hasta']} ({dias} días restantes)."
        return info
    except Exception as e:
        info["estado"] = "invalido"
        info["mensaje"] = f"No se pudo leer el certificado: {e}"
        return info


def generar_nuevo_csr(forzar_nueva_clave: bool = False) -> tuple[str, Path]:
    """Genera el pedido (.csr) para ARCA.

    Si ya existe un certificado vigente y se pide renovación (forzar_nueva_clave=True),
    guarda la clave nueva en arca_privada_pendiente.key para NO interrumpir la facturación
    actual hasta que el usuario suba el nuevo .crt descargado de ARCA.
    """
    _asegurar_dir()
    cfg = cargar_config_arca()
    cuit = _limpiar_digitos(cfg["cuit"])
    if len(cuit) != 11:
        raise ValueError("Configurá primero un CUIT válido de 11 dígitos.")
    razon = cfg.get("razon_social") or "Sistema DXN"
    alias = re.sub(r"[^A-Za-z0-9_-]", "", cfg.get("alias") or "SistemaDXN") or "SistemaDXN"

    hay_cert_activo = _cert_path(cfg["entorno"]).is_file()
    if KEY_ACTIVE_PATH.is_file() and not forzar_nueva_clave:
        key = serialization.load_pem_private_key(KEY_ACTIVE_PATH.read_bytes(), password=None)
    else:
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        destino_key = KEY_PENDING_PATH if (hay_cert_activo and KEY_ACTIVE_PATH.is_file()) else KEY_ACTIVE_PATH
        destino_key.write_bytes(
            key.private_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PrivateFormat.TraditionalOpenSSL,
                encryption_algorithm=serialization.NoEncryption(),
            )
        )

    csr = (
        x509.CertificateSigningRequestBuilder()
        .subject_name(
            x509.Name(
                [
                    x509.NameAttribute(NameOID.COUNTRY_NAME, "AR"),
                    x509.NameAttribute(NameOID.ORGANIZATION_NAME, razon),
                    x509.NameAttribute(NameOID.COMMON_NAME, alias),
                    x509.NameAttribute(NameOID.SERIAL_NUMBER, f"CUIT {cuit}"),
                ]
            )
        )
        .sign(key, hashes.SHA256())
    )
    pem = csr.public_bytes(serialization.Encoding.PEM).decode("utf-8")
    CSR_PATH.write_text(pem, encoding="utf-8")
    return pem, CSR_PATH


def instalar_certificado_crt(
    cert_bytes: bytes,
    entorno: str | None = None,
    key_bytes: bytes | None = None,
) -> dict[str, Any]:
    """Valida e instala un certificado (.crt) subido desde el navegador.

    Si coincide con la clave pendiente (renovación), la promueve automáticamente a clave activa
    y limpia el caché del Token WSAA para usar el nuevo certificado de inmediato.
    """
    _asegurar_dir()
    cfg = cargar_config_arca()
    env = entorno or cfg["entorno"]
    if not cert_bytes or not cert_bytes.strip():
        raise ValueError("El archivo de certificado está vacío.")

    try:
        cert = _cargar_certificado_bytes(cert_bytes)
    except Exception as e:
        raise ValueError(f"El archivo no es un certificado digital (.crt/.pem) válido: {e}") from e

    # Si el usuario también subió una clave privada opcional, validarla primero
    if key_bytes and key_bytes.strip():
        try:
            k_ext = serialization.load_pem_private_key(key_bytes, password=None)
        except Exception as e:
            raise ValueError(f"La clave privada (.key) no es válida: {e}") from e
        if cert.public_key().public_numbers() != k_ext.public_key().public_numbers():
            raise ValueError("La clave privada subida no corresponde a ese certificado (.crt).")
        KEY_ACTIVE_PATH.write_bytes(
            k_ext.private_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PrivateFormat.TraditionalOpenSSL,
                encryption_algorithm=serialization.NoEncryption(),
            )
        )
    else:
        if _pub_coincide(cert, KEY_PENDING_PATH):
            KEY_ACTIVE_PATH.write_bytes(KEY_PENDING_PATH.read_bytes())
            KEY_PENDING_PATH.unlink(missing_ok=True)
        elif not _pub_coincide(cert, KEY_ACTIVE_PATH):
            raise ValueError(
                "Este certificado (.crt) no coincide con el pedido (.csr) generado en esta PC. "
                "Asegurate de subir el certificado descargado desde ARCA para el último pedido (.csr) generado aquí "
                "(o adjuntá también su archivo .key original)."
            )

    pem_norm = cert.public_bytes(serialization.Encoding.PEM)
    _cert_path(env).write_bytes(pem_norm)
    # Limpiar token viejo para forzar autenticación limpia con el nuevo certificado
    _ta_path(env).unlink(missing_ok=True)
    return estado_certificado(env)


# =============================================================================
# WSAA (LoginCms — Autenticación oficial con Token + Sign)
# =============================================================================


def _obtener_hora_arca_utc(entorno: str) -> dt.datetime:
    """Lee el reloj oficial desde el header HTTP Date de ARCA (fallback a reloj local)."""
    try:
        req = urllib.request.Request(WSAA_URLS[entorno] + "?WSDL", method="HEAD")
        with urllib.request.urlopen(req, context=_ssl_context_arca(), timeout=8) as r:
            d_hdr = r.headers.get("Date")
            if d_hdr:
                parsed = parsedate_to_datetime(d_hdr)
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=dt.timezone.utc)
                return parsed.astimezone(dt.timezone.utc)
    except Exception:
        pass
    return dt.datetime.now(dt.timezone.utc)


def _construir_y_firmar_tra(entorno: str, service: str = "wsfe") -> str:
    cp = _cert_path(entorno)
    if not cp.is_file() or not KEY_ACTIVE_PATH.is_file():
        raise RuntimeError("Falta cargar el certificado (.crt) o la clave privada de ARCA en Configuración ARCA.")

    cert = _cargar_certificado_bytes(cp.read_bytes())
    key = serialization.load_pem_private_key(KEY_ACTIVE_PATH.read_bytes(), password=None)

    ahora = _obtener_hora_arca_utc(entorno)
    gen = (ahora - dt.timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    exp = (ahora + dt.timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
    uid = int(ahora.timestamp())

    tra_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<loginTicketRequest version="1.0">'
        "<header>"
        f"<uniqueId>{uid}</uniqueId>"
        f"<generationTime>{gen}</generationTime>"
        f"<expirationTime>{exp}</expirationTime>"
        "</header>"
        f"<service>{service}</service>"
        "</loginTicketRequest>"
    ).encode("utf-8")

    cms_der = (
        pkcs7.PKCS7SignatureBuilder()
        .set_data(tra_xml)
        .add_signer(cert, key, hashes.SHA256())
        .sign(serialization.Encoding.DER, [pkcs7.PKCS7Options.Binary])
    )
    return base64.b64encode(cms_der).decode("ascii")


def _soap_post(url: str, xml_body: str, soap_action: str = "") -> str:
    req = urllib.request.Request(
        url,
        data=xml_body.encode("utf-8"),
        headers={
            "Content-Type": "text/xml; charset=utf-8",
            "SOAPAction": soap_action,
            "User-Agent": "SistemaDXN-ARCA/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, context=_ssl_context_arca(), timeout=25) as r:
            return r.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace") if e.fp else ""
        # Extraer faultstring SOAP si viene de ARCA
        m = re.search(r"<faultstring[^>]*>(.*?)</faultstring>", body, re.S | re.I)
        if m:
            raise RuntimeError(f"ARCA respondió: {m.group(1).strip()}") from e
        raise RuntimeError(f"Error HTTP {e.code} conectando con ARCA: {body[:300]}") from e


def obtener_ticket_acceso(entorno: str | None = None, forzar: bool = False) -> dict[str, str]:
    cfg = cargar_config_arca()
    env = entorno or cfg["entorno"]
    tp = _ta_path(env)

    if not forzar and tp.is_file():
        try:
            saved = json.loads(tp.read_text(encoding="utf-8"))
            exp_iso = saved.get("expiration")
            if exp_iso and saved.get("token") and saved.get("sign"):
                exp_dt = dt.datetime.fromisoformat(exp_iso.replace("Z", "+00:00"))
                if exp_dt > dt.datetime.now(dt.timezone.utc) + dt.timedelta(minutes=15):
                    return {"token": saved["token"], "sign": saved["sign"], "expiration": exp_iso}
        except Exception:
            pass

    cms_b64 = _construir_y_firmar_tra(env, service="wsfe")
    soap_req = f"""<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov">
  <soapenv:Header/>
  <soapenv:Body>
    <wsaa:loginCms>
      <wsaa:in0>{cms_b64}</wsaa:in0>
    </wsaa:loginCms>
  </soapenv:Body>
</soapenv:Envelope>"""

    resp_xml = _soap_post(WSAA_URLS[env], soap_req, soap_action="")
    root = ET.fromstring(resp_xml)
    ret_el = None
    for el in root.iter():
        if el.tag.endswith("loginCmsReturn"):
            ret_el = el
            break
    if ret_el is None or not ret_el.text:
        raise RuntimeError("ARCA WSAA no devolvió el Ticket de Acceso (loginCmsReturn).")

    ta_root = ET.fromstring(ret_el.text.strip())
    token = (ta_root.findtext(".//token") or "").strip()
    sign = (ta_root.findtext(".//sign") or "").strip()
    expiration = (ta_root.findtext(".//expirationTime") or "").strip()
    if not token or not sign:
        raise RuntimeError("El Ticket de Acceso de ARCA vino incompleto.")

    _asegurar_dir()
    tp.write_text(
        json.dumps({"token": token, "sign": sign, "expiration": expiration}, indent=2),
        encoding="utf-8",
    )
    return {"token": token, "sign": sign, "expiration": expiration}


# =============================================================================
# WSFEv1 (Consultas solo lectura + Emisión FECAESolicitar)
# =============================================================================


def _wsfe_call(entorno: str, metodo: str, body_inner_xml: str) -> ET.Element:
    cfg = cargar_config_arca()
    ta = obtener_ticket_acceso(entorno)
    cuit = _limpiar_digitos(cfg["cuit"])
    envelope = f"""<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="http://ar.gov.afip.dif.FEV1/">
  <soapenv:Header/>
  <soapenv:Body>
    <ar:{metodo}>
      <ar:Auth>
        <ar:Token>{ta["token"]}</ar:Token>
        <ar:Sign>{ta["sign"]}</ar:Sign>
        <ar:Cuit>{cuit}</ar:Cuit>
      </ar:Auth>
      {body_inner_xml}
    </ar:{metodo}>
  </soapenv:Body>
</soapenv:Envelope>"""
    resp = _soap_post(WSFE_URLS[entorno], envelope, soap_action=f"http://ar.gov.afip.dif.FEV1/{metodo}")
    return ET.fromstring(resp)


def _extraer_errores_wsfe(root: ET.Element) -> list[str]:
    errs: list[str] = []
    for tag in ("Err", "Obs"):
        for node in root.iter():
            if node.tag.endswith(tag):
                code = ""
                msg = ""
                for ch in node:
                    if ch.tag.endswith("Code") and ch.text:
                        code = ch.text.strip()
                    elif ch.tag.endswith("Msg") and ch.text:
                        msg = ch.text.strip()
                if msg:
                    errs.append(f"[{code}] {msg}" if code else msg)
    return errs


def consultar_puntos_venta(entorno: str | None = None) -> list[dict[str, Any]]:
    cfg = cargar_config_arca()
    env = entorno or cfg["entorno"]
    root = _wsfe_call(env, "FEParamGetPtosVenta", "")
    puntos: list[dict[str, Any]] = []
    for node in root.iter():
        if node.tag.endswith("PtoVenta"):
            item: dict[str, Any] = {}
            for ch in node:
                k = ch.tag.split("}")[-1]
                item[k] = (ch.text or "").strip()
            if item.get("Nro"):
                puntos.append(
                    {
                        "numero": int(item["Nro"]),
                        "emision_tipo": item.get("EmisionTipo", ""),
                        "bloqueado": item.get("Bloqueado", "N"),
                        "fecha_baja": item.get("FchBaja", ""),
                    }
                )
    return puntos


def consultar_ultimo_autorizado(pto_vta: int, cbte_tipo: int, entorno: str | None = None) -> int:
    cfg = cargar_config_arca()
    env = entorno or cfg["entorno"]
    body = f"<ar:PtoVta>{int(pto_vta)}</ar:PtoVta><ar:CbteTipo>{int(cbte_tipo)}</ar:CbteTipo>"
    root = _wsfe_call(env, "FECompUltimoAutorizado", body)
    errs = _extraer_errores_wsfe(root)
    if errs:
        raise RuntimeError("; ".join(errs))
    for node in root.iter():
        if node.tag.endswith("CbteNro") and node.text:
            return int(node.text.strip())
    return 0


def obtener_proximo_numero(cbte_tipo: int, pto_vta: int | None = None, entorno: str | None = None) -> dict[str, Any]:
    cfg = cargar_config_arca()
    env = entorno or cfg["entorno"]
    pv = int(pto_vta or cfg["punto_venta"])
    ct = int(cbte_tipo)
    if ct not in CBTE_TIPOS:
        raise ValueError(f"Tipo de comprobante inválido: {ct}")
    ultimo = consultar_ultimo_autorizado(pv, ct, env)
    proximo = ultimo + 1
    letra, tipo_nombre, cod_txt = CBTE_TIPOS[ct]
    return {
        "ok": True,
        "entorno": env,
        "pto_vta": pv,
        "cbte_tipo": ct,
        "letra": letra,
        "tipo_nombre": tipo_nombre,
        "codigo": cod_txt,
        "ultimo": ultimo,
        "proximo": proximo,
        "proximo_formateado": f"{pv:05d}-{proximo:08d}",
    }


def probar_conexion_arca(entorno: str | None = None) -> dict[str, Any]:
    """Prueba 100% solo lectura: WSAA + Puntos de Venta habilitados + Último comprobante."""
    cfg = cargar_config_arca()
    env = entorno or cfg["entorno"]
    cert_info = estado_certificado(env)
    if cert_info["estado"] in ("faltante", "invalido", "vencido"):
        raise RuntimeError(cert_info["mensaje"])

    ta = obtener_ticket_acceso(env, forzar=True)
    puntos = consultar_puntos_venta(env)
    pv = int(cfg["punto_venta"])
    ultimos: dict[str, Any] = {}
    tipos_probar = [1, 6] if cfg["condicion_iva"] == "RI" else [11]
    for ct in tipos_probar:
        try:
            ultimos[CBTE_TIPOS[ct][1]] = consultar_ultimo_autorizado(pv, ct, env)
        except Exception as e:
            ultimos[CBTE_TIPOS[ct][1]] = f"Aviso: {e}"

    pv_ok = any(p["numero"] == pv and p.get("bloqueado") != "S" and str(p.get("fecha_baja") or "").strip().upper() in ("", "NULL") for p in puntos)
    return {
        "ok": True,
        "entorno": env,
        "cuit": _fmt_cuit(cfg["cuit"]),
        "token_vence": ta.get("expiration", ""),
        "punto_venta_configurado": pv,
        "punto_venta_habilitado_ws": pv_ok,
        "puntos_venta_ws": puntos,
        "ultimos_comprobantes": ultimos,
        "certificado": cert_info,
    }


# =============================================================================
# SQLITE LOCAL DE FACTURAS EMITIDAS + QR OFICIAL RG 4892 + HTML PDF LEGAL
# =============================================================================


def _facturas_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(FACTURAS_DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS facturas_arca (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entorno TEXT NOT NULL,
          fecha TEXT NOT NULL,
          pto_vta INTEGER NOT NULL,
          cbte_tipo INTEGER NOT NULL,
          cbte_nro INTEGER NOT NULL,
          letra TEXT NOT NULL,
          tipo_nombre TEXT NOT NULL,
          cliente_nombre TEXT NOT NULL,
          doc_tipo INTEGER NOT NULL,
          doc_nro TEXT NOT NULL,
          cond_iva_receptor INTEGER NOT NULL,
          items_json TEXT NOT NULL,
          imp_neto REAL NOT NULL,
          imp_iva REAL NOT NULL,
          imp_total REAL NOT NULL,
          cae TEXT NOT NULL,
          cae_vto TEXT NOT NULL,
          qr_url TEXT NOT NULL,
          venta_dxn_num TEXT DEFAULT '',
          whatsapp TEXT DEFAULT '',
          observaciones TEXT DEFAULT '',
          creado_en TEXT NOT NULL
        )
        """
    )
    conn.commit()
    return conn


def construir_qr_arca_url(
    cuit: str,
    fecha_iso: str,
    pto_vta: int,
    cbte_tipo: int,
    cbte_nro: int,
    importe: float,
    doc_tipo: int,
    doc_nro: int,
    cae: str,
) -> str:
    payload = {
        "ver": 1,
        "fecha": fecha_iso,
        "cuit": int(_limpiar_digitos(cuit)),
        "ptoVta": int(pto_vta),
        "tipoCmp": int(cbte_tipo),
        "nroCmp": int(cbte_nro),
        "importe": round(float(importe), 2),
        "moneda": "PES",
        "ctz": 1,
        "tipoDocRec": int(doc_tipo),
        "nroDocRec": int(doc_nro),
        "tipoCodAut": "E",
        "codAut": int(_limpiar_digitos(cae)),
    }
    b64 = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")
    return f"https://www.afip.gob.ar/fe/qr/?p={b64}"


def generar_qr_png_data_uri(url: str) -> str:
    qr = qrcode.QRCode(version=None, error_correction=qrcode.constants.ERROR_CORRECT_M, box_size=5, border=2)
    qr.add_data(url)
    qr.make(fit=True)
    img = qr.make_image(fill_color="#111111", back_color="#ffffff")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def emitir_comprobante_arca(payload: dict[str, Any], sb_ctx: dict[str, str] | None = None) -> dict[str, Any]:
    """Emite una Factura (A/B/C) o Nota de Crédito (A/B/C) real en ARCA WSFEv1."""
    cfg = cargar_config_arca()
    env = str(payload.get("entorno") or cfg["entorno"]).lower()
    env = "homo" if env == "homo" else "prod"
    pv = int(payload.get("pto_vta") or cfg["punto_venta"])
    cbte_tipo = int(payload.get("cbte_tipo") or (6 if cfg["condicion_iva"] == "RI" else 11))
    if cbte_tipo not in CBTE_TIPOS:
        raise ValueError(f"Tipo de comprobante no soportado: {cbte_tipo}")

    items = payload.get("items") or []
    if not items:
        raise ValueError("Agregá al menos un producto o concepto a facturar.")

    imp_total = round(sum(float(i.get("cantidad", 1)) * float(i.get("precio_unitario", 0)) for i in items), 2)
    if imp_total <= 0:
        raise ValueError("El importe total a facturar debe ser mayor a $ 0.")

    doc_tipo = int(payload.get("doc_tipo") or 99)  # 99 CF, 96 DNI, 80 CUIT
    doc_nro_str = _limpiar_digitos(payload.get("doc_nro") or "0")
    doc_nro = int(doc_nro_str) if doc_nro_str else 0
    if doc_tipo in (80, 96) and doc_nro == 0:
        raise ValueError("Ingresá el número de DNI o CUIT del cliente.")
    if doc_tipo == 99:
        doc_nro = 0

    cond_iva_rec = int(payload.get("cond_iva_receptor") or (1 if cbte_tipo in (1, 3) else 5))
    if cbte_tipo in (1, 3) and doc_tipo != 80:
        raise ValueError("Para emitir Factura A / Nota de Crédito A el cliente debe tener CUIT (tipo 80).")

    fecha_iso = str(payload.get("fecha") or "").strip()
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", fecha_iso):
        fecha_iso = dt.datetime.now().strftime("%Y-%m-%d")
    cbte_fch = fecha_iso.replace("-", "")

    # Cálculo de Neto e IVA (21% para Factura A/B; sin IVA para Factura C)
    es_factura_c = cbte_tipo in (11, 13)
    if es_factura_c:
        imp_neto = imp_total
        imp_iva = 0.0
        iva_xml = ""
    else:
        imp_neto = round(imp_total / 1.21, 2)
        imp_iva = round(imp_total - imp_neto, 2)
        iva_xml = f"""
        <ar:Iva>
          <ar:AlicIva>
            <ar:Id>5</ar:Id>
            <ar:BaseImp>{imp_neto:.2f}</ar:BaseImp>
            <ar:Importe>{imp_iva:.2f}</ar:Importe>
          </ar:AlicIva>
        </ar:Iva>"""

    # Comprobante asociado obligatorio para Notas de Crédito (3, 8, 13)
    asoc_xml = ""
    if cbte_tipo in (3, 8, 13):
        asoc_tipo = int(payload.get("cbte_asoc_tipo") or (1 if cbte_tipo == 3 else 6 if cbte_tipo == 8 else 11))
        asoc_pv = int(payload.get("cbte_asoc_pv") or pv)
        asoc_nro = int(payload.get("cbte_asoc_nro") or 0)
        if asoc_nro <= 0:
            raise ValueError("Para emitir una Nota de Crédito indicá el número de la factura original asociada.")
        asoc_xml = f"""
        <ar:CbtesAsoc>
          <ar:CbteAsoc>
            <ar:Tipo>{asoc_tipo}</ar:Tipo>
            <ar:PtoVta>{asoc_pv}</ar:PtoVta>
            <ar:Nro>{asoc_nro}</ar:Nro>
          </ar:CbteAsoc>
        </ar:CbtesAsoc>"""

    ultimo = consultar_ultimo_autorizado(pv, cbte_tipo, env)
    nuevo_nro = ultimo + 1

    body = f"""
      <ar:FeCAEReq>
        <ar:FeCabReq>
          <ar:CantReg>1</ar:CantReg>
          <ar:PtoVta>{pv}</ar:PtoVta>
          <ar:CbteTipo>{cbte_tipo}</ar:CbteTipo>
        </ar:FeCabReq>
        <ar:FeDetReq>
          <ar:FECAEDetRequest>
            <ar:Concepto>1</ar:Concepto>
            <ar:DocTipo>{doc_tipo}</ar:DocTipo>
            <ar:DocNro>{doc_nro}</ar:DocNro>
            <ar:CbteDesde>{nuevo_nro}</ar:CbteDesde>
            <ar:CbteHasta>{nuevo_nro}</ar:CbteHasta>
            <ar:CbteFch>{cbte_fch}</ar:CbteFch>
            <ar:ImpTotal>{imp_total:.2f}</ar:ImpTotal>
            <ar:ImpTotConc>0.00</ar:ImpTotConc>
            <ar:ImpNeto>{imp_neto:.2f}</ar:ImpNeto>
            <ar:ImpOpEx>0.00</ar:ImpOpEx>
            <ar:ImpTrib>0.00</ar:ImpTrib>
            <ar:ImpIVA>{imp_iva:.2f}</ar:ImpIVA>
            <ar:MonId>PES</ar:MonId>
            <ar:MonCotiz>1</ar:MonCotiz>
            <ar:CondicionIVAReceptorId>{cond_iva_rec}</ar:CondicionIVAReceptorId>
            {asoc_xml}
            {iva_xml}
          </ar:FECAEDetRequest>
        </ar:FeDetReq>
      </ar:FeCAEReq>"""

    root = _wsfe_call(env, "FECAESolicitar", body)
    resultado = ""
    cae = ""
    cae_vto = ""
    for node in root.iter():
        tag = node.tag.split("}")[-1]
        if tag == "Resultado" and node.text and not resultado:
            resultado = node.text.strip()
        elif tag == "CAE" and node.text:
            cae = node.text.strip()
        elif tag == "CAEFchVto" and node.text:
            cae_vto = node.text.strip()

    errs = _extraer_errores_wsfe(root)
    if resultado != "A" or not cae:
        detalle = " | ".join(errs) if errs else "ARCA rechazó el comprobante sin detalle."
        raise RuntimeError(f"ARCA no autorizó el comprobante: {detalle}")

    qr_url = construir_qr_arca_url(cfg["cuit"], fecha_iso, pv, cbte_tipo, nuevo_nro, imp_total, doc_tipo, doc_nro, cae)
    letra, tipo_nombre, _ = CBTE_TIPOS[cbte_tipo]
    cliente_nombre = str(payload.get("cliente_nombre") or "Consumidor Final").strip() or "Consumidor Final"
    cae_vto_iso = f"{cae_vto[:4]}-{cae_vto[4:6]}-{cae_vto[6:8]}" if len(cae_vto) == 8 else cae_vto

    creado_en = dt.datetime.now().isoformat(timespec="seconds")
    venta_dxn_str = str(payload.get("venta_dxn_num") or "")
    wa_str = str(payload.get("whatsapp") or "")
    obs_str = str(payload.get("observaciones") or "")

    # 1. Guardar primero en Supabase (persistencia en la nube para Vercel y multi-PC)
    sb_id = None
    sb_row = {
        "entorno": env,
        "fecha": fecha_iso,
        "pto_vta": pv,
        "cbte_tipo": cbte_tipo,
        "cbte_nro": nuevo_nro,
        "letra": letra,
        "tipo_nombre": tipo_nombre,
        "cliente_nombre": cliente_nombre,
        "doc_tipo": doc_tipo,
        "doc_nro": str(doc_nro),
        "cond_iva_receptor": cond_iva_rec,
        "items_json": items,
        "imp_neto": imp_neto,
        "imp_iva": imp_iva,
        "imp_total": imp_total,
        "cae": cae,
        "cae_vto": cae_vto_iso,
        "qr_url": qr_url,
        "venta_dxn_num": venta_dxn_str,
        "whatsapp": wa_str,
        "observaciones": obs_str,
    }
    sb_res = _sb_rest_arca(sb_ctx, "POST", "arca_facturas?on_conflict=entorno,pto_vta,cbte_tipo,cbte_nro", sb_row, prefer="return=representation,resolution=merge-duplicates")
    if isinstance(sb_res, list) and sb_res and isinstance(sb_res[0], dict) and sb_res[0].get("id"):
        sb_id = int(sb_res[0]["id"])

    # 2. Guardar también en SQLite local como respaldo rápido
    fac_id = sb_id
    try:
        conn = _facturas_conn()
        try:
            cur = conn.execute(
                """
                INSERT INTO facturas_arca (
                  entorno, fecha, pto_vta, cbte_tipo, cbte_nro, letra, tipo_nombre,
                  cliente_nombre, doc_tipo, doc_nro, cond_iva_receptor, items_json,
                  imp_neto, imp_iva, imp_total, cae, cae_vto, qr_url,
                  venta_dxn_num, whatsapp, observaciones, creado_en
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    env, fecha_iso, pv, cbte_tipo, nuevo_nro, letra, tipo_nombre,
                    cliente_nombre, doc_tipo, str(doc_nro), cond_iva_rec,
                    json.dumps(items, ensure_ascii=False),
                    imp_neto, imp_iva, imp_total, cae, cae_vto_iso, qr_url,
                    venta_dxn_str, wa_str, obs_str, creado_en,
                ),
            )
            conn.commit()
            if fac_id is None:
                fac_id = cur.lastrowid
        finally:
            conn.close()
    except Exception:
        pass

    return {
        "ok": True,
        "id": fac_id,
        "entorno": env,
        "fecha": fecha_iso,
        "pto_vta": pv,
        "cbte_tipo": cbte_tipo,
        "cbte_nro": nuevo_nro,
        "numero_formateado": f"{pv:05d}-{nuevo_nro:08d}",
        "letra": letra,
        "tipo_nombre": tipo_nombre,
        "cliente_nombre": cliente_nombre,
        "doc_tipo": doc_tipo,
        "doc_nro": str(doc_nro),
        "cond_iva_receptor": cond_iva_rec,
        "imp_neto": imp_neto,
        "imp_iva": imp_iva,
        "imp_total": imp_total,
        "cae": cae,
        "cae_vto": cae_vto_iso,
        "qr_url": qr_url,
        "observaciones_arca": errs,
        "items": items,
    }


def _normalizar_fila_factura(d: dict[str, Any]) -> dict[str, Any]:
    d = dict(d)
    d["numero_formateado"] = f"{int(d['pto_vta']):05d}-{int(d['cbte_nro']):08d}"
    raw_items = d.get("items_json")
    if isinstance(raw_items, list):
        d["items"] = raw_items
    else:
        try:
            d["items"] = json.loads(raw_items or "[]")
        except Exception:
            d["items"] = []
    return d


def listar_facturas_arca(limit: int = 150, sb_ctx: dict[str, str] | None = None) -> list[dict[str, Any]]:
    sb_rows = _sb_rest_arca(sb_ctx, "GET", f"arca_facturas?select=*&order=fecha.desc,id.desc&limit={int(limit)}")
    if isinstance(sb_rows, list) and (sb_rows or IS_VERCEL):
        return [_normalizar_fila_factura(r) for r in sb_rows]
    conn = _facturas_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM facturas_arca ORDER BY fecha DESC, id DESC LIMIT ?",
            (int(limit),),
        ).fetchall()
        return [_normalizar_fila_factura(dict(r)) for r in rows]
    finally:
        conn.close()


def mapa_ventas_facturadas(sb_ctx: dict[str, str] | None = None) -> dict[str, dict[str, Any]]:
    """Devuelve un diccionario {numero_venta_dxn: {factura_id, numero_formateado, letra, cae, fecha}}."""
    rows_src = None
    sb_rows = _sb_rest_arca(
        sb_ctx,
        "GET",
        "arca_facturas?select=id,pto_vta,cbte_nro,letra,tipo_nombre,cae,fecha,entorno,venta_dxn_num&venta_dxn_num=neq.&order=id.desc&limit=1000",
    )
    if isinstance(sb_rows, list) and (sb_rows or IS_VERCEL):
        rows_src = sb_rows
    else:
        conn = _facturas_conn()
        try:
            rows_src = [
                dict(r)
                for r in conn.execute(
                    "SELECT id, pto_vta, cbte_nro, letra, tipo_nombre, cae, fecha, entorno, venta_dxn_num FROM facturas_arca WHERE venta_dxn_num IS NOT NULL AND venta_dxn_num != '' ORDER BY id DESC"
                ).fetchall()
            ]
        finally:
            conn.close()

    out: dict[str, dict[str, Any]] = {}
    for r in rows_src or []:
        nums = [x.strip() for x in str(r.get("venta_dxn_num") or "").split(",") if x.strip()]
        info = {
            "id": r["id"],
            "numero_formateado": f"{int(r['pto_vta']):05d}-{int(r['cbte_nro']):08d}",
            "letra": r["letra"],
            "tipo_nombre": r["tipo_nombre"],
            "cae": r["cae"],
            "fecha": r["fecha"],
            "entorno": r["entorno"],
        }
        for n in nums:
            if n not in out:
                out[n] = info
    return out


def obtener_factura_por_id(fac_id: int, sb_ctx: dict[str, str] | None = None) -> dict[str, Any] | None:
    sb_rows = _sb_rest_arca(sb_ctx, "GET", f"arca_facturas?select=*&id=eq.{int(fac_id)}&limit=1")
    if isinstance(sb_rows, list) and sb_rows:
        return _normalizar_fila_factura(sb_rows[0])
    conn = _facturas_conn()
    try:
        row = conn.execute("SELECT * FROM facturas_arca WHERE id = ?", (int(fac_id),)).fetchone()
        if not row:
            return None
        return _normalizar_fila_factura(dict(row))
    finally:
        conn.close()


def _fmt_fecha_dmy(iso: str) -> str:
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", str(iso or ""))
    return f"{m.group(3)}/{m.group(2)}/{m.group(1)}" if m else str(iso or "—")


def _fmt_ars(v: float) -> str:
    s = f"{float(v or 0):,.2f}"
    return "$ " + s.replace(",", "X").replace(".", ",").replace("X", ".")


def _esc(s: Any) -> str:
    return (
        str(s or "")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def construir_html_factura_legal(fac: dict[str, Any], es_preview: bool = False, auto_print_bar: bool = False) -> str:
    cfg = cargar_config_arca()
    letra, tipo_nombre, cod_txt = CBTE_TIPOS.get(int(fac["cbte_tipo"]), (fac.get("letra", "B"), "Factura", "006"))
    qr_uri = generar_qr_png_data_uri(fac["qr_url"]) if fac.get("qr_url") else ""
    es_a = int(fac["cbte_tipo"]) in (1, 3)
    cond_emisor = "Responsable Monotributo" if cfg["condicion_iva"] == "MONOTRIBUTO" else "IVA Responsable Inscripto"
    cond_rec = COND_IVA_LABELS.get(int(fac.get("cond_iva_receptor") or 5), "Consumidor Final")
    doc_lbl = "CUIT" if int(fac["doc_tipo"]) == 80 else "DNI" if int(fac["doc_tipo"]) == 96 else "Consumidor Final"
    doc_val = _fmt_cuit(fac["doc_nro"]) if int(fac["doc_tipo"]) == 80 else (fac["doc_nro"] if int(fac["doc_tipo"]) == 96 else "—")
    if es_preview:
        banner_homo = (
            '<div style="background:#fff3ec;color:#c24515;border:1.5px solid #ff7c2e;padding:8px 14px;text-align:center;font-weight:700;font-size:12.5px;margin-bottom:10px;border-radius:8px;">'
            'VISTA PREVIA DE PRUEBA — TODAVÍA NO EMITIDA EN ARCA (SIN VALIDEZ FISCAL)</div>'
        )
    elif fac.get("entorno") == "homo":
        banner_homo = (
            '<div style="background:#fef3c7;color:#92400e;border:1px solid #f59e0b;padding:6px 12px;text-align:center;font-weight:700;font-size:12px;margin-bottom:10px;border-radius:6px;">'
            'COMPROBANTE DE PRUEBA (HOMOLOGACIÓN ARCA — SIN VALIDEZ FISCAL)</div>'
        )
    else:
        banner_homo = ""
    qr_img_html = (
        f'<img src="{qr_uri}" alt="Código QR ARCA" width="108" height="108" style="border:1px solid #ddd;border-radius:4px;">'
        if qr_uri
        else '<div style="width:108px;height:108px;border:1.5px dashed #cbd5e1;border-radius:6px;display:grid;place-items:center;text-align:center;font-size:10px;color:#64748b;padding:6px;box-sizing:border-box;">QR oficial ARCA<br>(se genera al emitir)</div>'
    )

    filas_html = []
    for it in fac.get("items") or []:
        cant = float(it.get("cantidad", 1))
        pu = float(it.get("precio_unitario", 0))
        sub = round(cant * pu, 2)
        if es_a:
            pu_m = round(pu / 1.21, 2)
            sub_m = round(sub / 1.21, 2)
        else:
            pu_m = pu
            sub_m = sub
        nom = _esc(it.get("nombre") or it.get("descripcion") or it.get("codigo") or "Producto")
        cod = _esc(it.get("codigo") or "")
        filas_html.append(
            f"<tr><td>{cod}</td><td>{nom}</td>"
            f"<td class='num'>{cant:g}</td>"
            f"<td class='num'>{_fmt_ars(pu_m)}</td>"
            f"<td class='num'><strong>{_fmt_ars(sub_m)}</strong></td></tr>"
        )

    tot_iva_html = (
        f"<div class='tot-row'><span>Importe Neto Gravado</span><span>{_fmt_ars(fac['imp_neto'])}</span></div>"
        f"<div class='tot-row'><span>IVA 21%</span><span>{_fmt_ars(fac['imp_iva'])}</span></div>"
        if es_a
        else ""
    )

    return f"""<!doctype html>
<html lang="es-AR"><head><meta charset="utf-8"><title>{_esc(tipo_nombre)} {_esc(fac['numero_formateado'])}</title>
<style>
  @page {{ size: A4; margin: 12mm; }}
  body {{ font-family: "Segoe UI", Arial, sans-serif; color: #182026; margin: 0; padding: {("16px" if es_preview else "0")}; font-size: 12px; }}
  .marco {{ border: 1.5px solid #222; border-radius: 6px; overflow: hidden; }}
  .orig {{ text-align: center; font-weight: 800; letter-spacing: .16em; padding: 5px; border-bottom: 1.5px solid #222; font-size: 12px; background: #f8f9fa; }}
  .cab {{ display: grid; grid-template-columns: 1fr 74px 1fr; border-bottom: 1.5px solid #222; }}
  .cab-l, .cab-r {{ padding: 14px 16px; line-height: 1.55; }}
  .cab-c {{ border-left: 1.5px solid #222; border-right: 1.5px solid #222; display: flex; flex-direction: column; align-items: center; justify-content: center; background: #fafafa; }}
  .letra {{ font-size: 36px; font-weight: 900; line-height: 1; }}
  .cod {{ font-size: 10px; font-weight: 700; margin-top: 3px; }}
  .cli {{ padding: 11px 16px; border-bottom: 1.5px solid #222; background: #fcfcfd; display: grid; grid-template-columns: 1fr 1fr; gap: 6px 16px; }}
  table {{ width: 100%; border-collapse: collapse; }}
  th {{ background: #f1f3f5; padding: 8px 10px; text-align: left; font-size: 11px; border-bottom: 1.5px solid #222; text-transform: uppercase; }}
  td {{ padding: 8px 10px; border-bottom: 1px solid #e5e7eb; }}
  .num {{ text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }}
  .tot-box {{ padding: 12px 16px; display: flex; justify-content: flex-end; border-top: 1.5px solid #222; }}
  .tot-inner {{ min-width: 280px; }}
  .tot-row {{ display: flex; justify-content: space-between; padding: 3px 0; }}
  .tot-final {{ font-size: 16px; font-weight: 800; border-top: 1.5px solid #222; margin-top: 6px; padding-top: 6px; }}
  .pie {{ display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 12px 16px; border-top: 1.5px solid #222; background: #fafafa; }}
  .cae {{ text-align: right; line-height: 1.6; font-size: 12.5px; }}
  @media print {{ .no-print-bar {{ display: none !important; }} body {{ padding: 0 !important; }} }}
  .no-print-bar {{ display: flex; justify-content: space-between; align-items: center; gap: 10px; background: #fff6f1; border: 1px solid #ffd4bc; padding: 10px 14px; border-radius: 10px; margin-bottom: 14px; }}
  .no-print-bar button {{ background: #ff631e; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; font-weight: 700; cursor: pointer; font-size: 12.5px; }}
</style></head><body>
  {('<div class="no-print-bar"><span style="font-weight:700;color:#c24515;">Comprobante oficial ARCA listo para imprimir o guardar como PDF</span><button type="button" onclick="window.print()">Imprimir / Guardar PDF</button></div>' if auto_print_bar else '')}
  {banner_homo}
  <div class="marco">
    <div class="orig">ORIGINAL</div>
    <div class="cab">
      <div class="cab-l">
        <div style="font-size:17px;font-weight:800;margin-bottom:4px;">{_esc(cfg['razon_social'])}</div>
        <div><strong>Domicilio:</strong> {_esc(cfg['domicilio'] or '—')}</div>
        <div><strong>Condición frente al IVA:</strong> {_esc(cond_emisor)}</div>
      </div>
      <div class="cab-c">
        <div class="letra">{_esc(letra)}</div>
        <div class="cod">COD. {_esc(cod_txt)}</div>
      </div>
      <div class="cab-r">
        <div style="font-size:16px;font-weight:800;margin-bottom:4px;">{_esc(tipo_nombre.upper())}</div>
        <div><strong>Punto de Venta:</strong> {int(fac['pto_vta']):05d} &nbsp;&nbsp; <strong>Comp. Nro:</strong> {int(fac['cbte_nro']):08d}</div>
        <div><strong>Fecha de Emisión:</strong> {_fmt_fecha_dmy(fac['fecha'])}</div>
        <div><strong>CUIT:</strong> {_fmt_cuit(cfg['cuit'])}</div>
        {f"<div><strong>Ingresos Brutos:</strong> {_esc(cfg['ingresos_brutos'])}</div>" if cfg.get('ingresos_brutos') else ""}
        {f"<div><strong>Inicio de Actividades:</strong> {_esc(cfg['inicio_actividades'])}</div>" if cfg.get('inicio_actividades') else ""}
      </div>
    </div>

    <div class="cli">
      <div><strong>Apellido y Nombre / Razón Social:</strong> {_esc(fac['cliente_nombre'])}</div>
      <div><strong>{_esc(doc_lbl)}:</strong> {_esc(doc_val)}</div>
      <div><strong>Condición frente al IVA:</strong> {_esc(cond_rec)}</div>
      <div><strong>Condición de venta:</strong> Contado / Transferencia</div>
      {f"<div style='grid-column:1/-1;'><strong>Observaciones:</strong> {_esc(fac['observaciones'])}</div>" if fac.get('observaciones') else ""}
    </div>

    <table>
      <thead>
        <tr><th style="width:90px;">Código</th><th>Producto / Servicio</th><th class="num" style="width:70px;">Cant.</th><th class="num" style="width:120px;">Precio Unit.</th><th class="num" style="width:130px;">Subtotal</th></tr>
      </thead>
      <tbody>{''.join(filas_html)}</tbody>
    </table>

    <div class="tot-box">
      <div class="tot-inner">
        {tot_iva_html}
        <div class="tot-row tot-final"><span>Importe Total</span><span>{_fmt_ars(fac['imp_total'])}</span></div>
      </div>
    </div>

    <div class="pie">
      <div style="display:flex;align-items:center;gap:12px;">
        {qr_img_html}
        <div style="font-size:10.5px;color:#444;max-width:260px;line-height:1.45;">
          <strong>Comprobante Autorizado por ARCA</strong><br>
          Esta Agencia no se responsabiliza por los datos ingresados en el detalle de la operación.
        </div>
      </div>
      <div class="cae">
        <div><strong>CAE N°:</strong> {_esc(fac['cae'])}</div>
        <div><strong>Fecha de Vto. de CAE:</strong> {_fmt_fecha_dmy(fac['cae_vto'])}</div>
      </div>
    </div>
  </div>
</body></html>"""
