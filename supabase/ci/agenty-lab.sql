-- Opt-in fixture migration for a disposable clone only. Never auto-applied.
begin;
create schema agenty_lab;
revoke all on schema agenty_lab from public, anon, authenticated, service_role;
create role agenty_fixture_worker nologin;
grant usage on schema agenty_lab to agenty_fixture_worker;
create table agenty_lab.lanes(
 tenant uuid primary key references public.accounts(id) on delete cascade,
 enabled boolean not null default false, worker_enabled boolean not null default false,
 thread uuid unique references public.conversations(id) on delete cascade,
 staff boolean not null default false, stopped boolean not null default false,
 offered boolean not null default false, booked boolean not null default false,
 check(not stopped or staff), check(not (offered and booked))
);
create table agenty_lab.jobs(
 id bigint generated always as identity primary key,
 tenant uuid not null references agenty_lab.lanes(tenant) on delete cascade,
 event text not null, unique(tenant,event),
 actor uuid not null, state text not null check(state in ('ready','done','suppressed','dead')),
 attempts int not null default 0, available timestamptz not null default clock_timestamp()
);
create index lab_ready on agenty_lab.jobs(available,id) where state='ready';
alter table agenty_lab.jobs enable row level security;
alter table agenty_lab.lanes enable row level security;
revoke all on all tables in schema agenty_lab from public,anon,authenticated,service_role,agenty_fixture_worker;
-- No tenant, recipient, free text, slot or delivery ID from the browser. One fixed scenario per lane.
create function public.agenty_simulate(cmd text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 uid uuid:=auth.uid(); a uuid; lane agenty_lab.lanes%rowtype;
 cid uuid; new_job bigint; body text; pause boolean; echo boolean; duplicate boolean:=false;
begin
 select account_id into a from public.profiles where user_id=uid for share;
 if a is null or not public.is_account_member(a,'agent') then raise insufficient_privilege; end if;
 select * into lane from agenty_lab.lanes where tenant=a and enabled for update;
 if not found then raise insufficient_privilege; end if;
 if lane.thread is not null and not exists(select 1 from public.conversations c join public.contacts k on k.id=c.contact_id
 where c.id=lane.thread and c.account_id=a and k.account_id=a and k.phone='+12025550130') then raise insufficient_privilege; end if;
 if cmd is distinct from 'read' then
   body:=case cmd
    when 'ask' then 'How can Agenty help with WhatsApp?'
    when 'book' then 'Please book a free consultation.'
    when 'confirm' then 'Confirm the offered 10 am consultation.'
    when 'human' then 'I would like a person.'
    when 'echo' then '[Simulated staff] I can help with that.'
    when 'stop' then 'STOP'
    when 'later' then 'Do you offer training?' end;
   if body is null then raise exception 'unsupported fixture'; end if;
   echo:=cmd='echo';
   pause:=lane.staff or lane.stopped or cmd in ('human','stop','echo');
   insert into agenty_lab.jobs(tenant,event,actor,state) values(a,cmd,uid,case when pause then 'suppressed' else 'ready' end)
   on conflict (tenant,event) do nothing returning id into new_job;
   duplicate:=new_job is null;
   if not duplicate then
     if cmd='confirm' and (not lane.offered or pause) then raise exception 'no active offer'; end if;
     if lane.thread is null then
       insert into public.contacts(user_id,account_id,phone,name) values(uid,a,'+12025550130','Agenty simulation') returning id into cid;
       insert into public.conversations(user_id,account_id,contact_id,ai_autoreply_disabled)
        values(uid,a,cid,true) returning id into lane.thread;
     end if;
     update agenty_lab.lanes set thread=lane.thread,staff=pause,stopped=stopped or cmd='stop',offered=offered and not pause
      where tenant=a returning * into lane;
     if pause then update agenty_lab.jobs set state='suppressed' where tenant=a and state='ready'; end if;
     insert into public.messages(conversation_id,sender_type,content_text,status)
       values(lane.thread,case when echo then 'agent' else 'customer' end,body,'delivered');
     update public.conversations set last_message_text=body,last_message_at=clock_timestamp(),
       unread_count=coalesce(unread_count,0)+case when echo then 0 else 1 end,
       status=case when pause then 'pending' else 'open' end,
       assigned_agent_id=case when cmd in ('human','echo') then uid else assigned_agent_id end
       where id=lane.thread and account_id=a;
   end if;
 end if;
 return jsonb_build_object('thread',lane.thread,'duplicate',duplicate,'staff',lane.staff,'stopped',lane.stopped,
    'booked',lane.booked,'offered',lane.offered,'pending',(select count(*) from agenty_lab.jobs where tenant=a and state='ready'),
    'dead',(select count(*) from agenty_lab.jobs where tenant=a and state='dead'));
end $$;
revoke all on function public.agenty_simulate(text) from public, anon, service_role;
grant execute on function public.agenty_simulate(text) to authenticated;
-- One atomic tick. Claim the lane before touching its jobs, like ingress.
-- Process no external side effects. A connection loss rolls back the entire claim.
create function agenty_lab.tick() returns text language plpgsql security definer set search_path='' as $$
declare lane agenty_lab.lanes%rowtype; j agenty_lab.jobs%rowtype; body text;
begin
 select l.* into lane from agenty_lab.lanes l join lateral
   (select id,available from agenty_lab.jobs where tenant=l.tenant and state='ready' order by id limit 1) h on true
 where l.enabled and l.worker_enabled and h.available<=clock_timestamp()
 order by h.id limit 1 for update of l skip locked;
 if not found then return 'idle'; end if;
 select * into strict j from agenty_lab.jobs where tenant=lane.tenant and state='ready' order by id limit 1 for update;
 if lane.staff or lane.stopped or not exists(select 1 from public.profiles where user_id=j.actor and account_id=j.tenant
     and account_role in ('owner','admin','agent') for share)
    or not exists(select 1 from public.conversations c join public.contacts k on k.id=c.contact_id
       where c.id=lane.thread and c.account_id=j.tenant and k.account_id=j.tenant and k.phone='+12025550130'
       and c.ai_autoreply_disabled and c.status='open' and c.assigned_agent_id is null for share of c,k) then
   update agenty_lab.jobs set state='suppressed' where id=j.id; return 'suppressed';
 end if;
 begin
   if j.event='book' then
    update agenty_lab.lanes set offered=true where tenant=j.tenant;
    body:='Free 30-minute Google Meet on Sunday 3 January 2027 at 10 am Qatar time. Confirm this sample slot?';
   elsif j.event='confirm' and lane.offered and not lane.booked then
    update agenty_lab.lanes set offered=false,booked=true where tenant=j.tenant;
    body:='Sample booking confirmed for 10 am Qatar time. No invite sent.';
   elsif j.event='ask' then
    body:='Agenty can answer WhatsApp questions from approved business information and hand complex requests to staff.';
   elsif j.event='later' then body:='Agenty offers practical AI workshops for teams.';
   else raise exception 'invalid state'; end if;
   body:='[Simulation draft] '||body;
   insert into public.messages(conversation_id,sender_type,content_text,ai_generated) values(lane.thread,'bot',body,true);
   update public.conversations set last_message_text=body,last_message_at=clock_timestamp() where id=lane.thread and account_id=j.tenant;
   update agenty_lab.jobs set state='done',attempts=attempts+1 where id=j.id;
   return 'done';
 exception when others then
   update agenty_lab.jobs set state=case when attempts>=2 then 'dead' else 'ready' end,
     attempts=attempts+1,available=clock_timestamp()+interval '1 second'*(attempts+1) where id=j.id;
   return 'retry';
 end;
end $$;
revoke all on function agenty_lab.tick() from public,anon,authenticated,service_role;
grant execute on function agenty_lab.tick() to agenty_fixture_worker;
notify pgrst,'reload schema';
commit;
