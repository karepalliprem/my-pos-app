# Local Restaurant POS

A 100% local, offline, encrypted restaurant Point-of-Sale web application running on your local Wi-Fi network (`0.0.0.0:3000` — accessible at `http://127.0.0.1:3000` on the laptop and `http://<local-ip>:3000` from phones and tablets on the same Wi-Fi).

## Security & Privacy
- **Local Wi-Fi / LAN only**: Bound to `0.0.0.0:3000` and restricted to loopback and private local-network IPs/origins (unreachable from the public internet).
- **Zero external calls**: No cloud hosting, no external databases, no CDNs, no telemetry, enforced by a strict `Content-Security-Policy`.
- **AES-256-GCM + Argon2id encryption**: All menu items, tables (`G1–G20` & `A1–A8`), KOTs, settings, and saved bills are stored in a single encrypted file (`data/pos_vault.enc`).
- **No plaintext secrets on disk**: Your master password is never saved; it derives the 256-bit AES key via Argon2id and is verified via AES-256-GCM authenticated decryption.
- **Startup & Manual Lock**: Starts locked on every launch and includes a manual **Lock App** button (`Alt+L`) that immediately wipes the in-memory key and decrypted data across all connected devices. Stays unlocked while running until you manually lock it or stop the server.

## Features
- **Tables (Dine-In)** — Two sections (**G1–G20** and **A1–A8**) with color-coded statuses (`Available`, `Running Order`, `Billed`).
- **Order Types & KOT** — `Dine-In`, `Takeaway`, and `Delivery` orders; printable KOT receipts with automatic incremental tracking for newly added/updated/cancelled items.
- **Billing & Menu Management** — Full category & item CRUD, quick billing, tax calculation, and bill settlement via `Cash`, `UPI`, or `Card`.
- **Daily Sales Reports & CSV Export** — Total sales, bill count, item-wise sales, `Cash`/`UPI`/`Card` and order-type breakdowns, date-range filters, and Excel-ready CSV export.
- **Encrypted Backup & Restore** — Download the already-encrypted `.enc` vault file to save on a USB drive, and restore verified encrypted backups anytime.

## 1-Click Windows Launch
Double-click **`Start-POS.bat`** (or **`Start-POS-AutoPrint.bat`** for direct silent thermal printing in Chrome). It starts the server on `0.0.0.0:3000`, prints the laptop's local Wi-Fi URL (`http://<local-ip>:3000`) in the terminal for phones/tablets, and automatically opens `http://127.0.0.1:3000` on the laptop.
