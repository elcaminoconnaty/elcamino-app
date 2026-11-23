-- Inscripción SUSPENDIDA (2026-11-23). Aplicada en producción desde el SQL Editor de Supabase (Nico, 2026-11-23).
--
-- Un peregrino suspendido se queda en su camino, con sus abonos y sus datos, pero sale de todas
-- las cuentas igual que un cancelado: no cuenta como pagante, no suma al ingreso esperado, no
-- carga costo por persona y no aparece en rooming, menús ni contratos. Su plata ya recibida sigue
-- en la caja (es plata real que entró). Se reactiva volviendo a ponerle "inscrito"/"confirmado".
--
-- Cómo funciona: en vez de reescribir a mano cada vista (y arriesgarse a pisar una versión más
-- nueva), el bloque lee la definición VIVA de cada vista y función del esquema public y cambia
-- `<> 'cancelado'` por `NOT IN ('cancelado', 'suspendido')`. Las condiciones `= 'cancelado'` no se
-- tocan. Las reservas y los ítems de presupuesto también usan 'cancelado', pero nunca pueden
-- quedar 'suspendido', así que para ellos el cambio no altera nada.

begin;

-- 1) El CHECK de estados de la inscripción acepta 'suspendido'.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'public.registrations'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%cancelado%'
  loop
    execute format('alter table public.registrations drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.registrations
  add constraint registrations_status_check
  check (status in ('pre_inscrito', 'inscrito', 'confirmado', 'viajado', 'cancelado', 'suspendido'));

-- 2) Vistas: <> 'cancelado' pasa a excluir también 'suspendido'. Se conservan las opciones de la
--    vista (security_invoker), que CREATE OR REPLACE VIEW borraría si no se repiten.
do $$
declare v record; def text; nuevo text;
begin
  for v in
    select c.oid, c.relname, c.reloptions
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'v'
     order by c.oid
  loop
    def := pg_get_viewdef(v.oid);
    nuevo := regexp_replace(def, '<> ''cancelado''::text', '<> ALL (ARRAY[''cancelado''::text, ''suspendido''::text])', 'g');
    if nuevo <> def then
      execute format(
        'create or replace view public.%I %s as %s',
        v.relname,
        case when v.reloptions is null then '' else 'with (' || array_to_string(v.reloptions, ', ') || ')' end,
        nuevo
      );
      raise notice 'vista actualizada: %', v.relname;
    end if;
  end loop;
end $$;

-- 3) Funciones (rooming, menús, etc.): misma regla sobre su código fuente.
do $$
declare f record; def text; nuevo text;
begin
  for f in
    select p.oid, p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prokind = 'f'
       and p.prosrc ~* '((<>|!=)\s*''cancelado''|not in \(''cancelado''\))'
  loop
    def := pg_get_functiondef(f.oid);
    nuevo := regexp_replace(def, '(<>|!=)\s*''cancelado''(::text)?', 'NOT IN (''cancelado'', ''suspendido'')', 'g');
    nuevo := regexp_replace(nuevo, 'not in \(''cancelado''\)', 'not in (''cancelado'', ''suspendido'')', 'gi');
    -- "x NOT IN (...)" necesita que el operador quede pegado a la columna: "col <> 'cancelado'"
    -- → "col NOT IN ('cancelado','suspendido')", que es SQL válido tal cual.
    if nuevo <> def then
      execute nuevo;
      raise notice 'función actualizada: %', f.proname;
    end if;
  end loop;
end $$;

-- 4) Comprobación: no debe quedar ninguna vista ni función con "<> 'cancelado'".
do $$
declare n int;
begin
  select count(*) into n
    from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
   where ns.nspname = 'public' and c.relkind = 'v' and pg_get_viewdef(c.oid) like '%<> ''cancelado''::text%';
  if n > 0 then raise exception 'Quedaron % vistas sin actualizar', n; end if;
  select count(*) into n
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public' and p.prosrc ~* '((<>|!=)\s*''cancelado''|not in \(''cancelado''\))';
  if n > 0 then raise exception 'Quedaron % funciones sin actualizar', n; end if;
end $$;

commit;
