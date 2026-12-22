import assert from 'node:assert/strict';
import test from 'node:test';
import { staffReadAffected } from '../src/lib/staff-read-dependencies.ts';

test('用户列表只依赖账号角色和教练姓名，与队员资料和关联无关', () => {
  const read = '/api/admin/account-roles?role=coach&page=1&q=Peng';
  for (const write of ['coaches/c1', 'account-roles/u1'])
    assert.ok(staffReadAffected('/api/admin/' + write, read));
  for (const write of ['parents/p1/profile', 'registrations/p1/review', 'player-links/p1', 'coaches/c1/hours'])
    assert.equal(staffReadAffected('/api/admin/' + write, read), false);
});

test('队员资料更新使相关姓名与目标详情失效，保留其他队员与教练的详情',()=>{
  const changed='/api/admin/parents/player-a/profile';
  for (const read of ['parents?q=07','parents/player-a','accounts/player-a?year=2026','bookings?date=2026-12-10',
    'player-links?playerId=player-a','registrations?page=1','player-search?q=07','classes?date=2026-12-10'])
    assert.ok(staffReadAffected(changed,'/api/admin/'+read),read);
  for (const read of ['parents/player-b','accounts/player-b','player-links?playerId=player-b','coaches','context','announcements'])
    assert.equal(staffReadAffected(changed,'/api/admin/'+read),false,read);
});

test('审核结果使对应队员的课时操作权限和名单失效，不影响另一人的课时',()=>{
  const write='/api/admin/registrations/p1/review';
  assert.ok(staffReadAffected(write,'/api/admin/accounts/p1?year=2027'));
  assert.ok(staffReadAffected(write,'/api/admin/parents?profile=submitted&page=2'));
  assert.equal(staffReadAffected(write,'/api/admin/accounts/p2?year=2027'),false);
});

test('转课后刷新课表、预约、课时和导出，充值后重新核对预览',()=>{
  const path='/api/admin/class-sessions/lesson/conversion';
  for (const read of ['classes?date=2026-12-23','schedule','bookings','accounts/p','parents/p','exports','overview'])
    assert.ok(staffReadAffected(path,'/api/admin/'+read));
  assert.ok(staffReadAffected('/api/admin/accounts/p/ledger',path));
  assert.ok(staffReadAffected('/api/admin/bookings',path));
  assert.equal(staffReadAffected(path,'/api/admin/coaches'),false);
});
