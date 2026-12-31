"use strict";

/**
 * Venta sin conexión (ADR-011 de aledepov-platform), parte del proceso principal:
 * - Con el panel abierto: descarga la instantánea (catálogo, caja abierta, serie del equipo), envía la
 *   cola de ventas sin conexión en orden y comunica cuántas quedan (el servidor no deja cerrar la caja
 *   mientras haya pendientes).
 * - Sin conexión: la pantalla src/offline-pos.html vende con la instantánea guardada, apunta la venta en
 *   la cola (en disco, antes de imprimir) e imprime el ticket con su QR tributario.
 *
 * Las llamadas a la API se hacen DESDE la página del panel (executeJavaScript en su origen): van con la
 * sesión del TPV y la cabecera Origin del panel, como cualquier otra petición suya. La aplicación no
 * guarda ni maneja cookies ni credenciales.
 */
const path = require("node:path");
const qrcode = require("qrcode-generator");
const store = require("./offline-store");

/** Cada cuánto se intenta enviar la cola con el panel abierto. */
const SYNC_EVERY_MS = 30_000;
/** Cada cuánto se renueva la instantánea con el panel abierto (el catálogo entero: no cada 30 s). */
const SNAPSHOT_EVERY_MS = 10 * 60_000;

/** SVG del QR (nivel M, zona de silencio de 4 módulos): solo el trazado, la página lo dibuja. */
function qrPath(value) {
  const qr = qrcode(0, "M");
  qr.addData(value, "Byte");
  qr.make();
  const count = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < count; r++) for (let c = 0; c < count; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
  return { size: count + 8, d };
}

/** fetch desde la página del panel (mismo origen, su sesión). Nunca lanza: { status, data }. */
function panelFetch(wc, method, apiPath, body) {
  const init =
    body === undefined
      ? `{ method: ${JSON.stringify(method)}, credentials: "same-origin", cache: "no-store" }`
      : `{ method: ${JSON.stringify(method)}, credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} }`;
  const script = `(async () => {
    try {
      const r = await fetch(${JSON.stringify(`/api/v1${apiPath}`)}, ${init});
      let data = null;
      try { data = await r.json(); } catch {}
      return { status: r.status, data };
    } catch { return { status: 0, data: null }; }
  })()`;
  return wc.executeJavaScript(script, true).catch(() => ({ status: 0, data: null }));
}

function message(data, fallback) {
  const m = data && typeof data === "object" ? data.message : null;
  return typeof m === "string" && m ? m.slice(0, 300) : fallback;
}

/**
 * @param {{ dir: string, isPanel: (wc: Electron.WebContents) => boolean }} opts
 */
function createOfflineSync({ dir, isPanel }) {
  let running = null;
  let lastSnapshotAt = 0;
  let lastError = null;
  let reportedPending = null;

  async function syncOnce(wc, { forceSnapshot = false } = {}) {
    if (!wc || wc.isDestroyed() || !isPanel(wc)) return;
    const queue = store.readQueue(dir);
    let left = queue;
    if (queue.length) {
      for (const batch of store.batches(queue)) {
        const res = await panelFetch(wc, "POST", "/pos/offline/sales", { sales: batch.map(store.toWire) });
        if (res.status === 401 || (res.status === 403 && res.data?.state === "clerk_required")) {
          lastError = "Identifícate en el TPV para enviar las ventas sin conexión pendientes.";
          return;
        }
        if (res.status !== 200 || !res.data || !Array.isArray(res.data.accepted)) {
          lastError = message(res.data, "No se pudieron enviar las ventas sin conexión; se reintenta enseguida.");
          return;
        }
        left = store.removeAccepted(
          dir,
          res.data.accepted.map((a) => a.numSerie),
        );
        if (res.data.rejected) {
          const r = res.data.rejected;
          lastError = `No se aceptó la venta nº ${r.number}: ${message(r, "motivo desconocido")}`;
          break;
        }
        lastError = null;
      }
    } else {
      lastError = null;
    }
    // El servidor bloquea el cierre de caja mientras este equipo tenga ventas sin enviar.
    if (reportedPending !== left.length) {
      const p = await panelFetch(wc, "POST", "/pos/offline/pending", { pending: left.length });
      if (p.status === 204) reportedPending = left.length;
    }
    if (forceSnapshot || queue.length !== left.length || Date.now() - lastSnapshotAt > SNAPSHOT_EVERY_MS) {
      const snap = await panelFetch(wc, "GET", "/pos/offline/snapshot");
      if (snap.status === 200 && snap.data && typeof snap.data === "object") {
        store.saveSnapshot(dir, snap.data);
        lastSnapshotAt = Date.now();
      }
    }
  }

  /** Una sola sincronización a la vez; las demás esperan a la que está en marcha. */
  function sync(wc, opts) {
    if (!running) {
      running = syncOnce(wc, opts)
        .catch((e) => {
          lastError = `Error al sincronizar: ${String(e?.message ?? e).slice(0, 200)}`;
        })
        .finally(() => {
          running = null;
        });
    }
    return running;
  }

  function status() {
    return { pending: store.readQueue(dir).length, lastError };
  }

  /** Lo que necesita la pantalla de venta sin conexión. */
  function state() {
    const snapshot = store.loadSnapshot(dir);
    return {
      cannotSell: store.cannotSell(snapshot),
      snapshot,
      ...status(),
    };
  }

  /** Vende: precios de la instantánea, cola en disco y después el ticket (con su QR). */
  function sell(cart, payment) {
    const snapshot = store.loadSnapshot(dir);
    const sale = store.buildSale(snapshot, store.readQueue(dir), cart, payment);
    store.appendSale(dir, sale);
    const url = store.qrUrl(snapshot.issuer.environment, snapshot.issuer.nif, sale.numSerie, sale.soldAt, sale.total);
    return { sale, qr: qrPath(url), qrUrl: url };
  }

  return { SYNC_EVERY_MS, sync, status, state, sell, device: () => store.loadDevice(dir), saveDevice: (p) => store.saveDevice(dir, p) };
}

module.exports = { createOfflineSync, qrPath, offlineDir: (userData) => path.join(userData, "offline") };
