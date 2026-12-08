-- Float Android personal Supabase Realtime push migration
-- Safe to run more than once. Run only in the dedicated personal-cloud project.

do $$
begin
  if to_regclass('public.push_subscriptions') is null
     or to_regclass('public.ai_phone_cloud_meta') is null then
    raise exception 'PERSONAL_PUSH_NOT_INITIALIZED: 请先部署小手机个人离线推送云，再执行此迁移。';
  end if;
end $$;

create table if not exists public.push_shell_devices (
  device_id text primary key,
  token_hash text not null,
  user_id text not null default 'owner',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

-- Upgrade the earlier shell-device table without deleting existing device records.
alter table public.push_shell_devices
  add column if not exists user_id text not null default 'owner';

create index if not exists push_shell_devices_user_idx
  on public.push_shell_devices (user_id);

alter table public.push_shell_devices enable row level security;
revoke all on table public.push_shell_devices from public, anon, authenticated;
grant usage on schema public to service_role;
grant select, insert, update, delete on table public.push_shell_devices to service_role;

update public.ai_phone_cloud_meta
   set schema_version = greatest(schema_version, 4),
       updated_at = now()
 where id = 'personal-cloud';

select
  'ok' as status,
  (select count(*) from information_schema.columns
    where table_schema = 'public'
      and table_name = 'push_shell_devices'
      and column_name = 'user_id') = 1 as has_user_id,
  (select schema_version from public.ai_phone_cloud_meta
    where id = 'personal-cloud') as schema_version;
