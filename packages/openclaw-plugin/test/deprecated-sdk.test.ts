import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

/**
 * 핀한 openclaw 의 타입에서 `@deprecated` 인 것을 src 가 쓰는 자리. 린트의 typescript/no-deprecated 는 SDK 에 넘기는 객체의 키를
 * 보지 않아(콜백 이름이 그렇다) 직접 본다 — 펼친 객체(`...x`)의 키까지.
 */
function deprecatedUses(): string[] {
  const config = ts.getParsedCommandLineOfConfigFile(`${root}tsconfig.json`, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    },
  } as ts.ParseConfigFileHost)!;
  const files = config.fileNames.filter((f) => f.startsWith(`${root}src/`));
  const program = ts.createProgram(files, config.options);
  const checker = program.getTypeChecker();
  const uses = new Set<string>();

  const note = (file: ts.SourceFile, symbol: ts.Symbol | undefined) => {
    if (!symbol) return;
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const fromSdk = target.declarations?.some((d) =>
      d.getSourceFile().fileName.includes("/node_modules/openclaw/"),
    );
    if (fromSdk && target.getJsDocTags(checker).some((tag) => tag.name === "deprecated"))
      uses.add(`${relative(root, file.fileName)} ${target.name}`);
  };
  const visit = (file: ts.SourceFile, node: ts.Node) => {
    if (ts.isIdentifier(node)) note(file, checker.getSymbolAtLocation(node));
    if (ts.isObjectLiteralExpression(node)) {
      const expected = checker.getContextualType(node);
      const keys = node.properties.flatMap((p) =>
        ts.isSpreadAssignment(p)
          ? checker
              .getTypeAtLocation(p.expression)
              .getProperties()
              .map((s) => s.name)
          : p.name && !ts.isComputedPropertyName(p.name)
            ? [p.name.text]
            : [],
      );
      for (const type of expected?.isUnion() ? expected.types : expected ? [expected] : [])
        for (const key of keys) note(file, checker.getPropertyOfType(type, key));
    }
    ts.forEachChild(node, (child) => visit(file, child));
  };
  for (const name of files) {
    const file = program.getSourceFile(name)!;
    visit(file, file);
  }
  return [...uses].sort();
}

// 늘었으면: 없어질 SDK 를 새로 쓴 것이다 — 그 `@deprecated` 글이 적은 대신할 것으로 바꾼다.
// 줄었으면: 핀한 판에서 이미 없어졌거나 우리가 그만 쓴 것이다 — 여기서 뺀다.
it("없어질 OpenClaw SDK 를 쓰지 않는다 — 옛 판 때문에 남긴 것만 빼고", { timeout: 60_000 }, () => {
  expect(deprecatedUses()).toEqual([
    // 새 이름이 없는 옛 판(하한 2026.9.4)을 위해 함께 넘긴다 — inbound.ts runStartCallbacks
    "src/channel.ts onAgentRunStart",
  ]);
});
