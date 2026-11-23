import Link from "next/link";
import { rutaPeregrino } from "@/lib/rutas";
import { createClient } from "@/lib/supabase/server";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { formatEUR, formatCOP } from "@/lib/utils";
import { AddPilgrimToDeparture } from "@/components/departures/add-pilgrim-to-departure";
import { SolicitudesRegistro } from "@/components/departures/registro-controles";
import { BienvenidaRegistroCamino } from "@/components/departures/bienvenida-registro-camino";
import { registroDelCamino } from "@/lib/registro/datos-equipo";
import { armarCarta } from "@/lib/bienvenida/datos";
import { AlertTriangle } from "lucide-react";
import { formatDate } from "@/lib/utils";
import { compararNombres } from "@/lib/passport/nombres";
import { configAlianza } from "@/lib/finance";
import { OrigenInscritoSelect } from "@/components/departures/origen-inscrito-select";
import { inscripcionInactiva } from "@/lib/constants";

export async function PeregrinosTab({ departureId }: { departureId: string }) {
  const supabase = createClient();
  const [{ data: rows }, { data: allPilgrims }, { data: formularios }, { data: solicitudes }, registro, carta, { data: dep }] = await Promise.all([
    supabase
      .from("v_pilgrim_balance")
      .select("*")
      .eq("departure_id", departureId)
      .order("pilgrim_name", { ascending: true }),
    supabase.from("pilgrims").select("id, full_name, email, phone").is("deleted_at", null).order("full_name"),
    supabase.from("registrations").select("id, registration_form_submitted_at").eq("departure_id", departureId),
    supabase.from("registration_requests").select("id, full_name, email, phone, payload, created_at").eq("departure_id", departureId).eq("status", "pendiente").order("created_at"),
    registroDelCamino(departureId),
    armarCarta(departureId).catch((e: any) => ({ pendientes: [String(e?.message ?? e)] })),
    supabase.from("departures").select("*").eq("id", departureId).maybeSingle(),
  ]);
  const filasRegistro = registro?.filas ?? [];
  const pasaporteMal = new Set(filasRegistro.filter((x) => x.avisos.some((a) => a.nivel === "error")).map((x) => x.registrationId));
  const ajustesCarta = ((dep as any)?.welcome_letter ?? {}) as { encuentro_lugar?: string | null; encuentro_hora?: string | null };
  const formularioDe = new Map<string, string | null>((formularios ?? []).map((f: any) => [f.id, f.registration_form_submitted_at ?? null]));
  // Camino en alianza: de parte de quién llegó cada inscrito. Se lee aparte para que un camino
  // propio no dependa de la columna `referred_by`.
  const alianza = configAlianza(dep as any);
  const origenDe = new Map<string, "ecn" | "aliado" | null>();
  if (alianza) {
    const { data: origenes } = await supabase.from("registrations").select("id, referred_by").eq("departure_id", departureId);
    for (const o of (origenes ?? []) as any[]) origenDe.set(o.id, o.referred_by ?? null);
  }

  // Alfabético en español, igual que la lista general y el menú lateral.
  const porNombre = (a: any, b: any) => compararNombres(a.pilgrim_name, b.pilgrim_name);
  const activos = (rows ?? []).filter((r: any) => !inscripcionInactiva(r.status)).sort(porNombre);
  const suspendidos = (rows ?? []).filter((r: any) => r.status === "suspendido").sort(porNombre);
  const retirados = (rows ?? []).filter((r: any) => r.status === "cancelado").sort(porNombre);
  // Con tasa de cierre fijada, el saldo que manda es el liquidado; si no, el histórico.
  const hayCierre = activos.some((r: any) => r.settlement_trm != null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-end gap-2">
        <AddPilgrimToDeparture departureId={departureId} pilgrims={allPilgrims ?? []} socio={alianza?.socio ?? null} />
      </div>
      <BienvenidaRegistroCamino
        departureId={departureId}
        total={filasRegistro.length}
        cartas={filasRegistro.filter((x) => x.bienvenidaEnviada).length}
        formulariosEnviados={filasRegistro.filter((x) => x.formularioEnviado || x.formularioLleno).length}
        formulariosLlenos={filasRegistro.filter((x) => x.formularioLleno).length}
        conProblemas={pasaporteMal.size}
        ajustes={{ encuentro_lugar: ajustesCarta.encuentro_lugar ?? "", encuentro_hora: ajustesCarta.encuentro_hora ?? "" }}
        pendientesCarta={carta.pendientes}
      />
      <SolicitudesRegistro solicitudes={(solicitudes ?? []) as any} />
      <Card>
        <CardContent className="p-0">
          {activos.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">Aún no hay peregrinos en este camino.</div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Peregrino</TableHead>
                  <TableHead>Estado</TableHead>
                  {alianza && <TableHead>De parte de</TableHead>}
                  <TableHead>Formulario</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead className="text-right">Pagado</TableHead>
                  {hayCierre && <TableHead className="text-right">Acreditado</TableHead>}
                  <TableHead className="text-right">{hayCierre ? "Saldo EUR" : "Falta EUR"}</TableHead>
                  <TableHead className="text-right">{hayCierre ? "Saldo COP" : "Falta COP (ref.)"}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {activos.map((r: any) => {
                  const conCierre = r.settlement_trm != null;
                  const saldo = Number(r.saldo_final_eur);
                  const devolver = saldo < -0.5;
                  return (
                    <TableRow key={r.registration_id}>
                      <TableCell>
                        <Link href={rutaPeregrino(r.pilgrim_id, departureId)} className="hover:underline font-medium">{r.pilgrim_name}</Link>
                      </TableCell>
                      <TableCell><Badge variant="muted">{r.status}</Badge></TableCell>
                      {alianza && (
                        <TableCell>
                          <OrigenInscritoSelect registrationId={r.registration_id} value={origenDe.get(r.registration_id) ?? null} socio={alianza.socio} />
                        </TableCell>
                      )}
                      <TableCell>
                        {formularioDe.get(r.registration_id) ? (
                          <Badge variant="success" title="Llenó el formulario de inscripción">{formatDate(String(formularioDe.get(r.registration_id)).slice(0, 10))}</Badge>
                        ) : (
                          <span className="text-xs text-muted-foreground">pendiente</span>
                        )}
                        {pasaporteMal.has(r.registration_id) && (
                          <span title="El pasaporte tiene algo que corregir: mira su tarjeta" className="inline-flex align-middle ml-1.5 text-error-700">
                            <AlertTriangle className="h-3.5 w-3.5" />
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-right">{formatEUR(r.net_total_eur)}</TableCell>
                      <TableCell className="text-right">{formatEUR(r.paid_eur)}</TableCell>
                      {hayCierre && (
                        <TableCell className="text-right">{conCierre ? formatEUR(r.paid_eur_cierre) : "—"}</TableCell>
                      )}
                      <TableCell className={`text-right ${devolver ? "text-info-800" : ""}`}>
                        {devolver ? `−${formatEUR(Math.abs(saldo))}` : formatEUR(Math.max(0, saldo))}
                      </TableCell>
                      <TableCell className={`text-right ${devolver ? "text-info-800" : "text-muted-foreground"}`}>
                        {conCierre && r.saldo_final_cop != null
                          ? (devolver ? `−${formatCOP(Math.abs(Number(r.saldo_final_cop)))}` : formatCOP(Math.max(0, Number(r.saldo_final_cop))))
                          : formatCOP(r.pending_cop_reference)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {suspendidos.length > 0 && (
        <Card>
          <CardContent className="p-4">
            <div className="text-sm font-medium mb-2">Suspendidos (en pausa, fuera de las cuentas)</div>
            <div className="space-y-1">
              {suspendidos.map((r: any) => (
                <div key={r.registration_id} className="flex justify-between gap-2 text-sm">
                  <Link href={rutaPeregrino(r.pilgrim_id, departureId)} className="hover:underline">{r.pilgrim_name}</Link>
                  <span className="text-muted-foreground">abonó {formatEUR(r.paid_eur)} de {formatEUR(r.net_total_eur)}</span>
                </div>
              ))}
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              No cuentan como pagantes ni suman al ingreso esperado, a la rentabilidad, al rooming ni a los menús. Lo que
              abonaron sigue en la caja. Se reactivan desde su ficha (botón Reactivar).
            </p>
          </CardContent>
        </Card>
      )}

      {retirados.length > 0 && (
        <Card>
          <CardContent className="p-4">
            <div className="text-sm font-medium mb-2">Retirados (abonos retenidos)</div>
            <div className="space-y-1">
              {retirados.map((r: any) => (
                <div key={r.registration_id} className="flex justify-between text-sm text-muted-foreground">
                  <span>
                    {r.pilgrim_name}
                    {r.refund_status === "sin_reembolso" && <Badge variant="muted" className="ml-2">sin reembolso</Badge>}
                  </span>
                  <span>abonó {formatEUR(r.paid_eur)}</span>
                </div>
              ))}
            </div>
            <p className="text-xs text-muted-foreground mt-2">
              Estos abonos siguen contando como ingreso del camino aunque el peregrino ya no viaja, y no entran en la
              liquidación a la tasa de cierre.
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
