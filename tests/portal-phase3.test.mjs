import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { database, ids, asUser, record } from './portal-db-harness.mjs';

// Report Đề 21 phase 3: BR-08 tách hộ, CN 3.5 xóa đăng ký, BR-10 nhật ký tra cứu, BR-11 đồng bộ, PCN 3.1 2FA.
let db;
before(async () => { db = await database(); });
after(async () => db?.close());
const one = async (sql, args = []) => (await asUser(db, ids.member1, null, t => t.query(sql, args))).rows[0]?.d;
const save = data => one('select cd_save_record($1,$2) d', [JSON.stringify(data), data.rowVersion ?? null]);
const op = (r, code, head, relation = 'khac') => one('select cd_household_operation($1,$2,$3,$4,$5,$6) d', [r.id, r.rowVersion, code, head, relation, 'Lập hộ kiểm thử']);
const split = (source, members, head, code, relations = {}) => one('select cd_split_household($1,$2::uuid[],$3,$4,$5::jsonb,$6) d', [source, members, head, code, JSON.stringify(relations), 'Tách hộ theo đề nghị của chủ hộ']);
const doc = async id => (await db.query('select cd_record_doc($1) d', [id])).rows[0].d;
let father, son, wife, child;

test('Tách hộ moves the chosen group to a new household and keeps the current head in the old one', async () => {
  father = await save(record({ cccd: '000000000101', phone: '0000000101', name: 'Ông Tuấn Minh Họa', dob: '1960-01-01' }));
  son = await save(record({ cccd: '000000000102', phone: '0000000102', name: 'Con Trai Minh Họa', dob: '1990-01-01' }));
  wife = await save(record({ cccd: '000000000103', phone: '0000000103', name: 'Con Dâu Minh Họa', dob: '1992-01-01', gender: 'Nữ' }));
  child = await save(record({ cccd: '000000000104', phone: '0000000104', name: 'Cháu Minh Họa', dob: '2015-01-01' }));
  father = await op(father, 'HO-TUAN', father.id, 'chu_ho');
  son = await op(son, 'HO-TUAN', father.id, 'con');
  wife = await op(wife, 'HO-TUAN', father.id, 'khac');
  child = await op(child, 'HO-TUAN', father.id, 'khac');

  await assert.rejects(split('HO-TUAN', [father.id, son.id], son.id, 'HO-TUAN-2'), /SPLIT_HEAD_STAYS/);
  await assert.rejects(split('HO-TUAN', [son.id], wife.id, 'HO-TUAN-2'), /SPLIT_HEAD_REQUIRED/);
  await assert.rejects(split('HO-TUAN', [child.id], child.id, 'HO-TUAN-2'), /SPLIT_HEAD_UNDERAGE/);
  await assert.rejects(split('HO-TUAN', [son.id], son.id, 'HO-TUAN'), /HOUSEHOLD_EXISTS/);

  const since = (await db.query('select clock_timestamp() t')).rows[0].t;
  const result = await split('HO-TUAN', [son.id, wife.id, child.id], son.id, 'HO-TUAN-2', { [wife.id]: 'vo_chong', [child.id]: 'con' });
  assert.equal(result.code, 'HO-TUAN-2');
  assert.equal(result.records.length, 3);
  const [s, w, c, f] = await Promise.all([son, wife, child, father].map(r => doc(r.id)));
  assert.equal(s.householdCode, 'HO-TUAN-2'); assert.equal(s.householdRelation, 'chu_ho');
  assert.equal(w.householdRelation, 'vo_chong'); assert.equal(c.householdRelation, 'con');
  assert.equal(f.householdCode, 'HO-TUAN'); assert.equal(f.householdRelation, 'chu_ho');
  const changes = (await db.query("select loai_bien_dong k,count(*)::int n from cd_bien_dong where cong_dan_id=any($1::uuid[]) and thoi_diem_ghi_nhan>=$2 group by 1", [[son.id, wife.id, child.id], since])).rows;
  assert.equal(changes.find(r => r.k === 'tach_ho')?.n, 3);
  assert.ok(!changes.some(r => r.k === 'dieu_chinh_nhan_than'), 'the split is recorded as tách hộ, not as a profile edit');
  const old = (await db.query("select count(*)::int n from cd_thanh_vien_ho m join cd_ho_gia_dinh h on h.id=m.ho_id where h.ma_ho='HO-TUAN' and m.den_ngay is null")).rows[0].n;
  assert.equal(old, 1, 'only the head remains in the old household');
});

test('Xóa đăng ký ends a registration with a legal ground and keeps the history', async () => {
  let r = await doc(father.id);
  await assert.rejects(one('select cd_remove_residence($1,$2,$3,$4,$5) d', [r.id, r.rowVersion, 'thuong_tru', 'het_han_tam_tru', 'Hết hạn tạm trú']), /INVALID_REMOVAL_GROUND/);
  await assert.rejects(one('select cd_remove_residence($1,$2,$3,$4,$5) d', [r.id, r.rowVersion, 'tam_tru', 'chuyen_di', 'Chuyển đi nơi khác']), /RESIDENCE_NOT_FOUND/);
  await assert.rejects(one('select cd_remove_residence($1,$2,$3,$4,$5) d', [r.id, r.rowVersion - 1, 'thuong_tru', 'chuyen_di', 'Chuyển đi nơi khác']), /RECORD_CONFLICT/);
  r = await one('select cd_remove_residence($1,$2,$3,$4,$5) d', [r.id, r.rowVersion, 'thuong_tru', 'chuyen_di', 'Chuyển đi nơi khác']);
  assert.equal(r.address, '');
  const rows = (await db.query("select trang_thai,den_ngay from cd_cu_tru where cong_dan_id=$1 and loai_cu_tru='thuong_tru'", [r.id])).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].trang_thai, 'ket_thuc'); assert.ok(rows[0].den_ngay);
  const change = (await db.query("select ly_do,du_lieu_sau->>'removalGround' g from cd_bien_dong where cong_dan_id=$1 and loai_bien_dong='xoa_dang_ky_thuong_tru'", [r.id])).rows[0];
  assert.equal(change.g, 'chuyen_di');
});

test('Every member lookup is logged and only members can read the log', async () => {
  await one('select cd_log_lookup($1,$2) d', [son.id, 'Xem hồ sơ']);
  await one('select cd_log_lookup($1,$2) d', [son.id, 'Xem hồ sơ']);
  await asUser(db, ids.member2, null, t => t.query('select cd_log_lookup($1,$2)', [son.id, 'Xem lịch sử hồ sơ']));
  const log = await one('select cd_lookup_log($1) d', [son.id]);
  assert.equal(log.length, 2, 'repeat opens within a minute count once per member and purpose');
  assert.ok(log.every(x => x.name === 'Con Trai Minh Họa' && x.actor && x.at));
  await assert.rejects(asUser(db, ids.citizen1, null, t => t.query('select cd_log_lookup($1,$2)', [son.id, 'Xem hồ sơ'])), /MEMBER_REQUIRED/);
  await assert.rejects(asUser(db, ids.citizen1, null, t => t.query('select cd_lookup_log()')), /MEMBER_REQUIRED/);
  await assert.rejects(asUser(db, null, null, t => t.query('select * from cd_nhat_ky_tra_cuu')), /permission/);
});

test('Changes queue as CHỜ and the simulated national sync marks them ĐÃ_ĐỒNG_BỘ with a receipt', async () => {
  let status = await one('select cd_sync_status() d');
  assert.ok(status.pending > 0);
  assert.equal(status.synced, 0);
  const result = await one('select cd_sync_changes() d');
  assert.equal(result.justSynced, status.pending);
  assert.equal(result.pending, 0);
  const receipt = (await db.query("select ma_dong_bo from cd_bien_dong where trang_thai_dong_bo='da_dong_bo' limit 1")).rows[0].ma_dong_bo;
  assert.match(receipt, /^MP-\d{8}-[0-9A-F]{8}$/);
  await save({ ...(await doc(son.id)), occupation: 'Kỹ sư' });
  status = await one('select cd_sync_status() d');
  assert.equal(status.pending, 1, 'a new change waits for the next sync');
  await assert.rejects(asUser(db, ids.citizen1, null, t => t.query('select cd_sync_changes()')), /MEMBER_REQUIRED|PERMISSION|denied/i);
});

test('A member with a verified TOTP factor needs an aal2 session', async () => {
  const claims = aal => JSON.stringify({ sub: ids.member3, ...(aal ? { aal } : {}) });
  const isMember = aal => db.transaction(async t => { await t.query("select set_config('request.jwt.claims',$1,true)", [claims(aal)]); await t.exec('set local role authenticated'); return (await t.query('select cd_is_member() m')).rows[0].m; });
  assert.equal(await isMember('aal1'), true, 'without auth.mfa_factors nothing changes');
  await db.exec("create table if not exists auth.mfa_factors(user_id uuid,status text)");
  assert.equal(await isMember('aal1'), true, 'no verified factor: password session is enough');
  await db.query("insert into auth.mfa_factors values($1,'verified')", [ids.member3]);
  assert.equal(await isMember('aal1'), false);
  assert.equal(await isMember('aal2'), true);
  await db.exec('drop table auth.mfa_factors');
});
