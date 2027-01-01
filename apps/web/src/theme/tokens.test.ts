import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "../../../..");
const read = (path: string) => readFileSync(resolve(REPO, path), "utf8");

type Rgb = readonly [number, number, number];
type Theme = "light" | "dark";

const pick = (text: string) =>
  [...text.matchAll(/^\s*--([\w-]+):\s*([^;]+);/gm)].map((m) => [m[1], m[2]] as [string, string]);

/** 첫 블록이 라이트, `prefers-color-scheme: dark` 안의 것이 다크(라이트 위에 덮는다) */
function tokens(css: string): Record<Theme, Map<string, string>> {
  const at = css.indexOf("@media (prefers-color-scheme: dark)");
  const light = pick(css.slice(css.indexOf(":root"), at));
  return { light: new Map(light), dark: new Map([...light, ...pick(css.slice(at))]) };
}

const brand = tokens(read("apps/web/src/theme/brand.css"));
const own = tokens(read("apps/web/src/theme/tokens.css"));
/** `develma-ui theme` 이 만든 색(`--ui-*`)과 앱만의 색 */
const web = {
  light: new Map([...brand.light, ...own.light]),
  dark: new Map([...brand.dark, ...own.dark]),
} satisfies Record<Theme, Map<string, string>>;

function value(map: Map<string, string>, name: string): string {
  const raw = map.get(name);
  if (raw === undefined) throw new Error(`--${name} 이 없다`);
  return raw;
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function rgb(oklch: string): Rgb {
  if (/^#[\da-f]{6}$/.test(oklch))
    return [1, 3, 5].map((i) => Number.parseInt(oklch.slice(i, i + 2), 16) / 255) as unknown as Rgb;
  const m = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(oklch);
  if (!m) throw new Error(`oklch 값이 아니다: ${oklch}`);
  const [L, C, h] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180];
  const [a, b] = [C * Math.cos(h), C * Math.sin(h)];
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clip = (x: number) => toGamma(Math.min(1, Math.max(0, x)));
  return [
    clip(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s),
    clip(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s),
    clip(-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s),
  ];
}

const hex = (c: Rgb) =>
  `#${c
    .map((x) =>
      Math.round(x * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

const luminance = ([r, g, b]: Rgb) => 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** `name` 또는 `name/12@바탕` — 바탕 위에 12% 로 얹은 색 */
function color(theme: Theme, spec: string): Rgb {
  const [top, under] = spec.split("@") as [string, string | undefined];
  const [name, percent] = top.split("/") as [string, string | undefined];
  const c = rgb(value(web[theme], name));
  if (!under || !percent) return c;
  const base = color(theme, under);
  const alpha = Number(percent) / 100;
  return c.map((x, i) => x * alpha + (base[i] as number) * (1 - alpha)) as unknown as Rgb;
}

/**
 * 앱이 직접 그리는 자리의 짝만 잰다 — 부품 안의 짝은 `develma-ui theme` 이 맞춘다. 글자 4.5:1 — [글자, 바탕들]
 */
const TEXT: [string, string[]][] = [
  [
    "ui-fg",
    [
      "ui-bg",
      "ui-card",
      "ui-sunken",
      "ui-track",
      "ui-accent-soft",
      "highlight/70@ui-card",
      "highlight/35@ui-bg",
    ],
  ],
  ["ui-muted", ["ui-bg", "ui-card", "ui-sunken"]],
  ["ui-accent-text", ["ui-bg", "ui-card", "ui-sunken", "ui-accent-soft", "highlight/35@ui-bg"]],
  ["ui-danger-text", ["ui-bg", "ui-card", "ui-sunken", "ui-danger-soft"]],
  ["ui-warn-text", ["ui-bg", "ui-card", "ui-warn-soft"]],
  ["ui-success-text", ["ui-bg", "ui-card", "ui-success-soft"]],
];
/** 아이콘·점·테두리·초점 고리 3:1 */
const GRAPHIC: [string, string[]][] = [
  ["ui-accent", ["ui-bg", "ui-card", "ui-sunken"]],
  ["ui-focus", ["ui-bg", "ui-card", "ui-sunken"]],
  ["ui-control", ["ui-bg", "ui-card"]],
  ["ui-success-text", ["ui-sunken"]],
  ["ui-warn-text", ["ui-sunken"]],
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n): [string, string[]] => [
    `agent-${n}`,
    ["ui-bg", "ui-card", "ui-sunken"],
  ]),
];

describe.each(["light", "dark"] as const)("토큰 대비 — %s", (theme) => {
  const pairs = (rows: [string, string[]][]) => rows.flatMap(([fg, bgs]) => bgs.map((bg) => [fg, bg]));

  it.each(pairs(TEXT))("글자 %s / %s ≥ 4.5", (fg, bg) => {
    expect(contrast(color(theme, fg), color(theme, bg))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(pairs(GRAPHIC))("그림 %s / %s ≥ 3", (fg, bg) => {
    expect(contrast(color(theme, fg), color(theme, bg))).toBeGreaterThanOrEqual(3);
  });
});

describe("에이전트 아바타의 이니셜(ui/identity-avatar.tsx)", () => {
  /** `color-mix(in oklch, 에이전트 색 75%, --ui-fg)` — --ui-fg 는 무채색이라 색상각은 에이전트 색의 것이다 */
  const ink = (theme: Theme, n: number): Rgb => {
    const [L, C, h] = value(web[theme], `agent-${n}`)
      .match(/[\d.]+/g)!
      .map(Number) as [number, number, number];
    const fg = Math.cbrt(luminance(color(theme, "ui-fg")));
    return rgb(`oklch(${(L * 0.75 + fg * 0.25).toFixed(4)} ${(C * 0.75).toFixed(4)} ${h})`);
  };
  it.each(
    (["light", "dark"] as const).flatMap((theme) => [1, 2, 3, 4, 5, 6, 7, 8].map((n) => [theme, n] as const)),
  )("%s 의 %i번 색 ≥ 4.5 — 채움이 불투명해 어느 줄 위에서나 같다", (theme, n) => {
    expect(contrast(ink(theme, n), color(theme, `agent-${n}/16@ui-bg`))).toBeGreaterThanOrEqual(4.5);
  });
});

it("보이는 글은 12px(기본 크기의 보조 글)보다 작지 않다", () => {
  // 로고처럼 그린 프로그램 표시의 두 글자와 차트의 눈금만 더 작다
  const drawn = ["features/runners/ProgramBadge.tsx", "features/surfaces/chart/Plot.tsx"];
  const root = resolve(REPO, "apps/web/src");
  const small = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".tsx") && !path.includes(".test.") && !drawn.includes(path))
    .filter((path) =>
      [...readFileSync(resolve(root, path), "utf8").matchAll(/text-\[(\d+)px\]/g)].some(
        (m) => Number(m[1]) < 12,
      ),
    );
  expect(small).toEqual([]);
});

it("강조색은 로고 색이다", () => {
  expect(read("assets/logo/app-icon.svg")).toContain(hex(color("light", "ui-accent")).toUpperCase());
  expect(read("assets/logo/app-icon.svg")).toContain(hex(color("dark", "ui-accent")).toUpperCase());
});

it("데스크톱 앱 화면의 토큰은 웹과 같다", () => {
  const desktop = tokens(read("apps/desktop/local/index.html"));
  expect(desktop.light.size).toBeGreaterThan(0);
  for (const theme of ["light", "dark"] as const)
    for (const name of desktop[theme].keys())
      expect([theme, name, value(desktop[theme], name)]).toEqual([theme, name, value(brand[theme], name)]);
});

it("theme-color 는 배경 토큰이다", () => {
  const meta = [...read("apps/web/index.html").matchAll(/name="theme-color" content="(#\w+)"/g)].map(
    (m) => m[1],
  );
  expect(meta).toEqual([hex(color("light", "ui-bg")), hex(color("dark", "ui-bg"))]);
  const manifest = [...read("apps/web/vite.config.ts").matchAll(/(?:theme|background)_color: "(#\w+)"/g)].map(
    (m) => m[1],
  );
  expect(manifest).toEqual([meta[0], meta[0]]);
});
