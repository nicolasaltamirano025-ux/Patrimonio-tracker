// Asistente de la app (Netlify Function v2, respuesta en streaming).
//
// La app le manda texto ("pagué 3 mil a la Nu desde Revolut", "gasté 40 dlls en Target
// con Chase", "abrí una cuenta en MP con 10 mil al 14%"), una foto de un recibo, o una
// pregunta ("¿dónde me conviene meter 10 mil?"). La función:
//   1. Verifica el token de Firebase del usuario (nadie más puede usarla ni ver sus datos).
//   2. Lee de Firebase sus cuentas, tarjetas, categorías, gastos y últimos movimientos.
//   3. Le pregunta a Claude, que responde con JSON validado por esquema:
//      { tipo: "operaciones", operaciones: [...] } → la app las muestra para confirmar
//      { tipo: "respuesta", respuesta }            → la app muestra el texto
// Instrucciones, esquema y validación: netlify/lib/operaciones.js.
// NO guarda nada por sí sola: el usuario siempre revisa y confirma en la app.
//
// Por qué streaming: las funciones normales de Netlify se cortan a los ~10 s, y leer
// una foto puede tardar más. Una respuesta en streaming puede durar hasta 60 s; mandamos
// espacios cada pocos segundos para mantener viva la conexión y al final el JSON.
//
// Variables de entorno: FIREBASE_SERVICE_ACCOUNT_B64, FIREBASE_DB_URL, ANTHROPIC_API_KEY,
// y opcionalmente ASISTENTE_MODEL.

import admin from 'firebase-admin';
import { llamarClaude, costoEstimadoUSD, ErrorAsistente } from '../lib/claude.js';
import { contextoGastos, listaCategorias, mesDe } from '../lib/gastos.js';
import { SCHEMA, buildSystem, contextoMovimientos, limpiarOperaciones } from '../lib/operaciones.js';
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

  const [deudasSnap, rendimientosSnap, categoriasSnap, gastosSnap, movimientosSnap] = await Promise.all([
    db.ref(uRoot(uid, 'deudas')).once('value'),
    db.ref(uRoot(uid, 'rendimientos')).once('value'),
    db.ref(uRoot(uid, 'categorias')).once('value'),
    db.ref(uRoot(uid, 'gastos')).once('value'),
    db.ref(uRoot(uid, 'movimientos')).limitToLast(40).once('value'),
  ]);
  const deudas = deudasSnap.val() || {};
  const rendimientos = rendimientosSnap.val() || {};
  const categorias = listaCategorias(categoriasSnap.val());
  const tc = await tipoCambioUsuario(db, uid, hoy).catch(() => null);

  const { data, usage, modelo } = await llamarClaude({
    system: buildSystem({
      hoy, deudas, rendimientos, categorias, tc,
      contextoGastos: contextoGastos(gastosSnap.val() || {}, deudas, hoy),
      contextoMovimientos: contextoMovimientos(movimientosSnap.val()),
    }),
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

  if (data.tipo === 'operaciones') {
    const { operaciones, descartadas } = limpiarOperaciones(data.operaciones, { hoy, deudas, rendimientos, categorias, tc });
    const aviso = descartadas ? ` (Dejé fuera ${descartadas} operación${descartadas === 1 ? '' : 'es'} que no pude identificar bien; dímela${descartadas === 1 ? '' : 's'} de nuevo con más detalle.)` : '';
    if (operaciones.length) return { tipo: 'operaciones', operaciones, respuesta: (data.respuesta || '') + aviso, tipoCambio: tc?.usdMxn || null };
    return { tipo: 'respuesta', respuesta: (data.respuesta || 'No encontré ninguna operación para registrar.') + aviso };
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
