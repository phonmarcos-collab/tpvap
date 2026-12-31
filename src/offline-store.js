"use strict";

/**
 * Venta sin conexión (ADR-011 de aledepov-platform): datos guardados en este equipo y cálculos.
 * Sin Electron (se prueba con `node --test`).
 *
 * %APPDATA%\TPVAP\offline\
 *   snapshot.json  instantánea del servidor: catálogo vendible, emisor, caja abierta y serie del equipo.
 *   queue.jsonl    ventas sin conexión pendientes de enviar, una por línea, en orden de número. Se escribe
 *                  con fsync ANTES de imprimir el ticket y solo se quitan las que el servidor confirma.
 *   device.json    impresora y códigos del cajón que usó el panel por última vez (no secretos).
 *
 * Importes en céntimos enteros (nunca coma flotante), con el mismo redondeo que la API.
 */
const fs = require("node:fs");
const path = require("node:path");

const SNAPSHOT = "snapshot.json";
const QUEUE = "queue.jsonl";
const DEVICE = "device.json";
/** Instantánea demasiado vieja: precios y caja pueden haber cambiado; no se vende con ella. */
const SNAPSHOT_MAX_AGE_MS = 48 * 60 * 60 * 1000;
/** Límite de una factura simplificada (art. 4.1 RD 1619/2012), IVA incluido, en céntimos. */
const TICKET_LIMIT_CENTS = 40000;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** Escritura atómica: archivo temporal, fsync y renombrado. */
function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- importes */

/** "12.1" → 1210. Lanza si no es un importe válido (hasta 2 decimales, no negativo). */
function toCents(value) {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!m) throw new Error(`Importe no válido: ${value}`);
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

/** 1210 → "12.10". */
function fromCents(c) {
  const sign = c < 0 ? "-" : "";
  const a = Math.abs(c);
  return `${sign}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}

/** "1.5" → 1500 (milésimas). Cantidad > 0, hasta 3 decimales. */
function toMilli(value) {
  const m = /^(\d{1,8})(?:\.(\d{1,3}))?$/.exec(String(value).trim());
  if (!m) throw new Error(`Cantidad no válida: ${value}`);
  const v = Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0"));
  if (v <= 0) throw new Error("La cantidad debe ser mayor que cero");
  return v;
}

/** 1500 → "1.5"; 2000 → "2". */
function fromMilli(v) {
  const int = Math.floor(v / 1000);
  const dec = String(v % 1000).padStart(3, "0").replace(/0+$/, "");
  return dec ? `${int}.${dec}` : String(int);
}

/** Tipo de IVA "21.00" → 2100 (centésimas de punto). */
function toRate(value) {
  const m = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!m) throw new Error(`Tipo de IVA no válido: ${value}`);
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

/** División entera redondeando la mitad hacia arriba (positivos), como round() de PostgreSQL. */
const divRound = (num, den) => Math.floor((2 * num + den) / (2 * den));

/**
 * Totales de un ticket con precios IVA incluido, como la API:
 * línea = round(cantidad × precio, 2) − descuento; por tipo, base = round(importe / (1 + tipo/100), 2).
 */
function totals(lines) {
  const out = [];
  const byRate = new Map();
  for (const l of lines) {
    const gross = divRound(toMilli(l.quantity) * toCents(l.unitPrice), 1000);
    const discount = l.discount ? toCents(l.discount) : 0;
    if (discount > gross) throw new Error("El descuento supera el importe de la línea");
    const total = gross - discount;
    const rate = toRate(l.taxRate);
    out.push({ ...l, lineTotalCents: total });
    byRate.set(rate, (byRate.get(rate) ?? 0) + total);
  }
  const taxes = [...byRate.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([rate, gross]) => {
      const base = divRound(gross * 10000, 10000 + rate);
      return { rate, base, tax: gross - base };
    });
  const total = taxes.reduce((s, t) => s + t.base + t.tax, 0);
  return { lines: out, taxes, totalCents: total };
}

/* --------------------------------------------------------------------------- fechas */

function madridParts(date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? "";
  return { year: Number(get("year")), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
}

const madridYear = (date) => madridParts(date).year;

/* ------------------------------------------------------------------------ instantánea */

function loadSnapshot(dir) {
  return readJson(path.join(dir, SNAPSHOT));
}

function saveSnapshot(dir, snapshot) {
  ensureDir(dir);
  writeAtomic(path.join(dir, SNAPSHOT), JSON.stringify(snapshot));
}

/**
 * ¿Se puede vender sin conexión con esta instantánea? Devuelve null si sí, o el motivo si no.
 */
function cannotSell(snapshot, now = new Date()) {
  if (!snapshot) return "Este equipo aún no ha descargado el catálogo: conéctalo al menos una vez con la caja abierta.";
  if (!snapshot.enabled) return "La venta sin conexión está desactivada (Configuración del panel).";
  if (!snapshot.device?.series) return "Este equipo no tiene serie para vender sin conexión (Configuración del panel).";
  if (!snapshot.session) return "La caja estaba cerrada al perder la conexión: sin conexión no se abre la caja.";
  if (!snapshot.issuer) return "Faltan los datos fiscales del emisor.";
  const age = now.getTime() - new Date(snapshot.generatedAt).getTime();
  if (!(age < SNAPSHOT_MAX_AGE_MS)) return "El catálogo guardado tiene más de 48 horas: conecta el equipo para renovarlo.";
  return null;
}

/* ----------------------------------------------------------------------------- cola */

function readQueue(dir) {
  let text = "";
  try {
    text = fs.readFileSync(path.join(dir, QUEUE), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // Línea cortada por un apagón a mitad de escritura: se ignora (no llegó a imprimirse).
    }
  }
  return out;
}

/** Añade una venta y la fuerza al disco antes de devolver (el ticket se imprime después). */
function appendSale(dir, sale) {
  ensureDir(dir);
  const fd = fs.openSync(path.join(dir, QUEUE), "a");
  try {
    fs.writeSync(fd, `${JSON.stringify(sale)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Quita de la cola las ventas confirmadas por el servidor (por su número completo, XA2027-000005). */
function removeAccepted(dir, numSeries) {
  const done = new Set(numSeries);
  const left = readQueue(dir).filter((s) => !done.has(s.numSerie));
  writeAtomic(path.join(dir, QUEUE), left.map((s) => `${JSON.stringify(s)}\n`).join(""));
  return left;
}

/**
 * Lotes para enviar: en orden, como mucho 50 ventas y unos 80 KB por envío (la API admite 100 KB).
 */
function batches(queue, maxBytes = 80_000) {
  const out = [];
  let cur = [];
  let size = 0;
  for (const sale of queue) {
    const bytes = Buffer.byteLength(JSON.stringify(toWire(sale)));
    if (cur.length && (cur.length >= 50 || size + bytes > maxBytes)) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(sale);
    size += bytes;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Siguiente número de la serie: el mayor entre el que dice el servidor (instantánea del mismo año) y el
 * siguiente al último de la cola de ese año. Cambio de año: vuelve a empezar en 1.
 */
function nextNumber(snapshot, queue, now = new Date()) {
  const year = madridYear(now);
  const fromServer = snapshot?.device?.year === year ? snapshot.device.nextNumber : 1;
  const inQueue = queue.filter((s) => s.year === year).reduce((m, s) => Math.max(m, s.number + 1), 1);
  return { year, number: Math.max(fromServer, inQueue) };
}

/* ------------------------------------------------------------------- impresora y cajón */

function loadDevice(dir) {
  return readJson(path.join(dir, DEVICE)) ?? {};
}

function saveDevice(dir, patch) {
  ensureDir(dir);
  const next = { ...loadDevice(dir), ...patch };
  writeAtomic(path.join(dir, DEVICE), JSON.stringify(next));
  return next;
}

/* ------------------------------------------------------------------------- la venta */

/**
 * Construye la venta a partir del carrito con los precios de la instantánea (nunca con los que mande la
 * pantalla). Lanza con un mensaje para el dependiente si no se puede.
 */
function buildSale(snapshot, queue, cart, payment, now = new Date()) {
  const reason = cannotSell(snapshot, now);
  if (reason) throw new Error(reason);
  if (!Array.isArray(cart) || cart.length === 0) throw new Error("El ticket no tiene líneas");
  if (cart.length > 100) throw new Error("Como mucho 100 líneas por ticket");
  const byId = new Map(snapshot.products.map((p) => [p.id, p]));
  const lines = cart.map((c, i) => {
    const p = byId.get(c.productId);
    if (!p) throw new Error(`El artículo de la línea ${i + 1} no está en el catálogo guardado`);
    return {
      productId: p.id,
      quantity: fromMilli(toMilli(c.quantity)),
      unitPrice: fromCents(toCents(p.price)),
      ...(c.discount && toCents(c.discount) > 0 ? { discount: fromCents(toCents(c.discount)) } : {}),
      taxRate: p.taxRate,
      sku: p.sku,
      name: p.name,
    };
  });
  const t = totals(lines);
  if (t.totalCents <= 0) throw new Error("El total del ticket debe ser mayor que cero");
  if (t.totalCents > TICKET_LIMIT_CENTS) {
    throw new Error("Un ticket no puede superar 400,00 €: sin conexión no se hacen facturas completas");
  }
  let pay;
  let changeCents = null;
  if (payment?.method === "cash") {
    const tendered = toCents(payment.amountTendered);
    if (tendered < t.totalCents) throw new Error("El efectivo entregado no cubre el total");
    pay = { method: "cash", amountTendered: fromCents(tendered) };
    changeCents = tendered - t.totalCents;
  } else if (payment?.method === "card") {
    pay = { method: "card" };
  } else {
    throw new Error("Forma de pago no válida: efectivo o tarjeta");
  }
  const { year, number } = nextNumber(snapshot, queue, now);
  const numSerie = `${snapshot.device.series}${year}-${String(number).padStart(6, "0")}`;
  return {
    // Lo que se envía al servidor (OfflineSaleSchema).
    number,
    soldAt: now.toISOString(),
    sessionId: snapshot.session.id,
    lines: lines.map(({ sku: _s, name: _n, ...l }) => l),
    payment: pay,
    total: fromCents(t.totalCents),
    // Solo para el equipo (no se envía).
    year,
    numSerie,
    ticket: {
      lines: t.lines.map((l) => ({
        name: l.name,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        discount: l.discount ?? null,
        total: fromCents(l.lineTotalCents),
      })),
      taxes: t.taxes.map((x) => ({ rate: x.rate, base: fromCents(x.base), tax: fromCents(x.tax) })),
      change: changeCents === null ? null : fromCents(changeCents),
    },
  };
}

/** Lo que se envía al servidor de una venta de la cola. */
function toWire(sale) {
  return {
    number: sale.number,
    soldAt: sale.soldAt,
    sessionId: sale.sessionId,
    lines: sale.lines,
    payment: sale.payment,
    total: sale.total,
  };
}

/* ----------------------------------------------------------------------- QR tributario */

const QR_BASE = Object.freeze({
  pruebas: "https://prewww2.aeat.es/wlpl/TIKE-CONT/",
  produccion: "https://www2.agenciatributaria.gob.es/wlpl/TIKE-CONT/",
});

/** URL del QR tributario (especificación AEAT v0.5.0), la misma que genera el servidor. */
function qrUrl(environment, nif, numSerie, soldAt, total) {
  const base = QR_BASE[environment];
  if (!base) throw new Error("Entorno de la AEAT desconocido");
  const d = madridParts(new Date(soldAt));
  const fecha = `${d.day}-${d.month}-${d.year}`;
  const p = (k, v) => `${k}=${encodeURIComponent(String(v).trim())}`;
  return `${base}ValidarQR?${[p("nif", nif), p("numserie", numSerie), p("fecha", fecha), p("importe", total)].join("&")}`;
}

module.exports = {
  SNAPSHOT_MAX_AGE_MS,
  appendSale,
  batches,
  buildSale,
  cannotSell,
  fromCents,
  loadDevice,
  loadSnapshot,
  madridParts,
  madridYear,
  nextNumber,
  qrUrl,
  readQueue,
  removeAccepted,
  saveDevice,
  saveSnapshot,
  toCents,
  toWire,
  totals,
};
