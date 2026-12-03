import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import { isArray, isNil, isNumber, isObject, isString } from 'lodash';
import { storageStore } from '../stores';
import { asyncPool, withRetry } from '../lib/asyncHelper';
import { fetchWithRetry } from '../lib/fetchWithRetry';
import { getQueryClient } from '../lib/get-query-client';
import { createManualQueryCache } from '../lib/manualQueryCache';
import * as qk from '../lib/query-keys';
import { isSupabaseConfigured, supabase, canUseSupabaseBusiness, tripSupabaseCircuit } from '../lib/supabase';
import { isTradingDay } from '../lib/tradingCalendar';
import { AKTOOLS_PROVIDER, AKTOOLS_NEWS_SOURCES, AKTOOLS_NEWS_IMPORTANT_VIEW } from '@/app/providers/aktools';
import { mergeMarketFlash, filterBySource, resolveFlashSources } from '../lib/newsFeed';
import {
  getCachedFundRankOpen,
  getCachedStockFundamental,
  getCachedStockHkValueHistory,
  getCachedStockValueWindow,
  writeCache as writeStockFundamentalCache,
  writeCachedFundRankOpen,
  writeCachedStockHkValueHistory,
  writeCachedStockValueWindow
} from '@/app/providers/aktools/aktools-daily-cache';
import { useSettingsStore } from '../stores/settingsStore';
import { useValuationProgressStore } from '../stores/valuationProgressStore';
import { classifyFund, refineClassificationByHoldings } from '@/app/lib/fundClassifier';
import {
  calculateValuationScore,
  extractMetricsFromHoldingsValuation,
  computePercentile,
  shrinkPercentile
} from '@/app/lib/valuationEngine';
import { computeIndexValuation, resolveLgIndexSymbol } from '@/app/lib/indexValuation';
import {
  buildValuationScoreSeries,
  summarizeValuationSeries,
  getPeriodRange,
  VALUATION_PERIODS,
  DEFAULT_VALUATION_PERIOD
} from '@/app/lib/valuationHistory';
import { scoreProgressKey, historyProgressKey } from '@/app/lib/valuationProgressKeys';
import { composeValuationConfidence } from '@/app/lib/valuationConfidence';
import {
  buildDailyMetrics,
  deriveDividendYieldReference,
  MIN_REFERENCE_SAMPLES,
  describeDispersion
} from '@/app/lib/valuationMetrics';
import { bindPeerPoolStorage, valuationPeerPool, computeRelativePercentile } from '@/app/lib/valuationPeerPool';

import { DEFAULT_TZ, ONE_DAY_MS } from '@/app/constants';

dayjs.extend(utc);
dayjs.extend(timezone);

// 自选池横向分位的存储走 storageStore（不直接用 window.localStorage）
bindPeerPoolStorage(storageStore);

const getBrowserTimeZone = () => {
  if (typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz || DEFAULT_TZ;
  }
  return DEFAULT_TZ;
};
const TZ = getBrowserTimeZone();
dayjs.tz.setDefault(TZ);
const nowInTz = () => dayjs().tz(TZ);
const toTz = (input) => (input ? dayjs.tz(input, TZ) : nowInTz());
// 市场日期边界（「今天」是哪一天、区间终点）必须按北京时间，不能用浏览器时区
const nowInMarketTz = () => dayjs().tz(DEFAULT_TZ);

/**
 * 手动读写缓存的 TTL 表。
 *
 * 本文件里所有「手动 set/get、没有 useQuery 观察者」的缓存都必须走它：
 * TanStack Query v5 的 `setQueryData(key, data, { staleTime })` 会静默丢弃 staleTime，
 * 而 `getQueryData()` 不检查时效，条目实际只受 gcTime（默认 5 分钟）约束。
 * 详见 app/lib/manualQueryCache.js 顶部说明与 __tests__/manualQueryCache.test.js。
 */
const manualCache = createManualQueryCache({ getQueryClient });

/**
 * 获取单位净值的缓存时长（单位：毫秒）
 * - 交易日交易时段（09:30-15:00）：30 分钟，减少高频刷新时的冗余请求
 * - 非交易时段（含周末、节假日、闭市）：5 分钟，确保净值更新后能尽快捕获
 */
const getNetValueStaleTime = () => {
  const now = nowInTz();
  const day = now.day();
  const isWeekend = day === 0 || day === 6;

  // 判定是否为交易日（利用 tradingCalendar 的缓存，若未加载则回退到周末判断）
  const tradingDay = isTradingDay(now);

  const hour = now.hour();
  const minute = now.minute();
  const timeNum = hour * 100 + minute;

  // A股交易时段：09:30-11:30, 13:00-15:00
  // 加上前后各 5 分钟冗余：09:25-11:35, 12:55-15:05
  const isTradingTime = tradingDay && ((timeNum >= 925 && timeNum <= 1135) || (timeNum >= 1255 && timeNum <= 1505));

  if (isTradingTime) {
    return 30 * 60 * 1000; // 30 分钟
  }
  return 5 * 60 * 1000; // 5 分钟
};

// ============================================================================
// fund_related & fund_secid 批量微任务合并与防抖去重合并加载器 (DataLoader Pattern)
// ============================================================================

// 1. fund_related 缓存和队列
const relatedSectorsInflight = new Map(); // key = "code|seg" -> { promise, resolve }
const relatedSectorsQueue = new Map(); // key = seg -> Set(code)
let relatedSectorsTimeout = null;

// 2. fund_secid 缓存和队列
const fundSecidsInflight = new Map(); // key = label -> { promise, resolve }
const fundSecidsQueue = new Set(); // Set(label)
let fundSecidsTimeout = null;

const processRelatedSectorsQueue = async () => {
  if (relatedSectorsQueue.size === 0) return;

  // 无登录会话或服务熔断：直接以空值结束所有等待中的请求，不再发起网络请求
  if (!canUseSupabaseBusiness()) {
    for (const [seg, codesSet] of relatedSectorsQueue.entries()) {
      for (const code of codesSet) {
        const key = `${code}|${seg}`;
        const resolver = relatedSectorsInflight.get(key);
        if (resolver) {
          resolver.resolve('');
          relatedSectorsInflight.delete(key);
        }
      }
    }
    relatedSectorsQueue.clear();
    relatedSectorsTimeout = null;
    return;
  }

  const currentQueues = new Map(relatedSectorsQueue);
  relatedSectorsQueue.clear();
  relatedSectorsTimeout = null;

  for (const [seg, codesSet] of currentQueues.entries()) {
    const missingCodes = Array.from(codesSet);
    if (missingCodes.length === 0) continue;

    try {
      const { data, error } = await withRetry(() =>
        supabase.from('fund_related').select('fund_code, related_sector').in('fund_code', missingCodes)
      );

      if (error) throw error;

      const foundMap = new Map();
      if (isArray(data)) {
        data.forEach((item) => {
          const c = String(item.fund_code).trim();
          const v = item.related_sector != null ? String(item.related_sector).trim() : '';
          foundMap.set(c, v);
        });
      }

      for (const code of missingCodes) {
        const value = foundMap.get(code) || '';
        manualCache.set(qk.relatedSectors(code, seg), value, ONE_DAY_MS);

        const key = `${code}|${seg}`;
        const resolver = relatedSectorsInflight.get(key);
        if (resolver) {
          resolver.resolve(value);
          relatedSectorsInflight.delete(key);
        }
      }
    } catch (e) {
      // PostgREST 业务错误才带 code；无 code 视为域名不可达/断网，触发熔断冷却
      if (!e?.code) tripSupabaseCircuit();
      for (const code of missingCodes) {
        const key = `${code}|${seg}`;
        const resolver = relatedSectorsInflight.get(key);
        if (resolver) {
          resolver.resolve('');
          relatedSectorsInflight.delete(key);
        }
      }
    }
  }
};

const processFundSecidsQueue = async () => {
  if (fundSecidsQueue.size === 0) return;

  // 无登录会话或服务熔断：直接以空值结束所有等待中的请求，不再发起网络请求
  if (!canUseSupabaseBusiness()) {
    for (const label of fundSecidsQueue) {
      const resolver = fundSecidsInflight.get(label);
      if (resolver) {
        resolver.resolve('');
        fundSecidsInflight.delete(label);
      }
    }
    fundSecidsQueue.clear();
    fundSecidsTimeout = null;
    return;
  }

  const missingLabels = Array.from(fundSecidsQueue);
  fundSecidsQueue.clear();
  fundSecidsTimeout = null;

  try {
    const { data, error } = await withRetry(() =>
      supabase.from('fund_secid').select('related_sector, secid').in('related_sector', missingLabels)
    );

    if (error) throw error;

    const foundMap = new Map();
    if (isArray(data)) {
      data.forEach((item) => {
        const l = String(item.related_sector).trim();
        const s = item.secid != null ? String(item.secid).trim() : '';
        foundMap.set(l, s);
      });
    }

    for (const label of missingLabels) {
      const value = foundMap.get(label) || '';
      manualCache.set(qk.fundSecid(label), value, ONE_DAY_MS);

      const resolver = fundSecidsInflight.get(label);
      if (resolver) {
        resolver.resolve(value);
        fundSecidsInflight.delete(label);
      }
    }
  } catch (e) {
    if (!e?.code) tripSupabaseCircuit();
    for (const label of missingLabels) {
      const resolver = fundSecidsInflight.get(label);
      if (resolver) {
        resolver.resolve('');
        fundSecidsInflight.delete(label);
      }
    }
  }
};

/**
 * 批量获取基金「关联板块」
 * @param {string[]} codes
 */
export const fetchRelatedSectorsBatch = async (codes, { cacheTime = ONE_DAY_MS, authSegment = 'anon' } = {}) => {
  if (!isArray(codes) || codes.length === 0) return {};
  if (!canUseSupabaseBusiness()) return {};

  const seg = authSegment != null && authSegment !== '' ? String(authSegment) : 'anon';
  const results = {};

  const promisesToWait = [];

  for (const c of codes) {
    const normalized = String(c).trim();
    if (!normalized) continue;

    // 优先从 React Query 同步缓存中取
    const cached = manualCache.get(qk.relatedSectors(normalized, seg));
    if (cached !== undefined) {
      results[normalized] = cached;
      continue;
    }

    const inflightKey = `${normalized}|${seg}`;
    if (relatedSectorsInflight.has(inflightKey)) {
      // 存在正在处理的相同请求，直接复用它的 Promise
      promisesToWait.push(
        relatedSectorsInflight.get(inflightKey).promise.then((val) => {
          results[normalized] = val;
        })
      );
    } else {
      // 新增一个微任务合并的 Promise
      let resolveFn;
      const promise = new Promise((resolve) => {
        resolveFn = resolve;
      });
      relatedSectorsInflight.set(inflightKey, { promise, resolve: resolveFn });

      if (!relatedSectorsQueue.has(seg)) {
        relatedSectorsQueue.set(seg, new Set());
      }
      relatedSectorsQueue.get(seg).add(normalized);

      promisesToWait.push(
        promise.then((val) => {
          results[normalized] = val;
        })
      );
    }
  }

  // 触发微任务级别的合并批量查询
  if (relatedSectorsQueue.size > 0 && !relatedSectorsTimeout) {
    relatedSectorsTimeout = setTimeout(processRelatedSectorsQueue, 0);
  }

  if (promisesToWait.length > 0) {
    await Promise.all(promisesToWait);
  }

  return results;
};

const SECTOR_QUOTE_CACHE_MS = 60 * 1000;

/**
 * 批量获取板块 secid
 * @param {string[]} labels
 */
export const fetchFundSecidsBatch = async (labels, { cacheTime = ONE_DAY_MS } = {}) => {
  if (!isArray(labels) || labels.length === 0) return {};
  if (!canUseSupabaseBusiness()) return {};

  const results = {};

  const promisesToWait = [];

  for (const label of labels) {
    const normalized = String(label).trim();
    if (!normalized) continue;

    // 优先从 React Query 同步缓存中取
    const cached = manualCache.get(qk.fundSecid(normalized));
    if (cached !== undefined) {
      results[normalized] = cached;
      continue;
    }

    if (fundSecidsInflight.has(normalized)) {
      // 存在正在处理的相同请求，直接复用它的 Promise
      promisesToWait.push(
        fundSecidsInflight.get(normalized).promise.then((val) => {
          results[normalized] = val;
        })
      );
    } else {
      // 新增一个微任务合并的 Promise
      let resolveFn;
      const promise = new Promise((resolve) => {
        resolveFn = resolve;
      });
      fundSecidsInflight.set(normalized, { promise, resolve: resolveFn });

      fundSecidsQueue.add(normalized);

      promisesToWait.push(
        promise.then((val) => {
          results[normalized] = val;
        })
      );
    }
  }

  // 触发微任务级别的合并批量查询
  if (fundSecidsQueue.size > 0 && !fundSecidsTimeout) {
    fundSecidsTimeout = setTimeout(processFundSecidsQueue, 0);
  }

  if (promisesToWait.length > 0) {
    await Promise.all(promisesToWait);
  }

  return results;
};

/**
 * 批量获取东方财富板块/指数行情（单次请求）
 * @param {string[]} secids
 * @returns {Promise<Record<string, { name: string, code: string, pct: number|null }|null>>}
 */
export const fetchEastmoneySectorQuotesBatch = async (secids, { cacheTime = SECTOR_QUOTE_CACHE_MS } = {}) => {
  if (!isArray(secids) || secids.length === 0) return {};
  if (typeof fetch === 'undefined') return {};

  const results = {};
  const missingSecids = [];

  for (const secid of secids) {
    const s = secid != null ? String(secid).trim() : '';
    if (!s) continue;
    const cached = manualCache.get(qk.eastSectorQuote(s));
    if (cached !== undefined) {
      results[s] = cached;
    } else {
      missingSecids.push(s);
    }
  }

  if (missingSecids.length === 0) return results;

  const chunkSize = 20;
  const chunks = [];
  for (let i = 0; i < missingSecids.length; i += chunkSize) {
    chunks.push(missingSecids.slice(i, i + chunkSize));
  }

  try {
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const url = `https://push2delay.eastmoney.com/api/qt/ulist.np/get?fields=f12,f13,f14,f3&secids=${encodeURIComponent(chunk.join(','))}`;
          const res = await fetch(url);
          if (!res.ok) return;
          const json = await res.json();
          const diff = json?.data?.diff;
          if (!isArray(diff)) return;

          for (const item of diff) {
            const code = item.f12 != null ? String(item.f12) : '';
            const market = item.f13 != null ? String(item.f13) : '';
            const key = market && code ? `${market}.${code}` : '';
            if (!key) continue;

            const f3 = item.f3;
            const pct = f3 != null && Number.isFinite(Number(f3)) ? Number(f3) / 100 : null;
            const quote = {
              name: item.f14 != null ? String(item.f14) : '',
              code,
              pct
            };

            results[key] = quote;
            manualCache.set(qk.eastSectorQuote(key), quote, cacheTime);
          }
        } catch (e) {
          console.error('Fetch sector quotes batch chunk error:', e);
        }
      })
    );

    for (const s of missingSecids) {
      if (results[s] === undefined) {
        results[s] = null;
        manualCache.set(qk.eastSectorQuote(s), null, cacheTime);
      }
    }
  } catch (e) {
    for (const s of missingSecids) {
      if (results[s] === undefined) results[s] = null;
    }
  }

  return results;
};

function normalizeEastmoneyScriptUrl(url) {
  let key = url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete('_');
    parsed.searchParams.delete('_t');
    key = parsed.toString();
  } catch (e) {}
  return key;
}

/** 东方财富 F10 / FundArchives 等 JSONP（window.apidata），不做缓存；由 loadScript / fetchQuery 控制 staleTime */
function runEastmoneyF10ScriptForApidata(url, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;

    let done = false;
    const cleanup = () => {
      done = true;
      if (timer) clearTimeout(timer);
      if (document.body.contains(script)) document.body.removeChild(script);
    };

    const timer = setTimeout(() => {
      if (done) return;
      cleanup();
      resolve({ ok: false, error: '请求超时' });
    }, timeoutMs);

    script.onload = () => {
      if (done) return;
      cleanup();
      let apidata;
      try {
        apidata = window?.apidata ? JSON.parse(JSON.stringify(window.apidata)) : undefined;
      } catch (e) {
        apidata = window?.apidata;
      }
      resolve({ ok: true, apidata });
    };

    script.onerror = () => {
      if (done) return;
      cleanup();
      resolve({ ok: false, error: '数据加载失败' });
    };

    document.body.appendChild(script);
  });
}

export const loadScript = (url, options = {}) => {
  if (typeof document === 'undefined' || !document.body) return Promise.resolve(null);

  const { staleTime = 10 * 60 * 1000 } = options;
  const norm = normalizeEastmoneyScriptUrl(url);
  const qc = getQueryClient();

  return qc
    .fetchQuery({
      queryKey: qk.eastmoneyScript(norm),
      queryFn: () => runEastmoneyF10ScriptForApidata(url),
      staleTime: staleTime
    })
    .then((result) => {
      if (!result?.ok) {
        qc.removeQueries({ queryKey: qk.eastmoneyScript(norm) });
        throw new Error(result?.error || '数据加载失败');
      }
      return result.apidata;
    });
};

export const fetchFundNetValue = async (code, date) => {
  if (typeof window === 'undefined') return null;
  // F10DataApi.aspx 已失效，改用 pingzhongdata 查找指定日期净值
  try {
    const pz = await fetchFundPingzhongdata(String(code).trim(), { cacheTime: getNetValueStaleTime() });
    const trend = pz?.Data_netWorthTrend;
    if (!isArray(trend) || trend.length === 0) return null;
    for (const d of trend) {
      if (!d || !isNumber(d.x)) continue;
      const pointDate = dayjs(d.x).tz(TZ).format('YYYY-MM-DD');
      if (pointDate === date) {
        const nav = Number(d.y);
        return Number.isFinite(nav) ? nav : null;
      }
    }
    return null;
  } catch (e) {
    return null;
  }
};

const parseLatestNetValueFromLsjzContent = (content) => {
  if (!content || content.includes('暂无数据')) return null;
  const rowMatches = content.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  for (const row of rowMatches) {
    const cells = row.match(/<td[^>]*>(.*?)<\/td>/gi) || [];
    if (!cells.length) continue;
    const getText = (td) => td.replace(/<[^>]+>/g, '').trim();
    const dateStr = getText(cells[0] || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) continue;
    const navStr = getText(cells[1] || '');
    const nav = parseFloat(navStr);
    if (!Number.isFinite(nav)) continue;
    let growth = null;
    for (const c of cells) {
      const txt = getText(c);
      const m = txt.match(/([-+]?\d+(?:\.\d+)?)\s*%/);
      if (m) {
        growth = parseFloat(m[1]);
        break;
      }
    }
    return { date: dateStr, nav, growth };
  }
  return null;
};

/**
 * 解析历史净值数据（支持多条记录）
 * 返回按日期升序排列的净值数组
 */
/**
 * 根据 lsjz 升序净值列表推算「上一完整交易日」相对再前一日的涨跌幅与每份净值差（用于昨日收益）
 */
const computeYesterdayNavMetricsFromList = (navList) => {
  const out = { yesterdayZzl: null, yesterdayNavDelta: null };
  try {
    const len = navList.length;
    if (len < 2) return out;
    const rowPrev = navList[len - 2];
    out.yesterdayZzl = Number.isFinite(rowPrev?.growth) ? rowPrev.growth : null;
    if (len >= 3) {
      const navP = navList[len - 2].nav;
      const navPP = navList[len - 3].nav;
      if (Number.isFinite(navP) && Number.isFinite(navPP)) {
        out.yesterdayNavDelta = navP - navPP;
      }
    } else if (len === 2) {
      const r0 = navList[0];
      const g = r0.growth;
      if (Number.isFinite(g) && Number.isFinite(r0.nav)) {
        out.yesterdayNavDelta = r0.nav - r0.nav / (1 + g / 100);
      }
    }
  } catch {
    return out;
  }
  return out;
};

const parseNetValuesFromLsjzContent = (content) => {
  if (!content || content.includes('暂无数据')) return [];
  const rowMatches = content.match(/<tr[\s\S]*?<\/tr>/gi) || [];
  const results = [];
  for (const row of rowMatches) {
    const cells = row.match(/<td[^>]*>(.*?)<\/td>/gi) || [];
    if (!cells.length) continue;
    const getText = (td) => td.replace(/<[^>]+>/g, '').trim();
    const dateStr = getText(cells[0] || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) continue;
    const navStr = getText(cells[1] || '');
    const nav = parseFloat(navStr);
    if (!Number.isFinite(nav)) continue;
    let growth = null;
    for (const c of cells) {
      const txt = getText(c);
      const m = txt.match(/([-+]?\d+(?:\.\d+)?)\s*%/);
      if (m) {
        growth = parseFloat(m[1]);
        break;
      }
    }

    let dividend = null;
    const divText = getText(cells[6] || '');
    const divMatch = divText.match(/派现金(\d+(?:\.\d+)?)/);
    if (divMatch) {
      dividend = parseFloat(divMatch[1]);
    }

    results.push({ date: dateStr, nav, growth, dividend });
  }
  // 返回按日期升序排列的结果（API返回的是倒序，需要反转）
  return results.reverse();
};

/**
 * 按日期区间批量拉取历史净值（lsjz），支持分页，减少逐日请求次数。
 * @param {string} code 基金代码
 * @param {string} sdate 开始 YYYY-MM-DD
 * @param {string} edate 结束 YYYY-MM-DD
 * @returns {Promise<Array<{ date: string, nav: number, growth: number|null }>>} 按日期升序
 */
export const fetchFundNetValueRange = async (code, sdate, edate) => {
  if (typeof window === 'undefined') return [];
  if (!isString(code) || !String(code).trim()) return [];
  if (
    !isString(sdate) ||
    !isString(edate) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(sdate) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(edate)
  ) {
    return [];
  }
  if (sdate > edate) return [];

  // F10DataApi.aspx 已失效，改用 pingzhongdata 作为数据源
  const c = String(code).trim();
  try {
    const pz = await fetchFundPingzhongdata(c);
    const trend = pz?.Data_netWorthTrend;
    if (!isArray(trend) || trend.length === 0) return [];

    const valid = trend.filter((d) => d && isNumber(d.x) && Number.isFinite(Number(d.y))).sort((a, b) => a.x - b.x);

    const byDate = new Map();
    const pointByDate = new Map();
    for (const d of valid) {
      const date = dayjs(d.x).tz(TZ).format('YYYY-MM-DD');
      const nav = Number(d.y);
      if (!Number.isFinite(nav) || nav <= 0) continue;
      byDate.set(date, nav);
      pointByDate.set(date, d);
    }

    const allDates = Array.from(byDate.keys()).sort();
    const results = [];
    for (let i = 0; i < allDates.length; i++) {
      const date = allDates[i];
      if (date < sdate || date > edate) continue;
      const nav = byDate.get(date);
      let growth = null;
      if (i > 0) {
        const prevNav = byDate.get(allDates[i - 1]);
        if (Number.isFinite(prevNav) && prevNav > 0) {
          growth = ((nav - prevNav) / prevNav) * 100;
        }
      }
      let dividend = null;
      const point = pointByDate.get(date);
      const unitMoney = String(point?.unitMoney || '').trim();
      const divMatch = unitMoney.match(/派现金(\d+(?:\.\d+)?)/);
      if (divMatch) {
        dividend = parseFloat(divMatch[1]);
      }
      results.push({ date, nav, growth, dividend });
    }
    return results;
  } catch {
    return [];
  }
};

/**
 * 拉取基金历史分红数据。
 * @param {string} code 基金代码
 * @param {string} sdate 开始 YYYY-MM-DD
 * @returns {Promise<Array<{ date: string, dividend: number, nav: number }>>} 按日期升序
 */
export const fetchFundDividends = async (code, sdate) => {
  const edate = dayjs().format('YYYY-MM-DD');
  const rows = await fetchFundNetValueRange(code, sdate, edate);
  return rows
    .filter((r) => r.dividend !== undefined && r.dividend !== null)
    .map((r) => ({
      date: r.date,
      dividend: r.dividend,
      nav: r.nav
    }));
};

/**
 * 从业绩趋势接口（pingzhongdata.Data_netWorthTrend）提取指定日期范围的净值序列。
 * 返回格式与 fetchFundNetValueRange 完全一致，可作为 lsjz 的替代数据源。
 * @param {string} code 基金代码
 * @param {string} sdate 开始日期 YYYY-MM-DD（含）
 * @param {string} edate 结束日期 YYYY-MM-DD（含）
 * @param {object} [options]
 * @param {number} [options.cacheTime] - pingzhongdata 缓存时长，默认 1 小时
 * @returns {Promise<Array<{ date: string, nav: number, growth: number|null }>>} 按日期升序
 */
export const fetchNetValueRangeFromTrend = async (code, sdate, edate, options = {}) => {
  if (typeof window === 'undefined') return [];
  if (!isString(code) || !String(code).trim()) return [];
  if (
    !isString(sdate) ||
    !isString(edate) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(sdate) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(edate)
  ) {
    return [];
  }
  if (sdate > edate) return [];

  const { cacheTime = 60 * 60 * 1000 } = options;

  try {
    const pz = await fetchFundPingzhongdata(String(code).trim(), { cacheTime });
    const trend = pz?.Data_netWorthTrend;
    if (!isArray(trend) || trend.length === 0) return [];

    // 过滤出有效数据点并按时间升序排列
    const valid = trend.filter((d) => d && isNumber(d.x) && Number.isFinite(Number(d.y))).sort((a, b) => a.x - b.x);

    // 按日期去重（同一天可能有多个数据点，取最后一条）并转换格式
    const byDate = new Map();
    for (const d of valid) {
      const date = dayjs(d.x).tz(TZ).format('YYYY-MM-DD');
      const nav = Number(d.y);
      if (!Number.isFinite(nav) || nav <= 0) continue;
      byDate.set(date, nav); // 同日覆盖取最后一条
    }

    // 提取范围内数据并计算 growth（日涨跌幅）
    const allDates = Array.from(byDate.keys()).sort();
    const results = [];
    for (let i = 0; i < allDates.length; i++) {
      const date = allDates[i];
      if (date < sdate || date > edate) continue;
      const nav = byDate.get(date);
      let growth = null;
      // 寻找前一个交易日净值用于计算涨跌幅
      if (i > 0) {
        const prevNav = byDate.get(allDates[i - 1]);
        if (Number.isFinite(prevNav) && prevNav > 0) {
          growth = ((nav - prevNav) / prevNav) * 100;
        }
      }
      results.push({ date, nav, growth });
    }

    return results;
  } catch {
    return [];
  }
};

/**
 * 从业绩趋势接口（pingzhongdata.Data_netWorthTrend）中提取最新有效的净值与涨跌幅信息，
 * 用于 F10 历史净值接口（lsjz）失效时的替代数据源。
 * @param {string} code 基金代码
 * @returns {Promise<{ dwjz: string, zzl: number, jzrq: string, lastNav: string|null, yesterdayZzl: number|null, yesterdayNavDelta: number|null }|null>}
 */
export const fetchNavMetricsFromTrendFallback = async (code) => {
  if (typeof window === 'undefined') return null;
  if (!isString(code) || !String(code).trim()) return null;

  try {
    const pz = await fetchFundPingzhongdata(String(code).trim(), { cacheTime: 60 * 60 * 1000 });
    const trend = pz?.Data_netWorthTrend;
    if (!isArray(trend) || trend.length === 0) return null;

    const valid = trend
      .filter(
        (d) =>
          isObject(d) &&
          isNumber(d.x) &&
          Number.isFinite(Number(d.y)) &&
          !isNil(d.equityReturn) &&
          Number.isFinite(Number(d.equityReturn))
      )
      .sort((a, b) => a.x - b.x);

    if (valid.length === 0) return null;

    const latest = valid[valid.length - 1];
    const prev = valid.length > 1 ? valid[valid.length - 2] : null;

    const dwjz = String(latest.y);
    const zzl = Number(latest.equityReturn);
    const jzrq = dayjs(latest.x).tz(TZ).format('YYYY-MM-DD');
    const lastNav = !isNil(prev) ? String(prev.y) : null;
    const yesterdayZzl =
      !isNil(prev) && !isNil(prev.equityReturn) && Number.isFinite(Number(prev.equityReturn))
        ? Number(prev.equityReturn)
        : null;
    const yesterdayNavDelta =
      !isNil(prev) && Number.isFinite(Number(prev.y)) ? Number(latest.y) - Number(prev.y) : null;

    return {
      dwjz,
      zzl,
      jzrq,
      lastNav,
      yesterdayZzl,
      yesterdayNavDelta
    };
  } catch {
    return null;
  }
};

const extractHoldingsReportDate = (html) => {
  if (!html) return null;

  // 优先匹配带有“报告期 / 截止日期”等关键字附近的日期
  const m1 = html.match(/(报告期|截止日期)[^0-9]{0,20}(\d{4}-\d{2}-\d{2})/);
  if (m1) return m1[2];

  // 兜底：取文中出现的第一个 yyyy-MM-dd 格式日期
  const m2 = html.match(/(\d{4}-\d{2}-\d{2})/);
  return m2 ? m2[1] : null;
};

const isLastQuarterReport = (reportDateStr) => {
  if (!reportDateStr) return false;

  const report = dayjs(reportDateStr, 'YYYY-MM-DD');
  if (!report.isValid()) return false;

  const now = nowInTz();
  // 允许最近 6 个月内的报告（覆盖上一季度 + 上上季度，兼容披露延迟）
  const sixMonthsAgo = now.subtract(6, 'month');
  return report.isAfter(sixMonthsAgo) && report.isBefore(now.add(7, 'day'));
};

export const fetchSmartFundNetValue = async (code, startDate) => {
  const today = nowInMarketTz().startOf('day');
  let current = toTz(startDate).startOf('day');
  for (let i = 0; i < 30; i++) {
    if (current.isAfter(today)) break;
    const dateStr = current.format('YYYY-MM-DD');
    const val = await fetchFundNetValue(code, dateStr);
    if (val !== null) {
      return { date: dateStr, value: val };
    }
    current = current.add(1, 'day');
  }
  return null;
};

export const fetchSmartFundNetValueBackward = async (code, startDate) => {
  const today = nowInMarketTz().startOf('day');
  let current = toTz(startDate).startOf('day');
  if (current.isAfter(today)) current = today;
  for (let i = 0; i < 30; i++) {
    const dateStr = current.format('YYYY-MM-DD');
    const val = await fetchFundNetValue(code, dateStr);
    if (val !== null) {
      return { date: dateStr, value: val };
    }
    current = current.subtract(1, 'day');
  }
  return null;
};

export const fetchFundDataFallback = async (c) => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('无浏览器环境');
  }
  return new Promise(async (resolve, reject) => {
    try {
      // 尝试并行获取 F10 数据和通过搜索接口获取基金名称
      const f10Promise = (async () => {
        // F10DataApi.aspx 已失效，直接使用 pingzhongdata 获取净值指标
        const trendFallback = await fetchNavMetricsFromTrendFallback(c);
        if (!isNil(trendFallback)) {
          return {
            latest: {
              date: trendFallback.jzrq,
              nav: trendFallback.dwjz,
              growth: trendFallback.zzl
            },
            previousNav: !isNil(trendFallback.lastNav) ? { nav: trendFallback.lastNav } : null,
            yM: {
              yesterdayZzl: trendFallback.yesterdayZzl,
              yesterdayNavDelta: trendFallback.yesterdayNavDelta
            }
          };
        }
        return { latest: null, previousNav: null, yM: { yesterdayZzl: null, yesterdayNavDelta: null } };
      })();

      const namePromise = (async () => {
        try {
          // 通过搜索接口查询该代码对应的基金详情
          const results = await searchFunds(c);
          const found = results.find((item) => item.CODE === c);
          return found ? found.NAME || found.SHORTNAME : null;
        } catch (e) {
          return null;
        }
      })();

      const [navResult, fundName] = await Promise.all([f10Promise, namePromise]);

      if (navResult && navResult.latest && navResult.latest.nav) {
        const { latest, previousNav, yM } = navResult;
        resolve({
          code: c,
          name: fundName || `基金(${c})`,
          dwjz: String(latest.nav),
          lastNav: previousNav ? String(previousNav.nav) : null,
          gsz: null,
          gztime: null,
          jzrq: latest.date,
          gszzl: null,
          zzl: Number.isFinite(latest.growth) ? latest.growth : null,
          yesterdayZzl: yM.yesterdayZzl,
          yesterdayNavDelta: yM.yesterdayNavDelta,
          noValuation: true,
          valuationSource: 'fallback',
          holdings: [],
          holdingsReportDate: null,
          holdingsIsLastQuarter: false
        });
      } else {
        reject(new Error('未能获取到基金数据'));
      }
    } catch (e) {
      reject(new Error('基金数据加载失败'));
    }
  });
};

const RTF_FUND_DEBUG_LS_KEY = 'rtf_debug_fund';
function fundDebugEnabled() {
  try {
    // 仅开发环境允许输出调试日志（避免生产环境污染控制台）
    if (typeof process !== 'undefined' && process?.env?.NODE_ENV === 'production') return false;
    if (typeof window === 'undefined') return false;
    const v = storageStore.getItem(RTF_FUND_DEBUG_LS_KEY);
    return v === '1' || v === 'true';
  } catch (e) {
    return false;
  }
}
function fundDebugLog(...args) {
  try {
    if (!fundDebugEnabled()) return;

    console.debug('[fund][debug]', ...args);
  } catch (e) {}
}

// ============================================================================
// FundValuationLast 批量微任务合并加载器 (DataLoader Pattern)
// 替代原 fundgz.1234567.com.cn 单只 JSONP 接口，支持批量获取
// 接口：https://fundcomapi.tiantianfunds.com/mm/newCore/FundValuationLast
// ============================================================================

const fundValuationLastInflight = new Map(); // code -> { promise, resolve, reject }
const fundValuationLastQueue = new Set(); // Set(code)
let fundValuationLastTimeout = null;

const FUND_VALUATION_LAST_FIELDS = 'FCODE,SHORTNAME,GSZZL,GZTIME,GSZ,NAV,PDATE';
const FUND_VALUATION_LAST_BATCH_SIZE = 50;
const FUND_VALUATION_LAST_STALE_TIME = 10 * 1000; // 10s
const FUND_VALUATION_LAST_TIMEOUT_MS = 8000;

const processFundValuationLastQueue = async () => {
  if (fundValuationLastQueue.size === 0) return;

  const currentQueue = Array.from(fundValuationLastQueue);
  fundValuationLastQueue.clear();
  fundValuationLastTimeout = null;

  // 按 BATCH_SIZE 分块请求
  const chunks = [];
  for (let i = 0; i < currentQueue.length; i += FUND_VALUATION_LAST_BATCH_SIZE) {
    chunks.push(currentQueue.slice(i, i + FUND_VALUATION_LAST_BATCH_SIZE));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FUND_VALUATION_LAST_TIMEOUT_MS);
      try {
        const url = `https://fundcomapi.tiantianfunds.com/mm/newCore/FundValuationLast?FCODES=${encodeURIComponent(chunk.join(','))}&FIELDS=${encodeURIComponent(FUND_VALUATION_LAST_FIELDS)}`;
        fundDebugLog('processFundValuationLastQueue', { count: chunk.length, codes: chunk });
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`FundValuationLast HTTP ${res.status}`);
        const json = await res.json();
        if (!json?.success) throw new Error('FundValuationLast API returned failure');
        const items = isArray(json.data) ? json.data : [];

        const foundMap = new Map();
        for (const item of items) {
          const code = item.FCODE != null ? String(item.FCODE).trim() : '';
          if (!code) continue;
          // 注意：Number(null) === 0，必须先用 isNil 排除 null/undefined 再转换
          const gszNum = !isNil(item.GSZ) ? Number(item.GSZ) : NaN;
          const gszzlNum = !isNil(item.GSZZL) ? Number(item.GSZZL) : NaN;
          const navNum = !isNil(item.NAV) ? Number(item.NAV) : NaN;
          const valuation = {
            code,
            gsz: Number.isFinite(gszNum) ? gszNum : null,
            gztime: !isNil(item.GZTIME) ? String(item.GZTIME).replace(/:(\d{2}):\d{2}$/, ':$1') : null,
            gszzl: Number.isFinite(gszzlNum) ? gszzlNum : null,
            valuationSource: 'fundgz'
          };
          // 附带字段（新接口比旧 fundgz JSONP 多提供净值与名称，供 fetchFundData 直接使用）
          if (!isNil(item.SHORTNAME)) valuation.name = String(item.SHORTNAME);
          if (Number.isFinite(navNum)) valuation.dwjz = String(navNum);
          if (!isNil(item.PDATE)) valuation.jzrq = String(item.PDATE);

          foundMap.set(code, valuation);
          // 10s 有效：盘中 30s 轮询能取到新值，同一渲染批次内的重复调用仍命中缓存
          manualCache.set(qk.fundValuationLast(code), valuation, FUND_VALUATION_LAST_STALE_TIME);
        }

        // 分发结果
        for (const code of chunk) {
          const resolver = fundValuationLastInflight.get(code);
          if (!resolver) continue;
          const val = foundMap.get(code);
          if (val) {
            resolver.resolve(val);
          } else {
            resolver.reject(new Error(`FundValuationLast no data for ${code}`));
          }
          fundValuationLastInflight.delete(code);
        }
      } catch (e) {
        clearTimeout(timer);
        fundDebugLog('processFundValuationLastQueue error', { error: e?.message, codes: chunk });
        // 该分片内所有 code 统一 reject
        for (const code of chunk) {
          const resolver = fundValuationLastInflight.get(code);
          if (!resolver) continue;
          resolver.reject(e);
          fundValuationLastInflight.delete(code);
        }
      }
    })
  );
};

/**
 * 批量获取基金估值（FundValuationLast API）
 * 内部使用微任务合并（setTimeout 0），将同一事件循环内的并发单只请求合并为一次批量 API 调用。
 * @param {string} code - 基金编码
 * @returns {Promise<UnifiedFundValuation>}
 */
const fetchFundValuationLastBatched = (code) => {
  const c = code != null ? String(code).trim() : '';
  if (!c) return Promise.reject(new Error('基金编码无效'));

  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    return Promise.reject(new Error('无浏览器环境'));
  }

  // 优先读缓存（10s 有效，见 manualCache 说明）
  const cached = manualCache.get(qk.fundValuationLast(c));
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }

  // 去重：已有相同 code 的 inflight 请求时直接复用
  const existing = fundValuationLastInflight.get(c);
  if (existing) return existing.promise;

  // 新增 inflight + 入队
  let resolveFn;
  let rejectFn;
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  fundValuationLastInflight.set(c, { promise, resolve: resolveFn, reject: rejectFn });
  fundValuationLastQueue.add(c);

  // 触发微任务合并
  if (fundValuationLastQueue.size > 0 && !fundValuationLastTimeout) {
    fundValuationLastTimeout = setTimeout(processFundValuationLastQueue, 0);
  }

  return promise;
};

/** 同一基金代码并发的新浪估值 JSONP 去重，避免数据源 2/3 各打一遍 */
const sinaEstimateNetworthInflight = new Map();

function normalizeValuationDataSource(dataSource) {
  const n = Number(dataSource);
  if (n === 2) return 2;
  if (n === 3) return 3;
  if (n === 4) return 4;
  // 5 = AKTools 全市场估值表（fund_value_estimation_em）：不是用户可选项，
  // 只在数据源 1/2/3/4 全部失败时由 fetchAktoolsEstimateValuation 写入，见 fetchFundData 的降级分支
  if (n === 5) return 5;
  return 1;
}

/**
 * 新浪 FdFundService.getEstimateNetworthPic 原始响应（含 networth 序列）
 * @param {string} code
 * @returns {Promise<object|null>}
 */
function fetchSinaEstimateNetworthResponse(code) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('无浏览器环境'));
  }
  const c = code != null ? String(code).trim() : '';
  if (!c) return Promise.reject(new Error('基金编码无效'));

  const existing = sinaEstimateNetworthInflight.get(c);
  if (existing) return existing;

  const p = new Promise((resolve, reject) => {
    fundDebugLog('fetchSinaEstimateNetworth start', { code: c });
    const callbackName = `jsonp_sina_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const url = `https://stock.finance.sina.com.cn/fundInfo/api/openapi.php/FdFundService.getEstimateNetworthPic?symbol=${c}&callback=${callbackName}`;

    const scriptSina = document.createElement('script');
    let timer;

    const cleanupScript = () => {
      if (timer) clearTimeout(timer);
      try {
        delete window[callbackName];
      } catch (e) {}
      if (document.body && document.body.contains(scriptSina)) {
        document.body.removeChild(scriptSina);
      }
    };

    window[callbackName] = (res) => {
      cleanupScript();
      resolve(res);
    };

    timer = setTimeout(() => {
      cleanupScript();
      resolve(null);
    }, 10000);

    scriptSina.src = url;
    scriptSina.async = true;
    scriptSina.onerror = () => {
      cleanupScript();
      reject(new Error('sina script error'));
    };
    document.body.appendChild(scriptSina);
  }).finally(() => {
    sinaEstimateNetworthInflight.delete(c);
  });

  sinaEstimateNetworthInflight.set(c, p);
  return p;
}

/**
 * 统一估值结构（仅估值相关字段）
 * @typedef {object} UnifiedFundValuation
 * @property {string} code
 * @property {number | null} gsz - 估算净值
 * @property {string | null} gztime - 估值时间
 * @property {number | null} gszzl - 估算涨跌幅（百分比数值，如 1.23 表示 +1.23%）
 * @property {string} valuationSource - 如 fundgz、sina_ds2、sina_ds3
 */

/**
 * 从 Supabase gs_qdii 表获取 QDII 基金的估值数据（数据源 4）
 */
export const fetchQdiiValuationFromSupabase = async (code) => {
  if (!code || !isSupabaseConfigured) return null;
  const normalized = String(code).trim();
  if (!normalized) return null;

  try {
    const { data, error } = await withRetry(() =>
      supabase.from('gs_qdii').select('gztime, gszzl, gzstatus').eq('fund_code', normalized).maybeSingle()
    );

    if (error || !data) return null;

    // gszzl 在表中是 real，通常为百分比数值（如 1.23 表示 1.23%）
    return {
      gztime: data.gztime != null ? String(data.gztime).replace(/:(\d{2}):\d{2}$/, ':$1') : null,
      gszzl: data.gszzl != null && Number.isFinite(Number(data.gszzl)) ? Number(data.gszzl) : null,
      valuationSource: 'supabase_qdii',
      gzstatus: data.gzstatus
    };
  } catch (e) {
    return null;
  }
};

/**
 * 检查指定基金编码是否存在于 Supabase gs_qdii 表中
 * 结果通过 TanStack Query 缓存 12 小时。
 * @param {string} code - 基金编码
 * @returns {Promise<boolean>}
 */
export const isQdiiFund = async (code) => {
  if (!code || !isSupabaseConfigured) return false;
  const normalized = String(code).trim();
  if (!normalized) return false;

  const qc = getQueryClient();
  try {
    return await qc.fetchQuery({
      queryKey: qk.isQdiiFund(normalized),
      queryFn: async () => {
        const { data, error } = await withRetry(() =>
          supabase.from('gs_qdii').select('fund_code').eq('fund_code', normalized).maybeSingle()
        );
        return !error && data != null;
      },
      staleTime: 12 * 60 * 60 * 1000
    });
  } catch {
    return false;
  }
};

/**
 * 通过 Edge Function best-valuation-source 查询指定日期各数据源估值，
 * 与实际涨跌幅比对，返回最准确的数据源编号。
 *
 * @param {string} code - 基金代码
 * @param {string} jzrq - 最新净值日期（如 "2026-06-10"）
 * @param {number} actualZzl - 实际涨跌幅（百分比，如 1.23 表示 +1.23%）
 * @returns {Promise<{ bestSource: number|null, isYesterdayAccuracy: boolean, isTodayAccuracy: boolean, diffs: Object<string,number>, diff?: number }|null>}
 */
export async function fetchBestValuationSource(code, jzrq, actualZzl) {
  if (!isSupabaseConfigured || !supabase?.functions?.invoke) return null;
  const c = code != null ? String(code).trim() : '';
  if (!c || !jzrq || !isNumber(actualZzl) || !Number.isFinite(actualZzl)) return null;

  const cacheKey = qk.bestValuationSource(c, jzrq, actualZzl);
  const cached = manualCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const { data, error } = await withRetry(() =>
      supabase.functions.invoke('best-valuation-source', {
        body: { code: c, jzrq, actualZzl }
      })
    );

    if (error || !data?.success) return null;
    const res = data.data || null;
    manualCache.set(cacheKey, res, 60 * 60 * 1000);
    return res;
  } catch (e) {
    return null;
  }
}

/**
 * 调用 Supabase RPC 获取基金最佳数据源（从 fund_pingzhongdata 表中预计算的 source 字段）
 * @param {string} fundCode - 基金编码
 * @returns {Promise<number|null>} 数据源 ID (1/2/3/4/5) 或 null
 */
const SOURCE_NAME_TO_ID = { fundgz: 1, sina_ds2: 2, sina_ds3: 3, supabase_qdii: 4, aktools_estimate: 5 };

export async function fetchFundBestSource(fundCode) {
  if (!isSupabaseConfigured) return null;
  const code = fundCode != null ? String(fundCode).trim() : '';
  if (!code) return null;

  const cacheKey = qk.fundBestSource(code);
  const cached = manualCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const { data, error } = await supabase.rpc('get_fund_best_source', {
      p_fund_code: code
    });
    if (error || !data?.source) return null;
    const res = SOURCE_NAME_TO_ID[data.source] ?? null;
    if (res != null) {
      manualCache.set(cacheKey, res, 60 * 60 * 1000);
    }
    return res;
  } catch {
    return null;
  }
}

/**
 * 批量获取多个基金的最佳数据源
 * @param {string[]} fundCodes - 基金编码数组
 * @returns {Promise<Record<string, number>>} 返回对象格式 { "110022": 1, "000001": 2 }
 */
export async function fetchFundsBestSources(fundCodes) {
  if (!isSupabaseConfigured || !isArray(fundCodes) || fundCodes.length === 0) return {};

  const result = {};
  const missingCodes = [];

  for (const c of fundCodes) {
    const code = c != null ? String(c).trim() : '';
    if (!code) continue;
    const cached = manualCache.get(qk.fundBestSource(code));
    if (cached !== undefined) {
      result[code] = cached;
    } else {
      missingCodes.push(code);
    }
  }

  if (missingCodes.length === 0) return result;

  try {
    const { data, error } = await supabase.rpc('get_fund_best_source', {
      p_fund_codes: missingCodes
    });
    if (error || !data) return result;

    // 返回的 data 类似 { "110022": "sina_ds2", "000001": "fundgz" }
    Object.entries(data).forEach(([code, sourceName]) => {
      const id = SOURCE_NAME_TO_ID[sourceName];
      if (id != null) {
        result[code] = id;
        manualCache.set(qk.fundBestSource(code), id, 60 * 60 * 1000);
      }
    });
    return result;
  } catch {
    return result;
  }
}

/**
 * 按基金编码与数据源类型获取估值（天天基金 fundgz 或新浪估算曲线末点）。
 * @param {string} code - 基金编码
 * @param {number | string} [dataSource=1] - 1 天天基金；2、3 新浪估算不同口径；4 Supabase QDII；5 AKTools 估值表（降级层）
 * @returns {Promise<UnifiedFundValuation>}
 */
export async function fetchFundValuationBySource(code, dataSource = 1) {
  const c = code != null ? String(code).trim() : '';
  if (!c) throw new Error('基金编码无效');

  const ds = normalizeValuationDataSource(dataSource);

  // 数据源 5：AKTools 全市场估值表。不是用户可选项，只在降级链里被显式选中时使用
  // （fetchFundData 的主源失败分支会直接调 fetchAktoolsEstimateValuation，无需经过这里）
  if (ds === 5) {
    const aktoolsEstimate = await fetchAktoolsEstimateValuation(c);
    if (!aktoolsEstimate) throw new Error('aktools estimate no data');
    return aktoolsEstimate;
  }

  // 数据源 4：Supabase gs_qdii 表
  if (ds === 4) {
    const qdii = await fetchQdiiValuationFromSupabase(c);
    if (!qdii) throw new Error('gs_qdii no data');
    return {
      code: c,
      ...qdii,
      gsz: null // 由 fetchFundData 等调用方配合 dwjz 计算
    };
  }

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('无浏览器环境');
  }

  if (ds === 2 || ds === 3) {
    fundDebugLog('fetchFundValuationBySource sina', { code: c, dataSource: ds });
    const res = await fetchSinaEstimateNetworthResponse(c);
    if (!res?.result?.data?.networth || !isArray(res.result.data.networth) || res.result.data.networth.length === 0) {
      throw new Error('sina no data');
    }
    const networth = res.result.data.networth;
    const lastPoint = networth[networth.length - 1];
    const gRate = ds === 2 ? parseFloat(lastPoint.growthrate) : parseFloat(lastPoint.growthrate2);
    const preNav = ds === 2 ? parseFloat(lastPoint.pre_nav) : parseFloat(lastPoint.pre_nav2);
    const gsz = Number.isFinite(preNav) ? preNav : null;
    const gszzl = Number.isFinite(gRate) ? gRate * 100 : null;
    if (gsz == null && gszzl == null) {
      throw new Error('sina empty point');
    }

    // 构建分时估值序列，格式与 fundValuationTimeseries 一致
    const navKey = ds === 2 ? 'pre_nav' : 'pre_nav2';
    const timeseries = [];
    const seen = new Set();
    for (const point of networth) {
      const value = parseFloat(point[navKey]);
      if (!Number.isFinite(value)) continue;
      const time = point.min_time || null;
      const date = point.pre_date || null;
      if (!time || !date) continue;
      const key = `${date} ${time}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // 同时落盘涨跌幅与参考净值：涨跌幅跨日可比，是分时图的默认纵轴（§3.10）
      const gRate2 = parseFloat(ds === 2 ? point.growthrate : point.growthrate2);
      const rate = Number.isFinite(gRate2) ? gRate2 * 100 : null;
      timeseries.push({
        time,
        value,
        date,
        gsz: value,
        gszzl: rate,
        dwjz: rate != null ? value / (1 + rate / 100) : null
      });
    }

    return {
      code: c,
      gsz,
      gztime: lastPoint.min_time
        ? `${lastPoint.pre_date} ${lastPoint.min_time}`.replace(/:(\d{2}):\d{2}$/, ':$1')
        : null,
      gszzl,
      valuationSource: `sina_ds${ds}`,
      fundValuationTimeseries: { [c]: timeseries }
    };
  }

  // 数据源 1：天天基金 FundValuationLast API（支持批量，内部自动合并并发请求）
  fundDebugLog('fetchFundValuationBySource fundvaluationlast', { code: c });
  return fetchFundValuationLastBatched(c);
}

/**
 * 获取基金申赎确认天数（SSBCFMDATA）
 * 通过天天基金移动端 API FundMNBaseInfo 获取。
 * - 返回 1 表示 T+1 确认（普通 A 股基金）
 * - 返回 2 表示 T+2 确认（QDII 等跨境基金）
 * - 返回 null 表示获取失败
 *
 * 结果通过 TanStack Query 缓存 24 小时（此属性极少变动）。
 * @param {string} code - 基金代码
 * @returns {Promise<number|null>}
 */
export const fetchFundConfirmDays = async (code) => {
  const c = code != null ? String(code).trim() : '';
  if (!c) return null;

  const qc = getQueryClient();
  try {
    return await qc.fetchQuery({
      queryKey: qk.fundConfirmDays(c),
      queryFn: async () => {
        const url = `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNBaseInfo?FCODE=${c}&plat=Android&appType=ttjj&product=EFund&Version=1&deviceid=rtf${Date.now()}`;
        const resp = await fetch(url);
        if (!resp.ok) return null;
        const json = await resp.json();
        if (!json || !json.Success || !json.Datas) return null;
        const raw = json.Datas.SSBCFMDATA;
        const num = Number(raw);
        return Number.isFinite(num) && num > 0 ? num : null;
      },
      staleTime: ONE_DAY_MS
    });
  } catch (e) {
    return null;
  }
};

/**
 * AKTools 全市场估值表里的单只基金估算值 —— 数据源 5（aktools_estimate）。
 *
 * 背景：QDII 盘中估值原先依赖 Supabase `gs_qdii`（best-valuation-source），
 * 该实例已不可用（DNS 失效），导致 QDII 基金全部退化成「无估值」。
 * 而 AKTools 的估值表（fund_value_estimation_em）本身就含 51 只指数型 QDII
 * （161125 / 270042 / 000834 等），是最低成本的补位来源。
 *
 * 成本：表 849 行 / ~291KB / ~3.8s，但 provider 层已有 60s 内存缓存，
 *      同一分钟内多次查找不会重复打上游；表里没有的基金直接返回 null 继续降级。
 *
 * @param {string} fundCode
 * @returns {Promise<object|null>} 与 fetchFundValuationBySource 同构的对象
 */
export const fetchAktoolsEstimateValuation = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  if (!AKTOOLS_PROVIDER?.capabilities?.getFundValuationRank) return null;
  try {
    const table = await AKTOOLS_PROVIDER.getFundValuationRank();
    const rows = isArray(table?.rows) ? table.rows : [];
    if (rows.length === 0) return null;
    const row = rows.find((item) => item && item.code === c);
    if (!row) return null;
    const gszzl = row.estChange == null ? null : Number(row.estChange);
    if (!Number.isFinite(gszzl)) return null;
    const gsz = row.estValue == null ? null : Number(row.estValue);
    const nav = row.nav == null ? null : Number(row.nav);
    const navChange = row.navChange == null ? null : Number(row.navChange);
    return {
      code: c,
      name: row.name || null,
      gsz: Number.isFinite(gsz) ? gsz : null,
      gszzl,
      gztime: row.date ? `${row.date} 15:00:00` : null,
      dwjz: Number.isFinite(nav) ? nav : null,
      jzrq: row.date || null,
      zzl: Number.isFinite(navChange) ? navChange : null,
      valuationSource: 'aktools_estimate'
    };
  } catch {
    return null;
  }
};

export const fetchFundData = async (c, overrideDataSource) => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('无浏览器环境');
  }

  const code = c != null ? String(c).trim() : '';
  if (!code) return fetchFundDataFallback(c);

  let dataSource = overrideDataSource || 1;
  let storedName = null;
  let storedValuationSource = null;
  if (!overrideDataSource) {
    try {
      const arr = storageStore.getItem('funds', []);
      if (isArray(arr)) {
        const f = arr.find((x) => x.code === code);
        if (f) {
          if (f.dataSource) dataSource = f.dataSource;
          if (f.name) storedName = f.name;
          if (f.valuationSource) storedValuationSource = f.valuationSource;
        }
      }
    } catch (e) {}
  }

  // F10DataApi.aspx 已失效，直接使用 pingzhongdata 获取历史净值指标
  const lsjzPromise = fetchNavMetricsFromTrendFallback(code);

  // 2. 发起估值请求
  const gzPromise = fetchFundValuationBySource(code, dataSource);

  // 3. 编排并合并数据
  return new Promise(async (resolve, reject) => {
    let baseData = null;
    try {
      baseData = await gzPromise;
    } catch (e) {
      // 主源（1/2/3/4）全部失败：先试 AKTools 全市场估值表（数据源 5），
      // 命中即用它当估值（QDII / 指数联接类覆盖率最高），否则再退回净值兜底。
      const aktoolsEstimate = await fetchAktoolsEstimateValuation(code);
      if (aktoolsEstimate) {
        baseData = aktoolsEstimate;
      } else {
        try {
          baseData = await fetchFundDataFallback(code);
        } catch (fbErr) {
          reject(fbErr);
          return;
        }
      }
    }

    const [tData] = await Promise.all([lsjzPromise]);

    if (tData) {
      if (tData.jzrq && (!baseData.jzrq || tData.jzrq >= baseData.jzrq)) {
        baseData.dwjz = tData.dwjz;
        baseData.jzrq = tData.jzrq;
        baseData.zzl = tData.zzl;
        baseData.lastNav = tData.lastNav;
      } else if (!baseData.dwjz && tData.dwjz) {
        // Fallback for Sina which doesn't provide dwjz/jzrq
        baseData.dwjz = tData.dwjz;
        baseData.jzrq = tData.jzrq;
        baseData.zzl = tData.zzl;
        baseData.lastNav = tData.lastNav;
      }
      if (Object.prototype.hasOwnProperty.call(tData, 'yesterdayZzl')) {
        baseData.yesterdayZzl = tData.yesterdayZzl;
      }
      if (Object.prototype.hasOwnProperty.call(tData, 'yesterdayNavDelta')) {
        baseData.yesterdayNavDelta = tData.yesterdayNavDelta;
      }
    }

    // 针对 supabase_qdii 等仅提供 gszzl 的数据源，使用最新的 dwjz 计算 gsz
    if (baseData.valuationSource === 'supabase_qdii' || (baseData.gsz == null && baseData.gszzl != null)) {
      const nav = Number(baseData.dwjz);
      const gszzl = Number(baseData.gszzl);
      if (Number.isFinite(nav) && Number.isFinite(gszzl)) {
        baseData.gsz = nav * (1 + gszzl / 100);
      }
    }

    if (!baseData.name) {
      // 优先使用 localStorage 中已存储的基金名称，避免不必要的 searchFunds 网络请求
      if (storedName) {
        baseData.name = storedName;
      } else {
        try {
          const results = await searchFunds(code);
          const found = results.find((item) => item.CODE === code);
          if (found) baseData.name = found.NAME || found.SHORTNAME;
        } catch (e) {}
      }
    }

    resolve({
      ...baseData
    });
  });
};

/**
 * 持仓兜底数据源：AKTools / AKShare `fund_portfolio_hold_em`（天天基金 F10 持仓明细）。
 *
 * 东财移动端 FundMNInverstPosition 偶发 `Success=false`（ErrMsg=「网络繁忙」）或超时；
 * 本函数把 AKShare 行结构适配成移动端响应结构，使下游解析逻辑（含联接基金 ETFCODE
 * 分支、上一季度披露判断）无需改动即可复用。
 *
 * 差异说明：
 *   - 移动端直接给报告期 `Expansion`；AKTools 侧由「季度」推导（见 mapHoldingRow）
 *   - AKTools 对联接基金直接返回穿透后的持仓，故不提供 `ETFCODE`
 *   - 「最新季度 + 按占净值比例降序 + 前 10」由 provider 侧保证
 *
 * @param {string} fundCode
 * @returns {Promise<object|null>} 适配后的移动端响应；无持仓数据时返回 null
 */
const loadFundHoldingsFromAktools = async (fundCode) => {
  const result = await AKTOOLS_PROVIDER.getFundHoldings(fundCode);
  const rows = isArray(result?.holdings) ? result.holdings : [];
  if (rows.length === 0) return null;
  return {
    Success: true,
    Expansion: result.reportDate || null,
    Datas: {
      fundStocks: rows.map((h) => ({
        GPDM: h.stockCode || '',
        GPJC: h.stockName || '',
        // 移动端口径 JZBL 是字符串数字（下游拼 `%`），AKTools 是百分数 number
        JZBL: isNumber(h.weight) ? String(h.weight) : ''
      })),
      ETFCODE: ''
    }
  };
};

/**
 * 拉取东财移动端「基金持仓」原始响应（FundMNInverstPosition），带 1 小时缓存。
 * 联接基金的目标 ETF 也复用本函数、按 ETFCODE 回源。
 * 移动端失败（含「网络繁忙」）时回落 AKTools fund_portfolio_hold_em。
 * @param {string} fundCode
 */
const loadFundHoldingsPayload = (fundCode) => {
  const fc = String(fundCode || '').trim();
  const url = `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition?FCODE=${fc}&deviceid=Wap&plat=WAP&product=EFund&version=2.0.0`;
  return getQueryClient().fetchQuery({
    queryKey: qk.fundHoldingsArchives(fc),
    queryFn: async () => {
      try {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error('数据加载失败');
        const json = await resp.json();
        if (!json || !json.Success) throw new Error(json?.ErrMsg || '数据加载失败');
        return json;
      } catch (e) {
        // 移动端偶发「网络繁忙」/超时：回落 AKTools（AKShare fund_portfolio_hold_em）
        fundDebugLog('fetchFundHoldings 移动端失败，尝试 AKTools 兜底', {
          code: fc,
          error: String(e?.message || e)
        });
        try {
          const fallback = await loadFundHoldingsFromAktools(fc);
          if (fallback) return fallback;
        } catch (e2) {
          fundDebugLog('fetchFundHoldings AKTools 兜底亦失败', {
            code: fc,
            error: String(e2?.message || e2)
          });
        }
        // 两条链路都不可用时仍抛原错误：TanStack 不会把失败结果写进缓存，便于下次重试
        throw e;
      }
    },
    staleTime: 60 * 60 * 1000
  });
};

/** 东财持仓响应 → 重仓股数组（GPDM/GPJC/JZBL → code/name/weight） */
const parseFundStocksFromPayload = (json) => {
  const out = [];
  const fundStocks = json?.Datas?.fundStocks || [];
  for (const s of fundStocks) {
    const hc = String(s.GPDM || '').trim();
    const hn = String(s.GPJC || '').trim();
    const hw = s.JZBL ? `${s.JZBL}%` : '';
    if (hc || hn || hw) out.push({ code: hc, name: hn, weight: hw, change: null });
  }
  return out;
};

/**
 * 资产配置兜底（B2）：股票/债券/现金/其他 占净值比。
 *
 * 主源是东财 pingzhongdata 的 Data_assetAllocation（含四类占净比）；当主源缺失
 * （新基金、QDII、部分 ETF 联接的 pingzhongdata 就不带这段）时，用 AKTools 的
 * fund_individual_detail_hold_xq（雪球口径，约 185B）补齐，输出结构与主源保持一致：
 * `[{ name: '股票', value: 91.07 }, ...]`，value 单位同样是「占净值百分比」。
 *
 * 职责边界：只做展示数据兜底，不参与任何估值/盈亏计算；两个源都没有就返回空数组。
 *
 * @param {string} code
 * @param {Array<{name: string, value: number}>} assetAllocation - 主源解析结果
 * @returns {Promise<Array<{name: string, value: number}>>}
 */
const resolveAssetAllocationWithFallback = async (code, assetAllocation) => {
  if (isArray(assetAllocation) && assetAllocation.length > 0) return assetAllocation;
  try {
    const xq = await fetchFundAssetAllocationXq(code);
    if (!xq) return isArray(assetAllocation) ? assetAllocation : [];
    const rows = [
      { name: '股票', value: xq.stock },
      { name: '债券', value: xq.bond },
      { name: '现金', value: xq.cash },
      { name: '其他', value: xq.other }
    ].filter((row) => isNumber(row.value) && row.value > 0);
    return rows.length > 0 ? rows : isArray(assetAllocation) ? assetAllocation : [];
  } catch {
    return isArray(assetAllocation) ? assetAllocation : [];
  }
};

export const fetchFundHoldings = async (code) => {
  if (!code) return { holdings: [], holdingsReportDate: null, holdingsIsLastQuarter: false };
  return new Promise((resolveH) => {
    fundDebugLog('fetchFundHoldings start', { code });
    // FundArchivesDatas.aspx 已失效，改用移动端 API FundMNInverstPosition
    loadFundHoldingsPayload(code)
      .then(async (json) => {
        const holdingsReportDate = json?.Expansion || null;
        const holdingsIsLastQuarter = isLastQuarterReport(holdingsReportDate);

        // 如果不是上一季度末的披露数据，则不展示重仓（并避免继续解析/请求行情）
        if (!holdingsIsLastQuarter) {
          resolveH({ holdings: [], holdingsReportDate, holdingsIsLastQuarter: false });
          return;
        }

        // 从移动端 API 响应中解析重仓股
        let holdings = parseFundStocksFromPayload(json).slice(0, 10);

        // 联接基金（feeder fund）不直接持股：重仓为目标 ETF，代码在顶层 ETFCODE，
        // 此时 fundStocks 为空（实测 012349 → ETFCODE 520920 / 天弘恒生科技ETF）。
        // 按 ETFCODE 回源目标 ETF 的持仓，使联接基金也能展示重仓并参与估值穿透。
        let holdingsFromEtf = null;
        if (holdings.length === 0) {
          const etfCode = String(json?.Datas?.ETFCODE || '').trim();
          if (/^\d{6}$/.test(etfCode) && etfCode !== String(code).trim()) {
            try {
              const etfJson = await loadFundHoldingsPayload(etfCode);
              const etfHoldings = parseFundStocksFromPayload(etfJson).slice(0, 10);
              if (etfHoldings.length > 0) {
                holdings = etfHoldings;
                holdingsFromEtf = {
                  code: etfCode,
                  name: json?.Datas?.ETFSHORTNAME != null ? String(json.Datas.ETFSHORTNAME) : null
                };
              }
            } catch (e) {}
          }
        }
        const normalizeTencentCode = (input) => {
          const raw = String(input || '').trim();
          if (!raw) return null;
          // already normalized tencent styles (normalize prefix casing)
          const mPref = raw.match(/^(us|hk|sh|sz|bj)(.+)$/i);
          if (mPref) {
            const p = mPref[1].toLowerCase();
            const rest = String(mPref[2] || '').trim();
            // usAAPL / usIXIC: rest use upper; hk00700 keep digits
            return `${p}${/^\d+$/.test(rest) ? rest : rest.toUpperCase()}`;
          }
          const mSPref = raw.match(/^s_(sh|sz|bj|hk)(.+)$/i);
          if (mSPref) {
            const p = mSPref[1].toLowerCase();
            const rest = String(mSPref[2] || '').trim();
            return `s_${p}${/^\d+$/.test(rest) ? rest : rest.toUpperCase()}`;
          }

          // A股/北证
          if (/^\d{6}$/.test(raw)) {
            const pfx =
              raw.startsWith('6') || raw.startsWith('9')
                ? 'sh'
                : raw.startsWith('4') || raw.startsWith('8')
                  ? 'bj'
                  : 'sz';
            return `s_${pfx}${raw}`;
          }
          // 港股（数字）
          if (/^\d{5}$/.test(raw)) return `s_hk${raw}`;

          // 形如 0700.HK / 00001.HK
          const mHkDot = raw.match(/^(\d{4,5})\.(?:HK)$/i);
          if (mHkDot) return `s_hk${mHkDot[1].padStart(5, '0')}`;

          // 形如 AAPL / TSLA.US / AAPL.O / BRK.B（腾讯接口对“.”支持不稳定，优先取主代码）
          const mUsDot = raw.match(/^([A-Za-z]{1,10})(?:\.[A-Za-z]{1,6})$/);
          if (mUsDot) return `us${mUsDot[1].toUpperCase()}`;
          if (/^[A-Za-z]{1,10}$/.test(raw)) return `us${raw.toUpperCase()}`;

          return null;
        };

        const getTencentVarName = (tencentCode) => {
          const cd = String(tencentCode || '').trim();
          if (!cd) return '';
          // s_* uses v_s_*
          if (/^s_/i.test(cd)) return `v_${cd}`;
          // us/hk/sh/sz/bj uses v_{code}
          return `v_${cd}`;
        };

        const needQuotes = holdings
          .map((h) => ({
            h,
            tencentCode: normalizeTencentCode(h.code)
          }))
          .filter((x) => Boolean(x.tencentCode));
        if (needQuotes.length) {
          try {
            const tencentCodes = needQuotes.map((x) => x.tencentCode).join(',');
            if (!tencentCodes) {
              resolveH({ holdings, holdingsReportDate, holdingsIsLastQuarter });
              return;
            }
            const quoteUrl = `https://qt.gtimg.cn/q=${tencentCodes}`;
            await new Promise((resQuote) => {
              const scriptQuote = document.createElement('script');
              scriptQuote.src = quoteUrl;
              let quoteDone = false;
              const cleanupQuote = () => {
                quoteDone = true;
                if (quoteTimer) clearTimeout(quoteTimer);
                if (document.body.contains(scriptQuote)) document.body.removeChild(scriptQuote);
              };
              const quoteTimer = setTimeout(() => {
                if (quoteDone) return;
                cleanupQuote();
                resQuote();
              }, 10000);
              scriptQuote.onload = () => {
                if (quoteDone) return;
                needQuotes.forEach(({ h, tencentCode }) => {
                  const varName = getTencentVarName(tencentCode);
                  const dataStr = varName ? window[varName] : null;
                  if (dataStr) {
                    const parts = dataStr.split('~');
                    const isUS = /^us/i.test(String(tencentCode || ''));
                    const idx = isUS ? 32 : 5;
                    if (parts.length > idx) {
                      h.change = parseFloat(parts[idx]);
                    }
                  }
                });
                cleanupQuote();
                resQuote();
              };
              scriptQuote.onerror = () => {
                cleanupQuote();
                resQuote();
              };
              document.body.appendChild(scriptQuote);
            });
          } catch (e) {}
        }

        let assetAllocation = [];
        try {
          const pz = await fetchFundPingzhongdata(code);
          const rawSeries = pz?.Data_assetAllocation?.series || [];
          let filtered = rawSeries.filter((s) => s.type !== 'line' && !String(s.name || '').includes('净资产'));
          let sum = 0;
          let parsedSeries = [];
          filtered.forEach((s) => {
            if (s.data && s.data.length > 0) {
              const val = Number(s.data[s.data.length - 1]);
              if (!Number.isNaN(val) && val > 0) {
                sum += val;
                parsedSeries.push({ name: String(s.name).replace('占净比', ''), value: val });
              }
            }
          });
          if (sum < 100 && parsedSeries.length > 0) {
            const other = 100 - sum;
            if (other >= 0.01) {
              parsedSeries.push({ name: '其他', value: other });
            }
          }
          assetAllocation = parsedSeries;
        } catch (e) {}

        resolveH({
          holdings,
          holdingsReportDate,
          holdingsIsLastQuarter,
          assetAllocation: await resolveAssetAllocationWithFallback(code, assetAllocation),
          holdingsFromEtf
        });
        fundDebugLog('fetchFundHoldings resolved', {
          code,
          holdingsCount: holdings?.length || 0,
          holdingsReportDate,
          holdingsIsLastQuarter,
          holdingsFromEtf: holdingsFromEtf?.code || null
        });
      })
      .catch(async () =>
        resolveH({
          holdings: [],
          holdingsReportDate: null,
          holdingsIsLastQuarter: false,
          // 持仓接口整条挂掉时，资产配置仍可能通过 AKTools 雪球口径拿到
          assetAllocation: await resolveAssetAllocationWithFallback(code, [])
        })
      );
  });
};

export const searchFunds = async (val) => {
  const normalized = String(val || '').trim();
  if (!normalized) return [];
  if (typeof window === 'undefined' || typeof document === 'undefined') return [];

  const qc = getQueryClient();
  try {
    return await qc.fetchQuery({
      queryKey: qk.fundSearch(normalized),
      queryFn: async () => {
        const callbackName = `SuggestData_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
        const url = `https://fundsuggest.eastmoney.com/FundSearch/api/FundSearchAPI.ashx?m=1&key=${encodeURIComponent(normalized)}&callback=${callbackName}&_=${Date.now()}`;

        return new Promise((resolve, reject) => {
          let done = false;
          const cleanup = () => {
            done = true;
            if (timer) clearTimeout(timer);
            if (document.body.contains(script)) document.body.removeChild(script);
          };

          const timer = setTimeout(() => {
            if (done) return;
            cleanup();
            delete window[callbackName];
            reject(new Error('搜索请求超时'));
          }, 10000);

          window[callbackName] = (data) => {
            if (done) return;
            let results = [];
            if (data && data.Datas) {
              results = data.Datas.filter(
                (d) => d.CATEGORY === 700 || d.CATEGORY === '700' || d.CATEGORYDESC === '基金'
              );
            }
            cleanup();
            delete window[callbackName];
            resolve(results);
          };

          const script = document.createElement('script');
          script.src = url;
          script.async = true;
          script.onload = () => {
            // Callback usually handles cleanup, but onload is a backup
          };
          script.onerror = () => {
            if (done) return;
            cleanup();
            delete window[callbackName];
            reject(new Error('搜索请求失败'));
          };
          document.body.appendChild(script);
        });
      },
      staleTime: ONE_DAY_MS
    });
  } catch (e) {
    return [];
  }
};

export const fetchShanghaiIndexDate = async () => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `https://qt.gtimg.cn/q=sh000001&_t=${Date.now()}`;
    let done = false;
    const cleanup = () => {
      done = true;
      if (timer) clearTimeout(timer);
      if (document.body.contains(script)) document.body.removeChild(script);
    };
    const timer = setTimeout(() => {
      if (done) return;
      cleanup();
      reject(new Error('数据请求超时'));
    }, 10000);

    script.onload = () => {
      if (done) return;
      const data = window.v_sh000001;
      let dateStr = null;
      if (data) {
        const parts = data.split('~');
        if (parts.length > 30) {
          dateStr = parts[30].slice(0, 8);
        }
      }
      cleanup();
      resolve(dateStr);
    };
    script.onerror = () => {
      if (done) return;
      cleanup();
      reject(new Error('指数数据加载失败'));
    };
    document.body.appendChild(script);
  });
};

/** 大盘指数项：name, code, price, change, changePercent
 *  同时用于：
 *  - qt.gtimg.cn 实时快照（code 用于 q= 参数，varKey 为全局变量名）
 *  - 分时 mini 图（code 传给 minute/query，当不支持分时时会自动回退占位折线）
 *
 *  参照产品图：覆盖主要 A 股宽基 + 创业/科创 + 部分海外与港股指数。
 */
const MARKET_INDEX_KEYS = [
  // 行 1：上证 / 深证
  { code: 'sh000001', varKey: 'v_sh000001', name: '上证指数' },
  { code: 'sh000016', varKey: 'v_sh000016', name: '上证50' },
  { code: 'sz399001', varKey: 'v_sz399001', name: '深证成指' },
  { code: 'sz399330', varKey: 'v_sz399330', name: '深证100' },

  // 行 2：北证 / 沪深300 / 创业板
  { code: 'bj899050', varKey: 'v_bj899050', name: '北证50' },
  { code: 'sh000300', varKey: 'v_sh000300', name: '沪深300' },
  { code: 'sz399006', varKey: 'v_sz399006', name: '创业板指' },
  { code: 'sz399102', varKey: 'v_sz399102', name: '创业板综' },

  // 行 3：创业板 50 / 科创
  { code: 'sz399673', varKey: 'v_sz399673', name: '创业板50' },
  { code: 'sh000688', varKey: 'v_sh000688', name: '科创50' },
  { code: 'sz399005', varKey: 'v_sz399005', name: '中小100' },

  // 行 4：中证系列
  { code: 'sh000905', varKey: 'v_sh000905', name: '中证500' },
  { code: 'sh000906', varKey: 'v_sh000906', name: '中证800' },
  { code: 'sh000852', varKey: 'v_sh000852', name: '中证1000' },
  { code: 'sh000903', varKey: 'v_sh000903', name: '中证A100' },

  // 行 5：等权 / 国证 / 纳指
  { code: 'sh000932', varKey: 'v_sh000932', name: '中证消费' },
  { code: 'sz399303', varKey: 'v_sz399303', name: '国证2000' },
  { code: 'usIXIC', varKey: 'v_usIXIC', name: '纳斯达克' },
  { code: 'usNDX', varKey: 'v_usNDX', name: '纳斯达克100' },

  // 行 6：美股三大 + 恒生
  { code: 'usINX', varKey: 'v_usINX', name: '标普500' },
  { code: 'usDJI', varKey: 'v_usDJI', name: '道琼斯' },
  { code: 'hkHSI', varKey: 'v_hkHSI', name: '恒生指数' },
  { code: 'hkHSTECH', varKey: 'v_hkHSTECH', name: '恒生科技指数' },

  // 行 7：欧洲三大股指
  { code: 'gzFTSE', varKey: 'v_gzFTSE', name: '富时100' },
  { code: 'gzFCHI', varKey: 'v_gzFCHI', name: 'CAC40' },
  { code: 'gzGDAXI', varKey: 'v_gzGDAXI', name: '德国DAX' },

  // 行 8：日本股指
  { code: 'gzN225', varKey: 'v_gzN225', name: '日经225' },
  { code: 'gzTPX', varKey: 'v_gzTPX', name: '东证指数' },

  // 行 9：韩国股指
  { code: 'gzKS11', varKey: 'v_gzKS11', name: '韩国综合' },
  { code: 'gzKOSDAQ', varKey: 'v_gzKOSDAQ', name: '韩国创业板' }
];

function parseIndexRaw(data) {
  if (!data || !isString(data)) return null;
  const parts = data.split('~');
  if (parts.length < 33) return null;
  const name = parts[1] || '';
  const price = parseFloat(parts[3], 10);
  const change = parseFloat(parts[31], 10);
  const changePercent = parseFloat(parts[32], 10);
  if (Number.isNaN(price)) return null;
  return {
    name,
    price: Number.isFinite(price) ? price : 0,
    change: Number.isFinite(change) ? change : 0,
    changePercent: Number.isFinite(changePercent) ? changePercent : 0
  };
}

function parseGlobalIndexRaw(data) {
  if (!data || !isString(data)) return null;
  const parts = data.split('~');
  if (parts.length < 6) return null;
  const name = parts[1] || '';
  const price = parseFloat(parts[3], 10);
  const change = parseFloat(parts[4], 10);
  const changePercent = parseFloat(parts[5], 10);
  if (Number.isNaN(price)) return null;
  return {
    name,
    price: Number.isFinite(price) ? price : 0,
    change: Number.isFinite(change) ? change : 0,
    changePercent: Number.isFinite(changePercent) ? changePercent : 0
  };
}

export const fetchMarketIndices = async () => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return [];

  const fetchTencentIndices = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const codes = MARKET_INDEX_KEYS.map((item) => item.code).join(',');
    script.src = `https://qt.gtimg.cn/q=${codes}&_t=${Date.now()}`;
    let done = false;
    const cleanup = () => {
      done = true;
      if (timer) clearTimeout(timer);
      if (document.body.contains(script)) document.body.removeChild(script);
    };
    const timer = setTimeout(() => {
      if (done) return;
      cleanup();
      reject(new Error('数据请求超时'));
    }, 10000);

    script.onload = () => {
      if (done) return;
      const list = MARKET_INDEX_KEYS.map(({ name: defaultName, varKey, code }) => {
        const raw = window[varKey];
        const isGlobal = code.startsWith('gz');
        const parsed = isGlobal ? parseGlobalIndexRaw(raw) : parseIndexRaw(raw);
        if (!parsed) return { name: defaultName, code: '', price: 0, change: 0, changePercent: 0 };
        return { ...parsed, name: defaultName, code: varKey.replace('v_', '') };
      });
      cleanup();
      resolve(list);
    };
    script.onerror = () => {
      if (done) return;
      cleanup();
      reject(new Error('指数数据加载失败'));
    };
    document.body.appendChild(script);
  });

  return fetchTencentIndices;
};

/**
 * 业绩基准指数日线的单次请求根数上限。
 * ≈5.5 年交易日，覆盖净值缓存保留窗口（NAV_RETENTION_DAYS ≈1285），再多就是白流量。
 */
const INDEX_KLINE_LIMIT = 1400;
const INDEX_KLINE_TIMEOUT_MS = 10000;

/** klines 行 `"YYYY-MM-DD,close"` → `{ date, close }`；脏行直接丢弃 */
const parseIndexKlineRows = (klines) => {
  if (!isArray(klines)) return [];
  const out = [];
  for (const line of klines) {
    if (!isString(line)) continue;
    const [date, closeRaw] = line.split(',');
    const close = Number(closeRaw);
    const day = isString(date) ? date.trim() : '';
    if (!day || !Number.isFinite(close) || close <= 0) continue;
    out.push({ date: day, close });
  }
  return out;
};

/**
 * 获取业绩基准指数的日线收盘序列（供 app/lib/fundMetrics.js 计算 Beta / Alpha / 信息比率）。
 *
 * 数据源：东方财富 push2his kline（JSONP，script 注入 + 具名回调，规避跨域）。
 *   secid 形如 '1.000300'（1=沪 / 0=深 / 100=境外指数：100.SPX、100.HSI）。
 *   实测 1.000300 / 1.000905 / 0.399006 / 100.SPX / 100.HSI 均可用，返回 2005 年至今全量；
 *   中证全债（H11001）等债券指数返回 rc:100 无数据，故债券型基金不配基准
 *   （见 app/lib/fundBenchmark.js）。
 *
 * 失败一律返回 null 而**不抛**：基准只是指标的一部分，取不到时应当只让
 * Alpha/Beta/信息比率变成 '--'，而不是把整个指标面板打成错误。
 * 失败结果不留在 React Query 缓存里（removeQueries），以便下次进入页签能重试。
 *
 * @param {string} secid 例如 '1.000300'
 * @param {{ cacheTime?: number }} [options]
 * @returns {Promise<{ secid: string, name: string, rows: Array<{date: string, close: number}> }|null>}
 */
export const fetchIndexKlineHistory = async (secid, { cacheTime = ONE_DAY_MS } = {}) => {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return null;
  const key = isString(secid) ? secid.trim() : '';
  if (!key) return null;

  const qc = getQueryClient();
  const queryKey = qk.indexKline(key);

  const load = () =>
    new Promise((resolve) => {
      const callbackName = `__rtfIdx_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const url =
        `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(key)}` +
        `&fields1=${encodeURIComponent('f1,f2,f3')}` +
        `&fields2=${encodeURIComponent('f51,f53')}` +
        `&klt=101&fqt=1&beg=0&end=20500101&lmt=${INDEX_KLINE_LIMIT}` +
        `&cb=${callbackName}`;

      const script = document.createElement('script');
      script.src = url;
      script.async = true;

      let done = false;
      const cleanup = () => {
        done = true;
        if (timer) clearTimeout(timer);
        try {
          delete window[callbackName];
        } catch (e) {}
        if (document.body.contains(script)) document.body.removeChild(script);
      };

      const timer = setTimeout(() => {
        if (done) return;
        cleanup();
        resolve(null);
      }, INDEX_KLINE_TIMEOUT_MS);

      window[callbackName] = (payload) => {
        if (done) return;
        const rows = parseIndexKlineRows(payload?.data?.klines);
        cleanup();
        if (rows.length === 0) {
          resolve(null);
          return;
        }
        resolve({ secid: key, name: isString(payload?.data?.name) ? payload.data.name : '', rows });
      };

      script.onerror = () => {
        if (done) return;
        cleanup();
        resolve(null);
      };

      document.body.appendChild(script);
    });

  try {
    const result = await qc.fetchQuery({ queryKey, queryFn: load, staleTime: cacheTime });
    if (!result) {
      qc.removeQueries({ queryKey });
      return null;
    }
    return result;
  } catch (e) {
    qc.removeQueries({ queryKey });
    return null;
  }
};

export const fetchLatestRelease = async () => {
  const url = process.env.NEXT_PUBLIC_GITHUB_LATEST_RELEASE_URL;
  if (!url) return null;

  try {
    const data = await withRetry(
      async () => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
        return res.json();
      },
      2,
      500
    );

    if (!data || !data.tag_name) return null;

    return {
      tagName: data.tag_name,
      body: data.body || ''
    };
  } catch (err) {
    console.error('fetchLatestRelease failed after retries:', err);
    return null;
  }
};

export const submitFeedback = async (formData) => {
  const response = await fetch('https://api.web3forms.com/submit', {
    method: 'POST',
    body: formData
  });
  return response.json();
};

// ============================================================================
// StockFundamentals 批量微任务合并加载器 (DataLoader Pattern)
// 单只股票基本面（PE/PB/PS/PEG/股息率/净利润同比等）
// 接口：https://push2delay.eastmoney.com/api/qt/stock/get?secid=...&fields=...&fltt=2&invt=2
// ============================================================================

/**
 * 将基金持仓里的股票代码（"600519" / "00700" / "AAPL"）转成 push2 secid。
 * 无法识别或非可穿透市场返回 null。
 * @param {string} stockCode
 * @returns {string|null} 例："1.600519" / "116.00700" / "105.AAPL"
 */
const normalizeSecid = (stockCode) => {
  const raw = String(stockCode || '').trim();
  if (!raw) return null;
  // A 股 6 位：6/9 开头沪市，0/3 开头深市，4/8 开头北证
  if (/^\d{6}$/.test(raw)) {
    if (raw.startsWith('6') || raw.startsWith('9')) return `1.${raw}`;
    if (raw.startsWith('4') || raw.startsWith('8')) return `0.${raw}`;
    if (raw.startsWith('0') || raw.startsWith('3')) return `0.${raw}`;
    return null;
  }
  // 港股 4-5 位数字（含 "0700.HK" / "00700.HK"）
  const mHk = raw.match(/^(\d{4,5})(?:\.HK)?$/i);
  if (mHk) return `116.${mHk[1].padStart(5, '0')}`;
  // 美股：纯字母 / 带 .O / .US / .N 后缀（AAPL / TSLA / BRK.B）
  // 注意：
  //   1. 东财 secid 的 105 = 纳斯达克、106 = 纽交所，此处先给纳斯达克首选前缀，
  //      纽交所标的由 usSecidFallback 在失败时回退 106（详见 fetchStockFundamentalsBatched）
  //   2. 带点/带横线代码在东财口径中写作下划线（BRK.B → BRK_B），此前直接截断成 105.BRK 会必然失败
  const mUs = raw.match(/^([A-Za-z]{1,10})(?:[.\-]([A-Za-z]{1,6}))?$/);
  if (mUs) {
    const usCode = mUs[2] ? `${mUs[1]}_${mUs[2]}` : mUs[1];
    return `105.${usCode.toUpperCase()}`;
  }
  return null;
};

/**
 * 美股 secid 的备选前缀：105（纳斯达克）↔ 106（纽交所）。
 *
 * 东财 push2 对美股不区分交易所地接受统一前缀 —— 实测 105.JPM / 105.V / 105.XOM
 * 均返回 rc:100（无数据），而 106.JPM / 106.V / 106.XOM 正常。
 * 因此美股标的需要按「首选前缀失败 → 备选前缀重试」的顺序解析。
 *
 * @param {string} secid
 * @returns {string|null} 备选 secid；非美股返回 null
 */
const usSecidFallback = (secid) => {
  const s = String(secid || '').trim();
  const m = s.match(/^(105|106)\.(.+)$/);
  if (!m) return null;
  const altPrefix = m[1] === '105' ? '106' : '105';
  return `${altPrefix}.${m[2]}`;
};

/**
 * 从 secid 推导市场类型（A 股 / 港股 / 美股 / 未知），用于 UI 标注
 * @param {string} secid
 * @returns {'A'|'HK'|'US'|null}
 */
const secidMarket = (secid) => {
  const s = String(secid || '');
  if (/^1\.|^0\./.test(s)) return 'A';
  if (/^116\./.test(s)) return 'HK';
  if (/^10[56]\./.test(s)) return 'US';
  return null;
};

// 字段映射（push2 实测有效字段，参考贵州茅台 / 美的 / 腾讯的实拉响应）
// PE(TTM) = f164，PB = f167，PS(TTM) = f165，净利同比 = f185，股息率 = f126
// 注：push2 stock/get 不提供 PEG，PEG 由 AKTools stock_value_em 提供（纯 push2 路径下置 null）
const STOCK_FUNDAMENTALS_FIELDS = [
  'f43', // 最新价
  'f57', // 股票代码
  'f58', // 股票名称
  'f86', // 时间戳
  'f116', // 总市值
  'f48', // 流通市值
  'f164', // PE-TTM
  'f167', // PB
  'f165', // PS-TTM
  'f126', // 股息率(TTM)
  'f185' // 净利润同比(%)
].join(',');

const STOCK_FUNDAMENTALS_BATCH_SIZE = 50;
const STOCK_FUNDAMENTALS_STALE_TIME = ONE_DAY_MS; // 24h
const STOCK_FUNDAMENTALS_TIMEOUT_MS = 8000;
const STOCK_FUNDAMENTALS_RETRIES = 2; // 东财 push2 偶发 EMPTY_RESPONSE/连接重置，重试可显著降低失败率
const STOCK_FUNDAMENTALS_RETRY_BASE_MS = 200; // 首次退避基数（指数：200/400/800ms）

const stockFundamentalsInflight = new Map(); // secid -> { promise, resolve, reject }
const stockFundamentalsQueue = new Set(); // Set(secid)
let stockFundamentalsTimeout = null;

/** push2 补充字段：stock_value_em 无股息率/净利同比列，仅拉这 2 个字段补齐 */
const STOCK_FUNDAMENTALS_SUPPLEMENT_FIELDS = ['f57', 'f126', 'f185'].join(',');

/**
 * push2 轻量补充请求：只拉股息率(f126)与净利润同比(f185)。
 * best-effort —— 任何失败都返回 null，不影响主流程（AKTools 的 pe/pb/ps/peg 照常使用）。
 *
 * @param {string} secid - 东财 secid（如 "1.600519"）
 * @returns {Promise<{dividendYield: number|null, epsGrowth: number|null}|null>}
 */
const fetchPush2DividendGrowth = async (secid) => {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return null;
  const url = `https://push2delay.eastmoney.com/api/qt/stock/get?secid=${encodeURIComponent(secid)}&fields=${encodeURIComponent(STOCK_FUNDAMENTALS_SUPPLEMENT_FIELDS)}&fltt=2&invt=2&_=${Date.now()}`;
  try {
    const res = await fetchWithRetry(url, {
      timeoutMs: STOCK_FUNDAMENTALS_TIMEOUT_MS,
      retries: 1,
      baseDelayMs: STOCK_FUNDAMENTALS_RETRY_BASE_MS
    });
    if (!res.ok) return null;
    const d = (await res.json())?.data;
    if (!d || !d.f57) return null;
    return {
      dividendYield: parseFundamentalField(d.f126),
      epsGrowth: parseFundamentalField(d.f185)
    };
  } catch {
    return null;
  }
};

/** 安全转 number：null / "" / "-" / 非数 都返回 null */
const parseFundamentalField = (v) => {
  if (v == null || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const processStockFundamentalsQueue = async () => {
  if (stockFundamentalsQueue.size === 0) return;
  const currentQueue = Array.from(stockFundamentalsQueue);
  stockFundamentalsQueue.clear();
  stockFundamentalsTimeout = null;

  const chunks = [];
  for (let i = 0; i < currentQueue.length; i += STOCK_FUNDAMENTALS_BATCH_SIZE) {
    chunks.push(currentQueue.slice(i, i + STOCK_FUNDAMENTALS_BATCH_SIZE));
  }

  await Promise.all(
    chunks.map(async (chunk) => {
      // 单只串行 fetch（push2 单股接口最稳，避免 ulist 字段不全）
      const results = await Promise.all(
        chunk.map(async (secid) => {
          const url = `https://push2delay.eastmoney.com/api/qt/stock/get?secid=${encodeURIComponent(secid)}&fields=${encodeURIComponent(STOCK_FUNDAMENTALS_FIELDS)}&fltt=2&invt=2&_=${Date.now()}`;
          try {
            // fetchWithRetry 内部已处理超时 / 指数退避重试 transient 网络错误
            const res = await fetchWithRetry(url, {
              timeoutMs: STOCK_FUNDAMENTALS_TIMEOUT_MS,
              retries: STOCK_FUNDAMENTALS_RETRIES,
              baseDelayMs: STOCK_FUNDAMENTALS_RETRY_BASE_MS
            });
            if (!res.ok) {
              // HTTP 4xx/5xx：业务错误，fetchWithRetry 不会重试
              throw new Error(`HTTP ${res.status}`);
            }
            const json = await res.json();
            const d = json?.data;
            // f57 缺失或空视为无效
            if (!d || !d.f57) throw new Error('empty data');
            const market = secidMarket(secid);
            return {
              secid,
              market,
              code: String(d.f57).trim(),
              name: d.f58 != null ? String(d.f58).trim() : null,
              price: parseFundamentalField(d.f43),
              totalMv: parseFundamentalField(d.f116),
              freeMv: parseFundamentalField(d.f48),
              pe: parseFundamentalField(d.f164),
              pb: parseFundamentalField(d.f167),
              ps: parseFundamentalField(d.f165),
              dividendYield: parseFundamentalField(d.f126),
              peg: null, // push2 stock/get 无 PEG 字段，由 AKTools stock_value_em 提供
              // f185 缺失哨兵值：A 股有效；港股恒为 0（实测腾讯/阿里/美团/汇丰等均为 0.0），
              // 美股同样恒为 0（实测 AAPL/TSLA/NVDA 等均为 0.0），故港美股一律置 null。
              // 美股净利润同比改由 AKTools stock_financial_us_analysis_indicator_em 提供。
              epsGrowth: market === 'HK' || market === 'US' ? null : parseFundamentalField(d.f185),
              updateTime: d.f86 != null ? String(d.f86) : null,
              fetchedAt: Date.now()
            };
          } catch (e) {
            // 携带浏览器底层网络错误原因（ERR_EMPTY_RESPONSE 等），便于排查
            const msg = e?.message || 'fetch failed';
            const causeMsg = e?.cause?.message ? ` (${e.cause.message})` : '';
            return { secid, __error: `${msg}${causeMsg}` };
          }
        })
      );

      for (const r of results) {
        const inflight = stockFundamentalsInflight.get(r.secid);
        if (!inflight) continue;
        if (r.__error) {
          inflight.reject(new Error(r.__error));
        } else {
          manualCache.set(qk.stockFundamentals(r.secid), r, STOCK_FUNDAMENTALS_STALE_TIME);
          inflight.resolve(r);
        }
        stockFundamentalsInflight.delete(r.secid);
      }
    })
  );
};

/**
 * 批量获取单只股票基本面（DataLoader 模式，secid 一只一只拉取，内部合并并发）
 *
 * 数据源路由：
 *   - 当 settings.aktoolsStockFundamentalsEnabled=true 且 secid 解析为 A 股时，
 *     走 AKTools (AKShare stock_value_em)。
 *   - 港股与美股的估值倍数走原东财 push2 路径（AKTools 无对应可用接口：美股
 *     stock_us_spot_em / stock_us_hist / stock_us_valuation_baidu 实测均 500）。
 *     美股的 ROE / 盈利增速 / 营收增速另由 AKTools stock_financial_us_analysis_indicator_em
 *     提供，见 fetchStockUsFinancial。
 *   - 否则保持原东财 push2 单股接口实现（向后兼容，默认行为）。
 *
 * 美股特例：东财 secid 的 105 = 纳斯达克、106 = 纽交所，调用方拿到的 secid
 * 用的是纳斯达克首选前缀；若该标的实际在纽交所，首选前缀会返回空数据。
 * 因此美股在主前缀失败时自动用 usSecidFallback 的备选前缀重试一次。
 *
 * @param {string} secid - 东财 secid 格式（"1.600519"）
 * @returns {Promise<StockFundamental>}
 */
const fetchStockFundamentalsBatched = (secid) => {
  const s = secid != null ? String(secid).trim() : '';
  if (!s) return Promise.reject(new Error('secid 无效'));
  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    return Promise.reject(new Error('无浏览器环境'));
  }

  const promise = lookupStockFundamentals(s);
  if (secidMarket(s) !== 'US') return promise;

  return promise.catch((e) => {
    const alt = usSecidFallback(s);
    if (!alt) throw e;
    return lookupStockFundamentals(alt);
  });
};

/**
 * 按单个 secid 拉取单股估值倍数（DataLoader 合并并发；A 股可走 AKTools）。
 *
 * @param {string} s - 已校验非空的东财 secid
 * @returns {Promise<StockFundamental>}
 */
const lookupStockFundamentals = (s) => {
  // 从 secid 推导 6 位股票代码与市场，决定是否走 AKTools
  // secid 形如 "1.600519" / "0.000001" / "116.00700" / "105.AAPL"
  const dotIdx = s.indexOf('.');
  const tail = dotIdx >= 0 ? s.slice(dotIdx + 1) : s;
  const isAStock = /^\d{6}$/.test(tail);
  const aktoolsEnabled = isAStock && useSettingsStore.getState().aktoolsStockFundamentalsEnabled === true;

  if (aktoolsEnabled) {
    return aktoolsFetchStockFundamentals(s, tail);
  }

  const cached = manualCache.get(qk.stockFundamentals(s));
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = stockFundamentalsInflight.get(s);
  if (existing) return existing.promise;
  let resolveFn, rejectFn;
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  stockFundamentalsInflight.set(s, { promise, resolve: resolveFn, reject: rejectFn });
  stockFundamentalsQueue.add(s);
  if (stockFundamentalsQueue.size > 0 && !stockFundamentalsTimeout) {
    stockFundamentalsTimeout = setTimeout(processStockFundamentalsQueue, 0);
  }
  return promise;
};

/**
 * 通过 AKTools Provider 拉取 A 股单股估值，复用 push2 同名缓存键 (stockFundamentals)。
 *
 * 缓存层（优先级从高到低）：
 *   1. TanStack Query 内存缓存（同一页面会话内有效）
 *   2. localStorage 天级缓存（跨页面刷新有效，24h 过期）
 *   3. AKTools Provider 实时请求（stock_value_em，~1MB/只）
 *   4. push2 轻量补充（仅 f126/f185 两个字段）：stock_value_em 无股息率/净利同比列，
 *      用 push2 单股接口补齐后合并，best-effort，失败时两字段保持 null
 *
 * stock_value_em 返回全量历史（~2107 行/1MB），但持仓穿透只需要最新 1 行（~500B）。
 * 天级缓存只存储最新行，将单次请求的数据量从 1MB 降到 500B，
 * 显著降低对 AKTools 的请求频率和带宽消耗。
 */
const needsPush2Supplement = (r) => Boolean(r) && (r.dividendYield == null || r.epsGrowth == null);

const aktoolsFetchStockFundamentals = async (secid, symbol6) => {
  // 1. 内存缓存（旧缓存可能缺股息率/净利同比，缺失时继续走补充）
  const memCached = manualCache.get(qk.stockFundamentals(secid));
  if (memCached !== undefined && !needsPush2Supplement(memCached)) return memCached;

  // 2. localStorage 天级缓存（24h 自然过期）
  const localCached = getCachedStockFundamental(symbol6);
  if (localCached && !needsPush2Supplement(localCached)) {
    manualCache.set(qk.stockFundamentals(secid), localCached, ONE_DAY_MS);
    return localCached;
  }

  // 3. AKTools Provider 实时请求（pe/pb/ps/peg）
  let base = localCached;
  if (!base) {
    try {
      base = await AKTOOLS_PROVIDER.getStockFundamentals(symbol6, {
        secid,
        market: 'A',
        code: symbol6
      });
      // 写入 localStorage 天级缓存（仅存最新行，~500B）
      writeStockFundamentalCache(symbol6, base);
    } catch (e) {
      throw e instanceof Error ? e : new Error(String(e?.message || e));
    }
  }

  // 4. push2 轻量补充股息率(f126)/净利同比(f185)，成功后回写两层缓存
  const merged = { ...base };
  if (needsPush2Supplement(merged)) {
    const supplement = await fetchPush2DividendGrowth(secid);
    if (supplement) {
      if (merged.dividendYield == null && supplement.dividendYield != null) {
        merged.dividendYield = supplement.dividendYield;
      }
      if (merged.epsGrowth == null && supplement.epsGrowth != null) {
        merged.epsGrowth = supplement.epsGrowth;
      }
      writeStockFundamentalCache(symbol6, merged);
    }
  }
  manualCache.set(qk.stockFundamentals(secid), merged, ONE_DAY_MS);
  return merged;
};

// ============================================================================
// 单股 ROE 补充（东财 F10 主源 + AKTools 兜底）
// 用于持仓穿透估值的 ROE 指标；适用于 A 股与港股。
// 美股不适用（无东财 F10 ROE 接口），改由 fetchStockUsFinancial 提供。
// ============================================================================

const F10_ROE_REPORT_NAME = 'RPT_F10_FINANCE_MAINFINADATA';
const F10_ROE_COLUMNS = 'SECUCODE,REPORT_DATE,REPORT_DATE_NAME,ROEJQ,ROEKCJQ';
const F10_ROE_TIMEOUT_MS = 8000;
const STOCK_ROE_STALE_TIME = ONE_DAY_MS;

/**
 * 6 位 A 股代码 → 东方财富 SECUCODE（600519 → 600519.SH / 000001 → 000001.SZ / 830799 → 830799.BJ）
 * @param {string} symbol6
 * @returns {string|null}
 */
const toSecucode = (symbol6) => {
  const s = String(symbol6 || '').trim();
  if (!/^\d{6}$/.test(s)) return null;
  if (s.startsWith('6') || s.startsWith('9')) return `${s}.SH`;
  if (s.startsWith('4') || s.startsWith('8')) return `${s}.BJ`;
  return `${s}.SZ`;
};

/**
 * 东方财富 F10 主要财务指标 · 最近一期加权净资产收益率（ROEJQ，%）。
 *
 * 通过 JSONP（script 注入 + 具名回调）获取，规避浏览器跨域限制。
 * 任何异常 / 超时 / 无数据都 resolve(null)，由调用方决定是否兜底。
 *
 * @param {string} symbol6 - 6 位 A 股代码
 * @returns {Promise<number|null>}
 */
const fetchEastmoneyF10Roe = (symbol6) => {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) {
      resolve(null);
      return;
    }
    const secucode = toSecucode(symbol6);
    if (!secucode) {
      resolve(null);
      return;
    }

    const callbackName = `__rtfRoe_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const url =
      `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=${F10_ROE_REPORT_NAME}` +
      `&columns=${encodeURIComponent(F10_ROE_COLUMNS)}` +
      `&filter=${encodeURIComponent(`(SECUCODE="${secucode}")`)}` +
      `&pageNumber=1&pageSize=1&sortColumns=REPORT_DATE&sortTypes=-1` +
      `&callback=${callbackName}`;

    const script = document.createElement('script');
    script.src = url;
    script.async = true;

    let done = false;
    const cleanup = () => {
      done = true;
      if (timer) clearTimeout(timer);
      try {
        delete window[callbackName];
      } catch (e) {}
      if (document.body.contains(script)) document.body.removeChild(script);
    };

    const timer = setTimeout(() => {
      if (done) return;
      cleanup();
      resolve(null);
    }, F10_ROE_TIMEOUT_MS);

    window[callbackName] = (payload) => {
      if (done) return;
      const raw = payload?.result?.data?.[0]?.ROEJQ;
      const num = raw == null ? NaN : Number(raw);
      cleanup();
      resolve(Number.isFinite(num) ? num : null);
    };

    script.onerror = () => {
      if (done) return;
      cleanup();
      resolve(null);
    };

    document.body.appendChild(script);
  });
};

/**
 * 获取单只个股 ROE（%）。A 股与港股走不同数据源，口径一致（均为净资产收益率）。
 *
 * A 股优先级：
 *   1. 东方财富 F10 主要财务指标（浏览器端 JSONP，主源）
 *   2. AKTools / AKShare stock_financial_analysis_indicator（服务端代理，兜底）
 * 港股：
 *   - AKTools / AKShare stock_hk_financial_indicator_em（东财 F10 不覆盖港股，故无主源）
 *
 * 成功结果按 (market, symbol) 缓存 24h；失败返回 null 且不缓存，便于后续重试。
 *
 * @param {string} symbol - 6 位 A 股代码 / 4~5 位港股代码
 * @param {'A'|'HK'} [market='A']
 * @returns {Promise<number|null>}
 */
const fetchStockRoeWithFallback = (symbol, market = 'A') => {
  const s = String(symbol || '').trim();
  const m = market === 'HK' ? 'HK' : 'A';
  const isValid = m === 'HK' ? /^\d{4,5}$/.test(s) : /^\d{6}$/.test(s);
  if (!isValid) return Promise.resolve(null);
  if (typeof window === 'undefined') return Promise.resolve(null);

  const qc = getQueryClient();
  const queryKey = qk.stockRoe(m, s);

  // 交给 fetchQuery 做时效判断：手动 getQueryData 会绕过 staleTime，让 24h 缓存退化成 gcTime（5 分钟）

  return qc
    .fetchQuery({
      queryKey,
      queryFn: async () => {
        let roe = null;
        // 港股无东财 F10 主要财务指标接口，直接走 AKTools 的港股财务指标
        if (m === 'A') {
          try {
            roe = await fetchEastmoneyF10Roe(s);
          } catch (e) {
            roe = null;
          }
        }
        if (roe == null) {
          try {
            const v = m === 'HK' ? await AKTOOLS_PROVIDER.getStockHkRoe(s) : await AKTOOLS_PROVIDER.getStockRoe(s);
            if (isNumber(v) && Number.isFinite(v)) roe = v;
          } catch (e) {
            roe = null;
          }
        }
        return roe;
      },
      staleTime: STOCK_ROE_STALE_TIME
    })
    .then((roe) => {
      // 失败结果不缓存，下次调用可重试
      if (roe == null) qc.removeQueries({ queryKey });
      return roe == null ? null : roe;
    })
    .catch(() => null);
};

/**
 * 获取单只美股财务指标（ROE / 盈利增速 / 营收增速）。用于美股持仓穿透估值。
 *
 * 数据源：AKTools / AKShare stock_financial_us_analysis_indicator_em（东财美股财务指标）。
 * 必要性：
 *   - 东财 push2 不提供美股 ROE（f 字段中无 ROE）；
 *   - push2 的 f185（净利润同比）对美股恒为 0（缺失哨兵值），无法作为 epsGrowth；
 *   - AKTools 亦无美股估值历史接口（stock_us_* 实测均 500），故成长性指标只能来自本接口。
 *
 * 该接口单次 7~38KB / ~0.5s，量级远小于 A 股 stock_value_em（~708KB），
 * 因此只走 TanStack 天级缓存，不再额外引入 localStorage 天级缓存。
 * best-effort：失败/无数据一律返回 null，不缓存失败结果以便重试。
 *
 * @param {string} symbol - 美股代码（如 "AAPL" / "BRK.B"）
 * @returns {Promise<{ roe: number|null, epsGrowth: number|null, revenueGrowth: number|null }|null>}
 */
const fetchStockUsFinancial = (symbol) => {
  const s = String(symbol || '').trim();
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,9}$/.test(s)) return Promise.resolve(null);
  if (typeof window === 'undefined') return Promise.resolve(null);

  const qc = getQueryClient();
  const queryKey = qk.stockUsFinancial(s);

  // 同上：时效由 fetchQuery 按 staleTime 判定，避免手动读取绕过缓存有效期

  return qc
    .fetchQuery({
      queryKey,
      queryFn: () => AKTOOLS_PROVIDER.getStockUsFinancial(s),
      staleTime: STOCK_ROE_STALE_TIME
    })
    .then((data) => {
      if (!data) {
        qc.removeQueries({ queryKey });
        return null;
      }
      return {
        roe: isNumber(data.roe) && Number.isFinite(data.roe) ? data.roe : null,
        epsGrowth: isNumber(data.epsGrowth) && Number.isFinite(data.epsGrowth) ? data.epsGrowth : null,
        revenueGrowth: isNumber(data.revenueGrowth) && Number.isFinite(data.revenueGrowth) ? data.revenueGrowth : null
      };
    })
    .catch(() => null);
};

const PINGZHONGDATA_GLOBAL_KEYS = [
  'ishb',
  'fS_name',
  'fS_code',
  'fund_sourceRate',
  'fund_Rate',
  'fund_minsg',
  'stockCodes',
  'zqCodes',
  'stockCodesNew',
  'zqCodesNew',
  'syl_1n',
  'syl_6y',
  'syl_3y',
  'syl_1y',
  'Data_fundSharesPositions',
  'Data_netWorthTrend',
  'Data_ACWorthTrend',
  'Data_grandTotal',
  'Data_rateInSimilarType',
  'Data_rateInSimilarPersent',
  'Data_fluctuationScale',
  'Data_holderStructure',
  'Data_assetAllocation',
  'Data_performanceEvaluation',
  'Data_currentFundManager',
  'Data_buySedemption',
  'swithSameType'
];

let pingzhongdataQueue = Promise.resolve();

const enqueuePingzhongdataLoad = (fn) => {
  const p = pingzhongdataQueue.then(fn, fn);
  // 避免队列被 reject 永久阻塞
  pingzhongdataQueue = p.catch(() => undefined);
  return p;
};

const snapshotPingzhongdataGlobals = (fundCode) => {
  const out = {};
  for (const k of PINGZHONGDATA_GLOBAL_KEYS) {
    if (typeof window?.[k] === 'undefined') continue;
    try {
      out[k] = JSON.parse(JSON.stringify(window[k]));
    } catch (e) {
      out[k] = window[k];
    }
  }

  return {
    fundCode: out.fS_code || fundCode,
    fundName: out.fS_name || '',
    ...out
  };
};

const jsonpLoadPingzhongdata = (fundCode, timeoutMs = 20000) => {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined' || !document.body) {
      reject(new Error('无浏览器环境'));
      return;
    }

    const url = `https://fund.eastmoney.com/pingzhongdata/${fundCode}.js?v=${Date.now()}`;
    const script = document.createElement('script');
    script.src = url;
    script.async = true;

    let done = false;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      script.onload = null;
      script.onerror = null;
      if (document.body.contains(script)) document.body.removeChild(script);
    };

    timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error('pingzhongdata 请求超时'));
    }, timeoutMs);

    script.onload = () => {
      if (done) return;
      done = true;
      const data = snapshotPingzhongdataGlobals(fundCode);
      cleanup();
      resolve(data);
    };

    script.onerror = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error('pingzhongdata 加载失败'));
    };

    document.body.appendChild(script);
  });
};

const fetchAndParsePingzhongdata = async (fundCode) => {
  // 使用 JSONP(script 注入) 方式获取并解析 pingzhongdata
  return enqueuePingzhongdataLoad(() => jsonpLoadPingzhongdata(fundCode));
};

/**
 * 获取并解析「基金走势图/资产等」数据（pingzhongdata）
 * 来源：https://fund.eastmoney.com/pingzhongdata/${fundCode}.js
 */
export const fetchFundPingzhongdata = async (fundCode, { cacheTime = 60 * 60 * 1000 } = {}) => {
  if (!fundCode) throw new Error('fundCode 不能为空');
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('无浏览器环境');
  }

  const qc = getQueryClient();
  const key = qk.pingzhongdata(fundCode);

  try {
    return await qc.fetchQuery({
      queryKey: key,
      queryFn: () => fetchAndParsePingzhongdata(fundCode),
      staleTime: cacheTime
    });
  } catch (e) {
    qc.removeQueries({ queryKey: key });
    throw e;
  }
};

function parsePingzhongSylNumber(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(String(raw).replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * 用净值走势估算「近一周」涨跌幅：最新净值相对约 7 个自然日前最近一条净值。
 * pingzhongdata 另提供 syl_6y（近六月）等；近周无独立字段，由走势推算。
 */
export function computeWeekReturnFromNetWorthTrend(trend) {
  if (!isArray(trend) || trend.length < 2) return null;
  const valid = trend.filter((d) => d && isNumber(d.x) && Number.isFinite(Number(d.y))).sort((a, b) => a.x - b.x);
  if (valid.length < 2) return null;
  const latest = valid[valid.length - 1];
  const latestMs = latest.x;
  const latestNav = Number(latest.y);
  if (!Number.isFinite(latestNav) || latestNav === 0) return null;
  const cutoff = latestMs - 7 * 24 * 60 * 60 * 1000;
  let before = null;
  for (const d of valid) {
    if (d.x <= cutoff) before = d;
    else break;
  }
  if (!before) before = valid[0];
  const firstNav = Number(before.y);
  if (!Number.isFinite(firstNav) || firstNav === 0) return null;
  return ((latestNav - firstNav) / firstNav) * 100;
}

/**
 * 计算基金连涨连跌天数
 * @param {Array<{x: number, y: any}>} trend - pingzhongdata.Data_netWorthTrend 原始数据
 * @returns {{ type: 'up' | 'down', days: number } | null}
 */
export function calculateConsecutiveTrend(trend) {
  if (!isArray(trend) || trend.length < 2) return null;
  const valid = trend.filter((d) => d && isNumber(d.x) && Number.isFinite(Number(d.y))).sort((a, b) => a.x - b.x);
  if (valid.length < 2) return null;

  let count = 0;
  let type = null;

  for (let i = valid.length - 1; i > 0; i--) {
    const curr = Number(valid[i].y);
    const prev = Number(valid[i - 1].y);

    if (curr > prev) {
      if (type === 'down') break;
      type = 'up';
      count++;
    } else if (curr < prev) {
      if (type === 'up') break;
      type = 'down';
      count++;
    } else {
      break;
    }
  }

  if (count >= 3) {
    return { type, days: count };
  }
  return null;
}

/**
 * 基金阶段涨跌幅（东方财富 pingzhongdata：近一月/三月/六月/一年为接口字段；近一周由净值走势推算）
 * @returns {Promise<{ week: number|null, month: number|null, month3: number|null, month6: number|null, year1: number|null, consecutiveTrend: { type: 'up'|'down', days: number }|null }>}
 */
export async function fetchFundPeriodReturns(fundCode, { cacheTime = 60 * 60 * 1000 } = {}) {
  const empty = { week: null, month: null, month3: null, month6: null, year1: null, consecutiveTrend: null };
  if (!fundCode) return empty;
  try {
    const pz = await fetchFundPingzhongdata(fundCode, { cacheTime });
    return {
      week: computeWeekReturnFromNetWorthTrend(pz?.Data_netWorthTrend),
      month: parsePingzhongSylNumber(pz?.syl_1y),
      month3: parsePingzhongSylNumber(pz?.syl_3y),
      month6: parsePingzhongSylNumber(pz?.syl_6y),
      year1: parsePingzhongSylNumber(pz?.syl_1n),
      consecutiveTrend: calculateConsecutiveTrend(pz?.Data_netWorthTrend)
    };
  } catch {
    return empty;
  }
}

export const fetchFundHistory = async (code, range = '1m', options = {}) => {
  if (typeof window === 'undefined') return [];
  const { netValueType = 'unit' } = options;
  const useAccumulatedNetValue = netValueType === 'accumulated';

  const end = nowInMarketTz();
  let start = end.clone();

  switch (range) {
    case '1m':
      start = start.subtract(1, 'month');
      break;
    case '3m':
      start = start.subtract(3, 'month');
      break;
    case '6m':
      start = start.subtract(6, 'month');
      break;
    case '1y':
      start = start.subtract(1, 'year');
      break;
    case '3y':
      start = start.subtract(3, 'year');
      break;
    case 'all':
      start = dayjs(0).tz(TZ);
      break;
    default:
      start = start.subtract(1, 'month');
  }

  // 业绩走势默认走 pingzhongdata.Data_netWorthTrend；需要累计净值展示时走 Data_ACWorthTrend。
  // 同时附带 Data_grandTotal（若存在，格式为 [{ name, data: [[ts, val], ...] }, ...]）
  try {
    const pz = await fetchFundPingzhongdata(code);
    const unitTrend = pz?.Data_netWorthTrend;
    const accumulatedTrend = pz?.Data_ACWorthTrend;
    const hasAccumulatedTrend = isArray(accumulatedTrend) && accumulatedTrend.length > 0;
    const trend = useAccumulatedNetValue && hasAccumulatedTrend ? accumulatedTrend : unitTrend;
    const actualNetValueType = useAccumulatedNetValue && hasAccumulatedTrend ? 'accumulated' : 'unit';
    const grandTotal = pz?.Data_grandTotal;

    if (isArray(trend) && trend.length) {
      const startMs = start.startOf('day').valueOf();
      const endMs = end.endOf('day').valueOf();

      // 若起始日没有净值，则往前推到最近一日有净值的数据作为有效起始
      const normalizeTrendPoint = (d) => {
        if (isArray(d)) {
          const ts = Number(d[0]);
          const value = Number(d[1]);
          if (!Number.isFinite(ts) || !Number.isFinite(value)) return null;
          return { x: ts, y: value, equityReturn: null };
        }
        if (d && isNumber(d.x) && Number.isFinite(Number(d.y))) return d;
        return null;
      };
      const buildValueByDate = (list) => {
        const out = new Map();
        if (!isArray(list)) return out;
        list
          .map(normalizeTrendPoint)
          .filter(Boolean)
          .forEach((d) => {
            const date = dayjs(d.x).tz(TZ).format('YYYY-MM-DD');
            out.set(date, Number(d.y));
          });
        return out;
      };
      const validTrend = trend
        .map(normalizeTrendPoint)
        .filter((d) => d && d.x <= endMs)
        .sort((a, b) => a.x - b.x);
      const unitValueByDate = buildValueByDate(unitTrend);
      const accumulatedValueByDate = buildValueByDate(accumulatedTrend);
      const unitReturnByDate = new Map();
      if (useAccumulatedNetValue && isArray(unitTrend)) {
        unitTrend
          .filter((d) => d && isNumber(d.x))
          .forEach((d) => {
            const date = dayjs(d.x).tz(TZ).format('YYYY-MM-DD');
            const equityReturn = isNumber(d.equityReturn) ? Number(d.equityReturn) : null;
            if (equityReturn != null) unitReturnByDate.set(date, equityReturn);
          });
      }
      const startDayEndMs = startMs + 24 * 60 * 60 * 1000 - 1;
      const hasPointOnStartDay = validTrend.some((d) => d.x >= startMs && d.x <= startDayEndMs);
      let effectiveStartMs = startMs;
      if (!hasPointOnStartDay) {
        const lastBeforeStart = validTrend.filter((d) => d.x < startMs).pop();
        if (lastBeforeStart) effectiveStartMs = lastBeforeStart.x;
      }

      const out = validTrend
        .filter((d) => d.x >= effectiveStartMs && d.x <= endMs)
        .map((d) => {
          const value = Number(d.y);
          const date = dayjs(d.x).tz(TZ).format('YYYY-MM-DD');
          const equityReturn = useAccumulatedNetValue
            ? (unitReturnByDate.get(date) ?? null)
            : isNumber(d.equityReturn)
              ? Number(d.equityReturn)
              : null;
          return {
            date,
            value,
            unitNetValue: unitValueByDate.get(date) ?? (actualNetValueType === 'unit' ? value : null),
            accumulatedNetValue:
              accumulatedValueByDate.get(date) ?? (actualNetValueType === 'accumulated' ? value : null),
            equityReturn
          };
        });
      out.netValueType = actualNetValueType;

      // 解析 Data_grandTotal 为多条对比曲线，使用同一有效起始日
      if (isArray(grandTotal) && grandTotal.length) {
        const grandTotalSeries = grandTotal
          .map((series) => {
            if (!series || !series.data || !isArray(series.data)) return null;
            const name = series.name || '';
            const points = series.data
              .filter((item) => isArray(item) && isNumber(item[0]))
              .map(([ts, val]) => {
                if (ts < effectiveStartMs || ts > endMs) return null;
                const numVal = Number(val);
                if (!Number.isFinite(numVal)) return null;
                const date = dayjs(ts).tz(TZ).format('YYYY-MM-DD');
                return { ts, date, value: numVal };
              })
              .filter(Boolean);
            if (!points.length) return null;
            return { name, points };
          })
          .filter(Boolean);

        if (grandTotalSeries.length) {
          out.grandTotalSeries = grandTotalSeries;
        }
      }

      if (out.length) return out;
    }
  } catch (e) {
    return [];
  }
  return [];
};

export const fetchFundValuationTrend = async (code, range = '3m') => {
  if (!isSupabaseConfigured) return [];
  if (!supabase?.functions?.invoke) return [];

  const { data, error } = await withRetry(() =>
    supabase.functions.invoke('get-fund-valuation-trend', {
      body: { fund_code: code, range }
    })
  );

  if (error || !data || data.error) return [];
  return isArray(data.data) ? data.data : [];
};

export const parseFundTextWithLLM = async (text) => {
  if (!text) return null;
  if (!isSupabaseConfigured) return null;
  if (!supabase?.functions?.invoke) return null;

  try {
    const { data, error } = await withRetry(() =>
      supabase.functions.invoke('analyze-fund', {
        body: { text }
      })
    );

    // 处理每日 OCR 用量限流
    if (data?.error === 'DAILY_LIMIT_EXCEEDED') {
      const err = new Error(data.message || '今日 OCR 识别次数已达上限');
      err.code = 'DAILY_LIMIT_EXCEEDED';
      err.remaining = 0;
      throw err;
    }

    if (error) return null;
    if (!data || data.success !== true) return null;
    if (!isArray(data.data)) return null;

    // 保持与旧实现兼容：返回 JSON 字符串，由调用方 JSON.parse
    return JSON.stringify(data.data);
  } catch (e) {
    // 限流错误向上传播，让调用方捕获并展示提示
    if (e?.code === 'DAILY_LIMIT_EXCEEDED') throw e;
    return null;
  }
};

// ============================================================================
// 行情页榜单（估值涨幅 / 估值跌幅 / 实际涨幅 / 估值偏差）
//
// 历史沿革（数据源为什么换过两次，别改回去）：
//   1. 最初：天天基金 JSONP `api.fund.eastmoney.com/FundGuZhi/GetFundGZList`
//      → 东财已下线该接口，现在无论带不带 Referer 都返回 ErrCode -1「暂无数据」。
//   2. 之后：Supabase Edge Function `fund-valuation-ranking` 代理同一个上游
//      → 上游既然没有数据，函数本身也就只有壳；且本项目对应的 Supabase 实例已失联（DNS NXDOMAIN）。
//   3. 现在：AKTools `fund_value_estimation_em`（东财估值表，公开数据，不依赖登录/云函数）
//      实测 782 行 / 266KB / ~3.6s，一次给全表，排序分页全在本地做。
// ============================================================================

/**
 * 榜单指标 → 排序口径。
 *   3 = 估值涨幅榜（估算增长率）
 *   4 = 估值偏差榜（|估算偏差|）—— 上游已无「成交热度」数据，该位置改给出信息量更大的偏差榜
 *   5 = 实际涨幅榜（公布日增长率）
 */
export const FUND_VALUATION_METRICS = Object.freeze({
  3: 'estimate',
  4: 'deviation',
  5: 'actual'
});

/** 指标 → 估值表字段 */
const VALUATION_METRIC_FIELD = Object.freeze({
  estimate: 'estChange',
  actual: 'navChange',
  deviation: 'deviation'
});

/** 估值表行 → 榜单行（字段名保持既有契约：bzdm/jjjc/gszzl/jzzzl/gxrq） */
const toValuationRankingRow = (row) => ({
  bzdm: row.code,
  jjjc: row.name,
  gxrq: row.date,
  gszzl: row.estChange,
  jzzzl: row.navChange,
  deviation: row.deviation,
  estValue: row.estValue,
  // 详情弹框按 dwjz/gsz 取值，顺便补上，省得点开先空一屏再自己拉
  dwjz: row.nav,
  gsz: row.estValue,
  FType: null
});

/**
 * 本地排序：缺值的行统一沉到榜尾，不参与数值比较。
 * 否则 null 会被当成 0 混在中间，看起来像「涨了 0%」。
 */
const sortValuationRows = (rows, metric, order) => {
  const field = VALUATION_METRIC_FIELD[metric] || VALUATION_METRIC_FIELD.estimate;
  const direction = order === 'asc' ? 1 : -1;
  // 估算偏差可正可负（估算 > 实际 / 估算 < 实际），「偏差榜」要看偏离幅度，必须比较绝对值
  const useAbs = metric === 'deviation';
  const valueOf = (row) => (useAbs ? Math.abs(row[field]) : row[field]);
  const valued = [];
  const missing = [];
  for (const row of rows) {
    if (isNumber(row[field])) valued.push(row);
    else missing.push(row);
  }
  valued.sort((a, b) => (valueOf(a) - valueOf(b)) * direction);
  return valued.concat(missing);
};

/**
 * 行情页榜单数据（估值涨幅 / 估值跌幅 / 实际涨幅 / 估值偏差）。
 *
 * @param {'estimate'|'actual'|'deviation'|3|4|5} [metric] 指标，接受旧调用传入的数字编码
 * @param {'desc'|'asc'} [order] 排序方向
 * @param {number} [page] 页码（1 起）
 * @param {number} [pageSize] 每页条数
 * @returns {Promise<{ Data: { list: Array<object>, allRecords: number, pageIndex: number,
 *                             pageSize: number, metric: string, order: string,
 *                             dataDate: string|null, fetchedAt: number } }>}
 */
export const fetchFundValuationRanking = async (metric = 'estimate', order = 'desc', page = 1, pageSize = 20) => {
  const normalizedMetric =
    isString(metric) && VALUATION_METRIC_FIELD[metric] ? metric : FUND_VALUATION_METRICS[metric] || 'estimate';
  const normalizedOrder = order === 'asc' ? 'asc' : 'desc';
  const safePage = isNumber(page) && page > 0 ? Math.floor(page) : 1;
  const safePageSize = isNumber(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 20;

  // Provider 侧 1 分钟内存缓存；这里不再叠加天级缓存 —— 盘中估值分钟级变化，落盘只会更错
  const { rows, dataDate, fetchedAt } = await AKTOOLS_PROVIDER.getFundValuationRank();
  const sorted = sortValuationRows(rows.map(toValuationRankingRow), normalizedMetric, normalizedOrder);
  const start = (safePage - 1) * safePageSize;

  return {
    Data: {
      list: sorted.slice(start, start + safePageSize),
      allRecords: sorted.length,
      pageIndex: safePage,
      pageSize: safePageSize,
      metric: normalizedMetric,
      order: normalizedOrder,
      dataDate,
      fetchedAt
    }
  };
};

/**
 * 热门板块（行业 / 概念）：涨跌幅 + 今日主力净流入。
 *
 * 原实现读 Supabase `fund_topic` 表（该实例已失联），改为 AKTools 板块行情 + 板块资金流。
 * 与榜单不同，板块表单项就 86/440 行、5~6s，所以按 type 分开取，别一次全拉。
 *
 * @param {{ type?: 'industry'|'concept'|'all' }} [options]
 * @returns {Promise<Array<{ id: string, sector_name: string, sector_type: string,
 *                           change_pct: number|null, net_inflow: number|null }>>}
 */
export const fetchHotSectors = async ({ type = 'industry' } = {}) => {
  if (type === 'all') {
    const [industry, concept] = await Promise.all([
      AKTOOLS_PROVIDER.getSectorBoards({ type: 'industry' }),
      AKTOOLS_PROVIDER.getSectorBoards({ type: 'concept' })
    ]);
    return [...industry.rows, ...concept.rows];
  }
  const { rows } = await AKTOOLS_PROVIDER.getSectorBoards({ type: type === 'concept' ? 'concept' : 'industry' });
  return rows;
};

/**
 * 全市场基金业绩排行默认分类。
 *
 * 为什么默认「股票型」而不是「全部」：上游无分页参数，一次必回整表 ——
 * 全部 20689 行 / 7.8MB / 8.2s，股票型 1101 行 / 413KB / 0.7s（实测 2026-10-31）。
 * 默认值决定「点开 tab 要等多久」，故选体量最小的主动权益分类。
 */
export const FUND_RANK_DEFAULT_SYMBOL = '股票型';

/**
 * 全市场基金业绩排行（AKTools → AKShare `fund_open_fund_rank_em`）。
 *
 * 与 fetchFundValuationRanking 的分工（两者互补，不重叠）：
 *   - fetchFundValuationRanking：当日估值榜（估值涨幅/跌幅/实际涨幅/估值偏差），AKTools
 *     fund_value_estimation_em 整表 + 本地排序分页，口径是「今天」；
 *   - 本函数：中长期业绩榜（近1周~成立来 + 手续费），AKTools fund_open_fund_rank_em，
 *     口径是「过去 N 个区间」，用来找基金而不是看今天谁涨了。
 *
 * 三层缓存（越靠前越便宜）：
 *   1. AKTools Provider 内存缓存（TTL = AKTOOLS_CACHE_TTL.getFundRank，1h）
 *   2. 本函数的天级缓存（IndexedDB，`aktools:fundRankOpen:{分类}`，24h）—— 刷新页面后仍然命
 *   3. 上游整表（每次 ~0.3~8s，取决于分类）
 *
 * @param {{ symbol?: string, force?: boolean }} [options]
 *   symbol: '全部' | '股票型' | '混合型' | '债券型' | '指数型' | 'QDII' | 'LOF' | 'FOF'
 *   force:  true 时跳过天级缓存（用户主动刷新）
 * @returns {Promise<{ symbol: string, rows: Array<object>, total: number, dataDate: string|null,
 *                     source: string, fetchedAt: number, fromCache: boolean }>}
 */
export const fetchFundRankOpen = async ({ symbol = FUND_RANK_DEFAULT_SYMBOL, force = false } = {}) => {
  const normalized = isString(symbol) && symbol.trim() ? symbol.trim() : FUND_RANK_DEFAULT_SYMBOL;

  if (!force) {
    const cached = getCachedFundRankOpen(normalized);
    if (cached) {
      return { ...cached, symbol: cached.symbol || normalized, fromCache: true };
    }
  }

  const result = await AKTOOLS_PROVIDER.getFundRankOpen({ symbol: normalized });
  writeCachedFundRankOpen(normalized, result);
  return { ...result, fromCache: false };
};

/**
 * 查询当前用户今日 OCR 剩余可用次数
 * @param {string} userId 当前用户 ID
 * @param {number} [maxLimit=5] 每日上限
 * @returns {Promise<{ remaining: number, used: number, max: number }>}
 */
export const fetchOcrDailyRemaining = async (userId, maxLimit = 5) => {
  if (!userId || !isSupabaseConfigured) return { remaining: maxLimit, used: 0, max: maxLimit };

  try {
    const today = new Date().toISOString().slice(0, 10);
    const { data, error } = await supabase
      .from('ocr_daily_usage')
      .select('count')
      .eq('user_id', userId)
      .eq('usage_date', today)
      .maybeSingle();

    if (error) return { remaining: maxLimit, used: 0, max: maxLimit };
    const used = data?.count || 0;
    return { remaining: Math.max(0, maxLimit - used), used, max: maxLimit };
  } catch {
    return { remaining: maxLimit, used: 0, max: maxLimit };
  }
};

// ============================================================================
// 基金持仓穿透估值（基金级估值倍数 = 持仓股加权）
// ============================================================================

/**
 * 估值加载进度上报。
 *
 * 进度只写进临时 store（valuationProgressStore），由卡片里的进度条按键订阅；
 * 用 store 而不是回调透传，是因为取数发生在 TanStack Query 的 queryFn 内，
 * 无法把 React 侧的回调传进来。
 *
 * 上报必须 best-effort：进度失败绝不能影响估值本身。
 */
const reportValuationProgress = (key, patch) => {
  if (!key) return;
  try {
    useValuationProgressStore.getState().setProgress(key, patch);
  } catch {}
};

/** 重置进度键：新一轮计算必须从 0 开始（store 内 percent 单调不减，否则会卡在上一轮的 100%） */
const resetValuationProgress = (key) => {
  if (!key) return;
  try {
    useValuationProgressStore.getState().clearProgress(key);
  } catch {}
};

/**
 * 阶段权重（百分比区间）。三段耗时差异很大：
 * 分类只有一两次轻量请求；持仓穿透要逐只拉个股估值；历史分位要逐只拉估值序列（最慢）。
 */
const SCORE_PHASES = {
  classify: [0, 8],
  holdings: [8, 55],
  percentiles: [55, 98]
};

/** 区间走势的阶段权重 */
const HISTORY_PHASES = {
  holdings: [0, 40],
  ensure: [40, 92],
  build: [92, 100]
};

/** 把「阶段内进度」映射为全局百分比 */
const phasePercent = ([start, end], done, total) => {
  if (!Number.isFinite(total) || total <= 0) return start;
  const ratio = Math.max(0, Math.min(1, done / total));
  return start + (end - start) * ratio;
};

/**
 * 按持仓权重线性加权的指标。
 *
 * PE 走 E/P 倒数法，PEG 由「基金级 PE ÷ 基金级盈利增速」再推导，
 * 股息支付率由「股息率 × PE」逐股派生，三者都不在这个列表里。
 */
const WEIGHTED_METRIC_KEYS = ['pb', 'ps', 'epsGrowth', 'revenueGrowth', 'dividendYield', 'roe'];

/**
 * 解析 weight 字符串（"5.23%"）成数字百分比（5.23）
 * @param {string|number|null} weight
 * @returns {number} 未识别返回 0
 */
const parseWeightPercent = (weight) => {
  if (weight == null) return 0;
  const s = String(weight).replace('%', '').trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

/**
 * 基金穿透估值结果
 * @typedef {object} HoldingsValuationResult
 * @property {string} fundCode
 * @property {string|null} holdingsReportDate
 * @property {boolean} holdingsIsLastQuarter
 * @property {number} coveredWeight - 已穿透部分权重合计（%，已归一化到 100%）
 * @property {number} skippedWeight - 未穿透部分权重合计（%，含 fetch 失败/无法识别市场/未披露剩余）
 * @property {number} uncoveredWeight - 未披露剩余权重（前 10 没覆盖到的部分）
 * @property {Array<{code, name, weight, reason: 'foreign'|'fetch_failed'}>} skippedDetails
 * @property {{
 *   pe: number|null, pb: number|null, ps: number|null,
 *   peg: number|null, epsGrowth: number|null, revenueGrowth: number|null,
 *   dividendYield: number|null, dividendPayoutRatio: number|null, roe: number|null
 * }|null} metrics
 * @property {Array<{code, name, weight, secid, market, pe, pb, ps, peg, epsGrowth, revenueGrowth, dividendYield, dividendPayoutRatio, roe}>} perStock
 * @property {string|null} updateTime - 数据获取时间
 */

/**
 * 计算基金持仓穿透估值
 *
 * 算法（用户指定）：
 *   PE  →  E/P 加权倒数法：基金 E/P = Σ(w_i × 1/PE_i)，基金 PE = 1/E/P
 *   其他指标 → 直接加权：基金 metric = Σ(w_i × metric_i)
 *
 * 覆盖市场：A 股（AKTools stock_value_em 或东财 push2）、港股（东财 push2）、
 * 美股（东财 push2，105./106. 前缀自动回退）。美股额外的 ROE / 盈利增速 /
 * 营收增速来自 AKTools 美股财务指标。
 *
 * @param {string} fundCode - 6 位基金代码
 * @param {(done: number, total: number) => void} [onStockProgress] - 逐只个股估值的进度回调
 * @returns {Promise<HoldingsValuationResult>}
 */
const fetchHoldingsValuation = async (fundCode, onStockProgress) => {
  const c = String(fundCode || '').trim();
  const empty = (extra = {}) => ({
    fundCode: c,
    holdingsReportDate: null,
    holdingsIsLastQuarter: false,
    coveredWeight: 0,
    skippedWeight: 0,
    uncoveredWeight: 0,
    skippedDetails: [],
    metrics: null,
    perStock: [],
    updateTime: null,
    ...extra
  });

  if (!c) return empty();

  // 1. 拿持仓（已带缓存）
  let holdingsResp;
  try {
    holdingsResp = await fetchFundHoldings(c);
  } catch (e) {
    return empty();
  }
  const { holdings, holdingsReportDate, holdingsIsLastQuarter } = holdingsResp;
  if (!isArray(holdings) || holdings.length === 0) {
    return empty({ holdingsReportDate, holdingsIsLastQuarter });
  }

  // 2. 解析每只持仓：weightNum + secid + market
  const parsed = holdings.map((h) => {
    const weightNum = parseWeightPercent(h.weight);
    const secid = normalizeSecid(h.code);
    const market = secidMarket(secid);
    return { ...h, weightNum, secid, market };
  });
  const disclosedSum = parsed.reduce((acc, x) => acc + x.weightNum, 0);
  const uncoveredWeight = disclosedSum < 99.5 ? Math.max(0, 100 - disclosedSum) : 0;

  // 3. A 股 / 港股 / 美股走 fetch（无法识别市场的持仓归入 skipped）
  //    美股估值倍数走东财 push2（105./106. secid，内部自动回退交易所前缀），
  //    ROE / 盈利增速 / 营收增速另由 AKTools 美股财务指标补充。
  const coveredTargets = parsed.filter((x) => x.secid && (x.market === 'A' || x.market === 'HK' || x.market === 'US'));
  // 逐只上报进度：这一段是加载耗时的主要来源之一（每只一次 push2 + 一次 ROE/财务）
  onStockProgress?.(0, coveredTargets.length);
  let stocksDone = 0;
  const fundamentalsResults = await Promise.allSettled(
    coveredTargets.map(async (x) => {
      try {
        const fundamental = await fetchStockFundamentalsBatched(x.secid);
        if (!fundamental || fundamental.__error) return fundamental;
        // 美股：ROE / 盈利增速 / 营收增速来自 AKTools 美股财务指标（push2 无 ROE，f185 恒为 0）
        if (x.market === 'US') {
          const usFin = await fetchStockUsFinancial(x.code);
          return {
            ...fundamental,
            roe: usFin?.roe ?? null,
            epsGrowth: usFin?.epsGrowth ?? null,
            revenueGrowth: usFin?.revenueGrowth ?? null
          };
        }
        // ROE 与估值倍数来自不同接口，单独补充；拉取失败不影响该股票其余指标
        const roe = await fetchStockRoeWithFallback(x.code, x.market);
        return roe == null ? fundamental : { ...fundamental, roe };
      } finally {
        // 无论成功失败都计入进度，否则失败一只会让进度条永远到不了头
        stocksDone += 1;
        onStockProgress?.(stocksDone, coveredTargets.length);
      }
    })
  );

  const fundBySecid = new Map();
  const skippedDetails = [];
  coveredTargets.forEach((x, idx) => {
    const r = fundamentalsResults[idx];
    if (r.status === 'rejected' || !r.value || r.value.__error) {
      skippedDetails.push({ code: x.code, name: x.name, weight: x.weightNum, reason: 'fetch_failed' });
      return;
    }
    fundBySecid.set(x.secid, r.value);
  });

  // 无法识别市场的持仓计入 skipped（A 股 / 港股 / 美股均已支持穿透）
  for (const x of parsed) {
    if (!x.secid) {
      skippedDetails.push({ code: x.code, name: x.name, weight: x.weightNum, reason: 'foreign' });
    }
  }

  // 4. 用「已穿透 A 股/港股/美股」做归一化（权重合计归一到 100%）
  const covered = coveredTargets.filter((x) => fundBySecid.has(x.secid));
  const coveredRawSum = covered.reduce((acc, x) => acc + x.weightNum, 0);
  const coveredWeight = coveredRawSum; // 仍保留为原始 % 数值，便于 UI 显示
  const skippedWeight = disclosedSum - coveredRawSum + uncoveredWeight;

  if (covered.length === 0 || coveredRawSum === 0) {
    return {
      fundCode: c,
      holdingsReportDate,
      holdingsIsLastQuarter,
      coveredWeight: 0,
      skippedWeight,
      uncoveredWeight,
      skippedDetails,
      metrics: null,
      perStock: [],
      updateTime: null
    };
  }

  // 5. 加权计算（用归一化权重）
  const normSum = coveredRawSum; // 原始百分比合计，下面 w = weightNum / normSum 归一到 1
  let epSum = 0;
  const weightedSum = {
    pb: 0,
    ps: 0,
    epsGrowth: 0,
    revenueGrowth: 0,
    dividendYield: 0,
    roe: 0,
    dividendPayoutRatio: 0
  };
  const weightedHas = {
    pb: false,
    ps: false,
    epsGrowth: false,
    revenueGrowth: false,
    dividendYield: false,
    roe: false,
    dividendPayoutRatio: false
  };
  const perStock = [];
  let latestUpdateTime = null;

  for (const x of covered) {
    const f = fundBySecid.get(x.secid);
    const w = x.weightNum / normSum; // 归一化到 0..1

    if (f.pe != null && f.pe > 0) epSum += w / f.pe;
    // 逐项累加并记录「是否真的取到过值」：若某指标在所有持仓上都缺失，
    // 加权和会停留在 0，若不标记就会被下游误当成有效值参与评分
    // （例如港股无 PEG → peg=0 被判为中性 50 分并计入置信度）。
    for (const key of WEIGHTED_METRIC_KEYS) {
      const v = f[key];
      if (v != null) {
        weightedSum[key] += w * v;
        weightedHas[key] = true;
      }
    }

    // 股息支付率(%) = 每股分红 / 每股收益 = 股息率(%) ÷ 盈利收益率(1/PE) = 股息率(%) × PE
    // 逐股派生后再加权（不能对基金级两个均值直接相乘：权重分布不同会失真）。
    // 亏损股（PE <= 0）的支付率无经济含义，跳过。
    const payout = f.dividendYield != null && f.pe != null && f.pe > 0 ? f.dividendYield * f.pe : null;
    if (payout != null && Number.isFinite(payout)) {
      weightedSum.dividendPayoutRatio += w * payout;
      weightedHas.dividendPayoutRatio = true;
    }

    if (f.updateTime && (!latestUpdateTime || Number(f.updateTime) > Number(latestUpdateTime))) {
      latestUpdateTime = f.updateTime;
    }

    perStock.push({
      code: x.code,
      name: x.name,
      weight: x.weightNum,
      secid: f.secid || x.secid,
      market: x.market,
      pe: f.pe,
      pb: f.pb,
      ps: f.ps,
      peg: f.peg,
      epsGrowth: f.epsGrowth,
      revenueGrowth: f.revenueGrowth ?? null,
      dividendYield: f.dividendYield,
      dividendPayoutRatio: payout,
      roe: f.roe ?? null
    });
  }

  // 基金级 PE 用 E/P 倒数法；PEG 必须用同一套聚合口径推导，
  // 而不是对逐股 PEG 算术加权（会把「低 PE 高增速」和「高 PE 增速为负」互相抵消）。
  const weightedPe = epSum > 0 ? 1 / epSum : null;
  const weightedEpsGrowth = weightedHas.epsGrowth ? weightedSum.epsGrowth : null;
  const derivedPeg =
    weightedPe != null && weightedEpsGrowth != null && weightedEpsGrowth > 0 ? weightedPe / weightedEpsGrowth : null;

  const metrics = {
    pe: weightedPe,
    pb: weightedHas.pb ? weightedSum.pb : null,
    ps: weightedHas.ps ? weightedSum.ps : null,
    peg: derivedPeg,
    epsGrowth: weightedEpsGrowth,
    revenueGrowth: weightedHas.revenueGrowth ? weightedSum.revenueGrowth : null,
    dividendYield: weightedHas.dividendYield ? weightedSum.dividendYield : null,
    dividendPayoutRatio: weightedHas.dividendPayoutRatio ? weightedSum.dividendPayoutRatio : null,
    roe: weightedHas.roe ? weightedSum.roe : null
  };

  return {
    fundCode: c,
    holdingsReportDate,
    holdingsIsLastQuarter,
    coveredWeight,
    skippedWeight,
    uncoveredWeight,
    skippedDetails,
    metrics,
    perStock,
    updateTime: latestUpdateTime != null ? String(latestUpdateTime) : null
  };
};

// ============================================================================
// 基金估值评分
// ============================================================================

/** 参与历史分位计算的估值指标（对应 stock_value_em 归一化序列的字段名） */
const PERCENTILE_METRIC_KEYS = ['pe', 'pb', 'ps'];

/** 港股参与历史分位计算的指标（stock_hk_valuation_baidu 仅提供市盈率(TTM)/市净率） */
const HK_PERCENTILE_METRIC_KEYS = ['pe', 'pb'];

/** 港股历史序列预取的并发度（上游单次 6~18s，需并发以避免分钟级等待） */
const HK_PERCENTILE_CONCURRENCY = 4;

/** A 股历史序列预取的并发度（上游单次 ~0.55s / ~708KB，靠并发 + 天级缓存共同降本） */
const A_PERCENTILE_CONCURRENCY = 4;

/**
 * 区间走势序列的体积控制。
 *
 * 区间已扩展到「近 6 月 / 近 1 年 / 近 3 年 / 成立来」，需要覆盖整个近 5 年窗口
 * （A 股约 1212 行）。若按日频整段落盘，约 67KB/只 → 10 只持仓 670KB，会挤占 localStorage 配额。
 * 因此近端保留日频（近 1~6 月区间的精度不受影响），远端按需抽稀，总点数封顶。
 */
const TREND_DENSE_ROWS = 130; // 近端日频保留（约 6 个月交易日）
const TREND_MAX_ROWS = 320; // 抽稀后总点数上限

/**
 * 估值倍数的落盘精度。
 *
 * stock_value_em 返回的是全精度浮点（如 18.98901221999999），
 * JSON 里每个数要占 12+ 字符；而 PE/PB/PS 保留 4 位小数对分位排序毫无影响。
 * 分位数值数组 + 区间走势序列加起来是缓存的主要体积来源，四舍五入可省约一半。
 */
const roundMetric = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);

/**
 * 近 5 年窗口的行序列 → 便于落盘的区间走势序列（带日期，可跨日对齐）。
 *
 * 分位用的 values 数组刻意不带日期且按指标过滤，无法按日对齐，故必须单独保留本序列。
 *
 * @param {Array<object>} rows - 按日期升序的行（{ date, pe, pb, ps }）
 * @returns {Array<{ date: string, pe: number|null, pb: number|null, ps: number|null }>}
 */
const buildTrendSeries = (rows) => {
  if (!isArray(rows) || rows.length === 0) return [];
  // price 单独保留：股息率历史要靠价格序列倒推（见 valuationMetrics.deriveDividendYieldReference）
  const pick = (r) => ({
    date: r.date,
    pe: roundMetric(r.pe),
    pb: roundMetric(r.pb),
    ps: roundMetric(r.ps),
    price: roundMetric(r.price)
  });
  if (rows.length <= TREND_MAX_ROWS) return rows.map(pick);

  const dense = rows.slice(-TREND_DENSE_ROWS);
  const older = rows.slice(0, rows.length - TREND_DENSE_ROWS);
  const budget = Math.max(1, TREND_MAX_ROWS - dense.length);
  const step = Math.ceil(older.length / budget);
  const sampled = [];
  for (let i = 0; i < older.length; i += step) sampled.push(older[i]);

  return [...sampled, ...dense].map(pick);
};

/**
 * 把近 5 年窗口的行序列压成分位所需的最小结构。
 *
 * stock_value_em 单只全量 ~2117 行 / ~708KB，但分位只需要窗口内的数值，
 * 因此只保留各指标的数值数组 + 窗口最后一行（供当前值回退），避免落盘占满配额。
 *
 * 另外保留 recent —— 带日期的区间走势序列（近端日频、远端抽稀，见 buildTrendSeries），
 * 供「近 1 月 ~ 成立来」的区间走势使用。
 */
const buildStockValueWindow = (recentRows) => {
  const values = {};
  for (const metricKey of PERCENTILE_METRIC_KEYS) {
    values[metricKey] = recentRows.map((r) => roundMetric(r[metricKey])).filter((v) => Number.isFinite(v));
  }
  return {
    values,
    latest: recentRows[recentRows.length - 1] || null,
    recent: buildTrendSeries(recentRows)
  };
};

/** 分位参照窗口：近 5 年；样本不足视为无分位 */
const FIVE_YEARS_MS = 5 * 365 * 24 * 60 * 60 * 1000;
/**
 * 分位参照分布的最少样本数（交易日）。30 天 ≈ 1.5 个月，不足以称「区间分位」：
 * 用 30 个样本算出的分位标准误约 ±9 个百分点，会把噪声读成「极度低估/高估」。
 * 60 ≈ 3 个月是给出分位的最低门槛；样本更少时不如不出分（NaN → 该指标不参与评分）。
 * 定义在 app/lib/valuationMetrics.js，首屏与走势图共用同一个门槛。
 */
const MIN_PERCENTILE_SAMPLES = MIN_REFERENCE_SAMPLES;

/**
 * 取序列中近 5 年的数据行；样本不足 MIN_PERCENTILE_SAMPLES 时返回 null（避免分位失真）。
 *
 * @param {Array<{date: string}>} series
 * @param {number} cutoff - 毫秒时间戳下界（不含）
 * @returns {Array|null}
 */
const takeRecentRows = (series, cutoff) => {
  if (!isArray(series) || series.length === 0) return null;
  const recent = series.filter((r) => {
    const ts = new Date(r.date).getTime();
    return Number.isFinite(ts) && ts > cutoff;
  });
  return recent.length >= MIN_PERCENTILE_SAMPLES ? recent : null;
};

/**
 * 预取/读取持仓的估值历史，供「当前分位计算」与「近 1/3 月区间走势」共用。
 *
 * A 股：stock_value_em 近 5 年窗口（命中天级缓存则完全不发请求；未命中才拉 ~708KB/只）。
 * 港股：stock_hk_valuation_baidu，PE/PB 各一次（上游「市销率」500），并发预取 + 天级缓存。
 *
 * @param {Array<{ code: string, weight: number, market: string, pe?: number, pb?: number }>} perStock
 * @returns {Promise<{ aWindowBySymbol: Map<string, object|null>, hkSeriesByKey: Map<string, Array|null>, cutoff: number }>}
 */
const ensureHoldingsValuationHistory = async (perStock, onJobProgress) => {
  const cutoff = Date.now() - FIVE_YEARS_MS;
  const aWindowBySymbol = new Map(); // symbol -> window | null
  const hkSeriesByKey = new Map(); // `${code}|${metric}` -> series | null
  if (!isArray(perStock) || perStock.length === 0) return { aWindowBySymbol, hkSeriesByKey, cutoff };

  // 先收集两类任务再执行：总数确定后进度条的分母才是准的（否则后半段会突然出现）
  const hkPrefetchJobs = [];
  for (const stock of perStock) {
    if (stock.market !== 'HK') continue;
    const symbol = String(stock.code || '').trim();
    if (!/^\d{4,5}$/.test(symbol)) continue;
    if ((Number(stock.weight) || 0) <= 0) continue;
    for (const metricKey of HK_PERCENTILE_METRIC_KEYS) {
      if (Number.isFinite(Number(stock[metricKey]))) hkPrefetchJobs.push([symbol, metricKey]);
    }
  }
  const aSymbols = [];
  for (const stock of perStock) {
    if (stock.market !== 'A') continue;
    const symbol = String(stock.code || '').trim();
    if (!/^\d{6}$/.test(symbol)) continue;
    if ((Number(stock.weight) || 0) <= 0) continue;
    aSymbols.push(symbol);
  }

  const totalJobs = hkPrefetchJobs.length + aSymbols.length;
  let jobsDone = 0;
  onJobProgress?.(0, totalJobs);
  const tickJob = () => {
    jobsDone += 1;
    onJobProgress?.(jobsDone, totalJobs);
  };

  // 港股序列并发预取：逐只串行（每只 2 个指标）会拖慢整体
  if (hkPrefetchJobs.length > 0) {
    await asyncPool(HK_PERCENTILE_CONCURRENCY, hkPrefetchJobs, async ([symbol, metricKey]) => {
      const cacheKey = `${symbol}|${metricKey}`;
      try {
        // 天级 localStorage 缓存：命中后二次加载不再走网络。
        // 仅缓存参与计算的时间窗（近 5 年），该序列同时服务分位与区间走势。
        const cached = getCachedStockHkValueHistory(symbol, metricKey);
        if (cached) {
          hkSeriesByKey.set(cacheKey, cached);
          return;
        }
        const series = await AKTOOLS_PROVIDER.getStockHkValueHistory(symbol, metricKey);
        writeCachedStockHkValueHistory(
          symbol,
          metricKey,
          series.filter((r) => {
            const ts = new Date(r.date).getTime();
            return Number.isFinite(ts) && ts > cutoff;
          })
        );
        hkSeriesByKey.set(cacheKey, series);
      } catch {
        hkSeriesByKey.set(cacheKey, null);
      } finally {
        tickJob();
      }
    });
  }

  // A 股分位窗口并发预取：命中天级缓存则完全不发请求；未命中才拉 stock_value_em（~708KB/只）
  // 并只把「近 5 年窗口的数值 + 近端带日期的点」落盘，避免每次刷新重放全量。
  if (aSymbols.length > 0) {
    await asyncPool(A_PERCENTILE_CONCURRENCY, aSymbols, async (symbol) => {
      try {
        const cachedWindow = getCachedStockValueWindow(symbol);
        if (cachedWindow) {
          aWindowBySymbol.set(symbol, cachedWindow);
          return;
        }
        const series = await AKTOOLS_PROVIDER.getStockValueHistory(symbol);
        const recent = takeRecentRows(series, cutoff);
        if (!recent) {
          aWindowBySymbol.set(symbol, null);
          return;
        }
        const window = buildStockValueWindow(recent);
        writeCachedStockValueWindow(symbol, window);
        aWindowBySymbol.set(symbol, window);
      } catch {
        aWindowBySymbol.set(symbol, null); // 单只股票失败不影响整体
      } finally {
        tickJob();
      }
    });
  }

  return { aWindowBySymbol, hkSeriesByKey, cutoff };
};

/**
 * 计算持仓股票的历史估值分位（加权平均）
 *
 * A 股：使用 stock_value_em 近 5 年数据，PE/PB/PS 三个指标共用同一序列（单只股票只请求一次）。
 *       该接口单只返回 ~2117 行 / ~708KB，因此走「天级 localStorage 缓存 + 并发预取」，
 *       缓存只落分位所需的窗口数值（见 buildStockValueWindow），刷新时不再重放全量。
 * 港股：使用 stock_hk_valuation_baidu（百度股市通，数据到当日），PE/PB 各请求一次
 *       （上游「市销率」500，故港股无 psPercentile）。
 *
 * 两者均按持仓权重加权平均，得到基金层面的历史分位。
 *
 * @param {Array<{ code: string, weight: number, market: string, pe?: number, pb?: number }>} perStock - 持仓明细
 * @returns {Promise<{ pe: number|null, pb: number|null, ps: number|null,
 *   samples: { pe: number, pb: number, ps: number } }>} 0-100 的加权分位值 + 参照样本数
 */
/**
 * 把「A 股窗口缓存 + 港股序列缓存」整理成分位计算需要的两张表。
 *
 * 首屏（今天）与走势图（区间内每一天）都从这里取参照分布，
 * 避免两处各自拼装导致样本过滤口径再次分叉。
 *
 * @param {Array<{code: string, weight: number, market: string}>} stocks
 * @param {{aWindowBySymbol: Map, hkSeriesByKey: Map, cutoff: number}} caches
 * @returns {{historyByCode: object, referenceByCode: object, historyCoverage: number}}
 */
const buildValuationHistoryInputs = (stocks, { aWindowBySymbol, hkSeriesByKey, cutoff }) => {
  const historyByCode = {};
  const referenceByCode = {};
  let historyCoverage = 0;

  for (const s of isArray(stocks) ? stocks : []) {
    const symbol = String(s.code || '').trim();
    const weight = Number(s.weight) || 0;
    if (weight <= 0) continue;

    if (s.market === 'A') {
      if (!/^\d{6}$/.test(symbol)) continue;
      const window = aWindowBySymbol?.get(symbol);
      // recent 为近端带日期的估值点；旧版缓存没有该字段（缓存版本号已提升使其失效）
      if (!isArray(window?.recent) || window.recent.length === 0) continue;
      historyByCode[s.code] = {
        pe: window.recent.map((r) => ({ date: r.date, value: r.pe })),
        pb: window.recent.map((r) => ({ date: r.date, value: r.pb })),
        ps: window.recent.map((r) => ({ date: r.date, value: r.ps }))
      };
      referenceByCode[s.code] = {
        pe: window.values?.pe,
        pb: window.values?.pb,
        ps: window.values?.ps
      };
      // 股息率历史：用窗口内的收盘价倒推（上游只有当日股息率）。
      // 拿不到价格（旧缓存）或股息率为空时整列缺席，引擎自动回退绝对阈值。
      const dySeries = deriveDividendYieldReference(window.recent, Number(s.dividendYield));
      if (dySeries.length > 0) {
        historyByCode[s.code].dividendYield = dySeries;
        referenceByCode[s.code].dividendYield = dySeries.map((r) => r.value);
      }
    } else if (s.market === 'HK') {
      if (!/^\d{4,5}$/.test(symbol)) continue;
      const seriesOf = (metricKey) => {
        const series = hkSeriesByKey?.get(`${symbol}|${metricKey}`);
        return isArray(series) ? series.map((r) => ({ date: r.date, value: r.value })) : [];
      };
      const referenceOf = (metricKey) => {
        const series = hkSeriesByKey?.get(`${symbol}|${metricKey}`);
        if (!isArray(series)) return null;
        const rows = takeRecentRows(series, cutoff);
        return rows ? rows.map((r) => r.value).filter((v) => Number.isFinite(v)) : null;
      };
      historyByCode[s.code] = {
        pe: seriesOf('pe'),
        pb: seriesOf('pb'),
        ps: [] // 港股无市销率（上游 500）
      };
      referenceByCode[s.code] = { pe: referenceOf('pe'), pb: referenceOf('pb'), ps: null };
    } else {
      continue;
    }

    historyCoverage += weight;
  }

  return { historyByCode, referenceByCode, historyCoverage };
};

/**
 * 组装「当前时点」的基金级估值指标（分位 / 离散度 / 亏损仓位）。
 *
 * 与走势图共用 app/lib/valuationMetrics.js 的 buildDailyMetrics：
 * 首屏是「今天这一天」，走势图是「区间内的每一天」，聚合与分位规则只有一份实现 ——
 * 这是 P0「首屏 43.5 / 走势末点 36.5」不再复发的前提。
 *
 * @param {Array} perStock - 全部已穿透持仓（A / HK / US）
 * @param {Function} [onJobProgress]
 * @returns {Promise<object>}
 */
/**
 * 把持仓的当前 PE/PB/PS 抽成 `{ code: { pe, pb, ps } }`。
 *
 * 用途：美股没有估值历史源，走势图回放时只能按常量处理；若把它们直接过滤掉，
 * 首屏的 PE 含美股、走势图末点的 PE 不含，两边分数又会对不上。
 * 空值保持 null（`Number(null)` 会是 0，必须显式拦掉）。
 */
const quoteByCodeFromStocks = (stocks) => {
  const toNum = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  const out = {};
  for (const s of isArray(stocks) ? stocks : []) {
    const code = String(s?.code || '').trim();
    if (!code) continue;
    out[code] = { pe: toNum(s.pe), pb: toNum(s.pb), ps: toNum(s.ps) };
  }
  return out;
};

const calculateHoldingsValuationMetrics = async (perStock, onJobProgress) => {
  const empty = {
    daily: null,
    pe: null,
    pb: null,
    ps: null,
    samples: { pe: 0, pb: 0, ps: 0 },
    dispersion: { pe: null, pb: null, ps: null },
    lossWeight: 0,
    perStockPercents: []
  };
  if (!isArray(perStock) || perStock.length === 0) return empty;

  const { aWindowBySymbol, hkSeriesByKey, cutoff } = await ensureHoldingsValuationHistory(perStock, onJobProgress);
  const historyStocks = perStock.filter((s) => s.market === 'A' || s.market === 'HK');
  const { referenceByCode } = buildValuationHistoryInputs(historyStocks, { aWindowBySymbol, hkSeriesByKey, cutoff });

  // 当日取值：A 股优先天级缓存的当前值（与持仓穿透同一口径），缺失时回退窗口最后一行；
  // 港股直接用穿透拿到的 PE/PB（上游无市销率）；美股没有估值历史 —— 只贡献当前值，不参与分位。
  const valueOf = (stock, metricKey) => {
    const symbol = String(stock.code || '').trim();
    if (stock.market === 'A') {
      const cached = getCachedStockFundamental(symbol);
      if (Number.isFinite(cached?.[metricKey])) return cached[metricKey];
      const latest = aWindowBySymbol?.get(symbol)?.latest;
      const fallback = latest?.[metricKey];
      return Number.isFinite(fallback) ? fallback : null;
    }
    if (stock.market === 'HK') {
      if (metricKey === 'ps') return null;
      const v = Number(stock[metricKey]);
      return Number.isFinite(v) ? v : null;
    }
    const v = Number(stock[metricKey]);
    return Number.isFinite(v) ? v : null;
  };

  const daily = buildDailyMetrics({ stocks: perStock, resolveValue: valueOf, referenceByCode });
  return {
    daily,
    pe: daily.percents.pe,
    pb: daily.percents.pb,
    ps: daily.percents.ps,
    samples: daily.samples,
    dispersion: daily.dispersion,
    lossWeight: daily.lossWeight,
    perStockPercents: daily.perStockPercents
  };
};

/**
 * 获取基金估值评分
 *
 * 流程：
 *   1. 获取基金详情（类型）+ 关联板块 → 分类
 *   2. 获取持仓穿透估值（PE/PB/PS/PEG/ROE，A 股 + 港股 + 美股）
 *   3. 计算历史分位（A 股 stock_value_em / 港股 stock_hk_valuation_baidu 近 5 年数据；
 *      美股无可用估值历史源，保持 null，由规则项的绝对值阈值兜底）
 *   4. 汇总计算估值评分
 *
 * 缓存与去重由调用方（useFundValuation 的 useQuery，key 同名）负责；
 * 函数体内严禁再用 fetchQuery 包装同一 key —— in-flight 的 fetchQuery 会直接
 * 返回外层尚未完成的 promise，形成自引用死锁，query 永远停在加载中。
 *
 * @param {string} fundCode - 基金代码
 * @returns {Promise<object>} 估值评分结果
 */
export const fetchFundValuationScore = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;

  const progressKey = scoreProgressKey(c);
  // 重置：store 内 percent 单调不减，不重置会卡在上一轮的 100%
  resetValuationProgress(progressKey);
  reportValuationProgress(progressKey, { percent: 0, label: '读取基金信息…', phase: 'classify' });

  try {
    // 1. 分类：获取基金类型 + 基金名称 + 关联板块
    let fundType = '';
    let fundName = '';
    let relatedSectors = [];
    try {
      const detail = await AKTOOLS_PROVIDER.getFundDetail(c);
      fundType = detail?.type || '';
      fundName = detail?.name || '';
    } catch {}
    if (!fundName) {
      // AKTools 详情不可用（能力关闭/服务不可达）时，用本地持仓列表里的名称兜底分类
      try {
        const arr = storageStore.getItem('funds', []);
        const local = isArray(arr) ? arr.find((x) => x.code === c) : null;
        fundName = local?.name || '';
      } catch {}
    }
    try {
      const sectorData = await fetchRelatedSectorsBatch([c]);
      relatedSectors = sectorData?.[c] ? [sectorData[c]] : [];
    } catch {}

    const classification = classifyFund(fundType, relatedSectors, fundName);

    // 2. 持仓穿透估值
    reportValuationProgress(progressKey, {
      percent: SCORE_PHASES.classify[1],
      label: '拉取持仓估值…',
      phase: 'holdings'
    });
    const holdingsVal = await fetchHoldingsValuation(c, (done, total) => {
      reportValuationProgress(progressKey, {
        percent: phasePercent(SCORE_PHASES.holdings, done, total),
        label: total > 0 ? `拉取持仓个股估值（${done}/${total}）` : '拉取持仓估值…',
        phase: 'holdings',
        done,
        total
      });
    });
    const metrics = extractMetricsFromHoldingsValuation(holdingsVal);

    // 2.5 按持仓的市值构成修正分类：名称/类型可能识别不出美股 QDII
    // （如「华宝海外科技股票(QDII)」），但持仓市场构成是确定信号。
    const refined = refineClassificationByHoldings(classification, holdingsVal.perStock);

    // 3. 计算历史分位 / 离散度 / 亏损仓位（A + 港美股当前值共用一套组装，见 valuationMetrics）
    const perStockAll = holdingsVal.perStock || [];
    let dailyMetrics = null;
    let peerMedian = null;
    let relativePercentile = null;
    if (perStockAll.length > 0) {
      reportValuationProgress(progressKey, {
        percent: SCORE_PHASES.percentiles[0],
        label: '计算个股历史分位…',
        phase: 'percentiles'
      });
      dailyMetrics = await calculateHoldingsValuationMetrics(perStockAll, (done, total) => {
        reportValuationProgress(progressKey, {
          percent: phasePercent(SCORE_PHASES.percentiles, done, total),
          label: total > 0 ? `计算个股历史分位（${done}/${total}）` : '计算个股历史分位…',
          phase: 'percentiles',
          done,
          total
        });
      });
      if (dailyMetrics.daily?.metrics) {
        // pe / pb / ps 与分位同源：都用 buildDailyMetrics 的聚合结果，
        // 否则会出现「分位按 A+HK 算、PE 按 A+HK+US 算」的半个口径
        for (const key of [
          'pe',
          'pb',
          'ps',
          'pePercentile',
          'pbPercentile',
          'psPercentile',
          'dividendYieldPercentile'
        ]) {
          metrics[key] = dailyMetrics.daily.metrics[key];
        }
      }
      // 参照样本数要一起带给 UI：分位是 60 个样本还是 1200 个样本，结论强度差很多
      metrics.percentileSamples = dailyMetrics.samples;

      // 相对分位：用自选池里所有看过的个股分位做横截面基准（见 app/lib/valuationPeerPool.js）
      try {
        valuationPeerPool.record({ code: c, perStockPercents: dailyMetrics.perStockPercents });
        peerMedian = valuationPeerPool.getPeerMedian('pe');
        relativePercentile = computeRelativePercentile(dailyMetrics.pe, peerMedian);
      } catch {}
    }

    // 4. 计算评分
    const result = calculateValuationScore(metrics, refined.category);
    // 5. 综合置信度：指标覆盖率 × 持仓覆盖 × 季报时效（见 composeValuationConfidence）
    const { confidence, breakdown } = composeValuationConfidence({
      indicatorCoverage: result.indicatorCoverage,
      holdingsCoverage: holdingsVal.coveredWeight || 0,
      holdingsReportDate: holdingsVal.holdingsReportDate
    });
    reportValuationProgress(progressKey, { percent: 100, label: '计算完成', phase: 'done' });
    return {
      ...result,
      categoryName: refined.category,
      confidence,
      confidenceBreakdown: breakdown,
      indicatorCoverage: result.indicatorCoverage,
      holdingsCoverage: holdingsVal.coveredWeight || 0,
      holdingsReportDate: holdingsVal.holdingsReportDate || null,
      holdingsIsLastQuarter: !!holdingsVal.holdingsIsLastQuarter,
      percentileSamples: metrics.percentileSamples || null,
      // 持仓分位离散度：区分「整体贵/便宜」与「内部撕裂」（哑铃型持仓均值会骗人）
      dispersion: dailyMetrics?.dispersion || null,
      dispersionLevel: describeDispersion(dailyMetrics?.dispersion?.pe),
      // 亏损仓位占比：PE 分位低有时不是便宜，而是持仓在亏钱
      lossWeight: dailyMetrics?.lossWeight ?? null,
      // 相对自选池的 PE 分位（负值 = 比池内普遍标的更便宜）
      relativePercentile,
      peerMedian,
      updatedAt: new Date().toISOString()
    };
  } catch {
    reportValuationProgress(progressKey, { label: '估值计算失败' });
    return null;
  }
};

/**
 * 获取基金估值评分的区间历史序列（近 1 月 / 近 3 月）。
 *
 * 与 fetchFundValuationScore 的关系：
 *   前者给「当前时点」的评分，本函数把同一套评分流程在区间内的每个日期上重放，
 *   得到评分随时间的变化，供 UI 画走势曲线 + 区间统计（最高/最低/均值/当前所处位置）。
 *
 * 数据来源（与当前分位计算共用 ensureHoldingsValuationHistory 的缓存）：
 *   A 股：stock_value_em 近端带日期估值点（窗口缓存里的 recent）
 *   港股：stock_hk_valuation_baidu 序列（数据到当日）
 *   美股：无可用估值历史源，不参与 —— 纯美股基金该接口返回空序列，
 *         由 UI 提示「暂无区间数据」。
 *
 * 已知近似：区间内各日期的分位统一使用「当前时点的近 5 年分布」作为参照
 * （详见 app/lib/valuationHistory.js 模块注释）。
 *
 * @param {string} fundCode - 基金代码
 * @param {'1m'|'3m'} [range] - 区间
 * @returns {Promise<object|null>} { code, range, from, to, categoryName, series, summary, ... }
 */
export const fetchFundValuationHistory = async (fundCode, range = DEFAULT_VALUATION_PERIOD) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  const period = VALUATION_PERIODS[range] ? range : DEFAULT_VALUATION_PERIOD;
  const { from, to } = getPeriodRange(VALUATION_PERIODS[period].days);

  const progressKey = historyProgressKey(c, period);
  resetValuationProgress(progressKey);
  reportValuationProgress(progressKey, { percent: 0, label: '读取基金信息…', phase: 'classify' });

  try {
    // 1. 分类（与当前估值同口径：先按类型/名称/板块，再用持仓市场构成修正）
    let fundType = '';
    let fundName = '';
    let relatedSectors = [];
    try {
      const detail = await AKTOOLS_PROVIDER.getFundDetail(c);
      fundType = detail?.type || '';
      fundName = detail?.name || '';
    } catch {}
    if (!fundName) {
      try {
        const arr = storageStore.getItem('funds', []);
        const local = isArray(arr) ? arr.find((x) => x.code === c) : null;
        fundName = local?.name || '';
      } catch {}
    }
    try {
      const sectorData = await fetchRelatedSectorsBatch([c]);
      relatedSectors = sectorData?.[c] ? [sectorData[c]] : [];
    } catch {}

    // 2. 持仓穿透（复用当前估值的实现与缓存）
    reportValuationProgress(progressKey, {
      percent: HISTORY_PHASES.holdings[0],
      label: '拉取持仓估值…',
      phase: 'holdings'
    });
    const holdingsVal = await fetchHoldingsValuation(c, (done, total) => {
      reportValuationProgress(progressKey, {
        percent: phasePercent(HISTORY_PHASES.holdings, done, total),
        label: total > 0 ? `拉取持仓个股估值（${done}/${total}）` : '拉取持仓估值…',
        phase: 'holdings',
        done,
        total
      });
    });
    const perStock = holdingsVal.perStock || [];
    const refined = refineClassificationByHoldings(classifyFund(fundType, relatedSectors, fundName), perStock);

    const base = {
      code: c,
      range: period,
      from,
      to,
      categoryName: refined.category,
      holdingsCoverage: holdingsVal.coveredWeight || 0,
      holdingsReportDate: holdingsVal.holdingsReportDate || null,
      holdingsIsLastQuarter: !!holdingsVal.holdingsIsLastQuarter,
      series: [],
      summary: summarizeValuationSeries([]),
      historyCoverage: 0
    };

    // 仅 A 股 / 港股有估值历史；美股无可用历史源（用当前值按常量兜底，见 quoteByCode）
    const stocks = perStock.filter((s) => s.market === 'A' || s.market === 'HK');
    const seriesStocks = isArray(perStock) ? perStock : [];
    if (stocks.length === 0) {
      reportValuationProgress(progressKey, { percent: 100, label: '无可用估值历史', phase: 'done' });
      return base;
    }

    reportValuationProgress(progressKey, {
      percent: HISTORY_PHASES.ensure[0],
      label: '读取持仓估值历史…',
      phase: 'ensure'
    });
    const { aWindowBySymbol, hkSeriesByKey, cutoff } = await ensureHoldingsValuationHistory(stocks, (done, total) => {
      reportValuationProgress(progressKey, {
        percent: phasePercent(HISTORY_PHASES.ensure, done, total),
        label: total > 0 ? `读取持仓估值历史（${done}/${total}）` : '读取持仓估值历史…',
        phase: 'ensure',
        done,
        total
      });
    });

    // 与首屏共用同一套参照分布整理逻辑（buildValuationHistoryInputs）
    const { historyByCode, referenceByCode, historyCoverage } = buildValuationHistoryInputs(stocks, {
      aWindowBySymbol,
      hkSeriesByKey,
      cutoff
    });

    if (historyCoverage <= 0) {
      reportValuationProgress(progressKey, { percent: 100, label: '无可用估值历史', phase: 'done' });
      return base;
    }

    reportValuationProgress(progressKey, {
      percent: HISTORY_PHASES.build[0],
      label: `回放${VALUATION_PERIODS[period].label}区间估值…`,
      phase: 'build'
    });
    const series = buildValuationScoreSeries({
      perStock: seriesStocks,
      historyByCode,
      referenceByCode,
      // 美股无估值历史：把当前穿透值按常量带进去，保证与首屏同一套加权
      quoteByCode: quoteByCodeFromStocks(seriesStocks),
      // 季度/快照指标在 1~3 个月区间内视为常量，取当前穿透值。
      // peg / dividendYield 必须一起传：它们和 roe 一样没有日频历史，若在这里留空，
      // 走势图末点就会丢掉这部分权重，与首屏分数分叉（实测同一基金 43.5 vs 36.5）。
      fundamentals: {
        roe: holdingsVal.metrics?.roe ?? null,
        epsGrowth: holdingsVal.metrics?.epsGrowth ?? null,
        revenueGrowth: holdingsVal.metrics?.revenueGrowth ?? null,
        peg: holdingsVal.metrics?.peg ?? null,
        dividendYield: holdingsVal.metrics?.dividendYield ?? null,
        dividendPayoutRatio: holdingsVal.metrics?.dividendPayoutRatio ?? null
      },
      category: refined.category,
      from,
      to
    });

    reportValuationProgress(progressKey, { percent: 100, label: '计算完成', phase: 'done' });
    const latest = series.length > 0 ? series[series.length - 1] : null;
    return {
      ...base,
      series,
      summary: summarizeValuationSeries(series),
      historyCoverage,
      // 末点的持仓离散度 / 亏损仓位：走势图末点与首屏同源后，这些也应当一致
      dispersion: latest?.dispersion || null,
      lossWeight: latest?.lossWeight ?? null
    };
  } catch {
    reportValuationProgress(progressKey, { label: '区间数据计算失败' });
    return null;
  }
};

// ============================================================================
// 基金档案（AKShare 单基金接口）—— 2026-10-30 新增
//
// 设计约定（与既有 fetchStockFundamentalsBatched 等保持一致）：
//   - 能力开关关闭时**返回 null 而不抛错**：UI 用 null 判定「该模块不展示」，
//     不需要 try/catch，也不会把「服务端未开启」误报成「数据加载失败」。
//   - 失败一律吞掉返回 null：档案是只读增强信息，任何一模块挂了都不能影响估值主流程。
//   - 这一层**不做 TanStack 缓存**（见下方 fetchFundProfile 注释里的死锁说明）。
// ============================================================================

/**
 * 统一执行「能力开关 + 失败静默」的档案类请求。
 *
 * ⚠️ 本层不再调用 getQueryClient().fetchQuery()（2026-10-30 修）：
 * 档案类 fetcher 的调用方本身就是
 * `useQuery({ queryKey: qk.aktoolsXxx(code), queryFn: () => fetchXxx(code) })`
 * （FundProfileModal / TradeModal）。若本层再用**同一个** queryKey 去 fetchQuery，
 * 会命中 TanStack 的「同 key 自等待」死锁：Query.fetch() 在 fetchStatus !== 'idle'
 * 时直接 `return this.#retryer.promise`，于是外层 queryFn 等的是自己 → 永不 resolve，
 * 弹框永远停在「加载中…」。
 *
 * 缓存分两层，与本层无关：
 *   1. AKTools Provider 内存缓存（aktools-provider.js 的 fetchCached，key = ['aktools', ...]，
 *      TTL = AKTOOLS_CACHE_TTL.xxx，与原先进制这里的 staleTime 一一对应：概况/费率/分红/
 *      盈利概率/行业/债券/调仓 一天，同业排名 6 小时）；
 *   2. 调用方 TanStack Query（key 见 app/lib/query-keys.js）。切换服务地址时，
 *      外层由 removeQueries(['aktools']) 清、provider 层由 defaultAktoolsProvider.clearCache() 清。
 *
 * @param {string} capabilityName - aktools-capabilities.js 里的能力名
 * @param {Function} queryFn - 实际取数函数（带 provider 缓存的 AKTOOLS_PROVIDER.xxx 调用）
 * @returns {Promise<any|null>}
 */
const fetchFundProfile = async (capabilityName, queryFn) => {
  if (!AKTOOLS_PROVIDER?.capabilities?.[capabilityName]) return null;
  try {
    return await queryFn();
  } catch {
    return null;
  }
};

/**
 * 基金基本概况：管理费/托管费/销售服务费、净资产规模、份额规模、成立日、业绩比较基准、跟踪标的。
 * 与 fetchFundDetail（若存在）的区别：这里只取 fund_overview_em 独有的费率/规模字段。
 * @param {string} fundCode
 * @returns {Promise<object|null>}
 */
export const fetchFundProfileOverview = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundOverview', () => AKTOOLS_PROVIDER.getFundOverview(c));
};

/**
 * 申购/赎回费率阶梯（含管理费/托管费/销售服务费）。
 * @param {string} fundCode
 * @returns {Promise<{buy: Array, sell: Array, other: object, hasTiers: boolean}|null>}
 */
export const fetchFundFeeTiers = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundFeeTiers', () => AKTOOLS_PROVIDER.getFundFeeTiers(c));
};

/**
 * 分红送配明细（最新在前）。无分红基金返回 { items: [] }。
 * @param {string} fundCode
 * @returns {Promise<{items: Array, latest: object|null}|null>}
 */
export const fetchFundDividendDetail = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundDividendDetail', () => AKTOOLS_PROVIDER.getFundDividendDetail(c));
};

/**
 * 同业位置：区间收益 / 最大回撤 / 同类排名（含 percentile）。
 * @param {string} fundCode
 * @returns {Promise<{windows: Array, periods: Array}|null>}
 */
export const fetchFundAchievement = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundAchievement', () => AKTOOLS_PROVIDER.getFundAchievement(c));
};

/**
 * 持有盈利概率（满 6 个月 / 1 年 / 2 年 / 3 年的历史胜率与平均收益）。
 * @param {string} fundCode
 * @returns {Promise<{items: Array}|null>}
 */
export const fetchFundProfitProbability = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundProfitProbability', () => AKTOOLS_PROVIDER.getFundProfitProbability(c));
};

/**
 * 基金自身披露的行业配置（最新报告期）。
 * 与持仓穿透的「行业分布」不同：这里是基金季报口径，不需要逐只个股估值。
 * @param {string} fundCode
 * @returns {Promise<{items: Array, reportDate: string|null}|null>}
 */
export const fetchFundIndustryAllocation = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundIndustryAllocation', () => AKTOOLS_PROVIDER.getFundIndustryAllocation(c));
};

/**
 * 债券持仓（最新报告期）。债券型/固收+ 基金在股票持仓为空时仍有实际风险敞口。
 * @param {string} fundCode
 * @returns {Promise<{items: Array, reportDate: string|null}|null>}
 */
export const fetchFundBondHoldings = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundBondHoldings', () => AKTOOLS_PROVIDER.getFundBondHoldings(c));
};

/**
 * 本季调仓：累计买入 / 累计卖出明细（最新报告期）。
 * @param {string} fundCode
 * @param {'buy'|'sell'} [side]
 * @returns {Promise<{indicator: string, items: Array, reportDate: string|null}|null>}
 */
export const fetchFundPortfolioChange = async (fundCode, side = 'buy') => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  const indicator = side === 'sell' ? '累计卖出' : '累计买入';
  return fetchFundProfile('getFundPortfolioChange', () => AKTOOLS_PROVIDER.getFundPortfolioChange(c, side));
};

// ============================================================================
// 指数估值 / 市场温度 / 市场宽度 / 风险指标 / 宏观快照（2026-12-03）
//
// 与上面的档案类封装同一原则：能力开关关闭或上游失败一律返回 null，
// UI 按 null 隐藏区块，不把「没数据」显示成「加载失败」。
//
// ⚠️ 这批数据只做展示与提示，**不参与估值、盈亏、持仓计算**
//    （唯一例外仍是 fund_open_fund_rank_em 的「业绩排行」）。
// ============================================================================

/**
 * 指数估值：月频 PE/PB 序列 → 当前值 + 全历史/近 5 年分位（+ 中证官方股息率）。
 *
 * @param {string} symbolOrTracking - 乐咕宽基名（'沪深300'）或基金「跟踪标的」原文
 * @returns {Promise<null | {
 *   symbol: string, date: string, pe: number|null, pePercentile5y: number|null,
 *   pePercentileAll: number|null, pb: number|null, pbPercentile5y: number|null,
 *   dividendYield: number|null, sampleCount: number
 * }>}
 */
export const fetchIndexValuation = async (symbolOrTracking) => {
  const symbol = resolveLgIndexSymbol(symbolOrTracking);
  if (!symbol) return null;
  const data = await fetchFundProfile('getIndexValuationLg', () => AKTOOLS_PROVIDER.getIndexValuationLg(symbol));
  if (!data) return null;
  const metrics = computeIndexValuation(data.rows);
  if (!metrics) return null;
  // 股息率来自中证官方指数估值（乐咕无此字段）：只回最近 20 个交易日，取最新一行
  let dividendYield = null;
  try {
    const div = AKTOOLS_PROVIDER?.capabilities?.getIndexDividendCsindex
      ? await AKTOOLS_PROVIDER.getIndexDividendCsindex(symbol)
      : null;
    dividendYield = div?.dividendYield1 ?? div?.dividendYield2 ?? null;
  } catch {
    dividendYield = null;
  }
  return {
    symbol,
    ...metrics,
    dividendYield,
    source: 'aktools',
    fetchedAt: data.fetchedAt
  };
};

/**
 * 全 A 估值温度：中位/平均 PE(TTM/LYR)、PB 及其全历史/近十年分位（上游自带分位）。
 * @returns {Promise<null | object>}
 */
export const fetchMarketTemperature = async () =>
  fetchFundProfile('getMarketTemperature', () => AKTOOLS_PROVIDER.getMarketTemperature());

/**
 * 市场赚钱效应：上涨/下跌/涨跌停家数、活跃度（盘中分钟级）。
 * @returns {Promise<null | object>}
 */
export const fetchMarketBreadth = async () =>
  fetchFundProfile('getMarketBreadth', () => AKTOOLS_PROVIDER.getMarketBreadth());

/**
 * 单基金大周期风险指标（雪球口径）：近 1/3/5 年年化波动率、年化夏普、最大回撤。
 *
 * ⚠️ 与本地 fundMetrics.js 自算口径不同（样本区间/年化方式不同），
 *    UI 必须标注「雪球口径」，不要与自算指标混排成同一列。
 *
 * @param {string} fundCode
 * @returns {Promise<{code: string, items: Array}|null>}
 */
export const fetchFundRiskMetrics = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundRiskMetrics', () => AKTOOLS_PROVIDER.getFundRiskMetrics(c));
};

/**
 * 单基金资产配置（雪球口径兜底）：股票/债券/现金/其他占净值比。
 * 主源仍是东财 pingzhongdata 的 Data_assetAllocation；这里只在主源缺失时补位。
 *
 * @param {string} fundCode
 * @returns {Promise<{code: string, stock: number, bond: number, cash: number, other: number}|null>}
 */
export const fetchFundAssetAllocationXq = async (fundCode) => {
  const c = String(fundCode || '').trim();
  if (!c) return null;
  return fetchFundProfile('getFundAssetAllocationXq', () => AKTOOLS_PROVIDER.getFundAssetAllocationXq(c));
};

/**
 * 宏观利率快照：中美国债收益率、CPI、LPR、M2、PMI。
 * 5 个接口并发（首次约 4.6s），天级缓存；任一源失败只缺失对应字段。
 * @returns {Promise<null | {bondRate: object|null, cpi: object|null, lpr: object|null,
 *   moneySupply: object|null, pmi: object|null}>}
 */
export const fetchMacroSnapshot = async () =>
  fetchFundProfile('getMacroSnapshot', () => AKTOOLS_PROVIDER.getMacroSnapshot());

// ============================================================================
// 市场快讯（快讯页）
//
// 设计要点：
//   1. **单源失败不抛**：5 个源经由 Promise.allSettled 汇总，失败源进 failed 列表，
//      UI 只把那一源置灰，页面其余部分照常。资讯是「有则更好」的数据，不该让整页挂掉。
//   2. 全部失败才让页面进整体降级态（failed.length === sources.length）。
//   3. 合并去重不在这里实现，交给 app/lib/newsFeed.js（纯函数、有单测）。
//   4. 不落盘：资讯时效性极强，写 localStorage 只会留下一堆过期条目；靠内存缓存即可。
// ============================================================================

/** 「全部」视图默认的源集合（顺序即去重优先级，见 AKTOOLS_NEWS_SOURCES.priority） */
const MARKET_FLASH_SOURCE_IDS = AKTOOLS_NEWS_SOURCES.map((s) => s.id);

/** 快讯条目上限（与 newsFeed 的默认值保持一致） */
const MARKET_FLASH_LIMIT = 300;

/** 统一把异常转成一句可展示的短文案（避免把整段堆栈塞进 UI） */
const errorText = (e) => {
  const message = e && e.message ? String(e.message) : String(e || '未知错误');
  return message.length > 120 ? `${message.slice(0, 120)}…` : message;
};

/** 'YYYY-MM-DD' / 'YYYYMMDD' / Date → 'YYYY-MM-DD'；非法返回 null */
const normalizeNewsDateInput = (raw) => {
  if (raw instanceof Date) {
    if (!Number.isFinite(raw.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${raw.getFullYear()}-${pad(raw.getMonth() + 1)}-${pad(raw.getDate())}`;
  }
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return null;
};

/**
 * 取单个源的快讯。
 * @param {string} sourceId
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<Array<object>>}
 */
const fetchFlashBySource = (sourceId, { force = false } = {}) => {
  switch (sourceId) {
    case 'cls':
      return AKTOOLS_PROVIDER.getMarketFlashCls({ force });
    case 'em':
      return AKTOOLS_PROVIDER.getMarketFlashEm({ force });
    case 'sina':
      return AKTOOLS_PROVIDER.getMarketFlashSina({ force });
    case 'ths':
      return AKTOOLS_PROVIDER.getMarketFlashThs({ force });
    case 'futu':
      return AKTOOLS_PROVIDER.getMarketFlashFutu({ force });
    default:
      return Promise.resolve([]);
  }
};

/**
 * 市场快讯（多源合并）。
 *
 * @param {{ sources?: string[]|'all'|'important', force?: boolean }} [options]
 *   sources: 'all'（默认，5 源合并）/ 'important'（财联社·重点电报）/ 具体源 id 数组
 * @returns {Promise<{
 *   items: Array<object>,          // 已去重、按时间倒序、截断后的条目
 *   failed: Array<{source: string, sourceLabel: string, reason: string}>,
 *   removed: number,               // 被去重掉的条数
 *   total: number,                 // items.length
 *   allFailed: boolean,            // 全部源都失败（UI 进整体降级态）
 *   fetchedAt: number
 * }>}
 */
export const fetchMarketFlash = async ({ sources = 'all', force = false } = {}) => {
  const isImportantView = sources === 'important';

  // 重点电报：与 cls 同端点不同 symbol，单源直取，无需合并
  if (isImportantView) {
    const fetchedAt = Date.now();
    try {
      const items = await AKTOOLS_PROVIDER.getMarketFlashCls({ important: true, force });
      const filtered = filterBySource(items, AKTOOLS_NEWS_IMPORTANT_VIEW.source);
      return { items: filtered, failed: [], removed: 0, total: filtered.length, allFailed: false, fetchedAt };
    } catch (e) {
      const source = AKTOOLS_NEWS_IMPORTANT_VIEW.source;
      return {
        items: [],
        failed: [{ source, sourceLabel: AKTOOLS_NEWS_IMPORTANT_VIEW.label, reason: errorText(e) }],
        removed: 0,
        total: 0,
        allFailed: true,
        fetchedAt
      };
    }
  }

  const sourceIds = resolveFlashSources(sources, MARKET_FLASH_SOURCE_IDS);

  const settled = await Promise.allSettled(
    sourceIds.map(async (sourceId) => ({ sourceId, items: await fetchFlashBySource(sourceId, { force }) }))
  );

  const collected = [];
  const failed = [];
  for (let i = 0; i < settled.length; i += 1) {
    const outcome = settled[i];
    const sourceId = sourceIds[i];
    if (outcome.status === 'fulfilled') {
      collected.push(...outcome.value.items);
    } else {
      const meta = AKTOOLS_NEWS_SOURCES.find((s) => s.id === sourceId);
      failed.push({
        source: sourceId,
        sourceLabel: meta?.label || sourceId,
        reason: errorText(outcome.reason)
      });
    }
  }

  const merged = mergeMarketFlash(collected, { limit: MARKET_FLASH_LIMIT });
  return {
    items: merged.items,
    failed,
    removed: merged.removed,
    total: merged.total,
    allFailed: sourceIds.length > 0 && failed.length === sourceIds.length,
    fetchedAt: Date.now()
  };
};

/**
 * 财经早餐（stock_info_cjzc_em）。
 *
 * 上游单次返回**全部历史**（实测约 343 期），业务层裁剪到最新 limit 期后再交给 UI：
 * 一次渲染 343 条既是无谓的 DOM 开销，也没有人往回翻那么远。
 *
 * @param {{ force?: boolean, limit?: number }} [options]
 * @returns {Promise<{ items: Array<object>, total: number, fetchedAt: number }|null>}
 */
export const fetchFinanceBreakfast = async ({ force = false, limit = 50 } = {}) => {
  try {
    const all = await AKTOOLS_PROVIDER.getFinanceBreakfast({ force });
    const safeLimit = isNumber(limit) && limit > 0 ? Math.floor(limit) : 50;
    return { items: all.slice(0, safeLimit), total: all.length, fetchedAt: Date.now() };
  } catch {
    return null;
  }
};

/**
 * 财新数据通精选（stock_news_main_cx）。无时间字段，保持上游顺序。
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ items: Array<object>, total: number, fetchedAt: number }|null>}
 */
export const fetchCaixinHighlights = async ({ force = false } = {}) => {
  try {
    const items = await AKTOOLS_PROVIDER.getCaixinHighlights({ force });
    return { items, total: items.length, fetchedAt: Date.now() };
  } catch {
    return null;
  }
};

/**
 * 新闻联播文字稿（news_cctv）：按日期取单日。
 *
 * @param {string} date 'YYYY-MM-DD' 或 'YYYYMMDD'
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ items: Array<object>, date: string, total: number, fetchedAt: number }|null>}
 */
export const fetchCctvNews = async (date, { force = false } = {}) => {
  const normalized = normalizeNewsDateInput(date);
  if (!normalized) return null;
  try {
    const items = await AKTOOLS_PROVIDER.getCctvNews(normalized, { force });
    return { items, date: normalized, total: items.length, fetchedAt: Date.now() };
  } catch {
    return null;
  }
};
