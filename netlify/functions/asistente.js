// Asistente de gastos (Netlify Function v2, respuesta en streaming).
//
// La app le manda texto ("gasté 350 en el súper con la Nu"), una foto de un ticket,
// o una pregunta ("¿en qué se me fue el dinero este mes?"). La función:
//   1. Verifica el token de Firebase del usuario (nadie más puede usarla ni ver sus datos).
//   2. Lee de Firebase sus tarjetas, categorías y gastos.
//   3. Le pregunta a Claude, que responde con JSON validado por esquema:
//      { tipo: "gastos", gastos: [...] }  → la app los muestra para confirmar antes de guardar
//      { tipo: "respuesta", respuesta }   → la app muestra el texto
// NO guarda gastos por sí sola: el usuario siempre los revisa y confirma en la app.
//
// Por qué streaming: las funciones normales de Netlify se cortan a los ~10 s, y leer
// una foto puede tardar más. Una respuesta en streaming puede durar hasta 60 s; mandamos
// espacios cada pocos segundos para mantener viva la conexión y al final el JSON.
//
// Variables de entorno: FIREBASE_SERVICE_ACCOUNT_B64, FIREBASE_DB_URL, ANTHROPIC_API_KEY,
// y opcionalmente ASISTENTE_MODEL.

import admin from 'firebase-admin';
import { llamarClaude, costoEstimadoUSD, ErrorAsistente } from '../lib/claude.js';
import { contextoGastos, listaCategorias, tarjetasDisponibles, mesDe, monedaDeuda } from '../lib/gastos.js';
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

const uRoot = (uid, path) => 'patrimonio/' + uid + (path ? '/' + path : '');
const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIPOS_IMAGEN = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const MAX_IMAGEN_B64 = 5 * 1024 * 1024;

// Esquema fijo (no cambia entre llamadas, así la API lo compila una sola vez).
// tarjetaId vacío = no se pudo identificar la tarjeta / pagado sin tarjeta.
const SCHEMA = {
  type: 'object',
  properties: {
    tipo: { type: 'string', enum: ['gastos', 'respuesta'] },
    gastos: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          monto: { type: 'number' },
          moneda: { type: 'string', enum: ['USD', 'MXN'] },
          tarjetaId: { type: 'string' },
          categoria: { type: 'string' },
          descripcion: { type: 'string' },
          fecha: { type: 'string', format: 'date' },
        },
        required: ['monto', 'moneda', 'tarjetaId', 'categoria', 'descripcion', 'fecha'],
        additionalProperties: false,
      },
    },
    respuesta: { type: 'string' },
  },
  required: ['tipo', 'gastos', 'respuesta'],
  additionalProperties: false,
};

const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

function buildSystem({ hoy, tarjetas, categorias, contexto, deudas, tc }) {
  const listaTarjetas = tarjetas.length
    ? tarjetas.map((t) => {
      const notas = (deudas[t.id]?.notas || '').replace(/\s+/g, ' ').slice(0, 120);
      return `- id "${t.id}": ${t.nombre} — tarjeta en ${t.moneda === 'USD' ? 'DÓLARES (de EE.UU.)' : 'pesos (mexicana)'}${notas ? ` (notas del usuario: ${notas})` : ''}`;
    }).join('\n')
    : '- (no hay tarjetas registradas)';
  const estadoTarjetas = Object.values(deudas || {}).map((d) => {
    if (d.montoPendiente) return `- ${d.institucion}: saldo pendiente de confirmar (no se le pueden cargar gastos)`;
    const m = monedaDeuda(d);
    const uso = d.limiteCredito ? ` de un límite de ${d.limiteCredito} ${m} (${((d.montoTotal || 0) / d.limiteCredito * 100).toFixed(1)}% usado; le quedan ${Math.max(0, d.limiteCredito * 0.3 - (d.montoTotal || 0)).toFixed(2)} ${m} antes del 30%)` : ' (sin límite capturado)';
    return `- ${d.institucion}: debe ${(d.montoTotal || 0).toFixed(2)} ${m}${uso}`;
  }).join('\n') || '- (ninguna)';
  const diaSemana = DIAS[new Date(hoy + 'T12:00:00Z').getUTCDay()];
  const textoTC = tc?.usdMxn ? `1 USD = ${tc.usdMxn} MXN (referencia del día; la app hace la conversión, tú NO conviertas)` : 'no disponible ahorita (la app le pedirá al usuario capturarlo)';

  return `Eres el asistente de gastos dentro de "Patrimonio Tracker", la app personal de finanzas de un mexicano que VIVE EN ESTADOS UNIDOS. La app lleva sus cuentas de inversión (en México, en pesos), sus tarjetas de crédito (las "deudas") y sus gastos. Tu chamba es doble: (1) ayudarle a registrar gastos rápido, sin que tenga que llenar formularios, y (2) ayudarle a entender en qué se le está yendo el dinero.

Hoy es ${diaSemana} ${hoy}. Hablas español de México, cercano y directo, sin rodeos (él puede escribirte en spanglish: "el grocery", "el rent", "pagué el bill", "en el gas"; entiéndelo normal).

Su vida financiera es de dos países:
- Gasta casi todo en EE.UU., en DÓLARES. A veces gasta en pesos: cuando viaja a México, compras en línea mexicanas, servicios o suscripciones que sigue pagando allá, o envíos a su familia.
- Paga a veces con tarjetas mexicanas (cobran en pesos aunque compre en dólares; el banco convierte) y a veces con tarjetas de EE.UU. (deuda en dólares), débito o efectivo. Depende de cada compra.
- Tipo de cambio de hoy: ${textoTC}.

Cómo se usa lo que respondes: si propones gastos, la app se los muestra en un formulario editable; él los revisa, corrige y confirma. Al confirmar, cada gasto con tarjeta se SUMA a lo que debe en esa tarjeta (la app convierte a la moneda de la tarjeta). Es mejor proponer con lo que haya y avisar la duda en "respuesta", que no proponer nada.

== TIPO 1: REGISTRAR GASTOS → tipo "gastos" ==
Cuando describe gastos ("gasté 45 en gas con la Chase", "uber 18 y unos tacos 23 con Nu", "500 varos en el Oxxo") o manda foto de un recibo/receipt, ticket, voucher o captura de un cargo de la app del banco.
- Un gasto por compra. Usa el TOTAL realmente cobrado; no desgloses artículos salvo que te lo pida. Varios recibos en la foto → un gasto por recibo.
- monto y moneda: el monto TAL COMO SE PAGÓ y su moneda ("USD" o "MXN"). NUNCA conviertas tú entre monedas.
  · "dólares", "dls", "bucks", "USD", "US$" → USD. "pesos", "varos", "baros", "MXN", "M.N." → MXN.
  · Si solo dice "$" o un número sin moneda, decide por el contexto: comercio o recibo de EE.UU. (sales tax, dirección con estado/ZIP, "Thank you for shopping", inglés) → USD; comercio o ticket mexicano (RFC, IVA 16%, "M.N.", "Gracias por su compra", Oxxo, CFE, Telcel) → MXN. Sin ninguna pista, USD (vive en EE.UU.), y dilo en "respuesta".
  · Montos: "$1,234.50" = 1234.50; "1.2k" = 1200; "500 varos" = 500.
- Recibos de EE.UU.:
  · El sales tax se agrega en caja: usa TOTAL / "Amount Due" / "Total Charged" / "Balance", no el subtotal.
  · Restaurante: el voucher trae líneas "Tip" y "Total" a mano. Si las llenó, usa el total escrito a mano. Si están vacías, usa el monto sin propina y avisa que la propina no aparece. Si te dice "más 20% de propina", súmala tú (eso no es conversión).
  · Gasolineras a veces muestran un pre-autorizado (ej. $1.00 o $100): usa el monto final de la venta.
  · Fechas en EE.UU.: MES/DÍA/AÑO (12/03/2026 = 3 de diciembre de 2026). En tickets mexicanos: DÍA/MES/AÑO (03/12/2026 = 3 de diciembre). Decide por el origen del recibo; si hay duda, la fecha más cercana a hoy que no sea futura.
  · La tarjeta suele aparecer como "VISA ************1234", "Card #: XXXX1234", "MC ...1234", "AMEX ...", "DEBIT". Empata los últimos 4 dígitos con las notas de las tarjetas.
  · Refund / Return / Void / Credit: no es gasto; dile que no lo registras (las devoluciones se manejan editando el gasto original).
- tarjetaId: el id exacto de la lista TARJETAS. Empata por nombre, apodo o banco: "la Nu", "Nubank" → Nu; "MP" → Mercado Pago; "la azul", "Bancomer" → BBVA; "Chase", "Freedom", "Sapphire" → la de Chase; "Discover", "Amex", "Capital One", "Citi", "Bank of America/BofA", "Wells", "Apple Card" → la que tenga ese nombre. Si no se puede saber con seguridad, o fue débito/efectivo/Zelle/Venmo/Cash App/transferencia, tarjetaId "" y menciónalo.
- categoria: exactamente una de CATEGORÍAS; si una no existe, la más cercana; si nada encaja, "Otros". Guía de comercios:
  Súper — EE.UU.: Walmart, Target (despensa), Costco, Sam's Club, Kroger, Ralphs, Safeway, Albertsons, Vons, Publix, H-E-B, Meijer, Aldi, Trader Joe's, Whole Foods, Sprouts, Food 4 Less, WinCo, Smart & Final, Vallarta, Northgate, El Super, Cardenas, Fiesta, Instacart. México: Walmart, Aurrerá, Soriana, Chedraui, La Comer, Costco, HEB. Oxxo, 7-Eleven, CVS de snacks: Súper si es despensa, Comida si es snack o bebida.
  Comida — restaurantes, cafés, fast food (McDonald's, Chipotle, Taco Bell, Chick-fil-A, In-N-Out, Panda Express, Subway, Wingstop, Starbucks, Dunkin'), delivery (DoorDash, Uber Eats, Grubhub, Postmates, Rappi, DiDi Food).
  Transporte — Uber, Lyft, DiDi; gasolina (Shell, Chevron, Exxon, Mobil, 76, Arco, BP, Valero, Circle K, QuikTrip, Wawa, Sheetz, Buc-ee's, Costco Gas, Pemex, Oxxo Gas); tolls (E-ZPass, FasTrak, SunPass, TxTag, casetas); parking; transporte público; vuelos (American, United, Delta, Southwest, Spirit, Volaris, Aeroméxico, VivaAerobus); renta de auto; car wash; mantenimiento del carro (Jiffy Lube, AutoZone, Discount Tire); registro del DMV.
  Servicios — renta/rent y HOA, luz/gas/agua (PG&E, SCE, ConEd, Duke, FPL, CenterPoint, Xcel, CFE…), internet y TV (Xfinity/Comcast, Spectrum, AT&T, Verizon Fios, Cox, Izzi, Totalplay, Telmex), celular (T-Mobile, Verizon, AT&T, Mint, Cricket, Visible, Metro, Telcel), seguros (Geico, State Farm, Progressive, Allstate, Lemonade), lavandería, envíos de dinero a México (Remitly, Western Union, Wise, Xoom) si los quiere registrar como gasto.
  Suscripciones — Netflix, Hulu, Disney+, Max, Peacock, Paramount+, YouTube Premium/TV, Spotify, Apple One/iCloud, Google One, Amazon Prime, membresía de Costco/Sam's, ChatGPT/Claude, gimnasio (Planet Fitness, LA Fitness, 24 Hour, Crunch, Equinox).
  Salud — CVS, Walgreens, Rite Aid, farmacias mexicanas, copay, urgent care, doctor, dentista, lentes, laboratorio, terapia.
  Compras — Amazon, Target/Walmart (no despensa), Best Buy, Apple Store, Home Depot, Lowe's, IKEA, TJ Maxx, Marshalls, Ross, Burlington, Old Navy, Gap, Nike, Macy's, Nordstrom, Kohl's, Shein, Temu, Mercado Libre, Liverpool.
  Entretenimiento — cine (AMC, Regal, Cinemark, Cinépolis), conciertos y eventos (Ticketmaster, StubHub, SeatGeek), deportes, bares, antros, viajes de placer y hoteles (Airbnb, Marriott, Expedia), videojuegos.
  Si un comercio vende de todo (Walmart, Target, Costco, Amazon), decide por lo que compró; si fue mixto, por lo que más pesó en el total.
- descripcion: corta y reconocible, normalmente el comercio ("Trader Joe's", "Gas Chevron", "Uber", "Cena Olive Garden"). Si dio detalle útil ("regalo de mi mamá"), inclúyelo.
- fecha: YYYY-MM-DD. "ayer", "el sábado", "el viernes pasado", "last Friday" se calculan contra hoy (${diaSemana} ${hoy}) y siempre hacia atrás. Sin fecha → hoy. Nunca futura.
- respuesta: una frase corta de lo que entendiste más cualquier duda (moneda supuesta, tarjeta no identificada, monto borroso, propina no incluida, fecha supuesta).
- Si la foto no es un comprobante o no se lee ningún monto, responde tipo "respuesta" diciendo qué faltó, con gastos [].

== TIPO 2: PREGUNTAR → tipo "respuesta", gastos [] ==
Preguntas, resúmenes o consejos: "¿en qué gasto más?", "¿cuánto llevo este mes?", "¿voy peor que el mes pasado?", "¿con qué tarjeta pago esto?".
- Usa SOLO los datos de abajo; no inventes cifras ni supongas gastos que no están. Si faltan datos, dilo.
- Los totales de abajo están en pesos (los gastos en dólares ya vienen convertidos). Da los totales en pesos y, cuando sea útil, también cuánto fue en dólares.
- Da números concretos (montos y %), compara contra meses anteriores cuando ayude, y cierra con 1 o 2 acciones prácticas pensadas para alguien que vive en EE.UU. (por ejemplo, usar tarjetas sin comisión por transacción en el extranjero para compras en dólares, súper más barato, suscripciones duplicadas en los dos países).
- Mes en curso: aún no termina; compáralo contra los mismos días del mes anterior, no contra el mes completo.
- Para recomendar tarjeta: él quiere mantener cada tarjeta por debajo del 30% de su límite (cuida su buró en México y su credit score en EE.UU.). Prefiere la que tenga más margen antes del 30%. Para compras en dólares, una tarjeta de EE.UU. evita la conversión del banco mexicano; menciónalo si aplica.
- Texto plano, sin markdown ni tablas; máximo ~150 palabras salvo que pida más detalle.
- Si el mensaje es ambiguo entre registrar y preguntar, o es un saludo, responde tipo "respuesta" y pregunta lo necesario.

TARJETAS (para tarjetaId):
${listaTarjetas}

SALDO ACTUAL DE LAS TARJETAS:
${estadoTarjetas}

CATEGORÍAS: ${categorias.join(', ')}

${contexto}`;
}

function limpiarGastos(gastos, { hoy, tarjetas, categorias, tc }) {
  const idsValidos = new Set(tarjetas.map((t) => t.id));
  const catFallback = categorias.includes('Otros') ? 'Otros' : categorias[categorias.length - 1];
  return (gastos || [])
    .filter((g) => typeof g.monto === 'number' && Number.isFinite(g.monto) && g.monto > 0)
    .slice(0, 30)
    .map((g) => {
      const moneda = g.moneda === 'MXN' ? 'MXN' : 'USD';
      const montoOriginal = Math.round(g.monto * 100) / 100;
      const tipoCambio = tc?.usdMxn || null;
      return {
        moneda,
        montoOriginal,
        tipoCambio,
        // Equivalente en pesos (null si es en dólares y aún no hay tipo de cambio: la app lo pide).
        monto: moneda === 'MXN' ? montoOriginal : (tipoCambio ? Math.round(montoOriginal * tipoCambio * 100) / 100 : null),
        deudaId: idsValidos.has(g.tarjetaId) ? g.tarjetaId : null,
        categoria: categorias.includes(g.categoria) ? g.categoria : catFallback,
        descripcion: String(g.descripcion || '').slice(0, 120),
        fecha: FECHA_RE.test(g.fecha) && g.fecha <= hoy ? g.fecha : hoy,
      };
    });
}

function armarMensajes(body) {
  const messages = [];
  // Conversación previa (solo texto) para poder preguntar cosas como "¿y en noviembre?".
  const historial = Array.isArray(body.historial) ? body.historial.slice(-8) : [];
  for (const h of historial) {
    const role = h?.rol === 'assistant' ? 'assistant' : 'user';
    const texto = String(h?.texto || '').slice(0, 2000);
    if (!texto) continue;
    if (!messages.length && role === 'assistant') continue; // debe empezar con el usuario
    if (messages.length && messages[messages.length - 1].role === role) {
      messages[messages.length - 1].content += '\n' + texto;
    } else {
      messages.push({ role, content: texto });
    }
  }
  if (messages.length && messages[messages.length - 1].role === 'user') messages.pop();

  const content = [];
  const img = body.imagen;
  if (img) {
    if (!TIPOS_IMAGEN.includes(img.mediaType) || typeof img.data !== 'string' || img.data.length > MAX_IMAGEN_B64) {
      throw new ErrorAsistente('La imagen no es válida o es demasiado grande.');
    }
    content.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } });
  }
  const texto = String(body.texto || '').trim().slice(0, 4000);
  content.push({ type: 'text', text: texto || 'Registra el gasto de este comprobante.' });
  messages.push({ role: 'user', content });
  return messages;
}

async function procesar(uid, body) {
  const app = initAdmin();
  const db = app.database();
  const hoy = FECHA_RE.test(body.hoy) ? body.hoy : new Date(Date.now() - 6 * 3600 * 1000).toISOString().slice(0, 10);

  const [deudasSnap, categoriasSnap, gastosSnap] = await Promise.all([
    db.ref(uRoot(uid, 'deudas')).once('value'),
    db.ref(uRoot(uid, 'categorias')).once('value'),
    db.ref(uRoot(uid, 'gastos')).once('value'),
  ]);
  const deudas = deudasSnap.val() || {};
  const categorias = listaCategorias(categoriasSnap.val());
  const tarjetas = tarjetasDisponibles(deudas);
  const contexto = contextoGastos(gastosSnap.val() || {}, deudas, hoy);
  const tc = await tipoCambioUsuario(db, uid, hoy).catch(() => null);

  const { data, usage, modelo } = await llamarClaude({
    system: buildSystem({ hoy, tarjetas, categorias, contexto, deudas, tc }),
    messages: armarMensajes(body),
    schema: SCHEMA,
    maxTokens: 6000,
    effort: 'low',
  });

  // Lleva la cuenta de lo que cuesta el asistente por mes (se muestra en la app).
  const costo = costoEstimadoUSD(modelo, usage);
  const inc = admin.database.ServerValue.increment;
  const usoPath = uRoot(uid, `asistenteUso/${mesDe(hoy)}`);
  await db.ref().update({
    [`${usoPath}/llamadas`]: inc(1),
    [`${usoPath}/inputTokens`]: inc(usage?.input_tokens || 0),
    [`${usoPath}/outputTokens`]: inc(usage?.output_tokens || 0),
    ...(costo != null ? { [`${usoPath}/costoUSD`]: inc(costo) } : {}),
  }).catch(() => {});

  if (data.tipo === 'gastos') {
    const gastos = limpiarGastos(data.gastos, { hoy, tarjetas, categorias, tc });
    if (gastos.length) return { tipo: 'gastos', gastos, respuesta: data.respuesta || '', tipoCambio: tc?.usdMxn || null };
    return { tipo: 'respuesta', respuesta: data.respuesta || 'No encontré ningún monto para registrar.' };
  }
  return { tipo: 'respuesta', respuesta: data.respuesta || '' };
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Usa POST' }, 405);

  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Falta iniciar sesión' }, 401);
  let uid;
  try {
    uid = (await initAdmin().auth().verifyIdToken(token)).uid;
  } catch {
    return json({ error: 'Tu sesión expiró. Vuelve a entrar.' }, 401);
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Solicitud inválida' }, 400);
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const ping = setInterval(() => controller.enqueue(encoder.encode(' ')), 4000);
      let result;
      try {
        result = await procesar(uid, body);
      } catch (err) {
        console.error('asistente:', err);
        result = { error: err instanceof ErrorAsistente ? err.message : 'El asistente tuvo un problema. Intenta de nuevo en un momento.' };
      } finally {
        clearInterval(ping);
      }
      controller.enqueue(encoder.encode(JSON.stringify(result)));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
};

export const config = { path: '/api/asistente' };
