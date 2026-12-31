# Happi Family Dhaba — Standalone Offline Phone POS

A **100% standalone, offline-first Waiter & Billing POS app** that runs directly on your phone (**no laptop, no backend server, no internet needed**). All menus, tables, parcels, KOTs, and bills are stored locally on the phone using **IndexedDB + LocalStorage**.

## Included Features (Waiter & Billing)
- **Full Preloaded Happi Family Dhaba Menus & Sections**:
  - **G-Section (`G1–G20`)** — Default G/Parcel Menu + `Small Parcel` (₹8, 0% GST) & `Big Parcel` (₹15, 0% GST)
  - **A-Section (`A1–A8`)** & **Rooms (`R-101, R-102, R-201–R-210`)** — A-Section Menu rates
  - **Kittu Section (`K1–K2`)** — Kittu Menu rates
  - Tap **☆** on any item to pin it to **★ Favourites** for instant access.
  - **+ Custom** button for quick off-menu items (with optional 0% GST toggle).
- **Tables (Dine-In)**: Live `Free / Running / Billed` cards, elapsed order timer, incremental KOTs, provisional Bill print, Table Shift/Transfer, Settle & Close.
- **Parcels (Takeaway)**: Active parcel queue with sequential daily Token #, quick 1-tap Small/Big Parcel packaging chips (0% GST), KOTs, and billing.
- **Quick Billing**: Instant counter checkout for `Parcel`, `Dine-In`, or `Delivery` with menu-rate selector, pre-tax Fixed (`₹`) or Percent (`%`) discount, GST toggle, Cash tender & change calculator, `UPI`, `Card`, and `Split` payment.
- **Incremental KOTs**: Automatically tracks what was already sent to the kitchen — prints `NEW`, `ADD`, `REDUCE`, and `CANCEL` deltas (plus **Reprint Full KOT** anytime).
- **4-Mode Phone Thermal Printing (58mm & 80mm)**:
  1. **Phone Print / PDF / Wi-Fi / AirPrint** (`window.print()`)
  2. **RawBT 1-Tap Print** (for classic Bluetooth thermal printers on Android via RawBT)
  3. **Direct Bluetooth BLE Thermal Printer** (Web Bluetooth ESC/POS on Android Chrome)
  4. **Share / Copy Receipt Text** (WhatsApp, SMS, Bluetooth print apps)
- **Today's Bills & Offline Backup**: Daily sales summary (`Cash / UPI / Card` breakdown), bill reprint & void, daily auto-reset for Bill/Token/KOT #, and 1-tap `.json` Export & Restore Backup.

## How to Put It on Your Phone (3 Easy Ways)

Double-click **`Start-Phone-POS-Install.bat`** in `c:\my-pos-app\`. It builds everything fresh and opens the **Phone Install Hub** with QR codes on your laptop.

1. **Fastest — Single-File Offline HTML (`phone-pos/dist/Happi-POS-Phone.html`)**:
   - Scan QR #1 on your phone (or copy `Happi-POS-Phone.html` to your phone via USB / WhatsApp / Bluetooth).
   - Open it anytime on your phone — works 100% offline with zero laptop and zero internet!
2. **True Fullscreen Android Home Screen App over Local Wi-Fi**:
   - Open `chrome://flags/#unsafely-treat-insecure-origin-as-secure` in Android Chrome, enable it, add `http://<your-laptop-ip>:9002`, relaunch Chrome.
   - Scan QR #2 → tap **Install App to Home Screen**. Once installed, close the laptop — the Service Worker caches everything offline on the phone forever!
3. **Android & iPhone Home Screen PWA via HTTPS (`phone-pos/dist/phone-pos-pwa.zip`)**:
   - Drag and drop `phone-pos-pwa.zip` onto any free static HTTPS host (e.g., Netlify Drop / Cloudflare Pages / GitHub Pages), open the URL once on your phone, and tap **Add to Home Screen**. After that, turn off Wi-Fi/data — it runs 100% offline with zero data leaving the phone.

## Rebuilding After Menu Changes
Whenever you update `happi_menu_data.py`, just run:
```powershell
.venv\Scripts\python.exe phone-pos\build_phone_pos.py
```
It regenerates `menu_seed.js`, `dist/Happi-POS-Phone.html`, and `dist/phone-pos-pwa.zip` automatically.
