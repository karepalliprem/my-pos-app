/**
 * Offline Storage Engine for Standalone Phone POS.
 *
 * Dual-layer persistence:
 * 1. Primary: IndexedDB (`happi_phone_pos_db`) — large quota & durable on installed PWAs
 * 2. Mirror / Fallback: localStorage (`happi_phone_pos_state_v1`) — instant sync fallback
 *    and works even when opened as a standalone offline file on phones.
 */
(function (global) {
  "use strict";

  const DB_NAME = "happi_phone_pos_db";
  const DB_VERSION = 1;
  const STORE_NAME = "kv";
  const STATE_KEY = "pos_state";
  const LS_KEY = "happi_phone_pos_state_v1";

  let idbPromise = null;
  let storageBackendLabel = "Phone Storage";

  function todayDateStr(dateObj) {
    const d = dateObj || new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function nowIsoLocal() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
      `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    );
  }

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function buildTablesFromSections(sections) {
    const tables = {};
    for (const sec of sections || []) {
      const ids = Array.isArray(sec.table_ids) ? sec.table_ids : [];
      for (const tid of ids) {
        tables[tid] = {
          id: tid,
          label: tid,
          section: sec.id,
          section_name: `${sec.name} (${sec.range_label || sec.id})`,
          menu_profile: sec.menu_profile || "default",
          status: "available", // available | running | billed
          order: null,
        };
      }
    }
    return tables;
  }

  function createInitialState() {
    const seed = global.HAPPI_POS_SEED;
    if (!seed) {
      throw new Error("Menu seed missing (menu_seed.js not loaded).");
    }
    const today = todayDateStr();
    return {
      schema_version: 1,
      app_id: "happi_phone_pos_standalone",
      created_at: nowIsoLocal(),
      updated_at: nowIsoLocal(),
      settings: deepClone(seed.settings),
      menu_cards: deepClone(seed.menu_cards),
      table_sections: deepClone(seed.table_sections),
      tables: buildTablesFromSections(seed.table_sections),
      categories: deepClone(seed.categories),
      items: deepClone(seed.items),
      favourites: {}, // { [item_id]: true }
      running_parcels: [],
      bills: [],
      canceled_bills: [],
      kots: [],
      counters: {
        bill_date: today,
        next_bill_number: 1,
        token_date: today,
        next_token_number: 1,
        kot_date: today,
        next_kot_number: 1,
      },
    };
  }

  function ensureStateIntegrity(raw) {
    const base = createInitialState();
    if (!raw || typeof raw !== "object") return base;

    const st = deepClone(raw);
    st.schema_version = 1;
    st.app_id = "happi_phone_pos_standalone";
    st.settings = Object.assign({}, base.settings, st.settings || {});
    st.menu_cards =
      Array.isArray(st.menu_cards) && st.menu_cards.length ? st.menu_cards : base.menu_cards;
    st.table_sections =
      Array.isArray(st.table_sections) && st.table_sections.length
        ? st.table_sections
        : base.table_sections;

    // Ensure every section table exists
    const expectedTables = buildTablesFromSections(st.table_sections);
    if (!st.tables || typeof st.tables !== "object") {
      st.tables = expectedTables;
    } else {
      for (const [tid, tmpl] of Object.entries(expectedTables)) {
        if (!st.tables[tid]) {
          st.tables[tid] = tmpl;
        } else {
          st.tables[tid].section = tmpl.section;
          st.tables[tid].section_name = tmpl.section_name;
          st.tables[tid].menu_profile = tmpl.menu_profile;
          if (!st.tables[tid].status) st.tables[tid].status = "available";
        }
      }
    }

    if (!Array.isArray(st.categories) || !st.categories.length) {
      st.categories = base.categories;
    }
    if (!Array.isArray(st.items) || !st.items.length) {
      st.items = base.items;
    }
    if (!st.favourites || typeof st.favourites !== "object") st.favourites = {};
    if (!Array.isArray(st.running_parcels)) st.running_parcels = [];
    if (!Array.isArray(st.bills)) st.bills = [];
    if (!Array.isArray(st.canceled_bills)) st.canceled_bills = [];
    if (!Array.isArray(st.kots)) st.kots = [];

    const today = todayDateStr();
    st.counters = Object.assign(
      {
        bill_date: today,
        next_bill_number: 1,
        token_date: today,
        next_token_number: 1,
        kot_date: today,
        next_kot_number: 1,
      },
      st.counters || {}
    );

    return st;
  }

  function syncDailyCounters(st) {
    const today = todayDateStr();
    const resetDaily = st.settings.reset_daily !== false;
    const c = st.counters;
    if (resetDaily) {
      if (c.bill_date !== today) {
        c.bill_date = today;
        c.next_bill_number = 1;
      }
      if (c.token_date !== today) {
        c.token_date = today;
        c.next_token_number = 1;
      }
      if (c.kot_date !== today) {
        c.kot_date = today;
        c.next_kot_number = 1;
      }
    }
    return c;
  }

  function allocateBillNumber(st) {
    const c = syncDailyCounters(st);
    const num = Math.max(1, Number(c.next_bill_number || 1));
    c.next_bill_number = num + 1;
    return num;
  }

  function allocateTokenNumber(st) {
    const c = syncDailyCounters(st);
    const num = Math.max(1, Number(c.next_token_number || 1));
    c.next_token_number = num + 1;
    return num;
  }

  function allocateKotNumber(st) {
    const c = syncDailyCounters(st);
    const num = Math.max(1, Number(c.next_kot_number || 1));
    c.next_kot_number = num + 1;
    return num;
  }

  function canUseIndexedDB() {
    if (!("indexedDB" in global)) return false;
    try {
      const proto = String((global.location && global.location.protocol) || "");
      if (proto === "file:" || proto === "content:" || global.origin === "null") {
        return false;
      }
    } catch (_) {
      return false;
    }
    return true;
  }

  function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Storage timeout")), ms);
      promise.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e) => {
          clearTimeout(t);
          reject(e);
        }
      );
    });
  }

  function openIDB() {
    if (!canUseIndexedDB()) {
      return Promise.reject(new Error("IndexedDB unavailable on this origin"));
    }
    if (idbPromise) return idbPromise;
    idbPromise = withTimeout(
      new Promise((resolve, reject) => {
        try {
          const req = global.indexedDB.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
              db.createObjectStore(STORE_NAME);
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
          req.onblocked = () => reject(new Error("IndexedDB blocked"));
        } catch (err) {
          reject(err);
        }
      }),
      800
    );
    return idbPromise;
  }

  async function idbGet(key) {
    const db = await openIDB();
    return withTimeout(
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
      800
    );
  }

  async function idbSet(key, value) {
    const db = await openIDB();
    return withTimeout(
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      }),
      800
    );
  }

  function lsGet() {
    try {
      const raw = global.localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function lsSet(data) {
    try {
      global.localStorage.setItem(LS_KEY, JSON.stringify(data));
      return true;
    } catch (_) {
      return false;
    }
  }

  async function requestPersistence() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === "function") {
        await navigator.storage.persist();
      }
    } catch (_) {}
  }

  async function loadState() {
    let loaded = null;
    let idbOk = false;
    try {
      loaded = await idbGet(STATE_KEY);
      idbOk = true;
    } catch (_) {
      idbOk = false;
    }

    const lsData = lsGet();
    if (!loaded && lsData) {
      loaded = lsData;
    } else if (loaded && lsData) {
      // Pick whichever copy has the newer timestamp
      const idbTs = String(loaded.updated_at || "");
      const lsTs = String(lsData.updated_at || "");
      if (lsTs > idbTs) loaded = lsData;
    }

    const st = ensureStateIntegrity(loaded);
    syncDailyCounters(st);

    if (idbOk) {
      storageBackendLabel = "IndexedDB + Local Mirror";
      try {
        await idbSet(STATE_KEY, st);
      } catch (_) {}
    } else {
      storageBackendLabel = lsSet(st) ? "Local Storage" : "Session Memory";
    }
    lsSet(st);
    requestPersistence();
    return st;
  }

  async function saveState(st) {
    st.updated_at = nowIsoLocal();
    // Cap historical KOTs/bills slightly only if huge (keeps phone snappy for months)
    if (st.kots.length > 1500) st.kots = st.kots.slice(-1500);
    if (st.bills.length > 5000) st.bills = st.bills.slice(-5000);

    const lsOk = lsSet(st);
    let idbOk = false;
    try {
      await idbSet(STATE_KEY, st);
      idbOk = true;
    } catch (_) {
      idbOk = false;
    }
    if (idbOk) {
      storageBackendLabel = lsOk ? "IndexedDB + Local Mirror" : "IndexedDB";
    } else if (lsOk) {
      storageBackendLabel = "Local Storage";
    }
    return st;
  }

  function exportBackupJson(st) {
    const payload = {
      format: "happi-phone-pos-backup-v1",
      exported_at: nowIsoLocal(),
      data: st,
    };
    return JSON.stringify(payload, null, 2);
  }

  function parseBackupJson(rawText) {
    const parsed = JSON.parse(rawText);
    const candidate =
      parsed && parsed.format === "happi-phone-pos-backup-v1" && parsed.data
        ? parsed.data
        : parsed;
    if (!candidate || typeof candidate !== "object") {
      throw new Error("Invalid backup file format.");
    }
    if (!candidate.settings && !candidate.tables && !candidate.bills) {
      throw new Error("This JSON file does not look like a Happi Phone POS backup.");
    }
    return ensureStateIntegrity(candidate);
  }

  global.PosStorage = {
    loadState,
    saveState,
    createInitialState,
    ensureStateIntegrity,
    syncDailyCounters,
    allocateBillNumber,
    allocateTokenNumber,
    allocateKotNumber,
    todayDateStr,
    nowIsoLocal,
    exportBackupJson,
    parseBackupJson,
    getBackendLabel: () => storageBackendLabel,
  };
})(window);
