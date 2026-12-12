import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { database, ids, asUser, record } from './portal-db-harness.mjs';

// Report Đề 21: BR-05 deadlines (thường trú 07, tạm trú 03 working days) and procedure types.
let db, number = 900;
before(async () => { db = await database(); });
after(async () => db?.close());
const value = async (tx, sql, args = []) => (await tx.query(sql, args)).rows[0]?.doc;
const member = (sql, args = []) => asUser(db, ids.member1, null, t => value(t, sql, args));
const save = () => { const n = number++; return member('select cd_save_record($1::jsonb) doc', [JSON.stringify(record({ cccd: '000' + String(n).padStart(9, '0'), phone: '000' + String(n).padStart(7, '0') }))]); };
const submit = (c, type) => member('select cd_save_request($1,null,true,$2) doc', [JSON.stringify({ citizenId: c.id, type, title: 'Hồ sơ ' + type, description: 'Nội dung hồ sơ thủ tục cư trú.' }), randomUUID()]);
const step = (r, next, note = 'Đã kiểm tra đủ thành phần hồ sơ') => member('select cd_process_request($1,$2,$3,$4) doc', [r.id, r.rowVersion, next, note]);
const iso = d => d.toISOString().slice(0, 10);

test('Working days skip Saturday and Sunday', async () => {
  const add = async (from, n) => (await db.query('select public.cd_add_working_days($1::date,$2)::text d', [from, n])).rows[0].d;
  assert.equal(await add('2026-12-11', 1), '2026-12-14'); // Friday + 1 → Monday
  assert.equal(await add('2026-12-07', 7), '2026-12-16'); // Monday + 7 → Wednesday next week
  assert.equal(await add('2026-12-12', 3), '2026-12-16'); // Saturday + 3 → Wednesday
});

test('Report procedure types are accepted and the deadline is set when the complete file is accepted', async () => {
  const c = await save();
  for (const type of ['dang_ky_thuong_tru', 'dang_ky_tam_tru', 'gia_han_tam_tru', 'tach_ho', 'xoa_dang_ky', 'xac_nhan_cu_tru']) {
    const r = await submit(c, type);
    assert.equal(r.type, type);
    assert.equal(r.dueOn, null, 'no deadline before the file is accepted');
  }
  const today = (await db.query("select (now() at time zone 'Asia/Ho_Chi_Minh')::date::text d")).rows[0].d;
  const expect = async n => (await db.query('select public.cd_add_working_days($1::date,$2)::text d', [today, n])).rows[0].d;
  let permanent = await step(await submit(c, 'dang_ky_thuong_tru'), 'da_tiep_nhan');
  assert.equal(permanent.dueOn, await expect(7));
  let temporary = await step(await submit(c, 'dang_ky_tam_tru'), 'da_tiep_nhan');
  assert.equal(temporary.dueOn, await expect(3));
  temporary = await step(temporary, 'dang_xu_ly');
  assert.equal(temporary.dueOn, await expect(3), 'deadline kept while processing');
  await assert.rejects(submit(c, 'khong_hop_le'), /INVALID_REQUEST_TYPE/);
  assert.ok(iso(new Date()) <= permanent.dueOn);
});

test('BR-06: a temporary residence may last at most two years', async () => {
  const c = await save();
  const today = (await db.query('select cd_today()::text d')).rows[0].d;
  const plus = async interval => (await db.query(`select (cd_today()+interval '${interval}')::date::text d`)).rows[0].d;
  const op = (r, until) => member('select cd_residence_operation($1,$2,$3,$4,$5,$6,$7,$8,false) doc', [r.id, r.rowVersion, 'tam_tru', 'Phòng trọ tổ 12', 'BINH_DUONG', today, until, 'Đăng ký tạm trú kiểm thử']);
  await assert.rejects(op(c, await plus('2 years 1 day')), /TEMPORARY_RESIDENCE_TOO_LONG/);
  const ok = await op(c, await plus('2 years'));
  assert.equal(ok.temporaryRegistration.until, await plus('2 years'));
});
