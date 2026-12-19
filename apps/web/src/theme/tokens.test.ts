import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "../../../..");
const read = (path: string) => readFileSync(resolve(REPO, path), "utf8");

type Rgb = readonly [number, number, number];
type Theme = "light" | "dark";

/** `:root` 선언 — 첫 블록이 라이트, `prefers-color-scheme: dark` 안의 것이 다크(라이트 위에 덮는다) */
function tokens(css: string): Record<Theme, Map<string, string>> {
  const at = css.indexOf("@media (prefers-color-scheme: dark)");
  const pick = (text: string) =>
    [...text.matchAll(/^\s*--([\w-]+):\s*([^;]+);/gm)].map((m) => [m[1], m[2]] as [string, string]);
  const light = pick(css.slice(css.indexOf(":root"), at));
  return { light: new Map(light), dark: new Map([...light, ...pick(css.slice(at))]) };
}

const web = tokens(read("apps/web/src/theme/tokens.css"));

function value(map: Map<string, string>, name: string): string {
  const raw = map.get(name);
  if (raw === undefined) throw new Error(`--${name} 이 없다`);
  const ref = /^var\(--([\w-]+)\)$/.exec(raw)?.[1];
  return ref ? value(map, ref) : raw;
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

function rgb(oklch: string): Rgb {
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

/** 글자 4.5:1 — [글자, 바탕들] */
const TEXT: [string, string[]][] = [
  ["foreground", ["background", "card", "sidebar", "accent", "highlight/70@card", "highlight/35@background"]],
  ["muted-foreground", ["background", "card", "sidebar", "accent", "secondary"]],
  ["primary-foreground", ["primary"]],
  ["destructive-foreground", ["destructive"]],
  [
    "primary-ink",
    [
      "background",
      "card",
      "sidebar",
      "accent",
      "highlight/35@background",
      "primary/12@background",
      "primary/12@card",
    ],
  ],
  ["destructive", ["background", "card", "accent", "destructive/12@background", "destructive/12@card"]],
  ["warning-foreground", ["background", "card", "warning/20@background", "warning/20@card"]],
];
/** 아이콘·테두리·초점 고리 3:1 */
const GRAPHIC: [string, string[]][] = [
  ["primary", ["background", "card", "sidebar"]],
  ["ring", ["background", "card", "sidebar", "accent"]],
  ["input", ["background", "card"]],
  ["success", ["background", "card", "sidebar"]],
  ["warning", ["background", "card", "sidebar"]],
];

describe.each(["light", "dark"] as const)("토큰 대비 — %s", (theme) => {
  const pairs = (rows: [string, string[]][]) => rows.flatMap(([fg, bgs]) => bgs.map((bg) => [fg, bg]));

  it.each(pairs(TEXT))("글자 %s / %s ≥ 4.5", (fg, bg) => {
    expect(contrast(color(theme, fg), color(theme, bg))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(pairs(GRAPHIC))("그림 %s / %s ≥ 3", (fg, bg) => {
    expect(contrast(color(theme, fg), color(theme, bg))).toBeGreaterThanOrEqual(3);
  });

  it.each(["primary-hover", "primary-active"])("주 버튼 %s 위의 글자 ≥ 4.5", (bg) => {
    expect(contrast(color(theme, "primary-foreground"), color(theme, bg))).toBeGreaterThanOrEqual(4.5);
  });
});

it("강조색은 로고 색이다", () => {
  expect(read("assets/logo/app-icon.svg")).toContain(hex(color("light", "primary")).toUpperCase());
  expect(read("assets/logo/app-icon.svg")).toContain(hex(color("dark", "primary")).toUpperCase());
});

it("데스크톱 앱 화면의 토큰은 웹과 같다", () => {
  const desktop = tokens(read("apps/desktop/local/index.html"));
  expect(desktop.light.size).toBeGreaterThan(0);
  for (const theme of ["light", "dark"] as const)
    for (const name of desktop[theme].keys())
      expect([theme, name, value(desktop[theme], name)]).toEqual([theme, name, value(web[theme], name)]);
});

it("theme-color 는 배경 토큰이다", () => {
  const meta = [...read("apps/web/index.html").matchAll(/name="theme-color" content="(#\w+)"/g)].map(
    (m) => m[1],
  );
  expect(meta).toEqual([hex(color("light", "background")), hex(color("dark", "background"))]);
  const manifest = [...read("apps/web/vite.config.ts").matchAll(/(?:theme|background)_color: "(#\w+)"/g)].map(
    (m) => m[1],
  );
  expect(manifest).toEqual([meta[0], meta[0]]);
});
