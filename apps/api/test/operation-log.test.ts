import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase, transaction } from '../src/database.ts';
import { createApp } from '../src/app.ts';

test('记录成功、拒绝、并发与幂等重试，同一业务变更能关联到已验证的独立会话', async t => {
  const db = openDatabase(':memory:'), app = createApp(db);
  t.after(() => app.close());
  const root='/wbctraining/admin/api';
  const login=async () => (await app.inject({method:'POST',url:root+'/session',payload:{password:'wbc-demo-2026'}})).json().token;
  const [first,second]=await Promise.all([login(),login()]);
  const key='sensitive-test-key', phone='13900000001';
  const write=(token:string)=>app.inject({method:'POST',url:root+'/accounts/parent/ledger',
    headers:{authorization:'Bearer '+token},payload:{source:'SMALL',kind:'ADJUST',minutes:-60,reason:'验收',requestKey:key}});
  const [a,b]=await Promise.all([write(first),write(second)]);
  assert.equal(a.statusCode,200);assert.equal(b.json().id,a.json().id);
  await app.inject({url:'/api/me/account?q='+phone});
  await app.inject({url:root+'/accounts/parent?year=2026&q='+phone,headers:{authorization:'Bearer '+first}});
  await app.inject({url:'/api/admin/anywhere/'+phone});
  await app.inject({method:'POST',url:root+'/session',headers:{'content-type':'application/json'},payload:'{'});
  const events=db.prepare("SELECT * FROM operation_events WHERE phase='finish' ORDER BY id").all();
  assert.equal(events.length,8);
  assert.equal(db.prepare("SELECT count(*) AS n FROM operation_events WHERE phase='start'").get()?.n,8);
  assert.equal(events.filter(e=>e.status===401).length,1);assert.equal(events.filter(e=>e.status===400).length,1);
  const writes=events.filter(e=>String(e.route).endsWith('/ledger'));
  assert.equal(writes.length,2);assert.equal(new Set(writes.map(e=>e.session_ref)).size,2);
  assert.ok(writes.every(e=>e.actor==='web-admin' && e.session_ref));
  const trace=db.prepare('SELECT * FROM hour_trace WHERE id=?').get(a.json().id)!;
  assert.equal(trace.trace_actor,'web-admin');assert.ok(writes.some(e=>e.request_id===trace.request_id));
  assert.ok(events.some(e=>e.scope==='{"id":"parent","year":"2026"}'));
  const logs=JSON.stringify(events)+JSON.stringify(db.prepare('SELECT * FROM business_changes').all());
  for(const value of [first,second,key,phone,'wbc-demo-2026']) assert.ok(!logs.includes(value));
});

test('课时与审计同事务提交，原记录拒绝修改、删除及替换', () => {
  const db=openDatabase(':memory:');
  try {
    const insert=()=>db.exec("INSERT INTO users VALUES ('test')");
    assert.throws(()=>transaction(db,()=>{insert();throw Error('rolled back');}));
    assert.equal(db.prepare('SELECT count(*) AS n FROM business_changes').get()?.n,0);
    insert();
    for(const table of ['hour_entries','audit_logs','ledger','business_changes','operation_events','change_origins'])
      assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name IN (?,?)")
        .get('immutable_'+table+'_UPDATE','immutable_'+table+'_DELETE')?.n,2);
    db.exec("INSERT INTO audit_logs(actor,action,entity_id,created_at) VALUES ('actor','TEST','target','time')");
    for(const sql of ["UPDATE audit_logs SET action='changed'","DELETE FROM audit_logs",
      "INSERT OR REPLACE INTO audit_logs VALUES (1,'new','TEST','target','time')"])
      assert.throws(()=>db.exec(sql),/Append-only/);
    db.exec("INSERT INTO players(id) VALUES ('p'); INSERT INTO hour_entries(id,player_id,source,year,kind,delta,minutes,reason,created_at) VALUES (1,'p','SMALL',0,'CREDIT',60,60,'test','time')");
    for(const sql of ["UPDATE hour_entries SET delta=0","DELETE FROM hour_entries","INSERT OR REPLACE INTO hour_entries SELECT * FROM hour_entries"])
      assert.throws(()=>db.exec(sql),/Append-only/);
  } finally {db.close();}
});
