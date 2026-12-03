/**
 * AKTools Fund Provider
 *
 * 暴露与项目内既有 API 命名风格一致的接口：
 *   searchFund(keyword)             -> [{ code, name, type }]
 *   getFundDetail(code)             -> { code, name, type, ... }
 *   getFundLatestNav(code)          -> { code, date, nav }
 *   getFundNavHistory(code, sdate, edate) -> [{ date, unitNav, accumulatedNav, dailyReturn }]
 *   getFundHoldings(code, year?)    -> { reportDate, dataDate, source, holdings: [...] }
 *   getFundOverview(code)           -> { fullName, shortName, managementFee, custodianFee, scale, ... }
 *   getFundFeeTiers(code)           -> { buy: [...], sell: [...], other: {...}, hasTiers }
 *   getFundDividendDetail(code)     -> { items: [{ year, exDate, perShare, ... }] }
 *   getFundAchievement(code)        -> { windows: [{ periodLabel, returnPct, rank, total, percentile }] }
 *   getFundProfitProbability(code)  -> { items: [{ label, months, winRate, avgReturn }] }
 *   getFundIndustryAllocation(code) -> { items: [{ name, weight, reportDate }] }
 *   getFundBondHoldings(code)       -> { items: [{ code, name, weight }] }
 *   getFundPortfolioChange(code, side) -> { indicator, items: [{ code, name, amount }] }
 *   getFundRankOpen({ symbol, limit }) -> { symbol, rows: [{ code, name, year1, ... }], total, dataDate }
 *   getFundValuationRank({ limit }) -> { rows: [{ code, estChange, navChange, deviation, ... }], total, dataDate }
 *   getSectorBoards({ type }) -> { type, rows: [{ sector_name, sector_type, change_pct, net_inflow }], total }
 *   getMarketFlashCls/Em/Sina/Ths/Futu({ force }) -> [{ id, source, title, content, publishedAt, url, important }]
 *   getFinanceBreakfast/getCaixinHighlights({ force }) -> [{ ... }]
 *   getCctvNews(date, { force }) -> [{ ... }]
 *
 * 所有方法使用注入的缓存抽象（默认 no-op；业务侧通过 createAktoolsProviderForApp 注入真实缓存）
 * 不实现的接口直接抛 AktoolsUnsupportedError，由调用方决定 fallback。
 */

import { FundNotFoundError, AktoolsError, AktoolsUnsupportedError } from './aktools-errors.js';
import {
  AKTOOLS_CACHE_TTL,
  AKTOOLS_ENDPOINTS,
  AKTOOLS_FUND_RANK_SYMBOLS,
  AKTOOLS_HK_VALUATION_INDICATORS,
  AKTOOLS_HK_VALUATION_PERIOD,
  AKTOOLS_INDEX_CSINDEX_CODES,
  AKTOOLS_LG_INDEX_SYMBOLS,
  AKTOOLS_METADATA
} from './aktools-config.js';
import { AKTOOLS_CAPABILITIES, isCapabilitySupported, mergeCapabilities } from './aktools-capabilities.js';
import {
  mapFundAchievementRows,
  mapFundBondRows,
  mapFundChangeRows,
  mapFundDividendDetailRows,
  mapFundFeeTiers,
  mapFundIndustryRows,
  mapFundOverviewSnapshot,
  mapFundRankRows,
  mapFundProfitProbabilityRows,
  mapFundValuationRows,
  mapSectorBoardRows,
  mapSectorFundFlowRows,
  mergeSectorNetInflow,
  mapHoldingRow,
  mapNavHistoryRow,
  mapOverviewRows,
  mapSearchFundRow,
  mapStockFundamentalLatest,
  mapStockValueHistory,
  mapStockRoe,
  mapStockHkRoe,
  mapStockHkValueHistory,
  mapStockUsFinancial,
  mapNewsRows,
  mapMarketFlashClsRow,
  mapMarketFlashEmRow,
  mapMarketFlashSinaRow,
  mapMarketFlashThsRow,
  mapMarketFlashFutuRow,
  mapBreakfastRow,
  mapCaixinRow,
  mapCctvRow,
  mapIndexPeRows,
  mapIndexPbRows,
  mergeIndexValuationRows,
  mapMarketTemperature,
  mapMarketBreadth,
  mapTradeDates,
  mapFundRiskMetricsRows,
  mapFundAssetAllocationRows,
  mapMacroBondRateRows,
  mapMacroCpiRows,
  mapMacroLprRows,
  mapMacroMoneySupplyRows,
  mapMacroPmiRows,
  mapIndexDividendCsindexRows
} from './aktools-mappers.js';
import { createAktoolsClient } from './aktools-client.js';

/**
 * 简易并发池（内联，避免 Node ESM 加载项目别名路径）
 */
async function asyncPool(limit, iterable, iteratorFn) {
  const ret = [];
  const executing = new Set();
  for (const item of iterable) {
    const p = Promise.resolve().then(() => iteratorFn(item));
    ret.push(p);
    executing.add(p);
    const clean = () => executing.delete(p);
    p.then(clean).catch(clean);
    if (executing.size >= limit) {
      await Promise.race(executing);
    }
  }
  return Promise.all(ret);
}

/**
 * 默认内存缓存：按 queryKey 记忆化（含 in-flight 去重），TTL 取调用方传入的 staleTime。
 *
 * 历史实现是 no-op（每次调用都直接执行 queryFn），导致 fetchCached 名不副实 ——
 * 同一份 stock_value_em 数据（~708KB）会被 fundamentals / history 两个消费者各拉一次。
 * 这里给出一个有界的内存实现；业务侧仍可通过 createAktoolsProviderForApp 注入 TanStack 缓存。
 *
 * @param {{ maxEntries?: number }} [options]
 */
const createMemoryCache = ({ maxEntries = 32 } = {}) => {
  const store = new Map(); // key -> { promise, expiresAt }
  return {
    async fetch({ queryKey, queryFn, staleTime }) {
      const key = JSON.stringify(queryKey);
      const now = Date.now();

      const hit = store.get(key);
      if (hit && hit.expiresAt > now) return hit.promise;

      const promise = Promise.resolve().then(queryFn);
      const ttl = Number.isFinite(staleTime) && staleTime > 0 ? staleTime : 60 * 1000;
      store.set(key, { promise, expiresAt: now + ttl });

      // 失败不入缓存，便于调用方重试
      promise.catch(() => {
        if (store.get(key)?.promise === promise) store.delete(key);
      });

      // 有界：按插入顺序淘汰最旧条目（非严格 LRU，够用且简单）
      while (store.size > maxEntries) {
        const oldest = store.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        store.delete(oldest);
      }

      return promise;
    },
    /**
     * 清空全部条目。
     * 用途：切换 AKTools 服务地址后必须调用（见 createAktoolsProvider 返回的 clearCache），
     * 否则旧地址的数据会继续按 staleTime 命中（getStockFundamentals 的 TTL 为 24h）。
     */
    clear() {
      store.clear();
    }
  };
};

/** stock_value_em 原始行的内存驻留时长：只需覆盖 fundamentals → history 的先后调用，
 * 长期驻留会为每只股票多占 ~708KB，故不沿用 24h。 */
const STOCK_VALUE_ROWS_CACHE_TTL = 10 * 60 * 1000;

/**
 * 「2026年2季度股票投资明细」→ 可比较的期次序号（year * 4 + quarter）；解析失败返回 -1。
 *
 * fund_portfolio_hold_em 单次返回「指定年份的全部季度」（实测 4 个季度混在一起），
 * 必须按期次挑出最新一期，否则会拿到该年最早一期的持仓。
 */
const parseQuarterRank = (raw) => {
  const m = String(raw || '').match(/(\d{4})\s*年\s*([1-4])\s*季度/);
  if (!m) return -1;
  return Number(m[1]) * 4 + Number(m[2]);
};

/**
 * 从多季度响应中挑出「最新一期」的行。
 * 全部季度解析失败时退化为原数组（由调用方按权重排序决定展示内容）。
 */
const pickLatestQuarterRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  let best = -1;
  for (const row of rows) {
    const rank = parseQuarterRank(row?.['季度']);
    if (rank > best) best = rank;
  }
  if (best < 0) return rows;
  return rows.filter((row) => parseQuarterRank(row?.['季度']) === best);
};

/**
 * 创建 AKTools Provider
 *
 * @param {object} [options]
 * @param {object} [options.client]
 * @param {object} [options.clientOptions]
 * @param {number} [options.concurrency]
 * @param {{ fetch: Function }} [options.cache]
 */
export function createAktoolsProvider(options = {}) {
  const client = options.client || createAktoolsClient(options.clientOptions || {});
  const concurrency = options.concurrency ?? 4;
  // 缓存按 provider 实例隔离（而非模块级单例），避免不同实例互相污染
  const cache = options.cache || createMemoryCache();
  const capabilities = mergeCapabilities(options.capabilities);

  const fetchCached = (cacheKey, queryFn, staleTime) =>
    cache.fetch({ queryKey: ['aktools', ...cacheKey], queryFn, staleTime });

  const searchFund = async (keyword) => {
    if (!isCapabilitySupported(capabilities, 'searchFund')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 searchFund');
    }
    const normalized = String(keyword || '').trim();
    if (!normalized) return [];
    return fetchCached(
      ['searchFund', normalized],
      async () => {
        try {
          const rows = await client.call(AKTOOLS_ENDPOINTS.searchFund);
          if (!Array.isArray(rows)) return [];
          return rows.map(mapSearchFundRow).filter(Boolean);
        } catch (e) {
          if (e instanceof FundNotFoundError) return [];
          throw e;
        }
      },
      AKTOOLS_CACHE_TTL.searchFund
    );
  };

  const getFundDetail = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundDetail')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundDetail');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundDetail', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundDetail, { symbol: c });
        const overview = mapOverviewRows(rows);
        if (!overview || Object.keys(overview).length === 0) {
          throw new FundNotFoundError(`AKTools 未找到基金详情: ${c}`);
        }
        return {
          code: c,
          name: overview['基金名称'] || overview['基金简称'] || null,
          fullName: overview['基金全称'] || null,
          type: overview['基金类型'] || null,
          establishDate: overview['成立时间'] || null,
          company: overview['基金公司'] || null,
          manager: overview['基金经理'] || overview['基金经理人'] || null,
          custodian: overview['托管银行'] || overview['基金托管人'] || null,
          benchmark: overview['业绩比较基准'] || null,
          latestScale: overview['最新规模'] || overview['资产规模'] || null,
          rating: overview['基金评级'] || null
        };
      },
      AKTOOLS_CACHE_TTL.getFundDetail
    );
  };

  const getFundLatestNav = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundLatestNav')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundLatestNav');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundLatestNav', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundLatestNav);
        if (!Array.isArray(rows)) throw new FundNotFoundError(`AKTools latest nav no data: ${c}`);
        const row = rows.find((r) => String(r['基金代码'] || '').trim() === c);
        if (!row) throw new FundNotFoundError(`AKTools 未找到基金 ${c} 净值`);
        const nav = Number(row['单位净值']);
        return {
          code: c,
          nav: Number.isFinite(nav) ? nav : null,
          accumulatedNav: Number.isFinite(Number(row['累计净值'])) ? Number(row['累计净值']) : null,
          dailyReturn: Number.isFinite(Number(row['日增长率'])) ? Number(row['日增长率']) : null,
          date: row['净值日期'] || null,
          source: 'aktools'
        };
      },
      AKTOOLS_CACHE_TTL.getFundLatestNav
    );
  };

  const getFundNavHistory = async (code, sdate, edate) => {
    if (!isCapabilitySupported(capabilities, 'getFundNavHistory')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundNavHistory');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundNavHistory', c, String(sdate || ''), String(edate || '')],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundNavHistory, {
          symbol: c,
          indicator: '单位净值走势'
        });
        if (!Array.isArray(rows) || rows.length === 0) {
          throw new FundNotFoundError(`AKTools 历史净值未找到: ${c}`);
        }
        const list = rows
          .map(mapNavHistoryRow)
          .filter(Boolean)
          .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        const dedup = [];
        const seen = new Set();
        for (let i = list.length - 1; i >= 0; i--) {
          if (seen.has(list[i].date)) continue;
          seen.add(list[i].date);
          dedup.unshift(list[i]);
        }
        if (sdate && edate) {
          return dedup.filter((d) => d.date >= sdate && d.date <= edate);
        }
        return dedup;
      },
      AKTOOLS_CACHE_TTL.getFundNavHistory
    );
  };

  const getFundHoldings = async (code, year) => {
    if (!isCapabilitySupported(capabilities, 'getFundHoldings')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundHoldings');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundHoldings', c, year ? String(year) : 'latest'],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundHoldings, {
          symbol: c,
          date: year ? String(year) : ''
        });
        if (!Array.isArray(rows) || rows.length === 0) {
          return {
            code: c,
            reportDate: null,
            dataDate: null,
            source: 'aktools',
            holdings: []
          };
        }
        const holdings = pickLatestQuarterRows(rows)
          .map(mapHoldingRow)
          .filter(Boolean)
          // fund_portfolio_hold_em 的「占净值比例」是百分数数字（9.61 = 9.61%）；
          // 且 Q1/Q3 只披露前十大、Q2/Q4（半年报/年报）披露全量，行数 10~100 不等，
          // 故必须按权重降序取前 10，不能依赖上游返回顺序。
          .sort((a, b) => {
            const wa = Number.isFinite(a.weight) ? a.weight : -1;
            const wb = Number.isFinite(b.weight) ? b.weight : -1;
            return wb - wa;
          })
          .slice(0, 10);
        const reportDate = holdings[0]?.reportDate || null;
        return {
          code: c,
          reportDate,
          dataDate: reportDate,
          source: 'aktools',
          holdings
        };
      },
      AKTOOLS_CACHE_TTL.getFundHoldings
    );
  };

  const getFundsLatestNavBatch = async (codes) => {
    if (!Array.isArray(codes) || codes.length === 0) return {};
    const results = await asyncPool(concurrency, codes, async (code) => {
      try {
        const v = await getFundLatestNav(code);
        return [code, v];
      } catch (e) {
        return [code, null];
      }
    });
    return Object.fromEntries(results);
  };

  /**
   * 拉取并缓存 stock_value_em 的原始历史行（单只 ~2117 行 / ~708KB）。
   *
   * getStockFundamentals（只取最新行）与 getStockValueHistory（要全序列算分位）
   * 来自同一上游、同一份 payload，因此共用同一个缓存条目 ——
   * 否则同一只股票在一次会话内会被完整拉取两次（每次 ~708KB）。
   *
   * @param {string} s - 已校验的 6 位 A 股代码
   * @returns {Promise<Array<object>>}
   */
  const fetchStockValueRows = (s) =>
    fetchCached(
      ['aktoolsStockValueEm', s],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getStockFundamentals, { symbol: s });
        if (!Array.isArray(rows) || rows.length === 0) {
          throw new FundNotFoundError(`AKTools 未返回单股估值: ${s}`);
        }
        return rows;
      },
      STOCK_VALUE_ROWS_CACHE_TTL
    );

  /**
   * 单股估值指标（A 股 6 位代码）。用于持仓穿透估值。
   *
   * 注意：
   * - AKShare stock_value_em 是历史序列接口，返回约 2100 条日数据
   * - 单次只接受一只股票（不支持 batch），每只股票一次 HTTP 调用
   * - 股息率 / 净利润同比 AKTools 暂无对应接口，固定返回 null（不影响算法）
   * - secid 由调用方传入（业务层从 push2 secid 推导），用于返回值填充
   *
   * @param {string} symbol - A 股 6 位代码，如 "600519"
   * @param {{ secid?: string, market?: 'A'|'HK'|'US', code?: string, name?: string }} [ctx]
   * @returns {Promise<StockFundamental|null>}
   */
  const getStockFundamentals = async (symbol, ctx = {}) => {
    if (!isCapabilitySupported(capabilities, 'getStockFundamentals')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getStockFundamentals');
    }
    const s = String(symbol || '').trim();
    if (!/^\d{6}$/.test(s)) {
      throw new AktoolsError(`stock_value_em 仅接受 A 股 6 位代码: ${symbol}`);
    }
    const rows = await fetchStockValueRows(s);
    const mapped = mapStockFundamentalLatest(rows, { ...ctx, code: s });
    if (!mapped) throw new FundNotFoundError(`AKTools 未返回单股估值: ${s}`);
    return mapped;
  };

  /**
   * 单股估值历史序列（A 股 6 位代码）。用于持仓历史分位计算。
   *
   * 与 getStockFundamentals 使用同一 AKShare 接口（stock_value_em），
   * 区别在于本方法保留全量历史（约 2100 条日数据），按数据日期升序返回；
   * 后者只取最新一行。缓存键独立，避免与「最新行」缓存互相覆盖。
   *
   * @param {string} symbol - A 股 6 位代码，如 "600519"
   * @returns {Promise<Array<{ date: string, price: number|null, pe: number|null, pb: number|null, ps: number|null, peg: number|null }>>}
   */
  const getStockValueHistory = async (symbol) => {
    if (!isCapabilitySupported(capabilities, 'getStockFundamentals')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getStockFundamentals');
    }
    const s = String(symbol || '').trim();
    if (!/^\d{6}$/.test(s)) {
      throw new AktoolsError(`stock_value_em 仅接受 A 股 6 位代码: ${symbol}`);
    }
    const rows = await fetchStockValueRows(s);
    const series = mapStockValueHistory(rows);
    if (series.length === 0) throw new FundNotFoundError(`AKTools 未返回单股估值历史: ${s}`);
    return series;
  };

  /**
   * 单股 ROE（加权净资产收益率，%）。用于持仓穿透估值的 ROE 指标。
   *
   * 数据源：AKShare stock_financial_analysis_indicator（新浪财经-财务指标）。
   * 定位：东财 F10 直连不可用时的兜底数据源，业务层按「先 F10、后本方法」的顺序调用。
   *
   * 接口返回全量历史（实测约 315KB / 103 行），通过 start_year 限定近两年报告期，
   * 将 payload 压到约 30KB；只取最近一期报告的加权 ROE。
   *
   * @param {string} symbol - A 股 6 位代码，如 "600519"
   * @returns {Promise<number|null>}
   */
  const getStockRoe = async (symbol) => {
    if (!isCapabilitySupported(capabilities, 'getStockRoe')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getStockRoe');
    }
    const s = String(symbol || '').trim();
    if (!/^\d{6}$/.test(s)) {
      throw new AktoolsError(`stock_financial_analysis_indicator 仅接受 A 股 6 位代码: ${symbol}`);
    }
    const startYear = String(new Date().getFullYear() - 1);
    return fetchCached(
      ['aktoolsStockRoe', s],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getStockRoe, { symbol: s, start_year: startYear });
        const roe = mapStockRoe(rows);
        if (roe == null) throw new FundNotFoundError(`AKTools 未返回 ROE: ${s}`);
        return roe;
      },
      AKTOOLS_CACHE_TTL.getStockRoe
    );
  };

  /**
   * 港股单股 ROE（股东权益回报率，%）。用于港股持仓穿透估值。
   *
   * 数据源：AKShare stock_hk_financial_indicator_em（东财港股财务指标快照）。
   * 港股无东财 F10 主要财务指标接口，故本方法为港股 ROE 的唯一来源。
   *
   * @param {string} symbol - 港股 4~5 位代码，如 "00700"
   * @returns {Promise<number|null>}
   */
  const getStockHkRoe = async (symbol) => {
    if (!isCapabilitySupported(capabilities, 'getStockHkFinancial')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getStockHkFinancial');
    }
    const s = String(symbol || '').trim();
    if (!/^\d{4,5}$/.test(s)) {
      throw new AktoolsError(`stock_hk_financial_indicator_em 仅接受港股 4~5 位代码: ${symbol}`);
    }
    return fetchCached(
      ['aktoolsStockHkRoe', s],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getStockHkFinancial, { symbol: s });
        const roe = mapStockHkRoe(rows);
        if (roe == null) throw new FundNotFoundError(`AKTools 未返回港股 ROE: ${s}`);
        return roe;
      },
      AKTOOLS_CACHE_TTL.getStockHkFinancial
    );
  };

  /**
   * 美股单股财务指标（ROE / 盈利增速 / 营收增速 / 毛利率）。用于美股持仓穿透估值。
   *
   * 数据源：AKShare stock_financial_us_analysis_indicator_em（东财美股财务指标）。
   * 东财 push2 不提供美股 ROE，且 f185（净利润同比）对美股恒为 0（缺失哨兵值），
   * 因此本方法是美股 ROE 与成长性指标的唯一来源。
   *
   * 注意：该接口只接受 symbol，附加 indicator / period 等参数会返回 500（实测）。
   * 返回值中的 grossMargin 跨行业不可比，业务层不参与打分。
   *
   * @param {string} symbol - 美股代码，如 "AAPL" / "BRK.B"
   * @returns {Promise<{ roe: number|null, epsGrowth: number|null, revenueGrowth: number|null,
   *                     grossMargin: number|null, reportDate: string|null, currency: string|null }>}
   */
  const getStockUsFinancial = async (symbol) => {
    if (!isCapabilitySupported(capabilities, 'getStockUsFinancial')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getStockUsFinancial');
    }
    const s = String(symbol || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9._-]{0,9}$/.test(s)) {
      throw new AktoolsError(`stock_financial_us_analysis_indicator_em 仅接受美股代码: ${symbol}`);
    }
    return fetchCached(
      ['aktoolsStockUsFinancial', s],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getStockUsFinancial, { symbol: s });
        const financial = mapStockUsFinancial(rows);
        if (financial == null) throw new FundNotFoundError(`AKTools 未返回美股财务指标: ${s}`);
        return financial;
      },
      AKTOOLS_CACHE_TTL.getStockUsFinancial
    );
  };

  /**
   * 港股单股估值历史序列（用于历史分位 + 近 1/3 月区间走势）。
   *
   * 数据源：AKShare stock_hk_valuation_baidu（百度股市通），单次只返回一个指标。
   * 仅支持 'pe' / 'pb'（上游「市销率」返回 500，故无港股 psPercentile）。
   *
   * 2026-09-26 由 eniu 切换为本源：eniu 数据止于 2022-07-13，用它算「近 5 年分位」
   * 等于拿 4 年前的区间与今天的值比较；baidu 数据到当日，同时满足分位与区间走势两个用途。
   *
   * @param {string} symbol - 港股 4~5 位代码，如 "00700"
   * @param {'pe'|'pb'} indicatorKey - 领域指标名
   * @returns {Promise<Array<{ date: string, value: number }>>}
   */
  const getStockHkValueHistory = async (symbol, indicatorKey) => {
    if (!isCapabilitySupported(capabilities, 'getStockHkValueHistory')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getStockHkValueHistory');
    }
    const s = String(symbol || '').trim();
    if (!/^\d{4,5}$/.test(s)) {
      throw new AktoolsError(`stock_hk_valuation_baidu 仅接受港股 4~5 位代码: ${symbol}`);
    }
    const indicator = AKTOOLS_HK_VALUATION_INDICATORS[indicatorKey];
    if (!indicator) {
      throw new AktoolsUnsupportedError(`港股估值历史不支持指标: ${indicatorKey}`);
    }
    // 百度要求 5 位补零（00700）；缓存键沿用原始代码，避免 0700 / 00700 重复存储
    const baiduSymbol = s.padStart(5, '0');
    return fetchCached(
      ['aktoolsStockHkValueHistory', s, String(indicatorKey)],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getStockHkValueHistory, {
          symbol: baiduSymbol,
          indicator,
          period: AKTOOLS_HK_VALUATION_PERIOD
        });
        const series = mapStockHkValueHistory(rows, indicatorKey);
        if (series.length === 0) throw new FundNotFoundError(`AKTools 未返回港股估值历史: ${s}`);
        return series;
      },
      AKTOOLS_CACHE_TTL.getStockHkValueHistory
    );
  };

  /**
   * 批量获取单股估值（DataLoader 模式，并发受控）。
   * @param {Array<{ symbol: string, secid?: string, market?: 'A'|'HK'|'US', code?: string, name?: string }>} targets
   * @returns {Promise<Record<string, StockFundamental|null>>}  key = symbol
   */
  const getStockFundamentalsBatch = async (targets) => {
    if (!Array.isArray(targets) || targets.length === 0) return {};
    const entries = await asyncPool(concurrency, targets, async (t) => {
      try {
        const v = await getStockFundamentals(t.symbol, t);
        return [t.symbol, v];
      } catch (e) {
        return [t.symbol, null];
      }
    });
    return Object.fromEntries(entries);
  };

  // --------------------------------------------------------------------------
  // 基金档案（2026-10-30 新增，联调结果见 aktools-capabilities.js）
  // --------------------------------------------------------------------------

  /**
   * 基金基本概况（fund_overview_em）。
   *
   * 与 getFundDetail（fund_individual_basic_info_xq）的分工：
   *   - getFundDetail 返回 item/value 对，含「基金评级」「最新规模」，但**不含任何费率**；
   *   - 本方法返回中文键对象，是管理费/托管费/销售服务费/净资产规模/成立日/业绩基准的唯一来源。
   * 两者字段互为补充，调用方按需合并，不要互相替代。
   */
  const getFundOverview = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundOverview')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundOverview');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundOverview', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundOverview, { symbol: c });
        const snapshot = mapFundOverviewSnapshot(rows);
        if (!snapshot) throw new FundNotFoundError(`AKTools 未返回基金概况: ${c}`);
        return { code: c, ...snapshot, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getFundOverview
    );
  };

  /**
   * 申购/赎回费率阶梯（fund_individual_detail_info_xq）。
   *
   * 为什么不并行调用 fund_fee_em：该接口在本实例上「申购费率」返回 0 行，
   * 而 detail_info_xq 一次即给出买入阶梯 + 卖出阶梯 + 其他费用，口径也更接近 App 里展示的「分档费率」。
   */
  const getFundFeeTiers = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundFeeTiers')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundFeeTiers');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundFeeTiers', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundFeeTiers, { symbol: c });
        // 空数组是合法结果（货币基金/部分 C 类无阶梯），交给调用方判断 hasTiers
        return mapFundFeeTiers(rows, { code: c });
      },
      AKTOOLS_CACHE_TTL.getFundFeeTiers
    );
  };

  /**
   * 分红送配明细（fund_open_fund_info_em，indicator=分红送配详情）。
   * 无分红基金上游返回空数组，此处归一化为空 items，由 UI 显示「暂无分红记录」。
   */
  const getFundDividendDetail = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundDividendDetail')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundDividendDetail');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundDividendDetail', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundDividendDetail, {
          symbol: c,
          indicator: '分红送配详情'
        });
        const items = mapFundDividendDetailRows(rows);
        return {
          code: c,
          items,
          latest: items[0] || null,
          source: 'aktools',
          fetchedAt: Date.now()
        };
      },
      AKTOOLS_CACHE_TTL.getFundDividendDetail
    );
  };

  /**
   * 同业位置（fund_individual_achievement_xq）：区间收益 / 最大回撤 / 同类排名。
   * 排名文本形如「93/1138」，mapper 已折算 percentile（越小越靠前）。
   */
  const getFundAchievement = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundAchievement')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundAchievement');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundAchievement', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundAchievement, { symbol: c });
        const mapped = mapFundAchievementRows(rows);
        if (mapped.windows.length === 0) throw new FundNotFoundError(`AKTools 未返回业绩数据: ${c}`);
        return { code: c, ...mapped };
      },
      AKTOOLS_CACHE_TTL.getFundAchievement
    );
  };

  /**
   * 持有盈利概率（fund_individual_profit_probability_xq）。
   * 上游只有 4 行（满 6 个月 / 1 年 / 2 年 / 3 年），属于「持有时长 → 盈利概率」的经验分布。
   */
  const getFundProfitProbability = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundProfitProbability')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundProfitProbability');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundProfitProbability', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundProfitProbability, { symbol: c });
        const items = mapFundProfitProbabilityRows(rows);
        return { code: c, items, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getFundProfitProbability
    );
  };

  /**
   * 行业配置（fund_portfolio_industry_allocation_em）。
   * ⚠️ date 必须显式传空串才取「最新披露期」，省略参数会落到 AKShare 默认年份（静默陈旧）。
   */
  const getFundIndustryAllocation = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundIndustryAllocation')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundIndustryAllocation');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundIndustryAllocation', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundIndustryAllocation, {
          symbol: c,
          date: ''
        });
        // 上游一次返回多个报告期，必须只保留最新一期
        const items = pickLatestDatedItems(mapFundIndustryRows(rows));
        return {
          code: c,
          items,
          reportDate: items.find((i) => i.reportDate)?.reportDate || null,
          source: 'aktools',
          fetchedAt: Date.now()
        };
      },
      AKTOOLS_CACHE_TTL.getFundIndustryAllocation
    );
  };

  /**
   * 债券持仓（fund_portfolio_bond_hold_em）。
   * 与股票持仓互补：债券型/固收+ 基金的 FundMNInverstPosition 股票列表常为空，
   * 组合里真正的风险敞口在债券侧。
   */
  const getFundBondHoldings = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundBondHoldings')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundBondHoldings');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundBondHoldings', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundBondHoldings, {
          symbol: c,
          date: ''
        });
        const items = pickLatestDatedItems(mapFundBondRows(rows));
        return {
          code: c,
          items,
          reportDate: items.find((i) => i.reportDate)?.reportDate || null,
          source: 'aktools',
          fetchedAt: Date.now()
        };
      },
      AKTOOLS_CACHE_TTL.getFundBondHoldings
    );
  };

  /**
   * 重大变动 / 本季调仓（fund_portfolio_change_em）。
   * @param {string} code
   * @param {'buy'|'sell'} [side] - 累计买入 / 累计卖出
   */
  const getFundPortfolioChange = async (code, side = 'buy') => {
    if (!isCapabilitySupported(capabilities, 'getFundPortfolioChange')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundPortfolioChange');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    const indicator = side === 'sell' ? '累计卖出' : '累计买入';
    return fetchCached(
      ['fundPortfolioChange', c, indicator],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundPortfolioChange, {
          symbol: c,
          indicator,
          date: ''
        });
        const items = pickLatestDatedItems(mapFundChangeRows(rows, side));
        return {
          code: c,
          indicator,
          items,
          reportDate: items.find((i) => i.reportDate)?.reportDate || null,
          source: 'aktools',
          fetchedAt: Date.now()
        };
      },
      AKTOOLS_CACHE_TTL.getFundPortfolioChange
    );
  };

  /**
   * 从多为「按期披露」的列表里挑出最新一期。
   *
   * fund_portfolio_industry_allocation_em / fund_portfolio_bond_hold_em / fund_portfolio_change_em
   * 都会把**多个报告期**混在一个响应里（实测行业配置一次返回 3 个季度），
   * 若不过滤会出现同一行业重复三行、权重互相矛盾。
   */
  const pickLatestDatedItems = (items) => {
    if (!Array.isArray(items) || items.length === 0) return [];
    let best = '';
    for (const item of items) {
      const d = item?.reportDate;
      if (typeof d === 'string' && d > best) best = d;
    }
    if (!best) return items;
    return items.filter((item) => item.reportDate === best);
  };

  /**
   * 全市场基金业绩排行（fund_open_fund_rank_em）。
   *
   * 与 getFundAchievement 的分工：
   *   - getFundAchievement 回答「这只基金在同类里排多少」（如 93/1138），单只粒度；
   *   - 本方法回答「全市场谁涨得最多」，一次给出某分类下**全部**基金的区间收益，
   *     用于 MarketTab 的「业绩排行」发现基金，是项目里唯一缺失的全市场跨周期榜单。
   *
   * ⚠️ 上游没有分页/排序参数：AKShare 在源码里硬编码 pn=30000，东财的 `sc` 排序参数
   *    也无法通过 AKTools 透传（AKTools 只按函数签名拼 query），所以每次调用都是该分类全量。
   *    体积/耗时：股票型 413KB/0.7s、QDII 85KB/0.3s、混合型 3.2MB/3.4s、全部 7.8MB/8.2s。
   *    ⇒ 调用方必须依赖 TTL 缓存，不要在滚动/翻页等交互里重复触发。
   *
   * @param {{ symbol?: string, limit?: number }} [options]
   *   symbol 取 AKTOOLS_FUND_RANK_SYMBOLS（默认「股票型」：体量小且是主动权益主战场）
   *   limit 仅用于截断返回（缓存仍保留全量），供「只要前 N 名」的场景省内存
   * @returns {Promise<{ symbol: string, rows: Array<object>, total: number,
   *                     dataDate: string|null, source: string, fetchedAt: number }>}
   */
  const getFundRankOpen = async ({ symbol, limit } = {}) => {
    if (!isCapabilitySupported(capabilities, 'getFundRank')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundRank');
    }
    const s = String(symbol || '股票型').trim() || '股票型';
    if (!AKTOOLS_FUND_RANK_SYMBOLS.includes(s)) {
      throw new AktoolsError(`不支持的排行分类: ${s}（可选 ${AKTOOLS_FUND_RANK_SYMBOLS.join('/')}）`);
    }

    const result = await fetchCached(
      ['fundRankOpen', s],
      async () => {
        const raw = await client.call(AKTOOLS_ENDPOINTS.getFundRank, { symbol: s });
        const rows = mapFundRankRows(raw);
        if (rows.length === 0) {
          throw new AktoolsError(`AKTools 未返回排行数据: ${s}`);
        }
        // 各分类的净值日期可能不同（QDII 常落后一天），取最大日期作为整表的「数据日期」
        let dataDate = null;
        for (const row of rows) {
          if (row.date && (!dataDate || row.date > dataDate)) dataDate = row.date;
        }
        return { symbol: s, rows, total: rows.length, dataDate, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getFundRank
    );

    if (Number.isFinite(limit) && limit > 0 && limit < result.rows.length) {
      return { ...result, rows: result.rows.slice(0, limit) };
    }
    return result;
  };

  /**
   * 全市场盘中估值表（fund_value_estimation_em）。
   *
   * 用于替代已下线的东财估值榜 JSONP（`api.fund.eastmoney.com/FundGuZhi/GetFundGZList`
   * 现在恒返回 ErrCode -1「暂无数据」），也是原 Supabase Edge Function
   * `fund-valuation-ranking` 的上游 —— 所以那个函数同样取不到数据。
   *
   * 一次返回整表（实测 782 行 / 266KB / ~3.6s），排序与分页全部由调用方在本地完成：
   *   - 按 estChange 排序 → 估值涨幅榜 / 估值跌幅榜
   *   - 按 navChange 排序 → 实际涨幅榜
   *   - 按 |deviation| 排序 → 估值偏差榜（估算与实际偏离最大的基金）
   *
   * ⚠️ 上游只支持 symbol=全部：股票型/混合型/指数型/债券型/QDII 传进去均返回 0 行，
   *    FOF 直接报参数错误。故本方法不接受 symbol，避免把非法参数透传给上游。
   *
   * @param {{ limit?: number }} [options]
   * @returns {Promise<{ rows: Array<object>, total: number, dataDate: string|null,
   *                     source: string, fetchedAt: number }>}
   */
  const getFundValuationRank = async ({ limit } = {}) => {
    if (!isCapabilitySupported(capabilities, 'getFundValuationRank')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundValuationRank');
    }

    const result = await fetchCached(
      ['fundValuationRank'],
      async () => {
        const raw = await client.call(AKTOOLS_ENDPOINTS.getFundValuationRank);
        const rows = mapFundValuationRows(raw);
        if (rows.length === 0) {
          throw new AktoolsError('AKTools 未返回估值数据（可能是节假日上游未更新）');
        }
        let dataDate = null;
        for (const row of rows) {
          if (row.date && (!dataDate || row.date > dataDate)) dataDate = row.date;
        }
        return { rows, total: rows.length, dataDate, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getFundValuationRank
    );

    if (Number.isFinite(limit) && limit > 0 && limit < result.rows.length) {
      return { ...result, rows: result.rows.slice(0, limit) };
    }
    return result;
  };

  /**
   * 行业 / 概念板块行情 + 今日主力净流入（热门板块）。
   *
   * 两个上游合并而成：
   *   1. stock_board_industry_name_em / stock_board_concept_name_em —— 涨跌幅、领涨股
   *   2. stock_sector_fund_flow_rank(indicator='今日', sector_type=行业资金流/概念资金流) —— 净流入
   * 资金流按「板块名」合并（两张表同源东财，名称一致），缺数据的板块 net_inflow 为 null。
   *
   * @param {{ type?: 'industry'|'concept' }} [options]
   * @returns {Promise<{ type: string, rows: Array<object>, total: number, source: string, fetchedAt: number }>}
   */
  const getSectorBoards = async ({ type = 'industry' } = {}) => {
    if (!isCapabilitySupported(capabilities, 'getSectorBoard')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getSectorBoard');
    }
    const sectorType = type === 'concept' ? 'concept' : 'industry';
    const boardEndpoint =
      sectorType === 'concept' ? AKTOOLS_ENDPOINTS.getSectorBoardConcept : AKTOOLS_ENDPOINTS.getSectorBoardIndustry;
    const flowType = sectorType === 'concept' ? '概念资金流' : '行业资金流';

    return fetchCached(
      ['sectorBoards', sectorType],
      async () => {
        const [boardRaw, flowRaw] = await Promise.all([
          client.call(boardEndpoint),
          // 资金流是加分项：失败不该拖垮整个板块列表，故单独兜底为空数组
          client.call(AKTOOLS_ENDPOINTS.getSectorFundFlow, { indicator: '今日', sector_type: flowType }).catch(() => [])
        ]);
        const boards = mergeSectorNetInflow(mapSectorBoardRows(boardRaw, sectorType), mapSectorFundFlowRows(flowRaw));
        if (boards.length === 0) {
          throw new AktoolsError(`AKTools 未返回板块数据: ${sectorType}`);
        }
        return { type: sectorType, rows: boards, total: boards.length, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getSectorBoard
    );
  };

  // ==========================================================================
  // 市场资讯（快讯页）
  //
  // 8 个方法的共同点：返回「归一化条目数组」，上游空表就是 []（资讯为空是合法状态，
  // 不像板块那样需要抛错）。所有方法都接受 { force }：跳过本 Provider 的内存缓存直连上游，
  // 用于「用户点刷新」——否则 60s 内的刷新会被缓存吃掉，按钮看起来像坏了。
  // ⚠️ force 路径不写回缓存（缓存抽象没有这个接口），下一次非 force 调用仍可能读到旧值。
  // ==========================================================================

  /**
   * 资讯类取数：能力守卫 → 取数 → 映射。
   * @param {{ capability: string, endpoint: string, params?: object, cacheKey: Array,
   *           ttl: number, mapper: Function, options?: object, force?: boolean }} args
   */
  const fetchNewsFeed = async ({ capability, endpoint, params, cacheKey, ttl, mapper, options, force }) => {
    if (!isCapabilitySupported(capabilities, capability)) {
      throw new AktoolsUnsupportedError(`AKTools Provider 未启用 ${capability}`);
    }
    const run = async () => {
      const rows = await client.call(endpoint, params);
      return mapNewsRows(rows, mapper, options);
    };
    if (force) return run();
    return fetchCached(cacheKey, run, ttl);
  };

  /** 联播日期归一：'2026-11-10' / '20261110' → '20261110'；非法返回 null */
  const normalizeCctvDate = (raw) => {
    const s = String(raw || '').trim();
    if (/^\d{8}$/.test(s)) return s;
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? `${m[1]}${m[2]}${m[3]}` : null;
  };

  /** 财联社电报（stock_info_global_cls）：symbol=全部 / 重点，单次 20 条，无外链 */
  const getMarketFlashCls = async ({ important = false, force = false } = {}) =>
    fetchNewsFeed({
      capability: 'getMarketFlashCls',
      endpoint: AKTOOLS_ENDPOINTS.getMarketFlashCls,
      params: { symbol: important ? '重点' : '全部' },
      cacheKey: ['marketFlashCls', important ? 'important' : 'all'],
      ttl: AKTOOLS_CACHE_TTL.getMarketFlashCls,
      mapper: mapMarketFlashClsRow,
      options: { important },
      force
    });

  /** 东财全球财经快讯（stock_info_global_em）：单次 200 条 */
  const getMarketFlashEm = async ({ force = false } = {}) =>
    fetchNewsFeed({
      capability: 'getMarketFlashEm',
      endpoint: AKTOOLS_ENDPOINTS.getMarketFlashEm,
      cacheKey: ['marketFlashEm'],
      ttl: AKTOOLS_CACHE_TTL.getMarketFlashEm,
      mapper: mapMarketFlashEmRow,
      force
    });

  /** 新浪财经 7x24（stock_info_global_sina）：单次 20 条，标题从正文派生 */
  const getMarketFlashSina = async ({ force = false } = {}) =>
    fetchNewsFeed({
      capability: 'getMarketFlashSina',
      endpoint: AKTOOLS_ENDPOINTS.getMarketFlashSina,
      cacheKey: ['marketFlashSina'],
      ttl: AKTOOLS_CACHE_TTL.getMarketFlashSina,
      mapper: mapMarketFlashSinaRow,
      force
    });

  /** 同花顺全球财经直播（stock_info_global_ths）：单次 20 条 */
  const getMarketFlashThs = async ({ force = false } = {}) =>
    fetchNewsFeed({
      capability: 'getMarketFlashThs',
      endpoint: AKTOOLS_ENDPOINTS.getMarketFlashThs,
      cacheKey: ['marketFlashThs'],
      ttl: AKTOOLS_CACHE_TTL.getMarketFlashThs,
      mapper: mapMarketFlashThsRow,
      force
    });

  /** 富途牛牛快讯（stock_info_global_futu）：单次 50 条 */
  const getMarketFlashFutu = async ({ force = false } = {}) =>
    fetchNewsFeed({
      capability: 'getMarketFlashFutu',
      endpoint: AKTOOLS_ENDPOINTS.getMarketFlashFutu,
      cacheKey: ['marketFlashFutu'],
      ttl: AKTOOLS_CACHE_TTL.getMarketFlashFutu,
      mapper: mapMarketFlashFutuRow,
      force
    });

  /**
   * 东财财经早餐（stock_info_cjzc_em）：单次返回**全部历史**（实测约 343 期）。
   * 裁剪到最新 N 期由业务层负责（app/api/fund.js），Provider 只做映射，保持数据完整。
   */
  const getFinanceBreakfast = async ({ force = false } = {}) =>
    fetchNewsFeed({
      capability: 'getFinanceBreakfast',
      endpoint: AKTOOLS_ENDPOINTS.getFinanceBreakfast,
      cacheKey: ['financeBreakfast'],
      ttl: AKTOOLS_CACHE_TTL.getFinanceBreakfast,
      mapper: mapBreakfastRow,
      force
    });

  /** 财新数据通精选（stock_news_main_cx）：100 条，无时间字段 */
  const getCaixinHighlights = async ({ force = false } = {}) =>
    fetchNewsFeed({
      capability: 'getCaixinHighlights',
      endpoint: AKTOOLS_ENDPOINTS.getCaixinHighlights,
      cacheKey: ['caixinHighlights'],
      ttl: AKTOOLS_CACHE_TTL.getCaixinHighlights,
      mapper: mapCaixinRow,
      force
    });

  /**
   * 新闻联播文字稿（news_cctv）：按日期取单日，数据从 2016-03-30 至今。
   * @param {string} date 'YYYY-MM-DD' 或 'YYYYMMDD'（必填，上游没有「最新」语义）
   */
  const getCctvNews = async (date, { force = false } = {}) => {
    const normalized = normalizeCctvDate(date);
    if (!normalized) throw new AktoolsError('新闻联播需要指定日期（YYYYMMDD）');
    return fetchNewsFeed({
      capability: 'getCctvNews',
      endpoint: AKTOOLS_ENDPOINTS.getCctvNews,
      params: { date: normalized },
      cacheKey: ['cctvNews', normalized],
      ttl: AKTOOLS_CACHE_TTL.getCctvNews,
      mapper: mapCctvRow,
      force
    });
  };

  /**
   * 指数 PE/PB 月频序列（乐咕乐股：stock_index_pe_lg + stock_index_pb_lg）。
   *
   * - symbol 只接受 AKTOOLS_LG_INDEX_SYMBOLS 里的 6 个宽基中文名；未命中**返回 null 而不是抛错**
   *   （UI 按 null 隐藏区块，不会把「该指数无估值数据」显示成「加载失败」）。
   * - 两个接口并发请求，按日期对齐成一条序列（261 个月频点，约 30KB）。
   * - 分位由调用方按窗口计算（见 app/lib/indexValuation.js），本层只给原始序列。
   */
  const getIndexValuationLg = async (symbol) => {
    if (!isCapabilitySupported(capabilities, 'getIndexValuationLg')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getIndexValuationLg');
    }
    const name = String(symbol || '').trim();
    if (!AKTOOLS_LG_INDEX_SYMBOLS.includes(name)) return null;
    return fetchCached(
      ['indexValuationLg', name],
      async () => {
        const [peRows, pbRows] = await Promise.all([
          client.call(AKTOOLS_ENDPOINTS.getIndexPeLg, { symbol: name }),
          client.call(AKTOOLS_ENDPOINTS.getIndexPbLg, { symbol: name })
        ]);
        const rows = mergeIndexValuationRows(mapIndexPeRows(peRows), mapIndexPbRows(pbRows));
        if (rows.length === 0) return null;
        const latest = rows[rows.length - 1];
        return {
          symbol: name,
          rows,
          latest,
          dataDate: latest.date,
          source: 'aktools',
          fetchedAt: Date.now()
        };
      },
      AKTOOLS_CACHE_TTL.getIndexPeLg
    );
  };

  /**
   * 全 A 估值温度（乐咕乐股：stock_a_ttm_lyr + stock_a_all_pb）。
   * 上游直接给出全历史/近十年分位（0~1 小数），本层不再自算；两接口都空时返回 null。
   */
  const getMarketTemperature = async () => {
    if (!isCapabilitySupported(capabilities, 'getMarketTemperature')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getMarketTemperature');
    }
    return fetchCached(
      ['marketTemperature'],
      async () => {
        const [peRows, pbRows] = await Promise.all([
          client.call(AKTOOLS_ENDPOINTS.getMarketPeTtm, {}),
          client.call(AKTOOLS_ENDPOINTS.getMarketPb, {})
        ]);
        const snapshot = mapMarketTemperature(peRows, pbRows);
        if (!snapshot) return null;
        return { ...snapshot, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getMarketPeTtm
    );
  };

  /**
   * 市场赚钱效应 / 涨跌家数（乐咕乐股：stock_market_activity_legu，~429B）。
   * 盘中分钟级变化；「活跃度」「统计日期」由 mapper 归一。
   */
  const getMarketBreadth = async () => {
    if (!isCapabilitySupported(capabilities, 'getMarketBreadth')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getMarketBreadth');
    }
    return fetchCached(
      ['marketBreadth'],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getMarketBreadth, {});
        const snapshot = mapMarketBreadth(rows);
        if (!snapshot) return null;
        return { ...snapshot, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getMarketBreadth
    );
  };

  /**
   * 全量交易日（新浪：tool_trade_date_hist_sina，1990-12-19 起 8797 行 / 360KB）。
   *
   * ⚠️ 上游只到 2026-12-31；跨年查询必须由业务层回退 jsDelivr chinese-days
   * （见 app/lib/tradingCalendar.js 的 getAktoolsTradeDateSet）。
   */
  const getTradeDates = async () => {
    if (!isCapabilitySupported(capabilities, 'getTradeCalendar')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getTradeCalendar');
    }
    return fetchCached(
      ['tradeCalendar'],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getTradeCalendar, {});
        const dates = mapTradeDates(rows);
        if (dates.length === 0) return null;
        return {
          dates,
          first: dates[0],
          last: dates[dates.length - 1],
          count: dates.length,
          source: 'aktools',
          fetchedAt: Date.now()
        };
      },
      AKTOOLS_CACHE_TTL.getTradeCalendar
    );
  };

  /**
   * 单基金风险指标（雪球：fund_individual_analysis_xq）。
   * 3 行（近1年/近3年/近5年）：年化波动率 / 年化夏普 / 最大回撤 / 较同类风险收益比 / 较同类抗风险波动。
   *
   * ⚠️ 雪球口径，与本地 app/lib/fundMetrics.js 自算结果不同，UI 必须标注来源与口径。
   */
  const getFundRiskMetrics = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundRiskMetrics')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundRiskMetrics');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundRiskMetrics', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundRiskMetrics, { symbol: c });
        const items = mapFundRiskMetricsRows(rows);
        if (items.length === 0) return null;
        return { code: c, items, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getFundRiskMetrics
    );
  };

  /**
   * 单基金资产配置（雪球：fund_individual_detail_hold_xq）。
   * 4 行（股票/债券/现金/其他 + 仓位占比），仅作东财 pingzhongdata 缺失时的兜底。
   */
  const getFundAssetAllocationXq = async (code) => {
    if (!isCapabilitySupported(capabilities, 'getFundAssetAllocationXq')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getFundAssetAllocationXq');
    }
    const c = String(code || '').trim();
    if (!c) throw new AktoolsError('基金代码为空');
    return fetchCached(
      ['fundAssetAllocationXq', c],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getFundAssetAllocation, { symbol: c });
        const allocation = mapFundAssetAllocationRows(rows);
        if (!allocation) return null;
        return { code: c, ...allocation, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getFundAssetAllocation
    );
  };

  /**
   * 宏观利率快照：国债收益率 + CPI + LPR + M2 + PMI，5 个接口并发（首次约 4.6s）。
   *
   * 用 allSettled 而非 all：任一源挂掉仍返回其余指标（UI 按字段缺失逐项隐藏）。
   * 5 个源全空才返回 null。
   */
  const getMacroSnapshot = async () => {
    if (!isCapabilitySupported(capabilities, 'getMacroSnapshot')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getMacroSnapshot');
    }
    return fetchCached(
      ['macroSnapshot'],
      async () => {
        const [bond, cpi, lpr, money, pmi] = await Promise.allSettled([
          client.call(AKTOOLS_ENDPOINTS.getMacroBondRate, {}).then(mapMacroBondRateRows),
          client.call(AKTOOLS_ENDPOINTS.getMacroCpi, {}).then(mapMacroCpiRows),
          client.call(AKTOOLS_ENDPOINTS.getMacroLpr, {}).then(mapMacroLprRows),
          client.call(AKTOOLS_ENDPOINTS.getMacroMoneySupply, {}).then(mapMacroMoneySupplyRows),
          client.call(AKTOOLS_ENDPOINTS.getMacroPmi, {}).then(mapMacroPmiRows)
        ]);
        const unwrap = (r) => (r.status === 'fulfilled' ? r.value : null);
        const snapshot = {
          bondRate: unwrap(bond),
          cpi: unwrap(cpi),
          lpr: unwrap(lpr),
          moneySupply: unwrap(money),
          pmi: unwrap(pmi)
        };
        const hasAny = Object.values(snapshot).some(Boolean);
        if (!hasAny) return null;
        return { ...snapshot, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getMacroBondRate
    );
  };

  /**
   * 中证官方指数估值（stock_zh_index_value_csindex）：只补「股息率」。
   * symbol 传乐咕宽基名（如「沪深300」），内部映射到中证代码（000300）；未登记返回 null。
   */
  const getIndexDividendCsindex = async (symbol) => {
    if (!isCapabilitySupported(capabilities, 'getIndexDividendCsindex')) {
      throw new AktoolsUnsupportedError('AKTools Provider 未启用 getIndexDividendCsindex');
    }
    const name = String(symbol || '').trim();
    const code = AKTOOLS_INDEX_CSINDEX_CODES[name];
    if (!code) return null;
    return fetchCached(
      ['indexDividendCsindex', code],
      async () => {
        const rows = await client.call(AKTOOLS_ENDPOINTS.getIndexValueCsindex, { symbol: code });
        const latest = mapIndexDividendCsindexRows(rows);
        if (!latest) return null;
        return { ...latest, symbol: name, csindexCode: code, source: 'aktools', fetchedAt: Date.now() };
      },
      AKTOOLS_CACHE_TTL.getIndexValueCsindex
    );
  };

  const healthCheck = async () => client.healthCheck();

  return {
    metadata: AKTOOLS_METADATA,
    capabilities,
    searchFund,
    getFundDetail,
    getFundLatestNav,
    getFundNavHistory,
    getFundHoldings,
    getFundsLatestNavBatch,
    getFundOverview,
    getFundRankOpen,
    getFundValuationRank,
    getSectorBoards,
    getFundFeeTiers,
    getFundDividendDetail,
    getFundAchievement,
    getFundProfitProbability,
    getFundIndustryAllocation,
    getFundBondHoldings,
    getFundPortfolioChange,
    getStockFundamentals,
    getStockFundamentalsBatch,
    getStockValueHistory,
    getStockRoe,
    getStockHkRoe,
    getStockHkValueHistory,
    getStockUsFinancial,
    getMarketFlashCls,
    getMarketFlashEm,
    getMarketFlashSina,
    getMarketFlashThs,
    getMarketFlashFutu,
    getFinanceBreakfast,
    getCaixinHighlights,
    getCctvNews,
    getIndexValuationLg,
    getMarketTemperature,
    getMarketBreadth,
    getTradeDates,
    getFundRiskMetrics,
    getFundAssetAllocationXq,
    getMacroSnapshot,
    getIndexDividendCsindex,
    healthCheck,
    /**
     * 清空本实例承载的全部缓存。
     *
     * 业务侧「切换 AKTools 服务地址」时必须调用：默认 provider 用的是实例内内存缓存
     * （options.cache 未注入时走 createMemoryCache），它不受 TanStack 的 removeQueries 影响，
     * 残留条目会让旧地址的数据继续被返回（最长 staleTime，如 getStockFundamentals = 24h）。
     *
     * 注入 TanStack 缓存（createAktoolsProviderForApp）时本方法为空操作，
     * 由调用方另行清理对应 query key（见 app/providers/aktools/index.js 的 resetAktoolsCaches）。
     */
    clearCache: () => {
      try {
        cache.clear?.();
      } catch {
        // 忽略：清缓存失败不应影响保存流程
      }
    }
  };
}

/**
 * 为业务侧构造默认 Provider（带 TanStack Query 缓存）。
 * 该函数必须在浏览器 / 有完整模块解析的环境下被调用。
 *
 * 实现：动态 import 项目内的 get-query-client 与 query-keys，避免 Node ESM 加载时找不到 Next.js alias。
 */
export async function createAktoolsProviderForApp(options = {}) {
  let getQueryClient = null;
  let qk = null;
  try {
    const mod1 = await import('@/app/lib/get-query-client.js');
    getQueryClient = mod1.getQueryClient;
  } catch {
    // SSR / 测试环境可能没有路径别名
  }
  try {
    qk = await import('@/app/lib/query-keys.js');
  } catch {
    // 同上
  }

  const cache = {
    async fetch({ queryKey, queryFn, staleTime }) {
      if (!getQueryClient || !qk) return queryFn();
      const qc = getQueryClient();
      // cacheKey 形如 ['aktools', 'searchFund', '110022'] → aktoolsSearchFund('110022')
      const rest = queryKey.slice(2);
      const factory = qk[queryKey[1]];
      const actualKey = typeof factory === 'function' ? factory(...rest) : queryKey;
      return qc.fetchQuery({ queryKey: actualKey, queryFn, staleTime });
    }
  };
  return createAktoolsProvider({ ...options, cache });
}

export const defaultAktoolsProvider = createAktoolsProvider();

/**
 * 业务层统一调用入口（推荐 import）。
 *
 * 与 defaultAktoolsProvider 等价；能力开关见 aktools-capabilities.js 的 DEFAULT_CAPABILITIES
 * （当前已开启 getStockFundamentals、getFundDetail，其余默认关闭）。
 * 如需调整某个能力，请修改 DEFAULT_CAPABILITIES 或通过 settingsStore 增加配置项，
 * 并在调用方（如 app/api/fund.js 的 fetchStockFundamentalsBatched）中根据能力
 * 是否启用决定走 AKTools 还是 fallback 到原东财 push2 实现。
 *
 * 启用方式（生产）：
 *   const provider = createAktoolsProvider({
 *     capabilities: { getStockFundamentals: true }
 *   });
 */
export const AKTOOLS_PROVIDER = defaultAktoolsProvider;
