import { db } from "./db.js";

const normalizarTelefone = (t) => {
  const d = String(t ?? "").replace(/\D/g, "");
  return d.length === 10 || d.length === 11 ? `55${d}` : d;
};

/* Marca o contato como Oportunidade (tela Oportunidades = conversas com oportunidade=true).
   Usado quando alguém agenda uma aula experimental: é um interessado que ainda não é aluno.
   Reaproveita a conversa se já existir (casa pelos 8 últimos dígitos, por causa do 55 e do
   9º dígito); senão cria. */
export async function marcarOportunidade(telefone, nome) {
  const tel = normalizarTelefone(telefone);
  if (tel.length < 10) return;
  const { data: existentes } = await db.from("conversas").select("telefone, nome").like("telefone", `%${tel.slice(-8)}`);
  const existente = existentes?.[0];
  if (existente) {
    await db.from("conversas").update({ oportunidade: true, ...(existente.nome ? {} : { nome }) }).eq("telefone", existente.telefone);
  } else {
    await db.from("conversas").insert({ telefone: tel, nome, oportunidade: true });
  }
}

const fim8 = (t) => String(t ?? "").replace(/\D/g, "").slice(-8);
const primeiroNome = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().split(/\s+/).find((x) => x.length > 2);

/* Quando um aluno é matriculado, fecha a(s) aula(s) experimental(is) dele: mesmo telefone
   (8 últimos dígitos) e mesmo primeiro nome. Antes só convertia se a matrícula viesse
   de um convite ligado à experimental — nos outros caminhos o nome ficava parado na
   tela Experimental e a Priscila não tinha como tirar. */
export async function converterExperimentais(alunoId, telefone, nomeAluno) {
  if (!fim8(telefone) || !primeiroNome(nomeAluno)) return 0;
  const { data: abertas } = await db.from("experimentais").select("id, telefone, aluno_nome")
    .in("situacao", ["agendada", "compareceu"]).is("aluno_id", null);
  const ids = (abertas ?? [])
    .filter((e) => fim8(e.telefone) === fim8(telefone) && primeiroNome(e.aluno_nome) === primeiroNome(nomeAluno))
    .map((e) => e.id);
  if (ids.length) await db.from("experimentais").update({ aluno_id: alunoId, situacao: "convertida" }).in("id", ids);
  return ids.length;
}

/* Esse telefone é de responsável de algum aluno com matrícula ativa? (quem já é cliente
   não precisa aparecer em Oportunidades) */
export async function temMatriculaAtiva(telefone) {
  const alvo = fim8(telefone);
  if (!alvo) return false;
  const { data, error } = await db.from("responsaveis").select("telefone, alunos ( status, matriculas ( ativa ) )");
  if (error) throw error;
  return (data ?? []).some((r) => fim8(r.telefone) === alvo &&
    (r.alunos ?? []).some((a) => a.status !== "inativo" && (a.matriculas ?? []).some((m) => m.ativa)));
}
