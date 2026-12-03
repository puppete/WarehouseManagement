import test from 'node:test';
import assert from 'node:assert/strict';
// Node 24 strips the erasable TypeScript annotations without rewriting the source.
import { parseCSV, validInteger, readCsvFile } from '../components/warehouse-csv.ts';

test('CSV preserves codes, quoted commas, embedded newlines, escaped quotes and empty final cells', () => {
  assert.deepEqual(parseCSV('\ufeff商家编码,商品名称,条码\r\n000123,"棉感,短袖",\r\n000124,"两行\n名称含""引号""",\r\n'), [
    ['商家编码', '商品名称', '条码'],
    ['000123', '棉感,短袖', ''],
    ['000124', '两行\n名称含"引号"', ''],
  ]);
  for (const text of ['编码,名称\n01,"未闭合', '编码,名称\n01,"结束"后缀', '编码,名称\n01,非法"引号']) {
    assert.throws(() => parseCSV(text));
  }
});

test('quantity parser rejects blanks, negatives, fractional values and exponent shorthand', () => {
  for (const value of ['', '   ', '-1', '1.5', '1e3', 'NaN', 'Infinity', '100000000000000000000']) {
    assert.equal(validInteger(value), false, value);
  }
  assert.equal(validInteger('0'), true);
  assert.equal(validInteger('0', 1), false);
  assert.equal(validInteger(' 12 ', 1), true);
  assert.equal(validInteger('0012', 1), true);
});

test('CSV uploads decode UTF-8 and GB18030 while rejecting files over the size limit', async () => {
  const expected = '商家编码,商品名称\n0001,衬衫\n';
  assert.equal(await readCsvFile(new File([expected], 'utf8.csv')), expected);
  const bytes = new Uint8Array([201, 204, 188, 210, 177, 224, 194, 235, 44, 201, 204, 198, 183, 195, 251, 179, 198, 10, 48, 48, 48, 49, 44, 179, 196, 201, 192, 10]);
  assert.equal(await readCsvFile(new File([bytes], 'gb.csv')), expected);
  await assert.rejects(readCsvFile(new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'large.csv')), /5 MB/);
});
