// 0.3.0 앞의 백업 명령(`node dist/backup.js`)이 있던 자리. 조용히 옛 SQLite 를 복사하면 백업이 되는 줄 알게 되므로 이유를 말하고 실패한다.
// 1.0.0 에서 지운다
console.error(
  "백업하지 않았습니다. 0.3.0부터 데이터는 PostgreSQL에 있습니다. 새 명령: docker compose run --rm backup now [--keep 개수]",
);
process.exit(1);
