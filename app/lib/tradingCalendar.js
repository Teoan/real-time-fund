/**
 * A股交易日历：优先使用 AKTools 全量交易日集合（新浪 tool_trade_date_hist_sina），
 * 缺失/失败时回退 chinese-days 节假日数据。
 *
 * 为什么换源（2026-12-03）：
 *   - chinese-days 只给「法定节假日」，A股还有临时休市（如极端天气、纪念日）与调休差异；
 *   - 该数据来自 jsDelivr CDN，构建在国内 CDN 抖动时整年日历都拿不到，只能退化成「只排除周末」，
 *     直接影响「延迟确认天数」「收益补录」等计算；
 *   - AKTools 的交易日列表是**权威全量**（1990-12-19 起 8797 行、360KB、一次拉取即可覆盖全部年份）。
 *
 * 兼容性：
 *   - 对外 API（hasHolidayData / loadHolidaysForYear / isTradingDay / getPrevTradingDay /
 *     countTradingDaysBetween）签名与同步特性**完全不变**，调用方无需改动；
 *   - AKTools 数据通过 setTradeDateProvider 注入（barrel 里注入，避免 lib 依赖 provider 造成
 *     node 单测无法解析 '@/' 别名）；未注入时行为与改动前完全一致。
 *   - AKTools 只到 2026-12-31，区间外的日期自动回退 chinese-days（见 isTradingDay）。
 */

const CDN_BASE = 'https://cdn.jsdelivr.net/npm/chinese-days@1/dist/years';
const yearCache = new Map(); // year -> Set<dateStr> (holidays)，只在**加载成功**后写入
const yearInFlight = new Map(); // year -> Promise，避免并发重复请求
const yearRetryAfter = new Map(); // year -> 毫秒时间戳，失败后的退避截止时间
const RETRY_BACKOFF_MS = 60 * 1000;

// ===== AKTools 全量交易日（首选源）=====
/** 由 app/providers/aktools/index.js 注入：() => Promise<{dates: string[]}|null> */
let tradeDateProvider = null;
/** 已加载的交易日集合（YYYY-MM-DD） */
let aktoolsTradeDates = null;
/** 已加载区间的首尾日期，用于判断某日期是否落在权威区间内 */
let aktoolsRange = null;
let aktoolsInFlight = null;
let aktoolsRetryAt = 0;
const AKTOOLS_RETRY_BACKOFF_MS = 5 * 60 * 1000;

/**
 * 注入 AKTools 交易日取数函数（在 provider barrel 里调用一次）。
 * 传 null 可解除注入（单测用）。
 * @param {null | (() => Promise<{dates: string[]}|null>)} fn
 */
export function setTradeDateProvider(fn) {
  tradeDateProvider = typeof fn === 'function' ? fn : null;
}

/** AKTools 交易日是否已就绪（就绪后 isTradingDay 完全不再依赖 CDN 节假日） */
export function hasAktoolsTradeDates() {
  return aktoolsTradeDates !== null;
}

/**
 * 加载 AKTools 全量交易日（幂等、带退避）。
 *
 * 失败时**不写缓存**，5 分钟后才允许重试（与节假日加载同样的教训：
 * 早期把失败结果写成空集合，导致此后整天都按错的日历计算且无法自愈）。
 *
 * @param {{ silent?: boolean }} [options] - silent 用于后台预热，不打印告警
 * @returns {Promise<Set<string>|null>}
 */
export async function loadAktoolsTradeDates(options = {}) {
  if (!tradeDateProvider) return null;
  if (aktoolsTradeDates) return aktoolsTradeDates;
  if (aktoolsInFlight) return aktoolsInFlight;
  if (Date.now() < aktoolsRetryAt) return null;

  const task = (async () => {
    try {
      const data = await tradeDateProvider();
      const dates = Array.isArray(data?.dates) ? data.dates : [];
      const set = new Set(dates.filter((d) => typeof d === 'string' && d.length >= 10));
      if (set.size === 0) throw new Error('交易日列表为空');
      const sorted = [...set].sort();
      aktoolsTradeDates = set;
      aktoolsRange = { first: sorted[0], last: sorted[sorted.length - 1] };
      aktoolsRetryAt = 0;
      return set;
    } catch (e) {
      if (!options.silent) {
        console.warn(
          `[tradingCalendar] AKTools 交易日加载失败（${AKTOOLS_RETRY_BACKOFF_MS / 1000}s 后重试，期间回退 chinese-days）:`,
          e
        );
      }
      aktoolsRetryAt = Date.now() + AKTOOLS_RETRY_BACKOFF_MS;
      return null;
    } finally {
      aktoolsInFlight = null;
    }
  })();

  aktoolsInFlight = task;
  return task;
}

/** 后台预热（不 await、不抛错）：只在首次 isTradingDay 调用时触发一次 */
function primeAktoolsTradeDates() {
  if (!tradeDateProvider || aktoolsTradeDates || aktoolsInFlight) return;
  if (Date.now() < aktoolsRetryAt) return;
  loadAktoolsTradeDates({ silent: true }).catch(() => {});
}

/**
 * 该年份的节假日数据是否已成功加载。
 *
 * 只有加载成功才会返回 true；`isTradingDay` 在未加载的年份会退化成「只排除周末」，
 * 调用方（延迟确认天数、收益补录）可以用这个函数判断结果是否可信。
 * @param {number} year
 * @returns {boolean}
 */
export function hasHolidayData(year) {
  return yearCache.has(year);
}

/**
 * 加载某年的节假日数据。
 *
 * 失败时**不写入缓存**（早期实现写了一个空集合，导致此后整年都按「每个工作日都是交易日」
 * 计算，且再也修不回来），改为 60 秒退避后允许重试；返回值在失败时为 null。
 * @param {number} year
 * @returns {Promise<Set<string>|null>} 节假日日期集合，格式 YYYY-MM-DD；加载失败返回 null
 */
export async function loadHolidaysForYear(year) {
  if (yearCache.has(year)) {
    return yearCache.get(year);
  }
  const inFlight = yearInFlight.get(year);
  if (inFlight) return inFlight;

  const retryAt = yearRetryAfter.get(year);
  if (retryAt && Date.now() < retryAt) return null;

  const task = (async () => {
    try {
      const res = await fetch(`${CDN_BASE}/${year}.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const holidays = new Set(Object.keys(data?.holidays ?? {}));
      // 空集合不等于「今年没有节假日」：正常年份至少春节/国庆若干天，视为异常响应，不落缓存
      if (holidays.size === 0) throw new Error('节假日数据为空');
      yearCache.set(year, holidays);
      yearRetryAfter.delete(year);
      return holidays;
    } catch (e) {
      console.warn(`[tradingCalendar] 加载 ${year} 年节假日失败（${RETRY_BACKOFF_MS / 1000}s 后重试）:`, e);
      yearRetryAfter.set(year, Date.now() + RETRY_BACKOFF_MS);
      return null;
    } finally {
      yearInFlight.delete(year);
    }
  })();

  yearInFlight.set(year, task);
  return task;
}

/**
 * 加载多个年份的节假日数据
 * @param {number[]} years
 */
export async function loadHolidaysForYears(years) {
  await Promise.all([...new Set(years)].map(loadHolidaysForYear));
}

/**
 * 判断某日期是否为 A股交易日
 *
 * 数据源优先级：AKTools 全量交易日（区间内，权威）→ chinese-days 节假日。
 * 注意：两者都不可用时退化为「只排除周末」——结果可能把节假日误判为交易日。
 * 需要区分「确定」与「退化」时，配 `hasAktoolsTradeDates()` / `hasHolidayData(year)` 使用。
 * @param {dayjs.Dayjs} date - dayjs 对象
 * @param {Map<number, Set<string>>} [cache] - 可选，已加载的年份缓存，默认使用内部 yearCache
 * @returns {boolean}
 */
export function isTradingDay(date, cache = yearCache) {
  const dayOfWeek = date.day(); // 0=周日, 6=周六
  if (dayOfWeek === 0 || dayOfWeek === 6) return false;

  const dateStr = date.format('YYYY-MM-DD');

  // ① AKTools 全量交易日（权威）：只在该日期落在已加载区间内才采信，
  //    区间外（如 2027 年 AKShare 尚未更新）继续走下面的 chinese-days 兜底。
  if (aktoolsTradeDates && aktoolsRange) {
    if (dateStr >= aktoolsRange.first && dateStr <= aktoolsRange.last) {
      return aktoolsTradeDates.has(dateStr);
    }
  } else {
    // 首次调用时后台预热，不阻塞当前这几次同步判断
    primeAktoolsTradeDates();
  }

  // ② chinese-days 节假日兜底（未加载该年数据时，仅排除周末）
  const year = date.year();
  const holidays = cache.get(year);
  if (!holidays) return true;
  return !holidays.has(dateStr);
}

/**
 * 返回 date 当天或之前最近的一个 A 股交易日（dayjs 对象）。
 * 如果 date 自身是交易日则返回自身。最多向前回溯 30 天。
 * @param {dayjs.Dayjs} date - dayjs 对象
 * @returns {dayjs.Dayjs | null} 最近的交易日，找不到时返回 null
 */
export function getPrevTradingDay(date) {
  let d = date.startOf('day');
  let attempts = 30;
  while (attempts-- > 0) {
    if (isTradingDay(d)) return d;
    d = d.subtract(1, 'day');
  }
  return null;
}

/**
 * 计算 startDateStr 与 endDateStr 之间有多少个 A 股交易日
 * （不含 start 当天，含 end 当天；若 start >= end 返回 0）。
 * @param {string} startDateStr - 起始日期 YYYY-MM-DD
 * @param {string} endDateStr   - 结束日期 YYYY-MM-DD
 * @param {function} toDayjs    - 将日期字符串转为 dayjs 对象的函数
 * @returns {number} 交易日天数
 */
export function countTradingDaysBetween(startDateStr, endDateStr, toDayjs) {
  const start = toDayjs(startDateStr).startOf('day');
  const end = toDayjs(endDateStr).startOf('day');
  const totalDays = end.diff(start, 'day');
  if (totalDays <= 0) return 0;
  let count = 0;
  let d = start.add(1, 'day');
  // 安全上限：最多遍历 400 天（覆盖极端跨年长假场景）
  const limit = Math.min(totalDays, 400);
  for (let i = 0; i < limit; i++) {
    if (isTradingDay(d)) count++;
    d = d.add(1, 'day');
  }
  return count;
}
