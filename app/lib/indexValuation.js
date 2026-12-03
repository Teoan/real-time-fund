/**
 * 指数估值序列 → 当前 PE/PB + 历史分位
 *
 * 数据来源：AKTools `stock_index_pe_lg` / `stock_index_pb_lg`（乐咕乐股），月频 261 个点
 * （2005-04-29 起）。上游**只支持 6 个宽基**，白名单见 AKTOOLS_LG_INDEX_SYMBOLS。
 *
 * 解决的问题：
 *   指数基金的持仓穿透只能拿到「前十大权重股」（app/api/fund.js 里 slice(0, 10)），
 *   对沪深300/中证500 这类宽基来说，前十大的加权估值完全不能代表指数整体。
 *   本模块把指数级 PE/PB 与其历史分位补上，口径统一、样本完整。
 *
 * 设计边界：
 *   - 纯函数：不取数、不缓存、不触碰 window（取数在 app/api/fund.js 的 fetchIndexValuation）
 *   - 分位口径复用 valuationEngine.computePercentile（与 App 内其它估值分位一致：
 *     「样本中小于当前值的占比 × 100」）
 *   - 样本不足返回 null，绝不用 3 个点算出「0% 分位」这种误导性结论
 *   - 数据是**月频**，只能回答「现在贵不贵」，不能回答「今天涨跌」；UI 必须标注数据日期
 */

import lodash from 'lodash';

import { computePercentile } from './valuationEngine.js';
import {
  AKTOOLS_INDEX_CSINDEX_CODES,
  AKTOOLS_LG_INDEX_ALIASES,
  AKTOOLS_LG_INDEX_SYMBOLS
} from '../providers/aktools/aktools-config.js';

const { isArray, isNumber, isString } = lodash;

/** 近 5 年分位窗口（月频 → 60 个点） */
export const INDEX_VALUATION_WINDOW_MONTHS = 60;

/** 计算分位所需的最少样本数（少于该值直接不展示分位） */
export const INDEX_VALUATION_MIN_SAMPLE = 12;

/** 「跟踪标的」里常见的修饰后缀，归一时需要剥离 */
const TRACKING_SUFFIXES = [
  '全收益指数',
  '全收益',
  '净收益指数',
  '净收益',
  '价格指数',
  '等权重指数',
  '等权重',
  '等权',
  '指数',
  'ETF联接基金',
  'ETF联接',
  'ETF',
  '联接基金',
  '联接',
  '发起式',
  '基金',
  '人民币',
  '美元',
  'A类',
  'C类'
];

/**
 * 归一「跟踪标的」文案：去空格、去括号内容、反复剥离修饰后缀。
 *
 * 例：
 *   '沪深300指数'            → '沪深300'
 *   '中证500指数(000905)'    → '中证500'
 *   '创业板50指数(399673)'   → '创业板50'
 *   '中证 800 指数(000906)'  → '中证800'
 *   '中证500低波动指数'      → '中证500低波动'（不匹配白名单 → 返回 null，UI 隐藏）
 */
const normalizeTrackingName = (raw) => {
  if (!isString(raw)) return null;
  let text = raw.replace(/\s+/gu, '');
  if (!text) return null;
  // 去掉括号/方括号里的代码或全称
  text = text.split(/[（(【[]/u)[0];
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of TRACKING_SUFFIXES) {
      if (text.length > suffix.length && text.endsWith(suffix)) {
        text = text.slice(0, -suffix.length);
        changed = true;
      }
    }
  }
  return text || null;
};

/**
 * 「跟踪标的」文案 → 乐咕宽基名（'沪深300' 等），匹配不上返回 null。
 *
 * 上层拿到 null 应当**完全不发请求并隐藏估值区块**，不要显示「暂未开放」——
 * 那会让用户以为功能坏了，而实际上只是该指数没有数据源。
 *
 * @param {string} trackingIndex - fund_overview_em 的「跟踪标的」原文
 * @returns {string|null}
 */
export const resolveLgIndexSymbol = (trackingIndex) => {
  const normalized = normalizeTrackingName(trackingIndex);
  if (!normalized) return null;
  for (const symbol of AKTOOLS_LG_INDEX_SYMBOLS) {
    const aliases = AKTOOLS_LG_INDEX_ALIASES[symbol] || [symbol];
    const matched = aliases.some((alias) => normalizeTrackingName(alias) === normalized);
    if (matched) return symbol;
  }
  return null;
};

/**
 * 乐咕宽基名 → 中证指数代码（用于补股息率）。
 * @param {string} symbol
 * @returns {string|null}
 */
export const resolveCsindexCode = (symbol) => {
  const name = isString(symbol) ? symbol.trim() : '';
  if (!name) return null;
  return AKTOOLS_INDEX_CSINDEX_CODES[name] || null;
};

const positiveValues = (rows, key) =>
  rows.map((row) => row?.[key]).filter((value) => isNumber(value) && Number.isFinite(value) && value > 0);

const finitePairs = (rows, key) =>
  rows.filter((row) => isNumber(row?.[key]) && Number.isFinite(row[key]) && row[key] > 0);

/**
 * 指数估值序列（月频）→ 当前值 + 全历史/近 5 年分位。
 *
 * @param {Array<{date: string, indexClose: number|null, pe: number|null, peLyr: number|null,
 *   peMedian: number|null, peEqualWeight: number|null, pb: number|null, pbMedian: number|null,
 *   pbEqualWeight: number|null}>} rows - 已按日期升序（mergeIndexValuationRows 的输出）
 * @param {object} [options]
 * @param {number} [options.windowMonths=INDEX_VALUATION_WINDOW_MONTHS] - 近端分位窗口（月频点数）
 * @param {number} [options.minSample=INDEX_VALUATION_MIN_SAMPLE] - 计算分位的最小样本数
 * @returns {null | {
 *   date: string, indexClose: number|null,
 *   sampleCount: number, windowSampleCount: number, windowMonths: number,
 *   pe: number|null, peLyr: number|null, peMedian: number|null, peEqualWeight: number|null,
 *   pePercentileAll: number|null, pePercentile5y: number|null,
 *   peLyrPercentileAll: number|null, peLyrPercentile5y: number|null,
 *   pb: number|null, pbMedian: number|null, pbEqualWeight: number|null,
 *   pbPercentileAll: number|null, pbPercentile5y: number|null
 * }}
 */
export const computeIndexValuation = (rows, options = {}) => {
  if (!isArray(rows) || rows.length === 0) return null;
  const windowMonths =
    isNumber(options.windowMonths) && options.windowMonths > 0
      ? Math.floor(options.windowMonths)
      : INDEX_VALUATION_WINDOW_MONTHS;
  const minSample =
    isNumber(options.minSample) && options.minSample > 0 ? Math.floor(options.minSample) : INDEX_VALUATION_MIN_SAMPLE;

  const clean = rows.filter((row) => row && isString(row.date) && row.date.length >= 10);
  if (clean.length === 0) return null;
  const sorted = [...clean].sort((a, b) => a.date.localeCompare(b.date));
  const latest = sorted[sorted.length - 1];
  const windowRows = sorted.slice(-windowMonths);

  /**
   * 只有在「当前值 + 足够样本」都成立时才给分位，否则 null。
   */
  const percentileOf = (key) => {
    const current = latest[key];
    if (!isNumber(current) || !Number.isFinite(current) || current <= 0) {
      return { all: null, window: null, count: 0 };
    }
    const allValues = positiveValues(sorted, key);
    const windowValues = positiveValues(windowRows, key);
    return {
      all: allValues.length >= minSample ? computePercentile(allValues, current) : null,
      window: windowValues.length >= minSample ? computePercentile(windowValues, current) : null,
      count: allValues.length
    };
  };

  const peStats = percentileOf('pe');
  const peLyrStats = percentileOf('peLyr');
  const pbStats = percentileOf('pb');

  // PE 与 PB 都拿不到 → 视为无数据（不要返回一个全是 null 的对象让 UI 渲染空壳）
  if (peStats.count === 0 && pbStats.count === 0) return null;

  return {
    date: latest.date,
    indexClose: isNumber(latest.indexClose) ? latest.indexClose : null,
    sampleCount: sorted.length,
    windowSampleCount: Math.min(sorted.length, windowMonths),
    windowMonths,
    pe: isNumber(latest.pe) ? latest.pe : null,
    peLyr: isNumber(latest.peLyr) ? latest.peLyr : null,
    peMedian: finitePairs([latest], 'peMedian').length ? latest.peMedian : null,
    peEqualWeight: finitePairs([latest], 'peEqualWeight').length ? latest.peEqualWeight : null,
    pePercentileAll: peStats.all,
    pePercentile5y: peStats.window,
    peLyrPercentileAll: peLyrStats.all,
    peLyrPercentile5y: peLyrStats.window,
    pb: isNumber(latest.pb) ? latest.pb : null,
    pbMedian: finitePairs([latest], 'pbMedian').length ? latest.pbMedian : null,
    pbEqualWeight: finitePairs([latest], 'pbEqualWeight').length ? latest.pbEqualWeight : null,
    pbPercentileAll: pbStats.all,
    pbPercentile5y: pbStats.window
  };
};

/**
 * 把分位（0~100）翻译成中文档位，用于 UI 着色与文案。
 *
 * 阈值与 valuationRules 的七档评级保持一致的语义方向（越低越便宜），但这里只分四档，
 * 避免在「一个指数一行」的窄卡片里塞太多档位。
 *
 * @param {number|null} percentile
 * @returns {'低估'|'偏低'|'正常'|'偏高'|'高估'|null}
 */
export const describePercentile = (percentile) => {
  if (!isNumber(percentile) || !Number.isFinite(percentile)) return null;
  if (percentile <= 20) return '低估';
  if (percentile <= 40) return '偏低';
  if (percentile <= 60) return '正常';
  if (percentile <= 80) return '偏高';
  return '高估';
};

export const __test__ = {
  normalizeTrackingName,
  positiveValues,
  finitePairs
};
