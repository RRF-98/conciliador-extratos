/**
 * Cliente HTTP do front.
 *
 * Duas regras que o resto das telas herda daqui:
 *
 *  - `credentials: "same-origin"`: o cookie de sessao e httpOnly e SameSite=Strict,
 *    entao o JavaScript nao le nem escreve o token - so o navegador o anexa.
 *    Nada de sessao em localStorage.
 *  - A mensagem exibida vem SEMPRE do campo `erro` da resposta. O servidor ja
 *    devolve texto generico de proposito; o front nao inventa detalhe nem
 *    interpreta status para "ajudar" o usuario a descobrir se a conta existe.
 */

export async function chamar(caminho, opcoes = {}) {
  const resposta = await fetch(caminho, {
    method: opcoes.metodo ?? "GET",
    credentials: "same-origin",
    headers: opcoes.corpo === undefined ? {} : { "content-type": "application/json" },
    ...(opcoes.corpo === undefined ? {} : { body: JSON.stringify(opcoes.corpo) }),
  });

  let dados = {};

  try {
    dados = await resposta.json();
  } catch {
    // 204 e respostas vazias caem aqui - nao e erro.
    dados = {};
  }

  return { status: resposta.status, ok: resposta.ok, dados };
}

/** Texto de erro pronto para exibir, incluindo a lista de campos invalidos. */
export function mensagemDeErro(dados) {
  if (Array.isArray(dados.campos) && dados.campos.length > 0) {
    return dados.campos.map((campo) => `${campo.campo}: ${campo.motivo}`).join("\n");
  }

  return dados.erro ?? "falha inesperada";
}

export function avisar(elemento, texto, tipo = "erro") {
  elemento.textContent = texto;
  elemento.className = `aviso ${tipo}`;
}

export function limparAviso(elemento) {
  elemento.textContent = "";
  elemento.className = "aviso";
}

/** Bloqueia o botao enquanto a requisicao corre - evita duplo envio. */
export async function comBotaoOcupado(botao, tarefa) {
  const rotulo = botao.textContent;
  botao.disabled = true;
  botao.textContent = "aguarde...";

  try {
    return await tarefa();
  } finally {
    botao.disabled = false;
    botao.textContent = rotulo;
  }
}
