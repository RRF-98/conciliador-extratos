/**
 * Contrato comum dos parsers de extrato.
 *
 * A variacao entre bancos nao esta na conciliacao - esta no layout do arquivo
 * exportado. Por isso o ponto plugavel do sistema fica aqui: cada formato
 * implementa `Parser` e se registra em `registro.ts`. Somar um banco novo com
 * CSV esquisito e acrescentar um mapeamento, nao mexer no motor.
 */

/** Origem do arquivo: extrato do banco ou planilha de controle do usuario. */
export type Origem = "BANCO" | "CONTROLE";

/**
 * Lancamento como saiu do arquivo, antes de virar linha no banco.
 *
 * `valor` e STRING decimal ("-1234.56"), nunca number: dinheiro em float perde
 * centavo no arredondamento binario e invalida a conciliacao inteira. O Prisma
 * aceita string em coluna Decimal e o Postgres guarda exato.
 */
export interface LancamentoBruto {
  /** Meia-noite UTC do dia do lancamento. Hora nao existe em extrato. */
  data: Date;
  /** Decimal com ponto e 2 casas. Negativo = debito. */
  valor: string;
  descricao: string;
  /** Linha no arquivo original, para o usuario achar a divergencia. */
  linhaOrigem?: number | undefined;
  /** Identificador do proprio banco (FITID no OFX), quando existir. */
  idExterno?: string | undefined;
}

export type FormatoArquivo = "OFX" | "CSV" | "XLSX";

export interface ResultadoParse {
  formato: FormatoArquivo;
  lancamentos: LancamentoBruto[];
  /** Problemas que nao impedem o processamento (linha ignorada, coluna extra). */
  avisos: string[];
}

/** Tetos aplicados durante a leitura. Vem da configuracao, nunca do arquivo. */
export interface LimitesParse {
  maxLinhas: number;
}

export interface Parser {
  nome: string;
  formato: FormatoArquivo;
  /**
   * Reconhece o arquivo pelo CONTEUDO, nunca so pela extensao - extensao e
   * escolhida por quem envia.
   */
  reconhece(conteudo: Buffer, nomeArquivo: string): boolean;
  /**
   * Assincrono porque o leitor de XLSX so expoe API assincrona. OFX e CSV
   * resolvem na hora; uniformizar a assinatura evita dois contratos.
   */
  analisar(conteudo: Buffer, limites: LimitesParse): Promise<ResultadoParse>;
}

/** Erro de arquivo mal formado. Vira 400 na rota, com mensagem propria. */
export class ErroDeArquivo extends Error {
  constructor(mensagem: string) {
    super(mensagem);
    this.name = "ErroDeArquivo";
  }
}
