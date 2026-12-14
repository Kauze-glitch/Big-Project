import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { database, ids, asUser, record } from './portal-db-harness.mjs';

// Read-only "viewer" member for lecturers: reads member screens, changes nothing.
const viewer = '88888888-8888-4888-8888-888888888888';
let db, citizen;
before(async () => {
  db = await database();
  await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,'viewer@example.invalid','{}')", [viewer]);
  await db.query("insert into cd_thanh_vien_du_an(auth_user_id,ten_hien_thi,vai_tro_nhom,quyen_he_thong,trang_thai,business_role) values($1,'Giảng viên','Giảng viên','chi_xem','hoat_dong','viewer')", [viewer]);
  citizen = (await asUser(db, ids.member1, null, t => t.query('select cd_save_record($1,null) d', [JSON.stringify(record({ cccd: '000000000901', phone: '0000000901' }))]))).rows[0].d;
});
after(async () => db?.close());
const asViewer = (sql, args = []) => asUser(db, viewer, null, t => t.query(sql, args));

test('A viewer is a member and holds only the read capability', async () => {
  assert.equal((await asViewer('select cd_is_member() d')).rows[0].d, true);
  const p = (await asViewer('select cd_member_permissions() d')).rows[0].d;
  assert.equal(p.role, 'viewer');
  assert.deepEqual(p.capabilities, ['records.read']);
  const bundle = (await asViewer('select cd_member_bundle() d')).rows[0].d;
  assert.ok(JSON.stringify(bundle).includes(citizen.id), 'the viewer reads citizen records');
});

test('A viewer cannot change records, households, residences, sync or roles', async () => {
  const denied = /PERMISSION_DENIED|MEMBER_REQUIRED|SECTION_OWNER_REQUIRED|permission denied/;
  const r = citizen;
  await assert.rejects(asViewer('select cd_save_record($1,$2)', [JSON.stringify({ ...record({ cccd: '000000000902', phone: '0000000902' }) }), null]), denied);
  await assert.rejects(asViewer('select cd_save_record($1,$2)', [JSON.stringify({ ...r, name: 'Đổi tên' }), r.rowVersion]), denied);
  await assert.rejects(asViewer('select cd_remove_residence($1,$2,$3,$4,$5)', [r.id, r.rowVersion, 'thuong_tru', 'chuyen_di', 'Chuyển đi nơi khác']), denied);
  await assert.rejects(asViewer("select cd_split_household('HO-X',array[$1]::uuid[],$1,'HO-Y','{}'::jsonb,'Tách hộ thử')", [r.id]), denied);
  await assert.rejects(asViewer('select cd_sync_changes()'), denied);
  await assert.rejects(asViewer("select cd_erd_save('shared','{}'::jsonb,0)"), denied);
  await assert.rejects(asViewer("select cd_restore_section('phan1',gen_random_uuid(),now(),'Khôi phục thử')"), denied);
  const admin = (await asUser(db, ids.member1, null, t => t.query('select cd_member_permissions() d'))).rows[0].d;
  const target = admin.members[0];
  await assert.rejects(asViewer('select cd_set_member_role($1,$2,$3,$4)', [target.id, 'viewer', target.version, 'Đổi vai trò thử']), denied);
  assert.ok(!admin.members.some(m => m.role === 'viewer'), 'viewers are not listed for role assignment');
});

test('A viewer may keep a personal diagram layout and is logged when opening a record', async () => {
  const saved = (await asViewer("select cd_erd_save('personal','{}'::jsonb,0) d")).rows[0].d;
  assert.ok(saved);
  await asViewer('select cd_log_lookup($1,$2)', [citizen.id, 'Xem hồ sơ']);
  const n = (await db.query('select count(*)::int n from cd_nhat_ky_tra_cuu where nguoi_tra_cuu_user_id=$1', [viewer])).rows[0].n;
  assert.equal(n, 1);
});

test('Every write function open to signed-in users checks a capability or is on the reviewed list', async () => {
  const reviewed = new Set(['cd_log_lookup', 'cd_erd_save', 'cd_restore_section', 'cd_citizen_logout', 'cd_citizen_password_prepare', 'cd_account_state']);
  const rows = (await db.query(`select p.proname n from pg_proc p join pg_namespace s on s.oid=p.pronamespace
    where s.nspname='public' and p.proname like 'cd\\_%' and has_function_privilege('authenticated',p.oid,'execute')
      and p.prosrc ~* '\\m(insert|update|delete)\\M' and p.prosrc !~* 'cd_require_capability'`)).rows.map(r => r.n);
  const unexpected = rows.filter(n => !reviewed.has(n));
  assert.deepEqual(unexpected, [], 'new member write paths must check a capability so viewers stay read-only');
});

test('A lecturer on the roster with the admin role is a full member without owning a section', async () => {
  const lecturer = '99999999-9999-4999-8999-999999999999';
  await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,'lecturer@example.invalid','{}')", [lecturer]);
  await db.query("insert into cd_thanh_vien_du_an(auth_user_id,ten_hien_thi,vai_tro_nhom,quyen_he_thong,trang_thai,business_role) values($1,'Giảng viên','Giảng viên','giang_vien','hoat_dong','admin')", [lecturer]);
  const p = (await asUser(db, lecturer, null, t => t.query('select cd_member_permissions() d'))).rows[0].d;
  assert.equal(p.role, 'admin');
  assert.ok(p.capabilities.includes('records.write') && p.capabilities.includes('roles.manage'));
  const saved = (await asUser(db, lecturer, null, t => t.query('select cd_save_record($1,null) d', [JSON.stringify(record({ cccd: '000000000903', phone: '0000000903' }))]))).rows[0].d;
  assert.ok(saved.id);
  await db.query("update cd_thanh_vien_du_an set vai_tro_nhom='Thành viên' where auth_user_id=$1", [lecturer]);
  assert.equal((await asUser(db, lecturer, null, t => t.query('select cd_is_member() d'))).rows[0].d, false, 'other roster rows still need a report section');
});
