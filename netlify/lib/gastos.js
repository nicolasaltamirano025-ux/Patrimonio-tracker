// Lógica de gastos compartida por las funciones de Netlify (asistente.js y
// daily-alerts.js). index.html tiene su propia copia de mesDe/resumenMes porque
// no tiene paso de build — si cambias el cálculo aquí, cámbialo también allá.

export const CATEGORIAS_DEFAULT = [
  'Comida', 'Súper', 'Transporte', 'Servicios', 'Entretenimiento', 'Salud', 'Compras', 'Suscripciones', 'Otros',
];

const MXN = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });
export const fmtMXN = (n) => MXN.format(n || 0);

const NOMBRES_MES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

export const monedaDeuda = (d) => (d?.moneda === 'USD' ? 'USD' : 'MXN');

// Saldo de una cuenta por su clave: "id" o "grupoId/subId" (subcuentas de Klar).
export function saldoCuentaKey(rendimientos, key) {
  const [id, sub] = String(key || '').split('/');
  const c = rendimientos?.[id];
  if (!c) return null;
  if (sub) return c.cuentas?.[sub]?.saldo ?? null;
  return c.tipo === 'grupo_colector' ? null : (c.saldo ?? null);
}

// Límite efectivo de una tarjeta: su parte fija (limiteCredito) más, si tiene
// limiteMasCuentaId, el saldo de esa cuenta (tarjetas garantizadas como Klar, cuyo límite
// crece con lo que tienes ahorrado). Solo aplica a tarjetas en pesos. Misma lógica en index.html (limiteDe).
export function limiteEfectivo(deuda, rendimientos) {
  const base = deuda?.limiteCredito > 0 ? deuda.limiteCredito : 0;
  const extra = deuda?.limiteMasCuentaId && monedaDeuda(deuda) === 'MXN' ? (saldoCuentaKey(rendimientos, deuda.limiteMasCuentaId) || 0) : 0;
  const total = Math.round((base + extra) * 100) / 100;
  return total > 0 ? total : null;
}

// Un gasto siempre guarda `monto` en pesos (para sumar y comparar); si se pagó en
// dólares guarda además moneda 'USD', montoOriginal y el tipoCambio usado.
export function textoMontoGasto(g) {
  if (g.moneda === 'USD') return `${g.monto.toFixed(2)} MXN (pagado US$${(g.montoOriginal ?? 0).toFixed(2)})`;
  return `${g.monto.toFixed(2)} MXN`;
}

export function mesDe(fecha) { return String(fecha || '').slice(0, 7); } // 'YYYY-MM'

export function mesAnterior(mes) {
  const [y, m] = mes.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

export function nombreMes(mes) {
  const [y, m] = mes.split('-').map(Number);
  return `${NOMBRES_MES[m - 1]} ${y}`;
}

export function listaCategorias(raw) {
  const arr = Array.isArray(raw) ? raw : Object.values(raw || {});
  const limpias = arr.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim());
  return limpias.length ? limpias : CATEGORIAS_DEFAULT;
}

export function nombreTarjeta(deudaId, deudas) {
  if (!deudaId) return 'Sin tarjeta';
  return deudas?.[deudaId]?.institucion || 'Tarjeta eliminada';
}

// Totales de un mes: total, número de gastos, y desglose por categoría y por tarjeta
// (de mayor a menor).
export function resumenMes(gastos, mes, deudas) {
  const porCategoria = {};
  const porTarjeta = {};
  let total = 0;
  let count = 0;
  let totalUSD = 0;
  for (const g of Object.values(gastos || {})) {
    if (mesDe(g.fecha) !== mes || !(g.monto > 0)) continue;
    total += g.monto;
    count += 1;
    if (g.moneda === 'USD') totalUSD += g.montoOriginal || 0;
    const cat = g.categoria || 'Otros';
    porCategoria[cat] = (porCategoria[cat] || 0) + g.monto;
    const tarjeta = nombreTarjeta(g.deudaId, deudas);
    porTarjeta[tarjeta] = (porTarjeta[tarjeta] || 0) + g.monto;
  }
  const ordenar = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]);
  return { mes, total, count, totalUSD, porCategoria: ordenar(porCategoria), porTarjeta: ordenar(porTarjeta) };
}

// Texto compacto con los datos que el asistente necesita para contestar preguntas:
// totales por mes (últimos 12) desglosados, más el detalle de los gastos recientes.
export function contextoGastos(gastos, deudas, hoy, { mesesResumen = 12, diasDetalle = 90, maxDetalle = 400 } = {}) {
  const lineas = [];
  let mes = mesDe(hoy);
  const meses = [];
  for (let i = 0; i < mesesResumen; i++) { meses.push(mes); mes = mesAnterior(mes); }
  lineas.push('RESUMEN POR MES (más reciente primero; todo convertido a pesos MXN):');
  for (const m of meses) {
    const r = resumenMes(gastos, m, deudas);
    if (!r.count) continue;
    const cats = r.porCategoria.map(([c, v]) => `${c} ${v.toFixed(2)}`).join('; ');
    const tarj = r.porTarjeta.map(([t, v]) => `${t} ${v.toFixed(2)}`).join('; ');
    const usd = r.totalUSD ? ` (de eso, US$${r.totalUSD.toFixed(2)} se pagaron en dólares)` : '';
    lineas.push(`- ${m}: total ${r.total.toFixed(2)} MXN${usd} en ${r.count} gastos | por categoría: ${cats} | por tarjeta: ${tarj}`);
  }
  if (lineas.length === 1) lineas.push('- (sin gastos registrados todavía)');

  const desde = new Date(hoy + 'T00:00:00Z');
  desde.setUTCDate(desde.getUTCDate() - diasDetalle);
  const desdeISO = desde.toISOString().slice(0, 10);
  const recientes = Object.values(gastos || {})
    .filter((g) => g.fecha >= desdeISO && g.monto > 0)
    .sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''))
    .slice(0, maxDetalle);
  lineas.push('', `DETALLE DE GASTOS DESDE ${desdeISO} (fecha | monto | categoría | tarjeta | descripción):`);
  for (const g of recientes) {
    lineas.push(`${g.fecha} | ${textoMontoGasto(g)} | ${g.categoria || 'Otros'} | ${nombreTarjeta(g.deudaId, deudas)} | ${(g.descripcion || '').slice(0, 80)}`);
  }
  if (!recientes.length) lineas.push('(ninguno)');
  return lineas.join('\n');
}

// Tarjetas a las que se les puede cargar un gasto: deudas con monto conocido.
export function tarjetasDisponibles(deudas) {
  return Object.entries(deudas || {})
    .filter(([, d]) => !d.montoPendiente)
    .map(([id, d]) => ({ id, nombre: d.institucion, moneda: monedaDeuda(d), saldo: d.montoTotal || 0, limite: d.limiteCredito || null }));
}
