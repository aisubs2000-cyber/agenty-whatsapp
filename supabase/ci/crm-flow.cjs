// Disposable GitHub-hosted runner only. No production host, session or provider.
const { chromium }=require('/tmp/browser/node_modules/playwright-core');
const { createClient }=require('@supabase/supabase-js');
const { execFileSync }=require('node:child_process');
const assert=require('node:assert/strict');
const origin='http://127.0.0.1:3000', api='http://127.0.0.1:54321';
assert.equal(process.env.NEXT_PUBLIC_SUPABASE_URL,api);
assert.equal(process.env.GITHUB_ACTIONS,'true');
const db=process.env.LAB_CONTAINER;
assert.match(db,/^supabase_db_wacrm$/);
function sql(query,deny=false){
 const result=require('node:child_process').spawnSync('docker',['exec','-i',db,'psql','-XAtq','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres'],{input:query,encoding:'utf8'});
 if(deny){assert.notEqual(result.status,0);assert.match(result.stderr,/permission denied|insufficient_privilege|42501/);return}
 if(result.status!==0)throw Error(result.stderr.slice(0,420));
 return result.stdout.trim();
}
const tick=()=>sql("set role agenty_fixture_worker; select agenty_lab.tick()");
const subject=(id,q)=>"set role authenticated; set request.jwt.claim.sub='"+id+"'; "+q;
const client=()=>createClient(api,process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
const email=n=>'synthetic-'+n+'@example.test';
const dummy='Fixture-only-483!'; // fixed dummy input for the disposable local auth emulator
async function seed(n){
 const apiClient=client();
 const {data,error}=await apiClient.auth.signUp({email:email(n),password:dummy});
 if(error||!data.user||!data.session)throw Error('Local signup failed '+(error?.code||'no session'));
 const id=data.user.id;
 assert.match(id,/^[a-f0-9-]{36}$/);
 const account=sql("select account_id from public.profiles where user_id='"+id+"'");
 assert.match(account,/^[a-f0-9-]{36}$/);
 return {id,account,apiClient};
}
async function login(browser,n){
 const page=await browser.newPage({viewport:{width:1440,height:960}});
 page.setDefaultTimeout(14000);
 await page.route('**/*',r=>[origin,api].includes(new URL(r.request().url()).origin)?r.continue():r.abort());
 await page.goto(origin+'/inbox');
 await page.waitForURL('**/login*');
 await page.locator('input[type=email]').fill(email(n));
 await page.locator('input[type=password]').fill(dummy);
 await page.locator('button[type=submit]').click();
 await page.waitForURL('**/dashboard*',{waitUntil:'commit'});
 await page.goto(origin+'/inbox');
 return page;
}
async function check(){
 const a=await seed('alpha'),b=await seed('beta'),member=await seed('staff');
 assert.notEqual(a.account,b.account);
 sql("insert into agenty_lab.lanes(tenant,enabled) values ('"+a.account+"',true),('"+b.account+"',true)");
 const change=role=>sql("update public.profiles set account_id='"+a.account+"',account_role='"+role+"' where user_id='"+member.id+"'");
 change('viewer');
 const rpc="select public.agenty_simulate('ask')";
 sql("set role anon; "+rpc,true);
 sql(subject(member.id,rpc),true);
 sql(subject(a.id,"select agenty_lab.tick()"),true);
 sql(subject(a.id,"select * from agenty_lab.lanes"),true);
 assert.ok((await client().rpc('agenty_simulate',{cmd:'ask'})).error);
 console.log('PASS unsigned, viewer, direct worker and private table blocked');
 const browser=await chromium.launch({channel:'chrome'});
 try{
 const page=await login(browser,'alpha');
 const state=page.getByTestId('lab-state');
 const wait=async s=>page.getByTestId('lab-state').filter({hasText:s}).waitFor();
 const press=async name=>{
   const button=page.getByTestId('lab').getByRole('button',{name,exact:true});
   const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().startsWith(origin+'/inbox'));
   await button.click();assert.equal((await response).status(),200);
   await page.waitForFunction(()=>!document.querySelector('[data-testid=lab] button')?.disabled);
 };
 const open=async()=>{await page.getByRole('button',{name:'Open CRM thread'}).click();await page.waitForURL('**/inbox?c=*');await wait('Mock drafts')};
 await wait('No booking');
 await press('Ask about WhatsApp');await wait('Queued 1');
 await press('Ask about WhatsApp');await wait('Duplicate ignored');
 const thread=sql("select thread from agenty_lab.lanes where tenant='"+a.account+"'");
 assert.match(thread,/^[a-f0-9-]{36}$/);
 const count=()=>Number(sql("select count(*) from public.messages where conversation_id='"+thread+"'"));
 assert.equal(count(),1); assert.equal(tick(),'idle');
 await open();
 const has=async text=>page.getByText(text,{exact:false}).first().waitFor();
 await has('How can Agenty help with WhatsApp?');
 const rows=async (principal,table,col,val)=>{
 const {data,error}=await principal.apiClient.from(table).select('id').eq(col,val);
 assert.equal(error,null);return data.length;
 };
 assert.equal(await rows(b,'messages','conversation_id',thread),0);
 assert.equal(await rows(b,'conversations','id',thread),0);
 assert.equal(await rows(a,'messages','conversation_id',thread),1);
 assert.ok((await b.apiClient.rpc('agenty_simulate',{cmd:'ask',tenant:a.account})).error);
 assert.ok((await a.apiClient.rpc('agenty_simulate',{cmd:'confirm'})).error);
 const beta=await login(browser,'beta');
 await beta.getByTestId('lab-state').waitFor();
 await beta.goto(origin+'/inbox?c='+thread);await beta.getByTestId('lab-state').waitFor();
 assert.equal(await beta.getByText('How can Agenty help with WhatsApp?',{exact:false}).count(),0);
 console.log('PASS real login, native inbox, duplicate, gated worker, offer required, cross-account REST and browser');
 sql("update agenty_lab.lanes set worker_enabled=true");
 sql("create function agenty_lab.fail_bot() returns trigger language plpgsql as $$ begin if new.sender_type='bot' then raise exception 'test failure'; end if; return new; end $$; create trigger fail_bot before insert on public.messages for each row execute function agenty_lab.fail_bot()");
 assert.equal(tick(),'retry'); assert.equal(count(),1);
 sql("drop trigger fail_bot on public.messages");
 await new Promise(resolve=>setTimeout(resolve,1150));
 assert.equal(tick(),'done');assert.equal(tick(),'idle');assert.equal(count(),2);
 await page.reload();await has('Agenty can answer WhatsApp questions');
 await press('Request a time');await wait('Queued 1');assert.equal(tick(),'done');
 await page.reload();await wait('Time offered');
 await press('Confirm 10 am');await wait('Queued 1');assert.equal(tick(),'done');
 await page.reload();await wait('Mock booking confirmed');await has('Sample booking confirmed');
 assert.equal(count(),6);
 console.log('PASS persisted retry, mock AI draft, explicit booking confirmation and reload');
 const staff=await login(browser,'staff');
 await staff.getByText('Simulation unavailable').waitFor();
 change('agent');
 await staff.reload();await staff.getByTestId('lab-state').waitFor();
 await staff.getByTestId('lab').getByText('Take over',{exact:true}).click();
 await staff.getByTestId('lab-state').filter({hasText:'Staff in control'}).waitFor();
 assert.equal(sql("select assigned_agent_id from public.conversations where id='"+thread+"'"),member.id);
 await press('Simulate app reply');await wait('Staff in control');
 await press('Simulate STOP');await wait('Opted out');
 await press('Ask about training');assert.equal(tick(),'idle');
 await page.reload();await wait('Opted out');await wait('Mock booking confirmed');
 await has('Do you offer training?');
 assert.equal(count(),10);
 assert.equal(sql("select count(*) from public.messages where conversation_id='"+thread+"' and sender_type='bot'"),'3');
 change('viewer');await staff.reload();await staff.getByText('Simulation unavailable').waitFor();
 assert.equal((await b.apiClient.rpc('agenty_simulate',{cmd:'ask'})).error,null);
 assert.equal((await b.apiClient.rpc('agenty_simulate',{cmd:'stop'})).error,null);
 assert.equal(tick(),'idle');
 assert.equal(count(),10);
 console.log('PASS same-account viewer denial, agent eligibility, staff ownership, app echo, STOP cancels pending and future work, same event ID across tenants, role revocation');
 }finally{await browser.close()}
}
check().catch(e=>{console.error(e.name,String(e.message).split('\n').slice(0,4).join(' ').slice(0,340));process.exitCode=1});
