// Points the Pages app at the deployed Milestone 2 contract: replaces every
// occurrence of the address the page currently names (its <body data-contract>)
// in docs/index.html with deployment.json's contractAddress. No network.
//   node tools/set-contract.mjs
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function replaceContract(html, next) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(next))) throw new Error("the new contract address is not a 0x address");
  const m = /<body[^>]*\sdata-contract="(0x[0-9a-fA-F]{40})"/.exec(html);
  if (!m) throw new Error("docs/index.html has no <body data-contract=\"0x...\">");
  const current = m[1];
  const count = html.split(current).length - 1;
  return { html: html.split(current).join(next), previous: current, replaced: current === next ? 0 : count };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const deployment = JSON.parse(readFileSync(path.join(ROOT, "deployment.json"), "utf8"));
  if (deployment.version !== "milestone-2" || deployment.instance !== "production") { console.error("deployment.json is not the milestone-2 production deployment"); process.exit(2); }
  const file = path.join(ROOT, "docs", "index.html");
  const r = replaceContract(readFileSync(file, "utf8"), deployment.contractAddress);
  writeFileSync(file, r.html);
  console.log(`docs/index.html: ${r.previous} -> ${deployment.contractAddress} (${r.replaced} places)`);
}
