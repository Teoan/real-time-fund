/**
 * 指数估值分位（A1）纯函数单元测试
 *
 * 运行：node --test app/lib/__tests__/indexValuation.test.js
 *
 * 覆盖：
 *   - 「跟踪标的」文案 → 乐咕白名单（别名、括号代码、修饰后缀、非白名单）
 *   - 乐咕名 → 中证指数代码（补股息率用）
 *   - 分位计算（全历史 / 近 5 年窗口 / 样本不足 / 全空）
 *   - 分位档位文案
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  INDEX_VALUATION_MIN_SAMPLE,
  INDEX_VALUATION_WINDOW_MONTHS,
  computeIndexValuation,
  describePercentile,
  resolveCsindexCode,
  resolveLgIndexSymbol
} from '../indexValuation.js';

/** 造 n 个月的月频序列：pe 从 start 线性升到 end，pb 固定 */
const buildSeries = (n, start, end, pb = 1.5) => {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const ratio = n === 1 ? 0 : i / (n - 1);
    rows.push({
      date: `20${String(10 + Math.floor(i / 12)).padStart(2, '0')}-${String((i % 12) + 1).padStart(2, '0')}-01`,
      indexClose: 1000 + i,
      pe: start + (end - start) * ratio,
      peLyr: start + (end - start) * ratio + 1,
      peMedian: 15,
      peEqualWeight: 20,
      pb,
      pbMedian: 2,
      pbEqualWeight: 2.5
    });
  }
  return rows;
};

describe('resolveLgIndexSymbol', () => {
  it('常见跟踪标的写法都能归一到白名单', () => {
    assert.equal(resolveLgIndexSymbol('沪深300指数'), '沪深300');
    assert.equal(resolveLgIndexSymbol('中证500指数(000905)'), '中证500');
    assert.equal(resolveLgIndexSymbol('创业板50指数(399673)'), '创业板50');
    assert.equal(resolveLgIndexSymbol('中证 800 指数（000906）'), '中证800');
    assert.equal(resolveLgIndexSymbol('中证1000指数'), '中证1000');
    assert.equal(resolveLgIndexSymbol('上证50指数'), '上证50');
  });

  it('非白名单指数返回 null（UI 必须整块隐藏，而不是显示「暂未开放」）', () => {
    assert.equal(resolveLgIndexSymbol('中证红利指数'), null);
    assert.equal(resolveLgIndexSymbol('中证500低波动指数'), null);
    assert.equal(resolveLgIndexSymbol('科创50指数'), null);
    assert.equal(resolveLgIndexSymbol('国证半导体芯片指数'), null);
  });

  it('空值/非字符串返回 null', () => {
    assert.equal(resolveLgIndexSymbol(null), null);
    assert.equal(resolveLgIndexSymbol(''), null);
    assert.equal(resolveLgIndexSymbol('   '), null);
    assert.equal(resolveLgIndexSymbol(123), null);
  });
});

describe('resolveCsindexCode', () => {
  it('登记过的宽基 → 中证代码', () => {
    assert.equal(resolveCsindexCode('沪深300'), '000300');
    assert.equal(resolveCsindexCode('上证50'), '000016');
    assert.equal(resolveCsindexCode('创业板50'), '399673');
  });

  it('未登记返回 null', () => {
    assert.equal(resolveCsindexCode('不存在'), null);
    assert.equal(resolveCsindexCode(null), null);
  });
});

describe('computeIndexValuation', () => {
  it('上升序列：最新值处于历史最高位，全历史分位接近 100%', () => {
    const result = computeIndexValuation(buildSeries(120, 8, 20));
    assert.equal(result.sampleCount, 120);
    assert.equal(result.windowMonths, INDEX_VALUATION_WINDOW_MONTHS);
    assert.equal(result.windowSampleCount, INDEX_VALUATION_WINDOW_MONTHS);
    assert.equal(result.pe, 20);
    assert.ok(result.pePercentileAll > 95, `期望接近 100，实际 ${result.pePercentileAll}`);
    assert.ok(result.pePercentile5y > 90);
    assert.equal(result.pb, 1.5);
    assert.equal(result.date, '2019-12-01');
  });

  it('样本少于 minSample 时不给分位，但当前值照常返回', () => {
    const result = computeIndexValuation(buildSeries(5, 10, 12));
    assert.equal(result.sampleCount, 5);
    assert.equal(result.pePercentileAll, null);
    assert.equal(result.pePercentile5y, null);
    assert.ok(result.pe > 0);
    assert.ok(INDEX_VALUATION_MIN_SAMPLE >= 12);
  });

  it('自定义窗口：windowMonths 生效', () => {
    const result = computeIndexValuation(buildSeries(120, 8, 20), { windowMonths: 24 });
    assert.equal(result.windowMonths, 24);
    assert.equal(result.windowSampleCount, 24);
  });

  it('PE 与 PB 全无有效值 → null（不要返回空壳对象）', () => {
    const rows = buildSeries(30, 10, 12).map((row) => ({ ...row, pe: null, peLyr: null, pb: null }));
    assert.equal(computeIndexValuation(rows), null);
  });

  it('空输入/非数组 → null', () => {
    assert.equal(computeIndexValuation(null), null);
    assert.equal(computeIndexValuation([]), null);
    assert.equal(computeIndexValuation([null, { date: '' }]), null);
  });
});

describe('describePercentile', () => {
  it('档位边界', () => {
    assert.equal(describePercentile(0), '低估');
    assert.equal(describePercentile(20), '低估');
    assert.equal(describePercentile(21), '偏低');
    assert.equal(describePercentile(40), '偏低');
    assert.equal(describePercentile(41), '正常');
    assert.equal(describePercentile(60), '正常');
    assert.equal(describePercentile(61), '偏高');
    assert.equal(describePercentile(80), '偏高');
    assert.equal(describePercentile(81), '高估');
  });

  it('非数值返回 null', () => {
    assert.equal(describePercentile(null), null);
    assert.equal(describePercentile(undefined), null);
    assert.equal(describePercentile(NaN), null);
  });
});
