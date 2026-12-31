"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const store = require("../src/offline-store");
const { createOfflineSync, qrPath } = require("../src/offline-sync");

// Datos ficticios.
const P1 = "11111111-1111-4111-8111-111111111111";
const snapshot = () => ({
  enabled: true,
  generatedAt: new Date().toISOString(),
  device: { id: "33333333-3333-4333-8333-333333333333", name: "Mostrador", series: "XA", nextNumber: 1, year: store.madridYear(new Date()) },
  session: { id: "44444444-4444-4444-8444-444444444444", registerCode: "MAIN", openedAt: new Date().toISOString() },
  issuer: { nif: "B00000000", legalName: "Tienda de Prueba S.L.", tradeName: null, address: null, phone: null, environment: "pruebas" },
  products: [{ id: P1, sku: "FUNDA", barcodes: [], name: "Funda", price: "12.10", taxRate: "21.00" }],
});

/**
 * Página del panel simulada: ejecuta el código que inyecta la aplicación (executeJavaScript) con un fetch
 * que responde como la API. Así se prueba también ese código.
 */
function fakePanel(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ method: init.method, url, body, credentials: init.credentials });
    const { status, data } = await handler(init.method, url, body);
    return { status, json: async () => (data === undefined ? Promise.reject(new Error("sin cuerpo")) : data) };
  };
  return {
    calls,
    isDestroyed: () => false,
    getURL: () => "https://panel.example.test/tpv/tienda",
    executeJavaScript: (code) => vm.runInNewContext(code, { fetch }),
  };
}

function setup(n) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tpvap-sync-"));
  store.saveSnapshot(dir, snapshot());
  const sync = createOfflineSync({ dir, isPanel: () => true });
  for (let i = 0; i < n; i++) sync.sell([{ productId: P1, quantity: "1" }], { method: "card" });
  return { dir, sync };
}

test("vender: la venta queda en la cola con su número y el QR", () => {
  const { dir, sync } = setup(0);
  const r = sync.sell([{ productId: P1, quantity: "2" }], { method: "cash", amountTendered: "25" });
  assert.match(r.sale.numSerie, /^XA\d{4}-000001$/);
  assert.match(r.qrUrl, /ValidarQR\?nif=B00000000&numserie=XA\d{4}-000001&fecha=\d{2}-\d{2}-\d{4}&importe=24\.20$/);
  assert.ok(r.qr.size > 20 && r.qr.d.startsWith("M"));
  assert.equal(store.readQueue(dir).length, 1);
  assert.equal(sync.status().pending, 1);
});

test("con el panel: envía la cola, quita las aceptadas, comunica 0 pendientes y renueva el catálogo", async () => {
  const { dir, sync } = setup(2);
  const fresh = { ...snapshot(), products: [] };
  const wc = fakePanel((method, url, body) => {
    if (url.endsWith("/pos/offline/sales")) {
      return { status: 200, data: { accepted: body.sales.map((s) => ({ numSerie: store.readQueue(dir).find((q) => q.number === s.number).numSerie })), rejected: null } };
    }
    if (url.endsWith("/pos/offline/pending")) return { status: 204 };
    if (url.endsWith("/pos/offline/snapshot")) return { status: 200, data: fresh };
    return { status: 404, data: {} };
  });
  await sync.sync(wc);
  assert.deepEqual(
    wc.calls.map((c) => `${c.method} ${c.url}`),
    ["POST /api/v1/pos/offline/sales", "POST /api/v1/pos/offline/pending", "GET /api/v1/pos/offline/snapshot"],
  );
  assert.ok(wc.calls.every((c) => c.credentials === "same-origin"));
  // Lo que se envía es solo lo del contrato, sin datos del ticket.
  assert.deepEqual(Object.keys(wc.calls[0].body.sales[0]).sort(), ["lines", "number", "payment", "sessionId", "soldAt", "total"]);
  assert.deepEqual(wc.calls[1].body, { pending: 0 });
  assert.equal(store.readQueue(dir).length, 0);
  assert.deepEqual(store.loadSnapshot(dir).products, []);
  assert.deepEqual(sync.status(), { pending: 0, lastError: null });
});

test("si el servidor rechaza una venta, la cola se para ahí y se conserva", async () => {
  const { dir, sync } = setup(3);
  const q = store.readQueue(dir);
  const wc = fakePanel((method, url) => {
    if (url.endsWith("/pos/offline/sales")) {
      return { status: 200, data: { accepted: [{ numSerie: q[0].numSerie }], rejected: { number: q[1].number, message: "abre la caja" } } };
    }
    if (url.endsWith("/pos/offline/pending")) return { status: 204 };
    return { status: 200, data: snapshot() };
  });
  await sync.sync(wc);
  assert.deepEqual(
    store.readQueue(dir).map((s) => s.number),
    [2, 3],
  );
  assert.deepEqual(wc.calls.find((c) => c.url.endsWith("/pending")).body, { pending: 2 });
  assert.match(sync.status().lastError, /nº 2: abre la caja/);
});

test("sin dependiente identificado o sin red no se pierde nada", async () => {
  const { dir, sync } = setup(1);
  await sync.sync(fakePanel(() => ({ status: 403, data: { state: "clerk_required" } })));
  assert.match(sync.status().lastError, /Identifícate/);
  await sync.sync(
    fakePanel(() => {
      throw new Error("sin red");
    }),
  );
  assert.equal(store.readQueue(dir).length, 1);
  assert.match(sync.status().lastError, /No se pudieron enviar/);
});

test("fuera del panel no se sincroniza", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tpvap-sync-"));
  const sync = createOfflineSync({ dir, isPanel: () => false });
  const wc = fakePanel(() => ({ status: 200, data: {} }));
  await sync.sync(wc);
  assert.equal(wc.calls.length, 0);
});

test("QR: trazado con la zona de silencio", () => {
  const q = qrPath("https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B00000000");
  assert.ok(q.size >= 29);
  assert.match(q.d, /^M\d+ \d+h1v1h-1z/);
});
