# AKTools Provider

> 通过 [AKTools](https://github.com/akfamily/aktools)（AKShare 官方 HTTP API 封装，[官方文档](https://aktools.akfamily.xyz/)）访问 [AKShare](https://akshare.akfamily.xyz/) 财经数据。

本目录实现了一个完整的、可独立测试、可注入缓存的 Provider 抽象，**不直接接入 UI / 业务数据源选择器**。当真实 AKTools 服务可访问后，将 `aktools-capabilities.js` 中的能力标记从 `false` 改为 `true` 即可启用。

## 目录结构

```
app/providers/aktools/
├── index.js                 公共入口（业务层只引用这里）
├── aktools-capabilities.js     能力矩阵
├── aktools-config.js           baseUrl / 端点 / TTL 集中管理
├── aktools-errors.js           错误模型
├── aktools-client.js           HTTP Client（sanitize + 超时 + 重试）
├── aktools-mappers.js          AKShare 字段 → Domain Model
├── aktools-provider.js         Provider 主类（含 TanStack Query 缓存）
└── __tests__/
    ├── client.test.js
    ├── mappers.test.js
    └── provider.test.js
```

## 当前状态

| 业务能力                  | 实现        | 真实 AKTools 联调                    |
| ------------------------- | ----------- | ------------------------------------ |
| searchFund                | ✅          | ❌ 待联调                            |
| getFundDetail             | ✅          | ✅ 2026-09-13                        |
| getFundLatestNav          | ✅          | ❌ 待联调                            |
| getFundNavHistory         | ✅          | ❌ 待联调                            |
| getFundHoldings           | ✅          | ❌ 待联调                            |
| getStockFundamentals      | ✅          | ✅ 2026-09（stock_value_em）         |
| getStockRoe               | ✅          | ✅ 2026-09-19（新浪财务指标）        |
| getStockHkFinancial       | ✅          | ✅ 2026-09-19（港股财务指标）        |
| getStockHkValueHistory    | ✅          | ✅ 2026-09-26（百度股市通估值历史）  |
| getStockUsFinancial       | ✅          | ✅ 2026-09-26（美股财务指标）        |
| getIndexValuationLg       | ✅          | ✅ 2026-12-03（乐咕指数 PE/PB 月频） |
| getMarketTemperature      | ✅          | ✅ 2026-12-03（全A PE/PB 分位）      |
| getMarketBreadth          | ✅          | ✅ 2026-12-03（涨跌家数/活跃度）     |
| getTradeDates             | ✅          | ✅ 2026-12-03（新浪全量交易日）      |
| getFundRiskMetrics        | ✅          | ✅ 2026-12-03（雪球风险指标）        |
| getFundAssetAllocationXq  | ✅          | ✅ 2026-12-03（雪球资产配置）        |
| getMacroSnapshot          | ✅          | ✅ 2026-12-03（国债/CPI/LPR/M2/PMI） |
| getIndexDividendCsindex   | ✅          | ✅ 2026-12-03（中证股息率）          |
| 其它（manager / rank 等） | ❌ 暂未实现 | ❌                                   |

## 估值 / 宏观数据（2026-12-03 新增 8 项）

这一批接口的共同定位：**只做展示与提示，不参与估值、盈亏、持仓计算**（唯一例外仍是 `fund_open_fund_rank_em`）。
所有方法都遵循同一降级链：能力开关关闭 → `AktoolsUnsupportedError`；上游失败 / 空数据 → 返回 `null`；
UI 侧每块独立 `useQuery`，某块为 `null` 就整块不渲染（不是显示「加载失败」）。

| 能力                     | 上游接口                                               | 落点                                 | 关键约束                                                                                                           |
| ------------------------ | ------------------------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| getIndexValuationLg      | stock_index_pe_lg + stock_index_pb_lg                  | 基金档案「概况」页（跟踪标的之下）   | **只有 6 个宽基**（上证50/沪深300/中证500/中证1000/创业板50/中证800），白名单外的 symbol 直接返回 `null`，不发请求 |
| getMarketTemperature     | stock_a_ttm_lyr + stock_a_all_pb                       | 行情页顶部「市场温度」               | 分位是上游给的 0~1 小数，映射层原样透传，不自算                                                                    |
| getMarketBreadth         | stock_market_activity_legu                             | 行情页顶部「市场温度」               | 429B / 盘中分钟级；缺失项归一为 `null` 而不是 0                                                                    |
| getTradeDates            | tool_trade_date_hist_sina                              | app/lib/tradingCalendar.js（首选源） | 8797 行 / 360KB / 只到 2026-12-31，区间外必须回退 chinese-days                                                     |
| getFundRiskMetrics       | fund_individual_analysis_xq                            | 基金档案「同业」页                   | **雪球口径**，与本地 fundMetrics.js 自算不可比较，UI 必须标注                                                      |
| getFundAssetAllocationXq | fund_individual_detail_hold_xq                         | app/api/fund.js 资产配置兜底         | 仅在 pingzhongdata 的 Data_assetAllocation 缺失时使用                                                              |
| getMacroSnapshot         | bond_zh_us_rate + macro_china_cpi/lpr/money_supply/pmi | 行情页底部「宏观利率」               | 5 源并发 + `Promise.allSettled`，任一失败只缺字段；首次约 4.6s（bond_zh_us_rate 单源 0.5~4.5s）                    |
| getIndexDividendCsindex  | stock_zh_index_value_csindex                           | 档案「指数估值」的股息率             | 只回最近 ~20 个交易日、**无 PB**，故只借股息率                                                                     |

实测（2026-12-03，本机直连实例）：

- `stock_index_pe_lg?symbol=沪深300` 200 / 261 行 / 0.6s；PB 261 行 / 0.5s。中证红利、科创50 → 404（「请输入正确的参数」）；上证红利/中证100/上证180 → 500。
- `stock_a_ttm_lyr` 264 行 / 0.56s（最新 2026-12-02：middlePETTM 32.78、quantileInAllHistoryMiddlePeTtm 0.31771）；`stock_a_all_pb` 264 行 / 0.68s。
- `stock_market_activity_legu` 12 项 / 0.2s（上涨 3368、下跌 1690、涨停 91、跌停 16、活跃度 64.46%）。
- `tool_trade_date_hist_sina` 8797 行 / 0.3s（1990-12-19 → 2026-12-31）。
- `fund_individual_analysis_xq?symbol=110022` 3 行 / 0.24s（近1年 16.09/-1.14/27.31）；`fund_individual_detail_hold_xq?symbol=110022` 4 行 / 0.23s（股票 91.07 / 债券 0.68 / 现金 8.4 / 其他 0.11）。
- `bond_zh_us_rate` 9401 行（最新 2026-12-02：中国 2Y 1.1688 / 10Y 1.5509）；`macro_china_cpi` 226 行（2026-10 同比 0.7）；`macro_china_lpr` 1578 行（2026-11-20 LPR1Y 3.0 / LPR5Y 3.5）；`macro_china_money_supply` 226 行（2026-10 M2 同比 7.1）；`macro_china_pmi` 227 行（2026-11 制造业 49.4 / 非制造业 49.7）。
- `stock_zh_index_value_csindex?symbol=000300` 20 行（股息率1 2.96 / 股息率2 2.64）。
- ⚠️ 实例对并发敏感：`-P6` 压测后 25s 内连已知可用接口都会瞬时 500，client 的 1 次重试 + 上层 `null` 降级就是为它准备的。
- 注意 `macro_china_pmi_yearly` 只到 2025-08，已改用 `macro_china_pmi`（月度、含非制造业）。

## 港股持仓穿透（getStockHkFinancial / getStockHkValueHistory）

- **getStockHkFinancial**：AKShare `stock_hk_financial_indicator_em`，取「股东权益回报率(%)」作为港股 ROE。
  东财 F10 主要财务指标不覆盖港股，故这是港股 ROE 的唯一来源。
- **getStockHkValueHistory**：AKShare `stock_hk_valuation_baidu`（百度股市通），取市盈率(TTM) / 市净率历史序列，
  用于港股 PE/PB 历史分位**与近 1/3 月区间走势**。
  业务层只传领域字段名 `pe` / `pb`，上游中文指标名在 `aktools-config.js` 的 `AKTOOLS_HK_VALUATION_INDICATORS` 中映射；
  代码补零为 5 位（`0700` → `00700`，**不加** `hk` 前缀），并固定带 `period=近五年`。
- **实测（2026-09-26）**：financial 200 / ~0.7KB / ~0.15s；valuation_baidu 200 / ~17~45KB，数据到当日。

### 数据源变更：eniu → baidu（2026-09-26）

原先用 `stock_hk_indicator_eniu`（亿牛网），但亿牛网已下线港股个股页（`eniu.com/gu/hk00700` 返回「未收录此股票」），
AKShare 只能返回存档数据 —— 实测 00700 / 09988 / 00939 / 03690 的 PE、PB 序列**最后日期均为 2022-07-13**。

这意味着「近 5 年分位」实际是拿 **2021-09 ~ 2022-07** 的区间与**今天的值**比较，存在系统性偏差。
改用 `stock_hk_valuation_baidu` 后数据到当日（实测末点即当天），分位口径恢复正常，
同时其尾部数据直接用于区间走势，无需二次请求。

⚠️ 指标名必须精确：`市盈率` → 500，只有 `市盈率(TTM)` 可用；`市销率` → 500（故港股无 `psPercentile`）。

### 缓存

序列经 `aktools-daily-cache.js` 做**天级缓存**（键 `aktools:hkValueHistory:{symbol}:{pe|pb}`），
只写入近 5 年窗口（约 914 行/指标）。切换到 baidu 后 `HK_CACHE_VERSION` 已从 1 提升到 2，
使旧的 eniu 陈旧缓存自动失效（否则会继续用 4 年前的区间算分位）。

**存储后端**：模块本身只依赖一个可注入的适配器（`bindAktoolsCacheStorage`），默认读写 `localStorage`
（保证纯 node 单测）。应用启动时 `aktoolsStorageBind.js` 注入 `storageStore`，而 `aktools:` 前缀已登记为
异步键（见 `app/lib/storageAsyncKeys.js`），因此这些缓存实际落在 IndexedDB 的 `kv` 仓库，
不再占用 localStorage 的 ~5MB 配额。缓存是纯可重建数据，水合前读到空值只会多一次网络请求。

## 估值区间走势（近 1 月 ~ 成立来）

`app/lib/valuationHistory.js` 把当前时点的评分流程在区间内的每个日期上重放，得到评分走势与区间统计。
区间档位与「业绩走势」一致：**近 1 月 / 近 3 月 / 近 6 月 / 近 1 年 / 近 3 年 / 成立来**。

- **A 股**：复用 `stock_value_em` 的近端估值点。分位窗口缓存新增 `recent` 字段
  （**带日期**的 {pe,pb,ps} 序列）——原有的 `values` 数组刻意不带日期且按指标过滤，
  无法按日对齐，故必须单独保留。
- **港股**：直接复用上面的 baidu 序列（`period=近五年`，约 913 点，同时满足分位窗口与 5 年走势）。
- **美股**：无可用估值历史源，不参与区间走势（UI 会提示）。

### 体积控制（`recent` 序列）

区间扩展到 5 年后需要覆盖整个分位窗口（A 股约 1210 行）。按日频整段落盘约 67KB/只，
因此 `buildTrendSeries` 做两级压缩：

1. **抽稀**：近端 130 行保留日频（近 1~6 月精度不受影响），远端按需抽稀，总点数封顶 320。
2. **降精度**：`roundMetric` 把 PE/PB/PS 保留 4 位小数。
   `stock_value_em` 返回全精度浮点（`18.98901221999999`），JSON 里每个数要占 12+ 字符，
   而 4 位小数对分位排序毫无影响 —— 仅此一项就把分位数值数组 + 走势序列的体积砍掉约三分之一。

效果：约 **45KB/只**（与扩展前基本持平，但走势覆盖从 3 个月提升到 5 年）。
缓存按 `symbol` 索引，多只基金持有同一只股票只存一份。

### 已知近似

区间内各日期的分位统一使用「当前时点的近 5 年分布」作为参照，而非每个历史日各自回看的窗口。
区间越短影响越小（1~3 个月该窗口仅平移约 1~5%）；区间越长，其含义越偏向
「该历史估值在**当前 5 年分布**中的位置」——好处是全区间用同一把尺子、各点可比，
代价是早期点位带入后验信息。

「成立来」取「全部可用数据（最多近 5 年）」，**不是基金成立日**：本模块用的是持仓股票的估值历史，
不是基金自身净值。A 股虽可取到 8.5 年（2018 起），但港股百度只到 5 年，
且超过 5 年的点位无法与「当前 5 年分布」同尺度比较。UI 会显示实际覆盖区间并给出上限提示。

长区间下的分位计算用 `createRanker`（先排序参照分布、再二分求秩）代替逐点线性扫描，
把每个点位的复杂度从 O(n) 降到 O(log n)：实测近 3 年 / 成立来（约 650~1030 个点）单次计算 3~6ms。

## 美股持仓穿透（getStockUsFinancial）

- **数据源**：AKShare `stock_financial_us_analysis_indicator_em`（东财美股财务指标），取最新报告期一行：
  `ROE_AVG` → `roe`、`PARENT_HOLDER_NETPROFIT_YOY` → `epsGrowth`、`OPERATE_INCOME_YOY` → `revenueGrowth`、
  `GROSS_PROFIT_RATIO` → `grossMargin`（仅备用，跨行业不可比，不参与打分）。
- **定位**：东财 push2 不提供美股 ROE，且其 `f185`（净利润同比）对美股恒为 `0.0`（缺失哨兵值），
  因此本接口是美股 ROE 与成长性指标的唯一来源。业务层 `app/api/fund.js` 的 `fetchStockUsFinancial`
  合并到 push2 拿到的 PE/PB/PS 上。
- **实测（2026-09-26）**：HTTP 200 / 单只 7~38KB / ~0.5s。⚠️ 该接口**只接受 `symbol`**，
  附加 `indicator` / `period` 会返回 500。
- 数据量小、耗时短，因此只走 TanStack 24h 缓存，**不做** localStorage 天级缓存
  （与港股估值序列需按天缓存的情况不同）。

### 美股估值倍数走东财 push2（非 AKTools）

美股当前 PE/PB/PS/股息率由东财 `push2delay` 提供，业务层在 `normalizeSecid` 中解析 secid：

- `105.` = 纳斯达克、`106.` = 纽交所。解析时先用 `105.`，失败后用 `usSecidFallback` 回退 `106.`
  （实测 `105.JPM` / `105.V` / `105.XOM` 无数据，`106.*` 正常）。
- 带点/带横线代码在东财口径中写作下划线：`BRK.B` → `106.BRK_B`
  （`106.BRK.B` 无数据；此前代码截断成 `105.BRK`，必然失败）。
- 美股 `f185` 归一为 `null`（缺失哨兵值），`f126` 为 `"-"` 时同样归一为 `null`。

### ⚠️ 已知限制：不存在可用的美股估值历史源

2026-09-26 实测结论（区分「404 = 接口未暴露」与「500 = 接口存在但上游报错」）：

| 接口                                                                                                                                         | 结果                                |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `stock_financial_us_analysis_indicator_em`                                                                                                   | ✅ 200                              |
| `stock_us_daily`                                                                                                                             | ✅ 200，但仅 OHLCV 价格，无估值比率 |
| `index_us_stock_sina`                                                                                                                        | ✅ 200（美股指数）                  |
| `stock_us_spot_em` / `stock_us_famous_spot_em` / `stock_us_hist` / `stock_us_hist_min_em`                                                    | ❌ 500                              |
| `stock_us_valuation_baidu`（市盈率(TTM)/市净率/市销率/市盈率(静)/总市值 × 近一年/近五年）                                                    | ❌ 500                              |
| `stock_financial_us_report_em` / `stock_individual_basic_info_us_xq`                                                                         | ❌ 500                              |
| `stock_us_min` / `stock_us_fund_flow_em` / `stock_us_zh_index_daily` / `stock_us_profile` / `stock_us_fundamental` / `stock_us_indicator_lg` | ❌ 404（未暴露）                    |

⇒ 美股**无法计算 PE/PB/PS 历史分位**。业务层的处置：
`app/lib/valuationRules.js` 的 `US_STOCK` 规则给 PE/PB/PS 标记 `absolute: true`，
在分位缺失时回退到 `valuationEngine.js` 的绝对阈值评分（`peToScore` / `pbToScore` / `psToScore`）；
若将来出现可用历史源，分位会自动优先生效（`absolute` 仅在分位为 null 时兜底）。

未采用「价格 × EPS 反推估值历史」：美股拆股频繁，且回购使部分公司股东权益为负
（实测 AAPL `ROE_AVG` 171%、NVDA 101%），反推结果失真风险高。

## stock_value_em 全量调用降本

`stock_value_em` 单只返回 **~2117 行 / ~708KB**，且上游只接受 `symbol`（加 `start_date`/`limit` 等一律 500），
无法服务端裁剪。项目原先把它当作两个接口使用，导致同一只股票被完整拉取两次：

| 消费者                 | 需要的部分       | 原缓存                                 |
| ---------------------- | ---------------- | -------------------------------------- |
| `getStockFundamentals` | 最新 1 行        | 内存 + localStorage 天级（只存最新行） |
| `getStockValueHistory` | 全序列（算分位） | 仅内存 → 每次刷新重放全量              |

现在改为三层：

1. **Provider 共用一份原始行**：两个方法都走同一个缓存条目（key `aktools:stockValueEm:{symbol}`），各自只做映射。
   该条目内存 TTL 仅 10 分钟（`STOCK_VALUE_ROWS_CACHE_TTL`）—— ~708KB/只长期驻留不划算，
   而两个消费者在同一次估值流程内先后调用，10 分钟绰绰有余。
2. **业务层天级缓存「分位窗口」**：`aktools:stockValueWindow:{symbol}` 只存近 5 年窗口的各指标数值数组 + 窗口最后一行
   （`buildStockValueWindow`），刷新时不再重放全量；A 股预取同时改用 `asyncPool(4)` 并发。
3. **Provider 默认缓存不再是 no-op**：`createAktoolsProvider` 现在默认按实例注入内存缓存
   （in-flight 去重 + TTL 取 `staleTime` + 32 条上限）。此前 `defaultAktoolsProvider` 完全没有缓存、
   而 `createAktoolsProviderForApp` 从未被调用，等于所有 AKTools 请求都不缓存。

效果（10 只 A 股持仓）：当天首次打开 **20 次 → 10 次**（≈14MB → ≈7MB），之后每次刷新 **10 次 → 0 次**。

## 单股 ROE 兜底（getStockRoe）

- **数据源**：AKShare `stock_financial_analysis_indicator`（新浪财经-财务指标），取最近一期报告的「加权净资产收益率(%)」。
- **定位**：业务层 `app/api/fund.js` 中 ROE 以「东方财富 F10（JSONP 直连）主源 → AKTools 兜底」的顺序获取，仅当 F10 不可用时才调用本方法。
- **实测（2026-09-19）**：HTTP 200 / 约 30KB（`start_year` 限制近两年报告期）/ 约 2.4s。
  东财口径的 `stock_financial_analysis_indicator_em` 在同一实例返回 500，未采用；`stock_financial_abstract`、`stock_zh_dupont_comparison_em` 亦可用但字段口径不如前者直接。

⚠️ 单元测试通过 mock fetch 校验映射逻辑，不依赖真实服务；
真实可用性以各接口的联调记录为准。

## 配置环境变量

```
NEXT_PUBLIC_AKTOOLS_BASE_URL=https://your-aktools-host/api/public
```

未设置（或为空串）时使用 `http://100.68.218.28:18081/api/public`（自建 AKTools 实例默认值）。
结尾斜杠会被自动去掉。

各部署形态的取值方式：

| 部署方式                  | 设置位置                                                    | 生效时机                               |
| ------------------------- | ----------------------------------------------------------- | -------------------------------------- |
| 本地开发                  | `.env.local`                                                | 启动 dev server 时                     |
| Docker                    | `docker-compose.yml` 的 `environment`（或 `docker run -e`） | **容器启动时**，改地址无需重新构建镜像 |
| GitHub Pages              | 仓库 secret `NEXT_PUBLIC_AKTOOLS_BASE_URL`                  | 构建时                                 |
| Vercel / Cloudflare Pages | 平台环境变量                                                | 构建时                                 |

### ⚠️ 读取方式必须用「静态成员访问」

`aktools-config.js` 里必须写成 `process.env.NEXT_PUBLIC_AKTOOLS_BASE_URL`：

```js
// ✅ Next/webpack 会在构建时把它内联成字符串常量
const ENV_AKTOOLS_BASE_URL = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_AKTOOLS_BASE_URL : '';

// ❌ 可选链 / 动态取值不会被内联，运行时查不到值，只能永远回落默认地址
const bad = process?.env?.NEXT_PUBLIC_AKTOOLS_BASE_URL;
const alsoBad = process.env['NEXT_PUBLIC_AKTOOLS_BASE_URL'];
```

（历史上这里曾用可选链写法，导致该变量在构建产物里始终取不到值、配置了也不生效。）

Docker 构建阶段该变量是占位符 `__NEXT_PUBLIC_AKTOOLS_BASE_URL__`（由 Dockerfile 的 `ARG`/`ENV` 提供），
Next 把它内联进产物；运行阶段 `entrypoint.sh` 再用真实环境变量替换，
**因此改地址不需要重新构建镜像**（`docker compose up -d` 重建容器即可）。

未传该变量时替换结果为空串，前端会回落默认地址 —— 这是刻意的：
若让 baseUrl 变成空串，所有请求会退化成相对路径（打到 nginx 自己的 404）。

### 运行时覆盖（设置页）

除构建期环境变量外，**设置页**（设置 → 数据源 · AKTools → AKTools 服务地址）可运行时覆盖 baseUrl。

优先级：**设置页非空合法 `http(s)://` 地址 > 构建期 `NEXT_PUBLIC_AKTOOLS_BASE_URL` > `AKTOOLS_DEFAULT_BASE_URL`**。

实现要点：

- `app/stores/settingsStore.js` 新增 `aktoolsBaseUrl`（空串 = 用默认），随 `customSettings` 持久化并自动参与云端同步。
- 覆盖在 **client 层**逐调用解析（`aktools-client.js` 的 `resolveEffectiveBaseUrl`），不重建 provider 单例：
  设置页改完保存后下一次请求立即生效。
- resolver 由 `app/providers/aktools/index.js`（业务侧 barrel）在模块加载时注入，
  读取 `useSettingsStore.getState().aktoolsBaseUrl`；测试直接 import 内部文件时 resolver 为 null，行为不变。
- 校验：非 `http(s)://` 开头的输入（含空白、`ftp://`、`javascript:` 等）一律忽略并回落默认，
  避免非法值把请求打成相对路径或执行非 HTTP 协议。
- **切换地址后必须清缓存**，且要清三层 —— 只清 TanStack 是不够的：

  | 层                     | 载体                                                                                                                                        | 残留后果                                                                                    | 清理方式                              |
  | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------- |
  | provider 实例内存缓存  | `createMemoryCache` 的进程内 Map                                                                                                            | 旧地址数据按 `staleTime` 继续命中，最长 24h（`getStockFundamentals` 的 TTL = `ONE_DAY_MS`） | `defaultAktoolsProvider.clearCache()` |
  | TanStack Query         | 业务侧键 `stockFundamentals` / `stockRoe` / `stockUsFinancial`（`qk.aktools*` 那批只在从未被调用的 `createAktoolsProviderForApp` 路径生效） | 同上，取决于 staleTime                                                                      | `removeQueries({ queryKey })`         |
  | 天级 localStorage 缓存 | `aktools:stockFundamentals:*` / `aktools:hkValueHistory:*` / `aktools:stockValueWindow:*`                                                   | `readEntry` 只按 24h 判有效期、不记录来源地址，旧数据继续被返回                             | `clearAllAktoolsCache()`              |

  三层由 `app/providers/aktools/index.js` 的 `resetAktoolsCaches()` 统一清理，业务侧只需调用它
  （`app/page.jsx` 的 `saveSettings` 在地址变化时调用）。任一层清理失败都不会抛出，不影响保存流程。

> 空串重置：把输入框清空（或点「恢复默认」）即回落构建期环境变量默认地址。

## 运行测试

```
node --test app/providers/aktools/__tests__/*.test.js
```

注：Node 25 下 `node --test <目录>` 会把目录当作模块解析并报 `MODULE_NOT_FOUND`，
需显式传文件或以 glob 展开。

## 设计原则

1. **Provider 不在业务层写 URL**：业务层只 `import { defaultAktoolsProvider } from '@/app/providers/aktools'`；构建期 baseUrl 在 `aktools-config.js`，运行期覆盖（设置页 `settingsStore.aktoolsBaseUrl`）由 `aktools-client.js` 逐调用解析。
2. **AKShare 字段不得泄漏**：所有 AKShare 中文列名（如 `单位净值`）必须经过 `aktools-mappers.js` 转换，业务层只看到 `unitNav`。
3. **错误归一化**：UI 层不会直接收到 `fetch` 或 `JSON.parse` 异常，只会收到 `AktoolsError` 家族。
4. **不绑定 UI**：本目录故意**不修改** `app/api/fund.js`、`FundDataSourceSelector.jsx`、`page.jsx`。是否接入数据源切换 UI 由后续 PR 决定。

## 接入 UI 的最小后续步骤

```js
// 1) 在 fetchFundValuationBySource 中加入 source=5 路由（暂不推荐，先做 fallback）
// 2) ✅ 已完成：settingsStore 中的 AKTools 启用开关（aktoolsStockFundamentalsEnabled）
//    与 baseUrl 配置项（aktoolsBaseUrl，设置页「数据源 · AKTools」可改，见上「运行时覆盖」）
// 3) 在 FundDataSourceSelector.jsx 中展示健康状态（healthCheck 结果）
// 4) 用 aktools-capabilities 中真实联调结果更新能力矩阵
```
