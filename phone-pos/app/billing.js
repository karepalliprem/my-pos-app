/**
 * Pure Billing, Incremental KOT Delta, Thermal Receipt HTML & ESC/POS Engine.
 * Matches Happi Family Dhaba billing rules (exact pre-tax Fixed/% discount,
 * 0% GST tax-exempt Small/Big Parcel items, CGST/SGST split, nearest-₹1 round-off).
 */
(function (global) {
  "use strict";

  const PARCEL_EXEMPT_IDS = new Set(["pkg_small_parcel", "pkg_big_parcel"]);
  const PARCEL_EXEMPT_NAMES = new Set(["small parcel", "big parcel"]);

  function roundHalfUp(val, decimals) {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return 0;
    const factor = Math.pow(10, decimals || 0);
    const sign = n < 0 ? -1 : 1;
    return (sign * Math.floor(Math.abs(n) * factor + 0.5 + 1e-10)) / factor;
  }

  function round2(val) {
    return roundHalfUp(val, 2);
  }

  function cleanNumStr(val) {
    const r = round2(val);
    if (Math.abs(r - Math.round(r)) < 0.005) return String(Math.round(r));
    return r.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function isLineTaxExempt(line) {
    if (!line || typeof line !== "object") return false;
    if (line.tax_exempt === true) return true;
    const lid = String(line.item_id || "").trim();
    if (PARCEL_EXEMPT_IDS.has(lid)) return true;
    const lname = String(line.name || "").trim().toLowerCase();
    return PARCEL_EXEMPT_NAMES.has(lname);
  }

  function formatDiscountLabel(discountType, discountValue, discountAmount, currency) {
    const amt = round2(discountAmount);
    if (amt <= 0) return "";
    const type = String(discountType || "fixed").toLowerCase();
    const val = round2(discountValue);
    const cur = currency || "₹";
    if (type === "percent" && val > 0) {
      return `${cleanNumStr(val)}% Discount`;
    }
    const flatVal = val > 0 ? val : amt;
    return `Flat ${cur}${cleanNumStr(flatVal)} Discount`;
  }

  /**
   * Compute full bill breakdown from cart lines, tax settings, and discount.
   */
  function computeTotals(lines, opts) {
    const o = opts || {};
    const currency = o.currency || "₹";
    const gstEnabled = o.gstEnabled !== false;
    const taxRate = gstEnabled ? Math.max(0, round2(o.taxRate != null ? o.taxRate : 5)) : 0;
    const discountType = String(o.discountType || "fixed").toLowerCase() === "percent" ? "percent" : "fixed";
    const rawDiscVal = Math.max(0, round2(o.discountValue || 0));

    const resolvedLines = [];
    let subtotal = 0;
    let rawTaxable = 0;
    let totalQty = 0;

    for (const raw of lines || []) {
      const qty = Math.max(0, Math.floor(Number(raw.quantity || 0)));
      if (qty <= 0) continue;
      const unitPrice = Math.max(0, round2(raw.unit_price != null ? raw.unit_price : raw.price));
      const lineTotal = round2(unitPrice * qty);
      const exempt = isLineTaxExempt(raw);
      subtotal = round2(subtotal + lineTotal);
      if (!exempt) rawTaxable = round2(rawTaxable + lineTotal);
      totalQty += qty;
      resolvedLines.push({
        item_id: String(raw.item_id || raw.id || ""),
        name: String(raw.name || "Item"),
        unit_price: unitPrice,
        quantity: qty,
        line_total: lineTotal,
        tax_exempt: exempt,
        category_name: String(raw.category_name || ""),
        kot_sent_qty: Math.max(0, Math.floor(Number(raw.kot_sent_qty || 0))),
      });
    }

    let discVal = rawDiscVal;
    let discAmt = 0;
    if (subtotal > 0 && discVal > 0) {
      if (discountType === "percent") {
        discVal = Math.min(100, discVal);
        discAmt = round2((subtotal * discVal) / 100);
      } else {
        discVal = Math.min(subtotal, discVal);
        discAmt = discVal;
      }
      discAmt = Math.min(subtotal, Math.max(0, discAmt));
    }

    const netSubtotal = Math.max(0, round2(subtotal - discAmt));
    const nonGstSubtotal = Math.max(0, round2(subtotal - rawTaxable));

    // GST strictly on net taxable food amount after discount, excluding non-GST parcel items
    let taxBase = 0;
    if (subtotal > 0 && rawTaxable > 0 && netSubtotal > 0) {
      if (discountType === "percent") {
        if (nonGstSubtotal <= 0) {
          taxBase = Math.max(0, round2(rawTaxable - discAmt));
        } else {
          const taxableDisc = round2((rawTaxable * discVal) / 100);
          taxBase = Math.max(0, round2(rawTaxable - taxableDisc));
        }
      } else {
        taxBase = Math.max(0, round2(rawTaxable - discAmt));
      }
    }

    const halfRate = round2(taxRate / 2);
    const cgstAmount = taxRate > 0 ? round2((taxBase * halfRate) / 100) : 0;
    const sgstAmount = taxRate > 0 ? round2((taxBase * halfRate) / 100) : 0;
    const taxAmount = round2(cgstAmount + sgstAmount);
    const rawTotal = round2(netSubtotal + taxAmount);
    const grandTotal = Math.max(0, roundHalfUp(rawTotal, 0));
    const roundOff = round2(grandTotal - rawTotal);

    return {
      lines: resolvedLines,
      total_qty: totalQty,
      subtotal,
      raw_taxable_subtotal: rawTaxable,
      non_gst_subtotal: nonGstSubtotal,
      discount_type: discountType,
      discount_value: discVal,
      discount_amount: discAmt,
      discount_label: formatDiscountLabel(discountType, discVal, discAmt, currency),
      net_subtotal: netSubtotal,
      taxable_subtotal: taxBase,
      tax_rate: taxRate,
      cgst_rate: halfRate,
      sgst_rate: halfRate,
      cgst_amount: cgstAmount,
      sgst_amount: sgstAmount,
      tax_amount: taxAmount,
      raw_total: rawTotal,
      round_off: roundOff,
      total: grandTotal,
    };
  }

  /**
   * Compute incremental KOT changes compared against previous `kot_sent_map`.
   * prevSentMap shape: { [item_id]: { qty: number, name: string } }
   */
  function computeKotChanges(currentLines, prevSentMap) {
    const prev = prevSentMap || {};
    const curById = {};
    const changes = [];

    for (const line of currentLines || []) {
      const qty = Math.max(0, Math.floor(Number(line.quantity || 0)));
      if (qty <= 0) continue;
      const iid = String(line.item_id || line.id || "");
      curById[iid] = line;
      const prevQty = Math.max(0, Math.floor(Number((prev[iid] && prev[iid].qty) || 0)));
      const delta = qty - prevQty;
      if (delta > 0) {
        changes.push({
          item_id: iid,
          name: line.name,
          prev_qty: prevQty,
          new_qty: qty,
          delta,
          action: prevQty === 0 ? "NEW" : "ADD",
        });
      } else if (delta < 0) {
        changes.push({
          item_id: iid,
          name: line.name,
          prev_qty: prevQty,
          new_qty: qty,
          delta,
          action: "REDUCE",
        });
      }
    }

    for (const [iid, info] of Object.entries(prev)) {
      if (!curById[iid]) {
        const prevQty = Math.max(0, Math.floor(Number((info && info.qty) || 0)));
        if (prevQty > 0) {
          changes.push({
            item_id: iid,
            name: (info && info.name) || "Item",
            prev_qty: prevQty,
            new_qty: 0,
            delta: -prevQty,
            action: "CANCEL",
          });
        }
      }
    }

    return changes;
  }

  function buildKotSentMap(lines) {
    const map = {};
    for (const l of lines || []) {
      const qty = Math.max(0, Math.floor(Number(l.quantity || 0)));
      if (qty > 0) {
        map[String(l.item_id || l.id)] = { qty, name: l.name };
      }
    }
    return map;
  }

  function fmtDateTime(iso) {
    if (!iso) return { d: "", t: "" };
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) {
      return { d: String(iso).slice(0, 10), t: String(iso).slice(11, 16) };
    }
    const d = dt.toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    const t = dt.toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
    return { d, t };
  }

  function renderBillHtml(bill) {
    const cur = bill.currency || "₹";
    const { d, t } = fmtDateTime(bill.created_at);
    const lines = bill.lines || [];
    const totalQty = lines.reduce((acc, l) => acc + Number(l.quantity || 0), 0);
    let orderDisplay = bill.order_type || "Parcel";
    if (bill.order_type === "Dine-In" && (bill.table_label || bill.table_id)) {
      orderDisplay = `Table: ${bill.table_label || bill.table_id}`;
    } else if (bill.order_type === "Parcel" || bill.order_type === "Takeaway") {
      orderDisplay = `PARCEL #${bill.token_number || ""}`;
    } else if (bill.order_type === "Delivery") {
      orderDisplay = `DELIVERY #${bill.token_number || ""}`;
    }

    const hasGst = Number(bill.tax_rate || 0) > 0 && Number(bill.tax_amount || 0) > 0;
    const hasDisc = Number(bill.discount_amount || 0) > 0;
    const rOff = Number(bill.round_off || 0);
    const rOffStr = `${rOff >= 0 ? "+" : ""}${rOff.toFixed(2)}`;

    let payLine = "";
    if (bill.payment_method) {
      if (bill.payment_method === "Split" && bill.split_payments) {
        const parts = Object.entries(bill.split_payments)
          .filter(([, amt]) => Number(amt) > 0)
          .map(([m, amt]) => `${m}: ${cur}${Number(amt).toFixed(0)}`);
        payLine = `<div class="tr-sum-row" style="margin-top:4px"><span class="tr-bold">Paid Split (${escapeHtml(parts.join(", "))})</span></div>`;
      } else {
        payLine = `<div class="tr-sum-row" style="margin-top:4px"><span class="tr-bold">Paid via ${escapeHtml(bill.payment_method)}</span><span>${
          bill.payment_method === "Cash" && bill.cash_received > 0
            ? `Recv: ${cur}${Number(bill.cash_received).toFixed(0)} | Chg: ${cur}${Math.max(0, Number(bill.change_due || 0)).toFixed(0)}`
            : ""
        }</span></div>`;
      }
    }

    return `
      <div class="tr-header">
        <div class="tr-title">${escapeHtml(bill.restaurant_name || "Happi Family Dhaba")}</div>
        ${bill.address_line1 ? `<div class="tr-line">${escapeHtml(bill.address_line1)}</div>` : ""}
        ${bill.address_line2 ? `<div class="tr-line">${escapeHtml(bill.address_line2)}</div>` : ""}
        ${bill.phone ? `<div class="tr-line">Ph: ${escapeHtml(bill.phone)}</div>` : ""}
        ${hasGst && bill.gstin ? `<div class="tr-line">GSTIN: ${escapeHtml(bill.gstin)}</div>` : ""}
        ${bill.is_provisional ? `<div class="tr-prov">*** PROVISIONAL BILL ***</div>` : ""}
        ${bill.is_canceled ? `<div class="tr-prov">*** CANCELED BILL ***</div>` : ""}
      </div>
      <hr class="tr-hr">
      ${bill.customer_name ? `<div class="tr-line">Name: ${escapeHtml(bill.customer_name)}${bill.customer_phone ? ` (${escapeHtml(bill.customer_phone)})` : ""}</div><hr class="tr-hr">` : ""}
      <div class="tr-meta-grid">
        <div>
          <div>Date: ${escapeHtml(d)}</div>
          <div>${escapeHtml(t)}</div>
          <div>Cashier: ${escapeHtml(bill.cashier_name || "biller")}</div>
          ${bill.token_number ? `<div class="tr-bold">Token No.: ${escapeHtml(bill.token_number)}</div>` : ""}
        </div>
        <div class="tr-meta-right">
          <div class="tr-bold">${escapeHtml(orderDisplay)}</div>
          <div class="tr-bold">Bill No.: ${escapeHtml(bill.bill_number || "")}</div>
        </div>
      </div>
      <hr class="tr-hr">
      <table class="tr-table">
        <thead><tr><th class="col-item">Item</th><th class="col-qty">Qty</th><th class="col-num">Rate</th><th class="col-num">Amt</th></tr></thead>
        <tbody>
          ${lines
            .map(
              (l) => `<tr>
                <td class="col-item">${escapeHtml(l.name)}</td>
                <td class="col-qty">${escapeHtml(l.quantity)}</td>
                <td class="col-num">${Number(l.unit_price || 0).toFixed(2)}</td>
                <td class="col-num">${Number(l.line_total || 0).toFixed(2)}</td>
              </tr>`
            )
            .join("")}
        </tbody>
      </table>
      <hr class="tr-hr">
      <div class="tr-sum-row"><span class="tr-bold">Total Qty: ${totalQty}</span><span></span></div>
      <div class="tr-sum-row"><span>Sub Total</span><span>${Number(bill.subtotal || 0).toFixed(2)}</span></div>
      ${hasDisc ? `<div class="tr-sum-row"><span>${escapeHtml(bill.discount_label || "Discount")}</span><span>-${Number(bill.discount_amount).toFixed(2)}</span></div>` : ""}
      ${
        hasGst
          ? `<div class="tr-sum-row"><span>CGST ${Number(bill.cgst_rate || 0)}%</span><span>${Number(bill.cgst_amount || 0).toFixed(2)}</span></div>
             <div class="tr-sum-row"><span>SGST ${Number(bill.sgst_rate || 0)}%</span><span>${Number(bill.sgst_amount || 0).toFixed(2)}</span></div>`
          : `<div class="tr-sum-row"><span>GST</span><span>0.00 (No GST)</span></div>`
      }
      <hr class="tr-hr">
      <div class="tr-sum-row"><span>Round off</span><span>${rOffStr}</span></div>
      <div class="tr-grand-row"><span>Grand Total</span><span>${escapeHtml(cur)}${Number(bill.total || 0).toFixed(2)}</span></div>
      ${payLine}
      ${bill.note ? `<hr class="tr-hr"><div class="tr-line"><strong>Note:</strong> ${escapeHtml(bill.note)}</div>` : ""}
      <hr class="tr-hr-thick">
      <div class="tr-footer">Thank You, Visit Again</div>`;
  }

  function renderKotHtml(kot) {
    const { d, t } = fmtDateTime(kot.created_at);
    const changes = kot.changes || [];
    const badge = kot.is_reprint
      ? `REPRINT KOT #${escapeHtml(kot.kot_number || "")}`
      : kot.is_update
        ? `KOT UPDATE #${escapeHtml(kot.kot_number || "")}`
        : `NEW KOT #${escapeHtml(kot.kot_number || "")}`;
    return `
      <div class="tr-kot-badge">${badge}</div>
      <div class="tr-meta-grid">
        <div>
          <div class="tr-bold">${escapeHtml(kot.table_label || kot.order_type || "Order")}</div>
          ${kot.token_number ? `<div>Token: #${escapeHtml(kot.token_number)}</div>` : ""}
          ${kot.customer_name ? `<div>Cust: ${escapeHtml(kot.customer_name)}</div>` : ""}
        </div>
        <div class="tr-meta-right">
          <div>${escapeHtml(d)}</div>
          <div>${escapeHtml(t)}</div>
        </div>
      </div>
      <hr class="tr-hr">
      ${changes
        .map(
          (ch) => `<div class="tr-kot-row ${ch.delta < 0 ? "kot-cancel" : ""}">
            <span><strong>${escapeHtml(ch.action)}:</strong> ${escapeHtml(ch.name)}</span>
            <span class="kot-delta">${ch.delta > 0 ? `+${ch.delta}` : ch.delta}</span>
          </div>`
        )
        .join("")}
      ${kot.note ? `<hr class="tr-hr"><div class="tr-line"><strong>Note:</strong> ${escapeHtml(kot.note)}</div>` : ""}
      <hr class="tr-hr-thick">
      <div class="tr-footer">Kitchen Order Ticket</div>`;
  }

  // ---- Plaintext & ESC/POS 58mm (32-col) / 80mm (48-col) Formatter ----

  function asciiSafe(str) {
    return String(str == null ? "" : str)
      .replace(/₹/g, "Rs.")
      .replace(/[–—]/g, "-")
      .replace(/[^\x20-\x7E]/g, "");
  }

  function centerLine(text, width) {
    const s = asciiSafe(text).trim();
    if (s.length >= width) return s.slice(0, width);
    const pad = Math.floor((width - s.length) / 2);
    return " ".repeat(pad) + s;
  }

  function lrLine(left, right, width) {
    const l = asciiSafe(left);
    const r = asciiSafe(right);
    const space = width - l.length - r.length;
    if (space >= 1) return l + " ".repeat(space) + r;
    const maxL = Math.max(1, width - r.length - 1);
    return l.slice(0, maxL) + " " + r;
  }

  function formatBillText(bill, paperWidth) {
    const cols = paperWidth === "80mm" ? 48 : 32;
    const hr = "-".repeat(cols);
    const eq = "=".repeat(cols);
    const { d, t } = fmtDateTime(bill.created_at);
    const out = [];

    out.push(centerLine((bill.restaurant_name || "HAPPI FAMILY DHABA").toUpperCase(), cols));
    if (bill.address_line1) out.push(centerLine(bill.address_line1, cols));
    if (bill.address_line2) out.push(centerLine(bill.address_line2, cols));
    if (bill.phone) out.push(centerLine(`Ph: ${bill.phone}`, cols));
    const hasGst = Number(bill.tax_rate || 0) > 0 && Number(bill.tax_amount || 0) > 0;
    if (hasGst && bill.gstin) out.push(centerLine(`GSTIN: ${bill.gstin}`, cols));
    if (bill.is_provisional) out.push(centerLine("*** PROVISIONAL BILL ***", cols));
    out.push(hr);

    const orderLabel =
      bill.order_type === "Dine-In" && (bill.table_label || bill.table_id)
        ? `Table: ${bill.table_label || bill.table_id}`
        : `${(bill.order_type || "PARCEL").toUpperCase()} #${bill.token_number || ""}`;

    out.push(lrLine(`Bill: #${bill.bill_number || ""}`, orderLabel, cols));
    out.push(lrLine(`${d} ${t}`, bill.token_number ? `Tok:${bill.token_number}` : "", cols));
    if (bill.customer_name) out.push(asciiSafe(`Name: ${bill.customer_name}`).slice(0, cols));
    out.push(hr);

    // Item columns
    const qtyW = 4;
    const amtW = 8;
    const nameW = cols - qtyW - amtW - 2;
    out.push("Item".padEnd(nameW) + " " + "Qty".padStart(qtyW) + " " + "Amount".padStart(amtW));
    out.push(hr);

    let totalQty = 0;
    for (const l of bill.lines || []) {
      totalQty += Number(l.quantity || 0);
      const name = asciiSafe(l.name);
      const qtyStr = String(l.quantity).padStart(qtyW);
      const amtStr = Number(l.line_total || 0).toFixed(2).padStart(amtW);
      if (name.length <= nameW) {
        out.push(name.padEnd(nameW) + " " + qtyStr + " " + amtStr);
      } else {
        out.push(name.slice(0, cols));
        out.push(" ".repeat(nameW) + " " + qtyStr + " " + amtStr);
      }
    }

    out.push(hr);
    out.push(lrLine(`Total Qty: ${totalQty}`, `Sub: ${Number(bill.subtotal || 0).toFixed(2)}`, cols));
    if (Number(bill.discount_amount || 0) > 0) {
      out.push(lrLine(bill.discount_label || "Discount", `-${Number(bill.discount_amount).toFixed(2)}`, cols));
    }
    if (hasGst) {
      out.push(lrLine(`CGST ${bill.cgst_rate}%`, Number(bill.cgst_amount || 0).toFixed(2), cols));
      out.push(lrLine(`SGST ${bill.sgst_rate}%`, Number(bill.sgst_amount || 0).toFixed(2), cols));
    }
    const rOff = Number(bill.round_off || 0);
    out.push(lrLine("Round Off", `${rOff >= 0 ? "+" : ""}${rOff.toFixed(2)}`, cols));
    out.push(eq);
    out.push(lrLine("GRAND TOTAL", `Rs.${Number(bill.total || 0).toFixed(2)}`, cols));
    out.push(eq);
    if (bill.payment_method) {
      out.push(centerLine(`Paid via ${bill.payment_method}`, cols));
    }
    if (bill.note) out.push(asciiSafe(`Note: ${bill.note}`).slice(0, cols));
    out.push(centerLine("Thank You, Visit Again", cols));
    return out.join("\n");
  }

  function formatKotText(kot, paperWidth) {
    const cols = paperWidth === "80mm" ? 48 : 32;
    const hr = "-".repeat(cols);
    const eq = "=".repeat(cols);
    const { d, t } = fmtDateTime(kot.created_at);
    const out = [];
    const header = kot.is_reprint
      ? `REPRINT KOT #${kot.kot_number || ""}`
      : kot.is_update
        ? `KOT UPDATE #${kot.kot_number || ""}`
        : `NEW KOT #${kot.kot_number || ""}`;

    out.push(eq);
    out.push(centerLine(header, cols));
    out.push(eq);
    out.push(lrLine(kot.table_label || kot.order_type || "Order", kot.token_number ? `Tok #${kot.token_number}` : "", cols));
    out.push(lrLine(d, t, cols));
    out.push(hr);
    for (const ch of kot.changes || []) {
      const deltaStr = ch.delta > 0 ? `+${ch.delta}` : String(ch.delta);
      out.push(lrLine(`${ch.action}: ${ch.name}`, deltaStr, cols));
    }
    if (kot.note) {
      out.push(hr);
      out.push(asciiSafe(`Note: ${kot.note}`).slice(0, cols));
    }
    out.push(eq);
    return out.join("\n");
  }

  function buildEscPosBytes(type, payload, paperWidth) {
    const text = type === "bill" ? formatBillText(payload, paperWidth) : formatKotText(payload, paperWidth);
    const chunks = [
      0x1b, 0x40, // ESC @ — Initialize printer
      0x1b, 0x61, 0x00, // Left align
    ];
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      chunks.push(code >= 0x0a && code <= 0x7e ? code : 0x20);
    }
    chunks.push(0x0a, 0x0a, 0x0a, 0x0a); // Feed 4 lines
    chunks.push(0x1d, 0x56, 0x42, 0x00); // GS V B 0 — Partial cut (ignored safely on non-cutter printers)
    return new Uint8Array(chunks);
  }

  global.PosBilling = {
    round2,
    roundHalfUp,
    escapeHtml,
    isLineTaxExempt,
    formatDiscountLabel,
    computeTotals,
    computeKotChanges,
    buildKotSentMap,
    fmtDateTime,
    renderBillHtml,
    renderKotHtml,
    formatBillText,
    formatKotText,
    buildEscPosBytes,
  };
})(window);
