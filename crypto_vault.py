"""
Encrypted local vault for Local Restaurant POS.

Security guarantees:
- All persisted data is stored exclusively in a single AES-256-GCM encrypted file.
- Encryption key (256-bit) is derived from the master password via Argon2id.
- Master password is NEVER stored on disk (not even hashed); password validity is
  verified cryptographically via AES-256-GCM authenticated decryption.
- A fresh 96-bit random nonce is generated on every save.
- Header metadata (format, KDF params, salt) is authenticated as AAD.
- Atomic encrypted file replacement prevents partial writes without ever writing
  plaintext to disk.
- In-memory key material is zeroed and decrypted data is purged on lock.
"""

from __future__ import annotations

import base64
import copy
import hmac
import json
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from argon2.low_level import Type as Argon2Type
from argon2.low_level import hash_secret_raw
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from happi_menu_data import HAPPI_A_SECTION_MENU, HAPPI_G_PARCEL_MENU, HAPPI_KITTU_MENU


VAULT_FORMAT = "localpos-vault-v1"
DEFAULT_KDF_PARAMS = {
    "time_cost": 3,
    "memory_cost": 65536,  # 64 MiB
    "parallelism": 4,
    "hash_len": 32,  # 256-bit key
}


class VaultError(Exception):
    """Base error for vault operations."""


class VaultLockedError(VaultError):
    """Raised when attempting to access data while vault is locked."""


class VaultAlreadyInitializedError(VaultError):
    """Raised when setup is attempted on an existing vault."""


class VaultNotInitializedError(VaultError):
    """Raised when unlock is attempted before initial setup."""


class InvalidPasswordError(VaultError):
    """Raised when decryption fails due to an incorrect master password."""


def _zero_bytearray(buf: Optional[bytearray]) -> None:
    if buf is None:
        return
    for i in range(len(buf)):
        buf[i] = 0


def _build_aad(header: Dict[str, Any]) -> bytes:
    """Create canonical AAD bytes from header metadata."""
    aad_obj = {
        "format": header["format"],
        "kdf": header["kdf"],
        "kdf_params": header["kdf_params"],
        "salt": header["salt"],
    }
    return json.dumps(aad_obj, sort_keys=True, separators=(",", ":")).encode("utf-8")


def _derive_key(password: str, salt: bytes, kdf_params: Dict[str, int]) -> bytearray:
    raw = hash_secret_raw(
        secret=password.encode("utf-8"),
        salt=salt,
        time_cost=int(kdf_params["time_cost"]),
        memory_cost=int(kdf_params["memory_cost"]),
        parallelism=int(kdf_params["parallelism"]),
        hash_len=int(kdf_params["hash_len"]),
        type=Argon2Type.ID,
    )
    return bytearray(raw)


def _format_clean_number(val: float) -> str:
    rounded = round(float(val), 2)
    if abs(rounded - round(rounded)) < 0.005:
        return str(int(round(rounded)))
    return f"{rounded:.2f}".rstrip("0").rstrip(".")


def format_discount_label(
    discount_type: Any,
    discount_value: Any,
    discount_amount: Any,
    currency: str = "₹",
) -> str:
    """Build exact human-readable discount type label (e.g. '10% Discount' or 'Flat ₹50 Discount')."""
    try:
        d_amt = round(float(discount_amount or 0), 2)
    except (ValueError, TypeError):
        d_amt = 0.0
    if d_amt <= 0:
        return ""

    d_type = str(discount_type or "fixed").strip().lower()
    try:
        d_val = round(float(discount_value or 0), 2)
    except (ValueError, TypeError):
        d_val = 0.0

    cur = str(currency or "₹").strip() or "₹"
    if d_type == "percent" and d_val > 0:
        return f"{_format_clean_number(d_val)}% Discount"

    flat_val = d_val if d_val > 0 else d_amt
    return f"Flat {cur}{_format_clean_number(flat_val)} Discount"


def build_discount_log_entry(bill: Dict[str, Any], status: str = "saved") -> Optional[Dict[str, Any]]:
    """Build a structured discount audit log record for any bill with discount_amount > 0."""
    try:
        disc_amt = round(float(bill.get("discount_amount", 0) or 0), 2)
    except (ValueError, TypeError):
        disc_amt = 0.0
    if disc_amt <= 0:
        return None

    cur = str(bill.get("currency") or "₹")
    disc_type = str(bill.get("discount_type") or "fixed").strip().lower()
    if disc_type not in {"fixed", "percent"}:
        disc_type = "fixed"
    try:
        disc_val = round(float(bill.get("discount_value", 0) or 0), 2)
    except (ValueError, TypeError):
        disc_val = 0.0
    try:
        pre_sub = round(float(bill.get("pre_discount_subtotal", bill.get("subtotal", 0)) or 0), 2)
    except (ValueError, TypeError):
        pre_sub = 0.0
    try:
        net_sub = round(float(bill.get("net_subtotal", max(0.0, pre_sub - disc_amt)) or 0), 2)
    except (ValueError, TypeError):
        net_sub = max(0.0, round(pre_sub - disc_amt, 2))
    try:
        tax_amt = round(float(bill.get("tax_amount", 0) or 0), 2)
    except (ValueError, TypeError):
        tax_amt = 0.0
    try:
        grand_total = round(float(bill.get("total", 0) or 0), 2)
    except (ValueError, TypeError):
        grand_total = 0.0
    lines = bill.get("lines") if isinstance(bill.get("lines"), list) else []
    raw_taxable_val = bill.get("raw_taxable_subtotal")
    if raw_taxable_val is not None:
        try:
            taxable_sub = round(float(raw_taxable_val or 0), 2)
        except (ValueError, TypeError):
            taxable_sub = pre_sub
    elif lines:
        taxable_sub = round(
            sum(
                float(l.get("line_total", 0) or 0)
                for l in lines
                if isinstance(l, dict)
                and not bool(l.get("tax_exempt", False))
                and str(l.get("item_id") or "").strip() not in {"pkg_small_parcel", "pkg_big_parcel"}
                and str(l.get("name") or "").strip().lower() not in {"small parcel", "big parcel"}
            ),
            2,
        )
    else:
        taxable_sub = pre_sub
    non_gst_sub = max(0.0, round(pre_sub - taxable_sub, 2))
    net_taxable_val = bill.get("taxable_subtotal")
    if net_taxable_val is not None:
        try:
            net_taxable_sub = round(float(net_taxable_val or 0), 2)
        except (ValueError, TypeError):
            net_taxable_sub = max(0.0, round(taxable_sub - disc_amt, 2))
    else:
        net_taxable_sub = max(0.0, round(taxable_sub - disc_amt, 2))

    label = str(bill.get("discount_label") or "").strip() or format_discount_label(
        disc_type, disc_val, disc_amt, cur
    )
    return {
        "id": f"dlog_{uuid.uuid4().hex[:10]}",
        "bill_id": str(bill.get("original_bill_id") or bill.get("id") or ""),
        "bill_number": bill.get("bill_number"),
        "token_number": bill.get("token_number"),
        "created_at": str(bill.get("created_at") or ""),
        "order_type": str(bill.get("order_type") or "Parcel"),
        "table_id": str(bill.get("table_id") or ""),
        "table_label": str(bill.get("table_label") or ""),
        "pre_discount_subtotal": pre_sub,
        "taxable_subtotal": taxable_sub,
        "non_gst_subtotal": non_gst_sub,
        "net_taxable_subtotal": net_taxable_sub,
        "discount_type": disc_type,
        "discount_value": disc_val,
        "discount_label": label,
        "discount_amount": disc_amt,
        "net_subtotal": net_sub,
        "tax_amount": tax_amt,
        "grand_total": grand_total,
        "payment_method": str(bill.get("payment_method") or ""),
        "cashier_name": str(bill.get("cashier_name") or ""),
        "customer_name": str(bill.get("customer_name") or ""),
        "note": str(bill.get("note") or ""),
        "currency": cur,
        "status": status,
    }


def sanitize_data_for_client(data: Dict[str, Any]) -> Dict[str, Any]:
    """Return a client-safe copy of vault data without legacy secret hashes."""
    cleaned = copy.deepcopy(data)
    settings = cleaned.get("settings")
    if isinstance(settings, dict):
        settings.pop("owner_pin_hash", None)
        settings.pop("owner_pin_salt", None)
        settings.pop("has_owner_pin", None)
    return cleaned


def create_default_menu_cards() -> list[Dict[str, Any]]:
    return [
        {
            "id": "default",
            "name": "Default Menu (G-Tables & Parcel)",
            "description": "Assigned to G-Tables & Quick Billing / Parcel",
            "is_default": True,
        },
        {
            "id": "a_section",
            "name": "A-Section Menu (Tables A1–A8)",
            "description": "Assigned to A-Section Tables",
            "is_default": True,
        },
    ]


DEFAULT_ROOMS_TABLE_IDS = [
    "R-101",
    "R-102",
    "R-201",
    "R-202",
    "R-203",
    "R-204",
    "R-205",
    "R-206",
    "R-207",
    "R-208",
    "R-209",
    "R-210",
]


def normalize_table_ids(raw_ids: Any) -> list[str]:
    """Validate and deduplicate an ordered list of custom table IDs."""
    if isinstance(raw_ids, str):
        items = [part for part in re.split(r"[,;\n]+", raw_ids) if part.strip()]
    elif isinstance(raw_ids, list):
        items = raw_ids
    else:
        return []
    result: list[str] = []
    seen: set[str] = set()
    for raw in items:
        tid = re.sub(r"\s+", "", str(raw or "").strip()).upper()
        if not tid or len(tid) > 16:
            continue
        if not re.match(r"^[A-Z0-9][A-Z0-9_-]*$", tid):
            continue
        if tid not in seen:
            seen.add(tid)
            result.append(tid)
    return result


def get_section_table_ids(section: Dict[str, Any]) -> list[str]:
    """Return ordered table IDs for a section (explicit custom list or sequential prefix+1..N)."""
    custom_ids = normalize_table_ids(section.get("table_ids"))
    if custom_ids:
        return custom_ids
    prefix = str(section.get("prefix") or section.get("id") or "").strip().upper()
    try:
        count = max(1, min(100, int(section.get("table_count", 1))))
    except (ValueError, TypeError):
        count = 1
    return [f"{prefix}{i}" for i in range(1, count + 1)]


def format_section_range(section: Dict[str, Any]) -> str:
    """Format compact table range label, e.g. 'G1–G20' or 'R-101, R-102, R-201–R-210'."""
    custom_ids = normalize_table_ids(section.get("table_ids"))
    if custom_ids:
        parsed: list[Tuple[str, str, Optional[int]]] = []
        for tid in custom_ids:
            m = re.match(r"^(.*?)(\d+)$", tid)
            if m:
                parsed.append((tid, m.group(1), int(m.group(2))))
            else:
                parsed.append((tid, tid, None))

        parts: list[str] = []
        idx = 0
        n = len(parsed)
        while idx < n:
            start_tid, pfx, start_num = parsed[idx]
            if start_num is None:
                parts.append(start_tid)
                idx += 1
                continue
            end_idx = idx
            while (
                end_idx + 1 < n
                and parsed[end_idx + 1][1] == pfx
                and parsed[end_idx + 1][2] is not None
                and parsed[end_idx + 1][2] == parsed[end_idx][2] + 1
            ):
                end_idx += 1
            run_len = end_idx - idx + 1
            if run_len >= 3:
                parts.append(f"{start_tid}–{parsed[end_idx][0]}")
            else:
                for k in range(idx, end_idx + 1):
                    parts.append(parsed[k][0])
            idx = end_idx + 1
        return ", ".join(parts)

    prefix = str(section.get("prefix") or section.get("id") or "").strip().upper()
    try:
        count = max(1, min(100, int(section.get("table_count", 1))))
    except (ValueError, TypeError):
        count = 1
    return f"{prefix}1–{prefix}{count}" if count > 1 else f"{prefix}1"


def create_default_table_sections() -> list[Dict[str, Any]]:
    return [
        {
            "id": "G",
            "name": "Section 1",
            "prefix": "G",
            "table_count": 20,
            "menu_profile": "default",
            "is_default": True,
        },
        {
            "id": "A",
            "name": "Section 2",
            "prefix": "A",
            "table_count": 8,
            "menu_profile": "a_section",
            "is_default": True,
        },
        {
            "id": "R",
            "name": "Section 3 — Rooms",
            "prefix": "R",
            "table_count": len(DEFAULT_ROOMS_TABLE_IDS),
            "table_ids": list(DEFAULT_ROOMS_TABLE_IDS),
            "menu_profile": "a_section",
            "is_default": True,
        },
    ]


def build_section_tables(section: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    prefix = str(section.get("prefix", "")).strip().upper()
    sec_id = str(section.get("id", prefix))
    name = str(section.get("name", sec_id)).strip() or sec_id
    menu_profile = str(section.get("menu_profile") or "default").strip() or "default"
    table_ids = get_section_table_ids(section)
    range_str = format_section_range(section)
    section_name = f"{name} ({range_str})"
    tables: Dict[str, Dict[str, Any]] = {}
    for tid in table_ids:
        tables[tid] = {
            "id": tid,
            "label": tid,
            "section": sec_id,
            "section_name": section_name,
            "menu_profile": menu_profile,
            "status": "available",  # available | running | billed
            "order": None,
        }
    return tables


def create_default_tables() -> Dict[str, Dict[str, Any]]:
    tables: Dict[str, Dict[str, Any]] = {}
    for sec in create_default_table_sections():
        tables.update(build_section_tables(sec))
    return tables


DEFAULT_RESTAURANT_PROFILE = {
    "restaurant_name": "Happi Family Dhaba",
    "address_line1": "NH147, Thondavada,",
    "address_line2": "Chandragiri Mandal, Tirupati",
    "phone": "7777801804/8500001978",
    "gstin": "37AHOPK4605N1ZU",
    "cashier_name": "biller",
    "currency": "₹",
    "default_tax_rate": 5.0,
    "reset_bills_daily": True,
}


def _normalize_happi_profile_once(data: Dict[str, Any]) -> bool:
    """
    One-time normalization of saved Happi Family Dhaba restaurant name casing
    and address lines (removing 'village,' and adding trailing comma after Thondavada).
    """
    if data.get("happi_profile_v2_normalized"):
        return False

    changed = False
    settings = data.setdefault("settings", {})

    cur_name = str(settings.get("restaurant_name", "")).strip()
    if cur_name.lower() == "happi family dhaba" and cur_name != "Happi Family Dhaba":
        settings["restaurant_name"] = "Happi Family Dhaba"
        changed = True

    cur_addr1 = str(settings.get("address_line1", "")).strip()
    if cur_addr1.lower() == "nh147, thondavada":
        settings["address_line1"] = "NH147, Thondavada,"
        changed = True

    cur_addr2 = str(settings.get("address_line2", "")).strip()
    if cur_addr2.lower() in {
        "village, chandragiri mandal, tirupati",
        "village chandragiri mandal, tirupati",
    }:
        settings["address_line2"] = "Chandragiri Mandal, Tirupati"
        changed = True

    # Also clean up stored header fields on existing bills & KOTs so reprints match cleanly
    for bill in data.get("bills", []):
        bname = str(bill.get("restaurant_name", "")).strip()
        if bname.lower() == "happi family dhaba" and bname != "Happi Family Dhaba":
            bill["restaurant_name"] = "Happi Family Dhaba"
            changed = True
        baddr1 = str(bill.get("address_line1", "")).strip()
        if baddr1.lower() == "nh147, thondavada":
            bill["address_line1"] = "NH147, Thondavada,"
            changed = True
        baddr2 = str(bill.get("address_line2", "")).strip()
        if baddr2.lower() in {
            "village, chandragiri mandal, tirupati",
            "village chandragiri mandal, tirupati",
        }:
            bill["address_line2"] = "Chandragiri Mandal, Tirupati"
            changed = True

    for kot in data.get("kots", []):
        kname = str(kot.get("restaurant_name", "")).strip()
        if kname.lower() == "happi family dhaba" and kname != "Happi Family Dhaba":
            kot["restaurant_name"] = "Happi Family Dhaba"
            changed = True

    data["happi_profile_v2_normalized"] = True
    return True


def _migrate_daily_kot_reset_once(data: Dict[str, Any]) -> bool:
    """
    One-time migration to switch KOT numbering to daily reset starting at #1.
    Resets the active KOT counter cleanly so the next generated KOT starts at #1,
    without deleting any saved bills, canceled bills, or past KOT history.
    """
    if data.get("daily_kot_reset_v1_migrated"):
        return False

    data["daily_kot_date"] = ""
    data["daily_next_kot_number"] = 1
    data["next_kot_number"] = 1
    data["daily_kot_reset_v1_migrated"] = True
    return True


def ensure_schema(data: Dict[str, Any]) -> Dict[str, Any]:
    """Ensure older vault files seamlessly gain Restaurant Profile, Table, KOT & Daily Bill fields."""
    data["schema_version"] = 2
    settings = data.setdefault("settings", {})
    if not settings.get("restaurant_name") or settings.get("restaurant_name") == "My Restaurant":
        settings["restaurant_name"] = DEFAULT_RESTAURANT_PROFILE["restaurant_name"]
    settings.setdefault("address_line1", DEFAULT_RESTAURANT_PROFILE["address_line1"])
    settings.setdefault("address_line2", DEFAULT_RESTAURANT_PROFILE["address_line2"])
    settings.setdefault("phone", DEFAULT_RESTAURANT_PROFILE["phone"])
    settings.setdefault("gstin", DEFAULT_RESTAURANT_PROFILE["gstin"])
    settings.setdefault("cashier_name", DEFAULT_RESTAURANT_PROFILE["cashier_name"])
    settings.setdefault("currency", DEFAULT_RESTAURANT_PROFILE["currency"])
    settings.setdefault("default_tax_rate", DEFAULT_RESTAURANT_PROFILE["default_tax_rate"])
    settings.setdefault("reset_bills_daily", True)

    data.setdefault("next_bill_number", 1001)
    data.setdefault("daily_bill_date", "")
    data.setdefault("daily_next_bill_number", 1)
    data.setdefault("daily_bill_counter", {"date": data.get("daily_bill_date", ""), "last_bill_no": max(0, int(data.get("daily_next_bill_number", 1)) - 1)})
    data.setdefault("daily_token_date", "")
    data.setdefault("daily_next_token_number", 1)
    data.setdefault("daily_kot_date", "")
    data.setdefault("daily_next_kot_number", 1)
    data.setdefault("next_kot_number", 1)
    data.setdefault("categories", [])
    data.setdefault("items", [])
    data.setdefault("bills", [])
    data.setdefault("canceled_bills", [])
    data.setdefault("discount_logs", [])
    data.setdefault("bill_edit_logs", [])
    data.setdefault("kots", [])
    if not isinstance(data.get("discount_logs"), list):
        data["discount_logs"] = []
    if not isinstance(data.get("bill_edit_logs"), list):
        data["bill_edit_logs"] = []
    if not isinstance(data.get("running_parcels"), list):
        data["running_parcels"] = []

    # Device & Laptop management preferences (persisted encrypted in vault)
    dev_ctrl = data.get("device_control")
    if not isinstance(dev_ctrl, dict):
        dev_ctrl = {}
        data["device_control"] = dev_ctrl
    if "allow_lan_devices" not in dev_ctrl:
        dev_ctrl["allow_lan_devices"] = True
    else:
        dev_ctrl["allow_lan_devices"] = bool(dev_ctrl["allow_lan_devices"])
    if not isinstance(dev_ctrl.get("blocked_ips"), list):
        dev_ctrl["blocked_ips"] = []
    else:
        dev_ctrl["blocked_ips"] = [
            str(ip).strip() for ip in dev_ctrl["blocked_ips"] if str(ip).strip()
        ]
    if not isinstance(dev_ctrl.get("device_labels"), dict):
        dev_ctrl["device_labels"] = {}
    else:
        dev_ctrl["device_labels"] = {
            str(k).strip(): str(v).strip()[:48]
            for k, v in dev_ctrl["device_labels"].items()
            if str(k).strip() and str(v).strip()
        }

    # Normalize menu_cards (built-in default & a_section + any custom menu cards)
    default_cards = create_default_menu_cards()
    existing_cards = data.get("menu_cards")
    if not isinstance(existing_cards, list) or len(existing_cards) == 0:
        data["menu_cards"] = default_cards
    else:
        normalized_cards = []
        seen_card_ids = set()
        for raw_card in existing_cards:
            if not isinstance(raw_card, dict):
                continue
            cid = str(raw_card.get("id") or "").strip()
            if not cid or cid in seen_card_ids:
                continue
            seen_card_ids.add(cid)
            cname = str(raw_card.get("name") or cid).strip()[:50] or cid
            normalized_cards.append(
                {
                    "id": cid,
                    "name": cname,
                    "description": str(raw_card.get("description") or "").strip()[:120],
                    "is_default": bool(raw_card.get("is_default", cid in {"default", "a_section"})),
                }
            )
        for def_card in default_cards:
            if def_card["id"] not in seen_card_ids:
                normalized_cards.insert(0 if def_card["id"] == "default" else 1, def_card)
                seen_card_ids.add(def_card["id"])
        data["menu_cards"] = normalized_cards

    valid_card_ids = {c["id"] for c in data["menu_cards"]}

    existing_sections = data.get("table_sections")
    if not isinstance(existing_sections, list) or len(existing_sections) == 0:
        data["table_sections"] = create_default_table_sections()
    else:
        normalized_sections = []
        seen_sec_ids = set()
        for raw_sec in existing_sections:
            if not isinstance(raw_sec, dict):
                continue
            prefix = str(raw_sec.get("prefix") or raw_sec.get("id") or "").strip().upper()
            if not prefix:
                continue
            sec_id = str(raw_sec.get("id") or prefix).strip().upper()
            if sec_id in seen_sec_ids:
                continue
            seen_sec_ids.add(sec_id)
            try:
                tcount = max(1, min(100, int(raw_sec.get("table_count", 1))))
            except (ValueError, TypeError):
                tcount = 1
            raw_mp = str(raw_sec.get("menu_profile") or "default").strip() or "default"
            menu_prof = raw_mp if raw_mp in valid_card_ids else "default"
            custom_ids = normalize_table_ids(raw_sec.get("table_ids"))
            norm_sec: Dict[str, Any] = {
                "id": sec_id,
                "name": str(raw_sec.get("name") or sec_id).strip()[:60] or sec_id,
                "prefix": prefix,
                "table_count": len(custom_ids) if custom_ids else tcount,
                "menu_profile": menu_prof,
                "is_default": bool(raw_sec.get("is_default", sec_id in {"G", "A", "R"})),
            }
            if custom_ids:
                norm_sec["table_ids"] = custom_ids
            normalized_sections.append(norm_sec)
        data["table_sections"] = normalized_sections or create_default_table_sections()

    expected_tables: Dict[str, Dict[str, Any]] = {}
    for sec in data["table_sections"]:
        expected_tables.update(build_section_tables(sec))

    existing_tables = data.get("tables")
    if not isinstance(existing_tables, dict):
        data["tables"] = expected_tables
    else:
        for tid, default_tbl in expected_tables.items():
            if tid not in existing_tables:
                existing_tables[tid] = default_tbl
            else:
                existing_tables[tid].setdefault("id", tid)
                existing_tables[tid].setdefault("label", tid)
                existing_tables[tid]["section"] = default_tbl["section"]
                existing_tables[tid]["section_name"] = default_tbl["section_name"]
                existing_tables[tid]["menu_profile"] = default_tbl["menu_profile"]
                existing_tables[tid].setdefault("status", "available")
                existing_tables[tid].setdefault("order", None)

    default_currency = str(settings.get("currency", "₹") or "₹")
    logged_bill_ids = {
        str(entry.get("bill_id") or "")
        for entry in data.get("discount_logs", [])
        if isinstance(entry, dict) and entry.get("bill_id")
    }

    for bill in data["bills"]:
        bill.setdefault("order_type", "Takeaway")
        bill.setdefault("table_id", "")
        bill.setdefault("table_label", "")
        bill.setdefault("kot_numbers", [])
        bill.setdefault("pre_discount_subtotal", float(bill.get("subtotal", 0) or 0))
        bill.setdefault("discount_type", "fixed")
        bill.setdefault("discount_value", 0.0)
        bill.setdefault("discount_amount", 0.0)
        b_cur = str(bill.get("currency") or default_currency)
        if float(bill.get("discount_amount", 0) or 0) > 0:
            if not str(bill.get("discount_label") or "").strip():
                bill["discount_label"] = format_discount_label(
                    bill.get("discount_type"),
                    bill.get("discount_value"),
                    bill.get("discount_amount"),
                    b_cur,
                )
            bid = str(bill.get("id") or "")
            if bid and bid not in logged_bill_ids:
                log_entry = build_discount_log_entry(bill, status="saved")
                if log_entry is not None:
                    data["discount_logs"].append(log_entry)
                    logged_bill_ids.add(bid)
        else:
            bill.setdefault("discount_label", "")

    for cbill in data["canceled_bills"]:
        cbill.setdefault("order_type", "Takeaway")
        cbill.setdefault("table_id", "")
        cbill.setdefault("table_label", "")
        cbill.setdefault("kot_numbers", [])
        cbill.setdefault("cancel_reason", "")
        cbill.setdefault("cancel_source", "Saved Bill")
        cbill.setdefault("is_canceled", True)
        cbill.setdefault("pre_discount_subtotal", float(cbill.get("subtotal", 0) or 0))
        cbill.setdefault("discount_type", "fixed")
        cbill.setdefault("discount_value", 0.0)
        cbill.setdefault("discount_amount", 0.0)
        cb_cur = str(cbill.get("currency") or default_currency)
        if float(cbill.get("discount_amount", 0) or 0) > 0:
            if not str(cbill.get("discount_label") or "").strip():
                cbill["discount_label"] = format_discount_label(
                    cbill.get("discount_type"),
                    cbill.get("discount_value"),
                    cbill.get("discount_amount"),
                    cb_cur,
                )
        else:
            cbill.setdefault("discount_label", "")

    for cat in data["categories"]:
        if not cat.get("menu_profile"):
            cat["menu_profile"] = "default"

    for item in data["items"]:
        if not item.get("menu_profile"):
            item["menu_profile"] = "default"
        item.setdefault("ac_price", None)
        item.setdefault("tax_exempt", False)
        is_fav = bool(
            item.get("is_favourite")
            or item.get("favourite")
            or item.get("is_favorite")
            or item.get("favorite")
        )
        item["is_favourite"] = is_fav
        for legacy_fav_key in ("favourite", "is_favorite", "favorite"):
            item.pop(legacy_fav_key, None)

    return data


LEGACY_SAMPLE_ITEMS = {
    ("Garlic Bread", "Toasted herb butter baguette"),
    ("Crispy Calamari", "Served with lemon aioli"),
    ("Tomato Basil Soup", "Slow-roasted tomatoes & cream"),
    ("Margherita Pizza", "Fresh mozzarella, basil, tomato"),
    ("Classic Cheeseburger", "Brioche bun, cheddar & fries"),
    ("Grilled Chicken Pasta", "Creamy Alfredo penne"),
    ("Veggie Buddha Bowl", "Quinoa, roasted greens & tahini"),
    ("Fresh Lime Soda", "Sweet or salted chilled soda"),
    ("Iced Latte", "Double espresso over cold milk"),
    ("Mango Smoothie", "Alphonso mango & yogurt"),
    ("Chocolate Lava Cake", "Warm molten center with vanilla"),
    ("Tiramisu", "Espresso-soaked mascarpone layers"),
}
LEGACY_SAMPLE_CATEGORIES = {"Starters", "Mains", "Beverages", "Desserts"}


def _remove_legacy_sample_items(data: Dict[str, Any]) -> bool:
    """One-time removal of the built-in default sample food items from existing vaults."""
    if data.get("default_sample_cleaned"):
        return False

    items = data.get("items", [])
    removed_cat_ids = set()
    kept_items = []
    removed_any = False

    for item in items:
        key = (str(item.get("name", "")).strip(), str(item.get("description", "")).strip())
        if key in LEGACY_SAMPLE_ITEMS:
            removed_any = True
            if item.get("category_id"):
                removed_cat_ids.add(item["category_id"])
        else:
            kept_items.append(item)

    if removed_any:
        data["items"] = kept_items
        remaining_cat_ids = {i.get("category_id") for i in kept_items if i.get("category_id")}
        data["categories"] = [
            c
            for c in data.get("categories", [])
            if not (
                c.get("id") in removed_cat_ids
                and c.get("id") not in remaining_cat_ids
                and str(c.get("name", "")).strip() in LEGACY_SAMPLE_CATEGORIES
            )
        ]

    data["default_sample_cleaned"] = True
    return removed_any


def _load_happi_g_parcel_menu_once(data: Dict[str, Any]) -> bool:
    """One-time load of Happi Family Dhaba menu items (G Section & Parcel only; excluded from A Section)."""
    changed = False

    # Rename any existing "Rothimira Chicken" typo to "Kothimira Chicken"
    for item in data.get("items", []):
        if str(item.get("name", "")).strip().lower() == "rothimira chicken":
            item["name"] = "Kothimira Chicken"
            changed = True

    if data.get("happi_g_parcel_menu_v2_loaded"):
        return changed

    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    cats_by_name = {str(c.get("name", "")).strip().lower(): c for c in data.get("categories", [])}
    items_by_cat_and_name = {
        (str(i.get("category_id", "")), str(i.get("name", "")).strip().lower()): i
        for i in data.get("items", [])
    }

    for cat_name, cat_color, menu_items in HAPPI_G_PARCEL_MENU:
        cat_key = cat_name.strip().lower()
        cat_obj = cats_by_name.get(cat_key)
        if cat_obj is None:
            cat_obj = {
                "id": f"cat_{uuid.uuid4().hex[:10]}",
                "name": cat_name,
                "color": cat_color,
                "created_at": now,
            }
            data["categories"].append(cat_obj)
            cats_by_name[cat_key] = cat_obj
            changed = True

        cid = cat_obj["id"]
        for item_name, g_parcel_price, desc in menu_items:
            ikey = (cid, item_name.strip().lower())
            existing = items_by_cat_and_name.get(ikey)
            if existing is not None:
                existing["price"] = float(g_parcel_price)
                existing["ac_price"] = None
                if desc and not existing.get("description"):
                    existing["description"] = desc
                changed = True
            else:
                new_item = {
                    "id": f"itm_{uuid.uuid4().hex[:10]}",
                    "name": item_name,
                    "category_id": cid,
                    "price": float(g_parcel_price),
                    "ac_price": None,
                    "description": desc,
                    "available": True,
                    "created_at": now,
                }
                data["items"].append(new_item)
                items_by_cat_and_name[ikey] = new_item
                changed = True

    data["happi_g_parcel_menu_loaded"] = True
    data["happi_g_parcel_menu_v2_loaded"] = True
    return changed


def _load_happi_a_section_menu_once(data: Dict[str, Any]) -> bool:
    """One-time load of the independent A-Section Menu (exclusively for Tables A1–A8)."""
    if data.get("happi_a_section_menu_loaded"):
        return False

    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    cats_by_name = {
        str(c.get("name", "")).strip().lower(): c
        for c in data.get("categories", [])
        if c.get("menu_profile", "default") == "a_section"
    }
    items_by_cat_and_name = {
        (str(i.get("category_id", "")), str(i.get("name", "")).strip().lower()): i
        for i in data.get("items", [])
        if i.get("menu_profile", "default") == "a_section"
    }

    changed = False
    for cat_name, cat_color, menu_items in HAPPI_A_SECTION_MENU:
        cat_key = cat_name.strip().lower()
        cat_obj = cats_by_name.get(cat_key)
        if cat_obj is None:
            cat_obj = {
                "id": f"cat_{uuid.uuid4().hex[:10]}",
                "name": cat_name,
                "color": cat_color,
                "menu_profile": "a_section",
                "created_at": now,
            }
            data["categories"].append(cat_obj)
            cats_by_name[cat_key] = cat_obj
            changed = True

        cid = cat_obj["id"]
        for item_name, ac_price, desc in menu_items:
            ikey = (cid, item_name.strip().lower())
            existing = items_by_cat_and_name.get(ikey)
            if existing is not None:
                existing["price"] = float(ac_price)
                existing["menu_profile"] = "a_section"
                if desc and not existing.get("description"):
                    existing["description"] = desc
                changed = True
            else:
                new_item = {
                    "id": f"itm_{uuid.uuid4().hex[:10]}",
                    "name": item_name,
                    "category_id": cid,
                    "menu_profile": "a_section",
                    "price": float(ac_price),
                    "description": desc,
                    "available": True,
                    "created_at": now,
                }
                data["items"].append(new_item)
                items_by_cat_and_name[ikey] = new_item
                changed = True

    data["happi_a_section_menu_loaded"] = True
    return changed


HAPPI_PARCEL_ITEMS = [
    ("Small Parcel", 8.0, "Parcel packaging (0% GST)"),
    ("Big Parcel", 15.0, "Parcel packaging (0% GST)"),
]


def _load_happi_parcel_charges_once(data: Dict[str, Any]) -> bool:
    """
    One-time load of Parcel packaging items (Small Parcel ₹8, Big Parcel ₹15, 0% GST / tax exempt)
    under the 'Parcel' category in the Default Menu (G-Tables & Parcel) ONLY.
    Excluded from A-Section Menu.
    """
    if data.get("happi_parcel_charges_loaded") and data.get("happi_parcel_no_gst_v3"):
        return False

    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    parcel_cat = next(
        (
            c
            for c in data.get("categories", [])
            if c.get("menu_profile", "default") == "default"
            and str(c.get("name", "")).strip().lower() == "parcel"
        ),
        None,
    )
    if parcel_cat is None:
        parcel_cat = {
            "id": f"cat_{uuid.uuid4().hex[:10]}",
            "name": "Parcel",
            "color": "#4b5563",
            "menu_profile": "default",
            "created_at": now,
        }
        data["categories"].append(parcel_cat)

    cid = parcel_cat["id"]
    existing_by_name = {
        str(i.get("name", "")).strip().lower(): i
        for i in data.get("items", [])
        if i.get("menu_profile", "default") == "default" and i.get("category_id") == cid
    }

    for item_name, price_val, desc in HAPPI_PARCEL_ITEMS:
        key = item_name.strip().lower()
        existing = existing_by_name.get(key)
        if existing is not None:
            existing["price"] = float(price_val)
            existing["tax_exempt"] = True
            existing["menu_profile"] = "default"
            if not existing.get("description") or str(existing.get("description", "")).strip().lower() == "parcel packaging":
                existing["description"] = desc
        else:
            data["items"].append(
                {
                    "id": f"itm_{uuid.uuid4().hex[:10]}",
                    "name": item_name,
                    "category_id": cid,
                    "menu_profile": "default",
                    "price": float(price_val),
                    "tax_exempt": True,
                    "description": desc,
                    "available": True,
                    "created_at": now,
                }
            )

    data["happi_parcel_charges_loaded"] = True
    data["happi_parcel_no_gst_v3"] = True
    return True


def _load_happi_kittu_section_once(data: Dict[str, Any]) -> bool:
    """
    One-time non-destructive creation of the 'Kittu' table section (K1, K2)
    and its dedicated 'Kittu Menu' card with all 7 categories and 52 items.
    Leaves all existing sections (G, A, Parcel), menus, bills, and settings intact.
    """
    if data.get("happi_kittu_section_v1_loaded"):
        return False

    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    menu_cards = data.setdefault("menu_cards", create_default_menu_cards())
    kittu_card = next(
        (
            c
            for c in menu_cards
            if str(c.get("id", "")) == "kittu_menu"
            or str(c.get("name", "")).strip().lower() == "kittu menu"
        ),
        None,
    )
    if kittu_card is None:
        kittu_card = {
            "id": "kittu_menu",
            "name": "Kittu Menu",
            "description": "Dedicated menu for Kittu Section (K1–K2)",
            "is_default": False,
            "created_at": now,
        }
        menu_cards.append(kittu_card)
    kittu_card_id = str(kittu_card["id"])

    sections = data.setdefault("table_sections", create_default_table_sections())
    kittu_sec = next(
        (
            s
            for s in sections
            if str(s.get("id", "")).upper() == "K"
            or str(s.get("prefix", "")).upper() == "K"
        ),
        None,
    )
    if kittu_sec is None:
        kittu_sec = {
            "id": "K",
            "name": "Kittu",
            "prefix": "K",
            "table_count": 2,
            "menu_profile": kittu_card_id,
            "is_default": False,
        }
        sections.append(kittu_sec)
    else:
        kittu_sec["name"] = kittu_sec.get("name") or "Kittu"
        kittu_sec["menu_profile"] = kittu_card_id
        if int(kittu_sec.get("table_count", 0)) < 2:
            kittu_sec["table_count"] = 2

    tables_map = data.setdefault("tables", {})
    for tid, template in build_section_tables(kittu_sec).items():
        if tid not in tables_map:
            tables_map[tid] = template
        else:
            tables_map[tid]["section"] = template["section"]
            tables_map[tid]["section_name"] = template["section_name"]
            tables_map[tid]["menu_profile"] = template["menu_profile"]

    cats_by_name = {
        str(c.get("name", "")).strip().lower(): c
        for c in data.get("categories", [])
        if c.get("menu_profile", "default") == kittu_card_id
    }
    items_by_cat_and_name = {
        (str(i.get("category_id", "")), str(i.get("name", "")).strip().lower()): i
        for i in data.get("items", [])
        if i.get("menu_profile", "default") == kittu_card_id
    }

    for cat_name, cat_color, menu_items in HAPPI_KITTU_MENU:
        cat_key = cat_name.strip().lower()
        cat_obj = cats_by_name.get(cat_key)
        if cat_obj is None:
            cat_obj = {
                "id": f"cat_{uuid.uuid4().hex[:10]}",
                "name": cat_name,
                "color": cat_color,
                "menu_profile": kittu_card_id,
                "created_at": now,
            }
            data["categories"].append(cat_obj)
            cats_by_name[cat_key] = cat_obj

        cid = cat_obj["id"]
        for item_name, price_val, desc in menu_items:
            ikey = (cid, item_name.strip().lower())
            existing = items_by_cat_and_name.get(ikey)
            if existing is not None:
                existing["price"] = float(price_val)
                existing["menu_profile"] = kittu_card_id
                if desc and not existing.get("description"):
                    existing["description"] = desc
            else:
                new_item = {
                    "id": f"itm_{uuid.uuid4().hex[:10]}",
                    "name": item_name,
                    "category_id": cid,
                    "menu_profile": kittu_card_id,
                    "price": float(price_val),
                    "tax_exempt": False,
                    "description": desc,
                    "available": True,
                    "created_at": now,
                }
                data["items"].append(new_item)
                items_by_cat_and_name[ikey] = new_item

    data["happi_kittu_section_v1_loaded"] = True
    return True


def _load_happi_rooms_section_once(data: Dict[str, Any]) -> bool:
    """
    One-time non-destructive creation of 'Section 3 — Rooms (R-101, R-102, R-201–R-210)'
    directly below Section 2 (Tables A1–A8), linked to the existing 'A-Section Menu'.
    Preserves all existing G-tables (G1–G20), A-tables (A1–A8), custom sections, bills, and orders.
    """
    if data.get("happi_rooms_section_v1_loaded"):
        return False

    sections = data.setdefault("table_sections", create_default_table_sections())
    rooms_sec = next(
        (
            s
            for s in sections
            if str(s.get("id", "")).upper() == "R"
            or str(s.get("prefix", "")).upper() == "R"
        ),
        None,
    )
    if rooms_sec is None:
        rooms_sec = {
            "id": "R",
            "name": "Section 3 — Rooms",
            "prefix": "R",
            "table_count": len(DEFAULT_ROOMS_TABLE_IDS),
            "table_ids": list(DEFAULT_ROOMS_TABLE_IDS),
            "menu_profile": "a_section",
            "is_default": True,
        }
        # Insert directly below Section 2 (id "A") when present
        a_idx = next(
            (i for i, s in enumerate(sections) if str(s.get("id", "")).upper() == "A"),
            None,
        )
        if a_idx is not None:
            sections.insert(a_idx + 1, rooms_sec)
        else:
            sections.append(rooms_sec)
    else:
        existing_ids = normalize_table_ids(rooms_sec.get("table_ids"))
        merged_ids = list(existing_ids) if existing_ids else []
        for tid in DEFAULT_ROOMS_TABLE_IDS:
            if tid not in merged_ids:
                merged_ids.append(tid)
        rooms_sec["name"] = rooms_sec.get("name") or "Section 3 — Rooms"
        rooms_sec["table_ids"] = merged_ids
        rooms_sec["table_count"] = len(merged_ids)
        if not rooms_sec.get("menu_profile"):
            rooms_sec["menu_profile"] = "a_section"
        rooms_sec["is_default"] = True

    tables_map = data.setdefault("tables", {})
    for tid, template in build_section_tables(rooms_sec).items():
        if tid not in tables_map:
            tables_map[tid] = template
        else:
            tables_map[tid].setdefault("id", tid)
            tables_map[tid].setdefault("label", tid)
            tables_map[tid]["section"] = template["section"]
            tables_map[tid]["section_name"] = template["section_name"]
            tables_map[tid]["menu_profile"] = template["menu_profile"]
            tables_map[tid].setdefault("status", "available")
            tables_map[tid].setdefault("order", None)

    data["happi_rooms_section_v1_loaded"] = True
    return True


def clean_category_name(name: Any, max_len: int = 50) -> str:
    """Trim and collapse irregular/invisible whitespace in a category name."""
    raw = str(name or "")
    raw = re.sub(r"[\u00A0\u200B-\u200D\uFEFF]", " ", raw)
    cleaned = " ".join(raw.strip().split())
    return cleaned[:max_len] if max_len > 0 else cleaned


def normalize_category_key(name: Any) -> str:
    """Case- and whitespace-insensitive canonical category comparison key."""
    cleaned = clean_category_name(name, max_len=0)
    cleaned = (
        cleaned.replace("\u2019", "'")
        .replace("\u2018", "'")
        .replace("`", "'")
        .replace("\u00B4", "'")
        .replace("\u2013", "-")
        .replace("\u2014", "-")
    )
    return cleaned.lower()


def normalize_category_loose_key(name: Any) -> str:
    """Loose category key that also treats hyphenated and spaced variants identically."""
    key = normalize_category_key(name)
    return re.sub(r"\s*-\s*", " ", key).strip()


def get_all_menu_profile_ids(data: Dict[str, Any]) -> list[str]:
    """Return all unique menu profile IDs across built-in menus, sections, and custom cards."""
    profile_ids: list[str] = []
    seen_profiles: set[str] = set()
    for card in data.get("menu_cards", []):
        cid = str(card.get("id") or "").strip()
        if cid and cid not in seen_profiles:
            profile_ids.append(cid)
            seen_profiles.add(cid)
    for sec in data.get("table_sections", []):
        mp = str(sec.get("menu_profile") or "default").strip() or "default"
        if mp not in seen_profiles:
            profile_ids.append(mp)
            seen_profiles.add(mp)
    for required in ("default", "a_section"):
        if required not in seen_profiles:
            profile_ids.append(required)
            seen_profiles.add(required)
    return profile_ids


def _is_favourite_category_name(name: Any) -> bool:
    cleaned = clean_category_name(name, max_len=0)
    idx = 0
    while idx < len(cleaned) and not cleaned[idx].isalnum():
        idx += 1
    normalized = cleaned[idx:].strip().lower()
    return normalized in {"favourite", "favourites", "favorite", "favorites"}


_SEED_SECTION_SPECIFIC_CATEGORY_KEYS = {
    "parcel",
    "parcel packaging",
    "parcel / extras",
    "parcel/extras",
    "soups",
    "chinese veg appetizers",
    "veg appetizers",
    "biryanis",
    "biriyani's",
    "biriyanis",
    "rice items",
    "fried rice",
    "special combo offer",
    "combo offers",
    "desserts",
}


def sync_and_normalize_categories(
    data: Dict[str, Any],
    *,
    sync_missing_across_profiles: bool = False,
) -> bool:
    """
    Normalize category names and menu_profile references, deduplicate case/whitespace
    duplicates within the same profile, repair item -> category_id mismatches, and
    optionally sync missing categories (including VEG CURRIES and user-created or
    0-item categories) across all menu profiles (default/G & Parcel, A-Section,
    Kittu, and any custom menu cards).
    """
    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    categories = data.setdefault("categories", [])
    items = data.setdefault("items", [])
    profile_ids = get_all_menu_profile_ids(data)
    valid_profiles = set(profile_ids)
    changed = False

    # 1. Clean category names and normalize menu_profile strings
    for cat in categories:
        raw_mp = str(cat.get("menu_profile") or "default").strip() or "default"
        if raw_mp not in valid_profiles:
            raw_mp = "default"
        if cat.get("menu_profile") != raw_mp:
            cat["menu_profile"] = raw_mp
            changed = True

        raw_name = str(cat.get("name") or "")
        cleaned_name = clean_category_name(raw_name)
        if cleaned_name and raw_name != cleaned_name:
            cat["name"] = cleaned_name
            changed = True

        raw_cid = str(cat.get("id") or "").strip()
        if raw_cid and cat.get("id") != raw_cid:
            cat["id"] = raw_cid
            changed = True

    # 2. Deduplicate case/whitespace duplicates within the same menu_profile
    item_count_by_cat_id: Dict[str, int] = {}
    for item in items:
        cid = str(item.get("category_id") or "").strip()
        if cid:
            item_count_by_cat_id[cid] = item_count_by_cat_id.get(cid, 0) + 1

    grouped_by_prof_key: Dict[Tuple[str, str], list[Dict[str, Any]]] = {}
    for cat in categories:
        prof = str(cat.get("menu_profile") or "default").strip() or "default"
        nkey = normalize_category_key(cat.get("name"))
        if not nkey:
            continue
        grouped_by_prof_key.setdefault((prof, nkey), []).append(cat)

    cat_id_remap: Dict[str, str] = {}
    dup_cat_ids: set[str] = set()
    for (_prof, _nkey), group in grouped_by_prof_key.items():
        if len(group) <= 1:
            continue
        # Keep the category with the most assigned items (tie-break: first in list)
        kept = max(group, key=lambda c: item_count_by_cat_id.get(str(c.get("id") or ""), 0))
        kept_id = str(kept.get("id") or "")
        for other in group:
            oid = str(other.get("id") or "")
            if oid and oid != kept_id:
                cat_id_remap[oid] = kept_id
                dup_cat_ids.add(oid)

    if dup_cat_ids:
        data["categories"] = [c for c in categories if str(c.get("id") or "") not in dup_cat_ids]
        categories = data["categories"]
        changed = True

    # Build lookup maps for repairing item category links
    cats_by_id: Dict[str, Dict[str, Any]] = {}
    cats_by_prof_exact: Dict[Tuple[str, str], Dict[str, Any]] = {}
    cats_by_prof_loose: Dict[Tuple[str, str], Dict[str, Any]] = {}

    def _index_cat(cat_obj: Dict[str, Any]) -> None:
        cid = str(cat_obj.get("id") or "").strip()
        prof = str(cat_obj.get("menu_profile") or "default").strip() or "default"
        ekey = normalize_category_key(cat_obj.get("name"))
        lkey = normalize_category_loose_key(cat_obj.get("name"))
        if cid:
            cats_by_id[cid] = cat_obj
        if ekey:
            cats_by_prof_exact.setdefault((prof, ekey), cat_obj)
        if lkey:
            cats_by_prof_loose.setdefault((prof, lkey), cat_obj)

    for cat in categories:
        _index_cat(cat)

    # 3. One-time sync of missing categories (VEG CURRIES, user-created, and 0-item categories)
    #    across all menu profiles (default / Section G & Parcel, A-Section, Kittu, custom cards)
    #    before repairing item references so cross-profile/name links resolve in a single pass.
    if sync_missing_across_profiles:
        counts_by_cat: Dict[str, int] = {}
        for item in items:
            cid = str(item.get("category_id") or "").strip()
            if cid in cat_id_remap:
                cid = cat_id_remap[cid]
            if cid:
                counts_by_cat[cid] = counts_by_cat.get(cid, 0) + 1

        for cat in list(categories):
            cname = clean_category_name(cat.get("name"))
            if not cname or _is_favourite_category_name(cname):
                continue
            ekey = normalize_category_key(cname)
            lkey = normalize_category_loose_key(cname)
            if ekey in {"parcel", "parcel packaging", "parcel / extras", "parcel/extras"}:
                continue

            cat_item_count = counts_by_cat.get(str(cat.get("id") or ""), 0)
            is_seed_section_specific = ekey in _SEED_SECTION_SPECIFIC_CATEGORY_KEYS or lkey in _SEED_SECTION_SPECIFIC_CATEGORY_KEYS
            should_propagate = (
                ekey == "veg curries"
                or not is_seed_section_specific
                or cat_item_count == 0
            )
            if not should_propagate:
                continue

            for target_prof in profile_ids:
                if (target_prof, ekey) in cats_by_prof_exact or (target_prof, lkey) in cats_by_prof_loose:
                    continue
                new_cat = {
                    "id": f"cat_{uuid.uuid4().hex[:10]}",
                    "name": cname,
                    "color": str(cat.get("color") or "#d97706"),
                    "menu_profile": target_prof,
                    "created_at": now,
                }
                categories.append(new_cat)
                _index_cat(new_cat)
                changed = True

        if not data.get("categories_cross_profile_sync_v1"):
            data["categories_cross_profile_sync_v1"] = True
            changed = True

    # 4. Repair item menu_profile and category_id whitespace / name / cross-profile mismatches
    for item in items:
        raw_mp = str(item.get("menu_profile") or "default").strip() or "default"
        if raw_mp not in valid_profiles:
            raw_mp = "default"
        if item.get("menu_profile") != raw_mp:
            item["menu_profile"] = raw_mp
            changed = True

        raw_cid = str(item.get("category_id") or "").strip()
        if raw_cid in cat_id_remap:
            raw_cid = cat_id_remap[raw_cid]
            item["category_id"] = raw_cid
            changed = True
        elif item.get("category_id") != raw_cid:
            item["category_id"] = raw_cid
            changed = True

        if raw_cid:
            cat_obj = cats_by_id.get(raw_cid)
            if cat_obj is not None:
                cat_prof = str(cat_obj.get("menu_profile") or "default").strip() or "default"
                if cat_prof != raw_mp and not _is_favourite_category_name(cat_obj.get("name")):
                    ekey = normalize_category_key(cat_obj.get("name"))
                    lkey = normalize_category_loose_key(cat_obj.get("name"))
                    local_cat = cats_by_prof_exact.get((raw_mp, ekey)) or cats_by_prof_loose.get((raw_mp, lkey))
                    if local_cat is None:
                        local_cat = {
                            "id": f"cat_{uuid.uuid4().hex[:10]}",
                            "name": clean_category_name(cat_obj.get("name")) or "Category",
                            "color": str(cat_obj.get("color") or "#d97706"),
                            "menu_profile": raw_mp,
                            "created_at": now,
                        }
                        categories.append(local_cat)
                        _index_cat(local_cat)
                    item["category_id"] = local_cat["id"]
                    changed = True
            else:
                # category_id might actually contain a category name string (e.g., "VEG CURRIES")
                ekey = normalize_category_key(raw_cid)
                lkey = normalize_category_loose_key(raw_cid)
                local_cat = cats_by_prof_exact.get((raw_mp, ekey)) or cats_by_prof_loose.get((raw_mp, lkey))
                if local_cat is not None and not _is_favourite_category_name(local_cat.get("name")):
                    item["category_id"] = local_cat["id"]
                    changed = True
        else:
            legacy_cname = str(item.get("category_name") or item.get("category") or "").strip()
            if legacy_cname and not _is_favourite_category_name(legacy_cname):
                ekey = normalize_category_key(legacy_cname)
                lkey = normalize_category_loose_key(legacy_cname)
                local_cat = cats_by_prof_exact.get((raw_mp, ekey)) or cats_by_prof_loose.get((raw_mp, lkey))
                if local_cat is not None:
                    item["category_id"] = local_cat["id"]
                    changed = True

    return changed


def ensure_favourite_categories(data: Dict[str, Any]) -> bool:
    """
    Ensure every menu card / section (Default for Section G & Parcel, A-Section,
    Kittu Menu, and any custom menu card) has a 'Favourite' category.
    Non-destructive: preserves all existing categories and their exact creation order.
    """
    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    categories = data.setdefault("categories", [])
    profile_ids = get_all_menu_profile_ids(data)

    changed = False
    for profile_id in profile_ids:
        has_fav = any(
            (c.get("menu_profile") or "default") == profile_id
            and _is_favourite_category_name(c.get("name"))
            for c in categories
        )
        if not has_fav:
            categories.insert(
                0,
                {
                    "id": f"cat_{uuid.uuid4().hex[:10]}",
                    "name": "Favourite",
                    "color": "#d97706",
                    "menu_profile": profile_id,
                    "created_at": now,
                },
            )
            changed = True

    return changed


def _normalize_item_match_name(name: Any) -> str:
    """Case-insensitive normalized item name for Favourite <-> main category linking."""
    cleaned = (
        str(name or "")
        .replace("\u2019", "'")
        .replace("\u2018", "'")
        .replace("\u2013", "-")
        .replace("\u2014", "-")
    )
    return " ".join(cleaned.strip().split()).lower()


def _remap_and_merge_order_lines(
    lines: list[Dict[str, Any]],
    id_remap: Dict[str, str],
    items_by_id: Dict[str, Dict[str, Any]],
) -> Tuple[list[Dict[str, Any]], bool]:
    """Remap duplicate Favourite item IDs in active order lines and merge duplicates into one line."""
    if not isinstance(lines, list) or not lines or not id_remap:
        return lines, False

    changed = False
    merged_by_id: Dict[str, Dict[str, Any]] = {}
    order_keys: list[str] = []

    for line in lines:
        if not isinstance(line, dict):
            continue
        raw_id = str(line.get("item_id") or "").strip()
        canon_id = id_remap.get(raw_id, raw_id)
        if canon_id != raw_id:
            changed = True
        canon_item = items_by_id.get(canon_id)

        qty = max(0, int(line.get("quantity", 0) or 0))
        sent_qty = max(0, int(line.get("kot_sent_qty", 0) or 0))
        if qty == 0 and sent_qty == 0:
            continue

        if canon_id not in merged_by_id:
            order_keys.append(canon_id)
            new_line = dict(line)
            new_line["item_id"] = canon_id
            if canon_item is not None and canon_id != raw_id:
                new_line["name"] = canon_item.get("name", new_line.get("name", ""))
                new_line["tax_exempt"] = bool(canon_item.get("tax_exempt", new_line.get("tax_exempt", False)))
            merged_by_id[canon_id] = new_line
        else:
            changed = True
            existing = merged_by_id[canon_id]
            combined_qty = min(999, int(existing.get("quantity", 0) or 0) + qty)
            combined_sent = min(999, int(existing.get("kot_sent_qty", 0) or 0) + sent_qty)
            unit_price = float(existing.get("unit_price", line.get("unit_price", 0)) or 0)
            existing["quantity"] = combined_qty
            existing["kot_sent_qty"] = combined_sent
            existing["line_total"] = round(unit_price * combined_qty, 2)

    if not changed:
        return lines, False
    return [merged_by_id[k] for k in order_keys], True


def sync_and_deduplicate_favourite_items(data: Dict[str, Any]) -> bool:
    """
    Globally enforce the single-shared-item model across ALL menu cards/sections
    (Default / Section G & Parcel, A-Section, Kittu, and any custom menu cards):
    - Ensures every menu card has its 'Favourite' category.
    - Deduplicates any item that existed separately under 'Favourite' and its main category
      (matched by case-insensitive normalized name within the same menu card), setting
      `is_favourite = True` on the single shared main-category item and removing the duplicate.
    - Converts any standalone Favourite-category item so `is_favourite = True` is the flag
      and `category_id` only ever references a real main category (or "" if unassigned).
    - Remaps and merges active table/parcel order lines if any referenced a deduplicated ID.
    """
    changed = ensure_favourite_categories(data)
    categories = data.get("categories", [])
    items = data.get("items", [])

    cats_by_id: Dict[str, Dict[str, Any]] = {}
    all_fav_cat_ids: set[str] = set()
    non_fav_cats_by_profile_and_name: Dict[Tuple[str, str], str] = {}

    for cat in categories:
        cid = str(cat.get("id") or "").strip()
        if not cid:
            continue
        cats_by_id[cid] = cat
        prof = str(cat.get("menu_profile") or "default").strip() or "default"
        cname = str(cat.get("name") or "").strip()
        if _is_favourite_category_name(cname):
            all_fav_cat_ids.add(cid)
        elif cname:
            non_fav_cats_by_profile_and_name.setdefault((prof, _normalize_item_match_name(cname)), cid)

    # Normalize legacy favourite flags across all items
    for item in items:
        legacy_fav = any(bool(item.get(k)) for k in ("favourite", "is_favorite", "favorite"))
        for k in ("favourite", "is_favorite", "favorite"):
            if k in item:
                item.pop(k, None)
                changed = True
        cur_fav = bool(item.get("is_favourite", False) or legacy_fav)
        if item.get("is_favourite") is not cur_fav:
            item["is_favourite"] = cur_fav
            changed = True

    # Build cross-profile item -> main category name hint for uncategorized Favourite-only items
    inferred_cat_name_by_item_norm: Dict[str, str] = {}
    for item in items:
        cid = str(item.get("category_id") or "").strip()
        if cid and cid in cats_by_id and cid not in all_fav_cat_ids:
            norm = _normalize_item_match_name(item.get("name"))
            cat_norm = _normalize_item_match_name(cats_by_id[cid].get("name"))
            if norm and cat_norm and norm not in inferred_cat_name_by_item_norm:
                inferred_cat_name_by_item_norm[norm] = cat_norm

    items_by_profile: Dict[str, list[Dict[str, Any]]] = {}
    for item in items:
        prof = str(item.get("menu_profile") or "default").strip() or "default"
        items_by_profile.setdefault(prof, []).append(item)

    id_remap: Dict[str, str] = {}
    ids_to_remove: set[str] = set()

    for prof, prof_items in items_by_profile.items():
        main_items: list[Dict[str, Any]] = []
        non_main_items: list[Dict[str, Any]] = []

        for item in prof_items:
            cid = str(item.get("category_id") or "").strip()
            if cid and cid in cats_by_id and cid not in all_fav_cat_ids:
                main_items.append(item)
            else:
                non_main_items.append(item)

        main_by_norm: Dict[str, list[Dict[str, Any]]] = {}
        for mi in main_items:
            norm = _normalize_item_match_name(mi.get("name"))
            if norm:
                main_by_norm.setdefault(norm, []).append(mi)

        seen_fav_only: Dict[str, Dict[str, Any]] = {}

        for item in non_main_items:
            cid = str(item.get("category_id") or "").strip()
            was_in_fav_cat = cid in all_fav_cat_ids
            if was_in_fav_cat:
                if not item.get("is_favourite"):
                    item["is_favourite"] = True
                item["category_id"] = ""
                changed = True

            if not item.get("is_favourite"):
                continue

            norm = _normalize_item_match_name(item.get("name"))
            candidates = main_by_norm.get(norm, []) if norm else []
            if candidates:
                # Match existing main-category item (prefer matching price, then description)
                item_price = float(item.get("price", 0) or 0)
                item_desc = str(item.get("description") or "").strip().lower()
                best = next(
                    (c for c in candidates if abs(float(c.get("price", 0) or 0) - item_price) < 0.005),
                    None,
                )
                if best is None and item_desc:
                    best = next(
                        (c for c in candidates if str(c.get("description") or "").strip().lower() == item_desc),
                        None,
                    )
                if best is None:
                    best = candidates[0]

                if not best.get("is_favourite"):
                    best["is_favourite"] = True
                id_remap[str(item["id"])] = str(best["id"])
                ids_to_remove.add(str(item["id"]))
                changed = True
            elif norm and norm in seen_fav_only:
                prev = seen_fav_only[norm]
                prev["is_favourite"] = True
                id_remap[str(item["id"])] = str(prev["id"])
                ids_to_remove.add(str(item["id"]))
                changed = True
            else:
                if norm:
                    seen_fav_only[norm] = item
                # If no main category yet, link to matching main category in this profile if known from another menu card
                if not str(item.get("category_id") or "").strip() and norm:
                    inferred_cat_norm = inferred_cat_name_by_item_norm.get(norm)
                    if inferred_cat_norm:
                        matched_cid = non_fav_cats_by_profile_and_name.get((prof, inferred_cat_norm))
                        if matched_cid:
                            item["category_id"] = matched_cid
                            changed = True

    if ids_to_remove:
        data["items"] = [i for i in items if str(i.get("id") or "") not in ids_to_remove]
        changed = True

    if id_remap:
        items_by_id = {str(i.get("id") or ""): i for i in data.get("items", []) if i.get("id")}
        for tbl in (data.get("tables") or {}).values():
            if not isinstance(tbl, dict):
                continue
            order = tbl.get("order")
            if isinstance(order, dict) and isinstance(order.get("lines"), list):
                new_lines, lines_changed = _remap_and_merge_order_lines(order["lines"], id_remap, items_by_id)
                if lines_changed:
                    order["lines"] = new_lines
                    changed = True

        for parcel in data.get("running_parcels") or []:
            if isinstance(parcel, dict) and isinstance(parcel.get("lines"), list):
                new_lines, lines_changed = _remap_and_merge_order_lines(parcel["lines"], id_remap, items_by_id)
                if lines_changed:
                    parcel["lines"] = new_lines
                    changed = True

    return changed


def create_default_database(
    restaurant_name: str = "Happi Family Dhaba",
    currency: str = "₹",
    default_tax_rate: float = 5.0,
) -> Dict[str, Any]:
    now = time.strftime("%Y-%m-%dT%H:%M:%S")
    return ensure_schema(
        {
            "schema_version": 2,
            "default_sample_cleaned": True,
            "settings": {
                "restaurant_name": restaurant_name.strip() or DEFAULT_RESTAURANT_PROFILE["restaurant_name"],
                "address_line1": DEFAULT_RESTAURANT_PROFILE["address_line1"],
                "address_line2": DEFAULT_RESTAURANT_PROFILE["address_line2"],
                "phone": DEFAULT_RESTAURANT_PROFILE["phone"],
                "gstin": DEFAULT_RESTAURANT_PROFILE["gstin"],
                "cashier_name": DEFAULT_RESTAURANT_PROFILE["cashier_name"],
                "currency": currency.strip() or DEFAULT_RESTAURANT_PROFILE["currency"],
                "default_tax_rate": round(max(0.0, min(100.0, float(default_tax_rate))), 2),
                "reset_bills_daily": True,
            },
            "next_bill_number": 1001,
            "daily_bill_date": "",
            "daily_next_bill_number": 1,
            "daily_token_date": "",
            "daily_next_token_number": 1,
            "daily_kot_date": "",
            "daily_next_kot_number": 1,
            "next_kot_number": 1,
            "daily_kot_reset_v1_migrated": True,
            "happi_rooms_section_v1_loaded": True,
            "categories": [],
            "items": [],
            "bills": [],
            "canceled_bills": [],
            "discount_logs": [],
            "bill_edit_logs": [],
            "kots": [],
            "running_parcels": [],
            "menu_cards": create_default_menu_cards(),
            "table_sections": create_default_table_sections(),
            "tables": create_default_tables(),
            "created_at": now,
            "updated_at": now,
        }
    )


class EncryptedVault:
    """Thread-safe in-memory + AES-256-GCM disk vault."""

    def __init__(self, vault_path: Path) -> None:
        self.vault_path = Path(vault_path)
        self.vault_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._key: Optional[bytearray] = None
        self._salt: Optional[bytes] = None
        self._kdf_params: Optional[Dict[str, int]] = None
        self._data: Optional[Dict[str, Any]] = None
        self._failed_attempts: int = 0
        self._cooldown_until: float = 0.0

    @property
    def is_initialized(self) -> bool:
        with self._lock:
            return self.vault_path.is_file()

    @property
    def is_unlocked(self) -> bool:
        with self._lock:
            return self._key is not None and self._data is not None

    def setup(
        self,
        password: str,
        restaurant_name: str = "My Restaurant",
        currency: str = "$",
        default_tax_rate: float = 5.0,
    ) -> Dict[str, Any]:
        """Initialize a brand-new encrypted vault with a master password."""
        with self._lock:
            if self.vault_path.is_file():
                raise VaultAlreadyInitializedError("Vault is already initialized.")
            if not isinstance(password, str) or len(password) < 8:
                raise ValueError("Master password must be at least 8 characters long.")

            salt = os.urandom(16)
            kdf_params = dict(DEFAULT_KDF_PARAMS)
            key = _derive_key(password, salt, kdf_params)
            data = create_default_database(
                restaurant_name=restaurant_name,
                currency=currency,
                default_tax_rate=default_tax_rate,
            )
            sync_and_deduplicate_favourite_items(data)

            self._key = key
            self._salt = salt
            self._kdf_params = kdf_params
            self._data = data
            self._failed_attempts = 0
            self._cooldown_until = 0.0

            try:
                self._persist_locked()
            except Exception:
                self.lock()
                raise

            return copy.deepcopy(self._data)

    def unlock(self, password: str) -> Dict[str, Any]:
        """Derive key from master password and decrypt the vault from disk."""
        with self._lock:
            if not self.vault_path.is_file():
                raise VaultNotInitializedError("Vault has not been initialized yet.")

            now = time.monotonic()
            if now < self._cooldown_until:
                wait_sec = int(self._cooldown_until - now) + 1
                raise InvalidPasswordError(
                    f"Too many failed attempts. Please wait {wait_sec}s and try again."
                )

            if not isinstance(password, str) or not password:
                raise InvalidPasswordError("Password is required.")

            try:
                envelope = json.loads(self.vault_path.read_text(encoding="utf-8"))
                if envelope.get("format") != VAULT_FORMAT or envelope.get("kdf") != "argon2id":
                    raise VaultError("Unsupported vault format.")
                salt = base64.b64decode(envelope["salt"])
                nonce = base64.b64decode(envelope["nonce"])
                ciphertext = base64.b64decode(envelope["ciphertext"])
                kdf_params = dict(envelope["kdf_params"])
                aad = _build_aad(envelope)
            except VaultError:
                raise
            except Exception as exc:
                raise VaultError(f"Vault file is corrupted or unreadable: {exc}") from exc

            candidate_key = _derive_key(password, salt, kdf_params)
            try:
                aesgcm = AESGCM(bytes(candidate_key))
                plaintext = aesgcm.decrypt(nonce, ciphertext, aad)
                data = ensure_schema(json.loads(plaintext.decode("utf-8")))
            except InvalidTag as exc:
                _zero_bytearray(candidate_key)
                self._failed_attempts += 1
                if self._failed_attempts >= 5:
                    # Exponential backoff starting at 5s, capped at 60s
                    delay = min(60, 5 * (2 ** (self._failed_attempts - 5)))
                    self._cooldown_until = time.monotonic() + delay
                raise InvalidPasswordError("Incorrect master password.") from exc
            except Exception as exc:
                _zero_bytearray(candidate_key)
                raise VaultError(f"Failed to parse decrypted vault: {exc}") from exc

            # Replace any prior state safely
            _zero_bytearray(self._key)
            self._key = candidate_key
            self._salt = salt
            self._kdf_params = kdf_params
            self._data = data
            self._failed_attempts = 0
            self._cooldown_until = 0.0
            changed_sample = _remove_legacy_sample_items(self._data)
            changed_menu = _load_happi_g_parcel_menu_once(self._data)
            changed_ac_menu = _load_happi_a_section_menu_once(self._data)
            changed_parcel = _load_happi_parcel_charges_once(self._data)
            changed_profile = _normalize_happi_profile_once(self._data)
            changed_kittu = _load_happi_kittu_section_once(self._data)
            changed_rooms = _load_happi_rooms_section_once(self._data)
            changed_cats = sync_and_normalize_categories(
                self._data,
                sync_missing_across_profiles=not bool(self._data.get("categories_cross_profile_sync_v1")),
            )
            changed_fav = sync_and_deduplicate_favourite_items(self._data)
            changed_kot_reset = _migrate_daily_kot_reset_once(self._data)
            if (
                changed_sample
                or changed_menu
                or changed_ac_menu
                or changed_parcel
                or changed_profile
                or changed_kittu
                or changed_rooms
                or changed_cats
                or changed_fav
                or changed_kot_reset
            ):
                self._data["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
                self._persist_locked()
            return copy.deepcopy(self._data)

    def lock(self) -> None:
        """Immediately wipe key material and decrypted data from memory."""
        with self._lock:
            _zero_bytearray(self._key)
            self._key = None
            self._salt = None
            self._kdf_params = None
            self._data = None

    def get_updated_at(self) -> str:
        """Return the last-modified timestamp of the unlocked vault data, or empty string if locked."""
        with self._lock:
            if not self.is_unlocked or self._data is None:
                return ""
            return str(self._data.get("updated_at") or "")

    def get_snapshot(self) -> Dict[str, Any]:
        """Return a deep copy of decrypted data."""
        with self._lock:
            if not self.is_unlocked or self._data is None:
                raise VaultLockedError("Application is locked.")
            return copy.deepcopy(self._data)

    def mutate(self, mutator) -> Any:
        """
        Execute `mutator(data)` atomically, encrypt and save to disk before
        committing the change. Rolls back in-memory state if persistence fails.
        """
        with self._lock:
            if not self.is_unlocked or self._data is None:
                raise VaultLockedError("Application is locked.")

            working = copy.deepcopy(self._data)
            result = mutator(working)
            working["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")

            previous = self._data
            self._data = working
            try:
                self._persist_locked()
            except Exception:
                self._data = previous
                raise

            return copy.deepcopy(result)

    def _persist_locked(self) -> None:
        """Encrypt current in-memory data with AES-256-GCM and write atomically."""
        if self._key is None or self._salt is None or self._kdf_params is None or self._data is None:
            raise VaultLockedError("Cannot persist locked vault.")

        plaintext = json.dumps(self._data, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        nonce = os.urandom(12)

        envelope: Dict[str, Any] = {
            "format": VAULT_FORMAT,
            "kdf": "argon2id",
            "kdf_params": self._kdf_params,
            "salt": base64.b64encode(self._salt).decode("ascii"),
            "nonce": base64.b64encode(nonce).decode("ascii"),
        }
        aad = _build_aad(envelope)
        aesgcm = AESGCM(bytes(self._key))
        ciphertext = aesgcm.encrypt(nonce, plaintext, aad)
        envelope["ciphertext"] = base64.b64encode(ciphertext).decode("ascii")

        serialized = json.dumps(envelope, indent=2).encode("utf-8")
        self.vault_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = self.vault_path.with_suffix(".enc.tmp")

        with open(tmp_path, "wb") as fh:
            fh.write(serialized)
            fh.flush()
            os.fsync(fh.fileno())

        os.replace(tmp_path, self.vault_path)

    def get_vault_info(self) -> Dict[str, Any]:
        """Return safe non-sensitive file metadata for the encrypted vault."""
        with self._lock:
            if not self.vault_path.is_file():
                return {"exists": False, "filename": self.vault_path.name, "size_bytes": 0, "modified_at": ""}
            st = self.vault_path.stat()
            return {
                "exists": True,
                "filename": self.vault_path.name,
                "size_bytes": st.st_size,
                "modified_at": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(st.st_mtime)),
                "encryption": "AES-256-GCM + Argon2id",
            }

    def export_encrypted_bytes(self) -> bytes:
        """Return the raw already-encrypted vault file bytes from disk (never plaintext)."""
        with self._lock:
            if not self.is_unlocked:
                raise VaultLockedError("Application is locked.")
            if not self.vault_path.is_file():
                raise VaultNotInitializedError("Encrypted vault file not found.")
            return self.vault_path.read_bytes()

    def verify_master_password(self, password: str) -> bool:
        """Verify the master password against the unlocked in-memory key in constant time."""
        with self._lock:
            if not self.is_unlocked or self._key is None or self._salt is None or self._kdf_params is None:
                raise VaultLockedError("Application is locked.")
            if not isinstance(password, str) or not password:
                return False
            candidate = _derive_key(password, self._salt, self._kdf_params)
            try:
                return hmac.compare_digest(bytes(candidate), bytes(self._key))
            finally:
                _zero_bytearray(candidate)

    def verify_owner_credential(self, credential: str) -> bool:
        """Verify the vault Master Password for owner-restricted actions."""
        return self.verify_master_password(credential)

    def restore_from_encrypted_bytes(self, raw_bytes: bytes, password: str) -> Dict[str, Any]:
        """
        Verify an uploaded encrypted backup (.enc) by decrypting it in memory with
        the provided master password BEFORE replacing the local vault on disk.
        If verification fails, the current vault remains completely untouched.
        """
        if not raw_bytes:
            raise ValueError("Backup file is empty.")
        if not isinstance(password, str) or not password:
            raise InvalidPasswordError("Master password for the backup file is required.")

        try:
            envelope = json.loads(raw_bytes.decode("utf-8"))
            if not isinstance(envelope, dict):
                raise ValueError("Invalid backup envelope.")
            if envelope.get("format") != VAULT_FORMAT or envelope.get("kdf") != "argon2id":
                raise ValueError("Unsupported backup format. Please select a valid Local POS .enc backup.")

            kdf_params = dict(envelope["kdf_params"])
            time_cost = int(kdf_params["time_cost"])
            memory_cost = int(kdf_params["memory_cost"])
            parallelism = int(kdf_params["parallelism"])
            hash_len = int(kdf_params["hash_len"])
            if not (1 <= time_cost <= 20 and 8192 <= memory_cost <= 524288 and 1 <= parallelism <= 16 and hash_len == 32):
                raise ValueError("Invalid KDF parameters in backup file.")

            salt = base64.b64decode(envelope["salt"])
            nonce = base64.b64decode(envelope["nonce"])
            ciphertext = base64.b64decode(envelope["ciphertext"])
            if len(salt) < 16 or len(nonce) != 12 or len(ciphertext) < 16:
                raise ValueError("Corrupted cryptographic parameters in backup file.")
            aad = _build_aad(envelope)
        except (ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
            raise ValueError(f"Invalid encrypted backup file: {exc}") from exc

        candidate_key = _derive_key(password, salt, kdf_params)
        try:
            aesgcm = AESGCM(bytes(candidate_key))
            plaintext = aesgcm.decrypt(nonce, ciphertext, aad)
            parsed = json.loads(plaintext.decode("utf-8"))
            if not isinstance(parsed, dict) or "settings" not in parsed or "items" not in parsed:
                raise ValueError("Decrypted backup does not contain valid POS data.")
            restored_data = ensure_schema(parsed)
        except InvalidTag as exc:
            _zero_bytearray(candidate_key)
            raise InvalidPasswordError("Could not decrypt backup — wrong master password or corrupted file.") from exc
        except Exception as exc:
            _zero_bytearray(candidate_key)
            raise ValueError(f"Backup validation failed: {exc}") from exc

        # Verified! Atomically replace encrypted vault on disk and swap in-memory state.
        with self._lock:
            self.vault_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = self.vault_path.with_suffix(".enc.tmp")
            with open(tmp_path, "wb") as fh:
                fh.write(raw_bytes)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, self.vault_path)

            _zero_bytearray(self._key)
            self._key = candidate_key
            self._salt = salt
            self._kdf_params = kdf_params
            self._data = restored_data
            self._failed_attempts = 0
            self._cooldown_until = 0.0
            changed_norm = _normalize_happi_profile_once(self._data)
            changed_parcel = _load_happi_parcel_charges_once(self._data)
            changed_kittu = _load_happi_kittu_section_once(self._data)
            changed_rooms = _load_happi_rooms_section_once(self._data)
            changed_fav = sync_and_deduplicate_favourite_items(self._data)
            changed_kot_reset = _migrate_daily_kot_reset_once(self._data)
            if changed_norm or changed_parcel or changed_kittu or changed_rooms or changed_fav or changed_kot_reset:
                self._data["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
                self._persist_locked()
            return copy.deepcopy(self._data)
