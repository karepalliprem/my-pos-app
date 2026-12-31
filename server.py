"""
Local Network Restaurant POS Server.

Security & Privacy guarantees:
- Binds to 0.0.0.0:3000 so laptops, phones, and tablets on the same local Wi-Fi can access it.
- Restricts access strictly to loopback and private local-network (LAN/Wi-Fi) IPs and origins.
- Zero external network calls, zero telemetry, zero cloud dependencies.
- Strict Content-Security-Policy preventing any external resource loading.
- AES-256-GCM + Argon2id encrypted disk storage via EncryptedVault.
- Starts locked on every launch; stays unlocked until manually locked or server stops.
"""

from __future__ import annotations

import base64
import csv
import io
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import socket
import sys
import threading
import time
import uuid
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, unquote, urlparse

from backup_manager import LocalBackupManager, build_backup_zip_bytes
from crypto_vault import (
    EncryptedVault,
    InvalidPasswordError,
    VaultAlreadyInitializedError,
    VaultError,
    VaultLockedError,
    VaultNotInitializedError,
    _is_favourite_category_name,
    _normalize_item_match_name,
    build_discount_log_entry,
    build_section_tables,
    clean_category_name,
    ensure_favourite_categories,
    format_discount_label,
    get_all_menu_profile_ids,
    get_section_table_ids,
    normalize_category_key,
    normalize_category_loose_key,
    normalize_table_ids,
    sanitize_data_for_client,
    sync_and_deduplicate_favourite_items,
    sync_and_normalize_categories,
)


HOST = os.environ.get("POS_HOST", "0.0.0.0").strip() or "0.0.0.0"
PORT = int(os.environ.get("POS_PORT", "3000"))
SESSION_COOKIE_NAME = "localpos_sid"
MAX_BODY_BYTES = 10 * 1024 * 1024  # 10 MiB (supports encrypted vault restore)
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
VAULT_PATH = BASE_DIR / "data" / "pos_vault.enc"
BACKUPS_DIR = BASE_DIR / "backups"


def _is_private_or_local_ip(raw_ip: str) -> bool:
    """Return True if raw_ip is loopback, private LAN (RFC 1918 / ULA), or link-local."""
    ip_str = (raw_ip or "").strip().strip("[]")
    if not ip_str:
        return False
    if "%" in ip_str:
        ip_str = ip_str.split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return bool(addr.is_loopback or addr.is_private or addr.is_link_local)


def _extract_host_without_port(host_header: str) -> str:
    raw = (host_header or "").strip().lower()
    if not raw:
        return ""
    if raw.startswith("["):
        end = raw.find("]")
        return raw[1:end] if end != -1 else raw
    if ":" in raw:
        return raw.rsplit(":", 1)[0]
    return raw


def _is_allowed_local_hostname(hostname: str) -> bool:
    host = (hostname or "").strip().lower().rstrip(".")
    if not host:
        return False
    if host in {"localhost", "127.0.0.1", "::1"}:
        return True
    if _is_private_or_local_ip(host):
        return True
    if host.endswith(".local"):
        return True
    try:
        local_name = socket.gethostname().strip().lower().rstrip(".")
        if local_name and host == local_name:
            return True
    except OSError:
        pass
    return False


def _is_allowed_local_origin(origin: str) -> bool:
    raw = (origin or "").strip()
    if not raw:
        return False
    try:
        parsed = urlparse(raw)
    except Exception:
        return False
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False
    return _is_allowed_local_hostname(parsed.hostname)


def _get_local_lan_ips() -> List[str]:
    """
    Detect non-loopback local Wi-Fi / LAN IPv4 addresses without sending any
    external network traffic (UDP connect only queries the OS routing table).
    """
    ips: List[str] = []

    def _add(ip_str: str) -> None:
        try:
            addr = ipaddress.ip_address(ip_str)
        except ValueError:
            return
        if (
            isinstance(addr, ipaddress.IPv4Address)
            and not addr.is_loopback
            and not addr.is_link_local
            and addr.is_private
        ):
            if ip_str not in ips:
                ips.append(ip_str)

    # Query default route interface first (typically active Wi-Fi / Ethernet adapter)
    for target in (("192.0.2.1", 80), ("10.255.255.255", 1), ("192.168.1.1", 80)):
        sock = None
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.settimeout(0.2)
            sock.connect(target)
            _add(sock.getsockname()[0])
            if ips:
                break
        except OSError:
            pass
        finally:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass

    # Add any other local private IPv4 interfaces
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            if info and info[4]:
                _add(info[4][0])
    except OSError:
        pass

    return ips


def _utc_now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _normalize_ip(raw_ip: str) -> str:
    ip_str = (raw_ip or "").strip().strip("[]")
    if not ip_str:
        return ""
    if "%" in ip_str:
        ip_str = ip_str.split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError:
        return ip_str
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return str(addr)


def _is_host_laptop_ip(raw_ip: str) -> bool:
    """Return True if raw_ip belongs to the host laptop itself (loopback or its own LAN IP)."""
    norm = _normalize_ip(raw_ip)
    if not norm:
        return False
    try:
        addr = ipaddress.ip_address(norm)
        if addr.is_loopback:
            return True
    except ValueError:
        return False
    return norm in _get_local_lan_ips()


def _parse_user_agent(user_agent: str, is_host: bool = False) -> Dict[str, str]:
    """Parse browser, OS, and device category from User-Agent without external libraries."""
    ua = (user_agent or "").strip()
    ua_low = ua.lower()

    # OS detection
    os_name = "Unknown OS"
    device_type = "laptop" if is_host else "desktop"
    if "iphone" in ua_low:
        os_name = "iOS (iPhone)"
        device_type = "phone"
    elif "ipad" in ua_low:
        os_name = "iPadOS"
        device_type = "tablet"
    elif "android" in ua_low:
        os_name = "Android"
        device_type = "phone" if "mobile" in ua_low else "tablet"
    elif "windows" in ua_low:
        os_name = "Windows"
    elif "mac os x" in ua_low or "macintosh" in ua_low:
        os_name = "macOS"
    elif "cros" in ua_low:
        os_name = "ChromeOS"
    elif "linux" in ua_low:
        os_name = "Linux"

    if is_host:
        device_type = "laptop"

    # Browser detection
    browser_name = "Browser"
    if "edg/" in ua_low or "edga/" in ua_low or "edgios/" in ua_low:
        browser_name = "Edge"
    elif "samsungbrowser" in ua_low:
        browser_name = "Samsung Internet"
    elif "opr/" in ua_low or "opera" in ua_low:
        browser_name = "Opera"
    elif "firefox/" in ua_low or "fxios/" in ua_low:
        browser_name = "Firefox"
    elif "chrome/" in ua_low or "crios/" in ua_low:
        browser_name = "Chrome"
    elif "safari/" in ua_low:
        browser_name = "Safari"

    if is_host:
        default_name = f"Host Laptop ({os_name})" if os_name != "Unknown OS" else "Host Laptop"
    elif device_type == "phone":
        default_name = "iPhone" if "iPhone" in os_name else f"{os_name} Phone"
    elif device_type == "tablet":
        default_name = "iPad" if "iPad" in os_name else f"{os_name} Tablet"
    else:
        default_name = f"{os_name} PC" if os_name != "Unknown OS" else "Network Device"

    return {
        "device_type": device_type,
        "os_name": os_name,
        "browser_name": browser_name,
        "default_name": default_name,
    }

ALLOWED_CATEGORY_COLORS = {
    "#d97706",  # amber
    "#dc2626",  # red
    "#059669",  # emerald
    "#2563eb",  # blue
    "#7c3aed",  # violet
    "#db2777",  # pink
    "#0891b2",  # cyan
    "#4b5563",  # slate
}
ALLOWED_PAYMENT_METHODS = {"Cash", "Card", "UPI", "Split", "Other"}
SPLIT_PAYMENT_MODES = ("Cash", "UPI", "Card")
ISO_DATETIME_OVERRIDE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$")
ALLOWED_ORDER_TYPES = {"Dine-In", "Parcel", "Takeaway", "Delivery"}
PARCEL_ORDER_TYPES = {"Parcel", "Takeaway"}
ALLOWED_MENU_PROFILES = {"default", "a_section"}
ALLOWED_DISCOUNT_TYPES = {"fixed", "percent"}
PARCEL_PACKING_ITEMS = {
    "pkg_small_parcel": {"name": "Small Parcel", "price": Decimal("8.00"), "tax_exempt": True},
    "pkg_big_parcel": {"name": "Big Parcel", "price": Decimal("15.00"), "tax_exempt": True},
}


_CATEGORY_ALIAS_MAP: Dict[str, Tuple[str, str, str]] = {
    "soups": ("soups", "Soups", "#0891b2"),
    "soup": ("soups", "Soups", "#0891b2"),
    "tandoori": ("tandoori", "Tandoori", "#dc2626"),
    "tandoor": ("tandoori", "Tandoori", "#dc2626"),
    "chinese veg appetizers": ("chinese_veg_appetizers", "Chinese Veg Appetizers", "#059669"),
    "chinese veg appetizer": ("chinese_veg_appetizers", "Chinese Veg Appetizers", "#059669"),
    "chinese veg starters": ("chinese_veg_appetizers", "Chinese Veg Appetizers", "#059669"),
    "chinese veg starter": ("chinese_veg_appetizers", "Chinese Veg Appetizers", "#059669"),
    "veg appetizers": ("chinese_veg_appetizers", "Chinese Veg Appetizers", "#059669"),
    "veg appetizer": ("chinese_veg_appetizers", "Chinese Veg Appetizers", "#059669"),
    "veg starters": ("chinese_veg_appetizers", "Chinese Veg Appetizers", "#059669"),
    "veg starter": ("chinese_veg_appetizers", "Chinese Veg Appetizers", "#059669"),
    "non veg appetizers": ("non_veg_appetizers", "Non-Veg Appetizers", "#d97706"),
    "non veg appetizer": ("non_veg_appetizers", "Non-Veg Appetizers", "#d97706"),
    "non veg starters": ("non_veg_appetizers", "Non-Veg Appetizers", "#d97706"),
    "non veg starter": ("non_veg_appetizers", "Non-Veg Appetizers", "#d97706"),
    "indian breads": ("indian_breads", "Indian Breads", "#d97706"),
    "indian bread": ("indian_breads", "Indian Breads", "#d97706"),
    "biryanis": ("biriyanis", "Biriyanis", "#7c3aed"),
    "biryani": ("biriyanis", "Biriyanis", "#7c3aed"),
    "biryani s": ("biriyanis", "Biriyanis", "#7c3aed"),
    "biryanis s": ("biriyanis", "Biriyanis", "#7c3aed"),
    "biriyanis": ("biriyanis", "Biriyanis", "#7c3aed"),
    "biriyani": ("biriyanis", "Biriyanis", "#7c3aed"),
    "biriyani s": ("biriyanis", "Biriyanis", "#7c3aed"),
    "biriyanis s": ("biriyanis", "Biriyanis", "#7c3aed"),
    "veg curries": ("veg_curries", "Veg Curries", "#059669"),
    "veg curry": ("veg_curries", "Veg Curries", "#059669"),
    "non veg curries": ("non_veg_curries", "Non-Veg Curries", "#dc2626"),
    "non veg curry": ("non_veg_curries", "Non-Veg Curries", "#dc2626"),
    "rice items": ("rice_items", "Rice Items", "#2563eb"),
    "rice item": ("rice_items", "Rice Items", "#2563eb"),
    "fried rice": ("rice_items", "Rice Items", "#2563eb"),
    "fried rices": ("rice_items", "Rice Items", "#2563eb"),
    "desserts": ("desserts", "Desserts", "#7c3aed"),
    "dessert": ("desserts", "Desserts", "#7c3aed"),
    "special combo offer": ("combo_offers", "Combo Offers", "#db2777"),
    "special combo offers": ("combo_offers", "Combo Offers", "#db2777"),
    "combo offers": ("combo_offers", "Combo Offers", "#db2777"),
    "combo offer": ("combo_offers", "Combo Offers", "#db2777"),
    "parcel": ("parcel_packaging", "Parcel Packaging", "#4b5563"),
    "parcels": ("parcel_packaging", "Parcel Packaging", "#4b5563"),
    "parcel packaging": ("parcel_packaging", "Parcel Packaging", "#4b5563"),
    "parcel packing": ("parcel_packaging", "Parcel Packaging", "#4b5563"),
    "parcel extra": ("parcel_packaging", "Parcel Packaging", "#4b5563"),
    "parcel extras": ("parcel_packaging", "Parcel Packaging", "#4b5563"),
    "packaging": ("parcel_packaging", "Parcel Packaging", "#4b5563"),
    "packing": ("parcel_packaging", "Parcel Packaging", "#4b5563"),
}


def _stem_category_word(word: str) -> str:
    """Normalize singular/plural and spelling variations for category deduplication."""
    w = word.lower().strip()
    if not w:
        return ""
    if w in {"biryani", "biryanis", "biriyani", "biriyanis"}:
        return "biriyani"
    if len(w) > 4 and w.endswith("ies"):
        return w[:-3] + "y"
    if len(w) > 4 and w.endswith(("ches", "shes", "xes", "zes")):
        return w[:-2]
    if len(w) > 3 and w.endswith("s") and not w.endswith(("ss", "us", "is")):
        return w[:-1]
    return w


def _normalize_category_identity(raw_name: str) -> Tuple[str, str, Optional[str]]:
    """
    Strictly normalize and deduplicate category names across all table/menu sections
    (Section G, Section A, Kittu, Parcel, and custom menus) into a unified
    (canonical_key, display_name, fallback_color).

    Handles whitespace, case differences, curly/straight apostrophes, possessive "'s"
    suffixes (e.g., "Biriyanis 's", "Biriyanis's", "Biriyani's"), trailing punctuation,
    and singular/plural variations so identical or near-identical categories never repeat.
    """
    cleaned = re.sub(r"\s+", " ", str(raw_name or "").strip())
    if not cleaned:
        return ("uncategorized_extras", "Uncategorized / Extras", "#4b5563")

    # Normalize curly quotes/apostrophes and strip possessive "'s" & trailing punctuation
    norm = re.sub(r"[’‘`´′]", "'", cleaned)
    norm_no_poss = re.sub(r"\s*'\s*s\b", "", norm, flags=re.IGNORECASE)
    norm_no_poss = re.sub(r"[\s.,:;!?'\"/\-–—&]+$", "", norm_no_poss).strip()
    norm_no_poss = re.sub(r"^[\s.,:;!?'\"/\-–—&]+", "", norm_no_poss).strip()
    if not norm_no_poss:
        return ("uncategorized_extras", "Uncategorized / Extras", "#4b5563")

    token_str = re.sub(r"[-–—'_/&.,:;!?\"()]+", " ", norm_no_poss.lower())
    token_str = re.sub(r"\s+", " ", token_str).strip()
    # Also strip stray trailing standalone " s" (e.g., "biriyanis s" or "biriyani s")
    token_str_clean = re.sub(r"\s+s$", "", token_str).strip() or token_str

    for candidate in (token_str, token_str_clean):
        if candidate in _CATEGORY_ALIAS_MAP:
            return _CATEGORY_ALIAS_MAP[candidate]

    stemmed_words = [_stem_category_word(w) for w in token_str_clean.split() if w]
    stemmed_str = " ".join(w for w in stemmed_words if w)
    if stemmed_str in _CATEGORY_ALIAS_MAP:
        return _CATEGORY_ALIAS_MAP[stemmed_str]

    generic_key = re.sub(r"[^a-z0-9]+", "_", stemmed_str or token_str_clean).strip("_") or token_str_clean
    display_base = re.sub(r"\s+", " ", norm_no_poss).strip()
    display_name = display_base.title() if (display_base.isupper() or display_base.islower()) else display_base
    return (generic_key, display_name, None)


def _normalize_item_identity(raw_name: str, cat_key: str = "") -> Tuple[str, str]:
    """
    Normalize item names across menu sections so identical items sold in multiple
    sections (even at different prices or minor menu spelling/word-order variants)
    merge into one combined row without repeating.
    """
    cleaned = re.sub(r"\s+", " ", str(raw_name or "").strip())
    if not cleaned:
        return ("unknown item", "Unknown Item")

    cleaned = re.sub(r"[’‘`´′]", "'", cleaned)
    cleaned = re.sub(r"[\s.,:;!?]+$", "", cleaned).strip() or cleaned

    key = cleaned.lower()
    key = re.sub(r"\s*[–—-]\s*", " - ", key)
    key = re.sub(r"\bnon\s*-\s*veg\b", "non veg", key)
    key = re.sub(r"\s+and\s+", " & ", key)
    key = re.sub(r"\bspl\.?\s+", "spl ", key)
    key = re.sub(r"\bbiriyani(?:'s|\s+'s)?\b", "biryani", key)
    key = re.sub(r"\bbiryani(?:'s|\s+'s)\b", "biryani", key)
    key = key.replace("biriyani", "biryani")
    key = key.replace("mughlai", "mughalai")
    key = key.replace("afgani", "afghani")
    key = key.replace("mogalai", "moghalai")
    key = key.replace("(b/l)", "(bl)")
    key = re.sub(r"[\s.,:;!?]+$", "", key)
    key = re.sub(r"\s+", " ", key).strip()

    # Cross-section canonical item aliases (works both with known category and during fallback lookup)
    if cat_key in {"", "soups"} and key == "chicken hot & sour":
        return ("chicken hot & sour soup", "Chicken Hot & Sour Soup")
    if cat_key == "non_veg_curries" and key == "kaju chicken (curry)":
        return ("kaju chicken", "Kaju Chicken")
    if cat_key in {"", "non_veg_appetizers"} and key in {"chicken chilli", "chilli chicken"}:
        return ("chilli chicken", "Chilli Chicken")
    if cat_key in {"", "non_veg_appetizers"} and key in {"chicken majestic", "majestic chicken"}:
        return ("majestic chicken", "Majestic Chicken")
    if cat_key in {"", "non_veg_curries"} and key in {"chicken moghalai", "moghalai chicken"}:
        return ("moghalai chicken", "Moghalai Chicken")
    if cat_key in {"", "desserts"} and key in {"dessert - 2 scoops", "desserts - 2 scoops"}:
        return ("dessert - 2 scoops", "Dessert – 2 Scoops")
    if cat_key in {"", "combo_offers"} and key in {"spl combo offer", "special combo offer"}:
        return ("special combo offer", "Special Combo Offer")
    if cat_key in {"", "non_veg_curries"} and key in {
        "special chicken curry (bl) - hfd special",
        "special chicken curry (bl) (hfd special)",
    }:
        return ("special chicken curry (bl) - hfd special", "Special Chicken Curry (BL) – HFD Special")

    # Normalize minor display spelling variants so merged labels stay consistent regardless of bill order
    if "biriyani" in cleaned.lower():
        cleaned = re.sub(r"biriyani", "Biryani", cleaned, flags=re.IGNORECASE)
    if "mughlai" in cleaned.lower():
        cleaned = re.sub(r"mughlai", "Mughalai", cleaned, flags=re.IGNORECASE)
    if "afgani" in cleaned.lower():
        cleaned = re.sub(r"afgani", "Afghani", cleaned, flags=re.IGNORECASE)
    if "(b/l)" in cleaned.lower():
        cleaned = re.sub(r"\(b/l\)", "(BL)", cleaned, flags=re.IGNORECASE)
    if re.search(r"\bspl\s+", cleaned, flags=re.IGNORECASE):
        cleaned = re.sub(r"\bspl\s+", "Spl. ", cleaned, flags=re.IGNORECASE)

    return (key, cleaned)


def _normalize_order_type(raw: Any, default: str = "Parcel") -> str:
    val = str(raw or "").strip()
    if val == "Dine-In":
        return "Dine-In"
    if val == "Delivery":
        return "Delivery"
    if val in PARCEL_ORDER_TYPES:
        return "Parcel"
    return default


def _is_parcel_order_type(raw: Any) -> bool:
    return str(raw or "").strip() in PARCEL_ORDER_TYPES


def _money(value: Any) -> Decimal:
    try:
        dec = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError) as exc:
        raise ValueError("Invalid monetary amount.") from exc
    if dec.is_nan() or dec.is_infinite():
        raise ValueError("Invalid monetary amount.")
    return dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


class POSStateManager:
    """Manages vault lifecycle, concurrent local-network device sessions, and Host Laptop controls."""

    ONLINE_WINDOW_SEC = 35.0
    VISITOR_RETENTION_SEC = 1800.0
    KICK_RETENTION_SEC = 900.0

    def __init__(
        self,
        vault: EncryptedVault,
        backup_manager: Optional[LocalBackupManager] = None,
    ) -> None:
        self.vault = vault
        self.backup_manager = backup_manager or LocalBackupManager(BACKUPS_DIR, retention_days=30)
        self._lock = threading.RLock()
        self._sessions: Dict[str, Dict[str, Any]] = {}  # sid -> session metadata dict
        self._kicked_sids: Dict[str, Tuple[float, str]] = {}  # sid -> (ts, reason)
        self._recent_visitors: Dict[str, Dict[str, Any]] = {}  # ip -> visitor metadata
        self._allow_lan_devices: bool = True
        self._blocked_ips: set[str] = set()
        self._device_labels: Dict[str, str] = {}
        self._lock_reason: str = "startup"
        self.started_at_ts: float = time.time()
        self.started_at_iso: str = _utc_now_iso()
        self._stop_event = threading.Event()
        self._backup_watcher = threading.Thread(
            target=self._daily_backup_watcher_loop,
            name="pos-daily-backup-watcher",
            daemon=True,
        )
        self._backup_watcher.start()

    def _daily_backup_watcher_loop(self) -> None:
        """Background watcher ensuring daily local snapshot runs even if app stays open overnight."""
        while not self._stop_event.wait(900.0):  # check every 15 minutes
            try:
                self.ensure_daily_backup_if_unlocked(trigger="daily_rollover", force=False)
            except Exception:
                pass

    def ensure_daily_backup_if_unlocked(
        self,
        trigger: str = "unlock",
        force: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """Save/update today's automatic daily local backup in ./backups/ if vault is unlocked."""
        try:
            if not self.vault.is_unlocked:
                return None
            db_snapshot = self.vault.get_snapshot()
            try:
                enc_bytes = self.vault.export_encrypted_bytes()
            except Exception:
                enc_bytes = None
            return self.backup_manager.ensure_daily_backup(
                db=db_snapshot,
                enc_bytes=enc_bytes,
                trigger=trigger,
                force=force,
            )
        except Exception:
            return None

    def stop(self) -> None:
        self._stop_event.set()
        self.lock(reason="shutdown")

    def _prune_ephemeral_locked(self, now: Optional[float] = None) -> None:
        ts = now if now is not None else time.time()
        stale_kicks = [
            k for k, (k_ts, _) in self._kicked_sids.items() if ts - k_ts > self.KICK_RETENTION_SEC
        ]
        for k in stale_kicks:
            self._kicked_sids.pop(k, None)
        stale_visitors = [
            ip for ip, v in self._recent_visitors.items() if ts - float(v.get("last_seen_ts", 0)) > self.VISITOR_RETENTION_SEC
        ]
        for ip in stale_visitors:
            self._recent_visitors.pop(ip, None)

    def _sync_device_control_from_data_locked(self, data: Dict[str, Any]) -> None:
        dev_ctrl = data.get("device_control") if isinstance(data, dict) else None
        if not isinstance(dev_ctrl, dict):
            return
        if "allow_lan_devices" in dev_ctrl:
            self._allow_lan_devices = bool(dev_ctrl["allow_lan_devices"])
        raw_blocked = dev_ctrl.get("blocked_ips")
        if isinstance(raw_blocked, list):
            cleaned_blocked: set[str] = set()
            for raw_ip in raw_blocked:
                norm = _normalize_ip(str(raw_ip))
                if norm and not _is_host_laptop_ip(norm):
                    cleaned_blocked.add(norm)
            self._blocked_ips = cleaned_blocked
        raw_labels = dev_ctrl.get("device_labels")
        if isinstance(raw_labels, dict):
            self._device_labels = {
                _normalize_ip(str(k)): str(v).strip()[:48]
                for k, v in raw_labels.items()
                if _normalize_ip(str(k)) and str(v).strip()
            }

    def _persist_device_control_locked(self) -> None:
        if not self.vault.is_unlocked:
            return
        allow_lan = self._allow_lan_devices
        blocked = sorted(self._blocked_ips)
        labels = dict(self._device_labels)

        def mutate(db: Dict[str, Any]) -> None:
            db["device_control"] = {
                "allow_lan_devices": allow_lan,
                "blocked_ips": blocked,
                "device_labels": labels,
            }

        try:
            self.vault.mutate(mutate)
        except VaultLockedError:
            pass

    def _clear_session_locked(self, reason: str) -> None:
        self.vault.lock()
        self._sessions.clear()
        self._kicked_sids.clear()
        self._lock_reason = reason

    def lock(self, reason: str = "manual") -> None:
        with self._lock:
            self._clear_session_locked(reason)

    def _start_session_locked(
        self,
        clear_existing: bool = False,
        client_ip: str = "127.0.0.1",
        user_agent: str = "",
        prev_sid: Optional[str] = None,
    ) -> Tuple[str, str]:
        if clear_existing:
            self._sessions.clear()
            self._kicked_sids.clear()
        elif prev_sid:
            # Replace previous session for the same browser to avoid duplicates
            for stored_sid in list(self._sessions.keys()):
                if secrets.compare_digest(stored_sid, prev_sid):
                    self._sessions.pop(stored_sid, None)
                    break

        norm_ip = _normalize_ip(client_ip) or "127.0.0.1"
        is_host = _is_host_laptop_ip(norm_ip)
        ua_info = _parse_user_agent(user_agent, is_host=is_host)
        now_ts = time.time()
        now_iso = _utc_now_iso()

        sid = secrets.token_urlsafe(32)
        csrf = secrets.token_urlsafe(24)
        device_id = f"dev_{secrets.token_hex(6)}"

        self._sessions[sid] = {
            "sid": sid,
            "device_id": device_id,
            "csrf": csrf,
            "ip": norm_ip,
            "is_host": is_host,
            "user_agent": (user_agent or "").strip()[:300],
            "device_type": ua_info["device_type"],
            "os_name": ua_info["os_name"],
            "browser_name": ua_info["browser_name"],
            "default_name": ua_info["default_name"],
            "connected_at": now_iso,
            "connected_ts": now_ts,
            "last_seen_at": now_iso,
            "last_seen_ts": now_ts,
            "current_view": "tables",
            "last_action": "Unlocked POS",
            "request_count": 1,
            "owner_verified": False,
        }
        self._lock_reason = ""
        return sid, csrf

    def _get_session_locked(self, sid: Optional[str]) -> Optional[Dict[str, Any]]:
        if not self.vault.is_unlocked or not sid:
            return None
        for stored_sid, sess in self._sessions.items():
            if secrets.compare_digest(stored_sid, sid):
                return sess
        return None

    def _get_session_csrf_locked(self, sid: Optional[str]) -> Optional[str]:
        sess = self._get_session_locked(sid)
        return str(sess["csrf"]) if sess else None

    def _get_kicked_reason_locked(self, sid: Optional[str]) -> str:
        if not sid:
            return ""
        self._prune_ephemeral_locked()
        for kicked_sid, (_, reason) in self._kicked_sids.items():
            if secrets.compare_digest(kicked_sid, sid):
                return reason
        return ""

    def is_ip_blocked(self, raw_ip: str) -> Tuple[bool, str]:
        norm_ip = _normalize_ip(raw_ip)
        if not norm_ip or _is_host_laptop_ip(norm_ip):
            return False, ""
        with self._lock:
            if not self._allow_lan_devices:
                return True, "lan_disabled"
            if norm_ip in self._blocked_ips:
                return True, "blocked_by_host"
            return False, ""

    def record_visitor(self, client_ip: str, user_agent: str = "") -> None:
        norm_ip = _normalize_ip(client_ip)
        if not norm_ip:
            return
        now_ts = time.time()
        is_host = _is_host_laptop_ip(norm_ip)
        ua_info = _parse_user_agent(user_agent, is_host=is_host)
        with self._lock:
            self._prune_ephemeral_locked(now_ts)
            self._recent_visitors[norm_ip] = {
                "ip": norm_ip,
                "is_host": is_host,
                "device_type": ua_info["device_type"],
                "os_name": ua_info["os_name"],
                "browser_name": ua_info["browser_name"],
                "default_name": ua_info["default_name"],
                "last_seen_at": _utc_now_iso(),
                "last_seen_ts": now_ts,
            }

    def touch_session(
        self,
        sid: Optional[str],
        view: Optional[str] = None,
        action: Optional[str] = None,
        client_ip: Optional[str] = None,
        user_agent: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        if not sid:
            return None
        with self._lock:
            sess = self._get_session_locked(sid)
            if not sess:
                return None
            now_ts = time.time()
            sess["last_seen_ts"] = now_ts
            sess["last_seen_at"] = _utc_now_iso()
            sess["request_count"] = int(sess.get("request_count", 0)) + 1
            if view:
                clean_view = str(view).strip().lower()[:32]
                if clean_view:
                    sess["current_view"] = clean_view
            if action:
                clean_action = str(action).strip()[:80]
                if clean_action:
                    sess["last_action"] = clean_action
            if client_ip:
                norm_ip = _normalize_ip(client_ip)
                if norm_ip:
                    sess["ip"] = norm_ip
                    sess["is_host"] = _is_host_laptop_ip(norm_ip)
            if user_agent:
                ua = user_agent.strip()[:300]
                if ua and ua != sess.get("user_agent"):
                    sess["user_agent"] = ua
                    ua_info = _parse_user_agent(ua, is_host=bool(sess.get("is_host")))
                    sess["device_type"] = ua_info["device_type"]
                    sess["os_name"] = ua_info["os_name"]
                    sess["browser_name"] = ua_info["browser_name"]
                    sess["default_name"] = ua_info["default_name"]
            return dict(sess)

    def setup(
        self,
        password: str,
        restaurant_name: str,
        currency: str,
        default_tax_rate: float,
        client_ip: str = "127.0.0.1",
        user_agent: str = "",
    ) -> Tuple[str, str, Dict[str, Any]]:
        with self._lock:
            data = self.vault.setup(
                password=password,
                restaurant_name=restaurant_name,
                currency=currency,
                default_tax_rate=default_tax_rate,
            )
            self._sync_device_control_from_data_locked(data)
            sid, csrf = self._start_session_locked(
                clear_existing=True,
                client_ip=client_ip,
                user_agent=user_agent,
            )
            self.ensure_daily_backup_if_unlocked(trigger="setup", force=True)
            return sid, csrf, sanitize_data_for_client(data)

    def unlock(
        self,
        password: str,
        client_ip: str = "127.0.0.1",
        user_agent: str = "",
        prev_sid: Optional[str] = None,
    ) -> Tuple[str, str, Dict[str, Any]]:
        with self._lock:
            data = self.vault.unlock(password)
            self._sync_device_control_from_data_locked(data)
            # Re-check LAN policy after syncing persisted preferences from vault
            norm_ip = _normalize_ip(client_ip)
            if norm_ip and not _is_host_laptop_ip(norm_ip):
                if not self._allow_lan_devices:
                    raise PermissionError("Laptop-Only Mode is active. Wi-Fi device access is paused from the Host Laptop.")
                if norm_ip in self._blocked_ips:
                    raise PermissionError("This device has been blocked by the Host Laptop.")
            # Keep existing local-network sessions active so laptop + phones/tablets can work together
            sid, csrf = self._start_session_locked(
                clear_existing=False,
                client_ip=client_ip,
                user_agent=user_agent,
                prev_sid=prev_sid,
            )
            self.ensure_daily_backup_if_unlocked(trigger="unlock", force=False)
            return sid, csrf, sanitize_data_for_client(data)

    def restore_backup(
        self,
        raw_bytes: bytes,
        password: str,
        client_ip: str = "127.0.0.1",
        user_agent: str = "",
    ) -> Tuple[str, str, Dict[str, Any]]:
        with self._lock:
            data = self.vault.restore_from_encrypted_bytes(raw_bytes, password)
            self._sync_device_control_from_data_locked(data)
            sid, csrf = self._start_session_locked(
                clear_existing=True,
                client_ip=client_ip,
                user_agent=user_agent,
            )
            self.ensure_daily_backup_if_unlocked(trigger="restore", force=True)
            return sid, csrf, sanitize_data_for_client(data)

    def is_owner_verified(self, sid: Optional[str]) -> bool:
        with self._lock:
            sess = self._get_session_locked(sid)
            return bool(sess and sess.get("owner_verified"))

    def verify_owner_session(self, sid: Optional[str], credential: str) -> bool:
        with self._lock:
            sess = self._get_session_locked(sid)
            if not sess:
                raise VaultLockedError("Application is locked.")
            if not self.vault.verify_owner_credential(credential):
                return False
            sess["owner_verified"] = True
            return True

    def lock_owner_session(self, sid: Optional[str]) -> None:
        with self._lock:
            sess = self._get_session_locked(sid)
            if sess:
                sess["owner_verified"] = False

    def is_session_valid(self, sid: Optional[str]) -> bool:
        with self._lock:
            return self._get_session_csrf_locked(sid) is not None

    def is_csrf_valid(self, sid: Optional[str], csrf: Optional[str]) -> bool:
        with self._lock:
            if not csrf:
                return False
            expected_csrf = self._get_session_csrf_locked(sid)
            if not expected_csrf:
                return False
            return secrets.compare_digest(expected_csrf, csrf)

    def get_device_counts(self) -> Dict[str, Any]:
        now_ts = time.time()
        with self._lock:
            connected = len(self._sessions)
            online = 0
            remote = 0
            for sess in self._sessions.values():
                if now_ts - float(sess.get("last_seen_ts", 0)) <= self.ONLINE_WINDOW_SEC:
                    online += 1
                if not sess.get("is_host"):
                    remote += 1
            return {
                "connected_count": connected,
                "online_count": online,
                "remote_count": remote,
                "blocked_count": len(self._blocked_ips),
                "allow_lan_devices": self._allow_lan_devices,
            }

    def disconnect_device(self, target_device_id: str, requester_sid: Optional[str]) -> Dict[str, Any]:
        target_id = str(target_device_id or "").strip()
        if not target_id:
            raise ValueError("Device ID is required.")
        with self._lock:
            requester = self._get_session_locked(requester_sid)
            now_ts = time.time()
            for sid, sess in list(self._sessions.items()):
                if sess.get("device_id") == target_id:
                    if requester and secrets.compare_digest(sid, requester["sid"]):
                        raise ValueError("Cannot disconnect your own active session. Use Lock App instead.")
                    removed = self._sessions.pop(sid)
                    self._kicked_sids[sid] = (now_ts, "disconnected")
                    return {
                        "disconnected": True,
                        "device_id": target_id,
                        "ip": removed.get("ip", ""),
                        "name": self._device_labels.get(removed.get("ip", "")) or removed.get("default_name", "Device"),
                    }
            raise KeyError("Connected device not found or already disconnected.")

    def disconnect_all_other_devices(self, requester_sid: Optional[str], reason: str = "disconnected") -> int:
        with self._lock:
            requester = self._get_session_locked(requester_sid)
            req_sid = requester["sid"] if requester else ""
            now_ts = time.time()
            removed_count = 0
            for sid in list(self._sessions.keys()):
                if req_sid and secrets.compare_digest(sid, req_sid):
                    continue
                self._sessions.pop(sid, None)
                self._kicked_sids[sid] = (now_ts, reason)
                removed_count += 1
            return removed_count

    def block_ip(self, raw_ip: str) -> Dict[str, Any]:
        norm_ip = _normalize_ip(raw_ip)
        if not norm_ip or not _is_private_or_local_ip(norm_ip):
            raise ValueError("Please provide a valid local network IP address.")
        if _is_host_laptop_ip(norm_ip):
            raise ValueError("Cannot block the Host Laptop's own IP address.")
        with self._lock:
            self._blocked_ips.add(norm_ip)
            now_ts = time.time()
            kicked = 0
            for sid, sess in list(self._sessions.items()):
                if sess.get("ip") == norm_ip:
                    self._sessions.pop(sid, None)
                    self._kicked_sids[sid] = (now_ts, "blocked")
                    kicked += 1
            self._persist_device_control_locked()
            return {"ip": norm_ip, "blocked": True, "disconnected_sessions": kicked}

    def unblock_ip(self, raw_ip: str) -> Dict[str, Any]:
        norm_ip = _normalize_ip(raw_ip)
        if not norm_ip:
            raise ValueError("IP address is required.")
        with self._lock:
            existed = norm_ip in self._blocked_ips
            self._blocked_ips.discard(norm_ip)
            self._persist_device_control_locked()
            return {"ip": norm_ip, "unblocked": True, "was_blocked": existed}

    def set_device_label(self, raw_ip: str, label: str) -> Dict[str, Any]:
        norm_ip = _normalize_ip(raw_ip)
        if not norm_ip:
            raise ValueError("Device IP is required.")
        clean_label = re.sub(r"\s+", " ", str(label or "").strip())[:48]
        with self._lock:
            if clean_label:
                self._device_labels[norm_ip] = clean_label
            else:
                self._device_labels.pop(norm_ip, None)
            self._persist_device_control_locked()
            return {"ip": norm_ip, "label": clean_label}

    def set_allow_lan_devices(self, allow: bool) -> Dict[str, Any]:
        allow_bool = bool(allow)
        with self._lock:
            self._allow_lan_devices = allow_bool
            kicked = 0
            if not allow_bool:
                now_ts = time.time()
                for sid, sess in list(self._sessions.items()):
                    if not sess.get("is_host"):
                        self._sessions.pop(sid, None)
                        self._kicked_sids[sid] = (now_ts, "lan_disabled")
                        kicked += 1
            self._persist_device_control_locked()
            return {"allow_lan_devices": allow_bool, "disconnected_remote_sessions": kicked}

    def list_devices_payload(self, requester_sid: Optional[str], requester_ip: str) -> Dict[str, Any]:
        now_ts = time.time()
        norm_req_ip = _normalize_ip(requester_ip)
        is_req_host = _is_host_laptop_ip(norm_req_ip)
        lan_ips = _get_local_lan_ips()
        try:
            hostname = socket.gethostname()
        except OSError:
            hostname = "localhost"

        with self._lock:
            self._prune_ephemeral_locked(now_ts)
            requester = self._get_session_locked(requester_sid)
            req_device_id = requester["device_id"] if requester else ""

            devices: List[Dict[str, Any]] = []
            active_ips: set[str] = set()
            online_count = 0
            remote_count = 0

            for sess in self._sessions.values():
                ip = str(sess.get("ip", ""))
                active_ips.add(ip)
                secs_ago = max(0, int(now_ts - float(sess.get("last_seen_ts", now_ts))))
                is_online = secs_ago <= int(self.ONLINE_WINDOW_SEC)
                if is_online:
                    online_count += 1
                if not sess.get("is_host"):
                    remote_count += 1
                custom_label = self._device_labels.get(ip, "")
                devices.append(
                    {
                        "device_id": sess["device_id"],
                        "ip": ip,
                        "is_host": bool(sess.get("is_host")),
                        "is_current": bool(req_device_id and sess["device_id"] == req_device_id),
                        "label": custom_label,
                        "display_name": custom_label or str(sess.get("default_name", "Device")),
                        "default_name": str(sess.get("default_name", "Device")),
                        "device_type": str(sess.get("device_type", "desktop")),
                        "os_name": str(sess.get("os_name", "Unknown OS")),
                        "browser_name": str(sess.get("browser_name", "Browser")),
                        "connected_at": sess.get("connected_at", ""),
                        "last_seen_at": sess.get("last_seen_at", ""),
                        "seconds_ago": secs_ago,
                        "online": is_online,
                        "current_view": str(sess.get("current_view", "tables")),
                        "last_action": str(sess.get("last_action", "")),
                        "request_count": int(sess.get("request_count", 1)),
                    }
                )

            # Sort: Host Laptop / current device first, then online devices, then most recently active
            devices.sort(
                key=lambda d: (
                    0 if d["is_current"] else (1 if d["is_host"] else 2),
                    0 if d["online"] else 1,
                    d["seconds_ago"],
                )
            )

            recent_visitors: List[Dict[str, Any]] = []
            for ip, v in self._recent_visitors.items():
                if ip in active_ips or ip in self._blocked_ips:
                    continue
                secs_ago = max(0, int(now_ts - float(v.get("last_seen_ts", now_ts))))
                custom_label = self._device_labels.get(ip, "")
                recent_visitors.append(
                    {
                        "ip": ip,
                        "is_host": bool(v.get("is_host")),
                        "label": custom_label,
                        "display_name": custom_label or str(v.get("default_name", "Network Device")),
                        "device_type": str(v.get("device_type", "desktop")),
                        "os_name": str(v.get("os_name", "Unknown OS")),
                        "browser_name": str(v.get("browser_name", "Browser")),
                        "last_seen_at": v.get("last_seen_at", ""),
                        "seconds_ago": secs_ago,
                    }
                )
            recent_visitors.sort(key=lambda v: v["seconds_ago"])

            blocked_list = [
                {
                    "ip": ip,
                    "label": self._device_labels.get(ip, ""),
                }
                for ip in sorted(self._blocked_ips)
            ]

            allow_lan = self._allow_lan_devices

        # Gather live POS stats from unlocked vault (non-fatal if locked)
        open_tables_count = 0
        running_parcels_count = 0
        today_bills_count = 0
        vault_info = self.vault.get_vault_info()
        try:
            snap = self.vault.get_snapshot()
            for t in (snap.get("tables") or {}).values():
                if isinstance(t, dict) and t.get("status") in {"running", "billed"}:
                    open_tables_count += 1
            running_parcels_count = len(snap.get("running_parcels") or [])
            today_str = time.strftime("%Y-%m-%d")
            for b in snap.get("bills") or []:
                if isinstance(b, dict) and str(b.get("created_at", "")).startswith(today_str):
                    today_bills_count += 1
        except VaultLockedError:
            pass

        wifi_urls = [f"http://{ip}:{PORT}" for ip in lan_ips]
        primary_wifi_url = wifi_urls[0] if wifi_urls else ""
        laptop_url = primary_wifi_url or f"http://127.0.0.1:{PORT}"

        return {
            "is_host_laptop": is_req_host,
            "requester_ip": norm_req_ip,
            "current_device_id": req_device_id,
            "allow_lan_devices": allow_lan,
            "devices": devices,
            "recent_visitors": recent_visitors,
            "blocked_ips": blocked_list,
            "summary": {
                "connected_count": len(devices),
                "online_count": online_count,
                "remote_count": remote_count,
                "blocked_count": len(blocked_list),
                "open_tables_count": open_tables_count,
                "running_parcels_count": running_parcels_count,
                "today_bills_count": today_bills_count,
            },
            "host_info": {
                "hostname": hostname,
                "bind_host": HOST,
                "port": PORT,
                "laptop_url": laptop_url,
                "loopback_url": f"http://127.0.0.1:{PORT}",
                "lan_ips": lan_ips,
                "wifi_urls": wifi_urls,
                "primary_wifi_url": primary_wifi_url,
                "started_at": self.started_at_iso,
                "uptime_seconds": max(0, int(now_ts - self.started_at_ts)),
                "vault_file": vault_info.get("file", VAULT_PATH.name),
                "vault_size_bytes": vault_info.get("size_bytes", 0),
                "encryption": "AES-256-GCM + Argon2id",
            },
        }

    def status(self, sid: Optional[str], client_ip: Optional[str] = None) -> Dict[str, Any]:
        with self._lock:
            initialized = self.vault.is_initialized
            sess = self._get_session_locked(sid)
            csrf = str(sess["csrf"]) if sess else None
            valid = csrf is not None
            lock_reason = ""
            if not valid:
                kicked_reason = self._get_kicked_reason_locked(sid)
                lock_reason = kicked_reason or self._lock_reason
            payload: Dict[str, Any] = {
                "initialized": initialized,
                "unlocked": valid,
                "lock_reason": lock_reason,
                "vault_file": VAULT_PATH.name,
                "allow_lan_devices": self._allow_lan_devices,
            }
            if client_ip:
                payload["is_host_laptop"] = _is_host_laptop_ip(client_ip)
                payload["client_ip"] = _normalize_ip(client_ip)
            if valid and csrf and sess:
                payload["csrf_token"] = csrf
                payload["device_id"] = sess["device_id"]
                payload["is_host_laptop"] = bool(sess.get("is_host"))
                payload["owner_verified"] = bool(sess.get("owner_verified"))
                counts = self.get_device_counts()
                payload["connected_devices_count"] = counts["connected_count"]
                payload["online_devices_count"] = counts["online_count"]
            return payload


class POSRequestHandler(BaseHTTPRequestHandler):
    server_version = "LocalPOS/1.0"
    sys_version = ""

    state: POSStateManager  # attached by server subclass

    def log_message(self, format: str, *args: Any) -> None:
        # Keep console clean and avoid logging sensitive data
        sys.stderr.write(f"[{time.strftime('%H:%M:%S')}] {self.address_string()} - {format % args}\n")

    # ---- Security & response helpers ----

    def _send_blocked_html(self, title: str, message: str) -> None:
        safe_title = title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        safe_msg = message.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        html = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{safe_title} — Local POS</title>
<style>
  body {{ margin:0; font-family: system-ui, -apple-system, sans-serif; background:#111827; color:#f9fafb; display:flex; min-height:100vh; align-items:center; justify-content:center; padding:20px; }}
  .card {{ max-width:440px; width:100%; background:#1f2937; border:1px solid #374151; border-radius:16px; padding:28px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.45); }}
  .badge {{ display:inline-block; background:rgba(239,68,68,.18); color:#fca5a5; border:1px solid rgba(239,68,68,.35); padding:5px 12px; border-radius:999px; font-size:12px; font-weight:700; margin-bottom:14px; }}
  h1 {{ margin:0 0 10px; font-size:20px; }}
  p {{ margin:0; color:#d1d5db; font-size:14px; line-height:1.55; }}
</style>
</head>
<body>
  <div class="card">
    <div class="badge">Access Restricted</div>
    <h1>{safe_title}</h1>
    <p>{safe_msg}</p>
  </div>
</body>
</html>""".encode("utf-8")
        self.send_response(HTTPStatus.FORBIDDEN)
        self._write_security_headers()
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(html)))
        self.end_headers()
        self.wfile.write(html)

    def _is_local_allowed(self) -> bool:
        client_ip = self.client_address[0]
        if not _is_private_or_local_ip(client_ip):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Local network access only."})
            return False

        host_header = (self.headers.get("Host") or "").strip()
        host_name = _extract_host_without_port(host_header)
        if not _is_allowed_local_hostname(host_name):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Invalid Host header."})
            return False

        origin = (self.headers.get("Origin") or "").strip()
        if origin and origin.lower() != "null" and not _is_allowed_local_origin(origin):
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {"error": "Cross-origin access is restricted to local network devices."},
            )
            return False

        blocked, reason = self.state.is_ip_blocked(client_ip)
        if blocked:
            is_lan_disabled = reason == "lan_disabled"
            msg = (
                "Laptop-Only Mode is active. Wi-Fi device access has been paused from the Host Laptop."
                if is_lan_disabled
                else "This device has been blocked from accessing the POS by the Host Laptop."
            )
            if self.path.startswith("/api/"):
                self._send_json(
                    HTTPStatus.FORBIDDEN,
                    {
                        "error": msg,
                        "blocked_by_host": not is_lan_disabled,
                        "lan_disabled": is_lan_disabled,
                    },
                    clear_cookie=True,
                )
            else:
                self._send_blocked_html(
                    "Laptop-Only Mode Active" if is_lan_disabled else "Device Blocked",
                    msg,
                )
            return False

        ua = (self.headers.get("User-Agent") or "").strip()
        self.state.record_visitor(client_ip, ua)
        return True

    def _write_cors_headers(self) -> None:
        origin = (self.headers.get("Origin") or "").strip()
        if origin and _is_allowed_local_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Credentials", "true")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept, X-POS-CSRF")
            self.send_header("Access-Control-Max-Age", "600")

    def _write_security_headers(self) -> None:
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; connect-src 'self'; img-src 'self' data:; "
            "style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; "
            "object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
        )
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store, max-age=0")
        self._write_cors_headers()

    def _get_session_cookie(self) -> Optional[str]:
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        cookie = SimpleCookie()
        try:
            cookie.load(raw)
        except Exception:
            return None
        morsel = cookie.get(SESSION_COOKIE_NAME)
        return morsel.value if morsel else None

    def _send_json(
        self,
        status: int,
        payload: Dict[str, Any],
        set_cookie: Optional[str] = None,
        clear_cookie: bool = False,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._write_security_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if set_cookie is not None:
            self.send_header(
                "Set-Cookie",
                f"{SESSION_COOKIE_NAME}={set_cookie}; HttpOnly; SameSite=Lax; Path=/",
            )
        elif clear_cookie:
            self.send_header(
                "Set-Cookie",
                f"{SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
            )
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> Dict[str, Any]:
        length_str = self.headers.get("Content-Length", "0").strip()
        try:
            length = int(length_str)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header.") from exc
        if length < 0 or length > MAX_BODY_BYTES:
            raise ValueError("Request body size out of bounds.")
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ValueError("Invalid JSON request body.") from exc
        if not isinstance(parsed, dict):
            raise ValueError("JSON body must be an object.")
        return parsed

    def _require_auth(self, require_csrf: bool = False) -> bool:
        sid = self._get_session_cookie()
        client_ip = self.client_address[0]
        if not self.state.is_session_valid(sid):
            self._send_json(
                HTTPStatus.UNAUTHORIZED,
                {"error": "Application is locked.", "locked": True, "status": self.state.status(sid, client_ip)},
            )
            return False
        if require_csrf:
            csrf = self.headers.get("X-POS-CSRF")
            if not self.state.is_csrf_valid(sid, csrf):
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Invalid or missing security token."})
                return False
        ua = (self.headers.get("User-Agent") or "").strip()
        self.state.touch_session(sid, client_ip=client_ip, user_agent=ua)
        return True

    def _require_host_laptop(self) -> bool:
        client_ip = self.client_address[0]
        if not _is_host_laptop_ip(client_ip):
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {
                    "error": "This management action can only be performed from the Host Laptop.",
                    "host_only": True,
                },
            )
            return False
        return True

    def _require_owner_access(self) -> bool:
        sid = self._get_session_cookie()
        if not self.state.is_owner_verified(sid):
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {
                    "error": "Master Password is required to access financial reports and backups.",
                    "owner_required": True,
                },
            )
            return False
        return True

    # ---- HTTP Verb dispatch ----

    def do_OPTIONS(self) -> None:
        if not self._is_local_allowed():
            return
        self.send_response(HTTPStatus.NO_CONTENT)
        self._write_security_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    @staticmethod
    def _extract_parcel_subpath(clean_path: str) -> Optional[List[str]]:
        for prefix in ("/api/parcel/orders/", "/api/parcels/", "/api/orders/parcel/"):
            if clean_path.startswith(prefix):
                tail = clean_path.removeprefix(prefix).strip("/")
                return [unquote(seg) for seg in tail.split("/") if seg]
        return None

    def do_GET(self) -> None:
        if not self._is_local_allowed():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        clean_path = path.rstrip("/") or "/"

        if clean_path == "/api/auth/status":
            sid = self._get_session_cookie()
            self._send_json(HTTPStatus.OK, self.state.status(sid, self.client_address[0]))
            return

        if clean_path == "/api/devices":
            if not self._require_auth(require_csrf=False):
                return
            sid = self._get_session_cookie()
            self._send_json(HTTPStatus.OK, self.state.list_devices_payload(sid, self.client_address[0]))
            return

        if clean_path == "/api/state":
            if not self._require_auth(require_csrf=False):
                return
            try:
                snapshot = self.state.vault.get_snapshot()
                need_sync_missing = not bool(snapshot.get("categories_cross_profile_sync_v1"))
                cats_changed = sync_and_normalize_categories(
                    snapshot,
                    sync_missing_across_profiles=need_sync_missing,
                )
                favs_changed = sync_and_deduplicate_favourite_items(snapshot)
                if cats_changed or favs_changed:
                    def _sync_state(db: Dict[str, Any]) -> None:
                        sync_and_normalize_categories(
                            db,
                            sync_missing_across_profiles=not bool(db.get("categories_cross_profile_sync_v1")),
                        )
                        sync_and_deduplicate_favourite_items(db)

                    self.state.vault.mutate(_sync_state)
                    snapshot = self.state.vault.get_snapshot()
                sid = self._get_session_cookie()
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "data": sanitize_data_for_client(snapshot),
                        "auth": self.state.status(sid, self.client_address[0]),
                        "vault_info": self.state.vault.get_vault_info(),
                        "auto_backup": self.state.backup_manager.get_status(),
                    },
                )
            except VaultLockedError:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})
            return

        if clean_path in {"/api/parcel/orders", "/api/parcels", "/api/orders/parcel"}:
            if not self._require_auth(require_csrf=False):
                return
            query = parse_qs(parsed.query)
            self._handle_list_parcel_orders(query)
            return

        parcel_parts = self._extract_parcel_subpath(clean_path)
        if parcel_parts is not None:
            if not self._require_auth(require_csrf=False):
                return
            if len(parcel_parts) == 1:
                self._handle_get_parcel_order(parcel_parts[0])
            elif len(parcel_parts) == 2 and parcel_parts[1] == "receipt":
                self._handle_get_parcel_receipt(parcel_parts[0])
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "API endpoint not found."})
            return

        if clean_path == "/api/reports/summary":
            if not self._require_auth(require_csrf=False):
                return
            if not self._require_owner_access():
                return
            query = parse_qs(parsed.query)
            self._handle_reports_summary(query)
            return

        if clean_path == "/api/reports/export.csv":
            if not self._require_auth(require_csrf=False):
                return
            if not self._require_owner_access():
                return
            query = parse_qs(parsed.query)
            self._handle_reports_export_csv(query)
            return

        if clean_path == "/api/backup/download":
            if not self._require_auth(require_csrf=False):
                return
            if not self._require_owner_access():
                return
            self._handle_backup_download()
            return

        if clean_path == "/api/backup/status":
            if not self._require_auth(require_csrf=False):
                return
            self._send_json(HTTPStatus.OK, {"ok": True, "auto_backup": self.state.backup_manager.get_status()})
            return

        if path.startswith("/api/"):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "API endpoint not found."})
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        if not self._is_local_allowed():
            return
        parsed = urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json_body()
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        # Auth endpoints
        if path == "/api/auth/setup":
            self._handle_setup(body)
            return
        if path == "/api/auth/unlock":
            self._handle_unlock(body)
            return
        if path == "/api/auth/lock":
            if not self._require_auth(require_csrf=True):
                return
            self.state.lock(reason="manual")
            self._send_json(
                HTTPStatus.OK,
                {"ok": True, "auth": self.state.status(None, self.client_address[0])},
                clear_cookie=True,
            )
            return
        if path == "/api/auth/activity":
            if not self._require_auth(require_csrf=True):
                return
            sid = self._get_session_cookie()
            self._send_json(HTTPStatus.OK, {"ok": True, "auth": self.state.status(sid, self.client_address[0])})
            return
        if path == "/api/backup/restore":
            # Allowed either when unlocked (with CSRF) OR on first-run before any vault exists
            if self.state.vault.is_initialized:
                if not self._require_auth(require_csrf=True):
                    return
            self._handle_backup_restore(body)
            return

        # Authenticated mutations
        if not self._require_auth(require_csrf=True):
            return

        clean_path = path.rstrip("/")
        if clean_path == "/api/auth/owner-unlock":
            self._handle_owner_unlock(body)
        elif clean_path == "/api/auth/owner-lock":
            self._handle_owner_lock()
        elif clean_path == "/api/backup/export":
            self._handle_backup_export_complete(body)
        elif clean_path == "/api/devices/heartbeat":
            self._handle_devices_heartbeat(body)
        elif clean_path == "/api/devices/disconnect":
            self._handle_devices_disconnect(body)
        elif clean_path == "/api/devices/block":
            self._handle_devices_block(body)
        elif clean_path == "/api/devices/unblock":
            self._handle_devices_unblock(body)
        elif clean_path == "/api/devices/label":
            self._handle_devices_label(body)
        elif clean_path == "/api/devices/lan-access":
            self._handle_devices_lan_access(body)
        elif clean_path == "/api/host/shutdown":
            self._handle_host_shutdown()
        elif clean_path == "/api/categories":
            self._handle_create_category(body)
        elif clean_path == "/api/items":
            self._handle_create_item(body)
        elif clean_path == "/api/items/bulk-delete":
            self._handle_bulk_delete_items(body)
        elif clean_path == "/api/bills":
            self._handle_create_bill(body)
        elif clean_path == "/api/bills/cancel":
            bill_id = str(body.get("bill_id", "")).strip()
            self._handle_cancel_bill(bill_id, body)
        elif clean_path.startswith("/api/bills/") and clean_path.endswith("/cancel"):
            bill_id = unquote(clean_path.removeprefix("/api/bills/").removesuffix("/cancel").strip("/"))
            self._handle_cancel_bill(bill_id, body)
        elif clean_path == "/api/kots":
            self._handle_create_standalone_kot(body)
        elif clean_path in {"/api/parcel/kot", "/api/orders/parcel", "/api/parcel/orders", "/api/parcels/kot", "/api/parcels"}:
            body_parcel_id = str(body.get("parcel_id") or body.get("id") or "").strip() or None
            self._handle_parcel_kot(body_parcel_id, body)
        elif clean_path in {"/api/parcel/settle", "/api/parcels/settle"}:
            body_parcel_id = str(body.get("parcel_id") or body.get("id") or "").strip() or None
            self._handle_parcel_settle(body_parcel_id, body)
        elif clean_path in {"/api/parcel/print-bill", "/api/parcels/print-bill"}:
            body_parcel_id = str(body.get("parcel_id") or body.get("id") or "").strip() or None
            self._handle_parcel_print_bill(body_parcel_id, body)
        elif self._extract_parcel_subpath(clean_path) is not None:
            parts = self._extract_parcel_subpath(clean_path) or []
            if len(parts) == 1:
                self._handle_parcel_kot(parts[0], body)
            elif len(parts) == 2:
                parcel_id, action = parts[0], parts[1]
                if action == "kot":
                    self._handle_parcel_kot(parcel_id, body)
                elif action in {"print-bill", "receipt"}:
                    self._handle_parcel_print_bill(parcel_id, body)
                elif action in {"settle", "complete"}:
                    self._handle_parcel_settle(parcel_id, body)
                elif action in {"clear", "cancel"}:
                    self._handle_parcel_clear(parcel_id, body)
                else:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Parcel action not found."})
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Invalid parcel endpoint."})
        elif clean_path == "/api/menu/clear":
            self._handle_clear_menu(body)
        elif clean_path == "/api/menu-cards":
            self._handle_create_menu_card(body)
        elif clean_path == "/api/reports/clear-history":
            if not self._require_owner_access():
                return
            self._handle_clear_history(body)
        elif clean_path == "/api/table-sections":
            self._handle_create_table_section(body)
        elif clean_path.startswith("/api/tables/"):
            parts = [seg for seg in clean_path.removeprefix("/api/tables/").strip("/").split("/") if seg]
            if len(parts) == 2:
                table_id = unquote(parts[0]).strip().upper()
                action = unquote(parts[1]).strip().lower()
                if action == "kot":
                    self._handle_table_kot(table_id, body)
                elif action == "print-bill":
                    self._handle_table_print_bill(table_id, body)
                elif action == "settle":
                    self._handle_table_settle(table_id, body)
                elif action == "clear":
                    self._handle_table_clear(table_id, body)
                elif action in {
                    "transfer",
                    "shift",
                    "change",
                    "move",
                    "change_table",
                    "change-table",
                    "move_table",
                    "move-table",
                }:
                    self._handle_table_transfer(table_id, body)
                else:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Table action not found."})
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Invalid table endpoint."})
        else:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "API endpoint not found."})

    def do_PUT(self) -> None:
        if not self._is_local_allowed():
            return
        if not self._require_auth(require_csrf=True):
            return

        parsed = urlparse(self.path)
        path = parsed.path
        clean_path = path.rstrip("/") or "/"

        try:
            body = self._read_json_body()
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        parcel_parts = self._extract_parcel_subpath(clean_path)
        if clean_path == "/api/settings":
            self._handle_update_settings(body)
        elif parcel_parts is not None:
            if len(parcel_parts) == 1:
                self._handle_parcel_kot(parcel_parts[0], body)
            elif len(parcel_parts) == 2:
                parcel_id, action = parcel_parts[0], parcel_parts[1]
                if action in {"complete", "settle"}:
                    self._handle_parcel_settle(parcel_id, body)
                elif action == "kot":
                    self._handle_parcel_kot(parcel_id, body)
                elif action in {"print-bill", "receipt"}:
                    self._handle_parcel_print_bill(parcel_id, body)
                elif action in {"cancel", "clear"}:
                    self._handle_parcel_clear(parcel_id, body)
                else:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "Parcel action not found."})
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Invalid parcel endpoint."})
        elif clean_path.startswith("/api/menu-cards/"):
            card_id = unquote(clean_path.removeprefix("/api/menu-cards/").strip("/"))
            self._handle_update_menu_card(card_id, body)
        elif clean_path.startswith("/api/table-sections/"):
            sec_id = unquote(clean_path.removeprefix("/api/table-sections/").strip("/")).upper()
            self._handle_update_table_section(sec_id, body)
        elif clean_path.startswith("/api/categories/"):
            cat_id = clean_path.removeprefix("/api/categories/").strip("/")
            self._handle_update_category(cat_id, body)
        elif clean_path.startswith("/api/items/"):
            item_id = clean_path.removeprefix("/api/items/").strip("/")
            self._handle_update_item(item_id, body)
        elif clean_path.startswith("/api/bills/"):
            bill_id = unquote(clean_path.removeprefix("/api/bills/").strip("/"))
            self._handle_update_bill(bill_id, body)
        else:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "API endpoint not found."})

    def do_DELETE(self) -> None:
        if not self._is_local_allowed():
            return
        if not self._require_auth(require_csrf=True):
            return

        parsed = urlparse(self.path)
        path = parsed.path
        clean_path = path.rstrip("/") or "/"
        query = parse_qs(parsed.query)

        parcel_parts = self._extract_parcel_subpath(clean_path)
        if parcel_parts is not None:
            if len(parcel_parts) == 1:
                try:
                    delete_body = self._read_json_body()
                except ValueError:
                    delete_body = {}
                if not delete_body.get("reason") and query.get("reason"):
                    delete_body["reason"] = (query.get("reason") or [""])[0]
                self._handle_parcel_clear(parcel_parts[0], delete_body)
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Invalid parcel endpoint."})
            return

        if clean_path.startswith("/api/categories/"):
            cat_id = clean_path.removeprefix("/api/categories/").strip("/")
            mode = (query.get("mode") or [""])[0]
            self._handle_delete_category(cat_id, mode)
        elif clean_path.startswith("/api/menu-cards/"):
            card_id = unquote(clean_path.removeprefix("/api/menu-cards/").strip("/"))
            self._handle_delete_menu_card(card_id)
        elif clean_path.startswith("/api/table-sections/"):
            sec_id = unquote(clean_path.removeprefix("/api/table-sections/").strip("/")).upper()
            self._handle_delete_table_section(sec_id)
        elif clean_path.startswith("/api/items/"):
            item_id = clean_path.removeprefix("/api/items/").strip("/")
            self._handle_delete_item(item_id)
        elif clean_path.startswith("/api/bills/"):
            bill_id = clean_path.removeprefix("/api/bills/").strip("/")
            self._handle_delete_bill(bill_id)
        else:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "API endpoint not found."})

    # ---- Auth handlers ----

    def _handle_setup(self, body: Dict[str, Any]) -> None:
        password = body.get("password", "")
        confirm = body.get("confirm_password", "")
        restaurant_name = str(body.get("restaurant_name", "Happi Family Dhaba")).strip()[:80]
        currency = str(body.get("currency", "₹")).strip()[:6] or "₹"
        raw_tax = body.get("default_tax_rate", 5.0)

        if not isinstance(password, str) or len(password) < 8:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Master password must be at least 8 characters."})
            return
        if password != confirm:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Passwords do not match."})
            return
        try:
            tax_rate = float(raw_tax)
            if tax_rate < 0 or tax_rate > 100:
                raise ValueError()
        except (ValueError, TypeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Tax rate must be between 0 and 100."})
            return

        try:
            client_ip = self.client_address[0]
            ua = (self.headers.get("User-Agent") or "").strip()
            sid, csrf, data = self.state.setup(
                password=password,
                restaurant_name=restaurant_name,
                currency=currency,
                default_tax_rate=tax_rate,
                client_ip=client_ip,
                user_agent=ua,
            )
            self._send_json(
                HTTPStatus.CREATED,
                {
                    "ok": True,
                    "data": data,
                    "auth": self.state.status(sid, client_ip),
                    "vault_info": self.state.vault.get_vault_info(),
                    "auto_backup": self.state.backup_manager.get_status(),
                },
                set_cookie=sid,
            )
        except VaultAlreadyInitializedError as exc:
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except (ValueError, VaultError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

    def _handle_unlock(self, body: Dict[str, Any]) -> None:
        password = body.get("password", "")
        if not isinstance(password, str) or not password:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Please enter your master password."})
            return
        try:
            client_ip = self.client_address[0]
            ua = (self.headers.get("User-Agent") or "").strip()
            prev_sid = self._get_session_cookie()
            sid, csrf, data = self.state.unlock(
                password,
                client_ip=client_ip,
                user_agent=ua,
                prev_sid=prev_sid,
            )
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "data": data,
                    "auth": self.state.status(sid, client_ip),
                    "vault_info": self.state.vault.get_vault_info(),
                    "auto_backup": self.state.backup_manager.get_status(),
                },
                set_cookie=sid,
            )
        except PermissionError as exc:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc), "blocked_by_host": True})
        except VaultNotInitializedError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except InvalidPasswordError as exc:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": str(exc)})
        except VaultError as exc:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})

    def _handle_owner_unlock(self, body: Dict[str, Any]) -> None:
        credential = body.get("credential")
        if credential is None:
            credential = body.get("password") or ""
        if not isinstance(credential, str) or not credential.strip():
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Please enter your Master Password."})
            return
        sid = self._get_session_cookie()
        try:
            ok = self.state.verify_owner_session(sid, credential)
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})
            return
        if not ok:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Incorrect Master Password."})
            return
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "owner_verified": True,
                "auth": self.state.status(sid, self.client_address[0]),
            },
        )

    def _handle_owner_lock(self) -> None:
        sid = self._get_session_cookie()
        self.state.lock_owner_session(sid)
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "owner_verified": False,
                "auth": self.state.status(sid, self.client_address[0]),
            },
        )

    # ---- Connected Devices & Host Laptop Management ----

    def _handle_devices_heartbeat(self, body: Dict[str, Any]) -> None:
        sid = self._get_session_cookie()
        view = body.get("view")
        action = body.get("action")
        self.state.touch_session(
            sid,
            view=str(view) if view else None,
            action=str(action) if action else None,
            client_ip=self.client_address[0],
            user_agent=(self.headers.get("User-Agent") or "").strip(),
        )
        counts = self.state.get_device_counts()
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "is_host_laptop": _is_host_laptop_ip(self.client_address[0]),
                "data_updated_at": self.state.vault.get_updated_at(),
                **counts,
            },
        )

    def _handle_devices_disconnect(self, body: Dict[str, Any]) -> None:
        if not self._require_host_laptop():
            return
        sid = self._get_session_cookie()
        if bool(body.get("all_others")):
            count = self.state.disconnect_all_other_devices(sid, reason="disconnected")
            payload = self.state.list_devices_payload(sid, self.client_address[0])
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "disconnected_count": count,
                    "devices_state": payload,
                },
            )
            return
        device_id = str(body.get("device_id", "")).strip()
        try:
            res = self.state.disconnect_device(device_id, sid)
            payload = self.state.list_devices_payload(sid, self.client_address[0])
            self._send_json(HTTPStatus.OK, {"ok": True, **res, "devices_state": payload})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc).strip("'")})

    def _handle_devices_block(self, body: Dict[str, Any]) -> None:
        if not self._require_host_laptop():
            return
        sid = self._get_session_cookie()
        ip = str(body.get("ip", "")).strip()
        try:
            res = self.state.block_ip(ip)
            payload = self.state.list_devices_payload(sid, self.client_address[0])
            self._send_json(HTTPStatus.OK, {"ok": True, **res, "devices_state": payload})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

    def _handle_devices_unblock(self, body: Dict[str, Any]) -> None:
        if not self._require_host_laptop():
            return
        sid = self._get_session_cookie()
        ip = str(body.get("ip", "")).strip()
        try:
            res = self.state.unblock_ip(ip)
            payload = self.state.list_devices_payload(sid, self.client_address[0])
            self._send_json(HTTPStatus.OK, {"ok": True, **res, "devices_state": payload})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

    def _handle_devices_label(self, body: Dict[str, Any]) -> None:
        if not self._require_host_laptop():
            return
        sid = self._get_session_cookie()
        ip = str(body.get("ip", "")).strip()
        label = str(body.get("label", ""))
        try:
            res = self.state.set_device_label(ip, label)
            payload = self.state.list_devices_payload(sid, self.client_address[0])
            self._send_json(HTTPStatus.OK, {"ok": True, **res, "devices_state": payload})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

    def _handle_devices_lan_access(self, body: Dict[str, Any]) -> None:
        if not self._require_host_laptop():
            return
        if "allow_lan_devices" not in body:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "allow_lan_devices boolean is required."})
            return
        sid = self._get_session_cookie()
        res = self.state.set_allow_lan_devices(bool(body.get("allow_lan_devices")))
        payload = self.state.list_devices_payload(sid, self.client_address[0])
        self._send_json(HTTPStatus.OK, {"ok": True, **res, "devices_state": payload})

    def _handle_host_shutdown(self) -> None:
        if not self._require_host_laptop():
            return
        # Lock & wipe encryption key before stopping the server
        self.state.lock(reason="shutdown")
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "shutting_down": True,
                "message": "Vault locked and POS server is shutting down on the laptop.",
            },
            clear_cookie=True,
        )
        srv = self.server

        def _stop_server() -> None:
            time.sleep(0.25)
            try:
                srv.shutdown()
            except Exception:
                pass

        threading.Thread(target=_stop_server, daemon=True).start()

    # ---- Settings ----

    def _handle_update_settings(self, body: Dict[str, Any]) -> None:
        name = str(body.get("restaurant_name", "")).strip()[:80]
        currency = str(body.get("currency", "₹")).strip()[:6] or "₹"
        address_line1 = str(body.get("address_line1", "")).strip()[:120]
        address_line2 = str(body.get("address_line2", "")).strip()[:120]
        phone = str(body.get("phone", "")).strip()[:60]
        gstin = str(body.get("gstin", "")).strip()[:40]
        cashier_name = str(body.get("cashier_name", "biller")).strip()[:40] or "biller"
        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Restaurant name is required."})
            return
        try:
            tax_rate = float(body.get("default_tax_rate", 0))
            if tax_rate < 0 or tax_rate > 100:
                raise ValueError()
        except (ValueError, TypeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Tax rate must be between 0 and 100."})
            return

        reset_bills_daily = bool(body.get("reset_bills_daily", True))

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev = db.get("settings", {})
            updated = {
                "restaurant_name": name,
                "address_line1": address_line1 if "address_line1" in body else prev.get("address_line1", ""),
                "address_line2": address_line2 if "address_line2" in body else prev.get("address_line2", ""),
                "phone": phone if "phone" in body else prev.get("phone", ""),
                "gstin": gstin if "gstin" in body else prev.get("gstin", ""),
                "cashier_name": cashier_name if "cashier_name" in body else prev.get("cashier_name", "biller"),
                "currency": currency,
                "default_tax_rate": round(tax_rate, 2),
                "reset_bills_daily": reset_bills_daily,
            }
            db["settings"] = updated
            return dict(updated)

        try:
            settings = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, {"settings": settings})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Menu Cards (Custom Menus) ----

    def _valid_menu_profiles(self, db: Dict[str, Any]) -> set[str]:
        ids = set(ALLOWED_MENU_PROFILES)
        for card in db.get("menu_cards", []):
            cid = str(card.get("id", "")).strip()
            if cid:
                ids.add(cid)
        return ids

    def _get_menu_card_name(self, db: Dict[str, Any], profile_id: str) -> str:
        for card in db.get("menu_cards", []):
            if str(card.get("id", "")) == profile_id:
                return str(card.get("name", profile_id))
        if profile_id == "a_section":
            return "A-Section Menu"
        return "Default Menu (G-Tables & Parcel)"

    def _handle_create_menu_card(self, body: Dict[str, Any]) -> None:
        name = str(body.get("name", "")).strip()[:50]
        copy_from = str(body.get("copy_from", "")).strip()

        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Menu Card name is required."})
            return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            cards = db.setdefault("menu_cards", [])
            for existing in cards:
                if str(existing.get("name", "")).strip().lower() == name.lower():
                    raise ValueError(f'A Menu Card named "{name}" already exists.')

            valid_profiles = self._valid_menu_profiles(db)
            if copy_from and copy_from not in valid_profiles:
                raise ValueError("Selected source menu card to copy from does not exist.")

            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            card_id = f"menu_{uuid.uuid4().hex[:8]}"
            new_card = {
                "id": card_id,
                "name": name,
                "description": f"Custom Menu Card — {name}",
                "is_default": False,
                "created_at": now,
            }
            cards.append(new_card)

            copied_cats = 0
            copied_items = 0
            if copy_from:
                cat_id_map: Dict[str, str] = {}
                src_cats = [
                    c for c in db.get("categories", [])
                    if c.get("menu_profile", "default") == copy_from
                ]
                for sc in src_cats:
                    new_cid = f"cat_{uuid.uuid4().hex[:10]}"
                    cat_id_map[sc["id"]] = new_cid
                    db["categories"].append(
                        {
                            "id": new_cid,
                            "name": sc.get("name", "Category"),
                            "color": sc.get("color", "#d97706"),
                            "menu_profile": card_id,
                            "created_at": now,
                        }
                    )
                    copied_cats += 1

                src_items = [
                    i for i in db.get("items", [])
                    if i.get("menu_profile", "default") == copy_from
                ]
                for si in src_items:
                    old_cid = si.get("category_id", "")
                    db["items"].append(
                        {
                            "id": f"itm_{uuid.uuid4().hex[:10]}",
                            "name": si.get("name", "Item"),
                            "category_id": cat_id_map.get(old_cid, ""),
                            "menu_profile": card_id,
                            "price": float(si.get("price", 0)),
                            "tax_exempt": bool(si.get("tax_exempt", False)),
                            "is_favourite": bool(si.get("is_favourite", False)),
                            "description": str(si.get("description", "")),
                            "available": bool(si.get("available", True)),
                            "created_at": now,
                        }
                    )
                    copied_items += 1

            sync_and_deduplicate_favourite_items(db)
            return {
                "menu_card": new_card,
                "copied_categories": copied_cats,
                "copied_items": copied_items,
            }

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.CREATED, res)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_update_menu_card(self, card_id: str, body: Dict[str, Any]) -> None:
        name = str(body.get("name", "")).strip()[:50]
        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Menu Card name is required."})
            return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            cards = db.setdefault("menu_cards", [])
            target = next((c for c in cards if str(c.get("id", "")) == card_id), None)
            if target is None:
                raise KeyError("Menu Card not found.")
            for c in cards:
                if str(c.get("id", "")) != card_id and str(c.get("name", "")).strip().lower() == name.lower():
                    raise ValueError(f'A Menu Card named "{name}" already exists.')
            target["name"] = name
            if not target.get("is_default"):
                target["description"] = f"Custom Menu Card — {name}"
            return {"menu_card": target}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_delete_menu_card(self, card_id: str) -> None:
        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            cards = db.setdefault("menu_cards", [])
            idx = next((i for i, c in enumerate(cards) if str(c.get("id", "")) == card_id), None)
            if idx is None:
                raise KeyError("Menu Card not found.")
            card = cards[idx]
            if card.get("is_default") or card_id in {"default", "a_section"}:
                raise ValueError("Built-in default menu cards cannot be deleted.")

            assigned_sections = [
                str(s.get("name") or s.get("id"))
                for s in db.get("table_sections", [])
                if str(s.get("menu_profile", "default")) == card_id
            ]
            if assigned_sections:
                raise PermissionError(
                    f"Cannot delete this Menu Card while assigned to table section(s): {', '.join(assigned_sections)}. Reassign or delete those sections first."
                )

            before_items = len(db.get("items", []))
            before_cats = len(db.get("categories", []))
            db["items"] = [i for i in db.get("items", []) if i.get("menu_profile", "default") != card_id]
            db["categories"] = [c for c in db.get("categories", []) if c.get("menu_profile", "default") != card_id]
            cards.pop(idx)
            return {
                "deleted_card_id": card_id,
                "removed_items": before_items - len(db["items"]),
                "removed_categories": before_cats - len(db["categories"]),
            }

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except PermissionError as exc:
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Categories ----

    def _resolve_or_sync_category_for_profile(
        self,
        db: Dict[str, Any],
        raw_category_id: str,
        menu_profile: str,
        raw_category_name: str = "",
    ) -> Tuple[Optional[Dict[str, Any]], bool]:
        """
        Resolve a category reference (ID or name) into a category belonging to `menu_profile`.
        Returns (category_dict_or_None, is_favourite_category).
        Handles case/whitespace variations (e.g., "VEG CURRIES" vs "Veg Curries") and
        cross-profile category IDs by mapping or syncing into `menu_profile`.
        """
        cid = str(raw_category_id or "").strip()
        cname_hint = clean_category_name(raw_category_name)
        if not cid and not cname_hint:
            return None, False

        cats = db.setdefault("categories", [])

        def _find_in_profile_by_name(name_text: str) -> Optional[Dict[str, Any]]:
            ekey = normalize_category_key(name_text)
            lkey = normalize_category_loose_key(name_text)
            if not ekey:
                return None
            for c in cats:
                if (str(c.get("menu_profile") or "default").strip() or "default") != menu_profile:
                    continue
                if normalize_category_key(c.get("name")) == ekey:
                    return c
            for c in cats:
                if (str(c.get("menu_profile") or "default").strip() or "default") != menu_profile:
                    continue
                if normalize_category_loose_key(c.get("name")) == lkey:
                    return c
            return None

        if cid:
            exact_cat = next((c for c in cats if str(c.get("id") or "").strip() == cid), None)
            if exact_cat is not None:
                if _is_favourite_category_name(exact_cat.get("name")):
                    return exact_cat, True
                exact_prof = str(exact_cat.get("menu_profile") or "default").strip() or "default"
                if exact_prof == menu_profile:
                    return exact_cat, False
                # Cross-profile category ID: map to matching category in target profile, or sync it
                mapped = _find_in_profile_by_name(str(exact_cat.get("name") or ""))
                if mapped is not None:
                    return mapped, _is_favourite_category_name(mapped.get("name"))
                synced = {
                    "id": f"cat_{uuid.uuid4().hex[:10]}",
                    "name": clean_category_name(exact_cat.get("name")) or "Category",
                    "color": str(exact_cat.get("color") or "#d97706"),
                    "menu_profile": menu_profile,
                    "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                }
                cats.append(synced)
                return synced, False

            # Fallback: raw_category_id might actually be a category name (e.g., "VEG CURRIES")
            if _is_favourite_category_name(cid):
                return None, True
            by_name = _find_in_profile_by_name(cid)
            if by_name is not None:
                return by_name, _is_favourite_category_name(by_name.get("name"))
            raise ValueError("Selected category does not exist.")

        if _is_favourite_category_name(cname_hint):
            return None, True
        by_hint = _find_in_profile_by_name(cname_hint)
        if by_hint is not None:
            return by_hint, _is_favourite_category_name(by_hint.get("name"))
        return None, False

    def _handle_create_category(self, body: Dict[str, Any]) -> None:
        name = clean_category_name(body.get("name", ""), max_len=50)
        color = str(body.get("color", "#d97706")).strip()
        menu_profile = str(body.get("menu_profile", "all")).strip() or "all"
        sync_all_raw = body.get("sync_all_profiles")
        sync_all = True if sync_all_raw is None else bool(sync_all_raw)
        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Category name is required."})
            return
        if color not in ALLOWED_CATEGORY_COLORS:
            color = "#d97706"

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            valid_profiles = self._valid_menu_profiles(db)
            all_profiles = get_all_menu_profile_ids(db)
            if menu_profile not in {"all", "both"} and menu_profile not in valid_profiles:
                raise LookupError("Invalid menu card.")

            if menu_profile == "all" or sync_all:
                target_profiles = list(all_profiles)
                if menu_profile not in {"all", "both"} and menu_profile in target_profiles:
                    target_profiles.remove(menu_profile)
                    target_profiles.insert(0, menu_profile)
            elif menu_profile == "both":
                target_profiles = [p for p in ("default", "a_section") if p in valid_profiles]
            else:
                target_profiles = [menu_profile]

            name_key = normalize_category_key(name)
            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            created_list: List[Dict[str, Any]] = []
            existing_by_prof: Dict[str, Dict[str, Any]] = {}

            for prof in target_profiles:
                existing_match = next(
                    (
                        c
                        for c in db["categories"]
                        if (str(c.get("menu_profile") or "default").strip() or "default") == prof
                        and normalize_category_key(c.get("name")) == name_key
                    ),
                    None,
                )
                if existing_match is not None:
                    existing_by_prof[prof] = existing_match
                    continue
                cat = {
                    "id": f"cat_{uuid.uuid4().hex[:10]}",
                    "name": name,
                    "color": color,
                    "menu_profile": prof,
                    "created_at": now,
                }
                db["categories"].append(cat)
                created_list.append(cat)

            if not created_list:
                if len(target_profiles) > 1:
                    raise ValueError(f'Category "{name}" already exists in all menus.')
                raise ValueError(f'Category "{name}" already exists in this menu.')

            primary_prof = menu_profile if menu_profile not in {"all", "both"} else "default"
            primary_cat = (
                next((c for c in created_list if c.get("menu_profile") == primary_prof), None)
                or existing_by_prof.get(primary_prof)
                or created_list[0]
            )
            return {
                "category": primary_cat,
                "synced_categories": created_list,
                "synced_profiles": [c["menu_profile"] for c in created_list],
            }

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.CREATED, res)
        except LookupError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_update_category(self, cat_id: str, body: Dict[str, Any]) -> None:
        name = clean_category_name(body.get("name", ""), max_len=50)
        color = str(body.get("color", "")).strip()
        sync_all_raw = body.get("sync_all_profiles")
        sync_all = True if sync_all_raw is None else bool(sync_all_raw)
        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Category name is required."})
            return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            target = next((c for c in db["categories"] if str(c.get("id") or "").strip() == cat_id), None)
            if target is None:
                raise KeyError("Category not found.")
            target_profile = str(target.get("menu_profile") or "default").strip() or "default"
            old_key = normalize_category_key(target.get("name"))
            new_key = normalize_category_key(name)
            for c in db["categories"]:
                if (
                    str(c.get("id") or "").strip() != cat_id
                    and (str(c.get("menu_profile") or "default").strip() or "default") == target_profile
                    and normalize_category_key(c.get("name")) == new_key
                ):
                    raise ValueError(f'Category "{name}" already exists in this menu.')
            target["name"] = name
            if color in ALLOWED_CATEGORY_COLORS:
                target["color"] = color

            # Keep matching synced categories across other menu sections aligned on rename/recolor
            if sync_all and old_key and not _is_favourite_category_name(target.get("name")):
                for other in db["categories"]:
                    other_id = str(other.get("id") or "").strip()
                    other_prof = str(other.get("menu_profile") or "default").strip() or "default"
                    if other_id == cat_id or other_prof == target_profile:
                        continue
                    if normalize_category_key(other.get("name")) != old_key:
                        continue
                    has_conflict = any(
                        str(c.get("id") or "").strip() != other_id
                        and (str(c.get("menu_profile") or "default").strip() or "default") == other_prof
                        and normalize_category_key(c.get("name")) == new_key
                        for c in db["categories"]
                    )
                    if not has_conflict:
                        other["name"] = name
                        if color in ALLOWED_CATEGORY_COLORS:
                            other["color"] = color

            return target

        try:
            updated = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, {"category": updated})
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_delete_category(self, cat_id: str, mode: str) -> None:
        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            idx = next((i for i, c in enumerate(db["categories"]) if c["id"] == cat_id), None)
            if idx is None:
                raise KeyError("Category not found.")
            cat_obj = db["categories"][idx]
            if _is_favourite_category_name(cat_obj.get("name")):
                raise ValueError(
                    "The built-in Favourite category cannot be deleted. To remove items from Favourite, toggle the star or uncheck 'Show in Favourite' on those items."
                )
            attached = [item for item in db["items"] if item.get("category_id") == cat_id]
            if attached and mode not in {"delete_items", "uncategorize"}:
                raise RuntimeError(f"{len(attached)}")
            db["categories"].pop(idx)
            if mode == "delete_items":
                db["items"] = [item for item in db["items"] if item.get("category_id") != cat_id]
            elif mode == "uncategorize":
                for item in db["items"]:
                    if item.get("category_id") == cat_id:
                        item["category_id"] = ""
            return {"deleted_id": cat_id, "affected_items": len(attached)}

        try:
            result = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, result)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except RuntimeError as exc:
            count = int(str(exc))
            self._send_json(
                HTTPStatus.CONFLICT,
                {
                    "error": f"This category has {count} menu item(s). Choose whether to delete them or keep them uncategorized.",
                    "item_count": count,
                },
            )
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Menu Items ----

    def _handle_create_item(self, body: Dict[str, Any]) -> None:
        name = str(body.get("name", "")).strip()[:80]
        raw_category_id = str(body.get("category_id", "")).strip()
        raw_main_category_id = str(body.get("main_category_id", "")).strip()
        raw_category_name = str(body.get("category_name") or body.get("category") or "").strip()
        description = str(body.get("description", "")).strip()[:160]
        available = bool(body.get("available", True))
        tax_exempt = bool(body.get("tax_exempt", False))
        is_favourite_req = bool(
            body.get("is_favourite")
            or body.get("favourite")
            or body.get("is_favorite")
            or body.get("favorite")
        )
        menu_profile = str(body.get("menu_profile", "default")).strip() or "default"

        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Item name is required."})
            return
        try:
            raw_price = body.get("price")
            if raw_price is None or str(raw_price).strip() == "":
                raise ValueError("Item price is required.")
            p_dec = _money(raw_price)
            if p_dec < Decimal("0.00"):
                raise ValueError("Item price cannot be negative.")
            price_val = float(p_dec)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            if menu_profile not in self._valid_menu_profiles(db):
                raise ValueError("Invalid menu card.")

            category_id = ""
            is_favourite = is_favourite_req

            if raw_category_id or raw_category_name:
                resolved_cat, is_fav_cat = self._resolve_or_sync_category_for_profile(
                    db, raw_category_id, menu_profile, raw_category_name=raw_category_name
                )
                if is_fav_cat:
                    # Assigning under Favourite marks is_favourite=True instead of creating a Favourite-only category link
                    is_favourite = True
                    category_id = ""
                elif resolved_cat is not None:
                    category_id = str(resolved_cat["id"]).strip()

            if not category_id and raw_main_category_id:
                resolved_main, is_fav_main = self._resolve_or_sync_category_for_profile(
                    db, raw_main_category_id, menu_profile
                )
                if resolved_main is not None and not is_fav_main:
                    category_id = str(resolved_main["id"]).strip()

            # Enforce single shared item per menu card: link/update existing matching item instead of duplicating
            norm_name = _normalize_item_match_name(name)
            same_profile_matches = [
                it
                for it in db["items"]
                if (it.get("menu_profile") or "default") == menu_profile
                and _normalize_item_match_name(it.get("name")) == norm_name
            ]

            existing: Optional[Dict[str, Any]] = None
            if same_profile_matches:
                if category_id:
                    # Prefer exact same main category, or upgrade an existing Favourite-only/uncategorized item
                    existing = next(
                        (it for it in same_profile_matches if str(it.get("category_id") or "").strip() == category_id),
                        None,
                    )
                    if existing is None:
                        existing = next(
                            (it for it in same_profile_matches if not str(it.get("category_id") or "").strip()),
                            None,
                        )
                else:
                    # Added under Favourite (or uncategorized): link to existing main-category item (prefer matching price)
                    existing = next(
                        (
                            it
                            for it in same_profile_matches
                            if str(it.get("category_id") or "").strip()
                            and abs(float(it.get("price", 0) or 0) - price_val) < 0.005
                        ),
                        None,
                    )
                    if existing is None:
                        existing = next(
                            (it for it in same_profile_matches if str(it.get("category_id") or "").strip()),
                            None,
                        )
                    if existing is None:
                        existing = same_profile_matches[0]

            if existing is not None:
                if not existing.get("name"):
                    existing["name"] = name
                if category_id:
                    existing["category_id"] = category_id
                existing["price"] = price_val
                existing["tax_exempt"] = tax_exempt
                if description or not existing.get("description"):
                    existing["description"] = description
                existing["available"] = available
                existing["is_favourite"] = bool(existing.get("is_favourite", False) or is_favourite)
                sync_and_deduplicate_favourite_items(db)
                return {"item": existing, "linked_existing": True}

            item = {
                "id": f"itm_{uuid.uuid4().hex[:10]}",
                "name": name,
                "category_id": category_id,
                "menu_profile": menu_profile,
                "price": price_val,
                "tax_exempt": tax_exempt,
                "is_favourite": is_favourite,
                "description": description,
                "available": available,
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            }
            db["items"].append(item)
            return {"item": item, "linked_existing": False}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.CREATED, res)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_update_item(self, item_id: str, body: Dict[str, Any]) -> None:
        name = str(body.get("name", "")).strip()[:80]
        raw_category_id = str(body.get("category_id", "")).strip()
        raw_category_name = str(body.get("category_name") or body.get("category") or "").strip()
        description = str(body.get("description", "")).strip()[:160]
        available = bool(body.get("available", True))
        has_tax_exempt = "tax_exempt" in body
        tax_exempt = bool(body.get("tax_exempt", False))
        has_is_favourite = any(k in body for k in ("is_favourite", "favourite", "is_favorite", "favorite"))
        is_favourite_val = bool(
            body.get("is_favourite")
            or body.get("favourite")
            or body.get("is_favorite")
            or body.get("favorite")
        )
        raw_profile = body.get("menu_profile")
        if raw_profile is not None:
            requested_profile = str(raw_profile).strip() or "default"
        else:
            requested_profile = None

        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Item name is required."})
            return
        try:
            raw_price = body.get("price")
            if raw_price is None or str(raw_price).strip() == "":
                raise ValueError("Item price is required.")
            p_dec = _money(raw_price)
            if p_dec < Decimal("0.00"):
                raise ValueError("Item price cannot be negative.")
            price_val = float(p_dec)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            target = next((i for i in db["items"] if i["id"] == item_id), None)
            if target is None:
                raise KeyError("Menu item not found.")
            final_profile = requested_profile or (str(target.get("menu_profile") or "default").strip() or "default")
            if final_profile not in self._valid_menu_profiles(db):
                raise ValueError("Invalid menu card.")

            category_id = ""
            next_is_favourite = is_favourite_val if has_is_favourite else bool(target.get("is_favourite", False))

            if raw_category_id or raw_category_name:
                resolved_cat, is_fav_cat = self._resolve_or_sync_category_for_profile(
                    db, raw_category_id, final_profile, raw_category_name=raw_category_name
                )
                if is_fav_cat:
                    # Selecting Favourite as category preserves existing main category (if any) and sets is_favourite=True
                    next_is_favourite = True
                    prev_cid = str(target.get("category_id") or "").strip()
                    prev_cat = next((c for c in db["categories"] if str(c.get("id") or "").strip() == prev_cid), None)
                    if (
                        prev_cat is not None
                        and (str(prev_cat.get("menu_profile") or "default").strip() or "default") == final_profile
                        and not _is_favourite_category_name(prev_cat.get("name"))
                    ):
                        category_id = prev_cid
                    else:
                        category_id = ""
                elif resolved_cat is not None:
                    category_id = str(resolved_cat["id"]).strip()

            target["name"] = name
            target["category_id"] = category_id
            target["menu_profile"] = final_profile
            target["price"] = price_val
            if has_tax_exempt:
                target["tax_exempt"] = tax_exempt
            target["is_favourite"] = next_is_favourite
            for legacy_fav_key in ("favourite", "is_favorite", "favorite"):
                target.pop(legacy_fav_key, None)
            target.pop("ac_price", None)
            target["description"] = description
            target["available"] = available
            sync_and_deduplicate_favourite_items(db)
            return target

        try:
            updated = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, {"item": updated})
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_delete_item(self, item_id: str) -> None:
        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            idx = next((i for i, item in enumerate(db["items"]) if item["id"] == item_id), None)
            if idx is None:
                raise KeyError("Menu item not found.")
            db["items"].pop(idx)
            return {"deleted_id": item_id}

        try:
            result = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, result)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_bulk_delete_items(self, body: Dict[str, Any]) -> None:
        raw_ids = body.get("ids")
        if not isinstance(raw_ids, list) or len(raw_ids) == 0:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Select at least one menu item to delete."})
            return
        id_set = {str(x).strip() for x in raw_ids if str(x).strip()}
        if not id_set:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Select at least one menu item to delete."})
            return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            before = len(db["items"])
            db["items"] = [item for item in db["items"] if item.get("id") not in id_set]
            deleted_count = before - len(db["items"])
            return {"deleted_count": deleted_count}

        try:
            result = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, result)
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Clear menu ----

    def _handle_clear_menu(self, body: Optional[Dict[str, Any]] = None) -> None:
        raw_profile = str((body or {}).get("menu_profile", "")).strip()

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            if raw_profile and raw_profile not in self._valid_menu_profiles(db):
                raise ValueError("Invalid menu card.")
            if raw_profile:
                before_items = len(db.get("items", []))
                before_cats = len(db.get("categories", []))
                db["items"] = [
                    i for i in db.get("items", []) if i.get("menu_profile", "default") != raw_profile
                ]
                db["categories"] = [
                    c for c in db.get("categories", []) if c.get("menu_profile", "default") != raw_profile
                ]
                return {
                    "menu_profile": raw_profile,
                    "removed_items": before_items - len(db["items"]),
                    "removed_categories": before_cats - len(db["categories"]),
                }
            removed_items = len(db.get("items", []))
            removed_cats = len(db.get("categories", []))
            db["items"] = []
            db["categories"] = []
            return {"removed_items": removed_items, "removed_categories": removed_cats}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Order / Bill calculation helpers ----

    def _compute_lines_and_totals(
        self,
        db: Dict[str, Any],
        raw_lines: List[Dict[str, Any]],
        raw_tax_rate: Any,
        existing_lines_map: Optional[Dict[str, Dict[str, Any]]] = None,
        price_tier: str = "regular",
        menu_profile: Optional[str] = None,
        raw_discount_type: Any = "fixed",
        raw_discount_value: Any = 0,
        allow_custom_prices: bool = False,
    ) -> Tuple[List[Dict[str, Any]], Decimal, Decimal, Decimal, Decimal]:
        if raw_tax_rate is None:
            tax_rate_dec = _money(db["settings"].get("default_tax_rate", 5.0))
        else:
            tax_rate_dec = _money(raw_tax_rate)
        if tax_rate_dec < Decimal("0.00") or tax_rate_dec > Decimal("100.00"):
            raise ValueError("Tax rate must be between 0% and 100%.")

        items_by_id = {i["id"]: i for i in db["items"]}
        cats_by_id = {c["id"]: c for c in db.get("categories", []) if c.get("id")}
        parcel_cat_name = next(
            (
                str(c.get("name", "")).strip()
                for c in db.get("categories", [])
                if str(c.get("name", "")).strip().lower() in {"parcel", "parcel / extras", "parcel/extras"}
            ),
            "Parcel / Extras",
        )
        existing_lines_map = existing_lines_map or {}
        expected_profile = menu_profile or ("a_section" if price_tier == "ac" else "default")

        # Build canonical item ID lookup within expected_profile so Favourite & main-category lines always unify
        main_item_by_norm: Dict[str, Dict[str, Any]] = {}
        for it in db["items"]:
            if (it.get("menu_profile") or "default") != expected_profile:
                continue
            cid = str(it.get("category_id") or "").strip()
            cat_o = cats_by_id.get(cid)
            if cat_o is not None and not _is_favourite_category_name(cat_o.get("name")):
                nkey = _normalize_item_match_name(it.get("name"))
                if nkey and nkey not in main_item_by_norm:
                    main_item_by_norm[nkey] = it

        def _canonicalize_line_item_id(raw_id: str) -> str:
            it = items_by_id.get(raw_id)
            if it is None:
                return raw_id
            if (it.get("menu_profile") or "default") != expected_profile:
                return raw_id
            cid = str(it.get("category_id") or "").strip()
            cat_o = cats_by_id.get(cid)
            if cat_o is None or _is_favourite_category_name(cat_o.get("name")):
                nkey = _normalize_item_match_name(it.get("name"))
                canon = main_item_by_norm.get(nkey)
                if canon is not None:
                    return str(canon["id"])
            return raw_id

        # Merge duplicate item lines (by item_id, or by (item_id, custom unit_price) when editing rates)
        merged_entries: Dict[Tuple[str, Optional[Decimal]], Dict[str, Any]] = {}
        order_of_keys: List[Tuple[str, Optional[Decimal]]] = []
        for entry in raw_lines:
            if not isinstance(entry, dict):
                raise ValueError("Invalid line item format.")
            raw_item_id = str(entry.get("item_id") or entry.get("id") or "").strip()
            item_id = _canonicalize_line_item_id(raw_item_id)
            raw_qty = entry.get("quantity") if "quantity" in entry else entry.get("qty", 0)
            try:
                qty = int(raw_qty)
            except (ValueError, TypeError) as exc:
                raise ValueError("Quantity must be a whole number.") from exc
            if qty < 0 or qty > 999:
                raise ValueError("Quantity must be between 0 and 999.")
            if qty == 0:
                continue

            custom_price: Optional[Decimal] = None
            if allow_custom_prices and "unit_price" in entry and entry.get("unit_price") is not None and str(entry.get("unit_price")).strip() != "":
                try:
                    custom_price = _money(entry.get("unit_price"))
                except (ValueError, TypeError) as exc:
                    raise ValueError("Item price must be a valid number.") from exc
                if custom_price < Decimal("0.00") or custom_price > Decimal("999999.99"):
                    raise ValueError("Item price must be between 0.00 and 999,999.99.")

            raw_name_clean = str(entry.get("name") or "").strip()
            mkey = (
                item_id if item_id else f"__custom__:{raw_name_clean.lower()}",
                custom_price if allow_custom_prices else None,
            )
            if mkey not in merged_entries:
                order_of_keys.append(mkey)
                merged_entries[mkey] = {
                    "item_id": item_id,
                    "qty": 0,
                    "custom_price": custom_price,
                    "raw_name": raw_name_clean,
                    "raw_tax_exempt": entry.get("tax_exempt"),
                    "raw_category_name": str(entry.get("category_name") or "").strip(),
                }
            merged_entries[mkey]["qty"] = min(999, merged_entries[mkey]["qty"] + qty)

        resolved_lines: List[Dict[str, Any]] = []
        subtotal = Decimal("0.00")
        taxable_subtotal = Decimal("0.00")

        for mkey in order_of_keys:
            mentry = merged_entries[mkey]
            item_id = mentry["item_id"]
            qty = mentry["qty"]
            custom_price = mentry["custom_price"]
            menu_item = items_by_id.get(item_id)
            prev_line = existing_lines_map.get(item_id)
            category_name = ""
            if menu_item is not None:
                name = menu_item["name"]
                is_tax_exempt = bool(menu_item.get("tax_exempt", False))
                cat_obj = cats_by_id.get(str(menu_item.get("category_id", "")).strip())
                if cat_obj and not _is_favourite_category_name(cat_obj.get("name")):
                    category_name = str(cat_obj.get("name", "")).strip()
                item_profile = menu_item.get("menu_profile") or "default"
                if custom_price is not None:
                    unit_price = custom_price
                elif item_profile == expected_profile and menu_item.get("price") is not None:
                    unit_price = _money(menu_item["price"])
                elif expected_profile == "a_section" and menu_item.get("ac_price") is not None:
                    unit_price = _money(menu_item["ac_price"])
                elif prev_line is not None:
                    unit_price = _money(prev_line["unit_price"])
                elif allow_custom_prices and menu_item.get("price") is not None:
                    unit_price = _money(menu_item["price"])
                else:
                    card_name = self._get_menu_card_name(db, expected_profile)
                    raise ValueError(f'"{name}" is not in {card_name}.')
            elif item_id in PARCEL_PACKING_ITEMS:
                pkg = PARCEL_PACKING_ITEMS[item_id]
                name = str(pkg["name"])
                unit_price = custom_price if custom_price is not None else pkg["price"]
                is_tax_exempt = bool(pkg["tax_exempt"])
                category_name = parcel_cat_name
            elif prev_line is not None:
                name = prev_line["name"]
                unit_price = custom_price if custom_price is not None else _money(prev_line["unit_price"])
                is_tax_exempt = bool(prev_line.get("tax_exempt", False))
                category_name = str(prev_line.get("category_name", "")).strip()
            elif allow_custom_prices and mentry["raw_name"]:
                name = mentry["raw_name"][:80]
                unit_price = custom_price if custom_price is not None else Decimal("0.00")
                is_tax_exempt = bool(mentry["raw_tax_exempt"])
                category_name = mentry["raw_category_name"][:60]
            else:
                raise ValueError("One or more selected menu items no longer exist.")

            if str(name or "").strip().lower() in {"small parcel", "big parcel"}:
                is_tax_exempt = True
            line_total = (unit_price * qty).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            subtotal += line_total
            if not is_tax_exempt:
                taxable_subtotal += line_total
            line_record: Dict[str, Any] = {
                "item_id": item_id,
                "name": name,
                "unit_price": float(unit_price),
                "quantity": qty,
                "line_total": float(line_total),
                "tax_exempt": is_tax_exempt,
            }
            if category_name:
                line_record["category_name"] = category_name
            resolved_lines.append(line_record)

        gst = self._compute_gst_and_roundoff(
            subtotal,
            tax_rate_dec,
            taxable_subtotal=taxable_subtotal,
            raw_discount_type=raw_discount_type,
            raw_discount_value=raw_discount_value,
        )
        return resolved_lines, subtotal, tax_rate_dec, gst["tax_amount"], gst["grand_total"]

    @staticmethod
    def _is_line_tax_exempt(line: Dict[str, Any]) -> bool:
        if not isinstance(line, dict):
            return False
        if bool(line.get("tax_exempt", False)):
            return True
        lid = str(line.get("item_id") or "").strip()
        if lid in PARCEL_PACKING_ITEMS:
            return True
        lname = str(line.get("name") or "").strip().lower()
        return lname in {"small parcel", "big parcel"}

    def _compute_taxable_subtotal(self, resolved_lines: List[Dict[str, Any]]) -> Decimal:
        taxable = Decimal("0.00")
        for line in resolved_lines:
            if not self._is_line_tax_exempt(line):
                taxable += _money(line.get("line_total", 0))
        return taxable.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

    def _resolve_discount(
        self,
        subtotal: Decimal,
        raw_discount_type: Any = "fixed",
        raw_discount_value: Any = 0,
    ) -> Tuple[str, Decimal, Decimal]:
        d_type = str(raw_discount_type or "fixed").strip().lower()
        if d_type not in ALLOWED_DISCOUNT_TYPES:
            d_type = "fixed"

        if raw_discount_value is None or str(raw_discount_value).strip() == "":
            d_val = Decimal("0.00")
        else:
            d_val = _money(raw_discount_value)

        if d_val < Decimal("0.00"):
            raise ValueError("Discount value cannot be negative.")

        if subtotal <= Decimal("0.00"):
            return d_type, Decimal("0.00"), Decimal("0.00")

        if d_type == "percent":
            if d_val > Decimal("100.00"):
                raise ValueError("Percentage discount cannot exceed 100%.")
            d_amt = (subtotal * d_val / Decimal("100")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        else:
            if d_val > subtotal:
                raise ValueError(
                    f"Fixed discount ({d_val:.2f}) cannot exceed bill subtotal ({subtotal:.2f})."
                )
            d_amt = d_val

        d_amt = min(subtotal, max(Decimal("0.00"), d_amt))
        return d_type, d_val, d_amt

    def _compute_gst_and_roundoff(
        self,
        subtotal: Decimal,
        tax_rate_dec: Decimal,
        taxable_subtotal: Optional[Decimal] = None,
        raw_discount_type: Any = "fixed",
        raw_discount_value: Any = 0,
        currency: str = "₹",
    ) -> Dict[str, Any]:
        # Discounts are always exact pre-tax amounts (GST is NEVER added onto the discount).
        d_type, d_val, d_amt = self._resolve_discount(subtotal, raw_discount_type, raw_discount_value)
        d_label = format_discount_label(d_type, float(d_val), float(d_amt), currency=currency)
        net_subtotal = max(
            Decimal("0.00"),
            (subtotal - d_amt).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP),
        )
        raw_taxable = (
            subtotal
            if taxable_subtotal is None
            else min(subtotal, max(Decimal("0.00"), taxable_subtotal))
        ).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        non_gst_subtotal = max(
            Decimal("0.00"),
            (subtotal - raw_taxable).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP),
        )

        # GST is calculated strictly on the net taxable food amount after deducting the discount,
        # excluding non-GST charges (e.g., Parcel packing) and never taxing the discount itself.
        if subtotal <= Decimal("0.00") or raw_taxable <= Decimal("0.00") or net_subtotal <= Decimal("0.00"):
            tax_base = Decimal("0.00")
        elif d_type == "percent":
            if non_gst_subtotal <= Decimal("0.00"):
                tax_base = max(
                    Decimal("0.00"),
                    (raw_taxable - d_amt).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP),
                )
            else:
                taxable_disc = (raw_taxable * d_val / Decimal("100")).quantize(
                    Decimal("0.01"), rounding=ROUND_HALF_UP
                )
                tax_base = max(
                    Decimal("0.00"),
                    (raw_taxable - taxable_disc).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP),
                )
        else:
            # Fixed ₹ discount deducts directly from taxable food subtotal first
            # (never diluted across non-GST parcel charges).
            tax_base = max(
                Decimal("0.00"),
                (raw_taxable - d_amt).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP),
            )

        half_rate = (tax_rate_dec / Decimal("2")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        cgst_amount = (tax_base * half_rate / Decimal("100")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        sgst_amount = (tax_base * half_rate / Decimal("100")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        tax_amount = (cgst_amount + sgst_amount).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        # Reconciles identically: raw_total = raw_taxable - d_amt + tax_amount + non_gst_subtotal
        raw_total = (net_subtotal + tax_amount).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        grand_total = max(
            Decimal("0.00"),
            raw_total.quantize(Decimal("1"), rounding=ROUND_HALF_UP).quantize(Decimal("0.01")),
        )
        round_off = (grand_total - raw_total).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        return {
            "pre_discount_subtotal": subtotal,
            "raw_taxable_subtotal": raw_taxable,
            "non_gst_subtotal": non_gst_subtotal,
            "discount_type": d_type,
            "discount_value": d_val,
            "discount_amount": d_amt,
            "discount_label": d_label,
            "net_subtotal": net_subtotal,
            "taxable_subtotal": tax_base,
            "cgst_rate": half_rate,
            "cgst_amount": cgst_amount,
            "sgst_rate": half_rate,
            "sgst_amount": sgst_amount,
            "tax_amount": tax_amount,
            "round_off": round_off,
            "grand_total": grand_total,
        }

    @staticmethod
    def _record_discount_log(db: Dict[str, Any], bill: Dict[str, Any]) -> None:
        entry = build_discount_log_entry(bill, status="saved")
        if entry is not None:
            db.setdefault("discount_logs", []).insert(0, entry)

    @staticmethod
    def _upsert_discount_log(db: Dict[str, Any], bill: Dict[str, Any]) -> None:
        bill_id = str(bill.get("id") or "")
        if bill_id:
            db["discount_logs"] = [
                e
                for e in (db.get("discount_logs") or [])
                if not (isinstance(e, dict) and str(e.get("bill_id") or "") == bill_id)
            ]
        entry = build_discount_log_entry(bill, status="saved")
        if entry is not None:
            db.setdefault("discount_logs", []).insert(0, entry)

    @staticmethod
    def _mark_discount_log_canceled(db: Dict[str, Any], bill_id: str, now: str) -> None:
        if not bill_id:
            return
        for entry in db.get("discount_logs") or []:
            if isinstance(entry, dict) and str(entry.get("bill_id") or "") == bill_id:
                entry["status"] = "canceled"
                entry["canceled_at"] = now

    def _allocate_token_number(self, db: Dict[str, Any], today_str: Optional[str] = None) -> int:
        today = today_str or time.strftime("%Y-%m-%d")
        if db.get("daily_token_date") != today:
            tok = 1
            db["daily_token_date"] = today
            db["daily_next_token_number"] = 2
        else:
            tok = max(1, int(db.get("daily_next_token_number", 1)))
            db["daily_next_token_number"] = tok + 1
        return tok

    def _allocate_kot_number(self, db: Dict[str, Any], today_str: Optional[str] = None) -> int:
        """
        Allocate next daily KOT number starting from #1 at the start of each
        local calendar day (YYYY-MM-DD), matching the daily reset behavior of Token No.
        """
        today = today_str or time.strftime("%Y-%m-%d")
        if db.get("daily_kot_date") != today:
            kot_num = 1
            db["daily_kot_date"] = today
            db["daily_next_kot_number"] = 2
        else:
            try:
                kot_num = max(1, int(db.get("daily_next_kot_number", 1)))
            except (ValueError, TypeError):
                kot_num = 1
            db["daily_next_kot_number"] = kot_num + 1
        db["next_kot_number"] = db["daily_next_kot_number"]
        return kot_num

    # ---- Table Sections (Dynamic Dine-In Sections) ----

    def _get_table_menu_profile(self, db: Dict[str, Any], table: Dict[str, Any]) -> str:
        sec_id = str(table.get("section", "")).upper()
        for sec in db.get("table_sections", []):
            if str(sec.get("id", "")).upper() == sec_id:
                return str(sec.get("menu_profile") or "default").strip() or "default"
        mp = str(table.get("menu_profile") or "").strip()
        if mp:
            return mp
        return "a_section" if sec_id in {"A", "R"} else "default"

    def _handle_create_table_section(self, body: Dict[str, Any]) -> None:
        name = str(body.get("name", "")).strip()[:60]
        prefix = str(body.get("prefix", "")).strip().upper()
        menu_profile = str(body.get("menu_profile", "default")).strip() or "default"
        raw_count = body.get("table_count")
        raw_table_ids = body.get("table_ids")
        custom_ids = normalize_table_ids(raw_table_ids) if raw_table_ids is not None else []

        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Section name is required."})
            return
        if not re.match(r"^[A-Z]{1,4}$", prefix):
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Table prefix must be 1 to 4 letters (e.g., B, T, AC, VIP)."},
            )
            return
        if raw_table_ids is not None:
            if not custom_ids or len(custom_ids) > 100:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "Provide between 1 and 100 valid table IDs (letters, numbers, hyphens)."},
                )
                return
            table_count = len(custom_ids)
        else:
            try:
                table_count = int(raw_count)
                if table_count < 1 or table_count > 100:
                    raise ValueError()
            except (ValueError, TypeError):
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "Number of tables must be a whole number between 1 and 100."},
                )
                return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            if menu_profile not in self._valid_menu_profiles(db):
                raise ValueError("Selected Menu Card does not exist.")
            sections = db.setdefault("table_sections", [])
            for existing in sections:
                if (
                    str(existing.get("prefix", "")).upper() == prefix
                    or str(existing.get("id", "")).upper() == prefix
                ):
                    raise ValueError(f'Table prefix "{prefix}" is already used by "{existing.get("name", prefix)}".')

            new_sec: Dict[str, Any] = {
                "id": prefix,
                "name": name,
                "prefix": prefix,
                "table_count": table_count,
                "menu_profile": menu_profile,
                "is_default": False,
            }
            if custom_ids:
                new_sec["table_ids"] = custom_ids
            new_tables = build_section_tables(new_sec)
            tables_map = db.setdefault("tables", {})
            for tid in new_tables:
                if tid in tables_map:
                    raise ValueError(f'Table "{tid}" already exists.')
            tables_map.update(new_tables)
            sections.append(new_sec)
            return {"section": new_sec, "tables_created": table_count}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.CREATED, res)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_update_table_section(self, section_id: str, body: Dict[str, Any]) -> None:
        name = str(body.get("name", "")).strip()[:60]
        menu_profile = str(body.get("menu_profile", "default")).strip() or "default"
        raw_count = body.get("table_count")
        has_raw_table_ids = "table_ids" in body and body.get("table_ids") is not None
        parsed_custom_ids = normalize_table_ids(body.get("table_ids")) if has_raw_table_ids else []

        if not name:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Section name is required."})
            return
        if has_raw_table_ids:
            if not parsed_custom_ids or len(parsed_custom_ids) > 100:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "Provide between 1 and 100 valid table IDs (e.g., R-101, R-102, R-201)."},
                )
                return
            table_count = len(parsed_custom_ids)
        else:
            try:
                table_count = int(raw_count)
                if table_count < 1 or table_count > 100:
                    raise ValueError()
            except (ValueError, TypeError):
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "Number of tables must be a whole number between 1 and 100."},
                )
                return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            if menu_profile not in self._valid_menu_profiles(db):
                raise ValueError("Selected Menu Card does not exist.")
            sections = db.setdefault("table_sections", [])
            sec = next((s for s in sections if str(s.get("id", "")).upper() == section_id), None)
            if sec is None:
                raise KeyError(f"Section {section_id} not found.")

            tables_map = db.setdefault("tables", {})
            existing_custom_ids = normalize_table_ids(sec.get("table_ids"))
            use_custom_ids = has_raw_table_ids or bool(existing_custom_ids)

            if use_custom_ids:
                old_ids = get_section_table_ids(sec)
                new_ids = parsed_custom_ids if has_raw_table_ids else existing_custom_ids
                new_id_set = set(new_ids)
                # Ensure no new table ID collides with another section's table
                for tid in new_ids:
                    existing_tbl = tables_map.get(tid)
                    if existing_tbl is not None and str(existing_tbl.get("section", "")).upper() != section_id:
                        raise ValueError(f'Table "{tid}" already belongs to another section.')
                removed_ids = [tid for tid in old_ids if tid not in new_id_set]
                busy = [
                    tid
                    for tid in removed_ids
                    if (tables_map.get(tid) or {}).get("status") != "available"
                    or (tables_map.get(tid) or {}).get("order")
                ]
                if busy:
                    raise PermissionError(
                        f"Cannot remove tables while active orders exist on: {', '.join(busy)}. Settle or cancel them first."
                    )
                for tid in removed_ids:
                    tables_map.pop(tid, None)
                sec["name"] = name
                sec["table_ids"] = list(new_ids)
                sec["table_count"] = len(new_ids)
                sec["menu_profile"] = menu_profile
            else:
                prefix = str(sec.get("prefix", sec["id"])).upper()
                old_count = int(sec.get("table_count", 1))
                if table_count < old_count:
                    busy = []
                    for i in range(table_count + 1, old_count + 1):
                        tid = f"{prefix}{i}"
                        tbl = tables_map.get(tid)
                        if tbl and (tbl.get("status") != "available" or tbl.get("order")):
                            busy.append(tid)
                    if busy:
                        raise PermissionError(
                            f"Cannot reduce table count while active orders exist on: {', '.join(busy)}. Settle or cancel them first."
                        )
                    for i in range(table_count + 1, old_count + 1):
                        tables_map.pop(f"{prefix}{i}", None)

                sec["name"] = name
                sec["table_count"] = table_count
                sec["menu_profile"] = menu_profile

            refreshed = build_section_tables(sec)
            for tid, template in refreshed.items():
                if tid not in tables_map:
                    tables_map[tid] = template
                else:
                    tables_map[tid]["section"] = template["section"]
                    tables_map[tid]["section_name"] = template["section_name"]
                    tables_map[tid]["menu_profile"] = template["menu_profile"]

            return {"section": sec}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except PermissionError as exc:
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_delete_table_section(self, section_id: str) -> None:
        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            sections = db.setdefault("table_sections", [])
            idx = next((i for i, s in enumerate(sections) if str(s.get("id", "")).upper() == section_id), None)
            if idx is None:
                raise KeyError(f"Section {section_id} not found.")
            sec = sections[idx]
            if sec.get("is_default"):
                raise ValueError("Built-in default sections cannot be deleted. You can edit their table count or name instead.")

            tables_map = db.setdefault("tables", {})
            target_ids = set(get_section_table_ids(sec))
            for tid, tbl in list(tables_map.items()):
                if str(tbl.get("section", "")).upper() == section_id:
                    target_ids.add(tid)

            busy = [
                tid
                for tid in sorted(target_ids)
                if (tables_map.get(tid) or {}).get("status") != "available"
                or (tables_map.get(tid) or {}).get("order")
            ]
            if busy:
                raise PermissionError(
                    f"Cannot delete section while active orders exist on: {', '.join(busy)}. Settle or cancel them first."
                )

            for tid in target_ids:
                tables_map.pop(tid, None)
            sections.pop(idx)
            return {"deleted_section_id": section_id, "deleted_tables": len(target_ids)}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except PermissionError as exc:
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Tables & KOT ----

    def _handle_table_kot(self, table_id: str, body: Dict[str, Any]) -> None:
        raw_lines = body.get("lines")
        if not isinstance(raw_lines, list):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Order lines are required."})
            return

        note = str(body.get("note", "")).strip()[:120]
        raw_tax_rate = body.get("tax_rate")

        daily_reset_flag = [False]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev_daily_dates = (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", "")))
            tables = db.get("tables", {})
            table = tables.get(table_id)
            if table is None:
                raise KeyError(f"Table {table_id} does not exist.")

            existing_order = table.get("order")
            prev_lines = existing_order.get("lines", []) if isinstance(existing_order, dict) else []
            prev_by_id = {l["item_id"]: l for l in prev_lines}

            tbl_menu_profile = self._get_table_menu_profile(db, table)
            raw_disc_type = (
                body.get("discount_type")
                if "discount_type" in body
                else (existing_order.get("discount_type", "fixed") if isinstance(existing_order, dict) else "fixed")
            )
            raw_disc_val = (
                body.get("discount_value")
                if "discount_value" in body
                else (existing_order.get("discount_value", 0) if isinstance(existing_order, dict) else 0)
            )
            resolved_lines, subtotal, tax_rate_dec, tax_amount, total = self._compute_lines_and_totals(
                db,
                raw_lines,
                raw_tax_rate,
                existing_lines_map=prev_by_id,
                menu_profile=tbl_menu_profile,
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
            )
            gst_kot = self._compute_gst_and_roundoff(
                subtotal,
                tax_rate_dec,
                taxable_subtotal=self._compute_taxable_subtotal(resolved_lines),
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                currency=str(db.get("settings", {}).get("currency", "₹") or "₹"),
            )

            if not resolved_lines and not prev_lines:
                raise ValueError("Add at least one item before generating a KOT.")

            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            new_by_id = {l["item_id"]: l for l in resolved_lines}

            # Compute newly added / increased / reduced / cancelled deltas since last KOT
            changes: List[Dict[str, Any]] = []
            seen_ids: List[str] = []
            for l in resolved_lines:
                iid = l["item_id"]
                seen_ids.append(iid)
                prev_sent = int(prev_by_id.get(iid, {}).get("kot_sent_qty", 0))
                delta = l["quantity"] - prev_sent
                if delta > 0:
                    changes.append(
                        {
                            "item_id": iid,
                            "name": l["name"],
                            "prev_qty": prev_sent,
                            "new_qty": l["quantity"],
                            "delta": delta,
                            "action": "NEW" if prev_sent == 0 else "ADD",
                        }
                    )
                elif delta < 0:
                    changes.append(
                        {
                            "item_id": iid,
                            "name": l["name"],
                            "prev_qty": prev_sent,
                            "new_qty": l["quantity"],
                            "delta": delta,
                            "action": "REDUCE",
                        }
                    )

            for iid, pl in prev_by_id.items():
                if iid not in new_by_id:
                    prev_sent = int(pl.get("kot_sent_qty", 0))
                    if prev_sent > 0:
                        changes.append(
                            {
                                "item_id": iid,
                                "name": pl["name"],
                                "prev_qty": prev_sent,
                                "new_qty": 0,
                                "delta": -prev_sent,
                                "action": "CANCEL",
                            }
                        )

            kot_numbers = list(existing_order.get("kot_numbers", [])) if isinstance(existing_order, dict) else []
            kot_ids = list(existing_order.get("kot_ids", [])) if isinstance(existing_order, dict) else []
            token_num = (
                existing_order.get("token_number")
                if isinstance(existing_order, dict) and existing_order.get("token_number")
                else self._allocate_token_number(db, today_str=now[:10])
            )
            customer_name = (
                str(body.get("customer_name", "")).strip()[:80]
                if "customer_name" in body
                else (existing_order.get("customer_name", "") if isinstance(existing_order, dict) else "")
            )
            created_kot = None

            if changes:
                kot_num = self._allocate_kot_number(db, today_str=now[:10])
                is_update = len(kot_numbers) > 0
                kot_id = f"kot_{uuid.uuid4().hex[:10]}"
                kot_numbers.append(kot_num)
                kot_ids.append(kot_id)
                created_kot = {
                    "id": kot_id,
                    "kot_number": kot_num,
                    "token_number": token_num,
                    "created_at": now,
                    "order_type": "Dine-In",
                    "table_id": table["id"],
                    "table_label": table["label"],
                    "section": table["section_name"],
                    "is_update": is_update,
                    "note": note,
                    "restaurant_name": db["settings"].get("restaurant_name", "Happi Family Dhaba"),
                    "changes": changes,
                }
                db["kots"].insert(0, created_kot)

            if not resolved_lines:
                # All items were cancelled -> record canceled order & mark table available
                if isinstance(existing_order, dict) and prev_lines:
                    canceled_rec = self._build_canceled_bill_from_table_order(
                        db=db,
                        table=table,
                        order=existing_order,
                        source="Table Order (All Items Canceled)",
                        reason=note or "All items canceled via KOT",
                        now=now,
                    )
                    db.setdefault("canceled_bills", []).insert(0, canceled_rec)
                table["status"] = "available"
                table["order"] = None
            else:
                updated_order_lines = [
                    {
                        "item_id": l["item_id"],
                        "name": l["name"],
                        "unit_price": l["unit_price"],
                        "quantity": l["quantity"],
                        "line_total": l["line_total"],
                        "tax_exempt": bool(l.get("tax_exempt", False)),
                        "kot_sent_qty": l["quantity"],
                    }
                    for l in resolved_lines
                ]
                table["status"] = "running"
                table["order"] = {
                    "started_at": existing_order.get("started_at", now) if isinstance(existing_order, dict) else now,
                    "updated_at": now,
                    "note": note,
                    "customer_name": customer_name,
                    "token_number": token_num,
                    "bill_number": existing_order.get("bill_number") if isinstance(existing_order, dict) else None,
                    "bill_date": existing_order.get("bill_date", "") if isinstance(existing_order, dict) else "",
                    "tax_rate": float(tax_rate_dec),
                    "subtotal": float(subtotal),
                    "pre_discount_subtotal": float(gst_kot["pre_discount_subtotal"]),
                    "discount_type": gst_kot["discount_type"],
                    "discount_value": float(gst_kot["discount_value"]),
                    "discount_amount": float(gst_kot["discount_amount"]),
                    "discount_label": gst_kot["discount_label"],
                    "net_subtotal": float(gst_kot["net_subtotal"]),
                    "tax_amount": float(tax_amount),
                    "total": float(total),
                    "kot_numbers": kot_numbers,
                    "kot_ids": kot_ids,
                    "lines": updated_order_lines,
                }

            if (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", ""))) != prev_daily_dates:
                daily_reset_flag[0] = True
            return {"table": table, "kot": created_kot}

        try:
            res = self.state.vault.mutate(mutate)
            if daily_reset_flag[0]:
                self.state.ensure_daily_backup_if_unlocked(trigger="daily_reset", force=True)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _highest_bill_number_for_day(self, db: Dict[str, Any], today: str) -> int:
        """
        Compute the highest bill number already issued today across:
        1. Persisted dailyBillCounter / daily_next_bill_number for today
        2. Saved bills in db['bills'] dated today (YYYY-MM-DD)
        3. Active billed Dine-In tables assigned a bill_number today
        """
        highest = 0

        counter = db.get("daily_bill_counter")
        if isinstance(counter, dict) and counter.get("date") == today:
            try:
                highest = max(highest, int(counter.get("last_bill_no", 0)))
            except (ValueError, TypeError):
                pass

        if db.get("daily_bill_date") == today:
            try:
                highest = max(highest, max(0, int(db.get("daily_next_bill_number", 1)) - 1))
            except (ValueError, TypeError):
                pass

        for bill in db.get("bills", []):
            created = str(bill.get("created_at", ""))
            if created[:10] == today:
                try:
                    highest = max(highest, int(bill.get("bill_number", 0)))
                except (ValueError, TypeError):
                    pass

        for cbill in db.get("canceled_bills", []):
            c_created = str(cbill.get("created_at", ""))
            c_canceled = str(cbill.get("canceled_at", ""))
            if (c_created[:10] == today or c_canceled[:10] == today) and cbill.get("bill_number") is not None:
                try:
                    highest = max(highest, int(cbill.get("bill_number", 0)))
                except (ValueError, TypeError):
                    pass

        for tbl in (db.get("tables") or {}).values():
            order = tbl.get("order") if isinstance(tbl, dict) else None
            if isinstance(order, dict) and order.get("bill_number") and order.get("bill_date") == today:
                try:
                    highest = max(highest, int(order["bill_number"]))
                except (ValueError, TypeError):
                    pass

        for prc in db.get("running_parcels") or []:
            if isinstance(prc, dict) and prc.get("bill_number") and prc.get("bill_date") == today:
                try:
                    highest = max(highest, int(prc["bill_number"]))
                except (ValueError, TypeError):
                    pass

        return highest

    def _peek_next_bill_number(self, db: Dict[str, Any], today_str: Optional[str] = None) -> int:
        """Preview the upcoming bill number without mutating any counters."""
        reset_daily = bool(db.get("settings", {}).get("reset_bills_daily", True))
        if reset_daily:
            today = today_str or time.strftime("%Y-%m-%d")
            return self._highest_bill_number_for_day(db, today) + 1

        next_num = int(db.get("next_bill_number", 1001))
        highest_all = next_num - 1
        for bill in db.get("bills", []):
            try:
                highest_all = max(highest_all, int(bill.get("bill_number", 0)))
            except (ValueError, TypeError):
                pass
        for tbl in (db.get("tables") or {}).values():
            order = tbl.get("order") if isinstance(tbl, dict) else None
            if isinstance(order, dict) and order.get("bill_number"):
                try:
                    highest_all = max(highest_all, int(order["bill_number"]))
                except (ValueError, TypeError):
                    pass
        for prc in db.get("running_parcels") or []:
            if isinstance(prc, dict) and prc.get("bill_number"):
                try:
                    highest_all = max(highest_all, int(prc["bill_number"]))
                except (ValueError, TypeError):
                    pass
        return max(next_num, highest_all + 1)

    def _get_or_assign_table_bill_number(
        self,
        db: Dict[str, Any],
        existing_order: Any,
        today_str: Optional[str] = None,
    ) -> Tuple[int, str]:
        """
        Keep the table's already-assigned bill number on reprints/settlements,
        or allocate the next sequential bill number if none has been assigned yet.
        """
        reset_daily = bool(db.get("settings", {}).get("reset_bills_daily", True))
        today = today_str or time.strftime("%Y-%m-%d")

        if isinstance(existing_order, dict) and existing_order.get("bill_number"):
            existing_date = str(existing_order.get("bill_date") or "")
            if (not reset_daily) or (existing_date == today):
                try:
                    existing_num = int(existing_order["bill_number"])
                    if existing_num >= 1:
                        return existing_num, (existing_date or today)
                except (ValueError, TypeError):
                    pass

        bill_num = self._allocate_bill_number(db, today)
        return bill_num, today

    def _handle_table_print_bill(self, table_id: str, body: Dict[str, Any]) -> None:
        """
        Generate a provisional receipt preview for an active Dine-In table and
        automatically mark the table as 'billed' (awaiting payment) WITHOUT
        saving to completed bills/sales yet. Assigns and remembers a sequential
        Bill Number on the table order so reprints keep the same number and
        other tables receive the next sequential number (1, 2, 3...).
        """
        raw_lines = body.get("lines")
        note = str(body.get("note", "")).strip()[:120]
        raw_tax_rate = body.get("tax_rate")

        daily_reset_flag = [False]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev_daily_dates = (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", "")))
            table = db.get("tables", {}).get(table_id)
            if table is None:
                raise KeyError(f"Table {table_id} does not exist.")

            existing_order = table.get("order")
            prev_lines = existing_order.get("lines", []) if isinstance(existing_order, dict) else []
            prev_by_id = {l["item_id"]: l for l in prev_lines}

            lines_input = raw_lines if isinstance(raw_lines, list) else prev_lines
            tbl_menu_profile = self._get_table_menu_profile(db, table)
            raw_disc_type = (
                body.get("discount_type")
                if "discount_type" in body
                else (existing_order.get("discount_type", "fixed") if isinstance(existing_order, dict) else "fixed")
            )
            raw_disc_val = (
                body.get("discount_value")
                if "discount_value" in body
                else (existing_order.get("discount_value", 0) if isinstance(existing_order, dict) else 0)
            )
            effective_tax_rate = (
                raw_tax_rate
                if ("tax_rate" in body and raw_tax_rate is not None)
                else (
                    existing_order.get("tax_rate")
                    if isinstance(existing_order, dict) and existing_order.get("tax_rate") is not None
                    else None
                )
            )
            resolved_lines, subtotal, tax_rate_dec, tax_amount, total = self._compute_lines_and_totals(
                db,
                lines_input,
                effective_tax_rate,
                existing_lines_map=prev_by_id,
                menu_profile=tbl_menu_profile,
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
            )
            if not resolved_lines:
                raise ValueError("Add at least one item before printing a bill.")

            settings = db.get("settings", {})
            gst = self._compute_gst_and_roundoff(
                subtotal,
                tax_rate_dec,
                taxable_subtotal=self._compute_taxable_subtotal(resolved_lines),
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                currency=str(settings.get("currency", "₹") or "₹"),
            )
            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            today = now[:10]
            kot_numbers = list(existing_order.get("kot_numbers", [])) if isinstance(existing_order, dict) else []
            kot_ids = list(existing_order.get("kot_ids", [])) if isinstance(existing_order, dict) else []
            token_num = (
                existing_order.get("token_number")
                if isinstance(existing_order, dict) and existing_order.get("token_number")
                else self._allocate_token_number(db)
            )
            assigned_bill_num, assigned_bill_date = self._get_or_assign_table_bill_number(
                db, existing_order, today_str=today
            )
            if (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", ""))) != prev_daily_dates:
                daily_reset_flag[0] = True
            final_note = note if "note" in body else (existing_order.get("note", "") if isinstance(existing_order, dict) else "")
            final_customer = (
                str(body.get("customer_name", "")).strip()[:80]
                if "customer_name" in body
                else (existing_order.get("customer_name", "") if isinstance(existing_order, dict) else "")
            )

            updated_order_lines = [
                {
                    "item_id": l["item_id"],
                    "name": l["name"],
                    "unit_price": l["unit_price"],
                    "quantity": l["quantity"],
                    "line_total": l["line_total"],
                    "tax_exempt": bool(l.get("tax_exempt", False)),
                    "kot_sent_qty": int(prev_by_id.get(l["item_id"], {}).get("kot_sent_qty", 0)),
                }
                for l in resolved_lines
            ]

            table["status"] = "billed"
            table["order"] = {
                "started_at": existing_order.get("started_at", now) if isinstance(existing_order, dict) else now,
                "updated_at": now,
                "billed_at": now,
                "note": final_note,
                "customer_name": final_customer,
                "token_number": token_num,
                "bill_number": assigned_bill_num,
                "bill_date": assigned_bill_date,
                "tax_rate": float(tax_rate_dec),
                "subtotal": float(subtotal),
                "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                "discount_type": gst["discount_type"],
                "discount_value": float(gst["discount_value"]),
                "discount_amount": float(gst["discount_amount"]),
                "discount_label": gst["discount_label"],
                "net_subtotal": float(gst["net_subtotal"]),
                "tax_amount": float(tax_amount),
                "total": float(total),
                "kot_numbers": kot_numbers,
                "kot_ids": kot_ids,
                "lines": updated_order_lines,
            }

            provisional_bill = {
                "id": f"preview_{table['id']}_{int(time.time())}",
                "is_provisional": True,
                "bill_number": assigned_bill_num,
                "token_number": token_num,
                "created_at": now,
                "order_type": "Dine-In",
                "table_id": table["id"],
                "table_label": table["label"],
                "customer_name": final_customer,
                "cashier_name": settings.get("cashier_name", "biller"),
                "kot_numbers": kot_numbers,
                "lines": resolved_lines,
                "subtotal": float(subtotal),
                "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                "raw_taxable_subtotal": float(gst["raw_taxable_subtotal"]),
                "non_gst_subtotal": float(gst["non_gst_subtotal"]),
                "taxable_subtotal": float(gst["taxable_subtotal"]),
                "discount_type": gst["discount_type"],
                "discount_value": float(gst["discount_value"]),
                "discount_amount": float(gst["discount_amount"]),
                "discount_label": gst["discount_label"],
                "net_subtotal": float(gst["net_subtotal"]),
                "tax_rate": float(tax_rate_dec),
                "cgst_rate": float(gst["cgst_rate"]),
                "cgst_amount": float(gst["cgst_amount"]),
                "sgst_rate": float(gst["sgst_rate"]),
                "sgst_amount": float(gst["sgst_amount"]),
                "tax_amount": float(tax_amount),
                "round_off": float(gst["round_off"]),
                "total": float(total),
                "payment_method": "",
                "cash_received": None,
                "change_returned": None,
                "note": final_note,
                "currency": settings.get("currency", "₹"),
                "restaurant_name": settings.get("restaurant_name", "Happi Family Dhaba"),
                "address_line1": settings.get("address_line1", ""),
                "address_line2": settings.get("address_line2", ""),
                "phone": settings.get("phone", ""),
                "gstin": settings.get("gstin", ""),
            }
            return {"table": table, "provisional_bill": provisional_bill}

        try:
            res = self.state.vault.mutate(mutate)
            if daily_reset_flag[0]:
                self.state.ensure_daily_backup_if_unlocked(trigger="daily_reset", force=True)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _allocate_bill_number(self, db: Dict[str, Any], today_str: Optional[str] = None) -> int:
        """
        Allocate next sequential bill number:
        - When reset_bills_daily is enabled: starts at 1 each local calendar day (YYYY-MM-DD)
          and increments strictly (+1) from the highest bill number recorded/assigned today.
        - When disabled: uses continuous numbering via next_bill_number.
        """
        reset_daily = bool(db.get("settings", {}).get("reset_bills_daily", True))
        if reset_daily:
            today = today_str or time.strftime("%Y-%m-%d")
            bill_num = self._highest_bill_number_for_day(db, today) + 1
            db["daily_bill_date"] = today
            db["daily_next_bill_number"] = bill_num + 1
            db["daily_bill_counter"] = {"date": today, "last_bill_no": bill_num}
            return bill_num

        bill_num = self._peek_next_bill_number(db, today_str)
        db["next_bill_number"] = bill_num + 1
        return bill_num

    def _resolve_cash_settlement(
        self,
        payment_method: str,
        raw_cash_received: Any,
        total: Decimal,
    ) -> Tuple[Optional[float], Optional[float]]:
        if payment_method != "Cash" or raw_cash_received is None or str(raw_cash_received).strip() == "":
            return None, None
        cash_dec = _money(raw_cash_received)
        if cash_dec < Decimal("0.00"):
            raise ValueError("Cash received cannot be negative.")
        if cash_dec < total:
            due = (total - cash_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            raise ValueError(f"Cash received is less than the bill total (Remaining Due: {due:.2f}).")
        change_dec = (cash_dec - total).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        return float(cash_dec), float(change_dec)

    def _handle_table_settle(self, table_id: str, body: Dict[str, Any]) -> None:
        raw_lines = body.get("lines")
        payment_method = str(body.get("payment_method", "Cash")).strip()
        if payment_method not in ALLOWED_PAYMENT_METHODS:
            payment_method = "Cash"
        note = str(body.get("note", "")).strip()[:120]
        customer_name = str(body.get("customer_name", "")).strip()[:80]
        raw_tax_rate = body.get("tax_rate")
        raw_cash_received = body.get("cash_received")

        daily_reset_flag = [False]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev_daily_dates = (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", "")))
            table = db.get("tables", {}).get(table_id)
            if table is None:
                raise KeyError(f"Table {table_id} does not exist.")

            existing_order = table.get("order")
            prev_lines = existing_order.get("lines", []) if isinstance(existing_order, dict) else []
            prev_by_id = {l["item_id"]: l for l in prev_lines}

            lines_input = raw_lines if isinstance(raw_lines, list) else prev_lines
            tbl_menu_profile = self._get_table_menu_profile(db, table)
            raw_disc_type = (
                body.get("discount_type")
                if "discount_type" in body
                else (existing_order.get("discount_type", "fixed") if isinstance(existing_order, dict) else "fixed")
            )
            raw_disc_val = (
                body.get("discount_value")
                if "discount_value" in body
                else (existing_order.get("discount_value", 0) if isinstance(existing_order, dict) else 0)
            )
            effective_tax_rate = (
                raw_tax_rate
                if ("tax_rate" in body and raw_tax_rate is not None)
                else (
                    existing_order.get("tax_rate")
                    if isinstance(existing_order, dict) and existing_order.get("tax_rate") is not None
                    else None
                )
            )
            resolved_lines, subtotal, tax_rate_dec, tax_amount, total = self._compute_lines_and_totals(
                db,
                lines_input,
                effective_tax_rate,
                existing_lines_map=prev_by_id,
                menu_profile=tbl_menu_profile,
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
            )
            if not resolved_lines:
                raise ValueError("Cannot settle an empty table order.")

            settings = db.get("settings", {})
            gst = self._compute_gst_and_roundoff(
                subtotal,
                tax_rate_dec,
                taxable_subtotal=self._compute_taxable_subtotal(resolved_lines),
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                currency=str(settings.get("currency", "₹") or "₹"),
            )
            cash_received, change_returned = self._resolve_cash_settlement(
                payment_method, raw_cash_received, total
            )

            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            today = now[:10]
            bill_num, _ = self._get_or_assign_table_bill_number(db, existing_order, today_str=today)
            if (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", ""))) != prev_daily_dates:
                daily_reset_flag[0] = True
            kot_numbers = list(existing_order.get("kot_numbers", [])) if isinstance(existing_order, dict) else []
            token_num = (
                existing_order.get("token_number")
                if isinstance(existing_order, dict) and existing_order.get("token_number")
                else self._allocate_token_number(db)
            )
            final_note = note if "note" in body else (existing_order.get("note", "") if isinstance(existing_order, dict) else "")
            final_customer = (
                customer_name
                if "customer_name" in body
                else (existing_order.get("customer_name", "") if isinstance(existing_order, dict) else "")
            )

            bill = {
                "id": f"bill_{uuid.uuid4().hex[:10]}",
                "bill_number": bill_num,
                "token_number": token_num,
                "created_at": now,
                "order_type": "Dine-In",
                "table_id": table["id"],
                "table_label": table["label"],
                "customer_name": final_customer,
                "cashier_name": settings.get("cashier_name", "biller"),
                "kot_numbers": kot_numbers,
                "lines": resolved_lines,
                "subtotal": float(subtotal),
                "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                "raw_taxable_subtotal": float(gst["raw_taxable_subtotal"]),
                "non_gst_subtotal": float(gst["non_gst_subtotal"]),
                "taxable_subtotal": float(gst["taxable_subtotal"]),
                "discount_type": gst["discount_type"],
                "discount_value": float(gst["discount_value"]),
                "discount_amount": float(gst["discount_amount"]),
                "discount_label": gst["discount_label"],
                "net_subtotal": float(gst["net_subtotal"]),
                "tax_rate": float(tax_rate_dec),
                "cgst_rate": float(gst["cgst_rate"]),
                "cgst_amount": float(gst["cgst_amount"]),
                "sgst_rate": float(gst["sgst_rate"]),
                "sgst_amount": float(gst["sgst_amount"]),
                "tax_amount": float(tax_amount),
                "round_off": float(gst["round_off"]),
                "total": float(total),
                "payment_method": payment_method,
                "cash_received": cash_received,
                "change_returned": change_returned,
                "note": final_note,
                "currency": settings.get("currency", "₹"),
                "restaurant_name": settings.get("restaurant_name", "Happi Family Dhaba"),
                "address_line1": settings.get("address_line1", ""),
                "address_line2": settings.get("address_line2", ""),
                "phone": settings.get("phone", ""),
                "gstin": settings.get("gstin", ""),
            }
            db["bills"].insert(0, bill)
            self._record_discount_log(db, bill)

            # Mark table Available again
            table["status"] = "available"
            table["order"] = None
            return {"bill": bill, "table": table}

        try:
            res = self.state.vault.mutate(mutate)
            if daily_reset_flag[0]:
                self.state.ensure_daily_backup_if_unlocked(trigger="daily_reset", force=True)
            self._send_json(HTTPStatus.CREATED, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _build_canceled_bill_from_saved(
        self,
        bill: Dict[str, Any],
        reason: str,
        now: str,
    ) -> Dict[str, Any]:
        rec = dict(bill)
        rec["original_bill_id"] = str(bill.get("id", ""))
        rec["id"] = f"cbill_{uuid.uuid4().hex[:10]}"
        rec["canceled_at"] = now
        rec["cancel_source"] = "Saved Bill"
        rec["cancel_reason"] = reason
        rec["is_canceled"] = True
        return rec

    def _build_canceled_bill_from_table_order(
        self,
        db: Dict[str, Any],
        table: Dict[str, Any],
        order: Dict[str, Any],
        source: str,
        reason: str,
        now: str,
    ) -> Dict[str, Any]:
        settings = db.get("settings", {})
        lines = [
            {
                "item_id": l.get("item_id", ""),
                "name": str(l.get("name", "Unknown Item")),
                "unit_price": float(l.get("unit_price", 0)),
                "quantity": int(l.get("quantity", 0)),
                "line_total": float(l.get("line_total", 0)),
                "tax_exempt": bool(l.get("tax_exempt", False)),
            }
            for l in (order.get("lines") or [])
            if int(l.get("quantity", 0)) > 0
        ]
        subtotal = _money(order.get("subtotal", sum(_money(l["line_total"]) for l in lines)))
        tax_rate_dec = _money(order.get("tax_rate", settings.get("default_tax_rate", 5.0)))
        gst = self._compute_gst_and_roundoff(
            subtotal,
            tax_rate_dec,
            taxable_subtotal=self._compute_taxable_subtotal(lines),
            raw_discount_type=order.get("discount_type", "fixed"),
            raw_discount_value=order.get("discount_value", 0),
            currency=str(settings.get("currency", "₹") or "₹"),
        )
        return {
            "id": f"cbill_{uuid.uuid4().hex[:10]}",
            "original_bill_id": "",
            "bill_number": order.get("bill_number"),
            "token_number": order.get("token_number"),
            "created_at": order.get("billed_at") or order.get("started_at") or now,
            "canceled_at": now,
            "cancel_source": source,
            "cancel_reason": reason,
            "order_type": "Dine-In",
            "table_id": table.get("id", ""),
            "table_label": table.get("label", ""),
            "customer_name": str(order.get("customer_name", "")),
            "cashier_name": settings.get("cashier_name", "biller"),
            "kot_numbers": list(order.get("kot_numbers") or []),
            "lines": lines,
            "subtotal": float(subtotal),
            "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
            "discount_type": gst["discount_type"],
            "discount_value": float(gst["discount_value"]),
            "discount_amount": float(gst["discount_amount"]),
            "discount_label": gst["discount_label"],
            "net_subtotal": float(gst["net_subtotal"]),
            "tax_rate": float(tax_rate_dec),
            "cgst_rate": float(gst["cgst_rate"]),
            "cgst_amount": float(gst["cgst_amount"]),
            "sgst_rate": float(gst["sgst_rate"]),
            "sgst_amount": float(gst["sgst_amount"]),
            "tax_amount": float(gst["tax_amount"]),
            "round_off": float(gst["round_off"]),
            "total": float(order.get("total", gst["grand_total"])),
            "payment_method": "Unpaid",
            "cash_received": None,
            "change_returned": None,
            "note": str(order.get("note", "")),
            "currency": settings.get("currency", "₹"),
            "restaurant_name": settings.get("restaurant_name", "Happi Family Dhaba"),
            "address_line1": settings.get("address_line1", ""),
            "address_line2": settings.get("address_line2", ""),
            "phone": settings.get("phone", ""),
            "gstin": settings.get("gstin", ""),
            "is_canceled": True,
        }

    def _handle_table_clear(self, table_id: str, body: Optional[Dict[str, Any]] = None) -> None:
        reason = str((body or {}).get("reason", "")).strip()[:160]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            table = db.get("tables", {}).get(table_id)
            if table is None:
                raise KeyError(f"Table {table_id} does not exist.")
            existing_order = table.get("order")
            prev_status = str(table.get("status", "available"))
            now = time.strftime("%Y-%m-%dT%H:%M:%S")

            canceled_record = None
            if isinstance(existing_order, dict) and (existing_order.get("lines") or []):
                source = "Table Order (Billed)" if prev_status == "billed" else "Table Order (Running)"
                canceled_record = self._build_canceled_bill_from_table_order(
                    db=db,
                    table=table,
                    order=existing_order,
                    source=source,
                    reason=reason,
                    now=now,
                )
                db.setdefault("canceled_bills", []).insert(0, canceled_record)

            table["status"] = "available"
            table["order"] = None

            return {"table": table, "canceled_bill": canceled_record}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _find_matching_item_in_profile(
        self,
        db: Dict[str, Any],
        src_line: Dict[str, Any],
        target_profile: str,
    ) -> Optional[Dict[str, Any]]:
        """
        Match a line item from a source table's menu card to the equivalent item in
        `target_profile` so prices recalculate accurately when shifting across sections
        (e.g. Section G <-> Section A <-> Kittu).
        """
        src_name_raw = str(src_line.get("name", "")).strip()
        if not src_name_raw:
            return None
        src_name_lower = src_name_raw.lower()

        cats_by_id = {c.get("id"): c for c in db.get("categories", []) if c.get("id")}
        items_by_id = {i.get("id"): i for i in db.get("items", []) if i.get("id")}

        src_cat_key = ""
        src_item = items_by_id.get(str(src_line.get("item_id", "")).strip())
        if src_item is not None:
            src_cat = cats_by_id.get(src_item.get("category_id"))
            if src_cat:
                src_cat_key = _normalize_category_identity(str(src_cat.get("name", "")))[0]

        src_norm_with_cat = _normalize_item_identity(src_name_raw, src_cat_key)[0]
        src_norm_generic = _normalize_item_identity(src_name_raw, "")[0]

        target_items = [
            it
            for it in db.get("items", [])
            if (it.get("menu_profile") or "default") == target_profile and it.get("price") is not None
        ]

        # 1. Exact name match in same normalized category
        if src_cat_key:
            for it in target_items:
                t_cat = cats_by_id.get(it.get("category_id"))
                t_cat_key = _normalize_category_identity(str(t_cat.get("name", "")))[0] if t_cat else ""
                if t_cat_key == src_cat_key and str(it.get("name", "")).strip().lower() == src_name_lower:
                    return it

        # 2. Normalized item identity match within same normalized category
        # (Checked before cross-category exact match so e.g. "Kaju Chicken" in Curries
        # matches "Kaju Chicken (Curry)" rather than "Kaju Chicken" in Appetizers.)
        if src_cat_key:
            for it in target_items:
                t_cat = cats_by_id.get(it.get("category_id"))
                t_cat_key = _normalize_category_identity(str(t_cat.get("name", "")))[0] if t_cat else ""
                if t_cat_key == src_cat_key:
                    t_norm = _normalize_item_identity(str(it.get("name", "")), t_cat_key)[0]
                    if t_norm == src_norm_with_cat or t_norm == src_norm_generic:
                        return it

        # 3. Exact name match anywhere in target profile
        for it in target_items:
            if str(it.get("name", "")).strip().lower() == src_name_lower:
                return it

        # 4. Normalized item identity match anywhere in target profile
        for it in target_items:
            t_cat = cats_by_id.get(it.get("category_id"))
            t_cat_key = _normalize_category_identity(str(t_cat.get("name", "")))[0] if t_cat else ""
            t_norm_cat = _normalize_item_identity(str(it.get("name", "")), t_cat_key)[0]
            t_norm_gen = _normalize_item_identity(str(it.get("name", "")), "")[0]
            if (
                t_norm_cat == src_norm_with_cat
                or t_norm_gen == src_norm_generic
                or t_norm_cat == src_norm_generic
                or t_norm_gen == src_norm_with_cat
            ):
                return it

        return None

    def _handle_table_transfer(self, table_id: str, body: Dict[str, Any]) -> None:
        """
        Shift/transfer an active (Running or Billed) table order to another currently
        Available table. Preserves all items, quantities, KOTs, token/bill numbers,
        discounts, GST rate, and status; recalculates item prices if moving across
        sections that use different menu cards.
        """
        source_id = str(table_id or "").strip().upper()
        target_id = str(
            body.get("target_table_id")
            or body.get("to_table_id")
            or body.get("destination_table_id")
            or body.get("new_table_id")
            or body.get("target_table")
            or ""
        ).strip().upper()
        if not target_id:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Please select a destination table."})
            return
        if source_id == target_id:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Destination table must be different from the current table."})
            return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            tables = db.get("tables", {})
            source_table = tables.get(source_id)
            if source_table is None:
                raise KeyError(f"Table {source_id} does not exist.")
            target_table = tables.get(target_id)
            if target_table is None:
                raise KeyError(f"Table {target_id} does not exist.")

            src_status = str(source_table.get("status", "available"))
            existing_order = source_table.get("order")
            if src_status not in {"running", "billed"} or not isinstance(existing_order, dict) or not (existing_order.get("lines") or []):
                raise ValueError(f"Table {source_id} has no active order to move.")

            dst_status = str(target_table.get("status", "available"))
            if dst_status != "available" or target_table.get("order") is not None:
                raise PermissionError(f"Table {target_id} is not available. Please choose an empty table.")

            src_profile = self._get_table_menu_profile(db, source_table)
            dst_profile = self._get_table_menu_profile(db, target_table)
            same_menu = src_profile == dst_profile

            prev_total = float(existing_order.get("total", 0.0))
            now = time.strftime("%Y-%m-%dT%H:%M:%S")

            repriced_count = 0
            unmatched_count = 0
            new_lines: List[Dict[str, Any]] = []

            if same_menu:
                for line in existing_order.get("lines", []):
                    qty = int(line.get("quantity", 0))
                    if qty <= 0:
                        continue
                    unit_dec = _money(line.get("unit_price", 0))
                    line_tot_dec = (unit_dec * qty).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                    new_lines.append(
                        {
                            "item_id": str(line.get("item_id", "")),
                            "name": str(line.get("name", "")),
                            "unit_price": float(unit_dec),
                            "quantity": qty,
                            "line_total": float(line_tot_dec),
                            "tax_exempt": bool(line.get("tax_exempt", False)),
                            "kot_sent_qty": int(line.get("kot_sent_qty", 0)),
                        }
                    )
                transferred_order = dict(existing_order)
                transferred_order["lines"] = new_lines
                transferred_order["updated_at"] = now
                transferred_order["moved_from"] = source_table.get("label", source_id)
            else:
                items_by_id = {str(i.get("id", "")): i for i in db.get("items", []) if i.get("id")}
                merged_by_id: Dict[str, Dict[str, Any]] = {}
                order_ids: List[str] = []
                for line in existing_order.get("lines", []):
                    qty = int(line.get("quantity", 0))
                    if qty <= 0:
                        continue
                    kot_sent = int(line.get("kot_sent_qty", 0))
                    old_unit_dec = _money(line.get("unit_price", 0))
                    matched = self._find_matching_item_in_profile(db, line, dst_profile)
                    if matched is not None:
                        new_iid = str(matched["id"])
                        new_name = str(matched.get("name") or line.get("name", ""))
                        new_unit_dec = _money(matched["price"])
                        new_tax_exempt = bool(matched.get("tax_exempt", False))
                        if new_unit_dec != old_unit_dec:
                            repriced_count += 1
                    else:
                        new_iid = str(line.get("item_id", ""))
                        new_name = str(line.get("name", ""))
                        src_menu_item = items_by_id.get(new_iid)
                        if (
                            dst_profile == "a_section"
                            and src_menu_item is not None
                            and src_menu_item.get("ac_price") is not None
                        ):
                            new_unit_dec = _money(src_menu_item["ac_price"])
                            if new_unit_dec != old_unit_dec:
                                repriced_count += 1
                        else:
                            new_unit_dec = old_unit_dec
                            unmatched_count += 1
                        new_tax_exempt = bool(line.get("tax_exempt", False))

                    if new_iid in merged_by_id:
                        merged_by_id[new_iid]["quantity"] += qty
                        merged_by_id[new_iid]["kot_sent_qty"] += kot_sent
                    else:
                        order_ids.append(new_iid)
                        merged_by_id[new_iid] = {
                            "item_id": new_iid,
                            "name": new_name,
                            "unit_price": float(new_unit_dec),
                            "quantity": qty,
                            "tax_exempt": new_tax_exempt,
                            "kot_sent_qty": kot_sent,
                        }

                subtotal = Decimal("0.00")
                taxable_subtotal = Decimal("0.00")
                for iid in order_ids:
                    entry = merged_by_id[iid]
                    unit_dec = _money(entry["unit_price"])
                    line_tot_dec = (unit_dec * entry["quantity"]).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                    entry["line_total"] = float(line_tot_dec)
                    subtotal += line_tot_dec
                    if not entry["tax_exempt"]:
                        taxable_subtotal += line_tot_dec
                    new_lines.append(entry)

                tax_rate_dec = _money(
                    existing_order.get("tax_rate", db["settings"].get("default_tax_rate", 5.0))
                )
                disc_type = str(existing_order.get("discount_type", "fixed") or "fixed").strip().lower()
                disc_val = existing_order.get("discount_value", 0)
                if disc_type == "fixed":
                    disc_val = min(_money(disc_val), subtotal)
                gst = self._compute_gst_and_roundoff(
                    subtotal,
                    tax_rate_dec,
                    taxable_subtotal=taxable_subtotal,
                    raw_discount_type=disc_type,
                    raw_discount_value=disc_val,
                    currency=str(db.get("settings", {}).get("currency", "₹") or "₹"),
                )

                transferred_order = dict(existing_order)
                transferred_order.update(
                    {
                        "updated_at": now,
                        "moved_from": source_table.get("label", source_id),
                        "tax_rate": float(tax_rate_dec),
                        "subtotal": float(subtotal),
                        "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                        "discount_type": gst["discount_type"],
                        "discount_value": float(gst["discount_value"]),
                        "discount_amount": float(gst["discount_amount"]),
                        "discount_label": gst["discount_label"],
                        "net_subtotal": float(gst["net_subtotal"]),
                        "tax_amount": float(gst["tax_amount"]),
                        "total": float(gst["grand_total"]),
                        "lines": new_lines,
                    }
                )

            # Move order & status to destination table and reset source table to Available
            target_table["status"] = src_status
            target_table["order"] = transferred_order
            source_table["status"] = "available"
            source_table["order"] = None

            # Keep KOT table references synced so KOT reprint shows the new table label
            kot_id_set = set(transferred_order.get("kot_ids") or [])
            kot_num_set = set(transferred_order.get("kot_numbers") or [])
            if kot_id_set:
                for kot in db.get("kots", []):
                    if kot.get("id") in kot_id_set:
                        kot["table_id"] = target_table["id"]
                        kot["table_label"] = target_table["label"]
                        kot["section"] = target_table["section_name"]
            elif kot_num_set:
                order_started = str(transferred_order.get("started_at") or "")
                order_token = transferred_order.get("token_number")
                for kot in db.get("kots", []):
                    if (
                        kot.get("kot_number") in kot_num_set
                        and str(kot.get("table_id", "")).upper() == source_id
                        and (not order_started or str(kot.get("created_at") or "") >= order_started)
                        and (order_token is None or kot.get("token_number") == order_token)
                    ):
                        kot["table_id"] = target_table["id"]
                        kot["table_label"] = target_table["label"]
                        kot["section"] = target_table["section_name"]

            return {
                "source_table": source_table,
                "target_table": target_table,
                "same_menu": same_menu,
                "source_menu_name": self._get_menu_card_name(db, src_profile),
                "target_menu_name": self._get_menu_card_name(db, dst_profile),
                "prices_recalculated": not same_menu,
                "repriced_count": repriced_count,
                "unmatched_count": unmatched_count,
                "previous_total": prev_total,
                "new_total": float(transferred_order.get("total", 0.0)),
            }

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except PermissionError as exc:
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Running Parcels (Active Takeaway / Parcel Orders) ----

    def _resolve_parcel_packing_item_id(self, db: Dict[str, Any], size: str) -> str:
        target_name = "small parcel" if size == "small" else "big parcel"
        for it in db.get("items", []):
            if (
                it.get("menu_profile", "default") == "default"
                and str(it.get("name", "")).strip().lower() == target_name
            ):
                return str(it["id"])
        return "pkg_small_parcel" if size == "small" else "pkg_big_parcel"

    def _extract_parcel_lines_with_packing(
        self,
        db: Dict[str, Any],
        body: Dict[str, Any],
    ) -> Optional[List[Dict[str, Any]]]:
        raw_lines = body.get("lines") if "lines" in body else body.get("items")
        if raw_lines is None:
            return None
        if not isinstance(raw_lines, list):
            raise ValueError("Order lines must be a list.")

        merged: List[Dict[str, Any]] = list(raw_lines)
        packing_obj = body.get("packing") or body.get("parcel_packing") or {}
        if not isinstance(packing_obj, dict):
            packing_obj = {}

        raw_small = body.get("small_parcel_qty", packing_obj.get("small", 0))
        raw_big = body.get("big_parcel_qty", packing_obj.get("big", 0))
        try:
            small_qty = int(raw_small or 0)
            big_qty = int(raw_big or 0)
        except (ValueError, TypeError) as exc:
            raise ValueError("Parcel packing quantities must be whole numbers.") from exc

        if small_qty < 0 or big_qty < 0 or small_qty > 999 or big_qty > 999:
            raise ValueError("Parcel packing quantities must be between 0 and 999.")

        if small_qty > 0:
            merged.append(
                {
                    "item_id": self._resolve_parcel_packing_item_id(db, "small"),
                    "quantity": small_qty,
                }
            )
        if big_qty > 0:
            merged.append(
                {
                    "item_id": self._resolve_parcel_packing_item_id(db, "big"),
                    "quantity": big_qty,
                }
            )
        return merged

    def _handle_list_parcel_orders(self, query: Dict[str, List[str]]) -> None:
        status_filter = str((query.get("status") or ["all"])[0]).strip().lower() or "all"
        if status_filter not in {"running", "billed", "saved", "all"}:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Invalid status filter. Use 'running', 'billed', 'saved', or 'all'."},
            )
            return

        try:
            db = self.state.vault.get_snapshot()
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})
            return

        today = time.strftime("%Y-%m-%d")
        active_orders = [
            {
                **p,
                "status": "billed" if p.get("status") == "billed" else "running",
                "order_type": "Parcel",
            }
            for p in (db.get("running_parcels") or [])
            if isinstance(p, dict)
        ]
        running_only_count = sum(1 for p in active_orders if p["status"] != "billed")
        billed_count = sum(1 for p in active_orders if p["status"] == "billed")

        # Strictly filter completed parcel bills to today's daily bill cycle (starting from Bill #1).
        # Historical past-date parcel totals remain locked behind the AES-256-GCM owner privacy lock.
        saved_today_orders = [
            {**b, "status": "saved", "order_type": "Parcel"}
            for b in (db.get("bills") or [])
            if isinstance(b, dict)
            and _is_parcel_order_type(b.get("order_type") or "Parcel")
            and str(b.get("created_at", ""))[:10] == today
        ]

        if status_filter == "running":
            self._send_json(
                HTTPStatus.OK,
                {
                    "status": "running",
                    "date": today,
                    "running_count": running_only_count,
                    "billed_count": billed_count,
                    "active_count": len(active_orders),
                    "count": len(active_orders),
                    "orders": active_orders,
                    "running": active_orders,
                },
            )
            return

        if status_filter == "billed":
            billed_orders = [p for p in active_orders if p["status"] == "billed"]
            self._send_json(
                HTTPStatus.OK,
                {
                    "status": "billed",
                    "date": today,
                    "count": len(billed_orders),
                    "orders": billed_orders,
                    "billed": billed_orders,
                },
            )
            return

        if status_filter == "saved":
            self._send_json(
                HTTPStatus.OK,
                {
                    "status": "saved",
                    "date": today,
                    "count": len(saved_today_orders),
                    "orders": saved_today_orders,
                    "saved": saved_today_orders,
                },
            )
            return

        self._send_json(
            HTTPStatus.OK,
            {
                "status": "all",
                "date": today,
                "running_count": running_only_count,
                "billed_count": billed_count,
                "active_count": len(active_orders),
                "saved_count": len(saved_today_orders),
                "count": len(active_orders) + len(saved_today_orders),
                "running": active_orders,
                "saved": saved_today_orders,
                "orders": active_orders + saved_today_orders,
            },
        )

    def _handle_get_parcel_order(self, parcel_id: str) -> None:
        try:
            db = self.state.vault.get_snapshot()
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})
            return

        for p in db.get("running_parcels") or []:
            if isinstance(p, dict) and str(p.get("id", "")) == parcel_id:
                p_status = "billed" if p.get("status") == "billed" else "running"
                order = {**p, "status": p_status, "order_type": "Parcel"}
                self._send_json(HTTPStatus.OK, {"status": p_status, "order": order, "parcel": order})
                return

        today = time.strftime("%Y-%m-%d")
        for b in db.get("bills") or []:
            if (
                isinstance(b, dict)
                and _is_parcel_order_type(b.get("order_type") or "Parcel")
                and str(b.get("created_at", ""))[:10] == today
                and (str(b.get("id", "")) == parcel_id or str(b.get("parcel_id", "")) == parcel_id)
            ):
                order = {**b, "status": "saved", "order_type": "Parcel"}
                self._send_json(HTTPStatus.OK, {"status": "saved", "order": order, "bill": order})
                return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Parcel order not found."})

    def _handle_get_parcel_receipt(self, parcel_id: str) -> None:
        try:
            db = self.state.vault.get_snapshot()
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})
            return

        # 1. Check saved Parcel / Takeaway bills (by bill id or original parcel_id)
        for b in db.get("bills") or []:
            if (
                isinstance(b, dict)
                and _is_parcel_order_type(b.get("order_type") or "Parcel")
                and (str(b.get("id", "")) == parcel_id or str(b.get("parcel_id", "")) == parcel_id)
            ):
                receipt = {**b, "status": "saved", "order_type": "Parcel", "is_provisional": False}
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "status": "saved",
                        "is_provisional": False,
                        "receipt": receipt,
                        "bill": receipt,
                    },
                )
                return

        # 2. Check open running / billed parcel orders (provisional receipt preview)
        for p in db.get("running_parcels") or []:
            if isinstance(p, dict) and str(p.get("id", "")) == parcel_id:
                settings = db.get("settings", {})
                lines = [
                    {
                        "item_id": l.get("item_id", ""),
                        "name": str(l.get("name", "Unknown Item")),
                        "unit_price": float(l.get("unit_price", 0)),
                        "quantity": int(l.get("quantity", 0)),
                        "line_total": float(l.get("line_total", 0)),
                        "tax_exempt": bool(l.get("tax_exempt", False)),
                    }
                    for l in (p.get("lines") or [])
                    if int(l.get("quantity", 0)) > 0
                ]
                subtotal = _money(p.get("subtotal", sum(_money(l["line_total"]) for l in lines)))
                tax_rate_dec = _money(p.get("tax_rate", settings.get("default_tax_rate", 5.0)))
                gst = self._compute_gst_and_roundoff(
                    subtotal,
                    tax_rate_dec,
                    taxable_subtotal=self._compute_taxable_subtotal(lines),
                    raw_discount_type=p.get("discount_type", "fixed"),
                    raw_discount_value=p.get("discount_value", 0),
                    currency=str(settings.get("currency", "₹") or "₹"),
                )
                now = time.strftime("%Y-%m-%dT%H:%M:%S")
                bill_num = p.get("bill_number") or self._peek_next_bill_number(db, now[:10])
                p_status = "billed" if p.get("status") == "billed" else "running"
                provisional_bill = {
                    "id": f"preview_{parcel_id}_{int(time.time())}",
                    "is_provisional": True,
                    "status": p_status,
                    "bill_number": bill_num,
                    "token_number": p.get("token_number"),
                    "created_at": p.get("billed_at") or p.get("updated_at") or p.get("started_at") or now,
                    "order_type": "Parcel",
                    "parcel_id": parcel_id,
                    "table_id": "",
                    "table_label": "",
                    "customer_name": str(p.get("customer_name", "")),
                    "customer_phone": str(p.get("customer_phone", "")),
                    "cashier_name": settings.get("cashier_name", "biller"),
                    "kot_numbers": list(p.get("kot_numbers") or []),
                    "lines": lines,
                    "subtotal": float(subtotal),
                    "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                    "discount_type": gst["discount_type"],
                    "discount_value": float(gst["discount_value"]),
                    "discount_amount": float(gst["discount_amount"]),
                    "discount_label": gst["discount_label"],
                    "net_subtotal": float(gst["net_subtotal"]),
                    "tax_rate": float(tax_rate_dec),
                    "cgst_rate": float(gst["cgst_rate"]),
                    "cgst_amount": float(gst["cgst_amount"]),
                    "sgst_rate": float(gst["sgst_rate"]),
                    "sgst_amount": float(gst["sgst_amount"]),
                    "tax_amount": float(gst["tax_amount"]),
                    "round_off": float(gst["round_off"]),
                    "total": float(gst["grand_total"]),
                    "payment_method": "",
                    "cash_received": None,
                    "change_returned": None,
                    "note": str(p.get("note", "")),
                    "currency": settings.get("currency", "₹"),
                    "restaurant_name": settings.get("restaurant_name", "Happi Family Dhaba"),
                    "address_line1": settings.get("address_line1", ""),
                    "address_line2": settings.get("address_line2", ""),
                    "phone": settings.get("phone", ""),
                    "gstin": settings.get("gstin", ""),
                }
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "ok": True,
                        "status": p_status,
                        "is_provisional": True,
                        "receipt": provisional_bill,
                        "provisional_bill": provisional_bill,
                        "parcel": p,
                    },
                )
                return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Parcel order not found."})

    def _build_canceled_bill_from_parcel_order(
        self,
        db: Dict[str, Any],
        parcel: Dict[str, Any],
        source: str,
        reason: str,
        now: str,
    ) -> Dict[str, Any]:
        settings = db.get("settings", {})
        lines = [
            {
                "item_id": l.get("item_id", ""),
                "name": str(l.get("name", "Unknown Item")),
                "unit_price": float(l.get("unit_price", 0)),
                "quantity": int(l.get("quantity", 0)),
                "line_total": float(l.get("line_total", 0)),
                "tax_exempt": bool(l.get("tax_exempt", False)),
            }
            for l in (parcel.get("lines") or [])
            if int(l.get("quantity", 0)) > 0
        ]
        subtotal = _money(parcel.get("subtotal", sum(_money(l["line_total"]) for l in lines)))
        tax_rate_dec = _money(parcel.get("tax_rate", settings.get("default_tax_rate", 5.0)))
        gst = self._compute_gst_and_roundoff(
            subtotal,
            tax_rate_dec,
            taxable_subtotal=self._compute_taxable_subtotal(lines),
            raw_discount_type=parcel.get("discount_type", "fixed"),
            raw_discount_value=parcel.get("discount_value", 0),
            currency=str(settings.get("currency", "₹") or "₹"),
        )
        tok = parcel.get("token_number")
        return {
            "id": f"cbill_{uuid.uuid4().hex[:10]}",
            "original_bill_id": "",
            "bill_number": parcel.get("bill_number"),
            "token_number": tok,
            "created_at": parcel.get("billed_at") or parcel.get("started_at") or now,
            "canceled_at": now,
            "cancel_source": source,
            "cancel_reason": reason,
            "order_type": "Parcel",
            "table_id": "",
            "table_label": f"Token #{tok}" if tok else "Parcel",
            "customer_name": str(parcel.get("customer_name", "")),
            "customer_phone": str(parcel.get("customer_phone", "")),
            "cashier_name": settings.get("cashier_name", "biller"),
            "kot_numbers": list(parcel.get("kot_numbers") or []),
            "lines": lines,
            "subtotal": float(subtotal),
            "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
            "discount_type": gst["discount_type"],
            "discount_value": float(gst["discount_value"]),
            "discount_amount": float(gst["discount_amount"]),
            "discount_label": gst["discount_label"],
            "net_subtotal": float(gst["net_subtotal"]),
            "tax_rate": float(tax_rate_dec),
            "cgst_rate": float(gst["cgst_rate"]),
            "cgst_amount": float(gst["cgst_amount"]),
            "sgst_rate": float(gst["sgst_rate"]),
            "sgst_amount": float(gst["sgst_amount"]),
            "tax_amount": float(gst["tax_amount"]),
            "round_off": float(gst["round_off"]),
            "total": float(parcel.get("total", gst["grand_total"])),
            "payment_method": "Unpaid",
            "cash_received": None,
            "change_returned": None,
            "note": str(parcel.get("note", "")),
            "currency": settings.get("currency", "₹"),
            "restaurant_name": settings.get("restaurant_name", "Happi Family Dhaba"),
            "address_line1": settings.get("address_line1", ""),
            "address_line2": settings.get("address_line2", ""),
            "phone": settings.get("phone", ""),
            "gstin": settings.get("gstin", ""),
            "is_canceled": True,
        }

    def _handle_parcel_kot(self, parcel_id: Optional[str], body: Dict[str, Any]) -> None:
        if "lines" not in body and "items" not in body:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Order lines are required."})
            return

        note = str(body.get("note", "")).strip()[:120]
        raw_tax_rate = body.get("tax_rate")

        daily_reset_flag = [False]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev_daily_dates = (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", "")))
            raw_lines = self._extract_parcel_lines_with_packing(db, body)
            if raw_lines is None:
                raise ValueError("Order lines are required.")

            parcels = db.setdefault("running_parcels", [])
            existing_idx = None
            existing_parcel = None
            if parcel_id:
                for idx, p in enumerate(parcels):
                    if str(p.get("id", "")) == parcel_id:
                        existing_idx = idx
                        existing_parcel = p
                        break
                if existing_parcel is None:
                    raise KeyError("Running parcel order not found.")

            prev_lines = existing_parcel.get("lines", []) if isinstance(existing_parcel, dict) else []
            prev_by_id = {l["item_id"]: l for l in prev_lines}

            raw_disc_type = (
                body.get("discount_type")
                if "discount_type" in body
                else (existing_parcel.get("discount_type", "fixed") if isinstance(existing_parcel, dict) else "fixed")
            )
            raw_disc_val = (
                body.get("discount_value")
                if "discount_value" in body
                else (existing_parcel.get("discount_value", 0) if isinstance(existing_parcel, dict) else 0)
            )

            resolved_lines, subtotal, tax_rate_dec, tax_amount, total = self._compute_lines_and_totals(
                db,
                raw_lines,
                raw_tax_rate,
                existing_lines_map=prev_by_id,
                menu_profile="default",
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
            )
            gst_kot = self._compute_gst_and_roundoff(
                subtotal,
                tax_rate_dec,
                taxable_subtotal=self._compute_taxable_subtotal(resolved_lines),
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                currency=str(db.get("settings", {}).get("currency", "₹") or "₹"),
            )

            if not resolved_lines and not prev_lines:
                raise ValueError("Add at least one item before generating a KOT.")

            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            new_by_id = {l["item_id"]: l for l in resolved_lines}

            changes: List[Dict[str, Any]] = []
            for l in resolved_lines:
                iid = l["item_id"]
                prev_sent = int(prev_by_id.get(iid, {}).get("kot_sent_qty", 0))
                delta = l["quantity"] - prev_sent
                if delta > 0:
                    changes.append(
                        {
                            "item_id": iid,
                            "name": l["name"],
                            "prev_qty": prev_sent,
                            "new_qty": l["quantity"],
                            "delta": delta,
                            "action": "NEW" if prev_sent == 0 else "ADD",
                        }
                    )
                elif delta < 0:
                    changes.append(
                        {
                            "item_id": iid,
                            "name": l["name"],
                            "prev_qty": prev_sent,
                            "new_qty": l["quantity"],
                            "delta": delta,
                            "action": "REDUCE",
                        }
                    )

            for iid, pl in prev_by_id.items():
                if iid not in new_by_id:
                    prev_sent = int(pl.get("kot_sent_qty", 0))
                    if prev_sent > 0:
                        changes.append(
                            {
                                "item_id": iid,
                                "name": pl["name"],
                                "prev_qty": prev_sent,
                                "new_qty": 0,
                                "delta": -prev_sent,
                                "action": "CANCEL",
                            }
                        )

            kot_numbers = list(existing_parcel.get("kot_numbers", [])) if isinstance(existing_parcel, dict) else []
            kot_ids = list(existing_parcel.get("kot_ids", [])) if isinstance(existing_parcel, dict) else []
            token_num = (
                existing_parcel.get("token_number")
                if isinstance(existing_parcel, dict) and existing_parcel.get("token_number")
                else self._allocate_token_number(db, today_str=now[:10])
            )
            customer_name = (
                str(body.get("customer_name", "")).strip()[:80]
                if "customer_name" in body
                else (existing_parcel.get("customer_name", "") if isinstance(existing_parcel, dict) else "")
            )
            customer_phone = (
                str(body.get("customer_phone", "")).strip()[:30]
                if "customer_phone" in body
                else (existing_parcel.get("customer_phone", "") if isinstance(existing_parcel, dict) else "")
            )
            final_note = (
                note
                if "note" in body
                else (existing_parcel.get("note", "") if isinstance(existing_parcel, dict) else "")
            )
            pid = existing_parcel["id"] if isinstance(existing_parcel, dict) else f"prc_{uuid.uuid4().hex[:10]}"
            created_kot = None

            if changes:
                kot_num = self._allocate_kot_number(db, today_str=now[:10])
                is_update = len(kot_numbers) > 0
                kot_id = f"kot_{uuid.uuid4().hex[:10]}"
                kot_numbers.append(kot_num)
                kot_ids.append(kot_id)
                created_kot = {
                    "id": kot_id,
                    "kot_number": kot_num,
                    "token_number": token_num,
                    "created_at": now,
                    "order_type": "Parcel",
                    "parcel_id": pid,
                    "table_id": "",
                    "table_label": f"PARCEL #{token_num}",
                    "section": "Parcel",
                    "is_update": is_update,
                    "customer_name": customer_name,
                    "customer_phone": customer_phone,
                    "note": final_note,
                    "restaurant_name": db["settings"].get("restaurant_name", "Happi Family Dhaba"),
                    "changes": changes,
                }
                db["kots"].insert(0, created_kot)

            if not resolved_lines:
                if isinstance(existing_parcel, dict) and prev_lines:
                    canceled_rec = self._build_canceled_bill_from_parcel_order(
                        db=db,
                        parcel=existing_parcel,
                        source="Parcel Order (All Items Canceled)",
                        reason=final_note or "All items canceled via KOT",
                        now=now,
                    )
                    db.setdefault("canceled_bills", []).insert(0, canceled_rec)
                if existing_idx is not None:
                    parcels.pop(existing_idx)
                return {"ok": True, "parcel": None, "order": None, "kot": created_kot}

            updated_order_lines = [
                {
                    "item_id": l["item_id"],
                    "name": l["name"],
                    "unit_price": l["unit_price"],
                    "quantity": l["quantity"],
                    "line_total": l["line_total"],
                    "tax_exempt": bool(l.get("tax_exempt", False)),
                    "kot_sent_qty": l["quantity"],
                }
                for l in resolved_lines
            ]
            parcel_obj = {
                "id": pid,
                "status": "running",
                "order_type": "Parcel",
                "started_at": existing_parcel.get("started_at", now) if isinstance(existing_parcel, dict) else now,
                "updated_at": now,
                "note": final_note,
                "customer_name": customer_name,
                "customer_phone": customer_phone,
                "token_number": token_num,
                "bill_number": existing_parcel.get("bill_number") if isinstance(existing_parcel, dict) else None,
                "bill_date": existing_parcel.get("bill_date", "") if isinstance(existing_parcel, dict) else "",
                "tax_rate": float(tax_rate_dec),
                "subtotal": float(subtotal),
                "pre_discount_subtotal": float(gst_kot["pre_discount_subtotal"]),
                "discount_type": gst_kot["discount_type"],
                "discount_value": float(gst_kot["discount_value"]),
                "discount_amount": float(gst_kot["discount_amount"]),
                "discount_label": gst_kot["discount_label"],
                "net_subtotal": float(gst_kot["net_subtotal"]),
                "cgst_rate": float(gst_kot["cgst_rate"]),
                "cgst_amount": float(gst_kot["cgst_amount"]),
                "sgst_rate": float(gst_kot["sgst_rate"]),
                "sgst_amount": float(gst_kot["sgst_amount"]),
                "tax_amount": float(tax_amount),
                "round_off": float(gst_kot["round_off"]),
                "total": float(total),
                "kot_numbers": kot_numbers,
                "kot_ids": kot_ids,
                "lines": updated_order_lines,
            }
            if existing_idx is not None:
                parcels[existing_idx] = parcel_obj
            else:
                parcels.insert(0, parcel_obj)

            if (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", ""))) != prev_daily_dates:
                daily_reset_flag[0] = True
            return {"ok": True, "parcel": parcel_obj, "order": parcel_obj, "kot": created_kot}

        try:
            res = self.state.vault.mutate(mutate)
            if daily_reset_flag[0]:
                self.state.ensure_daily_backup_if_unlocked(trigger="daily_reset", force=True)
            self._send_json(HTTPStatus.OK if parcel_id else HTTPStatus.CREATED, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_parcel_print_bill(self, parcel_id: Optional[str], body: Dict[str, Any]) -> None:
        """
        Generate a provisional receipt for a Parcel order and mark it as 'billed'
        (red state, awaiting payment — identical to Dine-In tables) WITHOUT saving
        to completed bills/sales yet. Works for both existing running parcels and
        brand-new parcel orders.
        """
        note = str(body.get("note", "")).strip()[:120]
        raw_tax_rate = body.get("tax_rate")

        daily_reset_flag = [False]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev_daily_dates = (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", "")))
            parcels = db.setdefault("running_parcels", [])
            idx = None
            existing_parcel = None
            if parcel_id:
                idx = next((i for i, p in enumerate(parcels) if str(p.get("id", "")) == parcel_id), None)
                if idx is None:
                    raise KeyError("Running parcel order not found.")
                existing_parcel = parcels[idx]

            prev_lines = existing_parcel.get("lines", []) if isinstance(existing_parcel, dict) else []
            prev_by_id = {l["item_id"]: l for l in prev_lines}

            extracted_lines = self._extract_parcel_lines_with_packing(db, body)
            lines_input = extracted_lines if extracted_lines is not None else prev_lines
            raw_disc_type = (
                body.get("discount_type")
                if "discount_type" in body
                else (existing_parcel.get("discount_type", "fixed") if isinstance(existing_parcel, dict) else "fixed")
            )
            raw_disc_val = (
                body.get("discount_value")
                if "discount_value" in body
                else (existing_parcel.get("discount_value", 0) if isinstance(existing_parcel, dict) else 0)
            )

            resolved_lines, subtotal, tax_rate_dec, tax_amount, total = self._compute_lines_and_totals(
                db,
                lines_input,
                raw_tax_rate,
                existing_lines_map=prev_by_id,
                menu_profile="default",
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
            )
            if not resolved_lines:
                raise ValueError("Add at least one item before printing a bill.")

            settings = db.get("settings", {})
            gst = self._compute_gst_and_roundoff(
                subtotal,
                tax_rate_dec,
                taxable_subtotal=self._compute_taxable_subtotal(resolved_lines),
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                currency=str(settings.get("currency", "₹") or "₹"),
            )
            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            today = now[:10]
            kot_numbers = list(existing_parcel.get("kot_numbers", [])) if isinstance(existing_parcel, dict) else []
            kot_ids = list(existing_parcel.get("kot_ids", [])) if isinstance(existing_parcel, dict) else []
            token_num = (
                existing_parcel.get("token_number")
                if isinstance(existing_parcel, dict) and existing_parcel.get("token_number")
                else self._allocate_token_number(db)
            )
            assigned_bill_num, assigned_bill_date = self._get_or_assign_table_bill_number(
                db, existing_parcel, today_str=today
            )
            if (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", ""))) != prev_daily_dates:
                daily_reset_flag[0] = True
            final_note = (
                note
                if "note" in body
                else (existing_parcel.get("note", "") if isinstance(existing_parcel, dict) else "")
            )
            final_customer = (
                str(body.get("customer_name", "")).strip()[:80]
                if "customer_name" in body
                else (existing_parcel.get("customer_name", "") if isinstance(existing_parcel, dict) else "")
            )
            final_phone = (
                str(body.get("customer_phone", "")).strip()[:30]
                if "customer_phone" in body
                else (existing_parcel.get("customer_phone", "") if isinstance(existing_parcel, dict) else "")
            )
            pid = existing_parcel["id"] if isinstance(existing_parcel, dict) else f"prc_{uuid.uuid4().hex[:10]}"

            updated_order_lines = [
                {
                    "item_id": l["item_id"],
                    "name": l["name"],
                    "unit_price": l["unit_price"],
                    "quantity": l["quantity"],
                    "line_total": l["line_total"],
                    "tax_exempt": bool(l.get("tax_exempt", False)),
                    "kot_sent_qty": int(prev_by_id.get(l["item_id"], {}).get("kot_sent_qty", 0)),
                }
                for l in resolved_lines
            ]

            updated_parcel = {
                "id": pid,
                "status": "billed",
                "order_type": "Parcel",
                "started_at": existing_parcel.get("started_at", now) if isinstance(existing_parcel, dict) else now,
                "updated_at": now,
                "billed_at": now,
                "note": final_note,
                "customer_name": final_customer,
                "customer_phone": final_phone,
                "token_number": token_num,
                "bill_number": assigned_bill_num,
                "bill_date": assigned_bill_date,
                "tax_rate": float(tax_rate_dec),
                "subtotal": float(subtotal),
                "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                "discount_type": gst["discount_type"],
                "discount_value": float(gst["discount_value"]),
                "discount_amount": float(gst["discount_amount"]),
                "discount_label": gst["discount_label"],
                "net_subtotal": float(gst["net_subtotal"]),
                "cgst_rate": float(gst["cgst_rate"]),
                "cgst_amount": float(gst["cgst_amount"]),
                "sgst_rate": float(gst["sgst_rate"]),
                "sgst_amount": float(gst["sgst_amount"]),
                "tax_amount": float(tax_amount),
                "round_off": float(gst["round_off"]),
                "total": float(total),
                "kot_numbers": kot_numbers,
                "kot_ids": kot_ids,
                "lines": updated_order_lines,
            }
            if idx is not None:
                parcels[idx] = updated_parcel
            else:
                parcels.insert(0, updated_parcel)

            provisional_bill = {
                "id": f"preview_{pid}_{int(time.time())}",
                "is_provisional": True,
                "status": "billed",
                "bill_number": assigned_bill_num,
                "token_number": token_num,
                "created_at": now,
                "order_type": "Parcel",
                "parcel_id": pid,
                "table_id": "",
                "table_label": "",
                "customer_name": final_customer,
                "customer_phone": final_phone,
                "cashier_name": settings.get("cashier_name", "biller"),
                "kot_numbers": kot_numbers,
                "lines": resolved_lines,
                "subtotal": float(subtotal),
                "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                "raw_taxable_subtotal": float(gst["raw_taxable_subtotal"]),
                "non_gst_subtotal": float(gst["non_gst_subtotal"]),
                "taxable_subtotal": float(gst["taxable_subtotal"]),
                "discount_type": gst["discount_type"],
                "discount_value": float(gst["discount_value"]),
                "discount_amount": float(gst["discount_amount"]),
                "discount_label": gst["discount_label"],
                "net_subtotal": float(gst["net_subtotal"]),
                "tax_rate": float(tax_rate_dec),
                "cgst_rate": float(gst["cgst_rate"]),
                "cgst_amount": float(gst["cgst_amount"]),
                "sgst_rate": float(gst["sgst_rate"]),
                "sgst_amount": float(gst["sgst_amount"]),
                "tax_amount": float(tax_amount),
                "round_off": float(gst["round_off"]),
                "total": float(total),
                "payment_method": "",
                "cash_received": None,
                "change_returned": None,
                "note": final_note,
                "currency": settings.get("currency", "₹"),
                "restaurant_name": settings.get("restaurant_name", "Happi Family Dhaba"),
                "address_line1": settings.get("address_line1", ""),
                "address_line2": settings.get("address_line2", ""),
                "phone": settings.get("phone", ""),
                "gstin": settings.get("gstin", ""),
            }
            return {
                "ok": True,
                "parcel": updated_parcel,
                "order": updated_parcel,
                "provisional_bill": provisional_bill,
                "receipt": provisional_bill,
            }

        try:
            res = self.state.vault.mutate(mutate)
            if daily_reset_flag[0]:
                self.state.ensure_daily_backup_if_unlocked(trigger="daily_reset", force=True)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_parcel_settle(self, parcel_id: Optional[str], body: Dict[str, Any]) -> None:
        payment_method = str(body.get("payment_method", "Cash")).strip()
        if payment_method not in ALLOWED_PAYMENT_METHODS:
            payment_method = "Cash"
        note = str(body.get("note", "")).strip()[:120]
        customer_name = str(body.get("customer_name", "")).strip()[:80]
        customer_phone = str(body.get("customer_phone", "")).strip()[:30]
        raw_tax_rate = body.get("tax_rate")
        raw_cash_received = body.get("cash_received")

        daily_reset_flag = [False]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev_daily_dates = (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", "")))
            parcels = db.setdefault("running_parcels", [])
            idx = None
            existing_parcel = None
            if parcel_id:
                idx = next((i for i, p in enumerate(parcels) if str(p.get("id", "")) == parcel_id), None)
                if idx is None:
                    raise KeyError("Running parcel order not found.")
                existing_parcel = parcels[idx]

            prev_lines = existing_parcel.get("lines", []) if isinstance(existing_parcel, dict) else []
            prev_by_id = {l["item_id"]: l for l in prev_lines}

            extracted_lines = self._extract_parcel_lines_with_packing(db, body)
            lines_input = extracted_lines if extracted_lines is not None else prev_lines
            raw_disc_type = (
                body.get("discount_type")
                if "discount_type" in body
                else (existing_parcel.get("discount_type", "fixed") if isinstance(existing_parcel, dict) else "fixed")
            )
            raw_disc_val = (
                body.get("discount_value")
                if "discount_value" in body
                else (existing_parcel.get("discount_value", 0) if isinstance(existing_parcel, dict) else 0)
            )

            resolved_lines, subtotal, tax_rate_dec, tax_amount, total = self._compute_lines_and_totals(
                db,
                lines_input,
                raw_tax_rate,
                existing_lines_map=prev_by_id,
                menu_profile="default",
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
            )
            if not resolved_lines:
                raise ValueError("Cannot settle an empty parcel order.")

            settings = db.get("settings", {})
            gst = self._compute_gst_and_roundoff(
                subtotal,
                tax_rate_dec,
                taxable_subtotal=self._compute_taxable_subtotal(resolved_lines),
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                currency=str(settings.get("currency", "₹") or "₹"),
            )
            cash_received, change_returned = self._resolve_cash_settlement(
                payment_method, raw_cash_received, total
            )

            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            today = now[:10]
            if isinstance(existing_parcel, dict):
                bill_num, _ = self._get_or_assign_table_bill_number(db, existing_parcel, today_str=today)
                kot_numbers = list(existing_parcel.get("kot_numbers", []))
                token_num = existing_parcel.get("token_number") or self._allocate_token_number(db)
                final_note = note if "note" in body else existing_parcel.get("note", "")
                final_customer = (
                    customer_name if "customer_name" in body else existing_parcel.get("customer_name", "")
                )
                final_phone = (
                    customer_phone if "customer_phone" in body else existing_parcel.get("customer_phone", "")
                )
            else:
                bill_num = self._allocate_bill_number(db, today)
                kot_numbers = []
                token_num = self._allocate_token_number(db)
                final_note = note
                final_customer = customer_name
                final_phone = customer_phone

            if (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", ""))) != prev_daily_dates:
                daily_reset_flag[0] = True

            bill_id = f"bill_{uuid.uuid4().hex[:10]}"
            resolved_parcel_id = parcel_id or f"prc_{uuid.uuid4().hex[:10]}"

            bill = {
                "id": bill_id,
                "status": "saved",
                "bill_number": bill_num,
                "token_number": token_num,
                "created_at": now,
                "order_type": "Parcel",
                "parcel_id": resolved_parcel_id,
                "table_id": "",
                "table_label": "",
                "customer_name": final_customer,
                "customer_phone": final_phone,
                "cashier_name": settings.get("cashier_name", "biller"),
                "kot_numbers": kot_numbers,
                "lines": resolved_lines,
                "subtotal": float(subtotal),
                "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                "raw_taxable_subtotal": float(gst["raw_taxable_subtotal"]),
                "non_gst_subtotal": float(gst["non_gst_subtotal"]),
                "taxable_subtotal": float(gst["taxable_subtotal"]),
                "discount_type": gst["discount_type"],
                "discount_value": float(gst["discount_value"]),
                "discount_amount": float(gst["discount_amount"]),
                "discount_label": gst["discount_label"],
                "net_subtotal": float(gst["net_subtotal"]),
                "tax_rate": float(tax_rate_dec),
                "cgst_rate": float(gst["cgst_rate"]),
                "cgst_amount": float(gst["cgst_amount"]),
                "sgst_rate": float(gst["sgst_rate"]),
                "sgst_amount": float(gst["sgst_amount"]),
                "tax_amount": float(tax_amount),
                "round_off": float(gst["round_off"]),
                "total": float(total),
                "payment_method": payment_method,
                "cash_received": cash_received,
                "change_returned": change_returned,
                "note": final_note,
                "currency": settings.get("currency", "₹"),
                "restaurant_name": settings.get("restaurant_name", "Happi Family Dhaba"),
                "address_line1": settings.get("address_line1", ""),
                "address_line2": settings.get("address_line2", ""),
                "phone": settings.get("phone", ""),
                "gstin": settings.get("gstin", ""),
            }
            db["bills"].insert(0, bill)
            self._record_discount_log(db, bill)
            if idx is not None:
                parcels.pop(idx)
            return {
                "ok": True,
                "status": "saved",
                "bill": bill,
                "parcel": bill,
                "order": bill,
                "settled_parcel_id": resolved_parcel_id,
            }

        try:
            res = self.state.vault.mutate(mutate)
            if daily_reset_flag[0]:
                self.state.ensure_daily_backup_if_unlocked(trigger="daily_reset", force=True)
            self._send_json(HTTPStatus.CREATED, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_parcel_clear(self, parcel_id: str, body: Optional[Dict[str, Any]] = None) -> None:
        reason = str((body or {}).get("reason", "")).strip()[:160]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            parcels = db.setdefault("running_parcels", [])
            idx = next((i for i, p in enumerate(parcels) if str(p.get("id", "")) == parcel_id), None)
            if idx is None:
                raise KeyError("Running parcel order not found.")
            existing_parcel = parcels.pop(idx)
            now = time.strftime("%Y-%m-%dT%H:%M:%S")

            canceled_record = None
            if existing_parcel.get("lines") or []:
                cancel_source = (
                    "Parcel Order (Billed)"
                    if existing_parcel.get("status") == "billed"
                    else "Parcel Order (Running)"
                )
                canceled_record = self._build_canceled_bill_from_parcel_order(
                    db=db,
                    parcel=existing_parcel,
                    source=cancel_source,
                    reason=reason,
                    now=now,
                )
                db.setdefault("canceled_bills", []).insert(0, canceled_record)

            return {"ok": True, "parcel_id": parcel_id, "canceled_bill": canceled_record}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_create_standalone_kot(self, body: Dict[str, Any]) -> None:
        raw_lines = body.get("lines")
        if not isinstance(raw_lines, list) or len(raw_lines) == 0:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Add at least one item to generate a KOT."})
            return

        order_type = _normalize_order_type(body.get("order_type", "Parcel"), default="Parcel")
        note = str(body.get("note", "")).strip()[:120]

        daily_reset_flag = [False]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev_daily_dates = (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", "")))
            resolved_lines, _, _, _, _ = self._compute_lines_and_totals(db, raw_lines, 0)
            if not resolved_lines:
                raise ValueError("Add at least one item to generate a KOT.")

            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            kot_num = self._allocate_kot_number(db, today_str=now[:10])
            if (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", ""))) != prev_daily_dates:
                daily_reset_flag[0] = True
            kot = {
                "id": f"kot_{uuid.uuid4().hex[:10]}",
                "kot_number": kot_num,
                "created_at": now,
                "order_type": order_type,
                "table_id": "",
                "table_label": order_type.upper(),
                "section": order_type,
                "is_update": False,
                "note": note,
                "restaurant_name": db["settings"].get("restaurant_name", "My Restaurant"),
                "changes": [
                    {
                        "item_id": l["item_id"],
                        "name": l["name"],
                        "prev_qty": 0,
                        "new_qty": l["quantity"],
                        "delta": l["quantity"],
                        "action": "NEW",
                    }
                    for l in resolved_lines
                ],
            }
            db["kots"].insert(0, kot)
            return kot

        try:
            created = self.state.vault.mutate(mutate)
            if daily_reset_flag[0]:
                self.state.ensure_daily_backup_if_unlocked(trigger="daily_reset", force=True)
            self._send_json(HTTPStatus.CREATED, {"kot": created})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Bills ----

    def _handle_create_bill(self, body: Dict[str, Any]) -> None:
        raw_lines = body.get("lines")
        if not isinstance(raw_lines, list) or len(raw_lines) == 0:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Add at least one item to save a bill."})
            return

        payment_method = str(body.get("payment_method", "Cash")).strip()
        if payment_method not in ALLOWED_PAYMENT_METHODS:
            payment_method = "Cash"
        order_type = _normalize_order_type(body.get("order_type", "Parcel"), default="Parcel")
        table_id = str(body.get("table_id", "")).strip().upper()
        note = str(body.get("note", "")).strip()[:120]
        customer_name = str(body.get("customer_name", "")).strip()[:80]
        customer_phone = str(body.get("customer_phone", "")).strip()[:30]
        raw_tax_rate = body.get("tax_rate")
        raw_cash_received = body.get("cash_received")
        raw_disc_type = body.get("discount_type", "fixed")
        raw_disc_val = body.get("discount_value", 0)

        daily_reset_flag = [False]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            prev_daily_dates = (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", "")))
            menu_profile = "default"
            resolved_table_label = table_id
            if order_type == "Dine-In" and table_id:
                tbl_obj = (db.get("tables") or {}).get(table_id)
                if isinstance(tbl_obj, dict):
                    menu_profile = self._get_table_menu_profile(db, tbl_obj)
                    resolved_table_label = str(tbl_obj.get("label") or table_id)
                elif table_id.startswith("A") or table_id.startswith("R-"):
                    menu_profile = "a_section"
            bill_lines, subtotal, tax_rate_dec, tax_amount, total = self._compute_lines_and_totals(
                db,
                raw_lines,
                raw_tax_rate,
                menu_profile=menu_profile,
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
            )
            if not bill_lines:
                raise ValueError("Add at least one item to save a bill.")

            settings = db.get("settings", {})
            gst = self._compute_gst_and_roundoff(
                subtotal,
                tax_rate_dec,
                taxable_subtotal=self._compute_taxable_subtotal(bill_lines),
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                currency=str(settings.get("currency", "₹") or "₹"),
            )
            cash_received, change_returned = self._resolve_cash_settlement(
                payment_method, raw_cash_received, total
            )

            bill_num = self._allocate_bill_number(db)
            token_num = self._allocate_token_number(db)
            if (str(db.get("daily_bill_date", "")), str(db.get("daily_kot_date", ""))) != prev_daily_dates:
                daily_reset_flag[0] = True

            bill = {
                "id": f"bill_{uuid.uuid4().hex[:10]}",
                "bill_number": bill_num,
                "token_number": token_num,
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "order_type": order_type,
                "table_id": table_id if order_type == "Dine-In" else "",
                "table_label": resolved_table_label if order_type == "Dine-In" else "",
                "customer_name": customer_name,
                "customer_phone": customer_phone,
                "cashier_name": settings.get("cashier_name", "biller"),
                "kot_numbers": [],
                "lines": bill_lines,
                "subtotal": float(subtotal),
                "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                "raw_taxable_subtotal": float(gst["raw_taxable_subtotal"]),
                "non_gst_subtotal": float(gst["non_gst_subtotal"]),
                "taxable_subtotal": float(gst["taxable_subtotal"]),
                "discount_type": gst["discount_type"],
                "discount_value": float(gst["discount_value"]),
                "discount_amount": float(gst["discount_amount"]),
                "discount_label": gst["discount_label"],
                "net_subtotal": float(gst["net_subtotal"]),
                "tax_rate": float(tax_rate_dec),
                "cgst_rate": float(gst["cgst_rate"]),
                "cgst_amount": float(gst["cgst_amount"]),
                "sgst_rate": float(gst["sgst_rate"]),
                "sgst_amount": float(gst["sgst_amount"]),
                "tax_amount": float(tax_amount),
                "round_off": float(gst["round_off"]),
                "total": float(total),
                "payment_method": payment_method,
                "cash_received": cash_received,
                "change_returned": change_returned,
                "note": note,
                "currency": settings.get("currency", "₹"),
                "restaurant_name": settings.get("restaurant_name", "Happi Family Dhaba"),
                "address_line1": settings.get("address_line1", ""),
                "address_line2": settings.get("address_line2", ""),
                "phone": settings.get("phone", ""),
                "gstin": settings.get("gstin", ""),
            }
            db["bills"].insert(0, bill)  # newest first
            self._record_discount_log(db, bill)
            return bill

        try:
            saved = self.state.vault.mutate(mutate)
            if daily_reset_flag[0]:
                self.state.ensure_daily_backup_if_unlocked(trigger="daily_reset", force=True)
            self._send_json(HTTPStatus.CREATED, {"bill": saved})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    @staticmethod
    def _resolve_payment_split(
        payment_method: str,
        raw_split: Any,
        total: Decimal,
    ) -> Optional[Dict[str, float]]:
        if payment_method != "Split":
            return None
        if not isinstance(raw_split, dict):
            raise ValueError("Enter split amounts for Cash, UPI, and/or Card.")
        norm_in = {str(k).strip().lower(): v for k, v in raw_split.items()}
        split_out: Dict[str, Decimal] = {}
        for mode in SPLIT_PAYMENT_MODES:
            raw_v = norm_in.get(mode.lower(), 0)
            if raw_v is None or str(raw_v).strip() == "":
                amt = Decimal("0.00")
            else:
                try:
                    amt = _money(raw_v)
                except (ValueError, TypeError) as exc:
                    raise ValueError(f"Invalid split amount for {mode}.") from exc
            if amt < Decimal("0.00"):
                raise ValueError(f"Split amount for {mode} cannot be negative.")
            split_out[mode] = amt
        non_zero = [m for m, a in split_out.items() if a > Decimal("0.00")]
        if len(non_zero) < 2:
            raise ValueError("Split payment requires positive amounts in at least 2 payment modes.")
        split_sum = sum(split_out.values(), Decimal("0.00")).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_UP
        )
        if split_sum != total:
            diff = (total - split_sum).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            raise ValueError(
                f"Split payment total ({split_sum:.2f}) must equal Grand Total ({total:.2f}); difference: {diff:+.2f}."
            )
        return {m: float(split_out[m]) for m in SPLIT_PAYMENT_MODES}

    @staticmethod
    def _build_bill_edit_diff(
        existing: Dict[str, Any],
        updated: Dict[str, Any],
        actor_name: str,
        actor_role: str,
        now: str,
        edit_reason: str = "",
        currency: str = "₹",
    ) -> Dict[str, Any]:
        old_lines = existing.get("lines") or []
        new_lines = updated.get("lines") or []

        def _line_key(line: Dict[str, Any], idx: int) -> str:
            lid = str(line.get("item_id") or "").strip()
            return lid if lid else f"line_{idx}_{str(line.get('name') or '').strip().lower()}"

        old_by_key: Dict[str, List[Dict[str, Any]]] = {}
        for idx, l in enumerate(old_lines):
            if isinstance(l, dict):
                old_by_key.setdefault(_line_key(l, idx), []).append(l)
        new_by_key: Dict[str, List[Dict[str, Any]]] = {}
        for idx, l in enumerate(new_lines):
            if isinstance(l, dict):
                new_by_key.setdefault(_line_key(l, idx), []).append(l)

        items_added: List[Dict[str, Any]] = []
        items_removed: List[Dict[str, Any]] = []
        items_modified: List[Dict[str, Any]] = []

        all_keys = list(dict.fromkeys(list(old_by_key.keys()) + list(new_by_key.keys())))
        for k in all_keys:
            olist = old_by_key.get(k, [])
            nlist = new_by_key.get(k, [])
            shared = min(len(olist), len(nlist))
            for i in range(shared):
                ol = olist[i]
                nl = nlist[i]
                o_qty = int(ol.get("quantity", 0))
                n_qty = int(nl.get("quantity", 0))
                o_price = round(float(ol.get("unit_price", 0)), 2)
                n_price = round(float(nl.get("unit_price", 0)), 2)
                if o_qty != n_qty or o_price != n_price or str(ol.get("name", "")) != str(nl.get("name", "")):
                    items_modified.append(
                        {
                            "item_id": str(nl.get("item_id") or ol.get("item_id") or ""),
                            "name": str(nl.get("name") or ol.get("name") or ""),
                            "before": {
                                "quantity": o_qty,
                                "unit_price": o_price,
                                "line_total": round(float(ol.get("line_total", o_qty * o_price)), 2),
                            },
                            "after": {
                                "quantity": n_qty,
                                "unit_price": n_price,
                                "line_total": round(float(nl.get("line_total", n_qty * n_price)), 2),
                            },
                        }
                    )
            for ol in olist[shared:]:
                items_removed.append(
                    {
                        "item_id": str(ol.get("item_id") or ""),
                        "name": str(ol.get("name") or ""),
                        "quantity": int(ol.get("quantity", 0)),
                        "unit_price": round(float(ol.get("unit_price", 0)), 2),
                        "line_total": round(float(ol.get("line_total", 0)), 2),
                    }
                )
            for nl in nlist[shared:]:
                items_added.append(
                    {
                        "item_id": str(nl.get("item_id") or ""),
                        "name": str(nl.get("name") or ""),
                        "quantity": int(nl.get("quantity", 0)),
                        "unit_price": round(float(nl.get("unit_price", 0)), 2),
                        "line_total": round(float(nl.get("line_total", 0)), 2),
                    }
                )

        def _norm_tracked(rec: Dict[str, Any], field: str) -> Any:
            val = rec.get(field)
            if field in {"note", "customer_name", "customer_phone", "created_at"}:
                return str(val or "").strip()
            if field == "payment_method":
                return str(val or "Cash").strip()
            if field == "discount_type":
                dt = str(val or "fixed").strip().lower()
                return dt if dt in ALLOWED_DISCOUNT_TYPES else "fixed"
            if field in {"discount_value", "discount_amount", "tax_rate"}:
                try:
                    return round(float(val or 0), 2)
                except (ValueError, TypeError):
                    return 0.0
            if field == "payment_split":
                if not isinstance(val, dict):
                    return None
                norm_sp = {m: round(float(val.get(m, 0) or 0), 2) for m in SPLIT_PAYMENT_MODES}
                return norm_sp if any(v > 0 for v in norm_sp.values()) else None
            return val

        tracked_fields = [
            "payment_method",
            "payment_split",
            "note",
            "customer_name",
            "customer_phone",
            "discount_type",
            "discount_value",
            "discount_amount",
            "tax_rate",
            "created_at",
        ]
        fields_changed: Dict[str, Dict[str, Any]] = {}
        for f in tracked_fields:
            b_val = _norm_tracked(existing, f)
            a_val = _norm_tracked(updated, f)
            if b_val != a_val:
                fields_changed[f] = {"before": b_val, "after": a_val}

        before_totals = {
            "subtotal": round(float(existing.get("subtotal", 0)), 2),
            "discount_amount": round(float(existing.get("discount_amount", 0)), 2),
            "tax_amount": round(float(existing.get("tax_amount", 0)), 2),
            "round_off": round(float(existing.get("round_off", 0)), 2),
            "total": round(float(existing.get("total", 0)), 2),
        }
        after_totals = {
            "subtotal": round(float(updated.get("subtotal", 0)), 2),
            "discount_amount": round(float(updated.get("discount_amount", 0)), 2),
            "tax_amount": round(float(updated.get("tax_amount", 0)), 2),
            "round_off": round(float(updated.get("round_off", 0)), 2),
            "total": round(float(updated.get("total", 0)), 2),
        }

        parts: List[str] = []
        if before_totals["total"] != after_totals["total"]:
            parts.append(f"Total {currency}{before_totals['total']:.2f} → {currency}{after_totals['total']:.2f}")
        if items_added:
            parts.append(f"+{len(items_added)} item(s) added")
        if items_removed:
            parts.append(f"-{len(items_removed)} item(s) removed")
        if items_modified:
            parts.append(f"{len(items_modified)} item(s) updated")
        if "payment_method" in fields_changed:
            parts.append(
                f"Payment {fields_changed['payment_method']['before']} → {fields_changed['payment_method']['after']}"
            )
        elif "payment_split" in fields_changed:
            parts.append("Split payment updated")
        if (
            "discount_amount" in fields_changed
            or "discount_value" in fields_changed
            or "discount_type" in fields_changed
        ):
            parts.append(
                f"Discount {currency}{before_totals['discount_amount']:.2f} → {currency}{after_totals['discount_amount']:.2f}"
            )
        if "tax_rate" in fields_changed:
            parts.append(
                f"Tax {fields_changed['tax_rate']['before']:g}% → {fields_changed['tax_rate']['after']:g}%"
            )
        if "note" in fields_changed:
            parts.append("Note updated")
        if "customer_name" in fields_changed or "customer_phone" in fields_changed:
            parts.append("Customer info updated")
        if "created_at" in fields_changed:
            parts.append("Date/Time audit override")
        if not parts:
            parts.append("Bill saved")

        return {
            "id": f"edit_{uuid.uuid4().hex[:10]}",
            "bill_id": str(existing.get("id") or ""),
            "bill_number": existing.get("bill_number"),
            "edited_at": now,
            "edited_by": actor_name,
            "actor_role": actor_role,
            "edit_reason": edit_reason,
            "summary": " • ".join(parts),
            "before": {
                "totals": before_totals,
                "payment_method": _norm_tracked(existing, "payment_method"),
                "payment_split": _norm_tracked(existing, "payment_split"),
                "discount_type": _norm_tracked(existing, "discount_type"),
                "discount_value": _norm_tracked(existing, "discount_value"),
                "tax_rate": _norm_tracked(existing, "tax_rate"),
                "note": _norm_tracked(existing, "note"),
                "customer_name": _norm_tracked(existing, "customer_name"),
                "customer_phone": _norm_tracked(existing, "customer_phone"),
                "created_at": _norm_tracked(existing, "created_at"),
            },
            "after": {
                "totals": after_totals,
                "payment_method": _norm_tracked(updated, "payment_method"),
                "payment_split": _norm_tracked(updated, "payment_split"),
                "discount_type": _norm_tracked(updated, "discount_type"),
                "discount_value": _norm_tracked(updated, "discount_value"),
                "tax_rate": _norm_tracked(updated, "tax_rate"),
                "note": _norm_tracked(updated, "note"),
                "customer_name": _norm_tracked(updated, "customer_name"),
                "customer_phone": _norm_tracked(updated, "customer_phone"),
                "created_at": _norm_tracked(updated, "created_at"),
            },
            "diff": {
                "items_added": items_added,
                "items_removed": items_removed,
                "items_modified": items_modified,
                "fields_changed": fields_changed,
            },
        }

    def _handle_update_bill(self, bill_id: str, body: Dict[str, Any]) -> None:
        raw_lines = body.get("lines")
        if not isinstance(raw_lines, list) or len(raw_lines) == 0:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {
                    "error": "A bill must have at least one item. Cancel this bill instead.",
                    "suggest_cancel": True,
                },
            )
            return

        sid = self._get_session_cookie()
        is_owner = self.state.is_owner_verified(sid)
        client_ip = self.client_address[0]
        actor_role = "owner" if is_owner else "staff"
        raw_edit_reason = str(body.get("edit_reason") or "").strip()[:200]
        raw_created_at_override = str(body.get("created_at_override") or "").strip()

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            idx = next((i for i, b in enumerate(db["bills"]) if b["id"] == bill_id), None)
            if idx is None:
                raise KeyError("Bill not found.")
            existing = db["bills"][idx]

            existing_order_type = _normalize_order_type(
                existing.get("order_type", "Parcel"), default="Parcel"
            )
            order_type = _normalize_order_type(
                body.get("order_type", existing_order_type), default=existing_order_type
            )
            table_id = str(
                body.get("table_id") if "table_id" in body else existing.get("table_id", "")
            ).strip().upper()
            table_label = (
                str(existing.get("table_label") or table_id).strip()
                if order_type == "Dine-In"
                else ""
            )
            if order_type == "Dine-In" and table_id and table_id != str(existing.get("table_id", "")).strip().upper():
                tbl_obj = (db.get("tables") or {}).get(table_id)
                table_label = str(tbl_obj.get("label") or table_id) if isinstance(tbl_obj, dict) else table_id

            payment_method = str(
                body.get("payment_method", existing.get("payment_method", "Cash"))
            ).strip()
            if payment_method not in ALLOWED_PAYMENT_METHODS:
                raise ValueError(f"Unsupported payment mode: {payment_method}")

            note = str(body.get("note") if "note" in body else existing.get("note", "")).strip()[:200]
            customer_name = str(
                body.get("customer_name") if "customer_name" in body else existing.get("customer_name", "")
            ).strip()[:80]
            customer_phone = str(
                body.get("customer_phone") if "customer_phone" in body else existing.get("customer_phone", "")
            ).strip()[:30]
            raw_tax_rate = body.get("tax_rate") if "tax_rate" in body else existing.get("tax_rate")
            raw_cash_received = (
                body.get("cash_received") if "cash_received" in body else None
            )
            raw_payment_split = (
                body.get("payment_split") if "payment_split" in body else existing.get("payment_split")
            )
            raw_disc_type = (
                body.get("discount_type") if "discount_type" in body else existing.get("discount_type", "fixed")
            )
            raw_disc_val = (
                body.get("discount_value") if "discount_value" in body else existing.get("discount_value", 0)
            )

            # Determine expected menu profile from the bill's table section (fallback to default)
            menu_profile = "default"
            if order_type == "Dine-In" and table_id:
                tbl_obj = (db.get("tables") or {}).get(table_id)
                if isinstance(tbl_obj, dict):
                    menu_profile = self._get_table_menu_profile(db, tbl_obj)
                elif table_id.startswith("A") or table_id.startswith("R-"):
                    menu_profile = "a_section"

            existing_lines_map = {
                str(l.get("item_id")): l
                for l in (existing.get("lines") or [])
                if isinstance(l, dict) and l.get("item_id")
            }

            bill_lines, subtotal, tax_rate_dec, tax_amount, total = self._compute_lines_and_totals(
                db,
                raw_lines,
                raw_tax_rate,
                existing_lines_map=existing_lines_map,
                menu_profile=menu_profile,
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                allow_custom_prices=True,
            )
            if not bill_lines:
                raise ValueError("__SUGGEST_CANCEL__:A bill must have at least one item. Cancel this bill instead.")
            if total <= Decimal("0.00"):
                raise ValueError("__SUGGEST_CANCEL__:Bill grand total must be greater than 0. Cancel the bill instead.")

            settings = db.get("settings", {})
            currency = str(existing.get("currency") or settings.get("currency", "₹") or "₹")
            gst = self._compute_gst_and_roundoff(
                subtotal,
                tax_rate_dec,
                taxable_subtotal=self._compute_taxable_subtotal(bill_lines),
                raw_discount_type=raw_disc_type,
                raw_discount_value=raw_disc_val,
                currency=currency,
            )

            payment_split = self._resolve_payment_split(payment_method, raw_payment_split, total)
            if payment_method == "Cash":
                cash_received, change_returned = self._resolve_cash_settlement(
                    payment_method, raw_cash_received, total
                )
            else:
                cash_received, change_returned = None, None

            # Preserve original Date & Time unless an authenticated Owner explicitly performs an audit override
            final_created_at = str(existing.get("created_at") or "")
            if raw_created_at_override:
                normalized_override = (
                    f"{raw_created_at_override}:00"
                    if len(raw_created_at_override) == 16
                    else raw_created_at_override
                )
                if normalized_override != final_created_at:
                    if not is_owner:
                        raise PermissionError(
                            "Owner Master Password verification is required to override bill Date & Time."
                        )
                    if not ISO_DATETIME_OVERRIDE_RE.match(raw_created_at_override):
                        raise ValueError("Invalid Date & Time override format. Expected YYYY-MM-DDTHH:MM.")
                    if not raw_edit_reason:
                        raise ValueError("Please provide an audit reason when overriding bill Date & Time.")
                    final_created_at = normalized_override

            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            cashier_label = str(settings.get("cashier_name") or "biller").strip() or "biller"
            actor_name = "Owner" if is_owner else f"{cashier_label} (Staff)"
            if client_ip and not _is_host_laptop_ip(client_ip):
                actor_name = f"{actor_name} [{client_ip}]"

            updated_bill = dict(existing)
            updated_bill.update(
                {
                    # Strictly preserve id, bill_number, token_number, kot_numbers, and shop snapshot
                    "created_at": final_created_at,
                    "order_type": order_type,
                    "table_id": table_id if order_type == "Dine-In" else "",
                    "table_label": table_label if order_type == "Dine-In" else "",
                    "customer_name": customer_name,
                    "customer_phone": customer_phone,
                    "lines": bill_lines,
                    "subtotal": float(subtotal),
                    "pre_discount_subtotal": float(gst["pre_discount_subtotal"]),
                    "raw_taxable_subtotal": float(gst["raw_taxable_subtotal"]),
                    "non_gst_subtotal": float(gst["non_gst_subtotal"]),
                    "taxable_subtotal": float(gst["taxable_subtotal"]),
                    "discount_type": gst["discount_type"],
                    "discount_value": float(gst["discount_value"]),
                    "discount_amount": float(gst["discount_amount"]),
                    "discount_label": gst["discount_label"],
                    "net_subtotal": float(gst["net_subtotal"]),
                    "tax_rate": float(tax_rate_dec),
                    "cgst_rate": float(gst["cgst_rate"]),
                    "cgst_amount": float(gst["cgst_amount"]),
                    "sgst_rate": float(gst["sgst_rate"]),
                    "sgst_amount": float(gst["sgst_amount"]),
                    "tax_amount": float(tax_amount),
                    "round_off": float(gst["round_off"]),
                    "total": float(total),
                    "payment_method": payment_method,
                    "payment_split": payment_split,
                    "cash_received": cash_received,
                    "change_returned": change_returned,
                    "note": note,
                    "updated_at": now,
                    "edited": True,
                    "edit_count": int(existing.get("edit_count") or 0) + 1,
                }
            )

            edit_entry = self._build_bill_edit_diff(
                existing,
                updated_bill,
                actor_name=actor_name,
                actor_role=actor_role,
                now=now,
                edit_reason=raw_edit_reason,
                currency=currency,
            )
            prev_history = list(existing.get("edit_history") or [])
            prev_history.insert(0, edit_entry)
            updated_bill["edit_history"] = prev_history[:50]

            db["bills"][idx] = updated_bill
            edit_logs = db.setdefault("bill_edit_logs", [])
            edit_logs.insert(0, edit_entry)
            if len(edit_logs) > 1000:
                del edit_logs[1000:]

            # Never reset or mutate daily bill/KOT/token counters during bill edits
            self._upsert_discount_log(db, updated_bill)
            return {"bill": updated_bill, "edit_entry": edit_entry}

        try:
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except PermissionError as exc:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc), "owner_required": True})
        except ValueError as exc:
            msg = str(exc)
            if msg.startswith("__SUGGEST_CANCEL__:"):
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": msg.removeprefix("__SUGGEST_CANCEL__:"), "suggest_cancel": True},
                )
            else:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": msg})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_cancel_bill(self, bill_id: str, body: Dict[str, Any]) -> None:
        reason = str((body or {}).get("reason", "")).strip()[:160]

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            idx = next((i for i, b in enumerate(db["bills"]) if b["id"] == bill_id), None)
            if idx is None:
                raise KeyError("Bill not found.")
            bill = db["bills"].pop(idx)
            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            canceled_rec = self._build_canceled_bill_from_saved(bill, reason=reason, now=now)
            db.setdefault("canceled_bills", []).insert(0, canceled_rec)
            self._mark_discount_log_canceled(db, bill_id, now)
            return {"canceled_bill": canceled_rec, "bill_id": bill_id}

        try:
            result = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, result)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_delete_bill(self, bill_id: str) -> None:
        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            idx = next((i for i, b in enumerate(db["bills"]) if b["id"] == bill_id), None)
            if idx is None:
                raise KeyError("Bill not found.")
            bill = db["bills"].pop(idx)
            now = time.strftime("%Y-%m-%dT%H:%M:%S")
            canceled_rec = self._build_canceled_bill_from_saved(bill, reason="", now=now)
            db.setdefault("canceled_bills", []).insert(0, canceled_rec)
            self._mark_discount_log_canceled(db, bill_id, now)
            return {"deleted_id": bill_id, "canceled_bill": canceled_rec}

        try:
            result = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, result)
        except KeyError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Sales Reports & CSV Export ----

    def _build_sales_report(
        self,
        db: Dict[str, Any],
        from_date: str,
        to_date: str,
        section_filter: str = "all",
    ) -> Dict[str, Any]:
        if from_date and not DATE_RE.match(from_date):
            raise ValueError("Invalid 'from' date format. Expected YYYY-MM-DD.")
        if to_date and not DATE_RE.match(to_date):
            raise ValueError("Invalid 'to' date format. Expected YYYY-MM-DD.")
        if from_date and to_date and from_date > to_date:
            raise ValueError("'From' date cannot be later than 'To' date.")

        # Build available section filter list (All Sections default + each table section + Parcel + Delivery)
        table_sections = db.get("table_sections", [])
        tables_map = db.get("tables", {}) if isinstance(db.get("tables"), dict) else {}
        available_sections: List[Dict[str, str]] = [{"id": "all", "label": "All Sections"}]
        valid_table_section_ids: set[str] = set()
        prefix_to_section: List[Tuple[str, str]] = []
        explicit_tid_to_section: Dict[str, str] = {}
        section_labels: Dict[str, str] = {"all": "All Sections", "parcel": "Parcel", "delivery": "Delivery"}

        for sec in table_sections:
            sid = str(sec.get("id") or sec.get("prefix") or "").strip().upper()
            prefix = str(sec.get("prefix") or sid).strip().upper()
            sname = str(sec.get("name") or sid).strip() or sid
            if not sid:
                continue
            label = sname if f"({prefix})" in sname else f"{sname} ({prefix})"
            valid_table_section_ids.add(sid)
            section_labels[sid] = label
            available_sections.append({"id": sid, "label": label})
            for tid in get_section_table_ids(sec):
                explicit_tid_to_section[tid] = sid
            if prefix:
                prefix_to_section.append((prefix, sid))

        prefix_to_section.sort(key=lambda p: -len(p[0]))
        available_sections.append({"id": "parcel", "label": "Parcel"})
        available_sections.append({"id": "delivery", "label": "Delivery"})

        raw_sec = str(section_filter or "all").strip()
        if not raw_sec or raw_sec.lower() == "all":
            active_section = "all"
        elif raw_sec.lower() in {"parcel", "delivery"}:
            active_section = raw_sec.lower()
        elif raw_sec.upper() in valid_table_section_ids:
            active_section = raw_sec.upper()
        else:
            active_section = "all"
        active_section_label = section_labels.get(active_section, "All Sections")

        def _resolve_bill_section(bill_rec: Dict[str, Any]) -> str:
            ot = _normalize_order_type(bill_rec.get("order_type", "Parcel"), default="Parcel")
            if ot == "Parcel":
                return "parcel"
            if ot == "Delivery":
                return "delivery"
            tid = str(bill_rec.get("table_id") or bill_rec.get("table_label") or "").strip().upper()
            if tid and tid in tables_map:
                sec_id = str(tables_map[tid].get("section", "")).strip().upper()
                if sec_id:
                    return sec_id
            if tid and tid in explicit_tid_to_section:
                return explicit_tid_to_section[tid]
            if tid:
                for pfx, sec_id in prefix_to_section:
                    if tid.startswith(pfx):
                        return sec_id
            return "dinein_other"

        bills = db.get("bills", [])
        matching: List[Dict[str, Any]] = []
        for bill in bills:
            bdate = str(bill.get("created_at", ""))[:10]
            if from_date and bdate < from_date:
                continue
            if to_date and bdate > to_date:
                continue
            if active_section != "all" and _resolve_bill_section(bill) != active_section:
                continue
            matching.append(bill)

        total_sales = Decimal("0.00")
        total_subtotal = Decimal("0.00")
        total_taxable_subtotal = Decimal("0.00")
        total_non_gst = Decimal("0.00")
        total_discount = Decimal("0.00")
        discounted_bill_count = 0
        total_tax = Decimal("0.00")
        total_cgst = Decimal("0.00")
        total_sgst = Decimal("0.00")
        total_round_off = Decimal("0.00")
        total_items_sold = 0
        report_discount_logs: List[Dict[str, Any]] = []

        payment_acc: Dict[str, Dict[str, Any]] = {
            "Cash": {"count": 0, "amount": Decimal("0.00")},
            "UPI": {"count": 0, "amount": Decimal("0.00")},
            "Card": {"count": 0, "amount": Decimal("0.00")},
            "Split": {"count": 0, "amount": Decimal("0.00")},
            "Other": {"count": 0, "amount": Decimal("0.00")},
        }
        order_type_acc: Dict[str, Dict[str, Any]] = {
            "Dine-In": {
                "count": 0,
                "amount": Decimal("0.00"),
                "subtotal": Decimal("0.00"),
                "taxable_subtotal": Decimal("0.00"),
                "non_gst": Decimal("0.00"),
                "discount": Decimal("0.00"),
                "tax": Decimal("0.00"),
                "round_off": Decimal("0.00"),
            },
            "Parcel": {
                "count": 0,
                "amount": Decimal("0.00"),
                "subtotal": Decimal("0.00"),
                "taxable_subtotal": Decimal("0.00"),
                "non_gst": Decimal("0.00"),
                "discount": Decimal("0.00"),
                "tax": Decimal("0.00"),
                "round_off": Decimal("0.00"),
            },
            "Delivery": {
                "count": 0,
                "amount": Decimal("0.00"),
                "subtotal": Decimal("0.00"),
                "taxable_subtotal": Decimal("0.00"),
                "non_gst": Decimal("0.00"),
                "discount": Decimal("0.00"),
                "tax": Decimal("0.00"),
                "round_off": Decimal("0.00"),
            },
        }
        item_acc: Dict[Tuple[str, str], Dict[str, Any]] = {}
        category_acc: Dict[str, Dict[str, Any]] = {}

        # Build read-only unified category lookup maps across ALL menu sections
        # (never mutates historical bills, bill numbers, or totals)
        profile_rank = {"default": 0, "a_section": 1}
        cats_by_id: Dict[str, Dict[str, Any]] = {}
        cat_canonical_by_key: Dict[str, Tuple[int, str, str]] = {}

        for cat in db.get("categories", []):
            cid = str(cat.get("id", "")).strip()
            cname = str(cat.get("name", "")).strip()
            ccolor = str(cat.get("color", "#4b5563")).strip() or "#4b5563"
            if cid:
                cats_by_id[cid] = cat
            if cname:
                ckey, pref_name, alias_color = _normalize_category_identity(cname)
                rank = profile_rank.get(str(cat.get("menu_profile", "default")), 2)
                display_name = pref_name
                display_color = ccolor if ccolor else (alias_color or "#4b5563")
                prev = cat_canonical_by_key.get(ckey)
                if prev is None or rank < prev[0]:
                    cat_canonical_by_key[ckey] = (rank, display_name, display_color)
                elif alias_color is None and prev[1].lower() != display_name.lower():
                    # For custom categories, prefer plural form over singular (e.g., "Beverages" over "Beverage")
                    p_low, d_low = prev[1].lower(), display_name.lower()
                    if d_low == p_low + "s" or (p_low.endswith("y") and d_low == p_low[:-1] + "ies"):
                        cat_canonical_by_key[ckey] = (prev[0], display_name, prev[2])

        items_by_id: Dict[str, Dict[str, Any]] = {}
        items_by_norm_name_ranked: Dict[str, Tuple[int, str, str, str]] = {}
        for itm in db.get("items", []):
            iid = str(itm.get("id", "")).strip()
            if iid:
                items_by_id[iid] = itm
            raw_iname = str(itm.get("name", "")).strip()
            cat_obj = cats_by_id.get(str(itm.get("category_id", "")).strip())
            if raw_iname and cat_obj:
                raw_cname = str(cat_obj.get("name", "")).strip()
                if raw_cname and not _is_favourite_category_name(raw_cname):
                    ckey, pref_name, alias_color = _normalize_category_identity(raw_cname)
                    _, canon_name, canon_color = cat_canonical_by_key.get(
                        ckey,
                        (2, pref_name, str(cat_obj.get("color", "#4b5563")).strip() or alias_color or "#4b5563"),
                    )
                    norm_ikey, _ = _normalize_item_identity(raw_iname, ckey)
                    raw_norm_ikey, _ = _normalize_item_identity(raw_iname, "")
                    rank = profile_rank.get(str(itm.get("menu_profile", "default")), 2)
                    for k_candidate in {norm_ikey, raw_norm_ikey}:
                        prev = items_by_norm_name_ranked.get(k_candidate)
                        if prev is None or rank < prev[0]:
                            items_by_norm_name_ranked[k_candidate] = (rank, ckey, canon_name, canon_color)

        def _resolve_line_category(line: Dict[str, Any]) -> Tuple[str, str, str]:
            lid = str(line.get("item_id", "")).strip()
            lname = str(line.get("name", "")).strip()
            lname_lower = lname.lower()

            # 1. Parcel packing items always unify under Parcel Packaging
            if lid in PARCEL_PACKING_ITEMS or lname_lower in {"small parcel", "big parcel"}:
                if "parcel_packaging" in cat_canonical_by_key:
                    _, cname, ccolor = cat_canonical_by_key["parcel_packaging"]
                    return ("parcel_packaging", cname, ccolor)
                return ("parcel_packaging", "Parcel Packaging", "#4b5563")

            # 2. Direct match by item_id in current menu (any section, skipping Favourite wrapper)
            menu_item = items_by_id.get(lid) if lid else None
            if menu_item is not None:
                cat_obj = cats_by_id.get(str(menu_item.get("category_id", "")).strip())
                if cat_obj:
                    raw_cname = str(cat_obj.get("name", "")).strip()
                    if raw_cname and not _is_favourite_category_name(raw_cname):
                        ckey, pref_name, alias_color = _normalize_category_identity(raw_cname)
                        _, canon_name, canon_color = cat_canonical_by_key.get(
                            ckey,
                            (2, pref_name, str(cat_obj.get("color", "#4b5563")).strip() or alias_color or "#4b5563"),
                        )
                        return (ckey, canon_name, canon_color)

            # 3. Snapshotted category_name on line (skip Favourite so historical Favourite sales resolve to main category)
            snap_cat = str(line.get("category_name", "")).strip()
            if snap_cat and not _is_favourite_category_name(snap_cat):
                ckey, pref_name, alias_color = _normalize_category_identity(snap_cat)
                _, canon_name, canon_color = cat_canonical_by_key.get(
                    ckey, (2, pref_name, alias_color or "#4b5563")
                )
                return (ckey, canon_name, canon_color)

            # 4. Fallback match by normalized item name across current menus
            norm_ikey, _ = _normalize_item_identity(lname)
            if norm_ikey in items_by_norm_name_ranked:
                _, ckey, canon_name, canon_color = items_by_norm_name_ranked[norm_ikey]
                return (ckey, canon_name, canon_color)

            # 5. Standalone Favourite-only item with no main category anywhere
            if snap_cat and _is_favourite_category_name(snap_cat):
                return ("favourite", "Favourite", "#d97706")

            # 6. Truly unknown legacy items
            return ("uncategorized_extras", "Uncategorized / Extras", "#4b5563")

        for bill in matching:
            b_lines = bill.get("lines", []) or []
            b_total = _money(bill.get("total", 0))
            b_sub = _money(bill.get("pre_discount_subtotal", bill.get("subtotal", 0)))
            if bill.get("raw_taxable_subtotal") is not None:
                b_taxable = min(b_sub, max(Decimal("0.00"), _money(bill.get("raw_taxable_subtotal", 0))))
            elif b_lines:
                b_taxable = min(b_sub, max(Decimal("0.00"), self._compute_taxable_subtotal(b_lines)))
            else:
                b_taxable = b_sub
            b_non_gst = max(Decimal("0.00"), (b_sub - b_taxable).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))

            # Exact pre-tax discount amount given (never includes any GST component)
            b_disc = max(Decimal("0.00"), _money(bill.get("discount_amount", 0)))
            if b_disc <= Decimal("0.00") and _money(bill.get("discount_value", 0)) > Decimal("0.00") and b_sub > Decimal("0.00"):
                _, _, b_disc = self._resolve_discount(
                    b_sub,
                    bill.get("discount_type", "fixed"),
                    bill.get("discount_value", 0),
                )
            b_disc = min(b_sub, b_disc)

            b_tax = _money(bill.get("tax_amount", 0))
            b_cgst = _money(bill.get("cgst_amount", (b_tax / Decimal("2")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)))
            b_sgst = _money(bill.get("sgst_amount", (b_tax - b_cgst).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)))
            b_expected_raw = (b_taxable - b_disc + b_tax + b_non_gst).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            b_round_off = (b_total - b_expected_raw).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

            total_sales += b_total
            total_subtotal += b_sub
            total_taxable_subtotal += b_taxable
            total_non_gst += b_non_gst
            total_discount += b_disc
            total_tax += b_tax
            total_cgst += b_cgst
            total_sgst += b_sgst
            total_round_off += b_round_off
            if b_disc > Decimal("0.00"):
                discounted_bill_count += 1
                d_entry = build_discount_log_entry(
                    {
                        **bill,
                        "pre_discount_subtotal": float(b_sub),
                        "raw_taxable_subtotal": float(b_taxable),
                        "discount_amount": float(b_disc),
                        "tax_amount": float(b_tax),
                        "total": float(b_total),
                    },
                    status="saved",
                )
                if d_entry is not None:
                    report_discount_logs.append(d_entry)

            pm = str(bill.get("payment_method", "Cash"))
            if pm not in payment_acc:
                pm = "Other"
            payment_acc[pm]["count"] += 1
            payment_acc[pm]["amount"] += b_total

            ot = _normalize_order_type(bill.get("order_type", "Parcel"), default="Parcel")
            if ot not in order_type_acc:
                ot = "Parcel"
            order_type_acc[ot]["count"] += 1
            order_type_acc[ot]["amount"] += b_total
            order_type_acc[ot]["subtotal"] += b_sub
            order_type_acc[ot]["taxable_subtotal"] += b_taxable
            order_type_acc[ot]["non_gst"] += b_non_gst
            order_type_acc[ot]["discount"] += b_disc
            order_type_acc[ot]["tax"] += b_tax
            order_type_acc[ot]["round_off"] += b_round_off

            for line in bill.get("lines", []):
                raw_name = str(line.get("name", "Unknown Item")).strip() or "Unknown Item"
                qty = int(line.get("quantity", 0))
                if qty <= 0:
                    continue
                raw_lt = line.get("line_total")
                if raw_lt is not None:
                    line_total = _money(raw_lt)
                else:
                    line_total = (_money(line.get("unit_price", 0)) * qty).quantize(
                        Decimal("0.01"), rounding=ROUND_HALF_UP
                    )
                total_items_sold += qty

                cat_key, cat_name, cat_color = _resolve_line_category(line)
                item_key, item_display = _normalize_item_identity(raw_name, cat_key)

                acc_key = (cat_key, item_key)
                if acc_key not in item_acc:
                    item_acc[acc_key] = {
                        "name": item_display,
                        "category": cat_name,
                        "category_color": cat_color,
                        "quantity": 0,
                        "total_sales": Decimal("0.00"),
                    }
                else:
                    prev_iname = item_acc[acc_key]["name"]
                    if (prev_iname.isupper() or prev_iname.islower()) and not (
                        item_display.isupper() or item_display.islower()
                    ):
                        item_acc[acc_key]["name"] = item_display
                item_acc[acc_key]["quantity"] += qty
                item_acc[acc_key]["total_sales"] += line_total

                if cat_key not in category_acc:
                    category_acc[cat_key] = {
                        "category_key": cat_key,
                        "category_name": cat_name,
                        "color": cat_color,
                        "total_quantity": 0,
                        "total_sales": Decimal("0.00"),
                        "items": {},
                    }
                cat_entry = category_acc[cat_key]
                cat_entry["total_quantity"] += qty
                cat_entry["total_sales"] += line_total

                if item_key not in cat_entry["items"]:
                    cat_entry["items"][item_key] = {
                        "name": item_display,
                        "quantity": 0,
                        "total_sales": Decimal("0.00"),
                    }
                else:
                    prev_cname = cat_entry["items"][item_key]["name"]
                    if (prev_cname.isupper() or prev_cname.islower()) and not (
                        item_display.isupper() or item_display.islower()
                    ):
                        cat_entry["items"][item_key]["name"] = item_display
                cat_entry["items"][item_key]["quantity"] += qty
                cat_entry["items"][item_key]["total_sales"] += line_total

        bill_count = len(matching)
        avg_bill = (
            (total_sales / Decimal(bill_count)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            if bill_count > 0
            else Decimal("0.00")
        )

        item_sales = sorted(
            [
                {
                    "name": v["name"],
                    "category": v["category"],
                    "category_color": v["category_color"],
                    "quantity": v["quantity"],
                    "total_sales": float(v["total_sales"]),
                    "avg_price": float(
                        (v["total_sales"] / Decimal(v["quantity"])).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                        if v["quantity"] > 0
                        else Decimal("0.00")
                    ),
                }
                for v in item_acc.values()
            ],
            key=lambda x: (-x["total_sales"], -x["quantity"], x["name"].lower()),
        )

        category_sales = []
        for cdata in category_acc.values():
            cat_items = sorted(
                [
                    {
                        "name": iv["name"],
                        "quantity": iv["quantity"],
                        "total_sales": float(iv["total_sales"]),
                        "avg_price": float(
                            (iv["total_sales"] / Decimal(iv["quantity"])).quantize(
                                Decimal("0.01"), rounding=ROUND_HALF_UP
                            )
                            if iv["quantity"] > 0
                            else Decimal("0.00")
                        ),
                    }
                    for iv in cdata["items"].values()
                ],
                key=lambda x: (-x["quantity"], -x["total_sales"], x["name"].lower()),
            )
            category_sales.append(
                {
                    "category_key": cdata["category_key"],
                    "category_name": cdata["category_name"],
                    "color": cdata["color"],
                    "total_quantity": cdata["total_quantity"],
                    "unique_items": len(cat_items),
                    "total_sales": float(cdata["total_sales"]),
                    "items": cat_items,
                }
            )
        category_sales.sort(
            key=lambda c: (
                1 if c["category_key"] == "uncategorized_extras" else 0,
                -c["total_sales"],
                -c["total_quantity"],
                c["category_name"].lower(),
            )
        )

        canceled_all = db.get("canceled_bills", [])
        matching_canceled: List[Dict[str, Any]] = []
        canceled_total_amount = Decimal("0.00")
        canceled_items_count = 0
        for cb in canceled_all:
            cb_date = str(cb.get("canceled_at") or cb.get("created_at") or "")[:10]
            if from_date and cb_date < from_date:
                continue
            if to_date and cb_date > to_date:
                continue
            if active_section != "all" and _resolve_bill_section(cb) != active_section:
                continue
            matching_canceled.append(cb)
            canceled_total_amount += _money(cb.get("total", 0))
            for line in cb.get("lines", []):
                canceled_items_count += int(line.get("quantity", 0))

        return {
            "from_date": from_date,
            "to_date": to_date,
            "section_filter": active_section,
            "section_label": active_section_label,
            "available_sections": available_sections,
            "restaurant_name": db["settings"].get("restaurant_name", "My Restaurant"),
            "currency": db["settings"].get("currency", "$"),
            "bill_count": bill_count,
            "total_sales": float(total_sales),
            "total_subtotal": float(total_subtotal),
            "total_taxable_subtotal": float(total_taxable_subtotal),
            "total_non_gst": float(total_non_gst),
            "total_discount": float(total_discount),
            "discounted_bill_count": discounted_bill_count,
            "total_tax": float(total_tax),
            "total_cgst": float(total_cgst),
            "total_sgst": float(total_sgst),
            "total_round_off": float(total_round_off),
            "average_bill": float(avg_bill),
            "total_items_sold": total_items_sold,
            "canceled_bill_count": len(matching_canceled),
            "canceled_total_amount": float(canceled_total_amount),
            "canceled_items_count": canceled_items_count,
            "discount_summary": {
                "count": discounted_bill_count,
                "total_discount": float(total_discount),
                "logs": report_discount_logs,
            },
            "payment_breakdown": {
                k: {"count": v["count"], "amount": float(v["amount"])} for k, v in payment_acc.items()
            },
            "order_type_breakdown": {
                k: {
                    "count": v["count"],
                    "amount": float(v["amount"]),
                    "subtotal": float(v["subtotal"]),
                    "taxable_subtotal": float(v["taxable_subtotal"]),
                    "non_gst": float(v["non_gst"]),
                    "discount": float(v["discount"]),
                    "tax": float(v["tax"]),
                    "round_off": float(v["round_off"]),
                }
                for k, v in order_type_acc.items()
            },
            "item_sales": item_sales,
            "category_sales": category_sales,
            "bills": matching,
            "canceled_bills": matching_canceled,
        }

    def _handle_reports_summary(self, query: Dict[str, List[str]]) -> None:
        from_date = (query.get("from") or [""])[0].strip()
        to_date = (query.get("to") or [""])[0].strip()
        section = (query.get("section") or ["all"])[0].strip()
        try:
            db = self.state.vault.get_snapshot()
            report = self._build_sales_report(db, from_date, to_date, section_filter=section)
            self._send_json(HTTPStatus.OK, {"report": report})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    def _handle_reports_export_csv(self, query: Dict[str, List[str]]) -> None:
        from_date = (query.get("from") or [""])[0].strip()
        to_date = (query.get("to") or [""])[0].strip()
        section = (query.get("section") or ["all"])[0].strip()
        try:
            db = self.state.vault.get_snapshot()
            report = self._build_sales_report(db, from_date, to_date, section_filter=section)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})
            return

        # Generate CSV purely in memory (never written to disk)
        buf = io.StringIO()
        writer = csv.writer(buf)
        cur = report["currency"]
        range_label = (
            f"{from_date or 'Start'} to {to_date or 'Present'}"
            if (from_date or to_date)
            else "All Time"
        )

        writer.writerow(["SALES REPORT", report["restaurant_name"]])
        writer.writerow(["Date Range", range_label])
        writer.writerow(["Section Filter", report.get("section_label", "All Sections")])
        writer.writerow(["Generated At", time.strftime("%Y-%m-%d %H:%M:%S")])
        writer.writerow([])
        writer.writerow(["SUMMARY"])
        writer.writerow(["Metric", "Value"])
        writer.writerow(["Total Bills", report["bill_count"]])
        writer.writerow(["Items Sold", report["total_items_sold"]])
        writer.writerow(["Taxable Subtotal", f"{report.get('total_taxable_subtotal', report['total_subtotal']):.2f}"])
        writer.writerow(["Total Discount (Excl. GST)", f"{report['total_discount']:.2f}"])
        writer.writerow(["Total CGST", f"{report['total_cgst']:.2f}"])
        writer.writerow(["Total SGST", f"{report['total_sgst']:.2f}"])
        writer.writerow(["Total Tax (GST)", f"{report['total_tax']:.2f}"])
        writer.writerow(["Non-GST Charges (Parcel)", f"{report.get('total_non_gst', 0.0):.2f}"])
        writer.writerow(["Round Off", f"{report.get('total_round_off', 0.0):.2f}"])
        writer.writerow(["Gross Item Subtotal", f"{report['total_subtotal']:.2f}"])
        writer.writerow([f"Total Sales ({cur})", f"{report['total_sales']:.2f}"])
        writer.writerow([f"Average Bill ({cur})", f"{report['average_bill']:.2f}"])
        writer.writerow(["Canceled Bills", report["canceled_bill_count"]])
        writer.writerow([f"Canceled Bills Amount ({cur})", f"{report['canceled_total_amount']:.2f}"])
        writer.writerow([])

        writer.writerow(["PAYMENT MODE BREAKDOWN"])
        writer.writerow(["Payment Mode", "Bills", f"Amount ({cur})"])
        for mode in ["Cash", "UPI", "Card", "Split", "Other"]:
            entry = report["payment_breakdown"][mode]
            if mode in {"Split", "Other"} and entry["count"] == 0:
                continue
            writer.writerow([mode, entry["count"], f"{entry['amount']:.2f}"])
        writer.writerow([])

        writer.writerow(["ORDER TYPE BREAKDOWN"])
        writer.writerow(["Order Type", "Bills", f"Tax ({cur})", f"Amount ({cur})"])
        for otype in ["Dine-In", "Parcel", "Delivery"]:
            entry = report["order_type_breakdown"][otype]
            writer.writerow([otype, entry["count"], f"{entry.get('tax', 0):.2f}", f"{entry['amount']:.2f}"])
        writer.writerow([])

        writer.writerow(["CATEGORY-WISE ITEM SALES"])
        writer.writerow(["Category", "Item Name", "Quantity Sold", f"Total Sales ({cur})"])
        for cat in report.get("category_sales", []):
            for it in cat.get("items", []):
                writer.writerow([cat["category_name"], it["name"], it["quantity"], f"{it['total_sales']:.2f}"])
            writer.writerow(
                [
                    f"{cat['category_name']} — TOTAL",
                    f"{cat['unique_items']} item(s)",
                    cat["total_quantity"],
                    f"{cat['total_sales']:.2f}",
                ]
            )
        writer.writerow([])

        writer.writerow(["ITEM-WISE SALES"])
        writer.writerow(["Item Name", "Category", "Quantity Sold", f"Avg Price ({cur})", f"Total Sales ({cur})"])
        for it in report["item_sales"]:
            writer.writerow(
                [it["name"], it.get("category", ""), it["quantity"], f"{it['avg_price']:.2f}", f"{it['total_sales']:.2f}"]
            )
        writer.writerow([])

        writer.writerow(["DETAILED BILLS"])
        writer.writerow(
            [
                "Bill #",
                "Token #",
                "Date & Time",
                "Order Type",
                "Table",
                "Payment Mode",
                "Subtotal",
                "Discount Type",
                "Discount",
                "Tax %",
                "Tax Amount",
                "Total",
                "Cash Received",
                "Change Returned",
                "Note",
            ]
        )
        for b in report["bills"]:
            cr = b.get("cash_received")
            ch = b.get("change_returned")
            b_disc_label = str(b.get("discount_label") or "").strip() or format_discount_label(
                b.get("discount_type"),
                b.get("discount_value"),
                b.get("discount_amount"),
                str(b.get("currency") or cur),
            )
            pm_display = str(b.get("payment_method", "") or "")
            if pm_display == "Split" and isinstance(b.get("payment_split"), dict):
                split_parts = [
                    f"{mode} {float(b['payment_split'].get(mode, 0) or 0):.2f}"
                    for mode in SPLIT_PAYMENT_MODES
                    if float(b["payment_split"].get(mode, 0) or 0) > 0
                ]
                if split_parts:
                    pm_display = f"Split ({', '.join(split_parts)})"
            writer.writerow(
                [
                    b.get("bill_number", ""),
                    b.get("token_number", ""),
                    b.get("created_at", ""),
                    _normalize_order_type(b.get("order_type", "Parcel"), default="Parcel"),
                    b.get("table_label", ""),
                    pm_display,
                    f"{float(b.get('subtotal', 0)):.2f}",
                    b_disc_label,
                    f"{float(b.get('discount_amount', 0)):.2f}",
                    f"{float(b.get('tax_rate', 0)):.2f}",
                    f"{float(b.get('tax_amount', 0)):.2f}",
                    f"{float(b.get('total', 0)):.2f}",
                    f"{float(cr):.2f}" if cr is not None else "",
                    f"{float(ch):.2f}" if ch is not None else "",
                    b.get("note", ""),
                ]
            )
        writer.writerow([])

        writer.writerow(["CANCELED BILLS"])
        writer.writerow(
            [
                "Bill #",
                "Canceled At",
                "Created At",
                "Source",
                "Order Type",
                "Table",
                "Customer",
                "Original Payment",
                "Items",
                "Subtotal",
                "Discount Type",
                "Discount",
                "Tax %",
                "Tax Amount",
                f"Canceled Total ({cur})",
                "Cancel Reason",
                "Note",
            ]
        )
        for cb in report.get("canceled_bills", []):
            items_desc = "; ".join(
                f"{int(l.get('quantity', 0))}x {l.get('name', '')}" for l in (cb.get("lines") or [])
            )
            bnum = cb.get("bill_number")
            cb_disc_label = str(cb.get("discount_label") or "").strip() or format_discount_label(
                cb.get("discount_type"),
                cb.get("discount_value"),
                cb.get("discount_amount"),
                str(cb.get("currency") or cur),
            )
            writer.writerow(
                [
                    bnum if bnum is not None else "",
                    cb.get("canceled_at", ""),
                    cb.get("created_at", ""),
                    cb.get("cancel_source", ""),
                    _normalize_order_type(cb.get("order_type", "Parcel"), default="Parcel"),
                    cb.get("table_label", ""),
                    cb.get("customer_name", ""),
                    cb.get("payment_method", "Unpaid"),
                    items_desc,
                    f"{float(cb.get('subtotal', 0)):.2f}",
                    cb_disc_label,
                    f"{float(cb.get('discount_amount', 0)):.2f}",
                    f"{float(cb.get('tax_rate', 0)):.2f}",
                    f"{float(cb.get('tax_amount', 0)):.2f}",
                    f"{float(cb.get('total', 0)):.2f}",
                    cb.get("cancel_reason", ""),
                    cb.get("note", ""),
                ]
            )

        csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
        fname_part = (
            f"{from_date}_to_{to_date}"
            if (from_date and to_date and from_date != to_date)
            else (from_date or to_date or "all_time")
        )
        filename = f"pos_sales_report_{fname_part}.csv"

        self.send_response(HTTPStatus.OK)
        self._write_security_headers()
        self.send_header("Content-Type", "text/csv; charset=utf-8")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Content-Length", str(len(csv_bytes)))
        self.end_headers()
        self.wfile.write(csv_bytes)

    def _handle_clear_history(self, body: Dict[str, Any]) -> None:
        if body.get("confirm") is not True:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Explicit confirmation is required to delete previous sales data."},
            )
            return

        def mutate(db: Dict[str, Any]) -> Dict[str, Any]:
            deleted_bills = len(db.get("bills", []))
            deleted_canceled_bills = len(db.get("canceled_bills", []))
            deleted_kots = len(db.get("kots", []))

            db["bills"] = []
            db["canceled_bills"] = []
            db["discount_logs"] = []
            db["bill_edit_logs"] = []
            db["kots"] = []
            db["next_bill_number"] = 1001
            db["daily_bill_date"] = ""
            db["daily_next_bill_number"] = 1
            db["daily_bill_counter"] = {"date": "", "last_bill_no": 0}
            db["daily_token_date"] = ""
            db["daily_next_token_number"] = 1
            db["daily_kot_date"] = ""
            db["daily_next_kot_number"] = 1
            db["next_kot_number"] = 1

            return {
                "deleted_bills": deleted_bills,
                "deleted_canceled_bills": deleted_canceled_bills,
                "deleted_kots": deleted_kots,
                "next_bill_number": db["next_bill_number"],
                "next_kot_number": db["next_kot_number"],
            }

        try:
            # Capture a safety backup snapshot in ./backups/ before clearing history
            self.state.ensure_daily_backup_if_unlocked(trigger="pre_clear_history", force=True)
            res = self.state.vault.mutate(mutate)
            self._send_json(HTTPStatus.OK, res)
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})

    # ---- Encrypted & Complete Backup / Restore ----

    def _handle_backup_export_complete(self, body: Dict[str, Any]) -> None:
        """
        Owner-protected complete backup download (.zip containing timestamped JSON snapshot
        + encrypted pos_vault.enc). Always requires Master Password verification.
        """
        credential = body.get("credential")
        if credential is None:
            credential = body.get("password") or ""
        if not isinstance(credential, str) or not credential.strip():
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Master Password is required to download backup data."},
            )
            return

        try:
            if not self.state.vault.verify_owner_credential(credential):
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Incorrect Master Password."})
                return
            db_snapshot = self.state.vault.get_snapshot()
            try:
                enc_bytes = self.state.vault.export_encrypted_bytes()
            except Exception:
                enc_bytes = None
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})
            return

        # Refresh today's local daily backup snapshot in ./backups/ as well
        self.state.backup_manager.ensure_daily_backup(
            db=db_snapshot,
            enc_bytes=enc_bytes,
            trigger="manual_export",
            force=True,
        )

        stamp = time.strftime("%Y-%m-%d_%H-%M")
        filename, zip_bytes, _ = build_backup_zip_bytes(
            db=db_snapshot,
            enc_bytes=enc_bytes,
            stamp=stamp,
            backup_type="manual",
            trigger="manual_download",
        )
        self.send_response(HTTPStatus.OK)
        self._write_security_headers()
        self.send_header("Content-Type", "application/zip")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Content-Length", str(len(zip_bytes)))
        self.end_headers()
        self.wfile.write(zip_bytes)

    def _handle_backup_download(self) -> None:
        try:
            raw_enc = self.state.vault.export_encrypted_bytes()
        except VaultLockedError:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Application is locked.", "locked": True})
            return
        except VaultNotInitializedError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
            return

        stamp = time.strftime("%Y%m%d_%H%M%S")
        filename = f"pos_vault_backup_{stamp}.enc"
        self.send_response(HTTPStatus.OK)
        self._write_security_headers()
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.send_header("Content-Length", str(len(raw_enc)))
        self.end_headers()
        self.wfile.write(raw_enc)

    def _handle_backup_restore(self, body: Dict[str, Any]) -> None:
        password = body.get("password", "")
        b64_content = body.get("backup_base64")
        text_content = body.get("backup_text")

        if isinstance(b64_content, str) and b64_content.strip():
            try:
                raw_bytes = base64.b64decode(b64_content.strip())
            except Exception:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid backup file encoding."})
                return
        elif isinstance(text_content, str) and text_content.strip():
            raw_bytes = text_content.encode("utf-8")
        else:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Please select an encrypted .enc backup file."})
            return

        try:
            client_ip = self.client_address[0]
            ua = (self.headers.get("User-Agent") or "").strip()
            sid, csrf, data = self.state.restore_backup(
                raw_bytes,
                password,
                client_ip=client_ip,
                user_agent=ua,
            )
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "data": data,
                    "auth": self.state.status(sid, client_ip),
                    "vault_info": self.state.vault.get_vault_info(),
                    "auto_backup": self.state.backup_manager.get_status(),
                },
                set_cookie=sid,
            )
        except InvalidPasswordError as exc:
            self._send_json(HTTPStatus.UNAUTHORIZED, {"error": str(exc)})
        except (ValueError, VaultError) as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})

    # ---- Static file serving ----

    def _serve_static(self, path: str) -> None:
        if path in {"/", "/index.html"}:
            target = STATIC_DIR / "index.html"
        elif path.startswith("/static/"):
            rel = path.removeprefix("/static/")
            target = (STATIC_DIR / rel).resolve()
            if not str(target).startswith(str(STATIC_DIR.resolve())):
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden."})
                return
        else:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found."})
            return

        if not target.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "File not found."})
            return

        ctype, _ = mimetypes.guess_type(str(target))
        if not ctype:
            ctype = "application/octet-stream"
        if ctype.startswith("text/") or ctype in {"application/javascript", "application/json"}:
            ctype = f"{ctype}; charset=utf-8"

        content = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self._write_security_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


class LocalPOSServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, state_manager: POSStateManager) -> None:
        class BoundHandler(POSRequestHandler):
            state = state_manager

        super().__init__((HOST, PORT), BoundHandler)
        self.state_manager = state_manager


def main() -> None:
    if "--print-lan-ip" in sys.argv[1:]:
        lan_ips = _get_local_lan_ips()
        if lan_ips:
            print(lan_ips[0])
        return

    vault = EncryptedVault(VAULT_PATH)
    backup_manager = LocalBackupManager(BACKUPS_DIR, retention_days=30)
    startup_bkp = backup_manager.run_startup_backup(VAULT_PATH)
    state_manager = POSStateManager(vault=vault, backup_manager=backup_manager)
    server = LocalPOSServer(state_manager)
    lan_ips = _get_local_lan_ips()

    print("=" * 64)
    print(" Local Restaurant POS — Offline Local Wi-Fi & Encrypted")
    print(f" Listening on:  {HOST}:{PORT}")
    print(f" Local URL:     http://localhost:{PORT}  (http://127.0.0.1:{PORT})")
    if lan_ips:
        print(f" LAN / Wi-Fi:   http://{lan_ips[0]}:{PORT}")
        for extra_ip in lan_ips[1:]:
            print(f" Alternate LAN: http://{extra_ip}:{PORT}")
    else:
        print(f" LAN / Wi-Fi:   Connect to Wi-Fi and open http://<LAN-IP>:{PORT}")
    print(f" Vault file:    {VAULT_PATH}")
    print(f" Daily backups: {BACKUPS_DIR} (last 30 days kept)")
    if startup_bkp.get("created"):
        print(f" Startup snap:  {startup_bkp.get('file')}")
    print(" Encryption:    AES-256-GCM + Argon2id")
    print(" Lock mode:     Startup password + manual Lock App button")
    print(" Press Ctrl+C to stop the server.")
    print("=" * 64, flush=True)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Local Restaurant POS...")
    finally:
        state_manager.stop()
        server.server_close()


if __name__ == "__main__":
    main()
