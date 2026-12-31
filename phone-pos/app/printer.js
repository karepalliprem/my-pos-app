/**
 * 4-Mode Phone Thermal Printing Engine (100% offline):
 * 1. System Print / PDF / Wi-Fi / AirPrint (`window.print()`)
 * 2. Web Bluetooth BLE Thermal Printer (ESC/POS 58mm / 80mm on Android Chrome)
 * 3. RawBT 1-Tap Android Classic Bluetooth Print (`rawbt:base64,...`)
 * 4. Share / Copy Plaintext Receipt (WhatsApp, Bluetooth Print apps, etc.)
 */
(function (global) {
  "use strict";

  // Common BLE Thermal Printer GATT Service & Characteristic UUIDs
  const BLE_SERVICES = [
    "000018f0-0000-1000-8000-00805f9b34fb",
    "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
    "49535343-fe7d-4ae5-8fa9-9fafd205e455",
    "0000ff00-0000-1000-8000-00805f9b34fb",
    "0000ffe0-0000-1000-8000-00805f9b34fb",
  ];

  let bleDevice = null;
  let bleCharacteristic = null;
  let onStatusChange = null;

  function notifyStatus() {
    if (typeof onStatusChange === "function") {
      onStatusChange(getBleStatus());
    }
  }

  function isBleSupported() {
    return Boolean(navigator.bluetooth && typeof navigator.bluetooth.requestDevice === "function");
  }

  function getBleStatus() {
    const connected = Boolean(
      bleDevice && bleDevice.gatt && bleDevice.gatt.connected && bleCharacteristic
    );
    return {
      supported: isBleSupported(),
      connected,
      name: connected && bleDevice ? bleDevice.name || "Bluetooth Printer" : "",
    };
  }

  async function findWritableCharacteristic(server) {
    for (const svcUuid of BLE_SERVICES) {
      try {
        const svc = await server.getPrimaryService(svcUuid);
        const chars = await svc.getCharacteristics();
        const writable = chars.find(
          (c) => c.properties.writeWithoutResponse || c.properties.write
        );
        if (writable) return writable;
      } catch (_) {
        // Try next known printer service
      }
    }
    // Fallback: inspect all available primary services
    try {
      const services = await server.getPrimaryServices();
      for (const svc of services) {
        const chars = await svc.getCharacteristics();
        const writable = chars.find(
          (c) => c.properties.writeWithoutResponse || c.properties.write
        );
        if (writable) return writable;
      }
    } catch (_) {}
    return null;
  }

  async function connectBlePrinter() {
    if (!isBleSupported()) {
      throw new Error(
        "Web Bluetooth is not available in this browser. Use Print on Phone or RawBT instead."
      );
    }
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: BLE_SERVICES,
    });
    const server = await device.gatt.connect();
    const char = await findWritableCharacteristic(server);
    if (!char) {
      try {
        device.gatt.disconnect();
      } catch (_) {}
      throw new Error(
        "Connected device has no writable BLE thermal print channel. For classic Bluetooth printers, switch Printer Mode to RawBT."
      );
    }
    bleDevice = device;
    bleCharacteristic = char;
    device.addEventListener("gattserverdisconnected", () => {
      bleCharacteristic = null;
      notifyStatus();
    });
    notifyStatus();
    return getBleStatus();
  }

  function disconnectBlePrinter() {
    try {
      if (bleDevice && bleDevice.gatt && bleDevice.gatt.connected) {
        bleDevice.gatt.disconnect();
      }
    } catch (_) {}
    bleDevice = null;
    bleCharacteristic = null;
    notifyStatus();
  }

  async function writeBleBytes(bytes) {
    if (!bleDevice || !bleDevice.gatt || !bleDevice.gatt.connected || !bleCharacteristic) {
      throw new Error("Bluetooth printer is not connected.");
    }
    const chunkSize = 100;
    const useNoResp = Boolean(bleCharacteristic.properties.writeWithoutResponse);
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const slice = bytes.slice(offset, offset + chunkSize);
      if (useNoResp && typeof bleCharacteristic.writeValueWithoutResponse === "function") {
        await bleCharacteristic.writeValueWithoutResponse(slice);
      } else {
        await bleCharacteristic.writeValue(slice);
      }
      await new Promise((r) => setTimeout(r, 18));
    }
  }

  function uint8ToBase64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function printViaRawBT(type, payload, paperWidth) {
    const bytes = global.PosBilling.buildEscPosBytes(type, payload, paperWidth);
    const b64 = uint8ToBase64(bytes);
    const uri = `rawbt:base64,${b64}`;
    const a = document.createElement("a");
    a.href = uri;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 400);
  }

  async function printViaBle(type, payload, paperWidth) {
    if (!getBleStatus().connected) {
      await connectBlePrinter();
    }
    const bytes = global.PosBilling.buildEscPosBytes(type, payload, paperWidth);
    await writeBleBytes(bytes);
  }

  function printViaBrowser(paperWidth) {
    document.body.classList.toggle("print-80mm", paperWidth === "80mm");
    document.body.classList.toggle("print-58mm", paperWidth !== "80mm");
    global.print();
  }

  async function shareOrCopyReceipt(type, payload, paperWidth) {
    const text =
      type === "bill"
        ? global.PosBilling.formatBillText(payload, paperWidth)
        : global.PosBilling.formatKotText(payload, paperWidth);
    const title =
      type === "bill"
        ? `Bill #${payload.bill_number || ""} - ${payload.restaurant_name || "POS"}`
        : `KOT #${payload.kot_number || ""}`;

    if (navigator.share) {
      try {
        await navigator.share({ title, text });
        return "shared";
      } catch (err) {
        if (err && err.name === "AbortError") return "cancelled";
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return "copied";
    }
    // Legacy textarea fallback
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    return "copied";
  }

  async function testPrintBle(restaurantName, paperWidth) {
    const testPayload = {
      restaurant_name: restaurantName || "Happi Family Dhaba",
      bill_number: "TEST",
      token_number: "1",
      order_type: "Parcel",
      created_at: global.PosStorage.nowIsoLocal(),
      currency: "₹",
      lines: [
        { name: "Printer Test Line", quantity: 1, unit_price: 100, line_total: 100 },
      ],
      subtotal: 100,
      tax_rate: 5,
      cgst_rate: 2.5,
      sgst_rate: 2.5,
      cgst_amount: 2.5,
      sgst_amount: 2.5,
      tax_amount: 5,
      round_off: 0,
      total: 105,
      payment_method: "Cash",
    };
    await printViaBle("bill", testPayload, paperWidth);
  }

  global.PosPrinter = {
    isBleSupported,
    getBleStatus,
    connectBlePrinter,
    disconnectBlePrinter,
    printViaBle,
    printViaRawBT,
    printViaBrowser,
    shareOrCopyReceipt,
    testPrintBle,
    setStatusListener: (fn) => {
      onStatusChange = fn;
    },
  };
})(window);
