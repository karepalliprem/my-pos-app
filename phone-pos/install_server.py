"""
1-Click Local Wi-Fi Phone Install Server for Happi Family Dhaba Standalone Phone POS.

Zero external dependencies (Python standard library only).
Serves on http://0.0.0.0:9002:
  - /install                        -> Laptop Install Hub with offline QR codes
  - /                               -> Standalone Phone POS PWA (phone-pos/app/)
  - /download/Happi-POS-Phone.html  -> 1-tap download of single-file offline HTML app
  - /download/phone-pos-pwa.zip     -> Ready-to-deploy static PWA bundle
"""

from __future__ import annotations

import argparse
import html
import ipaddress
import mimetypes
import os
import re
import socket
import subprocess
import sys
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import List, Optional, Tuple
from urllib.parse import urlparse

PHONE_POS_DIR = Path(__file__).resolve().parent
ROOT_DIR = PHONE_POS_DIR.parent
APP_DIR = PHONE_POS_DIR / "app"
DIST_DIR = PHONE_POS_DIR / "dist"

sys.path.insert(0, str(PHONE_POS_DIR))

import build_phone_pos  # noqa: E402

try:
    from qr_svg import generate_qr_svg  # type: ignore  # noqa: E402
except Exception:
    generate_qr_svg = None  # type: ignore

DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = int(os.environ.get("PHONE_POS_PORT", "9002") or "9002")

_VIRTUAL_KEYWORDS = (
    "vethernet",
    "wsl",
    "hyper-v",
    "virtualbox",
    "vbox",
    "vmware",
    "docker",
    "tailscale",
    "zerotier",
    "wireguard",
    "openvpn",
    "tap-windows",
    "vpn",
    "bluetooth",
    "loopback",
    "host-only",
)
_IPV4_RE = re.compile(r"\b(\d{1,3}(?:\.\d{1,3}){3})\b")


def _is_private_lan_ip(ip: str) -> bool:
    try:
        addr = ipaddress.IPv4Address(ip)
    except ValueError:
        return False
    return addr.is_private and not addr.is_loopback and not addr.is_link_local


def detect_lan_ip() -> Optional[str]:
    """Detect best active Wi-Fi / LAN IPv4 address (deprioritizing VM/WSL/VPN adapters)."""
    candidates: List[Tuple[int, str]] = []
    if os.name == "nt":
        try:
            proc = subprocess.run(
                ["ipconfig"],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            adapter = ""
            for raw_line in proc.stdout.splitlines():
                line = raw_line.rstrip()
                if line and not line[0].isspace() and line.endswith(":"):
                    adapter = line[:-1].lower()
                    continue
                if "ipv4" in line.lower():
                    m = _IPV4_RE.search(line)
                    if m and _is_private_lan_ip(m.group(1)):
                        ip = m.group(1)
                        if any(k in adapter for k in _VIRTUAL_KEYWORDS):
                            score = 10
                        elif any(k in adapter for k in ("wi-fi", "wifi", "wireless", "wlan")):
                            score = 100
                        elif any(k in adapter for k in ("ethernet", "lan")):
                            score = 85
                        else:
                            score = 50
                        candidates.append((score, ip))
        except Exception:
            pass

    if candidates:
        candidates.sort(key=lambda pair: pair[0], reverse=True)
        return candidates[0][1]

    # UDP route probe fallback (no packets sent over internet)
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(0.5)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        if _is_private_lan_ip(ip):
            return ip
    except Exception:
        pass
    return None


def _qr_block(url: str) -> str:
    if generate_qr_svg is None:
        return f'<div class="qr-fallback">{html.escape(url)}</div>'
    try:
        return generate_qr_svg(url, module_px=5, border=3)
    except Exception:
        return f'<div class="qr-fallback">{html.escape(url)}</div>'


def _render_install_page(lan_ip: Optional[str], port: int) -> str:
    host_for_phone = lan_ip or "YOUR-LAPTOP-IP"
    phone_app_url = f"http://{host_for_phone}:{port}/"
    offline_file_url = f"http://{host_for_phone}:{port}/download/Happi-POS-Phone.html"
    local_preview_url = f"http://127.0.0.1:{port}/"
    zip_url = f"http://127.0.0.1:{port}/download/phone-pos-pwa.zip"

    single_size_kb = 0
    single_file = DIST_DIR / "Happi-POS-Phone.html"
    if single_file.exists():
        single_size_kb = max(1, round(single_file.stat().st_size / 1024))

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Install Happi Phone POS — Standalone Offline</title>
  <style>
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      background: #f1f5f9;
      color: #0f172a;
      padding: 20px;
    }}
    .wrap {{ max-width: 960px; margin: 0 auto; }}
    .hero {{
      background: linear-gradient(135deg, #0f172a 0%, #1e293b 65%, #7c2d12 100%);
      color: #fff;
      border-radius: 20px;
      padding: 24px 26px;
      margin-bottom: 18px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
    }}
    .hero h1 {{ margin: 0 0 6px; font-size: 24px; }}
    .hero p {{ margin: 0; color: #cbd5e1; font-size: 14px; max-width: 600px; }}
    .btn {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 11px 16px;
      border-radius: 11px;
      font-weight: 700;
      font-size: 14px;
      text-decoration: none;
      border: none;
      cursor: pointer;
    }}
    .btn-primary {{ background: #ea580c; color: #fff; }}
    .btn-dark {{ background: #0f172a; color: #fff; }}
    .btn-outline {{ background: #fff; color: #0f172a; border: 1.5px solid #cbd5e1; }}
    .grid {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 16px; }}
    .card {{
      background: #fff;
      border: 1.5px solid #e2e8f0;
      border-radius: 18px;
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }}
    .badge {{
      display: inline-block;
      align-self: flex-start;
      background: #fff7ed;
      color: #c2410c;
      border: 1px solid #fed7aa;
      font-size: 11.5px;
      font-weight: 800;
      padding: 3px 9px;
      border-radius: 999px;
      text-transform: uppercase;
    }}
    .card h2 {{ margin: 0; font-size: 18px; }}
    .card p {{ margin: 0; font-size: 13.5px; color: #475569; line-height: 1.5; }}
    .qr-box {{
      background: #fff;
      border: 1.5px solid #e2e8f0;
      border-radius: 14px;
      padding: 12px;
      display: flex;
      justify-content: center;
      align-items: center;
      margin: 4px 0;
    }}
    .qr-box svg {{ width: 190px; height: 190px; display: block; }}
    .url-pill {{
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      padding: 8px 10px;
      font-family: Consolas, monospace;
      font-size: 12.5px;
      word-break: break-all;
      color: #0f172a;
    }}
    ol {{ margin: 4px 0 0; padding-left: 18px; font-size: 13px; color: #334155; line-height: 1.55; }}
    .warn {{
      background: #fffbeb;
      border: 1px solid #fde68a;
      color: #92400e;
      border-radius: 12px;
      padding: 12px 14px;
      font-size: 13px;
      margin-bottom: 16px;
    }}
    .tip-box {{
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-radius: 12px;
      padding: 12px 14px;
      font-size: 12.5px;
      color: #334155;
      line-height: 1.5;
    }}
    code {{ background: #e2e8f0; padding: 1px 5px; border-radius: 5px; font-size: 12px; }}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <div>
        <h1>Happi Family Dhaba — Standalone Phone POS</h1>
        <p>100% offline Waiter &amp; Billing software stored directly on your phone. Once transferred or installed, close this laptop — the phone works completely on its own!</p>
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <a class="btn btn-primary" href="{html.escape(local_preview_url)}" target="_blank">Preview Phone App Here</a>
      </div>
    </div>

    {"<div class='warn'><strong>Wi-Fi IP not detected yet:</strong> Connect this laptop to the same Wi-Fi as your phone, or copy <code>phone-pos\\dist\\Happi-POS-Phone.html</code> directly to your phone via USB/WhatsApp.</div>" if not lan_ip else ""}

    <div class="grid">
      <div class="card">
        <span class="badge">Option 1 &bull; Zero Setup Offline File ({single_size_kb} KB)</span>
        <h2>Download Single-File Offline App</h2>
        <p>Scan this QR on your phone (same Wi-Fi) to download <strong>Happi-POS-Phone.html</strong> directly onto the phone. Runs 100% offline with zero laptop &amp; zero internet!</p>
        <div class="qr-box">{_qr_block(offline_file_url)}</div>
        <div class="url-pill">{html.escape(offline_file_url)}</div>
        <ol>
          <li>Scan QR with phone camera &rarr; download <code>Happi-POS-Phone.html</code>.</li>
          <li>Open it in Chrome / Files anytime — works with Wi-Fi &amp; laptop OFF.</li>
        </ol>
        <a class="btn btn-dark" href="/download/Happi-POS-Phone.html">Download File on PC (USB/WhatsApp)</a>
      </div>

      <div class="card">
        <span class="badge">Option 2 &bull; Live Preview &amp; Home Screen PWA</span>
        <h2>Open App Over Wi-Fi &amp; Install</h2>
        <p>Scan this QR to open the full Phone POS right now on your phone browser.</p>
        <div class="qr-box">{_qr_block(phone_app_url)}</div>
        <div class="url-pill">{html.escape(phone_app_url)}</div>
        <div class="tip-box">
          <strong>Want a permanent Offline Home Screen Icon (laptop OFF)?</strong><br>
          <strong>Android Chrome (1-time):</strong> Open <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>, enable it, add <code>{html.escape(phone_app_url.rstrip('/'))}</code>, relaunch Chrome, then open the QR and tap <strong>Install App</strong>! After installing, you never need the laptop again.
        </div>
      </div>

      <div class="card">
        <span class="badge">Option 3 &bull; Instant HTTPS PWA (Android &amp; iPhone)</span>
        <h2>Deployable Static PWA Bundle</h2>
        <p>For effortless 1-tap Home Screen install on <strong>both Android &amp; iPhone</strong> (with automatic Service Worker offline cache), drag this static ZIP onto any HTTPS host (Netlify Drop, Cloudflare Pages, or GitHub Pages) and open it once on your phone.</p>
        <p><em>Zero data ever leaves the phone — it is 100% static HTML/JS with no server backend.</em></p>
        <a class="btn btn-outline" href="{html.escape(zip_url)}">Download phone-pos-pwa.zip</a>
        <div class="tip-box">
          <strong>Thermal Printing Supported on Phone:</strong><br>
          &bull; System Print / Wi-Fi / AirPrint / PDF (58mm &amp; 80mm)<br>
          &bull; <strong>RawBT</strong> 1-tap Android Classic Bluetooth Printers<br>
          &bull; Direct <strong>Web Bluetooth (BLE)</strong> Thermal Printers
        </div>
      </div>
    </div>
  </div>
</body>
</html>
"""


class PhonePosInstallHandler(BaseHTTPRequestHandler):
    lan_ip: Optional[str] = None
    port: int = DEFAULT_PORT

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write(f"[phone-pos] {self.address_string()} - {fmt % args}\n")

    def _send_bytes(
        self,
        body: bytes,
        content_type: str,
        status: int = HTTPStatus.OK,
        download_name: Optional[str] = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        if download_name:
            self.send_header(
                "Content-Disposition", f'attachment; filename="{download_name}"'
            )
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path or "/"

        if path in ("/install", "/install/"):
            page = _render_install_page(self.lan_ip, self.port).encode("utf-8")
            self._send_bytes(page, "text/html; charset=utf-8")
            return

        if path == "/download/Happi-POS-Phone.html":
            fp = DIST_DIR / "Happi-POS-Phone.html"
            if not fp.exists():
                self._send_bytes(b"Bundle missing. Run build_phone_pos.py first.", "text/plain", HTTPStatus.NOT_FOUND)
                return
            self._send_bytes(
                fp.read_bytes(),
                "text/html; charset=utf-8",
                download_name="Happi-POS-Phone.html",
            )
            return

        if path == "/download/phone-pos-pwa.zip":
            fp = DIST_DIR / "phone-pos-pwa.zip"
            if not fp.exists():
                self._send_bytes(b"ZIP missing. Run build_phone_pos.py first.", "text/plain", HTTPStatus.NOT_FOUND)
                return
            self._send_bytes(
                fp.read_bytes(),
                "application/zip",
                download_name="phone-pos-pwa.zip",
            )
            return

        # Serve static PWA files from phone-pos/app/
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        try:
            target = (APP_DIR / rel).resolve()
            app_root = APP_DIR.resolve()
            if app_root not in target.parents and target != app_root:
                self._send_bytes(b"Forbidden", "text/plain", HTTPStatus.FORBIDDEN)
                return
            if not target.is_file():
                self._send_bytes(b"Not Found", "text/plain", HTTPStatus.NOT_FOUND)
                return
            mime, _ = mimetypes.guess_type(str(target))
            if target.suffix == ".js":
                mime = "application/javascript; charset=utf-8"
            elif target.suffix == ".json":
                mime = "application/manifest+json; charset=utf-8"
            elif target.suffix == ".css":
                mime = "text/css; charset=utf-8"
            elif target.suffix == ".html":
                mime = "text/html; charset=utf-8"
            self._send_bytes(target.read_bytes(), mime or "application/octet-stream")
        except Exception as exc:
            self._send_bytes(f"Server error: {exc}".encode("utf-8"), "text/plain", HTTPStatus.INTERNAL_SERVER_ERROR)


def main() -> None:
    parser = argparse.ArgumentParser(description="Standalone Phone POS Installer Server")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--open-browser", action="store_true")
    parser.add_argument("--print-lan-ip", action="store_true")
    args = parser.parse_args()

    if args.print_lan_ip:
        ip = detect_lan_ip()
        if ip:
            print(ip)
        return

    # Always ensure menu_seed, icons, single-file HTML and PWA ZIP are built & fresh
    build_phone_pos.main()

    lan_ip = detect_lan_ip()
    PhonePosInstallHandler.lan_ip = lan_ip
    PhonePosInstallHandler.port = args.port

    server = ThreadingHTTPServer((args.host, args.port), PhonePosInstallHandler)
    install_url = f"http://127.0.0.1:{args.port}/install"
    phone_url = f"http://{lan_ip}:{args.port}/" if lan_ip else f"http://<laptop-ip>:{args.port}/"
    dl_url = f"http://{lan_ip}:{args.port}/download/Happi-POS-Phone.html" if lan_ip else f"http://<laptop-ip>:{args.port}/download/Happi-POS-Phone.html"

    print()
    print("==================================================================")
    print(" Happi Family Dhaba — Standalone Offline Phone POS Installer")
    print(f" Laptop Install Hub:      {install_url}")
    print(f" Phone Live App URL:      {phone_url}")
    print(f" Phone Offline Download:  {dl_url}")
    print(" Once downloaded/installed on phone, you can close this window!")
    print("==================================================================")
    print()

    if args.open_browser:
        webbrowser.open(install_url)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped installer server.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
