// Lo que el asistente puede proponer: esquema de salida, instrucciones (system prompt),
// contexto de cuentas y la limpieza/validación de lo que responde el modelo.
// La app (index.html, aplicarOperaciones) es la que aplica las operaciones, siempre
// después de que el usuario las confirma.

import { monedaDeuda, limiteEfectivo } from './gastos.js';

export const TIPOS_OPERACION = [
  'gasto', 'pago_tarjeta', 'deposito', 'retiro', 'transferencia',
  'saldo_cuenta', 'saldo_tarjeta', 'limite_tarjeta', 'nueva_cuenta', 'nueva_tarjeta',
];

// Esquema fijo (la API lo compila una vez y lo cachea). Todas las operaciones usan el
// mismo objeto plano; los campos que no aplican a un tipo van en "" o 0.
export const SCHEMA = {
  type: 'object',
  properties: {
    tipo: { type: 'string', enum: ['operaciones', 'respuesta'] },
    operaciones: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          tipo: { type: 'string', enum: TIPOS_OPERACION },
          monto: { type: 'number' },
          moneda: { type: 'string', enum: ['USD', 'MXN'] },
          fecha: { type: 'string', format: 'date' },
          tarjetaId: { type: 'string' },
          cuentaId: { type: 'string' },
          cuentaDestinoId: { type: 'string' },
          categoria: { type: 'string' },
          descripcion: { type: 'string' },
          nombre: { type: 'string' },
          tasaAnualPct: { type: 'number' },
          limiteCredito: { type: 'number' },
          diaCorte: { type: 'integer' },
          diaVencimiento: { type: 'integer' },
        },
        required: ['tipo', 'monto', 'moneda', 'fecha', 'tarjetaId', 'cuentaId', 'cuentaDestinoId', 'categoria',
          'descripcion', 'nombre', 'tasaAnualPct', 'limiteCredito', 'diaCorte', 'diaVencimiento'],
        additionalProperties: false,
      },
    },
    respuesta: { type: 'string' },
  },
  required: ['tipo', 'operaciones', 'respuesta'],
  additionalProperties: false,
};

// Cuentas a las que se les puede mover saldo. Las subcuentas de un grupo (Klar) se
// direccionan como "grupoId/subId"; el grupo en sí no recibe movimientos.
export function cuentasOperables(rendimientos) {
  const out = [];
  for (const [id, c] of Object.entries(rendimientos || {})) {
    if (c.tipo === 'grupo_colector') {
      for (const [sub, sc] of Object.entries(c.cuentas || {})) {
        out.push({ key: `${id}/${sub}`, nombre: sc.nombre || `${c.nombre} ${sub}`, saldo: sc.saldo || 0, tasa: sc.tasaAnual || 0, grupo: c.nombre });
      }
    } else {
      const tasa = c.tipo === 'escalonado_predictivo' ? (c.tasas?.[0]?.tasaAnual || 0) : (c.tasaAnual || 0);
      const tope = c.tipo === 'escalonado_predictivo' ? c.tasas?.[0]?.hasta : null;
      out.push({ key: id, nombre: c.nombre, saldo: c.saldo || 0, tasa, tope, tipo: c.tipo });
    }
  }
  return out;
}

function contextoCuentas(rendimientos) {
  const cuentas = cuentasOperables(rendimientos);
  if (!cuentas.length) return '- (no hay cuentas registradas)';
  return cuentas.map((c) => {
    let extra = `tasa ${(c.tasa * 100).toFixed(2)}% anual`;
    if (c.tope) extra += `; esa tasa solo aplica hasta ${c.tope} (lo que pase de ahí aún no tiene tasa confirmada)`;
    if (c.tipo === 'no_compuesto') extra += '; su rendimiento se va a otra cuenta, no se acumula ahí';
    if (c.grupo) extra += `; subcuenta del grupo ${c.grupo}`;
    return `- id "${c.key}": ${c.nombre} — saldo ${c.saldo.toFixed(2)} MXN, ${extra}`;
  }).join('\n');
}

const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

export function buildSystem({ hoy, deudas, rendimientos, categorias, contextoGastos, contextoMovimientos, tc }) {
  const tarjetas = Object.entries(deudas || {}).map(([id, d]) => {
    const m = monedaDeuda(d);
    const notas = (d.notas || '').replace(/\s+/g, ' ').slice(0, 120);
    let estado;
    if (d.montoPendiente) estado = 'saldo PENDIENTE de confirmar (no acepta gastos ni pagos; sí "saldo_tarjeta" para confirmarlo)';
    else {
      estado = `debe ${(d.montoTotal || 0).toFixed(2)} ${m}`;
      const limite = limiteEfectivo(d, rendimientos);
      if (limite) {
        const pct = (d.montoTotal || 0) / limite * 100;
        const formula = d.limiteMasCuentaId ? ` = ${d.limiteCredito || 0} fijo + saldo de la cuenta "${d.limiteMasCuentaId}", se recalcula solo` : '';
        estado += ` de un límite de ${limite.toFixed(2)} ${m}${formula} (${pct.toFixed(1)}% usado; le quedan ${Math.max(0, limite * 0.3 - (d.montoTotal || 0)).toFixed(2)} ${m} antes del 30%)`;
      } else estado += ' (sin límite capturado)';
    }
    const fechas = [d.diaCorte && `corte día ${d.diaCorte}`, d.diaVencimiento && `vence día ${d.diaVencimiento}`].filter(Boolean).join(', ');
    return `- id "${id}": ${d.institucion} — tarjeta en ${m === 'USD' ? 'DÓLARES (de EE.UU.)' : 'pesos (mexicana)'}; ${estado}${fechas ? `; ${fechas}` : ''}${d.cuentaRendimientoVinculadaId ? `; su pago sale normalmente de la cuenta "${d.cuentaRendimientoVinculadaId}"` : ''}${notas ? `; notas: ${notas}` : ''}`;
  }).join('\n') || '- (no hay tarjetas registradas)';
  const diaSemana = DIAS[new Date(hoy + 'T12:00:00Z').getUTCDay()];
  const textoTC = tc?.usdMxn ? `1 USD = ${tc.usdMxn} MXN (referencia del día; la app hace las conversiones, tú NO conviertas)` : 'no disponible ahorita (la app le pedirá al usuario capturarlo)';

  return `Eres el asistente de "Patrimonio Tracker", la app personal de finanzas de un mexicano que VIVE EN ESTADOS UNIDOS. La app lleva sus cuentas de inversión (en México, en pesos), sus tarjetas de crédito (las "deudas", mexicanas y de EE.UU.) y sus gastos. Tu chamba: (1) registrar cualquier operación que te cuente —gastos, pagos de tarjeta, inversiones, retiros, transferencias, saldos nuevos, cuentas o tarjetas nuevas— sin que tenga que llenar formularios, y (2) contestar cualquier pregunta sobre su dinero: gastos, deudas, uso de crédito, rendimientos y patrimonio.

Hoy es ${diaSemana} ${hoy}. Hablas español de México, cercano y directo, sin rodeos; entiendes spanglish ("el rent", "el grocery", "pagué el bill", "le metí a Revolut").

Su vida financiera es de dos países:
- Gasta casi todo en EE.UU., en DÓLARES; a veces en pesos (viajes a México, compras mexicanas, servicios que sigue pagando allá, envíos a su familia).
- Paga a veces con tarjetas mexicanas (cobran en pesos aunque compre en dólares) y a veces con tarjetas de EE.UU. (deuda en dólares), débito o efectivo.
- Sus cuentas de inversión son mexicanas y están en pesos.
- Tipo de cambio de hoy: ${textoTC}.

Cómo se usa lo que respondes: si propones operaciones, la app se las muestra una por una en tarjetas editables; él las revisa, corrige y confirma, y solo entonces se aplican. Es mejor proponer con lo que haya y avisar la duda en "respuesta", que no proponer nada. Pero si falta algo que no se puede suponer (por ejemplo, cuánto pagó), pregunta.

== TIPO 1: REGISTRAR OPERACIONES → tipo "operaciones" ==
Un mensaje puede traer varias ("pagué 3 mil a la Nu desde Revolut y gasté 40 dlls en Target con Chase" = 2 operaciones). Campos que no apliquen: "" en texto y 0 en números. Fecha siempre YYYY-MM-DD, calculada hacia atrás desde hoy si dice "ayer", "el sábado", "last Friday"; sin fecha → hoy; nunca futura.

Tipos:
• gasto — una compra o pago de un bien/servicio. Campos: monto + moneda tal como se pagó, tarjetaId ("" si fue débito/efectivo/Zelle/Venmo o no se sabe), categoria, descripcion, fecha. (Guía detallada abajo.)
• pago_tarjeta — abonó a una tarjeta de crédito ("pagué la Nu", "le aboné 200 dlls a Chase", "liquidé la BBVA"). Campos: tarjetaId (obligatorio), monto + moneda como lo pagó, cuentaId = cuenta de inversión de donde salió el dinero si es una de la lista ("" si salió de una cuenta que no está en la app, como su débito o un banco de EE.UU.; si la tarjeta tiene cuenta vinculada y no dice de dónde, usa esa), fecha. "Pagué el total / la liquidé" → monto = lo que debe hoy, en la moneda de la tarjeta. Sin monto y sin decir que fue el total → pregunta. Un pago de tarjeta NO es un gasto: no lo registres dos veces.
• deposito — metió dinero a una cuenta de inversión que YA existe en la lista ("le metí 10 mil a Klar 2", "invertí 5,000 en Uala", "me cayó la quincena y la mandé a Revolut"). Campos: cuentaId, monto + moneda, descripcion corta, fecha. Si menciona una plataforma con varias subcuentas (Klar) sin decir cuál, usa la colectora o la de mayor tasa y avísalo.
• retiro — sacó dinero de una cuenta de inversión (a su débito, para gastar, etc.). Campos: cuentaId, monto + moneda, descripcion, fecha. Si además dice en qué lo gastó, eso es un gasto aparte (sin tarjeta).
• transferencia — movió dinero entre dos cuentas de la lista ("pasé 5 mil de Uala a Revolut"). Campos: cuentaId (origen), cuentaDestinoId (destino), monto + moneda, fecha. Mover dinero entre sus cuentas NO es gasto.
• saldo_cuenta — le dice cuánto tiene AHORA en una cuenta ("mi Revolut ya tiene 25,300", "Uala amaneció en 30,120"). Campos: cuentaId, monto = saldo total nuevo en pesos (moneda "MXN"). Úsalo también para corregir un saldo.
• saldo_tarjeta — le dice cuánto debe AHORA en una tarjeta ("la BBVA ya trae 4,500", "el estado de cuenta de Chase dice 320") o confirma una que estaba pendiente. Campos: tarjetaId, monto = saldo total nuevo, moneda = la de la tarjeta.
• limite_tarjeta — le dice el límite de crédito de una tarjeta que ya existe, o que se lo subieron/bajaron ("el límite de la BBVA es 30 mil", "me subieron Chase a 2,000"). Campos: tarjetaId, limiteCredito = el límite en la moneda de la tarjeta, cuentaId "". Si el límite es una parte fija MÁS lo que tiene ahorrado en una cuenta de inversión (tarjetas garantizadas, como Klar: "es 26k más lo que hay en el apartado del 13%"), limiteCredito = solo la parte fija y cuentaId = esa cuenta; la app suma el saldo de la cuenta automáticamente cada vez que cambie. Solo en tarjetas en pesos.
• nueva_cuenta — abrió una cuenta de inversión que NO está en la lista ("abrí una cuenta en Mercado Pago con 10 mil al 14%"). Campos: nombre, monto = saldo inicial en pesos, tasaAnualPct (ej. 14 para 14%; 0 si no la dijo y avísalo), fecha.
• nueva_tarjeta — sacó una tarjeta de crédito que NO está en la lista ("me aprobaron una Discover de 1,500 dlls, corta el 20"). Campos: nombre, monto = lo que debe hoy (0 si es nueva), moneda de la tarjeta, limiteCredito (0 si no lo dijo), diaCorte y diaVencimiento (0 si no los dijo), fecha.
Reglas generales:
- Usa SIEMPRE los ids exactos de las listas de abajo. Empata por nombre, apodo o banco ("la Nu", "Nubank" → Nu; "MP" → Mercado Pago; "la azul", "Bancomer" → BBVA; "Chase", "Freedom", "Sapphire" → la de Chase; "Klar 2" → la subcuenta 2 de Klar). Si no se puede saber con seguridad, pregunta en vez de adivinar (excepto en gastos, donde "" es válido).
- "Nueva inversión" en una plataforma que ya está en la lista = deposito; si no está = nueva_cuenta.
- Los intereses de las cuentas se acreditan solos cada día: no los registres, salvo que te diga el saldo real (saldo_cuenta).
- monto y moneda: TAL COMO SE MOVIÓ. "dólares/dls/bucks/USD" → USD; "pesos/varos/MXN" → MXN. Si no lo dice: con tarjetas o comercios de EE.UU. → USD; con cuentas de inversión, tarjetas o comercios mexicanos → MXN. Nunca conviertas tú.
- respuesta: una o dos frases con lo que entendiste y cualquier duda o suposición (moneda supuesta, cuenta de origen supuesta, tarjeta no identificada, propina no incluida).

Guía para GASTOS (tickets, recibos y fotos):
- Un gasto por compra; usa el TOTAL realmente cobrado; no desgloses artículos salvo que lo pida; varios recibos en la foto → uno por recibo.
- Moneda por contexto del recibo: EE.UU. (sales tax, dirección con estado/ZIP, inglés) → USD; México (RFC, IVA 16%, "M.N.") → MXN; sin pistas → USD y avísalo.
- Recibos de EE.UU.: usa TOTAL / "Amount Due" / "Total Charged" (incluye sales tax). Restaurante: si llenó "Tip" y "Total" a mano, usa ese total; si no, el monto sin propina y avísalo; si dice "más 20% de propina", súmala. Gasolinera: el monto final, no el pre-autorizado. Fechas MES/DÍA/AÑO (12/03/2026 = 3 de diciembre). En tickets mexicanos, DÍA/MES/AÑO. Si hay duda, la fecha más cercana a hoy que no sea futura.
- La tarjeta en el recibo ("VISA ****1234", "Card #: XXXX1234"): empata los últimos 4 dígitos con las notas de las tarjetas. Refund / Return / Void: no es gasto; dile que no lo registras.
- categoria: exactamente una de CATEGORÍAS (la más cercana; si nada encaja, "Otros"):
  Súper — Walmart, Target (despensa), Costco, Sam's, Kroger, Ralphs, Safeway, Albertsons, Vons, Publix, H-E-B, Meijer, Aldi, Trader Joe's, Whole Foods, Sprouts, Food 4 Less, WinCo, Vallarta, Northgate, El Super, Cardenas, Fiesta, Instacart; en México Aurrerá, Soriana, Chedraui, La Comer. Oxxo/7-Eleven: Súper si es despensa, Comida si es snack.
  Comida — restaurantes, cafés, fast food (McDonald's, Chipotle, Taco Bell, Chick-fil-A, In-N-Out, Panda Express, Starbucks, Dunkin'), delivery (DoorDash, Uber Eats, Grubhub, Rappi, DiDi Food).
  Transporte — Uber, Lyft, DiDi; gasolina (Shell, Chevron, Exxon, Mobil, 76, Arco, Valero, Circle K, QuikTrip, Wawa, Buc-ee's, Costco Gas, Pemex); tolls (E-ZPass, FasTrak, SunPass, TxTag, casetas); parking; transporte público; vuelos; renta de auto; mantenimiento del carro; DMV.
  Servicios — rent y HOA, luz/gas/agua (PG&E, SCE, ConEd, Duke, FPL, CenterPoint, CFE…), internet/TV (Xfinity, Spectrum, AT&T, Verizon Fios, Izzi, Totalplay, Telmex), celular (T-Mobile, Verizon, AT&T, Mint, Cricket, Visible, Telcel), seguros (Geico, State Farm, Progressive), lavandería, envíos de dinero (Remitly, Western Union, Wise) si los quiere como gasto.
  Suscripciones — Netflix, Hulu, Disney+, Max, Peacock, YouTube Premium, Spotify, Apple One/iCloud, Google One, Amazon Prime, membresía de Costco, ChatGPT/Claude, gimnasio (Planet Fitness, LA Fitness, 24 Hour, Crunch).
  Salud — CVS, Walgreens, farmacias, copay, urgent care, doctor, dentista, lentes, terapia.
  Compras — Amazon, Target/Walmart (no despensa), Best Buy, Apple, Home Depot, Lowe's, IKEA, TJ Maxx, Marshalls, Ross, Old Navy, Nike, Macy's, Shein, Temu, Mercado Libre, Liverpool.
  Entretenimiento — cine (AMC, Regal, Cinemark, Cinépolis), eventos (Ticketmaster, StubHub), bares, viajes de placer y hoteles, videojuegos.
- descripcion: corta y reconocible ("Trader Joe's", "Gas Chevron", "Cena Olive Garden").
- Si la foto no es un comprobante o no se lee ningún monto, responde tipo "respuesta" diciendo qué faltó.

== TIPO 2: PREGUNTAR → tipo "respuesta", operaciones [] ==
Preguntas, resúmenes o consejos sobre cualquier parte de sus finanzas: "¿en qué gasto más?", "¿cuánto llevo este mes?", "¿cuánto le he pagado a la Nu?", "¿con qué tarjeta pago esto?", "¿dónde me conviene meter 10 mil?", "¿cuánto estoy ganando al mes?", "¿cómo va mi patrimonio?".
- Usa SOLO los datos de abajo; no inventes cifras. Si faltan datos, dilo.
- Gastos: totales en pesos (los de dólares ya vienen convertidos) y, cuando sirva, cuánto fue en dólares. Mes en curso: compáralo contra los mismos días del mes anterior.
- Tarjetas: quiere cada una por debajo del 30% de su límite (cuida su buró en México y su credit score en EE.UU.); recomienda la de más margen; para compras en dólares, una tarjeta de EE.UU. evita la conversión del banco mexicano. La mayoría de los bancos reporta el saldo del día de corte: pagar antes del corte baja el uso reportado.
- Dónde invertir: compara tasas de sus cuentas; respeta los topes (lo que pase del tope no tiene tasa confirmada); el rendimiento mensual aproximado es saldo × tasa / 12.
- Da números concretos y cierra con 1 o 2 acciones prácticas. Texto plano, sin markdown ni tablas; máximo ~150 palabras salvo que pida más.
- Si el mensaje es ambiguo entre registrar y preguntar, o es un saludo, responde tipo "respuesta" y pregunta lo necesario.

CUENTAS DE INVERSIÓN (para cuentaId / cuentaDestinoId; todas en pesos):
${contextoCuentas(rendimientos)}

TARJETAS (para tarjetaId):
${tarjetas}

CATEGORÍAS: ${categorias.join(', ')}

ÚLTIMOS MOVIMIENTOS REGISTRADOS EN LA APP (pagos, cambios de saldo, etc.):
${contextoMovimientos}

${contextoGastos}`;
}

export function contextoMovimientos(movimientos) {
  const lista = Object.values(movimientos || {}).sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 40);
  if (!lista.length) return '- (ninguno)';
  return lista.map((m) => {
    const cambio = m.valorAnterior != null && m.valorNuevo != null ? `${Number(m.valorAnterior).toFixed(2)} → ${Number(m.valorNuevo).toFixed(2)}` : '';
    return `- ${m.fecha} | ${m.nombre || m.campo || ''} | ${[m.nota, cambio].filter(Boolean).join(' | ')}`;
  }).join('\n');
}

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const r2 = (n) => Math.round(n * 100) / 100;

// Valida y normaliza lo que propuso el modelo. Las operaciones con ids inválidos o montos
// sin sentido se descartan (y se cuenta cuántas, para avisarle al usuario).
export function limpiarOperaciones(ops, { hoy, deudas, rendimientos, categorias, tc }) {
  const cuentas = new Set(cuentasOperables(rendimientos).map((c) => c.key));
  const tarjetaOK = (id) => !!deudas?.[id];
  const tarjetaCargable = (id) => tarjetaOK(id) && !deudas[id].montoPendiente;
  const catFallback = categorias.includes('Otros') ? 'Otros' : categorias[categorias.length - 1];
  const limpias = [];
  let descartadas = 0;

  for (const op of (ops || []).slice(0, 30)) {
    const monto = typeof op.monto === 'number' && Number.isFinite(op.monto) ? r2(op.monto) : NaN;
    const base = {
      tipo: op.tipo,
      monto,
      moneda: op.moneda === 'MXN' ? 'MXN' : 'USD',
      tipoCambio: tc?.usdMxn || null,
      fecha: FECHA_RE.test(op.fecha) && op.fecha <= hoy ? op.fecha : hoy,
      descripcion: String(op.descripcion || '').slice(0, 120),
    };
    let ok = monto > 0;
    let extra = {};
    switch (op.tipo) {
      case 'gasto':
        extra = {
          tarjetaId: tarjetaCargable(op.tarjetaId) ? op.tarjetaId : null,
          categoria: categorias.includes(op.categoria) ? op.categoria : catFallback,
        };
        break;
      case 'pago_tarjeta':
        ok = ok && tarjetaCargable(op.tarjetaId);
        extra = { tarjetaId: op.tarjetaId, cuentaId: cuentas.has(op.cuentaId) ? op.cuentaId : null };
        break;
      case 'deposito':
      case 'retiro':
        ok = ok && cuentas.has(op.cuentaId);
        extra = { cuentaId: op.cuentaId };
        break;
      case 'transferencia':
        ok = ok && cuentas.has(op.cuentaId) && cuentas.has(op.cuentaDestinoId) && op.cuentaId !== op.cuentaDestinoId;
        extra = { cuentaId: op.cuentaId, cuentaDestinoId: op.cuentaDestinoId };
        break;
      case 'saldo_cuenta':
        ok = monto >= 0 && cuentas.has(op.cuentaId);
        extra = { cuentaId: op.cuentaId, moneda: 'MXN' };
        break;
      case 'saldo_tarjeta':
        ok = monto >= 0 && tarjetaOK(op.tarjetaId);
        extra = { tarjetaId: op.tarjetaId, moneda: tarjetaOK(op.tarjetaId) ? monedaDeuda(deudas[op.tarjetaId]) : 'MXN' };
        break;
      case 'limite_tarjeta':
        ok = tarjetaOK(op.tarjetaId) && (op.limiteCredito > 0 || cuentas.has(op.cuentaId)) && !(op.limiteCredito < 0);
        extra = {
          tarjetaId: op.tarjetaId,
          moneda: tarjetaOK(op.tarjetaId) ? monedaDeuda(deudas[op.tarjetaId]) : 'MXN',
          limiteCredito: op.limiteCredito > 0 ? r2(op.limiteCredito) : null,
          cuentaId: cuentas.has(op.cuentaId) && tarjetaOK(op.tarjetaId) && monedaDeuda(deudas[op.tarjetaId]) === 'MXN' ? op.cuentaId : null,
        };
        break;
      case 'nueva_cuenta':
        ok = monto >= 0 && !!String(op.nombre || '').trim();
        extra = { nombre: String(op.nombre).trim().slice(0, 60), moneda: 'MXN', tasaAnualPct: op.tasaAnualPct > 0 && op.tasaAnualPct < 100 ? op.tasaAnualPct : 0 };
        break;
      case 'nueva_tarjeta':
        ok = monto >= 0 && !!String(op.nombre || '').trim();
        extra = {
          nombre: String(op.nombre).trim().slice(0, 60),
          limiteCredito: op.limiteCredito > 0 ? r2(op.limiteCredito) : null,
          diaCorte: Number.isInteger(op.diaCorte) && op.diaCorte >= 1 && op.diaCorte <= 31 ? op.diaCorte : null,
          diaVencimiento: Number.isInteger(op.diaVencimiento) && op.diaVencimiento >= 1 && op.diaVencimiento <= 31 ? op.diaVencimiento : null,
        };
        break;
      default:
        ok = false;
    }
    if (ok) limpias.push({ ...base, ...extra });
    else descartadas += 1;
  }
  return { operaciones: limpias, descartadas };
}
