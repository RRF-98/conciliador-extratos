import { avisar, chamar, comBotaoOcupado, limparAviso, mensagemDeErro } from "./api.js";

const aviso = document.getElementById("aviso");
const resultado = document.getElementById("resultado");

/**
 * O id vem da query string, ou seja, do usuario. Nao ha validacao de dono aqui
 * - e nem poderia haver: quem decide se este id e dele e o servidor, que
 * responde 404 quando nao e. O front so obedece.
 */
const id = new URLSearchParams(globalThis.location.search).get("id") ?? "";

if (id === "") globalThis.location.href = "/painel.html";

function formatarMoeda(decimal) {
  return Number(decimal).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatarData(iso) {
  const [ano, mes, dia] = iso.slice(0, 10).split("-");
  return `${dia}/${mes}/${ano}`;
}

/** Redireciona conforme a resposta do servidor. Retorna true se tratou. */
function tratouSessao(status) {
  if (status === 401) {
    globalThis.location.href = "/";
    return true;
  }

  if (status === 403) {
    globalThis.location.href = "/dois-fatores.html";
    return true;
  }

  if (status === 404) {
    avisar(aviso, "conciliacao nao encontrada");
    return true;
  }

  return false;
}

function celula(texto, classe) {
  const td = document.createElement("td");
  // textContent, sempre: a descricao vem do arquivo enviado, e conteudo de
  // arquivo de terceiro nunca vira marcacao.
  td.textContent = texto;
  if (classe !== undefined) td.className = classe;
  return td;
}

function preencherLancamentos(corpo, linhas) {
  corpo.replaceChildren();

  if (linhas.length === 0) {
    const linha = document.createElement("tr");
    linha.append(celula("Nada nesta categoria.", "apagado"));
    corpo.append(linha);
    return;
  }

  for (const item of linhas) {
    const linha = document.createElement("tr");
    linha.append(
      celula(formatarData(item.data)),
      celula(formatarMoeda(item.valor), "numero"),
      celula(item.descricao),
      celula(item.linhaOrigem === null ? "" : `linha ${item.linhaOrigem}`, "apagado"),
    );
    corpo.append(linha);
  }
}

function preencherConciliados(corpo, matches) {
  corpo.replaceChildren();

  if (matches.length === 0) {
    const linha = document.createElement("tr");
    linha.append(celula("Nenhum casamento encontrado.", "apagado"));
    corpo.append(linha);
    return;
  }

  for (const match of matches) {
    const linha = document.createElement("tr");

    const descreverLado = (linhas) =>
      linhas
        .map((item) => `${formatarData(item.data)} ${formatarMoeda(item.valor)} ${item.descricao}`)
        .join(" + ");

    linha.append(
      celula(match.tipo),
      celula(match.score.toFixed(2), "numero"),
      celula(`${match.difDias}d / ${formatarMoeda(match.difValor)}`, "apagado"),
      celula(descreverLado(match.banco)),
      celula(descreverLado(match.controle)),
    );

    corpo.append(linha);
  }
}

function cartao(rotulo, valor, destaque) {
  const bloco = document.createElement("div");
  bloco.className = destaque === true ? "cartao destaque" : "cartao";

  const titulo = document.createElement("span");
  titulo.className = "cartao-rotulo";
  titulo.textContent = rotulo;

  const numero = document.createElement("strong");
  numero.textContent = valor;

  bloco.append(titulo, numero);
  return bloco;
}

function desenhar(relatorio) {
  document.getElementById("titulo").textContent = relatorio.nome;
  document.getElementById("parametros").textContent =
    `status ${relatorio.status.toLowerCase()} | tolerancia ${relatorio.parametros.toleranciaDias} dia(s) ` +
    `e ${formatarMoeda(relatorio.parametros.toleranciaValor)} | score minimo ${relatorio.parametros.scoreMinimoFuzzy}`;

  if (relatorio.status !== "CONCLUIDA") {
    resultado.classList.add("oculto");
    return;
  }

  const totais = document.getElementById("totais");
  totais.replaceChildren(
    cartao("Lancamentos do banco", String(relatorio.totais.lancamentosBanco)),
    cartao("Lancamentos do controle", String(relatorio.totais.lancamentosControle)),
    cartao("Conciliados", String(relatorio.totais.conciliados)),
    cartao("So no banco", String(relatorio.totais.somenteBanco), relatorio.totais.somenteBanco > 0),
    cartao(
      "So no controle",
      String(relatorio.totais.somenteControle),
      relatorio.totais.somenteControle > 0,
    ),
    cartao("Duplicados", String(relatorio.totais.duplicados), relatorio.totais.duplicados > 0),
    cartao(
      "Diferenca liquida",
      formatarMoeda(relatorio.totais.diferencaLiquida),
      relatorio.totais.diferencaLiquida !== "0.00",
    ),
  );

  document.getElementById("contaBanco").textContent = String(relatorio.somenteBanco.length);
  document.getElementById("contaControle").textContent = String(relatorio.somenteControle.length);
  document.getElementById("contaDuplicados").textContent = String(relatorio.duplicados.length);
  document.getElementById("contaConciliados").textContent = String(relatorio.conciliados.length);

  preencherLancamentos(document.getElementById("listaBanco"), relatorio.somenteBanco);
  preencherLancamentos(document.getElementById("listaControle"), relatorio.somenteControle);
  preencherLancamentos(document.getElementById("listaDuplicados"), relatorio.duplicados);
  preencherConciliados(document.getElementById("listaConciliados"), relatorio.conciliados);

  resultado.classList.remove("oculto");
}

async function carregar() {
  const { status, ok, dados } = await chamar(`/api/conciliacoes/${id}`);

  if (tratouSessao(status)) return;

  if (!ok) {
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  desenhar(dados);
}

async function enviarUm(campo, origem) {
  const arquivo = campo.files?.[0];
  if (arquivo === undefined) return null;

  const corpo = new FormData();
  corpo.append("origem", origem);
  corpo.append("arquivo", arquivo);

  // FormData define o proprio content-type com o boundary - por isso este
  // fetch nao passa pelo helper `chamar`, que cria header de JSON.
  const resposta = await fetch(`/api/conciliacoes/${id}/arquivos`, {
    method: "POST",
    credentials: "same-origin",
    body: corpo,
  });

  const dados = await resposta.json().catch(() => ({}));

  if (!resposta.ok) {
    throw new Error(`${origem}: ${mensagemDeErro(dados)}`);
  }

  return { origem, ...dados };
}

document.getElementById("enviar").addEventListener("click", async () => {
  limparAviso(aviso);
  const listaAvisos = document.getElementById("avisosImportacao");
  listaAvisos.replaceChildren();

  try {
    const enviados = await comBotaoOcupado(document.getElementById("enviar"), async () => [
      await enviarUm(document.getElementById("arquivoBanco"), "BANCO"),
      await enviarUm(document.getElementById("arquivoControle"), "CONTROLE"),
    ]);

    const validos = enviados.filter((item) => item !== null);

    if (validos.length === 0) {
      avisar(aviso, "escolha ao menos um arquivo");
      return;
    }

    for (const enviado of validos) {
      const item = document.createElement("li");
      item.textContent = `${enviado.origem}: ${enviado.importados} lancamento(s) lidos (${enviado.formato})`;
      listaAvisos.append(item);

      for (const texto of enviado.avisos ?? []) {
        const detalhe = document.createElement("li");
        detalhe.className = "apagado";
        detalhe.textContent = texto;
        listaAvisos.append(detalhe);
      }
    }

    avisar(aviso, "Arquivos importados. Agora processe a conciliacao.", "ok");
    await carregar();
  } catch (erro) {
    avisar(aviso, erro instanceof Error ? erro.message : "falha ao enviar");
  }
});

document.getElementById("processar").addEventListener("click", async () => {
  limparAviso(aviso);

  const { status, ok, dados } = await comBotaoOcupado(
    document.getElementById("processar"),
    () => chamar(`/api/conciliacoes/${id}/processar`, { metodo: "POST" }),
  );

  if (tratouSessao(status)) return;

  if (!ok) {
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  desenhar(dados);
  avisar(aviso, "Conciliacao processada.", "ok");
});

for (const [botao, formato] of [
  [document.getElementById("baixarXlsx"), "xlsx"],
  [document.getElementById("baixarPdf"), "pdf"],
]) {
  botao.addEventListener("click", () => {
    // Navegacao direta: o cookie de sessao vai junto e o navegador cuida do
    // download a partir do content-disposition.
    globalThis.location.href = `/api/conciliacoes/${id}/export.${formato}`;
  });
}

document.getElementById("comparar").addEventListener("click", async () => {
  limparAviso(aviso);

  const { status, ok, dados } = await chamar(`/api/conciliacoes/${id}/comparar`);
  if (tratouSessao(status)) return;

  if (!ok) {
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  const bloco = document.getElementById("comparacao");
  bloco.replaceChildren();
  bloco.classList.remove("oculto");

  if (dados.anterior === null) {
    const texto = document.createElement("p");
    texto.className = "ajuda";
    texto.textContent = "Nao ha conciliacao concluida anterior para comparar.";
    bloco.append(texto);
    return;
  }

  const titulo = document.createElement("h3");
  titulo.textContent = `Comparado com: ${dados.anterior.nome}`;
  bloco.append(titulo);

  const tabela = document.createElement("table");
  tabela.className = "tabela";
  const corpo = document.createElement("tbody");

  for (const [campo, valores] of Object.entries(dados.variacao)) {
    const linha = document.createElement("tr");
    const sinal = valores.diferenca > 0 ? "+" : "";

    linha.append(
      celula(campo),
      celula(String(valores.anterior), "numero"),
      celula(String(valores.atual), "numero"),
      celula(`${sinal}${valores.diferenca}`, valores.diferenca === 0 ? "apagado" : "numero"),
    );

    corpo.append(linha);
  }

  tabela.append(corpo);
  bloco.append(tabela);
});

document.getElementById("voltar").addEventListener("click", () => {
  globalThis.location.href = "/painel.html";
});

await carregar();
