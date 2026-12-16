// Scan the exact Git tree being pushed or a distributable archive, without a remote service.
// Requires Gitleaks v8.30+. Only report paths, rule names and line numbers.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const binary = join(homedir(), ".local", "bin", "gitleaks");
const temp = mkdtempSync(join(tmpdir(), "release-privacy-"));
const sha = value => createHash("sha256").update(value).digest("hex");
const exceptions = JSON.parse(readFileSync(new URL("privacy-fixtures.json", import.meta.url), "utf8"));
const rules = String.raw`
[extend]
useDefault = true
[[rules]]
id = "local-absolute-path"
description = "Local home, external volume or temporary path"
regex = '''/(?:[U]sers|[V]olumes|private/var/folders)/[^/\s"'<>]+/'''
[[rules.allowlists]]
regexes = ['''^/[U]sers/(?:alice|[.]{3})/$''']
[[rules]]
id = "cloud-account"
description = "Cloudflare account identifier"
regex = '''(?i)(?:[0-9a-f]{32}\.r2\.cloudflarestorage\.com|(?:account_id|accountId|CLOUDFLARE_ACCOUNT_ID)["'\s:=]+[a-f0-9]{32})'''
`;
try {
  const privateFiles = new Set([
    resolve(git("rev-parse", "--git-common-dir"), "privacy-deny.txt"),
    resolve(git("rev-parse", "--git-path", "privacy-deny.txt")),
  ]);
  const privateValues = [...new Set([...privateFiles].flatMap(file =>
    existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).map(s => s.trim()).filter(Boolean) : []
  ))];
  let config = rules;
  for (const [index, value] of privateValues.entries()) {
    const pattern = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    config += '\n[[rules]]\nid="private-value-' + index + '"\ndescription="Private deployment identifier"\nregex=' + JSON.stringify("(?i)" + pattern) + '\n';
  }
  const cfg = join(temp, "rules.toml");
  writeFileSync(cfg, config, { mode: 0o600 });
  const args = process.argv.slice(2);
  const archives = [];
  if (args[0] === "--archives") {
    if (args.length < 2) throw Error("Expected archive paths");
    for (const path of args.slice(1)) {
      // Gitleaks can skip the .tgz extension. Use its recognized .tar.gz spelling.
      const file = join(temp, archives.length + ".tar.gz");
      copyFileSync(resolve(path), file);
      archives.push(file);
    }
  } else {
    const refs = args[0] === "--pre-push"
      ? readFileSync(0, "utf8").trim().split("\n").map(line => line.split(" ")[1]).filter(id => id && !/^0+$/.test(id))
      : args.length ? args : ["HEAD"];
    for (const tree of new Set(refs.map(ref => git("rev-parse", "--verify", "--end-of-options", ref + "^{tree}")))) {
      const file = join(temp, tree + ".tar");
      git("archive", "--format=tar", "--output=" + file, tree);
      archives.push(file);
    }
  }
  for (const [i, file] of archives.entries()) {
    const entries = execFileSync("tar", ["-tf", file], { encoding: "utf8" }).split("\n");
    for (const [n, entry] of entries.entries()) {
      if (!/^(?:package|packages\/environment)\/cloudflare\/examples\/official-skills\.tgz$/.test(entry)) continue;
      const nested = join(temp, i + "-" + n + ".tar.gz");
      writeFileSync(nested, execFileSync("tar", ["-xOf", file, entry], { maxBuffer: 32 * 1024 * 1024 }));
      archives.push(nested);
    }
    const result = spawnSync(existsSync(binary) ? binary : "gitleaks", ["dir", "--no-banner", "--log-level", "info",
      "--config", cfg, "--max-archive-depth", "4", "--report-format", "json", "--report-path", "-", "--exit-code", "42", file],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    if (![0, 42].includes(result.status) || /scanned ~?0 bytes/.test(result.stderr)) throw Error("Gitleaks failed. Install Gitleaks 8.30+ and check the local rules.");
    const findings = JSON.parse(result.stdout);
    if (result.status === 42 && !findings.length) throw Error("Missing Gitleaks report");
    for (const { File, RuleID, Secret, StartLine } of findings) {
      const path = File.split("!").pop().replace(/^\/?(?:package\/)?/, "");
      const fingerprint = sha(RuleID + "\n" + Secret);
      if (exceptions[fingerprint]?.some(f => path === f)) continue;
      console.error(`Privacy check failed: ${RuleID} in ${path}:${StartLine}`);
      process.exitCode = 1;
    }
  }
  if (archives.length && !process.exitCode) console.log("Privacy check passed for " + archives.length + " archive(s).");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
