/**
 * AKTools (AKShare) → 项目内部 Domain Model 字段映射器
 *
 * 关键原则：
 *   - 任何 AKShare 中文/原始字段名都不得泄漏到业务层
 *   - 所有数字经过 Number.isFinite 校验；非法值归一为 null
 *   - 所有日期归一为 YYYY-MM-DD
 *
 * AKShare 字段引用：
 *   - fund_name_em: 基金代码/拼音缩写/基金简称/基金类型/拼音全称
 *   - fund_open_fund_info_em(indicator='单位净值走势'): 净值日期/单位净值/日增长率
 *   - fund_portfolio_hold_em: 股票代码/股票名称/占净值比例/持股数/持仓市值/季度
 *   - stock_info_global_cls: 标题/内容/发布日期/发布时间（日期与时间分两列）
 *   - stock_info_global_em / _ths / _futu: 标题/摘要(或内容)/发布时间/链接
 *   - stock_info_global_sina: 时间/内容（只有两列，无标题无链接）
 *   - stock_info_cjzc_em: 标题/摘要/发布时间/链接
 *   - stock_news_main_cx: tag/summary/url（英文列名，且无时间）
 *   - news_cctv: date/title/content（英文列名）
 */

import { AKTOOLS_NEWS_LABELS } from './aktools-config.js';

const _isNil = (v) => v == null;

const toFiniteNumber = (raw) => {
  if (_isNil(raw)) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const stripped = raw.replace(/[%,亿万元份额只]/g, '').trim();
    if (stripped === '' || stripped.toLowerCase() === 'nan' || stripped.toLowerCase() === 'nat') return null;
    const n = Number(stripped);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

const toIsoDate = (raw) => {
  if (_isNil(raw)) return null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // AKShare 返回值常见格式：'YYYY-MM-DD' 或 'YYYYMMDD' 或 'YYYY-MM-DD HH:mm:ss'
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed.slice(0, 10);
  }
  return null;
};

const pickString = (raw) => {
  if (_isNil(raw)) return null;
  const s = String(raw).trim();
  if (!s || s.toLowerCase() === 'nan') return null;
  return s;
};

/**
 * fund_name_em 单行 → 搜索结果项
 * @param {object} row
 * @returns {{ code: string, name: string, type: string|null }}
 */
export const mapSearchFundRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  const code = pickString(row['基金代码']);
  if (!code) return null;
  return {
    code,
    name: pickString(row['基金简称']),
    type: pickString(row['基金类型'])
  };
};

/**
 * fund_open_fund_info_em(indicator='单位净值走势') 单行 → 历史净值项
 * @param {object} row
 * @returns {{ date: string, unitNav: number|null, accumulatedNav: number|null, dailyReturn: number|null }}
 */
export const mapNavHistoryRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  const date = toIsoDate(row['净值日期']);
  if (!date) return null;
  return {
    date,
    unitNav: toFiniteNumber(row['单位净值']),
    accumulatedNav: null,
    dailyReturn: toFiniteNumber(row['日增长率'])
  };
};

/**
 * fund_portfolio_hold_em 单行 → 持仓项
 * @param {object} row
 * @returns {{ stockCode: string|null, stockName: string|null, weight: number|null, shares: number|null, marketValue: number|null, reportDate: string|null }}
 */
export const mapHoldingRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  const code = pickString(row['股票代码']);
  const name = pickString(row['股票名称']);
  if (!code && !name) return null;
  return {
    stockCode: code,
    stockName: name,
    weight: toFiniteNumber(row['占净值比例']),
    shares: toFiniteNumber(row['持股数']),
    marketValue: toFiniteNumber(row['持仓市值']),
    reportDate: extractReportDate(row['季度'])
  };
};

/**
 * 从 "2024 年1季度股票投资明细" 中提取季度日期 2024-03-31。
 * 仅做粗略映射（Q1=03-31 / Q2=06-30 / Q3=09-30 / Q4=12-31）。
 */
const QUARTER_END_MAP = { 1: '03-31', 2: '06-30', 3: '09-30', 4: '12-31' };
const extractReportDate = (raw) => {
  const s = pickString(raw);
  if (!s) return null;
  const m = s.match(/(\d{4})\s*年\s*([1-4])\s*季度/);
  if (!m) return null;
  return `${m[1]}-${QUARTER_END_MAP[m[2]] || ''}`;
};

/**
 * fund_overview_em 单行（DataFrame 转置后是 [{item, value}...]） → 基本概况
 * @param {Array<object>} rows
 */
export const mapOverviewRows = (rows) => {
  if (!Array.isArray(rows)) return null;
  const out = {};
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const k = pickString(row['item'] ?? row['项目']);
    const v = pickString(row['value'] ?? row['值']);
    if (k && v) out[k] = v;
  }
  return out;
};

/**
 * 解析 ISO 时间戳（"2018-01-02T00:00:00.000"）为毫秒时间戳。
 */
const parseAkShareTimestamp = (raw) => {
  const s = pickString(raw);
  if (!s) return null;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
};

/**
 * stock_value_em 整行 → 单股估值（保留最近交易日一行）
 *
 * 输入是历史序列（最多约 2100 条），返回结构与项目内 fetchStockFundamentalsBatched
 * 的 StockFundamental 保持一致：
 *   { secid, market, code, name, price, totalMv, freeMv,
 *     pe, pb, ps, dividendYield, peg, epsGrowth, updateTime, fetchedAt }
 *
 * 字段映射（项目字段 ← AKShare 列名）：
 *   pe             ← PE(TTM)
 *   pb             ← 市净率
 *   ps             ← 市销率   （项目沿用 push2 f165 命名）
 *   peg            ← PEG值
 *   dividendYield  ← null     （stock_value_em 无此列；由 fund.js 的 push2 f126 轻量请求补充）
 *   epsGrowth      ← null     （stock_value_em 无此列；由 fund.js 的 push2 f185 轻量请求补充）
 *   price          ← 当日收盘价
 *   totalMv        ← 总市值
 *   freeMv         ← 流通市值
 *   updateTime     ← 数据日期（毫秒时间戳）
 */
export const mapStockFundamentalLatest = (rows, ctx = {}) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) => {
    const ta = parseAkShareTimestamp(a['数据日期']) || 0;
    const tb = parseAkShareTimestamp(b['数据日期']) || 0;
    return tb - ta;
  });
  const row = sorted[0];
  if (!row || typeof row !== 'object') return null;

  return {
    secid: pickString(ctx.secid) || null,
    market: pickString(ctx.market) || 'A',
    code: pickString(ctx.code) || pickString(row['股票代码']) || null,
    name: pickString(ctx.name) || pickString(row['股票名称']) || null,
    price: toFiniteNumber(row['当日收盘价']),
    totalMv: toFiniteNumber(row['总市值']),
    freeMv: toFiniteNumber(row['流通市值']),
    pe: toFiniteNumber(row['PE(TTM)']),
    pb: toFiniteNumber(row['市净率']),
    ps: toFiniteNumber(row['市销率']),
    dividendYield: null,
    peg: toFiniteNumber(row['PEG值']),
    epsGrowth: null,
    updateTime: parseAkShareTimestamp(row['数据日期']),
    fetchedAt: Date.now()
  };
};

/**
 * stock_value_em 单行 → 单日估值点（保留完整历史序列，用于历史分位计算）
 *
 * 与 mapStockFundamentalLatest 的区别：后者只取最新一行，本函数保留逐日序列。
 *
 * 字段映射（项目字段 ← AKShare 列名）：
 *   date ← 数据日期
 *   pe   ← PE(TTM)
 *   pb   ← 市净率
 *   ps   ← 市销率   （项目沿用 push2 f165 命名）
 *   peg  ← PEG值
 *
 * @param {object} row
 * @returns {{ date: string, price: number|null, pe: number|null, pb: number|null, ps: number|null, peg: number|null }|null}
 */
export const mapStockValueRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  const date = toIsoDate(row['数据日期']);
  if (!date) return null;
  return {
    date,
    price: toFiniteNumber(row['当日收盘价']),
    pe: toFiniteNumber(row['PE(TTM)']),
    pb: toFiniteNumber(row['市净率']),
    ps: toFiniteNumber(row['市销率']),
    peg: toFiniteNumber(row['PEG值'])
  };
};

/**
 * stock_value_em 整段历史 → 按数据日期升序的估值序列。
 */
export const mapStockValueHistory = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows
    .map(mapStockValueRow)
    .filter(Boolean)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
};

/**
 * stock_financial_analysis_indicator 整段历史 → 最近一期报告的 ROE（%）
 *
 * 接口返回按报告期排列的二维表（每行一个报告期），每列一个财务指标。
 * 取最近一期报告的「加权净资产收益率(%)」（与东财 F10 ROEJQ 同口径，实测茅台中报均为 16.75），
 * 该列缺失时回退「净资产收益率(%)」。全部缺失返回 null。
 *
 * @param {Array<object>} rows
 * @returns {number|null}
 */
const ROE_COLUMNS = ['加权净资产收益率(%)', '净资产收益率(%)'];

export const mapStockRoe = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  // 接口本身按报告期升序返回，这里防御性再排一次，确保取到最新一期
  const sorted = rows
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => {
      const da = pickString(a['日期']) || '';
      const db = pickString(b['日期']) || '';
      return da < db ? -1 : da > db ? 1 : 0;
    });
  for (let i = sorted.length - 1; i >= 0; i--) {
    for (const col of ROE_COLUMNS) {
      const v = toFiniteNumber(sorted[i][col]);
      if (v != null) return v;
    }
  }
  return null;
};

/**
 * stock_hk_financial_indicator_em 单行快照 → 股东权益回报率（ROE，%）
 *
 * 港股无东财 F10 主要财务指标接口，该接口的「股东权益回报率(%)」是港股 ROE 的唯一来源。
 *
 * @param {Array<object>} rows
 * @returns {number|null}
 */
const HK_ROE_COLUMNS = ['股东权益回报率(%)', '净资产收益率(%)'];

export const mapStockHkRoe = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows.find((r) => r && typeof r === 'object');
  if (!row) return null;
  for (const col of HK_ROE_COLUMNS) {
    const v = toFiniteNumber(row[col]);
    if (v != null) return v;
  }
  return null;
};

/**
 * stock_financial_us_analysis_indicator_em 整段历史 → 最近一期报告的美股财务指标
 *
 * 接口返回按报告期排列的二维表（实测单只 7~35 行，含年报/季报），每行一个报告期。
 * 取 REPORT_DATE 最大的一行，映射为美股持仓穿透所需的成长性与盈利质量指标：
 *   roe           ← ROE_AVG                        （平均净资产收益率，%）
 *   epsGrowth     ← PARENT_HOLDER_NETPROFIT_YOY    （归母净利润同比，%）
 *   revenueGrowth ← OPERATE_INCOME_YOY             （营业收入同比，%）
 *   grossMargin   ← GROSS_PROFIT_RATIO             （毛利率，%；跨行业不可比，仅备用不参与打分）
 *   reportDate    ← REPORT_DATE
 *   currency      ← CURRENCY_ABBR
 *
 * ⚠️ 美股 ROE 受回购影响系统性偏高（实测 AAPL 171% / NVDA 101%），业务层已下调其权重。
 *
 * @param {Array<object>} rows
 * @returns {{ roe: number|null, epsGrowth: number|null, revenueGrowth: number|null,
 *             grossMargin: number|null, reportDate: string|null, currency: string|null }|null}
 */
export const mapStockUsFinancial = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const sorted = rows
    .filter((r) => r && typeof r === 'object')
    .sort((a, b) => {
      const da = pickString(a['REPORT_DATE']) || '';
      const db = pickString(b['REPORT_DATE']) || '';
      return da < db ? -1 : da > db ? 1 : 0;
    });
  const row = sorted[sorted.length - 1];
  if (!row) return null;

  const result = {
    roe: toFiniteNumber(row['ROE_AVG']),
    epsGrowth: toFiniteNumber(row['PARENT_HOLDER_NETPROFIT_YOY']),
    revenueGrowth: toFiniteNumber(row['OPERATE_INCOME_YOY']),
    grossMargin: toFiniteNumber(row['GROSS_PROFIT_RATIO']),
    reportDate: toIsoDate(row['REPORT_DATE']),
    currency: pickString(row['CURRENCY_ABBR'])
  };

  // 全部指标缺失视为无效（避免把空报告当成有效结果缓存）
  const hasAny =
    result.roe != null || result.epsGrowth != null || result.revenueGrowth != null || result.grossMargin != null;
  return hasAny ? result : null;
};

/**
 * 港股单指标估值序列 → 按日期升序的估值历史
 *
 * 兼容两种上游形态：
 *   - stock_hk_valuation_baidu（当前采用）：[{ date, value }] —— 走 valueKey 回退分支
 *   - stock_hk_indicator_eniu（已弃用）：[{ date, <指标键>, price }]，如市盈率为 pe、市净率为 pb
 *
 * 通过 valueKey 指定取哪个指标列，归一为统一的 { date, value } 结构并过滤非法行。
 *
 * @param {Array<object>} rows
 * @param {string} [valueKey] - 指标列名（如 'pe' / 'pb'）；缺省时回退到 'value'
 * @returns {Array<{ date: string, value: number }>}
 */
export const mapStockHkValueHistory = (rows, valueKey) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const date = toIsoDate(row.date);
      const hasKey = valueKey != null && Object.prototype.hasOwnProperty.call(row, valueKey);
      const value = toFiniteNumber(hasKey ? row[valueKey] : row.value);
      if (!date || value == null) return null;
      return { date, value };
    })
    .filter(Boolean)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
};

export const __test__ = { toFiniteNumber, toIsoDate, pickString, extractReportDate, parseAkShareTimestamp };

// ============================================================================
// 基金档案 / 费率 / 分红 / 同业 / 行业 / 债券 / 调仓
// （AKShare 列名 ↔ 领域字段的唯一映射点；缺列一律返回 null，绝不 0 顶替）
// ============================================================================

/**
 * 中文日期 → YYYY-MM-DD。
 * 兼容「2010年08月20日」「2010年08月20日 / 63.727亿份」「2010-08-20」。
 */
const parseChineseDate = (raw) => {
  const s = pickString(raw);
  if (!s) return null;
  const m = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  return toIsoDate(s);
};

/**
 * 解析「103.09亿元（截止至：2026年09月30日）」这类带单位与截止日的规模文本。
 * @returns {{ value: number|null, unit: string|null, asOf: string|null }|null}
 */
const parseScaledAmount = (raw) => {
  const s = pickString(raw);
  if (!s) return null;
  const num = s.match(/([\d.]+)\s*(亿元|亿份|万元|万份|元)/);
  if (!num) return null;
  const value = toFiniteNumber(num[1]);
  if (value == null) return null;
  const asOfMatch = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  return {
    value,
    unit: num[2],
    asOf: asOfMatch
      ? `${asOfMatch[1]}-${String(asOfMatch[2]).padStart(2, '0')}-${String(asOfMatch[3]).padStart(2, '0')}`
      : null
  };
};

/**
 * 解析「1.20%（每年）」「0.20%（每年）」「---（每年）」→ 百分数数字或 null。
 */
const parseFeePercent = (raw) => {
  const s = pickString(raw);
  if (!s) return null;
  const m = s.match(/([\d.]+)\s*%/);
  return m ? toFiniteNumber(m[1]) : null;
};

/**
 * fund_overview_em 整段 → 基金档案基本概况。
 *
 * ⚠️ 上游返回是**单行中文键对象**（不是 fund_individual_basic_info_xq 的 item/value 对），
 * 所以不能复用 mapOverviewRows。
 *
 * 字段映射（领域字段 ← 列名）：
 *   fullName           ← 基金全称
 *   shortName          ← 基金简称
 *   type               ← 基金类型
 *   issueDate          ← 发行日期            （"2010年07月26日" → 2010-07-26）
 *   establishDate      ← 成立日期/规模        （只取斜杠前的日期部分）
 *   establishScale     ← 成立日期/规模        （斜杠后的份额，如 63.727亿份）
 *   scale              ← 净资产规模          （{ value, unit, asOf }）
 *   shares             ← 份额规模            （{ value, unit, asOf }）
 *   company            ← 基金管理人
 *   custodian          ← 基金托管人
 *   manager            ← 基金经理人
 *   dividendSinceStart ← 成立来分红          （保留原文，如「每份累计0.00元（0次）」）
 *   managementFee      ← 管理费率            （百分数，1.20% → 1.2）
 *   custodianFee       ← 托管费率
 *   salesServiceFee    ← 销售服务费率        （「---（每年）」→ null）
 *   maxSubscriptionFee ← 最高认购费率        （百分数）
 *   benchmark          ← 业绩比较基准
 *   trackingIndex      ← 跟踪标的            （「该基金无跟踪标的」→ null）
 *
 * @param {Array<object>} rows
 * @returns {object|null} 无有效字段时返回 null
 */
export const mapFundOverviewSnapshot = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows.find((r) => r && typeof r === 'object');
  if (!row) return null;

  const establishRaw = pickString(row['成立日期/规模']);
  const establishDate = parseChineseDate(establishRaw);
  const establishScaleRaw = establishRaw && establishRaw.includes('/') ? establishRaw.split('/')[1] : null;
  const trackingRaw = pickString(row['跟踪标的']);

  const result = {
    fullName: pickString(row['基金全称']),
    shortName: pickString(row['基金简称']),
    type: pickString(row['基金类型']),
    issueDate: parseChineseDate(row['发行日期']),
    establishDate,
    establishScale: parseScaledAmount(establishScaleRaw),
    scale: parseScaledAmount(row['净资产规模']),
    shares: parseScaledAmount(row['份额规模']),
    company: pickString(row['基金管理人']),
    custodian: pickString(row['基金托管人']),
    manager: pickString(row['基金经理人']),
    dividendSinceStart: pickString(row['成立来分红']),
    managementFee: parseFeePercent(row['管理费率']),
    custodianFee: parseFeePercent(row['托管费率']),
    salesServiceFee: parseFeePercent(row['销售服务费率']),
    maxSubscriptionFee: parseFeePercent(row['最高认购费率']),
    benchmark: pickString(row['业绩比较基准']),
    trackingIndex: trackingRaw && !trackingRaw.includes('无跟踪标的') ? trackingRaw : null
  };

  const hasAny = Object.values(result).some((v) => v != null);
  return hasAny ? result : null;
};

const UNIT_TO_BASE = { 万: 10000, 元: 1, 天: 1, 年: 365 };

/**
 * 解析费率阶梯的条件文本。
 *
 * 实测形态（fund_individual_detail_info_xq）：
 *   买入规则：'0.0万<买入金额<100.0万' / '100.0万<=买入金额<500.0万' / '1000.0万<=买入金额'
 *   卖出规则：'0.0天<持有期限<7.0天' / '365.0天<=持有期限<2.0年' / '2.0年<=持有期限'
 *
 * 归一化口径：金额 → 元；期限 → 天（1 年 = 365 天）。
 * 比较符语义：`<` 为开区间（不含边界），`<=` 为闭区间（含边界）。
 *
 * @param {string} raw
 * @returns {{ min: number|null, minInclusive: boolean, max: number|null, maxInclusive: boolean,
 *             kind: 'amount'|'days' }|null}
 */
export const parseFeeTierCondition = (raw) => {
  const s = pickString(raw);
  if (!s) return null;
  const m = s.match(
    /^(?:([\d.]+)\s*(万|元|天|年))?\s*(<=|<)\s*(买入金额|持有期限)\s*(?:(<=|<)\s*([\d.]+)\s*(万|元|天|年))?$/
  );
  if (!m) return null;
  const [, lNum, lUnit, lCmp, field, rCmp, rNum, rUnit] = m;
  const kind = field === '持有期限' ? 'days' : 'amount';
  const toBase = (value, unit) => {
    const n = toFiniteNumber(value);
    if (n == null) return null;
    const factor = UNIT_TO_BASE[unit];
    return factor == null ? null : n * factor;
  };
  return {
    min: lNum != null ? toBase(lNum, lUnit) : null,
    // '0.0万<买入金额' → 金额 > 0（不含下界）；'100.0万<=买入金额' → 金额 >= 100万（含下界）
    minInclusive: lCmp === '<=',
    max: rNum != null ? toBase(rNum, rUnit) : null,
    maxInclusive: rCmp === '<=',
    kind
  };
};

/**
 * 费用值语义判定。
 *
 * 上游「费用」列在百分之九十九的行里是百分数（1.5 = 1.5%），
 * 但**顶级档位**会用固定金额表达（如「1000.0万<=买入金额」→ 1000.0 意为每笔 1000 元）。
 * 申购/赎回费率不存在 ≥100% 的情形，故以 100 为界区分（阈值刻意取得比任何真实费率都高）。
 */
const toFeeParts = (raw) => {
  const n = toFiniteNumber(raw);
  if (n == null) return { rate: null, fixedFee: null };
  if (n >= 100) return { rate: null, fixedFee: n };
  return { rate: n, fixedFee: null };
};

/**
 * fund_individual_detail_info_xq 整段 → 费率阶梯。
 *
 * @param {Array<object>} rows
 * @returns {{ buy: Array<object>, sell: Array<object>,
 *             other: { managementFee: number|null, custodianFee: number|null, salesServiceFee: number|null },
 *             hasTiers: boolean }}
 */
export const mapFundFeeTiers = (rows, meta = {}) => {
  const empty = {
    buy: [],
    sell: [],
    other: { managementFee: null, custodianFee: null, salesServiceFee: null },
    hasTiers: false,
    source: 'aktools',
    fetchedAt: Date.now()
  };
  if (!Array.isArray(rows) || rows.length === 0) return empty;

  const buy = [];
  const sell = [];
  let managementFee = null;
  let custodianFee = null;
  let salesServiceFee = null;

  const OTHER_FEE_NAME_MAP = {
    基金管理费: 'management',
    基金托管费: 'custodian',
    销售服务费: 'salesService'
  };

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const type = pickString(row['费用类型']);
    const condition = pickString(row['条件或名称']);
    if (!type || !condition) continue;

    if (type === '其他费用') {
      const key = OTHER_FEE_NAME_MAP[condition];
      const fee = toFeeParts(row['费用']);
      const rate = fee.rate;
      if (key === 'management') managementFee = rate;
      else if (key === 'custodian') custodianFee = rate;
      else if (key === 'salesService') salesServiceFee = rate;
      continue;
    }

    if (type !== '买入规则' && type !== '卖出规则') continue;
    const parsed = parseFeeTierCondition(condition);
    if (!parsed) continue;
    const fee = toFeeParts(row['费用']);
    const tier = {
      min: parsed.min,
      minInclusive: parsed.minInclusive,
      max: parsed.max,
      maxInclusive: parsed.maxInclusive,
      unit: parsed.kind,
      rate: fee.rate,
      fixedFee: fee.fixedFee,
      label: condition
    };
    if (type === '买入规则') buy.push(tier);
    else sell.push(tier);
  }

  const byMin = (a, b) => (a.min == null ? -1 : a.min) - (b.min == null ? -1 : b.min);
  buy.sort(byMin);
  sell.sort(byMin);

  return {
    buy,
    sell,
    other: { managementFee, custodianFee, salesServiceFee },
    hasTiers: buy.length > 0 || sell.length > 0,
    source: 'aktools',
    code: pickString(meta.code) || null,
    fetchedAt: Date.now()
  };
};

/**
 * fund_open_fund_info_em(indicator='分红送配详情') 整段 → 分红明细。
 *
 * 上游列：年份 / 权益登记日 / 除息日 / 每10份分红 / 分红发放日
 * 「每10份分红」是文本，如「每10份派现金0.1000元」——统一折算为**每份**金额（0.01）。
 * 无分红的基金返回 []，此时整段为空数组（不是 null），由 UI 显示「无分红记录」。
 *
 * @param {Array<object>} rows
 * @returns {Array<{ year: string|null, recordDate: string|null, exDate: string|null,
 *                   payDate: string|null, perShare: number|null, raw: string|null }>}
 */
export const mapFundDividendDetailRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const raw = pickString(row['每10份分红']);
      const exDate = parseChineseDate(row['除息日']);
      const recordDate = parseChineseDate(row['权益登记日']);
      const payDate = parseChineseDate(row['分红发放日']);
      let perShare = null;
      if (raw) {
        const m = raw.match(/派现金\s*([\d.]+)\s*元/);
        const per10 = m ? toFiniteNumber(m[1]) : null;
        // 上游文本就是「每10份」，折算到每份需要除以 10
        if (per10 != null) perShare = Number((per10 / 10).toFixed(6));
      }
      if (!exDate && !recordDate && perShare == null) return null;
      return {
        year: pickString(row['年份']),
        recordDate,
        exDate,
        payDate,
        perShare,
        raw
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      const da = a.exDate || a.recordDate || '';
      const db = b.exDate || b.recordDate || '';
      // 最新在前
      return da < db ? 1 : da > db ? -1 : 0;
    });
};

/**
 * 解析「93/1138」这类同类排名文本。
 * @returns {{ rank: number|null, total: number|null, percentile: number|null }}
 */
const parseRankText = (raw) => {
  const s = pickString(raw);
  if (!s) return { rank: null, total: null, percentile: null };
  const m = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return { rank: null, total: null, percentile: null };
  const rank = toFiniteNumber(m[1]);
  const total = toFiniteNumber(m[2]);
  const percentile = rank != null && total != null && total > 0 ? Number(((rank / total) * 100).toFixed(2)) : null;
  return { rank, total, percentile };
};

/**
 * fund_individual_achievement_xq 整段 → 同业位置（区间收益 / 最大回撤 / 同类排名）。
 *
 * 上游列：业绩类型 / 周期 / 本产品区间收益 / 本产品最大回撒（上游错别字，照抄） / 周期收益同类排名
 * 归一化：percentile = rank / total × 100（越小越靠前）；仅取「年度业绩」行，其余类型保留在 rows 里备用。
 *
 * @param {Array<object>} rows
 * @returns {{ windows: Array<object>, periods: Array<string>, fetchedAt: number }}
 */
export const mapFundAchievementRows = (rows) => {
  const out = { windows: [], periods: [], source: 'aktools', fetchedAt: Date.now() };
  if (!Array.isArray(rows) || rows.length === 0) return out;

  const byPeriod = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const period = pickString(row['周期']);
    if (!period) continue;
    const rank = parseRankText(row['周期收益同类排名']);
    const item = {
      periodLabel: period,
      category: pickString(row['业绩类型']) || null,
      returnPct: toFiniteNumber(row['本产品区间收益']),
      maxDrawdown: toFiniteNumber(row['本产品最大回撒']),
      rank: rank.rank,
      total: rank.total,
      percentile: rank.percentile
    };
    // 同一周期可能有多条（不同业绩类型），保留信息量最大的那条（有排名 > 仅有收益）
    const prev = byPeriod.get(period);
    if (!prev || (prev.rank == null && item.rank != null)) byPeriod.set(period, item);
  }
  out.windows = Array.from(byPeriod.values());
  out.periods = out.windows.map((w) => w.periodLabel);
  return out;
};

/**
 * fund_individual_profit_probability_xq 整段 → 持有盈利概率。
 *
 * 上游列：持有时长（'满6个月' / '满1年'） / 盈利概率（%） / 平均收益（%）
 * @param {Array<object>} rows
 * @returns {Array<{ label: string, months: number|null, winRate: number|null, avgReturn: number|null }>}
 */
export const mapFundProfitProbabilityRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const toMonths = (label) => {
    const s = pickString(label);
    if (!s) return null;
    const mYear = s.match(/([\d.]+)\s*年/);
    if (mYear) {
      const n = toFiniteNumber(mYear[1]);
      return n == null ? null : Math.round(n * 12);
    }
    const mMonth = s.match(/([\d.]+)\s*个?月/);
    if (mMonth) return toFiniteNumber(mMonth[1]);
    return null;
  };
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const label = pickString(row['持有时长']);
      if (!label) return null;
      return {
        label,
        months: toMonths(label),
        winRate: toFiniteNumber(row['盈利概率']),
        avgReturn: toFiniteNumber(row['平均收益'])
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.months == null ? 1e9 : a.months) - (b.months == null ? 1e9 : b.months));
};

/**
 * fund_portfolio_industry_allocation_em 整段 → 行业配置。
 *
 * 上游列：序号 / 行业类别 / 占净值比例 / 市值（万元） / 截止时间
 * 占净值比例是百分数数字（88.4 = 88.4%），按权重降序返回。
 *
 * @param {Array<object>} rows
 * @returns {Array<{ name: string, weight: number|null, marketValue: number|null, reportDate: string|null }>}
 */
export const mapFundIndustryRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const name = pickString(row['行业类别']);
      if (!name) return null;
      return {
        name,
        weight: toFiniteNumber(row['占净值比例']),
        marketValue: toFiniteNumber(row['市值']),
        reportDate: parseChineseDate(row['截止时间'])
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      const wa = a.weight == null ? -1 : a.weight;
      const wb = b.weight == null ? -1 : b.weight;
      return wb - wa;
    });
};

/**
 * fund_portfolio_bond_hold_em 整段 → 债券持仓。
 *
 * 上游列：序号 / 债券代码 / 债券名称 / 占净值比例 / 持仓市值（万元） / 季度（'2026年3季度债券投资明细'）
 *
 * @param {Array<object>} rows
 * @returns {Array<{ code: string|null, name: string|null, weight: number|null,
 *                   marketValue: number|null, quarter: string|null, reportDate: string|null }>}
 */
export const mapFundBondRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const code = pickString(row['债券代码']);
      const name = pickString(row['债券名称']);
      if (!code && !name) return null;
      const quarter = pickString(row['季度']);
      return {
        code,
        name,
        weight: toFiniteNumber(row['占净值比例']),
        marketValue: toFiniteNumber(row['持仓市值']),
        quarter,
        reportDate: extractReportDate(quarter)
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      const wa = a.weight == null ? -1 : a.weight;
      const wb = b.weight == null ? -1 : b.weight;
      return wb - wa;
    });
};

/**
 * fund_portfolio_change_em 整段 → 重大变动（累计买入 / 累计卖出）。
 *
 * 上游列：序号 / 股票代码 / 股票名称 / 本期累计买入金额（万元） / 占期初基金资产净值比例（%） / 季度
 *
 * @param {Array<object>} rows
 * @param {'buy'|'sell'} [side] - 区分列名口径（累计卖出时上游列名可能含「卖出」二字）
 * @returns {Array<{ code: string|null, name: string|null, amount: number|null,
 *                   weightOfNav: number|null, quarter: string|null, reportDate: string|null }>}
 */
export const mapFundChangeRows = (rows, side = 'buy') => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const amountKeys = side === 'sell' ? ['本期累计卖出金额', '本期累计买入金额'] : ['本期累计买入金额'];
  const weightKeys = ['占期初基金资产净值比例', '占期初基金资产净值比例(%)'];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const code = pickString(row['股票代码']);
      const name = pickString(row['股票名称']);
      if (!code && !name) return null;
      let amount = null;
      for (const k of amountKeys) {
        const v = toFiniteNumber(row[k]);
        if (v != null) {
          amount = v;
          break;
        }
      }
      let weightOfNav = null;
      for (const k of weightKeys) {
        const v = toFiniteNumber(row[k]);
        if (v != null) {
          weightOfNav = v;
          break;
        }
      }
      const quarter = pickString(row['季度']);
      return {
        code,
        name,
        amount,
        weightOfNav,
        quarter,
        reportDate: extractReportDate(quarter)
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      const aa = a.amount == null ? -1 : a.amount;
      const ab = b.amount == null ? -1 : b.amount;
      return ab - aa;
    });
};

/**
 * fund_open_fund_rank_em 单行 → 全市场业绩排行项。
 *
 * 上游列（18 列，中文键）：
 *   序号 / 基金代码 / 基金简称 / 日期 / 单位净值 / 累计净值 / 日增长率 /
 *   近1周 / 近1月 / 近3月 / 近6月 / 近1年 / 近2年 / 近3年 / 今年来 / 成立来 / 自定义 / 手续费
 *
 * 处理要点：
 *   - `手续费` 是 "0.15%" 字符串，用 toFiniteNumber 去掉 % 后存 0.15（百分数口径，与项目内一致）
 *   - `近2年` / `近3年` 对次新基金是 NaN，归一为 null（UI 端不与 0 混淆）
 *   - `日期` 形如 '2026-10-30T00:00:00.000'，toIsoDate 截前 10 位
 *   - `序号` 是上游按「近1年」排的位次，只在同类内有效，本地重排后不再使用，故存为 sourceRank 备查
 *   - `自定义` 列恒为空（东财自选区间收益，需要额外参数），丢弃
 *
 * @param {object} row
 * @returns {{ code: string, name: string|null, date: string|null, unitNav: number|null,
 *             accNav: number|null, dayReturn: number|null, week1: number|null, month1: number|null,
 *             month3: number|null, month6: number|null, year1: number|null, year2: number|null,
 *             year3: number|null, yearToDate: number|null, sinceInception: number|null,
 *             feeRate: number|null, sourceRank: number|null }|null}
 */
export const mapFundRankRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  const code = pickString(row['基金代码']);
  if (!code) return null;
  return {
    code,
    name: pickString(row['基金简称']),
    date: toIsoDate(row['日期']),
    unitNav: toFiniteNumber(row['单位净值']),
    accNav: toFiniteNumber(row['累计净值']),
    dayReturn: toFiniteNumber(row['日增长率']),
    week1: toFiniteNumber(row['近1周']),
    month1: toFiniteNumber(row['近1月']),
    month3: toFiniteNumber(row['近3月']),
    month6: toFiniteNumber(row['近6月']),
    year1: toFiniteNumber(row['近1年']),
    year2: toFiniteNumber(row['近2年']),
    year3: toFiniteNumber(row['近3年']),
    yearToDate: toFiniteNumber(row['今年来']),
    sinceInception: toFiniteNumber(row['成立来']),
    feeRate: toFiniteNumber(row['手续费']),
    sourceRank: toFiniteNumber(row['序号'])
  };
};

/**
 * fund_open_fund_rank_em 整表 → 业绩排行数组（保持上游顺序，不在此排序）。
 *
 * 上游固定按「近1年」降序返回；UI 端要按其它区间排序，所以在展示层重排，
 * mapper 只负责字段归一，避免「拉数据的排序口径」与「用户选的排序口径」耦合在一起。
 *
 * @param {Array<object>} rows
 * @returns {Array<object>}
 */
export const mapFundRankRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.map(mapFundRankRow).filter(Boolean);
};

// ============================================================================
// 盘中估值表（fund_value_estimation_em）→ 估值涨幅 / 估值跌幅 / 实际涨幅
// ============================================================================

/**
 * 估值表的列名带当日日期前缀：`2026-11-05-估算数据-估算增长率`。
 * 日期每天在变，绝不能硬编码列名，只能按后缀匹配。
 */
const pickColumnBySuffix = (row, suffix) => {
  if (!row || typeof row !== 'object') return undefined;
  for (const key of Object.keys(row)) {
    if (key.endsWith(suffix)) return row[key];
  }
  return undefined;
};

const pickColumnDateBySuffix = (row, suffix) => {
  if (!row || typeof row !== 'object') return null;
  for (const key of Object.keys(row)) {
    if (!key.endsWith(suffix)) continue;
    return toIsoDate(key.slice(0, key.length - suffix.length));
  }
  return null;
};

/** 上一交易日单位净值：列名恰好是 `YYYY-MM-DD-单位净值`（不能与 `…-公布数据-单位净值` 混淆） */
const PREV_NAV_KEY_RE = /^\d{4}-\d{2}-\d{2}-单位净值$/;
const pickPrevNav = (row) => {
  if (!row || typeof row !== 'object') return null;
  for (const key of Object.keys(row)) {
    if (PREV_NAV_KEY_RE.test(key)) return toFiniteNumber(row[key]);
  }
  return null;
};

/**
 * fund_value_estimation_em 单行 → 盘中估值项。
 *
 * 上游列（实测 2026-11-05）：
 *   序号 / 基金代码 / 基金名称 /
 *   2026-11-05-估算数据-估算值 / 2026-11-05-估算数据-估算增长率 /
 *   2026-11-05-公布数据-单位净值 / 2026-11-05-公布数据-日增长率 /
 *   估算偏差 / 2026-11-04-单位净值
 *
 * 处理要点：
 *   - 百分比字符串 "1.80%" 由 toFiniteNumber 去 % 后存百分数（与项目内口径一致）
 *   - 交易日切换时上游列的日期会变，所以日期从列名解析，不依赖 row 上的独立字段
 *   - 缺少某一列（节假日未更新）时对应字段为 null，UI 显示 '--'
 *
 * @param {object} row
 * @returns {{ code: string, name: string|null, date: string|null, estValue: number|null,
 *             estChange: number|null, nav: number|null, navChange: number|null,
 *             deviation: number|null, prevNav: number|null }|null}
 */
export const mapFundValuationRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  const code = pickString(row['基金代码']);
  if (!code) return null;
  return {
    code,
    name: pickString(row['基金名称']),
    date: pickColumnDateBySuffix(row, '-估算数据-估算增长率'),
    estValue: toFiniteNumber(pickColumnBySuffix(row, '-估算数据-估算值')),
    estChange: toFiniteNumber(pickColumnBySuffix(row, '-估算数据-估算增长率')),
    nav: toFiniteNumber(pickColumnBySuffix(row, '-公布数据-单位净值')),
    navChange: toFiniteNumber(pickColumnBySuffix(row, '-公布数据-日增长率')),
    deviation: toFiniteNumber(row['估算偏差']),
    prevNav: pickPrevNav(row)
  };
};

/**
 * fund_value_estimation_em 整表 → 估值项数组（保持上游顺序，排序交给调用方）。
 *
 * @param {Array<object>} rows
 * @returns {Array<object>}
 */
export const mapFundValuationRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.map(mapFundValuationRow).filter(Boolean);
};

// ============================================================================
// 板块行情（stock_board_industry_name_em / stock_board_concept_name_em）
// ============================================================================

/**
 * 板块行情单行 → 板块项。
 *
 * 上游列：排名 / 板块名称 / 板块代码 / 最新价 / 涨跌额 / 涨跌幅 / 总市值 /
 *         换手率 / 上涨家数 / 下跌家数 / 领涨股票 / 领涨股票-涨跌幅
 *
 * `net_inflow` 上游没有，由调用方用 stock_sector_fund_flow_rank 按板块名合并；
 * 这里先置 null，避免和「真实为 0 的净流入」混淆。
 *
 * @param {object} row
 * @param {'industry'|'concept'} [type]
 * @returns {object|null}
 */
export const mapSectorBoardRow = (row, type = 'industry') => {
  if (!row || typeof row !== 'object') return null;
  const name = pickString(row['板块名称']);
  if (!name) return null;
  const sectorType = type === 'concept' ? 'concept' : 'industry';
  const boardCode = pickString(row['板块代码']);
  return {
    id: `${sectorType}:${boardCode || name}`,
    sector_id: boardCode || name,
    sector_name: name,
    sector_type: sectorType,
    change_pct: toFiniteNumber(row['涨跌幅']),
    net_inflow: null,
    leader: pickString(row['领涨股票']),
    leader_change: toFiniteNumber(row['领涨股票-涨跌幅']),
    turnover: toFiniteNumber(row['换手率']),
    up_count: toFiniteNumber(row['上涨家数']),
    down_count: toFiniteNumber(row['下跌家数']),
    price: toFiniteNumber(row['最新价'])
  };
};

/**
 * 板块行情整表 → 板块项数组（保持上游排名顺序）。
 *
 * @param {Array<object>} rows
 * @param {'industry'|'concept'} [type]
 * @returns {Array<object>}
 */
export const mapSectorBoardRows = (rows, type = 'industry') => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows.map((row) => mapSectorBoardRow(row, type)).filter(Boolean);
};

/**
 * stock_sector_fund_flow_rank 整表 → { 板块名: 今日主力净流入(元) }。
 *
 * 上游列：序号 / 名称 / 今日涨跌幅 / 今日主力净流入-净额 / 今日主力净流入-净占比 / …
 * 只取「今日主力净流入-净额」，超大单/大单/中单/小单项目内暂不展示。
 *
 * @param {Array<object>} rows
 * @returns {Record<string, number|null>}
 */
export const mapSectorFundFlowRows = (rows) => {
  const result = {};
  if (!Array.isArray(rows) || rows.length === 0) return result;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const name = pickString(row['名称']);
    if (!name) continue;
    result[name] = toFiniteNumber(row['今日主力净流入-净额']);
  }
  return result;
};

/**
 * 把资金流按板块名合并进板块项（缺资金流数据的板块保留 net_inflow=null）。
 *
 * @param {Array<object>} boards
 * @param {Record<string, number|null>} flowMap
 * @returns {Array<object>}
 */
export const mergeSectorNetInflow = (boards, flowMap) => {
  if (!Array.isArray(boards) || boards.length === 0) return [];
  const map = flowMap && typeof flowMap === 'object' ? flowMap : {};
  return boards.map((board) => ({
    ...board,
    net_inflow: Object.prototype.hasOwnProperty.call(map, board.sector_name) ? map[board.sector_name] : null
  }));
};

// ============================================================================
// 市场资讯（快讯页）
//
// 8 个三方可用的资讯接口字段形态差异很大：
//   - 财联社：日期、时间分成两列，且没有链接
//   - 新浪：只有「时间/内容」两列，没有标题、没有链接 → 标题必须从内容派生
//   - 财新（stock_news_main_cx）与联播（news_cctv）用英文列名，且财新没有时间
// 因此统一收敛到下面这个条目结构，业务层与 UI 只认它：
//   { id, source, sourceLabel, title, content, summary, tag, url, publishedAt, important }
// ============================================================================

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * 解析资讯时间片段。
 *
 * 返回 `{ date, time }`（各自可为 null），因为有的源把日期与时间拆成了两列，
 * 必须允许「只有时间」这种半截状态，再在 mapNewsPublishedAt 里与日期列拼合。
 *
 * 支持：Date 对象 / 毫秒或秒时间戳 / 'YYYY-MM-DD HH:mm:ss' / 'YYYY/MM/DD' /
 *       'YYYY年MM月DD日' / 'YYYYMMDD' / 'HH:mm(:ss)'（仅时间）
 *
 * @param {*} raw
 * @returns {{ date: string|null, time: string|null }|null}
 */
const parseNewsDateTimeParts = (raw) => {
  if (_isNil(raw)) return null;

  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    return {
      date: `${raw.getFullYear()}-${pad2(raw.getMonth() + 1)}-${pad2(raw.getDate())}`,
      time: `${pad2(raw.getHours())}:${pad2(raw.getMinutes())}:${pad2(raw.getSeconds())}`
    };
  }

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // 10 位是秒，13 位是毫秒
    const ms = raw > 1e11 ? raw : raw * 1000;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return null;
    return {
      date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
      time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    };
  }

  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.toLowerCase() === 'nan' || s.toLowerCase() === 'nat') return null;

  // 8 位纯数字日期：20240313
  if (/^\d{8}$/.test(s)) {
    return { date: `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`, time: null };
  }

  // 纯时间：14:05 / 14:05:03（财联社的「发布时间」列）
  const timeOnly = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (timeOnly) {
    const hh = Number(timeOnly[1]);
    const mm = Number(timeOnly[2]);
    if (hh > 23 || mm > 59) return null;
    return { date: null, time: `${pad2(hh)}:${timeOnly[2]}:${timeOnly[3] || '00'}` };
  }

  // 日期（可带时间）：2024-03-13 16:18:40 / 2024/03/13 / 2024年3月13日
  const m = s.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  return {
    date: `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`,
    time: m[4] ? `${pad2(m[4])}:${m[5]}:${m[6] || '00'}` : null
  };
};

/**
 * 资讯行的「发布时间」→ ISO 8601 本地时间串（`YYYY-MM-DDTHH:mm:ss`，不带时区）。
 *
 * 不带时区是刻意的：上游全部是中国市场口径的本地时间，附上 Z 或 +08:00 反而会让
 * 浏览器按用户时区二次换算，出现「晚间新闻显示成下午」这类偏差。
 *
 * @param {object} row
 * @returns {string|null}
 */
export const mapNewsPublishedAt = (row) => {
  if (!row || typeof row !== 'object') return null;

  // 1) 单列就是完整日期时间（东财 / 新浪 / 同花顺 / 富途 / 财经早餐）
  for (const key of ['发布时间', '时间']) {
    const parts = parseNewsDateTimeParts(row[key]);
    if (parts && parts.date) return `${parts.date}T${parts.time || '00:00:00'}`;
  }

  // 2) 日期与时间分两列（财联社：发布日期 + 发布时间）
  const dateParts = parseNewsDateTimeParts(row['发布日期']) || parseNewsDateTimeParts(row['日期']);
  if (dateParts && dateParts.date) {
    const timeParts = parseNewsDateTimeParts(row['发布时间']) || parseNewsDateTimeParts(row['时间']);
    return `${dateParts.date}T${(timeParts && timeParts.time) || '00:00:00'}`;
  }

  // 3) 英文列名兜底（news_cctv 的 date）
  for (const key of ['date', 'datetime', 'published_at', 'pub_time']) {
    const parts = parseNewsDateTimeParts(row[key]);
    if (parts && parts.date) return `${parts.date}T${parts.time || '00:00:00'}`;
  }

  return null;
};

/** FNV-1a 32 位哈希 → base36；同一内容每次算出同一个 id，便于 React key 稳定 */
const hashKey = (input) => {
  const s = String(input || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
};

/** 只接受 http(s) 绝对地址，避免把 '#3' 之类的站内锚点当成外链渲染 */
const normalizeNewsUrl = (raw) => {
  const s = pickString(raw);
  if (!s) return null;
  return /^https?:\/\//i.test(s) ? s : null;
};

/**
 * 从快讯正文派生标题。
 *
 * 新浪/财联社的正文普遍以 `【标题】正文…` 形式书写，取第一个方括号即可拿到真正的标题；
 * 没有方括号时截断 40 字 —— 比整个正文当标题（会把列表撑开）或显示「无标题」都好。
 *
 * @param {string|null} content
 * @returns {string|null}
 */
export const deriveFlashTitle = (content) => {
  const s = pickString(content);
  if (!s) return null;
  const bracketed = s.match(/^【([^】]{2,60})】/);
  if (bracketed) return bracketed[1].trim();
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
};

/**
 * 归一化条目构造器（全部资讯 mapper 的唯一出口）。
 * 三项文本全空时返回 null，由上游 mapNewsRows 过滤掉。
 */
const buildNewsItem = ({ source, title, content, summary, tag, url, publishedAt, important = false }) => {
  const safeTitle = pickString(title);
  const safeContent = pickString(content);
  const safeSummary = pickString(summary);
  if (!safeTitle && !safeContent && !safeSummary) return null;
  return {
    id: `${source}:${hashKey(`${safeTitle || ''}|${safeContent || safeSummary || ''}`)}`,
    source,
    sourceLabel: AKTOOLS_NEWS_LABELS[source] || source,
    title: safeTitle,
    content: safeContent,
    summary: safeSummary,
    tag: pickString(tag),
    url: normalizeNewsUrl(url),
    publishedAt: publishedAt || null,
    important: Boolean(important)
  };
};

/**
 * 整表 → 条目数组（逐行调 mapper，丢弃无效行）。
 *
 * @param {Array<object>} rows
 * @param {(row: object, options?: object) => object|null} mapper
 * @param {object} [options]
 * @returns {Array<object>}
 */
export const mapNewsRows = (rows, mapper, options) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const out = [];
  for (const row of rows) {
    const item = mapper(row, options);
    if (item) out.push(item);
  }
  return out;
};

/**
 * 财联社电报（stock_info_global_cls）。
 * 列：标题 / 内容 / 发布日期 / 发布时间；**无链接**。
 * @param {object} row
 * @param {{ important?: boolean }} [options] symbol=重点 时由调用方传 true
 */
export const mapMarketFlashClsRow = (row, options = {}) => {
  if (!row || typeof row !== 'object') return null;
  const content = pickString(row['内容']);
  return buildNewsItem({
    source: 'cls',
    title: pickString(row['标题']) || deriveFlashTitle(content),
    content,
    url: row['链接'],
    publishedAt: mapNewsPublishedAt(row),
    important: options.important
  });
};

/** 东财全球财经快讯（stock_info_global_em）：标题 / 摘要 / 发布时间 / 链接 */
export const mapMarketFlashEmRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  return buildNewsItem({
    source: 'em',
    title: pickString(row['标题']),
    summary: pickString(row['摘要']),
    content: pickString(row['内容']),
    url: row['链接'],
    publishedAt: mapNewsPublishedAt(row)
  });
};

/** 新浪财经 7x24（stock_info_global_sina）：只有「时间 / 内容」，标题与链接需派生 */
export const mapMarketFlashSinaRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  const content = pickString(row['内容']);
  return buildNewsItem({
    source: 'sina',
    title: deriveFlashTitle(content),
    content,
    url: row['链接'],
    publishedAt: mapNewsPublishedAt(row)
  });
};

/** 同花顺全球财经直播（stock_info_global_ths）：标题 / 内容 / 发布时间 / 链接 */
export const mapMarketFlashThsRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  return buildNewsItem({
    source: 'ths',
    title: pickString(row['标题']),
    content: pickString(row['内容']),
    summary: pickString(row['摘要']),
    url: row['链接'],
    publishedAt: mapNewsPublishedAt(row)
  });
};

/** 富途牛牛快讯（stock_info_global_futu）：标题 / 内容 / 发布时间 / 链接 */
export const mapMarketFlashFutuRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  return buildNewsItem({
    source: 'futu',
    title: pickString(row['标题']),
    content: pickString(row['内容']),
    summary: pickString(row['摘要']),
    url: row['链接'],
    publishedAt: mapNewsPublishedAt(row)
  });
};

/** 东财财经早餐（stock_info_cjzc_em）：标题 / 摘要 / 发布时间 / 链接 */
export const mapBreakfastRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  return buildNewsItem({
    source: 'cjzc',
    title: pickString(row['标题']),
    summary: pickString(row['摘要']),
    content: pickString(row['内容']),
    url: row['链接'],
    publishedAt: mapNewsPublishedAt(row)
  });
};

/**
 * 财新数据通精选（stock_news_main_cx）：英文列名 tag / summary / url，**无时间字段**。
 * 上游没有发布时间，publishedAt 恒为 null，排序时沉底（见 app/lib/newsFeed.js）。
 */
export const mapCaixinRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  return buildNewsItem({
    source: 'caixin',
    title: pickString(row.tag || row['标签']),
    summary: pickString(row.summary || row['摘要']),
    tag: row.tag || row['标签'],
    url: row.url || row['链接'],
    publishedAt: mapNewsPublishedAt(row)
  });
};

/** 新闻联播文字稿（news_cctv）：英文列名 date / title / content */
export const mapCctvRow = (row) => {
  if (!row || typeof row !== 'object') return null;
  return buildNewsItem({
    source: 'cctv',
    title: pickString(row.title || row['标题']),
    content: pickString(row.content || row['内容']),
    publishedAt: mapNewsPublishedAt(row)
  });
};

export const __test__extended = {
  parseChineseDate,
  parseScaledAmount,
  parseFeePercent,
  toFeeParts,
  parseRankText,
  parseNewsDateTimeParts,
  hashKey
};

// ============================================================================
// 指数/全市场估值 · 市场宽度 · 交易日历 · 基金风险指标 · 宏观（2026-12-03 新增）
//
// 上游字段速查（均以 2026-12-03 实测返回为准）：
//   stock_index_pe_lg:              日期 / 指数(点位) / 等权静态市盈率 / 静态市盈率 / 静态市盈率中位数 /
//                                   等权滚动市盈率 / 滚动市盈率 / 滚动市盈率中位数
//   stock_index_pb_lg:              日期 / 指数 / 市净率 / 等权市净率 / 市净率中位数
//   stock_a_ttm_lyr:                date / middlePETTM / averagePETTM / middlePELYR / averagePELYR / close /
//                                   quantileInAllHistory* / quantileInRecent10Years*（派生自上面四个口径）
//   stock_a_all_pb:                 date / middlePB / equalWeightAveragePB / close / quantileIn*（同上）
//   stock_market_activity_legu:     [{item, value}]：上涨/涨停/真实涨停/st st*涨停/下跌/跌停/真实跌停/
//                                   st st*跌停/平盘/停牌/活跃度('64.46%')/统计日期('2026-12-03 15:00:00')
//   tool_trade_date_hist_sina:      [{trade_date}]（8797 行，升序）
//   fund_individual_analysis_xq:    周期('近1年') / 较同类风险收益比 / 较同类抗风险波动 / 年化波动率 /
//                                   年化夏普比率 / 最大回撤
//   fund_individual_detail_hold_xq: 资产类型 / 仓位占比
//   bond_zh_us_rate:                日期 / 中国国债收益率2年|5年|10年|30年 / 中国国债收益率10年-2年 /
//                                   美国国债收益率2年|5年|10年|30年 / 美国国债收益率10年-2年 / 中国GDP年增率
//   macro_china_cpi:                月份('2026年10月份') / 全国-当月 / 全国-同比增长 / 全国-环比增长 / 全国-累计
//   macro_china_lpr:                TRADE_DATE / LPR1Y / LPR5Y / RATE_1 / RATE_2
//   macro_china_money_supply:       月份 / 货币和准货币(M2)-数量(亿元) / M2-同比增长 / M1 / M0 同构
//   macro_china_pmi:                月份 / 制造业-指数 / 制造业-同比增长 / 非制造业-指数 / 非制造业-同比增长
//   stock_zh_index_value_csindex:   日期 / 指数代码 / 指数中文简称 / 市盈率1 / 市盈率2 / 股息率1 / 股息率2
//
// 通用注意：宏观类接口的**行序不统一**（CPI/M2/PMI 最新在前，LPR/国债收益率最旧在前，
// csindex 最新在前），因此所有「取最新」都必须按日期/月份排序后取，不能直接取 rows[0] 或 rows.at(-1)。
// ============================================================================

/** 'YYYY年MM月份' / 'YYYY年MM月' → 'YYYY-MM'；非法返回 null */
const parseChineseMonth = (raw) => {
  const s = pickString(raw);
  if (!s) return null;
  const m = s.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, '0')}`;
};

/** 按 key 取「最大」的一条（key 为 YYYY-MM / YYYY-MM-DD 等可字典序比较的字符串） */
const pickLatestBy = (items, getKey) => {
  if (!Array.isArray(items) || items.length === 0) return null;
  let bestKey = null;
  let bestItem = null;
  items.forEach((item) => {
    if (!item) return;
    const key = getKey(item);
    if (!key) return;
    if (bestKey === null || String(key) > bestKey) {
      bestKey = String(key);
      bestItem = item;
    }
  });
  return bestItem;
};

/**
 * stock_index_pe_lg → [{ date, indexClose, pe, peLyr, peMedian, peLyrMedian, peEqualWeight, peEqualWeightLyr }]
 * 其中 pe = 滚动市盈率（TTM，主口径）、peLyr = 静态市盈率；序列按日期升序。
 */
export const mapIndexPeRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const date = toIsoDate(row['日期']);
      if (!date) return null;
      return {
        date,
        indexClose: toFiniteNumber(row['指数']),
        pe: toFiniteNumber(row['滚动市盈率']),
        peLyr: toFiniteNumber(row['静态市盈率']),
        peMedian: toFiniteNumber(row['滚动市盈率中位数']),
        peLyrMedian: toFiniteNumber(row['静态市盈率中位数']),
        peEqualWeight: toFiniteNumber(row['等权滚动市盈率']),
        peEqualWeightLyr: toFiniteNumber(row['等权静态市盈率'])
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date));
};

/**
 * stock_index_pb_lg → [{ date, indexClose, pb, pbMedian, pbEqualWeight }]，按日期升序。
 */
export const mapIndexPbRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const date = toIsoDate(row['日期']);
      if (!date) return null;
      return {
        date,
        indexClose: toFiniteNumber(row['指数']),
        pb: toFiniteNumber(row['市净率']),
        pbMedian: toFiniteNumber(row['市净率中位数']),
        pbEqualWeight: toFiniteNumber(row['等权市净率'])
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date));
};

/**
 * 合并 PE/PB 两条月频序列（按日期对齐）。
 * 两者的日期集合理论上一致（同为乐咕月度口径），但仍以并集为准，缺失侧留 null。
 *
 * @returns {Array<{date: string, indexClose: number|null, pe: number|null, pb: number|null, ...}>}
 */
export const mergeIndexValuationRows = (peRows, pbRows) => {
  const byDate = new Map();
  const ensure = (date) => {
    if (!byDate.has(date)) {
      byDate.set(date, {
        date,
        indexClose: null,
        pe: null,
        peLyr: null,
        peMedian: null,
        peLyrMedian: null,
        peEqualWeight: null,
        peEqualWeightLyr: null,
        pb: null,
        pbMedian: null,
        pbEqualWeight: null
      });
    }
    return byDate.get(date);
  };
  // 统一用 `?? null` 落值：mapper 输出要保证「字段存在且为 null」，而不是 undefined
  // （下游 computeIndexValuation / UI 都按 null 判空，undefined 会让 Object.keys 之类漏掉字段）
  (Array.isArray(peRows) ? peRows : []).forEach((row) => {
    if (!row?.date) return;
    const merged = ensure(row.date);
    merged.pe = row.pe ?? null;
    merged.peLyr = row.peLyr ?? null;
    merged.peMedian = row.peMedian ?? null;
    merged.peLyrMedian = row.peLyrMedian ?? null;
    merged.peEqualWeight = row.peEqualWeight ?? null;
    merged.peEqualWeightLyr = row.peEqualWeightLyr ?? null;
    if (merged.indexClose == null) merged.indexClose = row.indexClose ?? null;
  });
  (Array.isArray(pbRows) ? pbRows : []).forEach((row) => {
    if (!row?.date) return;
    const merged = ensure(row.date);
    merged.pb = row.pb ?? null;
    merged.pbMedian = row.pbMedian ?? null;
    merged.pbEqualWeight = row.pbEqualWeight ?? null;
    if (merged.indexClose == null) merged.indexClose = row.indexClose ?? null;
  });
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
};

/**
 * 全 A 估值温度：stock_a_ttm_lyr（PE）+ stock_a_all_pb（PB）的最新一行合并。
 *
 * 分位字段是上游**直接给出**的 0~1 小数（如 0.31771 = 31.77%），不自算。
 * 任一接口为空时返回 null（UI 隐藏整块）。
 */
export const mapMarketTemperature = (peRows, pbRows) => {
  const pe = pickLatestBy(
    (Array.isArray(peRows) ? peRows : [])
      .map((row) => {
        if (!row || typeof row !== 'object') return null;
        const date = toIsoDate(row.date);
        if (!date) return null;
        return {
          date,
          peTtm: toFiniteNumber(row.middlePETTM),
          peTtmAvg: toFiniteNumber(row.averagePETTM),
          peLyr: toFiniteNumber(row.middlePELYR),
          peLyrAvg: toFiniteNumber(row.averagePELYR),
          indexClose: toFiniteNumber(row.close),
          peTtmQuantileAll: toFiniteNumber(row.quantileInAllHistoryMiddlePeTtm),
          peTtmQuantile10y: toFiniteNumber(row.quantileInRecent10YearsMiddlePeTtm),
          peTtmAvgQuantileAll: toFiniteNumber(row.quantileInAllHistoryAveragePeTtm),
          peTtmAvgQuantile10y: toFiniteNumber(row.quantileInRecent10YearsAveragePeTtm),
          peLyrQuantileAll: toFiniteNumber(row.quantileInAllHistoryMiddlePeLyr),
          peLyrQuantile10y: toFiniteNumber(row.quantileInRecent10YearsMiddlePeLyr)
        };
      })
      .filter(Boolean),
    (item) => item.date
  );
  const pb = pickLatestBy(
    (Array.isArray(pbRows) ? pbRows : [])
      .map((row) => {
        if (!row || typeof row !== 'object') return null;
        const date = toIsoDate(row.date);
        if (!date) return null;
        return {
          date,
          pb: toFiniteNumber(row.middlePB),
          pbEqualWeight: toFiniteNumber(row.equalWeightAveragePB),
          pbQuantileAll: toFiniteNumber(row.quantileInAllHistoryMiddlePB),
          pbQuantile10y: toFiniteNumber(row.quantileInRecent10YearsMiddlePB),
          pbEqualWeightQuantileAll: toFiniteNumber(row.quantileInAllHistoryEqualWeightAveragePB),
          pbEqualWeightQuantile10y: toFiniteNumber(row.quantileInRecent10YearsEqualWeightAveragePB)
        };
      })
      .filter(Boolean),
    (item) => item.date
  );
  if (!pe && !pb) return null;
  const latestDate = pe?.date && pb?.date ? (pe.date > pb.date ? pe.date : pb.date) : pe?.date || pb?.date;
  return {
    date: latestDate,
    indexClose: pe?.indexClose ?? null,
    peTtm: pe?.peTtm ?? null,
    peTtmAvg: pe?.peTtmAvg ?? null,
    peLyr: pe?.peLyr ?? null,
    peLyrAvg: pe?.peLyrAvg ?? null,
    peTtmQuantileAll: pe?.peTtmQuantileAll ?? null,
    peTtmQuantile10y: pe?.peTtmQuantile10y ?? null,
    peTtmAvgQuantileAll: pe?.peTtmAvgQuantileAll ?? null,
    peTtmAvgQuantile10y: pe?.peTtmAvgQuantile10y ?? null,
    peLyrQuantileAll: pe?.peLyrQuantileAll ?? null,
    peLyrQuantile10y: pe?.peLyrQuantile10y ?? null,
    pb: pb?.pb ?? null,
    pbEqualWeight: pb?.pbEqualWeight ?? null,
    pbQuantileAll: pb?.pbQuantileAll ?? null,
    pbQuantile10y: pb?.pbQuantile10y ?? null,
    pbEqualWeightQuantileAll: pb?.pbEqualWeightQuantileAll ?? null,
    pbEqualWeightQuantile10y: pb?.pbEqualWeightQuantile10y ?? null
  };
};

/**
 * stock_market_activity_legu → 市场宽度快照。
 *
 * 每一项都是 { item, value }；「活跃度」是 '64.46%' 字符串，「统计日期」是 'YYYY-MM-DD HH:mm:ss'。
 * 缺失项归一为 null（不是 0，避免 UI 显示「0 家上涨」这种误导）。
 */
export const mapMarketBreadth = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const dict = new Map();
  rows.forEach((row) => {
    if (!row || typeof row !== 'object') return;
    const key = pickString(row.item);
    if (!key) return;
    dict.set(key, row.value);
  });
  const num = (key) => toFiniteNumber(dict.get(key));
  const rawDate = pickString(dict.get('统计日期'));
  const snapshot = {
    up: num('上涨'),
    down: num('下跌'),
    flat: num('平盘'),
    suspended: num('停牌'),
    limitUp: num('涨停'),
    limitUpReal: num('真实涨停'),
    limitDown: num('跌停'),
    limitDownReal: num('真实跌停'),
    activity: num('活跃度'),
    date: rawDate ? toIsoDate(rawDate) : null,
    updatedAt: rawDate || null
  };
  const hasAny = Object.keys(snapshot).some((k) => k !== 'date' && k !== 'updatedAt' && snapshot[k] != null);
  return hasAny ? snapshot : null;
};

/**
 * tool_trade_date_hist_sina → ['1990-12-19', ...]（去重、升序）。
 * 只保留 ISO 日期字符串，方便直接用 Set 判断 + 二分查找。
 */
export const mapTradeDates = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const set = new Set();
  rows.forEach((row) => {
    if (!row || typeof row !== 'object') return;
    const date = toIsoDate(row.trade_date ?? row['trade_date'] ?? row['日期']);
    if (date) set.add(date);
  });
  return Array.from(set).sort();
};

/** '近1年' / '近3年' / '近5年' / '近6个月' → 月数；非法返回 null */
const parsePeriodMonths = (label) => {
  const s = pickString(label);
  if (!s) return null;
  const year = s.match(/([\d.]+)\s*年/);
  if (year) {
    const n = toFiniteNumber(year[1]);
    return n == null ? null : Math.round(n * 12);
  }
  const month = s.match(/([\d.]+)\s*个?月/);
  if (month) return toFiniteNumber(month[1]);
  return null;
};

/**
 * fund_individual_analysis_xq → [{ label, months, volatility, sharpe, maxDrawdown, riskReturnRatio, antiVolatility }]
 *
 * ⚠️ 雪球口径（与本地 fundMetrics.js 自算口径不同，UI 必须标注来源）。
 * 数值均为百分数（16.09 = 16.09%），夏普是无量纲比值（-1.14）。
 */
export const mapFundRiskMetricsRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const label = pickString(row['周期']);
      if (!label) return null;
      return {
        label,
        months: parsePeriodMonths(label),
        volatility: toFiniteNumber(row['年化波动率']),
        sharpe: toFiniteNumber(row['年化夏普比率']),
        maxDrawdown: toFiniteNumber(row['最大回撤']),
        riskReturnRatio: toFiniteNumber(row['较同类风险收益比']),
        antiVolatility: toFiniteNumber(row['较同类抗风险波动'])
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.months == null ? 1e9 : a.months) - (b.months == null ? 1e9 : b.months));
};

/**
 * fund_individual_detail_hold_xq → { stock, bond, cash, other, items }
 * 仓位占比是百分数（91.07 = 91.07%）；同类型多行累加；未知类型并入 other。
 */
export const mapFundAssetAllocationRows = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const items = rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null;
      const type = pickString(row['资产类型']);
      if (!type) return null;
      return { type, weight: toFiniteNumber(row['仓位占比']) };
    })
    .filter(Boolean);
  if (items.length === 0) return null;
  const buckets = { stock: 0, bond: 0, cash: 0, other: 0 };
  let hit = false;
  items.forEach((item) => {
    if (item.weight == null) return;
    hit = true;
    if (item.type.includes('股票')) buckets.stock += item.weight;
    else if (item.type.includes('债')) buckets.bond += item.weight;
    else if (item.type.includes('现金')) buckets.cash += item.weight;
    else buckets.other += item.weight;
  });
  if (!hit) return null;
  const round2 = (n) => Math.round(n * 100) / 100;
  return {
    stock: round2(buckets.stock),
    bond: round2(buckets.bond),
    cash: round2(buckets.cash),
    other: round2(buckets.other),
    items
  };
};

/** bond_zh_us_rate 最新一行 → 中美国债收益率快照 */
export const mapMacroBondRateRows = (rows) => {
  const latest = pickLatestBy(
    (Array.isArray(rows) ? rows : [])
      .map((row) => {
        if (!row || typeof row !== 'object') return null;
        const date = toIsoDate(row['日期']);
        if (!date) return null;
        return {
          date,
          cn2y: toFiniteNumber(row['中国国债收益率2年']),
          cn5y: toFiniteNumber(row['中国国债收益率5年']),
          cn10y: toFiniteNumber(row['中国国债收益率10年']),
          cn30y: toFiniteNumber(row['中国国债收益率30年']),
          spread10y2y: toFiniteNumber(row['中国国债收益率10年-2年']),
          us2y: toFiniteNumber(row['美国国债收益率2年']),
          us5y: toFiniteNumber(row['美国国债收益率5年']),
          us10y: toFiniteNumber(row['美国国债收益率10年']),
          us30y: toFiniteNumber(row['美国国债收益率30年'])
        };
      })
      .filter(Boolean),
    (item) => item.date
  );
  return latest || null;
};

/** macro_china_cpi 最新一月 → { month, yoy, mom, cumulative } */
export const mapMacroCpiRows = (rows) => {
  const latest = pickLatestBy(
    (Array.isArray(rows) ? rows : [])
      .map((row) => {
        if (!row || typeof row !== 'object') return null;
        const month = parseChineseMonth(row['月份']);
        if (!month) return null;
        return {
          month,
          yoy: toFiniteNumber(row['全国-同比增长']),
          mom: toFiniteNumber(row['全国-环比增长']),
          cumulative: toFiniteNumber(row['全国-累计'])
        };
      })
      .filter(Boolean),
    (item) => item.month
  );
  return latest || null;
};

/** macro_china_lpr 最新一行 → { date, lpr1y, lpr5y, rate1, rate2 } */
export const mapMacroLprRows = (rows) => {
  const latest = pickLatestBy(
    (Array.isArray(rows) ? rows : [])
      .map((row) => {
        if (!row || typeof row !== 'object') return null;
        const date = toIsoDate(row.TRADE_DATE ?? row['TRADE_DATE'] ?? row['日期']);
        if (!date) return null;
        return {
          date,
          lpr1y: toFiniteNumber(row.LPR1Y),
          lpr5y: toFiniteNumber(row.LPR5Y),
          rate1: toFiniteNumber(row.RATE_1),
          rate2: toFiniteNumber(row.RATE_2)
        };
      })
      .filter(Boolean),
    (item) => item.date
  );
  return latest || null;
};

/** macro_china_money_supply 最新一月 → { month, m2, m2Yoy, m1, m1Yoy, m0, m0Yoy }（数量单位：亿元） */
export const mapMacroMoneySupplyRows = (rows) => {
  const latest = pickLatestBy(
    (Array.isArray(rows) ? rows : [])
      .map((row) => {
        if (!row || typeof row !== 'object') return null;
        const month = parseChineseMonth(row['月份']);
        if (!month) return null;
        return {
          month,
          m2: toFiniteNumber(row['货币和准货币(M2)-数量(亿元)']),
          m2Yoy: toFiniteNumber(row['货币和准货币(M2)-同比增长']),
          m1: toFiniteNumber(row['货币(M1)-数量(亿元)']),
          m1Yoy: toFiniteNumber(row['货币(M1)-同比增长']),
          m0: toFiniteNumber(row['流通中的现金(M0)-数量(亿元)']),
          m0Yoy: toFiniteNumber(row['流通中的现金(M0)-同比增长'])
        };
      })
      .filter(Boolean),
    (item) => item.month
  );
  return latest || null;
};

/** macro_china_pmi 最新一月 → { month, manufacturing, nonManufacturing } */
export const mapMacroPmiRows = (rows) => {
  const latest = pickLatestBy(
    (Array.isArray(rows) ? rows : [])
      .map((row) => {
        if (!row || typeof row !== 'object') return null;
        const month = parseChineseMonth(row['月份']);
        if (!month) return null;
        return {
          month,
          manufacturing: toFiniteNumber(row['制造业-指数']),
          nonManufacturing: toFiniteNumber(row['非制造业-指数'])
        };
      })
      .filter(Boolean),
    (item) => item.month
  );
  return latest || null;
};

/**
 * stock_zh_index_value_csindex → 最新一行 { date, name, pe1, pe2, dividendYield1, dividendYield2 }
 *
 * ⚠️ 上游只回最近 ~20 个交易日，且**没有 PB**，因此本接口只用于给指数估值区块补「股息率」。
 */
export const mapIndexDividendCsindexRows = (rows) => {
  const latest = pickLatestBy(
    (Array.isArray(rows) ? rows : [])
      .map((row) => {
        if (!row || typeof row !== 'object') return null;
        const date = toIsoDate(row['日期']);
        if (!date) return null;
        return {
          date,
          name: pickString(row['指数中文简称']),
          pe1: toFiniteNumber(row['市盈率1']),
          pe2: toFiniteNumber(row['市盈率2']),
          dividendYield1: toFiniteNumber(row['股息率1']),
          dividendYield2: toFiniteNumber(row['股息率2'])
        };
      })
      .filter(Boolean),
    (item) => item.date
  );
  return latest || null;
};
