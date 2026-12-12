import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { database, ids, asUser, record } from './portal-db-harness.mjs';

// Report Đề 21: CN 6.1 (tổ dân phố as areas), CN 5.4 / BR-12 (locked period reports).
let db;
before(async () => { db = await database(); });
after(async () => db?.close());
const value = async (tx, sql, args = []) => (await tx.query(sql, args)).rows[0]?.doc;
const member = (sql, args = []) => asUser(db, ids.member1, null, t => value(t, sql, args));
const lock = (period, label, from, to, data) => member('select cd_lock_statistics($1,$2,$3,$4,$5::jsonb) doc', [period, label, from, to, JSON.stringify(data)]);
const totals = { citizens: 3, byArea: [{ area: 'Tổ dân phố 1', total: 2, male: 1, female: 1 }], changes: [{ kind: 'dang_ky_tam_tru', count: 1 }] };

test('The ward has 19 tổ dân phố that records can use as their area', async () => {
  const rows = (await db.query("select ten_don_vi from cd_don_vi_hc where cap_hanh_chinh='to_dan_pho' and trang_thai='hoat_dong' order by ma_don_vi")).rows.map(r => r.ten_don_vi);
  assert.equal(rows.length, 19);
  assert.equal(rows[0], 'Tổ dân phố 1');
  assert.equal(rows[18], 'Tổ dân phố 19');
  const saved = await member('select cd_save_record($1::jsonb) doc', [JSON.stringify(record({ cccd: '000000000777', phone: '0000000777', ward: 'Tổ dân phố 12' }))]);
  assert.equal(saved.ward, 'Tổ dân phố 12');
});

test('A period report is locked once, kept read-only, and only holds aggregate numbers', async () => {
  let list = await lock('2026-11', 'Tháng 11/2026', '2026-11-01', '2026-11-30', totals);
  assert.equal(list[0].period, '2026-11');
  assert.equal(list[0].data.citizens, 3);
  assert.ok(list[0].lockedBy);
  await assert.rejects(lock('2026-11', 'Tháng 11/2026', '2026-11-01', '2026-11-30', { citizens: 9 }), /REPORT_ALREADY_LOCKED/);
  list = await member('select cd_statistics_reports() doc');
  assert.equal(list.find(r => r.period === '2026-11').data.citizens, 3, 'locked numbers cannot be overwritten');
  await assert.rejects(lock('2026-Q3', 'Quý 3/2026', '2026-07-01', '2026-09-30', { rows: [{ name: 'Nguyễn Văn A', cccd: '000000000001' }] }), /INVALID_REPORT_DATA/);
  await assert.rejects(lock('2026-13', 'Sai kỳ', '2026-12-01', '2026-12-31', totals), /INVALID_REPORT_PERIOD|violates/);
  await assert.rejects(lock('2099', 'Năm 2099', '2099-01-01', '2099-12-31', totals), /INVALID_REPORT_PERIOD/, 'a period that has not started cannot be locked');
  await assert.rejects(asUser(db, ids.citizen1, null, t => value(t, 'select cd_statistics_reports() doc')), /MEMBER|permission|denied/i);
});
