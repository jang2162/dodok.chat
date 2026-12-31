import { describe, expect, it } from "vitest";
import { createPathMasker, OUTSIDE_WORKDIR } from "../src/mask";

const ROOT = "/Users/me/proj";
const OUT = OUTSIDE_WORKDIR;

describe("createPathMasker — JSON 이스케이프·URL·콜론 뒤 경로", () => {
  const mask = createPathMasker([ROOT]);

  it("JSON 원문의 \\n·\\t·\\r 바로 뒤 경로도 가린다(리뷰 I1 재현)", () => {
    const raw =
      '{"file_path":"/Users/me/proj/a.md","content":"see\\n/Users/me/proj/b.md\\n/Users/me/.aws/credentials\\t/etc/hosts\\r/opt/x"}';
    const out = mask(raw);
    expect(out).toBe(`{"file_path":"a.md","content":"see\\nb.md\\n${OUT}\\t${OUT}\\r${OUT}"}`);
    expect(out).not.toContain("/Users");
  });

  it("콜론 바로 뒤 경로(ENOENT:/…)는 가리고, URL 의 // 는 그대로", () => {
    expect(mask("ENOENT:/Users/me/x")).toBe(`ENOENT:${OUT}`);
    expect(mask("ENOENT:/Users/me/proj/a.ts")).toBe("ENOENT:a.ts");
    expect(mask("https://example.com/a/b")).toBe("https://example.com/a/b");
  });

  it("file:// URL 의 경로를 가린다", () => {
    expect(mask("file:///Users/me/secret/x.md")).toBe(`file://${OUT}`);
    expect(mask("see file:///Users/me/proj/a.md")).toBe("see file://a.md");
  });

  it("공백이 든 작업 디렉터리는 통째로 상대 경로가 된다", () => {
    const spaced = createPathMasker(["/Users/me/My Project"]);
    expect(spaced("open /Users/me/My Project/notes.md now")).toBe("open notes.md now");
  });
});

describe("createPathMasker.json — 도구 인자(JSON 원문)", () => {
  const mask = createPathMasker([ROOT]);

  it("값 안 문자열을 재귀로 가리고 다시 JSON 으로 — 여러 줄 content·Bash command", () => {
    const args = JSON.stringify({
      file_path: "/Users/me/proj/a.md",
      content: "첫 줄\n/Users/me/proj/b.md\n\t/Users/me/.ssh/id_ed25519",
      edits: [{ old_string: "x\n/opt/secret", new_string: "y" }],
    });
    const out = JSON.parse(mask.json(args)) as Record<string, unknown>;
    expect(out).toEqual({
      file_path: "a.md",
      content: `첫 줄\nb.md\n\t${OUT}`,
      edits: [{ old_string: `x\n${OUT}`, new_string: "y" }],
    });
    const bash = JSON.parse(
      mask.json(JSON.stringify({ command: "cd /Users/me/proj &&\nls /Users/me/Downloads" })),
    ) as { command: string };
    expect(bash.command).toBe(`cd . &&\nls ${OUT}`);
  });

  it("경로 키(file_path·path·notebook_path·cwd)의 값은 공백이 있어도 한 경로로 본다", () => {
    const out = JSON.parse(
      mask.json(JSON.stringify({ file_path: "/Users/me/My Docs/plan.md", path: "/Users/me/proj/sub dir/x" })),
    ) as Record<string, string>;
    expect(out).toEqual({ file_path: OUT, path: "sub dir/x" });
  });

  it("잘린 JSON 은 원문 가림으로 — 이스케이프 뒤 경로도", () => {
    const out = mask.json('{"content":"a\\n/Users/me/.aws/cred');
    expect(out).toBe(`{"content":"a\\n${OUT}`);
  });

  it("값이 작업 디렉터리 자체인 경로 키는 . 으로 — 밖 표지가 아니다", () => {
    expect(JSON.parse(mask.json(JSON.stringify({ cwd: ROOT, path: `${ROOT}/` })))).toEqual({
      cwd: ".",
      path: ".",
    });
  });

  it("JSON 키 안의 경로도 가린다(재리뷰 N2)", () => {
    expect(mask.json('{"files":{"/Users/me/.aws/credentials":"x","/Users/me/proj/a.md":"y"}}')).toBe(
      `{"files":{"${OUT}":"x","a.md":"y"}}`,
    );
  });

  it("경로 키 값이 작업 디렉터리로 시작해도 나머지를 본다 — 줄바꿈·공백 뒤 다른 경로(재리뷰 N3)", () => {
    const out = JSON.parse(
      mask.json(
        JSON.stringify({
          file_path: "/Users/me/proj/a\n/Users/me/.ssh/id",
          path: "/Users/me/proj/a /Users/me/.ssh/id /Users/me/proj/b",
        }),
      ),
    ) as Record<string, string>;
    expect(out).toEqual({ file_path: `a\n${OUT}`, path: `a ${OUT} b` });
  });

  it("JSON 이 아닌 값(숫자·불리언·null)은 그대로", () => {
    expect(JSON.parse(mask.json('{"n":1,"b":true,"z":null}'))).toEqual({ n: 1, b: true, z: null });
  });
});

describe("createPathMasker.value — JSON.stringify 전에 값 가림", () => {
  it("객체 안 문자열을 가린다 — stringify 한 뒤 줄바꿈 이스케이프 뒤 경로가 새지 않는다", () => {
    const mask = createPathMasker([ROOT]);
    const text = JSON.stringify(
      mask.value({ out: "done\n/Users/me/.aws/credentials", at: "/Users/me/proj/x" }),
    );
    expect(text).not.toContain("/Users");
    expect(JSON.parse(text)).toEqual({ out: `done\n${OUT}`, at: "x" });
  });

  it("객체 결과의 키 안 경로도 가린다(재리뷰 N2)", () => {
    const mask = createPathMasker([ROOT]);
    expect(JSON.stringify(mask.value({ "/Users/me/.ssh/id": 1 }))).toBe(`{"${OUT}":1}`);
  });
});

describe("createPathMasker.safeCut — 스트리밍 글은 어디까지 가려 내보내도 되나", () => {
  const mask = createPathMasker([ROOT]);

  it("마지막 공백(줄바꿈 포함)까지 — 그 뒤 꼬리는 경로의 앞부분일 수 있어 쥔다", () => {
    expect(mask.safeCut("see /Users/me/pr")).toBe(4);
    expect(mask.safeCut("줄\n/Users")).toBe(2);
    expect(mask.safeCut("공백없음")).toBe(0);
    expect(mask.safeCut("끝 ")).toBe(2);
  });

  it("공백이 든 작업 디렉터리의 앞부분으로 끝나면 그 앞에서 자른다", () => {
    const spaced = createPathMasker(["/Users/me/My Project"]);
    expect(spaced.safeCut("open /Users/me/My ")).toBe(5);
    expect(spaced.safeCut("open /Users/me/Myth ")).toBe(20);
  });
});

describe("createPathMasker — 앞 글에 이어진 `/` 는 최상위 폴더 이름이 이어질 때만 경로다", () => {
  // /data 는 이 컴퓨터에 없을 수 있다 — 최상위 폴더 이름은 넘겨서 정한다
  const mask = createPathMasker([ROOT], { topLevel: ["Users", "data"] });

  it.each([
    "단면/양면",
    "예/아니요",
    "서울/부산/대구",
    "東京/大阪",
    "ひらがな/カタカナ",
    "café/thé",
    "cafe\u0301/the\u0301",
    "１/２",
    "3/4",
    "개발/dev 서버",
    "https://ko.wikipedia.org/wiki/서울/부산",
    "**예**/아니요",
    "「예」/「아니요」",
    "10%/20%",
    "C++/Rust",
  ])("글자에 이어진 빗금은 그대로: %s", (text) => {
    expect(mask(text)).toBe(text);
    expect(mask.json(JSON.stringify({ command: text }))).toBe(JSON.stringify({ command: text }));
  });

  it.each([
    ["경로는/Users/mina/secret.txt", `경로는${OUT}`],
    ["파일은/etc/passwd", `파일은${OUT}`],
    ["위치:/home/mina/x", `위치:${OUT}`],
    ["경로는/users/mina/x", `경로는${OUT}`],
    ["パスは/private/tmp/x", `パスは${OUT}`],
    ["le café/var/log/x", `le café${OUT}`],
    ["경로는/data/secret", `경로는${OUT}`],
    ["경로는~/secret/x", `경로는${OUT}`],
    ["단면/양면/Users/mina/x", `단면/양면${OUT}`],
    ["경로는/Users/me/proj/src/a.ts", "경로는src/a.ts"],
    ["경로는/Users/me/proj", "경로는."],
    ["(참고)/etc/hosts", `(참고)${OUT}`],
    ["**경로**/etc/hosts", `**경로**${OUT}`],
  ])("글자에 바로 붙은 진짜 경로는 가린다: %s", (text, masked) => {
    expect(mask(text)).toBe(masked);
  });

  it("작업 디렉터리의 최상위 폴더도 안다 — 알려진 이름이 아니어도", () => {
    expect(createPathMasker(["/weird/proj"], { topLevel: [] })("경로는/weird/other/x")).toBe(`경로는${OUT}`);
  });

  it("밖 경로 안의 괄호·따옴표 뒤에 이어지는 꼬리도 가린다", () => {
    expect(mask("/Users/mina/app/[id]/private.ts")).toBe(`${OUT}]${OUT}`);
    expect(mask("/Users/mina/a(1)/private/b.txt")).toBe(`${OUT})${OUT}`);
    expect(mask("/Users/mina/{a,b}/private")).toBe(`${OUT},b}${OUT}`);
    expect(mask('ls "/Users/mina"/private/x')).toBe(`ls "${OUT}"${OUT}`);
  });
});

describe("createPathMasker — 명령과 코드의 `/` 는 승인 카드에 실제 그대로 보인다", () => {
  const mask = createPathMasker([ROOT], { topLevel: ["Users"] });

  it.each([
    "npm test // 시험",
    "// TODO: 고치기",
    "//주석",
    "/// 문서",
    "x = 1; //note",
    "/* 주석 */",
    "/** 문서 */",
    "/*주석*/ x",
    "rm -rf /*",
    "a / b",
    "(a+b)/c",
    "x[0]/2",
    "s.replace(/foo/g, 1)",
    "x.match(/^foo$/)",
    "/a|b/.test(x)",
    String.raw`/https?:\/\/x/.test(u)`,
    "sed 's/a/b/'",
    "sed 's/한글/영어/'",
    "sed 's/^ *//'",
    "sed 's/[^a]/b/'",
    "sed 's/foo$/bar/'",
    "sed -n '/foo/p' x",
    "sed '/^#/d' x",
    "awk '/foo/{print}' x",
    "<div>a</div>",
    "ls src/**/*.ts",
    "ls packages/*/src",
    "*/5 * * * *",
    '"$DIR"/build/x',
    "{a,b}/src/x",
    "src/app/[id]/page.tsx",
    "src/(group)/page.tsx",
  ])("%s", (text) => {
    expect(mask(text)).toBe(text);
  });

  it.each([
    ["//etc/passwd", OUT],
    ["cat //Users/mina/x", `cat ${OUT}`],
    ["// /etc/passwd", `// ${OUT}`],
    ["cat </etc/passwd", `cat <${OUT}`],
    ["ls /*/mina/secret", `ls ${OUT}`],
    ["ls /Users/*/secret", `ls ${OUT}`],
    ["grep x /tmp/g", `grep x ${OUT}`],
    ["ls packages/*/Users/mina/x", `ls packages/*${OUT}`],
    ["**/etc/passwd**", `**${OUT}`],
  ])("진짜 경로는 계속 가린다: %s", (text, masked) => {
    expect(mask(text)).toBe(masked);
  });
});

describe("createPathMasker — 정해진 장치 이름은 그대로 보인다", () => {
  const MASKERS = {
    "최상위 폴더를 알 때": createPathMasker([ROOT], { topLevel: ["Users", "dev"] }),
    "모를 때": createPathMasker([ROOT], { topLevel: null }),
  };

  describe.each(Object.entries(MASKERS))("%s", (_, mask) => {
    it.each([
      "cat -A notes.txt 2>/dev/null || cat -vet notes.txt",
      "npm test >/dev/null 2>&1",
      "cmd &>/dev/null;ls",
      "(cmd >/dev/null)",
      "dd if=/dev/zero of=x count=1",
      "tee /dev/stderr </dev/stdin >/dev/stdout",
      "read x </dev/tty",
      "head -c 8 /dev/urandom | xxd; head -c 8 /dev/random",
      "diff /dev/fd/3 /dev/fd/12",
      'open("/dev/null")',
      "출력은/dev/null 로",
    ])("그대로: %s", (text) => {
      expect(mask(text)).toBe(text);
      for (const args of [{ command: text }, { nested: [{ script: `a\n${text}` }] }]) {
        const raw = JSON.stringify(args);
        expect(mask.json(raw)).toBe(raw);
        // 파싱하지 못하는 잘린 원문도
        expect(mask.json(raw.slice(0, -1))).toBe(raw.slice(0, -1));
      }
    });

    it.each([
      ["/dev/null/../../Users/mina/x", OUT],
      ["/dev/nullx", OUT],
      ["/dev/null.d/x", OUT],
      ["/dev/null에", OUT],
      ["/dev/null&&/Users/mina/x", OUT],
      ["/dev/disk3", OUT],
      ["/dev/shm/x", OUT],
      ["/dev/fd", OUT],
      ["/dev/fd/x", OUT],
      ["/dev/fd/3/mina", OUT],
      ["/dev/fd/3a", OUT],
      ["/dev/tty.usbserial-mina", OUT],
      ["/dev/ttys003", OUT],
      ["//dev/null", OUT],
      ["/./dev/null", OUT],
      ["~/dev/null", OUT],
      ['"/dev/null"/Users/mina/x', `"${OUT}"${OUT}`],
      ["(/dev/null)/Users/mina/x", `(${OUT})${OUT}`],
      ["/dev/null,/Users/mina/x", `${OUT},${OUT}`],
      ["/dev/null;/Users/mina/x", `/dev/null;${OUT}`],
      ["/dev/null:/Users/mina/x", OUT],
      ["2>/dev/null /Users/mina/x", `2>/dev/null ${OUT}`],
    ])("이름이 더 이어지면 가리고, 옆의 경로도 새지 않는다: %s", (text, masked) => {
      expect(mask(text)).toBe(masked);
      expect(mask.json(JSON.stringify({ command: text }))).toBe(JSON.stringify({ command: masked }));
    });

    it("경로 키의 값", () => {
      const at = (file_path: string) =>
        (JSON.parse(mask.json(JSON.stringify({ file_path }))) as { file_path: string }).file_path;
      expect(at("/dev/null")).toBe("/dev/null");
      for (const p of [
        "/dev/null ",
        "/dev/null\n",
        "/dev/null/../x",
        "/dev/null x",
        "/dev/disk3",
        "~/dev/null",
      ])
        expect(at(p), p).toBe(OUT);
    });
  });
});

describe("createPathMasker — 조각이 어디서 끊겨도 한 번에 가린 것과 같다", () => {
  const mask = createPathMasker([ROOT, "/Users/me/My Project"], { topLevel: ["Users"] });
  // stream-map 이 하는 것과 같다 — 쥔 꼬리에 조각을 붙이고 safeCut 까지만 낸다
  const stream = (chunks: readonly string[]) => {
    let pending = "";
    const out: string[] = [];
    for (const chunk of chunks) {
      const text = pending + chunk;
      const cut = mask.safeCut(text);
      out.push(mask(text.slice(0, cut)));
      pending = text.slice(cut);
    }
    out.push(mask(pending));
    return out;
  };
  const TEXT = [
    "인쇄는 단면/양면 가운데 고르고 경로는/Users/mina/secret.txt 이며 파일은/etc/passwd 다.",
    "작업은/Users/me/proj/src/a.ts 와 /Users/me/My Project/b.md 에서, 집은~/x 와 //etc/hosts // 끝",
    "cat a 2>/dev/null; dd if=/dev/zero </dev/fd/3 /dev/null/../Users/a /dev/nullx /dev/disk3",
    "x.match(/^foo$/g) <b>a</b> /* 주석 */ src/**/*.ts */5 (참고)/etc/hosts /Users/a/[id]/b 예/아니요",
  ].join("\n");

  it("두 조각 — 모든 자리에서", () => {
    for (let i = 0; i <= TEXT.length; i++) {
      expect(stream([TEXT.slice(0, i), TEXT.slice(i)]).join(""), `자리 ${i}`).toBe(mask(TEXT));
    }
  });

  it.each([1, 2, 3, 5, 7])("%i 글자씩", (size) => {
    const chunks = TEXT.match(new RegExp(`[^]{1,${size}}`, "g"))!;
    expect(stream(chunks).join("")).toBe(mask(TEXT));
  });

  it("경로의 앞부분이 먼저 나가지 않는다", () => {
    expect(stream(["a 2>/dev/", "null", " b"])).toEqual(["a ", "", "2>/dev/null ", "b"]);
    expect(stream(["a 2>/dev/null", "/../Users/mina/x"])).toEqual(["a ", "", `2>${OUT}`]);
    expect(stream(["경로는/Us", "ers/mina/secret"])).toEqual(["", "", `경로는${OUT}`]);
  });
});

describe("createPathMasker.json — 카드 도구의 글(ui)", () => {
  const mask = createPathMasker([ROOT], { topLevel: ["Users"] });
  const ui = (code: string) => (JSON.parse(mask.json(JSON.stringify({ ui: code }))) as { ui: string }).ui;

  it("데이터 경로는 최상위 폴더와 이름이 같아도 그대로", () => {
    const code =
      '$/done = 3\n$/users/0/name = "민지"\nroot = Column([bar])\nbar = Progress(value=$/data/x, max=$/home/y)';
    expect(ui(code)).toBe(code);
  });

  it("따옴표와 주석 안의 진짜 경로, 따옴표 밖에 그냥 쓴 경로는 가린다", () => {
    expect(ui('$/file = "/Users/mina/a.txt" // /etc/passwd')).toBe(`$/file = "${OUT}" // ${OUT}`);
    expect(ui('a = Text("값은 $/Users/mina/x")')).toBe(`a = Text("값은 $${OUT}")`);
    expect(ui("$/x = /Users/mina/a")).toBe(`$/x = ${OUT}`);
    expect(ui("$/x=/Users/mina/a")).toBe(`$/x=${OUT}`);
    expect(ui("$//Users/mina/a")).toBe(`$${OUT}`);
    expect(ui('$/f = "/Users/me/proj/a.md"')).toBe('$/f = "a.md"');
  });

  it("다른 키에서는 데이터 경로로 보지 않는다", () => {
    expect(mask.json('{"command":"$/Users/mina/x"}')).toBe(`{"command":"$${OUT}"}`);
  });
});

describe("createPathMasker — 최상위 폴더로 시작하지 않으면 웹 주소의 경로다", () => {
  const mask = createPathMasker([ROOT], { topLevel: ["Users", "data", "My Disk", "사진"] });

  it.each([
    "GET /health 는 200",
    "`/api/v1/users`",
    'fetch("/api/v1/users/1")',
    "app.get('/:id', f)",
    "(/login)",
    "/unknown/secret",
    "/devtools/x",
    "/etc-old/x",
    "/usr2",
    "/api/v1/users/1/home/2",
    "**/settings**",
    "경로: /health, /ready.",
  ])("그대로: %s", (text) => {
    expect(mask(text)).toBe(text);
  });

  it.each([
    ["ls /etc", `ls ${OUT}`],
    ['cd "/tmp"', `cd "${OUT}"`],
    ["/etc에 있다", `${OUT} 있다`],
    ["보관은 /tmp.", `보관은 ${OUT}`],
    ["-v /data:/data x", `-v ${OUT} x`],
    ["cat /ETC/passwd", `cat ${OUT}`],
    ["cat /../Users/mina/x", `cat ${OUT}`],
    ["cat /./Users/mina/x", `cat ${OUT}`],
    ["ls /Us*/mina/x", `ls ${OUT}`],
    ["ls /?sers/mina/x", `ls ${OUT}`],
    ["ls /사진/2026", `ls ${OUT}`],
    ["GET /@fs/Users/mina/x.ts", `GET ${OUT}`],
    [`GET /@fs${ROOT}/x.ts`, `GET ${OUT}`],
    ["GET /files//etc/passwd", `GET ${OUT}`],
    ["경로는/./etc/passwd", `경로는${OUT}`],
    ['"a"/.//Users/mina/x', `"a"${OUT}`],
    ["GET /f/$(id)/Users/mina/x", `GET ${OUT})${OUT}`],
    [`ls /${"사진".normalize("NFD")}/2026`, `ls ${OUT}`],
    ["open /My Disk/x", `open ${OUT} Disk/x`],
    ["위치는/My Disk/x", `위치는${OUT} Disk/x`],
  ])("이 컴퓨터의 경로는 이름 하나뿐이어도, 돌려 써도 가린다: %s", (text, masked) => {
    expect(mask(text)).toBe(masked);
  });

  it("닫는 태그는 폴더와 이름이 같아도 태그다", () => {
    expect(mask("<var>x</var> <data>1</data>")).toBe("<var>x</var> <data>1</data>");
  });

  it("최상위 폴더를 읽지 못했으면 이름을 보지 않고 가린다", () => {
    const blind = createPathMasker([ROOT], { topLevel: null });
    expect(blind("ls /unknown/secret /health")).toBe(`ls ${OUT} ${OUT}`);
    expect(blind("s.replace(/foo/g, 1) // 끝")).toBe("s.replace(/foo/g, 1) // 끝");
  });
});

describe("createPathMasker — 걸리는 시간은 글 길이에 비례한다", () => {
  // 도구 결과는 자르기 전에 가린다. 저장소의 파일 하나로 러너의 모든 실행이 멈추지 않게 한다
  const SIZE = 480_000;
  const TIMES = 16;
  const known = createPathMasker([ROOT, "/Users/me/My Project"], { topLevel: ["Users"] });
  const blind = createPathMasker([ROOT], { topLevel: null });
  /**
   * 이 스레드가 쓴 CPU 시간 — 벽시계는 다른 프로세스에 밀린 시간을, cpuUsage 는 쓰레기 수거 스레드의 시간까지 센다. Linux 에서는 1 ms
   * 단위로만 움직여 짧은 일 하나를 재면 0 도 나온다
   */
  const ms = (run: () => unknown) => {
    const began = process.threadCpuUsage();
    run();
    const { user, system } = process.threadCpuUsage(began);
    return (user + system) / 1000;
  };
  const WAYS: [string, (text: string) => unknown][] = [
    ["mask", known],
    ["최상위 폴더를 모를 때", blind],
    ["safeCut", (t) => known.safeCut(t)],
    ["json", (t) => known.json(JSON.stringify({ a: t }))],
    ["잘린 json", (t) => known.json(`{"a":"${t}`)],
    ["value", (t) => known.value({ a: t })],
    ["카드의 글", (t) => known.value({ ui: t })],
  ];

  it.each([
    "(/",
    "=/a",
    ":/x",
    "(/Us*",
    "[/x.",
    "(/a)/b",
    "//",
    "(//",
    "/*",
    "(/f/Users/m/",
    "/Users/a)",
    "면/",
    '"/a"',
    "$(a)/",
    "/dev/null ",
    "/dev/null/",
    "/dev/fd/1",
    "/Users/me/My ",
  ])("%s 를 되풀이한 글", (unit) => {
    const [short, long] = [SIZE / TIMES, SIZE].map((n) => unit.repeat(n / unit.length)) as [string, string];
    for (const [name, run] of WAYS) {
      // 같은 양의 글을 나눠서와 한 번에 — 비례하면 같고, 제곱이면 한 번에가 열여섯 배다. 둘 다 길게, 잇달아 재므로 시계의 눈금과 컴퓨터가
      // 느려진 때가 양쪽에 같이 걸린다
      const measure = () => {
        const parts = ms(() => {
          for (let i = 0; i < TIMES; i++) run(short);
        });
        const whole = ms(() => run(long));
        // 짧은 시간은 재는 오차가 커서 배수를 보지 않는다
        return { parts, whole, slow: whole >= 300 || (whole > 40 && whole >= parts * 3) };
      };
      let last = measure();
      for (let again = 0; last.slow && again < 4; again++) last = measure();
      const { parts, whole, slow } = last;
      expect(slow, `${name}: 나눠서 ${parts.toFixed(1)} ms, 한 번에 ${whole.toFixed(1)} ms`).toBe(false);
    }
  });

  it("긴 웹 경로 뒤에 든 진짜 경로도 가린다", () => {
    expect(known(`GET /f${"/a".repeat(100_000)}/Users/mina/x`)).toBe(`GET ${OUT}`);
    expect(known(`${"(/a".repeat(100_000)}/Users/mina/x`)).not.toContain("mina");
  });
});
