import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

// Report Đề 21, UC08 / CN 5.1 – 5.4: statistics by period, area, sex and age; aggregate only (BR-12).
function load(today = '2026-12-13') {
  const dom = new JSDOM('<body></body>', { runScripts: 'outside-only' }), w = dom.window;
  w.CitizenRepository = { today: () => today };
  w.PortalReference = { provinces: [], provinceName: () => '' };
  w.eval(fs.readFileSync('portal-statistics.js', 'utf8'));
  const S = w.PortalStatistics, plain = v => JSON.parse(JSON.stringify(v));
  return { periods: (...a) => plain(S.periods(...a)), periodReport: (...a) => plain(S.periodReport(...a)), periodSheet: (...a) => plain(S.periodSheet(...a)) };
}
const people = [
  { id: 'a', ward: 'Tổ dân phố 2', gender: 'Nam', dob: '2022-03-01', householdCode: 'H1' },
  { id: 'b', ward: 'Tổ dân phố 2', gender: 'Nữ', dob: '1990-05-05', householdCode: 'H1' },
  { id: 'c', ward: 'Tổ dân phố 10', gender: 'Nữ', dob: '1950-01-01', householdCode: 'H2' },
  { id: 'd', ward: 'Tổ dân phố 10', gender: 'Nam', dob: '2005-12-31', householdCode: 'H3', name: 'Nguyễn Văn A', cccd: '000000000009' },
];
const bundle = {
  residences: [{ citizenId: 'd', kind: 'tam_tru', from: '2026-01-10', until: '2027-01-10' }, { citizenId: 'c', kind: 'tam_tru', from: '2025-01-01', until: '2026-06-30' }],
  changes: [
    { loai_bien_dong: 'dang_ky_tam_tru', ngay_hieu_luc: '2026-11-03' },
    { loai_bien_dong: 'dang_ky_tam_tru', ngay_hieu_luc: '2026-11-20' },
    { loai_bien_dong: 'tach_khoi_ho', ngay_hieu_luc: '2026-11-30' },
    { loai_bien_dong: 'chuyen_ho', ngay_hieu_luc: '2026-10-31' },
  ],
};

test('Periods that have started are offered as months, quarters and years', () => {
  const p = load().periods('2026-12-13');
  assert.deepEqual(p.month[0], { code: '2026-12', label: 'Tháng 12/2026', from: '2026-12-01', to: '2026-12-31' });
  assert.equal(p.month.length, 24);
  assert.deepEqual(p.quarter[0], { code: '2026-Q4', label: 'Quý 4/2026', from: '2026-10-01', to: '2026-12-31' });
  assert.deepEqual(p.month.find(m => m.code === '2026-02').to, '2026-02-28');
  assert.deepEqual(p.year.map(y => y.code), ['2026', '2025']);
});

test('A period report counts people by tổ dân phố, sex and age band, and changes within the period', () => {
  const S = load(), period = S.periods('2026-12-13').month.find(m => m.code === '2026-11');
  const r = S.periodReport(people, bundle, period, '2026-12-13');
  assert.deepEqual(r.areas.map(a => a.area), ['Tổ dân phố 2', 'Tổ dân phố 10'], 'tổ ordered by number');
  const t2 = r.areas[0], t10 = r.areas[1];
  assert.deepEqual([t2.total, t2.male, t2.female, t2.under6, t2.age18to59], [2, 1, 1, 1, 1]);
  assert.deepEqual([t10.age18to59, t10.age60plus, t10.temporary], [1, 1, 1], 'ages at the period end; only valid temporary stays count');
  assert.deepEqual(r.changes, [{ kind: 'dang_ky_tam_tru', title: 'Đăng ký tạm trú', count: 2 }, { kind: 'tach_khoi_ho', title: 'Tách khỏi hộ', count: 1 }]);
  assert.deepEqual(r.totals, { citizens: 4, male: 2, female: 2, temporary: 1, households: 3, changes: 3 });
  const json = JSON.stringify(r);
  assert.doesNotMatch(json, /Nguyễn Văn A|000000000009|"(name|cccd|id|citizenId)":/, 'aggregate numbers only (BR-12)');
});

test('The Excel sheet lists totals, areas and changes', () => {
  const S = load(), period = S.periods('2026-12-13').month.find(m => m.code === '2026-11');
  const rows = S.periodSheet(S.periodReport(people, bundle, period, '2026-12-13'), null);
  assert.deepEqual(rows[0], ['BÁO CÁO THỐNG KÊ DÂN CƯ', 'Tháng 11/2026']);
  assert.ok(rows.some(r => r[0] === 'Tổ dân phố 10' && r[1] === 2));
  assert.ok(rows.some(r => r[0] === 'Đăng ký tạm trú' && r[1] === 2));
});
