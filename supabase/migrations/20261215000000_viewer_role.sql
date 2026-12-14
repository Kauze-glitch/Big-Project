begin;
-- Read-only member role ("viewer") for lecturers who review the project.
-- A viewer signs in like a member, reads every member screen, and cannot change data.
alter table public.cd_thanh_vien_du_an drop constraint if exists cd_business_role_check;
alter table public.cd_thanh_vien_du_an add constraint cd_business_role_check check(business_role in ('admin','intake','processor','approver','viewer'));

-- Report owners stay members through their section; a viewer has no section and is a member through the roster only.
create or replace function public.cd_is_member_user(p_user uuid) returns boolean
language sql stable security definer set search_path=pg_catalog,public as $$
  select p_user is not null and exists(
    select 1 from public.cd_thanh_vien_du_an m
    where m.auth_user_id=p_user and m.trang_thai='hoat_dong'
      and (m.business_role='viewer' or exists(select 1 from public.sections s where s.slug in ('phan1','phan2','phan3') and s.owner_id=p_user))
  );
$$;

-- A viewer holds records.read only (every role already holds it). Stated explicitly so a later edit cannot widen it by accident.
create or replace function public.cd_has_capability(p_user uuid,p_capability text) returns boolean
language sql stable security definer set search_path=pg_catalog,public as $$
 select public.cd_is_member_user(p_user) and exists(select 1 from public.cd_thanh_vien_du_an m where m.auth_user_id=p_user and
  (m.business_role='admin' or p_capability='records.read' or
   (m.business_role='intake' and p_capability in ('records.write','accounts.manage','requests.write','requests.receive')) or
   (m.business_role='processor' and p_capability in ('records.write','documents.write','imports.write','requests.write','requests.process')) or
   (m.business_role='approver' and p_capability='requests.decide')));
$$;

create or replace function public.cd_is_viewer(p_user uuid) returns boolean
language sql stable security definer set search_path=pg_catalog,public as $$
 select exists(select 1 from public.cd_thanh_vien_du_an m where m.auth_user_id=p_user and m.business_role='viewer');
$$;

-- Viewers are not offered in the role assignment list; they are managed directly in the roster.
create or replace function public.cd_member_permissions() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog,public as $$
declare actor uuid;begin actor:=public.cd_require_member();return jsonb_build_object(
 'role',(select business_role from public.cd_thanh_vien_du_an where auth_user_id=actor),
 'capabilities',(select jsonb_agg(cap) from unnest(array['records.read','records.write','records.restore','accounts.manage','documents.write','imports.write','requests.write','requests.receive','requests.process','requests.decide','roles.manage','backup.manage']) cap where public.cd_has_capability(actor,cap)),
 'members',case when public.cd_has_capability(actor,'roles.manage') then (select jsonb_agg(jsonb_build_object('id',m.id,'name',m.ten_hien_thi,'role',m.business_role,'version',m.row_version,'self',m.auth_user_id=actor) order by m.created_at,m.id) from public.cd_thanh_vien_du_an m where public.cd_is_member_user(m.auth_user_id) and m.business_role<>'viewer') else '[]'::jsonb end);
end;$$;

-- The shared diagram layout is seen by every member, so a viewer may save only a personal layout.
create or replace function public.cd_erd_save(p_target text,p_layouts jsonb,p_expected_version integer) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare actor uuid;layout public.cd_erd_layouts;v_key text;scope record;node record;valid_names text[]:=array['DON_VI_HC','CONG_DAN','QUOC_TICH_CONG_DAN','CU_TRU','HO_GIA_DINH','THANH_VIEN_HO','THE_CAN_CUOC','QUAN_HE_NHAN_THAN','TINH_TRANG_HON_NHAN','GIAY_TO_HO_TICH','CAN_BO','HO_SO_YEU_CAU','LICH_SU_XU_LY','BIEN_DONG','TEP_DINH_KEM','THANH_VIEN_DU_AN','TAI_KHOAN_CONG_DAN','THACH_THUC_OTP','PHIEN_XAC_THUC_CONG_DAN','NHAT_KY_THAO_TAC','DOT_NHAP_DU_LIEU','DONG_NHAP'];begin
 actor:=public.cd_require_member();if p_target not in ('personal','shared') or jsonb_typeof(p_layouts)<>'object' or pg_column_size(p_layouts)>250000 then raise exception 'INVALID_LAYOUT';end if;
 if p_target='shared' and public.cd_is_viewer(actor) then raise exception 'PERMISSION_DENIED' using errcode='42501';end if;
 for scope in select key,value from jsonb_each(p_layouts) loop
  if scope.key !~ '^(core|all|neighbors:[A-Z_]+|[0-4])(:common)?$' or jsonb_typeof(scope.value)<>'object' then raise exception 'INVALID_LAYOUT';end if;
  for node in select key,value from jsonb_each(scope.value) loop
   if not node.key=any(valid_names) or jsonb_typeof(node.value)<>'object' or jsonb_typeof(node.value->'x') is distinct from 'number' or jsonb_typeof(node.value->'y') is distinct from 'number' or (node.value->>'x')::numeric not between 20 and 100000 or (node.value->>'y')::numeric not between 20 and 100000 then raise exception 'INVALID_LAYOUT';end if;
  end loop;
 end loop;
 v_key:=case when p_target='shared' then 'shared' else 'personal:'||actor::text end;
 select * into layout from public.cd_erd_layouts where layout_key=v_key for update;
 if layout.layout_key is null then
  if p_expected_version is distinct from 0 then raise exception 'LAYOUT_CONFLICT';end if;
  insert into public.cd_erd_layouts(layout_key,owner_user_id,is_shared,layouts,row_version,updated_by)
   values(v_key,case when p_target='personal' then actor end,p_target='shared',p_layouts,1,actor) on conflict(layout_key) do nothing;
  if not found then raise exception 'LAYOUT_CONFLICT';end if;
 else
  if layout.row_version is distinct from p_expected_version then raise exception 'LAYOUT_CONFLICT';end if;
  update public.cd_erd_layouts set layouts=p_layouts,row_version=row_version+1,updated_at=clock_timestamp(),updated_by=actor where layout_key=v_key;
 end if;
 if p_target='shared' then perform public.cd_audit('Lưu bố cục sơ đồ chung','layout',null,null,jsonb_build_object('target','shared'),actor);end if;
 return public.cd_erd_load(p_target);
end;$$;

revoke all on function public.cd_is_viewer(uuid) from public,anon,authenticated;
grant execute on function public.cd_is_viewer(uuid) to service_role;
commit;
