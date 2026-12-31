"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const store = require("../src/offline-store");

// Datos ficticios (nunca datos reales en pruebas).
const NOW = new Date("2027-03-10T10:00:00Z");
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const snapshot = (over = {}) => ({
  enabled: true,
  generatedAt: "2027-03-10T09:00:00Z",
  device: { id: "33333333-3333-4333-8333-333333333333", name: "Mostrador", series: "XA", nextNumber: 5, year: 2027 },
  session: { id: "44444444-4444-4444-8444-444444444444", registerCode: "MAIN", openedAt: "2027-03-10T08:00:00Z" },
  issuer: { nif: "B00000000", legalName: "Tienda de Prueba S.L.", tradeName: null, address: null, phone: null, environment: "pruebas" },
  products: [
    { id: P1, sku: "FUNDA", barcodes: [{ code: "8400000000001", units: "1" }], name: "Funda", price: "12.10", taxRate: "21.00" },
    { id: P2, sku: "LIBRO", barcodes: [], name: "Libro", price: "10.40", taxRate: "4.00" },
  ],
  ...over,
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tpvap-offline-"));

test("importes en céntimos y desglose de IVA como la API", () => {
  const t = store.totals([
    { quantity: "3", unitPrice: "12.10", taxRate: "21.00", discount: "0.30" },
    { quantity: "1", unitPrice: "10.40", taxRate: "4.00" },
  ]);
  assert.equal(t.totalCents, 3600 + 1040);
  assert.deepEqual(
    t.taxes.map((x) => [x.rate, x.base, x.tax]),
    [
      [400, 1000, 40],
      [2100, 2975, 625],
    ],
  );
  assert.equal(store.fromCents(5), "0.05");
  assert.throws(() => store.toCents("1.234"));
});

test("cantidades con decimales redondean la línea a céntimos", () => {
  const t = store.totals([{ quantity: "0.333", unitPrice: "1.00", taxRate: "21.00" }]);
  assert.equal(t.lines[0].lineTotalCents, 33);
});

test("no se vende sin instantánea, desactivada, sin serie, con la caja cerrada o con datos viejos", () => {
  assert.match(store.cannotSell(null, NOW), /no ha descargado/);
  assert.match(store.cannotSell(snapshot({ enabled: false }), NOW), /desactivada/);
  assert.match(store.cannotSell(snapshot({ device: { ...snapshot().device, series: null } }), NOW), /serie/);
  assert.match(store.cannotSell(snapshot({ session: null }), NOW), /caja estaba cerrada/);
  assert.match(store.cannotSell(snapshot({ generatedAt: "2027-03-08T09:00:00Z" }), NOW), /48 horas/);
  assert.equal(store.cannotSell(snapshot(), NOW), null);
});

test("la venta usa los precios guardados, numera en orden y calcula el cambio", () => {
  const s = snapshot();
  const sale = store.buildSale(
    s,
    [],
    [{ productId: P1, quantity: "2", unitPrice: "0.01" }],
    { method: "cash", amountTendered: "30" },
    NOW,
  );
  assert.equal(sale.number, 5);
  assert.equal(sale.numSerie, "XA2027-000005");
  assert.equal(sale.total, "24.20");
  assert.equal(sale.lines[0].unitPrice, "12.10");
  assert.equal(sale.ticket.change, "5.80");
  assert.deepEqual(Object.keys(store.toWire(sale)).sort(), ["lines", "number", "payment", "sessionId", "soldAt", "total"]);
  assert.equal(sale.lines[0].name, undefined);
  // Con una venta en la cola, la siguiente es la 6 aunque la instantánea diga 5.
  const next = store.buildSale(s, [sale], [{ productId: P2, quantity: "1" }], { method: "card" }, NOW);
  assert.equal(next.number, 6);
  assert.equal(next.ticket.change, null);
});

test("cambio de año: la serie vuelve a empezar en 1", () => {
  const s = snapshot({ device: { ...snapshot().device, year: 2026, nextNumber: 90 } });
  assert.deepEqual(store.nextNumber(s, [{ year: 2026, number: 95 }], NOW), { year: 2027, number: 1 });
});

test("rechaza artículos desconocidos, efectivo insuficiente, más de 400 € y pagos raros", () => {
  const s = snapshot();
  assert.throws(() => store.buildSale(s, [], [{ productId: "x", quantity: "1" }], { method: "card" }, NOW), /no está en el catálogo/);
  assert.throws(
    () => store.buildSale(s, [], [{ productId: P1, quantity: "1" }], { method: "cash", amountTendered: "10" }, NOW),
    /no cubre/,
  );
  assert.throws(() => store.buildSale(s, [], [{ productId: P1, quantity: "34" }], { method: "card" }, NOW), /400,00/);
  assert.throws(() => store.buildSale(s, [], [{ productId: P1, quantity: "1" }], { method: "bizum" }, NOW), /Forma de pago/);
  assert.throws(() => store.buildSale(s, [], [], { method: "card" }, NOW), /no tiene líneas/);
});

test("la cola se guarda en disco, ignora una línea cortada y quita solo las confirmadas", () => {
  const dir = tmp();
  const s = snapshot();
  const a = store.buildSale(s, [], [{ productId: P1, quantity: "1" }], { method: "card" }, NOW);
  store.appendSale(dir, a);
  const b = store.buildSale(s, store.readQueue(dir), [{ productId: P2, quantity: "1" }], { method: "card" }, NOW);
  store.appendSale(dir, b);
  fs.appendFileSync(path.join(dir, "queue.jsonl"), '{"number":7,"ye');
  assert.deepEqual(
    store.readQueue(dir).map((x) => x.number),
    [5, 6],
  );
  const left = store.removeAccepted(dir, ["XA2027-000005"]);
  assert.deepEqual(
    left.map((x) => x.number),
    [6],
  );
  assert.deepEqual(
    store.readQueue(dir).map((x) => x.number),
    [6],
  );
});

test("instantánea y datos del equipo se guardan de forma atómica", () => {
  const dir = tmp();
  store.saveSnapshot(dir, snapshot());
  assert.equal(store.loadSnapshot(dir).device.series, "XA");
  assert.deepEqual(store.saveDevice(dir, { printer: "TM-T20" }), { printer: "TM-T20" });
  assert.deepEqual(store.saveDevice(dir, { drawer: [27, 112, 0] }), { printer: "TM-T20", drawer: [27, 112, 0] });
  assert.equal(fs.existsSync(path.join(dir, "snapshot.json.tmp")), false);
});

test("URL del QR tributario con fecha de Madrid", () => {
  const url = store.qrUrl("pruebas", "B00000000", "XA2027-000005", "2027-03-10T23:30:00Z", "24.20");
  assert.equal(
    url,
    "https://prewww2.aeat.es/wlpl/TIKE-CONT/ValidarQR?nif=B00000000&numserie=XA2027-000005&fecha=11-03-2027&importe=24.20",
  );
  assert.throws(() => store.qrUrl("otro", "B", "X", NOW.toISOString(), "1.00"));
});

test("lotes en orden de hasta 50 ventas", () => {
  const s = snapshot();
  const queue = [];
  for (let i = 0; i < 120; i++) queue.push(store.buildSale(s, queue, [{ productId: P1, quantity: "1" }], { method: "card" }, NOW));
  const b = store.batches(queue);
  assert.deepEqual(
    b.map((x) => x.length),
    [50, 50, 20],
  );
  assert.equal(b[1][0].number, 55);
  assert.deepEqual(
    store.batches(queue.slice(0, 3), 10).map((x) => x.length),
    [1, 1, 1],
  );
});
