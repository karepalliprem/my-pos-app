/**
 * Happi Family Dhaba — Standalone Offline Phone POS Controller
 * 100% On-Device (IndexedDB + LocalStorage), Zero Backend Required.
 * Modules: Tables (Dine-In), Parcels (Takeaway), Quick Billing, KOTs, Thermal Printing, Today's Bills.
 */
(function () {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const Storage = window.PosStorage;
  const Billing = window.PosBilling;
  const Printer = window.PosPrinter;

  let db = null;
  let activeView = "tables";
  let tableSectionFilter = "ALL";
  let tableStatusFilter = "ALL"; // ALL | available | running | billed

  // Active Order Sheet Context (for Table or Parcel)
  let sheetCtx = null;
  // {
  //   mode: "table" | "parcel",
  //   tableId?: string,
  //   parcelId?: string,
  //   profileId: string,
  //   cart: { [item_id]: { item_id, name, unit_price, quantity, tax_exempt, category_name, is_custom? } },
  //   kotSentMap: { [item_id]: { qty, name } },
  //   kotNumbers: number[],
  //   tokenNumber: number | null,
  //   billNumber: number | null,
  //   createdAt: string | null,
  //   status: "available" | "running" | "billed",
  //   customerName: string,
  //   customerPhone: string,
  //   note: string,
  //   gstEnabled: boolean,
  //   discountType: "fixed" | "percent",
  //   discountValue: number,
  //   categoryFilter: string,
  //   search: string
  // }

  // Quick Bill Context (lives on View 3)
  let qbCtx = null;

  // Which context currently owns the Cart Review / Custom Item / Settle modals
  let activeModalSource = "sheet"; // "sheet" | "quickbill"
  let settlePayMethod = "Cash";
  let lastReceipt = null; // { type: "bill" | "kot", title: string, payload: object }
  let deferredInstallPrompt = null;
  let toastTimer = null;

  // ---- Utilities ----

  function cur() {
    return (db && db.settings && db.settings.currency) || "₹";
  }

  function fmtMoney(val) {
    const n = Number(val || 0);
    return `${cur()}${n.toFixed(2)}`;
  }

  function fmtWhole(val) {
    const n = Number(val || 0);
    return `${cur()}${Math.round(n).toLocaleString("en-IN")}`;
  }

  function toast(msg, ms) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), ms || 2400);
  }

  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove("hidden");
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add("hidden");
  }

  function elapsedLabel(iso) {
    if (!iso) return "";
    const t = new Date(iso).getTime();
    if (Number.isNaN(t)) return "";
    const mins = Math.max(0, Math.floor((Date.now() - t) / 60000));
    if (mins < 1) return "Just now";
    if (mins < 60) return `${mins}m`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${mins % 60}m`;
  }

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function getItemById(itemId) {
    return (db.items || []).find((i) => i.id === itemId) || null;
  }

  function getProfileItems(profileId) {
    return (db.items || []).filter(
      (i) => (i.menu_profile || "default") === profileId && i.available !== false
    );
  }

  function getProfileCategories(profileId) {
    return (db.categories || []).filter((c) => (c.menu_profile || "default") === profileId);
  }

  function getProfileName(profileId) {
    const card = (db.menu_cards || []).find((c) => c.id === profileId);
    return card ? card.short_name || card.name : profileId;
  }

  function getCtx(source) {
    return (source || activeModalSource) === "quickbill" ? qbCtx : sheetCtx;
  }

  function cartLinesArray(ctx) {
    if (!ctx || !ctx.cart) return [];
    return Object.values(ctx.cart).filter((l) => Number(l.quantity || 0) > 0);
  }

  function computeCtxTotals(ctx) {
    const lines = cartLinesArray(ctx);
    return Billing.computeTotals(lines, {
      currency: cur(),
      gstEnabled: ctx.gstEnabled !== false,
      taxRate: Number(db.settings.default_tax_rate != null ? db.settings.default_tax_rate : 5),
      discountType: ctx.discountType || "fixed",
      discountValue: Number(ctx.discountValue || 0),
    });
  }

  function initQuickBillCtx() {
    qbCtx = {
      mode: "quickbill",
      orderType: "Parcel",
      profileId: "default",
      cart: {},
      kotSentMap: {},
      kotNumbers: [],
      tokenNumber: null,
      billNumber: null,
      createdAt: null,
      status: "running",
      customerName: "",
      customerPhone: "",
      note: "",
      gstEnabled: db.settings.gst_enabled_default !== false,
      discountType: "fixed",
      discountValue: 0,
      categoryFilter: "ALL",
      search: "",
    };
  }

  async function persist() {
    await Storage.saveState(db);
  }

  // ---- Top Header & Badges ----

  function updateHeaderAndBadges() {
    $("#hdr-restaurant-name").textContent = db.settings.restaurant_name || "Happi Family Dhaba";
    const ble = Printer.getBleStatus();
    const mode = db.settings.print_mode || "browser";
    const pill = $("#top-printer-pill");
    if (ble.connected) {
      pill.textContent = `BT: ${ble.name.slice(0, 10)}`;
      pill.classList.add("ble-on");
    } else if (mode === "rawbt") {
      pill.textContent = `RawBT ${db.settings.paper_width || "58mm"}`;
      pill.classList.remove("ble-on");
    } else if (mode === "ble") {
      pill.textContent = `BLE Off`;
      pill.classList.remove("ble-on");
    } else {
      pill.textContent = `Print ${db.settings.paper_width || "58mm"}`;
      pill.classList.remove("ble-on");
    }

    const activeTables = Object.values(db.tables || {}).filter(
      (t) => t.status === "running" || t.status === "billed"
    ).length;
    const tbBadge = $("#nav-tables-badge");
    tbBadge.textContent = String(activeTables);
    tbBadge.classList.toggle("hidden", activeTables === 0);

    const activeParcels = (db.running_parcels || []).length;
    const pBadge = $("#nav-parcels-badge");
    pBadge.textContent = String(activeParcels);
    pBadge.classList.toggle("hidden", activeParcels === 0);

    const qbQty = qbCtx ? cartLinesArray(qbCtx).reduce((a, l) => a + l.quantity, 0) : 0;
    const qbBadge = $("#nav-qb-badge");
    qbBadge.textContent = String(qbQty);
    qbBadge.classList.toggle("hidden", qbQty === 0);
  }

  function switchView(viewName) {
    activeView = viewName;
    $$(".view").forEach((el) => el.classList.toggle("active", el.id === `view-${viewName}`));
    $$(".bottom-nav .nav-btn").forEach((btn) =>
      btn.classList.toggle("active", btn.dataset.view === viewName)
    );
    if (viewName === "tables") renderTablesView();
    if (viewName === "parcels") renderParcelsView();
    if (viewName === "quickbill") renderQuickBillView();
    if (viewName === "today") renderTodayView();
    updateHeaderAndBadges();
  }

  // ---- VIEW 1: TABLES ----

  function getOrderedTables() {
    const list = [];
    for (const sec of db.table_sections || []) {
      for (const tid of sec.table_ids || []) {
        if (db.tables[tid]) list.push(db.tables[tid]);
      }
    }
    return list;
  }

  function renderTablesView() {
    const allTables = getOrderedTables();
    let avail = 0;
    let running = 0;
    let billed = 0;
    for (const t of allTables) {
      if (t.status === "billed") billed++;
      else if (t.status === "running") running++;
      else avail++;
    }
    $("#stat-avail").textContent = String(avail);
    $("#stat-running").textContent = String(running);
    $("#stat-billed").textContent = String(billed);

    $$("#table-status-pills .stat-pill").forEach((btn) => {
      btn.classList.toggle("active-filter", tableStatusFilter === btn.dataset.statusFilter);
    });

    // Section chips
    const secHtml = [
      `<button type="button" class="chip ${tableSectionFilter === "ALL" ? "active" : ""}" data-sec="ALL">All (${allTables.length})</button>`,
      ...(db.table_sections || []).map((s) => {
        const activeCount = (s.table_ids || []).filter((id) => {
          const t = db.tables[id];
          return t && t.status !== "available";
        }).length;
        const badge = activeCount > 0 ? ` • ${activeCount}` : "";
        return `<button type="button" class="chip ${tableSectionFilter === s.id ? "active" : ""}" data-sec="${Billing.escapeHtml(s.id)}">${Billing.escapeHtml(s.name)} (${Billing.escapeHtml(s.range_label)})${badge}</button>`;
      }),
    ].join("");
    $("#section-chips").innerHTML = secHtml;
    $$("#section-chips .chip").forEach((ch) =>
      ch.addEventListener("click", () => {
        tableSectionFilter = ch.dataset.sec;
        renderTablesView();
      })
    );

    const filtered = allTables.filter((t) => {
      if (tableSectionFilter !== "ALL" && t.section !== tableSectionFilter) return false;
      if (tableStatusFilter !== "ALL" && t.status !== tableStatusFilter) return false;
      return true;
    });

    const grid = $("#tables-grid");
    const empty = $("#tables-empty");
    if (!filtered.length) {
      grid.innerHTML = "";
      empty.classList.remove("hidden");
      return;
    }
    empty.classList.add("hidden");

    grid.innerHTML = filtered
      .map((t) => {
        const ord = t.order;
        const st = t.status || "available";
        const badgeLabel = st === "billed" ? "Billed" : st === "running" ? "Running" : "Free";
        const itemCount = ord && Array.isArray(ord.lines)
          ? ord.lines.reduce((s, l) => s + Number(l.quantity || 0), 0)
          : 0;
        const kotCount = ord && Array.isArray(ord.kot_numbers) ? ord.kot_numbers.length : 0;
        const total = ord ? Number(ord.total || 0) : 0;
        const timeStr = ord && ord.created_at ? elapsedLabel(ord.created_at) : "";
        const midText =
          st === "available"
            ? getProfileName(t.menu_profile)
            : `${itemCount} item${itemCount === 1 ? "" : "s"}${kotCount ? ` • ${kotCount} KOT` : ""}`;
        return `
          <button type="button" class="table-card ${st}" data-table-id="${Billing.escapeHtml(t.id)}">
            <div class="tc-top">
              <span class="tc-id">${Billing.escapeHtml(t.label || t.id)}</span>
              <span class="tc-badge">${badgeLabel}</span>
            </div>
            <div class="tc-mid">${Billing.escapeHtml(midText)}</div>
            <div class="tc-bottom">
              <span class="tc-amt">${st === "available" ? "Tap to order" : fmtWhole(total)}</span>
              ${timeStr ? `<span class="tc-time">${Billing.escapeHtml(timeStr)}</span>` : ""}
            </div>
          </button>`;
      })
      .join("");

    $$("#tables-grid .table-card").forEach((card) =>
      card.addEventListener("click", () => openTableSheet(card.dataset.tableId))
    );
  }

  // ---- VIEW 2: PARCELS ----

  function renderParcelsView() {
    const list = $("#parcels-list");
    const empty = $("#parcels-empty");
    const parcels = db.running_parcels || [];
    if (!parcels.length) {
      list.innerHTML = "";
      empty.classList.remove("hidden");
      return;
    }
    empty.classList.add("hidden");

    list.innerHTML = parcels
      .map((p) => {
        const st = p.status === "billed" ? "billed" : "running";
        const itemCount = (p.lines || []).reduce((s, l) => s + Number(l.quantity || 0), 0);
        const kotCount = (p.kot_numbers || []).length;
        const title = `Parcel #${p.token_number || "?"}${p.customer_name ? ` — ${p.customer_name}` : ""}`;
        const sub = `${itemCount} item${itemCount === 1 ? "" : "s"} • ${kotCount} KOT • ${elapsedLabel(p.created_at)}${p.bill_number ? ` • Bill #${p.bill_number}` : ""}`;
        return `
          <div class="parcel-card ${st}" data-parcel-id="${Billing.escapeHtml(p.id)}" role="button" tabindex="0">
            <div>
              <div class="parcel-title">${Billing.escapeHtml(title)}</div>
              <div class="parcel-sub">${Billing.escapeHtml(sub)}</div>
            </div>
            <div class="parcel-right">
              <div class="parcel-amt">${fmtMoney(p.total || 0)}</div>
              <span class="tc-badge" style="background:${st === "billed" ? "#fee2e2;color:#991b1b" : "#ffedd5;color:#9a3412"}">${st === "billed" ? "Billed" : "Running"}</span>
            </div>
          </div>`;
      })
      .join("");

    $$("#parcels-list .parcel-card").forEach((card) =>
      card.addEventListener("click", () => openParcelSheet(card.dataset.parcelId))
    );
  }

  // ---- ORDER SHEET (TABLES & PARCELS) ----

  function hydrateCartFromOrder(order) {
    const cart = {};
    if (order && Array.isArray(order.lines)) {
      for (const l of order.lines) {
        if (Number(l.quantity || 0) <= 0) continue;
        cart[l.item_id] = {
          item_id: l.item_id,
          name: l.name,
          unit_price: Number(l.unit_price || 0),
          quantity: Number(l.quantity || 0),
          tax_exempt: Boolean(l.tax_exempt),
          category_name: l.category_name || "",
          is_custom: Boolean(l.is_custom),
        };
      }
    }
    return cart;
  }

  function openTableSheet(tableId) {
    const table = db.tables[tableId];
    if (!table) return;
    const ord = table.order;
    sheetCtx = {
      mode: "table",
      tableId: table.id,
      parcelId: null,
      profileId: table.menu_profile || "default",
      cart: hydrateCartFromOrder(ord),
      kotSentMap: ord && ord.kot_sent_map ? JSON.parse(JSON.stringify(ord.kot_sent_map)) : {},
      kotNumbers: ord && Array.isArray(ord.kot_numbers) ? [...ord.kot_numbers] : [],
      tokenNumber: ord ? ord.token_number || null : null,
      billNumber: ord ? ord.bill_number || null : null,
      createdAt: ord ? ord.created_at || null : null,
      status: table.status || "available",
      customerName: ord ? ord.customer_name || "" : "",
      customerPhone: ord ? ord.customer_phone || "" : "",
      note: ord ? ord.note || "" : "",
      gstEnabled: ord && ord.gst_enabled != null ? ord.gst_enabled : db.settings.gst_enabled_default !== false,
      discountType: ord ? ord.discount_type || "fixed" : "fixed",
      discountValue: ord ? Number(ord.discount_value || 0) : 0,
      categoryFilter: "ALL",
      search: "",
    };
    showOrderSheet();
  }

  function openParcelSheet(parcelId) {
    const existing = parcelId
      ? (db.running_parcels || []).find((p) => p.id === parcelId)
      : null;
    sheetCtx = {
      mode: "parcel",
      tableId: null,
      parcelId: existing ? existing.id : null,
      profileId: "default",
      cart: hydrateCartFromOrder(existing),
      kotSentMap: existing && existing.kot_sent_map ? JSON.parse(JSON.stringify(existing.kot_sent_map)) : {},
      kotNumbers: existing && Array.isArray(existing.kot_numbers) ? [...existing.kot_numbers] : [],
      tokenNumber: existing ? existing.token_number || null : null,
      billNumber: existing ? existing.bill_number || null : null,
      createdAt: existing ? existing.created_at || null : null,
      status: existing ? existing.status || "running" : "running",
      customerName: existing ? existing.customer_name || "" : "",
      customerPhone: existing ? existing.customer_phone || "" : "",
      note: existing ? existing.note || "" : "",
      gstEnabled: existing && existing.gst_enabled != null ? existing.gst_enabled : db.settings.gst_enabled_default !== false,
      discountType: existing ? existing.discount_type || "fixed" : "fixed",
      discountValue: existing ? Number(existing.discount_value || 0) : 0,
      categoryFilter: "ALL",
      search: "",
    };
    showOrderSheet();
  }

  function showOrderSheet() {
    if (!sheetCtx) return;
    activeModalSource = "sheet";
    $("#menu-search").value = sheetCtx.search || "";
    $("#menu-search-clear").classList.toggle("hidden", !sheetCtx.search);
    $("#sheet-pack-bar").classList.toggle("hidden", sheetCtx.profileId !== "default");
    updateSheetHeader();
    renderSheetMenu();
    updateSheetDock();
    $("#order-sheet").classList.remove("hidden");
  }

  function updateSheetHeader() {
    if (!sheetCtx) return;
    if (sheetCtx.mode === "table") {
      const tbl = db.tables[sheetCtx.tableId];
      $("#order-title").textContent = `Table ${tbl.label || tbl.id}`;
      const stLabel =
        sheetCtx.status === "billed"
          ? `Billed${sheetCtx.billNumber ? ` #${sheetCtx.billNumber}` : ""}`
          : sheetCtx.status === "running"
            ? "Running Order"
            : "Available";
      $("#order-subtitle").textContent = `${stLabel} • ${getProfileName(sheetCtx.profileId)}${sheetCtx.kotNumbers.length ? ` • ${sheetCtx.kotNumbers.length} KOT` : ""}`;
    } else {
      $("#order-title").textContent = sheetCtx.tokenNumber
        ? `Parcel #${sheetCtx.tokenNumber}`
        : "New Parcel Order";
      $("#order-subtitle").textContent =
        sheetCtx.status === "billed"
          ? `Billed${sheetCtx.billNumber ? ` #${sheetCtx.billNumber}` : ""} • Default Menu`
          : `Takeaway • Default Menu${sheetCtx.kotNumbers.length ? ` • ${sheetCtx.kotNumbers.length} KOT` : ""}`;
    }
  }

  function renderCategoryChips(containerEl, ctx, onChange) {
    const cats = getProfileCategories(ctx.profileId);
    const favCount = getProfileItems(ctx.profileId).filter((i) => db.favourites[i.id]).length;
    const html = [
      `<button type="button" class="chip chip-fav ${ctx.categoryFilter === "FAV" ? "active" : ""}" data-cat="FAV">★ Fav${favCount ? ` (${favCount})` : ""}</button>`,
      `<button type="button" class="chip ${ctx.categoryFilter === "ALL" ? "active" : ""}" data-cat="ALL">All</button>`,
      ...cats.map(
        (c) =>
          `<button type="button" class="chip ${ctx.categoryFilter === c.id ? "active" : ""}" data-cat="${Billing.escapeHtml(c.id)}">${Billing.escapeHtml(c.name)}</button>`
      ),
    ].join("");
    containerEl.innerHTML = html;
    Array.from(containerEl.querySelectorAll(".chip")).forEach((ch) =>
      ch.addEventListener("click", () => {
        ctx.categoryFilter = ch.dataset.cat;
        onChange();
      })
    );
  }

  function renderMenuItemsList(containerEl, ctx, onMutate) {
    const q = (ctx.search || "").trim().toLowerCase();
    const profileItems = getProfileItems(ctx.profileId);

    // Include any custom items in cart at top when searching/all
    const customInCart = Object.values(ctx.cart || {}).filter((l) => l.is_custom && l.quantity > 0);

    const filtered = profileItems.filter((item) => {
      if (q) {
        const hay = `${item.name} ${item.category_name || ""} ${item.description || ""}`.toLowerCase();
        return hay.includes(q);
      }
      if (ctx.categoryFilter === "FAV") return Boolean(db.favourites[item.id]);
      if (ctx.categoryFilter !== "ALL") return item.category_id === ctx.categoryFilter;
      return true;
    });

    const cards = [];

    for (const cl of customInCart) {
      const sentQty = (ctx.kotSentMap[cl.item_id] && ctx.kotSentMap[cl.item_id].qty) || 0;
      cards.push(`
        <div class="menu-item-card in-cart" data-iid="${Billing.escapeHtml(cl.item_id)}">
          <div class="mi-left">
            <div class="mi-title-row">
              <span class="mi-name">${Billing.escapeHtml(cl.name)}</span>
            </div>
            <div class="mi-meta">
              <span class="mi-price">${fmtMoney(cl.unit_price)}</span>
              <span class="mi-cat">Custom${cl.tax_exempt ? " • 0% GST" : ""}</span>
              ${sentQty > 0 ? `<span class="mi-kot-tag">KOT: ${sentQty}</span>` : ""}
            </div>
          </div>
          <div class="qty-ctrl">
            <button type="button" class="qty-btn minus" data-act="dec" data-iid="${Billing.escapeHtml(cl.item_id)}" aria-label="Decrease">&minus;</button>
            <span class="qty-val">${cl.quantity}</span>
            <button type="button" class="qty-btn plus" data-act="inc" data-iid="${Billing.escapeHtml(cl.item_id)}" aria-label="Increase">+</button>
          </div>
        </div>`);
    }

    for (const item of filtered) {
      const line = ctx.cart[item.id];
      const qty = line ? Number(line.quantity || 0) : 0;
      const sentQty = (ctx.kotSentMap[item.id] && ctx.kotSentMap[item.id].qty) || 0;
      const isFav = Boolean(db.favourites[item.id]);
      cards.push(`
        <div class="menu-item-card ${qty > 0 ? "in-cart" : ""}" data-iid="${Billing.escapeHtml(item.id)}">
          <div class="mi-left">
            <div class="mi-title-row">
              <button type="button" class="star-btn ${isFav ? "fav" : ""}" data-fav="${Billing.escapeHtml(item.id)}" aria-label="Toggle favourite">${isFav ? "★" : "☆"}</button>
              <span class="mi-name">${Billing.escapeHtml(item.name)}</span>
            </div>
            <div class="mi-meta">
              <span class="mi-price">${fmtMoney(item.price)}</span>
              <span class="mi-cat">${Billing.escapeHtml(item.category_name || "")}${item.tax_exempt ? " • 0% GST" : ""}</span>
              ${sentQty > 0 ? `<span class="mi-kot-tag">KOT: ${sentQty}</span>` : ""}
            </div>
            ${item.description ? `<div class="mi-desc">${Billing.escapeHtml(item.description)}</div>` : ""}
          </div>
          ${
            qty > 0
              ? `<div class="qty-ctrl">
                   <button type="button" class="qty-btn minus" data-act="dec" data-iid="${Billing.escapeHtml(item.id)}" aria-label="Decrease">&minus;</button>
                   <span class="qty-val">${qty}</span>
                   <button type="button" class="qty-btn plus" data-act="inc" data-iid="${Billing.escapeHtml(item.id)}" aria-label="Increase">+</button>
                 </div>`
              : `<button type="button" class="add-btn" data-act="inc" data-iid="${Billing.escapeHtml(item.id)}">+ Add</button>`
          }
        </div>`);
    }

    if (!cards.length) {
      containerEl.innerHTML = `<div class="empty-state"><p>${
        ctx.categoryFilter === "FAV"
          ? "Tap ☆ next to any dish to pin it to Favourites!"
          : "No menu items match your search."
      }</p></div>`;
      return;
    }

    containerEl.innerHTML = cards.join("");

    Array.from(containerEl.querySelectorAll("[data-act]")).forEach((btn) =>
      btn.addEventListener("click", () => {
        const iid = btn.dataset.iid;
        const delta = btn.dataset.act === "inc" ? 1 : -1;
        adjustCartItem(ctx, iid, delta);
        onMutate();
      })
    );

    Array.from(containerEl.querySelectorAll("[data-fav]")).forEach((btn) =>
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const iid = btn.dataset.fav;
        if (db.favourites[iid]) delete db.favourites[iid];
        else db.favourites[iid] = true;
        await persist();
        onMutate();
      })
    );
  }

  function adjustCartItem(ctx, itemId, delta) {
    const existing = ctx.cart[itemId];
    if (existing) {
      const next = Math.max(0, Number(existing.quantity || 0) + delta);
      if (next <= 0) delete ctx.cart[itemId];
      else existing.quantity = next;
      return;
    }
    if (delta <= 0) return;
    const item = getItemById(itemId);
    if (!item) return;
    ctx.cart[item.id] = {
      item_id: item.id,
      name: item.name,
      unit_price: Number(item.price || 0),
      quantity: delta,
      tax_exempt: Boolean(item.tax_exempt),
      category_name: item.category_name || "",
      is_custom: false,
    };
  }

  function renderSheetMenu() {
    if (!sheetCtx) return;
    renderCategoryChips($("#category-chips"), sheetCtx, () => renderSheetMenu());
    renderMenuItemsList($("#menu-items-inner"), sheetCtx, () => {
      renderSheetMenu();
      updateSheetDock();
    });
  }

  function updateSheetDock() {
    if (!sheetCtx) return;
    const tot = computeCtxTotals(sheetCtx);
    const pendingChanges = Billing.computeKotChanges(tot.lines, sheetCtx.kotSentMap);
    $("#cart-item-count").textContent = `${tot.total_qty} item${tot.total_qty === 1 ? "" : "s"}`;
    $("#cart-total-preview").textContent = fmtMoney(tot.total);
    const kotBtn = $("#dock-kot-btn");
    kotBtn.textContent = pendingChanges.length > 0 ? `Send KOT (${pendingChanges.length})` : "Send KOT";
  }

  // Persist current sheetCtx as a running/billed order on Table or Parcel
  async function saveSheetOrderToDb(targetStatus) {
    if (!sheetCtx) return null;
    const tot = computeCtxTotals(sheetCtx);
    const hasItems = tot.lines.length > 0;
    const hasKotSent = Object.keys(sheetCtx.kotSentMap || {}).length > 0;

    if (!hasItems && !hasKotSent) {
      // Nothing in order -> free table or don't create empty parcel
      if (sheetCtx.mode === "table") {
        const tbl = db.tables[sheetCtx.tableId];
        tbl.status = "available";
        tbl.order = null;
        await persist();
      } else if (sheetCtx.parcelId) {
        db.running_parcels = db.running_parcels.filter((p) => p.id !== sheetCtx.parcelId);
        await persist();
      }
      return null;
    }

    if (!sheetCtx.createdAt) sheetCtx.createdAt = Storage.nowIsoLocal();
    if (!sheetCtx.tokenNumber) sheetCtx.tokenNumber = Storage.allocateTokenNumber(db);

    const status = targetStatus || (sheetCtx.status === "billed" ? "billed" : "running");
    sheetCtx.status = status;

    const orderObj = {
      id: sheetCtx.mode === "parcel" ? sheetCtx.parcelId || uid("prc") : `ord_${sheetCtx.tableId}`,
      order_type: sheetCtx.mode === "table" ? "Dine-In" : "Parcel",
      table_id: sheetCtx.mode === "table" ? sheetCtx.tableId : "",
      table_label: sheetCtx.mode === "table" ? sheetCtx.tableId : `Parcel #${sheetCtx.tokenNumber}`,
      menu_profile: sheetCtx.profileId,
      status,
      token_number: sheetCtx.tokenNumber,
      bill_number: sheetCtx.billNumber || null,
      kot_numbers: [...sheetCtx.kotNumbers],
      kot_sent_map: JSON.parse(JSON.stringify(sheetCtx.kotSentMap)),
      customer_name: sheetCtx.customerName || "",
      customer_phone: sheetCtx.customerPhone || "",
      note: sheetCtx.note || "",
      gst_enabled: sheetCtx.gstEnabled !== false,
      discount_type: tot.discount_type,
      discount_value: tot.discount_value,
      discount_amount: tot.discount_amount,
      discount_label: tot.discount_label,
      lines: tot.lines.map((l) => ({
        ...l,
        is_custom: Boolean(sheetCtx.cart[l.item_id] && sheetCtx.cart[l.item_id].is_custom),
      })),
      subtotal: tot.subtotal,
      tax_rate: tot.tax_rate,
      cgst_rate: tot.cgst_rate,
      sgst_rate: tot.sgst_rate,
      cgst_amount: tot.cgst_amount,
      sgst_amount: tot.sgst_amount,
      tax_amount: tot.tax_amount,
      round_off: tot.round_off,
      total: tot.total,
      created_at: sheetCtx.createdAt,
      updated_at: Storage.nowIsoLocal(),
    };

    if (sheetCtx.mode === "table") {
      const tbl = db.tables[sheetCtx.tableId];
      tbl.status = status;
      tbl.order = orderObj;
    } else {
      sheetCtx.parcelId = orderObj.id;
      const idx = db.running_parcels.findIndex((p) => p.id === orderObj.id);
      if (idx >= 0) db.running_parcels[idx] = orderObj;
      else db.running_parcels.unshift(orderObj);
    }

    await persist();
    updateSheetHeader();
    updateHeaderAndBadges();
    return orderObj;
  }

  async function closeOrderSheetWithAutoSave() {
    if (sheetCtx) {
      const lines = cartLinesArray(sheetCtx);
      const hadExisting =
        sheetCtx.mode === "table"
          ? Boolean(db.tables[sheetCtx.tableId] && db.tables[sheetCtx.tableId].order)
          : Boolean(sheetCtx.parcelId);
      if (lines.length > 0 || hadExisting) {
        await saveSheetOrderToDb();
        if (lines.length > 0 && !hadExisting) {
          toast(
            sheetCtx.mode === "table"
              ? `Saved draft on Table ${sheetCtx.tableId}`
              : `Saved Parcel #${sheetCtx.tokenNumber}`
          );
        }
      }
    }
    $("#order-sheet").classList.add("hidden");
    sheetCtx = null;
    if (activeView === "tables") renderTablesView();
    if (activeView === "parcels") renderParcelsView();
    updateHeaderAndBadges();
  }

  // ---- VIEW 3: QUICK BILLING ----

  function renderQuickBillView() {
    if (!qbCtx) initQuickBillCtx();
    activeModalSource = "quickbill";

    $$("#qb-order-type-row .seg-btn").forEach((b) =>
      b.classList.toggle("active", b.dataset.otype === qbCtx.orderType)
    );

    const sel = $("#qb-profile-select");
    sel.innerHTML = (db.menu_cards || [])
      .map(
        (c) =>
          `<option value="${Billing.escapeHtml(c.id)}" ${c.id === qbCtx.profileId ? "selected" : ""}>${Billing.escapeHtml(c.name)}</option>`
      )
      .join("");

    $("#qb-search").value = qbCtx.search || "";
    $("#qb-search-clear").classList.toggle("hidden", !qbCtx.search);
    $("#qb-pack-bar").classList.toggle("hidden", qbCtx.profileId !== "default");

    renderCategoryChips($("#qb-category-chips"), qbCtx, () => renderQuickBillView());
    renderMenuItemsList($("#qb-menu-list"), qbCtx, () => {
      renderQuickBillView();
      updateHeaderAndBadges();
    });

    const tot = computeCtxTotals(qbCtx);
    const dock = $("#qb-dock");
    dock.classList.toggle("hidden", tot.total_qty === 0);
    $("#qb-count").textContent = `${tot.total_qty} item${tot.total_qty === 1 ? "" : "s"}`;
    $("#qb-total").textContent = fmtMoney(tot.total);
    updateHeaderAndBadges();
  }

  // ---- CART REVIEW & CHECKOUT DRAWER (Shared by Sheet & Quick Bill) ----

  function openCartDrawer(source) {
    activeModalSource = source || activeModalSource;
    const ctx = getCtx(activeModalSource);
    if (!ctx) return;
    $("#drawer-error").classList.add("hidden");

    if (ctx.mode === "table") {
      $("#drawer-title").textContent = `Table ${ctx.tableId} — Order`;
    } else if (ctx.mode === "parcel") {
      $("#drawer-title").textContent = ctx.tokenNumber ? `Parcel #${ctx.tokenNumber}` : "New Parcel";
    } else {
      $("#drawer-title").textContent = `Quick Bill (${ctx.orderType})`;
    }

    $("#drw-gst-pct-label").textContent = String(db.settings.default_tax_rate != null ? db.settings.default_tax_rate : 5);
    $("#order-gst-toggle").checked = ctx.gstEnabled !== false;
    $("#order-disc-type").value = ctx.discountType || "fixed";
    $("#order-disc-value").value = ctx.discountValue > 0 ? String(ctx.discountValue) : "";
    $("#order-customer-name").value = ctx.customerName || "";
    $("#order-customer-phone").value = ctx.customerPhone || "";
    $("#order-note").value = ctx.note || "";

    // Provisional Print Bill makes sense on Table / Parcel; on Quick Bill hide provisional or keep it as preview
    $("#drw-print-bill-btn").textContent = ctx.mode === "quickbill" ? "Preview Bill" : "Print Bill";

    renderCartDrawerBody();
    openModal("cart-drawer");
  }

  function renderCartDrawerBody() {
    const ctx = getCtx(activeModalSource);
    if (!ctx) return;
    const tot = computeCtxTotals(ctx);
    const linesWrap = $("#drawer-lines");

    if (!tot.lines.length) {
      linesWrap.innerHTML = `<div class="muted" style="text-align:center; padding:12px;">No items in cart yet.</div>`;
    } else {
      linesWrap.innerHTML = tot.lines
        .map((l) => {
          const sentQty = (ctx.kotSentMap[l.item_id] && ctx.kotSentMap[l.item_id].qty) || 0;
          const diff = l.quantity - sentQty;
          const kotBadge =
            sentQty > 0
              ? diff > 0
                ? ` • KOT ${sentQty} (+${diff} new)`
                : diff < 0
                  ? ` • KOT ${sentQty} (${diff})`
                  : ` • KOT sent`
              : "";
          return `
            <div class="dline">
              <div class="dline-info">
                <div class="dline-name">${Billing.escapeHtml(l.name)}</div>
                <div class="dline-sub">${fmtMoney(l.unit_price)} &times; ${l.quantity} = <strong>${fmtMoney(l.line_total)}</strong>${l.tax_exempt ? " (0% GST)" : ""}${kotBadge}</div>
              </div>
              <div class="qty-ctrl">
                <button type="button" class="qty-btn minus" data-dact="dec" data-iid="${Billing.escapeHtml(l.item_id)}">&minus;</button>
                <span class="qty-val">${l.quantity}</span>
                <button type="button" class="qty-btn plus" data-dact="inc" data-iid="${Billing.escapeHtml(l.item_id)}">+</button>
              </div>
            </div>`;
        })
        .join("");

      $$("#drawer-lines [data-dact]").forEach((btn) =>
        btn.addEventListener("click", () => {
          adjustCartItem(ctx, btn.dataset.iid, btn.dataset.dact === "inc" ? 1 : -1);
          renderCartDrawerBody();
          if (activeModalSource === "sheet") {
            renderSheetMenu();
            updateSheetDock();
          } else {
            renderQuickBillView();
          }
        })
      );
    }

    $("#drw-subtotal").textContent = fmtMoney(tot.subtotal);
    const hasDisc = tot.discount_amount > 0;
    $("#drw-disc-row").classList.toggle("hidden", !hasDisc);
    if (hasDisc) {
      $("#drw-disc-label").textContent = tot.discount_label || "Discount";
      $("#drw-disc-amt").textContent = `-${fmtMoney(tot.discount_amount)}`;
    }
    $("#drw-tax-rate").textContent = String(tot.tax_rate);
    $("#drw-tax").textContent = fmtMoney(tot.tax_amount);
    const ro = tot.round_off;
    $("#drw-roundoff").textContent = `${ro >= 0 ? "+" : ""}${ro.toFixed(2)}`;
    $("#drw-total").textContent = fmtMoney(tot.total);
  }

  function syncDrawerInputsToCtx() {
    const ctx = getCtx(activeModalSource);
    if (!ctx) return;
    ctx.gstEnabled = $("#order-gst-toggle").checked;
    ctx.discountType = $("#order-disc-type").value === "percent" ? "percent" : "fixed";
    const dv = Number($("#order-disc-value").value || 0);
    ctx.discountValue = Number.isFinite(dv) && dv >= 0 ? dv : 0;
    ctx.customerName = $("#order-customer-name").value.trim();
    ctx.customerPhone = $("#order-customer-phone").value.trim();
    ctx.note = $("#order-note").value.trim();
  }

  // ---- KOT ENGINE ----

  async function sendKot(source, forceFullReprint) {
    activeModalSource = source || activeModalSource;
    const ctx = getCtx(activeModalSource);
    if (!ctx) return;
    if (!$("#cart-drawer").classList.contains("hidden")) {
      syncDrawerInputsToCtx();
    }

    const tot = computeCtxTotals(ctx);
    const hadSent = Object.keys(ctx.kotSentMap || {}).length > 0;
    if (!tot.lines.length && !hadSent) {
      toast("Add at least one item before sending KOT.");
      return;
    }

    let changes = [];
    let isReprint = Boolean(forceFullReprint);
    if (isReprint) {
      if (!tot.lines.length) {
        toast("No items to reprint.");
        return;
      }
      changes = tot.lines.map((l) => ({
        item_id: l.item_id,
        name: l.name,
        prev_qty: 0,
        new_qty: l.quantity,
        delta: l.quantity,
        action: "ITEM",
      }));
    } else {
      changes = Billing.computeKotChanges(tot.lines, ctx.kotSentMap);
      if (!changes.length) {
        toast("No new or changed items since last KOT. Use More → Reprint Full KOT to reprint.");
        return;
      }
    }

    const isUpdate = !isReprint && ctx.kotNumbers.length > 0;
    const kotNum = isReprint && ctx.kotNumbers.length
      ? ctx.kotNumbers[ctx.kotNumbers.length - 1]
      : Storage.allocateKotNumber(db);

    if (!ctx.tokenNumber) ctx.tokenNumber = Storage.allocateTokenNumber(db);
    if (!ctx.createdAt) ctx.createdAt = Storage.nowIsoLocal();

    if (!isReprint) {
      ctx.kotNumbers.push(kotNum);
      ctx.kotSentMap = Billing.buildKotSentMap(tot.lines);
    }

    const tableLabel =
      ctx.mode === "table"
        ? `Table ${ctx.tableId}`
        : ctx.mode === "parcel"
          ? `PARCEL #${ctx.tokenNumber}`
          : `${(ctx.orderType || "PARCEL").toUpperCase()} #${ctx.tokenNumber}`;

    const kotRecord = {
      id: uid("kot"),
      kot_number: kotNum,
      token_number: ctx.tokenNumber,
      order_type: ctx.mode === "table" ? "Dine-In" : ctx.mode === "parcel" ? "Parcel" : ctx.orderType,
      table_id: ctx.mode === "table" ? ctx.tableId : "",
      table_label: tableLabel,
      customer_name: ctx.customerName || "",
      note: ctx.note || "",
      is_update: isUpdate,
      is_reprint: isReprint,
      changes,
      created_at: Storage.nowIsoLocal(),
      restaurant_name: db.settings.restaurant_name,
    };

    if (!isReprint) {
      db.kots.push(kotRecord);
    }

    if (ctx.mode === "table" || ctx.mode === "parcel") {
      await saveSheetOrderToDb(ctx.status === "billed" ? "billed" : "running");
      renderSheetMenu();
      updateSheetDock();
    } else {
      await persist();
      renderQuickBillView();
    }

    closeModal("cart-drawer");
    closeModal("more-modal");
    toast(isReprint ? `Reprint KOT #${kotNum} ready` : `KOT #${kotNum} created!`);
    if (db.settings.auto_open_receipt !== false) {
      showReceiptModal("kot", `KOT #${kotNum}`, kotRecord);
    }
  }

  // ---- PROVISIONAL BILL & SETTLEMENT ----

  function buildBillObject(ctx, opts) {
    const o = opts || {};
    const tot = computeCtxTotals(ctx);
    const s = db.settings;
    return {
      id: uid("bill"),
      bill_number: o.billNumber,
      token_number: ctx.tokenNumber || "",
      order_type:
        ctx.mode === "table"
          ? "Dine-In"
          : ctx.mode === "parcel"
            ? "Parcel"
            : ctx.orderType || "Parcel",
      table_id: ctx.mode === "table" ? ctx.tableId : "",
      table_label: ctx.mode === "table" ? ctx.tableId : "",
      menu_profile: ctx.profileId || "default",
      kot_numbers: [...(ctx.kotNumbers || [])],
      restaurant_name: s.restaurant_name,
      address_line1: s.address_line1,
      address_line2: s.address_line2,
      phone: s.phone,
      gstin: s.gstin,
      cashier_name: s.cashier_name || "biller",
      currency: s.currency || "₹",
      customer_name: ctx.customerName || "",
      customer_phone: ctx.customerPhone || "",
      note: ctx.note || "",
      lines: tot.lines,
      subtotal: tot.subtotal,
      raw_taxable_subtotal: tot.raw_taxable_subtotal,
      non_gst_subtotal: tot.non_gst_subtotal,
      discount_type: tot.discount_type,
      discount_value: tot.discount_value,
      discount_amount: tot.discount_amount,
      discount_label: tot.discount_label,
      net_subtotal: tot.net_subtotal,
      tax_rate: tot.tax_rate,
      cgst_rate: tot.cgst_rate,
      sgst_rate: tot.sgst_rate,
      cgst_amount: tot.cgst_amount,
      sgst_amount: tot.sgst_amount,
      tax_amount: tot.tax_amount,
      round_off: tot.round_off,
      total: tot.total,
      is_provisional: Boolean(o.isProvisional),
      payment_method: o.paymentMethod || "",
      cash_received: o.cashReceived || 0,
      change_due: o.changeDue || 0,
      split_payments: o.splitPayments || null,
      is_canceled: false,
      created_at: Storage.nowIsoLocal(),
    };
  }

  async function printProvisionalBill(source) {
    activeModalSource = source || activeModalSource;
    const ctx = getCtx(activeModalSource);
    if (!ctx) return;
    if (!$("#cart-drawer").classList.contains("hidden")) {
      syncDrawerInputsToCtx();
    }
    const tot = computeCtxTotals(ctx);
    if (!tot.lines.length) {
      toast("Add at least one item before printing bill.");
      return;
    }

    if (!ctx.tokenNumber) ctx.tokenNumber = Storage.allocateTokenNumber(db);
    if (!ctx.billNumber && ctx.mode !== "quickbill") {
      ctx.billNumber = Storage.allocateBillNumber(db);
    }

    const billObj = buildBillObject(ctx, {
      billNumber: ctx.billNumber || "PREVIEW",
      isProvisional: true,
    });

    if (ctx.mode === "table" || ctx.mode === "parcel") {
      await saveSheetOrderToDb("billed");
      toast(`Bill #${ctx.billNumber} generated — marked as Billed`);
    }

    closeModal("cart-drawer");
    showReceiptModal("bill", `Bill #${billObj.bill_number}`, billObj);
  }

  function openSettleModal(source) {
    activeModalSource = source || activeModalSource;
    const ctx = getCtx(activeModalSource);
    if (!ctx) return;
    if (!$("#cart-drawer").classList.contains("hidden")) {
      syncDrawerInputsToCtx();
    }
    const tot = computeCtxTotals(ctx);
    if (!tot.lines.length) {
      toast("Add at least one item before settling.");
      return;
    }

    closeModal("cart-drawer");
    closeModal("more-modal");

    settlePayMethod = "Cash";
    $("#settle-modal-title").textContent =
      ctx.mode === "table"
        ? `Settle Table ${ctx.tableId}`
        : ctx.mode === "parcel"
          ? `Settle Parcel${ctx.tokenNumber ? ` #${ctx.tokenNumber}` : ""}`
          : `Settle Quick Bill (${ctx.orderType})`;
    $("#settle-total-display").textContent = fmtMoney(tot.total);
    $("#settle-cash-received").value = "";
    $("#cash-change-banner").classList.add("hidden");
    $("#split-cash").value = String(tot.total);
    $("#split-upi").value = "0";
    $("#split-card").value = "0";
    $("#settle-error").classList.add("hidden");

    updateSettlePayUI(tot.total);
    openModal("settle-modal");
  }

  function updateSettlePayUI(grandTotal) {
    $$("#pay-methods .pay-btn").forEach((b) =>
      b.classList.toggle("active", b.dataset.method === settlePayMethod)
    );
    $("#cash-panel").classList.toggle("hidden", settlePayMethod !== "Cash");
    $("#split-panel").classList.toggle("hidden", settlePayMethod !== "Split");
    if (settlePayMethod === "Cash") updateCashChangePreview(grandTotal);
    if (settlePayMethod === "Split") updateSplitPreview(grandTotal);
  }

  function updateCashChangePreview(grandTotal) {
    const raw = $("#settle-cash-received").value.trim();
    const banner = $("#cash-change-banner");
    if (raw === "") {
      banner.classList.add("hidden");
      return;
    }
    const recv = Number(raw);
    if (!Number.isFinite(recv)) {
      banner.classList.add("hidden");
      return;
    }
    const change = Billing.round2(recv - grandTotal);
    banner.classList.remove("hidden");
    if (change >= 0) {
      banner.style.background = "#eff6ff";
      banner.style.color = "#1e40af";
      $("#cash-change-amt").textContent = fmtMoney(change);
    } else {
      banner.style.background = "#fef2f2";
      banner.style.color = "#991b1b";
      $("#cash-change-amt").textContent = `Short by ${fmtMoney(Math.abs(change))}`;
    }
  }

  function updateSplitPreview(grandTotal) {
    const c = Math.max(0, Number($("#split-cash").value || 0));
    const u = Math.max(0, Number($("#split-upi").value || 0));
    const k = Math.max(0, Number($("#split-card").value || 0));
    const sum = Billing.round2(c + u + k);
    const rem = Billing.round2(grandTotal - sum);
    const el = $("#split-status");
    if (Math.abs(rem) < 0.01) {
      el.className = "split-status ok";
      el.textContent = `Matched! Total ${fmtMoney(sum)}`;
    } else if (rem > 0) {
      el.className = "split-status bad";
      el.textContent = `Remaining: ${fmtMoney(rem)}`;
    } else {
      el.className = "split-status bad";
      el.textContent = `Excess by ${fmtMoney(Math.abs(rem))}`;
    }
  }

  async function confirmSettle() {
    const ctx = getCtx(activeModalSource);
    if (!ctx) return;
    const tot = computeCtxTotals(ctx);
    if (!tot.lines.length) return;

    const errEl = $("#settle-error");
    errEl.classList.add("hidden");

    let cashReceived = 0;
    let changeDue = 0;
    let splitPayments = null;

    if (settlePayMethod === "Cash") {
      const raw = $("#settle-cash-received").value.trim();
      if (raw !== "") {
        cashReceived = Number(raw);
        if (!Number.isFinite(cashReceived) || cashReceived < tot.total) {
          errEl.textContent = `Cash received must be at least ${fmtMoney(tot.total)}.`;
          errEl.classList.remove("hidden");
          return;
        }
        changeDue = Billing.round2(cashReceived - tot.total);
      }
    } else if (settlePayMethod === "Split") {
      const c = Billing.round2(Math.max(0, Number($("#split-cash").value || 0)));
      const u = Billing.round2(Math.max(0, Number($("#split-upi").value || 0)));
      const k = Billing.round2(Math.max(0, Number($("#split-card").value || 0)));
      const sum = Billing.round2(c + u + k);
      if (Math.abs(sum - tot.total) >= 0.01) {
        errEl.textContent = `Split total (${fmtMoney(sum)}) must match ${fmtMoney(tot.total)}.`;
        errEl.classList.remove("hidden");
        return;
      }
      splitPayments = { Cash: c, UPI: u, Card: k };
    }

    if (!ctx.tokenNumber) ctx.tokenNumber = Storage.allocateTokenNumber(db);
    const billNum = ctx.billNumber || Storage.allocateBillNumber(db);

    const billObj = buildBillObject(ctx, {
      billNumber: billNum,
      isProvisional: false,
      paymentMethod: settlePayMethod,
      cashReceived,
      changeDue,
      splitPayments,
    });

    db.bills.push(billObj);

    // Clear active order / free table
    if (ctx.mode === "table") {
      const tbl = db.tables[ctx.tableId];
      tbl.status = "available";
      tbl.order = null;
      $("#order-sheet").classList.add("hidden");
      sheetCtx = null;
    } else if (ctx.mode === "parcel") {
      if (ctx.parcelId) {
        db.running_parcels = db.running_parcels.filter((p) => p.id !== ctx.parcelId);
      }
      $("#order-sheet").classList.add("hidden");
      sheetCtx = null;
    } else {
      initQuickBillCtx();
    }

    await persist();
    closeModal("settle-modal");

    if (activeView === "tables") renderTablesView();
    if (activeView === "parcels") renderParcelsView();
    if (activeView === "quickbill") renderQuickBillView();
    if (activeView === "today") renderTodayView();
    updateHeaderAndBadges();

    toast(`Bill #${billObj.bill_number} settled via ${billObj.payment_method}!`);
    if (db.settings.auto_open_receipt !== false) {
      showReceiptModal("bill", `Paid Bill #${billObj.bill_number}`, billObj);
    }
  }

  // ---- TABLE SHIFT & CLEAR ORDER ----

  function openMoreModal() {
    if (!sheetCtx) return;
    $("#more-title").textContent =
      sheetCtx.mode === "table" ? `Table ${sheetCtx.tableId} Actions` : "Parcel Actions";
    $("#action-transfer-btn").classList.toggle("hidden", sheetCtx.mode !== "table");
    openModal("more-modal");
  }

  function openTransferModal() {
    if (!sheetCtx || sheetCtx.mode !== "table") return;
    closeModal("more-modal");
    const srcTbl = db.tables[sheetCtx.tableId];
    const avail = getOrderedTables().filter(
      (t) => t.status === "available" && t.id !== sheetCtx.tableId
    );
    $("#transfer-desc").textContent = `Move Table ${sheetCtx.tableId} (${getProfileName(srcTbl.menu_profile)}) to an available table:`;
    const grid = $("#transfer-targets");
    if (!avail.length) {
      grid.innerHTML = `<p class="muted" style="grid-column:1/-1;">No available tables right now.</p>`;
    } else {
      grid.innerHTML = avail
        .map(
          (t) =>
            `<button type="button" class="transfer-btn" data-dst="${Billing.escapeHtml(t.id)}">${Billing.escapeHtml(t.label)}</button>`
        )
        .join("");
      $$("#transfer-targets .transfer-btn").forEach((b) =>
        b.addEventListener("click", async () => {
          const dstId = b.dataset.dst;
          const dstTbl = db.tables[dstId];
          if (!dstTbl || dstTbl.status !== "available") return;
          // Persist latest cart first
          const savedOrder = await saveSheetOrderToDb();
          if (!savedOrder) {
            toast("No items on this table to shift.");
            closeModal("transfer-modal");
            return;
          }
          savedOrder.id = `ord_${dstId}`;
          savedOrder.table_id = dstId;
          savedOrder.table_label = dstId;
          dstTbl.status = savedOrder.status;
          dstTbl.order = savedOrder;

          srcTbl.status = "available";
          srcTbl.order = null;
          await persist();

          closeModal("transfer-modal");
          $("#order-sheet").classList.add("hidden");
          sheetCtx = null;
          renderTablesView();
          updateHeaderAndBadges();
          toast(`Order shifted from ${srcTbl.id} to ${dstId}!`);
        })
      );
    }
    openModal("transfer-modal");
  }

  async function clearSheetOrder() {
    if (!sheetCtx) return;
    const label = sheetCtx.mode === "table" ? `Table ${sheetCtx.tableId}` : "this parcel";
    if (!window.confirm(`Clear and cancel order for ${label}?`)) return;
    closeModal("more-modal");

    if (sheetCtx.mode === "table") {
      db.tables[sheetCtx.tableId].status = "available";
      db.tables[sheetCtx.tableId].order = null;
    } else if (sheetCtx.parcelId) {
      db.running_parcels = db.running_parcels.filter((p) => p.id !== sheetCtx.parcelId);
    }
    await persist();
    $("#order-sheet").classList.add("hidden");
    sheetCtx = null;
    if (activeView === "tables") renderTablesView();
    if (activeView === "parcels") renderParcelsView();
    updateHeaderAndBadges();
    toast("Order cleared.");
  }

  // ---- CUSTOM ITEM MODAL ----

  function openCustomItemModal(source) {
    activeModalSource = source || activeModalSource;
    $("#ci-name").value = "";
    $("#ci-price").value = "";
    $("#ci-qty").value = "1";
    $("#ci-tax-exempt").checked = false;
    openModal("custom-item-modal");
    setTimeout(() => $("#ci-name").focus(), 60);
  }

  function handleCustomItemSubmit(e) {
    e.preventDefault();
    const ctx = getCtx(activeModalSource);
    if (!ctx) return;
    const name = $("#ci-name").value.trim();
    const price = Billing.round2(Number($("#ci-price").value || 0));
    const qty = Math.max(1, Math.floor(Number($("#ci-qty").value || 1)));
    const exempt = $("#ci-tax-exempt").checked;
    if (!name) return;

    const cid = uid("cust");
    ctx.cart[cid] = {
      item_id: cid,
      name,
      unit_price: Math.max(0, price),
      quantity: qty,
      tax_exempt: exempt,
      category_name: "Custom",
      is_custom: true,
    };

    closeModal("custom-item-modal");
    if (activeModalSource === "sheet") {
      renderSheetMenu();
      updateSheetDock();
    } else {
      renderQuickBillView();
    }
    toast(`Added ${name} (${fmtMoney(price)})`);
  }

  // ---- RECEIPT / KOT PRINT MODAL ----

  function showReceiptModal(type, title, payload) {
    lastReceipt = { type, title, payload };
    const paper = $("#receipt-paper");
    const is80 = db.settings.paper_width === "80mm";
    paper.classList.toggle("paper-80mm", is80);
    $("#receipt-modal-title").textContent = title || (type === "bill" ? "Bill Receipt" : "KOT Slip");
    paper.innerHTML =
      type === "bill" ? Billing.renderBillHtml(payload) : Billing.renderKotHtml(payload);

    const mode = db.settings.print_mode || "browser";
    const primaryBtn = $("#receipt-primary-print-btn");
    if (mode === "ble") {
      primaryBtn.textContent = Printer.getBleStatus().connected
        ? "Print on Bluetooth Printer"
        : "Connect & Print (BLE)";
    } else if (mode === "rawbt") {
      primaryBtn.textContent = "Print via RawBT";
    } else {
      primaryBtn.textContent = `Print on Phone (${db.settings.paper_width || "58mm"})`;
    }
    openModal("receipt-modal");
  }

  async function executePrimaryPrint() {
    if (!lastReceipt) return;
    const mode = db.settings.print_mode || "browser";
    const pw = db.settings.paper_width || "58mm";
    try {
      if (mode === "ble") {
        await Printer.printViaBle(lastReceipt.type, lastReceipt.payload, pw);
        toast("Sent to Bluetooth thermal printer!");
      } else if (mode === "rawbt") {
        Printer.printViaRawBT(lastReceipt.type, lastReceipt.payload, pw);
        toast("Sent to RawBT print app!");
      } else {
        Printer.printViaBrowser(pw);
      }
    } catch (err) {
      toast(err.message || "Print failed.", 3200);
    }
  }

  // ---- VIEW 4: TODAY & SETUP ----

  function renderTodayView() {
    const today = Storage.todayDateStr();
    $("#today-date-badge").textContent = today;

    const todayBills = (db.bills || [])
      .filter((b) => String(b.created_at || "").startsWith(today))
      .slice()
      .reverse();

    let totalSales = 0;
    let activeCount = 0;
    let cashTotal = 0;
    let upiTotal = 0;
    let cardTotal = 0;

    for (const b of todayBills) {
      if (b.is_canceled) continue;
      activeCount++;
      const amt = Number(b.total || 0);
      totalSales = Billing.round2(totalSales + amt);
      if (b.payment_method === "Cash") cashTotal = Billing.round2(cashTotal + amt);
      else if (b.payment_method === "UPI") upiTotal = Billing.round2(upiTotal + amt);
      else if (b.payment_method === "Card") cardTotal = Billing.round2(cardTotal + amt);
      else if (b.payment_method === "Split" && b.split_payments) {
        cashTotal = Billing.round2(cashTotal + Number(b.split_payments.Cash || 0));
        upiTotal = Billing.round2(upiTotal + Number(b.split_payments.UPI || 0));
        cardTotal = Billing.round2(cardTotal + Number(b.split_payments.Card || 0));
      }
    }

    $("#sum-sales").textContent = fmtWhole(totalSales);
    $("#sum-bills").textContent = String(activeCount);
    $("#sum-cash").textContent = fmtWhole(cashTotal);
    $("#sum-upi").textContent = fmtWhole(upiTotal);
    $("#sum-card").textContent = fmtWhole(cardTotal);

    const billsWrap = $("#today-bills-list");
    const emptyEl = $("#today-bills-empty");
    if (!todayBills.length) {
      billsWrap.innerHTML = "";
      emptyEl.classList.remove("hidden");
    } else {
      emptyEl.classList.add("hidden");
      billsWrap.innerHTML = todayBills
        .slice(0, 40)
        .map((b) => {
          const { t } = Billing.fmtDateTime(b.created_at);
          const where =
            b.order_type === "Dine-In" && b.table_label
              ? `Table ${b.table_label}`
              : `${b.order_type}${b.token_number ? ` #${b.token_number}` : ""}`;
          return `
            <div class="bill-row-card ${b.is_canceled ? "canceled" : ""}">
              <div class="bill-row-left">
                <div class="bill-row-title">Bill #${Billing.escapeHtml(b.bill_number)} &bull; ${Billing.escapeHtml(where)}${b.is_canceled ? " (VOID)" : ""}</div>
                <div class="bill-row-sub">${Billing.escapeHtml(t)} &bull; ${Billing.escapeHtml(b.payment_method || "Paid")} &bull; ${(b.lines || []).length} items</div>
              </div>
              <div class="bill-row-right">
                <span class="bill-row-amt">${fmtWhole(b.total)}</span>
                <button type="button" class="btn btn-outline btn-xs" data-reprint-bill="${Billing.escapeHtml(b.id)}">Print</button>
                ${
                  !b.is_canceled
                    ? `<button type="button" class="btn btn-danger-outline btn-xs" data-void-bill="${Billing.escapeHtml(b.id)}">Void</button>`
                    : ""
                }
              </div>
            </div>`;
        })
        .join("");

      $$("[data-reprint-bill]").forEach((btn) =>
        btn.addEventListener("click", () => {
          const b = db.bills.find((x) => x.id === btn.dataset.reprintBill);
          if (b) showReceiptModal("bill", `Reprint Bill #${b.bill_number}`, b);
        })
      );

      $$("[data-void-bill]").forEach((btn) =>
        btn.addEventListener("click", async () => {
          const b = db.bills.find((x) => x.id === btn.dataset.voidBill);
          if (!b) return;
          if (!window.confirm(`Cancel / Void Bill #${b.bill_number} (${fmtMoney(b.total)})?`)) return;
          b.is_canceled = true;
          b.canceled_at = Storage.nowIsoLocal();
          await persist();
          renderTodayView();
          toast(`Bill #${b.bill_number} voided.`);
        })
      );
    }

    // Printer controls
    $("#set-paper-width").value = db.settings.paper_width || "58mm";
    $("#set-print-mode").value = db.settings.print_mode || "browser";
    $("#set-auto-preview").checked = db.settings.auto_open_receipt !== false;
    updateBleStatusUI();

    // Profile info
    const s = db.settings;
    $("#prof-name").textContent = s.restaurant_name || "Happi Family Dhaba";
    $("#prof-tax").textContent = `${s.default_tax_rate}% (${s.gst_enabled_default !== false ? "ON by default" : "OFF by default"})`;
    $("#prof-cashier").textContent = s.cashier_name || "biller";
    const c = Storage.syncDailyCounters(db);
    $("#prof-counters").textContent = `#${c.next_bill_number} / #${c.next_token_number} / #${c.next_kot_number}`;

    // Storage & PWA status
    $("#storage-engine-label").textContent = Storage.getBackendLabel();
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone === true ||
      document.body.dataset.standaloneFile === "true";
    $("#pwa-status-label").textContent = isStandalone ? "Installed • 100% Offline" : "On-Device Storage Ready";
  }

  function updateBleStatusUI() {
    const st = Printer.getBleStatus();
    const lbl = $("#ble-status-label");
    const btn = $("#ble-connect-btn");
    if (!st.supported) {
      lbl.textContent = "Use Phone Print / RawBT";
      btn.textContent = "BLE Unsupported";
      btn.disabled = true;
    } else if (st.connected) {
      lbl.textContent = `Connected: ${st.name}`;
      btn.textContent = "Disconnect BLE";
      btn.disabled = false;
    } else {
      lbl.textContent = "Not Connected";
      btn.textContent = "Connect BLE";
      btn.disabled = false;
    }
    updateHeaderAndBadges();
  }

  function openProfileModal() {
    const s = db.settings;
    $("#pf-name").value = s.restaurant_name || "";
    $("#pf-addr1").value = s.address_line1 || "";
    $("#pf-addr2").value = s.address_line2 || "";
    $("#pf-phone").value = s.phone || "";
    $("#pf-gstin").value = s.gstin || "";
    $("#pf-cashier").value = s.cashier_name || "";
    $("#pf-tax").value = String(s.default_tax_rate != null ? s.default_tax_rate : 5);
    $("#pf-gst-on").checked = s.gst_enabled_default !== false;
    $("#pf-reset-daily").checked = s.reset_daily !== false;
    openModal("profile-modal");
  }

  async function saveProfileModal(e) {
    e.preventDefault();
    db.settings.restaurant_name = $("#pf-name").value.trim() || "Happi Family Dhaba";
    db.settings.address_line1 = $("#pf-addr1").value.trim();
    db.settings.address_line2 = $("#pf-addr2").value.trim();
    db.settings.phone = $("#pf-phone").value.trim();
    db.settings.gstin = $("#pf-gstin").value.trim();
    db.settings.cashier_name = $("#pf-cashier").value.trim() || "biller";
    db.settings.default_tax_rate = Math.max(0, Math.min(50, Number($("#pf-tax").value || 0)));
    db.settings.gst_enabled_default = $("#pf-gst-on").checked;
    db.settings.reset_daily = $("#pf-reset-daily").checked;
    await persist();
    closeModal("profile-modal");
    renderTodayView();
    updateHeaderAndBadges();
    toast("Settings saved on phone!");
  }

  // ---- BACKUP & RESTORE ----

  function downloadBackup() {
    const jsonText = Storage.exportBackupJson(db);
    const blob = new Blob([jsonText], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `happi-phone-pos-backup-${Storage.todayDateStr()}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 300);
    toast("Backup downloaded!");
  }

  async function restoreBackupFile(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const restored = Storage.parseBackupJson(text);
      if (!window.confirm("Restore this backup? Current phone orders and bills will be replaced.")) {
        return;
      }
      db = restored;
      initQuickBillCtx();
      await persist();
      renderTablesView();
      renderParcelsView();
      renderQuickBillView();
      renderTodayView();
      updateHeaderAndBadges();
      toast("Backup restored successfully!");
    } catch (err) {
      toast(err.message || "Invalid backup file.", 3200);
    }
  }

  // ---- EVENT WIRING & BOOT ----

  function bindEvents() {
    // Bottom nav
    $$(".bottom-nav .nav-btn").forEach((btn) =>
      btn.addEventListener("click", () => switchView(btn.dataset.view))
    );

    // Top printer pill jumps to Today/Printer setup
    $("#top-printer-pill").addEventListener("click", () => switchView("today"));

    // Table status filter pills
    $$("#table-status-pills .stat-pill").forEach((btn) =>
      btn.addEventListener("click", () => {
        const f = btn.dataset.statusFilter;
        tableStatusFilter = tableStatusFilter === f ? "ALL" : f;
        renderTablesView();
      })
    );
    $("#tables-reset-filter").addEventListener("click", () => {
      tableSectionFilter = "ALL";
      tableStatusFilter = "ALL";
      renderTablesView();
    });

    // Parcel create buttons
    $("#new-parcel-btn").addEventListener("click", () => openParcelSheet(null));
    $("#empty-new-parcel-btn").addEventListener("click", () => openParcelSheet(null));

    // Order Sheet controls
    $("#order-back-btn").addEventListener("click", closeOrderSheetWithAutoSave);
    $("#order-more-btn").addEventListener("click", openMoreModal);
    $("#menu-search").addEventListener("input", (e) => {
      if (!sheetCtx) return;
      sheetCtx.search = e.target.value;
      $("#menu-search-clear").classList.toggle("hidden", !sheetCtx.search);
      renderSheetMenu();
    });
    $("#menu-search-clear").addEventListener("click", () => {
      if (!sheetCtx) return;
      sheetCtx.search = "";
      $("#menu-search").value = "";
      $("#menu-search-clear").classList.add("hidden");
      renderSheetMenu();
    });
    $("#sheet-custom-item-btn").addEventListener("click", () => openCustomItemModal("sheet"));
    $$("[data-sheet-pack]").forEach((btn) =>
      btn.addEventListener("click", () => {
        if (!sheetCtx) return;
        adjustCartItem(sheetCtx, btn.dataset.sheetPack, 1);
        renderSheetMenu();
        updateSheetDock();
        toast("Added parcel charge (0% GST)");
      })
    );
    $("#open-cart-drawer-btn").addEventListener("click", () => openCartDrawer("sheet"));
    $("#dock-kot-btn").addEventListener("click", () => sendKot("sheet", false));
    $("#dock-bill-btn").addEventListener("click", () => openCartDrawer("sheet"));

    // Quick Billing controls
    $$("#qb-order-type-row .seg-btn").forEach((b) =>
      b.addEventListener("click", () => {
        qbCtx.orderType = b.dataset.otype;
        renderQuickBillView();
      })
    );
    $("#qb-profile-select").addEventListener("change", (e) => {
      qbCtx.profileId = e.target.value;
      qbCtx.categoryFilter = "ALL";
      renderQuickBillView();
    });
    $("#qb-clear-btn").addEventListener("click", () => {
      if (!cartLinesArray(qbCtx).length) return;
      if (!window.confirm("Clear Quick Bill cart?")) return;
      const keepType = qbCtx.orderType;
      const keepProf = qbCtx.profileId;
      initQuickBillCtx();
      qbCtx.orderType = keepType;
      qbCtx.profileId = keepProf;
      renderQuickBillView();
      toast("Cart cleared.");
    });
    $("#qb-search").addEventListener("input", (e) => {
      qbCtx.search = e.target.value;
      $("#qb-search-clear").classList.toggle("hidden", !qbCtx.search);
      renderQuickBillView();
    });
    $("#qb-search-clear").addEventListener("click", () => {
      qbCtx.search = "";
      $("#qb-search").value = "";
      $("#qb-search-clear").classList.add("hidden");
      renderQuickBillView();
    });
    $("#qb-custom-item-btn").addEventListener("click", () => openCustomItemModal("quickbill"));
    $$("[data-qb-pack]").forEach((btn) =>
      btn.addEventListener("click", () => {
        adjustCartItem(qbCtx, btn.dataset.qbPack, 1);
        renderQuickBillView();
        toast("Added parcel charge (0% GST)");
      })
    );
    $("#qb-review-btn").addEventListener("click", () => openCartDrawer("quickbill"));
    $("#qb-kot-btn").addEventListener("click", () => sendKot("quickbill", false));
    $("#qb-pay-btn").addEventListener("click", () => openSettleModal("quickbill"));

    // Cart Drawer live inputs
    ["order-gst-toggle", "order-disc-type", "order-disc-value"].forEach((id) => {
      const el = document.getElementById(id);
      el.addEventListener("input", () => {
        syncDrawerInputsToCtx();
        renderCartDrawerBody();
        if (activeModalSource === "sheet") updateSheetDock();
        else renderQuickBillView();
      });
      el.addEventListener("change", () => {
        syncDrawerInputsToCtx();
        renderCartDrawerBody();
        if (activeModalSource === "sheet") updateSheetDock();
        else renderQuickBillView();
      });
    });
    ["order-customer-name", "order-customer-phone", "order-note"].forEach((id) => {
      document.getElementById(id).addEventListener("input", syncDrawerInputsToCtx);
    });
    $("#drw-kot-btn").addEventListener("click", () => sendKot(activeModalSource, false));
    $("#drw-print-bill-btn").addEventListener("click", () => printProvisionalBill(activeModalSource));
    $("#drw-settle-btn").addEventListener("click", () => openSettleModal(activeModalSource));

    // More Actions modal
    $("#action-save-draft-btn").addEventListener("click", async () => {
      closeModal("more-modal");
      await saveSheetOrderToDb();
      toast("Order saved on phone.");
    });
    $("#action-reprint-kot-btn").addEventListener("click", () => sendKot("sheet", true));
    $("#action-transfer-btn").addEventListener("click", openTransferModal);
    $("#action-settle-btn").addEventListener("click", () => openSettleModal("sheet"));
    $("#action-clear-btn").addEventListener("click", clearSheetOrder);

    // Custom item form
    $("#custom-item-form").addEventListener("submit", handleCustomItemSubmit);

    // Settle Modal
    $$("#pay-methods .pay-btn").forEach((btn) =>
      btn.addEventListener("click", () => {
        settlePayMethod = btn.dataset.method;
        const ctx = getCtx(activeModalSource);
        const tot = computeCtxTotals(ctx);
        updateSettlePayUI(tot.total);
      })
    );
    $$("#cash-chips .cash-chip").forEach((btn) =>
      btn.addEventListener("click", () => {
        const ctx = getCtx(activeModalSource);
        const tot = computeCtxTotals(ctx);
        const val = btn.dataset.cash === "exact" ? tot.total : Number(btn.dataset.cash);
        $("#settle-cash-received").value = String(val);
        updateCashChangePreview(tot.total);
      })
    );
    $("#settle-cash-received").addEventListener("input", () => {
      const ctx = getCtx(activeModalSource);
      updateCashChangePreview(computeCtxTotals(ctx).total);
    });
    ["split-cash", "split-upi", "split-card"].forEach((id) => {
      document.getElementById(id).addEventListener("input", () => {
        const ctx = getCtx(activeModalSource);
        updateSplitPreview(computeCtxTotals(ctx).total);
      });
    });
    $("#confirm-settle-btn").addEventListener("click", confirmSettle);

    // Receipt Modal
    $("#receipt-primary-print-btn").addEventListener("click", executePrimaryPrint);
    $("#receipt-rawbt-btn").addEventListener("click", () => {
      if (!lastReceipt) return;
      Printer.printViaRawBT(lastReceipt.type, lastReceipt.payload, db.settings.paper_width || "58mm");
      toast("Sent to RawBT app!");
    });
    $("#receipt-share-btn").addEventListener("click", async () => {
      if (!lastReceipt) return;
      try {
        const res = await Printer.shareOrCopyReceipt(
          lastReceipt.type,
          lastReceipt.payload,
          db.settings.paper_width || "58mm"
        );
        if (res === "copied") toast("Receipt text copied to clipboard!");
        else if (res === "shared") toast("Receipt shared!");
      } catch (err) {
        toast("Could not share receipt.");
      }
    });

    // Today & Printer settings
    $("#set-paper-width").addEventListener("change", async (e) => {
      db.settings.paper_width = e.target.value;
      await persist();
      updateHeaderAndBadges();
      toast(`Paper width set to ${e.target.value}`);
    });
    $("#set-print-mode").addEventListener("change", async (e) => {
      db.settings.print_mode = e.target.value;
      await persist();
      updateHeaderAndBadges();
      toast("Printer mode updated.");
    });
    $("#set-auto-preview").addEventListener("change", async (e) => {
      db.settings.auto_open_receipt = e.target.checked;
      await persist();
    });
    $("#ble-connect-btn").addEventListener("click", async () => {
      try {
        if (Printer.getBleStatus().connected) {
          Printer.disconnectBlePrinter();
          toast("Bluetooth printer disconnected.");
        } else {
          await Printer.connectBlePrinter();
          db.settings.print_mode = "ble";
          await persist();
          $("#set-print-mode").value = "ble";
          toast("Bluetooth thermal printer connected!");
        }
        updateBleStatusUI();
      } catch (err) {
        toast(err.message || "Bluetooth connection failed.", 3400);
      }
    });
    $("#ble-test-btn").addEventListener("click", async () => {
      const mode = db.settings.print_mode || "browser";
      const pw = db.settings.paper_width || "58mm";
      const sample = {
        restaurant_name: db.settings.restaurant_name,
        address_line1: db.settings.address_line1,
        address_line2: db.settings.address_line2,
        phone: db.settings.phone,
        gstin: db.settings.gstin,
        cashier_name: db.settings.cashier_name,
        currency: cur(),
        bill_number: "TEST",
        token_number: "1",
        order_type: "Parcel",
        created_at: Storage.nowIsoLocal(),
        lines: [{ name: "Chicken Dum Biryani", quantity: 1, unit_price: 240, line_total: 240 }],
        subtotal: 240,
        tax_rate: 5,
        cgst_rate: 2.5,
        sgst_rate: 2.5,
        cgst_amount: 6,
        sgst_amount: 6,
        tax_amount: 12,
        round_off: 0,
        total: 252,
        payment_method: "Cash",
      };
      if (mode === "ble") {
        try {
          await Printer.testPrintBle(db.settings.restaurant_name, pw);
          toast("BLE Test Receipt printed!");
        } catch (err) {
          toast(err.message || "BLE test print failed.", 3200);
        }
      } else if (mode === "rawbt") {
        Printer.printViaRawBT("bill", sample, pw);
        toast("Test receipt sent to RawBT!");
      } else {
        showReceiptModal("bill", "Test Print Preview", sample);
      }
    });

    $("#edit-profile-btn").addEventListener("click", openProfileModal);
    $("#profile-form").addEventListener("submit", saveProfileModal);

    // Backup & Reset
    $("#export-backup-btn").addEventListener("click", downloadBackup);
    $("#import-backup-btn").addEventListener("click", () => $("#import-backup-file").click());
    $("#import-backup-file").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = "";
      restoreBackupFile(f);
    });
    $("#reset-counters-btn").addEventListener("click", async () => {
      if (!window.confirm("Reset Bill #, Token #, and KOT # back to #1 right now?")) return;
      const today = Storage.todayDateStr();
      db.counters = {
        bill_date: today,
        next_bill_number: 1,
        token_date: today,
        next_token_number: 1,
        kot_date: today,
        next_kot_number: 1,
      };
      await persist();
      renderTodayView();
      toast("Daily counters reset to #1.");
    });
    $("#factory-reset-btn").addEventListener("click", async () => {
      if (
        !window.confirm(
          "Reset ALL phone POS data (active orders, today's bills, custom settings)? Export a backup first if needed."
        )
      ) {
        return;
      }
      db = Storage.createInitialState();
      initQuickBillCtx();
      await persist();
      renderTablesView();
      renderParcelsView();
      renderQuickBillView();
      renderTodayView();
      updateHeaderAndBadges();
      toast("Phone POS reset to factory defaults.");
    });

    // PWA Install prompt
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      $("#install-pwa-btn").classList.remove("hidden");
    });
    $("#install-pwa-btn").addEventListener("click", async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $("#install-pwa-btn").classList.add("hidden");
      if (choice && choice.outcome === "accepted") {
        toast("Happi Phone POS installed on your home screen!");
      }
    });

    // Generic modal close buttons & backdrop tap
    $$("[data-close]").forEach((btn) =>
      btn.addEventListener("click", () => closeModal(btn.dataset.close))
    );
    $$(".modal-backdrop").forEach((backdrop) =>
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) backdrop.classList.add("hidden");
      })
    );

    Printer.setStatusListener(updateBleStatusUI);

    // Refresh table elapsed timers once a minute
    setInterval(() => {
      if (activeView === "tables" && !sheetCtx) renderTablesView();
      if (activeView === "parcels" && !sheetCtx) renderParcelsView();
    }, 60000);
  }

  function registerServiceWorker() {
    if (document.body.dataset.standaloneFile === "true") return;
    if ("serviceWorker" in navigator && window.isSecureContext) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  async function boot() {
    try {
      db = await Storage.loadState();
      initQuickBillCtx();
      bindEvents();
      registerServiceWorker();
      renderTablesView();
      updateHeaderAndBadges();
    } catch (err) {
      console.error("Phone POS boot failed:", err);
      toast("Failed to initialize Phone POS storage.", 4000);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
