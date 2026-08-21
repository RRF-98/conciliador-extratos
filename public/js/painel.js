import { avisar, chamar, comBotaoOcupado, limparAviso, mensagemDeErro } from "./api.js";

const aviso = document.getElementById("aviso");
const corpoTabela = document.getElementById("corpoTabela");
const tabela = document.getElementById("tabela");
const vazio = document.getElementById("vazio");

/** Rotulos amigaveis para o enum de status que vem do banco. */
const STATUS = {
  RASCUNHO: "rascunho",
  PROCESSANDO: "processando",
  CONCLUIDA: "concluida",
  FALHA: "falha",
};

function celula(texto) {
  const td = document.createElement("td");
  // textContent, nunca innerHTML: nome de conciliacao e texto do usuario.
  td.textContent = texto;
  return td;
}

function abrir(id) {
  globalThis.location.href = `/conciliacao.html?id=${encodeURIComponent(id)}`;
}

function desenharLista(conciliacoes) {
  corpoTabela.replaceChildren();

  if (conciliacoes.length === 0) {
    vazio.classList.remove("oculto");
    tabela.classList.add("oculto");
    return;
  }

  vazio.classList.add("oculto");
  tabela.classList.remove("oculto");

  for (const item of conciliacoes) {
    const linha = document.createElement("tr");

    linha.append(
      celula(item.nome),
      celula(STATUS[item.status] ?? item.status),
      celula(String(item._count.lancamentos)),
      celula(String(item._count.matches)),
      celula(new Date(item.criadoEm).toLocaleString("pt-BR")),
    );

    const acao = document.createElement("td");
    const botao = document.createElement("button");
    botao.type = "button";
    botao.className = "secundario";
    botao.textContent = "Abrir";
    botao.addEventListener("click", () => abrir(item.id));
    acao.append(botao);
    linha.append(acao);

    corpoTabela.append(linha);
  }
}

async function carregar() {
  const { status, ok, dados } = await chamar("/api/conciliacoes");

  // 401 = sem sessao; 403 = sessao parcial, o 2FA nao foi concluido. Quem
  // autoriza e o servidor - aqui so se obedece.
  if (status === 401) {
    globalThis.location.href = "/";
    return;
  }

  if (status === 403) {
    globalThis.location.href = "/dois-fatores.html";
    return;
  }

  if (!ok) {
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  desenharLista(dados.conciliacoes);
}

document.getElementById("sair").addEventListener("click", async () => {
  await chamar("/auth/logout", { metodo: "POST" });
  globalThis.location.href = "/";
});

document.getElementById("formularioNova").addEventListener("submit", async (evento) => {
  evento.preventDefault();
  limparAviso(aviso);

  const corpo = {
    nome: document.getElementById("nome").value,
    toleranciaDias: document.getElementById("toleranciaDias").value,
    toleranciaValor: document.getElementById("toleranciaValor").value,
    scoreMinimoFuzzy: document.getElementById("scoreMinimoFuzzy").value,
  };

  const { ok, dados } = await comBotaoOcupado(document.getElementById("criar"), () =>
    chamar("/api/conciliacoes", { metodo: "POST", corpo }),
  );

  if (!ok) {
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  abrir(dados.id);
});

const identidade = await chamar("/auth/eu");

if (identidade.ok) {
  document.getElementById("saudacao").textContent = `Ola, ${identidade.dados.nome}`;
  document.getElementById("identidade").textContent =
    `${identidade.dados.email} - usuario ${identidade.dados.usuario} - ` +
    `2FA ${identidade.dados.totpAtivo ? "ativo" : "inativo"}`;
}

await carregar();
