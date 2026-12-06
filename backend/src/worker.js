import { db } from "./db.js";
import { enviarWhatsapp, enviarMidia } from "./uazapi.js";

const MAX_TENTATIVAS = 3;
const LOTE = 5; // quantas mensagens processa por tick
const JANELA_ATENDIMENTO_HORAS = 6; // por quanto tempo a fila fica pausada depois de uma resposta humana
const LIMITE_TRAVADA_MS = 15 * 60 * 1000; // tempo em "enviando" antes de considerar travada (reinício do servidor no meio do envio)

// mensagens disparadas por uma ação manual da equipe (converter em matrícula, enviar
// convite, remarcar experimental...) são uma resposta espontânea de alguém da equipe —
// não fazem sentido esperar a pausa de "humano atendendo", que existe pra não cruzar
// com uma rotina automática (cobrança, lembrete) logo depois de o responsável escrever.
const TIPOS_SEM_PAUSA = new Set([
  "manual", "cobranca_manual", "convite_processo", "convite_matricula", "convite_anamnese",
  "convite_experimental", "convite_contrato", "reagendamento_experimental",
  "colonia_inscricao", "colonia_confirmacao", "colonia_lembrete",
]);

/* Cobrança e lembrete de atraso são automáticos e podem ficar horas na fila. Na hora
   de mandar, confere se ainda fazem sentido: se a família pagou (ou a cobrança foi
   cancelada) nesse meio tempo, ou se o aluno saiu, a mensagem não pode ir. */
export async function motivoParaNaoEnviar(m) {
  if (!m.aluno_id) return null;
  if (m.tipo !== "cobranca_mensalidade" && !m.tipo?.startsWith("inadimplencia_d")) return null;
  const { data: aluno } = await db.from("alunos").select("status").eq("id", m.aluno_id).maybeSingle();
  if (aluno?.status === "inativo") return "aluno inativo";
  const { data: abertas } = await db.from("cobrancas").select("id")
    .eq("aluno_id", m.aluno_id).in("status", ["aberto", "vencido"]).limit(1);
  if (!abertas?.length) return "não há mais cobrança em aberto (já paga ou cancelada)";
  return null;
}

// resposta imediata a algo que a família acabou de fazer (inscreveu na colônia, pagou):
// saem a qualquer hora, fora da janela das 8h às 21h. O resto continua respeitando a janela.
const TIPOS_SEM_JANELA = ["colonia_inscricao", "colonia_confirmacao"];

// espaçamento entre disparos — variável (não é sempre o mesmo intervalo) pra não
// parecer robô e arriscar bloqueio do número no WhatsApp.
const ESPACO_MIN_MS = 4000;
const ESPACO_MAX_MS = 22000;

function espera(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function esperaAleatoria() { return espera(ESPACO_MIN_MS + Math.random() * (ESPACO_MAX_MS - ESPACO_MIN_MS)); }

/* Deduz o tipo de mídia da uazapi a partir da extensão do arquivo. */
function tipoMidia(url) {
  const ext = url.split(".").pop()?.toLowerCase().split("?")[0];
  if (["jpg", "jpeg", "png", "webp"].includes(ext)) return "image";
  if (["mp4"].includes(ext)) return "video";
  return "document";
}

function dentroDaJanela() {
  const hora = Number(new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo", hour: "2-digit", hour12: false,
  }).format(new Date()));
  return hora >= 8 && hora < 21;
}

/* Mensagens que ficaram travadas em "enviando" (o servidor reiniciou/caiu no meio do
   envio, por exemplo durante um deploy) nunca mais seriam pegas, porque a consulta
   principal só olha pra "na_fila" — isso roda em todo tick, mesmo fora da janela de
   envio, só pra destravar, não pra mandar nada. */
async function recuperarTravadas() {
  const { data: travadas, error } = await db.from("mensagens")
    .select("id, tentativas")
    .eq("status", "enviando")
    .lt("agendada_para", new Date(Date.now() - LIMITE_TRAVADA_MS).toISOString());
  if (error) { console.error("recuperarTravadas:", error); return; }

  for (const m of travadas ?? []) {
    const tentativas = (m.tentativas ?? 0) + 1;
    await db.from("mensagens").update({
      tentativas,
      status: tentativas >= MAX_TENTATIVAS ? "falhou" : "na_fila",
      erro: "Recuperada automaticamente após travar em 'enviando' (provável reinício do servidor no meio do envio).",
    }).eq("id", m.id);
  }
}

export async function processarFila() {
  await recuperarTravadas();

  let consulta = db.from("mensagens")
    .select("*")
    .eq("status", "na_fila")
    .lte("agendada_para", new Date().toISOString());
  if (!dentroDaJanela()) consulta = consulta.in("tipo", TIPOS_SEM_JANELA);
  const { data: pendentes, error } = await consulta
    .order("agendada_para", { ascending: true })
    .limit(LOTE);
  if (error) { console.error("processarFila:", error); return; }

  for (const m of pendentes ?? []) {
    const motivo = await motivoParaNaoEnviar(m);
    if (motivo) {
      await db.from("mensagens").update({ status: "cancelada", erro: `Cancelada automaticamente: ${motivo}.` })
        .eq("id", m.id).eq("status", "na_fila");
      continue;
    }

    const { data: conversa } = await db.from("conversas").select("em_atendimento_humano, ultima_resposta").eq("telefone", m.telefone).maybeSingle();
    const horasDesdeResposta = conversa?.ultima_resposta ? (Date.now() - new Date(conversa.ultima_resposta).getTime()) / 3600000 : Infinity;
    if (!TIPOS_SEM_PAUSA.has(m.tipo) && conversa?.em_atendimento_humano && horasDesdeResposta < JANELA_ATENDIMENTO_HORAS) continue; // pausado — resposta humana recente

    // trava a mensagem antes de esperar, pra um tick seguinte não pegar ela de novo
    const { data: travada, error: erroTrava } = await db.from("mensagens").update({ status: "enviando" })
      .eq("id", m.id).eq("status", "na_fila").select().maybeSingle();
    if (erroTrava) { console.error("processarFila (travar mensagem):", erroTrava); continue; }
    if (!travada) continue; // outro processo já pegou essa mensagem

    await esperaAleatoria();

    try {
      const resultado = m.midia_url
        ? await enviarMidia(m.telefone, { type: tipoMidia(m.midia_url), file: m.midia_url, text: m.corpo })
        : await enviarWhatsapp(m.telefone, m.corpo);
      await db.from("mensagens").update({
        status: "enviada", enviada_em: new Date().toISOString(), id_externo: resultado.messageid ?? resultado.id ?? null,
      }).eq("id", m.id);
    } catch (e) {
      const tentativas = (m.tentativas ?? 0) + 1;
      await db.from("mensagens").update({
        tentativas,
        status: tentativas >= MAX_TENTATIVAS ? "falhou" : "na_fila",
        erro: e.message,
      }).eq("id", m.id);
    }
  }
}
