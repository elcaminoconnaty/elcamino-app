/**
 * Global 66: se paga en COP y la plata entra/sale en EUR con la tasa propia de
 * Global 66 (no la TRM del día). Por eso los diálogos de pago piden los euros
 * reales y calculan la tasa efectiva. Es a la vez método y cuenta.
 */
export const GLOBAL66 = "Global 66";

export const PAYMENT_METHODS = [
  "Wise",
  GLOBAL66,
  "Bancolombia",
  "Nequi",
  "Efectivo",
  "PayPal",
  "Transferencia",
  "Bizum",
  "Tarjeta",
  "Otro",
];

/** Cómo se le paga a un proveedor (va en la reserva y sale en el informe de pagos pendientes). */
export const RESERVATION_PAYMENT_METHODS = [
  { value: "transferencia", label: "Transferencia (IBAN)" },
  { value: "bizum", label: "Bizum" },
  { value: "tarjeta", label: "Tarjeta" },
  { value: "efectivo", label: "Efectivo" },
  { value: "booking", label: "Booking / plataforma" },
  { value: "otro", label: "Otro" },
] as const;

/**
 * Medios que se giran de verdad: son los que van al informe con datos para copiar al
 * banco. Tarjeta, efectivo y Booking se pagan solos y van en la hoja aparte.
 */
export const MEDIOS_QUE_SE_GIRAN = ["transferencia", "bizum"] as const;

/** Monedas en las que un proveedor puede pedir el cobro. El modelo de plata sigue en EUR. */
export const PROVIDER_CURRENCIES = ["EUR", "GBP", "USD", "CHF", "COP", "Otra"] as const;
export const CURRENCIES = ["EUR", "COP", "USD"] as const;

export const ACCOUNTS = [
  "Efectivo",
  "Bancolombia Naty",
  "Bancolombia Camino",
  "Santander España",
  "Wise",
  GLOBAL66,
  "PayPal",
  "Nequi",
  "Otro",
];

export const PROVIDER_TYPES = [
  { value: "alojamiento", label: "Alojamiento" },
  { value: "transporte", label: "Transporte" },
  { value: "cenas", label: "Cenas" },
  { value: "equipaje", label: "Equipaje" },
  { value: "seguro", label: "Seguro" },
  { value: "guia", label: "Guía" },
  { value: "agencia", label: "Agencia" },
  { value: "otro", label: "Otro" },
];

export const RESERVATION_STATUSES = [
  { value: "presupuestado", label: "Presupuestado" },
  { value: "enviado", label: "Enviado (esperando respuesta)" },
  { value: "reservado", label: "Reservado / Confirmado" },
  { value: "pagado", label: "Pagado" },
  { value: "cancelado", label: "Cancelado" },
] as const;
/** Estados de una reserva: los mismos del CHECK `reservations_status_check`. */
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number]["value"];

export const BUDGET_STATUSES = [
  { value: "presupuestado", label: "Presupuestado" },
  { value: "enviado", label: "Enviado" },
  { value: "reservado", label: "Reservado" },
  { value: "pagado", label: "Pagado" },
  { value: "cancelado", label: "Cancelado" },
] as const;
/** Estados de un item del presupuesto: los mismos del CHECK `budget_items_status_check`. */
export type BudgetStatus = (typeof BUDGET_STATUSES)[number]["value"];

export const DEPARTURE_STATUSES = [
  { value: "planning", label: "Planeación" },
  { value: "open", label: "Abierta" },
  { value: "closed", label: "Cerrada" },
  { value: "in_progress", label: "En curso" },
  { value: "finished", label: "Finalizada" },
  { value: "cancelled", label: "Cancelada" },
];

export const REGISTRATION_STATUSES = [
  { value: "pre_inscrito", label: "Pre-inscrito" },
  { value: "inscrito", label: "Inscrito" },
  { value: "confirmado", label: "Confirmado" },
  { value: "viajado", label: "Viajado" },
  { value: "suspendido", label: "Suspendido" },
  { value: "cancelado", label: "Cancelado" },
];

/**
 * Inscripciones que no cuentan: ni pagantes, ni ingreso esperado, ni costo, ni rooming/menús.
 * "suspendido" = en pausa, se decide después (sigue en el camino y se puede reactivar);
 * "cancelado" = retirado. Las vistas de la base usan la misma regla.
 */
export const INSCRIPCIONES_INACTIVAS = ["cancelado", "suspendido"] as const;
/** Para PostgREST: `.not("status", "in", FILTRO_INSCRIPCIONES_INACTIVAS)`. */
export const FILTRO_INSCRIPCIONES_INACTIVAS = "(cancelado,suspendido)";
export function inscripcionInactiva(status: string | null | undefined): boolean {
  return status === "cancelado" || status === "suspendido";
}

export const EXPENSE_KINDS = [
  { value: "operativo", label: "Operativo" },
  { value: "personal", label: "Personal (Naty)" },
];

export const EXPENSE_CATEGORIES_OPERATIVO = [
  "Marketing",
  "Comisiones",
  "Oficina",
  "Contador",
  "Legal",
  "Bancarios",
  "Software",
  "Transporte trabajo",
  "Reuniones",
  "Otro",
];

export const EXPENSE_CATEGORIES_PERSONAL = [
  "Mercado",
  "Gasolina",
  "Restaurantes",
  "Hogar",
  "Salud",
  "Ocio",
  "Viajes personales",
  "Educación",
  "Familia",
  "Otro",
];

export const BUDGET_CATEGORIES = [
  "Alojamiento",
  "Transporte",
  "Cenas",
  "Comidas",
  "Equipaje",
  "Guía",
  "Seguros",
  "Material",
  "Marketing",
  "Operativo",
  "Contingencia",
  "Otro",
];
