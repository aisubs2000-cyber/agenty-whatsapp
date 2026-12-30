-- Isolated staging migration. Never attach a production webhook to these tables.
begin;
create schema agenty_stage;
revoke all on schema agenty_stage from public, anon, authenticated, service_role;
grant usage on schema agenty_stage to authenticated,service_role;
create table agenty_stage.routes (
  waba text not null, phone text not null, tenant uuid not null references public.accounts(id),
  primary key(waba,phone)
);
create table agenty_stage.threads(
  tenant uuid not null references public.accounts(id), peer text not null,
  staff boolean not null default false, stopped boolean not null default false,
  primary key(tenant,peer)
);
create table agenty_stage.messages(
  tenant uuid not null, peer text not null, event_id text not null, mid text not null,
  kind text not null check(kind in ('customer','app_echo')), body text not null check(length(body)<=4096),
  queued boolean not null, received_at timestamptz not null default clock_timestamp(),
  primary key(tenant,event_id), unique(tenant,kind,mid),
  foreign key(tenant,peer) references agenty_stage.threads(tenant,peer),
  check(not queued or kind='customer')
);
alter table agenty_stage.routes enable row level security;
alter table agenty_stage.threads enable row level security;
alter table agenty_stage.messages enable row level security;
revoke all on all tables in schema agenty_stage from public, anon, authenticated, service_role;
grant select on agenty_stage.threads,agenty_stage.messages to authenticated;
create policy owner_threads on agenty_stage.threads for select to authenticated
using (exists(select 1 from public.accounts a where a.id=tenant and a.owner_user_id=(select auth.uid())));
create policy owner_messages on agenty_stage.messages for select to authenticated
using (exists(select 1 from public.accounts a where a.id=tenant and a.owner_user_id=(select auth.uid())));
-- Backend only, following signature and scope checks. No account supplied by a caller.
create function agenty_stage.ingest(w text,p text,customer text,delivery text,message text,direction text,content text,action text)
returns boolean language plpgsql security definer set search_path='' as $$
declare t uuid; paused boolean;
begin
 select tenant into strict t from agenty_stage.routes where waba=w and phone=p;
 if action is null or action not in ('draft','handoff','stop') or
    coalesce(length(customer),0)=0 or coalesce(length(delivery),0)=0 or coalesce(length(message),0)=0
 then raise exception 'bad event'; end if;
 -- Serialize per tenant in this small fixture, including first-contact creation.
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(t::text,0));
 if exists(select 1 from agenty_stage.messages where tenant=t and (event_id=delivery or (kind=direction and mid=message))) then return false; end if;
 insert into agenty_stage.threads(tenant,peer,staff,stopped)
 values (t,customer,direction='app_echo' or action<>'draft',direction='customer' and action='stop')
 on conflict (tenant,peer) do update set staff=threads.staff or excluded.staff, stopped=threads.stopped or excluded.stopped
 returning staff or stopped into paused;
 if paused then update agenty_stage.messages set queued=false where tenant=t and peer=customer and queued; end if;
 insert into agenty_stage.messages(tenant,peer,event_id,mid,kind,body,queued)
 values(t,customer,delivery,message,direction,content,not paused and direction='customer');
 return true;
end $$;
revoke all on function agenty_stage.ingest(text,text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function agenty_stage.ingest(text,text,text,text,text,text,text,text) to service_role;
commit;
