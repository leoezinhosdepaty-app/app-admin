-- tags postas à mão nas Oportunidades (rodado no editor SQL do Supabase em 08/12/2026)
alter table public.conversas add column if not exists tags text[] not null default '{}';
