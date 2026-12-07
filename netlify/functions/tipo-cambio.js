// GET /api/tipo-cambio — la app lo llama al abrir si el tipo de cambio guardado no es de hoy.
// Verifica la sesión de Firebase, refresca patrimonio/{uid}/tipoCambio y lo regresa.

import admin from 'firebase-admin';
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

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export default async (req) => {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Falta iniciar sesión' }, 401);
  let uid;
  try {
    uid = (await initAdmin().auth().verifyIdToken(token)).uid;
  } catch {
    return json({ error: 'Sesión inválida' }, 401);
  }
  const url = new URL(req.url);
  const hoy = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('hoy') || '') ? url.searchParams.get('hoy') : new Date().toISOString().slice(0, 10);
  const tc = await tipoCambioUsuario(initAdmin().database(), uid, hoy);
  return tc ? json(tc) : json({ error: 'No se pudo obtener el tipo de cambio' }, 502);
};

export const config = { path: '/api/tipo-cambio' };
