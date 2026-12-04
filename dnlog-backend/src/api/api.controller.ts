import { Controller, Get, Post, Body, Inject, Logger, Param, Query, HttpException, HttpStatus } from '@nestjs/common';
import { SAP_SERVICE } from '../sap/sap.module';
import { Public } from '../common/public.decorator';
import { OeService } from '../oe/oe.service';
import { CacheService } from '../common/cache.service';

// ===== Helpers compartilhados por pedidos de VENDA e de COMPRA =====
// (Venda e compra têm a MESMA estrutura de linhas no SAP; estas funções evitam
//  duplicar a tradução das linhas nos dois endpoints — mexer aqui vale p/ ambos.)

type ItemInfo = Record<string, { grupo_codigo: any; grupo_nome: string }>;

/**
 * Saldo em aberto de uma linha. No SAP o campo pode vir como OpenQuantity ou
 * RemainingOpenQuantity; sem nenhum, cai para a quantidade total (linha tratada
 * como totalmente em aberto).
 */
function saldoLinha(l: any): number {
  const v = l.OpenQuantity ?? l.RemainingOpenQuantity ?? l.Quantity ?? 0;
  return Number(v) || 0;
}

/** Status do pedido no SAP: 'aberto' | 'fechado' | 'cancelado'. */
function statusSap(p: any): string {
  if (p.Cancelled === 'tYES') return 'cancelado';
  return p.DocumentStatus === 'bost_Close' ? 'fechado' : 'aberto';
}

/** Mapa ItemCode -> { grupo_codigo, grupo_nome } a partir dos catálogos do SAP. */
function construirItemInfo(itens: any[], grupos: any[]): ItemInfo {
  const grupoNomePorNumero: Record<string, string> = {};
  for (const g of grupos || []) grupoNomePorNumero[String(g.Number)] = g.GroupName;
  const itemInfo: ItemInfo = {};
  for (const it of itens || []) {
    itemInfo[it.ItemCode] = {
      grupo_codigo: it.ItemsGroupCode,
      grupo_nome: grupoNomePorNumero[String(it.ItemsGroupCode)] || '',
    };
  }
  return itemInfo;
}

/**
 * Traduz as DocumentLines do SAP para o formato DNLog e calcula os totais.
 * Defensivo: pedido sem linhas ou com campos ausentes não quebra a tela.
 */
function resumirLinhas(p: any, itemInfo: ItemInfo) {
  const linhas: any[] = Array.isArray(p.DocumentLines) ? p.DocumentLines : [];
  // Pedido CANCELADO no SAP: nada foi entregue (o SAP B1 só permite cancelar um
  // pedido sem documentos de entrega/fatura) e não há saldo. Sem esta regra, o
  // "restante" zerado do cancelado fazia o pedido parecer 100% ENTREGUE.
  const cancelado = p.Cancelled === 'tYES';
  const saldoDe = (l: any) => (cancelado ? 0 : saldoLinha(l));
  const entregueDe = (l: any) => (cancelado ? 0 : (Number(l.Quantity) || 0) - saldoLinha(l));
  // Projeto (usado como SAFRA) — vem por linha (ProjectCode). Guarda os distintos.
  const projetos = Array.from(new Set(linhas.map((l: any) => l.ProjectCode).filter(Boolean)));
  return {
    qtd_total_bb: linhas.reduce((a: number, l: any) => a + (Number(l.Quantity) || 0), 0),
    qtd_saldo_bb: linhas.reduce((a: number, l: any) => a + saldoDe(l), 0),
    qtd_entregue_bb: linhas.reduce((a: number, l: any) => a + entregueDe(l), 0),
    saldo_aberto: linhas.reduce((a: number, l: any) => a + saldoDe(l) * (Number(l.Price) || 0), 0),
    projeto: projetos.join(', '),
    itens: linhas.map((l: any) => {
      const info = itemInfo[l.ItemCode] || { grupo_codigo: null, grupo_nome: '' };
      return {
        sap_line_num: l.LineNum,
        codigo: l.ItemCode,
        descricao: l.ItemDescription,
        grupo_codigo: info.grupo_codigo,
        grupo_nome: info.grupo_nome,
        embalagem: l.MeasureUnit || l.UoMCode || '',
        qtd_bb: Number(l.Quantity) || 0,
        qtd_entregue: entregueDe(l),
        saldo: saldoDe(l),
        valor_unitario: Number(l.Price) || 0,
        armazem: l.WarehouseCode,
        projeto: l.ProjectCode || '',
      };
    }),
  };
}

// Nome curto da filial (BPL) do SAP. O BPLName vem como "MATRIZ BA - DNSEEDS ..."
// ou só a razão social; usa o prefixo antes do " - " e, sem ele, o nome conhecido
// pelo código da filial.
const FILIAIS_BPL: Record<string, string> = { '1': 'Matriz BA', '3': 'LOG', '4': 'Filial PI', '5': 'Filial MA' };
function nomeFilialBpl(id: any, nome: any): string {
  const n = String(nome || '').trim();
  const prefixo = n.includes(' - ') ? n.split(' - ')[0].trim() : '';
  if (prefixo) return prefixo.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase()).replace(/\b(Ba|Pi|Ma)\b/g, (u) => u.toUpperCase());
  if (id != null && FILIAIS_BPL[String(id)]) return FILIAIS_BPL[String(id)];
  return n || (id != null ? `Filial ${id}` : '');
}

/**
 * Endpoints da API consumidos pelo frontend DNLog.
 *
 * Traduzem a estrutura SAP B1 (DocEntry, CardCode, DocumentLines...) para
 * um formato amigavel ao app (numero, cliente, itens...).
 */
@Controller()
export class ApiController {
  private readonly logger = new Logger(ApiController.name);

  constructor(
    @Inject(SAP_SERVICE) private sap: any,
    private readonly oeService: OeService,
    private readonly cache: CacheService,
  ) {
    // Monta a origem dos lotes em segundo plano logo após o boot (a 1ª leitura
    // abre ~400 NFs de entrada no SAP), para o relatório de NFs já abrir pronto.
    setTimeout(() => { this.lotesOrigem().catch(() => undefined); }, 30000);
  }

  // -------- HEALTH --------
  // Público: o frontend chama /health para detectar o backend sem precisar de API key.
  @Public()
  @Get('health')
  health() {
    return {
      status: 'ok',
      modo: process.env.USE_MOCK === 'true' ? 'mock' : 'sap_real',
      // SOMENTE LEITURA no SAP — HARDCODED (não depende de .env). O frontend usa
      // isso para nem oferecer faturar. A escrita é bloqueada por construção no
      // sap-client (trava de rede + trava de método).
      somente_leitura: true,
      timestamp: new Date().toISOString(),
    };
  }

  /** SEMPRE true: o DNLog é somente leitura no SAP por construção (hardcoded). */
  private get somenteLeitura(): boolean {
    return true;
  }

  // -------- FATURAMENTO (NFs de Saída) POR PERÍODO --------
  // Lista as Notas Fiscais de Saída para o relatório de faturamento por cliente.
  // Período padrão: últimos 90 dias. SOMENTE LEITURA no SAP.
  @Get('faturamento')
  async faturamento(@Query('desde') desde?: string, @Query('ate') ate?: string, @Query('cardCode') cardCode?: string) {
    const d =
      desde ||
      new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    const a = ate || '';
    return this.cache.wrap(
      `faturamento:${d}:${a}:${cardCode || ''}`,
      async () => {
        const [invs, vendedores] = await Promise.all([
          this.sap.getFaturamento(d, a || undefined, cardCode || undefined),
          this.sap.getSalesPersons?.().catch(() => []) ?? [],
        ]);
        const nomeVend: Record<string, string> = {};
        for (const v of vendedores as any[]) {
          nomeVend[String(v.SalesEmployeeCode)] = v.SalesEmployeeName;
        }
        // Venda = todas as linhas com CFOP de venda (51xx/61xx nas faixas 5101-5123).
        // O que não é venda (remessa simbólica 5934/6934, transferência 5152 etc.)
        // fica marcado como não-venda para poder ser filtrado.
        const nfs = (invs as any[]).map((i) => this.mapNotaFiscal(i, nomeVend, /^[56]1(0[1-9]|1[0-9]|2[0-3])$/, 17));
        return this.comPedidos(nfs, '/Orders', 'PV');
      },
      300000,
    );
  }

  /**
   * Cabeçalho de uma NF (saída ou entrada) no formato dos relatórios. `cfopPrincipal`
   * marca a operação "principal" (venda na saída, compra na entrada) em `ehVenda`
   * — o resto (remessa, retorno, transferência…) pode ser filtrado na tela.
   */
  private mapNotaFiscal(i: any, nomeVend: Record<string, string>, cfopPrincipal: RegExp, baseTypePedido: number) {
    const linhas = Array.isArray(i.DocumentLines) ? i.DocumentLines : [];
    // Pedidos de origem (linhas copiadas do pedido: BaseType 17 venda / 22 compra).
    const baseEntries = Array.from(new Set(
      linhas.filter((l: any) => Number(l.BaseType) === baseTypePedido && l.BaseEntry != null).map((l: any) => Number(l.BaseEntry)),
    ));
    const cfops = Array.from(new Set(linhas.map((l: any) => l.CFOPCode).filter(Boolean)));
    const projetos = Array.from(new Set(linhas.map((l: any) => l.ProjectCode).filter(Boolean)));
    return {
      docEntry: i.DocEntry,
      docNum: i.DocNum,
      // Entrada: nota de terceiro — se o SequenceSerial não vier, usa o nº informado (NumAtCard).
      nfe: i.SequenceSerial || i.NumAtCard || null,
      serie: i.SeriesString,
      cardCode: i.CardCode,
      cliente: i.CardName, // na entrada é o FORNECEDOR (mesmo campo, a tela troca o rótulo)
      data: i.DocDate,
      vencimento: i.DocDueDate,
      total: Number(i.DocTotal) || 0,
      moeda: i.DocCurrency,
      vendedor: nomeVend[String(i.SalesPersonCode)] || '', // na entrada = comprador
      // Cancelada = original cancelado (Cancelled tYES / CancelStatus csYes)
      // OU a nota de cancelamento (CancelStatus csCancellation). Qualquer
      // CancelStatus != csNo entra aqui — some por padrão no relatório.
      cancelada: i.Cancelled === 'tYES' || (i.CancelStatus && i.CancelStatus !== 'csNo'),
      status: i.DocumentStatus === 'bost_Close' ? 'fechada' : 'aberta',
      cfop: cfops.join(', '),
      cfops,
      projeto: projetos.join(', '),
      ehVenda: cfops.length > 0 && cfops.every((c: any) => cfopPrincipal.test(String(c))),
      _baseEntries: baseEntries,
      // Dados fiscais como saíram na NF: CNPJ (TaxId0) ou CPF (TaxId4) do
      // parceiro e município/UF do endereço de faturamento (cobrança).
      cpfCnpj: (i.TaxExtension && (i.TaxExtension.TaxId0 || i.TaxExtension.TaxId4)) || '',
      municipio: (i.AddressExtension && i.AddressExtension.BillToCity) || (i.TaxExtension && i.TaxExtension.CityB) || '',
      uf: (i.AddressExtension && i.AddressExtension.BillToState) || (i.TaxExtension && i.TaxExtension.StateB) || '',
    };
  }

  /**
   * Troca o DocEntry dos pedidos de origem pelo número (PV-x / PC-x), numa
   * consulta só de leitura ao SAP. Se falhar, a NF sai sem o número (não trava).
   */
  private async comPedidos(nfs: any[], endpoint: '/Orders' | '/PurchaseOrders', prefixo: string) {
    let mapa: Record<string, number> = {};
    const ids = nfs.flatMap((n) => n._baseEntries || []);
    if (ids.length && this.sap.getDocNums) {
      try { mapa = await this.sap.getDocNums(endpoint, ids); }
      catch (e: any) { this.logger.warn(`Pedidos das NFs não resolvidos: ${e?.message || e}`); }
    }
    return nfs.map(({ _baseEntries, ...n }) => ({
      ...n,
      pedidos: (_baseEntries || []).map((de: number) => ({ docEntry: de, numero: mapa[String(de)] ? `${prefixo}-${mapa[String(de)]}` : null })),
    }));
  }

  /** Linhas de uma NF completa (item, qtd, valor, CFOP e lotes) — saída e entrada. */
  private mapLinhasNota(full: any) {
    return (full.DocumentLines || []).map((l: any) => ({
      itemCode: l.ItemCode,
      descricao: l.ItemDescription,
      quantidade: Number(l.Quantity) || 0,
      precoUnitario: Number(l.Price) || 0,
      valorLinha: Number(l.LineTotal) || (Number(l.Price) || 0) * (Number(l.Quantity) || 0),
      cfop: l.CFOPCode || '',
      projeto: l.ProjectCode || '',
      armazem: l.WarehouseCode,
      baseType: l.BaseType,
      baseEntry: l.BaseEntry,
      lotes: (l.BatchNumbers || []).map((b: any) => ({
        lote: b.BatchNumber,
        quantidade: Number(b.Quantity) || 0,
        valor: (Number(l.Price) || 0) * (Number(b.Quantity) || 0),
        // Peso líquido por big bag do lote (UDF Agrotis U_AGRT_PesoLiquido). null = sem peso.
        peso_bb: Number(b.U_AGRT_PesoLiquido) > 0 ? Number(b.U_AGRT_PesoLiquido) : null,
      })),
    }));
  }

  // -------- NFs DE ENTRADA (PurchaseInvoices) POR PERÍODO --------
  // Mesmo formato do faturamento, por FORNECEDOR. SOMENTE LEITURA no SAP.
  @Get('notas-entrada')
  async notasEntrada(@Query('desde') desde?: string, @Query('ate') ate?: string, @Query('cardCode') cardCode?: string) {
    const d = desde || new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    const a = ate || '';
    return this.cache.wrap(
      `notas-entrada3:${d}:${a}:${cardCode || ''}`,
      async () => {
        // Devoluções não derrubam o relatório: se a consulta falhar, saem vazias.
        const dev = (ent: string) => Promise.resolve(this.sap.getNotasEntrada(d, a || undefined, cardCode || undefined, ent)).catch((e: any) => {
          this.logger.warn(`NFs de entrada: devoluções (${ent}) não carregadas: ${e?.message || e}`);
          return [];
        });
        const [notas, devCliente, devFornecedor, compradores] = await Promise.all([
          this.sap.getNotasEntrada(d, a || undefined, cardCode || undefined),
          dev('CreditNotes'),
          dev('PurchaseCreditNotes'),
          this.sap.getSalesPersons?.().catch(() => []) ?? [],
        ]);
        const nome: Record<string, string> = {};
        for (const v of compradores as any[]) nome[String(v.SalesEmployeeCode)] = v.SalesEmployeeName;
        // Compra = CFOPs de compra (1101-1129 / 2101-2129 / 3101-3129). O resto
        // (remessa, retorno de armazém, devolução, transferência…) fica "outra".
        const compras = (notas as any[]).map((i) => ({
          ...this.mapNotaFiscal(i, nome, /^[123]1(0[1-9]|1[0-9]|2[0-9])$/, 22),
          docTipo: 'PurchaseInvoices', tipoDoc: 'entrada', chave: `PI-${i.DocEntry}`,
        }));
        // Devoluções: CFOP x202 = devolução de compra/venda propriamente dita.
        const devolucao = (lista: any[], docTipo: string, tipoDoc: string, rotulo: string, prefixo: string, sinal: number) =>
          (lista || []).map((i) => {
            const n = this.mapNotaFiscal(i, nome, /^[1256]202$/, -1);
            return { ...n, total: sinal * (n.total || 0), ehVenda: false, docTipo, tipoDoc, tipoRotulo: rotulo, chave: `${prefixo}-${i.DocEntry}` };
          });
        const nfs = [
          ...compras,
          ...devolucao(devCliente as any[], 'CreditNotes', 'dev_cliente', 'Devolução de cliente', 'CN', 1),
          ...devolucao(devFornecedor as any[], 'PurchaseCreditNotes', 'dev_fornecedor', 'Devolução a fornecedor', 'PCN', -1),
        ]
          // Reconciliação de adiantamento: todas as linhas com CFOP "x000" (1000,
          // 2000, 5000, 6000…) — não é operação de mercadoria, fica fora do relatório.
          .filter((n: any) => !(n.cfops.length > 0 && n.cfops.every((c: any) => /^\d000$/.test(String(c)))))
          .sort((x: any, y: any) => String(y.data || '').localeCompare(String(x.data || '')));
        return this.comPedidos(nfs, '/PurchaseOrders', 'PC');
      },
      300000,
    );
  }

  // Itens/lotes de UMA NF de entrada — pelo DocEntry (o nº da NF é do fornecedor
  // e pode repetir entre fornecedores, então não serve de chave). Cache 1h.
  @Get('nf-entrada-detalhe')
  async nfEntradaDetalhe(@Query('docEntry') docEntry?: string, @Query('doc') doc?: string) {
    if (!docEntry) throw new HttpException('Informe o docEntry da NF (?docEntry=)', HttpStatus.BAD_REQUEST);
    // doc = entidade do SAP (compra, devolução de cliente ou a fornecedor); padrão = compra.
    const ent = ['CreditNotes', 'PurchaseCreditNotes'].includes(String(doc)) ? String(doc) : 'PurchaseInvoices';
    return this.cache.wrap(
      `nf-entrada:${ent}:${docEntry}`,
      async () => {
        const full = await this.sap.getNotaEntradaFull(docEntry, ent);
        if (!full) return { encontrada: false, docEntry };
        return {
          encontrada: true,
          docEntry: full.DocEntry,
          docNum: full.DocNum,
          nfe: full.SequenceSerial || full.NumAtCard || null,
          serie: full.SeriesString,
          modelo: full.SequenceModel,
          cardCode: full.CardCode,
          cliente: full.CardName,
          data: full.DocDate,
          cancelada: full.Cancelled === 'tYES',
          linhas: this.mapLinhasNota(full),
        };
      },
      3600000,
      (v: any) => v && v.encontrada,
    );
  }

  // -------- ORIGEM DOS LOTES (fornecedor de cada lote) --------
  // Fornecedor de cada lote, a partir das NFs de entrada de semente do SAP.
  // Usado no relatório de NFs de saída. Transferência entre filiais da DN
  // (fornecedor = a própria DN) só vale se não houver compra de terceiro do lote.
  // SOMENTE LEITURA no SAP. Cache 30 min (a 1ª montagem lê ~400 NFs).
  @Get('lotes-origem')
  async lotesOrigem() {
    return this.cache.wrap(
      'lotes-origem',
      async () => {
        const rows: any[] = (await this.sap.getOrigemLotes?.()) || [];
        const interno = (n: string) => /DNSEEDS|DN SEEDS/i.test(n || '');
        const norm = (v: any) => String(v || '').trim().toUpperCase();
        const grupos: Record<string, any[]> = {};
        const porLoteG: Record<string, any[]> = {};
        for (const r of rows.sort((a, b) => String(a.data).localeCompare(String(b.data)))) {
          (grupos[norm(r.item) + '|' + norm(r.lote)] ||= []).push(r);
          (porLoteG[norm(r.lote)] ||= []).push(r);
        }
        const resolver = (lista: any[]) => {
          const terc = lista.filter((r) => !interno(r.fornecedor));
          const nomes = Array.from(new Set(terc.map((r) => r.fornecedor)));
          if (terc.length) {
            const r = terc[0];
            return { fornecedor: nomes.join(' / '), fornecedor_codigo: r.fornecedor_codigo, nf: r.nf, data: r.data };
          }
          const r = lista[0];
          return { fornecedor: 'DN Seeds (transferência entre filiais)', fornecedor_codigo: r.fornecedor_codigo, nf: r.nf, data: r.data, interno: true };
        };
        const porItemLote: Record<string, any> = {};
        for (const [k, l] of Object.entries(grupos)) porItemLote[k] = resolver(l);
        // Fallback só pelo lote (ex.: item mudou com o tratamento de sementes),
        // quando o lote tem um único fornecedor de terceiro.
        const porLote: Record<string, any> = {};
        for (const [k, l] of Object.entries(porLoteG)) {
          const terc = new Set(l.filter((r) => !interno(r.fornecedor)).map((r) => r.fornecedor_codigo));
          if (terc.size === 1) porLote[k] = resolver(l);
        }
        return { geradoEm: new Date().toISOString(), total: rows.length, porItemLote, porLote };
      },
      1800000,
      (v: any) => v && v.total > 0,
    );
  }

  // -------- LOTES DE UMA NOTA FISCAL DE SAÍDA (por número da NFe) --------
  // Lê da Invoice (OINV) os lotes efetivamente faturados: casa a NF pelo
  // SequenceSerial (= nº da NFe) + Série, e devolve DocumentLines.BatchNumbers.
  // Usado para dar baixa no QCDN pelos lotes REAIS que saíram na nota.
  // SOMENTE LEITURA no SAP.
  @Get('nf-lotes')
  async nfLotes(@Query('nfe') nfe?: string, @Query('serie') serie?: string) {
    if (!nfe) throw new HttpException('Informe o número da NFe (?nfe=)', HttpStatus.BAD_REQUEST);
    // NF emitida é IMUTÁVEL → cache longo (1h). Evita rebater no SAP a cada
    // expandir/exportar; a mesma NF é consultada 1x e reaproveitada por todos.
    return this.cache.wrap(
      `nf-lotes:${nfe}:${serie || ''}`,
      () => this.nfLotesSap(nfe, serie),
      3600000,
      (v: any) => v && v.encontrada, // só cacheia quando achou a NF
    );
  }

  private async nfLotesSap(nfe: string, serie?: string) {
    const full = await this.sap.getFaturaPorNFe(nfe, serie);
    if (!full) return { encontrada: false, nfe };
    const linhas = this.mapLinhasNota(full);
    return {
      encontrada: true,
      docNum: full.DocNum,
      nfe: full.SequenceSerial,
      serie: full.SeriesString,
      modelo: full.SequenceModel,
      cardCode: full.CardCode,
      cliente: full.CardName,
      data: full.DocDate,
      cancelada: full.Cancelled === 'tYES',
      linhas,
    };
  }

  // -------- PEDIDOS --------
  @Get('pedidos')
  async getPedidos() {
   // Não cacheia se o catálogo de itens vier vazio (senão o grupo dos itens some
   // e o filtro de grupo quebra até o cache expirar).
   let catalogoOk = true;
   return this.cache.wrap('pedidos', async () => {
    // Busca tudo em paralelo: pedidos + catalogos para enriquecer
    // (nome do vendedor e grupo de cada item). Os catalogos sao opcionais —
    // se algum falhar, o pedido ainda volta, so sem o enriquecimento.
    const [pedidosSap, itens, grupos, vendedores] = await Promise.all([
      this.sap.getPedidosAbertos(),
      this.sap.getItems?.().catch(() => []) ?? [],
      this.sap.getItemGroups?.().catch(() => []) ?? [],
      this.sap.getSalesPersons?.().catch(() => []) ?? [],
    ]);

    catalogoOk = (itens as any[]).length > 0;
    const itemInfo = construirItemInfo(itens, grupos);

    // Nome do vendedor por código (catálogo SalesPersons).
    const vendedorNome: Record<string, string> = {};
    for (const v of vendedores || []) vendedorNome[String(v.SalesEmployeeCode)] = v.SalesEmployeeName;

    return pedidosSap.map((p: any) => {
      const vendCodigo = p.SalesPersonCode != null ? String(p.SalesPersonCode) : '';
      return {
        numero: `PV-${p.DocNum}`,
        doc_entry: p.DocEntry,
        cliente: p.CardName,
        cliente_codigo: p.CardCode,
        // Filial (BPL) do pedido no SAP: código + nome curto ("Matriz BA", "Filial PI").
        filial_id: p.BPL_IDAssignedToInvoice ?? null,
        filial: nomeFilialBpl(p.BPL_IDAssignedToInvoice, p.BPLName),
        data_emissao: p.DocDate,
        data_entrega: p.DocDueDate,
        // Vendedor: nome (via SalesPersons) com fallback para UDF/codigo.
        vendedor: p.U_VENDEDOR || vendedorNome[vendCodigo] || vendCodigo,
        vendedor_codigo: vendCodigo,
        observacoes: p.Comments || '',
        tem_saldo: p.DocumentStatus === 'bost_Open',
        status_sap: statusSap(p),
        cancelado: p.Cancelled === 'tYES',
        ...resumirLinhas(p, itemInfo),
      };
    });
   }, undefined, () => catalogoOk);
  }

  // -------- RESUMO DE ENTREGAS (para o gráfico do painel) --------
  @Get('pedidos-resumo')
  async getPedidosResumo() {
    // cacheIf: não guarda um resumo degradado (sem grupos) — assim um hiccup de
    // catálogo logo após o restart não fica preso por todo o TTL.
    return this.cache.wrap(
      'pedidos-resumo',
      async () => (await this.sap.getResumoEntregas?.()) ?? { entregues: 0, nao_entregues: 0, grupos: [] },
      undefined,
      (r: any) => Array.isArray(r?.grupos) && r.grupos.length > 0,
    );
  }

  // -------- PEDIDOS DE COMPRA --------
  @Get('pedidos-compra')
  async getPedidosCompra() {
   return this.cache.wrap('pedidos-compra', async () => {
    const [pedidosSap, itens, grupos] = await Promise.all([
      this.sap.getPedidosCompraAbertos?.().catch(() => []) ?? [],
      this.sap.getItems?.().catch(() => []) ?? [],
      this.sap.getItemGroups?.().catch(() => []) ?? [],
    ]);

    const itemInfo = construirItemInfo(itens, grupos);

    return pedidosSap.map((p: any) => ({
      numero: `PC-${p.DocNum}`,
      doc_entry: p.DocEntry,
      fornecedor: p.CardName,
      fornecedor_codigo: p.CardCode,
      // Filial (BPL) do pedido no SAP: código + nome curto ("Matriz BA", "Filial PI").
      filial_id: p.BPL_IDAssignedToInvoice ?? null,
      filial: nomeFilialBpl(p.BPL_IDAssignedToInvoice, p.BPLName),
      data_emissao: p.DocDate,
      data_entrega: p.DocDueDate,
      observacoes: p.Comments || '',
      tem_saldo: p.DocumentStatus === 'bost_Open',
      status_sap: statusSap(p),
      cancelado: p.Cancelled === 'tYES',
      ...resumirLinhas(p, itemInfo),
    }));
   });
  }

  // -------- CLIENTES E FORNECEDORES --------
  @Get('clientes')
  async getClientes() {
   // Cadastros mudam pouco → TTL maior (10 min).
   return this.cache.wrap('clientes', async () => {
    const bps = await this.sap.getBusinessPartners('cCustomer');
    return bps.map((b: any) => ({
      codigo: b.CardCode,
      nome: b.CardName,
      cpf_cnpj: b.FederalTaxID,
      telefone: b.Phone1,
      email: b.EmailAddress,
    }));
   }, 600000);
  }

  @Get('fornecedores')
  async getFornecedores() {
   return this.cache.wrap('fornecedores', async () => {
    const bps = await this.sap.getBusinessPartners('cSupplier');
    return bps.map((b: any) => {
      const a = this.escolherEndereco(b.BPAddresses);
      return {
        codigo: b.CardCode,
        nome: b.CardName,
        cnpj: b.FederalTaxID,
        endereco: this.formatarEndereco(a),
        cidade: a?.City || '',
        uf: a?.State || '',
      };
    });
   }, 600000);
  }

  /** Escolhe o endereco do parceiro: prefere entrega (ShipTo), senao o primeiro. */
  private escolherEndereco(addrs: any[]): any | null {
    const lista = Array.isArray(addrs) ? addrs : [];
    if (!lista.length) return null;
    return lista.find((x) => x.AddressType === 'bo_ShipTo') || lista[0];
  }

  /** Monta uma linha de endereco legivel a partir de um BPAddress do SAP. */
  private formatarEndereco(a: any): string {
    if (!a) return '';
    const partes = [
      [a.Street, a.StreetNo].filter(Boolean).join(', '),
      a.Block,
      a.City && a.State ? `${a.City}/${a.State}` : a.City || a.State,
      a.ZipCode ? `CEP ${a.ZipCode}` : '',
    ].filter(Boolean);
    return partes.join(' - ');
  }

  // -------- ITENS / LOTES --------
  @Get('itens')
  async getItens() {
   return this.cache.wrap('itens', async () => {
    const itens = await this.sap.getItems();
    return itens.map((i: any) => ({
      codigo: i.ItemCode,
      descricao: i.ItemName,
      cultivar: i.U_CULTIVAR,
      controla_lote: i.ManageBatchNumbers === 'tYES',
    }));
   }, 600000);
  }

  // -------- ESTOQUE (saldo por item x armazem) --------
  @Get('estoque')
  async getEstoque() {
   return this.cache.wrap('estoque', async () => {
    const [itens, armazens] = await Promise.all([
      this.sap.getEstoque(),
      this.sap.getWarehouses(),
    ]);

    // Mapa codigo do armazem -> nome, para exibir bonito.
    const nomeArmazem: Record<string, string> = {};
    for (const w of armazens || []) nomeArmazem[w.WarehouseCode] = w.WarehouseName;

    // Achata: uma linha por (item x armazem) que tenha saldo ou compromisso.
    const linhas: any[] = [];
    for (const it of itens || []) {
      const whs: any[] = it.ItemWarehouseInfoCollection || [];
      for (const w of whs) {
        const emEstoque = Number(w.InStock) || 0;
        const comprometido = Number(w.Committed) || 0;
        if (emEstoque === 0 && comprometido === 0) continue;
        linhas.push({
          item_codigo: it.ItemCode,
          descricao: it.ItemName,
          grupo: it.ItemsGroupCode,
          controla_lote: it.ManageBatchNumbers === 'tYES',
          armazem: w.WarehouseCode,
          armazem_nome: nomeArmazem[w.WarehouseCode] || w.WarehouseCode,
          em_estoque: emEstoque,
          comprometido,
          disponivel: emEstoque - comprometido,
        });
      }
    }
    return linhas;
   });
  }

  // -------- RECEBIMENTOS POR CLIENTE (Assistente de Recebimentos) --------
  // Fonte: IncomingPayments (frmAssistRc) — o que foi efetivamente dado entrada
  // como pagamento/adiantamento do cliente no SAP. SOMENTE LEITURA.

  /** Período padrão: do 1º dia do ano corrente até hoje. */
  private periodoRecebimentos(desde?: string, ate?: string) {
    const hoje = new Date();
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    return {
      desde: desde || `${hoje.getFullYear()}-01-01`,
      ate: ate || iso(hoje),
    };
  }

  /**
   * Conta "Transitória Conciliação": quando o adiantamento é usado para quitar a
   * NF, o SAP (add-on Agrotis) lança um 2º recebimento com transferência para
   * essa conta — não entra dinheiro novo, é o adiantamento já recebido sendo
   * compensado. Somá-lo duplicaria o recebido. Pode ser trocada por env.
   */
  private readonly contaCompensacao = (process.env.SAP_CONTA_COMPENSACAO_ADIANT || '9.1.1.02.16.01').trim();

  /** Parte do recebimento que é só compensação de adiantamento (transferência para a transitória). */
  private valorCompensado(p: any): number {
    return p.TransferAccount && String(p.TransferAccount).trim() === this.contaCompensacao ? Number(p.TransferSum) || 0 : 0;
  }

  /** Dinheiro que entrou: meios de pagamento (dinheiro + transferência + cheques + cartões + LC), sem a compensação. */
  private valorRecebimento(p: any): number {
    const checks = (p.PaymentChecks || []).reduce((a: number, c: any) => a + (Number(c.CheckSum) || 0), 0);
    const cards = (p.PaymentCreditCards || []).reduce((a: number, c: any) => a + (Number(c.CreditSum) || 0), 0);
    const transf = (Number(p.TransferSum) || 0) - this.valorCompensado(p);
    return (Number(p.CashSum) || 0) + transf + (Number(p.BillOfExchangeAmount) || 0) + checks + cards;
  }

  /** Adiantamento quando o recebimento foi aplicado a um pedido de adiantamento (it_DownPayment). */
  private tipoRecebimento(p: any): 'Adiantamento' | 'Baixa de título' | 'Em conta' | 'Compensação de adiantamento' {
    if (this.valorCompensado(p) > 0 && this.valorRecebimento(p) <= 0.005) return 'Compensação de adiantamento';
    const inv = p.PaymentInvoices || [];
    if (inv.some((l: any) => l.InvoiceType === 'it_DownPayment')) return 'Adiantamento';
    if (inv.length) return 'Baixa de título';
    return 'Em conta';
  }

  /**
   * Agrega os IncomingPayments do SAP por cliente. Cancelados (estornados) não
   * contam. Compensações de adiantamento aparecem na lista do cliente, mas NÃO
   * somam no recebido (o dinheiro já entrou no adiantamento).
   */
  private agregarRecebimentos(lista: any[]) {
    const porCliente: Record<string, any> = {};
    let totalGeral = 0;
    let totalAdiantamentos = 0;
    let totalCompensado = 0;
    let qtd = 0;
    for (const p of lista || []) {
      if (p.Cancelled === 'tYES') continue; // recebimento cancelado/estornado não conta
      const valor = this.valorRecebimento(p);
      const compensado = this.valorCompensado(p);
      if (!valor && !compensado) continue;
      const tipo = this.tipoRecebimento(p);
      const cc = p.CardCode || '—';
      if (!porCliente[cc]) {
        porCliente[cc] = {
          cardCode: cc,
          cliente: p.CardName || cc,
          totalRecebido: 0,
          totalAdiantamento: 0,
          totalCompensado: 0,
          qtd: 0,
          recebimentos: [],
        };
      }
      const g = porCliente[cc];
      g.recebimentos.push({
        docEntry: p.DocEntry,
        docNum: p.DocNum,
        data: (p.DocDate || '').slice(0, 10),
        valor,
        compensado,
        moeda: p.DocCurrency || 'R$',
        tipo,
        referencia: p.Reference1 || p.Reference2 || null,
        obs: p.Remarks || p.JournalRemarks || null,
      });
      g.totalCompensado += compensado;
      totalCompensado += compensado;
      if (!valor) continue; // só compensação: lista, mas não soma
      g.totalRecebido += valor;
      if (tipo === 'Adiantamento') g.totalAdiantamento += valor;
      g.qtd += 1;
      totalGeral += valor;
      if (tipo === 'Adiantamento') totalAdiantamentos += valor;
      qtd += 1;
    }
    const clientes = Object.values(porCliente).sort(
      (a: any, b: any) => b.totalRecebido - a.totalRecebido || b.totalCompensado - a.totalCompensado,
    );
    clientes.forEach((c: any) => c.recebimentos.sort((a: any, b: any) => (b.data || '').localeCompare(a.data || '')));
    return { totalGeral, totalAdiantamentos, totalCompensado, qtd, clientes };
  }

  @Get('recebimentos')
  async getRecebimentos(@Query('desde') desde?: string, @Query('ate') ate?: string) {
    const per = this.periodoRecebimentos(desde, ate);
    return this.cache.wrap(
      `recebimentos2:${per.desde}:${per.ate}`,
      async () => {
        const lista = await this.sap.getRecebimentos(per.desde, per.ate);
        return { periodo: per, ...this.agregarRecebimentos(lista as any[]) };
      },
      300000,
    );
  }

  // -------- DOCUMENTOS DE PAGAMENTO (export completo) --------
  // Todas as ENTRADAS (IncomingPayments) e SAÍDAS (VendorPayments) do período,
  // inclusive canceladas e compensações, com usuário, contas, meios e títulos
  // quitados. Uma linha por documento + uma linha por título. SOMENTE LEITURA.
  private static readonly TIPO_TITULO: Record<string, string> = {
    it_Invoice: 'NF de saída', it_DownPayment: 'Adiantamento de cliente', it_CredItnote: 'Devolução de cliente',
    it_PurchaseInvoice: 'NF de entrada', it_PurchaseDownPayment: 'Adiantamento a fornecedor', it_PurchaseCreditNote: 'Devolução a fornecedor',
    it_JournalEntry: 'Lançamento contábil', it_Receipt: 'Recebimento', it_PaymentAdvice: 'Aviso de pagamento',
  };

  /** Entidade do SAP de cada tipo de título (para buscar o nº). JE: o nº é o próprio DocEntry. */
  private static readonly ENTIDADE_TITULO: Record<string, string> = {
    it_Invoice: 'Invoices', it_DownPayment: 'DownPayments', it_CredItnote: 'CreditNotes',
    it_PurchaseInvoice: 'PurchaseInvoices', it_PurchaseDownPayment: 'PurchaseDownPayments', it_PurchaseCreditNote: 'PurchaseCreditNotes',
  };

  private classificarPagamento(p: any, sentido: 'Entrada' | 'Saída'): string {
    if (this.valorCompensado(p) > 0 && this.valorRecebimento(p) <= 0.005) return 'Compensação de adiantamento';
    const inv: any[] = p.PaymentInvoices || [];
    if (sentido === 'Entrada') {
      if (p.DocType === 'rAccount') return 'Em conta (lançamento direto)';
      return this.tipoRecebimento(p);
    }
    if (p.DocType === 'rAccount') return 'Pagamento em conta (despesa direta)';
    if (inv.some((l) => l.InvoiceType === 'it_PurchaseDownPayment')) return 'Adiantamento a fornecedor';
    if (inv.length) return 'Pagamento de título';
    return 'Em conta';
  }

  @Get('pagamentos-documentos')
  async getPagamentosDocumentos(@Query('desde') desde?: string, @Query('ate') ate?: string) {
    const per = this.periodoRecebimentos(desde, ate);
    return this.cache.wrap(
      `pagamentos-documentos:${per.desde}:${per.ate}`,
      async () => {
        const [entradas, saidas, usuarios, contas] = await Promise.all([
          this.sap.getDocumentosPagamento('IncomingPayments', per.desde, per.ate),
          this.sap.getDocumentosPagamento('VendorPayments', per.desde, per.ate),
          this.sap.getUsuariosPagamentos(),
          this.sap.getNomesContas(),
        ]);
        const conta = (c: any) => (c ? `${c}${contas[c] ? ' - ' + contas[c] : ''}` : '');
        // Nº SAP e nº da NF de cada título quitado (o DocNum da linha do pagamento
        // não é o do título). Uma consulta por tipo de documento.
        const porTipo: Record<string, number[]> = {};
        for (const p of [...((entradas as any[]) || []), ...((saidas as any[]) || [])])
          for (const l of p.PaymentInvoices || []) if (ApiController.ENTIDADE_TITULO[l.InvoiceType]) (porTipo[l.InvoiceType] = porTipo[l.InvoiceType] || []).push(l.DocEntry);
        const numeros: Record<string, Record<string, { docNum: number; nf: string | null }>> = {};
        await Promise.all(Object.entries(porTipo).map(async ([t, ids]) => { numeros[t] = await this.sap.getNumerosDocumentos(ApiController.ENTIDADE_TITULO[t], ids); }));
        const numTitulo = (l: any) => {
          if (l.InvoiceType === 'it_JournalEntry') return { docNum: l.DocEntry, nf: null };
          return (numeros[l.InvoiceType] || {})[String(l.DocEntry)] || { docNum: null, nf: null };
        };
        const rotuloTitulo = (l: any) => {
          const n = numTitulo(l);
          const tipo = ApiController.TIPO_TITULO[l.InvoiceType] || l.InvoiceType;
          return `${tipo} ${n.nf ? n.nf : 'nº ' + (n.docNum ?? l.DocEntry)}`;
        };
        const tipoParceiro = (p: any, sentido: string) =>
          p.DocType === 'rAccount' ? 'Conta contábil' : p.DocType === 'rSupplier' ? 'Fornecedor' : p.DocType === 'rCustomer' ? 'Cliente' : sentido === 'Entrada' ? 'Cliente' : 'Fornecedor';
        const dia = (v: any) => (v ? String(v).slice(0, 10) : null);
        const documentos: any[] = [];
        const titulos: any[] = [];
        const montar = (lista: any[], sentido: 'Entrada' | 'Saída') => {
          for (const p of lista || []) {
            const checks = (p.PaymentChecks || []).reduce((a: number, c: any) => a + (Number(c.CheckSum) || 0), 0);
            const cards = (p.PaymentCreditCards || []).reduce((a: number, c: any) => a + (Number(c.CreditSum) || 0), 0);
            const linhas: any[] = p.PaymentInvoices || [];
            const soma = (campo: string) => linhas.reduce((a, l) => a + (Number(l[campo]) || 0), 0);
            const usuario = sentido === 'Entrada' ? usuarios.entradas[String(p.DocEntry)] : usuarios.saidas[String(p.DocNum)];
            const cancelado = p.Cancelled === 'tYES';
            const situacao = cancelado ? 'Cancelado (estornado)' : 'Ativo';
            const compensado = this.valorCompensado(p);
            const valorTotal = (Number(p.CashSum) || 0) + (Number(p.TransferSum) || 0) + (Number(p.BillOfExchangeAmount) || 0) + checks + cards;
            const classificacao = this.classificarPagamento(p, sentido);
            const doc = {
              sentido, docEntry: p.DocEntry, docNum: p.DocNum,
              data: dia(p.DocDate), dataDocumento: dia(p.TaxDate), vencimento: dia(p.DueDate), dataTransferencia: dia(p.TransferDate),
              filial: nomeFilialBpl(p.BPLID, p.BPLName), tipoParceiro: tipoParceiro(p, sentido),
              cardCode: p.CardCode || '', parceiro: p.CardName || '',
              usuario: usuario || '', situacao, classificacao,
              dinheiro: Number(p.CashSum) || 0, transferencia: Number(p.TransferSum) || 0, cheques: checks, cartoes: cards, boleto: Number(p.BillOfExchangeAmount) || 0,
              valorTotal, compensado, valorEfetivo: cancelado ? 0 : valorTotal - compensado,
              juros: soma('U_AGRT_VlJuros'), multa: soma('U_AGRT_VlMulta'),
              desconto: soma('U_AGRT_VlDescPont') + soma('U_AGRT_VlDescAntec') + soma('TotalDiscount'),
              contaDinheiro: (Number(p.CashSum) || 0) ? conta(p.CashAccount) : '',
              contaTransferencia: (Number(p.TransferSum) || 0) ? conta(p.TransferAccount) : '',
              contasLancamento: (p.PaymentAccounts || []).map((a: any) => `${conta(a.AccountCode)} (${(Number(a.SumPaid) || 0).toFixed(2)})`).join('; '),
              referencia: p.TransferReference || p.Reference1 || p.Reference2 || '',
              observacoes: p.Remarks || '', historico: p.JournalRemarks || '', projeto: p.ProjectCode || '',
              titulos: linhas.map(rotuloTitulo).join('; '),
            };
            documentos.push(doc);
            for (const l of linhas) {
              titulos.push({
                sentido, docNum: p.DocNum, data: doc.data, cardCode: doc.cardCode, parceiro: doc.parceiro, usuario: doc.usuario,
                situacao, classificacao,
                tipoTitulo: ApiController.TIPO_TITULO[l.InvoiceType] || l.InvoiceType,
                numTitulo: numTitulo(l).docNum, nfTitulo: numTitulo(l).nf, docEntryTitulo: l.DocEntry, parcela: l.InstallmentId ?? null,
                valorAplicado: Number(l.SumApplied) || 0,
                juros: Number(l.U_AGRT_VlJuros) || 0, multa: Number(l.U_AGRT_VlMulta) || 0,
                desconto: (Number(l.U_AGRT_VlDescPont) || 0) + (Number(l.U_AGRT_VlDescAntec) || 0) + (Number(l.TotalDiscount) || 0),
              });
            }
          }
        };
        montar(entradas as any[], 'Entrada');
        montar(saidas as any[], 'Saída');
        const ord = (a: any, b: any) => String(a.data || '').localeCompare(String(b.data || '')) || (a.sentido < b.sentido ? -1 : a.sentido > b.sentido ? 1 : 0) || (a.docNum - b.docNum);
        documentos.sort(ord);
        titulos.sort(ord);
        return { periodo: per, contaCompensacao: this.contaCompensacao, documentos, titulos };
      },
      300000,
    );
  }

  // -------- PEDIDOS x PAGAMENTOS (conciliação por cliente) --------
  // Compara TUDO o que o cliente comprou (total dos pedidos, sem cancelados) com
  // TUDO o que pagou (Assistente de Recebimentos: adiantamento + baixa de
  // título). Assim um pedido fechar (sair do "em aberto") não distorce a conta.
  // SOMENTE LEITURA no SAP.

  /** Flag de pagamento: total dos pedidos (sem cancelados) x total recebido. */
  private statusPagamento(valorDevido: number, recebido: number): 'total' | 'parcial' | 'sem' {
    if (recebido <= 0.005) return 'sem';
    if (valorDevido <= 0.005) return 'total'; // sem pedido e já recebeu
    if (recebido + 0.005 >= valorDevido) return 'total';
    return 'parcial';
  }

  @Get('pedidos-pagamentos')
  async getPedidosPagamentos(@Query('desde') desde?: string, @Query('ate') ate?: string) {
    const per = this.periodoRecebimentos(desde, ate);
    return this.cache.wrap(
      `pedidos-pagamentos2:${per.desde}:${per.ate}`,
      async () => {
        const [pedidosSap, recebs] = await Promise.all([
          this.sap.getPedidosAbertos(),
          this.sap.getRecebimentos(per.desde, per.ate),
        ]);

        // Pedidos agregados por cliente. Os pedidos vêm como: todos os ABERTOS +
        // os FECHADOS/cancelados com entrega no ano corrente (getPedidosAbertos).
        // Valor = total do documento no SAP (DocTotal: o que o cliente deve, com
        // descontos/despesas). O "em aberto" é a fração do DocTotal proporcional
        // ao saldo dos itens. Pedido fechado conta como entregue (mesma regra do
        // resto do app). Cancelados ficam à parte e NÃO entram no total.
        const novoCliente = (cc: string, nome: string) => ({
          cardCode: cc, cliente: nome || cc,
          valorTotal: 0, valorPedidosAberto: 0, valorEntregue: 0, valorCancelado: 0,
          qtdPedidos: 0, qtdAbertos: 0, qtdFechados: 0, qtdCancelados: 0,
          totalRecebido: 0, totalAdiantamento: 0, totalCompensado: 0, aPagar: 0, status: 'sem',
        });
        const porCliente: Record<string, any> = {};
        for (const p of (pedidosSap as any[]) || []) {
          const cc = p.CardCode || '—';
          if (!porCliente[cc]) porCliente[cc] = novoCliente(cc, p.CardName);
          const g = porCliente[cc];
          const linhas: any[] = Array.isArray(p.DocumentLines) ? p.DocumentLines : [];
          const valorItens = linhas.reduce((a, l) => a + (Number(l.Quantity) || 0) * (Number(l.Price) || 0), 0);
          const docTotal = Number(p.DocTotal) || valorItens;
          if (p.Cancelled === 'tYES') {
            g.valorCancelado += docTotal;
            g.qtdCancelados += 1;
            continue;
          }
          g.valorTotal += docTotal;
          g.qtdPedidos += 1;
          if (p.DocumentStatus === 'bost_Open') {
            const abertoItens = linhas.reduce((a, l) => a + saldoLinha(l) * (Number(l.Price) || 0), 0);
            const fator = valorItens > 0 ? docTotal / valorItens : 1;
            g.valorPedidosAberto += Math.min(docTotal, abertoItens * fator);
            g.qtdAbertos += 1;
          } else {
            g.qtdFechados += 1;
          }
        }

        // Recebimentos agregados por cliente (mesma lógica do relatório de recebimentos).
        const agg = this.agregarRecebimentos(recebs as any[]);
        for (const r of agg.clientes) {
          const cc = r.cardCode || '—';
          if (!porCliente[cc]) porCliente[cc] = novoCliente(cc, r.cliente);
          porCliente[cc].totalRecebido = r.totalRecebido;
          porCliente[cc].totalAdiantamento = r.totalAdiantamento;
          porCliente[cc].totalCompensado = r.totalCompensado;
          if (!porCliente[cc].cliente || porCliente[cc].cliente === cc) porCliente[cc].cliente = r.cliente || cc;
        }

        const clientes = Object.values(porCliente).map((c: any) => {
          c.valorEntregue = Math.max(0, c.valorTotal - c.valorPedidosAberto);
          // A pagar e a flag: TOTAL dos pedidos (sem cancelados) − TUDO recebido.
          c.aPagar = Math.max(0, c.valorTotal - c.totalRecebido);
          c.status = this.statusPagamento(c.valorTotal, c.totalRecebido);
          return c;
        })
          // Some quem só tem pedido cancelado e nenhum recebimento (não há o que conciliar).
          .filter((c: any) => c.valorTotal > 0 || c.totalRecebido > 0)
          .sort((a: any, b: any) => b.valorTotal - a.valorTotal || b.totalRecebido - a.totalRecebido);

        const totais = clientes.reduce(
          (t: any, c: any) => {
            t.pedidosTotal += c.valorTotal;
            t.pedidosAberto += c.valorPedidosAberto;
            t.entregue += c.valorEntregue;
            t.cancelado += c.valorCancelado;
            t.recebido += c.totalRecebido;
            t.adiantamento += c.totalAdiantamento;
            t.aPagar += c.aPagar;
            return t;
          },
          { pedidosTotal: 0, pedidosAberto: 0, entregue: 0, cancelado: 0, recebido: 0, adiantamento: 0, aPagar: 0 },
        );

        return { periodo: per, totais, clientes };
      },
      300000,
    );
  }

  // -------- SALDO / ADIANTAMENTO POR CLIENTE --------
  // CurrentAccountBalance do parceiro: negativo = crédito a favor do cliente
  // (adiantamento pago); positivo = a receber. SOMENTE LEITURA no SAP.
  @Get('clientes-saldo')
  async getClientesSaldo() {
    return this.cache.wrap('clientes-saldo', async () => {
      const cli = await this.sap.getClientesSaldo();
      return (cli as any[])
        .map((b) => {
          const saldo = Number(b.CurrentAccountBalance) || 0;
          return {
            cardCode: b.CardCode,
            cliente: b.CardName,
            saldo,
            adiantamento: saldo < 0 ? -saldo : 0, // crédito a favor do cliente
            a_receber: saldo > 0 ? saldo : 0,
          };
        })
        .filter((c) => c.saldo !== 0)
        .sort((a, b) => b.adiantamento - a.adiantamento || b.a_receber - a.a_receber);
    }, 300000);
  }

  // -------- ESTOQUE POR LOTE (view Semantic Layer CALCULOSALDOITENS) --------
  @Get('estoque-lotes')
  async getEstoqueLotes() {
   // Não cacheia se o catálogo de itens vier vazio (senão os lotes ficam sem
   // grupo_nome e o filtro de grupo quebra até o cache expirar).
   let catalogoOk = true;
   return this.cache.wrap('estoque-lotes', async () => {
    const [linhas, itens, grupos, pesos] = await Promise.all([
      this.sap.getSaldoPorLote?.() ?? [],
      this.sap.getItems?.().catch(() => []) ?? [],
      this.sap.getItemGroups?.().catch(() => []) ?? [],
      this.sap.getPesosPorLote?.().catch(() => []) ?? [],
    ]);
    catalogoOk = (itens as any[]).length > 0;
    const itemInfo = construirItemInfo(itens, grupos);
    // Peso líquido por big bag (UDF U_AGRT_PesoLiquido) indexado por item|lote.
    const pesoMap: Record<string, number> = {};
    for (const b of pesos as any[]) {
      const p = Number(b.U_AGRT_PesoLiquido);
      const lote = b.Batch ?? b.BatchNumber; // a entidade expõe o lote como 'Batch'
      if (lote && p > 0) pesoMap[b.ItemCode + '|' + lote] = p;
    }
    return (linhas as any[]).map((r: any) => {
      const info = itemInfo[r.CodigoItem] || { grupo_codigo: null, grupo_nome: '' };
      return {
        item_codigo: r.CodigoItem,
        descricao: r.NomeItem,
        grupo_codigo: info.grupo_codigo,
        grupo_nome: info.grupo_nome,
        lote: r.Lote,
        lote_mae: r.LoteMae,
        armazem: r.CodigoDeposito,
        armazem_nome: r.NomeDeposito,
        saldo: Number(r.SaldoAtual) || 0,
        comprometido_venda: Number(r.SaldoPedidoVenda) || 0,
        a_receber_compra: Number(r.SaldoPedidoCompra) || 0,
        validade: r.ExpDate || null,
        custo_medio: Number(r.CustoMedio) || 0,
        // Peso líquido por big bag do lote (kg). null = sem peso cadastrado.
        peso_bb: r.Lote ? (pesoMap[r.CodigoItem + '|' + r.Lote] ?? null) : null,
      };
    });
   }, undefined, () => catalogoOk);
  }

  // -------- ESTOQUE EM/DE TERCEIROS (armazéns DN_EMTER e DN_DETER) --------
  @Get('estoque-terceiros')
  async getEstoqueTerceiros() {
    let catalogoOk = true;
    return this.cache.wrap('estoque-terceiros', async () => {
      // Fonte: CALCULOSALDOITENS (a mesma dos lotes) — agora que há saldo nos
      // armazéns de terceiros, ela traz LOTE e validade deles também. Filtramos
      // os depósitos DN_EMTER (nosso, guardado fora) e DN_DETER (de terceiros).
      const [linhas, itens, grupos, pesos] = await Promise.all([
        this.sap.getSaldoPorLote?.() ?? [],
        this.sap.getItems?.().catch(() => []) ?? [],
        this.sap.getItemGroups?.().catch(() => []) ?? [],
        this.sap.getPesosPorLote?.().catch(() => []) ?? [],
      ]);
      catalogoOk = (itens as any[]).length > 0;
      const itemInfo = construirItemInfo(itens, grupos);
      const pesoMap: Record<string, number> = {};
      for (const b of pesos as any[]) {
        const p = Number(b.U_AGRT_PesoLiquido);
        const lote = b.Batch ?? b.BatchNumber;
        if (lote && p > 0) pesoMap[b.ItemCode + '|' + lote] = p;
      }
      const TIPO: Record<string, string> = { DN_EMTER: 'em', DN_DETER: 'de' };
      const terc = (linhas as any[]).filter((r: any) => TIPO[r.CodigoDeposito]);
      // Dedup: se um item tem linha COM lote num depósito, descarta a agregada
      // (Lote=null) daquele item+depósito — senão o saldo conta em dobro.
      const temLote = new Set<string>();
      for (const r of terc) if (r.Lote) temLote.add(r.CodigoItem + '|' + r.CodigoDeposito);
      return terc
        .filter((r: any) => r.Lote || !temLote.has(r.CodigoItem + '|' + r.CodigoDeposito))
        .map((r: any) => {
          const info = itemInfo[r.CodigoItem] || { grupo_codigo: null, grupo_nome: '' };
          const saldo = Number(r.SaldoAtual) || 0;
          const comprometido = Number(r.SaldoPedidoVenda) || 0;
          return {
            item_codigo: r.CodigoItem,
            descricao: r.NomeItem,
            grupo_codigo: info.grupo_codigo,
            grupo_nome: info.grupo_nome,
            lote: r.Lote,
            armazem: r.CodigoDeposito,
            armazem_nome: r.NomeDeposito,
            tipo: TIPO[r.CodigoDeposito], // 'em' | 'de'
            saldo,
            comprometido,
            validade: r.ExpDate || null,
            disponivel: saldo - comprometido,
            peso_bb: r.Lote ? (pesoMap[r.CodigoItem + '|' + r.Lote] ?? null) : null,
          };
        });
    }, 600000, () => catalogoOk); // 10 min — muda pouco; não cacheia catálogo vazio
  }

  @Get('itens/:codigo/lotes')
  async getLotes(@Param('codigo') codigo: string) {
    const lotes = await this.sap.getBatchesForItem(codigo);
    return lotes.map((l: any) => ({
      lote_codigo: l.BatchNumber,
      item_codigo: l.ItemCode,
      qtd_disponivel: l.Quantity,
      peneira: l.U_PENEIRA,
      germinacao: l.U_GERMINACAO,
    }));
  }

  // -------- FATURAR OE (cria Delivery Note no SAP) --------
  @Post('oe/faturar')
  async faturarOE(@Body() body: any) {
    // SEGURANÇA (fase de implantação): com SAP_READ_ONLY ligado, NÃO grava
    // nada no SAP. A OE continua salva no banco do DNLog (via /oe/sync), mas
    // nenhuma Delivery Note é criada no ERP. Retorna claro para o app.
    if (this.somenteLeitura) {
      this.logger.warn(`Faturamento bloqueado (somente leitura) para OE ${body.oe_numero || body.oe_id || '?'}`);
      return {
        sucesso: true,
        somente_leitura: true,
        notas: [],
        mensagem: 'Modo SOMENTE LEITURA: nada foi gravado no SAP. A OE ficou salva apenas no DNLog.',
      };
    }

    // body esperado: { paradas: [{ pedido_doc_entry, cliente_codigo,
    //                              itens: [{ sap_line_num, qtd_bb, lote_codigo }] }],
    //                  motorista_cpf, placa, placa_uf, observacoes, oe_numero }
    if (!body.paradas || body.paradas.length === 0) {
      throw new HttpException('Paradas vazias', HttpStatus.BAD_REQUEST);
    }

    // Uma Delivery Note do SAP é por cliente (CardCode). Uma OE pode ter
    // várias paradas/clientes, então agrupamos as linhas por cliente e
    // criamos uma DN por cliente. Antes, todas as linhas iam para o cliente
    // da primeira parada — gerando nota errada em OE multi-cliente.
    const porCliente = new Map<string, any[]>();
    for (const parada of body.paradas) {
      const cardCode = parada.cliente_codigo;
      if (!cardCode) {
        throw new HttpException(
          'Parada sem cliente_codigo — não é possível faturar',
          HttpStatus.BAD_REQUEST,
        );
      }
      const linhas = porCliente.get(cardCode) || [];
      for (const item of parada.itens) {
        linhas.push({
          BaseType: 17,
          BaseEntry: parada.pedido_doc_entry,
          BaseLine: item.sap_line_num,
          Quantity: item.qtd_bb,
          ...(item.lote_codigo && {
            BatchNumbers: [{
              BatchNumber: item.lote_codigo,
              Quantity: item.qtd_bb,
            }],
          }),
        });
      }
      porCliente.set(cardCode, linhas);
    }

    const udfs = {
      U_DNLOG_OE: body.oe_numero || '',
      U_PLACA: body.placa || '',
      U_PLACA_UF: body.placa_uf || '',
      U_MOTORISTA_CPF: body.motorista_cpf || '',
      U_MODALIDADE: 'PROPRIO',
    };

    const notas = [];
    try {
      for (const [cardCode, documentLines] of porCliente) {
        const dn = await this.sap.createDeliveryNote({
          CardCode: cardCode,
          Comments: body.observacoes || '',
          DocumentLines: documentLines,
          ...udfs,
        });
        notas.push({
          tipo: 'DeliveryNote',
          cliente_codigo: cardCode,
          sap_doc_entry: dn.DocEntry,
          sap_doc_num: dn.DocNum,
        });
      }
    } catch (err) {
      this.logger.error('Falha ao faturar OE', err);
      throw err;
    }

    // Grava o vinculo na OE persistida: marca como faturada e anexa os
    // documentos criados no SAP. So acontece se o app mandou body.oe_id
    // (OE ja salva no banco). Falha aqui nao invalida a nota ja criada no SAP.
    let oeAtualizada = null;
    if (body.oe_id) {
      try {
        const nfNumero = notas.map((n) => n.sap_doc_num).join(', ');
        oeAtualizada = await this.oeService.registrarFaturamento(
          body.oe_id,
          notas,
          nfNumero,
        );
      } catch (err) {
        this.logger.warn(`Nota criada no SAP, mas falhou ao atualizar a OE ${body.oe_id} no banco: ${err.message}`);
      }
    }

    // A baixa de estoque no SAP aconteceu → limpa o cache de leitura (estoque,
    // pedidos, resumo) para não servir saldo velho no próximo carregamento.
    this.cache.invalidate();

    return {
      sucesso: true,
      notas,
      oe: oeAtualizada,
      mensagem: `${notas.length} Delivery Note(s) criada(s): ${notas.map((n) => n.sap_doc_num).join(', ')}`,
    };
  }

  // -------- TRIANGULAR (cria Purchase Order no SAP) --------
  @Post('oe/triangular/troca-nota')
  async triangularTrocaNota(@Body() body: any) {
    if (this.somenteLeitura) {
      this.logger.warn(`Triangular bloqueado (somente leitura) para OE ${body.oe_numero || '?'}`);
      return {
        sucesso: true,
        somente_leitura: true,
        mensagem: 'Modo SOMENTE LEITURA: nenhum Pedido de Compra foi criado no SAP.',
      };
    }

    const payload = {
      CardCode: body.fornecedor_codigo,
      Comments: `Triangular - cliente ${body.cliente_nome}`,
      DocumentLines: body.itens.map((i: any) => ({
        ItemCode: i.codigo,
        Quantity: i.qtd_bb,
        Price: i.valor_unitario,
      })),
      U_DNLOG_OE: body.oe_numero,
    };

    const po = await this.sap.createPurchaseOrder(payload);
    this.cache.invalidate(); // criou pedido de compra no SAP → limpa o cache
    return {
      sucesso: true,
      sap_doc_entry: po.DocEntry,
      sap_doc_num: po.DocNum,
    };
  }
}
