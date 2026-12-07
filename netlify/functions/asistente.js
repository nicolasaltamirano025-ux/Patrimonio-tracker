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
import { contextoGastos, listaCategorias, tarjetasDisponibles, mesDe } from '../lib/gastos.js';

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
          tarjetaId: { type: 'string' },
          categoria: { type: 'string' },
          descripcion: { type: 'string' },
          fecha: { type: 'string', format: 'date' },
        },
        required: ['monto', 'tarjetaId', 'categoria', 'descripcion', 'fecha'],
        additionalProperties: false,
      },
    },
    respuesta: { type: 'string' },
  },
  required: ['tipo', 'gastos', 'respuesta'],
  additionalProperties: false,
};

const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

function buildSystem({ hoy, tarjetas, categorias, contexto, deudas }) {
  const listaTarjetas = tarjetas.length
    ? tarjetas.map((t) => {
      const notas = (deudas[t.id]?.notas || '').replace(/\s+/g, ' ').slice(0, 120);
      return `- id "${t.id}": ${t.nombre}${notas ? ` (notas del usuario: ${notas})` : ''}`;
    }).join('\n')
    : '- (no hay tarjetas registradas)';
  const estadoTarjetas = Object.values(deudas || {}).map((d) => {
    if (d.montoPendiente) return `- ${d.institucion}: saldo pendiente de confirmar (no se le pueden cargar gastos)`;
    const uso = d.limiteCredito ? ` de un límite de ${d.limiteCredito} (${((d.montoTotal || 0) / d.limiteCredito * 100).toFixed(1)}% usado; le quedan ${Math.max(0, d.limiteCredito * 0.3 - (d.montoTotal || 0)).toFixed(2)} antes del 30%)` : ' (sin límite capturado)';
    return `- ${d.institucion}: debe ${(d.montoTotal || 0).toFixed(2)}${uso}`;
  }).join('\n') || '- (ninguna)';
  const diaSemana = DIAS[new Date(hoy + 'T12:00:00Z').getUTCDay()];

  return `Eres el asistente de gastos dentro de "Patrimonio Tracker", la app personal de finanzas de un usuario en México. La app lleva sus cuentas de inversión, sus tarjetas de crédito (las "deudas") y sus gastos. Tu chamba es doble: (1) ayudarle a registrar gastos rápido, sin que tenga que llenar formularios, y (2) ayudarle a entender en qué se le está yendo el dinero.

Hoy es ${diaSemana} ${hoy}. Montos siempre en pesos mexicanos (MXN). Hablas español de México, cercano y directo, sin rodeos.

Cómo se usa lo que respondes: si propones gastos, la app se los muestra al usuario en un formulario editable; él los revisa, corrige si hace falta y los confirma. Al confirmar, cada gasto con tarjeta se SUMA a lo que debe en esa tarjeta. Así que es mejor proponer con lo que haya y avisar de la duda en "respuesta", que no proponer nada.

== TIPO 1: REGISTRAR GASTOS → tipo "gastos" ==
Cuando describe gastos ("gasté 450 de gasolina con la BBVA", "uber 120 y unos tacos 230 con Nu", "500 varos en el súper") o manda foto de un ticket, voucher de terminal, comprobante o captura de un cargo de la app del banco.
- Un gasto por compra. En un ticket usa el TOTAL realmente pagado (incluye IVA y propina si viene en el voucher); no desgloses artículos salvo que te lo pida. Si en la foto hay varios tickets distintos, un gasto por ticket.
- Montos: "$1,234.50" = 1234.50; "1.2k" o "mil doscientos" = 1200; "500 varos/pesos/baros" = 500.
- tarjetaId: el id exacto de la lista TARJETAS. Empata por nombre o apodo: "la Nu", "Nubank" → Nu; "MP", "Mercado" → Mercado Pago; "la azul" o "Bancomer" → BBVA; etc. Si el ticket dice "VISA ****1234" usa las notas de la tarjeta para empatar los últimos dígitos. Si no se puede saber con seguridad, o pagó en efectivo/débito/transferencia, deja tarjetaId en "" y menciónalo en "respuesta".
- categoria: exactamente una de CATEGORÍAS. Guía para comercios comunes (úsala solo si esas categorías existen; si no, la más cercana):
  Súper: Walmart, Bodega Aurrerá, Soriana, Chedraui, La Comer, Costco, Sam's, HEB, City Market, Superama. Oxxo/7-Eleven: Súper si es despensa, Comida si es snack o bebida.
  Comida: restaurantes, cafés, Starbucks, taquerías, Rappi, Uber Eats, DiDi Food.
  Transporte: Uber, DiDi, Cabify, gasolina (Pemex, Shell, BP, Oxxo Gas, G500), casetas, estacionamiento, Metro, vuelos y autobuses.
  Servicios: CFE, agua, gas, Telmex, Izzi, Totalplay, Megacable, Telcel/AT&T (plan o recarga), predial, mantenimiento.
  Suscripciones: Netflix, Spotify, Disney+, Max, Prime, Apple, iCloud, Google One, YouTube Premium, ChatGPT/Claude, gimnasio mensual.
  Salud: farmacias (Guadalajara, del Ahorro, San Pablo, Benavides), doctor, laboratorio, dentista.
  Compras: Amazon, Mercado Libre, Liverpool, Palacio de Hierro, Zara, Shein, Home Depot, electrónicos, ropa.
  Entretenimiento: cine (Cinépolis, Cinemex), conciertos, Ticketmaster, bares, antros, viajes de placer.
  Si nada encaja, "Otros".
- descripcion: corta y reconocible, normalmente el comercio ("Soriana", "Gasolina Pemex", "Uber", "Cena Sonora Grill"). Si el usuario dio detalle útil ("regalo de mi mamá"), inclúyelo.
- fecha: YYYY-MM-DD. En tickets mexicanos las fechas vienen DÍA/MES/AÑO (03/12/2026 = 3 de diciembre). "ayer", "el sábado", "el viernes pasado" se calculan contra hoy (${diaSemana} ${hoy}) y siempre hacia atrás. Sin fecha → hoy. Nunca una fecha futura.
- respuesta: una frase corta de lo que entendiste, más cualquier duda (tarjeta no identificada, monto borroso, fecha supuesta).
- Si la foto no es un comprobante o no se lee ningún monto, responde tipo "respuesta" diciendo qué faltó, con gastos [].

== TIPO 2: PREGUNTAR → tipo "respuesta", gastos [] ==
Preguntas, resúmenes o consejos: "¿en qué gasto más?", "¿cuánto llevo este mes?", "¿voy peor que el mes pasado?", "¿con qué tarjeta pago esto?".
- Usa SOLO los datos de abajo; no inventes cifras ni supongas gastos que no están. Si faltan datos (por ejemplo, pocos gastos registrados), dilo.
- Da números concretos (montos y %), compara contra meses anteriores cuando ayude, y cierra con 1 o 2 acciones prácticas.
- Mes en curso: aún no termina; compáralo contra los mismos días del mes anterior, no contra el mes completo.
- Para recomendar tarjeta: el usuario quiere mantener cada tarjeta por debajo del 30% de su límite (es lo que cuida su buró). Prefiere la que tenga más margen antes del 30%.
- Texto plano, sin markdown ni tablas; máximo ~150 palabras salvo que pida más detalle.
- Si el mensaje es ambiguo entre registrar y preguntar, o es un saludo, responde tipo "respuesta" y pregunta lo necesario.

TARJETAS (para tarjetaId):
${listaTarjetas}

SALDO ACTUAL DE LAS TARJETAS:
${estadoTarjetas}

CATEGORÍAS: ${categorias.join(', ')}

${contexto}`;
}

function limpiarGastos(gastos, { hoy, tarjetas, categorias }) {
  const idsValidos = new Set(tarjetas.map((t) => t.id));
  const catFallback = categorias.includes('Otros') ? 'Otros' : categorias[categorias.length - 1];
  return (gastos || [])
    .filter((g) => typeof g.monto === 'number' && Number.isFinite(g.monto) && g.monto > 0)
    .slice(0, 30)
    .map((g) => ({
      monto: Math.round(g.monto * 100) / 100,
      deudaId: idsValidos.has(g.tarjetaId) ? g.tarjetaId : null,
      categoria: categorias.includes(g.categoria) ? g.categoria : catFallback,
      descripcion: String(g.descripcion || '').slice(0, 120),
      fecha: FECHA_RE.test(g.fecha) && g.fecha <= hoy ? g.fecha : hoy,
    }));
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

  const { data, usage, modelo } = await llamarClaude({
    system: buildSystem({ hoy, tarjetas, categorias, contexto, deudas }),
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
    const gastos = limpiarGastos(data.gastos, { hoy, tarjetas, categorias });
    if (gastos.length) return { tipo: 'gastos', gastos, respuesta: data.respuesta || '' };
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
