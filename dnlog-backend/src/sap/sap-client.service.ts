import { Injectable, Logger, HttpException, HttpStatus, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import * as https from 'https';

/**
 * Cliente do SAP Business One Service Layer.
 *
 * Responsabilidades:
 * - Autenticar e manter a sessão (SessionId é guardado em cookie)
 * - Renovar a sessão automaticamente quando expirar (~30 min de inatividade)
 * - Tratar erros do SAP e converter para exceções claras
 * - Disponibilizar métodos REST tipados para os principais recursos
 *
 * Documentação oficial:
 *   https://help.sap.com/docs/SAP_BUSINESS_ONE/68a2e87fb29941b5bf959a184d9c6727
 */
@Injectable()
export class SapClientService implements OnModuleDestroy {
  private readonly logger = new Logger(SapClientService.name);
  private axios: AxiosInstance;
  private sessionId: string | null = null;
  private sessionExpiresAt: Date | null = null;

  /**
   * Ao desligar o backend, encerra a sessão no SAP (Logout). Sem isso, cada
   * restart deixa uma sessão "pendurada" por ~30 min, e o usuário de integração
   * acaba batendo o limite de sessões do Service Layer (login passa a falhar).
   */
  async onModuleDestroy() {
    if (!this.sessionId) return;
    try {
      await this.axios.post('/Logout', {});
      this.logger.log('Logout SAP OK (sessão encerrada no shutdown).');
    } catch (e) {
      this.logger.warn('Falha no Logout SAP no shutdown: ' + e.message);
    }
  }

  constructor(private config: ConfigService) {
    const baseURL = this.config.get<string>('SAP_SERVICE_LAYER_URL');
    const ignoreSsl = this.config.get<string>('SAP_IGNORE_SSL_ERRORS') === 'true';

    this.axios = axios.create({
      baseURL,
      timeout: 30000,
      httpsAgent: new https.Agent({ rejectUnauthorized: !ignoreSsl }),
      headers: { 'Content-Type': 'application/json' },
    });

    // ========================================================================
    // TRAVA DE REDE ABSOLUTA E HARDCODED (somente leitura) — a garantia final.
    // Bloqueia QUALQUER método que não seja GET (POST/PATCH/PUT/DELETE) antes de
    // sair pela rede. NÃO existe flag, variável de ambiente ou configuração que
    // libere isso: o DNLog NUNCA insere, baixa estoque/lote/saldo, emite ou
    // exclui nada no SAP. Só uma MUDANÇA DELIBERADA DESTE CÓDIGO poderia permitir
    // escrita — jamais um .env. Exceção: /Login e /Logout (apenas sessão, não são
    // dados; o Login ainda usa outra instância axios e nem passa por aqui).
    // ========================================================================
    this.axios.interceptors.request.use((cfg) => {
      const metodo = (cfg.method || 'get').toLowerCase();
      const url = String(cfg.url || '');
      const ehSessao = /\/Login$|\/Logout$/i.test(url);
      if (metodo !== 'get' && !ehSessao) {
        this.logger.error(`BLOQUEIO DE REDE: ${metodo.toUpperCase()} ${url} recusado — o DNLog é SOMENTE LEITURA no SAP (sem exceção).`);
        return Promise.reject(
          new HttpException(
            `DNLog é SOMENTE LEITURA no SAP: ${metodo.toUpperCase()} ${url} bloqueado na camada de rede. Nada foi enviado ao SAP.`,
            HttpStatus.FORBIDDEN,
          ),
        );
      }
      return cfg;
    });

    // Interceptor: se receber 401 (sessão expirada), tenta relogar e refaz a chamada
    this.axios.interceptors.response.use(
      (resp) => resp,
      async (error) => {
        if (error.response?.status === 401 && !error.config._retry) {
          this.logger.warn('Sessão SAP expirada. Renovando...');
          error.config._retry = true;
          await this.login();
          error.config.headers.Cookie = `B1SESSION=${this.sessionId}`;
          return this.axios.request(error.config);
        }
        return Promise.reject(error);
      },
    );
  }

  /**
   * Faz login no Service Layer. Guarda o SessionId em memória.
   * Chamado automaticamente na primeira request e quando a sessão expira.
   */
  async login(): Promise<void> {
    const url = '/Login';
    const body = {
      CompanyDB: this.config.get<string>('SAP_COMPANY_DB'),
      UserName: this.config.get<string>('SAP_USERNAME'),
      Password: this.config.get<string>('SAP_PASSWORD'),
      // Idioma do login (igual ao BI em producao). Evita "Switch company error".
      Language: this.config.get<string>('SAP_LANGUAGE') || '23',
    };

    try {
      const resp = await axios.post(
        this.config.get<string>('SAP_SERVICE_LAYER_URL') + url,
        body,
        {
          httpsAgent: new https.Agent({
            rejectUnauthorized: this.config.get<string>('SAP_IGNORE_SSL_ERRORS') !== 'true',
          }),
        },
      );

      // SAP retorna o SessionId no body e tambem em cookie B1SESSION
      this.sessionId = resp.data.SessionId;
      // Sessao tipicamente expira em 30 minutos de inatividade
      const sessionTimeoutMin = resp.data.SessionTimeout || 30;
      this.sessionExpiresAt = new Date(Date.now() + sessionTimeoutMin * 60 * 1000);

      // Atualiza header de cookie para todas as requests seguintes
      this.axios.defaults.headers.common['Cookie'] = `B1SESSION=${this.sessionId}`;

      this.logger.log(`Login SAP OK. Sessao expira em ${sessionTimeoutMin} min.`);
    } catch (err) {
      this.logger.error('Falha no login SAP', err.message);
      throw new HttpException(
        `Nao foi possivel autenticar no SAP B1: ${err.message}`,
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
  }

  /**
   * Escapa um literal de string para uso seguro em filtros OData.
   * No OData v4, aspas simples são escapadas duplicando-as ('') — isso
   * evita injeção quando o valor vem do usuário (ex.: itemCode da URL).
   */
  private odataLiteral(value: string): string {
    return String(value).replace(/'/g, "''");
  }

  /**
   * Garante que ha uma sessao ativa antes de fazer uma request.
   */
  private async ensureSession(): Promise<void> {
    if (!this.sessionId || (this.sessionExpiresAt && this.sessionExpiresAt < new Date())) {
      await this.login();
    }
  }

  /**
   * Faz um GET paginado no Service Layer, juntando TODAS as paginas.
   *
   * O SAP B1 Service Layer devolve no maximo ~20 registros por pagina e indica
   * que ha mais via `@odata.nextLink`. Sem seguir esse link, so se enxerga os
   * primeiros 20 (foi o bug "nao aparecem todos os pedidos"). Aqui seguimos o
   * nextLink ate o fim, com um teto de seguranca para nunca entrar em loop.
   */
  private async getAllPages(endpoint: string, params?: any): Promise<any[]> {
    await this.ensureSession();
    const todos: any[] = [];
    const MAX_PAGINAS = 500; // teto de seguranca (~100 mil registros)

    // Pede ao SAP paginas maiores (padrao do Service Layer e so 20/pagina).
    // Com 200, a maioria das listas vem numa unica ida — bem mais rapido.
    // Se ainda houver mais, o nextLink continua sendo seguido normalmente.
    const headers = { Prefer: 'odata.maxpagesize=200' };

    let resp = await this.axios.get(endpoint, { params, headers });
    for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
      const data = resp.data || {};
      if (Array.isArray(data.value)) todos.push(...data.value);

      // O nextLink vem relativo, ex.: "Orders?$skip=200&$select=...". Ja traz
      // a query inteira, entao a proxima pagina NAO reenvia `params`.
      const next = data['@odata.nextLink'] || data['odata.nextLink'];
      if (!next) break;
      resp = await this.axios.get('/' + String(next).replace(/^\/+/, ''), { headers });
    }
    return todos;
  }

  // ========================================================
  // METODOS DE ALTO NIVEL — usados pelos endpoints da API
  // ========================================================

  /**
   * Busca pedidos de venda: todos os ABERTOS + os FECHADOS/cancelados do ano
   * corrente (pra mostrar status Aberto/Fechado/Cancelado e o saldo de cada um).
   * Cancelados vêm como DocumentStatus=bost_Close + Cancelled=tYES.
   */
  async getPedidosAbertos(): Promise<any[]> {
    await this.ensureSession();

    // So campos PADRAO do SAP B1 (sem UDFs U_*). Um $select com um campo que
    // nao existe derruba a consulta inteira — por isso, na 1a integracao,
    // pedimos apenas o que e garantido existir. As linhas (DocumentLines) vem
    // pelo PROPRIO $select (sao uma colecao embutida, nao navigation property:
    // usar $expand resulta em "Cannot expand invalid navigation property").
    // O vendedor sai por SalesPersonCode (codigo padrao), nao por UDF.
    const anoInicio = `${new Date().getFullYear()}-01-01`;
    const params = {
      $filter: `DocumentStatus eq 'bost_Open' or (DocumentStatus eq 'bost_Close' and DocDueDate ge '${anoInicio}')`,
      $select:
        'DocEntry,DocNum,DocDate,DocDueDate,CardCode,CardName,DocTotal,Comments,DocumentStatus,Cancelled,SalesPersonCode,BPL_IDAssignedToInvoice,BPLName,DocumentLines',
      // DocEntry (único) desempata: a paginação do SL é por $skip, e ordenar só
      // pela data (que se repete) fazia um pedido "pular" entre as páginas.
      $orderby: 'DocDueDate asc,DocEntry asc',
    };

    try {
      // Paginado: traz TODOS os pedidos em aberto, nao so os primeiros 20.
      return await this.getAllPages('/Orders', params);
    } catch (err) {
      this.handleError(err, 'buscar pedidos');
    }
  }

  /**
   * Conta pedidos de venda ENTREGUES (fechados) x NÃO ENTREGUES (abertos) da
   * safra atual (data de entrega no ano corrente). Usa $inlinecount para
   * contar sem baixar os registros — bem leve. Tudo leitura.
   */
  /**
   * Resumo de entregas da safra (pedidos de venda do ano) por VOLUME: soma as
   * quantidades entregues × não entregues (não conta pedidos — um pedido grande
   * pesa mais que um pequeno). Por linha: entregue = Quantity − saldo em aberto;
   * não entregue = saldo em aberto (pedido fechado = tudo entregue). Com quebra
   * por GRUPO DE ITENS para o filtro do painel. Safra pequena → busca as linhas
   * e soma em memória.
   */
  async getResumoEntregas(): Promise<{
    entregues: number;
    nao_entregues: number;
    grupos: Array<{ grupo_codigo: any; grupo_nome: string; entregues: number; nao_entregues: number }>;
  }> {
    await this.ensureSession();
    const anoInicio = `${new Date().getFullYear()}-01-01`;
    try {
      const [orders, itens, grupos] = await Promise.all([
        this.getAllPages('/Orders', {
          $select: 'DocEntry,DocumentStatus,Cancelled,DocumentLines',
          $filter: `DocDueDate ge '${anoInicio}'`,
        }),
        this.getItems().catch(() => []),
        this.getItemGroups().catch(() => []),
      ]);

      const grupoNome: Record<string, string> = {};
      for (const g of grupos || []) grupoNome[String(g.Number)] = g.GroupName;
      const itemGrupo: Record<string, { codigo: any; nome: string }> = {};
      for (const it of itens || []) {
        itemGrupo[it.ItemCode] = {
          codigo: it.ItemsGroupCode,
          nome: grupoNome[String(it.ItemsGroupCode)] || '',
        };
      }

      let entregues = 0;
      let naoEnt = 0;
      const porGrupo: Record<string, { grupo_codigo: any; grupo_nome: string; entregues: number; nao_entregues: number }> = {};
      for (const o of orders || []) {
        // Cancelado não foi entregue (nem fica pendente): fora do gráfico.
        if (o.Cancelled === 'tYES') continue;
        const fechado = o.DocumentStatus === 'bost_Close';
        const linhas = Array.isArray(o.DocumentLines) ? o.DocumentLines : [];
        for (const l of linhas) {
          const qtd = Number(l.Quantity) || 0;
          // Saldo em aberto (não entregue). Pedido fechado = tudo entregue.
          const aberto = fechado
            ? 0
            : Math.min(qtd, Math.max(0, Number(l.OpenQuantity ?? l.RemainingOpenQuantity ?? qtd) || 0));
          const entregueVol = qtd - aberto;
          entregues += entregueVol;
          naoEnt += aberto;
          const info = itemGrupo[l.ItemCode];
          const codigo = info ? info.codigo : null;
          const key = codigo != null ? String(codigo) : 'SEM_GRUPO';
          if (!porGrupo[key]) {
            porGrupo[key] = {
              grupo_codigo: codigo,
              grupo_nome: (info && info.nome) || 'Sem grupo',
              entregues: 0,
              nao_entregues: 0,
            };
          }
          porGrupo[key].entregues += entregueVol;
          porGrupo[key].nao_entregues += aberto;
        }
      }

      const gruposArr = Object.values(porGrupo).sort(
        (a, b) => b.entregues + b.nao_entregues - (a.entregues + a.nao_entregues),
      );
      return { entregues, nao_entregues: naoEnt, grupos: gruposArr };
    } catch (err) {
      this.handleError(err, 'resumo de entregas');
    }
  }

  /**
   * Busca pedidos de COMPRA: todos os ABERTOS (com saldo a receber) + os
   * FECHADOS/baixados do ano corrente (pra aparecerem também os já atendidos).
   * Os fechados antigos ficam de fora pra não trazer histórico inteiro.
   */
  async getPedidosCompraAbertos(): Promise<any[]> {
    await this.ensureSession();
    const anoInicio = `${new Date().getFullYear()}-01-01`;
    const params = {
      $filter: `DocumentStatus eq 'bost_Open' or (DocumentStatus eq 'bost_Close' and DocDueDate ge '${anoInicio}')`,
      $select:
        'DocEntry,DocNum,DocDate,DocDueDate,CardCode,CardName,DocTotal,Comments,DocumentStatus,Cancelled,BPL_IDAssignedToInvoice,BPLName,DocumentLines',
      // DocEntry (único) desempata: a paginação do SL é por $skip, e ordenar só
      // pela data (que se repete) fazia um pedido "pular" entre as páginas.
      $orderby: 'DocDueDate asc,DocEntry asc',
    };
    try {
      return await this.getAllPages('/PurchaseOrders', params);
    } catch (err) {
      this.handleError(err, 'buscar pedidos de compra');
    }
  }

  /**
   * Busca cadastro de Business Partners (clientes e fornecedores).
   * type: 'cCustomer' | 'cSupplier'
   */
  async getBusinessPartners(type: 'cCustomer' | 'cSupplier'): Promise<any[]> {
    await this.ensureSession();

    const params = {
      $filter: `CardType eq '${type}' and Frozen eq 'tNO'`,
      $select: 'CardCode,CardName,FederalTaxID,Phone1,EmailAddress,BPAddresses',
    };

    try {
      return await this.getAllPages('/BusinessPartners', params);
    } catch (err) {
      this.handleError(err, `buscar ${type}`);
    }
  }

  /** [LEITURA] Clientes com saldo em conta corrente (adiantamento = saldo credor). */
  async getClientesSaldo(): Promise<any[]> {
    await this.ensureSession();
    try {
      return await this.getAllPages('/BusinessPartners', {
        $filter: "CardType eq 'cCustomer' and Frozen eq 'tNO'",
        $select: 'CardCode,CardName,CurrentAccountBalance',
      });
    } catch (err) {
      this.handleError(err, 'buscar saldo de clientes');
    }
  }

  /**
   * Busca itens (cadastro de mercadorias).
   */
  async getItems(filter?: string): Promise<any[]> {
    await this.ensureSession();

    const params: any = {
      $select: 'ItemCode,ItemName,ItemsGroupCode,ManageBatchNumbers,ManageSerialNumbers',
      $filter: 'Valid eq \'tYES\'',
    };

    if (filter) params.$filter += ` and contains(ItemCode,'${this.odataLiteral(filter)}')`;

    try {
      return await this.getAllPages('/Items', params);
    } catch (err) {
      this.handleError(err, 'buscar itens');
    }
  }

  /**
   * Busca lotes (Batches) disponiveis para um item especifico.
   */
  async getBatchesForItem(itemCode: string): Promise<any[]> {
    await this.ensureSession();

    const params = {
      $filter: `ItemCode eq '${this.odataLiteral(itemCode)}' and Status eq 'bdsStatus_Released'`,
      $select: 'BatchNumber,ItemCode,Quantity,ExpirationDate,SystemNumber',
    };

    try {
      return await this.getAllPages('/BatchNumberDetails', params);
    } catch (err) {
      this.handleError(err, `buscar lotes do item ${itemCode}`);
    }
  }

  /**
   * Peso LÍQUIDO por big bag de cada lote (UDF U_AGRT_PesoLiquido na OBTN).
   * Traz todos os lotes liberados de uma vez — usado para anexar o peso real
   * ao saldo por lote. Não-fatal: em erro devolve [] (a OE cai na estimativa).
   */
  async getPesosPorLote(): Promise<any[]> {
    await this.ensureSession();
    // Sem $select: o objeto completo do lote inclui os UDFs (U_AGRT_PesoLiquido)
    // sem risco de a Service Layer rejeitar um $select de campo do usuário.
    try {
      return await this.getAllPages('/BatchNumberDetails', {
        $filter: "Status eq 'bdsStatus_Released'",
      });
    } catch (err) {
      this.logger?.warn?.(
        'getPesosPorLote (com filtro) falhou: ' + (err?.message || err),
      );
      try {
        return await this.getAllPages('/BatchNumberDetails', {});
      } catch (e2) {
        this.logger?.warn?.(
          'getPesosPorLote (sem filtro) falhou: ' + (e2?.message || e2),
        );
        return [];
      }
    }
  }

  /**
   * Grupos de itens (Number -> GroupName). Usado para filtrar por grupo de
   * item nos relatorios.
   */
  async getItemGroups(): Promise<any[]> {
    await this.ensureSession();
    try {
      return await this.getAllPages('/ItemGroups', {
        $select: 'Number,GroupName',
      });
    } catch (err) {
      this.handleError(err, 'buscar grupos de itens');
    }
  }

  /**
   * Vendedores (SalesEmployeeCode -> SalesEmployeeName). Usado para mostrar
   * o nome do vendedor no lugar do codigo.
   */
  async getSalesPersons(): Promise<any[]> {
    await this.ensureSession();
    try {
      return await this.getAllPages('/SalesPersons', {
        $select: 'SalesEmployeeCode,SalesEmployeeName',
      });
    } catch (err) {
      this.handleError(err, 'buscar vendedores');
    }
  }

  /**
   * Lista os armazens (depositos) cadastrados. Usado para mostrar o nome do
   * armazem junto do codigo no estoque.
   */
  async getWarehouses(): Promise<any[]> {
    await this.ensureSession();
    try {
      return await this.getAllPages('/Warehouses', {
        $select: 'WarehouseCode,WarehouseName',
      });
    } catch (err) {
      this.handleError(err, 'buscar armazens');
    }
  }

  /**
   * Estoque por item x armazem. Traz os itens COM saldo fisico
   * (QuantityOnStock > 0) e, para cada um, o detalhe por armazem
   * (ItemWarehouseInfoCollection: InStock, Committed...). E so leitura.
   *
   * Obs.: o saldo por LOTE (quantidade de cada lote) nao vem do Service Layer
   * padrao — depende de uma consulta que a Agrotis precisaria expor. Por isso,
   * aqui o estoque e por item/armazem, nao por lote.
   */
  async getEstoque(): Promise<any[]> {
    await this.ensureSession();
    try {
      return await this.getAllPages('/Items', {
        $filter: 'QuantityOnStock gt 0',
        $select:
          'ItemCode,ItemName,ItemsGroupCode,ManageBatchNumbers,QuantityOnStock,ItemWarehouseInfoCollection',
      });
    } catch (err) {
      this.handleError(err, 'buscar estoque');
    }
  }

  /**
   * Saldo por LOTE + armazém, via view da Semantic Layer CALCULOSALDOITENS
   * (sap.sbodnsprd.agrotisone.facts). É uma view PARAMETRIZADA — o único
   * parâmetro é ExibirItensSemSaldo ('S'/'N'; 'N' = só quem tem saldo/movimento).
   * Traz lote, depósito, validade e os saldos (atual, comprometido em PV, a
   * receber de PC). SOMENTE LEITURA (GET). Substitui a OIBT, que não é acessível
   * pela Service Layer.
   */
  async getSaldoPorLote(): Promise<any[]> {
    const endpoint =
      "/sml.svc/CALCULOSALDOITENSParameters(ExibirItensSemSaldo='N')/CALCULOSALDOITENS";
    // Paginador DEDICADO para a view parametrizada do Semantic Layer:
    //  1) página grande (maxpagesize) — normalmente traz tudo numa ida;
    //  2) se houver nextLink, ele vem SEM o prefixo do serviço ('sml.svc/'),
    //     então recolocamos — senão a 2ª página dava 400 e o estoque zerava.
    const headers = { Prefer: 'odata.maxpagesize=5000' };
    const buscar = async (): Promise<any[]> => {
      await this.ensureSession();
      const todos: any[] = [];
      let resp = await this.axios.get(endpoint, { headers });
      for (let pagina = 0; pagina < 500; pagina++) {
        const data = resp.data || {};
        if (Array.isArray(data.value)) todos.push(...data.value);
        let next = data['@odata.nextLink'] || data['odata.nextLink'];
        if (!next) break;
        next = String(next).replace(/^\/+/, '');
        if (!next.startsWith('sml.svc/')) next = 'sml.svc/' + next; // corrige o prefixo
        resp = await this.axios.get('/' + next, { headers });
      }
      return todos;
    };
    // Retry (reabrindo a sessão) para falhas transitórias do Semantic Layer.
    const tentativas = 3;
    let ultimoErro: any;
    for (let i = 1; i <= tentativas; i++) {
      try {
        return await buscar();
      } catch (err) {
        ultimoErro = err;
        this.logger.warn(`CALCULOSALDOITENS falhou (tentativa ${i}/${tentativas}): ${(err as any)?.message}`);
        if (i < tentativas) {
          await new Promise((r) => setTimeout(r, 1000 * i));
          try { await this.login(); } catch (e) {}
        }
      }
    }
    this.handleError(ultimoErro, 'buscar saldo por lote (CALCULOSALDOITENS)');
  }

  /**
   * Estoque por item × armazém — usado para os armazéns de TERCEIROS, que a view
   * de lotes (CALCULOSALDOITENS, escopo DN_EST) não cobre:
   *  - DN_EMTER "EM Terceiros" = nosso estoque guardado em terceiros;
   *  - DN_DETER "DE Terceiros" = estoque de terceiros guardado conosco (serviço).
   * Vem do ItemWarehouseInfoCollection. A Service Layer não filtra coleção
   * aninhada (any() dá erro), então busca todos os itens (poucos, ~500) e o
   * controller filtra os armazéns de terceiros. SOMENTE LEITURA.
   */
  async getEstoqueTerceiros(): Promise<any[]> {
    await this.ensureSession();
    try {
      return await this.getAllPages('/Items', {
        $select: 'ItemCode,ItemName,ItemsGroupCode,ItemWarehouseInfoCollection',
      });
    } catch (err) {
      this.handleError(err, 'buscar estoque de terceiros');
    }
  }

  /**
   * [LEITURA] Notas Fiscais de Saída (Invoices/OINV) recentes — só campos-chave.
   * Usado para localizar a Invoice a partir do número da NF/DocNum.
   */
  async getInvoicesRecentes(top = 5): Promise<any[]> {
    await this.ensureSession();
    try {
      const resp = await this.axios.get('/Invoices', {
        params: {
          $select: 'DocEntry,DocNum,CardCode,CardName,DocDate,DocumentStatus',
          $orderby: 'DocEntry desc',
          $top: top,
        },
      });
      return resp.data?.value || [];
    } catch (err) {
      this.handleError(err, 'buscar invoices recentes');
    }
  }

  /**
   * [LEITURA] Invoice completa (com DocumentLines e BatchNumbers de cada linha).
   * É aqui que vive a ligação lote↔nota fiscal.
   */
  async getInvoiceFull(docEntry: number | string): Promise<any> {
    await this.ensureSession();
    try {
      const resp = await this.axios.get(`/Invoices(${docEntry})`);
      return resp.data;
    } catch (err) {
      this.handleError(err, 'buscar invoice completa');
    }
  }

  /** [LEITURA] Pedido de venda (Order) completo — para inspecionar campos (Project etc.). */
  async getOrderFull(docEntry: number | string): Promise<any> {
    await this.ensureSession();
    try {
      const resp = await this.axios.get(`/Orders(${docEntry})`);
      return resp.data;
    } catch (err) {
      this.handleError(err, 'buscar pedido completo');
    }
  }

  /**
   * [LEITURA] Lista as Notas Fiscais de Saída (Invoices/OINV) do período, para o
   * relatório de faturamento por cliente. Campos-chave apenas (sem linhas).
   */
  /**
   * [LEITURA] DocNum de pedidos (Orders / PurchaseOrders) a partir do DocEntry —
   * mostra o pedido de origem de cada NF. Consulta em lotes de 25 (filtro OR).
   */
  async getDocNums(endpoint: '/Orders' | '/PurchaseOrders', docEntries: number[]): Promise<Record<string, number>> {
    const ids = Array.from(new Set((docEntries || []).map(Number).filter((n) => Number.isFinite(n) && n > 0)));
    const out: Record<string, number> = {};
    for (let i = 0; i < ids.length; i += 25) {
      const lote = ids.slice(i, i + 25);
      const rows = await this.getAllPages(endpoint, {
        $select: 'DocEntry,DocNum',
        $filter: lote.map((id) => `DocEntry eq ${id}`).join(' or '),
      });
      for (const r of rows) out[String(r.DocEntry)] = r.DocNum;
    }
    return out;
  }

  /**
   * [LEITURA] Nº SAP (DocNum) e nº da NF (SequenceSerial; na entrada, NumAtCard)
   * de documentos de marketing, pelo DocEntry. Usado nos títulos quitados pelos
   * pagamentos. Falha de uma entidade não derruba (fica sem número).
   */
  async getNumerosDocumentos(entidade: string, docEntries: number[]): Promise<Record<string, { docNum: number; nf: string | null }>> {
    const ids = Array.from(new Set((docEntries || []).map(Number).filter((n) => Number.isFinite(n) && n > 0)));
    const out: Record<string, { docNum: number; nf: string | null }> = {};
    for (let i = 0; i < ids.length; i += 25) {
      const lote = ids.slice(i, i + 25);
      try {
        const rows = await this.getAllPages('/' + entidade, {
          $select: 'DocEntry,DocNum,SequenceSerial,NumAtCard',
          $filter: lote.map((id) => `DocEntry eq ${id}`).join(' or '),
        });
        for (const r of rows) out[String(r.DocEntry)] = { docNum: r.DocNum, nf: (r.SequenceSerial || r.NumAtCard || null) && String(r.SequenceSerial || r.NumAtCard) };
      } catch (e: any) {
        this.logger.warn(`Números de ${entidade} não carregados: ${e?.message || e}`);
      }
    }
    return out;
  }

  async getFaturamento(desde?: string, ate?: string, cardCode?: string): Promise<any[]> {
    await this.ensureSession();
    // DocumentLines vem embutido pelo $select (não usar $expand). Traz CFOP e
    // ProjectCode (safra) por linha, usados para classificar o tipo da NF.
    const select =
      'DocEntry,DocNum,SequenceSerial,SeriesString,CardCode,CardName,DocDate,DocDueDate,DocTotal,DocCurrency,Cancelled,CancelStatus,DocumentStatus,SalesPersonCode,DocumentLines,AddressExtension,TaxExtension';
    // Monta o $filter de data. O SAP B1 Service Layer costuma aceitar a data
    // entre aspas ('2026-06-13'); alguns ambientes exigem sem aspas. Tentamos
    // as duas formas antes de desistir (não quebra o relatório por formato).
    const build = (comAspas: boolean) => {
      const q = comAspas ? "'" : '';
      const conds: string[] = [];
      if (desde) conds.push(`DocDate ge ${q}${desde}${q}`);
      if (ate) conds.push(`DocDate le ${q}${ate}${q}`);
      // Parceiro (opcional): o SAP já devolve só as notas dele.
      if (cardCode) conds.push(`CardCode eq '${String(cardCode).replace(/'/g, "''")}'`);
      const params: any = { $select: select, $orderby: 'DocDate desc,DocEntry desc' }; // DocEntry desempata (paginação estável)
      if (conds.length) params.$filter = conds.join(' and ');
      return params;
    };
    try {
      return await this.getAllPages('/Invoices', build(true));
    } catch (err1) {
      this.logger.warn('Faturamento: filtro com aspas falhou, tentando sem aspas…');
      try {
        return await this.getAllPages('/Invoices', build(false));
      } catch (err2) {
        this.handleError(err2, 'listar faturamento (Invoices)');
      }
    }
  }

  /**
   * [LEITURA] Notas Fiscais de ENTRADA (PurchaseInvoices/OPCH) do período, para o
   * relatório de NFs de entrada por fornecedor. Mesmo formato do faturamento.
   * NumAtCard = nº da NF informado do fornecedor (fallback quando o SequenceSerial
   * não vem preenchido na nota de terceiro).
   */
  // Documentos aceitos no relatório de NFs de entrada: compras + devoluções
  // (de cliente = CreditNotes, nota de entrada; a fornecedor = PurchaseCreditNotes).
  static readonly DOCS_ENTRADA = ['PurchaseInvoices', 'CreditNotes', 'PurchaseCreditNotes'] as const;

  async getNotasEntrada(desde?: string, ate?: string, cardCode?: string, entidade: string = 'PurchaseInvoices'): Promise<any[]> {
    const ent = (SapClientService.DOCS_ENTRADA as readonly string[]).includes(entidade) ? entidade : 'PurchaseInvoices';
    await this.ensureSession();
    const select =
      'DocEntry,DocNum,SequenceSerial,SeriesString,SequenceModel,NumAtCard,CardCode,CardName,DocDate,DocDueDate,DocTotal,DocCurrency,Cancelled,CancelStatus,DocumentStatus,SalesPersonCode,DocumentLines,AddressExtension,TaxExtension';
    const build = (comAspas: boolean) => {
      const q = comAspas ? "'" : '';
      const conds: string[] = [];
      if (desde) conds.push(`DocDate ge ${q}${desde}${q}`);
      if (ate) conds.push(`DocDate le ${q}${ate}${q}`);
      // Parceiro (opcional): o SAP já devolve só as notas dele.
      if (cardCode) conds.push(`CardCode eq '${String(cardCode).replace(/'/g, "''")}'`);
      const params: any = { $select: select, $orderby: 'DocDate desc,DocEntry desc' }; // DocEntry desempata (paginação estável)
      if (conds.length) params.$filter = conds.join(' and ');
      return params;
    };
    try {
      return await this.getAllPages('/' + ent, build(true));
    } catch (err1) {
      this.logger.warn(`NFs de entrada (${ent}): filtro com aspas falhou, tentando sem aspas…`);
      try {
        return await this.getAllPages('/' + ent, build(false));
      } catch (err2) {
        this.handleError(err2, `listar NFs de entrada (${ent})`);
      }
    }
  }

  /**
   * [LEITURA] Movimentações de UM lote em todos os documentos de estoque do SAP.
   * O Service Layer não expõe o log de transações de lote (OITL), então: acha o
   * item do lote (BatchNumberDetails), lista os documentos de cada tipo desde a
   * entrada do lote (só cabeçalho + linhas, sem lotes), filtra os que têm o item
   * e abre SÓ esses para ler os BatchNumbers. Somente leitura (GET).
   */
  async getMovimentosLote(lote: string): Promise<any> {
    await this.ensureSession();
    const alvo = String(lote || '').trim().toUpperCase();
    const cadResp = await this.axios.get('/BatchNumberDetails', {
      params: { $filter: `Batch eq '${this.odataLiteral(String(lote).trim())}'` },
    });
    const pesoBB = (v: any) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
    const cadastro = (cadResp.data?.value || []).map((b: any) => ({
      item: b.ItemCode, descricao: b.ItemDescription, lote: b.Batch, status: b.Status,
      entrada: b.AdmissionDate, fabricacao: b.ManufacturingDate, validade: b.ExpirationDate,
      // Peso líquido por big bag (UDF Agrotis na OBTN).
      peso: pesoBB(b.U_AGRT_PesoLiquido),
      // Categoria da semente — tenta os UDFs mais prováveis; null se o SAP não tiver.
      categoria: b.U_AGRT_Categoria ?? b.U_AGRT_CategoriaSemente ?? b.U_CATEGORIA ?? b.U_Categoria ?? null,
    }));
    const itens = Array.from(new Set(cadastro.map((c: any) => c.item).filter(Boolean)));
    if (!itens.length) return { lote: alvo, cadastro, movimentos: [], erros: ['lote não encontrado no cadastro do SAP'] };
    // A partir de 60 dias antes da entrada do lote (folga p/ documentos com data anterior).
    const entrada = cadastro.map((c: any) => c.entrada).filter(Boolean).sort()[0];
    const desde = entrada
      ? new Date(new Date(entrada).getTime() - 60 * 86400000).toISOString().slice(0, 10)
      : `${new Date().getFullYear() - 1}-01-01`;

    const tipos = [
      { ent: 'PurchaseDeliveryNotes', nome: 'Recebimento de mercadoria', sinal: +1, mkt: true },
      { ent: 'PurchaseInvoices', nome: 'NF de entrada', sinal: +1, mkt: true },
      { ent: 'PurchaseReturns', nome: 'Devolução ao fornecedor', sinal: -1, mkt: true },
      { ent: 'DeliveryNotes', nome: 'Entrega (saída)', sinal: -1, mkt: true },
      { ent: 'Invoices', nome: 'NF de saída', sinal: -1, mkt: true },
      { ent: 'Returns', nome: 'Devolução de cliente', sinal: +1, mkt: true },
      { ent: 'CreditNotes', nome: 'Nota de crédito (devolução)', sinal: +1, mkt: true },
      { ent: 'InventoryGenEntries', nome: 'Entrada de estoque (manual)', sinal: +1, mkt: false },
      { ent: 'InventoryGenExits', nome: 'Saída de estoque (manual)', sinal: -1, mkt: false },
      { ent: 'StockTransfers', nome: 'Transferência entre armazéns', sinal: 0, mkt: false, linhas: 'StockTransferLines' },
    ];
    const movimentos: any[] = [];
    const erros: string[] = [];
    const resumo: any[] = [];
    for (const t of tipos) {
      const lp = (t as any).linhas || 'DocumentLines';
      const sel = t.mkt
        ? `DocEntry,DocNum,DocDate,CardCode,CardName,SequenceSerial,SeriesString,Cancelled,CancelStatus,${lp}`
        : t.ent === 'StockTransfers'
          ? `DocEntry,DocNum,DocDate,CardCode,CardName,FromWarehouse,ToWarehouse,${lp}`
          : `DocEntry,DocNum,DocDate,${lp}`;
      let docs: any[] = [];
      let ok = false;
      for (const q of ["'", '']) {
        try {
          docs = await this.getAllPages('/' + t.ent, { $select: sel, $filter: `DocDate ge ${q}${desde}${q}`, $orderby: 'DocEntry asc' });
          ok = true;
          break;
        } catch (e: any) {
          if (q === '') erros.push(`${t.ent}: ${e?.response?.data?.error?.message?.value || e?.message}`);
        }
      }
      if (!ok) continue;
      const candidatos = docs.filter((d) => (d[lp] || []).some((l: any) => itens.includes(l.ItemCode)));
      resumo.push({ tipo: t.ent, documentos_periodo: docs.length, com_o_item: candidatos.length });
      for (const d of candidatos) {
        let full: any;
        try { full = (await this.axios.get(`/${t.ent}(${d.DocEntry})`)).data; }
        catch (e: any) { erros.push(`${t.ent}(${d.DocEntry}): ${e?.message}`); continue; }
        const ehCancelamento = full.CancelStatus === 'csCancellation';
        for (const l of full[lp] || []) {
          for (const b of l.BatchNumbers || []) {
            if (String(b.BatchNumber || '').trim().toUpperCase() !== alvo) continue;
            movimentos.push({
              data: (full.DocDate || '').slice(0, 10),
              tipo: t.nome + (ehCancelamento ? ' — CANCELAMENTO' : ''),
              entidade: t.ent,
              docNum: full.DocNum,
              docEntry: full.DocEntry,
              nf: full.SequenceSerial || null,
              serie: full.SeriesString || null,
              parceiro: full.CardName || null,
              cardCode: full.CardCode || null,
              item: l.ItemCode,
              armazem: l.WarehouseCode || null,
              armazemOrigem: l.FromWarehouseCode || full.FromWarehouse || null,
              qtd: Number(b.Quantity) || 0,
              sinal: ehCancelamento ? -t.sinal : t.sinal,
              cancelado: full.Cancelled === 'tYES',
              comentario: full.Comments || null,
            });
          }
        }
      }
    }
    movimentos.sort((a, b) => (a.data || '').localeCompare(b.data || '') || (a.docEntry - b.docEntry));
    return { lote: alvo, desde, cadastro, resumo, movimentos, erros };
  }

  /** [LEITURA] NF de entrada completa (linhas + BatchNumbers) pelo DocEntry. */
  // Lotes de cada NF de entrada de semente, por DocEntry. NF emitida é imutável,
  // então o cache é permanente (por processo) e cada nota é lida uma vez só.
  private lotesNfEntrada = new Map<number, any[]>();

  /**
   * [LEITURA] Origem (fornecedor) de cada lote: lê as NFs de entrada de semente
   * e devolve, por lote, quem vendeu para a DN. A lista do Service Layer não traz
   * os BatchNumbers, então cada NF de semente é aberta uma vez (concorrência 4) e
   * guardada em cache. Somente leitura (GET).
   */
  async getOrigemLotes(desde = '2025-01-01'): Promise<any[]> {
    await this.ensureSession();
    const SEMENTE = /^(SOJ|SOR|BRA|MIX|FGE|MIL)/;
    const lista = await this.getAllPages('/PurchaseInvoices', {
      $select: 'DocEntry,DocDate,CardCode,CardName,SequenceSerial,NumAtCard,Cancelled,CancelStatus,DocumentLines',
      $filter: `DocDate ge '${desde}'`,
      $orderby: 'DocEntry asc',
    });
    const notas = (lista || []).filter(
      (d: any) =>
        d.Cancelled !== 'tYES' &&
        d.CancelStatus !== 'csCancellation' &&
        (d.DocumentLines || []).some((l: any) => SEMENTE.test(l.ItemCode || '')),
    );
    const pend = notas.filter((d: any) => !this.lotesNfEntrada.has(d.DocEntry));
    let idx = 0;
    const worker = async () => {
      while (idx < pend.length) {
        const d = pend[idx++];
        try {
          const resp = await this.axios.get(`/PurchaseInvoices(${Number(d.DocEntry)})`);
          const lotes: any[] = [];
          for (const l of resp.data?.DocumentLines || [])
            for (const b of l.BatchNumbers || [])
              if (b.BatchNumber) lotes.push({ item: l.ItemCode, lote: b.BatchNumber, qtd: Number(b.Quantity) || 0 });
          this.lotesNfEntrada.set(d.DocEntry, lotes);
        } catch (err) {
          // Não guarda: tenta de novo na próxima atualização.
          this.logger?.warn?.(`origem de lotes: falha na NF de entrada ${d.DocEntry}: ${err?.message || err}`);
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, () => worker()));
    const out: any[] = [];
    for (const d of notas) {
      for (const lo of this.lotesNfEntrada.get(d.DocEntry) || []) {
        out.push({
          ...lo,
          fornecedor: d.CardName,
          fornecedor_codigo: d.CardCode,
          nf: d.SequenceSerial || d.NumAtCard || null,
          data: d.DocDate,
          docEntry: d.DocEntry,
        });
      }
    }
    return out;
  }

  async getNotaEntradaFull(docEntry: number | string, entidade: string = 'PurchaseInvoices'): Promise<any> {
    await this.ensureSession();
    const ent = (SapClientService.DOCS_ENTRADA as readonly string[]).includes(entidade) ? entidade : 'PurchaseInvoices';
    try {
      const resp = await this.axios.get(`/${ent}(${Number(docEntry)})`);
      return resp.data;
    } catch (err) {
      if (err?.response?.status === 404) return null;
      this.handleError(err, 'buscar NF de entrada completa');
    }
  }

  /**
   * [LEITURA] Documentos de pagamento COMPLETOS do período, de qualquer tipo de
   * parceiro (cliente, fornecedor, conta) e inclusive cancelados:
   * IncomingPayments (entradas) ou VendorPayments (saídas). Para o export.
   */
  async getDocumentosPagamento(entidade: 'IncomingPayments' | 'VendorPayments', desde: string, ate: string): Promise<any[]> {
    const params = { $filter: `DocDate ge '${desde}' and DocDate le '${ate}'`, $orderby: 'DocDate,DocEntry' };
    try {
      return await this.getAllPages('/' + entidade, params);
    } catch (err) {
      this.handleError(err, `listar documentos de pagamento (${entidade})`);
    }
  }

  /** [LEITURA] View do Semantic Layer (sem parâmetros), com o mesmo paginador da de lotes. */
  private async getViewSml(view: string): Promise<any[]> {
    await this.ensureSession();
    const headers = { Prefer: 'odata.maxpagesize=5000' };
    const todos: any[] = [];
    let resp = await this.axios.get('/sml.svc/' + view, { headers });
    for (let pagina = 0; pagina < 500; pagina++) {
      const data = resp.data || {};
      if (Array.isArray(data.value)) todos.push(...data.value);
      let next = data['@odata.nextLink'] || data['odata.nextLink'];
      if (!next) break;
      next = String(next).replace(/^\/+/, '');
      if (!next.startsWith('sml.svc/')) next = 'sml.svc/' + next;
      resp = await this.axios.get('/' + next, { headers });
    }
    return todos;
  }

  /**
   * [LEITURA] Usuário que lançou cada pagamento. A Service Layer não expõe o
   * UserSign do ORCT/OVPM, então vem das views do Semantic Layer:
   *  - CRPAGAMENTOS: recebimentos (DocEntry do ORCT), inclusive cancelados;
   *  - PLAT_CONTASPAGAS: pagamentos (DocNumORCT = DocNum do OVPM), só ativos.
   * Falha de view não derruba o export (usuário sai em branco).
   */
  async getUsuariosPagamentos(): Promise<{ entradas: Record<string, string>; saidas: Record<string, string> }> {
    const entradas: Record<string, string> = {};
    const saidas: Record<string, string> = {};
    try {
      for (const r of await this.getViewSml('CRPAGAMENTOS')) if (r.DocEntry != null && r.U_NAME) entradas[String(r.DocEntry)] = r.U_NAME;
    } catch (e: any) { this.logger.warn(`Usuários dos recebimentos não carregados: ${e?.message || e}`); }
    try {
      for (const r of await this.getViewSml('PLAT_CONTASPAGAS')) if (r.DocNumORCT != null && r.U_NAME) saidas[String(r.DocNumORCT)] = r.U_NAME;
    } catch (e: any) { this.logger.warn(`Usuários dos pagamentos não carregados: ${e?.message || e}`); }
    return { entradas, saidas };
  }

  /** [LEITURA] Nome das contas contábeis (código → nome). */
  async getNomesContas(): Promise<Record<string, string>> {
    try {
      const contas = await this.getAllPages('/ChartOfAccounts', { $select: 'Code,Name' });
      const m: Record<string, string> = {};
      for (const c of contas) m[c.Code] = c.Name;
      return m;
    } catch (e: any) {
      this.logger.warn(`Plano de contas não carregado: ${e?.message || e}`);
      return {};
    }
  }

  /**
   * [LEITURA] Recebimentos de clientes (IncomingPayments / "Assistente de
   * Recebimentos" — frmAssistRc) do período. É o que foi efetivamente dado
   * entrada como pagamento/adiantamento do cliente no SAP. SOMENTE LEITURA.
   *
   * Traz o objeto completo (sem $select) para que as coleções de meios de
   * pagamento (PaymentChecks/PaymentCreditCards) e PaymentInvoices venham
   * embutidas — é delas que sai o valor recebido e o tipo (adiantamento x
   * baixa de título). O período limita o volume.
   */
  async getRecebimentos(desde?: string, ate?: string): Promise<any[]> {
    await this.ensureSession();
    const build = (comAspas: boolean) => {
      const q = comAspas ? "'" : '';
      const conds: string[] = ["DocType eq 'rCustomer'"];
      if (desde) conds.push(`DocDate ge ${q}${desde}${q}`);
      if (ate) conds.push(`DocDate le ${q}${ate}${q}`);
      return { $filter: conds.join(' and '), $orderby: 'DocDate desc,DocEntry desc' }; // DocEntry desempata (paginação estável)
    };
    try {
      return await this.getAllPages('/IncomingPayments', build(true));
    } catch (err1) {
      this.logger.warn('Recebimentos: filtro com aspas falhou, tentando sem aspas…');
      try {
        return await this.getAllPages('/IncomingPayments', build(false));
      } catch (err2) {
        this.handleError(err2, 'listar recebimentos (IncomingPayments)');
      }
    }
  }

  /**
   * [LEITURA] Localiza a Nota Fiscal de Saída (Invoice) pelo número da NFe
   * (campo SequenceSerial) + Série (SeriesString), e devolve o documento COMPLETO
   * (com DocumentLines.BatchNumbers). Retorna a mais recente que casar, ou null.
   */
  async getFaturaPorNFe(nfe: number | string, serie?: string): Promise<any | null> {
    await this.ensureSession();
    const n = Number(nfe);
    if (!n) return null;
    let filtro = `SequenceSerial eq ${n}`;
    if (serie) filtro += ` and SeriesString eq '${String(serie).replace(/'/g, "''")}'`;
    try {
      const resp = await this.axios.get('/Invoices', {
        params: { $select: 'DocEntry,DocNum,SequenceSerial,SeriesString', $filter: filtro, $orderby: 'DocEntry desc', $top: 5 },
      });
      const arr = resp.data?.value || [];
      if (!arr.length) return null;
      // Busca o documento completo (a listagem filtrada não traz BatchNumbers).
      return await this.getInvoiceFull(arr[0].DocEntry);
    } catch (err) {
      this.handleError(err, 'buscar fatura por NFe');
    }
  }

  /**
   * Cria uma Delivery Note (Nota de Saida) baseada em uma OE faturada.
   *
   * Esse e o passo critico: quando a OE eh marcada como faturada no DNLog,
   * uma DN eh criada no SAP, baixando o estoque.
   */
  async createDeliveryNote(payload: any): Promise<any> {
    this.bloquearSeSomenteLeitura('criar Delivery Note');
    await this.ensureSession();

    try {
      const resp = await this.axios.post('/DeliveryNotes', payload);
      this.logger.log(`Delivery Note criada: DocNum ${resp.data.DocNum}, DocEntry ${resp.data.DocEntry}`);
      return resp.data;
    } catch (err) {
      this.handleError(err, 'criar Delivery Note');
    }
  }

  /**
   * Cria um Pedido de Compra (Purchase Order) para operacao triangular.
   */
  async createPurchaseOrder(payload: any): Promise<any> {
    this.bloquearSeSomenteLeitura('criar Purchase Order');
    await this.ensureSession();

    try {
      const resp = await this.axios.post('/PurchaseOrders', payload);
      this.logger.log(`Purchase Order criada: DocNum ${resp.data.DocNum}`);
      return resp.data;
    } catch (err) {
      this.handleError(err, 'criar Purchase Order');
    }
  }

  /**
   * Trava de segurança HARDCODED: aborta SEMPRE qualquer escrita no SAP,
   * independente de qualquer flag/.env. Lançada ANTES de qualquer chamada de
   * rede, então nada chega ao SAP. Junto com a trava de rede no construtor, são
   * as duas garantias de que o DNLog é somente leitura por construção. Habilitar
   * escrita exigiria remover ESTA trava E a de rede (mudança de código), nunca
   * uma variável de ambiente.
   */
  private bloquearSeSomenteLeitura(acao: string): void {
    this.logger.warn(`BLOQUEADO (somente leitura, hardcoded): tentativa de ${acao} no SAP`);
    throw new HttpException(
      `DNLog é SOMENTE LEITURA no SAP — ${acao} bloqueado. Nada foi gravado no SAP.`,
      HttpStatus.FORBIDDEN,
    );
  }

  /**
   * Trata erros do SAP de forma uniforme.
   */
  private handleError(err: any, contexto: string): never {
    const sapError = err.response?.data?.error;
    const msg = sapError?.message?.value || sapError?.message || err.message;
    const code = sapError?.code || err.response?.status || 500;

    this.logger.error(`Erro ao ${contexto}: [${code}] ${msg}`);

    throw new HttpException(
      {
        message: `Erro ao ${contexto}`,
        sap_error: msg,
        sap_code: code,
      },
      HttpStatus.BAD_GATEWAY,
    );
  }
}
