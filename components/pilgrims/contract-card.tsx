"use client";

import { useState, useTransition } from "react";
import { FileSignature, Send, ShieldCheck, FileText, RotateCcw, AlertTriangle, MessageCircle, Copy } from "lucide-react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { toast } from "@/components/ui/toaster";
import {
  anularContrato, compartirContratoParaFirmar, enviarContratoAFirmar, generarContrato, verificarIntegridad,
} from "@/lib/actions/contracts";
import { exigir, type Resultado } from "@/lib/resultado";
import { numeroWhatsApp } from "@/lib/telefono";
import { copiarTexto } from "@/lib/portapapeles";

/** El mensaje que acompaña el enlace de firma por WhatsApp. El código llega al correo. */
function mensajeContrato(d: { nombre: string; camino: string; url: string; email: string | null }) {
  return [
    `Hola ${d.nombre} 💛`,
    "",
    `Te compartimos tu contrato de ${d.camino} para que lo leas con calma y lo firmes desde aquí:`,
    d.url,
    "",
    `Al firmar te llega un código de verificación a tu correo${d.email ? ` (${d.email})` : ""}.`,
    "",
    "Nati & Nico",
  ].join("\n");
}

/**
 * El módulo de contrato, dentro de la tarjeta de cada inscripción del peregrino.
 *
 * Va acá y no en la ficha del peregrino porque un contrato es por inscripción: el mismo
 * peregrino puede hacer dos caminos con precios y acuerdos de pago distintos.
 *
 * Cuando faltan datos no genera nada y dice **qué** falta y **dónde** arreglarlo. Nunca
 * rellena a ojo: en Camino Sacro el generador se inventaba la duración del viaje cuando a
 * la ruta le faltaban etapas, y salió una oferta prometiendo quince días sobre trece.
 */

export type EstadoContrato = {
  id: string;
  status: "borrador" | "enviado" | "visto" | "firmado" | "anulado";
  version: number;
  codigo: string;
  sentAt: string | null;
  viewedAt: string | null;
  signedAt: string | null;
  huella: string | null;
  urlVerificacion: string | null;
};

export type Pendiente = { campo: string; que_falta: string; donde: string };

const ETIQUETA: Record<EstadoContrato["status"], { texto: string; variante: any }> = {
  borrador: { texto: "Borrador", variante: "muted" },
  enviado: { texto: "Enviado", variante: "warning" },
  visto: { texto: "Lo abrió", variante: "warning" },
  firmado: { texto: "Firmado", variante: "success" },
  anulado: { texto: "Anulado", variante: "muted" },
};

const fecha = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("es-CO", { day: "2-digit", month: "short", year: "numeric" }) : "—";

export function ContractCard({
  registrationId,
  pilgrimId,
  contrato,
  pendientes,
  avisos,
  enPaso = false,
}: {
  registrationId: string;
  pilgrimId: string;
  contrato: EstadoContrato | null;
  pendientes: Pendiente[];
  avisos: string[];
  /** Dentro del paso a paso de la inscripción: sin marco ni título (los pone el paso). */
  enPaso?: boolean;
}) {
  const router = useRouter();
  const [pendiente, empezar] = useTransition();
  const [integridad, setIntegridad] = useState<string | null>(null);
  // Modo prueba: el correo de firma va a una dirección propia, con el asunto marcado, y el
  // contrato no cambia de estado. Para ver cómo le llega al peregrino antes de mandárselo.
  const [modoPrueba, setModoPrueba] = useState(false);
  const [emailPrueba, setEmailPrueba] = useState("");
  // Dentro del paso a paso, la caja de prueba queda escondida hasta que se pida.
  const [verPrueba, setVerPrueba] = useState(false);

  const correr = (fn: () => Promise<Resultado<object>>, exito: string) =>
    empezar(async () => {
      try {
        // Las acciones devuelven el error en vez de lanzarlo (en producción un throw llega sin mensaje).
        exigir(await fn());
        toast({ title: exito });
      } catch (e: any) {
        toast({ title: "No se pudo", description: e?.message ?? String(e), variant: "destructive" });
      }
    });

  const bloqueado = pendientes.length > 0;

  /**
   * WhatsApp: la ventana se abre en el mismo clic (si no, el navegador la bloquea) y después
   * se le pone la dirección. Sin celular válido, WhatsApp abre el selector de chats.
   */
  function porWhatsApp(contractId: string) {
    const ventana = window.open("about:blank", "_blank");
    empezar(async () => {
      try {
        const r = exigir(await compartirContratoParaFirmar(contractId, pilgrimId, "whatsapp"));
        const numero = numeroWhatsApp(r.telefono);
        if (ventana) ventana.location.href = `https://wa.me/${numero ?? ""}?text=${encodeURIComponent(mensajeContrato(r))}`;
        if (!numero) {
          toast({ title: "No tiene un celular válido en su ficha", description: "Elige su chat en WhatsApp; el mensaje ya va escrito." });
        }
        router.refresh();
      } catch (e: any) {
        ventana?.close();
        toast({ title: "No se pudo", description: e?.message ?? String(e), variant: "destructive" });
      }
    });
  }

  /** Copia solo el enlace, para pegarlo donde sea. */
  function copiarEnlace(contractId: string) {
    const enlace = compartirContratoParaFirmar(contractId, pilgrimId, "enlace").then((r) => exigir(r).url);
    empezar(async () => {
      try {
        await copiarTexto(enlace);
        toast({ title: "Enlace copiado", description: "Pégalo donde quieras. El contrato queda como enviado." });
        router.refresh();
      } catch (e: any) {
        toast({ title: "No se pudo copiar", description: e?.message ?? String(e), variant: "destructive" });
      }
    });
  }

  return (
    <div className={enPaso ? "" : "mt-3 rounded-md border p-3"}>
      <div className={enPaso ? "hidden" : "flex items-center justify-between gap-2 mb-2"}>
        <div className="flex items-center gap-2 text-sm font-medium">
          <FileSignature className="h-4 w-4 text-muted-foreground" />
          Contrato
        </div>
        {contrato && (
          <Badge variant={ETIQUETA[contrato.status].variante}>
            {ETIQUETA[contrato.status].texto}
            {contrato.version > 1 ? ` · v${contrato.version}` : ""}
          </Badge>
        )}
      </div>

      {avisos.map((a, i) => (
        <p key={i} className="text-xs flex gap-2 items-start mb-2 text-aviso-800">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
          <span>{a}</span>
        </p>
      ))}

      {!contrato && bloqueado && (
        <div className="text-xs text-muted-foreground space-y-1">
          <p>Para poder generar el contrato falta:</p>
          <ul className="list-disc pl-4 space-y-0.5">
            {pendientes.map((p) => (
              <li key={p.campo + p.que_falta}>
                {p.que_falta} <span className="opacity-70">— en {p.donde}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {!contrato && !bloqueado && (
        <Button
          size="sm"
          variant="accent"
          disabled={pendiente}
          onClick={() => correr(() => generarContrato(registrationId, pilgrimId), "Contrato generado")}
        >
          <FileSignature className="h-4 w-4" /> Generar contrato
        </Button>
      )}

      {contrato && (
        <>
          <ol className={enPaso ? "hidden" : "text-xs text-muted-foreground space-y-0.5 mb-3"}>
            <li>Enviado · {fecha(contrato.sentAt)}</li>
            <li>Lo abrió · {fecha(contrato.viewedAt)}</li>
            <li>Firmado · {fecha(contrato.signedAt)}</li>
          </ol>

          <div className="flex gap-2 flex-wrap">
            <Button asChild variant="outline" size="sm">
              <a href={`/api/pdf/contrato/${contrato.id}`} target="_blank">
                <FileText className="h-4 w-4" /> Ver PDF
              </a>
            </Button>

            {contrato.status !== "firmado" && contrato.status !== "anulado" && (
              <Button
                size="sm"
                variant="accent"
                disabled={pendiente || (modoPrueba && !emailPrueba.trim())}
                onClick={() =>
                  correr(
                    () => enviarContratoAFirmar(contrato.id, pilgrimId, { pruebaEmail: modoPrueba ? emailPrueba : null }),
                    modoPrueba
                      ? `Prueba enviada a ${emailPrueba.trim()}`
                      : contrato.status === "borrador" ? "Contrato enviado a firmar" : "Se lo reenviamos"
                  )
                }
              >
                <Send className="h-4 w-4" />{" "}
                {modoPrueba ? "Enviar prueba" : contrato.status === "borrador" ? "Enviar por correo" : "Reenviar por correo"}
              </Button>
            )}

            {contrato.status !== "firmado" && contrato.status !== "anulado" && !modoPrueba && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pendiente}
                  onClick={() => porWhatsApp(contrato.id)}
                  title="Abre su chat de WhatsApp con el mensaje y el enlace para firmar"
                >
                  <MessageCircle className="h-4 w-4" /> WhatsApp
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pendiente}
                  onClick={() => copiarEnlace(contrato.id)}
                  title="Copia el enlace para firmar y lo pega donde quieras"
                >
                  <Copy className="h-4 w-4" /> Copiar enlace
                </Button>
              </>
            )}

            {contrato.status === "firmado" && (
              <Button
                size="sm"
                variant="outline"
                disabled={pendiente}
                onClick={() =>
                  empezar(async () => {
                    const r = await verificarIntegridad(contrato.id);
                    setIntegridad(
                      r.ok
                        ? "El archivo guardado es exactamente el que se firmó."
                        : `Atención: ${"motivo" in r ? r.motivo : "no coincide"}`
                    );
                  })
                }
              >
                <ShieldCheck className="h-4 w-4" /> Verificar integridad
              </Button>
            )}

            {contrato.status !== "anulado" && (
              <Button
                size="sm"
                variant="ghost"
                disabled={pendiente || bloqueado}
                onClick={() =>
                  correr(
                    () =>
                      contrato.status === "firmado"
                        ? generarContrato(registrationId, pilgrimId)
                        : anularContrato(contrato.id, pilgrimId, "corregido desde la plataforma"),
                    contrato.status === "firmado" ? "Versión nueva generada" : "Contrato anulado"
                  )
                }
                title={
                  contrato.status === "firmado"
                    ? "Emite una versión nueva. El peregrino la tendrá que volver a firmar."
                    : "Anula este contrato sin emitir otro."
                }
              >
                <RotateCcw className="h-4 w-4" /> {contrato.status === "firmado" ? "Corregir" : "Anular"}
              </Button>
            )}
          </div>

          {enPaso && !verPrueba && contrato.status !== "firmado" && contrato.status !== "anulado" && (
            <button type="button" onClick={() => setVerPrueba(true)} className="mt-1.5 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
              mandarme una prueba primero
            </button>
          )}
          {(!enPaso || verPrueba) && contrato.status !== "firmado" && contrato.status !== "anulado" && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs rounded-md border bg-muted/40 px-2.5 py-2">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={modoPrueba} onChange={(e) => setModoPrueba(e.target.checked)} className="h-5 w-5 sm:h-auto sm:w-auto" />
                <span>Enviar como prueba a…</span>
              </label>
              <input
                type="email"
                value={emailPrueba}
                onChange={(e) => setEmailPrueba(e.target.value)}
                disabled={!modoPrueba}
                placeholder="tu@correo.com"
                className="h-10 w-full rounded border bg-background px-2 text-base disabled:opacity-50 sm:h-7 sm:w-auto sm:min-w-[200px] sm:text-xs"
              />
              {modoPrueba && (
                <span className="text-muted-foreground">
                  Va a ese correo con el asunto marcado [PRUEBA]; el peregrino no recibe nada y el contrato no cambia de estado.
                </span>
              )}
            </div>
          )}

          {integridad && <p className="text-xs mt-2 text-muted-foreground">{integridad}</p>}

          {contrato.urlVerificacion && (
            <p className="text-[11px] mt-2 text-muted-foreground break-all">
              Verificación pública:{" "}
              <a href={contrato.urlVerificacion} target="_blank" className="underline">
                {contrato.urlVerificacion}
              </a>
            </p>
          )}
        </>
      )}
    </div>
  );
}
