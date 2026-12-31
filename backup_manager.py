"""
Backup manager for Happi Inn POS (Happi Family Dhaba).

Provides:
- Complete timestamped backup export (.zip containing full JSON snapshot + encrypted pos_vault.enc)
  covering saved bills, discount logs, canceled bills, KOT history, menu items/categories/cards,
  and all table sections (G, A, Kittu, custom sections, and Parcel).
- Automatic daily local backup in ./backups/ on app startup, vault unlock, and daily bill/KOT reset.
- 30-day automatic retention cleanup keeping the most recent 30 days of daily backups.
"""

from __future__ import annotations

import copy
import datetime
import io
import json
import os
import re
import threading
import time
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from crypto_vault import build_discount_log_entry, format_discount_label, sanitize_data_for_client


BACKUP_FILENAME_PREFIX = "Happi_Family_Dhaba_Backup"
DEFAULT_RETENTION_DAYS = 30
DAILY_BACKUP_DATE_RE = re.compile(
    r"^Happi_Family_Dhaba_Backup_(\d{4}-\d{2}-\d{2})(?:_\d{2}-\d{2})?\.(?:zip|json|enc)$",
    re.IGNORECASE,
)


def _safe_restaurant_prefix(restaurant_name: str = "") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9]+", "_", str(restaurant_name or "").strip()).strip("_")
    return cleaned or "Happi_Family_Dhaba"


def _build_complete_discount_logs(db: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Combine persisted discount_logs with any discounted saved/canceled bills not yet logged."""
    logs: List[Dict[str, Any]] = []
    seen_bill_ids: set[str] = set()

    for entry in db.get("discount_logs") or []:
        if not isinstance(entry, dict):
            continue
        if float(entry.get("discount_amount", 0) or 0) <= 0:
            continue
        copied = copy.deepcopy(entry)
        bid = str(copied.get("bill_id") or "")
        if bid:
            seen_bill_ids.add(bid)
        logs.append(copied)

    for bill in db.get("bills") or []:
        if not isinstance(bill, dict):
            continue
        if float(bill.get("discount_amount", 0) or 0) <= 0:
            continue
        bid = str(bill.get("id") or "")
        if bid and bid in seen_bill_ids:
            continue
        rec = build_discount_log_entry(bill, status="saved")
        if rec is not None:
            logs.append(rec)
            if bid:
                seen_bill_ids.add(bid)

    for cbill in db.get("canceled_bills") or []:
        if not isinstance(cbill, dict):
            continue
        if float(cbill.get("discount_amount", 0) or 0) <= 0:
            continue
        bid = str(cbill.get("original_bill_id") or cbill.get("id") or "")
        if bid and bid in seen_bill_ids:
            continue
        rec = build_discount_log_entry(cbill, status="canceled")
        if rec is not None:
            logs.append(rec)
            if bid:
                seen_bill_ids.add(bid)

    logs.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
    return logs


def _normalize_bill_for_backup(bill: Dict[str, Any], default_currency: str) -> Dict[str, Any]:
    rec = copy.deepcopy(bill)
    cur = str(rec.get("currency") or default_currency or "₹")
    subtotal = round(float(rec.get("subtotal", 0) or 0), 2)
    disc_amt = round(float(rec.get("discount_amount", 0) or 0), 2)
    disc_type = str(rec.get("discount_type") or "fixed").strip().lower()
    if disc_type not in {"fixed", "percent"}:
        disc_type = "fixed"
    disc_val = round(float(rec.get("discount_value", 0) or 0), 2)
    rec["pre_discount_subtotal"] = round(float(rec.get("pre_discount_subtotal", subtotal) or subtotal), 2)
    rec["discount_type"] = disc_type
    rec["discount_value"] = disc_val
    rec["discount_amount"] = disc_amt
    rec["discount_label"] = (
        str(rec.get("discount_label") or "").strip()
        or format_discount_label(disc_type, disc_val, disc_amt, cur)
    )
    return rec


def build_complete_backup_payload(
    db: Dict[str, Any],
    backup_type: str = "manual",
    trigger: str = "manual_download",
) -> Dict[str, Any]:
    """Build complete, sanitized JSON backup snapshot covering all POS entities."""
    safe_db = sanitize_data_for_client(db)
    settings = safe_db.get("settings") or {}
    default_currency = str(settings.get("currency") or "₹")
    restaurant_name = str(settings.get("restaurant_name") or "Happi Family Dhaba")
    now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")
    today_str = now_iso[:10]

    saved_bills = [
        _normalize_bill_for_backup(b, default_currency)
        for b in (safe_db.get("bills") or [])
        if isinstance(b, dict)
    ]
    canceled_bills = [
        _normalize_bill_for_backup(cb, default_currency)
        for cb in (safe_db.get("canceled_bills") or [])
        if isinstance(cb, dict)
    ]
    discount_logs = _build_complete_discount_logs(safe_db)
    bill_edit_logs = copy.deepcopy(safe_db.get("bill_edit_logs") or [])
    kot_history = copy.deepcopy(safe_db.get("kots") or [])
    menu_cards = copy.deepcopy(safe_db.get("menu_cards") or [])
    categories = copy.deepcopy(safe_db.get("categories") or [])
    menu_items = copy.deepcopy(safe_db.get("items") or [])
    tables = copy.deepcopy(safe_db.get("tables") or {})
    running_parcels = copy.deepcopy(safe_db.get("running_parcels") or [])

    raw_sections = copy.deepcopy(safe_db.get("table_sections") or [])
    table_sections: List[Dict[str, Any]] = []
    has_parcel_entry = False
    for sec in raw_sections:
        if not isinstance(sec, dict):
            continue
        sec_copy = dict(sec)
        sec_copy.setdefault("section_kind", "dine_in")
        if str(sec_copy.get("id", "")).strip().upper() == "PARCEL":
            has_parcel_entry = True
        table_sections.append(sec_copy)

    if not has_parcel_entry:
        parcel_bills_count = sum(
            1
            for b in saved_bills
            if str(b.get("order_type") or "").strip().lower() in {"parcel", "takeaway", "take-away"}
        )
        table_sections.append(
            {
                "id": "PARCEL",
                "name": "Parcel",
                "prefix": "PARCEL",
                "section_kind": "parcel",
                "menu_profile": "default",
                "active_running_count": len(running_parcels),
                "saved_bills_count": parcel_bills_count,
                "is_default": True,
            }
        )

    return {
        "backup_metadata": {
            "app": "Happi Inn POS — Happi Family Dhaba",
            "restaurant_name": restaurant_name,
            "backup_version": 1,
            "backup_type": backup_type,
            "trigger": trigger,
            "created_at": now_iso,
            "backup_date": today_str,
            "counts": {
                "saved_bills": len(saved_bills),
                "canceled_bills": len(canceled_bills),
                "discount_logs": len(discount_logs),
                "bill_edit_logs": len(bill_edit_logs),
                "kot_history": len(kot_history),
                "menu_cards": len(menu_cards),
                "categories": len(categories),
                "menu_items": len(menu_items),
                "table_sections": len(table_sections),
                "tables": len(tables),
                "running_parcels": len(running_parcels),
            },
        },
        "settings": settings,
        "counters": {
            "next_bill_number": safe_db.get("next_bill_number", 1001),
            "daily_bill_date": safe_db.get("daily_bill_date", ""),
            "daily_next_bill_number": safe_db.get("daily_next_bill_number", 1),
            "daily_bill_counter": safe_db.get("daily_bill_counter", {}),
            "daily_token_date": safe_db.get("daily_token_date", ""),
            "daily_next_token_number": safe_db.get("daily_next_token_number", 1),
            "daily_kot_date": safe_db.get("daily_kot_date", ""),
            "daily_next_kot_number": safe_db.get("daily_next_kot_number", 1),
            "next_kot_number": safe_db.get("next_kot_number", 1),
        },
        "table_sections": table_sections,
        "tables": tables,
        "running_parcels": running_parcels,
        "menu_cards": menu_cards,
        "categories": categories,
        "menu_items": menu_items,
        "saved_bills": saved_bills,
        "canceled_bills": canceled_bills,
        "discount_logs": discount_logs,
        "bill_edit_logs": bill_edit_logs,
        "kot_history": kot_history,
    }


def build_backup_zip_bytes(
    db: Optional[Dict[str, Any]],
    enc_bytes: Optional[bytes],
    stamp: str,
    backup_type: str = "manual",
    trigger: str = "manual_download",
    restaurant_name: str = "Happi Family Dhaba",
) -> Tuple[str, bytes, Optional[Dict[str, Any]]]:
    """
    Create an in-memory .zip archive containing the complete JSON backup snapshot
    (when decrypted DB is available) and the AES-256-GCM encrypted pos_vault.enc.
    """
    if isinstance(db, dict):
        rname = str((db.get("settings") or {}).get("restaurant_name") or restaurant_name)
    else:
        rname = restaurant_name
    prefix = f"{_safe_restaurant_prefix(rname)}_Backup"
    zip_filename = f"{prefix}_{stamp}.zip"
    json_filename = f"{prefix}_{stamp}.json"

    payload: Optional[Dict[str, Any]] = None
    if isinstance(db, dict):
        payload = build_complete_backup_payload(db, backup_type=backup_type, trigger=trigger)

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        if payload is not None:
            json_bytes = json.dumps(payload, indent=2, ensure_ascii=False).encode("utf-8")
            zf.writestr(json_filename, json_bytes)
            counts = payload["backup_metadata"]["counts"]
            readme_lines = [
                f"{rname} — POS Complete Backup",
                f"Created At:     {payload['backup_metadata']['created_at']}",
                f"Backup Type:    {backup_type} ({trigger})",
                "",
                "Included Files:",
                f"  - {json_filename} (Full readable JSON backup)",
            ]
            if enc_bytes:
                readme_lines.append("  - pos_vault.enc (Encrypted AES-256-GCM database for 1-click restore)")
            readme_lines.extend(
                [
                    "",
                    "Record Counts:",
                    f"  - Saved Bills:      {counts['saved_bills']}",
                    f"  - Canceled Bills:   {counts['canceled_bills']}",
                    f"  - Discount Logs:    {counts['discount_logs']}",
                    f"  - KOT History:      {counts['kot_history']}",
                    f"  - Menu Cards:       {counts['menu_cards']}",
                    f"  - Categories:       {counts['categories']}",
                    f"  - Menu Items:       {counts['menu_items']}",
                    f"  - Table Sections:   {counts['table_sections']} (includes Dine-In sections & Parcel)",
                    f"  - Active Parcels:   {counts['running_parcels']}",
                ]
            )
            zf.writestr("README_BACKUP.txt", "\n".join(readme_lines).encode("utf-8"))
        else:
            meta = {
                "app": "Happi Inn POS — Happi Family Dhaba",
                "restaurant_name": rname,
                "backup_type": backup_type,
                "trigger": trigger,
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                "contains_json": False,
                "note": "Startup encrypted vault snapshot captured before unlock. Full JSON snapshot is added automatically once unlocked.",
            }
            zf.writestr("backup_meta.json", json.dumps(meta, indent=2).encode("utf-8"))

        if enc_bytes:
            zf.writestr("pos_vault.enc", enc_bytes)

    return zip_filename, buf.getvalue(), payload


class LocalBackupManager:
    """Thread-safe automatic daily local backup manager for ./backups/ with 30-day retention."""

    def __init__(self, backups_dir: Path, retention_days: int = DEFAULT_RETENTION_DAYS) -> None:
        self.backups_dir = Path(backups_dir)
        self.retention_days = max(1, int(retention_days))
        self._lock = threading.RLock()
        self._last_full_backup_date: str = ""
        self._last_backup_at: str = ""
        self._last_backup_file: str = ""
        self._last_trigger: str = ""
        self.backups_dir.mkdir(parents=True, exist_ok=True)

    def _daily_backup_path(self, day_str: str, restaurant_name: str = "Happi Family Dhaba") -> Path:
        prefix = f"{_safe_restaurant_prefix(restaurant_name)}_Backup"
        return self.backups_dir / f"{prefix}_{day_str}.zip"

    def _zip_contains_json_snapshot(self, zip_path: Path) -> bool:
        if not zip_path.is_file():
            return False
        try:
            with zipfile.ZipFile(zip_path, "r") as zf:
                return any(
                    name.endswith(".json") and name != "backup_meta.json"
                    for name in zf.namelist()
                )
        except Exception:
            return False

    def _write_atomic(self, target_path: Path, raw_bytes: bytes) -> None:
        self.backups_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
        with open(tmp_path, "wb") as fh:
            fh.write(raw_bytes)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target_path)

    def run_startup_backup(self, vault_path: Path) -> Dict[str, Any]:
        """
        Called when the POS server starts on Windows.
        Ensures ./backups/ exists, saves an encrypted daily snapshot if none exists for today,
        and prunes backups older than 30 days.
        """
        with self._lock:
            self.backups_dir.mkdir(parents=True, exist_ok=True)
            today_str = time.strftime("%Y-%m-%d")
            target = self._daily_backup_path(today_str)
            created = False

            if vault_path.is_file() and not target.is_file():
                try:
                    enc_bytes = vault_path.read_bytes()
                    _, zip_bytes, _ = build_backup_zip_bytes(
                        db=None,
                        enc_bytes=enc_bytes,
                        stamp=today_str,
                        backup_type="daily_auto",
                        trigger="startup",
                    )
                    self._write_atomic(target, zip_bytes)
                    self._last_backup_at = time.strftime("%Y-%m-%dT%H:%M:%S")
                    self._last_backup_file = target.name
                    self._last_trigger = "startup"
                    created = True
                except Exception:
                    created = False

            pruned = self.prune_old_backups()
            return {
                "created": created,
                "date": today_str,
                "file": target.name if target.is_file() else "",
                "pruned_count": pruned,
            }

    def ensure_daily_backup(
        self,
        db: Dict[str, Any],
        enc_bytes: Optional[bytes],
        trigger: str = "unlock",
        force: bool = False,
    ) -> Dict[str, Any]:
        """
        Ensure today's full daily backup snapshot exists in ./backups/.
        If today's file was a startup-only encrypted snapshot (no JSON yet), upgrades it
        to a complete snapshot containing both full JSON + pos_vault.enc.
        Also runs when daily bills/KOTs reset (force=True or new calendar day).
        """
        with self._lock:
            self.backups_dir.mkdir(parents=True, exist_ok=True)
            today_str = time.strftime("%Y-%m-%d")
            rname = str((db.get("settings") or {}).get("restaurant_name") or "Happi Family Dhaba")
            target = self._daily_backup_path(today_str, restaurant_name=rname)

            needs_write = (
                force
                or not target.is_file()
                or self._last_full_backup_date != today_str
                or not self._zip_contains_json_snapshot(target)
            )
            written = False
            if needs_write:
                _, zip_bytes, _ = build_backup_zip_bytes(
                    db=db,
                    enc_bytes=enc_bytes,
                    stamp=today_str,
                    backup_type="daily_auto",
                    trigger=trigger,
                    restaurant_name=rname,
                )
                self._write_atomic(target, zip_bytes)
                self._last_full_backup_date = today_str
                self._last_backup_at = time.strftime("%Y-%m-%dT%H:%M:%S")
                self._last_backup_file = target.name
                self._last_trigger = trigger
                written = True

            pruned = self.prune_old_backups()
            return {
                "written": written,
                "date": today_str,
                "file": target.name,
                "size_bytes": target.stat().st_size if target.is_file() else 0,
                "pruned_count": pruned,
            }

    def prune_old_backups(self) -> int:
        """Delete backup snapshots strictly older than `retention_days` (default 30 days)."""
        with self._lock:
            if not self.backups_dir.is_dir():
                return 0

            today_date = datetime.date.today()
            cutoff_date = today_date - datetime.timedelta(days=self.retention_days - 1)
            deleted = 0

            for entry in list(self.backups_dir.iterdir()):
                if not entry.is_file():
                    continue
                if entry.suffix.lower() not in {".zip", ".json", ".enc"}:
                    continue
                if entry.name.endswith(".tmp"):
                    continue

                file_date: Optional[datetime.date] = None
                m = DAILY_BACKUP_DATE_RE.match(entry.name)
                if m:
                    try:
                        file_date = datetime.date.fromisoformat(m.group(1))
                    except ValueError:
                        file_date = None
                else:
                    # Also match any custom restaurant prefix with YYYY-MM-DD before extension
                    m_any = re.search(r"_(\d{4}-\d{2}-\d{2})(?:_\d{2}-\d{2})?\.(?:zip|json|enc)$", entry.name, re.IGNORECASE)
                    if m_any:
                        try:
                            file_date = datetime.date.fromisoformat(m_any.group(1))
                        except ValueError:
                            file_date = None

                if file_date is None:
                    try:
                        file_date = datetime.date.fromtimestamp(entry.stat().st_mtime)
                    except OSError:
                        continue

                if file_date < cutoff_date:
                    try:
                        entry.unlink()
                        deleted += 1
                    except OSError:
                        pass

            return deleted

    def get_status(self) -> Dict[str, Any]:
        """Return safe metadata about automatic local daily backups in ./backups/."""
        with self._lock:
            self.backups_dir.mkdir(parents=True, exist_ok=True)
            entries: List[Dict[str, Any]] = []
            for p in self.backups_dir.iterdir():
                if not p.is_file() or p.suffix.lower() not in {".zip", ".json", ".enc"}:
                    continue
                try:
                    st = p.stat()
                except OSError:
                    continue
                entries.append(
                    {
                        "filename": p.name,
                        "size_bytes": st.st_size,
                        "modified_at": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(st.st_mtime)),
                        "has_full_json": self._zip_contains_json_snapshot(p) if p.suffix.lower() == ".zip" else p.suffix.lower() == ".json",
                    }
                )
            entries.sort(key=lambda e: (e["modified_at"], e["filename"]), reverse=True)
            latest = entries[0] if entries else None
            return {
                "folder": "./backups/",
                "absolute_path": str(self.backups_dir.resolve()),
                "retention_days": self.retention_days,
                "backup_count": len(entries),
                "latest_file": latest["filename"] if latest else "",
                "latest_modified_at": latest["modified_at"] if latest else "",
                "latest_size_bytes": latest["size_bytes"] if latest else 0,
                "last_trigger": self._last_trigger,
                "recent_backups": entries[:10],
            }
