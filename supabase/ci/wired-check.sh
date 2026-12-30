#!/usr/bin/env bash
# Only a disposable hosted runner. Uses its built-in Node and PostgreSQL, no installs.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
umask 077
export PATH="$(pg_config --bindir):/usr/bin:/bin"
base=$(mktemp -d /tmp/agenty-bridge.XXXXXXXX)
export PGHOST="$base" PGUSER=postgres PGDATABASE=postgres
unset PGHOSTADDR PGOPTIONS PGPASSWORD PGSERVICE PGPORT
trap 'if test -f "$base/db/postmaster.pid";then pg_ctl -D "$base/db" -m fast -w stop >/dev/null;fi;rm -rf -- "$base"' EXIT
initdb -D "$base/db" -U postgres --encoding=UTF8 --locale=C -A trust >/dev/null
pg_ctl -D "$base/db" -l "$base/db.log" -o "-h '' -k $base -c unix_socket_permissions=0700" -w start >/dev/null
sql(){ psql -XqAt -v ON_ERROR_STOP=1 "$@"; }
sql <<'SQL'
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
grant usage on schema auth to authenticated,anon;
create table accounts(id uuid primary key, owner_user_id uuid);
create table profiles(user_id uuid primary key,account_id uuid,account_role text);
create function public.is_account_member(uuid,text) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select from public.profiles where user_id=auth.uid() and account_id=$1
 and array_position(array['viewer','agent','admin','owner'],account_role)>=array_position(array['viewer','agent','admin','owner'],$2))
$$;
create table contacts(id uuid primary key default gen_random_uuid(),user_id uuid,account_id uuid,phone text,
 phone_normalized text generated always as (substr(phone,2)) stored);
create table conversations(id uuid primary key default gen_random_uuid(),user_id uuid,account_id uuid,contact_id uuid,
 ai_autoreply_disabled boolean,status text default 'open',assigned_agent_id uuid,last_message_text text,last_message_at timestamptz,unread_count int default 0);
create table messages(id uuid primary key default gen_random_uuid(),conversation_id uuid,sender_type text,content_text text,
 ai_generated boolean default false,status text,created_at timestamptz default clock_timestamp());
grant select on conversations,messages to authenticated;
alter table conversations enable row level security;
alter table messages enable row level security;
create policy own_thread on conversations for select to authenticated using(public.is_account_member(account_id,'agent'));
create policy own_message on messages for select to authenticated using(exists(select from public.conversations where id=conversation_id));
SQL
sql -f supabase/ci/agenty-bridge.sql
sql -f supabase/ci/agenty-mock-bridge.sql
nodebin=$(find /opt/hostedtoolcache/node -path '*/x64/bin/node' | sort -V | tail -1)
"$nodebin" --version
"$nodebin" --experimental-strip-types supabase/ci/wired-check.mjs
