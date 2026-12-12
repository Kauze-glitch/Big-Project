import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

// Report Đề 21: status names (Bảng 1.14) and deadline warnings (CN 1.4, BR-05).
function load() {
  const dom = new JSDOM('<body></body>', { runScripts: 'outside-only' }), w = dom.window;
  w.CitizenRepository = {}; w.PortalAPI = {};
  w.eval(fs.readFileSync('portal-requests.js', 'utf8'));
  return w;
}
const shift = days => { const d = new Date(); d.setDate(d.getDate() + days); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const vn = iso => iso.split('-').reverse().join('/');
const req = over => ({ id: 'r', code: 'HS-2026-1', title: 'Đăng ký tạm trú', type: 'dang_ky_tam_tru', description: 'Nội dung', citizenName: 'Công dân', status: 'da_tiep_nhan', createdAt: new Date().toISOString(), ...over });

test('Status and procedure names follow the report', () => {
  const Q = load().PortalRequests;
  assert.deepEqual([Q.labels.da_gui, Q.labels.da_tiep_nhan, Q.labels.dang_xu_ly, Q.labels.can_bo_sung, Q.labels.hoan_thanh, Q.labels.tu_choi],
    ['Mới', 'Đang thẩm định', 'Chờ phê duyệt', 'Chờ bổ sung', 'Đã duyệt, trả kết quả', 'Từ chối']);
  for (const type of ['dang_ky_thuong_tru', 'dang_ky_tam_tru', 'gia_han_tam_tru', 'tach_ho', 'xoa_dang_ky', 'xac_nhan_cu_tru']) assert.ok(Q.types[type], type);
});

test('Open files show their deadline, a warning when it is close, and an alert when it has passed', () => {
  const Q = load().PortalRequests;
  assert.equal(Q.dueState(req({ dueOn: shift(5) })).kind, 'ok');
  assert.equal(Q.dueState(req({ dueOn: shift(1) })).kind, 'soon');
  assert.equal(Q.dueState(req({ dueOn: shift(0) })).kind, 'soon');
  assert.equal(Q.dueState(req({ dueOn: shift(-2) })).kind, 'over');
  assert.equal(Q.dueState(req({ dueOn: shift(-2), status: 'can_bo_sung' })).kind, 'paused', 'waiting for the citizen pauses the clock');
  assert.equal(Q.dueState(req({ dueOn: shift(-2), status: 'hoan_thanh', closedOn: shift(0) })).kind, 'late');
  assert.equal(Q.dueState(req({ dueOn: shift(1), status: 'hoan_thanh', closedOn: shift(0) })).kind, 'ontime');
  assert.equal(Q.dueState(req({})), null, 'no deadline before the file is accepted');
  const html = Q.listHTML([req({ dueOn: shift(-2) }), req({ id: 'r2', dueOn: shift(5) })], true);
  assert.match(html, new RegExp('Quá hạn 2 ngày · hạn ' + vn(shift(-2))));
  assert.match(html, new RegExp('Hạn trả kết quả · ' + vn(shift(5))));
  assert.match(html, /due-badge due-over/);
});
