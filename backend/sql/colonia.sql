-- Colônia de férias (módulo novo). Pode ser rodado mais de uma vez sem duplicar nada.

create table if not exists colonia_edicoes (
  id                 uuid primary key default gen_random_uuid(),
  nome               text not null,
  local_id           uuid not null references locais(id),
  horario            text not null,
  dias               date[] not null,                -- todos os dias oferecidos
  valor_dia          numeric(10,2) not null,
  valor_semana       numeric(10,2) not null,         -- semana completa (5 dias)
  vagas_por_dia      int not null,
  pagar_ate          date not null,                  -- depois disso a reserva sem pagamento cai
  repasse_percentual numeric(5,2) not null default 30,
  ativa              boolean not null default true,  -- só a ativa aparece no formulário público
  criado_em          timestamptz not null default now()
);

create table if not exists colonia_inscricoes (
  id                  uuid primary key default gen_random_uuid(),
  edicao_id           uuid not null references colonia_edicoes(id),
  criado_em           timestamptz not null default now(),
  status              text not null default 'reservada'
                      check (status in ('reservada','confirmada','cancelada')),
  crianca_nome        text not null,
  crianca_nascimento  date not null,
  responsavel_nome    text not null,
  responsavel_cpf     text not null,
  telefone            text not null,
  email               text,
  instagram           text,
  endereco            text not null,
  alergias            text,
  medicamentos        text,
  condicao_saude      text,
  plano_saude         text,
  cartao_sus          text,
  contato_emergencia  text not null,
  autoriza_imagem     boolean not null,
  certidao_path       text,                           -- bucket privado "documentos"
  dias                date[] not null,
  valor               numeric(10,2) not null,
  link_pagamento      text,
  id_externo          text,
  comprovante_url     text,
  metodo              text,
  pago_em             date,
  aluno_id            uuid references alunos(id) on delete set null,
  -- registro do aceite do termo (quem, quando, de onde)
  aceite_texto        text not null,
  aceite_em           timestamptz not null default now(),
  aceite_ip           text,
  aceite_useragent    text
);

create index if not exists colonia_inscricoes_edicao on colonia_inscricoes (edicao_id, status);

alter table colonia_edicoes    enable row level security;
alter table colonia_inscricoes enable row level security;

-- equipe lê e escreve; login de professor NÃO enxerga (dados de saúde e documento de criança).
-- O formulário público não fala direto com o banco: passa pelo backend (service_role).
drop policy if exists "equipe_sem_professor" on colonia_edicoes;
create policy "equipe_sem_professor" on colonia_edicoes for all to authenticated
  using (coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') <> 'professor')
  with check (coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') <> 'professor');

drop policy if exists "equipe_sem_professor" on colonia_inscricoes;
create policy "equipe_sem_professor" on colonia_inscricoes for all to authenticated
  using (coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') <> 'professor')
  with check (coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') <> 'professor');

-- primeira edição: MPAC, janeiro/2027, 13h às 17h
insert into colonia_edicoes (nome, local_id, horario, dias, valor_dia, valor_semana, vagas_por_dia, pagar_ate, repasse_percentual)
select 'Colônia de Férias — Janeiro 2027', l.id, '13h às 17h',
       array(select d::date from generate_series(date '2027-01-04', date '2027-01-22', interval '1 day') d
             where extract(isodow from d) <= 5),
       80, 350, 30, date '2026-12-23', 30
from locais l
where l.nome = 'MPAC'
  and not exists (select 1 from colonia_edicoes where nome = 'Colônia de Férias — Janeiro 2027');
