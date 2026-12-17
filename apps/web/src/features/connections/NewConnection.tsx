import { Link, useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";
import { roleAtLeast } from "@dodok/shared";
import { useRole } from "@/api/queries";
import { isDesktop } from "@/desktop/bridge";
import { THIS_COMPUTER_PATH, useMachineInfo } from "@/features/desktop-runner/firstRun";
import { GatewayFormBody } from "@/features/setup/GatewayForm";
import { Button } from "@/ui/button";
import { IssueRunnerTokenDialog } from "@/features/setup/IssueRunnerTokenDialog";
import { Label } from "@/ui/label";
import { RadioGroup, RadioGroupItem } from "@/ui/radio-group";
import { useConnections } from "./context";
import { DetailHeader } from "./DetailHeader";

type Kind = "gateway" | "runner" | "this-computer";
const KIND_LABEL: Record<Kind, string> = {
  gateway: "OpenClaw Gateway",
  runner: "러너",
  "this-computer": "이 컴퓨터",
};

/**
 * 연결 추가(연결 탭 통합 스펙 3.3·5.2 — 멤버 누구나, 만든 사람이 그 연결의 주인). 「OpenClaw Gateway」·「러너」(앱 안이면 「이 컴퓨터」도) 중 하나.
 * member 가 만든 Gateway 는 admin 이 승인할 때까지 서버가 접속하지 않는다(5.4 — 상세 머리에 「승인 대기」).
 * Gateway: 이름·주소·토큰 → 저장하면 그 Gateway 상세(플러그인 설치 상자가 펼쳐진 채). 러너: 토큰을
 * 발급(원문 한 번·「AI 에게 맡기기」)해 「복사했습니다」를 누르면 그 러너 상세(설치 안내 펼침)로. 데스크톱 앱 안이면 셋째로 「이 컴퓨터」
 * (데스크톱 스펙 6.6) — 「이 컴퓨터를 러너로 연결」 화면으로 간다. Windows 앱이면 「Windows 지원 예정」으로 잠근다
 */
export function NewConnection() {
  const role = useRole();
  const member = roleAtLeast(role, "member");
  const navigate = useNavigate();
  const { focusDetail } = useConnections();
  const [kind, setKind] = useState<Kind>("gateway");
  const id = useId();
  const desktop = isDesktop();
  const machine = useMachineInfo();
  const kinds: Kind[] = desktop ? ["gateway", "runner", "this-computer"] : ["gateway", "runner"];
  // 앱이 이 컴퓨터를 러너로 붙일 수 없다고 알렸다(Windows) — 답을 받기 전에는 열어 둔다
  const thisComputerSoon = machine.info?.runnerSupported === false;
  if (!member)
    return (
      <p className="text-sm text-muted-foreground">
        권한이 없습니다 — 워크스페이스 멤버만 연결을 더할 수 있습니다.
      </p>
    );
  return (
    <>
      <DetailHeader title="연결 추가" />
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">무엇을 붙이나요</legend>
        <RadioGroup value={kind} onValueChange={(v) => setKind(v as Kind)} className="flex flex-wrap gap-4">
          {kinds.map((k) => {
            const soon = k === "this-computer" && thisComputerSoon;
            return (
              <div key={k} className="flex items-center gap-2">
                <RadioGroupItem id={`${id}-${k}`} value={k} disabled={soon} />
                <Label htmlFor={`${id}-${k}`} className={soon ? "font-normal opacity-60" : "font-normal"}>
                  {KIND_LABEL[k]}
                  {soon && <span className="text-muted-foreground">Windows 지원 예정</span>}
                </Label>
              </div>
            );
          })}
        </RadioGroup>
      </fieldset>
      {kind === "gateway" ? (
        <div className="flex flex-col gap-4">
          <GatewayFormBody
            embedded
            onSaved={(gateway) => {
              focusDetail.current = true;
              void navigate({
                to: "/settings/connection/gateway/$gatewayId",
                params: { gatewayId: gateway.id },
              });
            }}
          />
        </div>
      ) : kind === "this-computer" ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            이 컴퓨터에 러너를 설치하고 OS 서비스로 붙입니다 — 터미널 없이.
          </p>
          <Button asChild className="self-start">
            <Link to={THIS_COMPUTER_PATH}>이 컴퓨터를 러너로 연결</Link>
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div>
            <IssueRunnerTokenDialog
              onDone={(runnerId) => {
                focusDetail.current = true;
                void navigate({ to: "/settings/connection/runner/$runnerId", params: { runnerId } });
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}
