-- Disposable isolated databases only, after agenty-bridge.sql. Never install in production.
begin;
create schema agenty_mock;
revoke all on schema agenty_mock from public,anon,authenticated,service_role;
create table agenty_mock.calendar(
 tenant uuid,thread uuid,reservation_id text not null check(reservation_id ~ '^mock-[a-z0-9]+$'),
 starts_at timestamptz not null check(isfinite(starts_at)),confirmed boolean not null default false,
 primary key(tenant,thread), foreign key(tenant,thread) references agenty_bridge.controls(tenant,thread));
revoke all on agenty_mock.calendar from public,anon,authenticated,service_role;
alter table agenty_bridge.routes add constraint mock_no_send
 check(source<>'mock' or (not dispatch and phone ~ '^\+120255501[0-9]{2}$'));
create function public.agenty_mock_bridge(op text,payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 a uuid; r agenty_bridge.routes%rowtype; c agenty_bridge.controls%rowtype;
 j agenty_bridge.outbox%rowtype; cal agenty_mock.calendar%rowtype;
 m text:=payload->>'mid'; k text; expected text; result jsonb; stamp text;
begin
 select account_id into strict a from public.profiles where user_id=auth.uid() for share;
 if a is null or (payload->>'tenant') is distinct from a::text or
 public.is_account_member(a,'agent') is not true then raise insufficient_privilege; end if;
 select * into strict r from agenty_bridge.routes where tenant=a and source='mock' and verified_after is not null and length(trim(cutoff_evidence))>0 and ingest and drafts and not dispatch for update;
 select * into c from agenty_bridge.controls where tenant=a and peer='+12025550135' for update;
 if op='snapshot' then
 return jsonb_build_object('tenant',a,'onboardedAtMs',ceil(extract(epoch from r.verified_after)*1000)::bigint,'phone',r.phone,'waba',r.waba,'source',r.source,'thread',c.thread,
 'permission',c.permission,'staff',c.paused,'stopped',c.stopped,
 'pending',(select count(*) from agenty_bridge.outbox where tenant=a and thread=c.thread and state in ('queued','drafting')),
 'dead',(select count(*) from agenty_bridge.outbox where tenant=a and thread=c.thread and state='failed'),
 'requested',exists(select from agenty_bridge.outbox where tenant=a and thread=c.thread and mid='book'),
 'booked',exists(select from agenty_mock.calendar b join agenty_bridge.outbox o using(tenant,thread,reservation_id)
 where b.tenant=a and b.thread=c.thread and b.confirmed and o.state='suppressed' and o.response is not null));
 elsif op='receive' then
 expected:=case m
 when 'start' then 'Use this synthetic conversation for the demo.'
 when 'ask' then 'How can WhatsApp AI help my team?'
 when 'reception' then 'Can a receptionist answer calls?'
 when 'integration' then 'How can you connect inventory and sales?'
 when 'automation' then 'How can we automate spreadsheets?'
 when 'custom' then 'Can you build custom assistants?'
 when 'search' then 'What is AI search visibility?'
 when 'later' then 'How do you train teams?'
 when 'book' then 'I would like a free consultation.'
 when 'confirm' then 'Has a reservation been confirmed?'
 when 'human' then 'Human please'
 when 'echo' then '[Simulated app reply] Staff will take it from here.'
 when 'stop' then 'STOP'
 when 'after' then 'Can I ask another question?'
 end;
 k:=case m when 'human' then 'handoff' when 'echo' then 'echo' when 'stop' then 'stop' else 'customer' end;
 if expected is null or payload->>'body' is distinct from expected or payload->>'kind' is distinct from k or
 payload->>'peer' is distinct from '+12025550135' or payload->>'delivery' is distinct from ('mock-'||m)
 or (m='start' and public.is_account_member(a,'admin') is not true) or (m<>'start' and c.thread is null)
 then raise insufficient_privilege;end if;
 if r.verified_after is null or (payload->>'customerAt')::timestamptz<=r.verified_after then payload:=payload-'customerAt';end if;
 result:=agenty_bridge.receive(payload);
 if m='start' and result='"held"'::jsonb then
 perform public.agenty_control((select thread from agenty_bridge.controls where tenant=a and peer='+12025550135'),'consent','Synthetic sample only');
 end if;
 return result;
 elsif op='takeover' then
 perform public.agenty_control(c.thread,'takeover');return 'true'::jsonb;
 elsif op='take' and payload->>'phase'='draft' then
 return agenty_bridge.take(jsonb_build_object('tenant',a,'phone',r.phone,'source',r.source,'waba',r.waba,'phase','draft'));
 elsif op in ('calendar','finish') then
 select * into strict j from agenty_bridge.outbox where tenant=a and thread=c.thread and id=(payload->>'id')::uuid
 and state='drafting' and deadline>clock_timestamp() for update;
 if j.mid in ('book','confirm') and exists(select from agenty_bridge.outbox where tenant=a and thread=c.thread and mid='book') then
 select * into cal from agenty_mock.calendar where tenant=a and thread=c.thread and confirmed for share;
 stamp:=to_char(cal.starts_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
 end if;
 if op='calendar' then
 if payload->>'thread' is distinct from c.thread::text then raise insufficient_privilege;end if;
 if cal.reservation_id is null then return '{"state":"pending"}'::jsonb;end if;
 return jsonb_build_object('tenant',a,'thread',c.thread,'businessKey',j.id,'state','confirmed','reservationId',cal.reservation_id,'start',stamp);
 end if;
 if coalesce(payload->>'state','') not in ('draft','handoff','failed','retry') or j.lease::text is distinct from payload->>'lease' then raise insufficient_privilege;end if;
 if payload->>'state'='draft' then
 expected:=case j.mid
 when 'ask' then 'Agenty can answer routine WhatsApp questions, check a connected calendar and hand complex requests to your team. What do customers ask most often?
https://github.com/aisubs2000-cyber/agenty-website/blob/main/site/services/whatsapp-ai.html'
 when 'reception' then 'Agenty builds Arabic and English phone receptionists that can answer calls and arrange appointments. Which calls would you like help with?
https://github.com/aisubs2000-cyber/agenty-website/blob/main/site/services/receptionist.html'
 when 'integration' then 'Agenty connects sales, inventory and accounting tools so teams can update information in one place. Which two tools need to stay in sync?
https://github.com/aisubs2000-cyber/agenty-website/blob/main/site/services/systems-integration.html'
 when 'automation' then 'Agenty can automate repetitive steps across email, spreadsheets and business software while staff retain approval decisions. Which step takes the most time?
https://github.com/aisubs2000-cyber/agenty-website/blob/main/site/services/business-automation.html'
 when 'custom' then 'Agenty builds assistants around your documents, tools and business rules. What should the assistant help your team decide?
https://github.com/aisubs2000-cyber/agenty-website/blob/main/site/services/custom-ai-development.html'
 when 'search' then 'Agenty helps businesses improve their visibility in AI answers across ChatGPT, Google AI and Claude. Which service do you want people to find?
https://github.com/aisubs2000-cyber/agenty-website/blob/main/site/services/aeo.html'
 when 'later' then 'Agenty runs hands-on workshops and builds practical guides around recurring tasks. Which team would you like to train?
https://github.com/aisubs2000-cyber/agenty-website/blob/main/site/services/ai-enablement.html'
 when 'book' then coalesce('Your reservation is confirmed for '||stamp||'.','I can’t verify a reservation. A team member can help you request a free 30-minute consultation.')
 when 'confirm' then coalesce('Your reservation is confirmed for '||stamp||'.','I can’t verify a reservation. A team member can help you request a free 30-minute consultation.')
 end;
 if expected is null or payload->>'response' is distinct from expected or payload->>'reservation' is distinct from cal.reservation_id
 then raise insufficient_privilege;end if;
 else payload:=payload-'reservation'-'response';end if;
 result:=agenty_bridge.finish(payload);
 if result='"draft"'::jsonb then
 update agenty_bridge.outbox set state='suppressed' where id=j.id and tenant=a;
 expected:='[Mock draft only] '||expected;
 insert into public.messages(conversation_id,sender_type,content_text,ai_generated,status) values(c.thread,'bot',expected,true,'delivered');
 update public.conversations set last_message_text=expected,last_message_at=clock_timestamp() where id=c.thread and account_id=a;
 end if;
 return result;
 end if;
 raise insufficient_privilege;
end $$;
revoke all on function public.agenty_mock_bridge(text,jsonb) from public,anon,service_role;
grant execute on function public.agenty_mock_bridge(text,jsonb) to authenticated;
notify pgrst,'reload schema';
commit;
