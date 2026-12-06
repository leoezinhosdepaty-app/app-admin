/* Colônia de férias: inscrição pública por dia/semana, pagamento pela InfinitePay,
   avisos por WhatsApp e relatórios pra equipe. Tabelas em backend/sql/colonia.sql. */
import express from "express";
import PDFDocument from "pdfkit";
import { db } from "./db.js";
import { exigirAuth } from "./auth.js";
import { criarLinkAvulso, linkCurtoColonia, baixasExtras } from "./infinitepay.js";
import { marcarOportunidade, temMatriculaAtiva } from "./oportunidades.js";

export const router = express.Router();

const hojeBR = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
const dataBr = (iso) => iso.slice(0, 10).split("-").reverse().join("/");
const diaMes = (iso) => dataBr(iso).slice(0, 5);
const brl = (v) => `R$ ${Number(v || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
const normalizarTelefone = (t) => {
  const d = String(t ?? "").replace(/\D/g, "");
  return d.length === 10 || d.length === 11 ? `55${d}` : d;
};

/* segunda-feira da semana de uma data "AAAA-MM-DD" */
const semanaDe = (iso) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

/* Preço por semana: dias × diária, limitado ao valor da semana completa. */
export function calcularValor(dias, edicao) {
  const porSemana = {};
  for (const d of dias) porSemana[semanaDe(d)] = (porSemana[semanaDe(d)] ?? 0) + 1;
  return Object.values(porSemana)
    .reduce((total, n) => total + (n >= 5 ? Number(edicao.valor_semana) : Math.min(n * Number(edicao.valor_dia), Number(edicao.valor_semana))), 0);
}

export const textoAceite = (edicao) =>
  "Declaro que sou responsável legal pela criança inscrita e que as informações desta ficha, inclusive as de saúde, são verdadeiras. " +
  `Autorizo a participação dela na ${edicao.nome} nos dias escolhidos e, em caso de emergência, que a equipe preste os primeiros socorros ` +
  "e a leve para atendimento médico, avisando-me assim que possível. " +
  `Estou ciente de que a vaga só é garantida com o pagamento até ${dataBr(edicao.pagar_ate)}; depois dessa data, a reserva sem pagamento deixa de valer.`;

async function edicaoAtiva() {
  const { data, error } = await db.from("colonia_edicoes").select("*, locais ( nome )")
    .eq("ativa", true).order("criado_em", { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}

/* Uma inscrição segura vaga se está paga, ou se é reserva ainda dentro do prazo. */
const seguraVaga = (i, edicao) => i.status === "confirmada" || (i.status === "reservada" && hojeBR() <= edicao.pagar_ate);

async function ocupacao(edicao) {
  const { data, error } = await db.from("colonia_inscricoes").select("dias, status").eq("edicao_id", edicao.id).neq("status", "cancelada");
  if (error) throw error;
  const porDia = Object.fromEntries(edicao.dias.map((d) => [d, 0]));
  for (const i of data.filter((x) => seguraVaga(x, edicao))) for (const d of i.dias) porDia[d] = (porDia[d] ?? 0) + 1;
  return porDia;
}

function enfileirar(telefone, tipo, corpo) {
  return db.from("mensagens").insert({
    telefone: normalizarTelefone(telefone), direcao: "saida", tipo, corpo,
    status: "na_fila", agendada_para: new Date().toISOString(),
  });
}

/* ------------------------- formulário público ------------------------- */

router.get("/api/publico/colonia", async (_req, res) => {
  try {
    const e = await edicaoAtiva();
    if (!e) return res.json({ edicao: null });
    const ocupadas = await ocupacao(e);
    return res.json({
      edicao: {
        nome: e.nome, local: e.locais?.nome, horario: e.horario, valor_dia: Number(e.valor_dia), valor_semana: Number(e.valor_semana),
        pagar_ate: e.pagar_ate, aberta: hojeBR() <= e.pagar_ate,
        dias: e.dias.map((d) => ({ data: d, vagas: Math.max(0, e.vagas_por_dia - (ocupadas[d] ?? 0)) })),
        aceite: textoAceite(e),
      },
    });
  } catch (err) {
    console.error("colonia (publico):", err.message);
    return res.status(500).json({ error: "não foi possível carregar a inscrição agora" });
  }
});

// serializa as inscrições pra duas famílias não pegarem a última vaga ao mesmo tempo
let fila = Promise.resolve();
const umaPorVez = (fn) => { const p = fila.then(fn, fn); fila = p.catch(() => {}); return p; };

const falha = (status, msg) => Object.assign(new Error(msg), { status });

async function inscrever(body, req) {
  const e = await edicaoAtiva();
  if (!e) throw falha(404, "as inscrições não estão abertas");
  if (hojeBR() > e.pagar_ate) throw falha(400, "as inscrições estão encerradas");

  const c = body ?? {};
  const obrigatorios = ["crianca_nome", "crianca_nascimento", "responsavel_nome", "responsavel_cpf", "telefone", "endereco", "contato_emergencia"];
  const faltando = obrigatorios.filter((k) => !String(c[k] ?? "").trim());
  if (faltando.length) throw falha(400, "preencha todos os campos obrigatórios");
  if (normalizarTelefone(c.telefone).length < 12) throw falha(400, "informe o celular com DDD");
  if (c.aceite !== true) throw falha(400, "é preciso aceitar o termo de participação");
  if (typeof c.autoriza_imagem !== "boolean") throw falha(400, "responda sobre o uso de imagem");

  const dias = [...new Set(Array.isArray(c.dias) ? c.dias : [])].sort();
  if (!dias.length || dias.some((d) => !e.dias.includes(d))) throw falha(400, "escolha pelo menos um dia");

  const arquivo = /^data:(image\/(?:jpe?g|png|webp)|application\/pdf);base64,(.+)$/.exec(c.certidao_base64 ?? "");
  if (!arquivo) throw falha(400, "anexe a foto ou o PDF da certidão de nascimento");
  const certidao = Buffer.from(arquivo[2], "base64");
  if (certidao.length > 6 * 1024 * 1024) throw falha(400, "o arquivo da certidão é muito grande (máximo 6 MB)");

  // clique duplo / reenvio: devolve a mesma inscrição
  const haDezMin = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { data: recentes } = await db.from("colonia_inscricoes").select("id, valor, dias, link_pagamento, crianca_nome")
    .eq("edicao_id", e.id).eq("responsavel_cpf", c.responsavel_cpf.trim()).eq("status", "reservada").gte("criado_em", haDezMin);
  const repetida = (recentes ?? []).find((r) => r.crianca_nome === c.crianca_nome.trim() && r.dias.join() === dias.join() && r.link_pagamento);
  if (repetida) return { url: linkCurtoColonia(repetida.id), valor: Number(repetida.valor), pagar_ate: e.pagar_ate };

  const ocupadas = await ocupacao(e);
  const lotados = dias.filter((d) => (ocupadas[d] ?? 0) >= e.vagas_por_dia);
  if (lotados.length) throw falha(409, `sem vaga em: ${lotados.map(diaMes).join(", ")}. Desmarque esse(s) dia(s) e envie de novo.`);

  const valor = calcularValor(dias, e);
  const texto = (v) => String(v ?? "").trim() || null;
  const { data: nova, error } = await db.from("colonia_inscricoes").insert({
    edicao_id: e.id,
    crianca_nome: c.crianca_nome.trim(), crianca_nascimento: c.crianca_nascimento,
    responsavel_nome: c.responsavel_nome.trim(), responsavel_cpf: c.responsavel_cpf.trim(),
    telefone: c.telefone.trim(), email: texto(c.email), instagram: texto(c.instagram), endereco: c.endereco.trim(),
    alergias: texto(c.alergias), medicamentos: texto(c.medicamentos), condicao_saude: texto(c.condicao_saude),
    plano_saude: texto(c.plano_saude), cartao_sus: texto(c.cartao_sus), contato_emergencia: c.contato_emergencia.trim(),
    autoriza_imagem: c.autoriza_imagem, dias, valor,
    aceite_texto: textoAceite(e),
    aceite_ip: String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0].trim(),
    aceite_useragent: req.headers["user-agent"] ?? null,
  }).select().single();
  if (error) throw error;

  try {
    const extensao = arquivo[1] === "application/pdf" ? "pdf" : arquivo[1].split("/")[1];
    const caminho = `colonia/${nova.id}.${extensao}`;
    const { error: erroUpload } = await db.storage.from("documentos").upload(caminho, certidao, { contentType: arquivo[1], upsert: true });
    if (erroUpload) throw erroUpload;

    const link = await criarLinkAvulso({
      unidade: e.locais?.nome, orderNsu: nova.id, valor, descricao: `${e.nome} - ${nova.crianca_nome}`,
      nome: nova.responsavel_nome, email: nova.email ?? undefined, telefone: normalizarTelefone(nova.telefone),
    });
    const { error: erroLink } = await db.from("colonia_inscricoes").update({ certidao_path: caminho, link_pagamento: link }).eq("id", nova.id);
    if (erroLink) throw erroLink;
  } catch (err) {
    // sem certidão ou sem link a inscrição não serve — desfaz pra a família tentar de novo
    await db.from("colonia_inscricoes").delete().eq("id", nova.id);
    throw err;
  }

  const url = linkCurtoColonia(nova.id);
  await enfileirar(nova.telefone, "colonia_inscricao",
    `Oi, ${nova.responsavel_nome}! 🦁\n\nRecebemos a inscrição de ${nova.crianca_nome} na ${e.nome} (${e.horario}).\n` +
    `Dias: ${dias.map(diaMes).join(", ")}\nValor: ${brl(valor)}\n\n` +
    `A vaga só fica garantida com o pagamento até ${dataBr(e.pagar_ate)}:\n${url}`);
  // só interessa como Oportunidade quem ainda não é cliente (sem matrícula ativa)
  try {
    if (!(await temMatriculaAtiva(nova.telefone))) await marcarOportunidade(nova.telefone, `${nova.responsavel_nome} · ${nova.crianca_nome}`);
  } catch (err) {
    console.error("colonia (oportunidade):", err.message);
  }
  return { url, valor, pagar_ate: e.pagar_ate };
}

router.post("/api/publico/colonia/inscricao", express.json({ limit: "9mb" }), async (req, res) => {
  try {
    return res.json(await umaPorVez(() => inscrever(req.body, req)));
  } catch (err) {
    if (!err.status) console.error("colonia (inscricao):", err.message);
    return res.status(err.status ?? 500).json({ error: err.status ? err.message : "não foi possível concluir a inscrição, tente de novo" });
  }
});

/* ------------------------- pagamento ------------------------- */

async function confirmar(inscricao, dados) {
  const { error } = await db.from("colonia_inscricoes").update({ status: "confirmada", pago_em: hojeBR(), ...dados }).eq("id", inscricao.id);
  if (error) throw error;
  const { data: e } = await db.from("colonia_edicoes").select("nome, horario, locais ( nome )").eq("id", inscricao.edicao_id).single();
  await enfileirar(inscricao.telefone, "colonia_confirmacao",
    `Pagamento confirmado! 🎉🦁\n\n${inscricao.crianca_nome} está garantido(a) na ${e.nome}.\n` +
    `Dias: ${inscricao.dias.map(diaMes).join(", ")}\nHorário: ${e.horario} · ${e.locais?.nome}\n\nNos vemos lá!`);
}

// chamado pelo webhook da InfinitePay quando o order_nsu não é uma cobrança de mensalidade
baixasExtras.push(async (orderNsu, { transaction_nsu, receipt_url, capture_method }) => {
  const { data: i, error } = await db.from("colonia_inscricoes").select("*").eq("id", orderNsu).maybeSingle();
  if (error || !i) return false;
  if (i.status === "confirmada") return true; // reenvio
  if (i.status === "cancelada") console.warn(`colonia: pagamento recebido em inscrição cancelada ${i.id} — conferir vaga`);
  await confirmar(i, { id_externo: transaction_nsu, comprovante_url: receipt_url, metodo: capture_method });
  console.log(`webhook infinitepay: inscrição da colônia ${i.id} confirmada`);
  return true;
});

/* ------------------------- painel (equipe) ------------------------- */

const semProfessor = (req, res, next) =>
  req.usuario?.app_metadata?.role === "professor" ? res.status(403).json({ error: "sem permissão" }) : next();
const equipe = [exigirAuth, semProfessor];

router.post("/api/colonia/inscricoes/:id/pagar", equipe, async (req, res) => {
  const { data: i } = await db.from("colonia_inscricoes").select("*").eq("id", req.params.id).maybeSingle();
  if (!i) return res.status(404).json({ error: "inscrição não encontrada" });
  if (i.status === "confirmada") return res.json({ ok: true });
  try {
    await confirmar(i, { metodo: "manual" });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get("/api/colonia/inscricoes/:id/certidao", equipe, async (req, res) => {
  const { data: i } = await db.from("colonia_inscricoes").select("certidao_path").eq("id", req.params.id).maybeSingle();
  if (!i?.certidao_path) return res.status(404).json({ error: "sem certidão anexada" });
  const { data, error } = await db.storage.from("documentos").createSignedUrl(i.certidao_path, 600);
  if (error) return res.status(500).json({ error: error.message });
  return res.json({ url: data.signedUrl });
});

async function pdf(montar) {
  const doc = new PDFDocument({ margin: 50, size: "A4" });
  const partes = [];
  doc.on("data", (c) => partes.push(c));
  const fim = new Promise((resolve) => doc.on("end", resolve));
  montar(doc);
  doc.end();
  await fim;
  return Buffer.concat(partes);
}

const titulo = (doc, e, sub) => {
  doc.font("Helvetica-Bold").fontSize(15).fillColor("#122A5C").text(e.nome);
  doc.font("Helvetica").fontSize(11).text(`${sub} — ${e.locais?.nome} · ${e.horario}`);
  doc.moveDown(1);
};

async function dadosRelatorio(edicaoId) {
  const { data: e } = await db.from("colonia_edicoes").select("*, locais ( nome )").eq("id", edicaoId).maybeSingle();
  if (!e) return null;
  const { data: inscricoes, error } = await db.from("colonia_inscricoes").select("*").eq("edicao_id", e.id).neq("status", "cancelada").order("crianca_nome");
  if (error) throw error;
  return { e, inscricoes };
}

const mandarPdf = (res, nome, buffer) => {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${nome}.pdf"`);
  res.send(buffer);
};

/* Repasse ao clube: só o que foi efetivamente pago. */
router.get("/api/colonia/edicoes/:id/repasse", equipe, async (req, res) => {
  const d = await dadosRelatorio(req.params.id);
  if (!d) return res.status(404).json({ error: "edição não encontrada" });
  const pagas = d.inscricoes.filter((i) => i.status === "confirmada");
  const total = pagas.reduce((s, i) => s + Number(i.valor), 0);
  const pct = Number(d.e.repasse_percentual);
  mandarPdf(res, "repasse-colonia", await pdf((doc) => {
    titulo(doc, d.e, "Relatório de repasse ao clube");
    if (!pagas.length) doc.fontSize(11).text("Nenhum pagamento confirmado até agora.");
    pagas.forEach((i, n) => doc.font("Helvetica").fontSize(10)
      .text(`${n + 1}. ${i.crianca_nome} — ${i.dias.length} dia(s) — ${brl(i.valor)}`).moveDown(0.2));
    doc.moveDown(1).font("Helvetica-Bold").fontSize(13).text(`Total arrecadado: ${brl(total)}`);
    doc.fillColor("#8C3312").text(`Repasse ao clube (${pct}%): ${brl(total * pct / 100)}`);
  }));
});

/* Lista de chamada por dia, com alergias e contato de emergência à vista. */
router.get("/api/colonia/edicoes/:id/chamada", equipe, async (req, res) => {
  const d = await dadosRelatorio(req.params.id);
  if (!d) return res.status(404).json({ error: "edição não encontrada" });
  const dias = req.query.dia ? d.e.dias.filter((x) => x === req.query.dia) : d.e.dias;
  mandarPdf(res, "chamada-colonia", await pdf((doc) => {
    dias.forEach((dia, k) => {
      if (k) doc.addPage();
      const lista = d.inscricoes.filter((i) => i.dias.includes(dia) && seguraVaga(i, d.e));
      titulo(doc, d.e, `Chamada de ${dataBr(dia)} (${lista.length} criança(s))`);
      lista.forEach((i, n) => {
        doc.font("Helvetica-Bold").fontSize(10.5).fillColor("#122A5C")
          .text(`[  ]  ${n + 1}. ${i.crianca_nome}${i.status === "confirmada" ? "" : "  (AGUARDANDO PAGAMENTO)"}`);
        doc.font("Helvetica").fontSize(9).fillColor("#333")
          .text(`Responsável: ${i.responsavel_nome} · ${i.telefone} · Emergência: ${i.contato_emergencia}`, { indent: 26 });
        const saude = [i.alergias && `Alergias: ${i.alergias}`, i.medicamentos && `Medicamentos: ${i.medicamentos}`,
          i.condicao_saude && `Saúde: ${i.condicao_saude}`].filter(Boolean).join(" · ");
        if (saude) doc.fillColor("#8C3312").text(saude, { indent: 26 });
        doc.moveDown(0.5);
      });
    });
  }));
});

/* ------------------------- lembrete na véspera ------------------------- */

/* Roda 1x por dia: avisa quem tem o PRIMEIRO dia na colônia amanhã. */
export async function lembretesColonia() {
  const amanha = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
  const { data, error } = await db.from("colonia_inscricoes")
    .select("*, colonia_edicoes ( nome, horario, locais ( nome ) )").eq("status", "confirmada").contains("dias", [amanha]);
  if (error) { console.error("lembretesColonia:", error.message); return; }
  for (const i of data ?? []) {
    if ([...i.dias].sort()[0] !== amanha) continue;
    const e = i.colonia_edicoes;
    await enfileirar(i.telefone, "colonia_lembrete",
      `Oi, ${i.responsavel_nome}! 🦁\n\nAmanhã (${dataBr(amanha)}) começa a ${e.nome} para ${i.crianca_nome}!\n` +
      `Horário: ${e.horario} · ${e.locais?.nome}\n\nQualquer coisa é só chamar.`);
  }
}
