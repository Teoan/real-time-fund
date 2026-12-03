/**
 * AKTools 估值 / 宏观 mappers 单元测试（2026-12 新增的 12 个映射）
 *
 * 运行：node --test app/providers/aktools/__tests__/valuation-mappers.test.js
 *
 * 覆盖：
 *   - 乐咕指数 PE/PB 月频序列（中文列名 → 领域字段、日期升序、NaN/空 → null）
 *   - PE/PB 按日期并集合并
 *   - 全A估值温度（分位是上游给的 0~1 小数，不自算）
 *   - 市场宽度（'64.46%' 字符串、缺失项为 null 而非 0）
 *   - 交易日列表（去重 + 升序）
 *   - 雪球风险指标（周期排序、百分数）
 *   - 雪球资产配置（同类累加、未知并入 other）
 *   - 宏观：国债收益率 / CPI / LPR / M2 / PMI / 中证股息率
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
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
} from '../aktools-mappers.js';

describe('mapIndexPeRows / mapIndexPbRows', () => {
  it('中文列名归一 + 按日期升序', () => {
    const rows = mapIndexPeRows([
      { 日期: '2026-12-02', 指数: 4076.09, 滚动市盈率: 12.84, 静态市盈率: 13.4, 滚动市盈率中位数: 18.02 },
      { 日期: '2026-11-02', 指数: 4000, 滚动市盈率: 12.5, 静态市盈率: 13.1 }
    ]);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].date, '2026-11-02');
    assert.equal(rows[1].date, '2026-12-02');
    assert.equal(rows[1].pe, 12.84);
    assert.equal(rows[1].peLyr, 13.4);
    assert.equal(rows[1].peMedian, 18.02);
    assert.equal(rows[1].indexClose, 4076.09);
    // 缺列 → null，不是 undefined / NaN
    assert.equal(rows[0].peMedian, null);
    assert.equal(rows[0].peEqualWeight, null);
  });

  it('非法行被丢弃，空输入返回 []', () => {
    assert.deepEqual(mapIndexPeRows(null), []);
    assert.deepEqual(mapIndexPeRows([]), []);
    assert.deepEqual(mapIndexPeRows([null, 'x', { 日期: '' }]), []);
  });

  it('PB 序列映射', () => {
    const rows = mapIndexPbRows([{ 日期: '2026-12-02', 指数: 4076.09, 市净率: 1.34, 市净率中位数: 2.01 }]);
    assert.equal(rows[0].pb, 1.34);
    assert.equal(rows[0].pbMedian, 2.01);
    assert.equal(rows[0].pbEqualWeight, null);
  });
});

describe('mergeIndexValuationRows', () => {
  it('按日期并集合并，缺失侧为 null', () => {
    const merged = mergeIndexValuationRows(
      [
        { date: '2026-11-02', indexClose: 4000, pe: 12.5, peLyr: 13.1 },
        { date: '2026-12-02', indexClose: 4076.09, pe: 12.84, peLyr: 13.4 }
      ],
      [{ date: '2026-12-02', indexClose: 4076.09, pb: 1.34, pbMedian: 2.01 }]
    );
    assert.equal(merged.length, 2);
    assert.equal(merged[0].pb, null);
    assert.equal(merged[1].pe, 12.84);
    assert.equal(merged[1].pb, 1.34);
    assert.equal(merged[1].peMedian, null);
  });

  it('两侧都空返回 []', () => {
    assert.deepEqual(mergeIndexValuationRows(null, null), []);
  });
});

describe('mapMarketTemperature', () => {
  it('取两源各自最新一行，分位原样透传', () => {
    const snap = mapMarketTemperature(
      [
        { date: '2026-11-01', middlePETTM: 30, quantileInAllHistoryMiddlePeTtm: 0.2 },
        { date: '2026-12-02', middlePETTM: 32.78, quantileInAllHistoryMiddlePeTtm: 0.31771, close: 4076.09 }
      ],
      [{ date: '2026-12-02', middlePB: 2.31, quantileInAllHistoryMiddlePB: 0.20452 }]
    );
    assert.equal(snap.date, '2026-12-02');
    assert.equal(snap.peTtm, 32.78);
    assert.equal(snap.peTtmQuantileAll, 0.31771);
    assert.equal(snap.pb, 2.31);
    assert.equal(snap.pbQuantileAll, 0.20452);
    assert.equal(snap.indexClose, 4076.09);
  });

  it('只有 PB 时也返回，PE 侧为 null', () => {
    const snap = mapMarketTemperature([], [{ date: '2026-12-02', middlePB: 2.31 }]);
    assert.equal(snap.peTtm, null);
    assert.equal(snap.pb, 2.31);
  });

  it('两源都空 → null', () => {
    assert.equal(mapMarketTemperature(null, []), null);
  });
});

describe('mapMarketBreadth', () => {
  it('item/value 字典 → 快照，活跃度百分比字符串转数字', () => {
    const snap = mapMarketBreadth([
      { item: '上涨', value: 3368 },
      { item: '下跌', value: 1690 },
      { item: '涨停', value: 91 },
      { item: '跌停', value: 16 },
      { item: '活跃度', value: '64.46%' },
      { item: '统计日期', value: '2026-12-03 15:00:00' }
    ]);
    assert.equal(snap.up, 3368);
    assert.equal(snap.down, 1690);
    assert.equal(snap.limitUp, 91);
    assert.equal(snap.limitDown, 16);
    assert.equal(snap.activity, 64.46);
    assert.equal(snap.date, '2026-12-03');
    assert.equal(snap.updatedAt, '2026-12-03 15:00:00');
    // 缺失项是 null，不能是 0（否则 UI 会显示「0 家平盘」）
    assert.equal(snap.flat, null);
  });

  it('空输入返回 null', () => {
    assert.equal(mapMarketBreadth([]), null);
    assert.equal(mapMarketBreadth(null), null);
  });
});

describe('mapTradeDates', () => {
  it('去重并升序', () => {
    const dates = mapTradeDates([
      { trade_date: '2026-12-03' },
      { trade_date: '1990-12-19' },
      { trade_date: '2026-12-03' },
      { trade_date: null }
    ]);
    assert.deepEqual(dates, ['1990-12-19', '2026-12-03']);
  });

  it('空输入返回 []', () => {
    assert.deepEqual(mapTradeDates(null), []);
  });
});

describe('mapFundRiskMetricsRows', () => {
  it('周期升序 + 百分数原样', () => {
    const rows = mapFundRiskMetricsRows([
      { 周期: '近5年', 年化波动率: 19.39, 年化夏普比率: -0.5, 最大回撤: 46.25 },
      { 周期: '近1年', 年化波动率: 16.09, 年化夏普比率: -1.14, 最大回撤: 27.31 },
      { 周期: '近3年', 年化波动率: 18, 年化夏普比率: -0.8, 最大回撤: 40 }
    ]);
    assert.deepEqual(
      rows.map((r) => r.label),
      ['近1年', '近3年', '近5年']
    );
    assert.equal(rows[0].months, 12);
    assert.equal(rows[0].volatility, 16.09);
    assert.equal(rows[0].sharpe, -1.14);
    assert.equal(rows[0].maxDrawdown, 27.31);
  });

  it('无周期列的行被丢弃', () => {
    assert.deepEqual(mapFundRiskMetricsRows([{ 年化波动率: 1 }]), []);
    assert.deepEqual(mapFundRiskMetricsRows(null), []);
  });
});

describe('mapFundAssetAllocationRows', () => {
  it('按关键字分桶并累加', () => {
    const alloc = mapFundAssetAllocationRows([
      { 资产类型: '股票', 仓位占比: 91.07 },
      { 资产类型: '债券', 仓位占比: 0.68 },
      { 资产类型: '现金', 仓位占比: 8.4 },
      { 资产类型: '其他', 仓位占比: 0.11 }
    ]);
    assert.equal(alloc.stock, 91.07);
    assert.equal(alloc.bond, 0.68);
    assert.equal(alloc.cash, 8.4);
    assert.equal(alloc.other, 0.11);
    assert.equal(alloc.items.length, 4);
  });

  it('未知类型并入 other，权重缺失的行被跳过', () => {
    const alloc = mapFundAssetAllocationRows([
      { 资产类型: '股票', 仓位占比: 50 },
      { 资产类型: '存托凭证', 仓位占比: 2 },
      { 资产类型: '债券', 仓位占比: null }
    ]);
    assert.equal(alloc.stock, 50);
    assert.equal(alloc.other, 2);
    assert.equal(alloc.bond, 0);
  });

  it('全部权重缺失 → null', () => {
    assert.equal(mapFundAssetAllocationRows([{ 资产类型: '股票', 仓位占比: null }]), null);
    assert.equal(mapFundAssetAllocationRows(null), null);
  });
});

describe('mapMacroBondRateRows', () => {
  it('取最新日期一行', () => {
    const latest = mapMacroBondRateRows([
      { 日期: '2026-12-01', 中国国债收益率10年: 1.5 },
      {
        日期: '2026-12-02',
        中国国债收益率2年: 1.1688,
        中国国债收益率5年: 1.3062,
        中国国债收益率10年: 1.5509,
        中国国债收益率30年: 2.0383,
        美国国债收益率10年: 5.07
      }
    ]);
    assert.equal(latest.date, '2026-12-02');
    assert.equal(latest.cn2y, 1.1688);
    assert.equal(latest.cn10y, 1.5509);
    assert.equal(latest.cn30y, 2.0383);
    assert.equal(latest.us10y, 5.07);
    assert.equal(latest.spread10y2y, null);
  });
});

describe('宏观月度映射', () => {
  it('CPI 取最新月份（上游最新的在前）', () => {
    const cpi = mapMacroCpiRows([
      { 月份: '2026年10月份', '全国-同比增长': 0.7, '全国-环比增长': 0.1 },
      { 月份: '2026年09月份', '全国-同比增长': 0.4 }
    ]);
    assert.equal(cpi.month, '2026-10');
    assert.equal(cpi.yoy, 0.7);
  });

  it('M2 取最新月份', () => {
    const money = mapMacroMoneySupplyRows([
      { 月份: '2026年10月份', '货币和准货币(M2)-数量(亿元)': 3590550.61, '货币和准货币(M2)-同比增长': 7.1 },
      { 月份: '2026年09月份', '货币和准货币(M2)-数量(亿元)': 3500000, '货币和准货币(M2)-同比增长': 7.0 }
    ]);
    assert.equal(money.month, '2026-10');
    assert.equal(money.m2, 3590550.61);
    assert.equal(money.m2Yoy, 7.1);
  });

  it('PMI 取最新月份', () => {
    const pmi = mapMacroPmiRows([
      { 月份: '2026年11月份', '制造业-指数': 49.4, '非制造业-指数': 49.7 },
      { 月份: '2026年10月份', '制造业-指数': 49.0, '非制造业-指数': 50.1 }
    ]);
    assert.equal(pmi.month, '2026-11');
    assert.equal(pmi.manufacturing, 49.4);
    assert.equal(pmi.nonManufacturing, 49.7);
  });

  it('LPR 取最新 TRADE_DATE 一行', () => {
    const lpr = mapMacroLprRows([
      { TRADE_DATE: '2026-11-20', LPR1Y: 3.0, LPR5Y: 3.5, RATE_1: 4.35, RATE_2: 4.9 },
      { TRADE_DATE: '2026-10-20', LPR1Y: 3.0, LPR5Y: 3.5 }
    ]);
    assert.equal(lpr.date, '2026-11-20');
    assert.equal(lpr.lpr1y, 3.0);
    assert.equal(lpr.lpr5y, 3.5);
  });

  it('空数据一律返回 null', () => {
    assert.equal(mapMacroCpiRows(null), null);
    assert.equal(mapMacroLprRows([]), null);
    assert.equal(mapMacroMoneySupplyRows(null), null);
    assert.equal(mapMacroPmiRows([{ 月份: '' }]), null);
  });
});

describe('mapIndexDividendCsindexRows', () => {
  it('取最新一行的股息率', () => {
    const latest = mapIndexDividendCsindexRows([
      { 日期: '2026-12-01', 指数中文简称: '沪深300', 市盈率1: 13.2, 股息率1: 2.9 },
      { 日期: '2026-12-02', 指数中文简称: '沪深300', 市盈率1: 13.4, 股息率1: 2.96, 股息率2: 2.64 }
    ]);
    assert.equal(latest.date, '2026-12-02');
    assert.equal(latest.name, '沪深300');
    assert.equal(latest.dividendYield1, 2.96);
    assert.equal(latest.dividendYield2, 2.64);
  });
});
