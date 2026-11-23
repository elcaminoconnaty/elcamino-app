"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { updateRegistrationDetails } from "@/lib/actions/pilgrims";
import { toast } from "@/components/ui/toaster";
import { PauseCircle, PlayCircle } from "lucide-react";
import { exigir } from "@/lib/resultado";

/**
 * Suspende una inscripción (queda en pausa, fuera de las cuentas del camino) o la reactiva.
 * No borra nada ni mueve al peregrino de camino: abonos, contrato y datos se quedan igual.
 */
export function SuspenderInscripcion({ registrationId, status }: { registrationId: string; status: string }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const router = useRouter();
  const suspendida = status === "suspendido";
  if (status === "cancelado") return null;

  async function cambiar() {
    setSaving(true);
    try {
      exigir(await updateRegistrationDetails(registrationId, { status: suspendida ? "inscrito" : "suspendido" }));
      toast({ title: suspendida ? "Inscripción reactivada" : "Inscripción suspendida", variant: "success" });
      setOpen(false);
      router.refresh();
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    }
    setSaving(false);
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          {suspendida ? <PlayCircle className="h-4 w-4" /> : <PauseCircle className="h-4 w-4" />}
          {suspendida ? "Reactivar" : "Suspender"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{suspendida ? "Reactivar inscripción" : "Suspender inscripción"}</DialogTitle>
          <DialogDescription>
            {suspendida
              ? "Vuelve a quedar como inscrito y entra otra vez en las cuentas del camino (pagantes, ingreso esperado, costos, rooming y menús)."
              : "El peregrino se queda en este camino con sus abonos y sus datos, pero sale de las cuentas: no cuenta como pagante, no suma al ingreso esperado ni a la rentabilidad, no carga costo por persona y no aparece en rooming, menús ni contratos. Lo que ya abonó sigue en la caja. Se puede reactivar cuando se decida qué hacer."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)} disabled={saving}>Volver</Button>
          <Button onClick={cambiar} disabled={saving}>
            {saving ? "Guardando…" : suspendida ? "Reactivar" : "Suspender"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
