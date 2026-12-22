#!/usr/bin/env node
/**
 * CI-only fixture setup.
 *
 * The selftest validates that every path in bridge.config.json points to a real
 * file. On a clean CI runner there is no 24.68 GiB model weight, so generate a
 * config from the sanitized example plus empty placeholder files. This also
 * verifies that the example template stays in sync with the config validator.
 *
 * Never run this on a developer machine with a real bridge.config.json.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1"), "..");
const TMP = process.env.RUNNER_TEMP || os.tmpdir();
const root = path.join(TMP, "ci-models").replace(/\\/g, "/");

const placeholders = [
  "qwen4-35b-a3b/Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt",
  "basalt-0.7.3/bin/basalt.exe",
  "_toolchain/cuda/13.3/bin/x64",
];
for (const rel of placeholders) {
  const target = path.join(root, rel);
  if (rel.endsWith("/")) fs.mkdirSync(target, { recursive: true });
  else { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, ""); }
}

const example = path.join(REPO, "bridge", "bridge.config.example.json");
let text = fs.readFileSync(example, "utf8");
// JSON strings escape backslashes: "<LOCAL_MODELS_DIR>\\..." in the file is two chars.
text = text.split("<LOCAL_MODELS_DIR>\\\\").join(root + "/").split("<LOCAL_MODELS_DIR>").join(root);
text = text.replace("<CHANGE_ME_LOCAL_TOKEN>", "ci-local-token");
fs.writeFileSync(path.join(REPO, "bridge", "bridge.config.json"), text);
const logPath = path.join(REPO, "bridge", "logs", "upstream-8095.log");
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.writeFileSync(logPath, "ci fixture: engine log placeholder\n");
console.log("CI fixtures ready under", root);
