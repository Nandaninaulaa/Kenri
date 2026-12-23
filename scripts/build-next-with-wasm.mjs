import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const digest = createHash("sha256").update(readFileSync("public/kenri.wasm")).digest("hex");
execFileSync(process.execPath, ["node_modules/next/dist/bin/next", "build"], {
  stdio: "inherit",
  env: { ...process.env, NEXT_PUBLIC_KENRI_WASM_SHA256: digest },
});
