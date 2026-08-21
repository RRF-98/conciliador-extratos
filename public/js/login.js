import { avisar, chamar, comBotaoOcupado, limparAviso, mensagemDeErro } from "./api.js";

const formulario = document.getElementById("formulario");
const aviso = document.getElementById("aviso");
const botaoEntrar = document.getElementById("entrar");

document.getElementById("cadastrar").addEventListener("click", () => {
  globalThis.location.href = "/cadastro.html";
});

formulario.addEventListener("submit", async (evento) => {
  evento.preventDefault();
  limparAviso(aviso);

  const corpo = {
    identificador: document.getElementById("identificador").value,
    senha: document.getElementById("senha").value,
  };

  const { ok, dados } = await comBotaoOcupado(botaoEntrar, () =>
    chamar("/auth/login", { metodo: "POST", corpo }),
  );

  if (!ok) {
    // Mesma mensagem para senha errada e conta inexistente - quem decide o
    // texto e o servidor, e ele responde igual nos dois casos de proposito.
    avisar(aviso, mensagemDeErro(dados));
    return;
  }

  // Os dois caminhos vao para a mesma tela; ela descobre sozinha se e
  // configuracao inicial ou verificacao, chamando o setup.
  globalThis.location.href = "/dois-fatores.html";
});
