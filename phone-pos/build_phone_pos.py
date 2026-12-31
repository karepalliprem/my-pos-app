"""
Build script for Happi Family Dhaba Standalone Offline Phone POS (PWA + Single-File Bundle).

Zero external dependencies (Python standard library only).
Reads the restaurant's exact menus from ../happi_menu_data.py and generates:
1. phone-pos/app/menu_seed.js      — Full G/Parcel, A-Section, Rooms, and Kittu menus & sections
2. phone-pos/app/icon-192.png      — Crisp 192x192 maskable PWA app icon
3. phone-pos/app/icon-512.png      — Crisp 512x512 maskable PWA app icon
4. phone-pos/dist/Happi-POS-Phone.html — 100% self-contained single-file offline HTML app
5. phone-pos/dist/phone-pos-pwa.zip    — Ready-to-deploy static PWA bundle
"""

from __future__ import annotations

import base64
import json
import re
import struct
import sys
import zipfile
import zlib
from pathlib import Path
from typing import Any, Dict, List, Tuple

PHONE_POS_DIR = Path(__file__).resolve().parent
ROOT_DIR = PHONE_POS_DIR.parent
APP_DIR = PHONE_POS_DIR / "app"
DIST_DIR = PHONE_POS_DIR / "dist"

sys.path.insert(0, str(ROOT_DIR))
from happi_menu_data import (  # noqa: E402
    HAPPI_A_SECTION_MENU,
    HAPPI_G_PARCEL_MENU,
    HAPPI_KITTU_MENU,
)


def _slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", str(text or "").strip().lower()).strip("_")
    return s or "item"


def _build_seed_payload() -> Dict[str, Any]:
    settings = {
        "restaurant_name": "Happi Family Dhaba",
        "address_line1": "NH147, Thondavada,",
        "address_line2": "Chandragiri Mandal, Tirupati",
        "phone": "7777801804/8500001978",
        "gstin": "37AHOPK4605N1ZU",
        "cashier_name": "biller",
        "currency": "₹",
        "default_tax_rate": 5.0,
        "gst_enabled_default": True,
        "reset_daily": True,
        "paper_width": "58mm",  # "58mm" | "80mm"
        "print_mode": "browser",  # "browser" | "rawbt" | "ble"
        "auto_open_receipt": True,
    }

    menu_cards = [
        {
            "id": "default",
            "name": "G-Tables & Parcel",
            "short_name": "G / Parcel",
            "description": "Default menu for Tables G1–G20, Parcels & Quick Billing",
        },
        {
            "id": "a_section",
            "name": "A-Section & Rooms",
            "short_name": "A-Section",
            "description": "AC section menu for Tables A1–A8 and Rooms",
        },
        {
            "id": "kittu_menu",
            "name": "Kittu Menu",
            "short_name": "Kittu",
            "description": "Dedicated menu for Kittu Section (K1–K2)",
        },
    ]

    rooms_ids = [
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

    table_sections = [
        {
            "id": "G",
            "name": "G-Section",
            "range_label": "G1–G20",
            "prefix": "G",
            "menu_profile": "default",
            "table_ids": [f"G{i}" for i in range(1, 21)],
        },
        {
            "id": "A",
            "name": "A-Section",
            "range_label": "A1–A8",
            "prefix": "A",
            "menu_profile": "a_section",
            "table_ids": [f"A{i}" for i in range(1, 9)],
        },
        {
            "id": "R",
            "name": "Rooms",
            "range_label": "R-101–R-210",
            "prefix": "R",
            "menu_profile": "a_section",
            "table_ids": rooms_ids,
        },
        {
            "id": "K",
            "name": "Kittu",
            "range_label": "K1–K2",
            "prefix": "K",
            "menu_profile": "kittu_menu",
            "table_ids": ["K1", "K2"],
        },
    ]

    categories: List[Dict[str, Any]] = []
    items: List[Dict[str, Any]] = []

    def add_menu_profile(
        profile_id: str,
        raw_menu: List[Tuple[str, str, List[Tuple[str, float, str]]]],
        include_parcel_pack: bool = False,
    ) -> None:
        cat_idx = 0
        for cat_name, cat_color, raw_items in raw_menu:
            cat_idx += 1
            cat_id = f"cat_{profile_id}_{cat_idx:02d}_{_slug(cat_name)}"
            categories.append(
                {
                    "id": cat_id,
                    "name": cat_name,
                    "color": cat_color,
                    "menu_profile": profile_id,
                }
            )
            item_idx = 0
            for item_name, price, desc in raw_items:
                item_idx += 1
                item_id = f"itm_{profile_id}_{cat_idx:02d}_{item_idx:02d}_{_slug(item_name)}"
                items.append(
                    {
                        "id": item_id,
                        "name": item_name,
                        "category_id": cat_id,
                        "category_name": cat_name,
                        "menu_profile": profile_id,
                        "price": float(price),
                        "description": desc or "",
                        "tax_exempt": False,
                        "available": True,
                        "is_favourite": False,
                    }
                )

        if include_parcel_pack:
            cat_id = f"cat_{profile_id}_99_parcel"
            categories.append(
                {
                    "id": cat_id,
                    "name": "Parcel",
                    "color": "#4b5563",
                    "menu_profile": profile_id,
                }
            )
            items.append(
                {
                    "id": "pkg_small_parcel",
                    "name": "Small Parcel",
                    "category_id": cat_id,
                    "category_name": "Parcel",
                    "menu_profile": profile_id,
                    "price": 8.0,
                    "description": "Parcel packaging (0% GST)",
                    "tax_exempt": True,
                    "available": True,
                    "is_favourite": False,
                }
            )
            items.append(
                {
                    "id": "pkg_big_parcel",
                    "name": "Big Parcel",
                    "category_id": cat_id,
                    "category_name": "Parcel",
                    "menu_profile": profile_id,
                    "price": 15.0,
                    "description": "Parcel packaging (0% GST)",
                    "tax_exempt": True,
                    "available": True,
                    "is_favourite": False,
                }
            )

    add_menu_profile("default", HAPPI_G_PARCEL_MENU, include_parcel_pack=True)
    add_menu_profile("a_section", HAPPI_A_SECTION_MENU, include_parcel_pack=False)
    add_menu_profile("kittu_menu", HAPPI_KITTU_MENU, include_parcel_pack=False)

    return {
        "schema_version": 1,
        "settings": settings,
        "menu_cards": menu_cards,
        "table_sections": table_sections,
        "categories": categories,
        "items": items,
    }


def _png_chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def _generate_app_icon(size: int) -> bytes:
    """Generate a sharp saffron-terracotta thermal-receipt POS icon (pure stdlib PNG)."""
    raw = bytearray()
    rad = size * 0.22
    cx = size / 2.0
    cy = size / 2.0

    for y in range(size):
        raw.append(0)
        ny = y / float(size)
        for x in range(size):
            nx = x / float(size)
            dx = max(abs(x + 0.5 - cx) - (size / 2.0 - rad), 0.0)
            dy = max(abs(y + 0.5 - cy) - (size / 2.0 - rad), 0.0)
            if dx * dx + dy * dy > rad * rad:
                raw.extend((0, 0, 0, 0))
                continue

            # Rich deep-slate to warm saffron-orange diagonal backdrop
            t = max(0.0, min(1.0, nx * 0.35 + ny * 0.65))
            r = int(234 * (1 - t) + 180 * t)
            g = int(88 * (1 - t) + 46 * t)
            b = int(12 * (1 - t) + 16 * t)

            # White thermal receipt silhouette with zigzag serrated bottom edge
            in_receipt_x = 0.25 <= nx <= 0.75
            zigzag = 0.025 * abs(((nx - 0.25) / 0.10) % 1.0 - 0.5) * 2.0
            in_receipt_y = 0.16 <= ny <= (0.83 - zigzag)
            in_receipt = in_receipt_x and in_receipt_y

            # Receipt inner dark-slate accents (header bar + itemized rows + total bar)
            in_header = in_receipt and (0.32 <= nx <= 0.68) and (0.24 <= ny <= 0.30)
            in_row1 = in_receipt and (0.32 <= nx <= 0.56) and (0.38 <= ny <= 0.425)
            in_row1_r = in_receipt and (0.61 <= nx <= 0.68) and (0.38 <= ny <= 0.425)
            in_row2 = in_receipt and (0.32 <= nx <= 0.53) and (0.48 <= ny <= 0.525)
            in_row2_r = in_receipt and (0.61 <= nx <= 0.68) and (0.48 <= ny <= 0.525)
            in_row3 = in_receipt and (0.32 <= nx <= 0.58) and (0.58 <= ny <= 0.625)
            in_row3_r = in_receipt and (0.61 <= nx <= 0.68) and (0.58 <= ny <= 0.625)
            in_total = in_receipt and (0.32 <= nx <= 0.68) and (0.70 <= ny <= 0.755)

            if in_header or in_total:
                raw.extend((234, 88, 12, 255))
            elif in_row1 or in_row1_r or in_row2 or in_row2_r or in_row3 or in_row3_r:
                raw.extend((30, 41, 59, 255))
            elif in_receipt:
                raw.extend((255, 255, 255, 255))
            else:
                raw.extend((r, g, b, 255))

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=6)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


def write_seed_and_icons() -> Dict[str, Any]:
    APP_DIR.mkdir(parents=True, exist_ok=True)
    seed = _build_seed_payload()
    seed_js = (
        "/* Auto-generated from happi_menu_data.py by build_phone_pos.py */\n"
        "window.HAPPI_POS_SEED = "
        + json.dumps(seed, ensure_ascii=False, separators=(",", ":"))
        + ";\n"
    )
    (APP_DIR / "menu_seed.js").write_text(seed_js, encoding="utf-8")
    (APP_DIR / "icon-192.png").write_bytes(_generate_app_icon(192))
    (APP_DIR / "icon-512.png").write_bytes(_generate_app_icon(512))
    return seed


def build_bundles() -> Tuple[Path, Path]:
    """Bundle app/ into single-file Happi-POS-Phone.html and static phone-pos-pwa.zip."""
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    index_path = APP_DIR / "index.html"
    if not index_path.exists():
        raise FileNotFoundError(f"Missing {index_path}")

    html = index_path.read_text(encoding="utf-8")
    css = (APP_DIR / "styles.css").read_text(encoding="utf-8")
    icon_b64 = base64.b64encode((APP_DIR / "icon-192.png").read_bytes()).decode("ascii")

    # Inline stylesheet
    html = re.sub(
        r'<link\s+rel="stylesheet"\s+href="\.\/styles\.css(?:\?[^"]*)?"\s*\/?>',
        lambda _: f"<style>\n{css}\n</style>",
        html,
    )

    # Replace icon links with inline data URIs and drop manifest link in single-file build
    html = re.sub(
        r'<link\s+rel="manifest"\s+href="\.\/manifest\.json"\s*\/?>\s*',
        "",
        html,
    )
    html = html.replace("./icon-192.png", f"data:image/png;base64,{icon_b64}")

    # Inline all JS scripts cleanly (using lambda to avoid regex backreference escaping)
    for script_name in ("menu_seed.js", "storage.js", "billing.js", "printer.js", "app.js"):
        script_path = APP_DIR / script_name
        script_src = script_path.read_text(encoding="utf-8").replace("</script>", "<\\/script>")
        pattern = rf'<script\s+src="\.\/{re.escape(script_name)}(?:\?[^"]*)?"\s*><\/script>'
        html = re.sub(pattern, lambda _, s=script_src: f"<script>\n{s}\n</script>", html)

    # Mark single-file offline mode cleanly
    html = html.replace(
        "<body",
        '<body data-standalone-file="true"',
        1,
    )

    single_file_path = DIST_DIR / "Happi-POS-Phone.html"
    single_file_path.write_text(html, encoding="utf-8")

    zip_path = DIST_DIR / "phone-pos-pwa.zip"
    pwa_files = [
        "index.html",
        "styles.css",
        "menu_seed.js",
        "storage.js",
        "billing.js",
        "printer.js",
        "app.js",
        "manifest.json",
        "sw.js",
        "icon-192.png",
        "icon-512.png",
    ]
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for fname in pwa_files:
            fpath = APP_DIR / fname
            if fpath.exists():
                zf.write(fpath, arcname=fname)

    return single_file_path, zip_path


def main() -> None:
    seed = write_seed_and_icons()
    print(
        f"Generated menu_seed.js ({len(seed['categories'])} categories, "
        f"{len(seed['items'])} items across {len(seed['menu_cards'])} menu cards) and icons."
    )
    if (APP_DIR / "index.html").exists() and (APP_DIR / "app.js").exists():
        single_file, zip_file = build_bundles()
        print(f"Built single-file offline app: {single_file} ({single_file.stat().st_size:,} bytes)")
        print(f"Built deployable PWA zip:      {zip_file} ({zip_file.stat().st_size:,} bytes)")
    else:
        print("App files not created yet — skipped dist bundle build.")


if __name__ == "__main__":
    main()
