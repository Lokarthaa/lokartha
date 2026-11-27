-- Wipes every application table in the public schema without touching the
-- schema, grants, roles or migration journal. Run it in the Supabase SQL
-- editor as the project owner. This cannot be undone.
--
-- It is not a migration: it lives outside supabase/migrations, so drizzle
-- never applies it on its own.

do $$
declare
  statement text;
begin
  select 'truncate table ' ||
         string_agg(format('%I.%I', schemaname, tablename), ', ') ||
         ' restart identity cascade'
    into statement
    from pg_tables
   where schemaname = 'public';

  if statement is not null then
    execute statement;
  end if;
end $$;
