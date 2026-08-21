/**
 * Motor de conciliacao.
 *
 * Funcao PURA: entra lista de lancamentos e configuracao, sai o resultado. Nao
 * toca banco, nao le relogio, nao sorteia. Isso e o que torna o resultado
 * reproduzivel e testavel - conciliacao que muda de resposta entre execucoes
 * com a mesma entrada nao serve para conferir dinheiro.
 *
 * Quatro tipos de casamento, na ordem em que sao tentados:
 *
 *  1. EXATO      - mesma data, mesmo centavo, descricao equivalente.
 *  2. TOLERANCIA - dentro de D+-N dias e/ou da folga de valor configurada.
 *  3. FUZZY      - descricao com grafia diferente, aceita por similaridade.
 *  4. PARCELADO  - N lancamentos do controle somando 1 do banco.
 *
 * A ordem nao e estetica: casar o barato e certo primeiro tira candidatos da
 * mesa e reduz a chance de o parcelado inventar combinacao que "fecha por
 * coincidencia".
 */
import { similaridade } from "../parsers/texto.js";
import { paraCentavos } from "../parsers/valores.js";

export type TipoMatch = "EXATO" | "TOLERANCIA" | "FUZZY" | "PARCELADO";
export type Papel = "BANCO" | "CONTROLE";

export interface LancamentoConciliavel {
  id: string;
  origem: Papel;
  /** Meia-noite UTC. */
  data: Date;
  /** Decimal com 2 casas, com sinal. */
  valor: string;
  descricaoNormalizada: string;
  hashDedup: string;
}

export interface ConfiguracaoMatching {
  toleranciaDias: number;
  /** Folga de valor em centavos. 0 = casamento exato de centavo. */
  toleranciaValorCentavos: number;
  /** Score minimo (0..1) para aceitar casamento por similaridade. */
  scoreMinimoFuzzy: number;
}

export interface MatchResultante {
  tipo: TipoMatch;
  score: number;
  difDias: number;
  /** Diferenca em centavos (banco - soma do controle). */
  difValorCentavos: number;
  idsBanco: string[];
  idsControle: string[];
}

export interface ResultadoConciliacao {
  matches: MatchResultante[];
  /** Sem par no controle. */
  somenteBanco: string[];
  /** Sem par no banco. */
  somenteControle: string[];
  /** Repetidos dentro da MESMA origem (mesma data, valor e descricao). */
  duplicados: string[];
}

/** Teto de parcelas somadas em um unico debito. */
const MAX_PARCELAS = 4;
/**
 * Teto de candidatos avaliados por debito no passo de parcelado. A busca e
 * combinatoria: sem teto, 30 candidatos ja dao ~900 mil combinacoes e o
 * processamento de uma conciliacao grande trava o event loop.
 */
const MAX_CANDIDATOS_PARCELADO = 14;
/** A partir daqui a descricao e considerada "a mesma coisa". */
const SIMILARIDADE_FORTE = 0.9;

const MS_POR_DIA = 86_400_000;

function diferencaEmDias(a: Date, b: Date): number {
  return Math.round((a.getTime() - b.getTime()) / MS_POR_DIA);
}

/**
 * Score do par: descricao pesa mais, proximidade de data e de valor completam.
 *
 * Os pesos existem para desempatar candidatos, nao para aprovar - a aprovacao
 * ja passou pelas tolerancias. Descricao pesa mais porque e o unico sinal que
 * distingue dois lancamentos de mesmo valor no mesmo dia.
 */
function calcularScore(
  sim: number,
  difDias: number,
  difValorCentavos: number,
  configuracao: ConfiguracaoMatching,
): number {
  const proximidadeData = 1 - Math.abs(difDias) / (configuracao.toleranciaDias + 1);
  const proximidadeValor =
    1 - Math.abs(difValorCentavos) / (configuracao.toleranciaValorCentavos + 1);

  const score = 0.6 * sim + 0.25 * proximidadeData + 0.15 * proximidadeValor;

  return Math.min(1, Math.max(0, Number(score.toFixed(4))));
}

function classificar(
  sim: number,
  difDias: number,
  difValorCentavos: number,
  configuracao: ConfiguracaoMatching,
): TipoMatch | null {
  if (Math.abs(difDias) > configuracao.toleranciaDias) return null;
  if (Math.abs(difValorCentavos) > configuracao.toleranciaValorCentavos) return null;

  const exato = difDias === 0 && difValorCentavos === 0;

  if (exato && sim >= SIMILARIDADE_FORTE) return "EXATO";
  if (sim >= SIMILARIDADE_FORTE) return "TOLERANCIA";
  if (sim >= configuracao.scoreMinimoFuzzy) return "FUZZY";

  // Valor e data batendo no centavo e no dia, com descricao completamente
  // diferente, ainda e um par plausivel - mas entra como TOLERANCIA, nunca
  // como EXATO, para o relatorio deixar claro que a descricao nao confere.
  if (exato) return "TOLERANCIA";

  return null;
}

/** Marca repetidos dentro da mesma origem. O primeiro de cada grupo fica. */
function separarDuplicados(lancamentos: LancamentoConciliavel[]): {
  unicos: LancamentoConciliavel[];
  duplicados: string[];
} {
  const vistos = new Set<string>();
  const unicos: LancamentoConciliavel[] = [];
  const duplicados: string[] = [];

  for (const lancamento of lancamentos) {
    // A chave ja inclui a origem (ver hashDeDeduplicacao), entao um lancamento
    // do banco nunca e "duplicata" de um do controle - isso seria um match.
    if (vistos.has(lancamento.hashDedup)) {
      duplicados.push(lancamento.id);
      continue;
    }

    vistos.add(lancamento.hashDedup);
    unicos.push(lancamento);
  }

  return { unicos, duplicados };
}

interface ParCandidato {
  banco: LancamentoConciliavel;
  controle: LancamentoConciliavel;
  tipo: TipoMatch;
  score: number;
  difDias: number;
  difValorCentavos: number;
}

/**
 * Casamento 1 para 1, guloso pelo melhor score.
 *
 * Guloso e nao otimo global (isso seria um problema de atribuicao, resolvido
 * por Hungaro em O(n^3)). Para extrato bancario o ganho nao paga: os pares
 * fortes sao obvios e o guloso com desempate deterministico chega no mesmo
 * lugar - e chega igual toda vez, que e o requisito de verdade.
 */
function casarUmParaUm(
  banco: LancamentoConciliavel[],
  controle: LancamentoConciliavel[],
  configuracao: ConfiguracaoMatching,
): { matches: MatchResultante[]; bancoLivre: Set<string>; controleLivre: Set<string> } {
  const candidatos: ParCandidato[] = [];

  // Indice por valor: comparar todo lancamento do banco com todo lancamento do
  // controle seria O(n*m) - com o teto de 50 mil linhas por arquivo isso da
  // bilhoes de comparacoes e trava o event loop. Como valor fora da tolerancia
  // ja esta descartado por definicao, basta varrer a faixa [v-tol, v+tol] de um
  // vetor ordenado: O(n log n) para ordenar e uma janela curta por lancamento.
  const indice = controle
    .map((item) => ({ item, centavos: paraCentavos(item.valor) }))
    .sort((a, b) => a.centavos - b.centavos);

  /** Primeiro indice cujo valor e >= alvo (busca binaria). */
  const limiteInferior = (alvo: number): number => {
    let inicio = 0;
    let fim = indice.length;

    while (inicio < fim) {
      const meio = (inicio + fim) >> 1;
      if ((indice[meio]?.centavos ?? 0) < alvo) inicio = meio + 1;
      else fim = meio;
    }

    return inicio;
  };

  for (const lancamentoBanco of banco) {
    const centavosBanco = paraCentavos(lancamentoBanco.valor);
    const piso = centavosBanco - configuracao.toleranciaValorCentavos;
    const teto = centavosBanco + configuracao.toleranciaValorCentavos;

    for (let i = limiteInferior(piso); i < indice.length; i += 1) {
      const entrada = indice[i];
      if (entrada === undefined || entrada.centavos > teto) break;

      const lancamentoControle = entrada.item;
      const centavosControle = entrada.centavos;

      // Debito nao casa com credito: valor de sinais opostos e outro evento.
      if (Math.sign(centavosBanco) !== Math.sign(centavosControle)) continue;

      const difDias = diferencaEmDias(lancamentoBanco.data, lancamentoControle.data);
      if (Math.abs(difDias) > configuracao.toleranciaDias) continue;

      const difValor = centavosBanco - centavosControle;

      const sim = similaridade(
        lancamentoBanco.descricaoNormalizada,
        lancamentoControle.descricaoNormalizada,
      );

      const tipo = classificar(sim, difDias, difValor, configuracao);
      if (tipo === null) continue;

      candidatos.push({
        banco: lancamentoBanco,
        controle: lancamentoControle,
        tipo,
        score: tipo === "EXATO" ? 1 : calcularScore(sim, difDias, difValor, configuracao),
        difDias,
        difValorCentavos: difValor,
      });
    }
  }

  // Desempate deterministico ate o fim: score, depois proximidade de data, de
  // valor e, por ultimo, os ids. Sem o criterio final, dois pares empatados
  // sairiam em ordem dependente do banco de dados.
  candidatos.sort(
    (a, b) =>
      b.score - a.score ||
      Math.abs(a.difDias) - Math.abs(b.difDias) ||
      Math.abs(a.difValorCentavos) - Math.abs(b.difValorCentavos) ||
      a.banco.id.localeCompare(b.banco.id) ||
      a.controle.id.localeCompare(b.controle.id),
  );

  const bancoLivre = new Set(banco.map((item) => item.id));
  const controleLivre = new Set(controle.map((item) => item.id));
  const matches: MatchResultante[] = [];

  for (const candidato of candidatos) {
    if (!bancoLivre.has(candidato.banco.id)) continue;
    if (!controleLivre.has(candidato.controle.id)) continue;

    bancoLivre.delete(candidato.banco.id);
    controleLivre.delete(candidato.controle.id);

    matches.push({
      tipo: candidato.tipo,
      score: candidato.score,
      difDias: candidato.difDias,
      difValorCentavos: candidato.difValorCentavos,
      idsBanco: [candidato.banco.id],
      idsControle: [candidato.controle.id],
    });
  }

  return { matches, bancoLivre, controleLivre };
}

/**
 * Procura um subconjunto do controle que some o valor do lancamento do banco.
 *
 * Caso real: a compra parcelada aparece como tres linhas no controle e um
 * debito unico no extrato. Busca em profundidade com poda por soma, limitada em
 * tamanho de subconjunto e em numero de candidatos - o problema e subset-sum,
 * e sem limite ele explode.
 */
function procurarCombinacao(
  alvoCentavos: number,
  candidatos: LancamentoConciliavel[],
  toleranciaCentavos: number,
): LancamentoConciliavel[] | null {
  const selecionados: LancamentoConciliavel[] = [];
  let resposta: LancamentoConciliavel[] | null = null;

  const buscar = (indice: number, soma: number): void => {
    if (resposta !== null) return;

    if (selecionados.length >= 2 && Math.abs(alvoCentavos - soma) <= toleranciaCentavos) {
      resposta = [...selecionados];
      return;
    }

    if (selecionados.length >= MAX_PARCELAS) return;
    if (indice >= candidatos.length) return;

    for (let i = indice; i < candidatos.length; i += 1) {
      const candidato = candidatos[i];
      if (candidato === undefined) continue;

      const centavos = paraCentavos(candidato.valor);

      // Poda: parcela nao pode ultrapassar o alvo (mesmo sinal garantido pelo
      // chamador). Sem ela a busca visita ramos que nunca fecham.
      if (Math.abs(soma + centavos) > Math.abs(alvoCentavos) + toleranciaCentavos) continue;

      selecionados.push(candidato);
      buscar(i + 1, soma + centavos);
      selecionados.pop();

      if (resposta !== null) return;
    }
  };

  buscar(0, 0);

  return resposta;
}

function conciliarParcelados(
  banco: LancamentoConciliavel[],
  controle: LancamentoConciliavel[],
  bancoLivre: Set<string>,
  controleLivre: Set<string>,
  configuracao: ConfiguracaoMatching,
): MatchResultante[] {
  const matches: MatchResultante[] = [];

  // Ordem estavel: maior valor absoluto primeiro. Debito grande e o que
  // costuma agrupar parcelas, e resolver ele antes evita que suas parcelas
  // sejam consumidas por um debito pequeno qualquer.
  const alvos = banco
    .filter((item) => bancoLivre.has(item.id))
    .sort(
      (a, b) =>
        Math.abs(paraCentavos(b.valor)) - Math.abs(paraCentavos(a.valor)) ||
        a.id.localeCompare(b.id),
    );

  // Indice por dia: sem ele, cada alvo varreria a lista inteira do controle
  // (O(n) por alvo, O(n*m) no total). Com ele, so os poucos dias da janela sao
  // visitados.
  const porDia = new Map<string, LancamentoConciliavel[]>();

  for (const item of controle) {
    const dia = item.data.toISOString().slice(0, 10);
    const lista = porDia.get(dia);

    if (lista === undefined) porDia.set(dia, [item]);
    else lista.push(item);
  }

  for (const alvo of alvos) {
    const alvoCentavos = paraCentavos(alvo.valor);

    const naJanela: LancamentoConciliavel[] = [];

    for (let delta = -configuracao.toleranciaDias; delta <= configuracao.toleranciaDias; delta += 1) {
      const dia = new Date(alvo.data.getTime() + delta * MS_POR_DIA).toISOString().slice(0, 10);
      naJanela.push(...(porDia.get(dia) ?? []));
    }

    const candidatos = naJanela
      .filter((item) => {
        if (!controleLivre.has(item.id)) return false;
        const centavos = paraCentavos(item.valor);
        if (Math.sign(centavos) !== Math.sign(alvoCentavos)) return false;

        // Parcela isolada nao pode ser maior que o total que ela compoe.
        return Math.abs(centavos) < Math.abs(alvoCentavos);
      })
      .sort(
        (a, b) =>
          Math.abs(paraCentavos(b.valor)) - Math.abs(paraCentavos(a.valor)) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, MAX_CANDIDATOS_PARCELADO);

    if (candidatos.length < 2) continue;

    const combinacao = procurarCombinacao(
      alvoCentavos,
      candidatos,
      configuracao.toleranciaValorCentavos,
    );

    if (combinacao === null) continue;

    const soma = combinacao.reduce((total, item) => total + paraCentavos(item.valor), 0);
    const maiorDiferencaDeDias = Math.max(
      ...combinacao.map((item) => Math.abs(diferencaEmDias(alvo.data, item.data))),
    );

    bancoLivre.delete(alvo.id);
    for (const item of combinacao) controleLivre.delete(item.id);

    matches.push({
      tipo: "PARCELADO",
      // Score fixo e honesto: o casamento veio da aritmetica, nao da descricao.
      score: 0.75,
      difDias: maiorDiferencaDeDias,
      difValorCentavos: alvoCentavos - soma,
      idsBanco: [alvo.id],
      idsControle: combinacao.map((item) => item.id),
    });
  }

  return matches;
}

export function conciliar(
  lancamentos: LancamentoConciliavel[],
  configuracao: ConfiguracaoMatching,
): ResultadoConciliacao {
  const banco = separarDuplicados(lancamentos.filter((item) => item.origem === "BANCO"));
  const controle = separarDuplicados(lancamentos.filter((item) => item.origem === "CONTROLE"));

  const { matches, bancoLivre, controleLivre } = casarUmParaUm(
    banco.unicos,
    controle.unicos,
    configuracao,
  );

  const parcelados = conciliarParcelados(
    banco.unicos,
    controle.unicos,
    bancoLivre,
    controleLivre,
    configuracao,
  );

  return {
    matches: [...matches, ...parcelados],
    somenteBanco: banco.unicos.filter((item) => bancoLivre.has(item.id)).map((item) => item.id),
    somenteControle: controle.unicos
      .filter((item) => controleLivre.has(item.id))
      .map((item) => item.id),
    duplicados: [...banco.duplicados, ...controle.duplicados],
  };
}
