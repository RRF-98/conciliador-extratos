/**
 * Rotas de conciliacao.
 *
 * Todas exigem sessao COMPLETA (pos-2FA) e todas passam o `userId` da sessao
 * para o servico - nunca um id vindo do corpo ou da query. Id de dono que chega
 * pela requisicao e IDOR esperando acontecer.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { registrarAuditoria } from "../audit/log.js";
import { env } from "../config/env.js";
import { exigirSessaoCompleta, sessaoDe } from "../auth/guardas.js";
import { gerarPdf } from "../export/pdf.js";
import { gerarXlsx } from "../export/xlsx.js";
import { ErroDeArquivo } from "../parsers/tipos.js";
import { formatosSuportados } from "../parsers/registro.js";
import {
  ErroDeConciliacao,
  compararComAnterior,
  criarConciliacao,
  importarArquivo,
  listarConciliacoes,
  montarRelatorio,
  processarConciliacao,
} from "./servico.js";

/** Nome de arquivo aceito. Sem separador de caminho: barra a path traversal. */
const NOME_ARQUIVO = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\:*?"<>|]+$/, "nome de arquivo invalido");

const schemaCriar = z.object({
  nome: z.string().trim().min(1).max(160),
  toleranciaDias: z.coerce.number().int().min(0).max(30).optional(),
  toleranciaValor: z
    .string()
    .regex(/^\d+(\.\d{1,2})?$/, "use formato 0.00")
    .optional(),
  scoreMinimoFuzzy: z.coerce.number().min(0.5).max(1).optional(),
});

const schemaId = z.object({ id: z.string().uuid() });

const schemaOrigem = z.object({ origem: z.enum(["BANCO", "CONTROLE"]) });

function origemDe(requisicao: FastifyRequest) {
  return { ip: requisicao.ip, userAgent: requisicao.headers["user-agent"] };
}

/**
 * Traduz erro de dominio em resposta.
 *
 * `ErroDeArquivo` e `ErroDeConciliacao` carregam mensagem escrita para o
 * usuario ("nao encontrei a coluna de data"), entao podem sair na resposta.
 * Qualquer outro erro sobe para o handler global, que responde generico - e a
 * fronteira entre "o seu arquivo tem um problema" e "o nosso sistema falhou".
 */
async function responderErro(erro: unknown, resposta: FastifyReply): Promise<void> {
  if (erro instanceof ErroDeConciliacao) {
    await resposta.status(erro.status).send({ erro: erro.message });
    return;
  }

  if (erro instanceof ErroDeArquivo) {
    await resposta.status(400).send({ erro: erro.message });
    return;
  }

  throw erro;
}

/**
 * Le o id da URL. Responde 400 e devolve `undefined` quando nao e UUID - id
 * malformado nao pode chegar ate a query.
 */
async function lerId(
  requisicao: FastifyRequest,
  resposta: FastifyReply,
): Promise<string | undefined> {
  const parametros = schemaId.safeParse(requisicao.params);

  if (!parametros.success) {
    await resposta.status(400).send({ erro: "id invalido" });
    return undefined;
  }

  return parametros.data.id;
}

export async function rotasDeConciliacao(app: FastifyInstance): Promise<void> {
  const configuracao = env();
  const guardas = { preHandler: exigirSessaoCompleta };

  /**
   * Gerar XLSX e PDF custa CPU e memoria proporcionais ao relatorio. Sem limite
   * proprio, um laco de download vira negacao de servico barata - o limite
   * global de 300/janela e generoso demais para uma rota cara.
   */
  const guardasExport = {
    preHandler: exigirSessaoCompleta,
    config: {
      rateLimit: {
        max: 30,
        timeWindow: configuracao.RATE_LIMIT_JANELA_MINUTOS * 60_000,
      },
    },
  };

  app.get("/api/formatos", guardas, async () => ({ formatos: formatosSuportados() }));

  app.post("/api/conciliacoes", guardas, async (requisicao, resposta) => {
    const dados = schemaCriar.safeParse(requisicao.body);

    if (!dados.success) {
      await resposta.status(400).send({
        erro: "dados invalidos",
        campos: dados.error.issues.map((problema) => ({
          campo: problema.path.join("."),
          motivo: problema.message,
        })),
      });
      return;
    }

    const { usuario } = sessaoDe(requisicao);
    const criada = await criarConciliacao(usuario.id, dados.data, origemDe(requisicao));

    await resposta.status(201).send(criada);
  });

  app.get("/api/conciliacoes", guardas, async (requisicao) => {
    const { usuario } = sessaoDe(requisicao);

    return { conciliacoes: await listarConciliacoes(usuario.id) };
  });

  app.post("/api/conciliacoes/:id/arquivos", guardas, async (requisicao, resposta) => {
    const id = await lerId(requisicao, resposta);
    if (id === undefined) return;

    const { usuario } = sessaoDe(requisicao);

    // `file()` ja aplica o teto de bytes configurado no plugin de multipart.
    const arquivo = await requisicao.file();

    if (arquivo === undefined) {
      await resposta.status(400).send({ erro: "envie um arquivo no campo 'arquivo'" });
      return;
    }

    const origemCampo = schemaOrigem.safeParse({
      origem: (arquivo.fields["origem"] as { value?: string } | undefined)?.value,
    });

    if (!origemCampo.success) {
      await resposta.status(400).send({ erro: "campo 'origem' deve ser BANCO ou CONTROLE" });
      return;
    }

    const nome = NOME_ARQUIVO.safeParse(arquivo.filename);
    if (!nome.success) {
      await resposta.status(400).send({ erro: "nome de arquivo invalido" });
      return;
    }

    const conteudo = await arquivo.toBuffer();

    // `truncated` fica true quando o multipart cortou no limite. Processar o
    // pedaco produziria conciliacao baseada em meio extrato, sem ninguem notar.
    if (arquivo.file.truncated) {
      await resposta.status(413).send({
        erro: `arquivo maior que o limite de ${configuracao.UPLOAD_MAX_BYTES} bytes`,
      });
      return;
    }

    try {
      const resultado = await importarArquivo(
        usuario.id,
        id,
        origemCampo.data.origem,
        nome.data,
        conteudo,
        origemDe(requisicao),
      );

      await resposta.send(resultado);
    } catch (erro: unknown) {
      await responderErro(erro, resposta);
    }
  });

  app.post("/api/conciliacoes/:id/processar", guardas, async (requisicao, resposta) => {
    const id = await lerId(requisicao, resposta);
    if (id === undefined) return;

    const { usuario } = sessaoDe(requisicao);

    try {
      await processarConciliacao(usuario.id, id, origemDe(requisicao));
      await resposta.send(await montarRelatorio(usuario.id, id));
    } catch (erro: unknown) {
      await responderErro(erro, resposta);
    }
  });

  app.get("/api/conciliacoes/:id", guardas, async (requisicao, resposta) => {
    const id = await lerId(requisicao, resposta);
    if (id === undefined) return;

    const { usuario } = sessaoDe(requisicao);

    try {
      await resposta.send(await montarRelatorio(usuario.id, id));
    } catch (erro: unknown) {
      await responderErro(erro, resposta);
    }
  });

  app.get("/api/conciliacoes/:id/comparar", guardas, async (requisicao, resposta) => {
    const id = await lerId(requisicao, resposta);
    if (id === undefined) return;

    const { usuario } = sessaoDe(requisicao);

    try {
      await resposta.send(await compararComAnterior(usuario.id, id));
    } catch (erro: unknown) {
      await responderErro(erro, resposta);
    }
  });

  /** Nome de download seguro: sem acento, sem espaco, sem separador de caminho. */
  function nomeDeDownload(nome: string, extensao: string): string {
    const limpo = nome
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60);

    return `${limpo === "" ? "conciliacao" : limpo}.${extensao}`;
  }

  for (const formato of ["xlsx", "pdf"] as const) {
    app.get(`/api/conciliacoes/:id/export.${formato}`, guardasExport, async (requisicao, resposta) => {
      const id = await lerId(requisicao, resposta);
      if (id === undefined) return;

      const { usuario } = sessaoDe(requisicao);

      try {
        const relatorio = await montarRelatorio(usuario.id, id);

        if (relatorio.status !== "CONCLUIDA") {
          await resposta.status(409).send({ erro: "processe a conciliacao antes de exportar" });
          return;
        }

        const arquivo =
          formato === "xlsx" ? await gerarXlsx(relatorio) : await gerarPdf(relatorio);

        await registrarAuditoria({
          acao: "EXPORT_GERADO",
          userId: usuario.id,
          ip: requisicao.ip,
          userAgent: requisicao.headers["user-agent"],
          metadata: { conciliacaoId: relatorio.id, formato, bytes: arquivo.length },
        });

        await resposta
          .header(
            "content-type",
            formato === "xlsx"
              ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              : "application/pdf",
          )
          // `attachment` importa: sem isso o navegador poderia renderizar o
          // arquivo na propria origem da aplicacao.
          .header(
            "content-disposition",
            `attachment; filename="${nomeDeDownload(relatorio.nome, formato)}"`,
          )
          .send(arquivo);
      } catch (erro: unknown) {
        await responderErro(erro, resposta);
      }
    });
  }
}
