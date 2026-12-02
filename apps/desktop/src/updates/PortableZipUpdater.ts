// @effect-diagnostics nodeBuiltinImport:off -- Portable/unsigned ZIP self-updater manages local files, hashes, and OS swap helpers at the desktop boundary.
// @effect-diagnostics globalDate:off -- Download throughput calculation runs at a native async stream boundary outside Effect fibers.
/* oxlint-disable t3code/no-global-process-runtime -- Detects host platform/arch/execPath and spawns detached swap scripts at the Electron OS boundary. */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";

export type PortableZipUpdaterMode = "win-portable-zip" | "mac-unsigned-zip";

export interface GitHubUpdateFeedConfig {
  readonly owner: string;
  readonly repo: string;
  readonly channel?: string | undefined;
}

export interface GitHubReleaseAsset {
  readonly name: string;
  readonly browser_download_url: string;
  readonly size: number;
}

export interface GitHubReleasePayload {
  readonly tag_name: string;
  readonly name?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
  readonly published_at?: string | null | undefined;
  readonly assets?: ReadonlyArray<GitHubReleaseAsset> | undefined;
}

export interface SelectedPortableUpdate {
  readonly version: string;
  readonly releaseNotes: string | null;
  readonly releaseName: string | null;
  readonly releaseDate: string | undefined;
  readonly assetName: string;
  readonly assetUrl: string;
  readonly assetSize: number;
  readonly sha256AssetUrl: string | null;
}

export interface PortableZipUpdaterRuntime {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly runningUnderArm64Translation: boolean;
  readonly isPackaged: boolean;
  readonly appVersion: string;
  readonly execPath: string;
  readonly resourcesPath: string;
  readonly tempDir: string;
  readonly pid: number;
  readonly fetchImpl: typeof fetch;
  readonly spawnDetached: (command: string, args: ReadonlyArray<string>) => void;
  readonly runSync: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { readonly status: number | null; readonly stderr: string; readonly error?: Error };
  readonly exitApp: (code: number) => void;
}

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;
const SEMVER_TAG_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/u;
const SHA256_LINE_RE = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u;

function isValidGitHubSegment(value: string | undefined): value is string {
  return value !== undefined && value !== "." && value !== ".." && GITHUB_SEGMENT_RE.test(value);
}

export function parseGitHubUpdateFeedConfig(rawYml: string): GitHubUpdateFeedConfig | null {
  const entries: Record<string, string> = {};
  for (const line of rawYml.split(/\r?\n/u)) {
    const match = line.match(/^(\w+):\s*(.+)$/u);
    if (match?.[1] && match[2]) {
      entries[match[1]] = match[2].trim().replace(/^['"]|['"]$/gu, "");
    }
  }
  if (entries.provider !== "github") return null;
  const owner = entries.owner;
  const repo = entries.repo;
  if (!isValidGitHubSegment(owner) || !isValidGitHubSegment(repo)) return null;
  return {
    owner,
    repo,
    ...(entries.channel ? { channel: entries.channel } : {}),
  };
}

export function resolveMacAppBundlePath(execPath: string): string | null {
  let current = NodePath.resolve(execPath);
  for (let depth = 0; depth < 8; depth += 1) {
    if (current.endsWith(".app")) {
      return current;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function detectPortableZipUpdaterMode(input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly packageType: string | null;
  readonly hasWindowsUninstaller: boolean;
  readonly isMacAppSigned: boolean;
}): PortableZipUpdaterMode | null {
  if (!input.isPackaged) return null;

  if (input.platform === "win32") {
    if (input.packageType === "portable-zip" || !input.hasWindowsUninstaller) {
      return "win-portable-zip";
    }
    return null;
  }

  if (input.platform === "darwin") {
    if (input.packageType === "unsigned-mac" || !input.isMacAppSigned) {
      return "mac-unsigned-zip";
    }
    return null;
  }

  return null;
}

function parseVersionFromTag(tagName: string): string | null {
  const match = SEMVER_TAG_RE.exec(tagName.trim());
  return match?.[1] ?? null;
}

function isAllowedAssetDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

export function selectReleaseZipAsset(
  assets: ReadonlyArray<GitHubReleaseAsset>,
  target: {
    readonly platform: NodeJS.Platform;
    readonly arch: string;
    readonly version: string;
  },
): GitHubReleaseAsset | null {
  const zipAssets = assets.filter(
    (asset) =>
      asset.name.toLowerCase().endsWith(".zip") &&
      isAllowedAssetDownloadUrl(asset.browser_download_url),
  );
  if (zipAssets.length === 0) return null;

  const arch = target.arch.toLowerCase();
  const versionLower = target.version.toLowerCase();

  if (target.platform === "win32") {
    const winCandidates = zipAssets.filter((asset) => {
      const lower = asset.name.toLowerCase();
      return !lower.includes("-mac-") && !lower.includes("darwin") && !lower.includes("linux");
    });

    const exactPortable = winCandidates.find(
      (asset) => asset.name.toLowerCase() === `t3-code-${versionLower}-win-${arch}-portable.zip`,
    );
    if (exactPortable) return exactPortable;

    const winPortableArch = winCandidates.find((asset) => {
      const lower = asset.name.toLowerCase();
      return lower.includes("win") && lower.includes("portable") && lower.includes(arch);
    });
    if (winPortableArch) return winPortableArch;

    const winArch = winCandidates.find((asset) => {
      const lower = asset.name.toLowerCase();
      return lower.includes("win") && lower.includes(arch);
    });
    if (winArch) return winArch;

    const portableArch = winCandidates.find((asset) => {
      const lower = asset.name.toLowerCase();
      return lower.includes("portable") && lower.includes(arch);
    });
    return portableArch ?? null;
  }

  if (target.platform === "darwin") {
    const macCandidates = zipAssets.filter((asset) => {
      const lower = asset.name.toLowerCase();
      return (
        !lower.includes("-win-") &&
        !lower.includes("_win_") &&
        !lower.includes("windows") &&
        !lower.includes("portable") &&
        !lower.includes("linux")
      );
    });

    const exactArch = macCandidates.find(
      (asset) => asset.name.toLowerCase() === `t3-code-${versionLower}-${arch}.zip`,
    );
    if (exactArch) return exactArch;

    const matchingArch = macCandidates.find((asset) => {
      const lower = asset.name.toLowerCase();
      return (
        lower.endsWith(`-${arch}.zip`) ||
        lower.endsWith(`-${arch}-mac.zip`) ||
        lower.endsWith(`-mac-${arch}.zip`)
      );
    });
    if (matchingArch) return matchingArch;

    const universal = macCandidates.find((asset) =>
      asset.name.toLowerCase().endsWith("-universal.zip"),
    );
    return universal ?? null;
  }

  return null;
}

function findSha256SumsAsset(assets: ReadonlyArray<GitHubReleaseAsset>): GitHubReleaseAsset | null {
  return (
    assets.find((asset) => {
      const lower = asset.name.toLowerCase();
      return (
        (lower === "sha256sums.txt" || lower === "checksums.txt" || lower === "sha256sums") &&
        isAllowedAssetDownloadUrl(asset.browser_download_url)
      );
    }) ?? null
  );
}

export function parseSha256Sums(content: string, assetName: string): string | null {
  const normalizedTarget = NodePath.posix.basename(assetName).toLowerCase();
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = SHA256_LINE_RE.exec(trimmed);
    if (!match?.[1] || !match[2]) continue;
    const listedName = NodePath.posix.basename(match[2].trim().replace(/\\/gu, "/")).toLowerCase();
    if (listedName === normalizedTarget) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

export function selectReleaseCandidate(
  releases: ReadonlyArray<GitHubReleasePayload>,
  options: {
    readonly currentVersion: string;
    readonly channel: string;
    readonly allowPrerelease: boolean;
    readonly allowDowngrade: boolean;
    readonly platform: NodeJS.Platform;
    readonly arch: string;
  },
): SelectedPortableUpdate | null {
  const targetChannel =
    options.channel === "nightly" || options.allowPrerelease ? "nightly" : "latest";
  let best: SelectedPortableUpdate | null = null;

  for (const release of releases) {
    if (release.draft) continue;
    const version = parseVersionFromTag(release.tag_name);
    if (!version) continue;

    const releaseChannel = desktopUpdateChannelOf(version);
    if (targetChannel === "latest") {
      if (release.prerelease || releaseChannel !== "latest") continue;
    } else if (releaseChannel !== "nightly") {
      continue;
    }

    const assets = release.assets ?? [];
    const asset = selectReleaseZipAsset(assets, {
      platform: options.platform,
      arch: options.arch,
      version,
    });
    if (!asset) continue;

    if (best !== null && compareSemverVersions(version, best.version) <= 0) {
      continue;
    }

    const sha256Asset = findSha256SumsAsset(assets);
    best = {
      version,
      releaseNotes: typeof release.body === "string" && release.body.trim() ? release.body : null,
      releaseName: typeof release.name === "string" && release.name.trim() ? release.name : null,
      releaseDate:
        typeof release.published_at === "string" && release.published_at.trim()
          ? release.published_at
          : undefined,
      assetName: asset.name,
      assetUrl: asset.browser_download_url,
      assetSize: asset.size,
      sha256AssetUrl: sha256Asset?.browser_download_url ?? null,
    };
  }

  if (!best) return null;
  const cmp = compareSemverVersions(best.version, options.currentVersion);
  if (!options.allowDowngrade && cmp <= 0) return null;
  if (options.allowDowngrade && cmp === 0) return null;

  return best;
}

export function buildMacSwapScript(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'PID="$1"',
    'OLD_APP="$2"',
    'NEW_APP="$3"',
    'STAGE_DIR="$4"',
    'ZIP_PATH="$5"',
    'RELAUNCH="$6"',
    'SCRIPT_PATH="$7"',
    'BACKUP_APP="${OLD_APP}.update-backup.$$"',
    "i=0",
    'while kill -0 "$PID" 2>/dev/null && [ "$i" -lt 120 ]; do',
    "  sleep 0.5",
    "  i=$((i + 1))",
    "done",
    'mv "$OLD_APP" "$BACKUP_APP"',
    'if mv "$NEW_APP" "$OLD_APP"; then',
    '  /usr/bin/xattr -dr com.apple.quarantine "$OLD_APP" 2>/dev/null || true',
    '  rm -rf "$BACKUP_APP" "$STAGE_DIR" "$ZIP_PATH" "$SCRIPT_PATH"',
    "else",
    '  mv "$BACKUP_APP" "$OLD_APP" 2>/dev/null || true',
    '  rm -f "$SCRIPT_PATH"',
    "  exit 1",
    "fi",
    'if [ "$RELAUNCH" = "1" ]; then',
    '  /usr/bin/open -n "$OLD_APP"',
    "fi",
    "",
  ].join("\n");
}

export function buildWindowsSwapScript(): string {
  return [
    "param(",
    "  [Parameter(Mandatory=$true)][int]$ParentPid,",
    "  [Parameter(Mandatory=$true)][string]$NewDir,",
    "  [Parameter(Mandatory=$true)][string]$TargetDir,",
    "  [Parameter(Mandatory=$true)][string]$ExeName,",
    "  [Parameter(Mandatory=$true)][string]$StageDir,",
    "  [Parameter(Mandatory=$true)][string]$ZipPath,",
    "  [Parameter(Mandatory=$true)][string]$Relaunch,",
    "  [Parameter(Mandatory=$true)][string]$ScriptPath",
    ")",
    '$ErrorActionPreference = "Stop"',
    "$attempts = 0",
    "while ($attempts -lt 120) {",
    "  $proc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue",
    "  if (-not $proc) { break }",
    "  Start-Sleep -Milliseconds 500",
    "  $attempts++",
    "}",
    "Start-Sleep -Milliseconds 500",
    '$src = $NewDir.TrimEnd("\\")',
    '$dst = $TargetDir.TrimEnd("\\")',
    '& robocopy.exe $src $dst /MIR /XD "user-data" "data" ".t3" /R:10 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null',
    "$rc = $LASTEXITCODE",
    "if ($rc -ge 8) { exit $rc }",
    "Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue",
    "Remove-Item -LiteralPath $ZipPath -Force -ErrorAction SilentlyContinue",
    'if ($Relaunch -eq "1") {',
    "  $exePath = Join-Path $dst $ExeName",
    "  if (Test-Path -LiteralPath $exePath) {",
    "    Start-Process -FilePath $exePath -WorkingDirectory $dst",
    "  }",
    "}",
    "Remove-Item -LiteralPath $ScriptPath -Force -ErrorAction SilentlyContinue",
    "",
  ].join("\r\n");
}

export async function findExtractedMacApp(stageDir: string): Promise<string | null> {
  const entries = await NodeFSP.readdir(stageDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith(".app")) {
      return NodePath.join(stageDir, entry.name);
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "__MACOSX") continue;
    const nestedDir = NodePath.join(stageDir, entry.name);
    const nestedEntries = await NodeFSP.readdir(nestedDir, { withFileTypes: true });
    for (const nested of nestedEntries) {
      if (nested.isDirectory() && nested.name.endsWith(".app")) {
        return NodePath.join(nestedDir, nested.name);
      }
    }
  }
  return null;
}

export async function findExtractedWindowsAppRoot(
  stageDir: string,
  expectedExeName: string,
): Promise<{ readonly appRoot: string; readonly exeName: string } | null> {
  const matchInDir = async (dir: string): Promise<string | null> => {
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    const exact = entries.find(
      (entry) => entry.isFile() && entry.name.toLowerCase() === expectedExeName.toLowerCase(),
    );
    if (exact) return exact.name;
    const fallback = entries.find(
      (entry) =>
        entry.isFile() &&
        entry.name.toLowerCase().endsWith(".exe") &&
        entry.name.toLowerCase().startsWith("t3 code"),
    );
    return fallback?.name ?? null;
  };

  const topLevelMatch = await matchInDir(stageDir);
  if (topLevelMatch) {
    return { appRoot: stageDir, exeName: topLevelMatch };
  }

  const entries = await NodeFSP.readdir(stageDir, { withFileTypes: true });
  const subdirs = entries.filter((entry) => entry.isDirectory() && entry.name !== "__MACOSX");
  if (subdirs.length === 1 && subdirs[0]) {
    const nestedDir = NodePath.join(stageDir, subdirs[0].name);
    const nestedMatch = await matchInDir(nestedDir);
    if (nestedMatch) {
      return { appRoot: nestedDir, exeName: nestedMatch };
    }
  }

  return null;
}

function readPackageTypeSync(resourcesPath: string): string | null {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(resourcesPath, "package-type"), "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function hasWindowsUninstallerSync(execPath: string): boolean {
  try {
    const entries = NodeFS.readdirSync(NodePath.dirname(execPath));
    return entries.some((entry) => /^uninstall .+\.exe$/iu.test(entry));
  } catch {
    return false;
  }
}

function isMacAppDeveloperIdSignedSync(execPath: string): boolean {
  const bundlePath = resolveMacAppBundlePath(execPath);
  if (!bundlePath) return false;
  const result = NodeChildProcess.spawnSync("/usr/bin/codesign", ["-dv", bundlePath], {
    encoding: "utf8",
    timeout: 5_000,
  });
  if (result.status !== 0) return false;
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return /Authority=Developer ID Application:/u.test(output);
}

function createDefaultPortableRuntime(input: {
  readonly isPackaged: boolean;
  readonly appVersion: string;
  readonly runningUnderArm64Translation: boolean;
  readonly exitApp: (code: number) => void;
}): PortableZipUpdaterRuntime {
  return {
    platform: process.platform,
    arch: process.arch,
    runningUnderArm64Translation: input.runningUnderArm64Translation,
    isPackaged: input.isPackaged,
    appVersion: input.appVersion,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath ?? "",
    tempDir: NodeOS.tmpdir(),
    pid: process.pid,
    fetchImpl: globalThis.fetch,
    spawnDetached: (command, args) => {
      const child = NodeChildProcess.spawn(command, [...args], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    },
    runSync: (command, args) => {
      const result = NodeChildProcess.spawnSync(command, [...args], {
        encoding: "utf8",
        timeout: 120_000,
        windowsHide: true,
      });
      return {
        status: result.status,
        stderr: result.stderr ?? "",
        ...(result.error ? { error: result.error } : {}),
      };
    },
    exitApp: input.exitApp,
  };
}

export class PortableZipUpdater extends NodeEvents.EventEmitter {
  channel: string | null = "latest";
  allowPrerelease = false;
  allowDowngrade = false;
  autoDownload = false;
  autoInstallOnAppQuit = false;
  fullChangelog = false;
  disableDifferentialDownload = false;

  private readonly runtime: PortableZipUpdaterRuntime;
  private feedConfig: GitHubUpdateFeedConfig | null;
  private pendingUpdate: SelectedPortableUpdate | null = null;
  private downloadedUpdate: {
    readonly update: SelectedPortableUpdate;
    readonly zipPath: string;
  } | null = null;

  constructor(runtime: PortableZipUpdaterRuntime, feedConfig: GitHubUpdateFeedConfig | null) {
    super();
    this.runtime = runtime;
    this.feedConfig = feedConfig;
  }

  static tryCreateForCurrentApp(input: {
    readonly isPackaged: boolean;
    readonly appVersion: string;
    readonly runningUnderArm64Translation: boolean;
    readonly exitApp: (code: number) => void;
  }): { readonly mode: PortableZipUpdaterMode; readonly updater: PortableZipUpdater } | null {
    const runtime = createDefaultPortableRuntime(input);
    const packageType = readPackageTypeSync(runtime.resourcesPath);
    const mode = detectPortableZipUpdaterMode({
      platform: runtime.platform,
      isPackaged: runtime.isPackaged,
      packageType,
      hasWindowsUninstaller:
        runtime.platform === "win32" ? hasWindowsUninstallerSync(runtime.execPath) : false,
      isMacAppSigned:
        runtime.platform === "darwin" ? isMacAppDeveloperIdSignedSync(runtime.execPath) : false,
    });
    if (!mode) return null;

    let feedConfig: GitHubUpdateFeedConfig | null = null;
    try {
      const rawYml = NodeFS.readFileSync(
        NodePath.join(runtime.resourcesPath, "app-update.yml"),
        "utf8",
      );
      feedConfig = parseGitHubUpdateFeedConfig(rawYml);
    } catch {
      feedConfig = null;
    }
    if (!feedConfig) return null;

    return {
      mode,
      updater: new PortableZipUpdater(runtime, feedConfig),
    };
  }

  setGitHubFeed(config: GitHubUpdateFeedConfig): void {
    this.feedConfig = config;
  }

  private getTargetArch(): string {
    if (this.runtime.platform === "darwin" && this.runtime.runningUnderArm64Translation) {
      return "arm64";
    }
    return this.runtime.arch;
  }

  private async fetchJson<T>(
    url: string,
  ): Promise<{ readonly status: number; readonly data: T | null }> {
    const response = await this.runtime.fetchImpl(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `T3-Code-Updater/${this.runtime.appVersion}`,
      },
    });
    if (response.status === 404) {
      return { status: 404, data: null };
    }
    if (!response.ok) {
      throw new Error(`GitHub releases request failed with HTTP ${response.status}.`);
    }
    const data = (await response.json()) as T;
    return { status: response.status, data };
  }

  async checkForUpdates(): Promise<void> {
    const feed = this.feedConfig;
    if (!feed) {
      throw new Error("GitHub update feed is not configured in app-update.yml.");
    }

    this.emit("checking-for-update");

    const baseApi = `https://api.github.com/repos/${encodeURIComponent(feed.owner)}/${encodeURIComponent(feed.repo)}`;
    const wantsNightly = this.channel === "nightly" || this.allowPrerelease;
    let releases: ReadonlyArray<GitHubReleasePayload> = [];

    if (!wantsNightly) {
      const latest = await this.fetchJson<GitHubReleasePayload>(`${baseApi}/releases/latest`);
      if (latest.data) {
        releases = [latest.data];
      }
    }

    if (releases.length === 0) {
      const listed = await this.fetchJson<ReadonlyArray<GitHubReleasePayload>>(
        `${baseApi}/releases?per_page=20`,
      );
      releases = Array.isArray(listed.data) ? listed.data : [];
    }

    const candidate = selectReleaseCandidate(releases, {
      currentVersion: this.runtime.appVersion,
      channel: this.channel ?? "latest",
      allowPrerelease: this.allowPrerelease,
      allowDowngrade: this.allowDowngrade,
      platform: this.runtime.platform,
      arch: this.getTargetArch(),
    });

    if (!candidate) {
      this.pendingUpdate = null;
      this.emit("update-not-available", { version: this.runtime.appVersion });
      return;
    }

    this.pendingUpdate = candidate;
    this.emit("update-available", {
      version: candidate.version,
      ...(candidate.releaseNotes !== null ? { releaseNotes: candidate.releaseNotes } : {}),
      ...(candidate.releaseName !== null ? { releaseName: candidate.releaseName } : {}),
      ...(candidate.releaseDate !== undefined ? { releaseDate: candidate.releaseDate } : {}),
    });
  }

  async downloadUpdate(): Promise<void> {
    const update = this.pendingUpdate;
    if (!update) {
      throw new Error("No available update to download. Check for updates first.");
    }

    const updateDir = NodePath.join(
      this.runtime.tempDir,
      "t3code-portable-updates",
      update.version,
    );
    await NodeFSP.mkdir(updateDir, { recursive: true });

    const finalPath = NodePath.join(updateDir, NodePath.basename(update.assetName));
    const partPath = `${finalPath}.part`;

    const response = await this.runtime.fetchImpl(update.assetUrl, {
      headers: {
        Accept: "application/octet-stream",
        "User-Agent": `T3-Code-Updater/${this.runtime.appVersion}`,
      },
      redirect: "follow",
    });
    if (!response.ok || !response.body) {
      throw new Error(`Failed to download ${update.assetName} (HTTP ${response.status}).`);
    }

    const headerLength = Number(response.headers.get("content-length") ?? "0");
    const total = headerLength > 0 ? headerLength : Math.max(update.assetSize, 0);
    const hash = NodeCrypto.createHash("sha256");
    const fileHandle = await NodeFSP.open(partPath, "w");
    let transferred = 0;
    const startedAt = Date.now();

    try {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        hash.update(value);
        await fileHandle.write(value);
        transferred += value.byteLength;
        const elapsedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.001);
        const percent = total > 0 ? Math.min(99, (transferred / total) * 100) : 0;
        this.emit("download-progress", {
          percent,
          transferred,
          total,
          bytesPerSecond: Math.round(transferred / elapsedSeconds),
        });
      }
      await fileHandle.close();

      const actualSha256 = hash.digest("hex");
      if (update.sha256AssetUrl) {
        const sumsResponse = await this.runtime.fetchImpl(update.sha256AssetUrl, {
          headers: {
            Accept: "application/octet-stream",
            "User-Agent": `T3-Code-Updater/${this.runtime.appVersion}`,
          },
          redirect: "follow",
        });
        if (!sumsResponse.ok) {
          throw new Error(`Failed to fetch SHA256SUMS.txt (HTTP ${sumsResponse.status}).`);
        }
        const expectedSha256 = parseSha256Sums(await sumsResponse.text(), update.assetName);
        if (expectedSha256 && expectedSha256 !== actualSha256) {
          throw new Error(
            `Checksum verification failed for ${update.assetName}: expected ${expectedSha256}, got ${actualSha256}.`,
          );
        }
      }

      await NodeFSP.rm(finalPath, { force: true });
      await NodeFSP.rename(partPath, finalPath);
    } catch (error) {
      await fileHandle.close().catch(() => undefined);
      await NodeFSP.rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    }

    this.emit("download-progress", {
      percent: 100,
      transferred,
      total: total || transferred,
      bytesPerSecond: 0,
    });

    this.downloadedUpdate = { update, zipPath: finalPath };
    this.emit("update-downloaded", {
      version: update.version,
      ...(update.releaseNotes !== null ? { releaseNotes: update.releaseNotes } : {}),
      ...(update.releaseName !== null ? { releaseName: update.releaseName } : {}),
      ...(update.releaseDate !== undefined ? { releaseDate: update.releaseDate } : {}),
    });
  }

  async quitAndInstall(options: {
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
  }): Promise<void> {
    const downloaded = this.downloadedUpdate;
    if (!downloaded) {
      throw new Error("No downloaded update is ready to install.");
    }
    if (!NodeFS.existsSync(downloaded.zipPath)) {
      throw new Error(`Downloaded update archive is missing: ${downloaded.zipPath}`);
    }

    const workRoot = NodePath.join(this.runtime.tempDir, "t3code-portable-updates");
    await NodeFSP.mkdir(workRoot, { recursive: true });
    const runId = NodeCrypto.randomUUID().slice(0, 12);
    const stageDir = NodePath.join(workRoot, `stage-${downloaded.update.version}-${runId}`);
    await NodeFSP.mkdir(stageDir, { recursive: true });

    const relaunchFlag = options.isForceRunAfter ? "1" : "0";

    if (this.runtime.platform === "darwin") {
      const currentAppPath = resolveMacAppBundlePath(this.runtime.execPath);
      if (!currentAppPath) {
        throw new Error("Could not locate the running macOS .app bundle to replace.");
      }
      if (currentAppPath.includes("/AppTranslocation/") || currentAppPath.startsWith("/Volumes/")) {
        throw new Error(
          "Move the application into /Applications before installing an in-app update.",
        );
      }
      try {
        await NodeFSP.access(NodePath.dirname(currentAppPath), NodeFS.constants.W_OK);
      } catch {
        throw new Error(
          `Cannot write to ${NodePath.dirname(currentAppPath)}. Move the application to a writable Applications folder.`,
        );
      }

      const extract = this.runtime.runSync("/usr/bin/ditto", ["-xk", downloaded.zipPath, stageDir]);
      if (extract.error || extract.status !== 0) {
        await NodeFSP.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        throw new Error(
          `Failed to extract macOS update archive: ${extract.error?.message ?? (extract.stderr.trim() || `exit ${extract.status}`)}`,
        );
      }

      const extractedAppPath = await findExtractedMacApp(stageDir);
      if (!extractedAppPath) {
        await NodeFSP.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        throw new Error("The downloaded macOS update archive did not contain a .app bundle.");
      }

      const scriptPath = NodePath.join(workRoot, `apply-update-${runId}.sh`);
      await NodeFSP.writeFile(scriptPath, buildMacSwapScript(), { mode: 0o700 });
      this.runtime.spawnDetached("/bin/sh", [
        scriptPath,
        String(this.runtime.pid),
        currentAppPath,
        extractedAppPath,
        stageDir,
        downloaded.zipPath,
        relaunchFlag,
        scriptPath,
      ]);
      this.runtime.exitApp(0);
      return;
    }

    if (this.runtime.platform === "win32") {
      const targetDir = NodePath.dirname(this.runtime.execPath);
      const currentExeName = NodePath.basename(this.runtime.execPath);
      try {
        await NodeFSP.access(targetDir, NodeFS.constants.W_OK);
      } catch {
        throw new Error(
          `Cannot write to portable folder ${targetDir}. Move the folder to a user-writable location.`,
        );
      }

      let extract = this.runtime.runSync("tar.exe", ["-xf", downloaded.zipPath, "-C", stageDir]);
      if (extract.error || extract.status !== 0) {
        const psEscape = (value: string) => value.replace(/'/gu, "''");
        extract = this.runtime.runSync("powershell.exe", [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `Expand-Archive -LiteralPath '${psEscape(downloaded.zipPath)}' -DestinationPath '${psEscape(stageDir)}' -Force`,
        ]);
      }
      if (extract.error || extract.status !== 0) {
        await NodeFSP.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        throw new Error(
          `Failed to extract Windows portable archive: ${extract.error?.message ?? (extract.stderr.trim() || `exit ${extract.status}`)}`,
        );
      }

      const extracted = await findExtractedWindowsAppRoot(stageDir, currentExeName);
      if (!extracted) {
        await NodeFSP.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        throw new Error(
          `The downloaded Windows portable archive did not contain ${currentExeName}.`,
        );
      }

      const scriptPath = NodePath.join(workRoot, `apply-update-${runId}.ps1`);
      await NodeFSP.writeFile(scriptPath, buildWindowsSwapScript(), "utf8");
      this.runtime.spawnDetached("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-File",
        scriptPath,
        "-ParentPid",
        String(this.runtime.pid),
        "-NewDir",
        extracted.appRoot,
        "-TargetDir",
        targetDir,
        "-ExeName",
        extracted.exeName,
        "-StageDir",
        stageDir,
        "-ZipPath",
        downloaded.zipPath,
        "-Relaunch",
        relaunchFlag,
        "-ScriptPath",
        scriptPath,
      ]);
      this.runtime.exitApp(0);
      return;
    }

    throw new Error(
      `Portable ZIP self-update is not supported on platform ${this.runtime.platform}.`,
    );
  }
}
