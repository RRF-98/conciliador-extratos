/**
 * Teste de integracao do fluxo de conciliacao, pelo HTTP.
 *
 * Cobre o caminho completo (criar -> subir dois arquivos -> processar ->
 * relatorio -> exportar -> comparar) e, principalmente, o que NAO pode
 * acontecer: outro usuario ler a conciliacao alheia, binario passar por
 * extrato, export sair antes do processamento e descricao com formula chegar
 * viva na planilha exportada.
 *
 * Exige Postgres no ar e migrations aplicadas.
 */
import { randomUUID } from "node:crypto";

import ExcelJS from "exceljs";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env["MAIL_DRIVER"] = "log";
process.env["RATE_LIMIT_AUTH_MAX"] = "500";
process.env["RATE_LIMIT_GLOBAL_MAX"] = "5000";

const { hashDeSenha } = await import("../crypto/senha.js");
const { desconectarPrisma, getPrisma } = await import("../db/prisma.js");
const { criarServidor } = await import("../http/servidor.js");
const { criarSessao, NOME_COOKIE } = await import("../auth/sessao.js");

const prisma = getPrisma();

const sufixo = randomUUID().replace(/-/g, "").slice(0, 12);
const EMAIL_DONO = `dono-${sufixo}@exemplo.test`;
const EMAIL_INTRUSO = `intruso-${sufixo}@exemplo.test`;

const CSV_BANCO = `Data;Historico;Documento;Valor
10/02/2026;PAGAMENTO FORNECEDOR ACME;000123;-1.250,90
12/02/2026;RECEBIMENTO CLIENTE BETA;000124;3.400,00
15/02/2026;TARIFA MENSAL;000125;-49,90
20/02/2026;COMPRA LOJA XYZ;000126;-900,00
`;

/**
 * Controle proposital: tem a tarifa faltando, um lancamento a mais que o banco
 * nao tem, e a compra da loja dividida em tres parcelas.
 */
const CSV_CONTROLE = `Data,Descricao,Credito,Debito
10/02/2026,Pagamento fornecedor Acme Ltda,,1250.90
12/02/2026,Recebimento cliente Beta,3400.00,
18/02/2026,Nota fiscal ainda nao debitada,,80.00
20/02/2026,Loja XYZ parcela 1,,300.00
21/02/2026,Loja XYZ parcela 2,,300.00
22/02/2026,Loja XYZ parcela 3,,300.00
`;

let app: FastifyInstance;
let cookieDono = "";
let cookieIntruso = "";
let conciliacaoId = "";

/** Corpo multipart montado a mao - evita dependencia so para o teste. */
function corpoMultipart(
  arquivo: { campo: string; nome: string; tipo: string; conteudo: Buffer },
  campos: Record<string, string>,
): { payload: Buffer; headers: Record<string, string> } {
  const limite = `----teste${randomUUID().replace(/-/g, "")}`;
  const partes: Buffer[] = [];

  for (const [nome, valor] of Object.entries(campos)) {
    partes.push(
      Buffer.from(
        `--${limite}\r\nContent-Disposition: form-data; name="${nome}"\r\n\r\n${valor}\r\n`,
        "utf8",
      ),
    );
  }

  partes.push(
    Buffer.from(
      `--${limite}\r\nContent-Disposition: form-data; name="${arquivo.campo}"; ` +
        `filename="${arquivo.nome}"\r\nContent-Type: ${arquivo.tipo}\r\n\r\n`,
      "utf8",
    ),
    arquivo.conteudo,
    Buffer.from(`\r\n--${limite}--\r\n`, "utf8"),
  );

  return {
    payload: Buffer.concat(partes),
    headers: { "content-type": `multipart/form-data; boundary=${limite}` },
  };
}

async function contaComSessao(email: string): Promise<string> {
  const usuario = await prisma.user.create({
    data: {
      email,
      usuario: email.split("@")[0] ?? email,
      nome: "Conta de Teste",
      senhaHash: await hashDeSenha("Conciliador#2026!"),
      emailVerificado: true,
      totpAtivo: true,
    },
    select: { id: true },
  });

  // Sessao completa criada direto: o fluxo de 2FA ja tem teste proprio em
  // auth.test.ts, e repeti-lo aqui so tornaria este arquivo fragil.
  const sessao = await criarSessao(usuario.id, { parcial: false });

  return `${NOME_COOKIE}=${app.signCookie(sessao.token)}`;
}

async function enviarArquivo(
  cookie: string,
  id: string,
  origem: "BANCO" | "CONTROLE",
  nome: string,
  conteudo: Buffer,
) {
  const { payload, headers } = corpoMultipart(
    { campo: "arquivo", nome, tipo: "text/csv", conteudo },
    { origem },
  );

  return app.inject({
    method: "POST",
    url: `/api/conciliacoes/${id}/arquivos`,
    headers: { ...headers, cookie },
    payload,
  });
}

beforeAll(async () => {
  app = await criarServidor();
  await app.ready();

  cookieDono = await contaComSessao(EMAIL_DONO);
  cookieIntruso = await contaComSessao(EMAIL_INTRUSO);
});

afterAll(async () => {
  await app.close();
  await prisma.user.deleteMany({ where: { email: { in: [EMAIL_DONO, EMAIL_INTRUSO] } } });
  await desconectarPrisma();
});

describe("controle de acesso", () => {
  it("recusa as rotas sem sessao", async () => {
    const semSessao = await app.inject({ method: "GET", url: "/api/conciliacoes" });

    expect(semSessao.statusCode).toBe(401);
  });

  it("cria a conciliacao do dono", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/api/conciliacoes",
      headers: { cookie: cookieDono },
      payload: { nome: "Fevereiro 2026", toleranciaDias: 3 },
    });

    expect(resposta.statusCode).toBe(201);
    conciliacaoId = resposta.json().id;
    expect(conciliacaoId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("IDOR: outro usuario autenticado nao enxerga a conciliacao alheia", async () => {
    const resposta = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${conciliacaoId}`,
      headers: { cookie: cookieIntruso },
    });

    // 404 e nao 403: confirmar a existencia do id ja seria vazamento.
    expect(resposta.statusCode).toBe(404);
  });

  it("IDOR: outro usuario nao consegue subir arquivo na conciliacao alheia", async () => {
    const resposta = await enviarArquivo(
      cookieIntruso,
      conciliacaoId,
      "BANCO",
      "extrato.csv",
      Buffer.from(CSV_BANCO, "utf8"),
    );

    expect(resposta.statusCode).toBe(404);
  });

  it("a listagem de cada um mostra so o que e dele", async () => {
    const doIntruso = await app.inject({
      method: "GET",
      url: "/api/conciliacoes",
      headers: { cookie: cookieIntruso },
    });

    expect(doIntruso.json().conciliacoes).toHaveLength(0);
  });
});

describe("upload", () => {
  it("recusa binario disfarcado de CSV", async () => {
    const binario = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00]);
    const resposta = await enviarArquivo(cookieDono, conciliacaoId, "BANCO", "extrato.csv", binario);

    expect(resposta.statusCode).toBe(400);
    expect(resposta.json().erro).toMatch(/formato nao reconhecido/);
  });

  it("recusa arquivo sem o campo origem", async () => {
    const { payload, headers } = corpoMultipart(
      {
        campo: "arquivo",
        nome: "extrato.csv",
        tipo: "text/csv",
        conteudo: Buffer.from(CSV_BANCO, "utf8"),
      },
      {},
    );

    const resposta = await app.inject({
      method: "POST",
      url: `/api/conciliacoes/${conciliacaoId}/arquivos`,
      headers: { ...headers, cookie: cookieDono },
      payload,
    });

    expect(resposta.statusCode).toBe(400);
  });

  it("importa o extrato do banco", async () => {
    const resposta = await enviarArquivo(
      cookieDono,
      conciliacaoId,
      "BANCO",
      "extrato.csv",
      Buffer.from(CSV_BANCO, "utf8"),
    );

    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toMatchObject({ formato: "CSV", importados: 4 });
  });

  it("nao processa com apenas uma das origens", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: `/api/conciliacoes/${conciliacaoId}/processar`,
      headers: { cookie: cookieDono },
    });

    expect(resposta.statusCode).toBe(409);
  });

  it("importa a planilha de controle", async () => {
    const resposta = await enviarArquivo(
      cookieDono,
      conciliacaoId,
      "CONTROLE",
      "controle.csv",
      Buffer.from(CSV_CONTROLE, "utf8"),
    );

    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toMatchObject({ importados: 6 });
  });
});

describe("processamento e relatorio", () => {
  it("concilia e aponta exatamente as divergencias esperadas", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: `/api/conciliacoes/${conciliacaoId}/processar`,
      headers: { cookie: cookieDono },
    });

    expect(resposta.statusCode).toBe(200);

    const relatorio = resposta.json();

    expect(relatorio.status).toBe("CONCLUIDA");
    expect(relatorio.totais.lancamentosBanco).toBe(4);
    expect(relatorio.totais.lancamentosControle).toBe(6);

    // Fornecedor e cliente casam direto; a compra da loja casa como parcelado.
    expect(relatorio.porTipo.EXATO + relatorio.porTipo.TOLERANCIA).toBe(2);
    expect(relatorio.porTipo.PARCELADO).toBe(1);

    // A tarifa esta so no banco; a nota fiscal esta so no controle.
    expect(relatorio.somenteBanco).toHaveLength(1);
    expect(relatorio.somenteBanco[0].descricao).toContain("TARIFA");
    expect(relatorio.somenteControle).toHaveLength(1);
    expect(relatorio.somenteControle[0].descricao).toContain("Nota fiscal");

    expect(relatorio.totais.valorSomenteBanco).toBe("-49.90");
    expect(relatorio.totais.valorSomenteControle).toBe("-80.00");
    expect(relatorio.totais.diferencaLiquida).toBe("30.10");
  });

  it("reimportar invalida o resultado anterior", async () => {
    await enviarArquivo(
      cookieDono,
      conciliacaoId,
      "BANCO",
      "extrato.csv",
      Buffer.from(CSV_BANCO, "utf8"),
    );

    const relatorio = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${conciliacaoId}`,
      headers: { cookie: cookieDono },
    });

    // Relatorio velho com lancamento novo seria mentira apresentada como fato.
    expect(relatorio.json().status).toBe("RASCUNHO");
    expect(relatorio.json().totais.conciliados).toBe(0);

    // Reprocessa para os testes seguintes trabalharem com dado concluido.
    const reprocesso = await app.inject({
      method: "POST",
      url: `/api/conciliacoes/${conciliacaoId}/processar`,
      headers: { cookie: cookieDono },
    });

    expect(reprocesso.statusCode).toBe(200);
  });
});

describe("export", () => {
  it("gera XLSX com as abas do relatorio", async () => {
    const resposta = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${conciliacaoId}/export.xlsx`,
      headers: { cookie: cookieDono },
    });

    expect(resposta.statusCode).toBe(200);
    expect(resposta.headers["content-disposition"]).toContain("attachment");

    const pasta = new ExcelJS.Workbook();
    await pasta.xlsx.load(resposta.rawPayload as never);

    expect(pasta.worksheets.map((aba) => aba.name)).toEqual([
      "Resumo",
      "Conciliados",
      "So no banco",
      "So no controle",
      "Duplicados",
    ]);
  });

  it("neutraliza formula na descricao exportada", async () => {
    const perigosa = await app.inject({
      method: "POST",
      url: "/api/conciliacoes",
      headers: { cookie: cookieDono },
      payload: { nome: "Com formula" },
    });

    const id = perigosa.json().id;
    const csvComFormula = `Data;Historico;Valor
10/02/2026;=HYPERLINK("http://ataque/","clique");-10,00
`;

    await enviarArquivo(cookieDono, id, "BANCO", "extrato.csv", Buffer.from(csvComFormula, "utf8"));
    await enviarArquivo(
      cookieDono,
      id,
      "CONTROLE",
      "controle.csv",
      Buffer.from("Data;Historico;Valor\n11/02/2026;Outro lancamento;-99,00\n", "utf8"),
    );

    await app.inject({
      method: "POST",
      url: `/api/conciliacoes/${id}/processar`,
      headers: { cookie: cookieDono },
    });

    const resposta = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${id}/export.xlsx`,
      headers: { cookie: cookieDono },
    });

    const pasta = new ExcelJS.Workbook();
    await pasta.xlsx.load(resposta.rawPayload as never);

    const aba = pasta.getWorksheet("So no banco");
    const celula = aba?.getCell(2, 3);

    // Apostrofo na frente: a celula e TEXTO, nao formula que o Excel executa.
    // (As aspas internas somem no parse do CSV - aspas ali sao sintaxe de CSV,
    // nao conteudo. O que importa e o que a celula virou na planilha.)
    expect(String(celula?.value).startsWith("'=")).toBe(true);
    expect(String(celula?.value)).toContain("HYPERLINK");
    expect(celula?.formula).toBeUndefined();
  });

  it("gera PDF", async () => {
    const resposta = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${conciliacaoId}/export.pdf`,
      headers: { cookie: cookieDono },
    });

    expect(resposta.statusCode).toBe(200);
    expect(resposta.headers["content-type"]).toBe("application/pdf");
    expect(resposta.rawPayload.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  });

  it("recusa export de conciliacao nao processada", async () => {
    const nova = await app.inject({
      method: "POST",
      url: "/api/conciliacoes",
      headers: { cookie: cookieDono },
      payload: { nome: "Ainda em rascunho" },
    });

    const resposta = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${nova.json().id}/export.pdf`,
      headers: { cookie: cookieDono },
    });

    expect(resposta.statusCode).toBe(409);
  });

  it("IDOR: intruso nao baixa export alheio", async () => {
    const resposta = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${conciliacaoId}/export.xlsx`,
      headers: { cookie: cookieIntruso },
    });

    expect(resposta.statusCode).toBe(404);
  });
});

describe("comparacao com o historico", () => {
  it("compara com a conciliacao concluida anterior do mesmo usuario", async () => {
    const resposta = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${conciliacaoId}/comparar`,
      headers: { cookie: cookieDono },
    });

    expect(resposta.statusCode).toBe(200);

    const comparacao = resposta.json();

    // A primeira conciliacao do usuario nao tem anterior; a de formula foi
    // criada depois, entao para ESTA a resposta e "sem anterior".
    expect(comparacao.atual.id).toBe(conciliacaoId);
    expect(comparacao.anterior).toBeNull();
  });

  it("a conciliacao mais nova enxerga a anterior e mostra a variacao", async () => {
    const lista = await app.inject({
      method: "GET",
      url: "/api/conciliacoes",
      headers: { cookie: cookieDono },
    });

    const maisNova = lista
      .json()
      .conciliacoes.find(
        (item: { id: string; status: string }) =>
          item.status === "CONCLUIDA" && item.id !== conciliacaoId,
      );

    expect(maisNova).toBeDefined();

    const resposta = await app.inject({
      method: "GET",
      url: `/api/conciliacoes/${maisNova.id}/comparar`,
      headers: { cookie: cookieDono },
    });

    expect(resposta.json().anterior.id).toBe(conciliacaoId);
    expect(resposta.json().variacao.somenteBanco).toMatchObject({ anterior: 1 });
  });
});
