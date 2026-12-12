-- Phase 1 of matching the report (Đề 21, Bảng 1.13 – 1.14, CN 1.4):
--  * residence procedure types from the report (đăng ký thường trú, tạm trú, gia hạn, tách hộ, xóa đăng ký, xác nhận cư trú);
--  * processing deadline in working days (BR-05: thường trú 07, tạm trú 03), counted from the day
--    the complete file is accepted (status da_tiep_nhan), recomputed after each resubmission;
--  * the deadline (dueOn) is exposed in every request document.
begin;

-- Mon–Fri working days; public holidays are not modelled in this course project.
create or replace function public.cd_add_working_days(p_from date,p_days integer) returns date
language plpgsql immutable set search_path=pg_catalog as $$
declare d date:=p_from;left_days integer:=greatest(p_days,0);begin
 while left_days>0 loop d:=d+1;if extract(isodow from d)<6 then left_days:=left_days-1;end if;end loop;
 return d;
end;$$;

-- BR-05: thường trú 07, tạm trú (and its extension) 03 working days; other procedures use 07.
create or replace function public.cd_request_due_days(p_type text) returns integer
language sql immutable set search_path=pg_catalog as $$
 select case p_type when 'dang_ky_tam_tru' then 3 when 'gia_han_tam_tru' then 3 else 7 end;
$$;

create or replace function public.cd_save_request(p_data jsonb,p_expected_version integer default null,p_submit boolean default true,p_idempotency uuid default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare citizen uuid;actor uuid:=auth.uid();member boolean:=public.cd_is_member();existing public.cd_ho_so_yeu_cau;request_id uuid;unit_id uuid;next_state text;changes jsonb;code text;before_doc jsonb;result jsonb;citizen_version integer;begin
 if member then perform public.cd_require_capability('requests.write');citizen:=nullif(p_data->>'citizenId','')::uuid;else citizen:=public.cd_current_citizen();if citizen is null or (p_data ? 'citizenId' and p_data->>'citizenId'<>citizen::text) then raise exception 'CITIZEN_SESSION_REQUIRED' using errcode='42501';end if;end if;
 if citizen is null or not exists(select 1 from public.cd_cong_dan where id=citizen) then raise exception 'CITIZEN_NOT_FOUND';end if;
 if jsonb_typeof(p_data)<>'object' or pg_column_size(p_data)>16000 or char_length(btrim(coalesce(p_data->>'title',''))) not between 3 and 160 or char_length(btrim(coalesce(p_data->>'description',''))) not between 5 and 5000 then raise exception 'INVALID_REQUEST_CONTENT';end if;
 if p_data->>'type' not in ('dang_ky_thuong_tru','dang_ky_tam_tru','gia_han_tam_tru','tach_ho','xoa_dang_ky','xac_nhan_cu_tru','cap_nhat_thong_tin','cu_tru','chuyen_ho','ho_tich','khac') then raise exception 'INVALID_REQUEST_TYPE';end if;
 changes:=public.cd_validate_changes(coalesce(p_data->'changes','{}'));
 if changes<>'{}'::jsonb then perform public.cd_validate_record(public.cd_record_doc(citizen)||changes);end if;
 if nullif(p_data->>'id','') is null then
  if p_idempotency is null then raise exception 'IDEMPOTENCY_KEY_REQUIRED';end if;
  select * into existing from public.cd_ho_so_yeu_cau where idempotency_key=p_idempotency;
  if existing.id is not null then
   if existing.cong_dan_id<>citizen or existing.nguoi_nop_user_id<>actor then raise exception 'REQUEST_NOT_ALLOWED' using errcode='42501';end if;
   return public.cd_request_doc(existing.id,member);
  end if;
  if not member and (select count(*) from public.cd_ho_so_yeu_cau where cong_dan_id=citizen and created_at>now()-interval '1 hour')>=10 then raise exception 'REQUEST_RATE_LIMIT';end if;
  request_id:=gen_random_uuid();code:='HS-'||to_char(public.cd_today(),'YYYY')||'-'||upper(substr(replace(request_id::text,'-',''),1,12));
  select coalesce((select r.don_vi_hc_id from public.cd_cu_tru r where r.cong_dan_id=citizen and r.loai_cu_tru='thuong_tru' and r.den_ngay is null and r.trang_thai='hieu_luc' limit 1),(select id from public.cd_don_vi_hc where ma_don_vi='MAU-A')) into unit_id;
  next_state:=case when p_submit then 'da_gui' else 'nhap' end;
  select row_version into citizen_version from public.cd_cong_dan where id=citizen;
  insert into public.cd_ho_so_yeu_cau(id,ma_tra_cuu,cong_dan_id,nguoi_nop_user_id,don_vi_tiep_nhan_id,loai_yeu_cau,tieu_de,noi_dung,thay_doi_de_nghi,trang_thai,ngay_nop,idempotency_key,citizen_base_version,created_by,updated_by)
  values(request_id,code,citizen,actor,unit_id,p_data->>'type',btrim(p_data->>'title'),btrim(p_data->>'description'),changes,next_state,case when p_submit then clock_timestamp() end,p_idempotency,citizen_version,actor,actor);
 else
  request_id:=(p_data->>'id')::uuid;select * into existing from public.cd_ho_so_yeu_cau where id=request_id for update;
  if existing.id is null or existing.cong_dan_id<>citizen or (member and existing.nguoi_nop_user_id<>actor) then raise exception 'REQUEST_NOT_ALLOWED' using errcode='42501';end if;
  if existing.row_version is distinct from p_expected_version then raise exception 'REQUEST_CONFLICT';end if;
  if existing.trang_thai not in ('nhap','can_bo_sung') then raise exception 'REQUEST_NOT_EDITABLE';end if;
  before_doc:=public.cd_request_doc(request_id,true);next_state:=case when p_submit then 'da_gui' else existing.trang_thai end;
  select row_version into citizen_version from public.cd_cong_dan where id=citizen;
  update public.cd_ho_so_yeu_cau set loai_yeu_cau=p_data->>'type',tieu_de=btrim(p_data->>'title'),noi_dung=btrim(p_data->>'description'),thay_doi_de_nghi=changes,trang_thai=next_state,ngay_nop=case when p_submit then clock_timestamp() else ngay_nop end,citizen_base_version=citizen_version,updated_by=actor where id=request_id;
 end if;
 insert into public.cd_lich_su_xu_ly(ho_so_id,nguoi_thuc_hien_user_id,hanh_dong,trang_thai_truoc,trang_thai_sau,noi_dung,hien_cho_cong_dan,thoi_diem)
 values(request_id,actor,case when existing.trang_thai='can_bo_sung' and p_submit then 'Bổ sung và gửi lại' when p_submit then 'Gửi yêu cầu' else 'Lưu bản nháp yêu cầu' end,existing.trang_thai,next_state,case when p_submit then 'Nội dung đã được gửi đến bộ phận xử lý.' else 'Nội dung chưa được gửi.' end,true,clock_timestamp());
 result:=public.cd_request_doc(request_id,member);perform public.cd_audit(case when p_submit then 'Gửi yêu cầu' else 'Lưu bản nháp yêu cầu' end,'request',request_id,before_doc,result,actor);return result;
end;$$;

create or replace function public.cd_process_request(p_id uuid,p_expected_version integer,p_next text,p_note text default '',p_staff_id uuid default null,p_apply_changes boolean default false,p_expected_citizen_version integer default null,p_public_note boolean default true) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare old public.cd_ho_so_yeu_cau;member boolean:=public.cd_is_member();citizen uuid:=public.cd_current_citizen();actor uuid:=auth.uid();staff_id uuid;before_doc jsonb;result jsonb;doc jsonb;version integer;allowed boolean:=false;begin
 if member then perform public.cd_require_capability(case when p_next='da_tiep_nhan' then 'requests.receive' when p_next in ('dang_xu_ly','can_bo_sung') then 'requests.process' else 'requests.decide' end);end if;
 select * into old from public.cd_ho_so_yeu_cau where id=p_id for update;
 if old.id is null or (not member and (citizen is null or old.cong_dan_id<>citizen)) then raise exception 'REQUEST_NOT_ALLOWED' using errcode='42501';end if;
 if old.row_version is distinct from p_expected_version then raise exception 'REQUEST_CONFLICT';end if;
 if old.trang_thai in ('hoan_thanh','tu_choi','da_huy') then raise exception 'REQUEST_TERMINAL';end if;
 if not member then allowed:=p_next='da_huy' and old.trang_thai in ('nhap','da_gui');
 else
  allowed:=case old.trang_thai when 'da_gui' then p_next in ('da_tiep_nhan','tu_choi','da_huy') when 'da_tiep_nhan' then p_next in ('dang_xu_ly','can_bo_sung','tu_choi','da_huy') when 'dang_xu_ly' then p_next in ('can_bo_sung','hoan_thanh','tu_choi','da_huy') when 'can_bo_sung' then p_next in ('tu_choi','da_huy') else false end;
 end if;
 if not allowed then raise exception 'INVALID_REQUEST_TRANSITION';end if;
 if p_next in ('can_bo_sung','hoan_thanh','tu_choi','da_huy') and p_public_note is distinct from true then raise exception 'REQUEST_PUBLIC_NOTE_REQUIRED';end if;
 if p_note is null or char_length(p_note)>5000 or (p_next in ('can_bo_sung','hoan_thanh','tu_choi','da_huy') and char_length(btrim(p_note))<5) then raise exception 'REQUEST_NOTE_REQUIRED';end if;
 staff_id:=coalesce(p_staff_id,old.can_bo_phu_trach_id,(select id from public.cd_can_bo where thanh_vien_du_an_id=public.cd_member_id(actor) and trang_thai='dang_cong_tac' limit 1));
 if member and (staff_id is null or not exists(select 1 from public.cd_can_bo b join public.cd_thanh_vien_du_an m on m.id=b.thanh_vien_du_an_id where b.id=staff_id and b.trang_thai='dang_cong_tac' and public.cd_is_member_user(m.auth_user_id))) then raise exception 'INVALID_ASSIGNED_STAFF';end if;
 before_doc:=public.cd_request_doc(p_id,true);
 if p_apply_changes then
  if not member or p_next<>'hoan_thanh' or old.thay_doi_de_nghi is null or old.thay_doi_de_nghi='{}' then raise exception 'REQUEST_CHANGES_NOT_APPLICABLE';end if;
  select row_version into version from public.cd_cong_dan where id=old.cong_dan_id for update;
  if version is distinct from p_expected_citizen_version then raise exception 'RECORD_CONFLICT';end if;
  doc:=public.cd_record_doc(old.cong_dan_id)||public.cd_validate_changes(old.thay_doi_de_nghi);
  perform public.cd_write_record(doc,version,'Theo yêu cầu '||old.ma_tra_cuu||': '||p_note,actor,'Duyệt điều chỉnh hồ sơ');
 end if;
 update public.cd_ho_so_yeu_cau set trang_thai=p_next,can_bo_phu_trach_id=case when member then staff_id else can_bo_phu_trach_id end,
 ket_qua=case when p_next='hoan_thanh' then p_note else ket_qua end,ly_do_tu_choi=case when p_next='tu_choi' then p_note else ly_do_tu_choi end,
 ngay_ket_thuc=case when p_next in ('hoan_thanh','tu_choi','da_huy') then clock_timestamp() end,
 han_xu_ly=case when p_next='da_tiep_nhan' then (public.cd_add_working_days(public.cd_today(),public.cd_request_due_days(old.loai_yeu_cau))::timestamp at time zone 'Asia/Ho_Chi_Minh') else han_xu_ly end,updated_by=actor where id=p_id;
 insert into public.cd_lich_su_xu_ly(ho_so_id,nguoi_thuc_hien_user_id,can_bo_id,hanh_dong,trang_thai_truoc,trang_thai_sau,noi_dung,hien_cho_cong_dan,thoi_diem)
 values(p_id,actor,case when member then staff_id end,case p_next when 'da_tiep_nhan' then 'Tiếp nhận hồ sơ' when 'dang_xu_ly' then 'Bắt đầu xử lý' when 'can_bo_sung' then 'Yêu cầu bổ sung' when 'hoan_thanh' then 'Hoàn thành' when 'tu_choi' then 'Từ chối' else 'Hủy yêu cầu' end,old.trang_thai,p_next,coalesce(nullif(btrim(p_note),''),'Đã cập nhật trạng thái hồ sơ.'),case when member then p_public_note else true end,clock_timestamp());
 result:=public.cd_request_doc(p_id,member);perform public.cd_audit('Cập nhật tiến trình yêu cầu','request',p_id,before_doc,result,actor);return result;
end;$$;

create or replace function public.cd_request_doc(p_id uuid,p_member boolean default false) returns jsonb
language sql stable security definer set search_path=pg_catalog,public as $$
 select jsonb_build_object('id',r.id,'code',r.ma_tra_cuu,'citizenId',r.cong_dan_id,'citizenName',c.ho_ten_khai_sinh,'title',r.tieu_de,'type',r.loai_yeu_cau,'description',r.noi_dung,'changes',coalesce(r.thay_doi_de_nghi,'{}'),'status',r.trang_thai,'rowVersion',r.row_version,'baseVersion',r.citizen_base_version,'submittedOn',r.ngay_nop::date,'dueOn',(r.han_xu_ly at time zone 'Asia/Ho_Chi_Minh')::date,'closedOn',(r.ngay_ket_thuc at time zone 'Asia/Ho_Chi_Minh')::date,'createdAt',r.created_at,'updatedAt',r.updated_at,'unit',u.ten_don_vi,'assignedId',r.can_bo_phu_trach_id,'assignedName',cb.ho_ten,'result',coalesce(r.ket_qua,r.ly_do_tu_choi,''),
 'history',coalesce((select jsonb_agg(jsonb_build_object('id',h.id,'date',h.thoi_diem::date,'at',h.thoi_diem,'title',h.hanh_dong,'description',h.noi_dung,'actor',public.cd_actor_label(h.nguoi_thuc_hien_user_id),'from',h.trang_thai_truoc,'to',h.trang_thai_sau) order by h.thoi_diem,h.id) from public.cd_lich_su_xu_ly h where h.ho_so_id=r.id and (p_member or h.hien_cho_cong_dan)),'[]'))
 from public.cd_ho_so_yeu_cau r join public.cd_cong_dan c on c.id=r.cong_dan_id join public.cd_don_vi_hc u on u.id=r.don_vi_tiep_nhan_id left join public.cd_can_bo cb on cb.id=r.can_bo_phu_trach_id where r.id=p_id;
$$;

-- Requests already accepted before this change get their deadline from the acceptance date.
update public.cd_ho_so_yeu_cau r set han_xu_ly=(public.cd_add_working_days((h.thoi_diem at time zone 'Asia/Ho_Chi_Minh')::date,public.cd_request_due_days(r.loai_yeu_cau))::timestamp at time zone 'Asia/Ho_Chi_Minh')
from (select ho_so_id,max(thoi_diem) thoi_diem from public.cd_lich_su_xu_ly where trang_thai_sau='da_tiep_nhan' group by ho_so_id) h
where h.ho_so_id=r.id and r.han_xu_ly is null and r.trang_thai in ('da_tiep_nhan','dang_xu_ly','can_bo_sung','hoan_thanh','tu_choi');

-- BR-06: a temporary residence lasts at most 02 years.
create or replace function public.cd_residence_operation(p_id uuid,p_expected_version integer,p_kind text,p_address text,p_province text,p_from date,p_until date,p_reason text,p_end boolean default false) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare actor uuid;before_doc jsonb;c public.cd_cong_dan;old_res public.cd_cu_tru;unit_id uuid;province text;result jsonb;effective date;begin
 actor:=public.cd_require_capability('records.write');
 if p_end is null then raise exception 'INVALID_INPUT';end if;
 if p_kind is null or p_kind not in ('thuong_tru','tam_tru','hien_tai') then raise exception 'INVALID_INPUT';end if;
 if p_reason is null or char_length(btrim(p_reason)) not between 5 and 1000 then raise exception 'REQUEST_NOTE_REQUIRED';end if;
 select * into c from public.cd_cong_dan where id=p_id for update;if c.id is null then raise exception 'CITIZEN_NOT_FOUND';end if;
 if c.row_version is distinct from p_expected_version then raise exception 'RECORD_CONFLICT';end if;
 before_doc:=public.cd_record_doc(p_id);select * into old_res from public.cd_cu_tru where cong_dan_id=p_id and loai_cu_tru=p_kind and den_ngay is null and trang_thai='hieu_luc' for update;
 effective:=case when p_end then public.cd_today() else p_from end;
 if effective is null or effective>public.cd_today() or effective<c.ngay_sinh or (old_res.id is not null and effective<old_res.tu_ngay) then raise exception 'INVALID_RESIDENCE_DATES';end if;
 if p_end and (p_kind='thuong_tru' or old_res.id is null) then raise exception 'INVALID_RESIDENCE_END';end if;
 if not p_end then
  province:=public.cd_province_code(p_province);if province is null then raise exception 'PROVINCE_REQUIRED';end if;
  if p_address is null or char_length(btrim(p_address)) not between 1 and 200 then raise exception 'ADDRESS_REQUIRED';end if;
  if p_kind='tam_tru' and (p_until is null or p_until<effective) then raise exception 'INVALID_RESIDENCE_DATES';end if;
  if p_kind='tam_tru' and p_until>(effective+interval '2 years')::date then raise exception 'TEMPORARY_RESIDENCE_TOO_LONG';end if;
  if p_kind<>'tam_tru' and p_until is not null then raise exception 'INVALID_RESIDENCE_DATES';end if;
  select id into unit_id from public.cd_don_vi_hc where ten_don_vi=before_doc->>'ward' and trang_thai='hoat_dong';
  if unit_id is null then select id into unit_id from public.cd_don_vi_hc where trang_thai='hoat_dong' order by ma_don_vi limit 1;end if;
 end if;
 if old_res.id is not null then update public.cd_cu_tru set den_ngay=effective,trang_thai='ket_thuc',updated_by=actor where id=old_res.id;end if;
 if not p_end then insert into public.cd_cu_tru(cong_dan_id,loai_cu_tru,don_vi_hc_id,tinh_thanh_code,dia_chi_chi_tiet,dia_chi_day_du_tai_thoi_diem,tu_ngay,han_dang_ky,trang_thai,created_by,updated_by) values(p_id,p_kind,unit_id,province,btrim(p_address),btrim(p_address)||', '||(select name from public.cd_tinh_thanh_cu where code=province),effective,case when p_kind='tam_tru' then p_until end,'hieu_luc',actor,actor);end if;
 update public.cd_cong_dan set updated_by=actor where id=p_id;result:=public.cd_record_doc(p_id);
 insert into public.cd_bien_dong(cong_dan_id,nguoi_ghi_nhan_user_id,loai_bien_dong,ngay_hieu_luc,du_lieu_truoc,du_lieu_sau,ly_do) values(p_id,actor,case when p_end then 'ket_thuc_' else 'dang_ky_' end||p_kind,effective,before_doc,result,p_reason);
 perform public.cd_audit('Cập nhật cư trú','citizen',p_id,before_doc,result,actor);return result;
end;$$;

revoke all on function public.cd_add_working_days(date,integer) from public,anon;
revoke all on function public.cd_request_due_days(text) from public,anon;
grant execute on function public.cd_add_working_days(date,integer) to authenticated,service_role;
grant execute on function public.cd_request_due_days(text) to authenticated,service_role;
commit;
