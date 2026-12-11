import "server-only";
import { revalidatePath } from "next/cache";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { FilaVista, VistaAccion } from "@/lib/asistente/acciones";
import { ACCOUNTS, EXPENSE_CATEGORIES_OPERATIVO, EXPENSE_CATEGORIES_PERSONAL, GLOBAL66, PAYMENT_METHODS, REGISTRATION_STATUSES } from "@/lib/constants";
import { normalizarCelular } from "@/lib/telefono";
import { hoyBogota } from "@/lib/utils";
import { setReferredBy, updateRegistrationDetails } from "@/lib/actions/pilgrims";
import { createPenaltyMovement, createPilgrimPayment, updatePilgrimPayment } from "@/lib/actions/payments";
import { registerClosingPayment, registerRefund } from "@/lib/actions/settlement";
import { createProviderPayment } from "@/lib/actions/reservations";
import { createExpense } from "@/lib/actions/expenses";

/**
 * Los cambios que el asistente puede proponer sobre los datos del camino.
 *
 * Reglas (las mismas de `acciones.ts`):
 *   - Proponer no toca nada: valida, busca duplicados, arma la lista "antes → después" y la
 *     deja como tarjeta. Se ejecuta solo cuando la persona toca Confirmar.
 *   - Ejecutar reutiliza las MISMAS funciones que usan los formularios de la plataforma
 *     (`createPilgrimPayment`, `registerRefund`, `createProviderPayment`, `createExpense`…),
 *     así las reglas de negocio (signo de devoluciones, Global 66, tasa de cierre, cuota del
 *     cronograma, reserva "pagada") viven en un solo lugar.
 *   - Nada crea un peregrino si ya existe uno parecido: primero hay que usar el existente.
 */

type Preview = Omit<VistaAccion, "id" | "kind" | "status" | "resultado">;
export type Propuesta = { vista: VistaAccion } | { error: string };
export type Ejecucion = { ok: boolean; resumen: string; filas: FilaVista[] };

const eur = (n: number) => `${n.toLocaleString("es-CO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
const cop = (n: number) => `$ ${Math.round(n).toLocaleString("es-CO")} COP`;
const usd = (n: number) => `${n.toLocaleString("es-CO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
const plata = (n: number, moneda: string) => (moneda === "COP" ? cop(n) : moneda === "USD" ? usd(n) : eur(n));
const fila = (nombre: string, hara: string, ok = true): FilaVista => ({ nombre, email: null, hara, ok });
const aviso = (hara: string): FilaVista => ({ nombre: "Ojo", email: null, hara, ok: false });
const normal = (s: string | null | undefined) =>
  String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9@.+ ]/g, " ").replace(/\s+/g, " ").trim();

async function guardar(supabase: SupabaseClient, conversationId: string, kind: string, params: unknown, preview: Preview): Promise<Propuesta> {
  const { data, error } = await supabase
    .from("assistant_actions")
    .insert({ conversation_id: conversationId, kind, params, preview })
    .select("id")
    .single();
  if (error) return { error: `No pude dejar la propuesta: ${error.message}` };
  return { vista: { id: data.id, kind, status: "propuesta", ...preview, resultado: null } };
}

function canonico(lista: readonly string[], valor: string | null | undefined, que: string): string | null {
  if (!valor) return null;
  const v = normal(valor);
  const hallado = lista.find((x) => normal(x) === v);
  if (!hallado) throw new Error(`${que} "${valor}" no existe. Opciones: ${lista.join(", ")}.`);
  return hallado;
}

async function trmDelDia(supabase: SupabaseClient, fecha: string): Promise<number | null> {
  const { data } = await supabase.from("trm_rates").select("eur_cop").lte("date", fecha).order("date", { ascending: false }).limit(1).maybeSingle();
  return data?.eur_cop ? Number(data.eur_cop) : null;
}

function fechaValida(f: string | null | undefined): string {
  const fecha = f || hoyBogota();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) throw new Error(`Fecha inválida "${f}": usá AAAA-MM-DD.`);
  return fecha;
}

/** Corre el preparador y convierte los `throw` de validación en un error para el modelo. */
async function validando(fn: () => Promise<Propuesta>): Promise<Propuesta> {
  try {
    return await fn();
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

// =========================================================================================
// 1. Inscribir a un peregrino en un camino (crearlo solo si de verdad no existe)
// =========================================================================================

export const CAMPOS_PEREGRINO = {
  full_name: "Nombre completo",
  email: "Correo",
  phone: "Celular",
  country: "País",
  nationality: "Nacionalidad",
  document_kind: "Tipo de documento",
  document_id: "Cédula / documento",
  passport_number: "Pasaporte",
  passport_issue_date: "Expedición del pasaporte",
  passport_expiry_date: "Vencimiento del pasaporte",
  sex: "Sexo",
  birth_date: "Fecha de nacimiento",
  address: "Dirección",
  nickname: "Apodo",
  instagram: "Instagram",
  emergency_contact_name: "Contacto de emergencia",
  emergency_contact_phone: "Celular de emergencia",
  emergency_contact_relation: "Parentesco del contacto",
  dietary_notes: "Alimentación / alergias",
  shirt_size: "Talla de camiseta",
  sandal_size: "Talla de sandalia",
  notes: "Notas",
} as const;
export type CampoPeregrino = keyof typeof CAMPOS_PEREGRINO;
export type DatosPeregrino = Partial<Record<CampoPeregrino, string | number | null>>;

function limpiarDatosPeregrino(d: DatosPeregrino): DatosPeregrino {
  const out: DatosPeregrino = {};
  for (const [k, v] of Object.entries(d)) {
    if (!(k in CAMPOS_PEREGRINO) || v === undefined) continue;
    let valor: string | number | null = typeof v === "string" ? v.trim() || null : v;
    if (k === "email" && typeof valor === "string") valor = valor.toLowerCase();
    if ((k === "phone" || k === "emergency_contact_phone") && typeof valor === "string") valor = normalizarCelular(valor);
    if (k === "sex" && valor != null && !["F", "M"].includes(String(valor))) throw new Error('El sexo va como "F" o "M".');
    if (k === "document_kind" && valor != null && !["pasaporte", "cedula"].includes(String(valor))) throw new Error('Tipo de documento: "pasaporte" o "cedula".');
    if (k === "shirt_size" && valor != null && !["XS", "S", "M", "L", "XL"].includes(String(valor))) throw new Error("Talla de camiseta: XS, S, M, L o XL.");
    if (k === "sandal_size" && valor != null) {
      const n = Number(valor);
      if (!(n >= 35 && n <= 45)) throw new Error("La talla de sandalia va de 35 a 45.");
      valor = n;
    }
    if (/(_date)$/.test(k) && valor != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(valor))) throw new Error(`${CAMPOS_PEREGRINO[k as CampoPeregrino]}: usá AAAA-MM-DD.`);
    (out as any)[k] = valor;
  }
  return out;
}

type Candidato = { id: string; full_name: string; email: string | null; phone: string | null; document_id: string | null; passport_number: string | null; motivo: string };

/** Peregrinos (no borrados) que podrían ser la misma persona. */
async function posiblesDuplicados(supabase: SupabaseClient, d: DatosPeregrino, excluir?: string): Promise<Candidato[]> {
  const { data } = await supabase
    .from("pilgrims")
    .select("id, full_name, email, phone, document_id, passport_number")
    .is("deleted_at", null);
  const nombre = normal(d.full_name as string);
  const tokens = nombre.split(" ").filter((t) => t.length > 2);
  const email = normal(d.email as string);
  const tel = d.phone ? String(d.phone).replace(/\D/g, "").slice(-10) : "";
  const doc = normal(d.document_id as string).replace(/\D/g, "");
  const pas = normal(d.passport_number as string).replace(/\s/g, "");
  const out: Candidato[] = [];
  for (const p of data ?? []) {
    if (p.id === excluir) continue;
    const motivos: string[] = [];
    if (email && normal(p.email) === email) motivos.push("mismo correo");
    if (tel.length >= 7 && String(p.phone ?? "").replace(/\D/g, "").slice(-10) === tel) motivos.push("mismo celular");
    if (doc.length >= 5 && normal(p.document_id).replace(/\D/g, "") === doc) motivos.push("misma cédula");
    if (pas.length >= 5 && normal(p.passport_number).replace(/\s/g, "") === pas) motivos.push("mismo pasaporte");
    const suyo = normal(p.full_name);
    if (nombre && suyo === nombre) motivos.push("mismo nombre");
    else if (tokens.length >= 2) {
      const suyos = suyo.split(" ").filter((t) => t.length > 2);
      const [corto, largo] = tokens.length <= suyos.length ? [tokens, suyos] : [suyos, tokens];
      if (corto.length >= 2 && corto.every((t) => largo.includes(t))) motivos.push("nombre parecido");
    }
    if (motivos.length) out.push({ ...p, motivo: motivos.join(", ") });
  }
  return out;
}

export type ParamsInscripcion = {
  departure_id: string;
  pilgrim_id?: string | null;
  nuevo?: DatosPeregrino | null;
  total_eur?: number | null;
  discount_eur?: number | null;
  status?: string | null;
  paga_en_pesos?: boolean | null;
  notes?: string | null;
  referred_by?: "ecn" | "aliado" | null;
  /** Solo si la persona confirmó que los posibles duplicados NO son la misma persona. */
  forzar_nuevo?: boolean | null;
};

export function prepararInscripcion(supabase: SupabaseClient, conversationId: string, p: ParamsInscripcion): Promise<Propuesta> {
  return validando(async () => {
    const { data: camino } = await supabase.from("departures").select("id, name, base_price_eur, alliance_partner, status").eq("id", p.departure_id).maybeSingle();
    if (!camino) throw new Error(`No existe un camino con id ${p.departure_id}.`);
    if (!p.pilgrim_id && !p.nuevo) throw new Error("Pasá pilgrim_id (si ya existe) o los datos de la persona nueva en `nuevo`.");
    if (p.pilgrim_id && p.nuevo) throw new Error("Pasá pilgrim_id O nuevo, no los dos. Para cambiar datos de alguien que ya existe usá proponer_editar_peregrino.");

    const filas: FilaVista[] = [];
    let nombre: string;
    let nuevo: DatosPeregrino | null = null;

    if (p.pilgrim_id) {
      const { data: per } = await supabase.from("pilgrims").select("id, full_name, email, deleted_at, is_team").eq("id", p.pilgrim_id).maybeSingle();
      if (!per) throw new Error(`No existe un peregrino con id ${p.pilgrim_id}.`);
      if (per.deleted_at) throw new Error(`${per.full_name} está eliminado de la plataforma; no se puede inscribir así.`);
      nombre = per.full_name;
      filas.push(fila(per.full_name, `Ya existe en la plataforma: se usa su ficha${per.email ? ` (${per.email})` : ""}, no se crea otra.`));
    } else {
      nuevo = limpiarDatosPeregrino(p.nuevo!);
      if (!nuevo.full_name) throw new Error("Falta el nombre completo de la persona nueva.");
      const dup = await posiblesDuplicados(supabase, nuevo);
      if (dup.length && !p.forzar_nuevo) {
        throw new Error(
          "NO propuse nada: ya hay peregrinos que pueden ser esta misma persona. Si es uno de ellos, volvé a llamar con su pilgrim_id (y si hay que corregir datos, proponer_editar_peregrino aparte). Solo si la persona te confirma que es otra, repetí con forzar_nuevo: true.\n" +
            dup.slice(0, 8).map((c) => `- ${c.full_name} (pilgrim_id ${c.id}${c.email ? `, ${c.email}` : ""}): ${c.motivo}`).join("\n")
        );
      }
      nombre = String(nuevo.full_name);
      const datos = Object.entries(nuevo)
        .filter(([k, v]) => k !== "full_name" && v != null)
        .map(([k, v]) => `${CAMPOS_PEREGRINO[k as CampoPeregrino]}: ${v}`)
        .join(" · ");
      filas.push(fila(nombre, `Peregrino NUEVO${datos ? ` — ${datos}` : ""}`));
      if (dup.length) filas.push(aviso(`Confirmaste que no es ${dup.map((d) => d.full_name).join(", ")}.`));
    }

    if (p.pilgrim_id) {
      const { data: ya } = await supabase.from("registrations").select("id, status").eq("pilgrim_id", p.pilgrim_id).eq("departure_id", camino.id).maybeSingle();
      if (ya) throw new Error(`${nombre} ya está inscrito en ${camino.name} (estado ${ya.status}, registration_id ${ya.id}). Para cambiar precio o estado usá proponer_editar_inscripcion.`);
    }

    const total = p.total_eur ?? Number(camino.base_price_eur ?? 0);
    if (!(total >= 0)) throw new Error("Precio inválido.");
    const status = p.status ?? "inscrito";
    if (!REGISTRATION_STATUSES.some((s) => s.value === status)) throw new Error(`Estado inválido. Opciones: ${REGISTRATION_STATUSES.map((s) => s.value).join(", ")}.`);
    const enPesos = p.paga_en_pesos ?? true;
    if (p.referred_by && !camino.alliance_partner) throw new Error("Ese camino no es en alianza: no lleva referred_by.");
    if (camino.alliance_partner && !p.referred_by) filas.push(aviso(`Camino en alianza con ${camino.alliance_partner}: no dijiste si llega de parte de ECN o del aliado.`));
    if (!p.total_eur) filas.push(aviso(`Sin precio indicado: va el precio base del camino (${eur(total)}).`));

    filas.push(
      fila(
        `Inscripción · ${camino.name}`,
        `Precio ${eur(total)}${p.discount_eur ? `, descuento ${eur(p.discount_eur)}` : ""} · estado ${status} · paga en ${enPesos ? "pesos" : "euros"}` +
          (p.referred_by ? ` · llega de parte de ${p.referred_by === "ecn" ? "ECN" : camino.alliance_partner}` : "") +
          (p.notes ? ` · nota: ${p.notes}` : "")
      )
    );

    const params = { departure_id: camino.id, pilgrim_id: p.pilgrim_id ?? null, nuevo, total_eur: total, discount_eur: p.discount_eur ?? 0, status, paga_en_pesos: enPesos, notes: p.notes ?? null, referred_by: p.referred_by ?? null };
    return guardar(supabase, conversationId, "inscribir_peregrino", params, {
      titulo: `${p.pilgrim_id ? "Inscribir" : "Crear e inscribir"} a ${nombre}`,
      detalle: `En ${camino.name}.`,
      filas,
      ejecutables: 1,
      boton: p.pilgrim_id ? "Inscribir" : "Crear e inscribir",
    });
  });
}

async function ejecutarInscripcion(supabase: SupabaseClient, p: Required<Omit<ParamsInscripcion, "forzar_nuevo">>): Promise<Ejecucion> {
  let pilgrimId = p.pilgrim_id;
  let creado = false;
  if (!pilgrimId) {
    const { data, error } = await supabase.from("pilgrims").insert({ country: "Colombia", ...p.nuevo }).select("id, full_name").single();
    if (error) return { ok: false, resumen: `No se pudo crear el peregrino: ${error.message}`, filas: [] };
    pilgrimId = data.id;
    creado = true;
  }
  const fila0: Record<string, unknown> = {
    pilgrim_id: pilgrimId,
    departure_id: p.departure_id,
    total_eur: p.total_eur,
    discount_eur: p.discount_eur ?? 0,
    paid_in_cop_originally: p.paga_en_pesos,
    status: p.status,
    notes: p.notes,
  };
  if (p.referred_by) fila0.referred_by = p.referred_by;
  const { data: reg, error } = await supabase.from("registrations").insert(fila0).select("id").single();
  if (error) {
    if (creado) await supabase.from("pilgrims").delete().eq("id", pilgrimId);
    const msg = error.code === "23505" ? "Ya estaba inscrito en ese camino." : error.message;
    return { ok: false, resumen: `No se pudo inscribir: ${msg}`, filas: [] };
  }
  revalidatePath(`/caminos/${p.departure_id}`);
  revalidatePath(`/peregrinos/${pilgrimId}`);
  revalidatePath("/peregrinos");
  revalidatePath("/", "layout");
  return {
    ok: true,
    resumen: creado ? "Peregrino creado e inscrito" : "Inscrito",
    filas: [fila(creado ? "Ficha nueva" : "Ficha existente", `/peregrinos/${pilgrimId} (pilgrim_id ${pilgrimId})`), fila("Inscripción", `registration_id ${reg.id}`)],
  };
}

// =========================================================================================
// 2. Corregir datos de un peregrino
// =========================================================================================

export function prepararEdicionPeregrino(supabase: SupabaseClient, conversationId: string, pilgrimId: string, cambios: DatosPeregrino): Promise<Propuesta> {
  return validando(async () => {
    const { data: per } = await supabase.from("pilgrims").select("*").eq("id", pilgrimId).maybeSingle();
    if (!per) throw new Error(`No existe un peregrino con id ${pilgrimId}.`);
    const limpios = limpiarDatosPeregrino(cambios);
    const diff: DatosPeregrino = {};
    const filas: FilaVista[] = [];
    for (const [k, v] of Object.entries(limpios)) {
      const antes = per[k] ?? null;
      if (String(antes ?? "") === String(v ?? "")) continue;
      (diff as any)[k] = v;
      filas.push(fila(CAMPOS_PEREGRINO[k as CampoPeregrino], `${antes ?? "(vacío)"} → ${v ?? "(vacío)"}`));
    }
    if (!filas.length) throw new Error("Nada cambia: esos datos ya son los que tiene.");
    if (diff.email || diff.document_id || diff.passport_number) {
      const dup = (await posiblesDuplicados(supabase, { email: diff.email, document_id: diff.document_id, passport_number: diff.passport_number }, pilgrimId)).filter((d) => !/nombre/.test(d.motivo) || d.motivo.includes(","));
      for (const d of dup) filas.push(aviso(`${d.full_name} (otro peregrino) tiene ${d.motivo}.`));
    }
    return guardar(supabase, conversationId, "editar_peregrino", { pilgrim_id: pilgrimId, cambios: diff }, {
      titulo: `Corregir datos de ${per.full_name}`,
      detalle: `${filas.filter((f) => f.ok).length} ${filas.length === 1 ? "dato" : "datos"} de su ficha.`,
      filas,
      ejecutables: 1,
      boton: "Guardar cambios",
    });
  });
}

async function ejecutarEdicionPeregrino(supabase: SupabaseClient, p: { pilgrim_id: string; cambios: DatosPeregrino }): Promise<Ejecucion> {
  const { error } = await supabase.from("pilgrims").update(p.cambios).eq("id", p.pilgrim_id);
  if (error) return { ok: false, resumen: error.message, filas: [] };
  revalidatePath(`/peregrinos/${p.pilgrim_id}`);
  revalidatePath("/", "layout");
  return { ok: true, resumen: "Datos guardados", filas: Object.entries(p.cambios).map(([k, v]) => fila(CAMPOS_PEREGRINO[k as CampoPeregrino], `${v ?? "(vacío)"}`)) };
}

// =========================================================================================
// 3. Cambiar una inscripción (precio, descuento, estado, mover de camino)
// =========================================================================================

export type CambiosInscripcion = {
  total_eur?: number;
  discount_eur?: number;
  status?: string;
  paga_en_pesos?: boolean;
  notes?: string | null;
  departure_id?: string;
  referred_by?: "ecn" | "aliado" | null;
};

export function prepararEdicionInscripcion(supabase: SupabaseClient, conversationId: string, registrationId: string, cambios: CambiosInscripcion): Promise<Propuesta> {
  return validando(async () => {
    const { data: reg } = await supabase
      .from("registrations")
      .select("id, pilgrim_id, departure_id, status, total_eur, discount_eur, paid_in_cop_originally, notes, referred_by, pilgrims(full_name), departures(name, alliance_partner)")
      .eq("id", registrationId)
      .maybeSingle();
    if (!reg) throw new Error(`No existe una inscripción con id ${registrationId} (ojo: registrations.id, no pilgrims.id).`);
    const r: any = reg;
    const filas: FilaVista[] = [];
    const diff: Record<string, unknown> = {};
    const anotar = (campo: string, etiqueta: string, antes: unknown, despues: unknown, txt?: (v: any) => string) => {
      if (despues === undefined || String(antes ?? "") === String(despues ?? "")) return;
      diff[campo] = despues;
      const f = txt ?? ((v: any) => (v == null || v === "" ? "(vacío)" : String(v)));
      filas.push(fila(etiqueta, `${f(antes)} → ${f(despues)}`));
    };
    if (cambios.status && !REGISTRATION_STATUSES.some((s) => s.value === cambios.status)) throw new Error(`Estado inválido. Opciones: ${REGISTRATION_STATUSES.map((s) => s.value).join(", ")}.`);
    anotar("total_eur", "Precio del viaje", Number(r.total_eur), cambios.total_eur, (v) => eur(Number(v)));
    anotar("discount_eur", "Descuento", Number(r.discount_eur), cambios.discount_eur, (v) => eur(Number(v)));
    anotar("status", "Estado", r.status, cambios.status);
    anotar("paid_in_cop_originally", "Paga en", r.paid_in_cop_originally, cambios.paga_en_pesos, (v) => (v ? "pesos" : "euros"));
    anotar("notes", "Notas", r.notes, cambios.notes);
    if (cambios.departure_id && cambios.departure_id !== r.departure_id) {
      const { data: otro } = await supabase.from("departures").select("id, name").eq("id", cambios.departure_id).maybeSingle();
      if (!otro) throw new Error(`No existe el camino ${cambios.departure_id}.`);
      const { data: ya } = await supabase.from("registrations").select("id").eq("pilgrim_id", r.pilgrim_id).eq("departure_id", otro.id).maybeSingle();
      if (ya) throw new Error(`${r.pilgrims?.full_name} ya tiene una inscripción en ${otro.name}.`);
      diff.departure_id = otro.id;
      filas.push(fila("Camino", `${r.departures?.name} → ${otro.name} (sus abonos se van con la inscripción)`));
    }
    if (cambios.referred_by !== undefined && cambios.referred_by !== r.referred_by) {
      if (cambios.referred_by && !r.departures?.alliance_partner) throw new Error("Ese camino no es en alianza.");
      diff.referred_by = cambios.referred_by;
      filas.push(fila("Llega de parte de", `${r.referred_by ?? "(sin definir)"} → ${cambios.referred_by ?? "(sin definir)"}`));
    }
    if (!filas.length) throw new Error("Nada cambia: la inscripción ya tiene esos valores.");
    if (diff.status === "cancelado") filas.push(aviso("Cancelar no devuelve plata: si hay que devolverle algo, registralo aparte como devolución."));
    return guardar(supabase, conversationId, "editar_inscripcion", { registration_id: registrationId, cambios: diff }, {
      titulo: `Inscripción de ${r.pilgrims?.full_name}`,
      detalle: `En ${r.departures?.name}.`,
      filas,
      ejecutables: 1,
      boton: "Guardar cambios",
    });
  });
}

async function ejecutarEdicionInscripcion(_s: SupabaseClient, p: { registration_id: string; cambios: Record<string, any> }): Promise<Ejecucion> {
  const { referred_by, ...resto } = p.cambios;
  if (Object.keys(resto).length) {
    const r = await updateRegistrationDetails(p.registration_id, resto);
    if (!r.ok) return { ok: false, resumen: r.error, filas: [] };
  }
  if (referred_by !== undefined) {
    const r = await setReferredBy(p.registration_id, referred_by);
    if (!r.ok) return { ok: false, resumen: r.error, filas: [] };
  }
  return { ok: true, resumen: "Inscripción actualizada", filas: [] };
}

// =========================================================================================
// 4. Movimientos de plata de un peregrino: abono, cierre, devolución, penalidad
// =========================================================================================

export type ParamsMovimiento = {
  registration_id: string;
  tipo: "abono" | "cierre" | "devolucion" | "penalidad";
  fecha?: string | null;
  monto: number;
  moneda: "EUR" | "COP" | "USD";
  metodo?: string | null;
  cuenta?: string | null;
  tasa_cop?: number | null;
  euros_recibidos?: number | null;
  tasa_usd_eur?: number | null;
  referencia?: string | null;
  notas?: string | null;
  concepto?: string | null;
};

type Movimiento = {
  registration_id: string;
  tipo: ParamsMovimiento["tipo"];
  paid_at: string;
  amount: number;
  currency: "EUR" | "COP" | "USD";
  trm_eur_cop: number | null;
  usd_eur_rate: number | null;
  method: string | null;
  account: string | null;
  reference: string | null;
  notes: string | null;
  concept: string | null;
};

export function prepararMovimiento(supabase: SupabaseClient, conversationId: string, p: ParamsMovimiento): Promise<Propuesta> {
  return validando(async () => {
    const { data: s } = await supabase.from("v_pilgrim_settlement").select("*").eq("registration_id", p.registration_id).maybeSingle();
    if (!s) throw new Error(`No existe una inscripción con id ${p.registration_id} (ojo: registrations.id, no pilgrims.id).`);
    const fecha = fechaValida(p.fecha);
    const monto = Math.abs(Number(p.monto));
    if (!monto) throw new Error("Monto inválido.");
    const filas: FilaVista[] = [];

    if (p.tipo === "penalidad" && p.moneda === "USD") throw new Error("Una penalidad va en EUR o COP.");
    if (p.tipo === "devolucion" && p.moneda === "USD") throw new Error("Una devolución va en EUR o COP.");
    if (p.tipo === "penalidad" && !p.concepto?.trim()) throw new Error("La penalidad necesita un concepto (p. ej. «cambio de grupo»).");

    const metodo = p.tipo === "penalidad" ? null : canonico(PAYMENT_METHODS, p.metodo, "El método");
    let cuenta = p.tipo === "penalidad" ? null : canonico(ACCOUNTS, p.cuenta, "La cuenta");
    if (metodo === GLOBAL66) cuenta = GLOBAL66;
    if (p.tipo !== "penalidad" && (!metodo || !cuenta)) {
      throw new Error(`Falta ${!metodo ? "el método" : "la cuenta"}. Métodos: ${PAYMENT_METHODS.join(", ")}. Cuentas: ${ACCOUNTS.join(", ")}. Preguntale a la persona; no adivines.`);
    }

    const tasaCierre = s.settlement_trm && Number(s.settlement_trm) > 0 ? Number(s.settlement_trm) : null;
    let trm: number | null = null;
    let deDonde = "";
    if (p.moneda === "COP") {
      if (metodo === GLOBAL66) {
        if (!p.euros_recibidos || p.euros_recibidos <= 0) throw new Error("Por Global 66 hace falta cuántos euros entraron (euros_recibidos): de ahí sale la tasa.");
        trm = monto / p.euros_recibidos;
        deDonde = "tasa de Global 66";
      } else if (tasaCierre && p.tipo !== "penalidad") {
        trm = tasaCierre;
        deDonde = "tasa de cierre del camino";
      } else if (p.tasa_cop && p.tasa_cop > 0) {
        trm = p.tasa_cop;
        deDonde = "tasa indicada";
      } else {
        trm = await trmDelDia(supabase, fecha);
        deDonde = "TRM cargada para esa fecha";
        if (!trm) throw new Error(`No hay TRM cargada para ${fecha}. Pedile la tasa a la persona (tasa_cop).`);
      }
    }
    if (p.moneda === "USD" && !(p.tasa_usd_eur && p.tasa_usd_eur > 0)) throw new Error("Para USD hace falta la tasa USD→EUR (tasa_usd_eur, ej. 0.92).");
    const enEur = p.moneda === "COP" ? monto / trm! : p.moneda === "USD" ? monto * p.tasa_usd_eur! : monto;

    const etiquetas = { abono: "Abono", cierre: "Pago de cierre", devolucion: "Devolución", penalidad: "Penalidad" } as const;
    filas.push(fila(`${s.pilgrim_name} · ${s.departure_name}`, `${etiquetas[p.tipo]} del ${fecha}`));
    filas.push(
      fila(
        "Monto",
        `${plata(monto, p.moneda)}${p.moneda === "COP" ? ` a ${trm!.toLocaleString("es-CO", { maximumFractionDigits: 2 })} (${deDonde}) ≈ ${eur(enEur)}` : p.moneda === "USD" ? ` ≈ ${eur(enEur)}` : ""}`
      )
    );
    if (p.tipo === "penalidad") filas.push(fila("Concepto", p.concepto!.trim()));
    else filas.push(fila(p.tipo === "devolucion" ? "Sale de" : "Entra a", `${cuenta} (${metodo})${p.referencia ? ` · ref. ${p.referencia}` : ""}`));
    if (p.notas) filas.push(fila("Notas", p.notas));

    const porCobrar = Number(s.por_cobrar_eur ?? 0);
    const porDevolver = Number(s.por_devolver_eur ?? 0);
    if (p.tipo === "devolucion") {
      if (enEur > porDevolver + 0.5) throw new Error(`Solo hay ${eur(porDevolver)} a favor de ${s.pilgrim_name}; no se le pueden devolver ${eur(enEur)}.`);
      filas.push(fila("Saldo", `a favor ${eur(porDevolver)} → ${eur(Math.max(porDevolver - enEur, 0))}`));
    } else if (p.tipo === "penalidad") {
      filas.push(fila("Saldo", `le falta ${eur(porCobrar)} → ${eur(porCobrar + enEur)}`));
    } else {
      const queda = porCobrar - enEur;
      filas.push(fila("Saldo", `le falta ${eur(porCobrar)} → ${queda >= 0 ? `le faltaría ${eur(queda)}` : `quedaría ${eur(-queda)} a su favor`}`));
      if (queda < -1) filas.push(aviso(`Con este pago pagaría de más (${eur(-queda)}). Revisá el monto.`));
    }
    if (s.status === "cancelado" || s.status === "suspendido") filas.push(aviso(`La inscripción está ${s.status}.`));

    // ¿Ya está registrado? Mismo peregrino, mismo tipo, mismo monto, ±5 días; o misma referencia.
    const desde = new Date(Date.parse(fecha) - 5 * 864e5).toISOString().slice(0, 10);
    const hasta = new Date(Date.parse(fecha) + 5 * 864e5).toISOString().slice(0, 10);
    const { data: previos } = await supabase.from("pilgrim_payments").select("id, paid_at, amount, currency, reference, kind").eq("registration_id", p.registration_id);
    for (const m of previos ?? []) {
      const mismoMonto = Math.abs(Number(m.amount)) === monto && m.currency === p.moneda && m.paid_at >= desde && m.paid_at <= hasta;
      const mismaRef = p.referencia && m.reference && normal(m.reference) === normal(p.referencia);
      if (mismoMonto || mismaRef) filas.push(aviso(`Puede estar repetido: ya hay un movimiento de ${plata(Math.abs(Number(m.amount)), m.currency)} del ${m.paid_at}${mismaRef ? ` con la misma referencia` : ""} (payment_id ${m.id}).`));
    }

    const mov: Movimiento = {
      registration_id: p.registration_id,
      tipo: p.tipo,
      paid_at: fecha,
      amount: monto,
      currency: p.moneda,
      trm_eur_cop: trm,
      usd_eur_rate: p.moneda === "USD" ? p.tasa_usd_eur! : null,
      method: metodo,
      account: cuenta,
      reference: p.referencia?.trim() || null,
      notes: p.notas?.trim() || null,
      concept: p.concepto?.trim() || null,
    };
    return guardar(supabase, conversationId, "registrar_movimiento", mov, {
      titulo: `${etiquetas[p.tipo]} · ${s.pilgrim_name}`,
      detalle: `${plata(monto, p.moneda)} el ${fecha}.`,
      filas,
      ejecutables: 1,
      boton: p.tipo === "devolucion" ? "Registrar devolución" : p.tipo === "penalidad" ? "Registrar penalidad" : "Registrar pago",
    });
  });
}

async function ejecutarMovimiento(_s: SupabaseClient, m: Movimiento): Promise<Ejecucion> {
  const base = { registration_id: m.registration_id, paid_at: m.paid_at, amount: m.amount, method: m.method, account: m.account, reference: m.reference, notes: m.notes };
  const r =
    m.tipo === "abono"
      ? await createPilgrimPayment({ ...base, currency: m.currency, trm_eur_cop: m.trm_eur_cop, usd_eur_rate: m.usd_eur_rate })
      : m.tipo === "cierre"
        ? await registerClosingPayment({ ...base, currency: m.currency as "EUR" | "COP", trm_eur_cop: m.trm_eur_cop })
        : m.tipo === "devolucion"
          ? await registerRefund({ ...base, currency: m.currency as "EUR" | "COP", trm_eur_cop: m.trm_eur_cop })
          : await createPenaltyMovement({ registration_id: m.registration_id, paid_at: m.paid_at, amount: m.amount, currency: m.currency as "EUR" | "COP", trm_eur_cop: m.trm_eur_cop, concept: m.concept ?? "", notes: m.notes });
  if (!r.ok) return { ok: false, resumen: r.error, filas: [] };
  const id = (r as any).id as string | undefined;
  return { ok: true, resumen: "Registrado", filas: id ? [fila("Movimiento", `payment_id ${id}`)] : [] };
}

// =========================================================================================
// 5. Corregir un movimiento ya registrado
// =========================================================================================

export type CambiosMovimiento = {
  fecha?: string;
  monto?: number;
  moneda?: "EUR" | "COP" | "USD";
  tasa_cop?: number | null;
  tasa_usd_eur?: number | null;
  metodo?: string | null;
  cuenta?: string | null;
  referencia?: string | null;
  notas?: string | null;
  concepto?: string | null;
};

export function prepararEdicionMovimiento(supabase: SupabaseClient, conversationId: string, paymentId: string, c: CambiosMovimiento): Promise<Propuesta> {
  return validando(async () => {
    const { data: m } = await supabase
      .from("pilgrim_payments")
      .select("*, registrations(pilgrims(full_name), departures(name))")
      .eq("id", paymentId)
      .maybeSingle();
    if (!m) throw new Error(`No existe un movimiento con id ${paymentId}.`);
    const nombre = (m as any).registrations?.pilgrims?.full_name ?? "Peregrino";
    const patch: Record<string, unknown> = {};
    const filas: FilaVista[] = [];
    const anotar = (campo: string, etiqueta: string, antes: unknown, despues: unknown) => {
      if (despues === undefined || String(antes ?? "") === String(despues ?? "")) return;
      patch[campo] = despues;
      filas.push(fila(etiqueta, `${antes ?? "(vacío)"} → ${despues ?? "(vacío)"}`));
    };
    if (c.fecha !== undefined) anotar("paid_at", "Fecha", m.paid_at, fechaValida(c.fecha));
    if (c.monto !== undefined) anotar("amount", "Monto", Math.abs(Number(m.amount)), Math.abs(Number(c.monto)));
    anotar("currency", "Moneda", m.currency, c.moneda);
    anotar("trm_eur_cop", "Tasa COP/EUR", m.trm_eur_cop, c.tasa_cop);
    anotar("usd_eur_rate", "Tasa USD→EUR", m.usd_eur_rate, c.tasa_usd_eur);
    if (c.metodo !== undefined) anotar("method", "Método", m.method, canonico(PAYMENT_METHODS, c.metodo, "El método"));
    if (c.cuenta !== undefined) anotar("account", "Cuenta", m.account, canonico(ACCOUNTS, c.cuenta, "La cuenta"));
    anotar("reference", "Referencia", m.reference, c.referencia);
    anotar("notes", "Notas", m.notes, c.notas);
    anotar("concept", "Concepto", m.concept, c.concepto);
    if (!filas.length) throw new Error("Nada cambia: el movimiento ya tiene esos valores.");
    // updatePilgrimPayment exige la tasa si queda en COP/Global 66: se le pasa la vigente.
    if (patch.currency || patch.method) {
      patch.method ??= m.method;
      patch.currency ??= m.currency;
      patch.trm_eur_cop ??= m.trm_eur_cop;
    }
    return guardar(supabase, conversationId, "editar_movimiento", { payment_id: paymentId, cambios: patch }, {
      titulo: `Corregir ${m.kind} de ${nombre}`,
      detalle: `${plata(Math.abs(Number(m.amount)), m.currency)} del ${m.paid_at} · ${(m as any).registrations?.departures?.name ?? ""}`,
      filas,
      ejecutables: 1,
      boton: "Guardar cambios",
    });
  });
}

async function ejecutarEdicionMovimiento(_s: SupabaseClient, p: { payment_id: string; cambios: any }): Promise<Ejecucion> {
  const r = await updatePilgrimPayment(p.payment_id, p.cambios);
  return r.ok ? { ok: true, resumen: "Movimiento corregido", filas: [] } : { ok: false, resumen: r.error, filas: [] };
}

// =========================================================================================
// 6. Pago a un proveedor (hotel, restaurante, transporte…)
// =========================================================================================

export type ParamsPagoProveedor = {
  reservation_id: string;
  fecha?: string | null;
  monto: number;
  moneda: "EUR" | "COP" | "USD";
  metodo: string;
  cuenta: string;
  tasa_cop?: number | null;
  tasa_usd_eur?: number | null;
  cuota_id?: string | null;
  referencia?: string | null;
  notas?: string | null;
};

export function prepararPagoProveedor(supabase: SupabaseClient, conversationId: string, p: ParamsPagoProveedor): Promise<Propuesta> {
  return validando(async () => {
    const { data: r } = await supabase
      .from("reservations")
      .select("id, provider_id, departure_id, location, check_in, confirmed_cost_eur, estimated_cost_eur, status, providers(name), departures(name)")
      .eq("id", p.reservation_id)
      .maybeSingle();
    if (!r) throw new Error(`No existe una reserva con id ${p.reservation_id}.`);
    const res: any = r;
    const fecha = fechaValida(p.fecha);
    const monto = Math.abs(Number(p.monto));
    if (!monto) throw new Error("Monto inválido.");
    const metodo = canonico(PAYMENT_METHODS, p.metodo, "El método");
    const cuenta = metodo === GLOBAL66 ? GLOBAL66 : canonico(ACCOUNTS, p.cuenta, "La cuenta");
    let trm: number | null = null;
    if (p.moneda === "COP") {
      trm = p.tasa_cop && p.tasa_cop > 0 ? p.tasa_cop : await trmDelDia(supabase, fecha);
      if (!trm) throw new Error(`No hay TRM para ${fecha}: pedí la tasa (tasa_cop).`);
    }
    if (p.moneda === "USD" && !(p.tasa_usd_eur && p.tasa_usd_eur > 0)) throw new Error("Para USD hace falta tasa_usd_eur.");
    const enEur = p.moneda === "COP" ? monto / trm! : p.moneda === "USD" ? monto * p.tasa_usd_eur! : monto;

    const { data: pagos } = await supabase.from("provider_payments").select("id, paid_at, amount, currency, amount_eur, reference").eq("reservation_id", res.id);
    const pagado = (pagos ?? []).reduce((a, x) => a + Number(x.amount_eur ?? 0), 0);
    const costo = Number(res.confirmed_cost_eur ?? res.estimated_cost_eur ?? 0);

    const { data: cuotas } = await supabase.from("reservation_payment_schedule").select("id, label, due_date, amount_eur, paid").eq("reservation_id", res.id).eq("paid", false).order("position");
    let cuota = p.cuota_id ? (cuotas ?? []).find((c) => c.id === p.cuota_id) : null;
    if (p.cuota_id && !cuota) throw new Error("Esa cuota no es de esta reserva o ya está pagada.");
    if (!cuota) {
      const iguales = (cuotas ?? []).filter((c) => Math.abs(Number(c.amount_eur) - enEur) < 1);
      if (iguales.length === 1) cuota = iguales[0];
    }

    const filas: FilaVista[] = [
      fila(`${res.providers?.name ?? "Proveedor"} · ${res.departures?.name ?? ""}`, `${res.location ?? ""}${res.check_in ? ` (${res.check_in})` : ""} · pago del ${fecha}`),
      fila("Monto", `${plata(monto, p.moneda)}${p.moneda !== "EUR" ? ` ≈ ${eur(enEur)}` : ""}`),
      fila("Sale de", `${cuenta} (${metodo})${p.referencia ? ` · ref. ${p.referencia}` : ""}`),
      fila("Reserva", costo ? `pagado ${eur(pagado)} de ${eur(costo)} → ${eur(pagado + enEur)}${pagado + enEur >= costo - 0.5 ? " (queda pagada)" : ""}` : `pagado ${eur(pagado)} → ${eur(pagado + enEur)}`),
    ];
    if (cuota) filas.push(fila("Cuota del cronograma", `${cuota.label ?? "Cuota"} del ${cuota.due_date} (${eur(Number(cuota.amount_eur))}) queda pagada`));
    if (costo && pagado + enEur > costo + 1) filas.push(aviso(`Se pagaría más de lo que cuesta la reserva (${eur(costo)}).`));
    for (const x of pagos ?? []) {
      if ((Number(x.amount) === monto && x.currency === p.moneda) || (p.referencia && x.reference && normal(x.reference) === normal(p.referencia))) {
        filas.push(aviso(`Puede estar repetido: ya hay un pago de ${plata(Number(x.amount), x.currency)} del ${x.paid_at}.`));
      }
    }
    if (p.notas) filas.push(fila("Notas", p.notas));

    const params = {
      provider_id: res.provider_id,
      reservation_id: res.id,
      departure_id: res.departure_id,
      paid_at: fecha,
      amount: monto,
      currency: p.moneda,
      trm_eur_cop: trm,
      usd_eur_rate: p.moneda === "USD" ? p.tasa_usd_eur : null,
      method: metodo,
      account: cuenta,
      reference: p.referencia?.trim() || null,
      notes: p.notas?.trim() || null,
      schedule_item_id: cuota?.id ?? null,
    };
    return guardar(supabase, conversationId, "pago_proveedor", params, {
      titulo: `Pago a ${res.providers?.name ?? "proveedor"}`,
      detalle: `${plata(monto, p.moneda)} el ${fecha}.`,
      filas,
      ejecutables: 1,
      boton: "Registrar pago",
    });
  });
}

async function ejecutarPagoProveedor(_s: SupabaseClient, p: Record<string, unknown>): Promise<Ejecucion> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(p)) if (v !== null && v !== undefined) fd.set(k, String(v));
  const r = await createProviderPayment(fd);
  if (!r.ok) return { ok: false, resumen: r.error, filas: [] };
  return { ok: true, resumen: "Pago registrado", filas: (r as any).aviso ? [aviso((r as any).aviso)] : [] };
}

// =========================================================================================
// 7. Gasto (operativo o personal), opcionalmente de un camino
// =========================================================================================

export type ParamsGasto = {
  fecha?: string | null;
  tipo: "operativo" | "personal";
  categoria: string;
  descripcion: string;
  monto: number;
  moneda: "EUR" | "COP" | "USD";
  metodo?: string | null;
  cuenta?: string | null;
  departure_id?: string | null;
  tasa_cop?: number | null;
  tasa_usd_eur?: number | null;
  notas?: string | null;
};

export function prepararGasto(supabase: SupabaseClient, conversationId: string, p: ParamsGasto): Promise<Propuesta> {
  return validando(async () => {
    const fecha = fechaValida(p.fecha);
    const monto = Math.abs(Number(p.monto));
    if (!monto) throw new Error("Monto inválido.");
    const categorias = p.tipo === "personal" ? EXPENSE_CATEGORIES_PERSONAL : EXPENSE_CATEGORIES_OPERATIVO;
    const categoria = canonico(categorias, p.categoria, "La categoría");
    const metodo = canonico(PAYMENT_METHODS, p.metodo, "El método");
    const cuenta = metodo === GLOBAL66 ? GLOBAL66 : canonico(ACCOUNTS, p.cuenta, "La cuenta");
    let camino: { id: string; name: string } | null = null;
    if (p.departure_id) {
      const { data } = await supabase.from("departures").select("id, name").eq("id", p.departure_id).maybeSingle();
      if (!data) throw new Error(`No existe el camino ${p.departure_id}.`);
      camino = data;
    }
    let trm: number | null = null;
    if (p.moneda === "COP") {
      trm = p.tasa_cop && p.tasa_cop > 0 ? p.tasa_cop : await trmDelDia(supabase, fecha);
      if (!trm) throw new Error(`No hay TRM para ${fecha}: pedí la tasa (tasa_cop).`);
    }
    if (p.moneda === "USD" && !(p.tasa_usd_eur && p.tasa_usd_eur > 0)) throw new Error("Para USD hace falta tasa_usd_eur.");
    const enEur = p.moneda === "COP" ? monto / trm! : p.moneda === "USD" ? monto * p.tasa_usd_eur! : monto;

    const filas: FilaVista[] = [
      fila(`Gasto ${p.tipo}`, `${categoria} · ${p.descripcion} · ${fecha}`),
      fila("Monto", `${plata(monto, p.moneda)}${p.moneda !== "EUR" ? ` ≈ ${eur(enEur)}` : ""}`),
      fila("Sale de", cuenta ? `${cuenta}${metodo ? ` (${metodo})` : ""}` : "(sin cuenta)"),
      fila("Camino", camino?.name ?? "General (no es de un camino)"),
    ];
    const { data: previos } = await supabase.from("expenses").select("id, expense_date, description").eq("amount", monto).eq("currency", p.moneda).gte("expense_date", new Date(Date.parse(fecha) - 5 * 864e5).toISOString().slice(0, 10)).lte("expense_date", new Date(Date.parse(fecha) + 5 * 864e5).toISOString().slice(0, 10));
    for (const x of previos ?? []) filas.push(aviso(`Puede estar repetido: ya hay un gasto igual del ${x.expense_date} (${x.description ?? "sin descripción"}).`));
    if (p.notas) filas.push(fila("Notas", p.notas));

    const params = {
      expense_date: fecha,
      kind: p.tipo,
      category: categoria,
      description: p.descripcion,
      amount: monto,
      currency: p.moneda,
      trm_eur_cop: trm,
      usd_eur_rate: p.moneda === "USD" ? p.tasa_usd_eur : null,
      departure_id: camino?.id ?? null,
      payment_method: metodo,
      account: cuenta,
      notes: p.notas?.trim() || null,
    };
    return guardar(supabase, conversationId, "registrar_gasto", params, {
      titulo: `Gasto: ${p.descripcion}`,
      detalle: `${plata(monto, p.moneda)} el ${fecha}.`,
      filas,
      ejecutables: 1,
      boton: "Registrar gasto",
    });
  });
}

async function ejecutarGasto(_s: SupabaseClient, p: Record<string, unknown>): Promise<Ejecucion> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(p)) if (v !== null && v !== undefined) fd.set(k, String(v));
  const r = await createExpense(fd);
  return r.ok ? { ok: true, resumen: "Gasto registrado", filas: [] } : { ok: false, resumen: r.error, filas: [] };
}

// =========================================================================================

export const EJECUTORES: Record<string, (supabase: SupabaseClient, params: any) => Promise<Ejecucion>> = {
  inscribir_peregrino: ejecutarInscripcion,
  editar_peregrino: ejecutarEdicionPeregrino,
  editar_inscripcion: ejecutarEdicionInscripcion,
  registrar_movimiento: ejecutarMovimiento,
  editar_movimiento: ejecutarEdicionMovimiento,
  pago_proveedor: ejecutarPagoProveedor,
  registrar_gasto: ejecutarGasto,
};
