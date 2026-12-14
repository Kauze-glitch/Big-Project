'use strict';
(() => {
  // Reuse the report's Supabase session; a citizen demo session grants no member access.
  const db = window.supabase?.createClient('https://grhdawkxnrkgkahegnnd.supabase.co', 'sb_publishable_on_xEc5Um_pRV-ZZhPIgLw_7vSL6iHK');
  let member = false, status = 'checking', revision = 0, timer, verifiedUser = null;
  function publish(nextMember, nextStatus) {
    const changed = member !== nextMember || status !== nextStatus;
    member = nextMember; status = nextStatus;
    if (changed) window.dispatchEvent(new Event('portalauthchange'));
  }
  async function refresh() {
    const current = ++revision;
    if (!db) { publish(false, 'unavailable'); return false; }
    let timeout;
    const controller = new AbortController();
    try {
      const result = await Promise.race([
        (async () => {
          // Validate with Auth, not user metadata or a user ID read from localStorage.
          const {data, error} = await db.auth.getUser();
          if (error || !data?.user) return {allowed:false,userId:null};
          const result = await db.from('sections').select('owner_id').in('slug', ['phan1', 'phan2', 'phan3']).eq('owner_id', data.user.id).abortSignal(controller.signal);
          if (result.error) throw result.error;
          let allowed = !!result.data?.some(row => row.owner_id === data.user.id);
          // Roster members without a report section (lecturer, viewer): ask the server.
          if (!allowed) {
            const roster = await db.rpc('cd_is_member');
            if (roster.error) throw roster.error;
            allowed = roster.data === true;
          }
          // PCN 3.1: an account with a verified TOTP factor needs the second step first.
          let mfa = false;
          if (allowed && db.auth.mfa) { const level = await db.auth.mfa.getAuthenticatorAssuranceLevel(); mfa = level.data?.nextLevel === 'aal2' && level.data?.currentLevel !== 'aal2'; }
          return {allowed:allowed && !mfa,mfa,userId:data.user.id};
        })(),
        new Promise((_, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, 10000); })
      ]);
      if (current === revision) { verifiedUser = result.allowed ? result.userId : null; publish(result.allowed, result.mfa ? 'mfa' : 'ready'); }
    } catch (_) {
      if (current === revision) { verifiedUser = null; publish(false, 'unavailable'); }
    } finally { clearTimeout(timeout); }
    return current === revision && member;
  }
  // After an explicit sign-in, Auth events start their own check at the same time.
  // A superseded check reports false, so retry until this call is the latest one.
  async function verify() {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await refresh()) return true;
      if (status !== 'checking') return member;
    }
    return member;
  }
  window.PortalAuth = Object.freeze({isMember: () => member, status: () => status, refresh, verify, client: () => db, userId: () => verifiedUser});
  if (db) db.auth.onAuthStateChange((event, session) => {
    // Keep Auth calls outside its callback lock and reject stale in-flight results.
    ++revision;
    clearTimeout(timer);
    if (event === 'SIGNED_OUT') { verifiedUser = null; publish(false, 'ready'); return; }
    // Refreshing the same verified account must not close an unsaved form.
    // Every event still validates Auth and membership; an account change revokes immediately.
    if (!member || session?.user?.id !== verifiedUser) { verifiedUser = null; publish(false, 'checking'); }
    timer = setTimeout(refresh, 0);
  });
  window.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  refresh();
})();
