// @effect-diagnostics nodeBuiltinImport:off -- Exercises the local filesystem and SHA-256 verification of PortableZipUpdater.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  PortableZipUpdater,
  buildMacSwapScript,
  buildWindowsSwapScript,
  detectPortableZipUpdaterMode,
  findExtractedMacApp,
  findExtractedWindowsAppRoot,
  parseGitHubUpdateFeedConfig,
  parseSha256Sums,
  resolveMacAppBundlePath,
  selectReleaseCandidate,
  selectReleaseZipAsset,
  type GitHubReleaseAsset,
  type GitHubReleasePayload,
  type PortableZipUpdaterRuntime,
} from "./PortableZipUpdater.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("PortableZipUpdater helpers", () => {
  it("parses GitHub app-update.yml config and rejects non-GitHub or malformed entries", () => {
    expect(
      parseGitHubUpdateFeedConfig(
        "provider: github\nowner: Kopitau\nrepo: wagent\nreleaseType: release\n",
      ),
    ).toEqual({
      owner: "Kopitau",
      repo: "wagent",
    });

    expect(
      parseGitHubUpdateFeedConfig(
        "provider: 'github'\nowner: \"Kopitau\"\nrepo: 'wagent'\nchannel: nightly\n",
      ),
    ).toEqual({
      owner: "Kopitau",
      repo: "wagent",
      channel: "nightly",
    });

    expect(parseGitHubUpdateFeedConfig("provider: generic\nurl: https://example.com\n")).toBeNull();
    expect(parseGitHubUpdateFeedConfig("provider: github\nowner: ..\nrepo: wagent\n")).toBeNull();
  });

  it("detects portable Windows and unsigned macOS modes accurately", () => {
    expect(
      detectPortableZipUpdaterMode({
        platform: "win32",
        isPackaged: true,
        packageType: "portable-zip",
        hasWindowsUninstaller: false,
        isMacAppSigned: false,
      }),
    ).toBe("win-portable-zip");

    expect(
      detectPortableZipUpdaterMode({
        platform: "win32",
        isPackaged: true,
        packageType: null,
        hasWindowsUninstaller: true,
        isMacAppSigned: false,
      }),
    ).toBeNull();

    expect(
      detectPortableZipUpdaterMode({
        platform: "darwin",
        isPackaged: true,
        packageType: "unsigned-mac",
        hasWindowsUninstaller: false,
        isMacAppSigned: true,
      }),
    ).toBe("mac-unsigned-zip");

    expect(
      detectPortableZipUpdaterMode({
        platform: "darwin",
        isPackaged: true,
        packageType: null,
        hasWindowsUninstaller: false,
        isMacAppSigned: true,
      }),
    ).toBeNull();

    expect(
      detectPortableZipUpdaterMode({
        platform: "linux",
        isPackaged: true,
        packageType: null,
        hasWindowsUninstaller: false,
        isMacAppSigned: false,
      }),
    ).toBeNull();

    expect(
      detectPortableZipUpdaterMode({
        platform: "win32",
        isPackaged: false,
        packageType: "portable-zip",
        hasWindowsUninstaller: false,
        isMacAppSigned: false,
      }),
    ).toBeNull();
  });

  it("selects platform-specific ZIP assets without cross-platform collisions", () => {
    const assets: GitHubReleaseAsset[] = [
      {
        name: "T3-Code-0.1.12-arm64.dmg",
        browser_download_url:
          "https://github.com/Kopitau/wagent/releases/download/v0.1.12/T3-Code-0.1.12-arm64.dmg",
        size: 100,
      },
      {
        name: "T3-Code-0.1.12-arm64.zip",
        browser_download_url:
          "https://github.com/Kopitau/wagent/releases/download/v0.1.12/T3-Code-0.1.12-arm64.zip",
        size: 90,
      },
      {
        name: "T3-Code-0.1.12-x64.zip",
        browser_download_url:
          "https://github.com/Kopitau/wagent/releases/download/v0.1.12/T3-Code-0.1.12-x64.zip",
        size: 95,
      },
      {
        name: "T3-Code-0.1.12-win-x64-portable.zip",
        browser_download_url:
          "https://github.com/Kopitau/wagent/releases/download/v0.1.12/T3-Code-0.1.12-win-x64-portable.zip",
        size: 110,
      },
      {
        name: "T3-Code-0.1.12-x64.exe",
        browser_download_url:
          "https://github.com/Kopitau/wagent/releases/download/v0.1.12/T3-Code-0.1.12-x64.exe",
        size: 120,
      },
    ];

    expect(
      selectReleaseZipAsset(assets, { platform: "win32", arch: "x64", version: "0.1.12" })?.name,
    ).toBe("T3-Code-0.1.12-win-x64-portable.zip");

    expect(
      selectReleaseZipAsset(assets, { platform: "darwin", arch: "arm64", version: "0.1.12" })?.name,
    ).toBe("T3-Code-0.1.12-arm64.zip");

    expect(
      selectReleaseZipAsset(assets, { platform: "darwin", arch: "x64", version: "0.1.12" })?.name,
    ).toBe("T3-Code-0.1.12-x64.zip");

    // Must never pick a macOS zip on Windows if no Windows zip is present.
    expect(
      selectReleaseZipAsset(assets.slice(0, 3), {
        platform: "win32",
        arch: "x64",
        version: "0.1.12",
      }),
    ).toBeNull();
  });

  it("parses SHA256SUMS.txt lines accurately", () => {
    const digest = "a".repeat(64);
    const content = [
      `${"b".repeat(64)}  T3-Code-0.1.12-arm64.dmg`,
      `${digest} *./T3-Code-0.1.12-win-x64-portable.zip`,
    ].join("\n");
    expect(parseSha256Sums(content, "T3-Code-0.1.12-win-x64-portable.zip")).toBe(digest);
    expect(parseSha256Sums(content, "missing.zip")).toBeNull();
  });

  it("filters releases by channel, draft flag, and semver", () => {
    const releases: GitHubReleasePayload[] = [
      {
        tag_name: "v0.1.13",
        draft: true,
        prerelease: false,
        assets: [
          {
            name: "T3-Code-0.1.13-win-x64-portable.zip",
            browser_download_url: "https://example.com/draft.zip",
            size: 10,
          },
        ],
      },
      {
        tag_name: "v0.1.13-nightly.20261202.1",
        draft: false,
        prerelease: true,
        body: "Nightly notes",
        assets: [
          {
            name: "T3-Code-0.1.13-nightly.20261202.1-win-x64-portable.zip",
            browser_download_url: "https://example.com/nightly.zip",
            size: 10,
          },
        ],
      },
      {
        tag_name: "v0.1.12",
        draft: false,
        prerelease: false,
        body: "Stable notes",
        assets: [
          {
            name: "T3-Code-0.1.12-win-x64-portable.zip",
            browser_download_url: "https://example.com/stable.zip",
            size: 10,
          },
        ],
      },
    ];

    const stable = selectReleaseCandidate(releases, {
      currentVersion: "0.1.11",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      platform: "win32",
      arch: "x64",
    });
    expect(stable?.version).toBe("0.1.12");
    expect(stable?.releaseNotes).toBe("Stable notes");

    const nightly = selectReleaseCandidate(releases, {
      currentVersion: "0.1.11",
      channel: "nightly",
      allowPrerelease: true,
      allowDowngrade: false,
      platform: "win32",
      arch: "x64",
    });
    expect(nightly?.version).toBe("0.1.13-nightly.20261202.1");

    const upToDate = selectReleaseCandidate(releases, {
      currentVersion: "0.1.12",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      platform: "win32",
      arch: "x64",
    });
    expect(upToDate).toBeNull();
  });

  it("resolves macOS .app bundle paths and validates generated swap scripts", () => {
    expect(
      resolveMacAppBundlePath("/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)"),
    ).toBe("/Applications/T3 Code (Beta).app");
    expect(resolveMacAppBundlePath("/usr/local/bin/node")).toBeNull();
    expect(buildMacSwapScript()).toContain('mv "$OLD_APP" "$BACKUP_APP"');
    expect(buildWindowsSwapScript()).toContain("robocopy.exe");
  });

  it("locates extracted macOS .app and Windows portable roots in flat or nested archives", async () => {
    const macStage = await makeTempDir("t3-mac-stage-");
    await NodeFSP.mkdir(NodePath.join(macStage, "T3 Code (Beta).app"), { recursive: true });
    expect(await findExtractedMacApp(macStage)).toBe(NodePath.join(macStage, "T3 Code (Beta).app"));

    const winStage = await makeTempDir("t3-win-stage-");
    const nested = NodePath.join(winStage, "T3-Code-0.1.12-win-x64-portable");
    await NodeFSP.mkdir(nested, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(nested, "T3 Code (Beta).exe"), "MZ");
    expect(await findExtractedWindowsAppRoot(winStage, "T3 Code (Beta).exe")).toEqual({
      appRoot: nested,
      exeName: "T3 Code (Beta).exe",
    });
  });
});

describe("PortableZipUpdater lifecycle", () => {
  it("checks, downloads with SHA-256 verification, and spawns Windows portable swap script", async () => {
    const tempDir = await makeTempDir("t3-portable-win-");
    const installDir = await makeTempDir("t3-portable-install-");
    const execPath = NodePath.join(installDir, "T3 Code (Beta).exe");
    await NodeFSP.writeFile(execPath, "old-exe");

    const zipBytes = Buffer.from("fake-portable-zip-bytes");
    const zipSha256 = NodeCrypto.createHash("sha256").update(zipBytes).digest("hex");

    const events: Array<{ readonly name: string; readonly payload: unknown }> = [];
    const spawned: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    const exitCodes: number[] = [];

    const runtime: PortableZipUpdaterRuntime = {
      platform: "win32",
      arch: "x64",
      runningUnderArm64Translation: false,
      isPackaged: true,
      appVersion: "0.1.11",
      execPath,
      resourcesPath: NodePath.join(installDir, "resources"),
      tempDir,
      pid: 4242,
      fetchImpl: (async (url) => {
        const href = String(url);
        if (href.endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.1.12",
              name: "v0.1.12",
              body: "Portable release",
              draft: false,
              prerelease: false,
              published_at: "2026-12-02T00:00:00Z",
              assets: [
                {
                  name: "T3-Code-0.1.12-win-x64-portable.zip",
                  browser_download_url: "https://example.com/T3-Code-0.1.12-win-x64-portable.zip",
                  size: zipBytes.byteLength,
                },
                {
                  name: "SHA256SUMS.txt",
                  browser_download_url: "https://example.com/SHA256SUMS.txt",
                  size: 128,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (href.endsWith("/T3-Code-0.1.12-win-x64-portable.zip")) {
          return new Response(zipBytes, {
            status: 200,
            headers: { "content-length": String(zipBytes.byteLength) },
          });
        }
        if (href.endsWith("/SHA256SUMS.txt")) {
          return new Response(`${zipSha256}  T3-Code-0.1.12-win-x64-portable.zip\n`, {
            status: 200,
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
      runSync: (_command, args) => {
        const destIndex = args.indexOf("-C");
        const stageDir = destIndex >= 0 ? args[destIndex + 1] : undefined;
        if (stageDir) {
          NodeFS.writeFileSync(NodePath.join(stageDir, "T3 Code (Beta).exe"), "new-exe");
        }
        return { status: 0, stderr: "" };
      },
      spawnDetached: (command, args) => {
        spawned.push({ command, args });
      },
      exitApp: (code) => {
        exitCodes.push(code);
      },
    };

    const updater = new PortableZipUpdater(runtime, { owner: "Kopitau", repo: "wagent" });
    for (const eventName of [
      "checking-for-update",
      "update-available",
      "download-progress",
      "update-downloaded",
    ]) {
      updater.on(eventName, (payload) => events.push({ name: eventName, payload }));
    }

    await updater.checkForUpdates();
    expect(events.map((event) => event.name)).toEqual(["checking-for-update", "update-available"]);

    await updater.downloadUpdate();
    expect(events.some((event) => event.name === "download-progress")).toBe(true);
    expect(events.at(-1)).toEqual({
      name: "update-downloaded",
      payload: {
        version: "0.1.12",
        releaseNotes: "Portable release",
        releaseName: "v0.1.12",
        releaseDate: "2026-12-02T00:00:00Z",
      },
    });

    await updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.command).toBe("powershell.exe");
    expect(spawned[0]?.args).toContain("-TargetDir");
    expect(spawned[0]?.args).toContain(installDir);
    expect(spawned[0]?.args).toContain("-ExeName");
    expect(spawned[0]?.args).toContain("T3 Code (Beta).exe");
    expect(exitCodes).toEqual([0]);
  });

  it("rejects downloads when SHA256SUMS.txt does not match", async () => {
    const tempDir = await makeTempDir("t3-portable-sha-");
    const zipBytes = Buffer.from("tampered-bytes");

    const runtime: PortableZipUpdaterRuntime = {
      platform: "darwin",
      arch: "arm64",
      runningUnderArm64Translation: false,
      isPackaged: true,
      appVersion: "0.1.11",
      execPath: "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)",
      resourcesPath: "/Applications/T3 Code (Beta).app/Contents/Resources",
      tempDir,
      pid: 1001,
      fetchImpl: (async (url) => {
        const href = String(url);
        if (href.endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.1.12",
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: "T3-Code-0.1.12-arm64.zip",
                  browser_download_url: "https://example.com/T3-Code-0.1.12-arm64.zip",
                  size: zipBytes.byteLength,
                },
                {
                  name: "SHA256SUMS.txt",
                  browser_download_url: "https://example.com/SHA256SUMS.txt",
                  size: 128,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (href.endsWith("/T3-Code-0.1.12-arm64.zip")) {
          return new Response(zipBytes, { status: 200 });
        }
        return new Response(`${"0".repeat(64)}  T3-Code-0.1.12-arm64.zip\n`, { status: 200 });
      }) as typeof fetch,
      runSync: () => ({ status: 0, stderr: "" }),
      spawnDetached: () => undefined,
      exitApp: () => undefined,
    };

    const updater = new PortableZipUpdater(runtime, { owner: "Kopitau", repo: "wagent" });
    await updater.checkForUpdates();
    await expect(updater.downloadUpdate()).rejects.toThrow(/Checksum verification failed/u);
  });

  it("blocks macOS self-update before quitting when launched from a mounted volume", async () => {
    const tempDir = await makeTempDir("t3-portable-dmg-");
    const zipBytes = Buffer.from("zip-bytes");
    let exited = false;

    const runtime: PortableZipUpdaterRuntime = {
      platform: "darwin",
      arch: "arm64",
      runningUnderArm64Translation: false,
      isPackaged: true,
      appVersion: "0.1.11",
      execPath: "/Volumes/T3 Code Installer/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)",
      resourcesPath: "/Volumes/T3 Code Installer/T3 Code (Beta).app/Contents/Resources",
      tempDir,
      pid: 1002,
      fetchImpl: (async (url) => {
        if (String(url).endsWith("/releases/latest")) {
          return new Response(
            JSON.stringify({
              tag_name: "v0.1.12",
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: "T3-Code-0.1.12-arm64.zip",
                  browser_download_url: "https://example.com/T3-Code-0.1.12-arm64.zip",
                  size: zipBytes.byteLength,
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(zipBytes, { status: 200 });
      }) as typeof fetch,
      runSync: () => ({ status: 0, stderr: "" }),
      spawnDetached: () => undefined,
      exitApp: () => {
        exited = true;
      },
    };

    const updater = new PortableZipUpdater(runtime, { owner: "Kopitau", repo: "wagent" });
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    await expect(updater.quitAndInstall({ isSilent: true, isForceRunAfter: true })).rejects.toThrow(
      /Move the application into \/Applications/u,
    );
    expect(exited).toBe(false);
  });
});
