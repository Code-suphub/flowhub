import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const appDirectory = resolve(new URL("../..", import.meta.url).pathname);
const packageJson = JSON.parse(readFileSync(join(appDirectory, "package.json"), "utf8"));
const installRequested = process.argv.includes("--install");
const backgroundRequested = process.argv.includes("--background");
if (backgroundRequested && !installRequested) throw new Error("--background 仅用于 --install 后台安装");
const buildArguments = process.argv.slice(2).filter((argument) => argument !== "--install" && argument !== "--background");
// A local install needs the signed app/updater archive, not a distribution DMG.
if (installRequested && !buildArguments.some(argument => argument === '--bundles' || argument.startsWith('--bundles='))) {
  buildArguments.push('--bundles', 'app');
}
const baseVersion = String(packageJson.version || "0.1.0").replace(/[^0-9.].*$/, "");
const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
const localVersion = `${baseVersion}+local.${stamp}`;
const configDirectory = mkdtempSync(join(tmpdir(), "flowhub-local-build-"));
const configPath = join(configDirectory, "tauri.local.json");
const installedExecutablePattern = "^/Applications/FlowHub\\.app/Contents/MacOS/flowhub-tauri( |$)";

function installedFlowHubPids() {
  const result = spawnSync("pgrep", ["-f", installedExecutablePattern], { encoding: "utf8" });
  if (result.status !== 0) return [];
  return String(result.stdout || "")
    .split(/\s+/)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 1);
}

function stopInstalledFlowHub() {
  const pids = installedFlowHubPids();
  for (const pid of pids) spawnSync("kill", ["-TERM", String(pid)]);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 30 && installedFlowHubPids().length; attempt += 1) {
    Atomics.wait(sleeper, 0, 0, 100);
  }
  if (installedFlowHubPids().length) {
    throw new Error("旧版 FlowHub 未能退出，请手动退出后重新安装");
  }
}

// Tauri merges this small override with tauri.conf.json. Build metadata keeps
// local iterations distinct without making them lower than the same official
// release version in SemVer, so the updater only notifies for newer releases.
writeFileSync(configPath, `${JSON.stringify({ version: localVersion }, null, 2)}\n`);

try {
  const result = spawnSync(process.execPath, [join(appDirectory, "scripts", "build", "tauri-build.mjs"), "--config", configPath, ...buildArguments], {
    cwd: appDirectory,
    stdio: "inherit"
  });
  if (result.error) throw result.error;
  if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);
  const appPath = join(appDirectory, "src-tauri", "target", "release", "bundle", "macos", "FlowHub.app");
  if (existsSync(appPath)) {
    console.log(`本地迭代包已生成：${appPath}\n版本：${localVersion}`);
    if (installRequested) {
      if (process.platform !== "darwin") throw new Error("本地自动安装目前仅支持 macOS");
      const targetPath = "/Applications/FlowHub.app";
      stopInstalledFlowHub();
      if (existsSync(targetPath)) {
        const removed = spawnSync("swift", [join(appDirectory, "scripts", "native", "trash-local-app.swift"), targetPath], { stdio: "inherit" });
        if ((removed.status ?? 1) !== 0) throw new Error("无法移除旧版 FlowHub，请先退出正在运行的应用");
      }
      const copied = spawnSync("ditto", [appPath, targetPath], { stdio: "inherit" });
      if ((copied.status ?? 1) !== 0) throw new Error("本地 FlowHub 安装失败");
      spawnSync("open", [...(backgroundRequested ? ["-g"] : []), "-a", targetPath], { stdio: "inherit" });
      console.log(`本地迭代版已安装并启动：${targetPath}`);
    }
  }
} finally {
  rmSync(configDirectory, { recursive: true, force: true });
}
