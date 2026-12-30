import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 실제 SDK를 찾을 수 있도록 node_modules 아래에 빌드하고, 빌드한 모듈을 읽는 함수를 돌려줍니다. */
export function compile(...entries) {
  const buildDir = fs.mkdtempSync(path.join(rootDir, "node_modules", ".clarify-test-"));
  process.once("exit", () => fs.rmSync(buildDir, { recursive: true, force: true }));
  const outDir = path.join(buildDir, "out");
  const tsconfig = path.join(buildDir, "tsconfig.json");
  fs.writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        strict: true,
        types: ["node"],
        skipLibCheck: true,
        esModuleInterop: true,
        rootDir,
        outDir,
      },
      files: entries.map((entry) => path.join(rootDir, entry)),
    }),
  );
  execFileSync(process.execPath, [path.join(rootDir, "node_modules/typescript/bin/tsc"), "-p", tsconfig], {
    stdio: "inherit",
  });
  const load = createRequire(import.meta.url);
  return (file) => load(path.join(outDir, file));
}
