import { avisar, chamar, comBotaoOcupado, limparAviso, mensagemDeErro } from "./api.js";

const instrucao = document.getElementById("instrucao");
const configuracao = document.getElementById("configuracao");
const formulario = document.getElementById("formulario");
const campoCodigo = document.getElementById("codigo");
const botaoEnviar = document.getElementById("enviar");
const botaoRecuperacao = document.getElementById("usarRecuperacao");
const secaoRecuperacao = document.getElementById("recuperacao");
const listaCodigos = document.getElementById("listaCodigos");
const aviso = document.getElementById("aviso");

/** "ativar" = primeiro 2FA da conta; "verificar" = login de quem ja tem. */
let modo = "ativar";
/** Enquanto ligado, o campo espera codigo de recuperacao, nao TOTP. */
let usandoRecuperacao = false;

function irParaLogin() {
  globalThis.location.href = "/";
}

async function iniciar() {
  const { status, ok, dados } = await chamar("/auth/2fa/setup", { metodo: "POST" });

  if (status === 401) {
    // Sem sessao parcial nao ha o que configurar - volta para o login.
    irParaLogin();
    return;
  }

  if (status === 409) {
    modo = "verificar";
    instrucao.textContent = "Informe o codigo do seu app autenticador.";
    formulario.classList.remove("oculto");
    botaoRecuperacao.classList.remove("oculto");
    campoCodigo.focus();
    return;
  }

  if (!ok) {
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  modo = "ativar";
  instrucao.textContent = "Cadastre a chave abaixo e confirme com o primeiro codigo.";
  document.getElementById("segredo").textContent = dados.segredoBase32;
  configuracao.classList.remove("oculto");
  formulario.classList.remove("oculto");
  campoCodigo.focus();
}

botaoRecuperacao.addEventListener("click", () => {
  usandoRecuperacao = true;
  instrucao.textContent = "Informe um dos codigos de recuperacao.";
  document.getElementById("rotuloCodigo").textContent = "Codigo de recuperacao";
  campoCodigo.value = "";
  campoCodigo.inputMode = "text";
  botaoRecuperacao.classList.add("oculto");
  campoCodigo.focus();
});

document.getElementById("irAoPainel").addEventListener("click", () => {
  globalThis.location.href = "/painel.html";
});

formulario.addEventListener("submit", async (evento) => {
  evento.preventDefault();
  limparAviso(aviso);

  const codigo = campoCodigo.value;

  const rota = usandoRecuperacao
    ? "/auth/2fa/recuperacao"
    : modo === "ativar"
      ? "/auth/2fa/ativar"
      : "/auth/2fa/verificar";

  const { status, ok, dados } = await comBotaoOcupado(botaoEnviar, () =>
    chamar(rota, { metodo: "POST", corpo: { codigo } }),
  );

  if (status === 401 && dados.erro === "sessao ausente ou invalida") {
    irParaLogin();
    return;
  }

  if (!ok) {
    campoCodigo.value = "";
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  if (Array.isArray(dados.codigosRecuperacao)) {
    // Aparecem uma unica vez: a tela para aqui e obriga o usuario a anotar.
    formulario.classList.add("oculto");
    configuracao.classList.add("oculto");
    instrucao.textContent = "Segundo fator ativado.";

    for (const codigoRecuperacao of dados.codigosRecuperacao) {
      const item = document.createElement("li");
      // textContent, nunca innerHTML: conteudo de resposta nao vira marcacao.
      item.textContent = codigoRecuperacao;
      listaCodigos.append(item);
    }

    secaoRecuperacao.classList.remove("oculto");
    return;
  }

  globalThis.location.href = "/painel.html";
});

await iniciar();
