import { api, ApiRequestError } from "@/api/http";
import { runnerRequestError } from "@/features/runners/copy";

const REFRESH_FAILED = "모델 목록을 새로고침하지 못했습니다";

function refreshError(e: unknown): string {
  if (e instanceof ApiRequestError) {
    if (e.code === "RATE_LIMITED") return "새로고침을 너무 자주 했습니다. 잠시 후 다시 시도하세요.";
    if (e.code === "CONFLICT") return "러너를 업데이트하면 모델 목록을 새로고침할 수 있습니다.";
  }
  return runnerRequestError(e) ?? REFRESH_FAILED;
}

/**
 * 러너에 프로그램과 모델을 다시 확인하게 한다. 바뀐 목록은 답이 아니라 wire(agents.changed)로 온다. 실패하면 화면에 보일 글을 던진다.
 * quiet 는 창이 열릴 때 스스로 묻는 것이다 — 서버가 30초에 한 번으로 묶고 사람이 누르는 한도에 세지 않는다.
 * 대화의 창은 에이전트로(누구나), 에이전트 만들기와 설정은 러너로(관리할 수 있는 사람) 부른다
 */
export async function refreshModels(
  of: { agentId: string } | { runnerId: string },
  quiet = false,
): Promise<void> {
  try {
    await api(
      "POST",
      `${"agentId" in of ? `/agents/${of.agentId}` : `/runners/${of.runnerId}`}/models/refresh${quiet ? "?quiet=1" : ""}`,
    );
  } catch (e) {
    throw new Error(refreshError(e), { cause: e });
  }
}
