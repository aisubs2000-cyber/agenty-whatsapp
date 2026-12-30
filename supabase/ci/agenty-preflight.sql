-- Review proposal only, after agenty-bridge.sql. No schedule or grants to API users.
begin;
create function agenty_bridge.preflight(j jsonb, route jsonb) returns boolean
language sql volatile security definer set search_path='' as $$
select exists (
 select 1 from agenty_bridge.outbox o
 join agenty_bridge.routes r on r.tenant=o.tenant
 join agenty_bridge.controls g on g.tenant=o.tenant and g.thread=o.thread
 join public.conversations c on c.account_id=o.tenant and c.id=o.thread
 join public.contacts ct on ct.account_id=o.tenant and ct.id=c.contact_id
 join public.messages m on m.conversation_id=c.id and m.id=o.inbound
 where r.tenant=(route->>'tenant')::uuid and r.source='ycloud' and r.source=route->>'source'
 and r.waba=route->>'waba' and r.phone=route->>'phone' and r.ingest and r.drafts and r.dispatch
 and length(trim(r.cutoff_evidence))>0 and r.cutoff_evidence=route->>'evidence'
 and ceil(extract(epoch from r.verified_after)*1000)::bigint=(route->>'after')::bigint
 and o.tenant=(j->>'tenant')::uuid and o.thread=(j->>'thread')::uuid
 and o.id=(j->>'businessKey')::uuid and o.lease=(j->>'lease')::uuid
 and o.state='sending' and o.deadline>clock_timestamp() and o.direction='customer'
 and o.response=j->>'response' and o.reservation_id is not distinct from (j->>'reservation')
 and g.permission and not g.stopped and not g.paused and c.ai_autoreply_disabled
 and g.peer=j->>'peer' and ct.phone_normalized=substr(g.peer,2)
 and c.status='open' and c.assigned_agent_id is null and m.sender_type='customer'
 and o.customer_at>r.verified_after and o.customer_at<=g.last_customer_at
 and g.last_customer_at<=clock_timestamp() and g.last_customer_at+interval '24 hours'>clock_timestamp()
 and floor(extract(epoch from g.last_customer_at+interval '24 hours')*1000)::bigint=(j->>'expires')::bigint
);
$$;
revoke all on function agenty_bridge.preflight(jsonb,jsonb) from public,anon,authenticated,service_role;
grant execute on function agenty_bridge.preflight(jsonb,jsonb) to agenty_processor;
commit;
