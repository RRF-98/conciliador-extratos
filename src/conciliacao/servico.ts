/**
 * Regras de conciliacao: importar arquivo, processar, relatar e comparar.
 *
 * Duas invariantes valem em TODA funcao deste arquivo:
 *
 *  1. **Escopo por dono.** Nenhuma query roda sem `userId` no filtro. Receber o
 *     id da conciliacao pela URL e ir buscar sem checar dono e IDOR - o
 *     atacante autenticado leria o extrato de outra empresa trocando um UUID.
 *  2. **Dinheiro em inteiro.** Toda soma acontece em centavos; a saida volta a
 *     string decimal. Nenhum valor passa por `number` com casa decimal.
 */
import { randomUUID } from "node:crypto";

import { registrarAuditoria, type OrigemRequisicao } from "../audit/log.js";
import { env } from "../config/env.js";
import { getPrisma } from "../db/prisma.js";
import { analisarArquivo } from "../parsers/registro.js";
import { hashDeDeduplicacao, normalizarDescricao } from "../parsers/texto.js";
import { ErroDeArquivo, type Origem } from "../parsers/tipos.js";
import { deCentavos, paraCentavos } from "../parsers/valores.js";
import { conciliar, type LancamentoConciliavel, type TipoMatch } from "./matching.js";

/** Erro de regra de negocio. Vira 4xx na rota, com mensagem propria. */
export class ErroDeConciliacao extends Error {
  constructor(
    mensagem: string,
    readonly status = 400,
  ) {
    super(mensagem);
    this.name = "ErroDeConciliacao";
  }
}

export interface OpcoesConciliacao {
  nome: string;
  toleranciaDias?: number | undefined;
  toleranciaValor?: string | undefined;
  scoreMinimoFuzzy?: number | undefined;
}

export interface LinhaRelatorio {
  id: string;
  data: string;
  valor: string;
  descricao: string;
  linhaOrigem: number | null;
}

export interface Relatorio {
  id: string;
  nome: string;
  status: string;
  criadoEm: string;
  processadoEm: string | null;
  parametros: { toleranciaDias: number; toleranciaValor: string; scoreMinimoFuzzy: number };
  totais: {
    lancamentosBanco: number;
    lancamentosControle: number;
    conciliados: number;
    somenteBanco: number;
    somenteControle: number;
    duplicados: number;
    valorSomenteBanco: string;
    valorSomenteControle: string;
    diferencaLiquida: string;
  };
  porTipo: Record<TipoMatch, number>;
  conciliados: Array<{
    tipo: TipoMatch;
    score: number;
    difDias: number;
    difValor: string;
    banco: LinhaRelatorio[];
    controle: LinhaRelatorio[];
  }>;
  somenteBanco: LinhaRelatorio[];
  somenteControle: LinhaRelatorio[];
  duplicados: LinhaRelatorio[];
}

/** Conciliacao do usuario, ou erro. Ponto unico de checagem de dono. */
async function obterDoUsuario(userId: string, conciliacaoId: string) {
  const conciliacao = await getPrisma().conciliacao.findFirst({
    where: { id: conciliacaoId, userId },
  });

  if (conciliacao === null) {
    // 404 e nao 403: confirmar que o id existe, mas e de outro dono, ja e
    // vazamento - o atacante mapearia ids validos por tentativa e erro.
    throw new ErroDeConciliacao("conciliacao nao encontrada", 404);
  }

  return conciliacao;
}

export async function criarConciliacao(
  userId: string,
  opcoes: OpcoesConciliacao,
  origem: OrigemRequisicao,
): Promise<{ id: string }> {
  const criada = await getPrisma().conciliacao.create({
    data: {
      userId,
      nome: opcoes.nome,
      ...(opcoes.toleranciaDias === undefined ? {} : { toleranciaDias: opcoes.toleranciaDias }),
      ...(opcoes.toleranciaValor === undefined ? {} : { toleranciaValor: opcoes.toleranciaValor }),
      ...(opcoes.scoreMinimoFuzzy === undefined
        ? {}
        : { scoreMinimoFuzzy: opcoes.scoreMinimoFuzzy }),
    },
    select: { id: true },
  });

  await registrarAuditoria({
    acao: "CONCILIACAO_CRIADA",
    userId,
    ip: origem.ip,
    userAgent: origem.userAgent,
    metadata: { conciliacaoId: criada.id },
  });

  return criada;
}

export async function listarConciliacoes(userId: string) {
  return getPrisma().conciliacao.findMany({
    where: { userId },
    orderBy: { criadoEm: "desc" },
    take: 50,
    select: {
      id: true,
      nome: true,
      status: true,
      criadoEm: true,
      processadoEm: true,
      _count: { select: { lancamentos: true, matches: true } },
    },
  });
}

export interface ResultadoImportacao {
  formato: string;
  importados: number;
  avisos: string[];
}

/**
 * Le o arquivo e grava os lancamentos.
 *
 * O conteudo do extrato NAO vai para a auditoria - a trilha registra que houve
 * upload, de quem e de que tamanho, nunca o dado financeiro em si.
 */
export async function importarArquivo(
  userId: string,
  conciliacaoId: string,
  origemArquivo: Origem,
  nomeArquivo: string,
  conteudo: Buffer,
  origem: OrigemRequisicao,
): Promise<ResultadoImportacao> {
  const conciliacao = await obterDoUsuario(userId, conciliacaoId);

  if (conciliacao.status === "PROCESSANDO") {
    throw new ErroDeConciliacao("conciliacao em processamento; aguarde", 409);
  }

  const analise = await analisarArquivo(conteudo, nomeArquivo, {
    maxLinhas: env().UPLOAD_MAX_LINHAS,
  });

  const prisma = getPrisma();

  // Reimportar a mesma origem substitui o que havia: somar as duas cargas
  // criaria "duplicata" que o usuario nunca teve no extrato dele.
  await prisma.$transaction(async (tx) => {
    await tx.lancamento.deleteMany({ where: { conciliacaoId, origem: origemArquivo } });

    await tx.lancamento.createMany({
      data: analise.lancamentos.map((lancamento) => {
        const descricaoNormalizada = normalizarDescricao(lancamento.descricao);

        return {
          conciliacaoId,
          origem: origemArquivo,
          data: lancamento.data,
          valor: lancamento.valor,
          descricao: lancamento.descricao,
          descricaoNormalizada,
          hashDedup: hashDeDeduplicacao(
            origemArquivo,
            lancamento.data,
            lancamento.valor,
            descricaoNormalizada,
          ),
          linhaOrigem: lancamento.linhaOrigem ?? null,
          idExterno: lancamento.idExterno ?? null,
        };
      }),
    });

    // Importar de novo invalida o resultado anterior: relatorio velho com
    // lancamento novo seria mentira apresentada como fato.
    await tx.match.deleteMany({ where: { conciliacaoId } });
    await tx.conciliacao.update({
      where: { id: conciliacaoId },
      data: { status: "RASCUNHO", processadoEm: null, erroMensagem: null },
    });
  });

  await registrarAuditoria({
    acao: "UPLOAD_ARQUIVO",
    userId,
    ip: origem.ip,
    userAgent: origem.userAgent,
    metadata: {
      conciliacaoId,
      origem: origemArquivo,
      formato: analise.formato,
      lancamentos: analise.lancamentos.length,
      bytes: conteudo.length,
    },
  });

  return {
    formato: analise.formato,
    importados: analise.lancamentos.length,
    avisos: analise.avisos,
  };
}

/** Roda o motor e persiste o resultado. */
export async function processarConciliacao(
  userId: string,
  conciliacaoId: string,
  origem: OrigemRequisicao,
): Promise<{ matches: number }> {
  const conciliacao = await obterDoUsuario(userId, conciliacaoId);
  const prisma = getPrisma();

  const lancamentos = await prisma.lancamento.findMany({
    where: { conciliacaoId },
    select: {
      id: true,
      origem: true,
      data: true,
      valor: true,
      descricaoNormalizada: true,
      hashDedup: true,
    },
    orderBy: [{ data: "asc" }, { id: "asc" }],
  });

  const temBanco = lancamentos.some((item) => item.origem === "BANCO");
  const temControle = lancamentos.some((item) => item.origem === "CONTROLE");

  if (!temBanco || !temControle) {
    throw new ErroDeConciliacao(
      "importe um arquivo do banco e um do controle antes de processar",
      409,
    );
  }

  const conciliaveis: LancamentoConciliavel[] = lancamentos.map((item) => ({
    id: item.id,
    origem: item.origem,
    data: item.data,
    valor: item.valor.toFixed(2),
    descricaoNormalizada: item.descricaoNormalizada,
    hashDedup: item.hashDedup,
  }));

  try {
    const resultado = conciliar(conciliaveis, {
      toleranciaDias: conciliacao.toleranciaDias,
      toleranciaValorCentavos: paraCentavos(conciliacao.toleranciaValor.toFixed(2)),
      scoreMinimoFuzzy: conciliacao.scoreMinimoFuzzy,
    });

    // Ids gerados aqui para poder gravar tudo em dois `createMany` em vez de um
    // INSERT por match: com centenas de casamentos, o ida e volta por linha
    // estoura o tempo limite da transacao interativa do Prisma.
    const paraGravar = resultado.matches.map((match) => ({
      id: randomUUID(),
      match,
    }));

    await prisma.$transaction(async (tx) => {
      await tx.match.deleteMany({ where: { conciliacaoId } });

      if (paraGravar.length > 0) {
        await tx.match.createMany({
          data: paraGravar.map(({ id, match }) => ({
            id,
            conciliacaoId,
            tipo: match.tipo,
            score: match.score,
            difDias: match.difDias,
            difValor: deCentavos(match.difValorCentavos),
          })),
        });

        await tx.matchItem.createMany({
          data: paraGravar.flatMap(({ id, match }) => [
            ...match.idsBanco.map((lancamentoId) => ({
              matchId: id,
              lancamentoId,
              papel: "BANCO" as const,
            })),
            ...match.idsControle.map((lancamentoId) => ({
              matchId: id,
              lancamentoId,
              papel: "CONTROLE" as const,
            })),
          ]),
        });
      }

      await tx.conciliacao.update({
        where: { id: conciliacaoId },
        data: { status: "CONCLUIDA", processadoEm: new Date(), erroMensagem: null },
      });
    });

    await registrarAuditoria({
      acao: "CONCILIACAO_PROCESSADA",
      userId,
      ip: origem.ip,
      userAgent: origem.userAgent,
      metadata: {
        conciliacaoId,
        matches: resultado.matches.length,
        somenteBanco: resultado.somenteBanco.length,
        somenteControle: resultado.somenteControle.length,
      },
    });

    return { matches: resultado.matches.length };
  } catch (erro: unknown) {
    // O motivo tecnico fica no banco para o dono ver; a rota nao expoe stack.
    const motivo = erro instanceof Error ? erro.message : String(erro);

    await prisma.conciliacao.update({
      where: { id: conciliacaoId },
      data: { status: "FALHA", erroMensagem: motivo.slice(0, 500) },
    });

    throw erro instanceof ErroDeArquivo
      ? new ErroDeConciliacao(motivo, 400)
      : new ErroDeConciliacao("falha ao processar a conciliacao", 500);
  }
}

function paraLinha(lancamento: {
  id: string;
  data: Date;
  valor: { toFixed: (casas: number) => string };
  descricao: string;
  linhaOrigem: number | null;
}): LinhaRelatorio {
  return {
    id: lancamento.id,
    data: lancamento.data.toISOString().slice(0, 10),
    valor: lancamento.valor.toFixed(2),
    descricao: lancamento.descricao,
    linhaOrigem: lancamento.linhaOrigem,
  };
}

/** Relatorio completo, ja no formato que a tela e os exports consomem. */
export async function montarRelatorio(userId: string, conciliacaoId: string): Promise<Relatorio> {
  const conciliacao = await obterDoUsuario(userId, conciliacaoId);
  const prisma = getPrisma();

  const [lancamentos, matches] = await Promise.all([
    prisma.lancamento.findMany({
      where: { conciliacaoId },
      orderBy: [{ data: "asc" }, { id: "asc" }],
      select: {
        id: true,
        origem: true,
        data: true,
        valor: true,
        descricao: true,
        descricaoNormalizada: true,
        hashDedup: true,
        linhaOrigem: true,
      },
    }),
    prisma.match.findMany({
      where: { conciliacaoId },
      orderBy: [{ tipo: "asc" }, { criadoEm: "asc" }],
      select: {
        tipo: true,
        score: true,
        difDias: true,
        difValor: true,
        itens: { select: { papel: true, lancamentoId: true } },
      },
    }),
  ]);

  const porId = new Map(lancamentos.map((item) => [item.id, item]));
  const casados = new Set<string>();

  const conciliados = matches.map((match) => {
    const banco: LinhaRelatorio[] = [];
    const controle: LinhaRelatorio[] = [];

    for (const item of match.itens) {
      const lancamento = porId.get(item.lancamentoId);
      if (lancamento === undefined) continue;

      casados.add(lancamento.id);
      (item.papel === "BANCO" ? banco : controle).push(paraLinha(lancamento));
    }

    return {
      tipo: match.tipo,
      score: match.score,
      difDias: match.difDias,
      difValor: match.difValor.toFixed(2),
      banco,
      controle,
    };
  });

  // Duplicata e recalculada aqui (e nao lida de tabela) porque e uma leitura do
  // dado, nao um fato guardado: o mesmo hash aparecendo duas vezes na origem.
  const vistos = new Set<string>();
  const duplicados: LinhaRelatorio[] = [];

  for (const lancamento of lancamentos) {
    if (vistos.has(lancamento.hashDedup)) {
      duplicados.push(paraLinha(lancamento));
      continue;
    }

    vistos.add(lancamento.hashDedup);
  }

  const idsDuplicados = new Set(duplicados.map((item) => item.id));

  const sobrando = lancamentos.filter(
    (item) => !casados.has(item.id) && !idsDuplicados.has(item.id),
  );

  const somenteBanco = sobrando.filter((item) => item.origem === "BANCO").map(paraLinha);
  const somenteControle = sobrando.filter((item) => item.origem === "CONTROLE").map(paraLinha);

  const somar = (linhas: LinhaRelatorio[]): number =>
    linhas.reduce((total, linha) => total + paraCentavos(linha.valor), 0);

  const totalBanco = somar(somenteBanco);
  const totalControle = somar(somenteControle);

  const porTipo: Record<TipoMatch, number> = {
    EXATO: 0,
    TOLERANCIA: 0,
    FUZZY: 0,
    PARCELADO: 0,
  };

  for (const match of matches) porTipo[match.tipo] += 1;

  return {
    id: conciliacao.id,
    nome: conciliacao.nome,
    status: conciliacao.status,
    criadoEm: conciliacao.criadoEm.toISOString(),
    processadoEm: conciliacao.processadoEm?.toISOString() ?? null,
    parametros: {
      toleranciaDias: conciliacao.toleranciaDias,
      toleranciaValor: conciliacao.toleranciaValor.toFixed(2),
      scoreMinimoFuzzy: conciliacao.scoreMinimoFuzzy,
    },
    totais: {
      lancamentosBanco: lancamentos.filter((item) => item.origem === "BANCO").length,
      lancamentosControle: lancamentos.filter((item) => item.origem === "CONTROLE").length,
      conciliados: matches.length,
      somenteBanco: somenteBanco.length,
      somenteControle: somenteControle.length,
      duplicados: duplicados.length,
      valorSomenteBanco: deCentavos(totalBanco),
      valorSomenteControle: deCentavos(totalControle),
      // O que o extrato tem a mais que o controle. Zero = tudo explicado.
      diferencaLiquida: deCentavos(totalBanco - totalControle),
    },
    porTipo,
    conciliados,
    somenteBanco,
    somenteControle,
    duplicados,
  };
}

export interface Comparacao {
  atual: { id: string; nome: string; processadoEm: string | null };
  anterior: { id: string; nome: string; processadoEm: string | null } | null;
  variacao: Record<string, { atual: number; anterior: number; diferenca: number }> | null;
}

/**
 * Compara com a conciliacao concluida imediatamente anterior do mesmo usuario.
 *
 * E o "comparar com os dados anteriores" do escopo: serve para ver se as
 * divergencias estao caindo mes a mes ou se o mesmo furo esta se repetindo.
 */
export async function compararComAnterior(
  userId: string,
  conciliacaoId: string,
): Promise<Comparacao> {
  const atual = await montarRelatorio(userId, conciliacaoId);
  const prisma = getPrisma();

  const anteriorRegistro = await prisma.conciliacao.findFirst({
    where: {
      userId,
      status: "CONCLUIDA",
      id: { not: conciliacaoId },
      criadoEm: { lt: new Date(atual.criadoEm) },
    },
    orderBy: { criadoEm: "desc" },
    select: { id: true },
  });

  if (anteriorRegistro === null) {
    return {
      atual: { id: atual.id, nome: atual.nome, processadoEm: atual.processadoEm },
      anterior: null,
      variacao: null,
    };
  }

  const anterior = await montarRelatorio(userId, anteriorRegistro.id);

  const campos = [
    "lancamentosBanco",
    "lancamentosControle",
    "conciliados",
    "somenteBanco",
    "somenteControle",
    "duplicados",
  ] as const;

  const variacao: Record<string, { atual: number; anterior: number; diferenca: number }> = {};

  for (const campo of campos) {
    const valorAtual = atual.totais[campo];
    const valorAnterior = anterior.totais[campo];

    variacao[campo] = {
      atual: valorAtual,
      anterior: valorAnterior,
      diferenca: valorAtual - valorAnterior,
    };
  }

  return {
    atual: { id: atual.id, nome: atual.nome, processadoEm: atual.processadoEm },
    anterior: { id: anterior.id, nome: anterior.nome, processadoEm: anterior.processadoEm },
    variacao,
  };
}
