'use strict';
// PCN 3.1: two-factor sign-in (TOTP authenticator app) for project members, via Supabase Auth MFA.
// Once a member has a verified factor, the database also refuses member access until the session is aal2.
(() => {
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const auth = () => window.PortalAuth?.client()?.auth;
  const message = error => {
    const text = String(error?.message || error || '');
    if (/invalid|code/i.test(text) && /totp|code|challenge/i.test(text)) return 'Mã xác thực chưa đúng hoặc đã hết hạn. Nhập mã mới đang hiện trong ứng dụng.';
    if (/aal2|assurance/i.test(text)) return 'Cần nhập mã xác thực 2 bước trước khi thay đổi cài đặt này.';
    return text || 'Chưa thực hiện được. Vui lòng thử lại.';
  };
  async function state() {
    const a = auth();
    if (!a?.mfa) return {available: false, needsCode: false, factors: [], pending: []};
    const [{data: level, error}, {data: list, error: listError}] = await Promise.all([a.mfa.getAuthenticatorAssuranceLevel(), a.mfa.listFactors()]);
    if (error || listError) throw error || listError;
    const all = list?.all || [];
    return {
      available: true,
      current: level?.currentLevel, next: level?.nextLevel,
      needsCode: level?.nextLevel === 'aal2' && level?.currentLevel !== 'aal2',
      factors: (list?.totp || []).filter(f => f.status === 'verified'),
      pending: all.filter(f => f.factor_type === 'totp' && f.status !== 'verified')
    };
  }
  const codeField = '<label class="field"><span>Mã 6 số trong ứng dụng xác thực</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>';
  async function verify(factorId, code) {
    const {error} = await auth().mfa.challengeAndVerify({factorId, code: String(code).trim()});
    if (error) throw error;
  }
  // Second step of the member sign-in.
  function codePanel(container, {onDone, onCancel}) {
    container.innerHTML = '<p class="eyebrow">DÀNH CHO THÀNH VIÊN DỰ ÁN</p><div class="steps"><span>✓ · Mật khẩu</span><span class="current">02 · Xác thực 2 bước</span></div><h2>Nhập mã xác thực</h2><p class="small-text muted">Tài khoản này đã bật xác thực 2 bước. Mở ứng dụng xác thực (Google Authenticator, Microsoft Authenticator…) và nhập mã đang hiện.</p><form id="member-mfa-form">' + codeField + '<p class="error" role="alert"></p><button type="submit" class="btn full">Xác thực</button><button type="button" class="btn secondary full" data-mfa-cancel>Đăng xuất</button></form>';
    const form = container.querySelector('form'), error = form.querySelector('.error'), submit = form.querySelector('[type=submit]');
    form.querySelector('[data-mfa-cancel]').onclick = () => onCancel?.();
    form.elements.code.focus?.();
    form.onsubmit = async e => {
      e.preventDefault(); submit.disabled = true; error.textContent = '';
      try {
        const s = await state();
        if (!s.factors.length) throw new Error('Không tìm thấy thiết bị xác thực của tài khoản.');
        await verify(s.factors[0].id, form.elements.code.value);
        await onDone?.();
      } catch (e) { if (form.isConnected) { error.textContent = message(e); form.elements.code.value = ''; } }
      finally { if (form.isConnected) submit.disabled = false; }
    };
  }
  // Settings: turn two-factor sign-in on or off for the signed-in member.
  async function settingsPanel(section, {notify = () => {}} = {}) {
    const draw = async () => {
      section.innerHTML = '<h2>Xác thực 2 bước (PCN 3.1)</h2><p role="status">Đang kiểm tra…</p>';
      let s;
      try { s = await state(); } catch (e) { section.querySelector('[role=status]').textContent = message(e); return; }
      if (!s.available) { section.querySelector('[role=status]').textContent = 'Trình duyệt chưa tải được dịch vụ xác thực.'; return; }
      if (s.factors.length) {
        section.innerHTML = '<h2>Xác thực 2 bước (PCN 3.1)</h2><p><span class="due-badge">Đã bật</span> Mỗi lần đăng nhập thành viên cần thêm mã 6 số từ ứng dụng xác thực. Máy chủ từ chối truy cập dữ liệu nếu phiên chưa qua bước này.</p><button type="button" class="btn secondary" data-mfa-off>Tắt xác thực 2 bước</button><p class="error" role="alert"></p>';
        const off = section.querySelector('[data-mfa-off]');
        off.onclick = async () => {
          if (!window.confirm('Tắt xác thực 2 bước cho tài khoản này?')) return;
          off.disabled = true;
          try { for (const f of s.factors) { const {error} = await auth().mfa.unenroll({factorId: f.id}); if (error) throw error; } await auth().refreshSession(); await window.PortalAuth.refresh(); notify('Đã tắt xác thực 2 bước.'); await draw(); }
          catch (e) { off.disabled = false; section.querySelector('.error').textContent = message(e); }
        };
        return;
      }
      section.innerHTML = '<h2>Xác thực 2 bước (PCN 3.1)</h2><p>Báo cáo yêu cầu cán bộ đăng nhập có xác thực hai yếu tố. Bật để mỗi lần đăng nhập cần thêm mã 6 số từ ứng dụng trên điện thoại.</p><button type="button" class="btn" data-mfa-on>Bật xác thực 2 bước</button><div id="mfa-enroll"></div><p class="error" role="alert"></p>';
      const on = section.querySelector('[data-mfa-on]'), error = section.querySelector('.error');
      on.onclick = async () => {
        on.disabled = true; error.textContent = '';
        try {
          for (const f of s.pending) await auth().mfa.unenroll({factorId: f.id});
          const {data, error: enrollError} = await auth().mfa.enroll({factorType: 'totp', friendlyName: 'Cổng công dân ' + new Date().toISOString().slice(0, 16)});
          if (enrollError) throw enrollError;
          const box = section.querySelector('#mfa-enroll');
          box.innerHTML = '<ol class="mfa-steps"><li>Mở ứng dụng xác thực trên điện thoại và quét mã QR.</li><li>Không quét được thì nhập khóa: <code class="mfa-secret">' + esc(data.totp.secret) + '</code></li><li>Nhập mã 6 số ứng dụng hiện ra để hoàn tất.</li></ol><img class="mfa-qr" alt="Mã QR để thêm tài khoản vào ứng dụng xác thực" width="180" height="180" src="' + esc(data.totp.qr_code) + '"><form id="mfa-enroll-form">' + codeField + '<button type="submit" class="btn">Xác nhận và bật</button></form>';
          on.hidden = true;
          const form = box.querySelector('form');
          form.onsubmit = async e => {
            e.preventDefault(); const b = form.querySelector('button'); b.disabled = true; error.textContent = '';
            try { await verify(data.id, form.elements.code.value); await window.PortalAuth.refresh(); notify('Đã bật xác thực 2 bước.'); await draw(); }
            catch (e) { if (form.isConnected) { b.disabled = false; error.textContent = message(e); } }
          };
        } catch (e) { on.disabled = false; error.textContent = message(e); }
      };
    };
    await draw();
  }
  window.PortalMFA = Object.freeze({state, codePanel, settingsPanel});
})();
