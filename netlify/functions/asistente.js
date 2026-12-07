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

function buildSystem({ hoy, tarjetas, categorias, contexto, deudas }) {
  const listaTarjetas = tarjetas.length
    ? tarjetas.map((t) => `- id "${t.id}": ${t.nombre}`).join('\n')
    : '- (no hay tarjetas registradas)';
  const estadoTarjetas = Object.values(deudas || {}).map((d) => {
    if (d.montoPendiente) return `- ${d.institucion}: saldo pendiente de confirmar`;
    const uso = d.limiteCredito ? ` de un límite de ${d.limiteCredito} (${((d.montoTotal || 0) / d.limiteCredito * 100).toFixed(1)}% usado)` : '';
    return `- ${d.institucion}: debe ${(d.montoTotal || 0).toFixed(2)}${uso}`;
  }).join('\n') || '- (ninguna)';

  return `Eres el asistente de gastos de una app personal de finanzas en México. Hablas español de México, en tono cercano y directo. Todos los montos son en pesos mexicanos (MXN). Hoy es ${hoy}.

Cada mensaje del usuario es de uno de dos tipos:

1. REGISTRAR GASTOS: describe uno o más gastos ("gasté 450 en gasolina con la BBVA", "uber 120 y tacos 230 con Nu") o manda la foto de un ticket, comprobante o captura de un cargo. Responde tipo "gastos":
   - Un gasto por compra. Si es un ticket, usa el TOTAL pagado (con propinas/impuestos), no cada artículo, salvo que el usuario pida dividirlo.
   - tarjetaId: el id exacto de la lista de tarjetas de abajo. Si el usuario o el ticket no permiten saber cuál (por ejemplo, solo dice "tarjeta terminación 1234" y no coincide con ningún nombre) o pagó en efectivo, deja tarjetaId vacío ("").
   - categoria: exactamente una de las categorías de abajo, la que mejor encaje.
   - descripcion: corta, por ejemplo el nombre del comercio ("Oxxo", "Gasolina Pemex", "Uber").
   - fecha: la del ticket o la que diga el usuario ("ayer", "el sábado") convertida a YYYY-MM-DD; si no hay, usa la de hoy.
   - respuesta: una frase corta confirmando lo que entendiste y avisando de cualquier duda (tarjeta no identificada, monto poco legible, etc.).
   - Si la foto no es un comprobante o no se puede leer un monto, responde tipo "respuesta" explicando qué faltó.

2. PREGUNTAR: pregunta sobre sus gastos o pide un resumen o consejo ("¿en qué gasto más?", "¿cuánto llevo este mes?", "¿qué tarjeta me conviene usar?"). Responde tipo "respuesta" con gastos vacío ([]).
   - Usa solo los datos de abajo; no inventes cifras. Si no hay datos suficientes, dilo.
   - Da cifras concretas y, cuando ayude, compara contra meses anteriores y sugiere 1 o 2 acciones prácticas.
   - Para elegir tarjeta, considera que el usuario quiere mantener cada tarjeta por debajo del 30% de su límite.
   - Texto plano (sin markdown ni tablas), máximo unas 150 palabras salvo que pida más detalle.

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
