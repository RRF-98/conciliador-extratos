import { avisar, chamar, comBotaoOcupado, limparAviso, mensagemDeErro } from "./api.js";

const formulario = document.getElementById("formulario");
const aviso = document.getElementById("aviso");
const botaoCriar = document.getElementById("criar");

document.getElementById("voltar").addEventListener("click", () => {
  globalThis.location.href = "/";
});

formulario.addEventListener("submit", async (evento) => {
  evento.preventDefault();
  limparAviso(aviso);

  const corpo = {
    nome: document.getElementById("nome").value,
    usuario: document.getElementById("usuario").value,
    email: document.getElementById("email").value,
    senha: document.getElementById("senha").value,
    confirmacaoSenha: document.getElementById("confirmacao").value,
  };

  const { ok, dados } = await comBotaoOcupado(botaoCriar, () =>
    chamar("/auth/registro", { metodo: "POST", corpo }),
  );

  if (!ok) {
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  // 202 sai igual havendo conta ou nao. O front NAO pode dizer "conta criada":
  // isso reintroduziria, na interface, a enumeracao que a API fechou.
  formulario.reset();
  avisar(
    aviso,
    `${dados.mensagem}\nConfirme pelo link do e-mail e volte para entrar.`,
    "ok",
  );
});
