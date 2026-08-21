/**
 * Relatorio em PDF - a via de leitura, para anexar em e-mail ou imprimir.
 *
 * O PDF nao substitui o XLSX: planilha serve para o contador continuar
 * trabalhando o dado, PDF serve para registrar o que foi apurado. Por isso aqui
 * so entram o resumo e as divergencias, com corte no numero de linhas - PDF de
 * 400 paginas ninguem le, e gerar isso em memoria por request e um convite a
 * negacao de servico.
 */
import PDFDocument from "pdfkit";

import type { LinhaRelatorio, Relatorio } from "../conciliacao/servico.js";

/** Linhas listadas por secao. O restante vira "... e mais N". */
const MAX_LINHAS_POR_SECAO = 60;

const MARGEM = 42;
const COR_TITULO = "#111827";
const COR_TEXTO = "#374151";
const COR_APAGADA = "#6b7280";

function formatarMoeda(decimal: string): string {
  const negativo = decimal.startsWith("-");
  const [inteiro = "0", centavos = "00"] = decimal.replace("-", "").split(".");
  const comMilhar = inteiro.replace(/\B(?=(\d{3})+(?!\d))/g, ".");

  return `${negativo ? "-" : ""}R$ ${comMilhar},${centavos}`;
}

function formatarData(iso: string): string {
  const [ano, mes, dia] = iso.slice(0, 10).split("-");

  return `${dia}/${mes}/${ano}`;
}

function escreverSecao(
  documento: PDFKit.PDFDocument,
  titulo: string,
  linhas: LinhaRelatorio[],
): void {
  documento.addPage();
  documento.fillColor(COR_TITULO).fontSize(14).text(titulo);
  documento.moveDown(0.4);

  if (linhas.length === 0) {
    documento.fillColor(COR_APAGADA).fontSize(10).text("Nenhum lancamento nesta categoria.");
    return;
  }

  documento.fillColor(COR_APAGADA).fontSize(9);
  documento.text("DATA        VALOR              DESCRICAO");
  documento.moveDown(0.2);

  documento.fillColor(COR_TEXTO).fontSize(9);

  for (const linha of linhas.slice(0, MAX_LINHAS_POR_SECAO)) {
    const valor = formatarMoeda(linha.valor).padStart(16, " ");
    // A descricao vem do arquivo do usuario. No PDF ela e so texto desenhado -
    // nao ha interpretador por tras, entao nao existe o problema de formula do
    // XLSX. O corte aqui e de largura de pagina, nao de seguranca.
    const descricao = linha.descricao.slice(0, 70);

    documento.text(`${formatarData(linha.data)}  ${valor}  ${descricao}`, {
      lineGap: 1.5,
    });
  }

  if (linhas.length > MAX_LINHAS_POR_SECAO) {
    documento.moveDown(0.4);
    documento
      .fillColor(COR_APAGADA)
      .text(
        `... e mais ${linhas.length - MAX_LINHAS_POR_SECAO} lancamento(s). ` +
          "A lista completa esta no export XLSX.",
      );
  }
}

export async function gerarPdf(relatorio: Relatorio): Promise<Buffer> {
  const documento = new PDFDocument({
    size: "A4",
    margin: MARGEM,
    info: { Title: `Conciliacao - ${relatorio.nome}`, Author: "Conciliador" },
  });

  const pedacos: Buffer[] = [];
  documento.on("data", (pedaco: Buffer) => pedacos.push(pedaco));

  // A promessa e criada ANTES de escrever: o `end()` dispara o flush, e sem o
  // ouvinte ja registrado o evento passaria batido e o await nunca resolveria.
  const finalizado = new Promise<Buffer>((resolver, rejeitar) => {
    documento.on("end", () => resolver(Buffer.concat(pedacos)));
    documento.on("error", rejeitar);
  });

  documento.fillColor(COR_TITULO).fontSize(20).text("Relatorio de conciliacao");
  documento.moveDown(0.2);
  documento.fillColor(COR_TEXTO).fontSize(12).text(relatorio.nome);
  documento.moveDown(0.2);
  documento
    .fillColor(COR_APAGADA)
    .fontSize(9)
    .text(
      `Processada em ${relatorio.processadoEm === null ? "-" : formatarData(relatorio.processadoEm)} | ` +
        `tolerancia de ${relatorio.parametros.toleranciaDias} dia(s) e ` +
        `${formatarMoeda(relatorio.parametros.toleranciaValor)} | ` +
        `score minimo ${relatorio.parametros.scoreMinimoFuzzy}`,
    );

  documento.moveDown(1);
  documento.fillColor(COR_TITULO).fontSize(14).text("Resumo");
  documento.moveDown(0.4);
  documento.fillColor(COR_TEXTO).fontSize(10);

  const resumo: Array<[string, string]> = [
    ["Lancamentos do banco", String(relatorio.totais.lancamentosBanco)],
    ["Lancamentos do controle", String(relatorio.totais.lancamentosControle)],
    [
      "Conciliados",
      `${relatorio.totais.conciliados} (exatos ${relatorio.porTipo.EXATO}, ` +
        `tolerancia ${relatorio.porTipo.TOLERANCIA}, similaridade ${relatorio.porTipo.FUZZY}, ` +
        `parcelados ${relatorio.porTipo.PARCELADO})`,
    ],
    [
      "So no banco",
      `${relatorio.totais.somenteBanco} (${formatarMoeda(relatorio.totais.valorSomenteBanco)})`,
    ],
    [
      "So no controle",
      `${relatorio.totais.somenteControle} (${formatarMoeda(relatorio.totais.valorSomenteControle)})`,
    ],
    ["Duplicados", String(relatorio.totais.duplicados)],
    ["Diferenca liquida", formatarMoeda(relatorio.totais.diferencaLiquida)],
  ];

  for (const [campo, valor] of resumo) {
    documento.text(`${campo.padEnd(26, ".")} ${valor}`, { lineGap: 2 });
  }

  escreverSecao(documento, "Lancamentos so no banco", relatorio.somenteBanco);
  escreverSecao(documento, "Lancamentos so no controle", relatorio.somenteControle);
  escreverSecao(documento, "Lancamentos duplicados", relatorio.duplicados);

  documento.end();

  return finalizado;
}
