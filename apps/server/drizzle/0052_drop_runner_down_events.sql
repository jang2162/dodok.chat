-- 러너 끊김은 운영 사건이 아니다(노트북을 덮으면 끊긴다) — 확인 여부와 상관없이 옛 줄을 지운다
DELETE FROM `ops_events` WHERE `kind` = 'runner_down';
