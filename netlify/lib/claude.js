// Llamadas a la API de Claude, compartidas por asistente.js y daily-alerts.js.
// Requiere la variable de entorno ANTHROPIC_API_KEY (Netlify → Environment variables).
// ASISTENTE_MODEL es opcional para cambiar de modelo sin tocar código.

import Anthropic from '@anthropic-ai/sdk';

// Sonnet 5.5 por defecto: registrar gastos y contestar preguntas sobre ellos es trabajo
// sencillo, no hace falta Opus. Haiku 5.5 (ASISTENTE_MODEL=claude-haiku-5-5) es aún más barato.
export const MODELO = process.env.ASISTENTE_MODEL || 'claude-sonnet-5-5';

// Haiku 5.5 no tiene fallback del lado del servidor; mandarle el parámetro daría error.
const SOPORTA_FALLBACKS = (m) => !m.startsWith('claude-haiku');

// USD por millón de tokens (entrada, salida). Solo para estimar el gasto en la app.
const PRECIOS = {
  'claude-sonnet-5-5': [2, 10],
  'claude-opus-5-5': [4, 20],
  'claude-haiku-5-5': [0.10, 0.50],
};

export function costoEstimadoUSD(modelo, usage) {
  const p = PRECIOS[modelo];
  if (!p || !usage) return null;
  return ((usage.input_tokens || 0) * p[0] + (usage.output_tokens || 0) * p[1]) / 1e6;
}

export class ErrorAsistente extends Error {}

// Hace una llamada con salida JSON validada por esquema y regresa { data, usage, modelo }.
// El esquema debe ser estático (la API lo compila la primera vez y lo cachea).
export async function llamarClaude({ system, messages, schema, maxTokens = 4000, effort = 'low', timeoutMs = 50000 }) {
  if (!process.env.ANTHROPIC_API_KEY) throw new ErrorAsistente('El asistente no está activado: falta ANTHROPIC_API_KEY en Netlify.');
  const client = new Anthropic({ timeout: timeoutMs, maxRetries: 1 });
  // Si el modelo rechaza la solicitud por política, la API la reintenta sola con el
  // modelo de respaldo recomendado, dentro de la misma llamada.
  const fallback = SOPORTA_FALLBACKS(MODELO) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {};
  const response = await client.beta.messages.create({
    model: MODELO,
    max_tokens: maxTokens,
    ...fallback,
    // effort "low": en tareas simples el modelo casi no "piensa" → más rápido y barato.
    output_config: { effort, format: { type: 'json_schema', schema } },
    system,
    messages,
  });

  if (response.stop_reason === 'refusal') throw new ErrorAsistente('El asistente no pudo procesar esta solicitud. Intenta reformularla.');
  if (response.stop_reason === 'max_tokens') throw new ErrorAsistente('La respuesta quedó incompleta. Intenta con algo más corto o más específico.');
  const texto = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let data;
  try {
    data = JSON.parse(texto);
  } catch {
    throw new ErrorAsistente('El asistente regresó una respuesta que no se pudo leer. Intenta de nuevo.');
  }
  return { data, usage: response.usage, modelo: response.model || MODELO };
}
