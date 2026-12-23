-- Managed administrator invitations; legacy administrator configuration is unchanged.
create table public.pgc_admin_accounts (
  email text primary key check (email = lower(email)),
  name text not null,
  role text not null check (role in ('admin','director')),
  status text not null default 'invited' check (status in ('invited','active','revoked')),
  invite_id uuid not null default gen_random_uuid(),
  temporary_password_hash text,
  invite_expires_at timestamptz not null,
  password_hash text,
  totp_ciphertext text,
  last_totp_step bigint not null default -1,
  enrolled_at timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  attempt_window timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint pgc_admin_account_complete check (
    (status = 'invited' and temporary_password_hash is not null and password_hash is null and totp_ciphertext is null)
    or (status = 'active' and temporary_password_hash is null and password_hash is not null and totp_ciphertext is not null and enrolled_at is not null)
    or status = 'revoked'
  )
);
alter table public.pgc_admin_accounts enable row level security;
revoke all on public.pgc_admin_accounts from public, anon, authenticated;
grant select, insert, update, delete on public.pgc_admin_accounts to service_role;

-- Atomic persistent, per-account throttling, including setup attempts.
create function public.pgc_admin_auth_attempt(p_email text)
returns setof public.pgc_admin_accounts
language sql security invoker set search_path = ''
as $$
  update public.pgc_admin_accounts
  set attempts = case when attempt_window <= now() - interval '15 minutes' then 1 else attempts + 1 end,
      attempt_window = case when attempt_window <= now() - interval '15 minutes' then now() else attempt_window end
  where email = lower(p_email) and status <> 'revoked'
    and (attempt_window <= now() - interval '15 minutes' or attempts < 10)
  returning *;
$$;
revoke all on function public.pgc_admin_auth_attempt(text) from public, anon, authenticated;
grant execute on function public.pgc_admin_auth_attempt(text) to service_role;
notify pgrst, 'reload schema';
