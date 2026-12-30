-- Manual proposal for a reviewed CRM database. Not in the migration auto-run path.
begin;
create schema agenty_bridge;
revoke all on schema agenty_bridge from public,anon,authenticated,service_role;
create role agenty_receiver nologin;
create role agenty_processor nologin;
create role agenty_reconciler nologin;
grant usage on schema agenty_bridge to agenty_receiver,agenty_processor,agenty_reconciler;
create table agenty_bridge.routes(
 tenant uuid primary key references public.accounts(id),
 source text not null, waba text not null, phone text unique not null,
 ingest boolean not null default false, drafts boolean not null default false, dispatch boolean not null default false,
 -- No inferred cutoff from ingestion, history, account quality, or route creation.
 verified_after timestamptz check(isfinite(verified_after)), cutoff_evidence text,
 unique(source,waba,phone));
create function agenty_bridge.guard_route() returns trigger language plpgsql set search_path='' as $$
begin
 if (old.source,old.tenant,old.waba,old.phone) is distinct from (new.source,new.tenant,new.waba,new.phone) then
 raise exception 'route identity is immutable';end if;return new;
end $$;
create trigger route_identity before update on agenty_bridge.routes for each row execute function agenty_bridge.guard_route();
create table agenty_bridge.controls(
 thread uuid primary key references public.conversations(id), tenant uuid not null references agenty_bridge.routes,
 last_customer_at timestamptz, peer text not null, permission boolean not null default false, proof text,
 paused boolean not null default false, stopped boolean not null default false,
 unique(tenant,peer),unique(tenant,thread),
 check(not permission or (not stopped and not paused and length(trim(proof))>0 and proof is not null)));
create table agenty_bridge.outbox(
 id uuid primary key default gen_random_uuid(), tenant uuid not null, thread uuid not null,
 seq bigint generated always as identity unique, delivery text not null, mid text not null,
 direction text not null check(direction in ('customer','agent')), inbound uuid not null references public.messages(id),customer_at timestamptz,
 state text not null check(state in ('held','queued','drafting','draft','sending','unknown','window_expired','window_unknown','accepted','sent','delivered','read','failed','suppressed')),
 attempt int not null default 0, next_at timestamptz not null default now(), lease uuid, deadline timestamptz,
 response text, remote_id text, reservation_id text, unique(tenant,delivery),unique(tenant,direction,mid),unique(tenant,remote_id),
 foreign key(tenant,thread) references agenty_bridge.controls(tenant,thread));
create index agenty_due on agenty_bridge.outbox(tenant,next_at,seq);
alter table agenty_bridge.routes enable row level security;
alter table agenty_bridge.controls enable row level security;
alter table agenty_bridge.outbox enable row level security;
revoke all on all tables in schema agenty_bridge from public,anon,authenticated,service_role;
-- Resolve by verified provider, WABA and business phone. Never by an account in the body.
create function agenty_bridge.receive(e jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare r agenty_bridge.routes%rowtype; ctrl agenty_bridge.controls%rowtype; u uuid; c uuid; t uuid; m uuid;
 k text:=e->>'kind'; sender text:=case when k='echo' then 'agent' else 'customer' end;
 verified_time timestamptz; peer_number text:=e->>'peer'; pause boolean; s text;
begin
 if k is null or k not in ('echo','customer','handoff','stop') or peer_number is null or peer_number !~ '^\+[1-9][0-9]{6,14}$'
 or peer_number=e->>'phone' or coalesce(length(e->>'body'),0) not between 1 and 4096
 or coalesce(length(e->>'delivery'),0) not between 1 and 512 or coalesce(length(e->>'mid'),0) not between 1 and 512
 then raise exception 'invalid envelope'; end if;
 select * into strict r from agenty_bridge.routes where tenant=(e->>'tenant')::uuid and source=e->>'source' and waba=e->>'waba' and phone=e->>'phone' and ingest for update;
 if exists(select 1 from agenty_bridge.outbox where tenant=r.tenant and
   (delivery=e->>'delivery' or (direction=sender and mid=e->>'mid'))) then return '"duplicate"'::jsonb; end if;
 select a.owner_user_id into strict u from public.accounts a join public.profiles p on p.user_id=a.owner_user_id
 where a.id=r.tenant and p.account_id=a.id and p.account_role='owner' for share of p;
 select id into c from public.contacts where account_id=r.tenant and phone_normalized=substr(peer_number,2) for update;
 if c is null then
 insert into public.contacts(user_id,account_id,phone) values(u,r.tenant,peer_number) returning id into c;
 end if;
 select id into t from public.conversations where account_id=r.tenant and contact_id=c for update;
 if t is null then
 insert into public.conversations(user_id,account_id,contact_id,ai_autoreply_disabled) values(u,r.tenant,c,true) returning id into t;
 end if;
 insert into agenty_bridge.controls(tenant,thread,peer) values(r.tenant,t,peer_number) on conflict(thread) do nothing;
 select * into strict ctrl from agenty_bridge.controls where tenant=r.tenant and thread=t and peer=peer_number for update;
 -- Do not substitute local receipt/queue time or a provider status timestamp.
 if sender='customer' and length(trim(r.cutoff_evidence))>0 and (e->>'customerAt')::timestamptz>r.verified_after and (e->>'customerAt')::timestamptz<=clock_timestamp() then
  verified_time:=(e->>'customerAt')::timestamptz;
  update agenty_bridge.controls set last_customer_at=greatest(last_customer_at,verified_time)
   where thread=t;
 end if;
 pause:=k<>'customer' or ctrl.paused or ctrl.stopped;
 if pause then
 update agenty_bridge.controls set paused=true,stopped=stopped or k='stop',permission=false where thread=t;
 update agenty_bridge.outbox set state='suppressed',lease=null where thread=t and state in ('queued','drafting','draft','held');
 end if;
 insert into public.messages(conversation_id,sender_type,content_text,status)
 values(t,sender,e->>'body','delivered') returning id into m;
 update public.conversations set last_message_text=e->>'body',last_message_at=clock_timestamp(),
 unread_count=coalesce(unread_count,0)+case when sender='customer' then 1 else 0 end,
 status=case when pause then 'pending' else status end where id=t and account_id=r.tenant;
 s:=case when pause then 'suppressed' when verified_time is null then 'window_unknown'
    when verified_time<=clock_timestamp()-interval '24 hours' then 'window_expired' when ctrl.permission and r.drafts then 'queued' else 'held' end;
 insert into agenty_bridge.outbox(tenant,thread,delivery,mid,direction,inbound,state,customer_at)
 values(r.tenant,t,e->>'delivery',e->>'mid',sender,m,s,verified_time);
 return to_jsonb(s);
end $$;

-- Current account required. A takeover is sticky. Opt-in needs admin evidence and cannot undo STOP.
create function public.agenty_control(target uuid,operation text,evidence text default null)
returns void language plpgsql security definer set search_path='' as $$
declare a uuid; u uuid:=auth.uid();
begin
 select account_id into strict a from public.profiles where user_id=u for share;
 if not public.is_account_member(a,'agent') then raise insufficient_privilege; end if;
 perform 1 from agenty_bridge.routes where tenant=a and ingest for update;
 if not found then raise insufficient_privilege; end if;
 perform 1 from public.conversations where account_id=a and id=target for update;
 if not found then raise insufficient_privilege; end if;
 if operation='takeover' then
 update agenty_bridge.controls set paused=true,permission=false where tenant=a and thread=target;
 if not found then raise insufficient_privilege; end if;
 update public.conversations set assigned_agent_id=u,status='pending',ai_autoreply_disabled=true where id=target;
 update agenty_bridge.outbox set state='suppressed',lease=null where thread=target and state in ('queued','drafting','draft','held');
 elsif operation='consent' and public.is_account_member(a,'admin') and length(trim(evidence)) between 1 and 128 then
 update agenty_bridge.controls set permission=true,proof=evidence where tenant=a and thread=target and not stopped and not paused;
 if not found then raise insufficient_privilege; end if;
 else raise insufficient_privilege; end if;
end $$;
revoke all on function public.agenty_control(uuid,text,text) from public,anon,service_role;
grant execute on function public.agenty_control(uuid,text,text) to authenticated;
alter table agenty_bridge.outbox add column wamid text, add unique(tenant,wamid),
 add column purpose text not null default 'service_reply',add unique(tenant,mid,purpose,direction),
 add column accepted_at timestamptz, add column updated_at timestamptz not null default now();
create table agenty_bridge.status_events(tenant uuid not null references agenty_bridge.routes, delivery text not null,
 remote_id text not null, wamid text, external_id text, outcome text not null, received_at timestamptz not null default clock_timestamp(), provider_at timestamptz, matched uuid, primary key(tenant,delivery));
alter table agenty_bridge.status_events enable row level security;
revoke all on agenty_bridge.status_events from public,anon,authenticated,service_role;
-- One lease per thread. Never reclaim a send whose outcome might be unknown.
create function agenty_bridge.take(x jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare r agenty_bridge.routes%rowtype; j agenty_bridge.outbox%rowtype; dest text; input text; expires timestamptz;
 sending boolean:=x->>'phase'='dispatch';
begin
 if coalesce(x->>'phase','') not in ('draft','dispatch') then raise exception 'bad phase'; end if;
 select * into r from agenty_bridge.routes where tenant=(x->>'tenant')::uuid and ingest
 and source=x->>'source' and waba=x->>'waba' and phone=x->>'phone' for update skip locked;
 if not found then return null; end if;
 update agenty_bridge.outbox set state=case when state='sending' then 'unknown' when attempt>=3 then 'failed' else 'queued' end,
 lease=null,updated_at=clock_timestamp() where tenant=r.tenant and state in ('drafting','sending') and deadline<=clock_timestamp();
 if not r.drafts or (sending and not r.dispatch) then return null; end if;
 select o.* into j from agenty_bridge.outbox o where o.tenant=r.tenant and o.next_at<=clock_timestamp()
 and o.state=case when sending then 'draft' else 'queued' end and not exists(
  select 1 from agenty_bridge.outbox prev where prev.thread=o.thread and prev.seq<o.seq
    and prev.state in ('queued','drafting','draft','sending','unknown'))
 order by o.seq limit 1 for update skip locked;
 if not found then return null; end if;
 select g.peer,m.content_text,g.last_customer_at+interval '24 hours' into dest,input,expires from agenty_bridge.controls g
 join public.conversations c on c.id=g.thread and c.account_id=g.tenant
 join public.contacts ct on ct.id=c.contact_id and ct.account_id=c.account_id
 join public.messages m on m.id=j.inbound and m.conversation_id=c.id
 where g.thread=j.thread and g.tenant=r.tenant and g.permission and not g.paused and not g.stopped
 and c.status='open' and c.assigned_agent_id is null and c.ai_autoreply_disabled
 and ct.phone_normalized=substr(g.peer,2) and m.sender_type='customer'
 for share of g,c,ct,m;
 if not found then
 update agenty_bridge.outbox set state='suppressed' where id=j.id;return null;
 end if;
 if r.verified_after is null or coalesce(length(trim(r.cutoff_evidence)),0)=0 or j.customer_at is null
    or j.customer_at<=r.verified_after or expires-interval '24 hours'<=r.verified_after then
  update agenty_bridge.outbox set state='window_unknown',updated_at=clock_timestamp() where id=j.id;
  return null;
 end if;
 if expires is null or clock_timestamp()>=expires then
  update agenty_bridge.outbox set state='window_expired',updated_at=clock_timestamp() where id=j.id;
  return null;
 end if;
 update agenty_bridge.outbox set state=case when sending then 'sending' else 'drafting' end,
 lease=gen_random_uuid(),attempt=attempt+1,deadline=clock_timestamp()+interval '90 seconds',updated_at=clock_timestamp()
 where id=j.id returning * into j;
 return jsonb_build_object('expires',floor(extract(epoch from expires)*1000),'id',j.id,'tenant',j.tenant,'thread',j.thread,'lease',j.lease,'peer',dest,
 'input',case when not sending then input end,'response',j.response,'reservation',j.reservation_id);
end $$;
create function agenty_bridge.finish(x jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare j agenty_bridge.outbox%rowtype; s text:=x->>'state';
begin
 perform 1 from agenty_bridge.routes where tenant=(x->>'tenant')::uuid for update;
 select * into j from agenty_bridge.outbox where tenant=(x->>'tenant')::uuid and id=(x->>'id')::uuid
 and lease=(x->>'lease')::uuid and state in ('sending','drafting') for update;
 if not found then return '"stale"'::jsonb; end if;
 if j.state='drafting' then
  if s='handoff' then
   update agenty_bridge.controls set paused=true,permission=false where thread=j.thread;
   update public.conversations set status='pending' where id=j.thread and account_id=j.tenant;
   update agenty_bridge.outbox set state='suppressed',lease=null where thread=j.thread and state in ('drafting','draft','queued','held');
   return '"suppressed"'::jsonb;
  end if;
  if s='retry' then s:=case when j.attempt<3 then 'queued' else 'failed' end;
  elsif s='draft' and length(trim(x->>'response')) between 1 and 4096 then null;
  else s:='failed';end if;
  update agenty_bridge.outbox set state=s,lease=null,updated_at=clock_timestamp(),
    response=case when s='draft' then x->>'response' end,reservation_id=x->>'reservation',
    next_at=clock_timestamp()+case when s='queued' then interval '10 seconds'*j.attempt else interval '0' end
    where id=j.id;
 else
  if s='accepted' and length(trim(x->>'remote'))>0 then
   update agenty_bridge.outbox set state=s,lease=null,remote_id=x->>'remote',wamid=x->>'wamid',
    accepted_at=clock_timestamp(),updated_at=clock_timestamp() where id=j.id;
  else
   s:=case when s='rejected' then 'failed' when s='window_expired' then 'window_expired' else 'unknown' end;
   update agenty_bridge.outbox set state=s,lease=null,updated_at=clock_timestamp() where id=j.id;
  end if;
 end if;
 return to_jsonb(s);
end $$;
-- Authenticated status events may arrive before the caller sees the send response.
-- Preserve every distinct outcome. A conflict stays unmatched for operator investigation.
create function agenty_bridge.reconcile(x jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare r agenty_bridge.routes%rowtype; j agenty_bridge.outbox%rowtype; ev agenty_bridge.status_events%rowtype; outcome text;
begin
 select * into strict r from agenty_bridge.routes where tenant=(x->>'tenant')::uuid and source=x->>'source'
 and phone=x->>'phone' and waba=x->>'waba' for update;
 if length(coalesce(x->>'remote',''))=0 or length(coalesce(x->>'delivery',''))=0 then raise exception 'missing status identifiers'; end if;
 insert into agenty_bridge.status_events(tenant,delivery,remote_id,external_id,wamid,outcome,provider_at)
 values(r.tenant,x->>'delivery',x->>'remote',x->>'external',x->>'wamid',x->>'outcome',(x->>'providerAt')::timestamptz) on conflict do nothing;
 select * into strict ev from agenty_bridge.status_events where tenant=r.tenant and delivery=x->>'delivery';
 if ev.matched is not null then return '"duplicate"'::jsonb; end if;
 select * into j from agenty_bridge.outbox where tenant=r.tenant and remote_id=ev.remote_id for update;
 if not found then
  select * into j from agenty_bridge.outbox where tenant=r.tenant and id::text=ev.external_id
    and remote_id is null and state in ('sending','unknown') for update;
 end if;
 if j.id is null or (ev.external_id is not null and ev.external_id<>j.id::text) or
    (j.wamid is not null and ev.wamid is not null and ev.wamid<>j.wamid) or
    exists(select 1 from agenty_bridge.outbox where tenant=r.tenant and wamid=ev.wamid and id<>j.id)
 then return '"unmatched"'::jsonb; end if;
 outcome:=ev.outcome;
 if outcome not in ('accepted','sent','delivered','read','failed') then return '"unmatched"'::jsonb; end if;
 if (j.state='failed' and outcome in ('delivered','read')) or (outcome='failed' and j.state in ('delivered','read'))
 then return '"unmatched"'::jsonb; end if;
 if j.state='failed' or array_position(array['accepted','sent','delivered','read'],j.state)>
 array_position(array['accepted','sent','delivered','read'],outcome) then outcome:=j.state; end if;
 update agenty_bridge.outbox set state=outcome,remote_id=ev.remote_id,wamid=coalesce(wamid,ev.wamid),
  lease=null,updated_at=clock_timestamp(),accepted_at=case when outcome<>'failed' then coalesce(accepted_at,clock_timestamp()) else accepted_at end where id=j.id;
 update agenty_bridge.status_events set matched=j.id where tenant=r.tenant and delivery=ev.delivery;
 return to_jsonb(outcome);
end $$;
revoke all on all functions in schema agenty_bridge from public,anon,authenticated,service_role;
grant execute on function agenty_bridge.receive(jsonb) to agenty_receiver;
grant execute on function agenty_bridge.take(jsonb),agenty_bridge.finish(jsonb) to agenty_processor;
grant execute on function agenty_bridge.reconcile(jsonb) to agenty_reconciler;
create function public.agenty_delivery_status(target uuid)
returns table(business_key uuid,delivery_state text,attempts int,changed_at timestamptz)
language sql stable security definer set search_path='' as $$
 select o.id,o.state,o.attempt,o.updated_at from agenty_bridge.outbox o
 join public.conversations c on c.id=o.thread and c.account_id=o.tenant
 where o.thread=target and public.is_account_member(o.tenant,'agent') order by o.seq
$$;
revoke all on function public.agenty_delivery_status(uuid) from public,anon,service_role;
grant execute on function public.agenty_delivery_status(uuid) to authenticated;
commit;
