begin;
-- Lecturers review the project from the roster without owning a report section.
-- A roster row with vai_tro_nhom='Giảng viên' is a member like a viewer; its business_role decides what it may do.
create or replace function public.cd_is_member_user(p_user uuid) returns boolean
language sql stable security definer set search_path=pg_catalog,public as $$
  select p_user is not null and exists(
    select 1 from public.cd_thanh_vien_du_an m
    where m.auth_user_id=p_user and m.trang_thai='hoat_dong'
      and (m.business_role='viewer' or m.vai_tro_nhom='Giảng viên'
           or exists(select 1 from public.sections s where s.slug in ('phan1','phan2','phan3') and s.owner_id=p_user))
  );
$$;
commit;
