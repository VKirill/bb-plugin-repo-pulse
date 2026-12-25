import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const sourceExtensions = new Set([".ts", ".tsx"]);

type ImportReference = {
  specifier: string;
  typeOnly: boolean;
};

const normalize = (value: string) => value.split(path.sep).join("/");
const stripExtension = (value: string) =>
  value.replace(/\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/, "");

function walk(directory: string): string[] {
  const entries = readdirSync(directory, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return walk(file);
    return sourceExtensions.has(path.extname(entry.name)) ? [file] : [];
  });
}

function scriptKind(file: string) {
  return file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

function importReferences(file: string): ImportReference[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    scriptKind(file),
  );
  const imports: ImportReference[] = [];
  const add = (specifier: ts.Expression, typeOnly = false) => {
    if (ts.isStringLiteral(specifier))
      imports.push({ specifier: specifier.text, typeOnly });
  };
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node))
      add(node.moduleSpecifier, node.importClause?.isTypeOnly === true);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier)
      add(node.moduleSpecifier, node.isTypeOnly);
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0]
    )
      add(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

function resolveImport(file: string, specifier: string) {
  if (specifier.startsWith("@/"))
    return normalize(stripExtension(path.resolve(root, specifier.slice(2))));
  if (!specifier.startsWith(".")) return null;
  return normalize(
    stripExtension(path.resolve(path.dirname(file), specifier)),
  );
}

function isPluginSdkImport(specifier: string) {
  return (
    specifier === "@get-bb/plugin-sdk" ||
    specifier.startsWith("@get-bb/plugin-sdk/")
  );
}

function hasServerOrRepositorySegment(file: string, specifier: string) {
  const resolved = resolveImport(file, specifier);
  const candidates = [specifier.replace(/\\/g, "/"), resolved ?? ""];
  return candidates.some((candidate) =>
    /(?:^|\/)(?:server|repositories)(?:\/|$)/.test(candidate),
  );
}

function violation(file: string, specifier: string, rule: string) {
  return `${normalize(path.relative(root, file))}: ${specifier} (${rule})`;
}

describe("Structured Modules architecture boundaries", () => {
  it("keeps module models free of Node, SDK, server and repository imports", () => {
    const files = walk(path.join(root, "src", "modules")).filter((file) =>
      normalize(file).includes("/models/"),
    );
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files)
      for (const imported of importReferences(file)) {
        if (imported.specifier.startsWith("node:"))
          violations.push(violation(file, imported.specifier, "node import"));
        if (isPluginSdkImport(imported.specifier))
          violations.push(violation(file, imported.specifier, "BB SDK import"));
        if (hasServerOrRepositorySegment(file, imported.specifier))
          violations.push(
            violation(file, imported.specifier, "server/repository import"),
          );
      }
    expect(violations).toEqual([]);
  });

  it("keeps the app and module UI away from Node and server layers", () => {
    const files = [
      path.join(root, "app.tsx"),
      ...walk(path.join(root, "src", "modules")).filter((file) =>
        normalize(file).includes("/ui/"),
      ),
    ];
    expect(files.length).toBeGreaterThan(1);
    const violations: string[] = [];
    for (const file of files)
      for (const imported of importReferences(file)) {
        const resolved = resolveImport(file, imported.specifier);
        if (imported.specifier.startsWith("node:"))
          violations.push(violation(file, imported.specifier, "node import"));
        if (resolved === normalize(path.join(root, "server")))
          violations.push(violation(file, imported.specifier, "server.ts import"));
        if (hasServerOrRepositorySegment(file, imported.specifier))
          violations.push(
            violation(file, imported.specifier, "server/repository import"),
          );
      }
    expect(violations).toEqual([]);
  });

  it("keeps server.ts a thin composition root", () => {
    const lines = readFileSync(path.join(root, "server.ts"), "utf8").split(
      /\r?\n/,
    );
    expect(lines.length).toBeLessThanOrEqual(160);
  });

  it("keeps src modules independent from root legacy shims", () => {
    const legacyFiles = [
      "core.ts",
      "checks.ts",
      "workflow.ts",
      "schedule.ts",
      "sections.ts",
      "agent-contract.ts",
      "i18n.ts",
      "messages.ts",
      "repository-sections.tsx",
    ];
    const existingShims = legacyFiles.filter((file) =>
      existsSync(path.join(root, file)),
    );
    expect(existingShims).toEqual([]);

    const legacyNames = [
      "core",
      "sections",
      "workflow",
      "checks",
      "schedule",
      "agent-contract",
      "i18n",
      "messages",
      "repository-sections",
    ];
    const legacyPaths = new Set(
      legacyNames.map((name) => normalize(path.join(root, name))),
    );
    const files = walk(path.join(root, "src"));
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files)
      for (const imported of importReferences(file)) {
        const resolved = resolveImport(file, imported.specifier);
        if (resolved && legacyPaths.has(resolved))
          violations.push(
            violation(file, imported.specifier, "root legacy shim import"),
          );
      }
    expect(violations).toEqual([]);
  });
});
