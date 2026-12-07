// Tipo de cambio USD→MXN del día. Fuente principal: Frankfurter (tipos de referencia
// del Banco Central Europeo, gratis, sin API key, se publica cada día hábil). Respaldo:
// open.er-api.com. Es el tipo de cambio de mercado de referencia; el FIX de Banxico y lo
// que te cobra tu banco pueden variar unos centavos (el banco además puede sumar comisión).
//
// Se guarda por usuario en patrimonio/{uid}/tipoCambio = { usdMxn, actualizado, fechaFuente, fuente, ts }
// y se refresca como máximo una vez al día.

const uRoot = (uid, path) => 'patrimonio/' + uid + (path ? '/' + path : '');

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res.json();
}

const FUENTES = [
  async () => {
    const j = await getJson('https://api.frankfurter.dev/v1/latest?base=USD&symbols=MXN');
    return { usdMxn: j?.rates?.MXN, fechaFuente: j?.date, fuente: 'Frankfurter (BCE)' };
  },
  async () => {
    const j = await getJson('https://open.er-api.com/v6/latest/USD');
    if (j?.result !== 'success') throw new Error('open.er-api sin éxito');
    const fecha = j.time_last_update_unix ? new Date(j.time_last_update_unix * 1000).toISOString().slice(0, 10) : null;
    return { usdMxn: j?.rates?.MXN, fechaFuente: fecha, fuente: 'ExchangeRate-API' };
  },
];

export async function obtenerTipoCambio() {
  for (const fuente of FUENTES) {
    try {
      const r = await fuente();
      if (typeof r.usdMxn === 'number' && r.usdMxn > 5 && r.usdMxn < 100) return { ...r, usdMxn: Math.round(r.usdMxn * 10000) / 10000 };
    } catch (err) {
      console.error('tipoCambio:', err.message);
    }
  }
  return null;
}

// Regresa el tipo de cambio guardado del usuario; si no es de hoy, intenta actualizarlo.
// Si las fuentes fallan, se queda con el último que haya (aunque sea de días atrás).
export async function tipoCambioUsuario(db, uid, hoy) {
  const ref = db.ref(uRoot(uid, 'tipoCambio'));
  const guardado = (await ref.once('value')).val();
  if (guardado?.actualizado === hoy && guardado.usdMxn) return guardado;
  const nuevo = await obtenerTipoCambio();
  if (!nuevo) return guardado || null;
  const registro = { ...nuevo, actualizado: hoy, ts: Date.now() };
  await ref.set(registro);
  return registro;
}
