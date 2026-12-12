-- Report Đề 21, phase 3:
-- CN 3.1 / BR-08 tách hộ một bước; CN 3.5 xóa đăng ký cư trú;
-- CN 2.3 / BR-10 nhật ký tra cứu; CN 4.1 / BR-11 đồng bộ CSDL quốc gia (mô phỏng);
-- PCN 3.1 xác thực hai yếu tố cho thành viên (khi tài khoản đã bật TOTP).
begin;

-- BR-08: the current head stays in the old household; the group that leaves picks a new head.
create or replace function public.cd_split_household(p_source text,p_members uuid[],p_new_head uuid,p_new_code text,p_relations jsonb,p_reason text) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare actor uuid;source_id uuid;old_head uuid;member_id uuid;doc jsonb;before_docs jsonb:='{}';relation text;head_version integer;moved jsonb:='[]';started timestamptz:=clock_timestamp();begin
 actor:=public.cd_require_capability('records.write');
 if p_reason is null or char_length(btrim(p_reason)) not between 5 and 1000 then raise exception 'REQUEST_NOTE_REQUIRED';end if;
 if p_new_code is null or char_length(btrim(p_new_code)) not between 1 and 80 then raise exception 'HOUSEHOLD_CODE_REQUIRED';end if;
 if p_members is null or cardinality(p_members)=0 or p_new_head is null or not (p_new_head=any(p_members)) then raise exception 'SPLIT_HEAD_REQUIRED';end if;
 if (select count(distinct x) from unnest(p_members) x)<>cardinality(p_members) then raise exception 'INVALID_INPUT';end if;
 if p_relations is not null and jsonb_typeof(p_relations)<>'object' then raise exception 'INVALID_INPUT';end if;
 perform pg_advisory_xact_lock(73120701);
 select id into source_id from public.cd_ho_gia_dinh where ma_ho=btrim(p_source) and trang_thai='hoat_dong' for update;
 if source_id is null then raise exception 'HOUSEHOLD_NOT_FOUND';end if;
 if exists(select 1 from public.cd_ho_gia_dinh where ma_ho=btrim(p_new_code)) then raise exception 'HOUSEHOLD_EXISTS';end if;
 select cong_dan_id into old_head from public.cd_thanh_vien_ho where ho_id=source_id and quan_he_voi_chu_ho='chu_ho' and den_ngay is null;
 if old_head=any(p_members) then raise exception 'SPLIT_HEAD_STAYS';end if;
 foreach member_id in array p_members loop
  if not exists(select 1 from public.cd_thanh_vien_ho where ho_id=source_id and cong_dan_id=member_id and den_ngay is null) then raise exception 'SPLIT_MEMBER_NOT_IN_HOUSEHOLD';end if;
  relation:=coalesce(nullif(p_relations->>member_id::text,''),'khac');
  if member_id<>p_new_head and relation not in ('vo_chong','con','cha_me','khac') then raise exception 'INVALID_HOUSEHOLD_RELATION';end if;
 end loop;
 -- Lock every citizen in a stable order before writing.
 perform 1 from public.cd_cong_dan where id=any(p_members) order by id for update;
 if exists(select 1 from public.cd_cong_dan where id=p_new_head and ngay_sinh>(public.cd_today()-interval '18 years')::date) then raise exception 'SPLIT_HEAD_UNDERAGE';end if;
 foreach member_id in array p_members loop before_docs:=before_docs||jsonb_build_object(member_id::text,public.cd_record_doc(member_id));end loop;
 -- New head first: cd_write_record creates the household from the head's permanent address.
 doc:=(public.cd_record_doc(p_new_head)-'householdHeadVersion')||jsonb_build_object('householdCode',btrim(p_new_code),'householdHeadId',p_new_head,'householdHeadCccd','','householdHead','','householdRelation','chu_ho');
 perform public.cd_write_record(doc,(doc->>'rowVersion')::integer,p_reason,actor,'Tách hộ');
 foreach member_id in array p_members loop
  if member_id<>p_new_head then
   select row_version into head_version from public.cd_cong_dan where id=p_new_head;
   doc:=public.cd_record_doc(member_id)||jsonb_build_object('householdCode',btrim(p_new_code),'householdHeadId',p_new_head,'householdHeadVersion',head_version::text,'householdHeadCccd','','householdHead','','householdRelation',coalesce(nullif(p_relations->>member_id::text,''),'khac'));
   perform public.cd_write_record(doc,(doc->>'rowVersion')::integer,p_reason,actor,'Tách hộ');
  end if;
 end loop;
 -- The generic profile-change rows written above are replaced by one tách hộ row per citizen.
 delete from public.cd_bien_dong where cong_dan_id=any(p_members) and loai_bien_dong='dieu_chinh_nhan_than' and thoi_diem_ghi_nhan>=started;
 foreach member_id in array p_members loop
  doc:=public.cd_record_doc(member_id);moved:=moved||jsonb_build_array(doc);
  insert into public.cd_bien_dong(cong_dan_id,nguoi_ghi_nhan_user_id,loai_bien_dong,ngay_hieu_luc,du_lieu_truoc,du_lieu_sau,ly_do) values(member_id,actor,'tach_ho',public.cd_today(),before_docs->member_id::text,doc,p_reason);
 end loop;
 perform public.cd_audit('Tách hộ','household',(select id from public.cd_ho_gia_dinh where ma_ho=btrim(p_new_code)),jsonb_build_object('source',btrim(p_source),'members',p_members),jsonb_build_object('code',btrim(p_new_code),'head',p_new_head),actor);
 return jsonb_build_object('source',btrim(p_source),'code',btrim(p_new_code),'head',p_new_head,'records',moved);
end;$$;

-- CN 3.5: xóa đăng ký thường trú / tạm trú with a legal ground; history keeps the old registration.
create or replace function public.cd_remove_residence(p_id uuid,p_expected_version integer,p_kind text,p_ground text,p_reason text) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare actor uuid;c public.cd_cong_dan;old_res public.cd_cu_tru;before_doc jsonb;result jsonb;begin
 actor:=public.cd_require_capability('records.write');
 if p_kind is null or p_kind not in ('thuong_tru','tam_tru') then raise exception 'INVALID_INPUT';end if;
 if p_ground is null or p_ground not in ('chuyen_di','qua_doi','het_han_tam_tru','theo_de_nghi') or (p_ground='het_han_tam_tru' and p_kind<>'tam_tru') then raise exception 'INVALID_REMOVAL_GROUND';end if;
 if p_reason is null or char_length(btrim(p_reason)) not between 5 and 1000 then raise exception 'REQUEST_NOTE_REQUIRED';end if;
 select * into c from public.cd_cong_dan where id=p_id for update;if c.id is null then raise exception 'CITIZEN_NOT_FOUND';end if;
 if c.row_version is distinct from p_expected_version then raise exception 'RECORD_CONFLICT';end if;
 select * into old_res from public.cd_cu_tru where cong_dan_id=p_id and loai_cu_tru=p_kind and den_ngay is null and trang_thai='hieu_luc' for update;
 if old_res.id is null then raise exception 'RESIDENCE_NOT_FOUND';end if;
 if p_ground='het_han_tam_tru' and (old_res.han_dang_ky is null or old_res.han_dang_ky>=public.cd_today()) then raise exception 'TEMPORARY_RESIDENCE_NOT_EXPIRED';end if;
 before_doc:=public.cd_record_doc(p_id);
 update public.cd_cu_tru set den_ngay=greatest(public.cd_today(),old_res.tu_ngay),trang_thai='ket_thuc',updated_by=actor where id=old_res.id;
 update public.cd_cong_dan set updated_by=actor where id=p_id;result:=public.cd_record_doc(p_id);
 insert into public.cd_bien_dong(cong_dan_id,nguoi_ghi_nhan_user_id,loai_bien_dong,ngay_hieu_luc,du_lieu_truoc,du_lieu_sau,ly_do) values(p_id,actor,'xoa_dang_ky_'||p_kind,public.cd_today(),before_doc,result||jsonb_build_object('removalGround',p_ground),btrim(p_reason));
 perform public.cd_audit('Xóa đăng ký cư trú','citizen',p_id,before_doc,result,actor);return result;
end;$$;

-- BR-10: every member lookup of a citizen record is logged (who looked up whom, when, why).
create table if not exists public.cd_nhat_ky_tra_cuu (
  id uuid primary key default gen_random_uuid(),
  nguoi_tra_cuu_user_id uuid not null references auth.users(id),
  nguoi_tra_cuu text not null,
  cong_dan_id uuid not null references public.cd_cong_dan(id) on delete cascade,
  muc_dich text not null check (char_length(muc_dich) between 2 and 200),
  thoi_diem timestamptz not null default clock_timestamp()
);
create index if not exists cd_nhat_ky_tra_cuu_time_idx on public.cd_nhat_ky_tra_cuu(thoi_diem desc);
create index if not exists cd_nhat_ky_tra_cuu_citizen_idx on public.cd_nhat_ky_tra_cuu(cong_dan_id,thoi_diem desc);
create index if not exists cd_nhat_ky_tra_cuu_user_idx on public.cd_nhat_ky_tra_cuu(nguoi_tra_cuu_user_id);
alter table public.cd_nhat_ky_tra_cuu enable row level security;
revoke all on public.cd_nhat_ky_tra_cuu from public,anon,authenticated;

create or replace function public.cd_log_lookup(p_citizen uuid,p_purpose text) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare actor uuid;begin
 actor:=public.cd_require_member();
 if p_purpose is null or char_length(btrim(p_purpose)) not between 2 and 200 then raise exception 'INVALID_INPUT';end if;
 if not exists(select 1 from public.cd_cong_dan where id=p_citizen) then raise exception 'CITIZEN_NOT_FOUND';end if;
 -- Opening the same record repeatedly within a minute counts as one lookup.
 if not exists(select 1 from public.cd_nhat_ky_tra_cuu where nguoi_tra_cuu_user_id=actor and cong_dan_id=p_citizen and muc_dich=btrim(p_purpose) and thoi_diem>clock_timestamp()-interval '1 minute') then
  insert into public.cd_nhat_ky_tra_cuu(nguoi_tra_cuu_user_id,nguoi_tra_cuu,cong_dan_id,muc_dich) values(actor,public.cd_actor_label(actor),p_citizen,btrim(p_purpose));
 end if;
 return jsonb_build_object('logged',true);
end;$$;

create or replace function public.cd_lookup_log(p_citizen uuid default null,p_limit integer default 200) returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $$
begin
 perform public.cd_require_member();
 return coalesce((select jsonb_agg(to_jsonb(x) order by x.at desc) from (select l.id,l.nguoi_tra_cuu as actor,l.cong_dan_id as "citizenId",c.ho_ten_khai_sinh as name,l.muc_dich as purpose,l.thoi_diem as at from public.cd_nhat_ky_tra_cuu l join public.cd_cong_dan c on c.id=l.cong_dan_id where p_citizen is null or l.cong_dan_id=p_citizen order by l.thoi_diem desc limit least(greatest(coalesce(p_limit,200),1),500)) x),'[]');
end;$$;

-- BR-11: each change carries a sync status CHỜ / ĐÃ_ĐỒNG_BỘ / LỖI towards the national database.
alter table public.cd_bien_dong add column if not exists trang_thai_dong_bo text not null default 'cho';
alter table public.cd_bien_dong add column if not exists dong_bo_luc timestamptz;
alter table public.cd_bien_dong add column if not exists ma_dong_bo text;
alter table public.cd_bien_dong add column if not exists loi_dong_bo text;
do $c$ begin if not exists(select 1 from pg_constraint where conname='cd_bien_dong_dong_bo_check' and conrelid='public.cd_bien_dong'::regclass) then alter table public.cd_bien_dong add constraint cd_bien_dong_dong_bo_check check (trang_thai_dong_bo in ('cho','da_dong_bo','loi'));end if;end $c$;
create index if not exists cd_bien_dong_sync_idx on public.cd_bien_dong(trang_thai_dong_bo,thoi_diem_ghi_nhan);

create or replace function public.cd_sync_status() returns jsonb language plpgsql stable security definer set search_path=pg_catalog,public as $$
begin
 perform public.cd_require_member();
 return jsonb_build_object(
  'pending',(select count(*) from public.cd_bien_dong where trang_thai_dong_bo='cho'),
  'failed',(select count(*) from public.cd_bien_dong where trang_thai_dong_bo='loi'),
  'synced',(select count(*) from public.cd_bien_dong where trang_thai_dong_bo='da_dong_bo'),
  'overdue',(select count(*) from public.cd_bien_dong where trang_thai_dong_bo<>'da_dong_bo' and (thoi_diem_ghi_nhan at time zone 'Asia/Ho_Chi_Minh')::date<public.cd_today()),
  'lastSyncedAt',(select max(dong_bo_luc) from public.cd_bien_dong),
  'queue',coalesce((select jsonb_agg(to_jsonb(x) order by x.at) from (select b.id,b.loai_bien_dong as kind,c.ho_ten_khai_sinh as name,b.ngay_hieu_luc as "effectiveOn",b.thoi_diem_ghi_nhan as at,b.trang_thai_dong_bo as status,b.loi_dong_bo as error from public.cd_bien_dong b join public.cd_cong_dan c on c.id=b.cong_dan_id where b.trang_thai_dong_bo<>'da_dong_bo' order by b.thoi_diem_ghi_nhan limit 50) x),'[]'));
end;$$;

-- Simulated gateway: no data leaves the project. A change whose citizen record no longer has a valid
-- identifier is flagged LỖI for review (BR-11: lập phiếu rà soát); every other change gets a receipt code.
create or replace function public.cd_sync_changes(p_limit integer default 200) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare actor uuid;done integer:=0;failed integer:=0;item record;begin
 actor:=public.cd_require_capability('records.write');
 for item in select b.id,c.so_dinh_danh from public.cd_bien_dong b join public.cd_cong_dan c on c.id=b.cong_dan_id where b.trang_thai_dong_bo<>'da_dong_bo' order by b.thoi_diem_ghi_nhan,b.id limit least(greatest(coalesce(p_limit,200),1),500) for update of b skip locked loop
  if item.so_dinh_danh ~ '^[0-9]{12}$' then
   update public.cd_bien_dong set trang_thai_dong_bo='da_dong_bo',dong_bo_luc=clock_timestamp(),ma_dong_bo='MP-'||to_char(clock_timestamp() at time zone 'Asia/Ho_Chi_Minh','YYYYMMDD')||'-'||upper(substr(replace(id::text,'-',''),1,8)),loi_dong_bo=null where id=item.id;done:=done+1;
  else
   update public.cd_bien_dong set trang_thai_dong_bo='loi',loi_dong_bo='Số định danh không khớp CSDL quốc gia (mô phỏng) — cần rà soát' where id=item.id;failed:=failed+1;
  end if;
 end loop;
 perform public.cd_audit('Đồng bộ CSDL quốc gia (mô phỏng)','sync',null,null,jsonb_build_object('synced',done,'failed',failed),actor);
 return public.cd_sync_status()||jsonb_build_object('justSynced',done,'justFailed',failed);
end;$$;

-- PCN 3.1: once a member has a verified TOTP factor, member access requires an aal2 session.
create or replace function public.cd_mfa_satisfied() returns boolean language plpgsql stable security definer set search_path=pg_catalog,public as $$
declare needs boolean:=false;begin
 if coalesce(auth.jwt()->>'aal','')='aal2' then return true;end if;
 if to_regclass('auth.mfa_factors') is null or auth.uid() is null then return true;end if;
 execute 'select exists(select 1 from auth.mfa_factors where user_id=$1 and status=''verified'')' into needs using auth.uid();
 return not needs;
end;$$;
create or replace function public.cd_is_member() returns boolean
language sql stable security definer set search_path=pg_catalog,public as $$ select public.cd_is_member_user(auth.uid()) and public.cd_mfa_satisfied(); $$;

revoke all on function public.cd_split_household(text,uuid[],uuid,text,jsonb,text),public.cd_remove_residence(uuid,integer,text,text,text),public.cd_log_lookup(uuid,text),public.cd_lookup_log(uuid,integer),public.cd_sync_status(),public.cd_sync_changes(integer),public.cd_mfa_satisfied() from public,anon;
grant execute on function public.cd_split_household(text,uuid[],uuid,text,jsonb,text),public.cd_remove_residence(uuid,integer,text,text,text),public.cd_log_lookup(uuid,text),public.cd_lookup_log(uuid,integer),public.cd_sync_status(),public.cd_sync_changes(integer),public.cd_mfa_satisfied() to authenticated;
commit;
