# Run only in the disposable cluster initialized by db.sh
query -f inbox.sql
query <<'SQL'
insert into agenty_stage.routes values
('w1','p1','00000000-0000-4000-8000-000000000001'),
('w2','p2','00000000-0000-4000-8000-000000000002');
SQL
ingest="select agenty_stage.ingest('w1','p1','peer','evt','mid','customer','first','draft')"
for r in anon authenticated;do
 denied "$r" "$ingest" 'permission denied'
 denied "$r" 'select * from agenty_stage.routes' 'permission denied'
 denied "$r" "update agenty_stage.messages set queued=true" 'permission denied'
 denied "$r" "delete from agenty_stage.threads" 'permission denied'
 denied "$r" "insert into agenty_stage.threads(tenant,peer) values('$account','fake')" 'permission denied'
done
denied anon 'select * from agenty_stage.messages' 'permission denied'
denied anon 'select * from agenty_stage.threads' 'permission denied'
denied service_role 'select * from agenty_stage.messages' 'permission denied'
denied service_role "select agenty_stage.ingest('w1','p2','peer','evt','mid','customer','invalid','draft')" 'no rows'
denied service_role "select agenty_stage.ingest('w1','p1','bad','err','err','invalid','invalid','draft')" 'check constraint'
test "$(query -c 'select count(*) from agenty_stage.threads')" = 0
pids=()
for i in {1..8};do
 query -c "set role service_role; $ingest" >"$base/claim-$i" &
 pids+=("$!")
done
for pid in "${pids[@]}"; do wait "$pid";done
test "$(cat "$base"/claim-* | grep -cx t)" = 1
test "$(cat "$base"/claim-* | grep -cx f)" = 7
test "$(query -c "set role service_role; select agenty_stage.ingest('w1','p1','peer','evt2','mid','customer','duplicate','stop')")" = f
query <<'SQL'
set role service_role;
select agenty_stage.ingest('w2','p2','peer','evt','mid','customer','second','draft');
select agenty_stage.ingest('w1','p1','peer','evt3','echo','app_echo','staff','draft');
select agenty_stage.ingest('w1','p1','peer','evt4','stop','customer','stop','stop');
select agenty_stage.ingest('w1','p1','peer','evt5','later','customer','later','draft');
select agenty_stage.ingest('w2','p2','peer2','ask','ask','customer','human','handoff');
SQL
for who in "$owner" "$other" ""; do
 scope="set role authenticated; set request.jwt.claim.sub='$who';"
 result=$(query -c "$scope select count(*),count(*) filter(where queued),count(*) filter(where body='second') from agenty_stage.messages")
 threads=$(query -c "$scope select count(*),count(*) filter(where staff),count(*) filter(where stopped) from agenty_stage.threads")
 if [[ "$who" == "$owner" ]]; then
  test "$result" = '4|0|0'; test "$threads" = '1|1|1'
 elif [[ "$who" == "$other" ]];then
  test "$result" = '2|1|1'; test "$threads" = '2|1|0'
 else
  test "$result" = '0|0|0'; test "$threads" = '0|0|0'
 fi
done
echo 'Inbox PostgreSQL passed: two owners isolated, anonymous and forged access rejected, missing subject empty, one of eight concurrent deliveries, rollback, echo, handoff and opt-out.'
