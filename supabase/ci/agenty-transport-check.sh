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
create schema storage;
create schema extensions;
create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb default '{}',created_at timestamptz default now());
create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
create function auth.role() returns text language sql stable as $$select current_user::text$$;
grant usage on schema auth to authenticated,anon;
create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
create table storage.objects(id uuid primary key,bucket_id text,name text,owner uuid);
create function storage.foldername(text) returns text[] language sql as $$select string_to_array($1,'/')$$;
create publication supabase_realtime;
SQL
export PGOPTIONS='-c client_min_messages=warning'
for n in {001..029} 033 034 035 036 066;do
 file=(supabase/migrations/"$n"_*.sql)
 echo "Applying ${file[0]}"
 sql -f "${file[0]}" >/dev/null
done
sql <<'SQL'
grant select on public.profiles,public.accounts,public.messages,public.conversations,public.contacts to authenticated;
insert into auth.users(id,email) values('10000000-0000-4000-8000-000000000001','one@example.test'),('10000000-0000-4000-8000-000000000002','two@example.test');
SQL
sql -f supabase/ci/agenty-bridge.sql
nodebin=$(find /opt/hostedtoolcache/node -path '*/x64/bin/node' | sort -V | tail -1)
"$nodebin" --version
"$nodebin" --experimental-strip-types supabase/ci/transport-check.mjs
