import assert from 'node:assert/strict';
import test from 'node:test';
import { staffReadAffected } from '../src/lib/staff-read-dependencies.ts';

test('队员资料更新使相关姓名与目标详情失效，保留其他队员与教练的详情',()=>{
  const changed='/api/admin/parents/player-a/profile';
  for (const read of ['parents?q=07','parents/player-a','accounts/player-a?year=2026','bookings?date=2026-12-10',
    'player-links?playerId=player-a','registrations?page=1','player-search?q=07','classes?date=2026-12-10'])
    assert.ok(staffReadAffected(changed,'/api/admin/'+read),read);
  for (const read of ['parents/player-b','accounts/player-b','player-links?playerId=player-b','coaches','context','announcements'])
    assert.equal(staffReadAffected(changed,'/api/admin/'+read),false,read);
});
