"use server";
import { intentar } from "@/lib/resultado";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { minutaVigente } from "@/lib/contracts/minuta.server";
import { camposFaltantes, type DatosContrato } from "@/lib/contracts/minuta";
import { armarDatosContrato, type RevisionContrato } from "@/lib/contracts/datos";
import { nuevoToken, TOKEN_VIGENCIA_DIAS } from "@/lib/contracts/firma";
import { renderContrato } from "@/lib/contracts/render";
import { enviarCorreo, avisoInterno, nuevoTokenCorreo } from "@/lib/email/send";
import { correoContratoParaFirmar } from "@/lib/email/templates";
import { CONTACTO } from "@/lib/brand";
import { baseUrl } from "@/lib/url";

/**
 * Las acciones del módulo de contratos.
 *
 * Dos reglas que atraviesan todo el archivo:
 *
 * - **Un contrato firmado no se toca.** Corregirlo crea una versión nueva y anula la
 *   anterior. En Camino Sacro no había forma de modificar lo firmado y las tres salidas
 *   eran malas: el contrato miente, se borra y se destruye la prueba, o se arregla por
 *   WhatsApp.
 * - **El estado `enviado` solo se marca si el correo salió.** Si no, Naty creería que el
 *   peregrino lo tiene cuando no le llegó nada.
 */

const RUTA_PEREGRINO = (id: string) => `/peregrinos/${id}`;

/**
 * El contrato se ve en dos sitios: la ficha del peregrino y la pestaña Contratos del camino.
 * Se revalidan los dos siempre, porque desde la pestaña se emite igual que desde la ficha y
 * si no se queda mostrando el estado anterior. Va el patrón de la ruta —no un id— porque acá
 * no sabemos de qué salida es la inscripción.
 */
function revalidarContrato(pilgrimId: string) {
  revalidatePath(RUTA_PEREGRINO(pilgrimId));
  revalidatePath("/caminos/[id]", "page");
}

/** Registra un evento en la bitácora. Nunca lanza: la evidencia no puede tumbar la acción. */
async function anotar(
  contractId: string,
  event: string,
  detalle?: { signerId?: string | null; ip?: string | null; userAgent?: string | null; detail?: unknown }
) {
  try {
    const supabase = createClient();
    await supabase.from("contract_events").insert({
      contract_id: contractId,
      signer_id: detalle?.signerId ?? null,
      event,
      ip: detalle?.ip ?? null,
      user_agent: detalle?.userAgent ?? null,
      detail: detalle?.detail ?? null,
    });
  } catch {
    // Silencio: no perdemos la acción por no poder anotar.
  }
}

/**
 * Qué diría el contrato de esta inscripción y qué falta para poder emitirlo.
 * No escribe nada: es lo que ve Naty antes de generar.
 */
export async function revisarContrato(
  registrationId: string,
  opciones?: { anexo1Url?: string; formaDePagoManual?: string }
): Promise<RevisionContrato> {
  const { datos, pendientes, avisos } = await armarDatosContrato(registrationId, opciones);
  const faltan = camposFaltantes(datos);
  return { datos, pendientes, avisos, listo: pendientes.length === 0 && faltan.length === 0 };
}

/**
 * Genera el contrato en borrador: congela los trece campos, renderiza el PDF sin firmas,
 * lo guarda y calcula su huella.
 */
export async function generarContrato(
  registrationId: string,
  pilgrimId: string,
  opciones?: { anexo1Url?: string; formaDePagoManual?: string }
) {
  return intentar(async () => {
    const supabase = createClient();

    const { datos, pendientes } = await armarDatosContrato(registrationId, opciones);
    if (pendientes.length) {
      throw new Error(
        `Falta ${pendientes.map((p) => p.que_falta).join("; ")}. Completalo antes de generar el contrato.`
      );
    }
    const faltan = camposFaltantes(datos);
    if (faltan.length) throw new Error(`Faltan datos del contrato: ${faltan.join(", ")}.`);

    // Si ya hay uno vivo, este es su reemplazo: se anula el anterior y sube la versión.
    const { data: vigente, error: errVigente } = await supabase
      .from("contracts")
      .select("id, version, status")
      .eq("registration_id", registrationId)
      .in("status", ["borrador", "enviado", "visto", "firmado"])
      .maybeSingle();
    if (errVigente) throw new Error(errVigente.message);

    if (vigente?.status === "firmado") {
      throw new Error(
        "Este contrato ya está firmado. Para cambiarlo hay que anularlo y emitir una versión nueva, " +
          "que el peregrino tendrá que volver a firmar."
      );
    }

    const minuta = await minutaVigente();
    const version = (vigente?.version ?? 0) + 1;
    const token = nuevoToken();
    const codigo = token.slice(0, 8).toUpperCase();

    // El trazo guardado de Naty (Configuración → Mi firma). Va desde el original: el peregrino
    // firma sobre un documento que ya lleva la firma real de la otra parte, no sobre un nombre
    // en cursiva que cambia después. Si aún no la capturó, sale la firma mecánica.
    const { data: ajuste } = await supabase.from("app_settings").select("value").eq("key", "org_signature").maybeSingle();
    const trazoNaty = (ajuste?.value as any)?.data_url as string | undefined;

    const { pdf, sha256: huella } = await renderContrato({
      minuta,
      datos: datos as DatosContrato,
      codigo,
      trazos: trazoNaty ? { camino: trazoNaty } : undefined,
    });

    const anio = new Date().getFullYear();
    const ruta = `${anio}/${registrationId}/Contrato-${codigo}-v${version}.pdf`;
    const { error: errSubida } = await supabase.storage
      .from("contracts")
      .upload(ruta, pdf, { contentType: "application/pdf", upsert: true });
    if (errSubida) throw new Error(`No pude guardar el PDF: ${errSubida.message}`);

    if (vigente) {
      const { error: errAnular } = await supabase
        .from("contracts")
        .update({ status: "anulado", revoked_at: new Date().toISOString() })
        .eq("id", vigente.id);
      if (errAnular) throw new Error(`No pude anular la versión anterior: ${errAnular.message}`);
      await anotar(vigente.id, "anulado", { detail: { motivo: `reemplazado por la versión ${version}` } });
    }

    // Si algo falla de acá en adelante, la versión anterior vuelve a quedar vigente: mejor el
    // contrato de antes que ninguno.
    const restaurarAnterior = async () => {
      if (!vigente) return;
      await supabase.from("contracts").update({ status: vigente.status, revoked_at: null }).eq("id", vigente.id);
      await anotar(vigente.id, "restaurado", { detail: { motivo: `falló la emisión de la versión ${version}` } });
    };

    const { data: creado, error } = await supabase
      .from("contracts")
      .insert({
        registration_id: registrationId,
        parent_contract_id: vigente?.id ?? null,
        version,
        status: "borrador",
        snapshot: datos,
        template_version: minuta.version,
        pdf_original_path: ruta,
        pdf_original_sha256: huella,
        access_token: token,
        token_expires_at: new Date(Date.now() + TOKEN_VIGENCIA_DIAS * 864e5).toISOString(),
      })
      .select("id")
      .single();
    if (error) {
      await restaurarAnterior();
      throw new Error(error.message);
    }

    // Los dos firmantes. Naty firma desde la plataforma; el viajero, por enlace. Sin ellos el
    // contrato no se puede firmar, así que si fallan se deshace el contrato recién creado.
    const { error: errFirmantes } = await supabase.from("contract_signers").insert([
      {
        contract_id: creado.id,
        role: "viajero",
        full_name: datos.viajero_nombre!,
        document_label: datos.viajero_documento_label!,
        email: datos.viajero_email!,
      },
      {
        contract_id: creado.id,
        role: "camino",
        full_name: "NATALIA LARGO DURÁN",
        document_label: "C.C. 1.037.593.713",
        email: CONTACTO.correo,
      },
    ]);
    if (errFirmantes) {
      const { error: errBorrar } = await supabase.from("contracts").delete().eq("id", creado.id);
      if (errBorrar) {
        await supabase.from("contracts").update({ status: "anulado", revoked_at: new Date().toISOString() }).eq("id", creado.id);
      }
      await restaurarAnterior();
      throw new Error(`No pude registrar los firmantes del contrato: ${errFirmantes.message}`);
    }

    await anotar(creado.id, "creado", { detail: { version, minuta: minuta.version, sha256: huella } });
    revalidarContrato(pilgrimId);
    return { contractId: creado.id, codigo, version };
  });
}

/**
 * Manda el contrato a firmar. Solo marca `enviado` si el correo salió de verdad.
 *
 * Con `pruebaEmail` el correo va a esa dirección y no a la del peregrino, con el asunto
 * marcado como prueba, y el contrato NO cambia de estado: es para ver cómo llega — el
 * enlace de firma es el real, así que quien reciba la prueba podría firmar; por eso solo
 * se usa con un correo propio.
 */
/**
 * Deja el contrato como enviado: renueva la vigencia del enlace y registra la firma de Naty.
 * Lo usan el correo, WhatsApp y el enlace copiado: los tres le entregan al peregrino el mismo
 * enlace, así que los tres cuentan igual.
 */
async function marcarComoEnviado(supabase: ReturnType<typeof createClient>, contractId: string, queSalio: string) {
  // Renovamos la vigencia del enlace: el del último envío siempre tiene que funcionar.
  const enviadoEn = new Date().toISOString();
  const { error: errEstado } = await supabase
    .from("contracts")
    .update({
      status: "enviado",
      sent_at: enviadoEn,
      token_expires_at: new Date(Date.now() + TOKEN_VIGENCIA_DIAS * 864e5).toISOString(),
      reminder_count: 0,
    })
    .eq("id", contractId);
  if (errEstado) {
    await anotar(contractId, "enviado", { detail: { error: errEstado.message } });
    throw new Error(`${queSalio}, pero no pude marcar el contrato como enviado: ${errEstado.message}`);
  }

  // Naty firma en este momento: el envío al peregrino es su acto de firma, con su trazo
  // guardado ya estampado en el PDF. Así lo dice el Informe de Firmas. Un reenvío no la
  // mueve: la firma es la del primer envío.
  const { error: errFirmaCamino } = await supabase
    .from("contract_signers")
    .update({ signed_at: enviadoEn, auth_method: "sesion_plataforma" })
    .eq("contract_id", contractId)
    .eq("role", "camino")
    .is("signed_at", null);
  if (errFirmaCamino) {
    throw new Error(`${queSalio}, pero no quedó registrada la firma de la organizadora: ${errFirmaCamino.message}`);
  }
}

export async function enviarContratoAFirmar(
  contractId: string,
  pilgrimId: string,
  opciones?: { pruebaEmail?: string | null }
) {
  return intentar(async () => {
    const supabase = createClient();
    const pruebaEmail = opciones?.pruebaEmail?.trim() || null;
    if (pruebaEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(pruebaEmail)) {
      throw new Error("El correo de prueba no tiene forma de correo.");
    }

    const { data: c, error } = await supabase
      .from("contracts")
      .select(
        `id, status, access_token, snapshot, version,
         registrations:registration_id ( departures:departure_id ( name ) )`
      )
      .eq("id", contractId)
      .single();
    if (error || !c) throw new Error(error?.message ?? "No encontré el contrato.");
    if (c.status === "firmado") throw new Error("Este contrato ya está firmado.");
    if (c.status === "anulado") throw new Error("Este contrato está anulado.");

    const s = c.snapshot as DatosContrato;
    const camino = (c.registrations as any)?.departures?.name ?? "tu Camino";
    const tokenWeb = nuevoTokenCorreo();
    const urlFirma = `${baseUrl()}/firmar/${c.access_token}`;

    const correo = correoContratoParaFirmar({
      nombre: s.viajero_nombre,
      camino,
      valorTotal: s.valor_total,
      formaDePago: s.forma_de_pago,
      urlFirma,
      urlVersionWeb: `${baseUrl()}/correo/${tokenWeb}`,
    });

    const r = await enviarCorreo({
      ...correo,
      subject: pruebaEmail ? `[PRUEBA] ${correo.subject}` : correo.subject,
      to: pruebaEmail ?? s.viajero_email,
      tipo: "contrato_firmar",
      templateSlug: "contrato_firmar",
      tokenVersionWeb: tokenWeb,
    });

    if (!r.ok) {
      await anotar(contractId, pruebaEmail ? "prueba_fallida" : "enviado", { detail: { error: r.error, to: pruebaEmail ?? s.viajero_email } });
      throw new Error(`No pude enviar el correo: ${r.error}`);
    }

    if (pruebaEmail) {
      // Una prueba no mueve el estado ni renueva el enlace: el peregrino no recibió nada.
      await anotar(contractId, "prueba_enviada", { detail: { to: pruebaEmail, messageId: r.messageId } });
      return { ok: true as const, prueba: pruebaEmail };
    }

    await marcarComoEnviado(supabase, contractId, "El correo salió");

    await anotar(contractId, "enviado", { detail: { to: s.viajero_email, messageId: r.messageId } });
    revalidarContrato(pilgrimId);
    return { ok: true as const };
  });
}

/**
 * El enlace de firma para mandarlo por WhatsApp o pegarlo donde sea, sin correo de por medio.
 *
 * Deja el contrato como enviado igual que el correo: el enlace es el mismo y no hay forma de
 * saber si Naty lo mandó o no después de copiarlo. Si se arrepiente, el contrato sigue
 * pudiéndose anular. El código de firma sigue llegando al correo del peregrino.
 */
export async function compartirContratoParaFirmar(
  contractId: string,
  pilgrimId: string,
  canal: "whatsapp" | "enlace"
) {
  return intentar(async () => {
    const supabase = createClient();
    const { data: c, error } = await supabase
      .from("contracts")
      .select(
        `id, status, access_token, snapshot,
         registrations:registration_id ( departures:departure_id ( name ), pilgrims:pilgrim_id ( full_name, phone ) )`
      )
      .eq("id", contractId)
      .single();
    if (error || !c) throw new Error(error?.message ?? "No encontré el contrato.");
    if (c.status === "firmado") throw new Error("Este contrato ya está firmado.");
    if (c.status === "anulado") throw new Error("Este contrato está anulado.");

    const s = c.snapshot as DatosContrato;
    const reg = c.registrations as any;
    const url = `${baseUrl()}/firmar/${c.access_token}`;

    await marcarComoEnviado(supabase, contractId, "El enlace está listo");
    await anotar(contractId, "enviado", { detail: { canal } });
    revalidarContrato(pilgrimId);

    return {
      ok: true as const,
      url,
      nombre: String(s.viajero_nombre ?? reg?.pilgrims?.full_name ?? "").split(" ")[0],
      camino: reg?.departures?.name ?? "tu Camino",
      email: s.viajero_email ?? null,
      telefono: (reg?.pilgrims?.phone as string | null) ?? null,
    };
  });
}

/** Anula el contrato vigente sin crear otro. */
export async function anularContrato(contractId: string, pilgrimId: string, motivo?: string) {
  return intentar(async () => {
    const supabase = createClient();
    const { data: c, error: errLeer } = await supabase.from("contracts").select("status").eq("id", contractId).single();
    if (errLeer) throw new Error(errLeer.message);
    if (c?.status === "firmado") {
      throw new Error("Un contrato firmado no se anula: se emite una versión nueva que lo reemplaza.");
    }
    const { error } = await supabase
      .from("contracts")
      .update({ status: "anulado", revoked_at: new Date().toISOString() })
      .eq("id", contractId);
    if (error) throw new Error(error.message);
    await anotar(contractId, "anulado", { detail: { motivo: motivo ?? null } });
    revalidarContrato(pilgrimId);
  });
}

/** URL firmada de corta vida para descargar el PDF. Nada se sirve directo desde Storage. */
export async function urlDescargaContrato(contractId: string): Promise<string | null> {
  const supabase = createClient();
  const { data: c } = await supabase
    .from("contracts")
    .select("pdf_signed_path, pdf_original_path")
    .eq("id", contractId)
    .single();
  const ruta = c?.pdf_signed_path ?? c?.pdf_original_path;
  if (!ruta) return null;
  const { data } = await supabase.storage.from("contracts").createSignedUrl(ruta, 60);
  return data?.signedUrl ?? null;
}

/**
 * Comprueba que el archivo guardado siga siendo el que se firmó.
 * Es el hallazgo que quedó abierto en Camino Sacro: la huella se guardaba y no la leía nadie.
 */
export async function verificarIntegridad(contractId: string) {
  const supabase = createClient();
  const { data: c } = await supabase
    .from("contracts")
    .select("pdf_signed_path, pdf_signed_sha256, pdf_original_path, pdf_original_sha256")
    .eq("id", contractId)
    .single();
  if (!c) throw new Error("No encontré el contrato.");

  const ruta = c.pdf_signed_path ?? c.pdf_original_path;
  const esperado = c.pdf_signed_path ? c.pdf_signed_sha256 : c.pdf_original_sha256;
  if (!ruta || !esperado) return { ok: false as const, motivo: "Todavía no hay PDF guardado." };

  const { data: archivo, error } = await supabase.storage.from("contracts").download(ruta);
  if (error || !archivo) return { ok: false as const, motivo: `No pude leer el archivo: ${error?.message}` };

  const { sha256 } = await import("@/lib/contracts/firma");
  const real = sha256(Buffer.from(await archivo.arrayBuffer()));
  return real === esperado
    ? { ok: true as const, huella: real }
    : { ok: false as const, motivo: "La huella no coincide: el archivo cambió desde que se firmó.", huella: real };
}

/** Aviso a Naty cuando alguien firma. Va aparte del correo al peregrino, nunca encadenado. */
export async function avisarFirma(nombre: string, camino: string) {
  await avisoInterno(`Firmó ${nombre}`, `${nombre} acaba de firmar su contrato del ${camino}.`);
}

/**
 * Guarda la firma de Naty. Se estampa en todos los contratos que emita, así que se captura
 * una sola vez. Sin esto los contratos salen con su nombre en cursiva.
 */
export async function guardarFirmaOrganizador(trazoDataUrl: string) {
  return intentar(async () => {
    const { trazoValido } = await import("@/lib/contracts/firma");
    const v = trazoValido(trazoDataUrl);
    if (!v.ok) throw new Error(v.error);

    const supabase = createClient();
    const { error } = await supabase
      .from("app_settings")
      .upsert(
        { key: "org_signature", value: { data_url: trazoDataUrl, updated_at: new Date().toISOString() } },
        { onConflict: "key" }
      );
    if (error) throw new Error(error.message);
    revalidatePath("/configuracion");
  });
}
