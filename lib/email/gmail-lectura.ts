import "server-only";

/**
 * El asistente LEE el buzón de elcaminoconnaty@gmail.com. Solo lee: el workflow de n8n
 * "Asistente → Gmail (solo lectura)" (id `bPjiIwH2ZKnGc8JG`, webhook `asistente-gmail`) no
 * tiene ningún nodo que envíe, borre, archive ni marque como leído. Usa la misma credencial
 * de Gmail y el mismo secreto que el workflow de envíos a proveedores (`lib/email/gmail.ts`).
 *
 * La URL sale de `N8N_GMAIL_LECTURA_URL` o, si no está, del mismo host del webhook de envíos.
 */

export type CorreoListado = {
  id: string;
  threadId: string;
  fecha: string | null;
  de: string;
  para: string;
  asunto: string;
  extracto: string;
  sinLeer: boolean;
  etiquetas: string[];
};

export type MensajeHilo = {
  id: string;
  fecha: string | null;
  de: string;
  para: string;
  cc: string;
  asunto: string;
  cuerpo: string;
  adjuntos: { nombre: string; tipo: string; bytes: number }[];
};

function configuracion(): { url: string; secreto: string } | null {
  const secreto = process.env.N8N_GMAIL_SECRET;
  const envios = process.env.N8N_GMAIL_WEBHOOK_URL;
  const url = process.env.N8N_GMAIL_LECTURA_URL || (envios ? envios.replace(/\/webhook\/[^/]+$/, "/webhook/asistente-gmail") : null);
  if (!url || !secreto) return null;
  return { url, secreto };
}

/** Los correos de marketing traen relleno invisible en el extracto; se limpia. */
function limpiar(s: string) {
  return s.replace(/[͏​-‏⁠﻿­]/g, "").replace(/\s+/g, " ").trim();
}

async function llamar(body: Record<string, unknown>): Promise<{ ok: true; datos: any } | { ok: false; error: string }> {
  const cfg = configuracion();
  if (!cfg) return { ok: false, error: "La lectura de Gmail no está configurada: faltan N8N_GMAIL_SECRET y N8N_GMAIL_WEBHOOK_URL en Railway." };
  try {
    const r = await fetch(cfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-webhook-secret": cfg.secreto },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
      cache: "no-store",
    });
    const texto = await r.text();
    let datos: any = null;
    try {
      datos = texto ? JSON.parse(texto) : null;
    } catch {}
    if (!datos || datos.ok === false) {
      const motivo = datos?.error ? String(datos.error) : `n8n respondió ${r.status}. ${texto.slice(0, 200)}`;
      return {
        ok: false,
        error: /authorization grant|invalid_grant|refresh token/i.test(motivo)
          ? "Gmail rechazó la credencial: hay que volver a conectar elcaminoconnaty@gmail.com en n8n (Credentials → Gmail account → Reconnect)."
          : motivo,
      };
    }
    return { ok: true, datos };
  } catch (e: any) {
    return { ok: false, error: e?.name === "TimeoutError" ? "Gmail tardó demasiado en responder." : String(e?.message ?? e) };
  }
}

/** Busca con la sintaxis del buscador de Gmail (`from:`, `subject:`, `newer_than:7d`, `is:unread`…). Máximo 30. */
export async function buscarCorreos(q: string, limite = 15): Promise<{ ok: true; correos: CorreoListado[] } | { ok: false; error: string }> {
  const r = await llamar({ action: "buscar", q, limit: limite });
  if (!r.ok) return r;
  const correos: CorreoListado[] = (Array.isArray(r.datos.correos) ? r.datos.correos : []).map((c: any) => ({
    id: String(c.id),
    threadId: String(c.threadId),
    fecha: c.fecha ?? null,
    de: String(c.de ?? ""),
    para: String(c.para ?? ""),
    asunto: limpiar(String(c.asunto ?? "")),
    extracto: limpiar(String(c.extracto ?? "")),
    sinLeer: Boolean(c.sinLeer),
    etiquetas: Array.isArray(c.etiquetas) ? c.etiquetas.map(String) : [],
  }));
  return { ok: true, correos };
}

/** Todos los mensajes de un hilo, con el cuerpo en texto (recortado a ~12.000 caracteres cada uno). */
export async function leerHilo(threadId: string): Promise<{ ok: true; mensajes: MensajeHilo[] } | { ok: false; error: string }> {
  const r = await llamar({ action: "hilo", threadId });
  if (!r.ok) return r;
  const mensajes: MensajeHilo[] = (Array.isArray(r.datos.mensajes) ? r.datos.mensajes : []).map((m: any) => ({
    id: String(m.id),
    fecha: m.fecha ?? null,
    de: String(m.de ?? ""),
    para: String(m.para ?? ""),
    cc: String(m.cc ?? ""),
    asunto: limpiar(String(m.asunto ?? "")),
    cuerpo: String(m.cuerpo ?? "").replace(/[͏​-‏⁠﻿­]/g, ""),
    adjuntos: Array.isArray(m.adjuntos) ? m.adjuntos : [],
  }));
  return { ok: true, mensajes };
}
