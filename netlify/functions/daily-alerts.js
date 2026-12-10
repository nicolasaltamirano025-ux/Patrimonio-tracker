// Netlify Scheduled Function (v2 syntax) — runs once a day, once PER USER
// (each top-level key under patrimonio/ is a Firebase Auth uid), and decides
// which email alerts to send to that user: (1) recordatorio general el día 7,
// (2) alertas de vencimiento por deuda según `diaNotificacion`, (3) alerta
// predictiva de Revolut 5 días antes de la fecha proyectada de llegar a su
// tope, (4) alerta de tope personalizado por cuenta, (5) recordatorio mensual
// de acción. Los correos se mandan al correo de Firebase Auth de cada quien,
// no a una sola dirección fija.
//
// Required env vars (set in Netlify → Site settings → Environment variables):
//   FIREBASE_SERVICE_ACCOUNT_B64  base64 of the Firebase service account JSON
//   FIREBASE_DB_URL               e.g. https://xxx-default-rtdb.firebaseio.com
//   RESEND_API_KEY                Resend API key
//   ALERT_FROM_EMAIL              e.g. alerts@yourdomain.com (verified in Resend)
//   ANTHROPIC_API_KEY             (opcional) agrega un análisis con IA al resumen mensual de gastos
//
// (6) El día 1 de cada mes, resumen de gastos del mes anterior por categoría y tarjeta.

import admin from 'firebase-admin';
import { resumenMes, mesAnterior, nombreMes, mesDe, fmtMXN, contextoGastos, limiteEfectivo } from '../lib/gastos.js';
import { llamarClaude } from '../lib/claude.js';
import { tipoCambioUsuario } from '../lib/tipoCambio.js';

function initAdmin() {
  if (admin.apps.length) return admin.app();
  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  if (!b64) throw new Error('Falta FIREBASE_SERVICE_ACCOUNT_B64');
  const serviceAccount = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  return admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DB_URL,
  });
}

const MXN = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });
const fmtMoney = (n) => (n === null || n === undefined || Number.isNaN(n)) ? 'pendiente de confirmar' : MXN.format(n);
// Montos de una deuda en su propia moneda (las tarjetas de EE.UU. tienen moneda 'USD').
const fmtDeuda = (n, deuda) => (deuda?.moneda === 'USD' && n != null && !Number.isNaN(n))
  ? 'US$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  : fmtMoney(n);

function mexicoCityToday() {
  // El scheduler corre en UTC; convertimos a la fecha calendario de CDMX (UTC-6, sin horario de verano).
  const now = new Date(Date.now() - 6 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10); // YYYY-MM-DD
}

function addDaysISO(dateISO, n) {
  const d = new Date(dateISO + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Cada usuario tiene su propio árbol de datos bajo patrimonio/{uid}/...
function uRoot(uid, path) { return 'patrimonio/' + uid + (path ? '/' + path : ''); }

// Uso de línea de crédito arriba del cual se avisa (referencia de buró). Igual que UMBRAL_USO en index.html.
const UMBRAL_USO = 0.30;

function movingAverage(historialInteres, windowDays = 7) {
  const entries = Object.values(historialInteres || {})
    .filter((e) => typeof e.monto === 'number')
    .sort((a, b) => new Date(a.fecha) - new Date(b.fecha));
  if (!entries.length) return null;
  const recent = entries.slice(-windowDays);
  return recent.reduce((s, e) => s + e.monto, 0) / recent.length;
}

function revolutAlertDate(cuenta) {
  const tope = cuenta?.tasas?.[0]?.hasta ?? 25000;
  if (!cuenta || cuenta.saldo >= tope) return null;
  const avg = movingAverage(cuenta.historialInteres, 7);
  if (!avg || avg <= 0) return null;
  const diasRestantes = Math.ceil((tope - cuenta.saldo) / avg);
  const fechaProyectada = addDaysISO(mexicoCityToday(), diasRestantes);
  return { fechaProyectada, fechaAlerta: addDaysISO(fechaProyectada, -5), tope };
}

async function sendEmail({ to, subject, html }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: process.env.ALERT_FROM_EMAIL,
      to: [to],
      subject,
      html,
    }),
  });
  if (!res.ok) throw new Error(`Resend error ${res.status}: ${await res.text()}`);
}

function buildSummaryEmail(rendimientos, deudas, tc) {
  const totalRendimientos = Object.values(rendimientos || {}).reduce((s, c) => {
    if (c.tipo === 'grupo_colector') return s + Object.values(c.cuentas || {}).reduce((s2, sc) => s2 + sc.saldo, 0);
    return s + (c.saldo || 0);
  }, 0);
  const deudasArr = Object.values(deudas || {});
  // Las deudas en dólares se convierten a pesos con el tipo de cambio del día; sin él, quedan fuera.
  const enUSDsinTC = deudasArr.filter((d) => !d.montoPendiente && d.moneda === 'USD' && !tc?.usdMxn);
  const totalDeudas = deudasArr.filter((d) => !d.montoPendiente && !enUSDsinTC.includes(d))
    .reduce((s, d) => s + (d.montoTotal || 0) * (d.moneda === 'USD' ? tc.usdMxn : 1), 0);
  const pendientes = deudasArr.filter((d) => d.montoPendiente).map((d) => d.institucion).concat(enUSDsinTC.map((d) => `${d.institucion} (en dólares, sin tipo de cambio)`));
  const html = `
    <h2>Resumen mensual de patrimonio</h2>
    <p><b>Rendimientos:</b> ${fmtMoney(totalRendimientos)}</p>
    <p><b>Deudas conocidas:</b> ${fmtMoney(totalDeudas)}</p>
    <p><b>Patrimonio neto:</b> ${fmtMoney(totalRendimientos - totalDeudas)}</p>
    ${pendientes.length ? `<p><i>No incluido (monto pendiente de confirmar): ${pendientes.join(', ')}</i></p>` : ''}
  `;
  return { key: 'resumen_mensual', subject: 'Patrimonio Tracker — Resumen mensual', html };
}

// Resumen de gastos del mes anterior. El análisis con IA es opcional: si no hay
// ANTHROPIC_API_KEY o la llamada falla/tarda, el correo sale igual sin ese párrafo.
const ANALISIS_SCHEMA = {
  type: 'object',
  properties: { analisis: { type: 'string' } },
  required: ['analisis'],
  additionalProperties: false,
};

async function analisisMensualIA(gastos, deudas, mes, hoy) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const { data } = await llamarClaude({
      system: `Eres el asistente de finanzas personales de una app en México (montos en MXN). Escribe en español de México, tono cercano y directo, texto plano sin markdown. Usa solo los datos dados; no inventes cifras.\n\n${contextoGastos(gastos, deudas, hoy, { diasDetalle: 45, maxDetalle: 250 })}`,
      messages: [{ role: 'user', content: `Escribe un análisis breve (máximo 120 palabras) de mis gastos de ${nombreMes(mes)} (${mes}): en qué se fue la mayor parte del dinero, qué cambió contra el mes anterior, y 1 o 2 sugerencias concretas para el mes que empieza.` }],
      schema: ANALISIS_SCHEMA,
      maxTokens: 3000,
      effort: 'low',
      timeoutMs: 15000,
    });
    return data.analisis || null;
  } catch (err) {
    console.error('analisisMensualIA:', err.message);
    return null;
  }
}

function filasHtml(pares, total) {
  return pares.map(([nombre, monto]) =>
    `<tr><td style="padding:2px 12px 2px 0;">${nombre}</td><td style="text-align:right;padding:2px 12px 2px 0;">${fmtMXN(monto)}</td><td style="text-align:right;color:#666;">${total > 0 ? Math.round(monto / total * 100) : 0}%</td></tr>`
  ).join('');
}

function buildGastosMensualEmail(gastos, deudas, mes, analisis) {
  const r = resumenMes(gastos, mes, deudas);
  const previo = resumenMes(gastos, mesAnterior(mes), deudas);
  let comparacion = '';
  if (previo.total > 0) {
    const delta = (r.total - previo.total) / previo.total * 100;
    comparacion = `<p>${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta).toFixed(1)}% vs ${nombreMes(previo.mes)} (${fmtMXN(previo.total)})</p>`;
  }
  const html = `
    <h2>Tus gastos de ${nombreMes(mes)}</h2>
    <p><b>Total:</b> ${fmtMXN(r.total)} en ${r.count} gasto${r.count === 1 ? '' : 's'}</p>
    ${r.totalUSD ? `<p>De eso, US$${r.totalUSD.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} se pagaron en dólares (convertidos al tipo de cambio de cada día).</p>` : ''}
    ${comparacion}
    <h3>Por categoría</h3>
    <table>${filasHtml(r.porCategoria, r.total)}</table>
    <h3>Por tarjeta</h3>
    <table>${filasHtml(r.porTarjeta, r.total)}</table>
    ${analisis ? `<h3>Análisis</h3><p>${analisis.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]).replace(/\n/g, '<br>')}</p>` : ''}
  `;
  return { key: `gastos_mensual_${mes}`, subject: `Patrimonio Tracker — Tus gastos de ${nombreMes(mes)}`, html };
}

function buildDebtAlert(deuda) {
  const html = `
    <h2>Recordatorio de pago — ${deuda.institucion}</h2>
    <p>Monto: ${fmtDeuda(deuda.montoTotal, deuda)}</p>
    <p>Pago mensual: ${deuda.pagoMensualPendiente || deuda.pagoMensual == null ? 'no definido' : fmtDeuda(deuda.pagoMensual, deuda)}</p>
    ${deuda.diaVencimiento ? `<p>Vence el día ${deuda.diaVencimiento}</p>` : ''}
  `;
  return { key: `deuda_${deuda.institucion}`, subject: `Patrimonio Tracker — Recordatorio: ${deuda.institucion}`, html };
}

function buildRevolutAlert(proj) {
  const html = `
    <h2>Revolut está por llegar a su tope</h2>
    <p>Fecha proyectada de llegar a ${fmtMoney(proj.tope)}: <b>${proj.fechaProyectada}</b></p>
    <p>La tasa del excedente sobre ${fmtMoney(proj.tope)} sigue pendiente de confirmar. Considera detener aportaciones adicionales o mover el excedente mientras confirmas la tasa.</p>
  `;
  return { key: 'revolut_predictivo', subject: 'Patrimonio Tracker — Revolut cerca de su tope', html };
}

function buildTopeAlert(cuenta, id, proj) {
  const html = `
    <h2>${cuenta.nombre} está por llegar a tu tope</h2>
    <p>Fecha proyectada de llegar a ${fmtMoney(proj.monto)}: <b>${proj.fechaProyectada}</b></p>
  `;
  return { key: `tope_${id}`, subject: `Patrimonio Tracker — ${cuenta.nombre} cerca de tu tope`, html };
}

function buildTopeReachedAlert(cuenta, id, monto) {
  const html = `<h2>${cuenta.nombre} ya llegó a ${fmtMoney(monto)}</h2><p>El saldo actual ya alcanzó el tope que configuraste para esta cuenta.</p>`;
  return { key: `tope_alcanzado_${id}`, subject: `Patrimonio Tracker — ${cuenta.nombre} llegó a su tope`, html };
}

function buildUsoAltoAlert(deuda, id, pct, limite) {
  const exceso = deuda.montoTotal - limite * UMBRAL_USO;
  const html = `
    <h2>${deuda.institucion} pasó el 30% de su límite</h2>
    <p>Uso actual: <b>${(pct * 100).toFixed(1)}%</b> — ${fmtDeuda(deuda.montoTotal, deuda)} de ${fmtDeuda(limite, deuda)}.</p>
    <p>Para volver a 30% necesitas bajarla ${fmtDeuda(exceso, deuda)}. Arriba de 30% de uso ya pesa en tu historial de crédito.</p>
  `;
  return { key: `uso30_${id}`, subject: `Patrimonio Tracker — ${deuda.institucion} pasó el 30% de su límite`, html };
}

function buildActionReminderEmail(cuenta, id) {
  const html = `<h2>Recordatorio — ${cuenta.nombre}</h2><p>${cuenta.recordatorioAccion.nota || 'Revisar esta cuenta.'}</p>`;
  return { key: `accion_${id}`, subject: `Patrimonio Tracker — Recordatorio: ${cuenta.nombre}`, html };
}

// Cuánto genera UNA cuenta hoy, con base en su saldo y tasa actuales. Misma
// lógica que dailyGrowthForAccount() en index.html — mantenlas iguales si se
// edita una. El excedente de Revolut sobre su tope no cuenta mientras su tasa
// siga pendiente; Klar cuenta el interés total del grupo (fluya donde fluya);
// una cuenta "no_compuesto" (ej. Finsus) genera con su propia tasa, pero ese
// monto se deposita en otra cuenta (ver computeDailyGrowth), no en sí misma.
function dailyGrowthForAccount(cuenta) {
  if (cuenta.tipo === 'grupo_colector') {
    return Object.values(cuenta.cuentas || {}).reduce((s, c) => s + (c.saldo || 0) * ((c.tasaAnual || 0) / 365), 0);
  }
  if (cuenta.tipo === 'escalonado_predictivo') {
    const tope = cuenta.tasas?.[0]?.hasta ?? Infinity;
    const tasa1 = cuenta.tasas?.[0]?.tasaAnual ?? 0;
    return Math.min(cuenta.saldo || 0, tope) * (tasa1 / 365);
  }
  return (cuenta.saldo || 0) * ((cuenta.tasaAnual || 0) / 365);
}

function totalDailyGain(rendimientos) {
  return Object.values(rendimientos || {}).reduce((s, c) => s + dailyGrowthForAccount(c), 0);
}

// Cuánto recibe la cuenta `id` hoy de otras cuentas "no_compuesto" que apuntan a ella.
function dailyInflow(id, rendimientos) {
  let total = 0;
  for (const c of Object.values(rendimientos || {})) {
    if (c.tipo === 'no_compuesto' && c.cuentaDestinoId === id) total += dailyGrowthForAccount(c);
  }
  return total;
}

function balanceHoy(cuenta) {
  if (cuenta.tipo === 'grupo_colector') return Object.values(cuenta.cuentas || {}).reduce((s, c) => s + (c.saldo || 0), 0);
  return cuenta.saldo || 0;
}

// Hace crecer el saldo REAL de cada cuenta con el interés de hoy (una vez al
// día). En Klar, el interés de las 3 subcuentas se deposita completo en la
// cuenta colectora (la que no tiene destinoInteresId) — c1 y c2 mantienen su
// principal. Una cuenta "no_compuesto" (ej. Finsus) nunca crece su propio
// saldo: lo que genera se deposita en su cuentaDestinoId. Se calcula primero
// lo que genera CADA cuenta con el saldo de inicio del día, y hasta el final
// se aplican los cambios, para que un redireccionamiento no se cuente dos
// veces. Devuelve los updates a escribir (ya con el prefijo patrimonio/{uid}/)
// y las cuentas ya actualizadas (para que las alertas de este mismo día usen
// el saldo ya crecido).
function computeDailyGrowth(uid, rendimientos) {
  const rendimientosActualizados = {};
  let total = 0;

  // Fase 1: lo que genera CADA cuenta hoy, con el saldo de inicio del día (Klar se
  // resuelve aparte más abajo, es un grupo cerrado que no depende de nada externo).
  const generado = {};
  for (const [id, cuenta] of Object.entries(rendimientos || {})) {
    if (cuenta.tipo !== 'grupo_colector') { generado[id] = dailyGrowthForAccount(cuenta); total += generado[id]; }
  }

  // Fase 2: Klar compone internamente (c1/c2 fluyen a c3).
  for (const [id, cuenta] of Object.entries(rendimientos || {})) {
    if (cuenta.tipo !== 'grupo_colector') continue;
    const cuentas = cuenta.cuentas || {};
    let interesTotal = 0;
    for (const sub of Object.values(cuentas)) interesTotal += (sub.saldo || 0) * ((sub.tasaAnual || 0) / 365);
    const collectorId = Object.entries(cuentas).find(([, s]) => !s.destinoInteresId)?.[0];
    const nuevasCuentas = { ...cuentas };
    if (collectorId) nuevasCuentas[collectorId] = { ...cuentas[collectorId], saldo: (cuentas[collectorId].saldo || 0) + interesTotal };
    rendimientosActualizados[id] = { ...cuenta, cuentas: nuevasCuentas };
    total += interesTotal;
  }

  // Fase 3: cada cuenta (no colectora) se queda con su propio crecimiento, salvo las
  // "no_compuesto" con destino, que no crecen en sí mismas (fase 4 lo redirige).
  for (const [id, cuenta] of Object.entries(rendimientos || {})) {
    if (cuenta.tipo === 'grupo_colector') continue;
    if (cuenta.tipo === 'no_compuesto' && cuenta.cuentaDestinoId && rendimientos[cuenta.cuentaDestinoId]) {
      rendimientosActualizados[id] = { ...cuenta };
    } else {
      rendimientosActualizados[id] = { ...cuenta, saldo: (cuenta.saldo || 0) + generado[id] };
    }
  }

  // Fase 4: deposita lo generado por cada "no_compuesto" en su cuenta destino (ya con
  // el crecimiento propio de esa destino ya aplicado en la fase 3).
  for (const [id, cuenta] of Object.entries(rendimientos || {})) {
    if (cuenta.tipo !== 'no_compuesto' || !cuenta.cuentaDestinoId || !rendimientos[cuenta.cuentaDestinoId]) continue;
    const destino = rendimientosActualizados[cuenta.cuentaDestinoId];
    if (destino.tipo === 'grupo_colector') {
      const cuentasDestino = destino.cuentas || {};
      const collectorId = Object.entries(cuentasDestino).find(([, s]) => !s.destinoInteresId)?.[0];
      if (collectorId) {
        cuentasDestino[collectorId] = { ...cuentasDestino[collectorId], saldo: (cuentasDestino[collectorId].saldo || 0) + generado[id] };
      }
    } else {
      destino.saldo = (destino.saldo || 0) + generado[id];
    }
  }

  const updates = {};
  for (const [id, cuenta] of Object.entries(rendimientosActualizados)) {
    if (cuenta.tipo === 'grupo_colector') {
      for (const [subId, sub] of Object.entries(cuenta.cuentas || {})) {
        updates[uRoot(uid, `rendimientos/${id}/cuentas/${subId}/saldo`)] = sub.saldo;
      }
    } else {
      updates[uRoot(uid, `rendimientos/${id}/saldo`)] = cuenta.saldo;
    }
  }
  return { updates, total, rendimientosActualizados };
}

// Hace crecer los saldos y acredita el contador de ganancias, una sola vez al
// día (idempotente si la función corre más de una vez el mismo día). La
// guardia de "ya se aplicó hoy" vive en patrimonio/{uid}/crecimiento, NO en
// patrimonio/{uid}/ganancias — así, si el usuario reinicia su contador de
// ganancias a la mitad del día, no se salta el crecimiento de saldos de ese
// día (son dos cosas independientes: una es tuya para reiniciar, la otra no).
async function applyDailyGrowthAndGain(db, uid, rendimientos, today) {
  const crecimientoRef = db.ref(uRoot(uid, 'crecimiento'));
  const crecimientoSnap = await crecimientoRef.once('value');
  const c = crecimientoSnap.val() || {};
  if (c.ultimaFechaAplicada === today) return rendimientos; // ya se aplicó hoy

  const { updates, total, rendimientosActualizados } = computeDailyGrowth(uid, rendimientos);
  updates[uRoot(uid, 'crecimiento/ultimaFechaAplicada')] = today;

  const gananciasSnap = await db.ref(uRoot(uid, 'ganancias')).once('value');
  const g = gananciasSnap.val() || { acumulado: 0, resetTs: Date.now(), historial: {} };
  updates[uRoot(uid, 'ganancias/acumulado')] = (g.acumulado || 0) + total;
  updates[uRoot(uid, `ganancias/historial/${today}`)] = total;
  const movKey = db.ref(uRoot(uid, 'movimientos')).push().key;
  updates[uRoot(uid, `movimientos/${movKey}`)] = {
    ts: Date.now(), fecha: today, tipo: 'rendimiento', nombre: 'Crecimiento diario automático',
    nota: `+${fmtMoney(total)} repartido entre tus cuentas`,
  };
  await db.ref().update(updates);
  return rendimientosActualizados;
}

// Procesa un solo usuario: crece sus saldos, decide qué alertas le tocan hoy,
// y se las manda a SU correo de Firebase Auth (no a una dirección fija).
async function processUser(app, db, uid, today, dayOfMonth) {
  const [rendimientosSnap, deudasSnap] = await Promise.all([
    db.ref(uRoot(uid, 'rendimientos')).once('value'),
    db.ref(uRoot(uid, 'deudas')).once('value'),
  ]);
  const deudas = deudasSnap.val() || {};
  const rendimientos = await applyDailyGrowthAndGain(db, uid, rendimientosSnap.val() || {}, today);

  const alerts = [];
  const topeUpdates = {};

  if (dayOfMonth === 7) {
    const tieneUSD = Object.values(deudas).some((d) => d.moneda === 'USD');
    const tc = tieneUSD ? await tipoCambioUsuario(db, uid, today).catch(() => null) : null;
    alerts.push(buildSummaryEmail(rendimientos, deudas, tc));
  }

  if (dayOfMonth === 1) {
    const mes = mesAnterior(mesDe(today));
    const logSnap = await db.ref(uRoot(uid, `alertsLog/${today}/gastos_mensual_${mes}`)).once('value');
    if (!logSnap.val()) { // evita pagar otra vez el análisis si la función corre dos veces el mismo día
      const gastos = (await db.ref(uRoot(uid, 'gastos')).once('value')).val() || {};
      if (resumenMes(gastos, mes, deudas).count) {
        const analisis = await analisisMensualIA(gastos, deudas, mes, today);
        alerts.push(buildGastosMensualEmail(gastos, deudas, mes, analisis));
      }
    }
  }

  for (const deuda of Object.values(deudas)) {
    if (deuda.diaNotificacion === dayOfMonth) alerts.push(buildDebtAlert(deuda));
  }

  // Uso de línea: avisa UNA vez cuando una tarjeta cruza el 30%; la marca se
  // limpia cuando vuelve a 30% o menos, para avisar de nuevo si lo vuelve a cruzar.
  for (const [id, deuda] of Object.entries(deudas)) {
    const limite = limiteEfectivo(deuda, rendimientos);
    if (!limite || limite <= 0 || deuda.montoPendiente || deuda.montoTotal == null) continue;
    const pct = deuda.montoTotal / limite;
    if (pct > UMBRAL_USO && !deuda.usoAlto30Notificado) {
      // La marca se guarda hasta que el correo sale bien (afterSend), así un fallo de envío se reintenta mañana.
      alerts.push({ ...buildUsoAltoAlert(deuda, id, pct, limite), afterSend: { [uRoot(uid, `deudas/${id}/usoAlto30Notificado`)]: true } });
    } else if (pct <= UMBRAL_USO && deuda.usoAlto30Notificado) {
      topeUpdates[uRoot(uid, `deudas/${id}/usoAlto30Notificado`)] = null;
    }
  }

  const revolut = rendimientos.revolut;
  if (revolut) {
    const proj = revolutAlertDate(revolut);
    if (proj && proj.fechaAlerta === today) alerts.push(buildRevolutAlert(proj));
  }

  for (const [id, cuenta] of Object.entries(rendimientos)) {
    const conf = cuenta.notificarTope;
    if (!conf || !conf.activo || !conf.monto) continue;
    const saldoActual = balanceHoy(cuenta);
    if (saldoActual >= conf.monto) {
      if (!conf.notificadoLlegada) {
        alerts.push(buildTopeReachedAlert(cuenta, id, conf.monto));
        topeUpdates[uRoot(uid, `rendimientos/${id}/notificarTope/notificadoLlegada`)] = true;
      }
      continue;
    }
    const propio = (cuenta.tipo === 'no_compuesto' && cuenta.cuentaDestinoId) ? 0 : dailyGrowthForAccount(cuenta);
    const daily = propio + dailyInflow(id, rendimientos);
    if (!daily || daily <= 0) continue;
    const diasRestantes = Math.ceil((conf.monto - saldoActual) / daily);
    const fechaProyectada = addDaysISO(today, diasRestantes);
    const fechaAlerta = addDaysISO(fechaProyectada, -(conf.diasAviso || 5));
    if (fechaAlerta === today) alerts.push(buildTopeAlert(cuenta, id, { monto: conf.monto, fechaProyectada }));
  }

  for (const [id, cuenta] of Object.entries(rendimientos)) {
    const rec = cuenta.recordatorioAccion;
    if (rec?.activo && rec.diaMes === dayOfMonth) alerts.push(buildActionReminderEmail(cuenta, id));
  }

  if (Object.keys(topeUpdates).length) await db.ref().update(topeUpdates);

  if (!alerts.length) return { evaluated: 0, sent: 0 };

  let email;
  try {
    email = (await app.auth().getUser(uid)).email;
  } catch {
    return { evaluated: alerts.length, sent: 0, error: `No se encontró el usuario ${uid} en Firebase Auth` };
  }
  if (!email) return { evaluated: alerts.length, sent: 0, error: `El usuario ${uid} no tiene correo registrado` };

  const logRef = db.ref(uRoot(uid, `alertsLog/${today}`));
  const logSnap = await logRef.once('value');
  const sentToday = logSnap.val() || {};

  let sent = 0;
  for (const alert of alerts) {
    if (!sentToday[alert.key]) { // ya se envió hoy: evita duplicados si la función corre más de una vez
      await sendEmail({ to: email, subject: alert.subject, html: alert.html });
      await logRef.child(alert.key).set(true);
      sent += 1;
    }
    if (alert.afterSend) await db.ref().update(alert.afterSend);
  }

  return { evaluated: alerts.length, sent };
}

export default async () => {
  const app = initAdmin();
  const db = app.database();
  const today = mexicoCityToday();
  const dayOfMonth = parseInt(today.slice(8, 10), 10);

  const rootSnap = await db.ref('patrimonio').once('value');
  const uids = Object.keys(rootSnap.val() || {});

  const results = {};
  for (const uid of uids) {
    try {
      results[uid] = await processUser(app, db, uid, today, dayOfMonth);
    } catch (err) {
      results[uid] = { error: err.message };
    }
  }

  return new Response(JSON.stringify({ ok: true, users: uids.length, results }), {
    headers: { 'content-type': 'application/json' },
  });
};

export const config = {
  // 06:00 hora CDMX = 12:00 UTC (CDMX no observa horario de verano desde 2022)
  schedule: '0 12 * * *',
};
