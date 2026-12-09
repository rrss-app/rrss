#!/usr/bin/env node
// Builds the license notices that release builds embed in the executable: RRSS's own license, the license
// texts of the Rust crates (cargo-about, configured by about.toml / about.hbs), the frontend packages bundled
// into the UI, the bundled fonts and, for Windows builds, the WebView2 loader. The release workflows write it
// to apps/desktop/dist/third-party-notices.txt before `cargo build`, so Tauri compresses it into the binary
// with the other frontend assets; the About dialog reads it back. No separate file ships in the packages.
//
//   node scripts/third-party-notices.mjs [--windows] [--rust-only] [--offline] <output file>
//
// --windows    also include the WebView2 loader license (rrss.exe links or ships it)
// --rust-only  only the Rust part; CI uses it to check that the notices still generate
// --offline    skip `cargo fetch` (crate sources must already be in the cargo home)
//
// cargo-about is downloaded once per machine (pinned version, SHA-256 checked) unless CARGO_ABOUT points to
// an existing binary. The frontend part needs `pnpm install` to have run in apps/desktop.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CARGO_ABOUT_VERSION = "0.9.3";
const CARGO_ABOUT_ASSETS = {
  "linux-x64": ["x86_64-unknown-linux-musl", "3ad1e94ea1e63d69d1961f4fb15ccbbe9575d906111f96d2cb4dce6df48f71b4"],
  "linux-arm64": ["aarch64-unknown-linux-musl", "eb4d9ff6ebd2518152a8308729431a04b3836e71d2bd5ead7aea69f91a71162e"],
  "win32-x64": ["x86_64-pc-windows-msvc", "9e2942533ef1c592c4a70bdb384cae1550a3f5fc9ae40379b6662e3d2f16fe02"],
};
const BANNER = "#".repeat(80);
const THIN = "-".repeat(80);
const WINDOWS = process.platform === "win32";

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", shell: WINDOWS, ...options });
}

/** Quoted strings of a TOML string array `key = [ ... ]`, starting the search at `from`. */
function tomlArray(text, key, from = 0) {
  const match = new RegExp(`^${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "m").exec(text.slice(from));
  if (!match) throw new Error(`no ${key} = [...] found`);
  return match[1]
    .split("\n")
    .map((line) => line.replace(/#.*/, ""))
    .flatMap((line) => [...line.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
}

/** about.toml must accept exactly the licenses deny.toml allows, so the two checks cannot drift apart. */
function checkLicenseLists() {
  const deny = readFileSync(join(ROOT, "deny.toml"), "utf8");
  const section = deny.search(/^\[licenses\]/m);
  if (section < 0) throw new Error("deny.toml has no [licenses] section");
  const allowed = new Set(tomlArray(deny, "allow", section));
  const accepted = new Set(tomlArray(readFileSync(join(ROOT, "about.toml"), "utf8"), "accepted"));
  const onlyDeny = [...allowed].filter((id) => !accepted.has(id));
  const onlyAbout = [...accepted].filter((id) => !allowed.has(id));
  if (onlyDeny.length || onlyAbout.length) {
    throw new Error(
      `about.toml accepted and deny.toml [licenses] allow differ: only in deny.toml [${onlyDeny}], only in about.toml [${onlyAbout}]`,
    );
  }
}

function cargoAbout() {
  if (process.env.CARGO_ABOUT) return process.env.CARGO_ABOUT;
  const asset = CARGO_ABOUT_ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) throw new Error(`no pinned cargo-about build for ${process.platform}-${process.arch}; set CARGO_ABOUT`);
  const [target, sha256] = asset;
  const name = `cargo-about-${CARGO_ABOUT_VERSION}-${target}`;
  const dir = join(process.env.RUNNER_TEMP || tmpdir(), "rrss-cargo-about");
  const bin = join(dir, name, WINDOWS ? "cargo-about.exe" : "cargo-about");
  if (existsSync(bin)) return bin;
  mkdirSync(dir, { recursive: true });
  const url = `https://github.com/EmbarkStudios/cargo-about/releases/download/${CARGO_ABOUT_VERSION}/${name}.tar.gz`;
  // curl ships with Linux runners and Windows 10+; its retries ride out flaky runner networks.
  run("curl", ["-sSfL", "--retry", "4", "--retry-all-errors", "-o", `${name}.tar.gz`, url], { cwd: dir, shell: false });
  const archive = join(dir, `${name}.tar.gz`);
  const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (actual !== sha256) throw new Error(`cargo-about archive checksum mismatch: ${actual}`);
  // Relative paths keep GNU tar (Git Bash) from reading `C:` as a remote host.
  run("tar", ["-xzf", `${name}.tar.gz`], { cwd: dir, shell: false });
  rmSync(archive);
  return bin;
}

function rustSection({ offline }) {
  if (!offline) run("cargo", ["fetch", "--locked"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  const tmp = mkdtempSync(join(tmpdir(), "rrss-notices-"));
  try {
    const out = join(tmp, "rust.txt");
    run(cargoAbout(), ["generate", "--frozen", "about.hbs", "-o", out], { cwd: ROOT, shell: false });
    return readFileSync(out, "utf8").trim();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function frontendSection() {
  const json = run("pnpm", ["licenses", "list", "--prod", "--json"], { cwd: join(ROOT, "apps/desktop") });
  const packages = Object.values(JSON.parse(json))
    .flat()
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!packages.length) throw new Error("pnpm licenses found no production packages; run pnpm install first");
  return packages
    .map((pkg) => {
      const dir = (pkg.paths ?? [pkg.path]).find(Boolean);
      const files = dir ? readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f) && !/\.spdx$/i.test(f)).sort() : [];
      const texts = files.map((f) => readFileSync(join(dir, f), "utf8").trim());
      const head = `${pkg.name} ${(pkg.versions ?? []).join(", ")} (${pkg.license})${pkg.homepage ? `\n${pkg.homepage}` : ""}`;
      const body = texts.length ? texts.join(`\n\n`) : `No license file in the package; licensed under ${pkg.license}.`;
      return `${THIN}\n${head}\n${THIN}\n${body}`;
    })
    .join("\n\n");
}

function banner(title) {
  return ["", BANNER, `# ${title}`, BANNER, ""].join("\n");
}

function fileSection(title, path) {
  return `${THIN}\n${title}\n${THIN}\n${readFileSync(join(ROOT, path), "utf8").trim()}`;
}

function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  const output = args.find((a) => !a.startsWith("--"));
  const known = new Set(["--windows", "--rust-only", "--offline"]);
  const unknown = [...flags].filter((f) => !known.has(f));
  if (!output || unknown.length) {
    console.error("usage: node scripts/third-party-notices.mjs [--windows] [--rust-only] [--offline] <output file>");
    process.exit(2);
  }
  checkLicenseLists();
  const parts = [
    // The host's `third_party_notices` command recognizes the embedded file by this first line.
    "THIRD-PARTY SOFTWARE NOTICES",
    "",
    "RRSS includes the third-party software below, each under its own license. Generated at release time",
    "from the locked dependency versions.",
  ];
  parts.push(banner("RRSS"), readFileSync(join(ROOT, "LICENSE"), "utf8").trim());
  parts.push(banner("Rust crates"), rustSection({ offline: flags.has("--offline") }));
  if (!flags.has("--rust-only")) {
    parts.push(banner("Frontend packages"), frontendSection());
    parts.push(
      banner("Fonts"),
      fileSection("Noto Serif SC, subset bundled as RRSS Serif (SIL Open Font License 1.1)", "apps/desktop/src/assets/fonts/OFL.txt"),
      "",
      fileSection("Noto Sans SC, subset bundled as RRSS Sans (SIL Open Font License 1.1)", "apps/desktop/src/assets/fonts/OFL-sans.txt"),
    );
    if (flags.has("--windows")) {
      parts.push(
        banner("Microsoft WebView2 loader"),
        fileSection("Microsoft.Web.WebView2 SDK: license", ".github/ci/notices/WebView2-LICENSE.txt"),
        "",
        fileSection("Microsoft.Web.WebView2 SDK: notices", ".github/ci/notices/WebView2-NOTICE.txt"),
      );
    }
  }
  mkdirSync(dirname(resolve(output)), { recursive: true });
  writeFileSync(output, `${parts.join("\n")}\n`);
  console.log(`wrote ${output} (${Buffer.byteLength(parts.join("\n"))} bytes)`);
}

main();
