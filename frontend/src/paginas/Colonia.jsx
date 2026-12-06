/* Inscrição pública da colônia de férias (/colonia): a família escolhe a semana inteira
   ou dias avulsos, preenche a ficha, anexa a certidão e vai pro pagamento. */
import { useEffect, useState } from "react";
import { NAVY, LIME, SAND, CLAY, apiPublico } from "../ui.js";

const brl = (v) => `R$ ${Number(v || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2 })}`;
const dataBr = (iso) => iso.slice(0, 10).split("-").reverse().join("/");
const diaMes = (iso) => dataBr(iso).slice(0, 5);
const DIAS_SEMANA = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
const nomeDia = (iso) => DIAS_SEMANA[new Date(`${iso}T12:00:00Z`).getUTCDay()];
const ORDINAL = ["1ª", "2ª", "3ª", "4ª", "5ª", "6ª"];

function semanas(dias) {
  const grupos = new Map();
  for (const d of dias) {
    const x = new Date(`${d.data}T12:00:00Z`);
    x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
    const chave = x.toISOString().slice(0, 10);
    if (!grupos.has(chave)) grupos.set(chave, []);
    grupos.get(chave).push(d);
  }
  return [...grupos.values()];
}

/* mesmo cálculo do backend: por semana, dias × diária limitado ao valor da semana */
function calcular(escolhidos, grupos, e) {
  return grupos.reduce((total, g) => {
    const n = g.filter((d) => escolhidos.has(d.data)).length;
    return total + (n >= 5 ? e.valor_semana : Math.min(n * e.valor_dia, e.valor_semana));
  }, 0);
}

/* certidão: foto de celular costuma ter vários MB — reduz antes de enviar */
async function prepararArquivo(arquivo) {
  const ler = (blob) => new Promise((ok, falha) => {
    const r = new FileReader();
    r.onload = () => ok(r.result);
    r.onerror = falha;
    r.readAsDataURL(blob);
  });
  if (arquivo.type === "application/pdf") {
    if (arquivo.size > 6 * 1024 * 1024) throw new Error("O PDF é muito grande (máximo 6 MB).");
    return ler(arquivo);
  }
  const imagem = await createImageBitmap(arquivo).catch(() => { throw new Error("Não consegui abrir a imagem. Envie em JPG, PNG ou PDF."); });
  const escala = Math.min(1, 1800 / Math.max(imagem.width, imagem.height));
  const tela = document.createElement("canvas");
  tela.width = Math.round(imagem.width * escala);
  tela.height = Math.round(imagem.height * escala);
  tela.getContext("2d").drawImage(imagem, 0, 0, tela.width, tela.height);
  return tela.toDataURL("image/jpeg", 0.85);
}

const input = "w-full rounded-lg border px-3 py-2 text-sm";
const borda = { borderColor: "#E6E9F2" };

const Campo = ({ label, children }) => (
  <label className="block">
    <span className="mb-1 block text-xs font-semibold" style={{ color: "#5C678A" }}>{label}</span>
    {children}
  </label>
);

const Bloco = ({ titulo, children }) => (
  <section className="rounded-2xl bg-white p-4">
    <h2 className="mb-3 font-bold" style={{ color: NAVY }}>{titulo}</h2>
    {children}
  </section>
);

const VAZIO = {
  crianca_nome: "", crianca_nascimento: "", responsavel_nome: "", responsavel_cpf: "", telefone: "", email: "",
  instagram: "", endereco: "", alergias: "", medicamentos: "", condicao_saude: "", plano_saude: "", cartao_sus: "",
  contato_emergencia: "",
};

export default function Colonia() {
  const [edicao, setEdicao] = useState(undefined); // undefined = carregando
  const [form, setForm] = useState(VAZIO);
  const [escolhidos, setEscolhidos] = useState(new Set());
  const [arquivo, setArquivo] = useState(null);
  const [imagem, setImagem] = useState(null);
  const [aceite, setAceite] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [erro, setErro] = useState(null);
  const [feito, setFeito] = useState(null);

  const carregar = () => apiPublico("GET", "/api/publico/colonia")
    .then((r) => setEdicao(r.edicao)).catch((e) => { setErro(e.message); setEdicao(null); });
  useEffect(() => { carregar(); }, []);

  const set = (campo) => (ev) => setForm((f) => ({ ...f, [campo]: ev.target.value }));
  const campo = (nome, label, extra = {}) => (
    <Campo label={label}><input className={input} style={borda} value={form[nome]} onChange={set(nome)} {...extra} /></Campo>
  );

  const alternar = (datas, marcar) => setEscolhidos((atual) => {
    const novo = new Set(atual);
    for (const d of datas) marcar ? novo.add(d) : novo.delete(d);
    return novo;
  });

  const enviar = async (ev) => {
    ev.preventDefault();
    setErro(null);
    if (!escolhidos.size) { setErro("Escolha pelo menos um dia."); return; }
    if (imagem === null) { setErro("Responda se autoriza o uso de imagem."); return; }
    setEnviando(true);
    try {
      const certidao_base64 = await prepararArquivo(arquivo);
      const r = await apiPublico("POST", "/api/publico/colonia/inscricao", {
        ...form, dias: [...escolhidos], autoriza_imagem: imagem, aceite, certidao_base64,
      });
      setFeito(r);
      window.scrollTo(0, 0);
    } catch (e) {
      setErro(e.message);
      carregar(); // atualiza as vagas
    } finally {
      setEnviando(false);
    }
  };

  const pagina = (filhos) => (
    <div className="min-h-screen px-4 py-6" style={{ background: SAND }}>
      <div className="mx-auto max-w-xl space-y-4">
        <header className="flex items-center gap-3">
          <img src="/logo-leoezinhos.png" alt="Leõezinhos" className="h-14 w-14 object-contain" />
          <div>
            <h1 className="text-xl font-bold" style={{ color: NAVY }}>{edicao?.nome ?? "Colônia de Férias"}</h1>
            {edicao && <p className="text-sm" style={{ color: "#5C678A" }}>{edicao.local} · {edicao.horario}</p>}
          </div>
        </header>
        {filhos}
      </div>
    </div>
  );

  if (edicao === undefined) return pagina(<p className="text-sm" style={{ color: NAVY }}>Carregando…</p>);
  if (!edicao) return pagina(<Bloco titulo="Inscrições">{<p className="text-sm">{erro ?? "As inscrições não estão abertas no momento."}</p>}</Bloco>);
  if (!edicao.aberta) return pagina(<Bloco titulo="Inscrições encerradas"><p className="text-sm">O prazo terminou em {dataBr(edicao.pagar_ate)}.</p></Bloco>);

  if (feito) {
    return pagina(
      <Bloco titulo="Inscrição recebida! 🦁">
        <p className="text-sm" style={{ color: NAVY }}>
          Valor: <b>{brl(feito.valor)}</b>. A vaga só fica garantida com o pagamento até <b>{dataBr(feito.pagar_ate)}</b>.
          Também enviamos o link pelo WhatsApp.
        </p>
        <a href={feito.url} className="mt-4 block rounded-xl py-3 text-center font-bold" style={{ background: LIME, color: NAVY }}>Pagar agora</a>
        <button onClick={() => { setFeito(null); setForm((f) => ({ ...f, crianca_nome: "", crianca_nascimento: "", alergias: "", medicamentos: "", condicao_saude: "", cartao_sus: "" })); setEscolhidos(new Set()); setArquivo(null); setAceite(false); carregar(); }}
          className="mt-3 w-full text-sm font-semibold" style={{ color: NAVY }}>Inscrever outra criança</button>
      </Bloco>
    );
  }

  const grupos = semanas(edicao.dias);
  const total = calcular(escolhidos, grupos, edicao);

  return pagina(
    <form onSubmit={enviar} className="space-y-4">
      <Bloco titulo="Escolha os dias">
        <p className="mb-3 text-sm" style={{ color: "#5C678A" }}>
          {brl(edicao.valor_dia)} por dia · semana inteira {brl(edicao.valor_semana)} · pagamento até {dataBr(edicao.pagar_ate)}
        </p>
        <div className="space-y-2">
          {grupos.map((g, i) => {
            const datas = g.map((d) => d.data);
            const cheia = g.some((d) => d.vagas === 0);
            const marcada = datas.every((d) => escolhidos.has(d));
            return (
              <label key={datas[0]} className="flex items-center gap-3 rounded-xl border px-3 py-2 text-sm" style={borda}>
                <input type="checkbox" checked={marcada} disabled={cheia && !marcada} onChange={(e) => alternar(datas, e.target.checked)} />
                <span style={{ color: NAVY }}><b>{ORDINAL[i] ?? i + 1} semana inteira</b> — de {diaMes(datas[0])} a {diaMes(datas[datas.length - 1])}{cheia ? " (há dia lotado)" : ""}</span>
              </label>
            );
          })}
        </div>
        <p className="mb-2 mt-4 text-xs font-semibold" style={{ color: "#5C678A" }}>Ou marque os dias um a um</p>
        {grupos.map((g) => (
          <div key={g[0].data} className="mb-2 grid grid-cols-5 gap-1">
            {g.map((d) => {
              const on = escolhidos.has(d.data);
              return (
                <button type="button" key={d.data} disabled={d.vagas === 0 && !on} onClick={() => alternar([d.data], !on)}
                  className="rounded-lg py-2 text-xs font-semibold disabled:opacity-40"
                  style={on ? { background: NAVY, color: "#fff" } : { background: SAND, color: NAVY }}>
                  {nomeDia(d.data)}<br />{diaMes(d.data)}{d.vagas === 0 ? <><br />lotado</> : null}
                </button>
              );
            })}
          </div>
        ))}
        <p className="mt-3 text-right text-lg font-bold" style={{ color: NAVY }}>{escolhidos.size} dia(s) · {brl(total)}</p>
      </Bloco>

      <Bloco titulo="Criança">
        <div className="grid gap-3 sm:grid-cols-2">
          {campo("crianca_nome", "Nome completo *", { required: true })}
          {campo("crianca_nascimento", "Data de nascimento *", { required: true, type: "date" })}
        </div>
        <div className="mt-3">
          <Campo label="Foto ou PDF da certidão de nascimento *">
            <input required type="file" accept="image/*,application/pdf" onChange={(e) => setArquivo(e.target.files?.[0] ?? null)} className="text-sm" />
          </Campo>
        </div>
      </Bloco>

      <Bloco titulo="Responsável">
        <div className="grid gap-3 sm:grid-cols-2">
          {campo("responsavel_nome", "Nome completo *", { required: true })}
          {campo("responsavel_cpf", "CPF *", { required: true, inputMode: "numeric" })}
          {campo("telefone", "Celular (WhatsApp) com DDD *", { required: true, type: "tel" })}
          {campo("email", "E-mail", { type: "email" })}
          {campo("instagram", "Instagram")}
          {campo("endereco", "Endereço *", { required: true })}
        </div>
      </Bloco>

      <Bloco titulo="Saúde e emergência">
        <div className="grid gap-3 sm:grid-cols-2">
          {campo("alergias", "Alergias (se não tiver, deixe em branco)")}
          {campo("medicamentos", "Medicamentos em uso")}
          {campo("condicao_saude", "Alguma condição de saúde ou cuidado especial")}
          {campo("plano_saude", "Plano de saúde")}
          {campo("cartao_sus", "Cartão SUS")}
          {campo("contato_emergencia", "Contato de emergência (nome e telefone) *", { required: true })}
        </div>
      </Bloco>

      <Bloco titulo="Autorizações">
        <p className="mb-2 text-sm" style={{ color: NAVY }}>Autoriza o uso de fotos e vídeos da criança nas redes e materiais dos Leõezinhos? *</p>
        <div className="flex gap-4 text-sm" style={{ color: NAVY }}>
          <label className="flex items-center gap-2"><input type="radio" name="imagem" checked={imagem === true} onChange={() => setImagem(true)} /> Autorizo</label>
          <label className="flex items-center gap-2"><input type="radio" name="imagem" checked={imagem === false} onChange={() => setImagem(false)} /> Não autorizo</label>
        </div>
        <p className="mt-4 rounded-xl p-3 text-xs" style={{ background: SAND, color: NAVY }}>{edicao.aceite}</p>
        <label className="mt-2 flex items-center gap-2 text-sm font-semibold" style={{ color: NAVY }}>
          <input required type="checkbox" checked={aceite} onChange={(e) => setAceite(e.target.checked)} /> Li e aceito *
        </label>
      </Bloco>

      {erro && <p className="rounded-xl bg-white p-3 text-sm font-semibold" style={{ color: CLAY }}>{erro}</p>}
      <button type="submit" disabled={enviando} className="w-full rounded-xl py-3 font-bold disabled:opacity-50" style={{ background: LIME, color: NAVY }}>
        {enviando ? "Enviando…" : `Inscrever e pagar ${brl(total)}`}
      </button>
    </form>
  );
}
