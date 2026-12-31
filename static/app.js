/* Local Restaurant POS — Frontend Client (100% offline, zero external dependencies) */
(function () {
  "use strict";

  const CATEGORY_COLORS = [
    "#d97706",
    "#dc2626",
    "#059669",
    "#2563eb",
    "#7c3aed",
    "#db2777",
    "#0891b2",
    "#4b5563",
  ];

  const DEFAULT_MENU_CARDS = [
    { id: "default", name: "Default Menu (G-Tables & Parcel)", description: "Assigned to G-Tables & Quick Billing / Parcel", is_default: true },
    { id: "a_section", name: "A-Section Menu (Tables A1–A8)", description: "Assigned to A-Section Tables", is_default: true },
  ];

  const DEFAULT_ROOMS_TABLE_IDS = [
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
  ];

  const DEFAULT_TABLE_SECTIONS = [
    { id: "G", name: "Section 1", prefix: "G", table_count: 20, menu_profile: "default", is_default: true },
    { id: "A", name: "Section 2", prefix: "A", table_count: 8, menu_profile: "a_section", is_default: true },
    {
      id: "R",
      name: "Section 3 — Rooms",
      prefix: "R",
      table_count: DEFAULT_ROOMS_TABLE_IDS.length,
      table_ids: DEFAULT_ROOMS_TABLE_IDS,
      menu_profile: "a_section",
      is_default: true,
    },
  ];

  const PARCEL_PACKING_DEFAULTS = {
    pkg_small_parcel: { id: "pkg_small_parcel", name: "Small Parcel", price: 8, tax_exempt: true },
    pkg_big_parcel: { id: "pkg_big_parcel", name: "Big Parcel", price: 15, tax_exempt: true },
  };

  const state = {
    unlocked: false,
    csrfToken: "",
    data: null,
    activeView: "tables", // tables | parcels | billing | menu | bills | reports
    tableSectionFilter: "all", // all | G | A
    parcelStatusFilter: "running", // running | saved | all
    runningParcelsCache: null,
    savedParcelsTodayCache: null,
    orderType: "Dine-In", // Dine-In | Parcel | Delivery
    activeTableId: "", // e.g., "G5" or "A2"
    activeParcelId: "", // running parcel ID when editing a running parcel in Quick Billing
    editingBillId: "", // saved bill ID when editing an existing saved bill in place
    editingBillMeta: null, // snapshot of preserved bill metadata during edit mode
    editBill: {
      open: false,
      saving: false,
      billId: "",
      originalBill: null,
      initialSnapshot: "",
      lines: [],
      paymentMethod: "Cash",
      paymentSplit: { Cash: "", UPI: "", Card: "" },
      cashReceived: "",
      discountType: "fixed",
      discountValue: "0",
      taxRate: 5,
      note: "",
      customerName: "",
      customerPhone: "",
      editReason: "",
      overrideDateTime: false,
      createdAtOverride: "",
      menuProfile: "default",
      menuCategory: "all",
      menuSearch: "",
      dirty: false,
      reopenReceiptOnSave: false,
    },
    billingCategory: "all",
    billingSearch: "",
    activeMenuProfile: "default", // default | a_section
    menuCategoryFilter: "all",
    menuSearch: "",
    billsSearch: "",
    billsPreset: "today", // today | yesterday | 7days | month | all | custom
    billsFrom: "",
    billsTo: "",
    currentLocalDate: "",
    historySubtab: "bills", // bills | canceled | kots
    reportPreset: "today", // today | yesterday | 7days | month | all | custom
    reportFrom: "",
    reportTo: "",
    reportSection: "all", // all | G | A | K | <custom> | parcel | delivery
    reportData: null,
    reportCategorySort: "qty", // qty | alpha
    collapsedReportCategories: new Set(),
    vaultInfo: null,
    cart: {}, // { [itemId]: quantity }
    cartBaselineSent: {}, // { [itemId]: { qty, name, unit_price } } for Dine-In KOT delta tracking
    paymentMethod: "Cash", // Cash | UPI | Card
    discountType: "fixed", // fixed | percent
    billBreakdownOpen: false,
    currentBillTotal: 0,
    currentReceiptBill: null,
    currentSavedBillsList: [],
    receiptNavList: [],
    receiptNavIndex: -1,
    selectedCategoryColor: CATEGORY_COLORS[0],
    pendingDeleteCategoryId: null,
    pendingCancelAction: null,
    changeTableSourceId: "",
    changeTableTargetId: "",
    selectedMenuItemIds: new Set(),
    lastDataUpdatedAt: "",
    isHostLaptop: false,
    allowLanDevices: true,
    ownerVerified: false,
    autoBackup: null,
    connectedDevicesCount: 1,
    onlineDevicesCount: 1,
    devicesState: null,
    devicesModalTab: "devices",
    renamingDeviceIp: "",
  };

  let deviceHeartbeatIntervalId = null;
  let devicesModalRefreshIntervalId = null;

  // ================= HELPERS =================

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function roundMoney(num) {
    return Math.round((Number(num) + Number.EPSILON) * 100) / 100;
  }

  function formatMoney(amount, currencyOverride) {
    const cur = currencyOverride ?? state.data?.settings?.currency ?? "$";
    const val = Number(amount || 0).toFixed(2);
    return `${cur}${val}`;
  }

  function formatReportMoney(amount, currencyOverride) {
    const cur = currencyOverride ?? state.data?.settings?.currency ?? "₹";
    const num = Number(amount || 0);
    const locale = cur === "₹" ? "en-IN" : "en-US";
    const formatted = num.toLocaleString(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return `${cur}${formatted}`;
  }

  function isLineTaxExempt(line) {
    if (!line) return false;
    if (line.tax_exempt === true || line.taxExempt === true) return true;
    const id = String(line.item_id ?? line.id ?? "").trim();
    const nameLower = String(line.name ?? "").trim().toLowerCase();
    return (
      id === "pkg_small_parcel" ||
      id === "pkg_big_parcel" ||
      nameLower === "small parcel" ||
      nameLower === "big parcel"
    );
  }

  function formatCleanNumber(val) {
    const rounded = roundMoney(val || 0);
    if (Math.abs(rounded - Math.round(rounded)) < 0.005) {
      return String(Math.round(rounded));
    }
    return rounded.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  }

  function getBillDiscountInfo(bill, currencyOverride) {
    const cur = currencyOverride ?? bill?.currency ?? state.data?.settings?.currency ?? "₹";
    const preDiscountSubtotal = roundMoney(
      bill?.pre_discount_subtotal !== undefined && bill?.pre_discount_subtotal !== null
        ? bill.pre_discount_subtotal
        : bill?.subtotal || 0
    );
    const discountType = bill?.discount_type === "percent" ? "percent" : "fixed";
    const discountValue = roundMoney(bill?.discount_value || 0);
    let discountAmount = roundMoney(bill?.discount_amount || 0);
    if (discountAmount <= 0 && discountValue > 0 && preDiscountSubtotal > 0) {
      discountAmount =
        discountType === "percent"
          ? roundMoney((preDiscountSubtotal * Math.min(100, discountValue)) / 100)
          : roundMoney(Math.min(preDiscountSubtotal, discountValue));
    }
    const hasDiscount = discountAmount > 0;
    if (!hasDiscount) {
      return {
        hasDiscount: false,
        preDiscountSubtotal,
        discountType,
        discountValue: 0,
        discountAmount: 0,
        typeLabel: "",
        lineLabel: "",
        detailLine: "",
        currency: cur,
      };
    }

    const storedLabel = String(bill?.discount_label || "").trim();
    const computedTypeLabel =
      discountType === "percent" && discountValue > 0
        ? `${formatCleanNumber(discountValue)}% Discount`
        : `Flat ${cur}${formatCleanNumber(discountValue > 0 ? discountValue : discountAmount)} Discount`;
    const typeLabel = storedLabel || computedTypeLabel;
    const lineLabel =
      discountType === "percent" && discountValue > 0
        ? `Discount (${formatCleanNumber(discountValue)}%)`
        : `Discount (Flat ${cur}${formatCleanNumber(discountValue > 0 ? discountValue : discountAmount)})`;
    const detailLine = `${lineLabel}: -${formatMoney(discountAmount, cur)}`;

    return {
      hasDiscount: true,
      preDiscountSubtotal,
      discountType,
      discountValue,
      discountAmount,
      typeLabel,
      lineLabel,
      detailLine,
      currency: cur,
    };
  }

  function formatPaymentSplitInline(split, currencyOverride) {
    if (!split || typeof split !== "object") return "";
    const cur = currencyOverride ?? state.data?.settings?.currency ?? "₹";
    const parts = [];
    for (const mode of ["Cash", "UPI", "Card"]) {
      const amt = roundMoney(split[mode] || 0);
      if (amt > 0) {
        parts.push(`${mode} ${formatMoney(amt, cur)}`);
      }
    }
    return parts.join(" + ");
  }

  function formatDateTime(isoStr) {
    if (!isoStr) return "";
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return isoStr;
    return d.toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function formatTimeShort(isoStr) {
    if (!isoStr) return "";
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function showError(el, msg) {
    if (!msg) {
      el.textContent = "";
      el.classList.add("hidden");
      return;
    }
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function toast(message, type = "info") {
    const container = $("toast-container");
    const div = document.createElement("div");
    div.className = `toast ${type === "error" ? "toast-error" : type === "success" ? "toast-success" : ""}`;
    div.textContent = message;
    container.appendChild(div);
    setTimeout(() => {
      div.style.opacity = "0";
      div.style.transition = "opacity 0.2s";
      setTimeout(() => div.remove(), 220);
    }, 3200);
  }

  async function api(path, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const headers = {
      Accept: "application/json",
      ...(options.headers || {}),
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (method !== "GET" && state.csrfToken) {
      headers["X-POS-CSRF"] = state.csrfToken;
    }

    const response = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = {};
    }

    if (response.status === 401 && payload.locked && !options.skipAuthRedirect) {
      const reason = payload.status?.lock_reason || "auto_lock";
      enterLockedUI(reason);
      throw new Error(payload.error || "Application is locked.");
    }

    if (response.status === 403 && (payload.blocked_by_host || payload.lan_disabled) && !options.skipAuthRedirect) {
      const reason = payload.lan_disabled ? "lan_disabled" : "blocked";
      enterLockedUI(reason);
      showError($("unlock-error"), payload.error || "Access restricted by Host Laptop.");
      throw new Error(payload.error || "Access restricted by Host Laptop.");
    }

    if (!response.ok) {
      const err = new Error(payload.error || `Request failed (${response.status})`);
      err.status = response.status;
      err.payload = payload;
      throw err;
    }
    return payload;
  }

  // ================= AUTH & AUTO-LOCK =================

  function stopDeviceTimers() {
    if (deviceHeartbeatIntervalId) {
      clearInterval(deviceHeartbeatIntervalId);
      deviceHeartbeatIntervalId = null;
    }
    if (devicesModalRefreshIntervalId) {
      clearInterval(devicesModalRefreshIntervalId);
      devicesModalRefreshIntervalId = null;
    }
  }

  function hideAllModals() {
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
    if (state.editBill) {
      state.editBill.open = false;
      state.editBill.saving = false;
    }
    if (devicesModalRefreshIntervalId) {
      clearInterval(devicesModalRefreshIntervalId);
      devicesModalRefreshIntervalId = null;
    }
    state.renamingDeviceIp = "";
    resetHostShutdownConfirm();
  }

  function clearSensitiveUI() {
    stopDeviceTimers();
    state.unlocked = false;
    state.csrfToken = "";
    state.data = null;
    state.ownerVerified = false;
    state.autoBackup = null;
    state.devicesState = null;
    state.renamingDeviceIp = "";
    state.cart = {};
    state.cartBaselineSent = {};
    state.activeTableId = "";
    state.activeParcelId = "";
    state.editingBillId = "";
    state.editingBillMeta = null;
    state.editBill = {
      open: false,
      saving: false,
      billId: "",
      originalBill: null,
      initialSnapshot: "",
      lines: [],
      paymentMethod: "Cash",
      paymentSplit: { Cash: "", UPI: "", Card: "" },
      cashReceived: "",
      discountType: "fixed",
      discountValue: "0",
      taxRate: 5,
      note: "",
      customerName: "",
      customerPhone: "",
      editReason: "",
      overrideDateTime: false,
      createdAtOverride: "",
      menuProfile: "default",
      menuCategory: "all",
      menuSearch: "",
      dirty: false,
      reopenReceiptOnSave: false,
    };
    syncOrderTypeButtons();
    state.changeTableSourceId = "";
    state.changeTableTargetId = "";
    state.billingCategory = "all";
    state.billingSearch = "";
    if ($("billing-search")) $("billing-search").value = "";
    hideAllModals();
    $("tables-sections-container").innerHTML = "";
    if ($("parcels-panels-container")) $("parcels-panels-container").innerHTML = "";
    $("billing-category-pills").innerHTML = "";
    $("billing-items-grid").innerHTML = "";
    $("order-context-banner").innerHTML = "";
    $("cart-lines").innerHTML = "";
    $("categories-list").innerHTML = "";
    $("menu-items-table-wrap").innerHTML = "";
    $("bills-list-wrap").innerHTML = "";
    $("canceled-bills-list-wrap").innerHTML = "";
    $("kots-list-wrap").innerHTML = "";
    $("rep-payment-breakdown").innerHTML = "";
    $("rep-ordertype-breakdown").innerHTML = "";
    if ($("rep-category-sales-wrap")) $("rep-category-sales-wrap").innerHTML = "";
    if ($("rep-categories-summary-badge")) {
      $("rep-categories-summary-badge").textContent = "0 Categories • 0 Items";
    }
    $("rep-item-sales-wrap").innerHTML = "";
    $("rep-canceled-bills-wrap").innerHTML = "";
    $("receipt-content").innerHTML = "";
    if ($("receipt-discount-summary")) {
      $("receipt-discount-summary").innerHTML = "";
      $("receipt-discount-summary").classList.add("hidden");
    }
    if ($("reports-owner-credential")) $("reports-owner-credential").value = "";
    if ($("owner-backup-credential")) $("owner-backup-credential").value = "";
    $("kot-content").innerHTML = "";
    $("bill-customer-name").value = "";
    if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
    $("bill-note").value = "";
    resetDiscountControls("fixed", 0);
    setTaxRateControl(5);
    setBillBreakdownOpen(false);
    if ($("bill-breakdown-subtotal")) $("bill-breakdown-subtotal").textContent = "₹0.00";
    if ($("bill-subtotal-packing-note")) {
      $("bill-subtotal-packing-note").textContent = "";
      $("bill-subtotal-packing-note").classList.add("hidden");
    }
    $("cash-received-input").value = "";
    $("cash-calc-result").classList.add("hidden");
    state.currentBillTotal = 0;
    state.currentReceiptBill = null;
    state.currentSavedBillsList = [];
    state.receiptNavList = [];
    state.receiptNavIndex = -1;
    state.reportData = null;
    state.reportSection = "all";
    state.collapsedReportCategories.clear();
    if ($("report-section-filter")) {
      $("report-section-filter").innerHTML =
        '<button type="button" class="sec-btn active" data-report-section="all">All Sections</button>';
    }
    state.vaultInfo = null;
    state.runningParcelsCache = null;
    state.savedParcelsTodayCache = null;
    state.selectedMenuItemIds.clear();
  }

  function enterSetupUI() {
    clearSensitiveUI();
    $("app-shell").classList.add("hidden");
    $("unlock-screen").classList.add("hidden");
    $("setup-screen").classList.remove("hidden");
    showError($("setup-error"), "");
    $("setup-password").value = "";
    $("setup-confirm").value = "";
    updatePasswordStrength("");
    setTimeout(() => $("setup-password").focus(), 50);
  }

  function enterLockedUI(reason = "startup") {
    clearSensitiveUI();
    $("app-shell").classList.add("hidden");
    $("setup-screen").classList.add("hidden");
    $("unlock-screen").classList.remove("hidden");
    showError($("unlock-error"), "");
    $("unlock-password").value = "";

    const msgMap = {
      startup: "Locked on startup. Enter your master password to decrypt your local POS vault.",
      manual: "App locked. Enter your master password to unlock.",
      disconnected: "This device was disconnected by the Host Laptop. Enter the master password to reconnect.",
      blocked: "This device has been blocked by the Host Laptop.",
      lan_disabled: "Laptop-Only Mode is active. Wi-Fi device access is paused from the Host Laptop.",
      shutdown: "The POS server on the laptop was shut down. Start it again with Start-POS.bat.",
    };
    $("lock-reason-text").textContent = msgMap[reason] || msgMap.startup;
    setTimeout(() => $("unlock-password").focus(), 50);
  }

  function enterUnlockedUI(data, auth, vaultInfo = null, autoBackup = null) {
    state.unlocked = true;
    state.data = data;
    state.lastDataUpdatedAt = data?.updated_at || "";
    state.csrfToken = auth.csrf_token || "";
    state.isHostLaptop = Boolean(auth.is_host_laptop);
    state.allowLanDevices = auth.allow_lan_devices !== false;
    state.ownerVerified = Boolean(auth.owner_verified);
    state.connectedDevicesCount = Math.max(1, Number(auth.connected_devices_count || 1));
    state.onlineDevicesCount = Math.max(1, Number(auth.online_devices_count || 1));
    state.cart = {};
    state.cartBaselineSent = {};
    state.activeTableId = "";
    state.activeParcelId = "";
    state.editingBillId = "";
    state.editingBillMeta = null;
    state.editBill = {
      open: false,
      saving: false,
      billId: "",
      originalBill: null,
      initialSnapshot: "",
      lines: [],
      paymentMethod: "Cash",
      paymentSplit: { Cash: "", UPI: "", Card: "" },
      cashReceived: "",
      discountType: "fixed",
      discountValue: "0",
      taxRate: 5,
      note: "",
      customerName: "",
      customerPhone: "",
      editReason: "",
      overrideDateTime: false,
      createdAtOverride: "",
      menuProfile: "default",
      menuCategory: "all",
      menuSearch: "",
      dirty: false,
      reopenReceiptOnSave: false,
    };
    syncOrderTypeButtons();
    state.orderType = "Dine-In";
    state.billingSearch = "";
    if ($("billing-search")) $("billing-search").value = "";
    state.billingCategory = getDefaultBillingCategory();
    if (vaultInfo) state.vaultInfo = vaultInfo;
    if (autoBackup) state.autoBackup = autoBackup;

    state.currentLocalDate = getLocalDateISO(0);
    state.reportSection = "all";
    setTaxRateControl(state.data.settings.default_tax_rate);
    applyBillsDatePreset("today", false);
    applyReportPreset("today", false);
    ensureDailyRolloverWatcher();
    renderReportSectionFilter();
    syncOwnerReportsGate();
    renderBackupInfo();
    updateTopbarDeviceIndicators();
    switchView("tables");
    renderAll();

    $("setup-screen").classList.add("hidden");
    $("unlock-screen").classList.add("hidden");
    $("app-shell").classList.remove("hidden");
    ensureFavouriteCategoriesClient();
    startDeviceHeartbeat();
  }

  async function lockAppNow() {
    if (!state.unlocked) return;
    try {
      await api("/api/auth/lock", { method: "POST", body: {}, skipAuthRedirect: true });
    } catch {
      // Enforce locked UI even if network call fails
    }
    enterLockedUI("manual");
  }

  async function bootstrap() {
    try {
      const status = await api("/api/auth/status", { skipAuthRedirect: true });
      if (!status.initialized) {
        enterSetupUI();
      } else if (status.unlocked) {
        const res = await api("/api/state", { skipAuthRedirect: true });
        enterUnlockedUI(res.data, res.auth, res.vault_info || null, res.auto_backup || null);
      } else {
        enterLockedUI(status.lock_reason || "startup");
      }
    } catch (err) {
      enterLockedUI("startup");
      showError($("unlock-error"), err.message || "Could not reach local POS server.");
    }
  }

  // ================= PASSWORD STRENGTH =================

  function updatePasswordStrength(pw) {
    const fill = $("strength-fill");
    const label = $("strength-label");
    if (!pw) {
      fill.style.width = "0%";
      fill.style.backgroundColor = "#e5e7eb";
      label.textContent = "Use at least 8 characters with letters, numbers, and symbols.";
      return;
    }
    let score = 0;
    if (pw.length >= 8) score += 1;
    if (pw.length >= 12) score += 1;
    if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score += 1;
    if (/\d/.test(pw)) score += 1;
    if (/[^A-Za-z0-9]/.test(pw)) score += 1;

    const levels = [
      { w: "20%", c: "#dc2626", t: "Too weak — make it longer (min 8 chars)." },
      { w: "40%", c: "#f59e0b", t: "Fair — add uppercase, numbers, or symbols." },
      { w: "65%", c: "#eab308", t: "Good password." },
      { w: "85%", c: "#10b981", t: "Strong password." },
      { w: "100%", c: "#059669", t: "Very strong master password." },
    ];
    const lvl = levels[Math.min(Math.max(score - 1, 0), levels.length - 1)];
    fill.style.width = lvl.w;
    fill.style.backgroundColor = lvl.c;
    label.textContent = lvl.t;
  }

  // ================= DATA ACCESS HELPERS =================

  function getCategoryMap() {
    const map = {};
    for (const cat of state.data?.categories || []) {
      map[cat.id] = cat;
    }
    return map;
  }

  function getTablesMap() {
    return state.data?.tables || {};
  }

  function getTableSections() {
    const secs = state.data?.table_sections;
    if (Array.isArray(secs) && secs.length > 0) return secs;
    return DEFAULT_TABLE_SECTIONS;
  }

  function normalizeCustomTableIds(raw) {
    const rawList = Array.isArray(raw)
      ? raw
      : typeof raw === "string"
        ? raw.split(/[,;\n]+/)
        : [];
    const out = [];
    const seen = new Set();
    for (const entry of rawList) {
      const tid = String(entry || "").replace(/\s+/g, "").toUpperCase();
      if (!tid || tid.length > 16 || !/^[A-Z0-9][A-Z0-9_-]*$/.test(tid)) continue;
      if (!seen.has(tid)) {
        seen.add(tid);
        out.push(tid);
      }
    }
    return out;
  }

  function getSectionTableIds(sec) {
    const customIds = normalizeCustomTableIds(sec?.table_ids);
    if (customIds.length > 0) return customIds;
    const prefix = String(sec.prefix || sec.id || "").toUpperCase();
    const count = Math.max(1, Number(sec.table_count || 1));
    return Array.from({ length: count }, (_, i) => `${prefix}${i + 1}`);
  }

  function getAllTableIds() {
    const ids = [];
    for (const sec of getTableSections()) {
      ids.push(...getSectionTableIds(sec));
    }
    return ids;
  }

  function formatSectionRange(sec) {
    const customIds = normalizeCustomTableIds(sec?.table_ids);
    if (customIds.length > 0) {
      const parsed = customIds.map((tid) => {
        const m = tid.match(/^(.*?)(\d+)$/);
        return m
          ? { tid, pfx: m[1], num: parseInt(m[2], 10) }
          : { tid, pfx: tid, num: null };
      });
      const parts = [];
      let idx = 0;
      while (idx < parsed.length) {
        if (parsed[idx].num === null) {
          parts.push(parsed[idx].tid);
          idx++;
          continue;
        }
        let endIdx = idx;
        while (
          endIdx + 1 < parsed.length &&
          parsed[endIdx + 1].pfx === parsed[idx].pfx &&
          parsed[endIdx + 1].num !== null &&
          parsed[endIdx + 1].num === parsed[endIdx].num + 1
        ) {
          endIdx++;
        }
        const runLen = endIdx - idx + 1;
        if (runLen >= 3) {
          parts.push(`${parsed[idx].tid}–${parsed[endIdx].tid}`);
        } else {
          for (let k = idx; k <= endIdx; k++) {
            parts.push(parsed[k].tid);
          }
        }
        idx = endIdx + 1;
      }
      return parts.join(", ");
    }
    const prefix = String(sec.prefix || sec.id || "").toUpperCase();
    const count = Math.max(1, Number(sec.table_count || 1));
    return count > 1 ? `${prefix}1–${prefix}${count}` : `${prefix}1`;
  }

  function formatSectionPanelTitle(sec) {
    const rangeStr = formatSectionRange(sec);
    const hasCustomIds = normalizeCustomTableIds(sec?.table_ids).length > 0;
    const nameStr = String(sec?.name || sec?.id || "").trim();
    if (hasCustomIds || nameStr.includes("—")) {
      return `${nameStr} (${rangeStr})`;
    }
    return `${nameStr} — Tables ${rangeStr}`;
  }

  function getTableSectionById(sectionId) {
    const sid = String(sectionId || "").toUpperCase();
    return getTableSections().find((s) => String(s.id || "").toUpperCase() === sid) || null;
  }

  function getMenuCards() {
    const cards = state.data?.menu_cards;
    if (Array.isArray(cards) && cards.length > 0) return cards;
    return DEFAULT_MENU_CARDS;
  }

  function getMenuCardById(cardId) {
    const cid = String(cardId || "default");
    return getMenuCards().find((c) => String(c.id) === cid) || null;
  }

  function getMenuProfileShortLabel(profile) {
    const card = getMenuCardById(profile);
    if (card) {
      if (card.id === "default") return "Standard Menu";
      if (card.id === "a_section") return "A-Section Menu";
      return card.name;
    }
    return profile === "a_section" ? "A-Section Menu" : "Standard Menu";
  }

  function populateMenuProfileSelect(selectEl, selectedValue = "default", opts = {}) {
    if (!selectEl) return;
    const cards = getMenuCards();
    const options = [];
    if (opts.includeAll) {
      const cardNames = cards.map((c) => getMenuProfileShortLabel(c.id)).join(", ");
      options.push(
        `<option value="all" id="${escapeHtml(opts.allId || "")}">All Menu Sections (${escapeHtml(cardNames || "G & Parcel, A Section, Kittu")})</option>`
      );
    }
    for (const c of cards) {
      options.push(`<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`);
    }
    if (opts.includeBoth) {
      options.push(
        `<option value="both" id="${escapeHtml(opts.bothId || "")}">Both Built-in Menus (G &amp; Parcel + A Section)</option>`
      );
    }
    selectEl.innerHTML = options.join("");
    const validVals = new Set(cards.map((c) => String(c.id)));
    if (opts.includeAll) validVals.add("all");
    if (opts.includeBoth) validVals.add("both");
    const fallbackVal = opts.includeAll ? "all" : "default";
    selectEl.value = validVals.has(String(selectedValue)) ? String(selectedValue) : fallbackVal;
  }

  function getActiveTable() {
    if (state.orderType !== "Dine-In" || !state.activeTableId) return null;
    return getTablesMap()[state.activeTableId] || null;
  }

  function isParcelOrderType(orderType) {
    return orderType === "Parcel" || orderType === "Takeaway";
  }

  function normalizeOrderType(orderType) {
    if (orderType === "Dine-In" || orderType === "Delivery") return orderType;
    return "Parcel";
  }

  function extractParcelPackingSummary(lines, currency) {
    const list = Array.isArray(lines) ? lines : [];
    let smallQty = 0;
    let bigQty = 0;
    let packingTotal = 0;
    const foodLines = [];
    for (const l of list) {
      const qty = Number(l.quantity || 0);
      if (qty <= 0) continue;
      const id = String(l.item_id || "");
      const nameLower = String(l.name || "").trim().toLowerCase();
      const lineTotal = Number(
        l.line_total !== undefined && l.line_total !== null
          ? l.line_total
          : roundMoney(Number(l.unit_price || 0) * qty)
      );
      if (id === "pkg_small_parcel" || nameLower === "small parcel") {
        smallQty += qty;
        packingTotal = roundMoney(packingTotal + lineTotal);
      } else if (id === "pkg_big_parcel" || nameLower === "big parcel") {
        bigQty += qty;
        packingTotal = roundMoney(packingTotal + lineTotal);
      } else {
        foodLines.push(l);
      }
    }
    const parts = [];
    if (smallQty > 0) parts.push(`${smallQty}× Small ₹8`);
    if (bigQty > 0) parts.push(`${bigQty}× Big ₹15`);
    return {
      smallQty,
      bigQty,
      packingTotal,
      hasPacking: smallQty > 0 || bigQty > 0,
      label: parts.length ? `${parts.join(" + ")} (${formatMoney(packingTotal, currency)}, 0% GST)` : "",
      foodLines,
    };
  }

  function getRunningParcels() {
    if (Array.isArray(state.runningParcelsCache)) return state.runningParcelsCache;
    const list = state.data?.running_parcels;
    return Array.isArray(list) ? list : [];
  }

  function getActiveParcel() {
    if (!isParcelOrderType(state.orderType) || !state.activeParcelId) return null;
    return getRunningParcels().find((p) => p.id === state.activeParcelId) || null;
  }

  function getTodaySavedParcels() {
    if (Array.isArray(state.savedParcelsTodayCache)) return state.savedParcelsTodayCache;
    const today = getLocalDateISO(0);
    return (state.data?.bills || []).filter(
      (b) => isParcelOrderType(b.order_type || "Parcel") && String(b.created_at || "").slice(0, 10) === today
    );
  }

  async function loadParcelOrders(_status = "all") {
    if (!state.unlocked) return;
    try {
      const res = await api("/api/parcel/orders?status=all");
      if (Array.isArray(res.running)) {
        state.runningParcelsCache = res.running;
        if (state.data) state.data.running_parcels = res.running;
      }
      if (Array.isArray(res.saved)) {
        state.savedParcelsTodayCache = res.saved;
      }
      renderParcelsView();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function quickAddParcelPacking(size) {
    const targetName = size === "big" ? "big parcel" : "small parcel";
    const fallbackId = size === "big" ? "pkg_big_parcel" : "pkg_small_parcel";
    const menuMatch = (state.data?.items || []).find(
      (i) =>
        getItemMenuProfile(i) === "default" &&
        String(i.name || "").trim().toLowerCase() === targetName &&
        i.available !== false
    );
    if (menuMatch) {
      addItemToCart(menuMatch.id);
      return;
    }
    state.cart[fallbackId] = (state.cart[fallbackId] || 0) + 1;
    renderBillingCatalog();
    renderTicket({ scrollToBottom: true });
  }

  function loadTableIntoTicket(tableId) {
    const tbl = getTablesMap()[tableId];
    if (!tbl) return;
    state.orderType = "Dine-In";
    state.activeTableId = tbl.id;
    state.activeParcelId = "";
    state.cart = {};
    state.cartBaselineSent = {};

    if (tbl.order && Array.isArray(tbl.order.lines)) {
      for (const line of tbl.order.lines) {
        const lid = line.item_id;
        state.cart[lid] = Math.min(999, Number(state.cart[lid] || 0) + Number(line.quantity || 0));
        const prevSent = state.cartBaselineSent[lid];
        state.cartBaselineSent[lid] = {
          qty: Math.min(999, Number(prevSent?.qty || 0) + Number(line.kot_sent_qty || 0)),
          name: line.name,
          unit_price: Number(line.unit_price || 0),
          tax_exempt: Boolean(line.tax_exempt),
        };
      }
      $("bill-customer-name").value = tbl.order.customer_name || "";
      if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
      $("bill-note").value = tbl.order.note || "";
      setTaxRateControl(tbl.order.tax_rate ?? state.data.settings.default_tax_rate);
      resetDiscountControls(tbl.order.discount_type || "fixed", Number(tbl.order.discount_value || 0));
    } else {
      $("bill-customer-name").value = "";
      if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
      $("bill-note").value = "";
      setTaxRateControl(state.data.settings.default_tax_rate);
      resetDiscountControls("fixed", 0);
    }

    resetCashCalculator();
    syncOrderTypeButtons();
    renderBillingCatalog();
    renderTicket();
  }

  function loadParcelIntoTicket(parcelId) {
    const parcel = getRunningParcels().find((p) => p.id === parcelId);
    if (!parcel) return;
    state.orderType = "Parcel";
    state.activeTableId = "";
    state.activeParcelId = parcel.id;
    state.cart = {};
    state.cartBaselineSent = {};

    if (Array.isArray(parcel.lines)) {
      for (const line of parcel.lines) {
        const lid = line.item_id;
        state.cart[lid] = Math.min(999, Number(state.cart[lid] || 0) + Number(line.quantity || 0));
        const prevSent = state.cartBaselineSent[lid];
        state.cartBaselineSent[lid] = {
          qty: Math.min(999, Number(prevSent?.qty || 0) + Number(line.kot_sent_qty || 0)),
          name: line.name,
          unit_price: Number(line.unit_price || 0),
          tax_exempt: Boolean(line.tax_exempt),
        };
      }
    }
    $("bill-customer-name").value = parcel.customer_name || "";
    if ($("bill-customer-phone")) $("bill-customer-phone").value = parcel.customer_phone || "";
    $("bill-note").value = parcel.note || "";
    setTaxRateControl(parcel.tax_rate ?? state.data.settings.default_tax_rate);
    resetDiscountControls(parcel.discount_type || "fixed", Number(parcel.discount_value || 0));

    resetCashCalculator();
    syncOrderTypeButtons();
    renderBillingCatalog();
    renderTicket();
  }

  function setOrderType(type, opts = {}) {
    const normalizedType = type === "Takeaway" ? "Parcel" : type;
    state.orderType = normalizedType;
    if (isParcelOrderType(normalizedType) && opts.parcelId) {
      loadParcelIntoTicket(opts.parcelId);
      resetBillingCatalogFilterToDefault();
      renderBillingCatalog();
      return;
    }
    if (type !== "Dine-In") {
      state.activeTableId = "";
      state.activeParcelId = "";
      state.cart = {};
      state.cartBaselineSent = {};
      $("bill-customer-name").value = "";
      if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
      $("bill-note").value = "";
      setTaxRateControl(state.data.settings.default_tax_rate);
      resetDiscountControls("fixed", 0);
    } else if (opts.tableId) {
      loadTableIntoTicket(opts.tableId);
      resetBillingCatalogFilterToDefault();
      renderBillingCatalog();
      return;
    } else if (state.activeTableId) {
      loadTableIntoTicket(state.activeTableId);
      resetBillingCatalogFilterToDefault();
      renderBillingCatalog();
      return;
    } else {
      state.activeParcelId = "";
      state.cart = {};
      state.cartBaselineSent = {};
      $("bill-customer-name").value = "";
      if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
      $("bill-note").value = "";
      setTaxRateControl(state.data.settings.default_tax_rate);
      resetDiscountControls("fixed", 0);
    }
    resetCashCalculator();
    syncOrderTypeButtons();
    resetBillingCatalogFilterToDefault();
    renderBillingCatalog();
    renderTicket();
  }

  function setPaymentMethod(method) {
    const valid = ["Cash", "UPI", "Card", "Other"];
    const next = valid.includes(method) ? method : "Cash";
    state.paymentMethod = next;
    const wrap = $("payment-methods");
    if (wrap) {
      wrap.querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.method === next);
      });
    }
    if (next !== "Cash") {
      resetCashCalculator();
    }
    renderCashCalculator();
  }

  function exitBillEditMode(opts = {}) {
    state.editingBillId = "";
    state.editingBillMeta = null;
    state.editBill = {
      open: false,
      saving: false,
      billId: "",
      originalBill: null,
      initialSnapshot: "",
      lines: [],
      paymentMethod: "Cash",
      paymentSplit: { Cash: "", UPI: "", Card: "" },
      cashReceived: "",
      discountType: "fixed",
      discountValue: "0",
      taxRate: 5,
      note: "",
      customerName: "",
      customerPhone: "",
      editReason: "",
      overrideDateTime: false,
      createdAtOverride: "",
      menuProfile: "default",
      menuCategory: "all",
      menuSearch: "",
      dirty: false,
      reopenReceiptOnSave: false,
    };
    state.activeTableId = "";
    state.activeParcelId = "";
    state.cart = {};
    state.cartBaselineSent = {};
    if ($("bill-customer-name")) $("bill-customer-name").value = "";
    if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
    if ($("bill-note")) $("bill-note").value = "";
    if (state.data?.settings) {
      setTaxRateControl(state.data.settings.default_tax_rate ?? 5);
    }
    resetDiscountControls("fixed", 0);
    setPaymentMethod("Cash");
    resetCashCalculator();
    syncOrderTypeButtons();
    if (opts.render) {
      renderBillingCatalog();
      renderTicket();
    }
  }

  function openBillForEditing(billId) {
    const bill = (state.data?.bills || []).find((b) => b.id === billId);
    if (!bill) {
      toast("Saved bill not found.", "error");
      return;
    }

    const rawType = String(bill.order_type || "Parcel").trim();
    const orderType = rawType === "Takeaway" ? "Parcel" : rawType;
    const tableId = orderType === "Dine-In" ? String(bill.table_id || bill.table_label || "").trim().toUpperCase() : "";

    state.editingBillId = bill.id;
    state.editingBillMeta = {
      id: bill.id,
      bill_number: bill.bill_number,
      token_number: bill.token_number,
      order_type: orderType,
      table_id: tableId,
      table_label: bill.table_label || tableId,
      created_at: bill.created_at,
      edited: Boolean(bill.edited),
      edit_count: Number(bill.edit_count || 0),
    };
    state.orderType = orderType;
    state.activeTableId = tableId;
    state.activeParcelId = "";
    state.cart = {};
    state.cartBaselineSent = {};

    if (Array.isArray(bill.lines)) {
      for (const line of bill.lines) {
        if (!line || !line.item_id) continue;
        const lid = line.item_id;
        const qty = Number(line.quantity || 0);
        if (qty <= 0) continue;
        state.cart[lid] = Math.min(999, Number(state.cart[lid] || 0) + qty);
        const prev = state.cartBaselineSent[lid];
        state.cartBaselineSent[lid] = {
          qty: Math.min(999, Number(prev?.qty || 0) + qty),
          name: line.name,
          unit_price: Number(line.unit_price || 0),
          tax_exempt: isLineTaxExempt(line),
        };
      }
    }

    if ($("bill-customer-name")) $("bill-customer-name").value = bill.customer_name || "";
    if ($("bill-customer-phone")) $("bill-customer-phone").value = bill.customer_phone || "";
    if ($("bill-note")) $("bill-note").value = bill.note || "";
    setTaxRateControl(bill.tax_rate ?? state.data?.settings?.default_tax_rate ?? 5);
    resetDiscountControls(bill.discount_type || "fixed", Number(bill.discount_value || 0));

    const payMethod = bill.payment_method || "Cash";
    setPaymentMethod(payMethod);
    if (payMethod === "Cash" && bill.cash_received !== null && bill.cash_received !== undefined && bill.cash_received !== "") {
      const cashInput = $("cash-received-input");
      if (cashInput) cashInput.value = Number(bill.cash_received).toFixed(2);
    } else {
      resetCashCalculator();
    }

    if (Number(bill.discount_amount || 0) > 0 || Number(bill.discount_value || 0) > 0) {
      setBillBreakdownOpen(true);
    }

    syncOrderTypeButtons();
    switchView("billing");
    renderTicket();
    toast(`Editing Bill #${bill.bill_number}. Save Changes will update it in place.`, "info");
  }

  function syncOrderTypeButtons() {
    const isEditing = Boolean(state.editingBillId);
    $("order-type-selector")
      .querySelectorAll("[data-order-type]")
      .forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.orderType === state.orderType);
        btn.disabled = isEditing;
      });
  }

  // ================= RENDERING =================

  function renderAll() {
    if (!state.data) return;
    const restName = state.data.settings.restaurant_name || "Happi Family Dhaba";
    $("header-restaurant-name").textContent = restName;
    document.title = `${restName} — Local POS`;
    const todayIso = getLocalDateISO(0);
    const todayBillsCount = (state.data.bills || []).filter(
      (b) => getRecordLocalDateISO(b.created_at) === todayIso
    ).length;
    $("bills-count-badge").textContent = String(todayBillsCount);

    const tables = getTablesMap();
    const occupiedCount = getAllTableIds().filter((id) => {
      const st = tables[id]?.status;
      return st === "running" || st === "billed";
    }).length;
    $("active-tables-badge").textContent = String(occupiedCount);

    const activeParcelsBadge = $("active-parcels-badge");
    if (activeParcelsBadge) {
      activeParcelsBadge.textContent = String(getRunningParcels().length);
    }

    renderTablesFloor();
    renderParcelsView();
    renderBillingCatalog();
    renderTicket();
    renderMenuManagement();
    renderBillsAndKots();
  }

  // ---- View 1: Tables Floor (G1-G20, A1-A8 & Rooms) ----

  const quickPrintingTables = new Set();

  function getTableTileSnapshot(tbl) {
    const status = tbl.status || "available";
    const statusLabel =
      status === "running" ? "Running Order" : status === "billed" ? "Billed" : "Available";
    const order = tbl.order;
    const itemCount = order?.lines ? order.lines.reduce((s, l) => s + Number(l.quantity || 0), 0) : 0;
    const kotCount = order?.kot_numbers ? order.kot_numbers.length : 0;
    const totalFormatted = order ? formatMoney(order.total) : "";
    const startedShort = order ? formatTimeShort(order.started_at) : "";
    const hasActiveOrder =
      (status === "running" || status === "billed") && Boolean(order) && itemCount > 0;
    const billNum = order?.bill_number ?? "";
    const isPrinting = quickPrintingTables.has(tbl.id);
    const sig = `${tbl.id}|${tbl.label}|${status}|${itemCount}|${totalFormatted}|${kotCount}|${startedShort}|${hasActiveOrder ? 1 : 0}|${billNum}|${isPrinting ? 1 : 0}`;
    const printTitle = billNum
      ? `Print receipt for Table ${tbl.label} (Bill #${billNum})`
      : `Print receipt for Table ${tbl.label}`;

    const innerHtml = `
      <div class="table-tile-top">
        <span class="table-label">${escapeHtml(tbl.label)}</span>
        <span class="table-status-pill">${statusLabel}</span>
      </div>
      <div class="table-tile-mid">
        ${
          order
            ? status === "billed"
              ? `${itemCount} ${itemCount === 1 ? "item" : "items"} &bull; Awaiting payment`
              : `${itemCount} ${itemCount === 1 ? "item" : "items"} &bull; ${escapeHtml(startedShort)}`
            : "Tap to start order"
        }
      </div>
      <div class="table-tile-foot">
        ${
          order
            ? `<span class="table-amount">${escapeHtml(totalFormatted)}</span>
               ${kotCount > 0 ? `<span class="table-kot-tag">${kotCount} KOT${kotCount > 1 ? "s" : ""}</span>` : ""}`
            : `<span class="muted-text" style="margin:0;">Ready</span>`
        }
      </div>
      ${
        hasActiveOrder
          ? `<div class="table-tile-actions">
               <button
                 type="button"
                 class="table-quick-print-btn"
                 data-quick-print-table="${escapeHtml(tbl.id)}"
                 title="${escapeHtml(printTitle)}"
                 aria-label="${escapeHtml(printTitle)}"
                 ${isPrinting ? "disabled" : ""}
               >
                 <svg class="table-quick-print-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                   <polyline points="6 9 6 2 18 2 18 9"></polyline>
                   <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path>
                   <rect x="6" y="14" width="12" height="8"></rect>
                 </svg>
                 <span>${isPrinting ? "Printing..." : "Print Receipt"}</span>
               </button>
             </div>`
          : ""
      }
    `;
    return { status, sig, innerHtml };
  }

  function bindTableTileQuickPrint(tile) {
    const btn = tile.querySelector("[data-quick-print-table]");
    if (!btn) return;
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      quickPrintTableReceipt(btn.dataset.quickPrintTable);
    });
  }

  function reconcileTableGrid(container, tableIds, tablesMap) {
    const existingById = new Map();
    for (const child of Array.from(container.children)) {
      const tid = child.dataset?.openTable;
      if (tid) existingById.set(tid, child);
    }

    const expectedSet = new Set(tableIds);
    for (const [tid, el] of existingById.entries()) {
      if (!expectedSet.has(tid)) {
        el.remove();
        existingById.delete(tid);
      }
    }

    const needsInitialBuild = existingById.size === 0;
    const frag = needsInitialBuild ? document.createDocumentFragment() : null;

    for (const id of tableIds) {
      const tbl = tablesMap[id] || { id, label: id, status: "available", order: null };
      const { status, sig, innerHtml } = getTableTileSnapshot(tbl);
      let tile = existingById.get(id);

      if (!tile) {
        tile = document.createElement("div");
        tile.setAttribute("role", "button");
        tile.tabIndex = 0;
        tile.dataset.openTable = tbl.id;
        tile.className = `table-tile status-${status}`;
        tile.dataset.tileSig = sig;
        tile.innerHTML = innerHtml;
        bindTableTileQuickPrint(tile);
        if (frag) frag.appendChild(tile);
        else container.appendChild(tile);
      } else if (tile.dataset.tileSig !== sig) {
        tile.className = `table-tile status-${status}`;
        tile.dataset.tileSig = sig;
        tile.innerHTML = innerHtml;
        bindTableTileQuickPrint(tile);
      }
    }

    if (frag) {
      container.appendChild(frag);
    }
  }

  function renderTablesFloor() {
    const tables = getTablesMap();
    const sections = getTableSections();

    // Reset filter to "all" if the selected custom section was deleted
    if (
      state.tableSectionFilter !== "all" &&
      !sections.some((s) => String(s.id) === String(state.tableSectionFilter))
    ) {
      state.tableSectionFilter = "all";
    }

    let avail = 0;
    let running = 0;
    let billed = 0;
    let totalTables = 0;

    const sectionStats = sections.map((sec) => {
      const ids = getSectionTableIds(sec);
      totalTables += ids.length;
      let sAvail = 0, sRun = 0, sBill = 0;
      for (const id of ids) {
        const st = tables[id]?.status || "available";
        if (st === "running") { running++; sRun++; }
        else if (st === "billed") { billed++; sBill++; }
        else { avail++; sAvail++; }
      }
      return { sec, ids, sAvail, sRun, sBill };
    });

    $("count-available").textContent = String(avail);
    $("count-running").textContent = String(running);
    $("count-billed").textContent = String(billed);

    // Reconcile section filter tabs in-place without flashing
    const switcher = $("table-section-switcher");
    const tabSig = [
      `all:${totalTables}:${state.tableSectionFilter === "all"}`,
      ...sections.map(
        (s) => `${s.id}:${s.name}:${formatSectionRange(s)}:${String(state.tableSectionFilter) === String(s.id)}`
      ),
    ].join("|");
    if (switcher.dataset.tabsSig !== tabSig) {
      switcher.dataset.tabsSig = tabSig;
      switcher.innerHTML = [
        `<button type="button" class="sec-btn ${state.tableSectionFilter === "all" ? "active" : ""}" data-section="all">All Sections (${totalTables})</button>`,
        ...sections.map((s) => {
          const isActive = String(state.tableSectionFilter) === String(s.id);
          const hasCustomIds = normalizeCustomTableIds(s?.table_ids).length > 0;
          const tabLabel = hasCustomIds
            ? `${s.name} (${getSectionTableIds(s).length})`
            : `${s.name}: ${formatSectionRange(s)}`;
          const tabTitle = formatSectionPanelTitle(s);
          return `<button type="button" class="sec-btn ${isActive ? "active" : ""}" data-section="${escapeHtml(s.id)}" title="${escapeHtml(tabTitle)}">${escapeHtml(tabLabel)}</button>`;
        }),
      ].join("");
    }

    // Reconcile section panels in-place (preserving existing DOM nodes & grids)
    const container = $("tables-sections-container");
    const existingPanels = new Map();
    for (const child of Array.from(container.children)) {
      const sid = child.dataset?.sectionPanel;
      if (sid) existingPanels.set(sid, child);
    }

    const activeIds = new Set(sections.map((s) => String(s.id)));
    for (const [sid, el] of existingPanels.entries()) {
      if (!activeIds.has(sid)) {
        el.remove();
        existingPanels.delete(sid);
      }
    }

    for (let idx = 0; idx < sectionStats.length; idx++) {
      const { sec, ids, sAvail, sRun, sBill } = sectionStats[idx];
      const sid = String(sec.id);
      let panel = existingPanels.get(sid);
      const secProfile = sec.menu_profile || "default";
      const isNonDefaultMenu = secProfile !== "default";
      const menuLabel = getMenuProfileShortLabel(secProfile);
      const titleText = formatSectionPanelTitle(sec);
      const summaryText = `${sAvail} Available • ${sRun} Running Order • ${sBill} Billed`;
      const countText = `${ids.length} ${ids.length === 1 ? "Table" : "Tables"}`;

      if (!panel) {
        panel = document.createElement("div");
        panel.className = "panel table-section-panel";
        panel.dataset.sectionPanel = sid;
        panel.innerHTML = `
          <div class="panel-header">
            <div>
              <h2 class="sec-panel-title"></h2>
              <p class="muted-text sec-panel-summary"></p>
            </div>
            <div class="section-header-right">
              <span class="section-tag sec-panel-menu-tag"></span>
              <span class="section-tag sec-panel-count-tag"></span>
              <button type="button" class="btn btn-ghost btn-sm" data-edit-section="${escapeHtml(sid)}">Edit</button>
              ${sec.is_default ? "" : `<button type="button" class="btn btn-danger-outline btn-sm" data-delete-section="${escapeHtml(sid)}">Delete</button>`}
            </div>
          </div>
          <div class="tables-grid"></div>
        `;
      }
      if (container.children[idx] !== panel) {
        container.insertBefore(panel, container.children[idx] || null);
      }

      const shouldHide =
        state.tableSectionFilter !== "all" && String(state.tableSectionFilter) !== sid;
      panel.classList.toggle("hidden", shouldHide);

      const titleEl = panel.querySelector(".sec-panel-title");
      if (titleEl && titleEl.textContent !== titleText) titleEl.textContent = titleText;

      const summaryEl = panel.querySelector(".sec-panel-summary");
      if (summaryEl && summaryEl.textContent !== summaryText) summaryEl.textContent = summaryText;

      const menuTagEl = panel.querySelector(".sec-panel-menu-tag");
      if (menuTagEl) {
        if (menuTagEl.textContent !== menuLabel) menuTagEl.textContent = menuLabel;
        menuTagEl.classList.toggle("section-tag-a", isNonDefaultMenu);
      }

      const countTagEl = panel.querySelector(".sec-panel-count-tag");
      if (countTagEl && countTagEl.textContent !== countText) countTagEl.textContent = countText;

      const gridEl = panel.querySelector(".tables-grid");
      if (gridEl) {
        reconcileTableGrid(gridEl, ids, tables);
      }
    }
  }

  // ---- View 1B: Parcels (Running & Today's Saved Parcels) ----

  function renderParcelsView() {
    const container = $("parcels-panels-container");
    if (!container) return;

    const activeParcels = getRunningParcels();
    const todaySavedParcels = getTodaySavedParcels();
    const activeCount = activeParcels.length;
    const runningOnlyCount = activeParcels.filter((p) => p.status !== "billed").length;
    const billedCount = activeParcels.filter((p) => p.status === "billed").length;
    const savedCount = todaySavedParcels.length;
    const allCount = activeCount + savedCount;

    if ($("parcel-tab-running-count")) $("parcel-tab-running-count").textContent = String(activeCount);
    if ($("parcel-tab-saved-count")) $("parcel-tab-saved-count").textContent = String(savedCount);
    if ($("parcel-tab-all-count")) $("parcel-tab-all-count").textContent = String(allCount);
    if ($("parcel-legend-running")) $("parcel-legend-running").textContent = String(runningOnlyCount);
    if ($("parcel-legend-billed")) $("parcel-legend-billed").textContent = String(billedCount);
    if ($("parcel-legend-saved")) $("parcel-legend-saved").textContent = String(savedCount);
    if ($("active-parcels-badge")) $("active-parcels-badge").textContent = String(activeCount);

    const switcher = $("parcel-status-switcher");
    if (switcher) {
      switcher.querySelectorAll("[data-parcel-tab]").forEach((btn) => {
        const isActive = btn.dataset.parcelTab === state.parcelStatusFilter;
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
      });
    }

    const showRunning = state.parcelStatusFilter === "running" || state.parcelStatusFilter === "all";
    const showSaved = state.parcelStatusFilter === "saved" || state.parcelStatusFilter === "all";
    const panels = [];
    const defaultCur = state.data?.settings?.currency || "₹";

    if (showRunning) {
      let bodyHtml = "";
      if (activeParcels.length === 0) {
        bodyHtml = `
          <div class="empty-state parcels-empty">
            <h3>No running parcel orders</h3>
            <p>Start a new parcel order and print a KOT or Receipt to track it here until payment is settled.</p>
            <div class="empty-actions">
              <button type="button" class="btn btn-primary" data-action="new-parcel">+ New Parcel Order</button>
            </div>
          </div>
        `;
      } else {
        const cardsHtml = activeParcels
          .map((p) => {
            const isBilled = p.status === "billed";
            const tileStatusClass = isBilled ? "status-billed" : "status-running";
            const statusPillLabel = isBilled ? "BILLED" : "Running";
            const lines = Array.isArray(p.lines) ? p.lines : [];
            const itemCount = lines.reduce((sum, l) => sum + Number(l.quantity || 0), 0);
            const kotCount = Array.isArray(p.kot_numbers) ? p.kot_numbers.length : 0;
            const timeShort = formatTimeShort(isBilled ? (p.billed_at || p.updated_at || p.started_at) : (p.started_at || p.updated_at));
            const totalFormatted = formatMoney(p.total, defaultCur);
            const tokLabel = p.token_number ? `Token #${p.token_number}` : "Parcel";
            const packing = extractParcelPackingSummary(lines, defaultCur);
            const displayLines = packing.foodLines.length > 0 ? packing.foodLines : lines;
            const itemsPreview = displayLines.map((l) => `${l.quantity}× ${l.name}`).join(", ");
            const customerPart = [p.customer_name, p.customer_phone]
              .map((v) => String(v || "").trim())
              .filter(Boolean)
              .join(" • ");
            const billRefHtml = p.bill_number
              ? `<span class="parcel-bill-ref">Bill #${escapeHtml(p.bill_number)}</span>`
              : "";
            return `
              <button type="button" class="table-tile parcel-tile ${tileStatusClass}" data-open-parcel="${escapeHtml(p.id)}">
                <div class="table-tile-top">
                  <span class="table-label parcel-token-label">${escapeHtml(tokLabel)}</span>
                  <span class="table-status-pill">${statusPillLabel}</span>
                </div>
                <div class="table-tile-mid">
                  <div>${
                    isBilled
                      ? `${itemCount} ${itemCount === 1 ? "item" : "items"} &bull; Awaiting payment`
                      : `${itemCount} ${itemCount === 1 ? "item" : "items"} &bull; ${escapeHtml(timeShort || "Open")}`
                  }</div>
                  ${
                    isBilled && (billRefHtml || timeShort)
                      ? `<div class="parcel-saved-meta">${billRefHtml}${timeShort ? `<span class="parcel-time-ref">&bull; ${escapeHtml(timeShort)}</span>` : ""}</div>`
                      : ""
                  }
                  ${customerPart ? `<div class="parcel-card-customer">${escapeHtml(customerPart)}</div>` : ""}
                  ${itemsPreview ? `<div class="parcel-card-items" title="${escapeHtml(itemsPreview)}">${escapeHtml(itemsPreview)}</div>` : ""}
                  ${packing.hasPacking ? `<div class="parcel-card-detail parcel-pack-line">Packing: ${escapeHtml(packing.label)}</div>` : ""}
                </div>
                <div class="table-tile-foot">
                  <span class="table-amount">${escapeHtml(totalFormatted)}</span>
                  ${
                    kotCount > 0
                      ? `<span class="table-kot-tag">${kotCount} KOT${kotCount > 1 ? "s" : ""}</span>`
                      : `<span class="table-kot-tag">${isBilled ? "0 KOTs" : "Open"}</span>`
                  }
                </div>
              </button>
            `;
          })
          .join("");
        bodyHtml = `<div class="tables-grid parcels-grid">${cardsHtml}</div>`;
      }

      panels.push(`
        <div class="panel table-section-panel">
          <div class="panel-header">
            <div>
              <h2>Running Parcels &mdash; Active Orders</h2>
              <p class="muted-text">${runningOnlyCount} Running &bull; ${billedCount} Billed (Awaiting Payment) &bull; Tap any parcel to edit, print receipt, or complete payment</p>
            </div>
            <div class="section-header-right">
              <span class="section-tag section-tag-running">${runningOnlyCount} Running</span>
              ${billedCount > 0 ? `<span class="section-tag section-tag-danger">${billedCount} Billed</span>` : ""}
            </div>
          </div>
          ${bodyHtml}
        </div>
      `);
    }

    if (showSaved) {
      let bodyHtml = "";
      if (todaySavedParcels.length === 0) {
        bodyHtml = `
          <div class="empty-state parcels-empty">
            <h3>No saved parcel bills today</h3>
            <p>Completed parcel bills for today will appear here with full details for quick review and receipt reprinting.</p>
          </div>
        `;
      } else {
        const cardsHtml = todaySavedParcels
          .map((b) => {
            const cur = b.currency || defaultCur;
            const lines = Array.isArray(b.lines) ? b.lines : [];
            const itemCount = lines.reduce((sum, l) => sum + Number(l.quantity || 0), 0);
            const kotCount = Array.isArray(b.kot_numbers) ? b.kot_numbers.length : 0;
            const completedFull = formatDateTime(b.created_at);
            const totalFormatted = formatMoney(b.total, cur);
            const tokNum =
              b.token_number !== undefined && b.token_number !== null && b.token_number !== ""
                ? b.token_number
                : b.bill_number;
            const tokLabel = `Token #${tokNum}`;
            const payMode = b.payment_method || "Cash";
            const packing = extractParcelPackingSummary(lines, cur);
            const displayLines = packing.foodLines.length > 0 ? packing.foodLines : lines;
            const itemsPreview = displayLines.map((l) => `${l.quantity}× ${l.name}`).join(", ");
            const discInfo = getBillDiscountInfo(b, cur);
            const taxAmt = roundMoney(b.tax_amount || 0);
            const taxRateNum = Number(b.tax_rate || 0);
            const taxDescParts = [];
            if (discInfo.hasDiscount) {
              taxDescParts.push(discInfo.detailLine);
            }
            if (taxRateNum > 0 || taxAmt > 0) {
              taxDescParts.push(`GST (${formatRateLabel(taxRateNum)}%): ${formatMoney(taxAmt, cur)}`);
            } else {
              taxDescParts.push("GST: 0%");
            }
            const customerPart = [b.customer_name, b.customer_phone]
              .map((v) => String(v || "").trim())
              .filter(Boolean)
              .join(" • ");
            return `
              <button type="button" class="table-tile parcel-tile status-saved" data-view-saved-parcel="${escapeHtml(b.id)}">
                <div class="table-tile-top">
                  <span class="table-label parcel-token-label">${escapeHtml(tokLabel)}</span>
                  <span class="table-status-pill">Saved</span>
                </div>
                <div class="table-tile-mid">
                  <div class="parcel-saved-meta" style="margin-top:0;">
                    <span class="parcel-bill-ref">Bill #${escapeHtml(b.bill_number)}</span>
                    <span class="parcel-time-ref">&bull; ${escapeHtml(completedFull)}</span>
                  </div>
                  ${customerPart ? `<div class="parcel-card-customer">${escapeHtml(customerPart)}</div>` : ""}
                  <div class="parcel-card-items" title="${escapeHtml(itemsPreview)}">${itemCount} ${itemCount === 1 ? "item" : "items"}: ${escapeHtml(itemsPreview || "—")}</div>
                  <div class="parcel-card-detail parcel-pack-line">Packing: ${escapeHtml(packing.hasPacking ? packing.label : `${cur}0.00 (None)`)}</div>
                  <div class="parcel-card-detail parcel-tax-line">${escapeHtml(taxDescParts.join(" • "))}</div>
                  <div class="parcel-saved-meta">
                    <span class="parcel-pay-chip">${escapeHtml(payMode)}</span>
                    ${kotCount > 0 ? `<span class="parcel-kot-mini">${kotCount} KOT${kotCount > 1 ? "s" : ""}</span>` : ""}
                  </div>
                </div>
                <div class="table-tile-foot">
                  <span class="table-amount">${escapeHtml(totalFormatted)}</span>
                  <span class="table-kot-tag parcel-reprint-tag">Reprint Receipt</span>
                </div>
              </button>
            `;
          })
          .join("");
        bodyHtml = `<div class="tables-grid parcels-grid">${cardsHtml}</div>`;
      }

      panels.push(`
        <div class="panel table-section-panel">
          <div class="panel-header">
            <div>
              <h2>Saved Parcels &mdash; Today</h2>
              <p class="muted-text">${savedCount} saved today (Bill # resets daily from #1) &bull; Tap any card to view full itemized bill &amp; reprint receipt</p>
            </div>
            <div class="section-header-right">
              <span class="section-tag section-tag-saved">${savedCount} Saved Today</span>
            </div>
          </div>
          ${bodyHtml}
        </div>
      `);
    }

    container.innerHTML = panels.join("");
  }

  // ---- View 2: Quick Billing & Order Entry ----

  function getItemMenuProfile(obj) {
    const raw = String(obj?.menu_profile ?? "").trim();
    return raw || "default";
  }

  function getActiveBillingMenuProfile() {
    if (state.orderType !== "Dine-In" || !state.activeTableId) return "default";
    const tbl = getActiveTable();
    if (tbl) {
      const sec = getTableSectionById(tbl.section);
      if (sec && sec.menu_profile) return sec.menu_profile;
      if (tbl.menu_profile) return tbl.menu_profile;
    }
    const activeIdUp = typeof state.activeTableId === "string" ? state.activeTableId.toUpperCase() : "";
    return activeIdUp.startsWith("A") || activeIdUp.startsWith("R-")
      ? "a_section"
      : "default";
  }

  function isACSectionActive() {
    return getActiveBillingMenuProfile() !== "default";
  }

  function getMenuProfileLabel(profile) {
    const card = getMenuCardById(profile);
    if (card) return card.name;
    return profile === "a_section"
      ? "A-Section Menu (Tables A1–A8)"
      : "Default Menu (G-Tables & Parcel)";
  }

  function isItemVisibleInCurrentSection(item, activeCatMap = null) {
    const activeProfile = getActiveBillingMenuProfile();
    const hasPrice = item.price !== null && item.price !== undefined;
    if (!hasPrice) return false;
    if (getItemMenuProfile(item) === activeProfile) return true;
    if (activeCatMap) {
      const rawCid = String(item?.category_id ?? "").trim();
      if (rawCid && activeCatMap[rawCid]) return true;
    }
    return false;
  }

  function getEffectiveItemPrice(item) {
    return Number(item.price || 0);
  }

  function compareAlphaByName(a, b) {
    return String(a?.name || "")
      .trim()
      .localeCompare(String(b?.name || "").trim(), undefined, { sensitivity: "base" });
  }

  function cleanCategoryNameInput(name) {
    return String(name ?? "")
      .replace(/[\u00A0\u200B-\u200D\uFEFF]/g, " ")
      .trim()
      .replace(/\s+/g, " ");
  }

  function normalizeCategoryNameKey(name) {
    return cleanCategoryNameInput(name)
      .replace(/[\u2019\u2018`\u00B4]/g, "'")
      .replace(/[\u2013\u2014]/g, "-")
      .toLowerCase();
  }

  function normalizeCategoryLooseKey(name) {
    return normalizeCategoryNameKey(name).replace(/\s*-\s*/g, " ").trim();
  }

  function isFavouriteCategory(cat) {
    const normalized = cleanCategoryNameInput(cat?.name || "")
      .replace(/^[^a-zA-Z0-9]+/, "")
      .trim()
      .toLowerCase();
    return (
      normalized === "favourite" ||
      normalized === "favourites" ||
      normalized === "favorite" ||
      normalized === "favorites"
    );
  }

  function normalizeItemNameKey(name) {
    return String(name || "")
      .replace(/[\u00A0\u200B-\u200D\uFEFF]/g, " ")
      .replace(/[\u2019\u2018]/g, "'")
      .replace(/[\u2013\u2014]/g, "-")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
  }

  function isItemFavourite(item, favCatIds = null) {
    if (!item) return false;
    if (
      item.is_favourite === true ||
      item.favourite === true ||
      item.is_favorite === true ||
      item.favorite === true
    ) {
      return true;
    }
    const rawCid = String(item.category_id ?? "").trim();
    if (!rawCid) return false;
    if (favCatIds && favCatIds.has(rawCid)) return true;
    const catObj = (state.data?.categories || []).find((c) => String(c.id).trim() === rawCid);
    return Boolean(catObj && isFavouriteCategory(catObj));
  }

  function getMainCategoryForItem(item, catMap, catByLowerName, allCatById, catByLooseName = null) {
    const resolved = resolveItemCategory(item, catMap, catByLowerName, allCatById, catByLooseName);
    if (!resolved || isFavouriteCategory(resolved)) return null;
    return resolved;
  }

  function getBillingCategoriesForProfile(activeProfile = getActiveBillingMenuProfile()) {
    const targetProfile = String(activeProfile || "default").trim() || "default";
    const raw = (state.data?.categories || []).filter(
      (c) => getItemMenuProfile(c) === targetProfile
    );
    // Deduplicate any accidental case/whitespace duplicates within the same profile while keeping all 0-item categories
    const deduped = [];
    const seenKeys = new Set();
    for (const cat of raw) {
      const key = isFavouriteCategory(cat)
        ? "__favourite__"
        : normalizeCategoryNameKey(cat?.name) || String(cat?.id ?? "").trim();
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      deduped.push(cat);
    }
    const favs = deduped.filter(isFavouriteCategory).sort(compareAlphaByName);
    const others = deduped.filter((c) => !isFavouriteCategory(c)).sort(compareAlphaByName);
    return [...favs, ...others];
  }

  function getDefaultBillingCategory(categories = null) {
    const cats = Array.isArray(categories) ? categories : getBillingCategoriesForProfile();
    const favCat = cats.find(isFavouriteCategory);
    return favCat ? String(favCat.id).trim() : "all";
  }

  function resetBillingCatalogFilterToDefault() {
    state.billingSearch = "";
    const searchEl = $("billing-search");
    if (searchEl) searchEl.value = "";
    state.billingCategory = getDefaultBillingCategory();
  }

  let ensureFavInFlight = null;

  async function ensureFavouriteCategoriesClient() {
    if (!state.unlocked || !state.data) return;
    if (ensureFavInFlight) return ensureFavInFlight;

    const profiles = [];
    const seen = new Set();
    for (const card of getMenuCards()) {
      const cid = String(card?.id || "").trim();
      if (cid && !seen.has(cid)) {
        seen.add(cid);
        profiles.push(cid);
      }
    }
    for (const sec of getTableSections()) {
      const mp = String(sec?.menu_profile || "default").trim() || "default";
      if (!seen.has(mp)) {
        seen.add(mp);
        profiles.push(mp);
      }
    }
    for (const req of ["default", "a_section"]) {
      if (!seen.has(req)) {
        seen.add(req);
        profiles.push(req);
      }
    }

    const cats = state.data.categories || [];
    const missingProfiles = profiles.filter(
      (profileId) =>
        !cats.some(
          (c) => getItemMenuProfile(c) === profileId && isFavouriteCategory(c)
        )
    );
    if (missingProfiles.length === 0) return;

    ensureFavInFlight = (async () => {
      let createdAny = false;
      for (const profileId of missingProfiles) {
        try {
          await api("/api/categories", {
            method: "POST",
            body: {
              name: "Favourite",
              color: "#d97706",
              menu_profile: profileId,
            },
          });
          createdAny = true;
        } catch (err) {
          if (err && err.status !== 409) {
            // Ignore non-conflict failures (e.g. if session locked)
          }
        }
      }
      if (createdAny && state.unlocked) {
        await refreshState();
        if (state.billingCategory === "all") {
          state.billingCategory = getDefaultBillingCategory();
          renderBillingCatalog();
        }
      }
    })().finally(() => {
      ensureFavInFlight = null;
    });

    return ensureFavInFlight;
  }

  function buildCategoryLookup(categories) {
    const allCatById = {};
    for (const c of state.data?.categories || []) {
      if (c && c.id !== undefined && c.id !== null) {
        allCatById[String(c.id).trim()] = c;
      }
    }
    const catMap = {};
    const catByLowerName = {};
    const catByLooseName = {};
    for (const cat of categories) {
      const cid = String(cat?.id ?? "").trim();
      if (cid) catMap[cid] = cat;
      const cname = normalizeCategoryNameKey(cat?.name);
      if (cname && !catByLowerName[cname]) {
        catByLowerName[cname] = cat;
      }
      const looseName = normalizeCategoryLooseKey(cat?.name);
      if (looseName && !catByLooseName[looseName]) {
        catByLooseName[looseName] = cat;
      }
    }
    return { catMap, catByLowerName, catByLooseName, allCatById };
  }

  function resolveItemCategory(item, catMap, catByLowerName, allCatById, catByLooseName = null) {
    const lookupByName = (rawText) => {
      const norm = normalizeCategoryNameKey(rawText);
      if (norm && catByLowerName[norm]) return catByLowerName[norm];
      if (catByLooseName) {
        const loose = normalizeCategoryLooseKey(rawText);
        if (loose && catByLooseName[loose]) return catByLooseName[loose];
      }
      return null;
    };

    const rawCid = String(item?.category_id ?? "").trim();
    if (rawCid) {
      if (catMap[rawCid]) return catMap[rawCid];
      const byNameDirect = lookupByName(rawCid);
      if (byNameDirect) return byNameDirect;
      const foreignCat = allCatById[rawCid];
      if (foreignCat) {
        const byForeignName = lookupByName(foreignCat.name);
        if (byForeignName) return byForeignName;
      }
    }
    const rawCatName = String(item?.category_name ?? item?.category ?? "").trim();
    if (rawCatName) {
      const byHint = lookupByName(rawCatName);
      if (byHint) return byHint;
    }
    return null;
  }

  function itemMatchesCategory(item, targetCat, catMap, catByLowerName, allCatById, catByLooseName = null) {
    if (!targetCat) return false;
    const targetId = String(targetCat.id ?? "").trim();
    const targetName = normalizeCategoryNameKey(targetCat.name);
    const targetLoose = normalizeCategoryLooseKey(targetCat.name);
    if (isFavouriteCategory(targetCat)) {
      if (isItemFavourite(item)) return true;
      const resolvedFav = resolveItemCategory(item, catMap, catByLowerName, allCatById, catByLooseName);
      if (resolvedFav && String(resolvedFav.id ?? "").trim() === targetId) {
        return true;
      }
      return false;
    }
    const resolved = getMainCategoryForItem(item, catMap, catByLowerName, allCatById, catByLooseName);
    if (resolved && String(resolved.id ?? "").trim() === targetId) {
      return true;
    }
    if (Array.isArray(item?.category_ids)) {
      const matched = item.category_ids.some((cid) => {
        const s = String(cid ?? "").trim();
        if (!s) return false;
        if (s === targetId) return true;
        if (targetName && normalizeCategoryNameKey(s) === targetName) return true;
        if (targetLoose && normalizeCategoryLooseKey(s) === targetLoose) return true;
        const fc = allCatById[s];
        return Boolean(
          fc &&
            (normalizeCategoryNameKey(fc.name) === targetName ||
              (targetLoose && normalizeCategoryLooseKey(fc.name) === targetLoose))
        );
      });
      if (matched) return true;
    }
    return false;
  }

  function renderBillingCatalog() {
    const activeProfile = getActiveBillingMenuProfile();
    const inAC = activeProfile === "a_section";
    const categories = getBillingCategoriesForProfile(activeProfile);
    const { catMap, catByLowerName, catByLooseName, allCatById } = buildCategoryLookup(categories);
    const items = (state.data.items || [])
      .filter((item) => isItemVisibleInCurrentSection(item, catMap))
      .sort(compareAlphaByName);

    const activeCatKey = String(state.billingCategory || "").trim();
    if (
      activeCatKey !== "all" &&
      activeCatKey !== "__uncat__" &&
      !catMap[activeCatKey]
    ) {
      const byNameMatch =
        catByLowerName[normalizeCategoryNameKey(activeCatKey)] ||
        catByLooseName[normalizeCategoryLooseKey(activeCatKey)] ||
        null;
      if (byNameMatch) {
        state.billingCategory = String(byNameMatch.id).trim();
      } else {
        state.billingCategory = getDefaultBillingCategory(categories);
      }
    } else if (activeCatKey) {
      state.billingCategory = activeCatKey;
    }

    const favCategories = categories.filter(isFavouriteCategory);
    const otherCategories = categories.filter((c) => !isFavouriteCategory(c));
    const favCatIds = new Set(favCategories.map((c) => String(c.id).trim()));

    const renderCategoryPill = (cat) => {
      const cid = String(cat.id).trim();
      const count = items.filter((i) =>
        itemMatchesCategory(i, cat, catMap, catByLowerName, allCatById, catByLooseName)
      ).length;
      return `<button type="button" class="cat-pill ${state.billingCategory === cid ? "active" : ""}" data-cat="${escapeHtml(cid)}">
        <span class="cat-pill-left">
          <span class="cat-dot" style="background:${escapeHtml(cat.color)}"></span>
          <span class="cat-pill-name">${escapeHtml(cat.name)}</span>
        </span>
        <span class="cat-pill-count">${count}</span>
      </button>`;
    };

    const allItemsPill = `<button type="button" class="cat-pill ${state.billingCategory === "all" ? "active" : ""}" data-cat="all">
      <span class="cat-pill-left">
        <span class="cat-dot" style="background:${inAC ? "#7c3aed" : "#d97706"}"></span>
        <span class="cat-pill-name">All Items</span>
      </span>
      <span class="cat-pill-count">${items.length}</span>
    </button>`;

    const pillsEl = $("billing-category-pills");
    const pills = [
      ...favCategories.map(renderCategoryPill),
      allItemsPill,
      ...otherCategories.map(renderCategoryPill),
    ];
    const uncatCount = items.filter(
      (i) => !getMainCategoryForItem(i, catMap, catByLowerName, allCatById, catByLooseName) && !isItemFavourite(i, favCatIds)
    ).length;
    if (uncatCount > 0 && categories.length > 0) {
      pills.push(
        `<button type="button" class="cat-pill ${state.billingCategory === "__uncat__" ? "active" : ""}" data-cat="__uncat__">
          <span class="cat-pill-left">
            <span class="cat-dot" style="background:#6b7280"></span>
            <span class="cat-pill-name">Uncategorized</span>
          </span>
          <span class="cat-pill-count">${uncatCount}</span>
        </button>`
      );
    }
    pillsEl.innerHTML = pills.join("");

    const gridEl = $("billing-items-grid");
    if (items.length === 0) {
      if (inAC) {
        gridEl.innerHTML = `
          <div class="empty-state" style="grid-column: 1 / -1;">
            <h3>A-Section Menu (${escapeHtml(state.activeTableId)}) is empty</h3>
            <p>Add dishes to the <strong>A-Section Menu (Tables A1–A8)</strong> in Menu Management to start billing for A-Section tables.</p>
            <div class="empty-actions">
              <button type="button" class="btn btn-primary" data-action="go-menu">Open A-Section Menu</button>
            </div>
          </div>
        `;
      } else {
        gridEl.innerHTML = `
          <div class="empty-state" style="grid-column: 1 / -1;">
            <h3>Your menu is empty</h3>
            <p>Add your restaurant categories and food items in Menu Management to start billing.</p>
            <div class="empty-actions">
              <button type="button" class="btn btn-primary" data-action="go-menu">Open Menu Management</button>
            </div>
          </div>
        `;
      }
      return;
    }

    const selectedCat =
      state.billingCategory !== "all" && state.billingCategory !== "__uncat__"
        ? catMap[state.billingCategory] || null
        : null;
    const q = state.billingSearch.trim().toLowerCase();
    const filtered = items
      .filter((item) => {
        if (state.billingCategory === "__uncat__") {
          if (getMainCategoryForItem(item, catMap, catByLowerName, allCatById, catByLooseName) || isItemFavourite(item, favCatIds)) {
            return false;
          }
        } else if (state.billingCategory !== "all") {
          if (!itemMatchesCategory(item, selectedCat, catMap, catByLowerName, allCatById, catByLooseName)) {
            return false;
          }
        }
        if (q) {
          const hay = `${item.name} ${item.description || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort(compareAlphaByName);

    if (filtered.length === 0) {
      if (!q && selectedCat) {
        const isFavEmpty = isFavouriteCategory(selectedCat);
        gridEl.innerHTML = `
          <div class="empty-state" style="grid-column: 1 / -1;">
            <h3>No items in ${escapeHtml(selectedCat.name)} yet</h3>
            <p>${
              isFavEmpty
                ? `Click the <strong>&#9733; Star</strong> on items in <strong>Menu Management</strong>, or click <strong>+ Add Item</strong> with <strong>Show in Favourite</strong> checked.`
                : `Assign items to <strong>${escapeHtml(selectedCat.name)}</strong> in Menu settings or click <strong>+ Add Item</strong> to add one now.`
            }</p>
            <div class="empty-actions">
              <button type="button" class="btn btn-primary" data-action="quick-add-in-cat">+ Add Item to ${escapeHtml(selectedCat.name)}</button>
            </div>
          </div>
        `;
      } else {
        gridEl.innerHTML = `
          <div class="empty-state" style="grid-column: 1 / -1;">
            <h3>No matching items</h3>
            <p>Try clearing your search or switching category.</p>
          </div>
        `;
      }
      return;
    }

    const isTableActive = state.orderType === "Dine-In" && Boolean(state.activeTableId);
    const activeTableLabel = isTableActive
      ? getTablesMap()[state.activeTableId]?.label || state.activeTableId
      : "";

    gridEl.innerHTML = filtered
      .map((item) => {
        const mainCat = getMainCategoryForItem(item, catMap, catByLowerName, allCatById, catByLooseName);
        const isFav = isItemFavourite(item, favCatIds);
        const qty = Number(state.cart[item.id] || 0);
        const disabled = !item.available;
        const qtyBadgeHtml =
          qty > 0
            ? isTableActive
              ? `<span class="item-qty-badge item-table-qty-badge" title="${escapeHtml(`Already in Table ${activeTableLabel}: ${qty}`)}">In Table: ${qty}</span>`
              : `<span class="item-qty-badge">&times;${qty}</span>`
            : "";
        const catTagHtml = mainCat
          ? `<span class="cat-dot" style="background:${escapeHtml(mainCat.color)}"></span><span class="item-cat-tag-name">${escapeHtml(mainCat.name)}</span>${isFav ? `<span class="item-fav-star" title="In Favourite">&#9733;</span>` : ""}`
          : isFav
            ? `<span class="cat-dot" style="background:#d97706"></span><span class="item-cat-tag-name">Favourite</span>`
            : `<span class="item-cat-tag-name">Uncategorized</span>`;
        return `
          <button type="button"
            class="item-card ${qty > 0 ? "in-cart" : ""} ${disabled ? "unavailable" : ""}"
            data-add-item="${escapeHtml(item.id)}"
            ${disabled ? "disabled" : ""}>
            <div class="item-card-top">
              <span class="item-cat-tag">
                ${catTagHtml}
              </span>
              ${qtyBadgeHtml}
              ${disabled ? `<span class="badge badge-unavailable">Sold Out</span>` : ""}
            </div>
            <div class="item-card-name">${escapeHtml(item.name)}</div>
            ${item.description ? `<div class="item-card-desc">${escapeHtml(item.description)}</div>` : ""}
            <div class="item-card-footer">
              <span class="item-price">${escapeHtml(formatMoney(getEffectiveItemPrice(item)))}${item.tax_exempt ? `<span class="badge badge-tax-exempt">0% GST</span>` : ""}</span>
              ${disabled ? "" : `<span class="add-plus">+</span>`}
            </div>
          </button>
        `;
      })
      .join("");
  }

  function computePendingKotDeltas() {
    if (state.editingBillId) return { count: 0, cancelled: [] };
    const tracksKot =
      state.orderType === "Dine-In" ||
      (isParcelOrderType(state.orderType) && Boolean(state.activeParcelId));
    if (!tracksKot) return { count: 0, cancelled: [] };
    let changes = 0;
    const cancelled = [];
    const seen = new Set();

    for (const [id, qty] of Object.entries(state.cart)) {
      seen.add(id);
      const sent = state.cartBaselineSent[id]?.qty || 0;
      if (qty !== sent) changes++;
    }
    for (const [id, info] of Object.entries(state.cartBaselineSent)) {
      if (!seen.has(id) && info.qty > 0) {
        changes++;
        cancelled.push({ item_id: id, name: info.name, qty: info.qty });
      }
    }
    return { count: changes, cancelled };
  }

  function renderOrderContextBanner() {
    const el = $("order-context-banner");
    const tables = getTablesMap();

    if (state.editingBillId && state.editingBillMeta) {
      const meta = state.editingBillMeta;
      const isParcel = isParcelOrderType(meta.order_type || "Parcel");
      const typeChip =
        meta.order_type === "Dine-In" && meta.table_label
          ? `Table ${meta.table_label}`
          : isParcel && meta.token_number
            ? `Parcel #${meta.token_number}`
            : meta.order_type || "Order";
      const editedBadge = meta.edited
        ? `<span class="context-status-badge ctx-billed">Edited</span>`
        : "";
      el.innerHTML = `
        <div class="context-left">
          <span class="context-table-chip">Editing Bill #${escapeHtml(meta.bill_number)}</span>
          <span class="context-status-badge ctx-running">${escapeHtml(typeChip)}</span>
          ${editedBadge}
        </div>
        <div class="context-right">
          <button type="button" class="btn btn-ghost btn-sm" data-action="cancel-edit-bill">Cancel Edit</button>
        </div>
      `;
      $("bill-note").placeholder =
        meta.order_type === "Dine-In"
          ? "Kitchen note / special instructions (optional)"
          : isParcel
            ? "Customer name / pickup note (optional)"
            : "Customer name, phone & delivery address";
      const showPhone = isParcel || meta.order_type === "Delivery";
      const phoneInput = $("bill-customer-phone");
      const noteGrid = $("ticket-note-grid");
      const packingBar = $("parcel-packing-bar");
      if (phoneInput) phoneInput.classList.toggle("hidden", !showPhone);
      if (noteGrid) noteGrid.classList.toggle("has-phone", showPhone);
      if (packingBar) packingBar.classList.toggle("hidden", !isParcel);
      return;
    }

    if (state.orderType === "Dine-In") {
      const tbl = getActiveTable();
      const sections = getTableSections();
      const tableOptions = [
        `<option value="">Select Table...</option>`,
        ...sections.flatMap((sec) => {
          const ids = getSectionTableIds(sec);
          return [
            `<optgroup label="${escapeHtml(sec.name)} (${escapeHtml(formatSectionRange(sec))})">`,
            ...ids.map((id) => {
              const st = tables[id]?.status || "available";
              const tag = st === "running" ? " • Running" : st === "billed" ? " • Billed" : "";
              return `<option value="${escapeHtml(id)}" ${state.activeTableId === id ? "selected" : ""}>${escapeHtml(id)}${tag}</option>`;
            }),
            `</optgroup>`,
          ];
        }),
      ].join("");

      if (tbl) {
        const status = tbl.status || "available";
        const statusLabel =
          status === "running" ? "Running Order" : status === "billed" ? "Billed" : "Available";
        const isOccupied =
          (status === "running" || status === "billed") &&
          Boolean(tbl.order && Array.isArray(tbl.order.lines) && tbl.order.lines.length > 0);
        const tblProfile = getTableMenuProfile(tbl);
        const menuBadge =
          tblProfile !== "default"
            ? `<span class="context-menu-tag">${escapeHtml(getMenuProfileShortLabel(tblProfile))}</span>`
            : "";
        el.innerHTML = `
          <div class="context-left">
            <span class="context-table-chip">Table ${escapeHtml(tbl.label)}</span>
            <span class="context-status-badge ctx-${escapeHtml(status)}">${statusLabel}</span>
            ${menuBadge}
          </div>
          <div class="context-right">
            ${
              isOccupied
                ? `<button type="button" class="btn btn-secondary btn-sm context-shift-btn" data-action="change-table" title="Move this order to another available table">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
                    Change Table
                  </button>`
                : ""
            }
            <select id="inline-table-select" class="context-table-select" aria-label="Switch table">${tableOptions}</select>
            <button type="button" class="btn btn-ghost btn-sm" data-action="back-to-tables">Floor</button>
          </div>
        `;
      } else {
        el.innerHTML = `
          <div class="context-left">
            <strong style="font-size:13px; color:#92400e;">Pick a Dine-In table:</strong>
          </div>
          <div class="context-right">
            <select id="inline-table-select" class="context-table-select" aria-label="Select table">${tableOptions}</select>
            <button type="button" class="btn btn-ghost btn-sm" data-action="back-to-tables">Floor</button>
          </div>
        `;
      }
      $("bill-note").placeholder = "Kitchen note / special instructions (optional)";
    } else if (isParcelOrderType(state.orderType)) {
      const activeParcel = getActiveParcel();
      const runningCount = getRunningParcels().length;
      if (activeParcel) {
        const pStatus = activeParcel.status === "billed" ? "billed" : "running";
        const pStatusLabel = pStatus === "billed" ? "Billed" : "Running";
        const tokLabel = activeParcel.token_number ? `Parcel #${activeParcel.token_number}` : "Running Parcel";
        el.innerHTML = `
          <div class="context-left">
            <span class="context-table-chip">${escapeHtml(tokLabel)}</span>
            <span class="context-status-badge ctx-${pStatus}">${pStatusLabel}</span>
          </div>
          <div class="context-right">
            <button type="button" class="btn btn-ghost btn-sm" data-action="go-parcels">Parcels (${runningCount})</button>
            <button type="button" class="btn btn-ghost btn-sm" data-action="new-parcel">+ New</button>
          </div>
        `;
      } else {
        el.innerHTML = `
          <div class="context-left">
            <span class="badge badge-parcel" style="font-size:12.5px; padding:4px 10px;">Parcel</span>
          </div>
          <div class="context-right">
            <button type="button" class="btn btn-ghost btn-sm" data-action="go-parcels">Parcels (${runningCount})</button>
            <button type="button" class="btn btn-ghost btn-sm" id="clear-quick-cart-btn">Clear</button>
          </div>
        `;
      }
      $("bill-note").placeholder = "Customer name / pickup note (optional)";
    } else {
      el.innerHTML = `
        <div class="context-left">
          <span class="badge badge-delivery" style="font-size:12.5px; padding:4px 10px;">Delivery Order</span>
        </div>
        <div class="context-right">
          <button type="button" class="btn btn-ghost btn-sm" id="clear-quick-cart-btn">Clear</button>
        </div>
      `;
      $("bill-note").placeholder = "Customer name, phone & delivery address";
    }

    const showPhone = isParcelOrderType(state.orderType) || state.orderType === "Delivery";
    const phoneInput = $("bill-customer-phone");
    const noteGrid = $("ticket-note-grid");
    const packingBar = $("parcel-packing-bar");
    if (phoneInput) phoneInput.classList.toggle("hidden", !showPhone);
    if (noteGrid) noteGrid.classList.toggle("has-phone", showPhone);
    if (packingBar) packingBar.classList.toggle("hidden", !isParcelOrderType(state.orderType));
  }

  const TAX_PRESET_VALUES = new Set(["0", "5", "12", "18"]);

  function setBillBreakdownOpen(isOpen) {
    state.billBreakdownOpen = Boolean(isOpen);
    const drawer = $("bill-breakdown-drawer");
    const toggle = $("bill-breakdown-toggle");
    const body = $("bill-breakdown-body");
    if (drawer) drawer.classList.toggle("is-open", state.billBreakdownOpen);
    if (toggle) toggle.setAttribute("aria-expanded", state.billBreakdownOpen ? "true" : "false");
    if (body) body.setAttribute("aria-hidden", state.billBreakdownOpen ? "false" : "true");
  }

  function setTaxRateControl(rate) {
    let num = Number(rate);
    if (Number.isNaN(num) || num < 0) num = 0;
    if (num > 100) num = 100;
    const normalized = String(num);
    const rateInput = $("bill-tax-rate");
    const presetSelect = $("bill-tax-preset");
    const customWrap = $("bill-tax-custom-wrap");
    if (rateInput) rateInput.value = normalized;
    if (presetSelect) {
      if (TAX_PRESET_VALUES.has(normalized)) {
        presetSelect.value = normalized;
        if (customWrap) customWrap.classList.add("hidden");
      } else {
        presetSelect.value = "custom";
        if (customWrap) customWrap.classList.remove("hidden");
      }
    }
  }

  function renderTicket(opts = {}) {
    const shouldScrollToBottom = Boolean(opts && opts.scrollToBottom);
    renderOrderContextBanner();

    const itemsById = {};
    for (const item of state.data.items || []) {
      itemsById[item.id] = item;
    }

    const activeBillingProfile = getActiveBillingMenuProfile();
    const entries = [];
    for (const [id, qty] of Object.entries(state.cart)) {
      if (qty <= 0) {
        delete state.cart[id];
        continue;
      }
      const menuItem = itemsById[id] || PARCEL_PACKING_DEFAULTS[id];
      const baseInfo = state.cartBaselineSent[id];
      if (menuItem) {
        const isDifferentProfileCarriedOver =
          !PARCEL_PACKING_DEFAULTS[id] &&
          baseInfo &&
          getItemMenuProfile(menuItem) !== activeBillingProfile;
        entries.push({
          id,
          name: menuItem.name,
          price: PARCEL_PACKING_DEFAULTS[id]
            ? Number(menuItem.price)
            : isDifferentProfileCarriedOver
              ? Number(baseInfo.unit_price)
              : getEffectiveItemPrice(menuItem),
          qty,
          sentQty: baseInfo?.qty || 0,
          taxExempt: isLineTaxExempt(menuItem),
        });
      } else if (baseInfo) {
        entries.push({
          id,
          name: baseInfo.name,
          price: Number(baseInfo.unit_price),
          qty,
          sentQty: baseInfo.qty || 0,
          taxExempt: isLineTaxExempt({ item_id: id, name: baseInfo.name, tax_exempt: baseInfo.tax_exempt }),
        });
      } else {
        delete state.cart[id];
      }
    }

    const isEditingBill = Boolean(state.editingBillId);
    const { count: pendingDeltaCount, cancelled } = computePendingKotDeltas();
    const isTrackedOrder =
      !isEditingBill &&
      (state.orderType === "Dine-In" ||
        (isParcelOrderType(state.orderType) && Boolean(state.activeParcelId)));
    const cancelBanner = $("pending-cancel-banner");
    if (isTrackedOrder && cancelled.length > 0) {
      const txt = cancelled.map((c) => `-${c.qty} × ${c.name}`).join(", ");
      cancelBanner.textContent = `Pending KOT cancellation: ${txt} (click "Save & Print KOT" to notify kitchen)`;
      cancelBanner.classList.remove("hidden");
    } else {
      cancelBanner.classList.add("hidden");
    }

    const linesEl = $("cart-lines");
    const prevScrollTop = linesEl.scrollTop;
    if (entries.length === 0) {
      const emptyMsg =
        state.orderType === "Dine-In" && !state.activeTableId
          ? "Select a table above (G1–G20 or A1–A8) and click menu items to start."
          : "Click menu items on the left to add them to this order.";
      linesEl.innerHTML = `
        <div class="cart-empty">
          <strong>No items in order</strong>
          <p>${emptyMsg}</p>
        </div>
      `;
    } else {
      linesEl.innerHTML = entries
        .map((e) => {
          const lineTotal = roundMoney(e.price * e.qty);
          let kotBadge = "";
          if (
            !isEditingBill &&
            ((state.orderType === "Dine-In" && state.activeTableId) ||
              (isParcelOrderType(state.orderType) && state.activeParcelId))
          ) {
            const delta = e.qty - e.sentQty;
            if (e.sentQty === 0) {
              kotBadge = `<span class="kot-line-badge kot-badge-new">+${e.qty} NEW</span>`;
            } else if (delta > 0) {
              kotBadge = `<span class="kot-line-badge kot-badge-new">+${delta} ADD</span>`;
            } else if (delta < 0) {
              kotBadge = `<span class="kot-line-badge kot-badge-reduce">${delta} REDUCE</span>`;
            } else {
              kotBadge = `<span class="kot-line-badge kot-badge-sent">KOT Sent</span>`;
            }
          }
          return `
            <div class="cart-line" data-line-id="${escapeHtml(e.id)}">
              <div class="cart-line-info">
                <div class="cart-line-name" title="${escapeHtml(e.name)}"><span class="cart-line-name-text">${escapeHtml(e.name)}</span>${e.taxExempt ? `<span class="badge badge-tax-exempt">0% GST</span>` : ""}</div>
                <div class="cart-line-meta">
                  <span class="cart-line-unit">${escapeHtml(formatMoney(e.price))} each</span>${kotBadge}
                </div>
              </div>
              <div class="qty-control">
                <button type="button" class="qty-btn" data-qty-delta="-1" data-item-id="${escapeHtml(e.id)}" aria-label="Decrease quantity">&minus;</button>
                <span class="qty-val">${e.qty}</span>
                <button type="button" class="qty-btn" data-qty-delta="1" data-item-id="${escapeHtml(e.id)}" aria-label="Increase quantity">+</button>
              </div>
              <div class="cart-line-right">
                <span class="cart-line-total">${escapeHtml(formatMoney(lineTotal))}</span>
                <button type="button" class="remove-line-btn" data-remove-item="${escapeHtml(e.id)}" aria-label="Remove item">&times;</button>
              </div>
            </div>
          `;
        })
        .join("");
      linesEl.scrollTop = prevScrollTop;
      if (shouldScrollToBottom) {
        requestAnimationFrame(() => {
          linesEl.scrollTo({ top: linesEl.scrollHeight, behavior: "smooth" });
        });
      }
    }

    const subtotal = roundMoney(entries.reduce((sum, e) => sum + roundMoney(e.price * e.qty), 0));
    const taxableSubtotal = roundMoney(
      entries.reduce((sum, e) => sum + (e.taxExempt ? 0 : roundMoney(e.price * e.qty)), 0)
    );
    let taxRate = Number($("bill-tax-rate").value);
    if (Number.isNaN(taxRate) || taxRate < 0) taxRate = 0;
    if (taxRate > 100) taxRate = 100;

    const disc = getValidatedDiscount(subtotal, false);
    const gst = computeGstAndRoundOff(
      subtotal,
      taxRate,
      taxableSubtotal,
      disc.discountType,
      disc.discountValue
    );
    const total = gst.grandTotal;
    state.currentBillTotal = total;

    const subtotalFormatted = formatMoney(subtotal);
    $("bill-subtotal").textContent = subtotalFormatted;
    const breakdownSubEl = $("bill-breakdown-subtotal");
    if (breakdownSubEl) {
      breakdownSubEl.textContent = subtotalFormatted;
    }
    const packingNoteEl = $("bill-subtotal-packing-note");
    if (packingNoteEl) {
      if (isParcelOrderType(state.orderType)) {
        const packSummary = extractParcelPackingSummary(
          entries.map((e) => ({
            item_id: e.id,
            name: e.name,
            quantity: e.qty,
            unit_price: e.price,
            line_total: roundMoney(e.price * e.qty),
          }))
        );
        if (packSummary.hasPacking) {
          const foodSubtotal = roundMoney(subtotal - packSummary.packingTotal);
          packingNoteEl.textContent = `Items ${formatMoney(foodSubtotal)} + Packing ${formatMoney(packSummary.packingTotal)}`;
          packingNoteEl.classList.remove("hidden");
        } else {
          packingNoteEl.textContent = "";
          packingNoteEl.classList.add("hidden");
        }
      } else {
        packingNoteEl.textContent = "";
        packingNoteEl.classList.add("hidden");
      }
    }
    const discAmtEl = $("bill-discount-amount");
    if (discAmtEl) {
      discAmtEl.textContent = `-${formatMoney(gst.discountAmount)}`;
      discAmtEl.classList.toggle("has-discount", gst.discountAmount > 0);
    }
    $("bill-tax-amount").textContent = `+${formatMoney(gst.taxAmount)}`;
    $("bill-total").textContent = formatMoney(total);

    renderCashCalculator();

    // Toggle Edit Saved Bill vs Dine-In vs Takeaway/Delivery buttons
    const editActionsWrap = $("edit-bill-actions");
    if (isEditingBill) {
      $("dinein-actions").classList.add("hidden");
      $("quick-actions").classList.add("hidden");
      if (editActionsWrap) editActionsWrap.classList.remove("hidden");
      const updateBtn = $("update-bill-btn");
      if (updateBtn) {
        const hasItems = entries.length > 0;
        updateBtn.disabled = !hasItems;
        updateBtn.textContent = hasItems
          ? `Save Changes • ${formatMoney(total)}`
          : "Save Changes";
      }
      return;
    }
    if (editActionsWrap) editActionsWrap.classList.add("hidden");

    const isDineIn = state.orderType === "Dine-In";
    $("dinein-actions").classList.toggle("hidden", !isDineIn);
    $("quick-actions").classList.toggle("hidden", isDineIn);

    if (isDineIn) {
      const tbl = getActiveTable();
      const hasTable = Boolean(tbl);
      const hasOrderOnTable = Boolean(tbl && tbl.order);
      const hasItems = entries.length > 0;
      const canKot = hasTable && (hasItems || cancelled.length > 0);

      const kotBtn = $("save-kot-btn");
      kotBtn.disabled = !canKot;
      if (!hasTable) {
        kotBtn.textContent = "Select a Table to Save & Print KOT";
      } else if (pendingDeltaCount > 0) {
        kotBtn.textContent = `Save & Print KOT (${tbl.label} • ${pendingDeltaCount} update${pendingDeltaCount > 1 ? "s" : ""})`;
      } else if (hasOrderOnTable) {
        kotBtn.textContent = `Save Table ${tbl.label} (All Items Sent)`;
      } else {
        kotBtn.textContent = `Save & Print KOT (${tbl.label})`;
      }

      const printBillBtn = $("print-bill-btn");
      printBillBtn.disabled = !(hasTable && hasItems);
      printBillBtn.textContent = tbl?.status === "billed" ? "Reprint Receipt" : "Print Receipt";

      const settleBtn = $("settle-table-btn");
      settleBtn.disabled = !(hasTable && hasItems);
      settleBtn.textContent =
        hasTable && hasItems ? `Complete Payment • ${formatMoney(total)}` : "Complete Payment";

      const hasKots = Boolean(tbl?.order?.kot_numbers?.length);
      $("reprint-table-kot-btn").classList.toggle("hidden", !hasKots);
      $("clear-table-btn").classList.toggle("hidden", !(hasOrderOnTable || hasItems));
    } else {
      const hasItems = entries.length > 0;
      const activeParcel = getActiveParcel();
      const quickKotBtn = $("quick-kot-btn");
      const quickPrintBtn = $("quick-print-bill-btn");
      if (isParcelOrderType(state.orderType)) {
        const canKot = hasItems || (Boolean(activeParcel) && cancelled.length > 0);
        quickKotBtn.disabled = !canKot;
        if (activeParcel) {
          if (pendingDeltaCount > 0) {
            quickKotBtn.textContent = `Save & Print KOT (${pendingDeltaCount} update${pendingDeltaCount > 1 ? "s" : ""})`;
          } else {
            quickKotBtn.textContent = `Save Parcel #${activeParcel.token_number} (Sent)`;
          }
        } else {
          quickKotBtn.textContent = "Save & Print KOT";
        }
        quickPrintBtn.textContent = activeParcel?.status === "billed" ? "Reprint Receipt" : "Print Receipt";
      } else {
        quickKotBtn.disabled = !hasItems;
        quickKotBtn.textContent = "Print KOT";
        quickPrintBtn.textContent = "Print Receipt";
      }

      quickPrintBtn.disabled = !hasItems;
      const saveBtn = $("save-bill-btn");
      saveBtn.disabled = !hasItems;
      saveBtn.textContent = hasItems
        ? `Complete Payment • ${formatMoney(total)}`
        : "Complete Payment";

      const subWrap = $("quick-parcel-subactions");
      const reprintKotBtn = $("reprint-parcel-kot-btn");
      const cancelParcelBtn = $("cancel-parcel-btn");
      if (subWrap && reprintKotBtn && cancelParcelBtn) {
        const showSub = isParcelOrderType(state.orderType) && (Boolean(activeParcel) || hasItems);
        subWrap.classList.toggle("hidden", !showSub);
        reprintKotBtn.classList.toggle("hidden", !(Boolean(activeParcel) && activeParcel?.kot_numbers?.length));
        cancelParcelBtn.classList.toggle("hidden", !showSub);
      }
    }
  }

  function resetCashCalculator() {
    const input = $("cash-received-input");
    if (input) input.value = "";
    const resEl = $("cash-calc-result");
    if (resEl) {
      resEl.textContent = "";
      resEl.className = "cash-calc-result hidden";
    }
  }

  function renderCashCalculator() {
    const box = $("cash-calculator");
    const cur = state.data?.settings?.currency || "₹";
    $("cash-currency-symbol").textContent = cur;
    box.querySelectorAll(".cash-sym").forEach((s) => {
      s.textContent = cur;
    });

    const isCash = state.paymentMethod === "Cash";
    box.classList.toggle("hidden", !isCash);
    if (!isCash) return;

    const input = $("cash-received-input");
    const resEl = $("cash-calc-result");
    const raw = input.value.trim();
    const total = roundMoney(state.currentBillTotal || 0);

    if (raw === "" || total <= 0) {
      resEl.textContent = "";
      resEl.className = "cash-calc-result hidden";
      return;
    }

    const received = Number(raw);
    if (Number.isNaN(received) || received < 0) {
      resEl.textContent = "Enter a valid cash amount";
      resEl.className = "cash-calc-result is-due";
      return;
    }

    const diff = roundMoney(received - total);
    if (diff >= 0) {
      resEl.textContent = `Change to Return: ${formatMoney(diff, cur)}`;
      resEl.className = "cash-calc-result is-change";
    } else {
      resEl.textContent = `Remaining Due: ${formatMoney(Math.abs(diff), cur)}`;
      resEl.className = "cash-calc-result is-due";
    }
  }

  function getValidatedCashPayload() {
    if (state.paymentMethod !== "Cash") {
      return { ok: true, cash_received: null };
    }
    const raw = $("cash-received-input").value.trim();
    if (raw === "") {
      return { ok: true, cash_received: null };
    }
    const val = Number(raw);
    const total = roundMoney(state.currentBillTotal || 0);
    if (Number.isNaN(val) || val < 0) {
      toast("Please enter a valid Cash Received amount.", "error");
      return { ok: false };
    }
    if (roundMoney(val) < total) {
      const due = roundMoney(total - val);
      toast(`Cash received is short — Remaining Due: ${formatMoney(due)}`, "error");
      $("cash-received-input").focus();
      return { ok: false };
    }
    return { ok: true, cash_received: roundMoney(val) };
  }

  // ---- View 3: Menu Management ----

  function renderMenuManagement() {
    const allCategories = state.data.categories || [];
    const allItems = state.data.items || [];
    const cards = getMenuCards();

    if (!cards.some((c) => c.id === state.activeMenuProfile)) {
      state.activeMenuProfile = "default";
    }
    const activeProfile = state.activeMenuProfile || "default";
    const activeCard = getMenuCardById(activeProfile) || cards[0];

    const switcher = $("menu-profile-switcher");
    if (switcher) {
      switcher.innerHTML = cards
        .map((card) => {
          const cnt = allItems.filter((i) => getItemMenuProfile(i) === card.id).length;
          const isActive = card.id === activeProfile;
          return `
            <button type="button" class="sec-btn ${isActive ? "active" : ""}" data-menu-profile="${escapeHtml(card.id)}" role="tab" aria-selected="${isActive ? "true" : "false"}">
              ${escapeHtml(card.name)} <span class="count-badge">${cnt}</span>
            </button>
          `;
        })
        .join("");
    }

    const isCustomCard = Boolean(activeCard && !activeCard.is_default && activeCard.id !== "default" && activeCard.id !== "a_section");
    const renameBtn = $("rename-menu-card-btn");
    const deleteCardBtn = $("delete-menu-card-btn");
    if (renameBtn) renameBtn.classList.toggle("hidden", !isCustomCard);
    if (deleteCardBtn) deleteCardBtn.classList.toggle("hidden", !isCustomCard);

    const subtitle = $("menu-profile-subtitle");
    if (subtitle) {
      const assignedSecs = getTableSections().filter((s) => (s.menu_profile || "default") === activeProfile);
      const secNames = assignedSecs.map((s) => `${s.name} (${formatSectionRange(s)})`).join(", ");
      if (activeProfile === "default") {
        subtitle.textContent = secNames
          ? `Assigned to ${secNames} & Quick Billing / Parcel / Takeaway / Delivery`
          : "Assigned to Quick Billing / Parcel / Takeaway / Delivery";
      } else if (secNames) {
        subtitle.textContent = `Assigned to ${secNames}`;
      } else {
        subtitle.textContent = "Not assigned to any table section yet — assign it via Tables → Add/Edit Section";
      }
    }

    const categories = getBillingCategoriesForProfile(activeProfile);
    const favCatIds = new Set(categories.filter(isFavouriteCategory).map((c) => String(c.id).trim()));
    const { catMap, catByLowerName, catByLooseName, allCatById } = buildCategoryLookup(categories);
    const items = allItems
      .filter((i) => {
        if (getItemMenuProfile(i) === activeProfile) return true;
        const rawCid = String(i?.category_id ?? "").trim();
        return Boolean(rawCid && catMap[rawCid]);
      })
      .sort(compareAlphaByName);

    const clearMenuBtn = $("clear-menu-btn");
    clearMenuBtn.classList.toggle("hidden", categories.length === 0 && items.length === 0);
    clearMenuBtn.textContent = `Clear ${getMenuProfileShortLabel(activeProfile)}`;

    // Prune any selected IDs that don't belong to the active menu profile
    const validItemIds = new Set(items.map((i) => i.id));
    for (const sid of Array.from(state.selectedMenuItemIds)) {
      if (!validItemIds.has(sid)) state.selectedMenuItemIds.delete(sid);
    }
    updateBulkDeleteButton();

    const catListEl = $("categories-list");
    if (categories.length === 0) {
      catListEl.innerHTML = `
        <div class="empty-state" style="padding: 28px 12px;">
          <h3>No categories yet</h3>
          <p>Add categories to ${escapeHtml(getMenuProfileLabel(activeProfile))}.</p>
        </div>
      `;
    } else {
      catListEl.innerHTML = categories
        .map((cat) => {
          const isFavCat = isFavouriteCategory(cat);
          const count = items.filter((i) =>
            itemMatchesCategory(i, cat, catMap, catByLowerName, allCatById, catByLooseName)
          ).length;
          const isSelected = state.menuCategoryFilter === cat.id;
          return `
            <div class="category-row ${isSelected ? "is-active" : ""}">
              <div class="category-row-info" data-filter-cat="${escapeHtml(cat.id)}" title="Click to view items in ${escapeHtml(cat.name)}">
                <span class="category-swatch" style="background:${escapeHtml(cat.color)}"></span>
                <div style="min-width:0;">
                  <div class="category-row-name">${escapeHtml(cat.name)}</div>
                  <div class="category-row-count">${count} ${count === 1 ? "item" : "items"}</div>
                </div>
              </div>
              <div class="row-actions">
                <button type="button" class="btn btn-primary btn-sm" data-add-item-cat="${escapeHtml(cat.id)}" title="Add item directly into ${escapeHtml(cat.name)}">+ Item</button>
                <button type="button" class="btn btn-ghost btn-sm" data-edit-cat="${escapeHtml(cat.id)}">Edit</button>
                ${isFavCat ? "" : `<button type="button" class="btn btn-danger-outline btn-sm" data-delete-cat="${escapeHtml(cat.id)}">Del</button>`}
              </div>
            </div>
          `;
        })
        .join("");
    }

    const filterSelect = $("menu-category-filter");
    const prevVal = state.menuCategoryFilter;
    filterSelect.innerHTML =
      `<option value="all">All Categories</option>` +
      categories
        .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`)
        .join("") +
      `<option value="__uncat__">Uncategorized</option>`;
    filterSelect.value =
      prevVal === "all" || prevVal === "__uncat__" || catMap[prevVal] ? prevVal : "all";
    state.menuCategoryFilter = filterSelect.value;

    const tableWrap = $("menu-items-table-wrap");
    if (items.length === 0) {
      tableWrap.innerHTML = `
        <div class="empty-state">
          <h3>No menu items yet</h3>
          <p>Click <strong>+ Add Item</strong> to add dishes and prices to ${escapeHtml(getMenuProfileLabel(activeProfile))}.</p>
          <div class="empty-actions">
            <button type="button" class="btn btn-primary" data-action="open-add-item">+ Add First Item</button>
          </div>
        </div>
      `;
      return;
    }

    const selectedMenuCat =
      state.menuCategoryFilter !== "all" && state.menuCategoryFilter !== "__uncat__"
        ? catMap[String(state.menuCategoryFilter).trim()] || null
        : null;
    const q = state.menuSearch.trim().toLowerCase();
    const filtered = items
      .filter((item) => {
        if (state.menuCategoryFilter === "__uncat__") {
          if (getMainCategoryForItem(item, catMap, catByLowerName, allCatById, catByLooseName)) return false;
        } else if (state.menuCategoryFilter !== "all") {
          if (!itemMatchesCategory(item, selectedMenuCat, catMap, catByLowerName, allCatById, catByLooseName)) {
            return false;
          }
        }
        if (q) {
          const hay = `${item.name} ${item.description || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort(compareAlphaByName);

    if (filtered.length === 0) {
      tableWrap.innerHTML = `<div class="empty-state"><h3>No matching menu items</h3><p>Try a different filter or search query.</p></div>`;
      return;
    }

    const allFilteredSelected =
      filtered.length > 0 && filtered.every((it) => state.selectedMenuItemIds.has(it.id));

    tableWrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:36px;">
              <input type="checkbox" id="select-all-menu-items" ${allFilteredSelected ? "checked" : ""} aria-label="Select all visible menu items">
            </th>
            <th>Item</th>
            <th>Category</th>
            <th class="num">Price</th>
            <th>Status</th>
            <th class="num">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${filtered
            .map((item) => {
              const mainCat = getMainCategoryForItem(item, catMap, catByLowerName, allCatById, catByLooseName);
              const isFav = isItemFavourite(item, favCatIds);
              const isChecked = state.selectedMenuItemIds.has(item.id);
              const catBadgesHtml = [
                mainCat
                  ? `<span class="item-cat-tag"><span class="cat-dot" style="background:${escapeHtml(mainCat.color)}"></span>${escapeHtml(mainCat.name)}</span>`
                  : isFav
                    ? ""
                    : `<span class="muted-text">Uncategorized</span>`,
                isFav ? `<span class="badge badge-fav">&#9733; Favourite</span>` : "",
              ]
                .filter(Boolean)
                .join(" ");
              return `
                <tr>
                  <td>
                    <input type="checkbox" class="menu-item-check" data-select-item="${escapeHtml(item.id)}" ${isChecked ? "checked" : ""} aria-label="Select ${escapeHtml(item.name)}">
                  </td>
                  <td>
                    <strong>${escapeHtml(item.name)}</strong>${item.tax_exempt ? `<span class="badge badge-tax-exempt">No GST / Tax Exempt</span>` : ""}
                    ${item.description ? `<div class="muted-text">${escapeHtml(item.description)}</div>` : ""}
                  </td>
                  <td>
                    ${catBadgesHtml}
                  </td>
                  <td class="num"><strong>${escapeHtml(formatMoney(item.price))}</strong></td>
                  <td>
                    <button type="button"
                      class="badge ${item.available ? "badge-available" : "badge-unavailable"}"
                      style="border:none; cursor:pointer;"
                      data-toggle-avail="${escapeHtml(item.id)}"
                      title="Click to toggle availability">
                      ${item.available ? "Available" : "Sold Out"}
                    </button>
                  </td>
                  <td class="num">
                    <div class="row-actions" style="justify-content:flex-end;">
                      <button type="button"
                        class="fav-star-btn ${isFav ? "is-fav" : ""}"
                        data-toggle-fav="${escapeHtml(item.id)}"
                        title="${isFav ? "Remove from Favourite (keeps in main category)" : "Add to Favourite (linked to main category)"}"
                        aria-label="${isFav ? `Remove ${escapeHtml(item.name)} from Favourite` : `Add ${escapeHtml(item.name)} to Favourite`}">
                        ${isFav ? "&#9733;" : "&#9734;"}
                      </button>
                      <button type="button" class="btn btn-ghost btn-sm" data-edit-item="${escapeHtml(item.id)}">Edit</button>
                      <button type="button" class="btn btn-danger-outline btn-sm" data-delete-item="${escapeHtml(item.id)}">Delete</button>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  }

  // ---- View 4: Saved Bills & KOT History ----

  function orderTypeBadgeHtml(orderType, tableLabel, tokenNumber = null) {
    if (orderType === "Dine-In") {
      return `<span class="badge badge-dinein">Dine-In${tableLabel ? ` • ${escapeHtml(tableLabel)}` : ""}</span>`;
    }
    if (orderType === "Delivery") {
      return `<span class="badge badge-delivery">Delivery</span>`;
    }
    const tokPart =
      tokenNumber !== null && tokenNumber !== undefined && tokenNumber !== ""
        ? ` • Token #${escapeHtml(tokenNumber)}`
        : "";
    return `<span class="badge badge-parcel">Parcel${tokPart}</span>`;
  }

  function buildCanceledBillsTableHtml(list, currencyFallback, emptyHtml) {
    if (!list || list.length === 0) {
      return emptyHtml;
    }
    return `
      <table class="data-table">
        <thead>
          <tr>
            <th>Bill #</th>
            <th>Type / Source</th>
            <th>Canceled At</th>
            <th>Items &amp; Reason</th>
            <th>Payment</th>
            <th class="num">Canceled Amount</th>
            <th class="num">Action</th>
          </tr>
        </thead>
        <tbody>
          ${list
            .map((cb) => {
              const cur = cb.currency || currencyFallback || state.data?.settings?.currency || "₹";
              const itemsSummary = (cb.lines || []).map((l) => `${l.quantity}× ${l.name}`).join(", ");
              const hasBillNo =
                cb.bill_number !== null && cb.bill_number !== undefined && cb.bill_number !== "";
              const billLabel = hasBillNo ? `#${cb.bill_number}` : "Unbilled";
              const tokenSub =
                cb.token_number !== null && cb.token_number !== undefined && cb.token_number !== ""
                  ? `<div class="muted-text">Token #${escapeHtml(cb.token_number)}</div>`
                  : "";
              const canceledAt = cb.canceled_at || cb.created_at || "";
              const createdAt = cb.created_at || "";
              const showCreatedSub = createdAt && canceledAt && createdAt !== canceledAt;
              const payLabel = cb.payment_method || "Unpaid";
              const payClass = payLabel === "Unpaid" ? "badge-canceled" : "badge-payment";
              const cbDisc = getBillDiscountInfo(cb, cur);
              return `
                <tr>
                  <td>
                    <strong>${escapeHtml(billLabel)}</strong>
                    ${tokenSub}
                  </td>
                  <td>
                    <div>${orderTypeBadgeHtml(cb.order_type || "Parcel", cb.table_label, cb.token_number)}</div>
                    <div style="margin-top:4px;"><span class="badge badge-cancel-source">${escapeHtml(cb.cancel_source || "Canceled")}</span></div>
                  </td>
                  <td>
                    <div>${escapeHtml(formatDateTime(canceledAt))}</div>
                    ${showCreatedSub ? `<div class="muted-text">Created: ${escapeHtml(formatDateTime(createdAt))}</div>` : ""}
                  </td>
                  <td>
                    <div>${escapeHtml(itemsSummary || "—")}</div>
                    ${cb.cancel_reason ? `<div class="canceled-reason-text">Reason: ${escapeHtml(cb.cancel_reason)}</div>` : ""}
                    ${cb.customer_name ? `<div class="muted-text">Customer: ${escapeHtml(cb.customer_name)}</div>` : ""}
                    ${cb.note ? `<div class="muted-text">Note: ${escapeHtml(cb.note)}</div>` : ""}
                  </td>
                  <td><span class="badge ${payClass}">${escapeHtml(payLabel)}</span></td>
                  <td class="num">
                    ${
                      cbDisc.hasDiscount
                        ? `<div class="bill-totals-stack">
                             <div class="bill-subtotal-mini">Subtotal: ${escapeHtml(formatMoney(cbDisc.preDiscountSubtotal, cur))}</div>
                             <div class="bill-discount-detail-line" title="Discount Details: ${escapeHtml(cbDisc.typeLabel)}">${escapeHtml(cbDisc.detailLine)}</div>
                             <strong style="color:#b91c1c;">Grand Total: ${escapeHtml(formatMoney(cb.total, cur))}</strong>
                             <div class="muted-text">Tax ${escapeHtml(cb.tax_rate ?? 0)}%</div>
                           </div>`
                        : `<strong style="color:#b91c1c;">${escapeHtml(formatMoney(cb.total, cur))}</strong>
                           <div class="muted-text">Tax ${escapeHtml(cb.tax_rate ?? 0)}%</div>`
                    }
                  </td>
                  <td class="num">
                    <button type="button" class="btn btn-ghost btn-sm" data-view-canceled-bill="${escapeHtml(cb.id)}">Details</button>
                  </td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  }

  function shiftLocalDateISO(isoDate, deltaDays) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || "").trim());
    const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date();
    d.setDate(d.getDate() + Number(deltaDays || 0));
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${mo}-${day}`;
  }

  function getRecordLocalDateISO(isoStr) {
    if (!isoStr) return "";
    const raw = String(isoStr).trim();
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(raw)) {
      return raw.slice(0, 10);
    }
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) {
      return /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : "";
    }
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function matchesDateRange(isoStr, fromDate, toDate) {
    if (!fromDate && !toDate) return true;
    const recDate = getRecordLocalDateISO(isoStr);
    if (!recDate) return false;
    if (fromDate && recDate < fromDate) return false;
    if (toDate && recDate > toDate) return false;
    return true;
  }

  function formatShortDateLabel(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || "").trim());
    if (!m) return String(isoDate || "");
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (Number.isNaN(d.getTime())) return isoDate;
    return d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
  }

  function getBillsDateRangeLabel() {
    const today = getLocalDateISO(0);
    const yesterday = getLocalDateISO(-1);
    const from = state.billsFrom || "";
    const to = state.billsTo || "";
    if (!from && !to) return "All Time";
    if (from && to && from === to) {
      if (from === today) return "Today";
      if (from === yesterday) return "Yesterday";
      return formatShortDateLabel(from);
    }
    if (state.billsPreset === "7days") return "Last 7 Days";
    if (state.billsPreset === "month") return "This Month";
    if (from && to) return `${formatShortDateLabel(from)} – ${formatShortDateLabel(to)}`;
    if (from) return `From ${formatShortDateLabel(from)}`;
    return `Up to ${formatShortDateLabel(to)}`;
  }

  function syncBillsDateControls() {
    const fromInput = $("bills-from");
    const toInput = $("bills-to");
    if (fromInput) fromInput.value = state.billsFrom || "";
    if (toInput) toInput.value = state.billsTo || "";

    const presetsEl = $("bills-date-presets");
    if (presetsEl) {
      presetsEl.querySelectorAll("[data-bills-preset]").forEach((btn) => {
        const isActive = btn.dataset.billsPreset === state.billsPreset;
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
      });
    }

    const nextBtn = $("bills-next-day-btn");
    if (nextBtn) {
      const today = getLocalDateISO(0);
      const isAtOrBeyondToday =
        (!state.billsFrom && !state.billsTo) ||
        (state.billsTo && state.billsTo >= today && (!state.billsFrom || state.billsFrom >= today));
      nextBtn.disabled = Boolean(isAtOrBeyondToday);
    }
  }

  function applyBillsDatePreset(preset, renderNow = true) {
    const isAdmin = Boolean(state.ownerVerified);
    const effectivePreset = isAdmin ? preset : "today";
    state.billsPreset = effectivePreset;
    const today = getLocalDateISO(0);
    if (effectivePreset === "today") {
      state.billsFrom = today;
      state.billsTo = today;
    } else if (effectivePreset === "yesterday") {
      const y = getLocalDateISO(-1);
      state.billsFrom = y;
      state.billsTo = y;
    } else if (effectivePreset === "7days") {
      state.billsFrom = getLocalDateISO(-6);
      state.billsTo = today;
    } else if (effectivePreset === "month") {
      const d = new Date();
      state.billsFrom = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
      state.billsTo = today;
    } else if (effectivePreset === "all") {
      state.billsFrom = "";
      state.billsTo = "";
    }

    syncBillsDateControls();
    if (renderNow && state.data) {
      renderBillsAndKots();
    }
  }

  function stepBillsDateByDays(deltaDays) {
    if (!state.ownerVerified) {
      applyBillsDatePreset("today", true);
      return;
    }
    const today = getLocalDateISO(0);
    const yesterday = getLocalDateISO(-1);
    let anchor = today;
    if (state.billsFrom && state.billsTo && state.billsFrom === state.billsTo) {
      anchor = state.billsFrom;
    } else if (deltaDays < 0) {
      anchor = state.billsFrom || today;
    } else {
      anchor = state.billsTo || today;
    }

    let nextDate = shiftLocalDateISO(anchor, deltaDays);
    if (deltaDays > 0 && nextDate > today) {
      nextDate = today;
    }

    state.billsFrom = nextDate;
    state.billsTo = nextDate;
    if (nextDate === today) {
      state.billsPreset = "today";
    } else if (nextDate === yesterday) {
      state.billsPreset = "yesterday";
    } else {
      state.billsPreset = "custom";
    }

    syncBillsDateControls();
    if (state.data) {
      renderBillsAndKots();
    }
  }

  function applyBillsCustomRange() {
    if (!state.ownerVerified) {
      applyBillsDatePreset("today", true);
      return;
    }
    const fromVal = ($("bills-from")?.value || "").trim();
    const toVal = ($("bills-to")?.value || "").trim();
    if (fromVal && toVal && fromVal > toVal) {
      toast("'From' date cannot be later than 'To' date.", "error");
      return;
    }

    const today = getLocalDateISO(0);
    const yesterday = getLocalDateISO(-1);
    state.billsFrom = fromVal;
    state.billsTo = toVal;
    if (!fromVal && !toVal) {
      state.billsPreset = "all";
    } else if (fromVal === today && toVal === today) {
      state.billsPreset = "today";
    } else if (fromVal === yesterday && toVal === yesterday) {
      state.billsPreset = "yesterday";
    } else {
      state.billsPreset = "custom";
    }

    syncBillsDateControls();
    if (state.data) {
      renderBillsAndKots();
    }
  }

  let dailyRolloverTimeoutId = null;
  let dailyRolloverIntervalId = null;
  let dailyRolloverListenersBound = false;

  function checkCalendarDayRollover() {
    const today = getLocalDateISO(0);
    if (!state.currentLocalDate) {
      state.currentLocalDate = today;
      return;
    }
    if (today === state.currentLocalDate) return;

    state.currentLocalDate = today;
    state.savedParcelsTodayCache = null;

    if (state.unlocked && state.data) {
      // Automatically start fresh on Today for Bills & KOTs at midnight
      applyBillsDatePreset("today", false);
      // Keep relative Reports & Backup presets synced with the new day as well
      if (["today", "yesterday", "7days", "month"].includes(state.reportPreset)) {
        applyReportPreset(state.reportPreset, state.activeView === "reports");
      }
      renderAll();
    }
  }

  function scheduleNextMidnightRollover() {
    if (dailyRolloverTimeoutId) {
      clearTimeout(dailyRolloverTimeoutId);
      dailyRolloverTimeoutId = null;
    }
    const now = new Date();
    const nextMidnight = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + 1,
      0,
      0,
      0,
      500
    );
    const delayMs = Math.max(1000, nextMidnight.getTime() - now.getTime());
    dailyRolloverTimeoutId = setTimeout(() => {
      checkCalendarDayRollover();
      scheduleNextMidnightRollover();
    }, delayMs);
  }

  function ensureDailyRolloverWatcher() {
    scheduleNextMidnightRollover();
    if (!dailyRolloverIntervalId) {
      dailyRolloverIntervalId = setInterval(checkCalendarDayRollover, 30000);
    }
    if (!dailyRolloverListenersBound) {
      dailyRolloverListenersBound = true;
      window.addEventListener("focus", checkCalendarDayRollover);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) checkCalendarDayRollover();
      });
    }
  }

  function sortBillsAscending(list) {
    const resetsDaily = state.data?.settings?.reset_bills_daily !== false;
    return [...(list || [])].sort((a, b) => {
      if (resetsDaily) {
        const dateA = String(a?.created_at || "").slice(0, 10);
        const dateB = String(b?.created_at || "").slice(0, 10);
        if (dateA !== dateB) return dateA.localeCompare(dateB);
      }
      const numA = Number(a?.bill_number);
      const numB = Number(b?.bill_number);
      const aValid = Number.isFinite(numA);
      const bValid = Number.isFinite(numB);
      if (aValid && bValid && numA !== numB) return numA - numB;
      if (aValid !== bValid) return aValid ? -1 : 1;
      return String(a?.created_at || "").localeCompare(String(b?.created_at || ""));
    });
  }

  function renderBillsAndKots() {
    const isAdmin = Boolean(state.ownerVerified);
    const todayIso = getLocalDateISO(0);

    // Role-based privacy: keep revenue and historical date/summary widgets hidden from non-admin/staff roles
    if (!isAdmin) {
      state.billsPreset = "today";
      state.billsFrom = todayIso;
      state.billsTo = todayIso;
      syncBillsDateControls();
    } else if (state.billsPreset === "today" && (!state.billsFrom || !state.billsTo)) {
      state.billsFrom = todayIso;
      state.billsTo = todayIso;
      syncBillsDateControls();
    }

    const dateToolbar = $("bills-date-toolbar");
    if (dateToolbar) dateToolbar.classList.toggle("hidden", !isAdmin);
    const privacyBar = $("bills-staff-privacy-note");
    if (privacyBar) privacyBar.classList.toggle("hidden", isAdmin);
    const revenueCard = $("stat-revenue-card");
    if (revenueCard) revenueCard.classList.toggle("hidden", !isAdmin);
    const taxCard = $("stat-tax-card");
    if (taxCard) taxCard.classList.toggle("hidden", !isAdmin);
    const statsGrid = $("bills-stats-grid");
    if (statsGrid) {
      statsGrid.classList.toggle("stats-grid-5", isAdmin);
      statsGrid.classList.toggle("stats-grid-4", false);
      statsGrid.classList.toggle("stats-grid-3", !isAdmin);
    }

    const fromDate = state.billsFrom || "";
    const toDate = state.billsTo || "";
    const rangeLabel = getBillsDateRangeLabel();
    const isViewingToday = state.billsPreset === "today" && fromDate === todayIso && toDate === todayIso;

    const allBills = state.data.bills || [];
    const allCanceledBills = state.data.canceled_bills || [];
    const allKots = state.data.kots || [];

    const bills = allBills.filter((b) => matchesDateRange(b.created_at, fromDate, toDate));
    const canceledBills = allCanceledBills.filter((cb) =>
      matchesDateRange(cb.canceled_at || cb.created_at, fromDate, toDate)
    );
    const kots = allKots.filter((k) => matchesDateRange(k.created_at, fromDate, toDate));

    const totalRevenue = roundMoney(bills.reduce((s, b) => s + Number(b.total || 0), 0));
    const totalTax = roundMoney(bills.reduce((s, b) => s + Number(b.tax_amount || 0), 0));
    const totalCgst = roundMoney(
      bills.reduce((s, b) => {
        if (b.cgst_amount !== undefined && b.cgst_amount !== null) {
          return s + Number(b.cgst_amount || 0);
        }
        return s + roundMoney(Number(b.tax_amount || 0) / 2);
      }, 0)
    );
    const totalSgst = roundMoney(
      bills.reduce((s, b) => {
        if (b.sgst_amount !== undefined && b.sgst_amount !== null) {
          return s + Number(b.sgst_amount || 0);
        }
        const half = roundMoney(Number(b.tax_amount || 0) / 2);
        return s + roundMoney(Number(b.tax_amount || 0) - half);
      }, 0)
    );
    const totalCanceledAmt = roundMoney(canceledBills.reduce((s, b) => s + Number(b.total || 0), 0));

    $("stat-total-bills").textContent = String(bills.length);
    if ($("stat-total-revenue")) {
      $("stat-total-revenue").textContent = isAdmin ? formatMoney(totalRevenue) : "—";
    }
    if ($("stat-total-tax")) {
      $("stat-total-tax").textContent = isAdmin ? formatMoney(totalTax) : "—";
    }
    if ($("stat-tax-breakdown")) {
      $("stat-tax-breakdown").textContent = isAdmin
        ? `CGST ${formatMoney(totalCgst)} + SGST ${formatMoney(totalSgst)}`
        : rangeLabel;
    }
    $("stat-total-kots").textContent = String(kots.length);
    $("stat-total-canceled").textContent = String(canceledBills.length);
    const canceledAmtEl = $("stat-canceled-amount");
    if (canceledAmtEl) {
      canceledAmtEl.textContent = isAdmin ? `Value: ${formatMoney(totalCanceledAmt)}` : rangeLabel;
    }
    if ($("stat-bills-range")) $("stat-bills-range").textContent = rangeLabel;
    if ($("stat-revenue-range")) $("stat-revenue-range").textContent = rangeLabel;
    if ($("stat-kots-range")) $("stat-kots-range").textContent = rangeLabel;

    const billsSubtabBadge = $("bills-subtab-badge");
    if (billsSubtabBadge) billsSubtabBadge.textContent = String(bills.length);
    const canceledSubtabBadge = $("canceled-subtab-badge");
    if (canceledSubtabBadge) canceledSubtabBadge.textContent = String(canceledBills.length);
    const kotsSubtabBadge = $("kots-subtab-badge");
    if (kotsSubtabBadge) kotsSubtabBadge.textContent = String(kots.length);

    $("bills-list-wrap").classList.toggle("hidden", state.historySubtab !== "bills");
    $("canceled-bills-list-wrap").classList.toggle("hidden", state.historySubtab !== "canceled");
    $("kots-list-wrap").classList.toggle("hidden", state.historySubtab !== "kots");

    const q = state.billsSearch.trim().toLowerCase();

    // Saved Bills Table
    const billsWrap = $("bills-list-wrap");
    if (bills.length === 0) {
      state.currentSavedBillsList = [];
      billsWrap.innerHTML = isViewingToday
        ? `
          <div class="empty-state">
            <h3>No saved bills for Today yet</h3>
            <p>Settle a Dine-In table or save a Parcel / Delivery bill to see it here.${isAdmin ? " Use the date selector above to view previous days." : ""}</p>
            <button type="button" class="btn btn-primary" data-action="go-tables">Go to Tables</button>
          </div>
        `
        : `
          <div class="empty-state">
            <h3>No saved bills for ${escapeHtml(rangeLabel)}</h3>
            <p>No bills were recorded during this date range.</p>
            <button type="button" class="btn btn-secondary" data-action="bills-view-today">Back to Today</button>
          </div>
        `;
    } else {
      const filteredBills = sortBillsAscending(
        bills.filter((b) => {
          if (!q) return true;
          const itemsText = (b.lines || []).map((l) => l.name).join(" ");
          const normType = normalizeOrderType(b.order_type || "Parcel");
          const dInfo = getBillDiscountInfo(b);
          const hay = `#${b.bill_number} token #${b.token_number ?? ""} ${normType} ${b.order_type || ""} ${b.table_label || ""} ${b.customer_name || ""} ${b.note || ""} ${b.payment_method || ""} ${dInfo.typeLabel} ${dInfo.detailLine} ${itemsText}`.toLowerCase();
          return hay.includes(q);
        })
      );
      state.currentSavedBillsList = filteredBills;

      if (filteredBills.length === 0) {
        billsWrap.innerHTML = `<div class="empty-state"><h3>No matching bills for ${escapeHtml(rangeLabel)}</h3><p>Try another keyword or adjust the date filter above.</p></div>`;
      } else {
        billsWrap.innerHTML = `
          <table class="data-table">
            <thead>
              <tr>
                <th>Bill #</th>
                <th>Type / Table</th>
                <th>Date &amp; Time</th>
                <th>Items &amp; Note</th>
                <th>Payment</th>
                <th class="num">Total</th>
                <th class="num">Actions</th>
              </tr>
            </thead>
            <tbody>
              ${filteredBills
                .map((b) => {
                  const summary = (b.lines || []).map((l) => `${l.quantity}× ${l.name}`).join(", ");
                  const isParcel = isParcelOrderType(b.order_type || "Parcel");
                  const discInfo = getBillDiscountInfo(b, b.currency);
                  return `
                    <tr class="clickable-bill-row" data-open-bill="${escapeHtml(b.id)}" tabindex="0" title="Click to open Bill #${escapeHtml(b.bill_number)}">
                      <td>
                        <strong>#${escapeHtml(b.bill_number)}</strong>
                        ${isParcel && b.token_number ? `<div class="muted-text">Token #${escapeHtml(b.token_number)}</div>` : ""}
                        ${b.edited ? `<div class="edited-bill-tag" title="Last edited: ${escapeHtml(formatDateTime(b.updated_at || ""))}">Edited${Number(b.edit_count || 0) > 1 ? ` (${escapeHtml(b.edit_count)})` : ""}</div>` : ""}
                      </td>
                      <td>${orderTypeBadgeHtml(b.order_type || "Parcel", b.table_label, b.token_number)}</td>
                      <td>${escapeHtml(formatDateTime(b.created_at))}</td>
                      <td>
                        <div>${escapeHtml(summary)}</div>
                        ${b.customer_name ? `<div class="muted-text">Customer: ${escapeHtml(b.customer_name)}</div>` : ""}
                        ${b.note ? `<div class="muted-text">Note: ${escapeHtml(b.note)}</div>` : ""}
                      </td>
                      <td>
                        <span class="badge badge-payment">${escapeHtml(b.payment_method)}</span>
                        ${
                          b.payment_method === "Split" && b.payment_split
                            ? `<div class="muted-text split-mini-text">${escapeHtml(formatPaymentSplitInline(b.payment_split, b.currency))}</div>`
                            : ""
                        }
                      </td>
                      <td class="num">
                        ${
                          discInfo.hasDiscount
                            ? `<div class="bill-totals-stack">
                                 <div class="bill-subtotal-mini">Subtotal: ${escapeHtml(formatMoney(discInfo.preDiscountSubtotal, b.currency))}</div>
                                 <div class="bill-discount-detail-line" title="Discount Details: ${escapeHtml(discInfo.typeLabel)}">${escapeHtml(discInfo.detailLine)}</div>
                                 <strong>Grand Total: ${escapeHtml(formatMoney(b.total, b.currency))}</strong>
                                 <div class="muted-text">Tax ${escapeHtml(b.tax_rate)}%</div>
                               </div>`
                            : `<strong>${escapeHtml(formatMoney(b.total, b.currency))}</strong>
                               <div class="muted-text">Tax ${escapeHtml(b.tax_rate)}%</div>`
                        }
                      </td>
                      <td class="num">
                        <div class="row-actions" style="justify-content:flex-end;">
                          <button type="button" class="btn btn-secondary btn-sm" data-open-bill="${escapeHtml(b.id)}">Open</button>
                          <button type="button" class="btn btn-secondary btn-sm" data-edit-bill="${escapeHtml(b.id)}">Edit</button>
                          <button type="button" class="btn btn-ghost btn-sm" data-view-bill="${escapeHtml(b.id)}">Receipt</button>
                          <button type="button" class="btn btn-danger-outline btn-sm" data-cancel-bill="${escapeHtml(b.id)}">Cancel Bill</button>
                        </div>
                      </td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        `;
      }
    }

    // Canceled Bills Table
    const canceledWrap = $("canceled-bills-list-wrap");
    if (canceledBills.length === 0) {
      canceledWrap.innerHTML = isViewingToday
        ? `
          <div class="empty-state">
            <h3>No canceled bills for Today</h3>
            <p>Canceled saved bills and canceled table or parcel orders for Today will appear here with full details.</p>
          </div>
        `
        : `
          <div class="empty-state">
            <h3>No canceled bills for ${escapeHtml(rangeLabel)}</h3>
            <p>No bills or orders were canceled during this date range.</p>
            <button type="button" class="btn btn-secondary" data-action="bills-view-today">Back to Today</button>
          </div>
        `;
    } else {
      const filteredCanceled = canceledBills.filter((cb) => {
        if (!q) return true;
        const itemsText = (cb.lines || []).map((l) => l.name).join(" ");
        const hay = `#${cb.bill_number ?? ""} ${cb.order_type || ""} ${cb.table_label || ""} ${cb.cancel_source || ""} ${cb.cancel_reason || ""} ${cb.customer_name || ""} ${cb.note || ""} ${cb.payment_method || ""} ${itemsText}`.toLowerCase();
        return hay.includes(q);
      });
      canceledWrap.innerHTML = buildCanceledBillsTableHtml(
        filteredCanceled,
        state.data?.settings?.currency,
        `<div class="empty-state"><h3>No matching canceled bills for ${escapeHtml(rangeLabel)}</h3><p>Try another keyword or adjust the date filter above.</p></div>`
      );
    }

    // KOT History Table
    const kotsWrap = $("kots-list-wrap");
    if (kots.length === 0) {
      kotsWrap.innerHTML = isViewingToday
        ? `
          <div class="empty-state">
            <h3>No KOTs generated for Today yet</h3>
            <p>Open any table (G1–G20 or A1–A8), add items, and click <strong>Save &amp; Print KOT</strong>.${isAdmin ? " Use the date selector above to view previous days." : ""}</p>
            <button type="button" class="btn btn-primary" data-action="go-tables">Open Tables Floor</button>
          </div>
        `
        : `
          <div class="empty-state">
            <h3>No KOTs generated for ${escapeHtml(rangeLabel)}</h3>
            <p>No kitchen order tickets were recorded during this date range.</p>
            <button type="button" class="btn btn-secondary" data-action="bills-view-today">Back to Today</button>
          </div>
        `;
    } else {
      const filteredKots = kots.filter((k) => {
        if (!q) return true;
        const changesText = (k.changes || []).map((c) => c.name).join(" ");
        const hay = `kot #${k.kot_number} token #${k.token_number ?? ""} ${k.table_label || ""} ${k.order_type || ""} ${k.note || ""} ${changesText}`.toLowerCase();
        return hay.includes(q);
      });

      if (filteredKots.length === 0) {
        kotsWrap.innerHTML = `<div class="empty-state"><h3>No matching KOTs for ${escapeHtml(rangeLabel)}</h3><p>Try another keyword or adjust the date filter above.</p></div>`;
      } else {
        kotsWrap.innerHTML = `
          <table class="data-table">
            <thead>
              <tr>
                <th>KOT #</th>
                <th>Table / Type</th>
                <th>Kind</th>
                <th>Time</th>
                <th>Kitchen Items (Delta)</th>
                <th class="num">Action</th>
              </tr>
            </thead>
            <tbody>
              ${filteredKots
                .map((k) => {
                  const summary = (k.changes || [])
                    .map((c) => {
                      const sign = c.delta > 0 ? `+${c.delta}` : `${c.delta}`;
                      return `${sign} ${c.name} (${c.action})`;
                    })
                    .join(", ");
                  return `
                    <tr>
                      <td>
                        <strong>KOT #${escapeHtml(k.kot_number)}</strong>
                        ${k.token_number ? `<div class="muted-text">Token #${escapeHtml(k.token_number)}</div>` : ""}
                      </td>
                      <td>${orderTypeBadgeHtml(k.order_type || "Dine-In", k.table_id ? k.table_label : "", k.token_number)}</td>
                      <td>
                        <span class="badge ${k.is_update ? "badge-dinein" : "badge-available"}">
                          ${k.is_update ? "UPDATE" : "NEW"}
                        </span>
                      </td>
                      <td>${escapeHtml(formatDateTime(k.created_at))}</td>
                      <td>
                        <div>${escapeHtml(summary)}</div>
                        ${k.note ? `<div class="muted-text">Note: ${escapeHtml(k.note)}</div>` : ""}
                      </td>
                      <td class="num">
                        <button type="button" class="btn btn-ghost btn-sm" data-view-kot="${escapeHtml(k.id)}">View / Print KOT</button>
                      </td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        `;
      }
    }
  }

  // ================= MODALS =================

  function openModal(id) {
    $(id).classList.remove("hidden");
  }

  function closeModal(id) {
    $(id).classList.add("hidden");
    if (id === "devices-modal") {
      if (devicesModalRefreshIntervalId) {
        clearInterval(devicesModalRefreshIntervalId);
        devicesModalRefreshIntervalId = null;
      }
      state.renamingDeviceIp = "";
      resetHostShutdownConfirm();
    }
  }

  function renderColorSwatches() {
    $("cat-color-picker").innerHTML = CATEGORY_COLORS.map(
      (c) => `
        <button type="button"
          class="color-swatch ${state.selectedCategoryColor === c ? "selected" : ""}"
          style="background:${c}"
          data-color="${c}"
          aria-label="Select color ${c}"></button>
      `
    ).join("");
  }

  function updateSectionPreview() {
    const prefix = ($("section-prefix").value || "").trim().toUpperCase().replace(/[^A-Z]/g, "");
    const menuVal = $("section-menu-profile").value || "default";
    const menuLabel = getMenuProfileLabel(menuVal);
    const box = $("section-preview-box");
    const customIdsField = $("section-table-ids-field");
    const usingCustomIds = Boolean(customIdsField && !customIdsField.classList.contains("hidden"));

    if (usingCustomIds) {
      const parsedIds = normalizeCustomTableIds($("section-table-ids")?.value || "");
      if (parsedIds.length === 0) {
        box.innerHTML = `Enter comma-separated table / room IDs (e.g., <strong>R-101, R-102, R-201</strong>).`;
        return;
      }
      const range = formatSectionRange({ table_ids: parsedIds });
      box.innerHTML = `Manages <strong>${escapeHtml(parsedIds.length)} ${parsedIds.length === 1 ? "table" : "tables"}</strong> (<strong>${escapeHtml(range)}</strong>) using <strong>${escapeHtml(menuLabel)}</strong>.`;
      return;
    }

    const count = Math.max(1, Math.min(100, parseInt($("section-table-count").value, 10) || 1));
    if (!prefix) {
      box.innerHTML = `Enter a table prefix (e.g., <strong>B</strong> or <strong>T</strong>) to preview generated tables.`;
      return;
    }
    const range = count > 1 ? `${prefix}1 – ${prefix}${count}` : `${prefix}1`;
    box.innerHTML = `Generates <strong>${escapeHtml(count)} ${count === 1 ? "table" : "tables"}</strong> (<strong>${escapeHtml(range)}</strong>) using <strong>${escapeHtml(menuLabel)}</strong>.`;
  }

  function getTableMenuProfile(tbl) {
    if (!tbl) return "default";
    const sec = getTableSectionById(tbl.section);
    if (sec && sec.menu_profile) return sec.menu_profile;
    if (tbl.menu_profile) return tbl.menu_profile;
    const tidUp = String(tbl.id || "").toUpperCase();
    return tidUp.startsWith("A") || tidUp.startsWith("R-") ? "a_section" : "default";
  }

  function openChangeTableModal(sourceTableId) {
    const tables = getTablesMap();
    const tbl = tables[sourceTableId];
    if (
      !tbl ||
      (tbl.status !== "running" && tbl.status !== "billed") ||
      !tbl.order ||
      !Array.isArray(tbl.order.lines) ||
      tbl.order.lines.length === 0
    ) {
      toast("Only occupied (Running or Billed) tables can be moved.", "error");
      return;
    }

    state.changeTableSourceId = tbl.id;
    state.changeTableTargetId = "";
    showError($("change-table-error"), "");

    const unsavedEl = $("change-table-unsaved-note");
    if (unsavedEl) {
      const isViewingThisTable =
        state.activeView === "billing" &&
        state.orderType === "Dine-In" &&
        state.activeTableId === tbl.id;
      const curTax = Number($("bill-tax-rate")?.value ?? tbl.order.tax_rate ?? 0);
      const savedTax = Number(tbl.order.tax_rate ?? state.data?.settings?.default_tax_rate ?? 0);
      const savedDiscType = tbl.order.discount_type || "fixed";
      const savedDiscVal = Number(tbl.order.discount_value || 0);
      const hasUnsavedTaxOrDisc =
        isViewingThisTable &&
        (Math.abs(curTax - savedTax) > 0.001 ||
          state.discountType !== savedDiscType ||
          Math.abs(Number(state.discountValue || 0) - savedDiscVal) > 0.001);
      const hasUnsavedHere =
        isViewingThisTable && (computePendingKotDeltas().count > 0 || hasUnsavedTaxOrDisc);
      if (hasUnsavedHere) {
        unsavedEl.textContent =
          "Note: You have unsaved edits on this table. Save KOT / Print Bill first to include them, or continue to move the currently saved order.";
        unsavedEl.classList.remove("hidden");
      } else {
        unsavedEl.textContent = "";
        unsavedEl.classList.add("hidden");
      }
    }

    renderChangeTableModalBody();
    openModal("change-table-modal");
  }

  function renderChangeTableModalBody() {
    const tables = getTablesMap();
    const srcTbl = tables[state.changeTableSourceId];
    if (!srcTbl || !srcTbl.order) return;

    const srcStatus = srcTbl.status === "billed" ? "billed" : "running";
    const srcStatusLabel = srcStatus === "billed" ? "Billed" : "Running Order";
    const srcProfile = getTableMenuProfile(srcTbl);
    const srcMenuLabel = getMenuProfileShortLabel(srcProfile);
    const itemCount = (srcTbl.order.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
    const totalFormatted = formatMoney(srcTbl.order.total);
    const kotCount = Array.isArray(srcTbl.order.kot_numbers) ? srcTbl.order.kot_numbers.length : 0;

    $("change-table-modal-title").textContent = `Change Table — ${srcTbl.label}`;
    $("change-table-summary").innerHTML = `
      <div class="shift-source-title">Move Order from <strong>Table ${escapeHtml(srcTbl.label)}</strong> to:</div>
      <div class="shift-source-meta">
        <span class="context-status-badge ctx-${srcStatus}">${srcStatusLabel}</span>
        <span>${itemCount} ${itemCount === 1 ? "item" : "items"}</span>
        <span>&bull; <strong>${escapeHtml(totalFormatted)}</strong></span>
        ${kotCount > 0 ? `<span>&bull; ${kotCount} KOT${kotCount > 1 ? "s" : ""}</span>` : ""}
        <span class="shift-section-menu-tag">${escapeHtml(srcMenuLabel)}</span>
      </div>
    `;

    const sections = getTableSections();
    let totalAvailable = 0;
    const sectionBlocks = sections.map((sec) => {
      const secProfile = sec.menu_profile || "default";
      const secMenuLabel = getMenuProfileShortLabel(secProfile);
      const isDiffMenu = secProfile !== srcProfile;
      const availIds = getSectionTableIds(sec).filter((id) => {
        if (id === srcTbl.id) return false;
        const t = tables[id];
        if (!t) return false;
        return (t.status || "available") === "available" && !t.order;
      });
      totalAvailable += availIds.length;

      const chipsHtml =
        availIds.length > 0
          ? `<div class="shift-table-grid">
              ${availIds
                .map((id) => {
                  const isSel = state.changeTableTargetId === id;
                  return `<button type="button" class="shift-table-chip ${isSel ? "is-selected" : ""}" data-select-target-table="${escapeHtml(id)}" aria-pressed="${isSel ? "true" : "false"}">${escapeHtml(id)}</button>`;
                })
                .join("")}
            </div>`
          : `<div class="shift-section-empty">No available tables in this section.</div>`;

      return `
        <div class="shift-section-group">
          <div class="shift-section-head">
            <span class="shift-section-name">${escapeHtml(sec.name)} (${escapeHtml(formatSectionRange(sec))})</span>
            <span class="shift-section-badges">
              <span class="shift-section-menu-tag ${isDiffMenu ? "is-diff-menu" : ""}">${escapeHtml(secMenuLabel)}${isDiffMenu ? " • Auto-Reprice" : ""}</span>
              <span class="shift-section-avail-count">${availIds.length} Available</span>
            </span>
          </div>
          ${chipsHtml}
        </div>
      `;
    });

    const listEl = $("change-table-sections-list");
    if (totalAvailable === 0) {
      listEl.innerHTML = `
        <div class="empty-state" style="padding: 24px 12px;">
          <h3>No available tables</h3>
          <p>All tables across every section are currently occupied. Free up a table first to move this order.</p>
        </div>
      `;
    } else {
      listEl.innerHTML = sectionBlocks.join("");
    }

    const priceNoticeEl = $("change-table-price-notice");
    const confirmBtn = $("confirm-change-table-btn");
    const targetTbl = state.changeTableTargetId ? tables[state.changeTableTargetId] : null;
    if (targetTbl && (targetTbl.status || "available") === "available" && !targetTbl.order) {
      const dstProfile = getTableMenuProfile(targetTbl);
      const dstMenuLabel = getMenuProfileShortLabel(dstProfile);
      const sameMenu = dstProfile === srcProfile;
      priceNoticeEl.classList.remove("hidden");
      priceNoticeEl.classList.toggle("is-reprice", !sameMenu);
      priceNoticeEl.textContent = sameMenu
        ? `Same menu (${dstMenuLabel}): All existing item prices, discounts, GST, and KOTs will transfer as-is.`
        : `Different menu (${srcMenuLabel} → ${dstMenuLabel}): Item prices and bill total will automatically recalculate using ${dstMenuLabel} prices.`;
      confirmBtn.disabled = false;
      confirmBtn.textContent = `Move to Table ${targetTbl.label}`;
    } else {
      priceNoticeEl.classList.add("hidden");
      priceNoticeEl.textContent = "";
      confirmBtn.disabled = true;
      confirmBtn.textContent = "Select an Available Table";
    }
  }

  async function confirmChangeTable() {
    const sourceId = state.changeTableSourceId;
    const targetId = state.changeTableTargetId;
    if (!sourceId || !targetId) return;

    showError($("change-table-error"), "");
    const btn = $("confirm-change-table-btn");
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Moving...";

    try {
      const res = await api(`/api/tables/${encodeURIComponent(sourceId)}/transfer`, {
        method: "POST",
        body: { target_table_id: targetId },
      });

      const wasViewingSource =
        state.orderType === "Dine-In" && state.activeTableId === sourceId;

      closeModal("change-table-modal");
      state.changeTableSourceId = "";
      state.changeTableTargetId = "";

      await refreshState();

      if (wasViewingSource) {
        loadTableIntoTicket(targetId);
        if (!res.same_menu) {
          resetBillingCatalogFilterToDefault();
          renderBillingCatalog();
        }
      }

      if (res.same_menu) {
        toast(`Moved order from Table ${sourceId} to Table ${targetId}.`, "success");
      } else {
        const oldTot = formatMoney(res.previous_total);
        const newTot = formatMoney(res.new_total);
        const extra =
          res.unmatched_count > 0
            ? ` (${res.unmatched_count} item(s) kept original price)`
            : "";
        toast(
          `Moved Table ${sourceId} → Table ${targetId}. Prices recalculated for ${res.target_menu_name} (${oldTot} → ${newTot})${extra}.`,
          "success"
        );
      }
    } catch (err) {
      const msg =
        err && err.status === 404 && /table action not found/i.test(err.message || "")
          ? "Table action not found — the running POS server needs a restart to load the latest backend. Close the POS terminal window and relaunch Start-POS.bat."
          : err.message || "Could not move table order.";
      showError($("change-table-error"), msg);
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  function openTableSectionModal(section = null) {
    showError($("table-section-error"), "");
    const isEdit = Boolean(section);
    const customIds = isEdit ? normalizeCustomTableIds(section.table_ids) : [];
    const hasCustomIds = customIds.length > 0;
    $("section-edit-id").value = isEdit ? section.id : "";
    $("section-name").value = isEdit ? section.name || "" : "";
    $("section-prefix").value = isEdit ? section.prefix || section.id : "";
    $("section-prefix").disabled = isEdit;
    $("section-table-count").value = isEdit ? String(hasCustomIds ? customIds.length : section.table_count || 1) : "10";
    $("section-table-count").required = !hasCustomIds;
    if ($("section-table-count-field")) {
      $("section-table-count-field").classList.toggle("hidden", hasCustomIds);
    }
    if ($("section-table-ids-field")) {
      $("section-table-ids-field").classList.toggle("hidden", !hasCustomIds);
    }
    if ($("section-table-ids")) {
      $("section-table-ids").value = hasCustomIds ? customIds.join(", ") : "";
      $("section-table-ids").required = hasCustomIds;
    }
    populateMenuProfileSelect(
      $("section-menu-profile"),
      isEdit ? section.menu_profile || "default" : "default",
      { includeBoth: false }
    );
    $("table-section-modal-title").textContent = isEdit ? `Edit Section — ${section.name}` : "Add New Section";
    $("save-section-btn").textContent = isEdit ? "Save Changes" : "Create Section";
    $("modal-delete-section-btn").classList.toggle("hidden", !isEdit || Boolean(section?.is_default));
    updateSectionPreview();
    openModal("table-section-modal");
    setTimeout(() => $("section-name").focus(), 40);
  }

  async function handleTableSectionSubmit(e) {
    e.preventDefault();
    showError($("table-section-error"), "");
    const editId = $("section-edit-id").value.trim();
    const name = $("section-name").value.trim();
    const prefix = $("section-prefix").value.trim().toUpperCase();
    const menuProfile = $("section-menu-profile").value;
    const customIdsField = $("section-table-ids-field");
    const usingCustomIds = Boolean(editId && customIdsField && !customIdsField.classList.contains("hidden"));
    const customIds = usingCustomIds ? normalizeCustomTableIds($("section-table-ids")?.value || "") : [];
    const tableCount = usingCustomIds ? customIds.length : parseInt($("section-table-count").value, 10);

    if (!name) {
      showError($("table-section-error"), "Section name is required.");
      return;
    }
    if (!editId && !/^[A-Z]{1,4}$/.test(prefix)) {
      showError($("table-section-error"), "Table prefix must be 1 to 4 letters (e.g., B, T, AC, VIP).");
      return;
    }
    if (usingCustomIds) {
      if (customIds.length < 1 || customIds.length > 100) {
        showError($("table-section-error"), "Enter between 1 and 100 valid table / room IDs (e.g., R-101, R-102, R-201).");
        return;
      }
    } else if (Number.isNaN(tableCount) || tableCount < 1 || tableCount > 100) {
      showError($("table-section-error"), "Number of tables must be between 1 and 100.");
      return;
    }

    const btn = $("save-section-btn");
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Saving...";

    try {
      if (editId) {
        const payload = usingCustomIds
          ? { name, table_count: customIds.length, table_ids: customIds, menu_profile: menuProfile }
          : { name, table_count: tableCount, menu_profile: menuProfile };
        await api(`/api/table-sections/${encodeURIComponent(editId)}`, {
          method: "PUT",
          body: payload,
        });
        closeModal("table-section-modal");
        await refreshState();
        toast(`Section "${name}" updated.`, "success");
      } else {
        const res = await api("/api/table-sections", {
          method: "POST",
          body: { name, prefix, table_count: tableCount, menu_profile: menuProfile },
        });
        closeModal("table-section-modal");
        await refreshState();
        const range = tableCount > 1 ? `${prefix}1–${prefix}${tableCount}` : `${prefix}1`;
        toast(`Created "${res.section.name}" (${range}).`, "success");
      }
    } catch (err) {
      showError($("table-section-error"), err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  async function deleteTableSection(sec) {
    if (!sec || sec.is_default) return;
    const range = formatSectionRange(sec);
    if (!window.confirm(`Delete custom section "${sec.name}" (${range})?`)) return;
    try {
      await api(`/api/table-sections/${encodeURIComponent(sec.id)}`, { method: "DELETE" });
      if (String(state.tableSectionFilter) === String(sec.id)) {
        state.tableSectionFilter = "all";
      }
      if (state.activeTableId && getSectionTableIds(sec).includes(state.activeTableId)) {
        state.activeTableId = "";
        state.cart = {};
        state.cartBaselineSent = {};
      }
      closeModal("table-section-modal");
      await refreshState();
      toast(`Section "${sec.name}" deleted.`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openMenuCardModal(card = null) {
    showError($("menu-card-error"), "");
    const isEdit = Boolean(card);
    $("menu-card-edit-id").value = isEdit ? card.id : "";
    $("menu-card-name").value = isEdit ? card.name || "" : "";
    $("menu-card-copy-field").classList.toggle("hidden", isEdit);

    if (!isEdit) {
      const allItems = state.data?.items || [];
      const copySelect = $("menu-card-copy-from");
      const opts = [`<option value="">Start Empty (0 items)</option>`];
      for (const c of getMenuCards()) {
        const count = allItems.filter((i) => getItemMenuProfile(i) === c.id).length;
        opts.push(
          `<option value="${escapeHtml(c.id)}">Copy from ${escapeHtml(c.name)} (${count} ${count === 1 ? "item" : "items"})</option>`
        );
      }
      copySelect.innerHTML = opts.join("");
      copySelect.value = "";
    }

    $("menu-card-modal-title").textContent = isEdit ? `Rename Menu Card` : "Add New Menu Card";
    $("save-menu-card-btn").textContent = isEdit ? "Save Name" : "Create Menu Card";
    openModal("menu-card-modal");
    setTimeout(() => $("menu-card-name").focus(), 40);
  }

  async function handleMenuCardSubmit(e) {
    e.preventDefault();
    showError($("menu-card-error"), "");
    const editId = $("menu-card-edit-id").value.trim();
    const name = $("menu-card-name").value.trim();
    const copyFrom = $("menu-card-copy-from").value;

    if (!name) {
      showError($("menu-card-error"), "Menu Card name is required.");
      return;
    }

    const btn = $("save-menu-card-btn");
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Saving...";

    try {
      if (editId) {
        await api(`/api/menu-cards/${encodeURIComponent(editId)}`, {
          method: "PUT",
          body: { name },
        });
        closeModal("menu-card-modal");
        await refreshState();
        toast(`Menu Card renamed to "${name}".`, "success");
      } else {
        const res = await api("/api/menu-cards", {
          method: "POST",
          body: { name, copy_from: copyFrom },
        });
        state.activeMenuProfile = res.menu_card.id;
        state.menuCategoryFilter = "all";
        state.selectedMenuItemIds.clear();
        closeModal("menu-card-modal");
        await refreshState();
        await ensureFavouriteCategoriesClient();
        const copiedMsg =
          res.copied_items > 0
            ? ` with ${res.copied_items} copied item(s)`
            : " (empty — ready to add items)";
        toast(`Created Menu Card "${res.menu_card.name}"${copiedMsg}.`, "success");
      }
    } catch (err) {
      showError($("menu-card-error"), err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  async function deleteActiveMenuCard() {
    const card = getMenuCardById(state.activeMenuProfile);
    if (!card || card.is_default) return;
    const itemCount = (state.data?.items || []).filter(
      (i) => getItemMenuProfile(i) === card.id
    ).length;
    if (
      !window.confirm(
        `Delete custom Menu Card "${card.name}" and its ${itemCount} item(s)?\n\nOther menu cards will not be affected.`
      )
    ) {
      return;
    }
    try {
      await api(`/api/menu-cards/${encodeURIComponent(card.id)}`, { method: "DELETE" });
      state.activeMenuProfile = "default";
      state.menuCategoryFilter = "all";
      state.selectedMenuItemIds.clear();
      await refreshState();
      toast(`Menu Card "${card.name}" deleted.`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openCategoryModal(category = null) {
    showError($("category-form-error"), "");
    const profile = category ? getItemMenuProfile(category) : "all";
    $("cat-id").value = category ? category.id : "";
    populateMenuProfileSelect($("cat-menu-profile"), profile, {
      includeAll: !category,
      allId: "cat-profile-all-opt",
    });
    $("cat-menu-profile").disabled = Boolean(category);
    $("cat-name").value = category ? category.name : "";
    state.selectedCategoryColor = category ? category.color : CATEGORY_COLORS[0];
    $("category-modal-title").textContent = category ? "Edit Category" : "Add Category";
    renderColorSwatches();
    openModal("category-modal");
    setTimeout(() => $("cat-name").focus(), 40);
  }

  function updateBulkDeleteButton() {
    const btn = $("bulk-delete-items-btn");
    if (!btn) return;
    const count = state.selectedMenuItemIds.size;
    btn.classList.toggle("hidden", count === 0);
    btn.textContent = `Delete Selected (${count})`;
  }

  function findMatchingCategoryIdInProfile(menuProfile, preferredCategoryId) {
    if (preferredCategoryId === "") return "";
    if (!preferredCategoryId) return null;
    const trimmedPreferred = String(preferredCategoryId).trim();
    if (!trimmedPreferred) return "";
    const allCats = state.data?.categories || [];
    const profileCats = getBillingCategoriesForProfile(menuProfile).filter(
      (c) => !isFavouriteCategory(c)
    );
    const exactIdMatch = profileCats.find((c) => String(c.id).trim() === trimmedPreferred);
    if (exactIdMatch) {
      return exactIdMatch.id;
    }
    const sourceCat = allCats.find((c) => String(c.id).trim() === trimmedPreferred);
    const targetNameSource = sourceCat && !isFavouriteCategory(sourceCat) ? sourceCat.name : trimmedPreferred;
    const normKey = normalizeCategoryNameKey(targetNameSource);
    const looseKey = normalizeCategoryLooseKey(targetNameSource);
    if (normKey) {
      const nameMatch =
        profileCats.find((c) => normalizeCategoryNameKey(c.name) === normKey) ||
        profileCats.find((c) => normalizeCategoryLooseKey(c.name) === looseKey);
      if (nameMatch) return nameMatch.id;
    }
    return null;
  }

  function populateCategorySelectEl(selectEl, menuProfile, preferredCategoryId = null, opts = {}) {
    const categories = getBillingCategoriesForProfile(menuProfile).filter(
      (c) => !isFavouriteCategory(c)
    );
    selectEl.innerHTML =
      `<option value="">— Select Main Category (Optional) —</option>` +
      categories.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join("");

    if (preferredCategoryId === "") {
      selectEl.value = "";
    } else if (preferredCategoryId) {
      const trimmedPreferred = String(preferredCategoryId).trim();
      const matched =
        categories.find((c) => String(c.id).trim() === trimmedPreferred) ||
        categories.find((c) => normalizeCategoryNameKey(c.name) === normalizeCategoryNameKey(trimmedPreferred)) ||
        categories.find((c) => normalizeCategoryLooseKey(c.name) === normalizeCategoryLooseKey(trimmedPreferred)) ||
        null;
      if (matched) {
        selectEl.value = matched.id;
      } else if (opts.preferEmpty) {
        selectEl.value = "";
      } else {
        selectEl.value = categories[0]?.id || "";
      }
    } else if (opts.preferEmpty) {
      selectEl.value = "";
    } else {
      selectEl.value = categories[0]?.id || "";
    }
  }

  function populateItemCategoryOptions(menuProfile, preferredCategoryId = null, opts = {}) {
    const isBoth = menuProfile === "both";
    $("item-single-section").classList.toggle("hidden", isBoth);
    $("item-both-section").classList.toggle("hidden", !isBoth);
    if (isBoth) {
      populateCategorySelectEl(
        $("item-cat-default"),
        "default",
        findMatchingCategoryIdInProfile("default", preferredCategoryId),
        opts
      );
      populateCategorySelectEl(
        $("item-cat-ac"),
        "a_section",
        findMatchingCategoryIdInProfile("a_section", preferredCategoryId),
        opts
      );
    } else {
      populateCategorySelectEl(
        $("item-category"),
        menuProfile,
        findMatchingCategoryIdInProfile(menuProfile, preferredCategoryId),
        opts
      );
    }
  }

  function updateItemLinkHint() {
    const hintEl = $("item-link-hint");
    if (!hintEl) return;
    const isEditing = Boolean($("item-id")?.value);
    const rawName = String($("item-name")?.value || "").trim();
    if (isEditing || !rawName) {
      hintEl.textContent = "";
      hintEl.classList.add("hidden");
      return;
    }
    const norm = normalizeItemNameKey(rawName);
    const selectedProfile = $("item-menu-profile")?.value || "default";
    const profilesToCheck = selectedProfile === "both" ? ["default", "a_section"] : [selectedProfile];
    const catsById = getCategoryMap();
    const matches = [];

    for (const prof of profilesToCheck) {
      const selectedCid =
        selectedProfile === "both"
          ? prof === "default"
            ? $("item-cat-default")?.value || ""
            : $("item-cat-ac")?.value || ""
          : $("item-category")?.value || "";
      const profMatches = (state.data?.items || []).filter(
        (it) => getItemMenuProfile(it) === prof && normalizeItemNameKey(it.name) === norm
      );
      if (profMatches.length === 0) continue;
      let hit = null;
      if (selectedCid) {
        hit =
          profMatches.find((it) => String(it.category_id || "").trim() === selectedCid) ||
          profMatches.find((it) => !String(it.category_id || "").trim()) ||
          null;
      } else {
        hit = profMatches.find((it) => Boolean(String(it.category_id || "").trim())) || profMatches[0];
      }
      if (hit) {
        const hitCat = catsById[hit.category_id];
        const catLabel = hitCat && !isFavouriteCategory(hitCat) ? hitCat.name : "Favourite";
        matches.push(
          `${getMenuProfileShortLabel(prof)}: "${hit.name}" (${catLabel}, ${formatMoney(hit.price)})`
        );
      }
    }

    if (matches.length > 0) {
      hintEl.textContent = `Linked Item Match: ${matches.join(" • ")}. Saving will link & update the existing shared item instead of creating a duplicate.`;
      hintEl.classList.remove("hidden");
    } else {
      hintEl.textContent = "";
      hintEl.classList.add("hidden");
    }
  }

  function openItemModal(item = null, defaultCategoryId = null, defaultMenuProfile = null) {
    showError($("item-form-error"), "");
    const profile = item
      ? getItemMenuProfile(item)
      : defaultMenuProfile || state.activeMenuProfile || "default";

    const allCats = state.data?.categories || [];
    const defaultCatObj = defaultCategoryId
      ? allCats.find((c) => String(c.id).trim() === String(defaultCategoryId).trim()) || null
      : null;
    const openedFromFav = Boolean(!item && defaultCatObj && isFavouriteCategory(defaultCatObj));
    const profileCats = getBillingCategoriesForProfile(profile);
    const { catMap, catByLowerName, catByLooseName, allCatById } = buildCategoryLookup(profileCats);
    const resolvedItemCat = item
      ? getMainCategoryForItem(item, catMap, catByLowerName, allCatById, catByLooseName)
      : null;
    const initialCategoryId = item
      ? resolvedItemCat
        ? resolvedItemCat.id
        : ""
      : openedFromFav
        ? ""
        : defaultCategoryId;

    populateMenuProfileSelect($("item-menu-profile"), profile, {
      includeBoth: !item,
      bothId: "item-profile-both-opt",
    });
    populateItemCategoryOptions(profile, initialCategoryId, { preferEmpty: openedFromFav });

    $("item-id").value = item ? item.id : "";
    $("item-name").value = item ? item.name : "";
    $("item-price").value =
      item && item.price !== null && item.price !== undefined
        ? Number(item.price).toFixed(2)
        : "";
    $("item-price-default").value = "";
    $("item-price-ac").value = "";
    $("item-description").value = item ? item.description || "" : "";
    if ($("item-is-favourite")) {
      $("item-is-favourite").checked = item ? isItemFavourite(item) : openedFromFav;
    }
    $("item-available").checked = item ? Boolean(item.available) : true;
    $("item-tax-exempt").checked = item ? Boolean(item.tax_exempt) : false;
    $("item-modal-title").textContent = item ? "Edit Menu Item" : "Add Menu Item";
    $("modal-delete-item-btn").classList.toggle("hidden", !item);
    updateItemLinkHint();
    openModal("item-modal");
    setTimeout(() => $("item-name").focus(), 40);
  }

  function resetDiscountControls(type = "fixed", value = 0) {
    state.discountType = type === "percent" ? "percent" : "fixed";
    const typeSelect = $("bill-discount-type");
    if (typeSelect) {
      typeSelect.value = state.discountType;
    }
    const inp = $("bill-discount-value");
    if (inp) {
      const num = Number(value || 0);
      inp.value = num > 0 ? String(num) : "0";
      inp.max = state.discountType === "percent" ? "100" : "";
    }
  }

  function getCurrentCartSubtotal() {
    const itemsById = {};
    for (const item of state.data?.items || []) {
      itemsById[item.id] = item;
    }
    let subtotal = 0;
    for (const [id, qty] of Object.entries(state.cart)) {
      if (qty <= 0) continue;
      const menuItem = itemsById[id] || PARCEL_PACKING_DEFAULTS[id];
      const baseInfo = state.cartBaselineSent[id];
      const price = menuItem
        ? PARCEL_PACKING_DEFAULTS[id]
          ? Number(menuItem.price)
          : getEffectiveItemPrice(menuItem)
        : baseInfo
          ? Number(baseInfo.unit_price || 0)
          : 0;
      subtotal += roundMoney(price * qty);
    }
    return roundMoney(subtotal);
  }

  function getCurrentDiscountPayload() {
    const subtotal = getCurrentCartSubtotal();
    const disc = getValidatedDiscount(subtotal, false);
    return {
      discount_type: disc.discountType,
      discount_value: disc.discountValue,
    };
  }

  function getValidatedDiscount(subtotal, showWarning = false) {
    const inp = $("bill-discount-value");
    const raw = inp ? inp.value.trim() : "0";
    let val = raw === "" ? 0 : Number(raw);
    if (Number.isNaN(val) || val < 0) {
      val = 0;
      if (inp && raw !== "") inp.value = "0";
    }
    const type = state.discountType === "percent" ? "percent" : "fixed";
    if (type === "percent") {
      if (val > 100) {
        val = 100;
        if (inp) inp.value = "100";
        if (showWarning) toast("Percentage discount cannot exceed 100%.", "error");
      }
    } else if (subtotal > 0 && val > subtotal) {
      val = roundMoney(subtotal);
      if (inp) inp.value = String(val);
      if (showWarning) toast("Fixed discount cannot exceed the bill subtotal.", "error");
    } else if (subtotal <= 0 && val > 0) {
      val = 0;
    }
    return { discountType: type, discountValue: roundMoney(val) };
  }

  function computeGstAndRoundOff(
    subtotal,
    taxRate,
    taxableSubtotal = null,
    discountType = "fixed",
    discountValue = 0
  ) {
    const dType = discountType === "percent" ? "percent" : "fixed";
    let dVal = Number(discountValue || 0);
    if (Number.isNaN(dVal) || dVal < 0) dVal = 0;

    // Discounts are always exact pre-tax amounts (GST is NEVER added onto the discount).
    let discountAmount = 0;
    if (subtotal > 0 && dVal > 0) {
      if (dType === "percent") {
        dVal = Math.min(100, dVal);
        discountAmount = roundMoney((subtotal * dVal) / 100);
      } else {
        dVal = Math.min(subtotal, dVal);
        discountAmount = roundMoney(dVal);
      }
    }
    discountAmount = Math.min(subtotal, Math.max(0, discountAmount));
    const netSubtotal = Math.max(0, roundMoney(subtotal - discountAmount));

    const rawTaxable =
      taxableSubtotal === null || taxableSubtotal === undefined
        ? roundMoney(subtotal)
        : roundMoney(Math.min(subtotal, Math.max(0, taxableSubtotal)));
    const nonGstSubtotal = Math.max(0, roundMoney(subtotal - rawTaxable));

    // GST is calculated strictly on the net taxable food amount after deducting the discount,
    // excluding non-GST charges (e.g., Parcel packing) and never taxing the discount itself.
    let taxBase = 0;
    if (subtotal > 0 && rawTaxable > 0 && netSubtotal > 0) {
      if (dType === "percent") {
        if (nonGstSubtotal <= 0) {
          taxBase = Math.max(0, roundMoney(rawTaxable - discountAmount));
        } else {
          const taxableDisc = roundMoney((rawTaxable * dVal) / 100);
          taxBase = Math.max(0, roundMoney(rawTaxable - taxableDisc));
        }
      } else {
        // Fixed ₹ discount deducts directly from taxable food subtotal first
        // (never diluted across non-GST parcel charges).
        taxBase = Math.max(0, roundMoney(rawTaxable - discountAmount));
      }
    }

    const halfRate = roundMoney(Number(taxRate || 0) / 2);
    const cgstAmount = roundMoney((taxBase * halfRate) / 100);
    const sgstAmount = roundMoney((taxBase * halfRate) / 100);
    const taxAmount = roundMoney(cgstAmount + sgstAmount);
    // Reconciles identically: rawTotal = rawTaxable - discountAmount + taxAmount + nonGstSubtotal
    const rawTotal = roundMoney(netSubtotal + taxAmount);
    const grandTotal = Math.max(0, Math.round(rawTotal));
    const roundOff = roundMoney(grandTotal - rawTotal);
    return {
      discountType: dType,
      discountValue: roundMoney(dVal),
      discountAmount,
      netSubtotal,
      rawTaxableSubtotal: rawTaxable,
      nonGstSubtotal,
      taxableSubtotal: taxBase,
      cgstRate: halfRate,
      cgstAmount,
      sgstRate: halfRate,
      sgstAmount,
      taxAmount,
      roundOff,
      grandTotal,
    };
  }

  function formatReceiptDateTime(isoStr) {
    const d = isoStr ? new Date(isoStr) : new Date();
    if (Number.isNaN(d.getTime())) {
      return { dateStr: isoStr || "", timeStr: "" };
    }
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yy = String(d.getFullYear()).slice(-2);
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return { dateStr: `${dd}/${mm}/${yy}`, timeStr: `${hh}:${min}` };
  }

  function formatRateLabel(rate) {
    const n = Number(rate || 0);
    return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
  }

  function formatSignedAmount(val) {
    const n = roundMoney(val || 0);
    if (n > 0) return `+${n.toFixed(2)}`;
    if (n < 0) return `-${Math.abs(n).toFixed(2)}`;
    return "0.00";
  }

  function openSettingsModal() {
    showError($("settings-form-error"), "");
    const s = state.data.settings || {};
    $("settings-restaurant").value = s.restaurant_name || "Happi Family Dhaba";
    $("settings-address1").value = s.address_line1 ?? "NH147, Thondavada,";
    $("settings-address2").value = s.address_line2 ?? "Chandragiri Mandal, Tirupati";
    $("settings-phone").value = s.phone ?? "7777801804/8500001978";
    $("settings-gstin").value = s.gstin ?? "37AHOPK4605N1ZU";
    $("settings-cashier").value = s.cashier_name || "biller";
    $("settings-currency").value = s.currency || "₹";
    $("settings-tax").value = s.default_tax_rate ?? 5;
    $("settings-reset-daily").checked = s.reset_bills_daily !== false;
    renderBackupInfo();
    refreshAutoBackupStatus();
    openModal("settings-modal");
  }

  function renderReceiptContent(bill) {
    const s = state.data?.settings || {};
    const cur = bill.currency || s.currency || "₹";
    const restaurantName = bill.restaurant_name || s.restaurant_name || "Happi Family Dhaba";
    const addr1 = bill.address_line1 !== undefined ? bill.address_line1 : (s.address_line1 ?? "NH147, Thondavada,");
    const addr2 = bill.address_line2 !== undefined ? bill.address_line2 : (s.address_line2 ?? "Chandragiri Mandal, Tirupati");
    const phone = bill.phone !== undefined ? bill.phone : (s.phone ?? "7777801804/8500001978");
    const gstin = bill.gstin !== undefined ? bill.gstin : (s.gstin ?? "37AHOPK4605N1ZU");
    const cashier = bill.cashier_name || s.cashier_name || "biller";
    const customerName = (bill.customer_name || "").trim();
    const customerPhone = (bill.customer_phone || "").trim();
    const customerLine = [customerName, customerPhone ? `(${customerPhone})` : ""].filter(Boolean).join(" ");

    const { dateStr, timeStr } = formatReceiptDateTime(bill.created_at);

    const tokenDisplay =
      bill.token_number !== undefined && bill.token_number !== null && bill.token_number !== ""
        ? bill.token_number
        : bill.kot_numbers && bill.kot_numbers.length
          ? bill.kot_numbers[0]
          : bill.bill_number;

    const orderTypeRaw = normalizeOrderType(bill.order_type || "Parcel");
    const orderDisplay =
      orderTypeRaw === "Dine-In"
        ? `Dine In${bill.table_label ? `: ${bill.table_label}` : ""}`
        : orderTypeRaw;

    const lines = bill.lines || [];
    const totalQty = lines.reduce((sum, l) => sum + Number(l.quantity || 0), 0);

    // Compute Discount, CGST/SGST & round-off cleanly (supports both newly saved bills and older bills)
    const subtotal = roundMoney(bill.pre_discount_subtotal ?? bill.subtotal ?? 0);
    const taxRateNum = Number(bill.tax_rate || 0);
    const discountType = bill.discount_type === "percent" ? "percent" : "fixed";
    const discountValue = Number(bill.discount_value || 0);
    const fallbackTaxable =
      bill.raw_taxable_subtotal !== undefined && bill.raw_taxable_subtotal !== null
        ? roundMoney(Math.min(subtotal, Math.max(0, Number(bill.raw_taxable_subtotal))))
        : roundMoney(
            lines.reduce((s, l) => s + (isLineTaxExempt(l) ? 0 : roundMoney(l.line_total || 0)), 0)
          );
    const nonGstSubtotal = Math.max(0, roundMoney(subtotal - fallbackTaxable));
    const calcFallback = computeGstAndRoundOff(
      subtotal,
      taxRateNum,
      fallbackTaxable,
      discountType,
      discountValue
    );
    let discountAmount, cgstRate, cgstAmount, sgstRate, sgstAmount, roundOff, grandTotal, netTaxableAmount;
    if (bill.cgst_amount !== undefined && bill.sgst_amount !== undefined && bill.round_off !== undefined) {
      discountAmount = roundMoney(bill.discount_amount || 0);
      cgstRate = bill.cgst_rate;
      cgstAmount = roundMoney(bill.cgst_amount);
      sgstRate = bill.sgst_rate;
      sgstAmount = roundMoney(bill.sgst_amount);
      roundOff = roundMoney(bill.round_off);
      grandTotal = roundMoney(bill.total);
      netTaxableAmount =
        bill.taxable_subtotal !== undefined && bill.taxable_subtotal !== null
          ? roundMoney(bill.taxable_subtotal)
          : calcFallback.taxableSubtotal;
    } else {
      discountAmount = calcFallback.discountAmount;
      cgstRate = calcFallback.cgstRate;
      cgstAmount = calcFallback.cgstAmount;
      sgstRate = calcFallback.sgstRate;
      sgstAmount = calcFallback.sgstAmount;
      roundOff = calcFallback.roundOff;
      grandTotal = calcFallback.grandTotal;
      netTaxableAmount = calcFallback.taxableSubtotal;
    }

    const discInfo = getBillDiscountInfo(
      {
        ...bill,
        subtotal,
        pre_discount_subtotal: bill.pre_discount_subtotal ?? subtotal,
        discount_type: discountType,
        discount_value: discountValue,
        discount_amount: discountAmount,
      },
      cur
    );
    const hasDiscount = discInfo.hasDiscount;
    const discountRowLabel = discInfo.lineLabel || "Discount";
    const hasGst = taxRateNum > 0;
    const taxTotalAmount = roundMoney(cgstAmount + sgstAmount);

    const discSummaryEl = $("receipt-discount-summary");
    if (discSummaryEl) {
      if (hasDiscount) {
        discSummaryEl.innerHTML = `
          <div class="rds-header">
            <span class="rds-title">Discount Details</span>
            <span class="rds-badge">${escapeHtml(discInfo.typeLabel)}</span>
          </div>
          <div class="rds-rows">
            <div class="rds-row">
              <span>${nonGstSubtotal > 0 ? "Taxable Food Subtotal" : "Taxable Subtotal (Pre-Discount)"}</span>
              <span>${escapeHtml(formatMoney(fallbackTaxable, cur))}</span>
            </div>
            <div class="rds-row rds-row-discount">
              <span>${escapeHtml(discInfo.lineLabel)} (Excl. GST)</span>
              <strong>-${escapeHtml(formatMoney(discInfo.discountAmount, cur))}</strong>
            </div>
            ${
              hasGst
                ? `<div class="rds-row">
                     <span>Tax (GST ${escapeHtml(formatRateLabel(taxRateNum))}% on ${escapeHtml(formatMoney(netTaxableAmount, cur))})</span>
                     <span>+${escapeHtml(formatMoney(taxTotalAmount, cur))}</span>
                   </div>`
                : ""
            }
            ${
              nonGstSubtotal > 0
                ? `<div class="rds-row">
                     <span>Non-GST Charges (Parcel)</span>
                     <span>+${escapeHtml(formatMoney(nonGstSubtotal, cur))}</span>
                   </div>`
                : ""
            }
            ${
              Math.abs(roundOff) >= 0.005
                ? `<div class="rds-row">
                     <span>Round Off</span>
                     <span>${escapeHtml(formatSignedAmount(roundOff))}</span>
                   </div>`
                : ""
            }
            <div class="rds-row rds-row-total">
              <span>Grand Total</span>
              <strong>${escapeHtml(formatMoney(grandTotal, cur))}</strong>
            </div>
          </div>
        `;
        discSummaryEl.classList.remove("hidden");
      } else {
        discSummaryEl.innerHTML = "";
        discSummaryEl.classList.add("hidden");
      }
    }

    const isProvisional = Boolean(bill.is_provisional);
    const isCanceled = Boolean(bill.is_canceled);
    const hasCashDetails =
      !isProvisional &&
      !isCanceled &&
      bill.payment_method === "Cash" &&
      bill.cash_received !== null &&
      bill.cash_received !== undefined;
    const showCashOnReceipt = hasCashDetails && $("receipt-show-cash").checked;

    $("receipt-cash-toggle-wrap").classList.toggle("hidden", !hasCashDetails);
    const isParcelBill = isParcelOrderType(bill.order_type || "Parcel");
    const parcelLabel =
      bill.token_number !== undefined && bill.token_number !== null && bill.token_number !== ""
        ? `Parcel Token #${bill.token_number}`
        : "Parcel";
    const billNumDisplay =
      bill.bill_number !== null && bill.bill_number !== undefined && bill.bill_number !== ""
        ? `#${bill.bill_number}`
        : bill.table_label
          ? `Table ${bill.table_label}`
          : isParcelBill
            ? parcelLabel
            : bill.order_type || "Unbilled";
    $("receipt-modal-title").textContent = isCanceled
      ? `Canceled Bill • ${billNumDisplay}`
      : isProvisional
        ? bill.table_label
          ? `Bill Preview (Unpaid) • Table ${bill.table_label}`
          : isParcelBill
            ? `Bill Preview (Unpaid) • ${parcelLabel}`
            : `Bill Preview (Unpaid) • ${orderTypeRaw || "Order"}`
        : isParcelBill
          ? `Parcel Bill Receipt • #${bill.bill_number} (Token #${tokenDisplay})`
          : `Bill Receipt • #${bill.bill_number}`;

    const receiptEditBtn = $("receipt-edit-bill-btn");
    if (receiptEditBtn) {
      const canEditSaved = !isProvisional && !isCanceled && Boolean(bill.id) && (state.data?.bills || []).some((b) => b.id === bill.id);
      receiptEditBtn.classList.toggle("hidden", !canEditSaved);
      receiptEditBtn.dataset.editBill = canEditSaved ? bill.id : "";
    }

    const statusNoteEl = $("receipt-status-note");
    if (statusNoteEl) {
      statusNoteEl.classList.toggle("is-provisional", isProvisional && !isCanceled);
      statusNoteEl.classList.toggle("is-canceled", isCanceled);
      if (isCanceled) {
        const reasonPart = bill.cancel_reason ? ` • Reason: ${bill.cancel_reason}` : "";
        const sourcePart = bill.cancel_source ? ` • ${bill.cancel_source}` : "";
        statusNoteEl.textContent = `CANCELED on ${formatDateTime(bill.canceled_at || bill.created_at)}${sourcePart}${reasonPart} • Excluded from Total Sales`;
      } else if (isProvisional) {
        statusNoteEl.textContent = bill.table_label
          ? `Table ${bill.table_label} is marked as Billed (awaiting payment). Not counted in Sales until you click "Complete Payment".`
          : isParcelBill
            ? `${parcelLabel} is marked as Billed (awaiting payment). Not counted in Sales until you click "Complete Payment".`
            : `Unpaid preview — not recorded in Sales until you select payment mode and click "Complete Payment".`;
      } else {
        const splitDetail =
          bill.payment_method === "Split" && bill.payment_split
            ? ` (${formatPaymentSplitInline(bill.payment_split, cur)})`
            : "";
        const editedPart = bill.edited
          ? ` • Edited${Number(bill.edit_count || 0) > 1 ? ` ${bill.edit_count}x` : ""}${bill.updated_at ? ` (${formatDateTime(bill.updated_at)})` : ""}`
          : "";
        statusNoteEl.textContent = `Saved locally in AES-256-GCM encrypted vault${bill.payment_method ? ` • Paid via ${bill.payment_method}${splitDetail}` : ""}${editedPart}`;
      }
    }
    $("receipt-content").innerHTML = `
      ${
        isCanceled
          ? `<div class="tr-canceled-banner">*** CANCELED BILL ***</div>
             ${bill.cancel_reason ? `<div class="tr-canceled-reason">Reason: ${escapeHtml(bill.cancel_reason)}</div>` : ""}`
          : ""
      }
      <div class="tr-header">
        <div class="tr-title">${escapeHtml(restaurantName)}</div>
        ${addr1 ? `<div class="tr-line">${escapeHtml(addr1)}</div>` : ""}
        ${addr2 ? `<div class="tr-line">${escapeHtml(addr2)}</div>` : ""}
        ${phone ? `<div class="tr-line">Ph: ${escapeHtml(phone)}</div>` : ""}
        ${hasGst && gstin ? `<div class="tr-line">GSTIN: ${escapeHtml(gstin)}</div>` : ""}
      </div>
      <hr class="tr-hr">
      <div class="tr-customer">Name:${customerLine ? ` ${escapeHtml(customerLine)}` : ""}</div>
      <hr class="tr-hr">
      <div class="tr-meta-grid">
        <div class="tr-meta-left">
          <div>Date: ${escapeHtml(dateStr)}</div>
          <div>${escapeHtml(timeStr)}</div>
          <div>Cashier: ${escapeHtml(cashier)}</div>
          <div class="tr-bold">Token No.: ${escapeHtml(tokenDisplay)}</div>
        </div>
        <div class="tr-meta-right">
          <div class="tr-bold">${escapeHtml(orderDisplay)}</div>
          <div>Bill No.: ${escapeHtml(bill.bill_number)}</div>
        </div>
      </div>
      <hr class="tr-hr">
      <table class="tr-table">
        <colgroup>
          <col class="col-item-w">
          <col class="col-qty-w">
          <col class="col-price-w">
          <col class="col-amount-w">
        </colgroup>
        <thead>
          <tr>
            <th class="col-item">Item</th>
            <th class="col-qty">Qty.</th>
            <th class="col-num">Price</th>
            <th class="col-num">Amount</th>
          </tr>
        </thead>
        <tbody>
          ${lines
            .map(
              (line) => `
              <tr>
                <td class="col-item">${escapeHtml(line.name)}</td>
                <td class="col-qty">${escapeHtml(line.quantity)}</td>
                <td class="col-num">${escapeHtml(Number(line.unit_price || 0).toFixed(2))}</td>
                <td class="col-num">${escapeHtml(Number(line.line_total || 0).toFixed(2))}</td>
              </tr>
            `
            )
            .join("")}
        </tbody>
      </table>
      <hr class="tr-hr">
      <div class="tr-summary-grid${hasDiscount ? " tr-has-discount" : ""}">
        <div class="tr-total-qty">Total Qty: ${escapeHtml(totalQty)}</div>
        <div class="tr-summary-stack">
          <div class="tr-sum-row"><span>Sub Total</span><span>${hasDiscount ? escapeHtml(cur) : ""}${escapeHtml(subtotal.toFixed(2))}</span></div>
          ${
            hasDiscount
              ? `<div class="tr-sum-row tr-discount-row"><span>${escapeHtml(discountRowLabel)}</span><span>-${escapeHtml(cur)}${escapeHtml(discountAmount.toFixed(2))}</span></div>`
              : ""
          }
          ${
            hasGst
              ? `<div class="tr-sum-row"><span>CGST ${escapeHtml(formatRateLabel(cgstRate))}%</span><span>${hasDiscount ? escapeHtml(cur) : ""}${escapeHtml(cgstAmount.toFixed(2))}</span></div>
                 <div class="tr-sum-row"><span>SGST ${escapeHtml(formatRateLabel(sgstRate))}%</span><span>${hasDiscount ? escapeHtml(cur) : ""}${escapeHtml(sgstAmount.toFixed(2))}</span></div>`
              : ""
          }
        </div>
      </div>
      <hr class="tr-hr">
      <div class="tr-grand-wrap">
        <div class="tr-round-row"><span>Round off</span><span>${escapeHtml(formatSignedAmount(roundOff))}</span></div>
        <div class="tr-grand-row"><span>Grand Total</span><span>${escapeHtml(cur)}${escapeHtml(grandTotal.toFixed(2))}</span></div>
        ${
          showCashOnReceipt
            ? `<div class="tr-cash-rows">
                 <div class="tr-sum-row"><span>Payment (${escapeHtml(bill.payment_method)})</span><span></span></div>
                 <div class="tr-sum-row"><span>Cash Received</span><span>${escapeHtml(cur)}${escapeHtml(Number(bill.cash_received).toFixed(2))}</span></div>
                 <div class="tr-sum-row tr-bold"><span>Change Returned</span><span>${escapeHtml(cur)}${escapeHtml(Number(bill.change_returned ?? 0).toFixed(2))}</span></div>
               </div>`
            : !isProvisional && !isCanceled && bill.payment_method === "Split" && bill.payment_split
              ? `<div class="tr-cash-rows">
                   <div class="tr-sum-row tr-bold"><span>Payment Mode</span><span>Split</span></div>
                   ${["Cash", "UPI", "Card"]
                     .filter((m) => roundMoney(bill.payment_split[m] || 0) > 0)
                     .map(
                       (m) =>
                         `<div class="tr-sum-row"><span>${escapeHtml(m)}</span><span>${escapeHtml(cur)}${escapeHtml(roundMoney(bill.payment_split[m]).toFixed(2))}</span></div>`
                     )
                     .join("")}
                 </div>`
              : !isProvisional && !isCanceled && bill.payment_method
                ? `<div class="tr-cash-rows">
                     <div class="tr-sum-row tr-bold"><span>Payment Mode</span><span>${escapeHtml(bill.payment_method)}</span></div>
                   </div>`
                : ""
        }
      </div>
      <hr class="tr-hr-thick">
      <div class="tr-footer">Thank You, Visit Again</div>
    `;
  }

  let printInFlight = false;

  function triggerDirectPrint(autoCloseModalId = null, onAfterPrint = null) {
    if (printInFlight) return;
    printInFlight = true;
    let finished = false;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      printInFlight = false;
      window.removeEventListener("afterprint", cleanup);
      if (autoCloseModalId) {
        closeModal(autoCloseModalId);
      }
      if (typeof onAfterPrint === "function") {
        onAfterPrint();
      }
    };

    window.addEventListener("afterprint", cleanup);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        try {
          window.print();
        } finally {
          // Runs after the print dialog closes (normal mode) or after silent kiosk print
          setTimeout(cleanup, 400);
        }
      });
    });
  }

  function updateReceiptNavBar() {
    const bar = $("receipt-nav-bar");
    const prevBtn = $("receipt-prev-btn");
    const nextBtn = $("receipt-next-btn");
    const counterEl = $("receipt-nav-counter");
    if (!bar) return;

    const list = state.receiptNavList || [];
    const idx = state.receiptNavIndex;
    const active = list.length > 0 && idx >= 0 && idx < list.length;
    bar.classList.toggle("hidden", !active);
    if (!active) return;

    const currentBill = list[idx];
    const billNumLabel =
      currentBill && currentBill.bill_number !== undefined && currentBill.bill_number !== null && currentBill.bill_number !== ""
        ? `Bill #${currentBill.bill_number}  •  `
        : "";
    if (counterEl) {
      counterEl.textContent = `${billNumLabel}${idx + 1} of ${list.length}`;
    }
    if (prevBtn) {
      prevBtn.disabled = idx <= 0;
    }
    if (nextBtn) {
      nextBtn.disabled = idx >= list.length - 1;
    }
  }

  function stepReceiptModal(delta) {
    const list = state.receiptNavList || [];
    if (!list.length) return;
    const nextIdx = state.receiptNavIndex + delta;
    if (nextIdx < 0 || nextIdx >= list.length) return;
    state.receiptNavIndex = nextIdx;
    const nextBill = list[nextIdx];
    state.currentReceiptBill = nextBill;
    renderReceiptContent(nextBill);
    updateReceiptNavBar();
    const modalBody = document.querySelector("#receipt-modal .modal-body");
    if (modalBody) modalBody.scrollTop = 0;
  }

  function openReceiptModal(bill, opts = {}) {
    state.currentReceiptBill = bill;
    if (Array.isArray(opts.navList) && opts.navList.length > 0) {
      state.receiptNavList = opts.navList;
      const idx =
        typeof opts.navIndex === "number"
          ? opts.navIndex
          : opts.navList.findIndex((b) => b && b.id === bill.id);
      state.receiptNavIndex = idx >= 0 ? idx : 0;
    } else {
      state.receiptNavList = [];
      state.receiptNavIndex = -1;
    }
    $("receipt-show-cash").checked = true;
    renderReceiptContent(bill);
    updateReceiptNavBar();
    const printBtn = $("print-receipt-btn");
    if (printBtn) {
      printBtn.textContent = opts.isReprint ? "Reprint Receipt" : "Print Receipt";
    }
    hideAllModals();
    openModal("receipt-modal");
    const modalBody = document.querySelector("#receipt-modal .modal-body");
    if (modalBody) modalBody.scrollTop = 0;
    if (opts.autoPrint) {
      triggerDirectPrint("receipt-modal");
    }
  }

  // ================= EDIT SAVED BILL MODAL =================

  let editBillLineUidSeq = 1;

  function showEditBillError(msg, suggestCancel = false) {
    const wrap = $("edit-bill-error-wrap");
    const errEl = $("edit-bill-error");
    const cancelBtn = $("edit-bill-cancel-instead-btn");
    if (!wrap || !errEl) return;
    if (!msg) {
      errEl.textContent = "";
      wrap.classList.add("hidden");
      if (cancelBtn) cancelBtn.classList.add("hidden");
      return;
    }
    errEl.textContent = msg;
    wrap.classList.remove("hidden");
    if (cancelBtn) {
      cancelBtn.classList.toggle("hidden", !suggestCancel);
    }
  }

  function setEditBillTaxRateControl(rate) {
    const num = Number(rate);
    const normalized = Number.isNaN(num) || num < 0 ? 0 : Math.min(100, num);
    const rateInput = $("edit-bill-tax-rate");
    if (rateInput) rateInput.value = String(normalized);

    const preset = $("edit-bill-tax-preset");
    const customWrap = $("edit-bill-tax-custom-wrap");
    if (!preset) return;
    const standardRates = ["0", "5", "12", "18"];
    const matched = standardRates.find((r) => Math.abs(Number(r) - normalized) < 0.001);
    if (matched !== undefined) {
      preset.value = matched;
      if (customWrap) customWrap.classList.add("hidden");
    } else {
      preset.value = "custom";
      if (customWrap) customWrap.classList.remove("hidden");
    }
  }

  function getEditBillTaxRate() {
    const preset = $("edit-bill-tax-preset");
    if (preset && preset.value !== "custom") {
      const pNum = Number(preset.value);
      return Number.isNaN(pNum) ? 0 : Math.max(0, Math.min(100, pNum));
    }
    const raw = Number($("edit-bill-tax-rate")?.value);
    if (Number.isNaN(raw) || raw < 0) return 0;
    return Math.min(100, raw);
  }

  function serializeEditBillState() {
    const eb = state.editBill;
    return JSON.stringify({
      lines: (eb.lines || []).map((l) => ({
        item_id: String(l.item_id || ""),
        name: String(l.name || ""),
        unit_price: roundMoney(l.unit_price || 0),
        raw_rate: String(l.rawRate !== undefined ? l.rawRate : l.unit_price ?? "").trim(),
        quantity: Number(l.quantity || 0),
        tax_exempt: Boolean(l.tax_exempt),
      })),
      paymentMethod: eb.paymentMethod,
      paymentSplit:
        eb.paymentMethod === "Split"
          ? {
              Cash: String(eb.paymentSplit.Cash ?? "").trim(),
              UPI: String(eb.paymentSplit.UPI ?? "").trim(),
              Card: String(eb.paymentSplit.Card ?? "").trim(),
            }
          : null,
      cashReceived: eb.paymentMethod === "Cash" ? String(eb.cashReceived ?? "").trim() : "",
      discountType: eb.discountType,
      discountValue: roundMoney(Number(eb.discountValue || 0) || 0),
      taxRate: roundMoney(eb.taxRate || 0),
      note: String(eb.note || "").trim(),
      customerName: String(eb.customerName || "").trim(),
      customerPhone: String(eb.customerPhone || "").trim(),
      overrideDateTime: Boolean(eb.overrideDateTime),
      createdAtOverride: eb.overrideDateTime ? String(eb.createdAtOverride || "") : "",
    });
  }

  function updateEditBillDirtyState() {
    const eb = state.editBill;
    if (!eb.open) return;
    const isDirty = serializeEditBillState() !== eb.initialSnapshot;
    eb.dirty = isDirty;
    const badge = $("edit-bill-dirty-badge");
    if (badge) badge.classList.toggle("hidden", !isDirty);
  }

  function formatLocalDatetimeInputValue(isoStr) {
    const raw = String(isoStr || "").trim();
    if (!raw) return "";
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)) {
      return raw.slice(0, 16);
    }
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return raw.slice(0, 16);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function isEditLineRateInvalid(line) {
    const raw = line.rawRate !== undefined ? String(line.rawRate).trim() : String(line.unit_price ?? "").trim();
    if (raw === "") return true;
    const num = Number(raw);
    return Number.isNaN(num) || num < 0 || num > 999999.99;
  }

  function computeEditBillTotals() {
    const eb = state.editBill;
    const lines = eb.lines || [];
    const cur = eb.originalBill?.currency || state.data?.settings?.currency || "₹";
    let subtotal = 0;
    let taxableSubtotal = 0;
    let totalQty = 0;

    for (const l of lines) {
      const qty = Math.max(0, Math.min(999, Math.floor(Number(l.quantity || 0))));
      const rate = Math.max(0, Number(l.unit_price || 0));
      const lt = roundMoney(rate * qty);
      subtotal = roundMoney(subtotal + lt);
      if (!l.tax_exempt) {
        taxableSubtotal = roundMoney(taxableSubtotal + lt);
      }
      totalQty += qty;
    }

    const dType = eb.discountType === "percent" ? "percent" : "fixed";
    const rawDiscVal = Number(eb.discountValue);
    const dVal = Number.isNaN(rawDiscVal) || rawDiscVal < 0 ? 0 : rawDiscVal;
    const taxRate = Math.max(0, Math.min(100, Number(eb.taxRate || 0)));

    const gst = computeGstAndRoundOff(subtotal, taxRate, taxableSubtotal, dType, dVal);
    return {
      currency: cur,
      totalQty,
      subtotal,
      taxableSubtotal: gst.rawTaxableSubtotal,
      netTaxableSubtotal: gst.taxableSubtotal,
      nonGstSubtotal: gst.nonGstSubtotal,
      discountType: gst.discountType,
      discountValue: gst.discountValue,
      discountAmount: gst.discountAmount,
      netSubtotal: gst.netSubtotal,
      taxRate,
      cgstRate: gst.cgstRate,
      cgstAmount: gst.cgstAmount,
      sgstRate: gst.sgstRate,
      sgstAmount: gst.sgstAmount,
      taxAmount: gst.taxAmount,
      roundOff: gst.roundOff,
      grandTotal: gst.grandTotal,
    };
  }

  function renderEditBillLines() {
    const eb = state.editBill;
    const listEl = $("edit-bill-lines-list");
    const countEl = $("edit-bill-items-count");
    if (!listEl) return;

    const cur = eb.originalBill?.currency || state.data?.settings?.currency || "₹";
    const totalQty = (eb.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
    if (countEl) {
      countEl.textContent = `${eb.lines.length} ${eb.lines.length === 1 ? "line" : "lines"} • ${totalQty} ${totalQty === 1 ? "item" : "items"}`;
    }

    if (!eb.lines.length) {
      listEl.innerHTML = `
        <div class="edit-bill-empty-lines">
          <strong>No items on this bill</strong>
          <p>Add an item from the menu below, or click <strong>Cancel Bill Instead</strong> to cancel this bill.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = eb.lines
      .map((l) => {
        const rateInvalid = isEditLineRateInvalid(l);
        const rateNum = Number(l.unit_price);
        const safeRate = Number.isNaN(rateNum) || rateNum < 0 ? 0 : rateNum;
        const lineTotal = roundMoney(safeRate * Number(l.quantity || 0));
        const rateDisplay = l.rawRate !== undefined ? String(l.rawRate) : String(l.unit_price);
        return `
          <div class="edit-bill-line-row" data-edit-line-uid="${escapeHtml(l.uid)}">
            <div class="edit-line-name-col">
              <div class="edit-line-name" title="${escapeHtml(l.name)}">
                <span>${escapeHtml(l.name)}</span>
                ${l.tax_exempt ? `<span class="badge badge-tax-exempt">0% GST</span>` : ""}
              </div>
            </div>
            <div class="edit-line-rate-col">
              <label class="edit-rate-wrap ${rateInvalid ? "is-invalid" : ""}" title="Unit rate (${escapeHtml(cur)})">
                <span class="edit-rate-sym">${escapeHtml(cur)}</span>
                <input
                  type="number"
                  class="edit-line-rate-input"
                  data-edit-rate-uid="${escapeHtml(l.uid)}"
                  min="0"
                  max="999999.99"
                  step="0.01"
                  value="${escapeHtml(rateDisplay)}"
                  aria-label="Rate for ${escapeHtml(l.name)}"
                >
              </label>
            </div>
            <div class="edit-line-qty-col">
              <div class="qty-control">
                <button type="button" class="qty-btn" data-edit-qty-delta="-1" data-edit-line-uid="${escapeHtml(l.uid)}" aria-label="Decrease quantity">&minus;</button>
                <span class="qty-val">${escapeHtml(l.quantity)}</span>
                <button type="button" class="qty-btn" data-edit-qty-delta="1" data-edit-line-uid="${escapeHtml(l.uid)}" aria-label="Increase quantity">+</button>
              </div>
            </div>
            <div class="edit-line-total-col">
              <strong class="edit-line-total">${escapeHtml(formatMoney(lineTotal, cur))}</strong>
              <button type="button" class="remove-line-btn" data-edit-remove-uid="${escapeHtml(l.uid)}" title="Remove item" aria-label="Remove ${escapeHtml(l.name)}">&times;</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function populateEditBillMenuFilters() {
    const eb = state.editBill;
    const profileSel = $("edit-bill-menu-profile");
    const catSel = $("edit-bill-menu-category");
    if (!profileSel || !catSel) return;

    const cards = getMenuCards();
    const profOptions = [`<option value="all">All Menu Cards</option>`];
    for (const c of cards) {
      profOptions.push(`<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`);
    }
    profileSel.innerHTML = profOptions.join("");
    if (eb.menuProfile === "all" || cards.some((c) => c.id === eb.menuProfile)) {
      profileSel.value = eb.menuProfile;
    } else {
      eb.menuProfile = "default";
      profileSel.value = "default";
    }

    const allCats = state.data?.categories || [];
    const visibleCats = allCats
      .filter((c) => {
        if (eb.menuProfile === "all") return true;
        return getItemMenuProfile(c) === eb.menuProfile;
      })
      .sort((a, b) => {
        const aFav = isFavouriteCategory(a) ? 0 : 1;
        const bFav = isFavouriteCategory(b) ? 0 : 1;
        if (aFav !== bFav) return aFav - bFav;
        return compareAlphaByName(a, b);
      });

    const catOptions = [`<option value="all">All Categories</option>`];
    const seenCatKeys = new Set();
    for (const c of visibleCats) {
      const label =
        eb.menuProfile === "all"
          ? `${c.name} (${getMenuProfileShortLabel(getItemMenuProfile(c))})`
          : c.name;
      if (!seenCatKeys.has(c.id)) {
        seenCatKeys.add(c.id);
        catOptions.push(`<option value="${escapeHtml(c.id)}">${escapeHtml(label)}</option>`);
      }
    }
    catSel.innerHTML = catOptions.join("");
    if (eb.menuCategory !== "all" && seenCatKeys.has(eb.menuCategory)) {
      catSel.value = eb.menuCategory;
    } else {
      eb.menuCategory = "all";
      catSel.value = "all";
    }
  }

  function renderEditBillMenuPicker() {
    const eb = state.editBill;
    const wrap = $("edit-bill-menu-results");
    if (!wrap) return;

    const cur = eb.originalBill?.currency || state.data?.settings?.currency || "₹";
    const allItems = state.data?.items || [];
    const allCats = state.data?.categories || [];
    const catById = {};
    for (const c of allCats) catById[c.id] = c;

    const q = String(eb.menuSearch || "").trim().toLowerCase();
    const targetCat = eb.menuCategory !== "all" ? catById[eb.menuCategory] || null : null;
    const isTargetFav = targetCat ? isFavouriteCategory(targetCat) : false;

    const filtered = allItems
      .filter((it) => {
        if (eb.menuProfile !== "all" && getItemMenuProfile(it) !== eb.menuProfile) return false;
        if (targetCat) {
          if (isTargetFav) {
            if (!isItemFavourite(it)) return false;
          } else if (it.category_id !== targetCat.id) {
            return false;
          }
        }
        if (q) {
          const catName = catById[it.category_id]?.name || "";
          const hay = `${it.name || ""} ${it.description || ""} ${catName}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort(compareAlphaByName);

    // Include built-in 0% GST parcel packing items when not already in catalog
    const existingNames = new Set(filtered.map((it) => String(it.name || "").trim().toLowerCase()));
    const packingExtras = [];
    if (!targetCat || /parcel|pack/i.test(targetCat.name || "")) {
      for (const pkg of Object.values(PARCEL_PACKING_DEFAULTS)) {
        const lowerName = pkg.name.toLowerCase();
        if (existingNames.has(lowerName)) continue;
        if (q && !`${lowerName} parcel packing`.includes(q)) continue;
        packingExtras.push({
          ...pkg,
          available: true,
          _catLabel: "Parcel Packing",
        });
      }
    }

    const displayList = [...filtered, ...packingExtras].slice(0, 60);

    if (displayList.length === 0) {
      wrap.innerHTML = `<div class="edit-menu-empty">No matching menu items found. Try another search or category.</div>`;
      return;
    }

    wrap.innerHTML = displayList
      .map((it) => {
        const catName = it._catLabel || catById[it.category_id]?.name || "Uncategorized";
        const profTag =
          !it._catLabel && eb.menuProfile === "all"
            ? ` • ${getMenuProfileShortLabel(getItemMenuProfile(it))}`
            : "";
        return `
          <div class="edit-menu-result-row">
            <div class="edit-menu-result-info">
              <div class="edit-menu-result-name">
                ${escapeHtml(it.name)}
                ${it.tax_exempt ? `<span class="badge badge-tax-exempt">0% GST</span>` : ""}
                ${it.available === false ? `<span class="edit-menu-unavail-tag">Unavailable</span>` : ""}
              </div>
              <div class="edit-menu-result-meta">${escapeHtml(catName)}${escapeHtml(profTag)}</div>
            </div>
            <div class="edit-menu-result-right">
              <span class="edit-menu-result-price">${escapeHtml(formatMoney(it.price, cur))}</span>
              <button type="button" class="btn btn-secondary btn-xs" data-edit-add-item="${escapeHtml(it.id)}">+ Add</button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  function renderEditBillTotalsAndPayment() {
    const eb = state.editBill;
    const totals = computeEditBillTotals();
    const cur = totals.currency;

    // Sync Payment Mode buttons & panels
    const payBar = $("edit-bill-payment-methods");
    if (payBar) {
      payBar.querySelectorAll("[data-edit-pay]").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.editPay === eb.paymentMethod);
      });
    }
    const splitBox = $("edit-bill-split-box");
    const cashBox = $("edit-bill-cash-box");
    if (splitBox) splitBox.classList.toggle("hidden", eb.paymentMethod !== "Split");
    if (cashBox) cashBox.classList.toggle("hidden", eb.paymentMethod !== "Cash");

    // Live Split Payment status
    if (eb.paymentMethod === "Split") {
      const sCash = Math.max(0, roundMoney(Number(eb.paymentSplit.Cash) || 0));
      const sUpi = Math.max(0, roundMoney(Number(eb.paymentSplit.UPI) || 0));
      const sCard = Math.max(0, roundMoney(Number(eb.paymentSplit.Card) || 0));
      const splitSum = roundMoney(sCash + sUpi + sCard);
      const diff = roundMoney(totals.grandTotal - splitSum);
      const statusEl = $("edit-bill-split-status");
      if (statusEl) {
        if (Math.abs(diff) < 0.005) {
          statusEl.textContent = `Matched (${formatMoney(splitSum, cur)})`;
          statusEl.className = "edit-split-status is-ok";
        } else if (diff > 0) {
          statusEl.textContent = `Remaining: ${formatMoney(diff, cur)}`;
          statusEl.className = "edit-split-status is-warn";
        } else {
          statusEl.textContent = `Over by: ${formatMoney(Math.abs(diff), cur)}`;
          statusEl.className = "edit-split-status is-err";
        }
      }
    }

    // Live Cash change hint
    if (eb.paymentMethod === "Cash") {
      const changeEl = $("edit-bill-cash-change");
      if (changeEl) {
        const rawCash = String(eb.cashReceived ?? "").trim();
        if (!rawCash) {
          changeEl.textContent = "";
          changeEl.className = "field-note";
        } else {
          const tendered = Number(rawCash);
          if (Number.isNaN(tendered) || tendered < 0) {
            changeEl.textContent = "Enter a valid non-negative cash amount.";
            changeEl.className = "field-note text-danger";
          } else if (tendered < totals.grandTotal) {
            const due = roundMoney(totals.grandTotal - tendered);
            changeEl.textContent = `Remaining Due: ${formatMoney(due, cur)}`;
            changeEl.className = "field-note text-danger";
          } else {
            const chg = roundMoney(tendered - totals.grandTotal);
            changeEl.textContent = `Change Returned: ${formatMoney(chg, cur)}`;
            changeEl.className = "field-note text-success";
          }
        }
      }
    }

    // Render Live Totals Card
    const box = $("edit-bill-totals-box");
    if (box) {
      const discLabel =
        totals.discountAmount > 0
          ? totals.discountType === "percent" && totals.discountValue > 0
            ? `Discount (${formatCleanNumber(totals.discountValue)}%)`
            : `Discount (Flat ${cur}${formatCleanNumber(totals.discountValue > 0 ? totals.discountValue : totals.discountAmount)})`
          : "";
      const hasGst = totals.taxRate > 0;
      box.innerHTML = `
        <div class="ebt-row">
          <span>Subtotal (${totals.totalQty} ${totals.totalQty === 1 ? "item" : "items"})</span>
          <strong>${escapeHtml(formatMoney(totals.subtotal, cur))}</strong>
        </div>
        ${
          totals.nonGstSubtotal > 0
            ? `<div class="ebt-row ebt-sub">
                 <span>Taxable Food: ${escapeHtml(formatMoney(totals.taxableSubtotal, cur))} &bull; 0% GST Packing: ${escapeHtml(formatMoney(totals.nonGstSubtotal, cur))}</span>
                 <span></span>
               </div>`
            : ""
        }
        ${
          totals.discountAmount > 0
            ? `<div class="ebt-row ebt-discount">
                 <span>${escapeHtml(discLabel)} <small>(Pre-tax, no GST)</small></span>
                 <strong>-${escapeHtml(formatMoney(totals.discountAmount, cur))}</strong>
               </div>`
            : ""
        }
        ${
          hasGst
            ? `<div class="ebt-row">
                 <span>CGST (${escapeHtml(formatRateLabel(totals.cgstRate))}%) + SGST (${escapeHtml(formatRateLabel(totals.sgstRate))}%) ${
                   totals.discountAmount > 0 || totals.nonGstSubtotal > 0
                     ? `<small>on ${escapeHtml(formatMoney(totals.netTaxableSubtotal, cur))}</small>`
                     : ""
                 }</span>
                 <span>+${escapeHtml(formatMoney(totals.taxAmount, cur))}</span>
               </div>`
            : `<div class="ebt-row">
                 <span>Tax (GST 0%)</span>
                 <span>${escapeHtml(formatMoney(0, cur))}</span>
               </div>`
        }
        ${
          Math.abs(totals.roundOff) >= 0.005
            ? `<div class="ebt-row">
                 <span>Round Off</span>
                 <span>${escapeHtml(formatSignedAmount(totals.roundOff))}</span>
               </div>`
            : ""
        }
        <div class="ebt-row ebt-grand">
          <span>Grand Total</span>
          <strong>${escapeHtml(formatMoney(totals.grandTotal, cur))}</strong>
        </div>
      `;
    }

    // Live validation for rates, discounts, and 0-item / 0-total cancel prompt
    const invalidRateLine = (eb.lines || []).find((l) => isEditLineRateInvalid(l));
    const rawDiscStr = String(eb.discountValue ?? "").trim();
    const rawDiscNum = rawDiscStr === "" ? 0 : Number(rawDiscStr);
    if (eb.lines.length === 0) {
      showEditBillError("A bill must have at least one item. Add an item or cancel this bill instead.", true);
    } else if (invalidRateLine) {
      showEditBillError(`Invalid price for "${invalidRateLine.name}". Enter a value between 0 and 999,999.99.`);
    } else if (Number.isNaN(rawDiscNum) || rawDiscNum < 0) {
      showEditBillError("Discount value cannot be negative.");
    } else if (eb.discountType === "percent" && rawDiscNum > 100) {
      showEditBillError("Percentage discount cannot exceed 100%.");
    } else if (eb.discountType === "fixed" && rawDiscNum > totals.subtotal) {
      showEditBillError(
        `Fixed discount (${formatMoney(rawDiscNum, cur)}) cannot exceed bill subtotal (${formatMoney(totals.subtotal, cur)}).`
      );
    } else if (totals.grandTotal <= 0) {
      showEditBillError(
        `Grand Total must be greater than ${formatMoney(0, cur)}. Adjust items/discount or cancel this bill instead.`,
        true
      );
    } else {
      showEditBillError("");
    }

    updateEditBillDirtyState();
  }

  function renderEditBillHistory(bill) {
    const details = $("edit-bill-history-details");
    const summaryEl = $("edit-bill-history-summary");
    const listEl = $("edit-bill-history-list");
    if (!details || !summaryEl || !listEl) return;

    const history = Array.isArray(bill?.edit_history) ? bill.edit_history : [];
    if (history.length === 0) {
      details.classList.add("hidden");
      listEl.innerHTML = "";
      return;
    }

    const cur = bill?.currency || state.data?.settings?.currency || "₹";
    details.classList.remove("hidden");
    details.open = false;
    summaryEl.textContent = `Edit Audit History (${history.length})`;
    listEl.innerHTML = history
      .map((h) => {
        const diff = h.diff || {};
        const detailLines = [];
        for (const a of diff.items_added || []) {
          detailLines.push(`+ Added ${a.quantity}× ${a.name} @ ${formatMoney(a.unit_price, cur)}`);
        }
        for (const r of diff.items_removed || []) {
          detailLines.push(`− Removed ${r.quantity}× ${r.name}`);
        }
        for (const m of diff.items_modified || []) {
          detailLines.push(
            `~ ${m.name}: ${m.before?.quantity}×${formatMoney(m.before?.unit_price, cur)} → ${m.after?.quantity}×${formatMoney(m.after?.unit_price, cur)}`
          );
        }
        const fc = diff.fields_changed || {};
        if (fc.payment_method) {
          detailLines.push(`Payment: ${fc.payment_method.before || "Cash"} → ${fc.payment_method.after || "Cash"}`);
        }
        if (fc.payment_split) {
          const bSplit = fc.payment_split.before ? formatPaymentSplitInline(fc.payment_split.before, cur) : "None";
          const aSplit = fc.payment_split.after ? formatPaymentSplitInline(fc.payment_split.after, cur) : "None";
          detailLines.push(`Split: ${bSplit} → ${aSplit}`);
        }
        if (fc.discount_amount || fc.discount_value || fc.discount_type) {
          const bDisc = h.before?.totals?.discount_amount ?? fc.discount_amount?.before ?? 0;
          const aDisc = h.after?.totals?.discount_amount ?? fc.discount_amount?.after ?? 0;
          detailLines.push(`Discount: ${formatMoney(bDisc, cur)} → ${formatMoney(aDisc, cur)}`);
        }
        if (fc.tax_rate) {
          detailLines.push(`Tax Rule: ${formatRateLabel(fc.tax_rate.before)}% → ${formatRateLabel(fc.tax_rate.after)}%`);
        }
        if (fc.note) {
          detailLines.push(`Note: "${fc.note.before || "—"}" → "${fc.note.after || "—"}"`);
        }
        if (fc.customer_name) {
          detailLines.push(`Customer: "${fc.customer_name.before || "—"}" → "${fc.customer_name.after || "—"}"`);
        }
        if (fc.customer_phone) {
          detailLines.push(`Phone: "${fc.customer_phone.before || "—"}" → "${fc.customer_phone.after || "—"}"`);
        }
        if (fc.created_at) {
          detailLines.push(
            `Date/Time: ${formatDateTime(fc.created_at.before) || fc.created_at.before} → ${formatDateTime(fc.created_at.after) || fc.created_at.after}`
          );
        }
        return `
          <div class="edit-history-item">
            <div class="edit-history-top">
              <strong>${escapeHtml(h.edited_by || "User")}</strong>
              <span class="muted-text">${escapeHtml(formatDateTime(h.edited_at))}</span>
            </div>
            <div class="edit-history-summary">${escapeHtml(h.summary || "Bill updated")}</div>
            ${h.edit_reason ? `<div class="edit-history-reason">Reason: ${escapeHtml(h.edit_reason)}</div>` : ""}
            ${
              detailLines.length
                ? `<div class="edit-history-diffs">${detailLines.map((d) => `<div>${escapeHtml(d)}</div>`).join("")}</div>`
                : ""
            }
          </div>
        `;
      })
      .join("");
  }

  function openEditBillModal(billId, opts = {}) {
    const bill = (state.data?.bills || []).find((b) => b.id === billId);
    if (!bill) {
      toast("Saved bill not found.", "error");
      return;
    }

    const orderType = normalizeOrderType(bill.order_type || "Parcel");
    let defaultProfile = "default";
    if (orderType === "Dine-In" && bill.table_id) {
      const tbl = getTablesMap()[String(bill.table_id).toUpperCase()];
      if (tbl) {
        defaultProfile = getTableMenuProfile(tbl);
      } else if (
        String(bill.table_id).toUpperCase().startsWith("A") ||
        String(bill.table_id).toUpperCase().startsWith("R-")
      ) {
        defaultProfile = "a_section";
      } else if (String(bill.table_id).toUpperCase().startsWith("K")) {
        defaultProfile = "kittu_menu";
      }
    }

    const splitObj = bill.payment_split && typeof bill.payment_split === "object" ? bill.payment_split : {};
    const payMethod = ["Cash", "UPI", "Card", "Split", "Other"].includes(bill.payment_method)
      ? bill.payment_method
      : "Cash";

    hideAllModals();

    const eb = state.editBill;
    eb.open = true;
    eb.saving = false;
    eb.billId = bill.id;
    eb.originalBill = bill;
    eb.reopenReceiptOnSave = Boolean(opts.fromReceipt);
    eb.lines = (bill.lines || [])
      .filter((l) => l && Number(l.quantity || 0) > 0)
      .map((l) => {
        const priceVal = roundMoney(l.unit_price || 0);
        return {
          uid: `ebl_${editBillLineUidSeq++}`,
          item_id: String(l.item_id || ""),
          name: String(l.name || "Item"),
          unit_price: priceVal,
          rawRate: String(priceVal),
          quantity: Math.max(1, Math.min(999, Math.floor(Number(l.quantity || 1)))),
          tax_exempt: isLineTaxExempt(l),
          category_name: String(l.category_name || ""),
        };
      });
    eb.paymentMethod = payMethod;
    eb.paymentSplit = {
      Cash: Number(splitObj.Cash || 0) > 0 ? String(roundMoney(splitObj.Cash)) : "",
      UPI: Number(splitObj.UPI || 0) > 0 ? String(roundMoney(splitObj.UPI)) : "",
      Card: Number(splitObj.Card || 0) > 0 ? String(roundMoney(splitObj.Card)) : "",
    };
    eb.cashReceived =
      payMethod === "Cash" && bill.cash_received !== null && bill.cash_received !== undefined && bill.cash_received !== ""
        ? String(roundMoney(bill.cash_received))
        : "";
    eb.discountType = bill.discount_type === "percent" ? "percent" : "fixed";
    eb.discountValue = String(roundMoney(bill.discount_value || 0));
    eb.taxRate = Number(bill.tax_rate ?? state.data?.settings?.default_tax_rate ?? 5);
    eb.note = String(bill.note || "");
    eb.customerName = String(bill.customer_name || "");
    eb.customerPhone = String(bill.customer_phone || "");
    eb.editReason = "";
    eb.overrideDateTime = false;
    eb.createdAtOverride = formatLocalDatetimeInputValue(bill.created_at);
    eb.menuProfile = defaultProfile;
    eb.menuCategory = "all";
    eb.menuSearch = "";
    eb.dirty = false;

    // Populate modal header & form controls
    $("edit-bill-modal-title").textContent = `Edit Bill #${bill.bill_number}`;
    const metaLabel =
      orderType === "Dine-In"
        ? `Dine-In${bill.table_label ? ` • ${bill.table_label}` : ""}`
        : bill.token_number
          ? `${orderType} • Token #${bill.token_number}`
          : orderType;
    $("edit-bill-meta-badge").textContent = metaLabel;
    $("edit-bill-dirty-badge")?.classList.add("hidden");

    $("edit-bill-datetime-display").value = formatDateTime(bill.created_at) || String(bill.created_at || "");
    const isOwner = Boolean(state.ownerVerified);
    $("edit-bill-override-dt-owner-wrap")?.classList.toggle("hidden", !isOwner);
    $("edit-bill-override-dt-staff-note")?.classList.toggle("hidden", isOwner);
    if ($("edit-bill-override-dt-toggle")) $("edit-bill-override-dt-toggle").checked = false;
    $("edit-bill-override-dt-input-wrap")?.classList.add("hidden");
    if ($("edit-bill-datetime-override")) $("edit-bill-datetime-override").value = eb.createdAtOverride;
    if ($("edit-bill-reason-hint")) $("edit-bill-reason-hint").textContent = "(optional)";

    if ($("edit-split-cash")) $("edit-split-cash").value = eb.paymentSplit.Cash;
    if ($("edit-split-upi")) $("edit-split-upi").value = eb.paymentSplit.UPI;
    if ($("edit-split-card")) $("edit-split-card").value = eb.paymentSplit.Card;
    if ($("edit-bill-cash-received")) $("edit-bill-cash-received").value = eb.cashReceived;
    if ($("edit-bill-discount-type")) $("edit-bill-discount-type").value = eb.discountType;
    if ($("edit-bill-discount-value")) {
      $("edit-bill-discount-value").value = eb.discountValue;
      $("edit-bill-discount-value").max = eb.discountType === "percent" ? "100" : "";
    }
    setEditBillTaxRateControl(eb.taxRate);
    if ($("edit-bill-customer-name")) $("edit-bill-customer-name").value = eb.customerName;
    if ($("edit-bill-customer-phone")) $("edit-bill-customer-phone").value = eb.customerPhone;
    if ($("edit-bill-note")) $("edit-bill-note").value = eb.note;
    if ($("edit-bill-reason")) $("edit-bill-reason").value = "";
    if ($("edit-bill-menu-search")) $("edit-bill-menu-search").value = "";

    populateEditBillMenuFilters();
    renderEditBillLines();
    renderEditBillMenuPicker();
    renderEditBillHistory(bill);

    eb.initialSnapshot = serializeEditBillState();
    renderEditBillTotalsAndPayment();
    showEditBillError("");

    const saveBtn = $("edit-bill-save-btn");
    const savePrintBtn = $("edit-bill-save-print-btn");
    const discardBtn = $("edit-bill-discard-btn");
    const closeXBtn = $("edit-bill-close-x");
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Save Changes";
    }
    if (savePrintBtn) {
      savePrintBtn.disabled = false;
      savePrintBtn.textContent = "Save & Reprint Receipt";
    }
    if (discardBtn) discardBtn.disabled = false;
    if (closeXBtn) closeXBtn.disabled = false;

    openModal("edit-bill-modal");
    const bodyEl = document.querySelector("#edit-bill-modal .modal-body");
    if (bodyEl) bodyEl.scrollTop = 0;
  }

  function attemptCloseEditBillModal(force = false) {
    const eb = state.editBill;
    if (!eb.open) {
      closeModal("edit-bill-modal");
      return true;
    }
    if (eb.saving && !force) return false;
    if (!force && eb.dirty) {
      const ok = window.confirm(
        "You have unsaved changes to this bill. Are you sure you want to discard them and close?"
      );
      if (!ok) return false;
    }
    eb.open = false;
    eb.saving = false;
    eb.dirty = false;
    eb.billId = "";
    eb.originalBill = null;
    eb.lines = [];
    showEditBillError("");
    closeModal("edit-bill-modal");
    return true;
  }

  function addMenuItemToEditBill(itemId) {
    const eb = state.editBill;
    if (!eb.open || eb.saving) return;
    const item = (state.data?.items || []).find((i) => i.id === itemId) || PARCEL_PACKING_DEFAULTS[itemId];
    if (!item) return;

    const unitPrice = roundMoney(item.price || 0);
    const catObj = item.category_id
      ? (state.data?.categories || []).find((c) => c.id === item.category_id)
      : null;
    const catName =
      catObj && !isFavouriteCategory(catObj)
        ? catObj.name
        : PARCEL_PACKING_DEFAULTS[itemId]
          ? "Parcel / Extras"
          : "";

    const existing = eb.lines.find(
      (l) => l.item_id === item.id && Math.abs(Number(l.unit_price) - unitPrice) < 0.005 && !isEditLineRateInvalid(l)
    );
    if (existing) {
      existing.quantity = Math.min(999, Number(existing.quantity || 0) + 1);
    } else {
      eb.lines.push({
        uid: `ebl_${editBillLineUidSeq++}`,
        item_id: item.id,
        name: item.name,
        unit_price: unitPrice,
        rawRate: String(unitPrice),
        quantity: 1,
        tax_exempt: Boolean(item.tax_exempt),
        category_name: catName,
      });
    }
    renderEditBillLines();
    renderEditBillTotalsAndPayment();
  }

  function adjustEditBillLineQty(uid, delta) {
    const eb = state.editBill;
    if (!eb.open || eb.saving) return;
    const idx = eb.lines.findIndex((l) => l.uid === uid);
    if (idx < 0) return;
    const nextQty = Number(eb.lines[idx].quantity || 0) + delta;
    if (nextQty <= 0) {
      removeEditBillLine(uid);
      return;
    }
    eb.lines[idx].quantity = Math.min(999, nextQty);
    renderEditBillLines();
    renderEditBillTotalsAndPayment();
  }

  function removeEditBillLine(uid) {
    const eb = state.editBill;
    if (!eb.open || eb.saving) return;
    const idx = eb.lines.findIndex((l) => l.uid === uid);
    if (idx < 0) return;
    if (eb.lines.length === 1) {
      const ok = window.confirm(
        `Remove the last item ("${eb.lines[0].name}") from Bill #${eb.originalBill?.bill_number}? A bill with 0 items cannot be saved — you will be prompted to cancel the bill instead.`
      );
      if (!ok) return;
    }
    eb.lines.splice(idx, 1);
    renderEditBillLines();
    renderEditBillTotalsAndPayment();
  }

  async function saveEditBillModal(opts = {}) {
    const reprint = Boolean(opts.reprint);
    const eb = state.editBill;
    if (!eb.open || eb.saving || !eb.billId) return;

    showEditBillError("");

    // Client-side validation matching backend rules
    if (!eb.lines.length) {
      showEditBillError("A bill must have at least one item. Add an item or cancel this bill instead.", true);
      return;
    }
    for (const l of eb.lines) {
      if (isEditLineRateInvalid(l)) {
        showEditBillError(`Invalid price for "${l.name}". Enter a value between 0 and 999,999.99.`);
        return;
      }
      const r = Number(l.rawRate !== undefined ? l.rawRate : l.unit_price);
      if (Number.isNaN(r) || r < 0 || r > 999999.99) {
        showEditBillError(`Invalid price for "${l.name}". Enter a value between 0 and 999,999.99.`);
        return;
      }
      const q = Math.floor(Number(l.quantity || 0));
      if (q < 1 || q > 999) {
        showEditBillError(`Invalid quantity for "${l.name}". Quantity must be between 1 and 999.`);
        return;
      }
    }

    const totals = computeEditBillTotals();
    const rawDiscStr = String(eb.discountValue ?? "").trim();
    const rawDiscNum = rawDiscStr === "" ? 0 : Number(rawDiscStr);
    if (Number.isNaN(rawDiscNum) || rawDiscNum < 0) {
      showEditBillError("Discount value cannot be negative.");
      return;
    }
    if (eb.discountType === "percent" && rawDiscNum > 100) {
      showEditBillError("Percentage discount cannot exceed 100%.");
      return;
    }
    if (eb.discountType === "fixed" && rawDiscNum > totals.subtotal) {
      showEditBillError(
        `Fixed discount (${formatMoney(rawDiscNum, totals.currency)}) cannot exceed bill subtotal (${formatMoney(totals.subtotal, totals.currency)}).`
      );
      return;
    }
    if (totals.grandTotal <= 0) {
      showEditBillError(
        `Bill Grand Total must be greater than ${formatMoney(0, totals.currency)}. Cancel this bill instead.`,
        true
      );
      return;
    }

    let paymentSplitPayload = null;
    if (eb.paymentMethod === "Split") {
      const sCash = roundMoney(Number(eb.paymentSplit.Cash) || 0);
      const sUpi = roundMoney(Number(eb.paymentSplit.UPI) || 0);
      const sCard = roundMoney(Number(eb.paymentSplit.Card) || 0);
      if (sCash < 0 || sUpi < 0 || sCard < 0) {
        showEditBillError("Split payment amounts cannot be negative.");
        return;
      }
      const positiveCount = [sCash, sUpi, sCard].filter((v) => v > 0).length;
      if (positiveCount < 2) {
        showEditBillError("Split payment requires positive amounts in at least 2 payment modes.");
        return;
      }
      const sum = roundMoney(sCash + sUpi + sCard);
      if (Math.abs(sum - totals.grandTotal) >= 0.005) {
        const diff = roundMoney(totals.grandTotal - sum);
        showEditBillError(
          `Split payment total (${formatMoney(sum, totals.currency)}) must equal Grand Total (${formatMoney(totals.grandTotal, totals.currency)}). Difference: ${formatSignedAmount(diff)}.`
        );
        return;
      }
      paymentSplitPayload = { Cash: sCash, UPI: sUpi, Card: sCard };
    }

    let cashReceivedPayload = null;
    if (eb.paymentMethod === "Cash") {
      const rawCash = String(eb.cashReceived ?? "").trim();
      if (rawCash !== "") {
        const numCash = Number(rawCash);
        if (Number.isNaN(numCash) || numCash < 0) {
          showEditBillError("Cash received must be a valid non-negative amount.");
          return;
        }
        if (numCash < totals.grandTotal) {
          showEditBillError(
            `Cash received (${formatMoney(numCash, totals.currency)}) is less than Grand Total (${formatMoney(totals.grandTotal, totals.currency)}).`
          );
          return;
        }
        cashReceivedPayload = roundMoney(numCash);
      }
    }

    let createdAtOverride = "";
    if (eb.overrideDateTime && state.ownerVerified) {
      createdAtOverride = String(eb.createdAtOverride || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(createdAtOverride)) {
        showEditBillError("Enter a valid Date & Time for the audit override.");
        return;
      }
      if (!String(eb.editReason || "").trim()) {
        showEditBillError("Please enter an Edit Reason / Audit Note when overriding Date & Time.");
        $("edit-bill-reason")?.focus();
        return;
      }
    }

    eb.saving = true;
    const saveBtn = $("edit-bill-save-btn");
    const savePrintBtn = $("edit-bill-save-print-btn");
    const discardBtn = $("edit-bill-discard-btn");
    const closeXBtn = $("edit-bill-close-x");
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = reprint ? "Save Changes" : "Saving...";
    }
    if (savePrintBtn) {
      savePrintBtn.disabled = true;
      savePrintBtn.textContent = reprint ? "Saving..." : "Save & Reprint Receipt";
    }
    if (discardBtn) discardBtn.disabled = true;
    if (closeXBtn) closeXBtn.disabled = true;

    try {
      const body = {
        lines: eb.lines.map((l) => ({
          item_id: l.item_id,
          name: l.name,
          unit_price: roundMoney(l.unit_price),
          quantity: Math.floor(Number(l.quantity)),
          tax_exempt: Boolean(l.tax_exempt),
          category_name: l.category_name || "",
        })),
        payment_method: eb.paymentMethod,
        payment_split: paymentSplitPayload,
        cash_received: cashReceivedPayload,
        discount_type: eb.discountType,
        discount_value: roundMoney(rawDiscNum),
        tax_rate: roundMoney(eb.taxRate || 0),
        note: String(eb.note || "").trim(),
        customer_name: String(eb.customerName || "").trim(),
        customer_phone: String(eb.customerPhone || "").trim(),
        edit_reason: String(eb.editReason || "").trim(),
      };
      if (createdAtOverride) {
        body.created_at_override = createdAtOverride;
      }

      const res = await api(`/api/bills/${encodeURIComponent(eb.billId)}`, {
        method: "PUT",
        body,
      });
      const updatedBill = res.bill;
      const shouldReopenReceipt = reprint || eb.reopenReceiptOnSave;

      attemptCloseEditBillModal(true);
      await refreshState();
      if (state.ownerVerified && state.reportData && state.activeView !== "reports") {
        loadSalesReport().catch(() => {});
      }
      if (typeof notifyPosStateChanged === "function") {
        notifyPosStateChanged("bill-edit");
      }
      toast(
        `Bill #${updatedBill.bill_number} updated (${formatMoney(updatedBill.total, updatedBill.currency)}).`,
        "success"
      );
      if (shouldReopenReceipt && updatedBill) {
        const navList = state.currentSavedBillsList || [];
        const navIndex = navList.findIndex((b) => b.id === updatedBill.id);
        openReceiptModal(updatedBill, {
          ...(navIndex >= 0 ? { navList, navIndex } : {}),
          isReprint: true,
          autoPrint: reprint,
        });
      }
    } catch (err) {
      eb.saving = false;
      showEditBillError(err.message || "Failed to save bill changes.", Boolean(err.payload?.suggest_cancel));
    } finally {
      if (eb.open) {
        eb.saving = false;
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = "Save Changes";
        }
        if (savePrintBtn) {
          savePrintBtn.disabled = false;
          savePrintBtn.textContent = "Save & Reprint Receipt";
        }
        if (discardBtn) discardBtn.disabled = false;
        if (closeXBtn) closeXBtn.disabled = false;
      }
    }
  }

  function openKotModal(kot, opts = {}) {
    const tableBanner =
      kot.order_type === "Dine-In" && kot.table_label
        ? `TABLE: ${kot.table_label}`
        : kot.table_label
          ? kot.table_label
          : `${(kot.order_type || "ORDER").toUpperCase()}`;
    const { dateStr, timeStr } = formatReceiptDateTime(kot.created_at);
    const tokenPart =
      kot.token_number !== undefined && kot.token_number !== null && kot.token_number !== ""
        ? `Token No.: ${kot.token_number}  |  `
        : "";

    $("kot-modal-title").textContent = `KOT #${kot.kot_number} • ${tableBanner}`;
    $("kot-content").innerHTML = `
      <div class="kot-head">
        <div class="kot-banner">${kot.is_update ? "KOT — UPDATE / ADD-ON" : "KITCHEN ORDER TICKET"}</div>
        <div class="kot-table-big">${escapeHtml(tableBanner)}</div>
        <div class="kot-token-line">${escapeHtml(tokenPart)}KOT #${escapeHtml(kot.kot_number)}</div>
        <div class="kot-meta-line">${escapeHtml(kot.order_type || "Dine-In")} &bull; ${escapeHtml(dateStr)} ${escapeHtml(timeStr)}</div>
      </div>
      ${kot.note ? `<div class="kot-note-box">NOTE: ${escapeHtml(kot.note)}</div>` : ""}
      <hr class="kot-hr">
      <table class="kot-table">
        <colgroup>
          <col class="kot-col-item-w">
          <col class="kot-col-chg-w">
          <col class="kot-col-tot-w">
        </colgroup>
        <thead>
          <tr>
            <th class="kot-col-item">Item</th>
            <th class="kot-col-num">Qty</th>
            <th class="kot-col-num">Tot</th>
          </tr>
        </thead>
        <tbody>
          ${(kot.changes || [])
            .map((ch) => {
              const sign = ch.delta > 0 ? `+${ch.delta}` : `${ch.delta}`;
              const showPill = ch.action && ch.action !== "NEW";
              return `
                <tr>
                  <td class="kot-col-item ${ch.action === "CANCEL" ? "kot-action-cancel" : ""}">
                    ${showPill ? `<span class="kot-action-pill">${escapeHtml(ch.action)}</span>` : ""}${escapeHtml(ch.name)}
                  </td>
                  <td class="kot-col-num kot-qty-val">${escapeHtml(sign)}</td>
                  <td class="kot-col-num">${escapeHtml(ch.new_qty)}</td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
      <hr class="kot-hr">
      <div class="kot-foot">
        ${escapeHtml(kot.restaurant_name || state.data?.settings?.restaurant_name || "Happi Family Dhaba")} &bull; KITCHEN COPY
      </div>
    `;
    hideAllModals();
    openModal("kot-modal");
    if (opts.autoPrint) {
      triggerDirectPrint("kot-modal", opts.onAfterPrint || null);
    }
  }

  // ================= ACTIONS =================

  function switchView(viewName) {
    state.activeView = viewName;
    $("app-shell").classList.toggle("billing-mode", viewName === "billing");
    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === viewName);
    });
    document.querySelectorAll(".view").forEach((v) => {
      v.classList.toggle("active", v.id === `view-${viewName}`);
    });
    if (viewName === "billing" && state.unlocked) {
      state.billingSearch = "";
      const billingSearchEl = $("billing-search");
      if (billingSearchEl) billingSearchEl.value = "";
      state.billingCategory = getDefaultBillingCategory();
      renderBillingCatalog();
    }
    if (viewName === "menu" && state.unlocked) {
      renderMenuManagement();
    }
    if (viewName === "parcels" && state.unlocked) {
      renderParcelsView();
      loadParcelOrders(state.parcelStatusFilter);
    }
    if (viewName === "bills" && state.unlocked) {
      applyBillsDatePreset("today", true);
    }
    if (viewName === "reports" && state.unlocked) {
      syncOwnerReportsGate();
      if (state.ownerVerified) {
        loadSalesReport();
        renderBackupInfo();
        refreshAutoBackupStatus();
      }
    }
    if (state.unlocked) {
      sendDeviceHeartbeat(viewName);
    }
  }

  function addItemToCart(itemId) {
    const item = (state.data.items || []).find((i) => i.id === itemId);
    if (!item || !item.available) return;
    if (state.orderType === "Dine-In" && !state.activeTableId) {
      toast("Select a Dine-In table (G1–G20 or A1–A8) first.", "error");
      return;
    }
    state.cart[itemId] = (state.cart[itemId] || 0) + 1;
    renderBillingCatalog();
    renderTicket({ scrollToBottom: true });
  }

  function adjustCartQty(itemId, delta) {
    const next = (state.cart[itemId] || 0) + delta;
    if (next <= 0) {
      delete state.cart[itemId];
    } else {
      state.cart[itemId] = Math.min(999, next);
    }
    renderBillingCatalog();
    renderTicket({ scrollToBottom: delta > 0 });
  }

  function getCartLinesPayload() {
    return Object.entries(state.cart)
      .filter(([, qty]) => qty > 0)
      .map(([item_id, quantity]) => ({ item_id, quantity }));
  }

  let refreshStatePromise = null;
  let refreshStateQueued = false;

  const POS_SYNC_CHANNEL_NAME = "happi-pos-state-sync";
  const POS_SYNC_STORAGE_KEY = "happi_pos_state_sync_ts";
  let posSyncChannel = null;

  function notifyPosStateChanged(reason = "menu") {
    const payload = {
      type: "pos-state-changed",
      reason,
      updatedAt: state.lastDataUpdatedAt || "",
      ts: Date.now(),
    };
    try {
      if (posSyncChannel) {
        posSyncChannel.postMessage(payload);
      }
    } catch {
      // Ignore BroadcastChannel post errors
    }
    try {
      window.localStorage?.setItem(POS_SYNC_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota/private mode errors
    }
  }

  function initCrossTabSync() {
    if (typeof window.BroadcastChannel === "function") {
      try {
        posSyncChannel = new BroadcastChannel(POS_SYNC_CHANNEL_NAME);
        posSyncChannel.onmessage = (event) => {
          if (event?.data?.type === "pos-state-changed" && state.unlocked) {
            refreshState().catch(() => {});
          }
        };
      } catch {
        posSyncChannel = null;
      }
    }
    window.addEventListener("storage", (e) => {
      if (e.key === POS_SYNC_STORAGE_KEY && state.unlocked) {
        refreshState().catch(() => {});
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && state.unlocked) {
        sendDeviceHeartbeat();
      }
    });
  }

  async function refreshState() {
    if (refreshStatePromise) {
      refreshStateQueued = true;
      return refreshStatePromise;
    }
    refreshStatePromise = (async () => {
      do {
        refreshStateQueued = false;
        const res = await api("/api/state");
        state.data = res.data;
        state.lastDataUpdatedAt = res.data?.updated_at || "";
        state.runningParcelsCache = null;
        state.savedParcelsTodayCache = null;
        if (res.vault_info) state.vaultInfo = res.vault_info;
        if (res.auto_backup) state.autoBackup = res.auto_backup;
        if (res.auth) {
          state.ownerVerified = Boolean(res.auth.owner_verified);
        }
        renderAll();
        renderBackupInfo();
        if (state.activeView === "parcels") {
          loadParcelOrders(state.parcelStatusFilter);
        }
        if (state.activeView === "reports") {
          syncOwnerReportsGate();
          if (state.ownerVerified) {
            loadSalesReport();
          }
        }
      } while (refreshStateQueued && state.unlocked);
    })();
    try {
      await refreshStatePromise;
    } finally {
      refreshStatePromise = null;
    }
  }

  // ================= DAILY SALES REPORTS & ENCRYPTED BACKUP =================

  function getLocalDateISO(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function formatBytes(bytes) {
    const b = Number(bytes || 0);
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  function applyReportPreset(preset, fetchNow = true) {
    state.reportPreset = preset;
    const today = getLocalDateISO(0);
    if (preset === "today") {
      state.reportFrom = today;
      state.reportTo = today;
    } else if (preset === "yesterday") {
      const y = getLocalDateISO(-1);
      state.reportFrom = y;
      state.reportTo = y;
    } else if (preset === "7days") {
      state.reportFrom = getLocalDateISO(-6);
      state.reportTo = today;
    } else if (preset === "month") {
      const d = new Date();
      state.reportFrom = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
      state.reportTo = today;
    } else if (preset === "all") {
      state.reportFrom = "";
      state.reportTo = "";
    }

    $("report-from").value = state.reportFrom;
    $("report-to").value = state.reportTo;
    $("report-presets")
      .querySelectorAll("[data-preset]")
      .forEach((btn) => btn.classList.toggle("active", btn.dataset.preset === preset));

    if (fetchNow && state.unlocked) {
      loadSalesReport();
    }
  }

  function getReportQueryString() {
    const params = new URLSearchParams();
    if (state.reportFrom) params.set("from", state.reportFrom);
    if (state.reportTo) params.set("to", state.reportTo);
    if (state.reportSection && state.reportSection !== "all") {
      params.set("section", state.reportSection);
    }
    const qs = params.toString();
    return qs ? `?${qs}` : "";
  }

  function renderReportSectionFilter(availableSections) {
    const switcher = $("report-section-filter");
    if (!switcher) return;

    let sections = Array.isArray(availableSections) && availableSections.length > 0
      ? availableSections
      : [
          { id: "all", label: "All Sections" },
          ...getTableSections().map((sec) => {
            const prefix = String(sec.prefix || sec.id || "").toUpperCase();
            const name = String(sec.name || sec.id || prefix);
            return {
              id: String(sec.id || prefix).toUpperCase(),
              label: name.includes(`(${prefix})`) ? name : `${name} (${prefix})`,
            };
          }),
          { id: "parcel", label: "Parcel" },
          { id: "delivery", label: "Delivery" },
        ];

    const validIds = new Set(sections.map((s) => String(s.id)));
    if (!validIds.has(String(state.reportSection || "all"))) {
      state.reportSection = "all";
    }

    switcher.innerHTML = sections
      .map((sec) => {
        const isActive = String(sec.id) === String(state.reportSection || "all");
        return `<button type="button" class="sec-btn ${isActive ? "active" : ""}" data-report-section="${escapeHtml(sec.id)}" role="tab" aria-selected="${isActive ? "true" : "false"}">${escapeHtml(sec.label)}</button>`;
      })
      .join("");
  }

  function syncOwnerReportsGate() {
    const gate = $("reports-owner-lock-gate");
    const content = $("reports-owner-content");
    const isOwner = Boolean(state.ownerVerified);
    if (gate && content) {
      gate.classList.toggle("hidden", isOwner);
      content.classList.toggle("hidden", !isOwner);
      if (!isOwner) {
        showError($("reports-owner-error"), "");
        const input = $("reports-owner-credential");
        if (input && state.activeView === "reports") {
          input.value = "";
          setTimeout(() => input.focus(), 40);
        }
      }
    }
    if (state.unlocked && state.data) {
      renderBillsAndKots();
    }
  }

  async function handleReportsOwnerUnlockSubmit(e) {
    e.preventDefault();
    showError($("reports-owner-error"), "");
    const input = $("reports-owner-credential");
    const credential = input ? input.value : "";
    if (!credential.trim()) {
      showError($("reports-owner-error"), "Please enter your Master Password.");
      return;
    }
    const btn = $("reports-owner-submit-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Verifying...";
    }
    try {
      await api("/api/auth/owner-unlock", {
        method: "POST",
        body: { credential },
      });
      if (input) input.value = "";
      state.ownerVerified = true;
      syncOwnerReportsGate();
      renderBackupInfo();
      refreshAutoBackupStatus();
      await loadSalesReport();
      toast("Owner access unlocked.", "success");
    } catch (err) {
      showError($("reports-owner-error"), err.message);
      if (input) input.select();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Unlock Owner Reports & Backup";
      }
    }
  }

  async function lockOwnerAccessNow() {
    try {
      await api("/api/auth/owner-lock", { method: "POST", body: {} });
    } catch {
      // Lock client view even if network request fails
    }
    state.ownerVerified = false;
    state.reportData = null;
    if (state.editBill?.open) {
      state.editBill.overrideDateTime = false;
      if ($("edit-bill-override-dt-toggle")) $("edit-bill-override-dt-toggle").checked = false;
      $("edit-bill-override-dt-owner-wrap")?.classList.add("hidden");
      $("edit-bill-override-dt-input-wrap")?.classList.add("hidden");
      $("edit-bill-override-dt-staff-note")?.classList.remove("hidden");
      updateEditBillDirtyState();
    }
    syncOwnerReportsGate();
    toast("Owner access locked.", "info");
  }

  async function loadSalesReport() {
    if (!state.unlocked || !state.ownerVerified) return;
    try {
      const res = await api(`/api/reports/summary${getReportQueryString()}`);
      state.reportData = res.report;
      if (res.report?.section_filter) {
        state.reportSection = res.report.section_filter;
      }
      renderSalesReport();
    } catch (err) {
      if (err.status === 403 && err.payload?.owner_required) {
        state.ownerVerified = false;
        syncOwnerReportsGate();
        return;
      }
      toast(err.message, "error");
    }
  }

  const REPORT_CATEGORY_ALIAS_MAP = {
    soups: { key: "soups", name: "Soups", color: "#0891b2" },
    soup: { key: "soups", name: "Soups", color: "#0891b2" },
    tandoori: { key: "tandoori", name: "Tandoori", color: "#dc2626" },
    tandoor: { key: "tandoori", name: "Tandoori", color: "#dc2626" },
    "chinese veg appetizers": { key: "chinese_veg_appetizers", name: "Chinese Veg Appetizers", color: "#059669" },
    "chinese veg appetizer": { key: "chinese_veg_appetizers", name: "Chinese Veg Appetizers", color: "#059669" },
    "chinese veg starters": { key: "chinese_veg_appetizers", name: "Chinese Veg Appetizers", color: "#059669" },
    "chinese veg starter": { key: "chinese_veg_appetizers", name: "Chinese Veg Appetizers", color: "#059669" },
    "veg appetizers": { key: "chinese_veg_appetizers", name: "Chinese Veg Appetizers", color: "#059669" },
    "veg appetizer": { key: "chinese_veg_appetizers", name: "Chinese Veg Appetizers", color: "#059669" },
    "veg starters": { key: "chinese_veg_appetizers", name: "Chinese Veg Appetizers", color: "#059669" },
    "veg starter": { key: "chinese_veg_appetizers", name: "Chinese Veg Appetizers", color: "#059669" },
    "non veg appetizers": { key: "non_veg_appetizers", name: "Non-Veg Appetizers", color: "#d97706" },
    "non veg appetizer": { key: "non_veg_appetizers", name: "Non-Veg Appetizers", color: "#d97706" },
    "non veg starters": { key: "non_veg_appetizers", name: "Non-Veg Appetizers", color: "#d97706" },
    "non veg starter": { key: "non_veg_appetizers", name: "Non-Veg Appetizers", color: "#d97706" },
    "indian breads": { key: "indian_breads", name: "Indian Breads", color: "#d97706" },
    "indian bread": { key: "indian_breads", name: "Indian Breads", color: "#d97706" },
    biryanis: { key: "biriyanis", name: "Biriyanis", color: "#7c3aed" },
    biryani: { key: "biriyanis", name: "Biriyanis", color: "#7c3aed" },
    "biryani s": { key: "biriyanis", name: "Biriyanis", color: "#7c3aed" },
    "biryanis s": { key: "biriyanis", name: "Biriyanis", color: "#7c3aed" },
    biriyanis: { key: "biriyanis", name: "Biriyanis", color: "#7c3aed" },
    biriyani: { key: "biriyanis", name: "Biriyanis", color: "#7c3aed" },
    "biriyani s": { key: "biriyanis", name: "Biriyanis", color: "#7c3aed" },
    "biriyanis s": { key: "biriyanis", name: "Biriyanis", color: "#7c3aed" },
    "veg curries": { key: "veg_curries", name: "Veg Curries", color: "#059669" },
    "veg curry": { key: "veg_curries", name: "Veg Curries", color: "#059669" },
    "non veg curries": { key: "non_veg_curries", name: "Non-Veg Curries", color: "#dc2626" },
    "non veg curry": { key: "non_veg_curries", name: "Non-Veg Curries", color: "#dc2626" },
    "rice items": { key: "rice_items", name: "Rice Items", color: "#2563eb" },
    "rice item": { key: "rice_items", name: "Rice Items", color: "#2563eb" },
    "fried rice": { key: "rice_items", name: "Rice Items", color: "#2563eb" },
    "fried rices": { key: "rice_items", name: "Rice Items", color: "#2563eb" },
    desserts: { key: "desserts", name: "Desserts", color: "#7c3aed" },
    dessert: { key: "desserts", name: "Desserts", color: "#7c3aed" },
    "special combo offer": { key: "combo_offers", name: "Combo Offers", color: "#db2777" },
    "special combo offers": { key: "combo_offers", name: "Combo Offers", color: "#db2777" },
    "combo offers": { key: "combo_offers", name: "Combo Offers", color: "#db2777" },
    "combo offer": { key: "combo_offers", name: "Combo Offers", color: "#db2777" },
    parcel: { key: "parcel_packaging", name: "Parcel Packaging", color: "#4b5563" },
    parcels: { key: "parcel_packaging", name: "Parcel Packaging", color: "#4b5563" },
    "parcel packaging": { key: "parcel_packaging", name: "Parcel Packaging", color: "#4b5563" },
    "parcel packing": { key: "parcel_packaging", name: "Parcel Packaging", color: "#4b5563" },
    "parcel extra": { key: "parcel_packaging", name: "Parcel Packaging", color: "#4b5563" },
    "parcel extras": { key: "parcel_packaging", name: "Parcel Packaging", color: "#4b5563" },
    packaging: { key: "parcel_packaging", name: "Parcel Packaging", color: "#4b5563" },
    packing: { key: "parcel_packaging", name: "Parcel Packaging", color: "#4b5563" },
  };

  function stemReportCategoryWord(word) {
    const w = String(word || "").toLowerCase().trim();
    if (!w) return "";
    if (w === "biryani" || w === "biryanis" || w === "biriyani" || w === "biriyanis") {
      return "biriyani";
    }
    if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
    if (
      w.length > 4 &&
      (w.endsWith("ches") || w.endsWith("shes") || w.endsWith("xes") || w.endsWith("zes"))
    ) {
      return w.slice(0, -2);
    }
    if (
      w.length > 3 &&
      w.endsWith("s") &&
      !w.endsWith("ss") &&
      !w.endsWith("us") &&
      !w.endsWith("is")
    ) {
      return w.slice(0, -1);
    }
    return w;
  }

  function toTitleCaseLabel(str) {
    return String(str || "").replace(/\b([a-z])([a-z]*)/gi, (_, a, b) => a.toUpperCase() + b.toLowerCase());
  }

  function normalizeReportCategoryIdentity(rawName, fallbackColor = "#4b5563") {
    const cleaned = String(rawName || "").replace(/\s+/g, " ").trim();
    if (!cleaned) {
      return { key: "uncategorized_extras", name: "Uncategorized / Extras", color: "#4b5563", isAlias: true };
    }
    const norm = cleaned.replace(/[’‘`´′]/g, "'");
    let noPoss = norm
      .replace(/\s*'\s*s\b/gi, "")
      .replace(/[\s.,:;!?'"/\-–—&]+$/g, "")
      .replace(/^[\s.,:;!?'"/\-–—&]+/g, "")
      .trim();
    if (!noPoss) {
      return { key: "uncategorized_extras", name: "Uncategorized / Extras", color: "#4b5563", isAlias: true };
    }

    const tokenStr = noPoss
      .toLowerCase()
      .replace(/[-–—'_/&.,:;!?"()]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const tokenClean = tokenStr.replace(/\s+s$/, "").trim() || tokenStr;

    for (const cand of [tokenStr, tokenClean]) {
      if (REPORT_CATEGORY_ALIAS_MAP[cand]) {
        const hit = REPORT_CATEGORY_ALIAS_MAP[cand];
        return { key: hit.key, name: hit.name, color: hit.color, isAlias: true };
      }
    }

    const stemmed = tokenClean
      .split(" ")
      .map(stemReportCategoryWord)
      .filter(Boolean)
      .join(" ");
    if (REPORT_CATEGORY_ALIAS_MAP[stemmed]) {
      const hit = REPORT_CATEGORY_ALIAS_MAP[stemmed];
      return { key: hit.key, name: hit.name, color: hit.color, isAlias: true };
    }

    const genericKey =
      (stemmed || tokenClean).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || tokenClean;
    const displayBase = noPoss.replace(/\s+/g, " ").trim();
    const isAllUpper = displayBase === displayBase.toUpperCase() && displayBase !== displayBase.toLowerCase();
    const isAllLower = displayBase === displayBase.toLowerCase() && displayBase !== displayBase.toUpperCase();
    const displayName = isAllUpper || isAllLower ? toTitleCaseLabel(displayBase) : displayBase;
    return {
      key: genericKey,
      name: displayName,
      color: /^#[0-9a-fA-F]{3,8}$/.test(String(fallbackColor || "")) ? fallbackColor : "#4b5563",
      isAlias: false,
    };
  }

  function normalizeReportItemIdentity(rawName, catKey = "") {
    let cleaned = String(rawName || "").replace(/\s+/g, " ").trim();
    if (!cleaned) return { key: "unknown item", name: "Unknown Item" };

    cleaned = cleaned.replace(/[’‘`´′]/g, "'").replace(/[\s.,:;!?]+$/g, "").trim() || cleaned;

    let key = cleaned
      .toLowerCase()
      .replace(/\s*[–—-]\s*/g, " - ")
      .replace(/\bnon\s*-\s*veg\b/g, "non veg")
      .replace(/\s+and\s+/g, " & ")
      .replace(/\bspl\.?\s+/g, "spl ")
      .replace(/\bbiriyani(?:'s|\s+'s)?\b/g, "biryani")
      .replace(/\bbiryani(?:'s|\s+'s)\b/g, "biryani")
      .replace(/biriyani/g, "biryani")
      .replace(/mughlai/g, "mughalai")
      .replace(/afgani/g, "afghani")
      .replace(/mogalai/g, "moghalai")
      .replace(/\(b\/l\)/g, "(bl)")
      .replace(/[\s.,:;!?]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();

    if ((!catKey || catKey === "soups") && key === "chicken hot & sour") {
      return { key: "chicken hot & sour soup", name: "Chicken Hot & Sour Soup" };
    }
    if (catKey === "non_veg_curries" && key === "kaju chicken (curry)") {
      return { key: "kaju chicken", name: "Kaju Chicken" };
    }
    if ((!catKey || catKey === "non_veg_appetizers") && (key === "chicken chilli" || key === "chilli chicken")) {
      return { key: "chilli chicken", name: "Chilli Chicken" };
    }
    if ((!catKey || catKey === "non_veg_appetizers") && (key === "chicken majestic" || key === "majestic chicken")) {
      return { key: "majestic chicken", name: "Majestic Chicken" };
    }
    if ((!catKey || catKey === "non_veg_curries") && (key === "chicken moghalai" || key === "moghalai chicken")) {
      return { key: "moghalai chicken", name: "Moghalai Chicken" };
    }
    if ((!catKey || catKey === "desserts") && (key === "dessert - 2 scoops" || key === "desserts - 2 scoops")) {
      return { key: "dessert - 2 scoops", name: "Dessert – 2 Scoops" };
    }
    if ((!catKey || catKey === "combo_offers") && (key === "spl combo offer" || key === "special combo offer")) {
      return { key: "special combo offer", name: "Special Combo Offer" };
    }
    if (
      (!catKey || catKey === "non_veg_curries") &&
      (key === "special chicken curry (bl) - hfd special" ||
        key === "special chicken curry (bl) (hfd special)")
    ) {
      return {
        key: "special chicken curry (bl) - hfd special",
        name: "Special Chicken Curry (BL) – HFD Special",
      };
    }

    cleaned = cleaned
      .replace(/biriyani/gi, "Biryani")
      .replace(/mughlai/gi, "Mughalai")
      .replace(/afgani/gi, "Afghani")
      .replace(/\(b\/l\)/gi, "(BL)")
      .replace(/\bspl\s+/gi, "Spl. ");

    return { key, name: cleaned };
  }

  function buildUnifiedCategorySales(rep) {
    const rawCategories = Array.isArray(rep?.category_sales) ? rep.category_sales : [];
    const dedupedCatMap = new Map();

    const addItemToCategory = (rawCatName, rawColor, rawItemName, qty, sales) => {
      if (qty <= 0) return;
      const catInfo = normalizeReportCategoryIdentity(rawCatName, rawColor);
      const itemInfo = normalizeReportItemIdentity(rawItemName, catInfo.key);
      if (!dedupedCatMap.has(catInfo.key)) {
        dedupedCatMap.set(catInfo.key, {
          category_key: catInfo.key,
          category_name: catInfo.name,
          color: catInfo.color,
          isAlias: catInfo.isAlias,
          total_quantity: 0,
          total_sales: 0,
          itemsMap: new Map(),
        });
      }
      const bucket = dedupedCatMap.get(catInfo.key);
      if (!bucket.isAlias && !catInfo.isAlias) {
        const pLow = bucket.category_name.toLowerCase();
        const dLow = catInfo.name.toLowerCase();
        if (dLow === `${pLow}s` || (pLow.endsWith("y") && dLow === `${pLow.slice(0, -1)}ies`)) {
          bucket.category_name = catInfo.name;
        }
      }
      if (!bucket.itemsMap.has(itemInfo.key)) {
        bucket.itemsMap.set(itemInfo.key, { name: itemInfo.name, quantity: 0, total_sales: 0 });
      } else {
        const prev = bucket.itemsMap.get(itemInfo.key).name;
        const prevFlat = prev === prev.toUpperCase() || prev === prev.toLowerCase();
        const nextFlat = itemInfo.name === itemInfo.name.toUpperCase() || itemInfo.name === itemInfo.name.toLowerCase();
        if (prevFlat && !nextFlat) {
          bucket.itemsMap.get(itemInfo.key).name = itemInfo.name;
        }
      }
      const itemEntry = bucket.itemsMap.get(itemInfo.key);
      itemEntry.quantity += qty;
      itemEntry.total_sales = roundMoney(itemEntry.total_sales + sales);
      bucket.total_quantity += qty;
      bucket.total_sales = roundMoney(bucket.total_sales + sales);
    };

    if (rawCategories.length > 0) {
      for (const rawCat of rawCategories) {
        if (!rawCat) continue;
        const rawItems = Array.isArray(rawCat.items) ? rawCat.items : [];
        if (rawItems.length > 0) {
          for (const it of rawItems) {
            addItemToCategory(
              rawCat.category_name,
              rawCat.color,
              it?.name || "Unknown Item",
              Number(it?.quantity || 0),
              Number(it?.total_sales || 0)
            );
          }
        } else {
          const catInfo = normalizeReportCategoryIdentity(rawCat.category_name, rawCat.color);
          if (!dedupedCatMap.has(catInfo.key)) {
            dedupedCatMap.set(catInfo.key, {
              category_key: catInfo.key,
              category_name: catInfo.name,
              color: catInfo.color,
              isAlias: catInfo.isAlias,
              total_quantity: 0,
              total_sales: 0,
              itemsMap: new Map(),
            });
          }
          const bucket = dedupedCatMap.get(catInfo.key);
          bucket.total_quantity += Number(rawCat.total_quantity || 0);
          bucket.total_sales = roundMoney(bucket.total_sales + Number(rawCat.total_sales || 0));
        }
      }
    } else if (Array.isArray(rep?.bills) && rep.bills.length > 0) {
      // Fallback: build directly from bills + local menu catalog if backend did not provide category_sales
      const catsById = new Map((state.data?.categories || []).map((c) => [c.id, c]));
      const itemsById = new Map((state.data?.items || []).map((i) => [i.id, i]));
      const mainCatByNormName = new Map();
      for (const it of state.data?.items || []) {
        const c = catsById.get(it.category_id);
        if (c && c.name && !isFavouriteCategory(c)) {
          const nk = normalizeItemNameKey(it.name);
          if (nk && !mainCatByNormName.has(nk)) {
            mainCatByNormName.set(nk, c);
          }
        }
      }
      for (const bill of rep.bills) {
        for (const line of bill.lines || []) {
          const qty = Number(line.quantity || 0);
          if (qty <= 0) continue;
          const sales =
            line.line_total !== undefined && line.line_total !== null
              ? Number(line.line_total)
              : roundMoney(Number(line.unit_price || 0) * qty);
          const lid = String(line.item_id || "");
          const lname = String(line.name || "Unknown Item").trim();
          const rawSnapCat = String(line.category_name || "").trim();
          let catName = isFavouriteCategory({ name: rawSnapCat }) ? "" : rawSnapCat;
          let catColor = "#4b5563";
          if (
            lid === "pkg_small_parcel" ||
            lid === "pkg_big_parcel" ||
            lname.toLowerCase() === "small parcel" ||
            lname.toLowerCase() === "big parcel"
          ) {
            catName = "Parcel Packaging";
          } else {
            const mItem = itemsById.get(lid);
            const mCat = mItem ? catsById.get(mItem.category_id) : null;
            if (mCat && mCat.name && !isFavouriteCategory(mCat)) {
              catName = mCat.name;
              catColor = mCat.color || "#4b5563";
            } else if (!catName) {
              const nameCat = mainCatByNormName.get(normalizeItemNameKey(lname));
              if (nameCat && nameCat.name) {
                catName = nameCat.name;
                catColor = nameCat.color || "#4b5563";
              }
            }
          }
          addItemToCategory(catName, catColor, lname, qty, sales);
        }
      }
    }

    return Array.from(dedupedCatMap.values())
      .map((c) => ({
        category_key: c.category_key,
        category_name: c.category_name,
        color: c.color,
        total_quantity: c.total_quantity,
        total_sales: c.total_sales,
        items: Array.from(c.itemsMap.values()),
      }))
      .sort((a, b) => {
        const aUncat = a.category_key === "uncategorized_extras" ? 1 : 0;
        const bUncat = b.category_key === "uncategorized_extras" ? 1 : 0;
        if (aUncat !== bUncat) return aUncat - bUncat;
        const revDiff = Number(b.total_sales || 0) - Number(a.total_sales || 0);
        if (revDiff !== 0) return revDiff;
        const qtyDiff = Number(b.total_quantity || 0) - Number(a.total_quantity || 0);
        if (qtyDiff !== 0) return qtyDiff;
        return String(a.category_name || "").localeCompare(String(b.category_name || ""), undefined, {
          sensitivity: "base",
        });
      });
  }

  function renderCategoryWiseSales() {
    const rep = state.reportData;
    const wrap = $("rep-category-sales-wrap");
    const badge = $("rep-categories-summary-badge");
    const expandBtn = $("rep-expand-all-cats-btn");
    const collapseBtn = $("rep-collapse-all-cats-btn");
    if (!wrap) return;
    if (!rep) {
      wrap.innerHTML = "";
      return;
    }

    const cur = rep.currency || state.data?.settings?.currency || "₹";
    const categories = buildUnifiedCategorySales(rep);

    const grandQty = categories.reduce((sum, c) => sum + Number(c.total_quantity || 0), 0);
    const grandRevenue = categories.reduce((sum, c) => sum + Number(c.total_sales || 0), 0);

    const subtitle = $("rep-category-sales-subtitle");
    if (subtitle) {
      const secFilter = rep.section_filter || state.reportSection || "all";
      const secLabel = rep.section_label || "All Sections";
      if (secFilter === "all") {
        const includedLabels = (Array.isArray(rep.available_sections) ? rep.available_sections : [])
          .filter((s) => s && s.id && s.id !== "all" && s.id !== "delivery")
          .map((s) => String(s.label || s.id));
        const sectionsSummary =
          includedLabels.length > 0
            ? includedLabels.join(", ")
            : "Section G, Section A, Kittu & Parcel";
        subtitle.textContent = `Combined sales across All Sections (${sectionsSummary}) merged by category and item`;
      } else {
        subtitle.textContent = `Showing category-wise item sales filtered to ${secLabel}`;
      }
    }

    if (badge) {
      badge.textContent = `${categories.length} ${categories.length === 1 ? "Category" : "Categories"} • ${grandQty} ${grandQty === 1 ? "Item" : "Items"}`;
    }
    if (expandBtn) expandBtn.disabled = categories.length === 0;
    if (collapseBtn) collapseBtn.disabled = categories.length === 0;

    if (categories.length === 0) {
      wrap.innerHTML = `
        <div class="empty-state">
          <h3>No category sales recorded for this period</h3>
          <p>Try selecting another date range (e.g., <strong>All Time</strong>) or settle a bill to view the category-wise breakdown.</p>
        </div>
      `;
      return;
    }

    const sortMode = state.reportCategorySort === "alpha" ? "alpha" : "qty";

    const cardsHtml = categories
      .map((cat) => {
        const catKey = String(cat.category_key || cat.category_name || "").toLowerCase();
        const isExpanded = !state.collapsedReportCategories.has(catKey);
        const accentColor = /^#[0-9a-fA-F]{3,8}$/.test(String(cat.color || ""))
          ? cat.color
          : "#4b5563";
        const catTotalSales = Number(cat.total_sales || 0);
        const catTotalQty = Number(cat.total_quantity || 0);
        const sharePct = grandRevenue > 0 ? Math.round((catTotalSales / grandRevenue) * 100) : 0;

        const sortedItems = [...(cat.items || [])].sort((a, b) => {
          if (sortMode === "alpha") {
            return String(a.name || "").localeCompare(String(b.name || ""), undefined, {
              sensitivity: "base",
            });
          }
          const qtyDiff = Number(b.quantity || 0) - Number(a.quantity || 0);
          if (qtyDiff !== 0) return qtyDiff;
          const revDiff = Number(b.total_sales || 0) - Number(a.total_sales || 0);
          if (revDiff !== 0) return revDiff;
          return String(a.name || "").localeCompare(String(b.name || ""), undefined, {
            sensitivity: "base",
          });
        });

        const uniqueCount = sortedItems.length;

        return `
          <div class="category-sales-card ${isExpanded ? "is-expanded" : ""}" data-report-cat-card="${escapeHtml(catKey)}">
            <button
              type="button"
              class="category-sales-header"
              style="--cat-accent: ${escapeHtml(accentColor)};"
              data-toggle-report-cat="${escapeHtml(catKey)}"
              aria-expanded="${isExpanded ? "true" : "false"}"
            >
              <span class="category-sales-header-left">
                <span class="category-sales-dot" aria-hidden="true"></span>
                <span class="category-sales-title">${escapeHtml(cat.category_name)}</span>
                <span class="category-sales-dish-count">${uniqueCount} ${uniqueCount === 1 ? "dish" : "dishes"}</span>
              </span>
              <span class="category-sales-header-right">
                <span class="category-sales-qty-pill">Total Items: ${escapeHtml(catTotalQty)}</span>
                <span class="category-sales-rev">${escapeHtml(formatReportMoney(catTotalSales, cur))}</span>
                <span class="category-sales-share">${sharePct}%</span>
                <span class="category-sales-chevron" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="6 9 12 15 18 9"></polyline>
                  </svg>
                </span>
              </span>
            </button>
            <div class="category-sales-body">
              <table class="category-sales-table">
                <thead>
                  <tr>
                    <th style="width: 44px;">#</th>
                    <th>Item Name</th>
                    <th class="num" style="width: 170px;">Total Quantity Sold</th>
                    <th class="num" style="width: 180px;">Total Sales Amount</th>
                  </tr>
                </thead>
                <tbody>
                  ${sortedItems
                    .map(
                      (it, idx) => `
                        <tr>
                          <td class="muted-text">${idx + 1}</td>
                          <td><strong>${escapeHtml(it.name)}</strong></td>
                          <td class="num"><strong>${escapeHtml(it.quantity)}</strong></td>
                          <td class="num"><strong>${escapeHtml(formatReportMoney(it.total_sales, cur))}</strong></td>
                        </tr>
                      `
                    )
                    .join("")}
                </tbody>
                <tfoot>
                  <tr>
                    <td colspan="2">Category Total &mdash; ${escapeHtml(cat.category_name)}</td>
                    <td class="num">Total Items: ${escapeHtml(catTotalQty)}</td>
                    <td class="num">${escapeHtml(formatReportMoney(catTotalSales, cur))}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        `;
      })
      .join("");

    const grandFooterHtml = `
      <div class="category-sales-grand-footer">
        <span>All Categories Total (${categories.length} ${categories.length === 1 ? "category" : "categories"})</span>
        <div class="category-sales-grand-metrics">
          <span>Total Items: <strong>${escapeHtml(grandQty)}</strong></span>
          <span>Item Sales Total: <strong>${escapeHtml(formatReportMoney(grandRevenue, cur))}</strong></span>
        </div>
      </div>
    `;

    wrap.innerHTML = cardsHtml + grandFooterHtml;
  }

  function renderSalesReport() {
    const rep = state.reportData;
    if (!rep) return;
    const cur = rep.currency || state.data?.settings?.currency || "$";

    renderReportSectionFilter(rep.available_sections);

    $("rep-total-sales").textContent = formatMoney(rep.total_sales, cur);
    const totalTaxable = roundMoney(
      rep.total_taxable_subtotal !== undefined && rep.total_taxable_subtotal !== null
        ? rep.total_taxable_subtotal
        : rep.total_subtotal || 0
    );
    const totalNonGst = roundMoney(rep.total_non_gst || 0);
    const totalDisc = roundMoney(rep.total_discount || 0);
    const totalRoundOff = roundMoney(rep.total_round_off || 0);
    const gstDetail =
      Number(rep.total_tax || 0) > 0 && rep.total_cgst !== undefined && rep.total_sgst !== undefined
        ? `GST ${formatMoney(rep.total_tax, cur)} (CGST ${formatMoney(rep.total_cgst, cur)} + SGST ${formatMoney(rep.total_sgst, cur)})`
        : `GST ${formatMoney(rep.total_tax, cur)}`;
    const summaryParts = [
      `Taxable ${formatMoney(totalTaxable, cur)}`,
    ];
    if (totalDisc > 0) {
      summaryParts.push(`Discounts -${formatMoney(totalDisc, cur)}`);
    }
    summaryParts.push(gstDetail);
    if (totalNonGst > 0) {
      summaryParts.push(`Non-GST Parcel ${formatMoney(totalNonGst, cur)}`);
    }
    if (Math.abs(totalRoundOff) >= 0.005) {
      summaryParts.push(`Round Off ${formatSignedAmount(totalRoundOff)}`);
    }
    $("rep-sub-tax").textContent = summaryParts.join(" • ");
    $("rep-bill-count").textContent = String(rep.bill_count);
    $("rep-avg-bill").textContent = `Avg Bill: ${formatMoney(rep.average_bill, cur)}`;
    $("rep-items-sold").textContent = String(rep.total_items_sold);
    const canceledCount = Number(rep.canceled_bill_count || 0);
    const canceledTotal = Number(rep.canceled_total_amount || 0);
    $("rep-canceled-count").textContent = String(canceledCount);
    $("rep-canceled-amount").textContent = `Canceled Value: ${formatMoney(canceledTotal, cur)}`;

    const rangeLabel =
      rep.from_date && rep.to_date
        ? rep.from_date === rep.to_date
          ? rep.from_date === getLocalDateISO(0)
            ? `Today (${rep.from_date})`
            : rep.from_date
          : `${rep.from_date} to ${rep.to_date}`
        : rep.from_date
          ? `From ${rep.from_date}`
          : rep.to_date
            ? `Until ${rep.to_date}`
            : "All Time";
    $("rep-range-label").textContent =
      rep.section_filter && rep.section_filter !== "all" && rep.section_label
        ? `${rangeLabel} • ${rep.section_label}`
        : rangeLabel;

    // Payment Mode Breakdown (Cash / UPI / Card)
    const pm = rep.payment_breakdown || {};
    const totalSales = Number(rep.total_sales || 0);
    const modes = [
      { key: "Cash", cls: "fill-cash" },
      { key: "UPI", cls: "fill-upi" },
      { key: "Card", cls: "fill-card" },
    ];
    if ((pm.Split?.count || 0) > 0) {
      modes.push({ key: "Split", cls: "fill-split" });
    }
    if ((pm.Other?.count || 0) > 0) {
      modes.push({ key: "Other", cls: "fill-other" });
    }

    const sortedModes = [...modes].sort(
      (a, b) => (pm[b.key]?.amount || 0) - (pm[a.key]?.amount || 0)
    );
    if (totalSales > 0 && sortedModes[0]) {
      const top = sortedModes[0].key;
      const topPct = Math.round(((pm[top]?.amount || 0) / totalSales) * 100);
      $("rep-top-payment").textContent = `${top} (${topPct}%)`;
      const miniParts = [
        `Cash ${formatMoney(pm.Cash?.amount || 0, cur)}`,
        `UPI ${formatMoney(pm.UPI?.amount || 0, cur)}`,
        `Card ${formatMoney(pm.Card?.amount || 0, cur)}`,
      ];
      if ((pm.Split?.amount || 0) > 0) {
        miniParts.push(`Split ${formatMoney(pm.Split.amount, cur)}`);
      }
      $("rep-payment-mini").textContent = miniParts.join(" • ");
    } else {
      $("rep-top-payment").textContent = "No Sales";
      $("rep-payment-mini").textContent = "Cash / UPI / Card";
    }

    $("rep-payment-breakdown").innerHTML = modes
      .map(({ key, cls }) => {
        const entry = pm[key] || { count: 0, amount: 0 };
        const pct = totalSales > 0 ? Math.round((entry.amount / totalSales) * 100) : 0;
        return `
          <div class="breakdown-row">
            <div class="breakdown-head">
              <span class="breakdown-name">${escapeHtml(key)} <span class="muted-text" style="font-weight:500;">(${entry.count} ${entry.count === 1 ? "bill" : "bills"})</span></span>
              <strong>${escapeHtml(formatMoney(entry.amount, cur))} <span class="muted-text" style="font-weight:500;">(${pct}%)</span></strong>
            </div>
            <div class="breakdown-track">
              <div class="breakdown-fill ${cls}" style="width:${pct}%"></div>
            </div>
          </div>
        `;
      })
      .join("");

    // Order Type Breakdown (Dine-In / Parcel / Delivery)
    const ot = rep.order_type_breakdown || {};
    const orderTypes = [
      { key: "Dine-In", cls: "fill-dinein" },
      { key: "Parcel", cls: "fill-parcel" },
      { key: "Delivery", cls: "fill-delivery" },
    ];
    $("rep-ordertype-breakdown").innerHTML = orderTypes
      .map(({ key, cls }) => {
        const entry = ot[key] || { count: 0, amount: 0, tax: 0, discount: 0, non_gst: 0 };
        const pct = totalSales > 0 ? Math.round((entry.amount / totalSales) * 100) : 0;
        const metaNotes = [];
        if (Number(entry.discount || 0) > 0) {
          metaNotes.push(`Disc -${formatMoney(entry.discount, cur)}`);
        }
        if (Number(entry.tax || 0) > 0) {
          metaNotes.push(`GST ${formatMoney(entry.tax, cur)}`);
        }
        if (Number(entry.non_gst || 0) > 0) {
          metaNotes.push(`Parcel ${formatMoney(entry.non_gst, cur)}`);
        }
        const extraMeta = metaNotes.length > 0 ? ` • ${metaNotes.join(" • ")}` : "";
        return `
          <div class="breakdown-row">
            <div class="breakdown-head">
              <span class="breakdown-name">${escapeHtml(key)} <span class="muted-text" style="font-weight:500;">(${entry.count} ${entry.count === 1 ? "bill" : "bills"}${escapeHtml(extraMeta)})</span></span>
              <strong>${escapeHtml(formatMoney(entry.amount, cur))} <span class="muted-text" style="font-weight:500;">(${pct}%)</span></strong>
            </div>
            <div class="breakdown-track">
              <div class="breakdown-fill ${cls}" style="width:${pct}%"></div>
            </div>
          </div>
        `;
      })
      .join("");

    // Unified Category Sales Breakdown
    renderCategoryWiseSales();

    // Item-wise Sales table (strictly deduplicated & using unified category labels)
    const unifiedCats = buildUnifiedCategorySales(rep);
    const items = unifiedCats
      .flatMap((cat) =>
        (cat.items || []).map((it) => ({
          name: it.name,
          category: cat.category_name,
          category_color: cat.color,
          quantity: Number(it.quantity || 0),
          total_sales: Number(it.total_sales || 0),
          avg_price: Number(it.quantity || 0) > 0 ? roundMoney(Number(it.total_sales || 0) / Number(it.quantity || 0)) : 0,
        }))
      )
      .sort((a, b) => {
        const revDiff = b.total_sales - a.total_sales;
        if (revDiff !== 0) return revDiff;
        const qtyDiff = b.quantity - a.quantity;
        if (qtyDiff !== 0) return qtyDiff;
        return String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" });
      });
    $("rep-unique-items-badge").textContent = `${items.length} ${items.length === 1 ? "Item" : "Items"}`;
    const wrap = $("rep-item-sales-wrap");

    if (items.length === 0) {
      wrap.innerHTML = `
        <div class="empty-state">
          <h3>No sales recorded for this period</h3>
          <p>Try selecting another date range (e.g., <strong>All Time</strong>) or settle a bill to see item-wise sales here.</p>
        </div>
      `;
    } else {
      const itemTotalSum = items.reduce((s, i) => s + Number(i.total_sales || 0), 0);
      wrap.innerHTML = `
        <table class="data-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Menu Item</th>
              <th>Category</th>
              <th class="num">Qty Sold</th>
              <th class="num">Avg Price</th>
              <th>Sales Share</th>
              <th class="num">Total Sales</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map((it, idx) => {
                const pct = itemTotalSum > 0 ? Math.round((it.total_sales / itemTotalSum) * 100) : 0;
                const catLabel = it.category || "Uncategorized / Extras";
                const catDotColor = /^#[0-9a-fA-F]{3,8}$/.test(String(it.category_color || ""))
                  ? it.category_color
                  : "#4b5563";
                return `
                  <tr>
                    <td class="muted-text">${idx + 1}</td>
                    <td><strong>${escapeHtml(it.name)}</strong></td>
                    <td>
                      <span class="item-cat-tag">
                        <span class="item-cat-tag-dot" style="background:${escapeHtml(catDotColor)};"></span>
                        ${escapeHtml(catLabel)}
                      </span>
                    </td>
                    <td class="num"><strong>${escapeHtml(it.quantity)}</strong></td>
                    <td class="num">${escapeHtml(formatReportMoney(it.avg_price, cur))}</td>
                    <td>
                      <div class="share-bar-wrap">
                        <div class="share-bar"><div class="share-bar-fill" style="width:${pct}%"></div></div>
                        <span class="muted-text" style="min-width:34px;">${pct}%</span>
                      </div>
                    </td>
                    <td class="num"><strong>${escapeHtml(formatReportMoney(it.total_sales, cur))}</strong></td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      `;
    }

    // Canceled Bills Details table
    const canceledList = rep.canceled_bills || [];
    $("rep-canceled-badge").textContent =
      canceledList.length > 0
        ? `${canceledList.length} Canceled • ${formatMoney(canceledTotal, cur)}`
        : "0 Canceled";
    $("rep-canceled-bills-wrap").innerHTML = buildCanceledBillsTableHtml(
      canceledList,
      cur,
      `
        <div class="empty-state">
          <h3>No canceled bills for this period</h3>
          <p>Any saved bill or Dine-In table order canceled during this date range will appear here with full details.</p>
        </div>
      `
    );
  }

  function renderBackupInfo() {
    const info = state.vaultInfo;
    if ($("backup-vault-file")) $("backup-vault-file").textContent = info?.filename || "pos_vault.enc";
    if ($("backup-vault-size")) $("backup-vault-size").textContent = info?.exists ? formatBytes(info.size_bytes) : "—";
    if ($("backup-vault-modified")) {
      $("backup-vault-modified").textContent = info?.modified_at
        ? formatDateTime(info.modified_at)
        : "—";
    }

    const ab = state.autoBackup;
    const folderLabel = ab?.folder || "./backups/";
    const retDays = ab?.retention_days || 30;
    const count = Number(ab?.backup_count || 0);
    const latestText = ab?.latest_file
      ? `${ab.latest_file} (${formatDateTime(ab.latest_modified_at)}${ab.latest_size_bytes ? ` • ${formatBytes(ab.latest_size_bytes)}` : ""})`
      : "No snapshot saved yet (created automatically on app start & daily reset)";

    if ($("backup-auto-status")) {
      $("backup-auto-status").textContent = `${folderLabel} • ${count} ${count === 1 ? "snapshot" : "snapshots"} (last ${retDays} days kept)`;
    }
    if ($("backup-auto-latest")) {
      $("backup-auto-latest").textContent = latestText;
    }
    if ($("settings-auto-backup-folder")) {
      $("settings-auto-backup-folder").textContent = folderLabel;
    }
    if ($("settings-auto-backup-latest")) {
      $("settings-auto-backup-latest").textContent = ab?.latest_file
        ? `Latest: ${ab.latest_file} (${formatDateTime(ab.latest_modified_at)}) • ${count} stored`
        : "Saves automatically on app start & daily bill/KOT reset";
    }
    if ($("settings-owner-pin-pill")) {
      $("settings-owner-pin-pill").textContent = "Master Password Protected";
    }
  }

  async function refreshAutoBackupStatus() {
    if (!state.unlocked) return;
    try {
      const res = await api("/api/backup/status");
      if (res.auto_backup) {
        state.autoBackup = res.auto_backup;
        renderBackupInfo();
      }
    } catch {
      // Non-critical status refresh
    }
  }

  function openOwnerBackupModal() {
    showError($("owner-backup-error"), "");
    const input = $("owner-backup-credential");
    if (input) input.value = "";
    const hint = $("owner-backup-hint");
    if (hint) {
      hint.textContent = "Enter your Master Password. Staff cannot export financial records without owner verification.";
    }
    openModal("owner-backup-modal");
    setTimeout(() => input?.focus(), 40);
  }

  async function handleOwnerBackupSubmit(e) {
    e.preventDefault();
    showError($("owner-backup-error"), "");
    const input = $("owner-backup-credential");
    const credential = input ? input.value : "";
    if (!credential.trim()) {
      showError($("owner-backup-error"), "Please enter your Master Password.");
      return;
    }

    const btn = $("owner-backup-submit-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Generating Backup...";
    }
    try {
      const res = await fetch("/api/backup/export", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...(state.csrfToken ? { "X-POS-CSRF": state.csrfToken } : {}),
        },
        body: JSON.stringify({ credential }),
      });

      if (res.status === 401) {
        const errData = await res.json().catch(() => ({}));
        if (errData.locked) {
          enterLockedUI("auto_lock");
          return;
        }
        throw new Error(errData.error || "Incorrect Master Password.");
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || "Could not generate backup.");
      }

      const blob = await res.blob();
      const disp = res.headers.get("Content-Disposition") || "";
      const match = disp.match(/filename="([^"]+)"/);
      const now = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const fallbackStamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
      const filename = match ? match[1] : `Happi_Family_Dhaba_Backup_${fallbackStamp}.zip`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      if (input) input.value = "";
      closeModal("owner-backup-modal");
      refreshAutoBackupStatus();
      toast("Backup downloaded successfully", "success");
    } catch (err) {
      showError($("owner-backup-error"), err.message);
      if (input) input.select();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Verify & Download Backup";
      }
    }
  }

  async function exportReportCsv() {
    if (!state.unlocked) return;
    try {
      const res = await fetch(`/api/reports/export.csv${getReportQueryString()}`, {
        credentials: "same-origin",
      });
      if (res.status === 401) {
        enterLockedUI("auto_lock");
        return;
      }
      if (res.status === 403) {
        const errData = await res.json().catch(() => ({}));
        if (errData.owner_required) {
          state.ownerVerified = false;
          syncOwnerReportsGate();
          toast("Master Password required to export CSV reports.", "error");
          return;
        }
        throw new Error(errData.error || "Access denied.");
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || "Failed to export CSV.");
      }
      const blob = await res.blob();
      const disp = res.headers.get("Content-Disposition") || "";
      const match = disp.match(/filename="([^"]+)"/);
      const filename = match ? match[1] : "pos_sales_report.csv";

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast(`Exported ${filename}`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function downloadEncryptedBackup() {
    if (!state.unlocked) return;
    try {
      const res = await fetch("/api/backup/download", {
        credentials: "same-origin",
      });
      if (res.status === 401) {
        enterLockedUI("auto_lock");
        return;
      }
      if (res.status === 403) {
        const errData = await res.json().catch(() => ({}));
        if (errData.owner_required) {
          state.ownerVerified = false;
          syncOwnerReportsGate();
          toast("Master Password required to download encrypted backup.", "error");
          return;
        }
        throw new Error(errData.error || "Access denied.");
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || "Could not download encrypted backup.");
      }
      const blob = await res.blob();
      const disp = res.headers.get("Content-Disposition") || "";
      const match = disp.match(/filename="([^"]+)"/);
      const filename = match ? match[1] : "pos_vault_backup.enc";

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast(`Encrypted backup saved: ${filename}`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openRestoreModal() {
    showError($("restore-error"), "");
    $("restore-file").value = "";
    $("restore-password").value = "";
    openModal("restore-modal");
  }

  function openDeleteHistoryModal() {
    showError($("delete-history-error"), "");
    const billsCount = (state.data?.bills || []).length;
    const canceledCount = (state.data?.canceled_bills || []).length;
    const kotsCount = (state.data?.kots || []).length;
    $("delete-history-summary").textContent =
      `${billsCount} saved ${billsCount === 1 ? "bill" : "bills"}, ${canceledCount} canceled ${canceledCount === 1 ? "bill" : "bills"}, and ${kotsCount} ${kotsCount === 1 ? "KOT" : "KOTs"}`;
    $("confirm-delete-history-check").checked = false;
    $("confirm-delete-history-btn").disabled = true;
    openModal("delete-history-modal");
  }

  async function handleDeleteHistorySubmit(e) {
    e.preventDefault();
    showError($("delete-history-error"), "");
    if (!$("confirm-delete-history-check").checked) {
      showError($("delete-history-error"), "Please check the confirmation box first.");
      return;
    }

    const btn = $("confirm-delete-history-btn");
    btn.disabled = true;
    btn.textContent = "Deleting...";
    try {
      const res = await api("/api/reports/clear-history", {
        method: "POST",
        body: { confirm: true },
      });
      closeModal("delete-history-modal");
      await refreshState();
      toast(
        `Previous data deleted (${res.deleted_bills} bill(s), ${res.deleted_canceled_bills || 0} canceled bill(s), ${res.deleted_kots} KOT(s)). Reports reset to 0.`,
        "success"
      );
    } catch (err) {
      showError($("delete-history-error"), err.message);
    } finally {
      btn.disabled = !$("confirm-delete-history-check").checked;
      btn.textContent = "Permanently Delete Data";
    }
  }

  function readFileAsText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Could not read selected backup file."));
      reader.readAsText(file);
    });
  }

  async function handleRestoreSubmit(e) {
    e.preventDefault();
    showError($("restore-error"), "");

    const fileInput = $("restore-file");
    const file = fileInput.files && fileInput.files[0];
    const password = $("restore-password").value;

    if (!file) {
      showError($("restore-error"), "Please choose an encrypted .enc backup file.");
      return;
    }
    if (!password) {
      showError($("restore-error"), "Please enter the master password for this backup.");
      return;
    }

    if (
      state.unlocked &&
      !window.confirm(
        "Restoring this backup will replace your current local database with the verified backup contents. Continue?"
      )
    ) {
      return;
    }

    const btn = $("restore-submit-btn");
    btn.disabled = true;
    btn.textContent = "Verifying & Restoring...";
    try {
      const backupText = await readFileAsText(file);
      const res = await api("/api/backup/restore", {
        method: "POST",
        skipAuthRedirect: !state.unlocked,
        body: {
          backup_text: backupText,
          password,
        },
      });
      $("restore-password").value = "";
      $("restore-file").value = "";
      closeModal("restore-modal");
      enterUnlockedUI(res.data, res.auth, res.vault_info || null, res.auto_backup || null);
      toast("Encrypted backup verified & restored successfully!", "success");
    } catch (err) {
      showError($("restore-error"), err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Verify & Restore Backup";
    }
  }

  async function bulkDeleteSelectedItems() {
    const ids = Array.from(state.selectedMenuItemIds);
    if (ids.length === 0) return;
    if (
      !window.confirm(
        `Delete ${ids.length} selected menu ${ids.length === 1 ? "item" : "items"}? (Saved bills will not be affected.)`
      )
    ) {
      return;
    }
    try {
      const res = await api("/api/items/bulk-delete", {
        method: "POST",
        body: { ids },
      });
      state.selectedMenuItemIds.clear();
      await refreshState();
      notifyPosStateChanged("item-bulk-delete");
      toast(`Deleted ${res.deleted_count} menu ${res.deleted_count === 1 ? "item" : "items"}.`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function clearAllMenu() {
    const profile = state.activeMenuProfile || "default";
    const label = getMenuProfileLabel(profile);
    if (
      !window.confirm(
        `Remove all items and categories from ${label}? (The other menu profile, saved bills, and KOT history will remain untouched.)`
      )
    ) {
      return;
    }
    try {
      await api("/api/menu/clear", { method: "POST", body: { menu_profile: profile } });
      state.selectedMenuItemIds.clear();
      await refreshState();
      notifyPosStateChanged("menu-clear");
      toast(`Cleared all items and categories from ${label}.`, "success");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function saveAndPrintTableKot() {
    const tbl = getActiveTable();
    if (!tbl) {
      toast("Select a table first.", "error");
      return;
    }
    const lines = getCartLinesPayload();
    const taxRate = Number($("bill-tax-rate").value);
    const note = $("bill-note").value.trim();
    const customerName = $("bill-customer-name").value.trim();

    const btn = $("save-kot-btn");
    btn.disabled = true;
    btn.textContent = "Saving & Generating KOT...";

    try {
      const discPayload = getCurrentDiscountPayload();
      const res = await api(`/api/tables/${encodeURIComponent(tbl.id)}/kot`, {
        method: "POST",
        body: {
          lines,
          tax_rate: Number.isNaN(taxRate) ? 0 : taxRate,
          discount_type: discPayload.discount_type,
          discount_value: discPayload.discount_value,
          note,
          customer_name: customerName,
        },
      });
      await refreshState();
      loadTableIntoTicket(tbl.id);

      if (res.kot) {
        toast(`KOT #${res.kot.kot_number} saved — printing for Table ${tbl.label}...`, "success");
        openKotModal(res.kot, {
          autoPrint: true,
          onAfterPrint: () => {
            if (state.unlocked) {
              renderTablesFloor();
              switchView("tables");
            }
          },
        });
      } else {
        toast(`Table ${tbl.label} saved (no new kitchen changes since last KOT).`, "info");
        renderTablesFloor();
        switchView("tables");
      }
    } catch (err) {
      toast(err.message, "error");
      renderTicket();
    }
  }

  async function printTableBillPreview() {
    const tbl = getActiveTable();
    if (!tbl) return;
    const lines = getCartLinesPayload();
    if (lines.length === 0) return;

    const taxRate = Number($("bill-tax-rate").value);
    const note = $("bill-note").value.trim();
    const customerName = $("bill-customer-name").value.trim();
    const btn = $("print-bill-btn");
    btn.disabled = true;

    try {
      const discPayload = getCurrentDiscountPayload();
      const res = await api(`/api/tables/${encodeURIComponent(tbl.id)}/print-bill`, {
        method: "POST",
        body: {
          lines,
          tax_rate: Number.isNaN(taxRate) ? 0 : taxRate,
          discount_type: discPayload.discount_type,
          discount_value: discPayload.discount_value,
          note,
          customer_name: customerName,
        },
      });
      await refreshState();
      loadTableIntoTicket(tbl.id);
      toast(`Table ${tbl.label} marked as Billed — printing receipt...`, "info");
      if (res.provisional_bill) {
        openReceiptModal(res.provisional_bill, { autoPrint: true });
      }
    } catch (err) {
      toast(err.message, "error");
      renderTicket();
    }
  }

  async function quickPrintTableReceipt(tableId) {
    if (!state.unlocked || !tableId) return;
    const tbl = getTablesMap()[tableId];
    if (!tbl || (tbl.status !== "running" && tbl.status !== "billed")) return;
    const order = tbl.order;
    if (!order || !Array.isArray(order.lines) || order.lines.length === 0) {
      toast(`Table ${tbl.label} has no items to print.`, "error");
      return;
    }
    if (printInFlight || quickPrintingTables.has(tbl.id)) return;

    const wasAlreadyBilled = tbl.status === "billed";
    let refreshed = false;
    quickPrintingTables.add(tbl.id);
    renderTablesFloor();

    try {
      const res = await api(`/api/tables/${encodeURIComponent(tbl.id)}/print-bill`, {
        method: "POST",
        body: {},
      });
      quickPrintingTables.delete(tbl.id);
      await refreshState();
      refreshed = true;
      notifyPosStateChanged("table-print-bill");
      const billNum = res.provisional_bill?.bill_number;
      toast(
        wasAlreadyBilled
          ? `Printing receipt for Table ${tbl.label}${billNum ? ` (Bill #${billNum})` : ""}...`
          : `Table ${tbl.label} marked as Billed${billNum ? ` (Bill #${billNum})` : ""} — printing receipt...`,
        "info"
      );
      if (res.provisional_bill) {
        openReceiptModal(res.provisional_bill, {
          autoPrint: true,
          isReprint: wasAlreadyBilled,
        });
      }
    } catch (err) {
      toast(err.message || "Failed to print receipt.", "error");
    } finally {
      quickPrintingTables.delete(tbl.id);
      if (!refreshed) {
        renderTablesFloor();
      }
    }
  }

  async function printQuickBillPreview() {
    const activeParcel = getActiveParcel();
    const customerPhone = $("bill-customer-phone") ? $("bill-customer-phone").value.trim() : "";
    if (isParcelOrderType(state.orderType)) {
      const lines = getCartLinesPayload();
      if (lines.length === 0) return;
      const taxRate = Number($("bill-tax-rate").value);
      const note = $("bill-note").value.trim();
      const customerName = $("bill-customer-name").value.trim();
      const btn = $("quick-print-bill-btn");
      btn.disabled = true;
      try {
        const discPayload = getCurrentDiscountPayload();
        const endpoint = activeParcel
          ? `/api/parcel/orders/${encodeURIComponent(activeParcel.id)}/print-bill`
          : "/api/parcel/print-bill";
        const res = await api(endpoint, {
          method: "POST",
          body: {
            lines,
            tax_rate: Number.isNaN(taxRate) ? 0 : taxRate,
            discount_type: discPayload.discount_type,
            discount_value: discPayload.discount_value,
            note,
            customer_name: customerName,
            customer_phone: customerPhone,
          },
        });
        await refreshState();
        const billedParcel = res.parcel || res.order;
        if (billedParcel?.id) {
          loadParcelIntoTicket(billedParcel.id);
        }
        const tokNum = billedParcel?.token_number || activeParcel?.token_number || "";
        toast(
          `Parcel${tokNum ? ` Token #${tokNum}` : ""} marked as Billed — printing receipt...`,
          "info"
        );
        if (res.provisional_bill || res.receipt) {
          openReceiptModal(res.provisional_bill || res.receipt, { autoPrint: true });
        }
      } catch (err) {
        toast(err.message, "error");
        renderTicket();
      }
      return;
    }

    const itemsById = {};
    for (const item of state.data?.items || []) {
      itemsById[item.id] = item;
    }
    const lines = [];
    for (const [id, qty] of Object.entries(state.cart)) {
      if (qty <= 0) continue;
      const item = itemsById[id] || PARCEL_PACKING_DEFAULTS[id];
      if (!item) continue;
      const unitPrice = PARCEL_PACKING_DEFAULTS[id] ? Number(item.price) : getEffectiveItemPrice(item);
      lines.push({
        item_id: id,
        name: item.name,
        unit_price: unitPrice,
        quantity: qty,
        line_total: roundMoney(unitPrice * qty),
        tax_exempt: isLineTaxExempt(item),
      });
    }
    if (lines.length === 0) return;

    const subtotal = roundMoney(lines.reduce((s, l) => s + l.line_total, 0));
    const taxableSubtotal = roundMoney(
      lines.reduce((s, l) => s + (l.tax_exempt ? 0 : l.line_total), 0)
    );
    let taxRate = Number($("bill-tax-rate").value);
    if (Number.isNaN(taxRate) || taxRate < 0) taxRate = 0;
    if (taxRate > 100) taxRate = 100;
    const disc = getValidatedDiscount(subtotal, false);
    const gst = computeGstAndRoundOff(
      subtotal,
      taxRate,
      taxableSubtotal,
      disc.discountType,
      disc.discountValue
    );
    const s = state.data?.settings || {};

    const today = getLocalDateISO(0);
    let nextBillNum = Number(state.data?.next_bill_number || 1001);
    if (s.reset_bills_daily !== false) {
      let highestToday = 0;
      const counter = state.data?.daily_bill_counter;
      if (counter && counter.date === today) {
        highestToday = Math.max(highestToday, Number(counter.last_bill_no || 0));
      }
      if (state.data?.daily_bill_date === today) {
        highestToday = Math.max(highestToday, Math.max(0, Number(state.data?.daily_next_bill_number || 1) - 1));
      }
      for (const b of state.data?.bills || []) {
        if (String(b.created_at || "").slice(0, 10) === today) {
          highestToday = Math.max(highestToday, Number(b.bill_number || 0));
        }
      }
      for (const cb of state.data?.canceled_bills || []) {
        const cCreated = String(cb.created_at || "").slice(0, 10);
        const cCanceled = String(cb.canceled_at || "").slice(0, 10);
        if ((cCreated === today || cCanceled === today) && cb.bill_number !== null && cb.bill_number !== undefined) {
          highestToday = Math.max(highestToday, Number(cb.bill_number || 0));
        }
      }
      for (const tbl of Object.values(state.data?.tables || {})) {
        if (tbl?.order?.bill_number && tbl.order.bill_date === today) {
          highestToday = Math.max(highestToday, Number(tbl.order.bill_number || 0));
        }
      }
      for (const prc of state.data?.running_parcels || []) {
        if (prc?.bill_number && prc.bill_date === today) {
          highestToday = Math.max(highestToday, Number(prc.bill_number || 0));
        }
      }
      nextBillNum = highestToday + 1;
    }
    const nextTokenNum =
      state.data?.daily_token_date === today
        ? Math.max(1, Number(state.data?.daily_next_token_number || 1))
        : 1;

    const previewBill = {
      id: `preview_quick_${Date.now()}`,
      is_provisional: true,
      bill_number: nextBillNum,
      token_number: nextTokenNum,
      created_at: new Date().toISOString(),
      order_type: state.orderType,
      table_id: "",
      table_label: "",
      customer_name: $("bill-customer-name").value.trim(),
      customer_phone: customerPhone,
      cashier_name: s.cashier_name || "biller",
      kot_numbers: [],
      lines,
      subtotal,
      pre_discount_subtotal: subtotal,
      raw_taxable_subtotal: gst.rawTaxableSubtotal,
      non_gst_subtotal: gst.nonGstSubtotal,
      taxable_subtotal: gst.taxableSubtotal,
      discount_type: gst.discountType,
      discount_value: gst.discountValue,
      discount_amount: gst.discountAmount,
      net_subtotal: gst.netSubtotal,
      tax_rate: taxRate,
      cgst_rate: gst.cgstRate,
      cgst_amount: gst.cgstAmount,
      sgst_rate: gst.sgstRate,
      sgst_amount: gst.sgstAmount,
      tax_amount: gst.taxAmount,
      round_off: gst.roundOff,
      total: gst.grandTotal,
      payment_method: "",
      cash_received: null,
      change_returned: null,
      note: $("bill-note").value.trim(),
      currency: s.currency || "₹",
      restaurant_name: s.restaurant_name || "Happi Family Dhaba",
      address_line1: s.address_line1 ?? "NH147, Thondavada,",
      address_line2: s.address_line2 ?? "Chandragiri Mandal, Tirupati",
      phone: s.phone ?? "7777801804/8500001978",
      gstin: s.gstin ?? "37AHOPK4605N1ZU",
    };
    openReceiptModal(previewBill, { autoPrint: true });
  }

  async function settleTableBill() {
    const tbl = getActiveTable();
    if (!tbl) return;
    const lines = getCartLinesPayload();
    if (lines.length === 0) return;

    const cashCheck = getValidatedCashPayload();
    if (!cashCheck.ok) return;

    const taxRate = Number($("bill-tax-rate").value);
    const note = $("bill-note").value.trim();
    const customerName = $("bill-customer-name").value.trim();
    const btn = $("settle-table-btn");
    btn.disabled = true;
    btn.textContent = "Settling...";

    try {
      const discPayload = getCurrentDiscountPayload();
      const res = await api(`/api/tables/${encodeURIComponent(tbl.id)}/settle`, {
        method: "POST",
        body: {
          lines,
          tax_rate: Number.isNaN(taxRate) ? 0 : taxRate,
          discount_type: discPayload.discount_type,
          discount_value: discPayload.discount_value,
          payment_method: state.paymentMethod,
          cash_received: cashCheck.cash_received,
          note,
          customer_name: customerName,
        },
      });
      state.activeTableId = "";
      state.cart = {};
      state.cartBaselineSent = {};
      $("bill-customer-name").value = "";
      $("bill-note").value = "";
      setTaxRateControl(state.data.settings.default_tax_rate);
      resetDiscountControls("fixed", 0);
      resetCashCalculator();
      await refreshState();
      switchView("tables");
      toast(`Bill #${res.bill.bill_number} settled (${res.bill.payment_method}). Table ${tbl.label} is now Available.`, "success");
      openReceiptModal(res.bill);
    } catch (err) {
      toast(err.message, "error");
      renderTicket();
    }
  }

  function openCancelModal(action) {
    state.pendingCancelAction = action;
    showError($("cancel-bill-error"), "");
    $("cancel-bill-reason").value = "";
    const cur = state.data?.settings?.currency || "₹";
    if (action.type === "bill") {
      const b = action.bill;
      const itemCount = (b.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
      $("cancel-bill-modal-title").textContent = `Cancel Bill #${b.bill_number}`;
      $("cancel-bill-summary").innerHTML =
        `Cancel saved <strong>Bill #${escapeHtml(b.bill_number)}</strong> (${escapeHtml(itemCount)} item(s) &bull; <strong>${escapeHtml(formatMoney(b.total, b.currency || cur))}</strong>)? It will be removed from Total Sales and recorded under <strong>Canceled Bills</strong> in Summaries &amp; Reports.`;
      $("confirm-cancel-bill-btn").textContent = "Cancel Bill";
    } else if (action.type === "table") {
      const tbl = action.table;
      const ord = tbl.order || {};
      const itemCount = (ord.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
      const totalAmt = Number(ord.total || 0);
      const billPart = ord.bill_number ? ` (Bill #${ord.bill_number})` : "";
      $("cancel-bill-modal-title").textContent = `Cancel Table ${tbl.label}${billPart}`;
      $("cancel-bill-summary").innerHTML =
        `Cancel order on <strong>Table ${escapeHtml(tbl.label)}${escapeHtml(billPart)}</strong> (${escapeHtml(itemCount)} item(s) &bull; <strong>${escapeHtml(formatMoney(totalAmt, cur))}</strong>) and mark it Available? Details will be logged under <strong>Canceled Bills</strong> in Summaries &amp; Reports.`;
      $("confirm-cancel-bill-btn").textContent = "Cancel Table Order";
    } else if (action.type === "parcel") {
      const prc = action.parcel;
      const itemCount = (prc.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
      const totalAmt = Number(prc.total || 0);
      const tokLabel = prc.token_number ? `Token #${prc.token_number}` : "Running Parcel";
      $("cancel-bill-modal-title").textContent = `Cancel Parcel ${tokLabel}`;
      $("cancel-bill-summary").innerHTML =
        `Cancel running <strong>Parcel (${escapeHtml(tokLabel)})</strong> (${escapeHtml(itemCount)} item(s) &bull; <strong>${escapeHtml(formatMoney(totalAmt, cur))}</strong>)? Details will be logged under <strong>Canceled Bills</strong> in Summaries &amp; Reports.`;
      $("confirm-cancel-bill-btn").textContent = "Cancel Parcel Order";
    }
    openModal("cancel-bill-modal");
    setTimeout(() => $("cancel-bill-reason").focus(), 40);
  }

  async function handleCancelModalSubmit(e) {
    e.preventDefault();
    const action = state.pendingCancelAction;
    if (!action) return;
    showError($("cancel-bill-error"), "");
    const reason = $("cancel-bill-reason").value.trim();
    const btn = $("confirm-cancel-bill-btn");
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Canceling...";

    try {
      if (action.type === "bill") {
        const b = action.bill;
        await api(`/api/bills/${encodeURIComponent(b.id)}/cancel`, {
          method: "POST",
          body: { reason },
        });
        closeModal("cancel-bill-modal");
        state.pendingCancelAction = null;
        await refreshState();
        if (state.ownerVerified && state.reportData && state.activeView !== "reports") {
          loadSalesReport().catch(() => {});
        }
        if (typeof notifyPosStateChanged === "function") {
          notifyPosStateChanged("bill-cancel");
        }
        toast(`Bill #${b.bill_number} canceled and logged in Reports & Summary.`, "success");
      } else if (action.type === "table") {
        const tbl = action.table;
        await api(`/api/tables/${encodeURIComponent(tbl.id)}/clear`, {
          method: "POST",
          body: { reason },
        });
        closeModal("cancel-bill-modal");
        state.pendingCancelAction = null;
        state.cart = {};
        state.cartBaselineSent = {};
        $("bill-customer-name").value = "";
        $("bill-note").value = "";
        await refreshState();
        loadTableIntoTicket(tbl.id);
        toast(`Table ${tbl.label} canceled and logged in Reports & Summary.`, "success");
      } else if (action.type === "parcel") {
        const prc = action.parcel;
        await api(`/api/parcel/orders/${encodeURIComponent(prc.id)}`, {
          method: "DELETE",
          body: { reason },
        });
        closeModal("cancel-bill-modal");
        state.pendingCancelAction = null;
        state.activeParcelId = "";
        state.cart = {};
        state.cartBaselineSent = {};
        $("bill-customer-name").value = "";
        if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
        $("bill-note").value = "";
        setTaxRateControl(state.data.settings.default_tax_rate);
        resetDiscountControls("fixed", 0);
        resetCashCalculator();
        await refreshState();
        switchView("parcels");
        toast(`Parcel Token #${prc.token_number} canceled and logged in Reports & Summary.`, "success");
      }
    } catch (err) {
      showError($("cancel-bill-error"), err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }

  function clearActiveTable() {
    const tbl = getActiveTable();
    if (!tbl) return;
    openCancelModal({ type: "table", table: tbl });
  }

  function clearActiveParcel() {
    const prc = getActiveParcel();
    if (!prc) {
      state.activeParcelId = "";
      state.cart = {};
      state.cartBaselineSent = {};
      $("bill-customer-name").value = "";
      if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
      $("bill-note").value = "";
      resetDiscountControls("fixed", 0);
      resetCashCalculator();
      renderBillingCatalog();
      renderTicket();
      toast("Parcel order cleared.", "info");
      return;
    }
    openCancelModal({ type: "parcel", parcel: prc });
  }

  function reprintLastKotForActiveTable() {
    const tbl = getActiveTable();
    const kotIds = tbl?.order?.kot_ids || [];
    const kotNums = tbl?.order?.kot_numbers || [];
    if (!kotIds.length && !kotNums.length) return;
    const allKots = state.data.kots || [];
    let kot = null;
    if (kotIds.length) {
      const lastId = kotIds[kotIds.length - 1];
      kot = allKots.find((k) => k.id === lastId) || null;
    }
    if (!kot && kotNums.length) {
      const lastNum = kotNums[kotNums.length - 1];
      const tblId = String(tbl?.id || "").toUpperCase();
      const tokNum = tbl?.order?.token_number;
      kot =
        allKots.find(
          (k) =>
            k.kot_number === lastNum &&
            String(k.table_id || "").toUpperCase() === tblId &&
            (tokNum == null || k.token_number === tokNum)
        ) ||
        allKots.find(
          (k) => k.kot_number === lastNum && String(k.table_id || "").toUpperCase() === tblId
        ) ||
        allKots.find((k) => k.kot_number === lastNum) ||
        null;
    }
    if (kot) {
      openKotModal(kot, { autoPrint: true });
    } else {
      toast("Last KOT record not found.", "error");
    }
  }

  function reprintLastKotForActiveParcel() {
    const prc = getActiveParcel();
    const kotIds = prc?.kot_ids || [];
    const kotNums = prc?.kot_numbers || [];
    if (!kotIds.length && !kotNums.length) return;
    const allKots = state.data.kots || [];
    let kot = null;
    if (kotIds.length) {
      const lastId = kotIds[kotIds.length - 1];
      kot = allKots.find((k) => k.id === lastId) || null;
    }
    if (!kot && kotNums.length) {
      const lastNum = kotNums[kotNums.length - 1];
      const tokNum = prc?.token_number;
      kot =
        allKots.find((k) => k.kot_number === lastNum && k.parcel_id === prc.id) ||
        allKots.find(
          (k) =>
            k.kot_number === lastNum &&
            tokNum != null &&
            k.token_number === tokNum
        ) ||
        allKots.find((k) => k.kot_number === lastNum) ||
        null;
    }
    if (kot) {
      openKotModal(kot, { autoPrint: true });
    } else {
      toast("Last KOT record not found.", "error");
    }
  }

  async function printQuickOrderKot() {
    const lines = getCartLinesPayload();
    const note = $("bill-note").value.trim();
    const customerName = $("bill-customer-name").value.trim();
    const customerPhone = $("bill-customer-phone") ? $("bill-customer-phone").value.trim() : "";
    const taxRate = Number($("bill-tax-rate").value);
    const btn = $("quick-kot-btn");

    if (isParcelOrderType(state.orderType)) {
      const activeParcel = getActiveParcel();
      if (lines.length === 0 && !activeParcel) return;
      btn.disabled = true;
      btn.textContent = "Saving KOT...";
      try {
        const discPayload = getCurrentDiscountPayload();
        const endpoint = activeParcel
          ? `/api/parcel/orders/${encodeURIComponent(activeParcel.id)}/kot`
          : "/api/parcel/kot";
        const res = await api(endpoint, {
          method: "POST",
          body: {
            lines,
            tax_rate: Number.isNaN(taxRate) ? 0 : taxRate,
            discount_type: discPayload.discount_type,
            discount_value: discPayload.discount_value,
            note,
            customer_name: customerName,
            customer_phone: customerPhone,
          },
        });
        await refreshState();
        if (res.parcel) {
          loadParcelIntoTicket(res.parcel.id);
          if (res.kot) {
            toast(
              `KOT #${res.kot.kot_number} saved — printing for Parcel Token #${res.parcel.token_number}...`,
              "success"
            );
            openKotModal(res.kot, { autoPrint: true });
          } else {
            toast(`Parcel Token #${res.parcel.token_number} saved (no new kitchen changes).`, "info");
          }
        } else {
          state.activeParcelId = "";
          state.cart = {};
          state.cartBaselineSent = {};
          $("bill-customer-name").value = "";
          if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
          $("bill-note").value = "";
          resetDiscountControls("fixed", 0);
          resetCashCalculator();
          renderBillingCatalog();
          renderTicket();
          if (res.kot) {
            toast(`All items canceled — printing cancellation KOT #${res.kot.kot_number}...`, "info");
            openKotModal(res.kot, { autoPrint: true });
          }
        }
      } catch (err) {
        toast(err.message, "error");
        renderTicket();
      }
      return;
    }

    if (lines.length === 0) return;
    btn.disabled = true;

    try {
      const res = await api("/api/kots", {
        method: "POST",
        body: {
          order_type: state.orderType,
          lines,
          note,
        },
      });
      await refreshState();
      toast(`KOT #${res.kot.kot_number} generated — printing for ${state.orderType}...`, "success");
      openKotModal(res.kot, { autoPrint: true });
    } catch (err) {
      toast(err.message, "error");
    } finally {
      renderTicket();
    }
  }

  async function saveQuickBill() {
    const lines = getCartLinesPayload();
    if (lines.length === 0) return;

    const cashCheck = getValidatedCashPayload();
    if (!cashCheck.ok) return;

    const taxRate = Number($("bill-tax-rate").value);
    const note = $("bill-note").value.trim();
    const customerName = $("bill-customer-name").value.trim();
    const customerPhone = $("bill-customer-phone") ? $("bill-customer-phone").value.trim() : "";
    const saveBtn = $("save-bill-btn");
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving & Encrypting...";

    try {
      const discPayload = getCurrentDiscountPayload();
      const activeParcel = getActiveParcel();

      if (isParcelOrderType(state.orderType)) {
        const isExistingParcel = Boolean(activeParcel);
        const endpoint = isExistingParcel
          ? `/api/parcel/orders/${encodeURIComponent(activeParcel.id)}/complete`
          : "/api/parcel/settle";
        const res = await api(endpoint, {
          method: isExistingParcel ? "PUT" : "POST",
          body: {
            lines,
            tax_rate: Number.isNaN(taxRate) ? 0 : taxRate,
            discount_type: discPayload.discount_type,
            discount_value: discPayload.discount_value,
            payment_method: state.paymentMethod,
            cash_received: cashCheck.cash_received,
            note,
            customer_name: customerName,
            customer_phone: customerPhone,
          },
        });
        state.activeParcelId = "";
        state.cart = {};
        state.cartBaselineSent = {};
        $("bill-customer-name").value = "";
        if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
        $("bill-note").value = "";
        setTaxRateControl(state.data.settings.default_tax_rate);
        resetDiscountControls("fixed", 0);
        resetCashCalculator();
        await refreshState();
        switchView("parcels");
        toast(
          `Parcel Token #${res.bill.token_number} saved (Bill #${res.bill.bill_number} • ${res.bill.payment_method}).`,
          "success"
        );
        openReceiptModal(res.bill, { autoPrint: true });
        return;
      }

      const res = await api("/api/bills", {
        method: "POST",
        body: {
          order_type: state.orderType,
          lines,
          tax_rate: Number.isNaN(taxRate) ? 0 : taxRate,
          discount_type: discPayload.discount_type,
          discount_value: discPayload.discount_value,
          payment_method: state.paymentMethod,
          cash_received: cashCheck.cash_received,
          note,
          customer_name: customerName,
          customer_phone: customerPhone,
        },
      });
      state.activeParcelId = "";
      state.cart = {};
      state.cartBaselineSent = {};
      $("bill-customer-name").value = "";
      if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
      $("bill-note").value = "";
      setTaxRateControl(state.data.settings.default_tax_rate);
      resetDiscountControls("fixed", 0);
      resetCashCalculator();
      await refreshState();
      toast(`${state.orderType} Bill #${res.bill.bill_number} saved locally!`, "success");
      openReceiptModal(res.bill);
    } catch (err) {
      toast(err.message, "error");
      renderTicket();
    }
  }

  async function deleteCategoryWithMode(catId, mode) {
    try {
      const q = mode ? `?mode=${encodeURIComponent(mode)}` : "";
      await api(`/api/categories/${encodeURIComponent(catId)}${q}`, { method: "DELETE" });
      closeModal("delete-category-modal");
      state.pendingDeleteCategoryId = null;
      await refreshState();
      notifyPosStateChanged("category-delete");
      toast("Category deleted.", "success");
    } catch (err) {
      if (err.status === 409 && err.payload?.item_count) {
        state.pendingDeleteCategoryId = catId;
        const cat = (state.data.categories || []).find((c) => c.id === catId);
        $("delete-cat-message").textContent =
          `"${cat?.name || "This category"}" currently contains ${err.payload.item_count} menu item(s). How would you like to proceed?`;
        openModal("delete-category-modal");
      } else {
        toast(err.message, "error");
      }
    }
  }

  // ================= DEVICES & LAPTOP MANAGER =================

  function formatRelativeSeconds(sec) {
    const s = Math.max(0, Math.floor(Number(sec || 0)));
    if (s < 10) return "Just now";
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ${m % 60}m ago`;
    const d = Math.floor(h / 24);
    return `${d}d ago`;
  }

  function formatUptime(sec) {
    const total = Math.max(0, Math.floor(Number(sec || 0)));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (days > 0) return `${days}d ${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h ${mins}m`;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
  }

  function formatBytesShort(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatViewLabel(viewKey) {
    const map = {
      tables: "Tables",
      parcels: "Parcels",
      billing: "Quick Billing",
      menu: "Menu",
      bills: "Bills & KOTs",
      reports: "Reports",
    };
    return map[String(viewKey || "").toLowerCase()] || "POS";
  }

  function getDeviceIconSvg(deviceType, isHost) {
    if (isHost || deviceType === "laptop") {
      return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><line x1="2" y1="20" x2="22" y2="20"/></svg>';
    }
    if (deviceType === "phone") {
      return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>';
    }
    if (deviceType === "tablet") {
      return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="2" width="16" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  }

  function updateTopbarDeviceIndicators() {
    const badge = $("connected-devices-badge");
    if (badge) {
      badge.textContent = String(state.connectedDevicesCount || 1);
      badge.classList.toggle("is-lan-paused", !state.allowLanDevices);
    }
    const dot = $("brand-status-dot");
    if (dot) {
      dot.classList.toggle("is-laptop-only", !state.allowLanDevices);
    }
    const meta = $("brand-meta-text");
    if (meta) {
      const roleText = state.isHostLaptop ? "Host Laptop" : "Wi-Fi Device";
      const netText = state.allowLanDevices ? "Local Wi-Fi" : "Laptop-Only Mode";
      meta.textContent = `${roleText} • ${netText} • AES-256-GCM`;
    }
  }

  async function sendDeviceHeartbeat(viewOverride) {
    if (!state.unlocked) return;
    try {
      const res = await api("/api/devices/heartbeat", {
        method: "POST",
        body: { view: viewOverride || state.activeView || "tables" },
      });
      if (res && res.ok) {
        state.isHostLaptop = Boolean(res.is_host_laptop);
        state.allowLanDevices = res.allow_lan_devices !== false;
        state.connectedDevicesCount = Math.max(1, Number(res.connected_count || 1));
        state.onlineDevicesCount = Math.max(1, Number(res.online_count || 1));
        updateTopbarDeviceIndicators();
        const serverUpdatedAt = String(res.data_updated_at || "");
        if (
          serverUpdatedAt &&
          state.lastDataUpdatedAt &&
          serverUpdatedAt !== state.lastDataUpdatedAt
        ) {
          refreshState().catch(() => {});
        }
      }
    } catch {
      // Auth/block errors are already handled by api()
    }
  }

  function startDeviceHeartbeat() {
    if (deviceHeartbeatIntervalId) {
      clearInterval(deviceHeartbeatIntervalId);
      deviceHeartbeatIntervalId = null;
    }
    sendDeviceHeartbeat();
    deviceHeartbeatIntervalId = setInterval(() => {
      if (state.unlocked) sendDeviceHeartbeat();
    }, 12000);
  }

  function resetHostShutdownConfirm() {
    const initBtn = $("host-shutdown-init-btn");
    const confirmRow = $("host-shutdown-confirm-row");
    if (initBtn) initBtn.classList.remove("hidden");
    if (confirmRow) confirmRow.classList.add("hidden");
  }

  function switchDevicesModalTab(tabName) {
    const target = tabName === "manage" ? "manage" : "devices";
    state.devicesModalTab = target;
    document.querySelectorAll("[data-devices-tab]").forEach((btn) => {
      const active = btn.dataset.devicesTab === target;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    $("devices-tab-devices").classList.toggle("hidden", target !== "devices");
    $("devices-tab-manage").classList.toggle("hidden", target !== "manage");
  }

  async function copyTextToClipboard(text, label = "URL") {
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        toast(`${label} copied: ${text}`, "success");
        return;
      }
    } catch {
      // Fallback below
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast(`${label} copied: ${text}`, "success");
    } catch {
      toast(`Copy failed. URL: ${text}`, "error");
    } finally {
      ta.remove();
    }
  }

  function renderDevicesModal() {
    const ds = state.devicesState;
    if (!ds) return;

    const isHost = Boolean(ds.is_host_laptop);
    const allowLan = ds.allow_lan_devices !== false;
    const summary = ds.summary || {};
    const hostInfo = ds.host_info || {};
    const devices = ds.devices || [];
    const blockedIps = ds.blocked_ips || [];
    const visitors = ds.recent_visitors || [];

    state.isHostLaptop = isHost;
    state.allowLanDevices = allowLan;
    state.connectedDevicesCount = Math.max(1, Number(summary.connected_count || devices.length || 1));
    state.onlineDevicesCount = Math.max(0, Number(summary.online_count || 0));
    updateTopbarDeviceIndicators();

    // Header role pill
    const rolePill = $("devices-role-pill");
    if (rolePill) {
      rolePill.textContent = isHost ? "Host Laptop (Admin)" : "Remote Wi-Fi Device";
      rolePill.classList.toggle("is-host", isHost);
      rolePill.classList.toggle("is-remote", !isHost);
    }

    const tabCount = $("devices-tab-count");
    if (tabCount) tabCount.textContent = String(devices.length);

    // Remote notice
    const remoteNotice = $("devices-remote-notice");
    if (remoteNotice) {
      remoteNotice.classList.toggle("hidden", isHost);
      const laptopUrlCode = $("devices-remote-laptop-url");
      if (laptopUrlCode && hostInfo.laptop_url) {
        laptopUrlCode.textContent = hostInfo.laptop_url;
      }
    }

    // KPI summary cards
    $("dev-stat-connected").textContent = String(summary.connected_count ?? devices.length);
    $("dev-stat-online").textContent = String(summary.online_count ?? 0);
    $("dev-stat-remote").textContent = String(summary.remote_count ?? 0);
    const wifiModeEl = $("dev-stat-wifi-mode");
    wifiModeEl.textContent = allowLan ? "Open" : "Laptop-Only";
    wifiModeEl.classList.toggle("stat-green", allowLan);
    wifiModeEl.classList.toggle("stat-amber", !allowLan);

    // Wi-Fi Access toggle
    const lanToggle = $("toggle-allow-lan-devices");
    if (lanToggle) {
      lanToggle.checked = allowLan;
      lanToggle.disabled = !isHost;
    }

    // Disconnect All Others button
    const hasOthers = devices.some((d) => !d.is_current);
    const disconnectAllBtn = $("disconnect-all-others-btn");
    if (disconnectAllBtn) {
      disconnectAllBtn.classList.toggle("hidden", !isHost || !hasOthers);
    }

    // Active connected devices list
    const listEl = $("devices-list");
    if (devices.length === 0) {
      listEl.innerHTML = '<div class="devices-empty-state">No active sessions found.</div>';
    } else {
      listEl.innerHTML = devices
        .map((d) => {
          const isRenaming = isHost && state.renamingDeviceIp === d.ip;
          const onlineBadge = d.online
            ? '<span class="device-badge device-badge-online">Online</span>'
            : '<span class="device-badge device-badge-idle">Idle</span>';
          const hostBadge = d.is_host
            ? '<span class="device-badge device-badge-host">Host Laptop</span>'
            : "";
          const currentBadge = d.is_current
            ? '<span class="device-badge device-badge-current">This Device</span>'
            : "";

          const renameBlock = isRenaming
            ? `
              <form class="device-rename-row" data-rename-form-ip="${escapeHtml(d.ip)}">
                <input type="text" class="device-rename-input" maxlength="48" value="${escapeHtml(d.label || "")}" placeholder="${escapeHtml(d.default_name || "Device nickname")}">
                <button type="submit" class="btn btn-primary btn-sm">Save</button>
                <button type="button" class="btn btn-ghost btn-sm" data-cancel-rename="1">Cancel</button>
              </form>
            `
            : "";

          const actionBtns = [];
          if (isHost && !isRenaming) {
            actionBtns.push(
              `<button type="button" class="btn btn-ghost btn-sm" data-start-rename-ip="${escapeHtml(d.ip)}" title="Set custom name">Rename</button>`
            );
          }
          if (isHost && !d.is_current) {
            actionBtns.push(
              `<button type="button" class="btn btn-secondary btn-sm" data-disconnect-device="${escapeHtml(d.device_id)}" data-device-name="${escapeHtml(d.display_name)}">Disconnect</button>`
            );
          }
          if (isHost && !d.is_host) {
            actionBtns.push(
              `<button type="button" class="btn btn-danger-outline btn-sm" data-block-ip="${escapeHtml(d.ip)}" data-device-name="${escapeHtml(d.display_name)}">Block</button>`
            );
          }

          return `
            <div class="device-card ${d.is_current ? "is-current-device" : ""}">
              <div class="device-card-main">
                <div class="device-icon-box ${d.is_host ? "is-host" : ""}">
                  ${getDeviceIconSvg(d.device_type, d.is_host)}
                </div>
                <div class="device-card-info">
                  <div class="device-card-title-row">
                    <span class="device-card-name">${escapeHtml(d.display_name)}</span>
                    ${onlineBadge}
                    ${hostBadge}
                    ${currentBadge}
                  </div>
                  <div class="device-card-meta">
                    <span>IP: <code>${escapeHtml(d.ip)}</code></span>
                    <span>${escapeHtml(d.os_name)} &bull; ${escapeHtml(d.browser_name)}</span>
                    <span>Viewing: <strong>${escapeHtml(formatViewLabel(d.current_view))}</strong></span>
                    <span>Active: ${escapeHtml(formatRelativeSeconds(d.seconds_ago))}</span>
                    <span>Connected: ${escapeHtml(formatTimeShort(d.connected_at))}</span>
                  </div>
                  ${renameBlock}
                </div>
              </div>
              ${actionBtns.length ? `<div class="device-card-actions">${actionBtns.join("")}</div>` : ""}
            </div>
          `;
        })
        .join("");
    }

    // Blocked IPs section
    const blockedSec = $("devices-blocked-section");
    const blockedListEl = $("devices-blocked-list");
    if (blockedIps.length === 0) {
      blockedSec.classList.add("hidden");
      blockedListEl.innerHTML = "";
    } else {
      blockedSec.classList.remove("hidden");
      blockedListEl.innerHTML = blockedIps
        .map(
          (b) => `
            <div class="device-card is-blocked-card">
              <div class="device-card-main">
                <div class="device-icon-box is-blocked">
                  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>
                </div>
                <div class="device-card-info">
                  <div class="device-card-title-row">
                    <span class="device-card-name">${escapeHtml(b.label || b.ip)}</span>
                    <span class="device-badge device-badge-blocked">Blocked</span>
                  </div>
                  <div class="device-card-meta">
                    <span>IP: <code>${escapeHtml(b.ip)}</code></span>
                    <span>Blocked from opening or unlocking POS</span>
                  </div>
                </div>
              </div>
              ${
                isHost
                  ? `<div class="device-card-actions"><button type="button" class="btn btn-secondary btn-sm" data-unblock-ip="${escapeHtml(b.ip)}">Unblock</button></div>`
                  : ""
              }
            </div>
          `
        )
        .join("");
    }

    // Recent unauthenticated visitors section
    const visitorsSec = $("devices-visitors-section");
    const visitorsListEl = $("devices-visitors-list");
    if (visitors.length === 0) {
      visitorsSec.classList.add("hidden");
      visitorsListEl.innerHTML = "";
    } else {
      visitorsSec.classList.remove("hidden");
      visitorsListEl.innerHTML = visitors
        .map(
          (v) => `
            <div class="device-card">
              <div class="device-card-main">
                <div class="device-icon-box">${getDeviceIconSvg(v.device_type, v.is_host)}</div>
                <div class="device-card-info">
                  <div class="device-card-title-row">
                    <span class="device-card-name">${escapeHtml(v.display_name)}</span>
                    <span class="device-badge device-badge-idle">Lock Screen</span>
                  </div>
                  <div class="device-card-meta">
                    <span>IP: <code>${escapeHtml(v.ip)}</code></span>
                    <span>${escapeHtml(v.os_name)} &bull; ${escapeHtml(v.browser_name)}</span>
                    <span>Last seen: ${escapeHtml(formatRelativeSeconds(v.seconds_ago))}</span>
                  </div>
                </div>
              </div>
              ${
                isHost && !v.is_host
                  ? `<div class="device-card-actions"><button type="button" class="btn btn-danger-outline btn-sm" data-block-ip="${escapeHtml(v.ip)}" data-device-name="${escapeHtml(v.display_name)}">Block</button></div>`
                  : ""
              }
            </div>
          `
        )
        .join("");
    }

    // Tab 2: Manage App (Laptop)
    const laptopUrl = hostInfo.laptop_url || window.location.origin;
    $("host-laptop-url-code").textContent = laptopUrl;
    $("copy-laptop-url-btn").dataset.copyUrl = laptopUrl;

    const wifiWrap = $("host-wifi-urls-wrap");
    const wifiUrls = hostInfo.wifi_urls || [];
    if (wifiUrls.length === 0) {
      wifiWrap.innerHTML = `
        <div class="url-copy-row">
          <div class="url-copy-meta">
            <span class="url-copy-label">Mobile / Wi-Fi URL</span>
            <span class="field-note">No local Wi-Fi IP detected. Connect this laptop to Wi-Fi and click Refresh.</span>
          </div>
        </div>
      `;
    } else {
      wifiWrap.innerHTML = wifiUrls
        .map(
          (url, idx) => `
            <div class="url-copy-row">
              <div class="url-copy-meta">
                <span class="url-copy-label">${idx === 0 ? "Mobile / Wi-Fi URL (Share with Phones & Tablets)" : `Alternate LAN URL #${idx + 1}`}${!allowLan ? " — Paused (Laptop-Only)" : ""}</span>
                <code class="url-copy-code">${escapeHtml(url)}</code>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" data-copy-url="${escapeHtml(url)}">Copy</button>
            </div>
          `
        )
        .join("");
    }

    $("host-info-hostname").textContent = hostInfo.hostname || "—";
    $("host-info-listen").textContent = `${hostInfo.bind_host || "0.0.0.0"}:${hostInfo.port || 3000}`;
    $("host-info-uptime").textContent = formatUptime(hostInfo.uptime_seconds || 0);
    $("host-info-vault").textContent = `${hostInfo.vault_file || "pos_vault.enc"} (${formatBytesShort(hostInfo.vault_size_bytes || 0)})`;
    $("host-info-floor").textContent = `${summary.open_tables_count ?? 0} open table(s) • ${summary.running_parcels_count ?? 0} parcel(s)`;
    $("host-info-bills").textContent = `${summary.today_bills_count ?? 0} bill(s)`;

    const disconnectRemotesCard = $("manage-disconnect-remotes-btn");
    if (disconnectRemotesCard) {
      disconnectRemotesCard.disabled = !isHost || !hasOthers;
    }

    const shutdownCard = $("host-shutdown-card");
    if (shutdownCard) {
      shutdownCard.classList.toggle("hidden", !isHost);
    }
  }

  async function refreshDevicesModal(silent = false) {
    if (!state.unlocked) return;
    if (!silent) showError($("devices-modal-error"), "");
    try {
      const payload = await api("/api/devices");
      state.devicesState = payload;
      renderDevicesModal();
    } catch (err) {
      if (!silent) {
        showError($("devices-modal-error"), err.message || "Could not load connected devices.");
      }
    }
  }

  async function openDevicesModal(initialTab = "devices") {
    if (!state.unlocked) return;
    state.renamingDeviceIp = "";
    resetHostShutdownConfirm();
    showError($("devices-modal-error"), "");
    switchDevicesModalTab(initialTab);
    openModal("devices-modal");
    await refreshDevicesModal(false);

    if (devicesModalRefreshIntervalId) {
      clearInterval(devicesModalRefreshIntervalId);
    }
    devicesModalRefreshIntervalId = setInterval(() => {
      const modal = $("devices-modal");
      if (!state.unlocked || !modal || modal.classList.contains("hidden")) {
        clearInterval(devicesModalRefreshIntervalId);
        devicesModalRefreshIntervalId = null;
        return;
      }
      // Pause auto-rerender while user is typing a device nickname
      if (!state.renamingDeviceIp) {
        refreshDevicesModal(true);
      }
    }, 5000);
  }

  async function handleDisconnectDevice(deviceId, deviceName) {
    showError($("devices-modal-error"), "");
    try {
      const res = await api("/api/devices/disconnect", {
        method: "POST",
        body: { device_id: deviceId },
      });
      if (res.devices_state) {
        state.devicesState = res.devices_state;
        renderDevicesModal();
      } else {
        await refreshDevicesModal(true);
      }
      toast(`Disconnected ${deviceName || "device"}.`, "success");
    } catch (err) {
      showError($("devices-modal-error"), err.message);
    }
  }

  async function handleDisconnectAllOthers() {
    showError($("devices-modal-error"), "");
    try {
      const res = await api("/api/devices/disconnect", {
        method: "POST",
        body: { all_others: true },
      });
      if (res.devices_state) {
        state.devicesState = res.devices_state;
        renderDevicesModal();
      } else {
        await refreshDevicesModal(true);
      }
      const n = Number(res.disconnected_count || 0);
      toast(
        n > 0 ? `Disconnected ${n} other device(s).` : "No other connected devices to disconnect.",
        "success"
      );
    } catch (err) {
      showError($("devices-modal-error"), err.message);
    }
  }

  async function handleBlockIp(ip, deviceName) {
    showError($("devices-modal-error"), "");
    try {
      const res = await api("/api/devices/block", {
        method: "POST",
        body: { ip },
      });
      if (res.devices_state) {
        state.devicesState = res.devices_state;
        renderDevicesModal();
      } else {
        await refreshDevicesModal(true);
      }
      toast(`Blocked ${deviceName || ip} (${ip}).`, "success");
    } catch (err) {
      showError($("devices-modal-error"), err.message);
    }
  }

  async function handleUnblockIp(ip) {
    showError($("devices-modal-error"), "");
    try {
      const res = await api("/api/devices/unblock", {
        method: "POST",
        body: { ip },
      });
      if (res.devices_state) {
        state.devicesState = res.devices_state;
        renderDevicesModal();
      } else {
        await refreshDevicesModal(true);
      }
      toast(`Unblocked ${ip}.`, "success");
    } catch (err) {
      showError($("devices-modal-error"), err.message);
    }
  }

  async function handleSaveDeviceLabel(ip, label) {
    showError($("devices-modal-error"), "");
    try {
      const res = await api("/api/devices/label", {
        method: "POST",
        body: { ip, label },
      });
      state.renamingDeviceIp = "";
      if (res.devices_state) {
        state.devicesState = res.devices_state;
        renderDevicesModal();
      } else {
        await refreshDevicesModal(true);
      }
      toast(label ? `Device renamed to "${label}".` : "Device name reset to default.", "success");
    } catch (err) {
      showError($("devices-modal-error"), err.message);
    }
  }

  async function handleToggleAllowLan(allow) {
    showError($("devices-modal-error"), "");
    const toggle = $("toggle-allow-lan-devices");
    if (toggle) toggle.disabled = true;
    try {
      const res = await api("/api/devices/lan-access", {
        method: "POST",
        body: { allow_lan_devices: Boolean(allow) },
      });
      if (res.devices_state) {
        state.devicesState = res.devices_state;
        renderDevicesModal();
      } else {
        await refreshDevicesModal(true);
      }
      toast(
        allow
          ? "Wi-Fi device access enabled. Phones & tablets can connect."
          : "Laptop-Only Mode enabled. All remote Wi-Fi devices disconnected.",
        "success"
      );
    } catch (err) {
      if (toggle) toggle.checked = !allow;
      showError($("devices-modal-error"), err.message);
    } finally {
      if (toggle) toggle.disabled = !state.isHostLaptop;
    }
  }

  async function handleHostShutdown() {
    const confirmBtn = $("host-shutdown-confirm-btn");
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = "Stopping...";
    }
    try {
      await api("/api/host/shutdown", {
        method: "POST",
        body: {},
        skipAuthRedirect: true,
      });
      closeModal("devices-modal");
      enterLockedUI("shutdown");
      toast("POS server stopped cleanly on the laptop.", "success");
    } catch (err) {
      showError($("devices-modal-error"), err.message || "Could not stop POS server.");
    } finally {
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = "Yes, Stop Server";
      }
      resetHostShutdownConfirm();
    }
  }

  // ================= EVENT BINDINGS =================

  function bindEvents() {
    // Password show/hide toggles
    document.querySelectorAll(".toggle-pw").forEach((btn) => {
      btn.addEventListener("click", () => {
        const input = $(btn.dataset.target);
        if (!input) return;
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        btn.textContent = show ? "Hide" : "Show";
      });
    });

    // Setup form
    $("setup-password").addEventListener("input", (e) => updatePasswordStrength(e.target.value));
    $("setup-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showError($("setup-error"), "");
      const password = $("setup-password").value;
      const confirm = $("setup-confirm").value;
      if (password.length < 8) {
        showError($("setup-error"), "Master password must be at least 8 characters long.");
        return;
      }
      if (password !== confirm) {
        showError($("setup-error"), "Passwords do not match.");
        return;
      }

      const btn = $("setup-submit");
      btn.disabled = true;
      btn.textContent = "Deriving Key & Encrypting Vault...";
      try {
        const res = await api("/api/auth/setup", {
          method: "POST",
          skipAuthRedirect: true,
          body: {
            password,
            confirm_password: confirm,
            restaurant_name: $("setup-restaurant").value.trim(),
            currency: $("setup-currency").value,
            default_tax_rate: Number($("setup-tax").value),
          },
        });
        $("setup-password").value = "";
        $("setup-confirm").value = "";
        enterUnlockedUI(res.data, res.auth, res.vault_info || null, res.auto_backup || null);
        toast("Encrypted vault created locally!", "success");
      } catch (err) {
        showError($("setup-error"), err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "Create Encrypted Vault & Start POS";
      }
    });

    // Unlock form
    $("unlock-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showError($("unlock-error"), "");
      const password = $("unlock-password").value;
      if (!password) {
        showError($("unlock-error"), "Please enter your master password.");
        return;
      }

      const btn = $("unlock-submit");
      btn.disabled = true;
      btn.textContent = "Decrypting Vault...";
      try {
        const res = await api("/api/auth/unlock", {
          method: "POST",
          skipAuthRedirect: true,
          body: { password },
        });
        $("unlock-password").value = "";
        enterUnlockedUI(res.data, res.auth, res.vault_info || null, res.auto_backup || null);
        toast("Vault unlocked.", "success");
      } catch (err) {
        showError($("unlock-error"), err.message);
        $("unlock-password").select();
      } finally {
        btn.disabled = false;
        btn.textContent = "Unlock POS";
      }
    });

    // Topbar navigation & controls
    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchView(btn.dataset.view));
    });
    $("lock-app-btn").addEventListener("click", lockAppNow);
    $("open-settings-btn").addEventListener("click", openSettingsModal);
    $("open-devices-btn")?.addEventListener("click", () => openDevicesModal("devices"));

    // Devices & Laptop Manager modal events
    document.querySelectorAll("[data-devices-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchDevicesModalTab(btn.dataset.devicesTab));
    });
    $("refresh-devices-btn")?.addEventListener("click", () => refreshDevicesModal(false));
    $("toggle-allow-lan-devices")?.addEventListener("change", (e) => {
      handleToggleAllowLan(e.target.checked);
    });
    $("disconnect-all-others-btn")?.addEventListener("click", handleDisconnectAllOthers);

    $("devices-modal")?.addEventListener("click", (e) => {
      const renameBtn = e.target.closest("[data-start-rename-ip]");
      if (renameBtn) {
        state.renamingDeviceIp = renameBtn.dataset.startRenameIp || "";
        renderDevicesModal();
        const input = $("devices-list")?.querySelector(".device-rename-input");
        if (input) {
          input.focus();
          input.select();
        }
        return;
      }
      if (e.target.closest("[data-cancel-rename]")) {
        state.renamingDeviceIp = "";
        renderDevicesModal();
        return;
      }
      const discBtn = e.target.closest("[data-disconnect-device]");
      if (discBtn) {
        handleDisconnectDevice(discBtn.dataset.disconnectDevice, discBtn.dataset.deviceName);
        return;
      }
      const blockBtn = e.target.closest("[data-block-ip]");
      if (blockBtn) {
        handleBlockIp(blockBtn.dataset.blockIp, blockBtn.dataset.deviceName);
        return;
      }
      const unblockBtn = e.target.closest("[data-unblock-ip]");
      if (unblockBtn) {
        handleUnblockIp(unblockBtn.dataset.unblockIp);
        return;
      }
      const copyBtn = e.target.closest("[data-copy-url]");
      if (copyBtn) {
        copyTextToClipboard(copyBtn.dataset.copyUrl, "URL");
      }
    });

    $("devices-modal")?.addEventListener("submit", (e) => {
      const form = e.target.closest("[data-rename-form-ip]");
      if (!form) return;
      e.preventDefault();
      const ip = form.dataset.renameFormIp || "";
      const input = form.querySelector(".device-rename-input");
      handleSaveDeviceLabel(ip, input ? input.value : "");
    });

    $("manage-open-settings-btn")?.addEventListener("click", () => {
      closeModal("devices-modal");
      openSettingsModal();
    });
    $("manage-backup-data-btn")?.addEventListener("click", () => {
      closeModal("devices-modal");
      openOwnerBackupModal();
    });
    $("manage-download-backup-btn")?.addEventListener("click", () => {
      if (!state.ownerVerified) {
        closeModal("devices-modal");
        switchView("reports");
        toast("Enter Master Password to download encrypted vault.", "info");
        return;
      }
      downloadEncryptedBackup();
    });
    $("manage-sync-state-btn")?.addEventListener("click", async () => {
      try {
        await refreshState();
        await refreshDevicesModal(true);
        toast("POS data synced with laptop server.", "success");
      } catch (err) {
        toast(err.message || "Could not refresh data.", "error");
      }
    });
    $("manage-disconnect-remotes-btn")?.addEventListener("click", handleDisconnectAllOthers);
    $("manage-lock-all-btn")?.addEventListener("click", () => {
      closeModal("devices-modal");
      lockAppNow();
    });

    $("host-shutdown-init-btn")?.addEventListener("click", () => {
      $("host-shutdown-init-btn")?.classList.add("hidden");
      $("host-shutdown-confirm-row")?.classList.remove("hidden");
    });
    $("host-shutdown-cancel-btn")?.addEventListener("click", resetHostShutdownConfirm);
    $("host-shutdown-confirm-btn")?.addEventListener("click", handleHostShutdown);

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.unlocked) {
        sendDeviceHeartbeat();
      }
    });

    document.addEventListener("keydown", (e) => {
      if (state.unlocked && e.altKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        lockAppNow();
      } else if (e.key === "Escape") {
        if (state.editBill?.open) {
          attemptCloseEditBillModal(false);
        } else {
          hideAllModals();
        }
      } else if (
        (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey
      ) {
        const receiptModal = $("receipt-modal");
        const isReceiptOpen = receiptModal && !receiptModal.classList.contains("hidden");
        const tag = (e.target && e.target.tagName ? e.target.tagName : "").toUpperCase();
        const inputType = tag === "INPUT" ? String(e.target.type || "text").toLowerCase() : "";
        const isTypingField =
          (tag === "INPUT" && !["checkbox", "radio", "button", "submit"].includes(inputType)) ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          Boolean(e.target?.isContentEditable);
        if (isReceiptOpen && !isTypingField && state.receiptNavList.length > 0) {
          e.preventDefault();
          stepReceiptModal(e.key === "ArrowLeft" ? -1 : 1);
        }
      }
    });

    // Modal close buttons & backdrop click
    document.querySelectorAll("[data-close-modal]").forEach((btn) => {
      btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
      backdrop.addEventListener("click", (e) => {
        if (e.target !== backdrop) return;
        if (backdrop.id === "edit-bill-modal") {
          attemptCloseEditBillModal(false);
        } else {
          closeModal(backdrop.id);
        }
      });
    });

    // ===== View 1: Tables Floor events =====
    $("add-section-btn").addEventListener("click", () => openTableSectionModal(null));
    $("section-prefix").addEventListener("input", () => {
      $("section-prefix").value = $("section-prefix").value.toUpperCase().replace(/[^A-Z]/g, "");
      updateSectionPreview();
    });
    $("section-table-count").addEventListener("input", updateSectionPreview);
    if ($("section-table-ids")) {
      $("section-table-ids").addEventListener("input", updateSectionPreview);
    }
    $("section-menu-profile").addEventListener("change", updateSectionPreview);
    $("table-section-form").addEventListener("submit", handleTableSectionSubmit);
    $("modal-delete-section-btn").addEventListener("click", () => {
      const editId = $("section-edit-id").value.trim();
      const sec = getTableSectionById(editId);
      if (sec) deleteTableSection(sec);
    });

    $("table-section-switcher").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-section]");
      if (!btn) return;
      state.tableSectionFilter = btn.dataset.section;
      renderTablesFloor();
    });

    $("tables-sections-container").addEventListener("click", (e) => {
      const editBtn = e.target.closest("[data-edit-section]");
      if (editBtn) {
        const sec = getTableSectionById(editBtn.dataset.editSection);
        if (sec) openTableSectionModal(sec);
        return;
      }
      const delBtn = e.target.closest("[data-delete-section]");
      if (delBtn) {
        const sec = getTableSectionById(delBtn.dataset.deleteSection);
        if (sec) deleteTableSection(sec);
        return;
      }
      const quickPrintBtn = e.target.closest("[data-quick-print-table]");
      if (quickPrintBtn) {
        e.stopPropagation();
        e.preventDefault();
        return;
      }
      const tile = e.target.closest("[data-open-table]");
      if (!tile) return;
      loadTableIntoTicket(tile.dataset.openTable);
      switchView("billing");
    });

    $("tables-sections-container").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target.closest("button")) return;
      const tile = e.target.closest("[data-open-table]");
      if (!tile) return;
      e.preventDefault();
      loadTableIntoTicket(tile.dataset.openTable);
      switchView("billing");
    });

    if ($("change-table-sections-list")) {
      $("change-table-sections-list").addEventListener("click", (e) => {
        const chip = e.target.closest("[data-select-target-table]");
        if (!chip) return;
        state.changeTableTargetId = chip.dataset.selectTargetTable;
        showError($("change-table-error"), "");
        renderChangeTableModalBody();
      });
    }

    if ($("confirm-change-table-btn")) {
      $("confirm-change-table-btn").addEventListener("click", confirmChangeTable);
    }

    $("quick-delivery-btn").addEventListener("click", () => {
      setOrderType("Delivery");
      switchView("billing");
    });

    // ===== View 1B: Parcels events =====
    if ($("parcel-status-switcher")) {
      $("parcel-status-switcher").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-parcel-tab]");
        if (!btn) return;
        state.parcelStatusFilter = btn.dataset.parcelTab;
        renderParcelsView();
        loadParcelOrders(state.parcelStatusFilter);
      });
    }

    if ($("new-parcel-order-btn")) {
      $("new-parcel-order-btn").addEventListener("click", () => {
        setOrderType("Parcel");
        switchView("billing");
      });
    }

    if ($("parcels-panels-container")) {
      $("parcels-panels-container").addEventListener("click", async (e) => {
        const newBtn = e.target.closest("[data-action='new-parcel']");
        if (newBtn) {
          setOrderType("Parcel");
          switchView("billing");
          return;
        }
        const openParcel = e.target.closest("[data-open-parcel]");
        if (openParcel) {
          loadParcelIntoTicket(openParcel.dataset.openParcel);
          switchView("billing");
          return;
        }
        const savedParcel = e.target.closest("[data-view-saved-parcel]");
        if (savedParcel) {
          const billId = savedParcel.dataset.viewSavedParcel;
          try {
            const res = await api(`/api/parcel/orders/${encodeURIComponent(billId)}/receipt`);
            const bill = res.receipt || res.bill;
            if (bill) {
              openReceiptModal(bill, { isReprint: true });
              return;
            }
          } catch (err) {
            const fallback = (state.data?.bills || []).find((b) => b.id === billId);
            if (fallback) {
              openReceiptModal(fallback, { isReprint: true });
              return;
            }
            toast(err.message, "error");
          }
        }
      });
    }

    if ($("parcel-packing-bar")) {
      $("parcel-packing-bar").addEventListener("click", (e) => {
        const btn = e.target.closest("[data-add-packing]");
        if (!btn) return;
        quickAddParcelPacking(btn.dataset.addPacking);
      });
    }

    // ===== View 2: Quick Billing & Order Ticket events =====
    $("order-type-selector").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-order-type]");
      if (!btn) return;
      setOrderType(btn.dataset.orderType);
    });

    $("order-context-banner").addEventListener("click", (e) => {
      if (e.target.closest("[data-action='change-table']")) {
        if (state.activeTableId) openChangeTableModal(state.activeTableId);
        return;
      }
      if (e.target.closest("[data-action='back-to-tables']")) {
        switchView("tables");
        return;
      }
      if (e.target.closest("[data-action='go-parcels']")) {
        switchView("parcels");
        return;
      }
      if (e.target.closest("[data-action='new-parcel']")) {
        setOrderType("Parcel");
        return;
      }
      if (e.target.closest("#clear-quick-cart-btn")) {
        state.activeParcelId = "";
        state.cart = {};
        state.cartBaselineSent = {};
        $("bill-customer-name").value = "";
        if ($("bill-customer-phone")) $("bill-customer-phone").value = "";
        $("bill-note").value = "";
        resetDiscountControls("fixed", 0);
        renderBillingCatalog();
        renderTicket();
      }
    });

    $("order-context-banner").addEventListener("change", (e) => {
      if (e.target.id === "inline-table-select") {
        const tid = e.target.value;
        state.billingSearch = "";
        if ($("billing-search")) $("billing-search").value = "";
        if (tid) {
          loadTableIntoTicket(tid);
          state.billingCategory = getDefaultBillingCategory();
          renderBillingCatalog();
        } else {
          state.activeTableId = "";
          state.cart = {};
          state.cartBaselineSent = {};
          state.billingCategory = getDefaultBillingCategory();
          renderBillingCatalog();
          renderTicket();
        }
      }
    });

    $("billing-search").addEventListener("input", (e) => {
      state.billingSearch = e.target.value;
      renderBillingCatalog();
    });

    $("billing-category-pills").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-cat]");
      if (!btn) return;
      state.billingCategory = String(btn.dataset.cat || "").trim() || "all";
      if (state.billingSearch) {
        state.billingSearch = "";
        const searchEl = $("billing-search");
        if (searchEl) searchEl.value = "";
      }
      renderBillingCatalog();
    });

    $("billing-items-grid").addEventListener("click", (e) => {
      const addBtn = e.target.closest("[data-add-item]");
      if (addBtn) {
        addItemToCart(addBtn.dataset.addItem);
        return;
      }
      const actionBtn = e.target.closest("[data-action]");
      if (actionBtn) {
        if (actionBtn.dataset.action === "go-menu") {
          state.activeMenuProfile = getActiveBillingMenuProfile();
          state.menuCategoryFilter = "all";
          renderMenuManagement();
          switchView("menu");
        } else if (actionBtn.dataset.action === "quick-add-in-cat") {
          const activeProfile = getActiveBillingMenuProfile();
          const preCat =
            state.billingCategory && state.billingCategory !== "all" && state.billingCategory !== "__uncat__"
              ? state.billingCategory
              : null;
          openItemModal(null, preCat, activeProfile);
        }
      }
    });

    $("cart-lines").addEventListener("click", (e) => {
      const qtyBtn = e.target.closest("[data-qty-delta]");
      if (qtyBtn) {
        adjustCartQty(qtyBtn.dataset.itemId, Number(qtyBtn.dataset.qtyDelta));
        return;
      }
      const remBtn = e.target.closest("[data-remove-item]");
      if (remBtn) {
        delete state.cart[remBtn.dataset.removeItem];
        renderBillingCatalog();
        renderTicket();
      }
    });

    const breakdownToggle = $("bill-breakdown-toggle");
    if (breakdownToggle) {
      breakdownToggle.addEventListener("click", () => {
        setBillBreakdownOpen(!state.billBreakdownOpen);
      });
    }

    const taxPresetEl = $("bill-tax-preset");
    if (taxPresetEl) {
      taxPresetEl.addEventListener("change", () => {
        const val = taxPresetEl.value;
        const customWrap = $("bill-tax-custom-wrap");
        const rateInput = $("bill-tax-rate");
        if (val === "custom") {
          if (customWrap) customWrap.classList.remove("hidden");
          if (rateInput) {
            rateInput.focus();
            rateInput.select();
          }
        } else {
          if (customWrap) customWrap.classList.add("hidden");
          if (rateInput) rateInput.value = val;
        }
        renderTicket();
      });
    }

    $("bill-tax-rate").addEventListener("input", renderTicket);

    $("bill-tax-rate").addEventListener("blur", () => {
      const inp = $("bill-tax-rate");
      if (inp && inp.value.trim() === "") {
        inp.value = "0";
      }
      renderTicket();
    });

    const discountTypeSelect = $("bill-discount-type");
    if (discountTypeSelect) {
      discountTypeSelect.addEventListener("change", () => {
        state.discountType = discountTypeSelect.value === "percent" ? "percent" : "fixed";
        const inp = $("bill-discount-value");
        if (inp) inp.max = state.discountType === "percent" ? "100" : "";
        const subtotal = getCurrentCartSubtotal();
        getValidatedDiscount(subtotal, true);
        renderTicket();
      });
    }

    $("bill-discount-value").addEventListener("input", () => {
      const subtotal = getCurrentCartSubtotal();
      getValidatedDiscount(subtotal, true);
      renderTicket();
    });

    $("bill-discount-value").addEventListener("blur", () => {
      const inp = $("bill-discount-value");
      if (inp && inp.value.trim() === "") {
        inp.value = "0";
      }
      renderTicket();
    });

    $("payment-methods").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-method]");
      if (!btn) return;
      state.paymentMethod = btn.dataset.method;
      $("payment-methods").querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      if (state.paymentMethod !== "Cash") {
        resetCashCalculator();
      }
      renderCashCalculator();
    });

    $("cash-received-input").addEventListener("input", renderCashCalculator);

    $("cash-quick-btns").addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      const input = $("cash-received-input");
      if (btn.dataset.cashAction === "exact") {
        if (state.currentBillTotal > 0) {
          input.value = roundMoney(state.currentBillTotal).toFixed(2);
        }
      } else if (btn.dataset.cashAction === "clear") {
        input.value = "";
      } else if (btn.dataset.cashAdd) {
        const curVal = Number(input.value) || 0;
        const add = Number(btn.dataset.cashAdd) || 0;
        input.value = roundMoney(curVal + add).toFixed(2);
      }
      renderCashCalculator();
      input.focus();
    });

    $("receipt-show-cash").addEventListener("change", () => {
      if (state.currentReceiptBill) {
        renderReceiptContent(state.currentReceiptBill);
      }
    });

    $("save-kot-btn").addEventListener("click", saveAndPrintTableKot);
    $("print-bill-btn").addEventListener("click", printTableBillPreview);
    $("settle-table-btn").addEventListener("click", settleTableBill);
    $("reprint-table-kot-btn").addEventListener("click", reprintLastKotForActiveTable);
    $("clear-table-btn").addEventListener("click", clearActiveTable);

    $("quick-kot-btn").addEventListener("click", printQuickOrderKot);
    $("quick-print-bill-btn").addEventListener("click", printQuickBillPreview);
    $("save-bill-btn").addEventListener("click", saveQuickBill);
    if ($("reprint-parcel-kot-btn")) {
      $("reprint-parcel-kot-btn").addEventListener("click", reprintLastKotForActiveParcel);
    }
    if ($("cancel-parcel-btn")) {
      $("cancel-parcel-btn").addEventListener("click", clearActiveParcel);
    }
    $("quick-add-item-btn").addEventListener("click", () => {
      const activeProfile = getActiveBillingMenuProfile();
      const preCat =
        state.billingCategory && state.billingCategory !== "all" && state.billingCategory !== "__uncat__"
          ? state.billingCategory
          : null;
      openItemModal(null, preCat, activeProfile);
    });
    $("quick-manage-menu-btn").addEventListener("click", () => {
      state.activeMenuProfile = getActiveBillingMenuProfile();
      state.menuCategoryFilter = "all";
      renderMenuManagement();
      switchView("menu");
    });

    // ===== View 3: Menu Management events =====
    $("add-menu-card-btn").addEventListener("click", () => openMenuCardModal(null));
    $("rename-menu-card-btn").addEventListener("click", () => {
      const card = getMenuCardById(state.activeMenuProfile);
      if (card && !card.is_default) openMenuCardModal(card);
    });
    $("delete-menu-card-btn").addEventListener("click", deleteActiveMenuCard);
    $("menu-card-form").addEventListener("submit", handleMenuCardSubmit);

    $("menu-profile-switcher").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-menu-profile]");
      if (!btn) return;
      const nextProfile = btn.dataset.menuProfile;
      if (nextProfile === state.activeMenuProfile) return;
      state.activeMenuProfile = nextProfile;
      state.menuCategoryFilter = "all";
      state.selectedMenuItemIds.clear();
      renderMenuManagement();
    });

    $("item-menu-profile").addEventListener("change", (e) => {
      const currentSelectedCatId = $("item-single-section").classList.contains("hidden")
        ? $("item-cat-default").value || $("item-cat-ac").value || null
        : $("item-category").value || null;
      const preferEmpty = Boolean($("item-is-favourite")?.checked && !currentSelectedCatId);
      populateItemCategoryOptions(e.target.value, currentSelectedCatId, { preferEmpty });
      updateItemLinkHint();
    });

    $("item-name")?.addEventListener("input", updateItemLinkHint);
    $("item-category")?.addEventListener("change", updateItemLinkHint);
    $("item-cat-default")?.addEventListener("change", updateItemLinkHint);
    $("item-cat-ac")?.addEventListener("change", updateItemLinkHint);
    $("item-is-favourite")?.addEventListener("change", updateItemLinkHint);

    $("add-category-btn").addEventListener("click", () => openCategoryModal(null));
    $("add-item-btn").addEventListener("click", () => {
      const preCat =
        state.menuCategoryFilter &&
        state.menuCategoryFilter !== "all" &&
        state.menuCategoryFilter !== "__uncat__"
          ? state.menuCategoryFilter
          : null;
      openItemModal(null, preCat, state.activeMenuProfile);
    });
    $("bulk-delete-items-btn").addEventListener("click", bulkDeleteSelectedItems);
    $("clear-menu-btn").addEventListener("click", clearAllMenu);

    $("modal-delete-item-btn").addEventListener("click", async () => {
      const id = $("item-id").value;
      if (!id) return;
      const item = (state.data?.items || []).find((i) => i.id === id);
      const catsMap = getCategoryMap();
      const itemCat = item?.category_id ? catsMap[item.category_id] : null;
      const mainCatName = itemCat && !isFavouriteCategory(itemCat) ? itemCat.name : "";
      const confirmMsg =
        item && isItemFavourite(item) && mainCatName
          ? `Delete "${item.name}" from the menu? This will remove it from both ${mainCatName} and Favourite.`
          : `Delete "${item?.name || "this item"}" from the menu?`;
      if (!window.confirm(confirmMsg)) return;
      try {
        await api(`/api/items/${encodeURIComponent(id)}`, { method: "DELETE" });
        state.selectedMenuItemIds.delete(id);
        closeModal("item-modal");
        await refreshState();
        notifyPosStateChanged("item-delete");
        toast("Menu item deleted.", "success");
      } catch (err) {
        showError($("item-form-error"), err.message);
      }
    });

    $("cat-color-picker").addEventListener("click", (e) => {
      const sw = e.target.closest("[data-color]");
      if (!sw) return;
      state.selectedCategoryColor = sw.dataset.color;
      renderColorSwatches();
    });

    $("category-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showError($("category-form-error"), "");
      const id = $("cat-id").value;
      const selectedProfile = $("cat-menu-profile").value || "all";
      const name = cleanCategoryNameInput($("cat-name").value);
      if (!name) {
        showError($("category-form-error"), "Category name is required.");
        return;
      }
      try {
        if (id) {
          await api(`/api/categories/${encodeURIComponent(id)}`, {
            method: "PUT",
            body: {
              name,
              color: state.selectedCategoryColor,
              menu_profile: selectedProfile,
              sync_all_profiles: true,
            },
          });
          toast("Category updated across menu sections.", "success");
        } else {
          const res = await api("/api/categories", {
            method: "POST",
            body: {
              name,
              color: state.selectedCategoryColor,
              menu_profile: selectedProfile === "both" ? "all" : selectedProfile,
              sync_all_profiles: true,
            },
          });
          const syncedCount = Array.isArray(res?.synced_profiles) ? res.synced_profiles.length : 1;
          toast(
            syncedCount > 1
              ? `Category "${name}" added & synced across all ${syncedCount} menu sections.`
              : `Category "${name}" added.`,
            "success"
          );
        }
        closeModal("category-modal");
        await refreshState();
        notifyPosStateChanged("category");
      } catch (err) {
        showError($("category-form-error"), err.message);
      }
    });

    $("categories-list").addEventListener("click", (e) => {
      const addItemBtn = e.target.closest("[data-add-item-cat]");
      if (addItemBtn) {
        const cat = state.data.categories.find((c) => c.id === addItemBtn.dataset.addItemCat);
        if (cat) {
          openItemModal(null, cat.id, getItemMenuProfile(cat));
        }
        return;
      }
      const editBtn = e.target.closest("[data-edit-cat]");
      if (editBtn) {
        const cat = state.data.categories.find((c) => c.id === editBtn.dataset.editCat);
        if (cat) openCategoryModal(cat);
        return;
      }
      const delBtn = e.target.closest("[data-delete-cat]");
      if (delBtn) {
        deleteCategoryWithMode(delBtn.dataset.deleteCat, "");
        return;
      }
      const filterEl = e.target.closest("[data-filter-cat]");
      if (filterEl) {
        const cid = filterEl.dataset.filterCat;
        state.menuCategoryFilter = state.menuCategoryFilter === cid ? "all" : cid;
        renderMenuManagement();
      }
    });

    $("delete-cat-uncategorize").addEventListener("click", () => {
      if (state.pendingDeleteCategoryId) {
        deleteCategoryWithMode(state.pendingDeleteCategoryId, "uncategorize");
      }
    });
    $("delete-cat-with-items").addEventListener("click", () => {
      if (state.pendingDeleteCategoryId) {
        deleteCategoryWithMode(state.pendingDeleteCategoryId, "delete_items");
      }
    });

    $("menu-search").addEventListener("input", (e) => {
      state.menuSearch = e.target.value;
      renderMenuManagement();
    });
    $("menu-category-filter").addEventListener("change", (e) => {
      state.menuCategoryFilter = e.target.value;
      renderMenuManagement();
    });

    $("item-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showError($("item-form-error"), "");
      const id = $("item-id").value;
      const name = $("item-name").value.trim();
      const selectedProfile = $("item-menu-profile").value || "default";
      const description = $("item-description").value.trim();
      const isFavourite = Boolean($("item-is-favourite")?.checked);
      const available = $("item-available").checked;
      const taxExempt = $("item-tax-exempt").checked;

      if (!name) {
        showError($("item-form-error"), "Item name is required.");
        return;
      }

      try {
        if (!id && selectedProfile === "both") {
          const rawDef = $("item-price-default").value.trim();
          const rawAc = $("item-price-ac").value.trim();
          if (rawDef === "" || Number.isNaN(Number(rawDef)) || Number(rawDef) < 0) {
            showError($("item-form-error"), "Enter a valid non-negative price for G Section & Parcel.");
            return;
          }
          if (rawAc === "" || Number.isNaN(Number(rawAc)) || Number(rawAc) < 0) {
            showError($("item-form-error"), "Enter a valid non-negative price for A Section.");
            return;
          }
          await api("/api/items", {
            method: "POST",
            body: {
              name,
              menu_profile: "default",
              category_id: $("item-cat-default").value,
              price: Number(rawDef),
              tax_exempt: taxExempt,
              is_favourite: isFavourite,
              description,
              available,
            },
          });
          await api("/api/items", {
            method: "POST",
            body: {
              name,
              menu_profile: "a_section",
              category_id: $("item-cat-ac").value,
              price: Number(rawAc),
              tax_exempt: taxExempt,
              is_favourite: isFavourite,
              description,
              available,
            },
          });
          toast(
            isFavourite
              ? `"${name}" synced in Favourite & main category across G & Parcel and A Section.`
              : `"${name}" added to both G & Parcel and A Section menus.`,
            "success"
          );
        } else {
          const rawPrice = $("item-price").value.trim();
          if (rawPrice === "" || Number.isNaN(Number(rawPrice)) || Number(rawPrice) < 0) {
            showError($("item-form-error"), "Enter a valid non-negative price.");
            return;
          }
          const body = {
            name,
            menu_profile: selectedProfile,
            category_id: $("item-category").value,
            price: Number(rawPrice),
            tax_exempt: taxExempt,
            is_favourite: isFavourite,
            description,
            available,
          };
          if (id) {
            await api(`/api/items/${encodeURIComponent(id)}`, { method: "PUT", body });
            toast("Menu item updated.", "success");
          } else {
            const createdRes = await api("/api/items", { method: "POST", body });
            if (createdRes?.linked_existing) {
              toast(
                `"${createdRes.item?.name || name}" linked & synced with its existing menu item.`,
                "success"
              );
            } else {
              toast("Menu item added.", "success");
            }
          }
        }
        closeModal("item-modal");
        await refreshState();
        notifyPosStateChanged("item");
      } catch (err) {
        showError($("item-form-error"), err.message);
      }
    });

    $("menu-items-table-wrap").addEventListener("change", (e) => {
      if (e.target.id === "select-all-menu-items") {
        const checked = e.target.checked;
        $("menu-items-table-wrap")
          .querySelectorAll(".menu-item-check")
          .forEach((cb) => {
            cb.checked = checked;
            const iid = cb.dataset.selectItem;
            if (checked) state.selectedMenuItemIds.add(iid);
            else state.selectedMenuItemIds.delete(iid);
          });
        updateBulkDeleteButton();
        return;
      }
      if (e.target.classList.contains("menu-item-check")) {
        const iid = e.target.dataset.selectItem;
        if (e.target.checked) state.selectedMenuItemIds.add(iid);
        else state.selectedMenuItemIds.delete(iid);
        const allBoxes = Array.from($("menu-items-table-wrap").querySelectorAll(".menu-item-check"));
        const master = $("select-all-menu-items");
        if (master && allBoxes.length > 0) {
          master.checked = allBoxes.every((cb) => cb.checked);
        }
        updateBulkDeleteButton();
      }
    });

    $("menu-items-table-wrap").addEventListener("click", async (e) => {
      const actionBtn = e.target.closest("[data-action]");
      if (actionBtn) {
        if (actionBtn.dataset.action === "open-add-item") openItemModal(null);
        return;
      }

      const toggleFavBtn = e.target.closest("[data-toggle-fav]");
      if (toggleFavBtn) {
        const item = state.data.items.find((i) => i.id === toggleFavBtn.dataset.toggleFav);
        if (!item) return;
        const nextFav = !isItemFavourite(item);
        try {
          await api(`/api/items/${encodeURIComponent(item.id)}`, {
            method: "PUT",
            body: {
              name: item.name,
              menu_profile: getItemMenuProfile(item),
              category_id: item.category_id,
              price: item.price,
              tax_exempt: Boolean(item.tax_exempt),
              is_favourite: nextFav,
              description: item.description,
              available: Boolean(item.available),
            },
          });
          await refreshState();
          notifyPosStateChanged("item-fav");
          toast(
            nextFav
              ? `"${item.name}" linked to Favourite.`
              : `"${item.name}" removed from Favourite.`,
            "success"
          );
        } catch (err) {
          toast(err.message, "error");
        }
        return;
      }

      const toggleBtn = e.target.closest("[data-toggle-avail]");
      if (toggleBtn) {
        const item = state.data.items.find((i) => i.id === toggleBtn.dataset.toggleAvail);
        if (!item) return;
        try {
          await api(`/api/items/${encodeURIComponent(item.id)}`, {
            method: "PUT",
            body: {
              name: item.name,
              menu_profile: getItemMenuProfile(item),
              category_id: item.category_id,
              price: item.price,
              tax_exempt: Boolean(item.tax_exempt),
              is_favourite: isItemFavourite(item),
              description: item.description,
              available: !item.available,
            },
          });
          await refreshState();
          notifyPosStateChanged("item-avail");
        } catch (err) {
          toast(err.message, "error");
        }
        return;
      }

      const editBtn = e.target.closest("[data-edit-item]");
      if (editBtn) {
        const item = state.data.items.find((i) => i.id === editBtn.dataset.editItem);
        if (item) openItemModal(item);
        return;
      }

      const delBtn = e.target.closest("[data-delete-item]");
      if (delBtn) {
        const item = state.data.items.find((i) => i.id === delBtn.dataset.deleteItem);
        if (!item) return;
        const catsMap = getCategoryMap();
        const itemCat = item.category_id ? catsMap[item.category_id] : null;
        const mainCatName = itemCat && !isFavouriteCategory(itemCat) ? itemCat.name : "";
        const confirmMsg =
          isItemFavourite(item) && mainCatName
            ? `Delete "${item.name}" from the menu? This will remove it from both ${mainCatName} and Favourite.`
            : `Delete "${item.name}" from the menu?`;
        if (!window.confirm(confirmMsg)) return;
        try {
          await api(`/api/items/${encodeURIComponent(item.id)}`, { method: "DELETE" });
          await refreshState();
          notifyPosStateChanged("item-delete");
          toast("Menu item deleted.", "success");
        } catch (err) {
          toast(err.message, "error");
        }
      }
    });

    // Settings form
    $("settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      showError($("settings-form-error"), "");
      const body = {
        restaurant_name: $("settings-restaurant").value.trim(),
        address_line1: $("settings-address1").value.trim(),
        address_line2: $("settings-address2").value.trim(),
        phone: $("settings-phone").value.trim(),
        gstin: $("settings-gstin").value.trim(),
        cashier_name: $("settings-cashier").value.trim() || "biller",
        currency: $("settings-currency").value.trim(),
        default_tax_rate: Number($("settings-tax").value),
        reset_bills_daily: $("settings-reset-daily").checked,
      };
      try {
        await api("/api/settings", { method: "PUT", body });
        closeModal("settings-modal");
        await refreshState();
        setTaxRateControl(state.data.settings.default_tax_rate);
        renderTicket();
        toast("Store settings saved.", "success");
      } catch (err) {
        showError($("settings-form-error"), err.message);
      }
    });

    // ===== View 4: Saved Bills & KOT History events =====
    $("bills-date-presets")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-bills-preset]");
      if (!btn) return;
      applyBillsDatePreset(btn.dataset.billsPreset, true);
    });

    $("bills-prev-day-btn")?.addEventListener("click", () => {
      stepBillsDateByDays(-1);
    });

    $("bills-next-day-btn")?.addEventListener("click", () => {
      stepBillsDateByDays(1);
    });

    $("apply-bills-range-btn")?.addEventListener("click", () => {
      applyBillsCustomRange();
    });

    ["bills-from", "bills-to"].forEach((id) => {
      $(id)?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          applyBillsCustomRange();
        }
      });
    });

    $("history-subtabs").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-subtab]");
      if (!btn) return;
      state.historySubtab = btn.dataset.subtab;
      $("history-subtabs")
        .querySelectorAll(".subtab-btn")
        .forEach((b) => b.classList.toggle("active", b === btn));
      renderBillsAndKots();
    });

    $("bills-search").addEventListener("input", (e) => {
      state.billsSearch = e.target.value;
      renderBillsAndKots();
    });

    $("bills-list-wrap").addEventListener("click", async (e) => {
      if (e.target.closest("[data-action='go-tables']")) {
        switchView("tables");
        return;
      }
      if (e.target.closest("[data-action='bills-view-today']")) {
        applyBillsDatePreset("today", true);
        return;
      }

      const cancelBtn = e.target.closest("[data-cancel-bill], [data-delete-bill]");
      if (cancelBtn) {
        const billId = cancelBtn.dataset.cancelBill || cancelBtn.dataset.deleteBill;
        const bill = state.data.bills.find((b) => b.id === billId);
        if (!bill) return;
        openCancelModal({ type: "bill", bill });
        return;
      }

      const editBtn = e.target.closest("[data-edit-bill]");
      if (editBtn) {
        const billId = editBtn.dataset.editBill;
        if (billId) openEditBillModal(billId);
        return;
      }

      const openTarget = e.target.closest("[data-view-bill], [data-open-bill]");
      if (openTarget) {
        const billId = openTarget.dataset.viewBill || openTarget.dataset.openBill;
        const navList = state.currentSavedBillsList || [];
        const navIndex = navList.findIndex((b) => b.id === billId);
        const bill = navIndex >= 0 ? navList[navIndex] : state.data.bills.find((b) => b.id === billId);
        if (bill) {
          openReceiptModal(bill, navIndex >= 0 ? { navList, navIndex } : {});
        }
      }
    });

    $("bills-list-wrap").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const row = e.target.closest("tr[data-open-bill]");
      if (!row || e.target !== row) return;
      e.preventDefault();
      const billId = row.dataset.openBill;
      const navList = state.currentSavedBillsList || [];
      const navIndex = navList.findIndex((b) => b.id === billId);
      const bill = navIndex >= 0 ? navList[navIndex] : state.data.bills.find((b) => b.id === billId);
      if (bill) {
        openReceiptModal(bill, navIndex >= 0 ? { navList, navIndex } : {});
      }
    });

    $("receipt-prev-btn")?.addEventListener("click", () => stepReceiptModal(-1));
    $("receipt-next-btn")?.addEventListener("click", () => stepReceiptModal(1));
    $("receipt-edit-bill-btn")?.addEventListener("click", () => {
      const billId = $("receipt-edit-bill-btn")?.dataset.editBill || state.currentReceiptBill?.id;
      if (billId) {
        openEditBillModal(billId, { fromReceipt: true });
      }
    });

    // ===== Edit Saved Bill Modal events =====
    $("edit-bill-close-x")?.addEventListener("click", () => attemptCloseEditBillModal(false));
    $("edit-bill-discard-btn")?.addEventListener("click", () => attemptCloseEditBillModal(false));

    $("edit-bill-lines-list")?.addEventListener("click", (e) => {
      const qtyBtn = e.target.closest("[data-edit-qty-delta]");
      if (qtyBtn) {
        adjustEditBillLineQty(qtyBtn.dataset.editLineUid, Number(qtyBtn.dataset.editQtyDelta));
        return;
      }
      const remBtn = e.target.closest("[data-edit-remove-uid]");
      if (remBtn) {
        removeEditBillLine(remBtn.dataset.editRemoveUid);
      }
    });

    $("edit-bill-lines-list")?.addEventListener("input", (e) => {
      const rateInput = e.target.closest("[data-edit-rate-uid]");
      if (!rateInput) return;
      const uid = rateInput.dataset.editRateUid;
      const line = (state.editBill.lines || []).find((l) => l.uid === uid);
      if (!line) return;
      line.rawRate = rateInput.value;
      const val = rateInput.value.trim();
      const num = val === "" ? NaN : Number(val);
      const invalid = Number.isNaN(num) || num < 0 || num > 999999.99;
      line.unit_price = invalid ? 0 : roundMoney(num);
      const rateWrap = rateInput.closest(".edit-rate-wrap");
      if (rateWrap) rateWrap.classList.toggle("is-invalid", invalid);
      const row = rateInput.closest(".edit-bill-line-row");
      const totalEl = row?.querySelector(".edit-line-total");
      if (totalEl) {
        const cur = state.editBill.originalBill?.currency || state.data?.settings?.currency || "₹";
        totalEl.textContent = formatMoney(roundMoney(line.unit_price * line.quantity), cur);
      }
      renderEditBillTotalsAndPayment();
    });

    window.addEventListener("beforeunload", (e) => {
      if (state.editBill?.open && state.editBill?.dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    });

    $("edit-bill-menu-profile")?.addEventListener("change", (e) => {
      state.editBill.menuProfile = e.target.value || "default";
      state.editBill.menuCategory = "all";
      populateEditBillMenuFilters();
      renderEditBillMenuPicker();
    });

    $("edit-bill-menu-category")?.addEventListener("change", (e) => {
      state.editBill.menuCategory = e.target.value || "all";
      renderEditBillMenuPicker();
    });

    $("edit-bill-menu-search")?.addEventListener("input", (e) => {
      state.editBill.menuSearch = e.target.value || "";
      renderEditBillMenuPicker();
    });

    $("edit-bill-menu-results")?.addEventListener("click", (e) => {
      const addBtn = e.target.closest("[data-edit-add-item]");
      if (!addBtn) return;
      addMenuItemToEditBill(addBtn.dataset.editAddItem);
    });

    $("edit-bill-payment-methods")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-edit-pay]");
      if (!btn || state.editBill.saving) return;
      state.editBill.paymentMethod = btn.dataset.editPay;
      renderEditBillTotalsAndPayment();
    });

    const syncSplitInput = (mode, inputId) => {
      $(inputId)?.addEventListener("input", (e) => {
        state.editBill.paymentSplit[mode] = e.target.value;
        renderEditBillTotalsAndPayment();
      });
    };
    syncSplitInput("Cash", "edit-split-cash");
    syncSplitInput("UPI", "edit-split-upi");
    syncSplitInput("Card", "edit-split-card");

    $("edit-bill-split-box")?.addEventListener("click", (e) => {
      const fillBtn = e.target.closest("[data-fill-split]");
      if (!fillBtn || state.editBill.saving) return;
      const targetMode = fillBtn.dataset.fillSplit;
      const totals = computeEditBillTotals();
      const othersSum = ["Cash", "UPI", "Card"]
        .filter((m) => m !== targetMode)
        .reduce((s, m) => s + Math.max(0, roundMoney(Number(state.editBill.paymentSplit[m]) || 0)), 0);
      const rem = Math.max(0, roundMoney(totals.grandTotal - othersSum));
      state.editBill.paymentSplit[targetMode] = rem > 0 ? rem.toFixed(2) : "";
      const inputMap = { Cash: "edit-split-cash", UPI: "edit-split-upi", Card: "edit-split-card" };
      if ($(inputMap[targetMode])) $(inputMap[targetMode]).value = state.editBill.paymentSplit[targetMode];
      renderEditBillTotalsAndPayment();
    });

    $("edit-bill-cash-received")?.addEventListener("input", (e) => {
      state.editBill.cashReceived = e.target.value;
      renderEditBillTotalsAndPayment();
    });

    $("edit-bill-discount-type")?.addEventListener("change", (e) => {
      state.editBill.discountType = e.target.value === "percent" ? "percent" : "fixed";
      const valInput = $("edit-bill-discount-value");
      if (valInput) valInput.max = state.editBill.discountType === "percent" ? "100" : "";
      renderEditBillTotalsAndPayment();
    });

    $("edit-bill-discount-value")?.addEventListener("input", (e) => {
      state.editBill.discountValue = e.target.value;
      renderEditBillTotalsAndPayment();
    });

    $("edit-bill-tax-preset")?.addEventListener("change", (e) => {
      const val = e.target.value;
      const customWrap = $("edit-bill-tax-custom-wrap");
      const rateInput = $("edit-bill-tax-rate");
      if (val === "custom") {
        if (customWrap) customWrap.classList.remove("hidden");
        if (rateInput) {
          rateInput.focus();
          rateInput.select();
        }
      } else {
        if (customWrap) customWrap.classList.add("hidden");
        if (rateInput) rateInput.value = val;
      }
      state.editBill.taxRate = getEditBillTaxRate();
      renderEditBillTotalsAndPayment();
    });

    $("edit-bill-tax-rate")?.addEventListener("input", () => {
      state.editBill.taxRate = getEditBillTaxRate();
      renderEditBillTotalsAndPayment();
    });

    $("edit-bill-customer-name")?.addEventListener("input", (e) => {
      state.editBill.customerName = e.target.value;
      updateEditBillDirtyState();
    });

    $("edit-bill-customer-phone")?.addEventListener("input", (e) => {
      state.editBill.customerPhone = e.target.value;
      updateEditBillDirtyState();
    });

    $("edit-bill-note")?.addEventListener("input", (e) => {
      state.editBill.note = e.target.value;
      updateEditBillDirtyState();
    });

    $("edit-bill-reason")?.addEventListener("input", (e) => {
      state.editBill.editReason = e.target.value;
    });

    $("edit-bill-override-dt-toggle")?.addEventListener("change", (e) => {
      const checked = Boolean(e.target.checked);
      state.editBill.overrideDateTime = checked;
      $("edit-bill-override-dt-input-wrap")?.classList.toggle("hidden", !checked);
      if ($("edit-bill-reason-hint")) {
        $("edit-bill-reason-hint").textContent = checked ? "(required for timestamp override)" : "(optional)";
      }
      updateEditBillDirtyState();
    });

    $("edit-bill-datetime-override")?.addEventListener("input", (e) => {
      state.editBill.createdAtOverride = e.target.value;
      updateEditBillDirtyState();
    });

    $("edit-bill-cancel-instead-btn")?.addEventListener("click", () => {
      const targetBill = state.editBill.originalBill;
      if (!targetBill) return;
      attemptCloseEditBillModal(true);
      openCancelModal({ type: "bill", bill: targetBill });
    });

    $("edit-bill-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      saveEditBillModal({ reprint: false });
    });

    $("edit-bill-save-print-btn")?.addEventListener("click", () => {
      saveEditBillModal({ reprint: true });
    });

    $("canceled-bills-list-wrap").addEventListener("click", (e) => {
      if (e.target.closest("[data-action='bills-view-today']")) {
        applyBillsDatePreset("today", true);
        return;
      }
      const viewBtn = e.target.closest("[data-view-canceled-bill]");
      if (viewBtn) {
        const cb = (state.data.canceled_bills || []).find(
          (b) => b.id === viewBtn.dataset.viewCanceledBill
        );
        if (cb) openReceiptModal(cb);
      }
    });

    $("rep-canceled-bills-wrap").addEventListener("click", (e) => {
      const viewBtn = e.target.closest("[data-view-canceled-bill]");
      if (viewBtn) {
        const cb =
          (state.reportData?.canceled_bills || []).find(
            (b) => b.id === viewBtn.dataset.viewCanceledBill
          ) ||
          (state.data?.canceled_bills || []).find(
            (b) => b.id === viewBtn.dataset.viewCanceledBill
          );
        if (cb) openReceiptModal(cb);
      }
    });

    $("rep-canceled-card").addEventListener("click", () => {
      const panel = $("rep-canceled-panel");
      if (panel) panel.scrollIntoView({ behavior: "smooth", block: "start" });
    });

    $("cancel-reason-chips").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-reason]");
      if (!chip) return;
      $("cancel-bill-reason").value = chip.dataset.reason;
      $("cancel-bill-reason").focus();
    });

    $("cancel-bill-form").addEventListener("submit", handleCancelModalSubmit);

    $("kots-list-wrap").addEventListener("click", (e) => {
      if (e.target.closest("[data-action='go-tables']")) {
        switchView("tables");
        return;
      }
      if (e.target.closest("[data-action='bills-view-today']")) {
        applyBillsDatePreset("today", true);
        return;
      }
      const viewBtn = e.target.closest("[data-view-kot]");
      if (viewBtn) {
        const kot = (state.data.kots || []).find((k) => k.id === viewBtn.dataset.viewKot);
        if (kot) openKotModal(kot);
      }
    });

    $("print-receipt-btn").addEventListener("click", () => triggerDirectPrint("receipt-modal"));
    $("print-kot-btn").addEventListener("click", () => triggerDirectPrint("kot-modal"));

    // ===== View 5: Reports & Encrypted Backup events =====
    $("rep-category-sales-wrap")?.addEventListener("click", (e) => {
      const toggleBtn = e.target.closest("[data-toggle-report-cat]");
      if (!toggleBtn) return;
      const catKey = toggleBtn.dataset.toggleReportCat;
      const card = toggleBtn.closest(".category-sales-card");
      if (!catKey || !card) return;
      if (state.collapsedReportCategories.has(catKey)) {
        state.collapsedReportCategories.delete(catKey);
        card.classList.add("is-expanded");
        toggleBtn.setAttribute("aria-expanded", "true");
      } else {
        state.collapsedReportCategories.add(catKey);
        card.classList.remove("is-expanded");
        toggleBtn.setAttribute("aria-expanded", "false");
      }
    });

    $("rep-expand-all-cats-btn")?.addEventListener("click", () => {
      state.collapsedReportCategories.clear();
      $("rep-category-sales-wrap")
        ?.querySelectorAll(".category-sales-card")
        .forEach((card) => {
          card.classList.add("is-expanded");
          card.querySelector("[data-toggle-report-cat]")?.setAttribute("aria-expanded", "true");
        });
    });

    $("rep-collapse-all-cats-btn")?.addEventListener("click", () => {
      const cats = buildUnifiedCategorySales(state.reportData);
      cats.forEach((c) => {
        const key = String(c.category_key || c.category_name || "").toLowerCase();
        if (key) state.collapsedReportCategories.add(key);
      });
      $("rep-category-sales-wrap")
        ?.querySelectorAll(".category-sales-card")
        .forEach((card) => {
          card.classList.remove("is-expanded");
          card.querySelector("[data-toggle-report-cat]")?.setAttribute("aria-expanded", "false");
        });
    });

    $("rep-category-sort")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-cat-sort]");
      if (!btn) return;
      const mode = btn.dataset.catSort === "alpha" ? "alpha" : "qty";
      if (state.reportCategorySort === mode) return;
      state.reportCategorySort = mode;
      $("rep-category-sort")
        .querySelectorAll("[data-cat-sort]")
        .forEach((b) => b.classList.toggle("active", b === btn));
      renderCategoryWiseSales();
    });

    $("report-section-filter")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-report-section]");
      if (!btn) return;
      const nextSec = btn.dataset.reportSection || "all";
      if (state.reportSection === nextSec) return;
      state.reportSection = nextSec;
      $("report-section-filter")
        .querySelectorAll("[data-report-section]")
        .forEach((b) => {
          const active = b === btn;
          b.classList.toggle("active", active);
          b.setAttribute("aria-selected", active ? "true" : "false");
        });
      loadSalesReport();
    });

    $("report-presets").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-preset]");
      if (!btn) return;
      applyReportPreset(btn.dataset.preset, true);
    });

    $("apply-report-range-btn").addEventListener("click", () => {
      state.reportFrom = $("report-from").value;
      state.reportTo = $("report-to").value;
      state.reportPreset = "custom";
      $("report-presets")
        .querySelectorAll("[data-preset]")
        .forEach((b) => b.classList.remove("active"));
      loadSalesReport();
    });

    $("export-csv-btn").addEventListener("click", exportReportCsv);
    $("delete-previous-data-btn").addEventListener("click", openDeleteHistoryModal);
    $("confirm-delete-history-check").addEventListener("change", (e) => {
      $("confirm-delete-history-btn").disabled = !e.target.checked;
    });
    $("delete-history-form").addEventListener("submit", handleDeleteHistorySubmit);
    $("reports-owner-unlock-form")?.addEventListener("submit", handleReportsOwnerUnlockSubmit);
    $("lock-owner-access-btn")?.addEventListener("click", lockOwnerAccessNow);
    $("settings-backup-data-btn")?.addEventListener("click", openOwnerBackupModal);
    $("reports-backup-data-btn")?.addEventListener("click", openOwnerBackupModal);
    $("owner-backup-form")?.addEventListener("submit", handleOwnerBackupSubmit);

    $("download-backup-btn").addEventListener("click", downloadEncryptedBackup);
    $("open-restore-modal-btn").addEventListener("click", openRestoreModal);
    $("setup-restore-btn").addEventListener("click", openRestoreModal);
    $("restore-form").addEventListener("submit", handleRestoreSubmit);
  }

  initCrossTabSync();
  bindEvents();
  bootstrap();
})();
