-- Phase 2 of matching the report (Đề 21, CN 5.1 – 5.4, CN 6.1, BR-12, UC08):
--  * the 19 residential groups (tổ dân phố) of the ward become selectable areas (khu vực);
--  * period statistics can be locked (chốt số liệu): one stored, read-only snapshot per period.
--    Snapshots hold aggregate numbers only, never personal data (BR-12).
begin;

-- CN 6.1: khu vực = tổ dân phố. Existing demo areas stay active so current records remain valid.
insert into public.cd_don_vi_hc(ma_don_vi,ten_don_vi,cap_hanh_chinh,hieu_luc_tu,trang_thai)
select 'QT-TDP'||lpad(n::text,2,'0'),'Tổ dân phố '||n,'to_dan_pho',public.cd_today(),'hoat_dong'
from generate_series(1,19) n
on conflict(ma_don_vi) do nothing;

-- BR-12: locked period reports.
create table if not exists public.cd_bao_cao_thong_ke (
  id uuid primary key default gen_random_uuid(),
  ky text not null unique check (ky ~ '^\d{4}(-(0[1-9]|1[0-2])|-Q[1-4])?$'),
  ten_ky text not null check (char_length(ten_ky) between 3 and 80),
  tu_ngay date not null,
  den_ngay date not null check (den_ngay>=tu_ngay),
  du_lieu jsonb not null,
  chot_boi uuid not null references auth.users(id),
  nguoi_chot text not null,
  chot_luc timestamptz not null default clock_timestamp()
);
alter table public.cd_bao_cao_thong_ke enable row level security;
revoke all on public.cd_bao_cao_thong_ke from public,anon,authenticated;

create or replace function public.cd_statistics_reports() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public as $$
begin perform public.cd_require_member();
 return coalesce((select jsonb_agg(jsonb_build_object('period',ky,'label',ten_ky,'from',tu_ngay,'to',den_ngay,'data',du_lieu,'lockedBy',nguoi_chot,'lockedAt',chot_luc) order by tu_ngay desc,ky) from public.cd_bao_cao_thong_ke),'[]');
end;$$;

create or replace function public.cd_lock_statistics(p_period text,p_label text,p_from date,p_to date,p_data jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare actor uuid;begin
 actor:=public.cd_require_capability('records.write');
 if p_period is null or p_period !~ '^\d{4}(-(0[1-9]|1[0-2])|-Q[1-4])?$' or p_from is null or p_to is null or p_to<p_from or p_from>public.cd_today()
  or char_length(coalesce(p_label,'')) not between 3 and 80 then raise exception 'INVALID_REPORT_PERIOD';end if;
 -- Aggregates only: reject snapshots that are too large or carry identifiers (BR-12).
 if jsonb_typeof(p_data)<>'object' or pg_column_size(p_data)>200000 or p_data::text ~* '"(cccd|id|name|phone|email|address|citizenId)"\s*:' then raise exception 'INVALID_REPORT_DATA';end if;
 if exists(select 1 from public.cd_bao_cao_thong_ke where ky=p_period) then raise exception 'REPORT_ALREADY_LOCKED';end if;
 insert into public.cd_bao_cao_thong_ke(ky,ten_ky,tu_ngay,den_ngay,du_lieu,chot_boi,nguoi_chot) values(p_period,btrim(p_label),p_from,p_to,p_data,actor,public.cd_actor_label(actor));
 perform public.cd_audit('Chốt số liệu thống kê '||btrim(p_label),'report',null,null,jsonb_build_object('period',p_period),actor);
 return public.cd_statistics_reports();
end;$$;

revoke all on function public.cd_statistics_reports() from public,anon;
revoke all on function public.cd_lock_statistics(text,text,date,date,jsonb) from public,anon;
grant execute on function public.cd_statistics_reports() to authenticated,service_role;
grant execute on function public.cd_lock_statistics(text,text,date,date,jsonb) to authenticated,service_role;
commit;
