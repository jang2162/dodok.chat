import { Alert, Button } from "@develma/ui";
import { useState } from "react";

const FILE = "dodok-recovery-codes.txt";

/** 새로 만든 복구 코드. 지금만 볼 수 있어 부르는 쪽이 「완료」를 따로 둔다 — 누르지 않고 지나가지 않게 */
export function RecoveryCodes({ codes }: { codes: readonly string[] }) {
  const [copied, setCopied] = useState<"yes" | "failed">();

  async function copy() {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopied("yes");
    } catch {
      setCopied("failed");
    }
  }

  function save() {
    const url = URL.createObjectURL(
      new Blob([`${window.location.host}\n\n${codes.join("\n")}\n`], { type: "text/plain" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = FILE;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-col gap-4">
      <Alert color="warn" title="지금만 볼 수 있습니다">
        인증 기기를 잃어버렸을 때 이 코드로 로그인합니다. 코드마다 한 번만 쓸 수 있습니다.
      </Alert>
      {/* 코드 하나가 두 줄로 갈리면 옮겨 적다 틀린다 — 둘이 나란히 들어갈 폭이 아니면 한 줄에 하나씩 놓는다(코드는 17자) */}
      <ul
        aria-label="복구 코드"
        className="grid grid-cols-[repeat(auto-fill,minmax(17ch,1fr))] gap-x-4 gap-y-1.5 rounded-ui bg-ui-sunken px-3 py-2.5 font-mono text-xs select-all"
      >
        {codes.map((code) => (
          <li key={code} className="whitespace-nowrap">
            {code}
          </li>
        ))}
      </ul>
      {copied === "failed" && (
        <Alert color="danger" live="assertive">
          복사하지 못했습니다. 코드를 직접 선택해 복사하세요.
        </Alert>
      )}
      <div className="grid grid-cols-2 gap-2">
        <Button color="neutral" onClick={() => void copy()}>
          <span aria-live="polite">{copied === "yes" ? "복사됨" : "복사"}</span>
        </Button>
        <Button color="neutral" onClick={save}>
          파일로 저장
        </Button>
      </div>
    </div>
  );
}
