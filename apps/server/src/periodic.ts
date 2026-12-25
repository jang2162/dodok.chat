/**
 * 주기 작업(첨부 정리·자동화 틱)을 지금 한 번, 그 뒤 intervalMs 마다 부른다. 앞 회가 안 끝났으면 그 주기는 건너뛴다(겹쳐 돌지 않는다).
 * run 이 던져도 다음 주기에 다시 돈다. 타이머는 unref. close() 는 타이머를 멈추고 진행 중인 회를 기다린다
 */
export function startAttachmentSweeper(
  run: () => Promise<unknown>,
  intervalMs: number,
): { close(): Promise<void> } {
  let inflight: Promise<void> | undefined;
  let stopped = false;
  const tick = () => {
    if (stopped || inflight) return;
    inflight = (async () => {
      try {
        await run();
      } catch {
        // run 이 로그를 남긴다 — 여기서는 다음 주기를 막지 않게 삼킨다
      } finally {
        inflight = undefined;
      }
    })();
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return {
    async close() {
      stopped = true;
      clearInterval(timer);
      await inflight;
    },
  };
}
