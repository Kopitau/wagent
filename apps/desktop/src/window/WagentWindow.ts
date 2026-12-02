import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import * as Electron from "electron";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopClerk from "../app/DesktopClerk.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import { getDesktopOrigin, getDesktopUrl } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import {
  QUIT_SHORTCUT_CHANNEL,
  TRACKPAD_SCROLL_BEGIN_CHANNEL,
  TRACKPAD_SCROLL_END_CHANNEL,
  WAGENT_WINDOW_NAVIGATE_CHANNEL,
  WINDOW_FULLSCREEN_STATE_CHANNEL,
} from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import {
  DEVELOPMENT_LOAD_RETRY_DELAYS_MS,
  MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS,
  RENDERER_RECOVERY_MAX_ATTEMPTS,
  RENDERER_RECOVERY_RELOAD_DELAY_MS,
  RENDERER_RECOVERY_WINDOW_MS,
  concealPendingQuitWindow,
  displayMatching,
  getIconOption,
  getInitialWindowBackgroundColor,
  getWindowTitleBarOptions,
  isRetryableDevelopmentRendererLoadFailure,
  isSameOriginRendererNavigation,
  normalBoundsOnWindowDisplay,
  readDisplayBoundsOrEmpty,
  syncMacosWindowButtons,
  windowBoundsEqual,
  windowFitsWithinDisplay,
  type DisplayBounds,
} from "./DesktopWindow.ts";
import { makeQuitShortcutHandler } from "./QuitHold.ts";
import { registerTrustedWindowRemoteRequestHeaders } from "./RemoteRequestHeaders.ts";
import { m } from "../i18n/messages.ts";
import { msg } from "gt-i18n";

const WAGENT_WINDOW_ROLE_ARGUMENT = "--t3-window-role=wagent";
const WAGENT_WINDOW_DEFAULT_ROUTE = "/wagent-window";
const WAGENT_DOCK_GAP_PX = 12;

export function normalizeWagentWindowRoute(rawPath?: string | null): string {
  const trimmed = rawPath?.trim() ?? "";
  if (trimmed === "" || trimmed === "/") {
    return WAGENT_WINDOW_DEFAULT_ROUTE;
  }
  const withoutHash = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (withoutHash.startsWith("?")) {
    return `${WAGENT_WINDOW_DEFAULT_ROUTE}${withoutHash}`;
  }
  const withLeadingSlash = withoutHash.startsWith("/") ? withoutHash : `/${withoutHash}`;

  if (
    withLeadingSlash === WAGENT_WINDOW_DEFAULT_ROUTE ||
    withLeadingSlash === `${WAGENT_WINDOW_DEFAULT_ROUTE}/`
  ) {
    return WAGENT_WINDOW_DEFAULT_ROUTE;
  }
  if (
    withLeadingSlash.startsWith(`${WAGENT_WINDOW_DEFAULT_ROUTE}/`) ||
    withLeadingSlash.startsWith(`${WAGENT_WINDOW_DEFAULT_ROUTE}?`)
  ) {
    return withLeadingSlash;
  }
  if (withLeadingSlash === "/library" || withLeadingSlash.startsWith("/library?")) {
    return `${WAGENT_WINDOW_DEFAULT_ROUTE}/study`;
  }
  if (withLeadingSlash.startsWith("/library/")) {
    const rest = withLeadingSlash.slice("/library/".length);
    return `${WAGENT_WINDOW_DEFAULT_ROUTE}/read/${rest}`;
  }
  if (withLeadingSlash === "/wagent" || withLeadingSlash.startsWith("/wagent?")) {
    return `${WAGENT_WINDOW_DEFAULT_ROUTE}?drawer=wagent`;
  }
  if (withLeadingSlash.startsWith("?")) {
    return `${WAGENT_WINDOW_DEFAULT_ROUTE}${withLeadingSlash}`;
  }
  return `${WAGENT_WINDOW_DEFAULT_ROUTE}${withLeadingSlash}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function centeredOnDisplay(
  display: DisplayBounds,
  desiredSize: { readonly width: number; readonly height: number },
): DesktopAppSettings.DesktopWindowBounds {
  const width = Math.min(desiredSize.width, display.width);
  const height = Math.min(desiredSize.height, display.height);
  return {
    x: Math.round(display.x + (display.width - width) / 2),
    y: Math.round(display.y + (display.height - height) / 2),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/** Resolves initial Wagent window bounds: persisted fit, secondary display, side-dock, or cascade. */
export function resolveInitialWagentWindowBounds(
  persistedBounds: DesktopAppSettings.DesktopWindowBounds | null | undefined,
  mainBounds: DisplayBounds | null,
  displays: readonly DisplayBounds[],
): DesktopAppSettings.DesktopWindowBounds | typeof DesktopAppSettings.DEFAULT_WAGENT_WINDOW_SIZE {
  if (
    persistedBounds != null &&
    displays.some((display) => windowFitsWithinDisplay(persistedBounds, display))
  ) {
    return persistedBounds;
  }

  if (displays.length === 0) {
    return DesktopAppSettings.DEFAULT_WAGENT_WINDOW_SIZE;
  }

  const mainDisplay =
    (mainBounds !== null ? displayMatching(mainBounds, displays) : undefined) ?? displays[0]!;
  const secondaryDisplay = displays.find((display) => display !== mainDisplay);
  if (secondaryDisplay !== undefined) {
    return centeredOnDisplay(secondaryDisplay, DesktopAppSettings.DEFAULT_WAGENT_WINDOW_SIZE);
  }

  if (mainBounds !== null) {
    const rightSpace =
      mainDisplay.x + mainDisplay.width - (mainBounds.x + mainBounds.width + WAGENT_DOCK_GAP_PX);
    if (rightSpace >= DesktopAppSettings.MIN_WAGENT_WINDOW_SIZE.width) {
      const width = Math.min(DesktopAppSettings.DEFAULT_WAGENT_WINDOW_SIZE.width, rightSpace);
      const height = Math.min(
        Math.max(mainBounds.height, DesktopAppSettings.MIN_WAGENT_WINDOW_SIZE.height),
        mainDisplay.height,
      );
      return {
        x: Math.round(mainBounds.x + mainBounds.width + WAGENT_DOCK_GAP_PX),
        y: Math.round(
          clamp(mainBounds.y, mainDisplay.y, mainDisplay.y + mainDisplay.height - height),
        ),
        width: Math.round(width),
        height: Math.round(height),
      };
    }

    const leftSpace = mainBounds.x - mainDisplay.x - WAGENT_DOCK_GAP_PX;
    if (leftSpace >= DesktopAppSettings.MIN_WAGENT_WINDOW_SIZE.width) {
      const width = Math.min(DesktopAppSettings.DEFAULT_WAGENT_WINDOW_SIZE.width, leftSpace);
      const height = Math.min(
        Math.max(mainBounds.height, DesktopAppSettings.MIN_WAGENT_WINDOW_SIZE.height),
        mainDisplay.height,
      );
      return {
        x: Math.round(mainBounds.x - width - WAGENT_DOCK_GAP_PX),
        y: Math.round(
          clamp(mainBounds.y, mainDisplay.y, mainDisplay.y + mainDisplay.height - height),
        ),
        width: Math.round(width),
        height: Math.round(height),
      };
    }
  }

  const base = centeredOnDisplay(mainDisplay, DesktopAppSettings.DEFAULT_WAGENT_WINDOW_SIZE);
  if (mainBounds === null) {
    return base;
  }
  return {
    ...base,
    x: Math.round(
      clamp(base.x + 36, mainDisplay.x, mainDisplay.x + mainDisplay.width - base.width),
    ),
    y: Math.round(
      clamp(base.y + 28, mainDisplay.y, mainDisplay.y + mainDisplay.height - base.height),
    ),
  };
}

type WagentWindowRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopState.DesktopState
  | DesktopAssets.DesktopAssets
  | DesktopAppSettings.DesktopAppSettings
  | DesktopClientSettings.DesktopClientSettings
  | ElectronApp.ElectronApp
  | ElectronMenu.ElectronMenu
  | ElectronShell.ElectronShell
  | ElectronTheme.ElectronTheme
  | ElectronWindow.ElectronWindow
  | DesktopRendererHistory.DesktopRendererHistory;

export class WagentWindow extends Context.Service<
  WagentWindow,
  {
    readonly open: (
      path?: string,
    ) => Effect.Effect<
      Option.Option<Electron.BrowserWindow>,
      ElectronWindow.ElectronWindowCreateError
    >;
    readonly flushBounds: Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/WagentWindow") {}

const { logInfo: logWagentWindowInfo, logWarning: logWagentWindowWarning } =
  makeComponentLogger("wagent-window");

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const assets = yield* DesktopAssets.DesktopAssets;
  const electronMenu = yield* ElectronMenu.ElectronMenu;
  const electronShell = yield* ElectronShell.ElectronShell;
  const electronTheme = yield* ElectronTheme.ElectronTheme;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const electronApp = yield* ElectronApp.ElectronApp;
  const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;
  const context = yield* Effect.context<WagentWindowRuntimeServices>();
  const runFork = Effect.runForkWith(context);
  const runPromise = Effect.runPromiseWith(context);
  const mutex = yield* Semaphore.make(1);
  const pendingReveals = new WeakMap<Electron.BrowserWindow, Effect.Effect<void>>();
  let flushWagentBounds: Effect.Effect<void> = Effect.void;

  const revealWagent = (window: Electron.BrowserWindow) =>
    Effect.suspend(() => pendingReveals.get(window) ?? electronWindow.reveal(window));

  const readLiveWagent = ElectronWindow.readWagentWindow(electronWindow);

  const dispatchNavigate = (window: Electron.BrowserWindow, route: string) =>
    Effect.sync(() => {
      if (window.isDestroyed()) return;
      const send = () => {
        if (!window.isDestroyed()) {
          window.webContents.send(WAGENT_WINDOW_NAVIGATE_CHANNEL, route);
        }
      };
      if (window.webContents.isLoadingMainFrame()) {
        window.webContents.once("did-finish-load", send);
        return;
      }
      send();
    });

  const createWagentWindow = Effect.fn("desktop.wagentWindow.create")(function* (
    initialRoute: string,
  ): Effect.fn.Return<
    Option.Option<Electron.BrowserWindow>,
    ElectronWindow.ElectronWindowCreateError
  > {
    if (yield* Ref.get(desktopState.quitting)) return Option.none();
    const applicationBaseUrl = getDesktopUrl(environment.isDevelopment);
    const buildTargetUrl = (route: string) => `${applicationBaseUrl}#${route}`;
    let currentTargetRoute = initialRoute;

    const iconPaths = yield* assets.iconPaths;
    const iconOption = getIconOption(iconPaths, environment.platform);
    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const persistedSettings = yield* desktopSettings.get;
    const persistedBounds = persistedSettings.wagentWindowBounds ?? null;
    const mainWindow = yield* electronWindow.main;
    const mainBounds =
      Option.isSome(mainWindow) && !mainWindow.value.isDestroyed()
        ? mainWindow.value.getBounds()
        : null;
    const displays = readDisplayBoundsOrEmpty();
    const initialBounds = resolveInitialWagentWindowBounds(persistedBounds, mainBounds, displays);
    const restoredPersistedBounds = persistedBounds !== null && initialBounds === persistedBounds;

    const window = yield* electronWindow.create(
      {
        ...initialBounds,
        minWidth: DesktopAppSettings.MIN_WAGENT_WINDOW_SIZE.width,
        minHeight: DesktopAppSettings.MIN_WAGENT_WINDOW_SIZE.height,
        show: false,
        autoHideMenuBar: true,
        ...(environment.platform === "darwin" ? { disableAutoHideCursor: true } : {}),
        backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
        ...iconOption,
        title: "Wagent",
        ...getWindowTitleBarOptions(shouldUseDarkColors, environment.platform),
        webPreferences: {
          preload: environment.preloadPath,
          backgroundThrottling: false,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          disableHtmlFullscreenWindowResize: true,
          additionalArguments: [WAGENT_WINDOW_ROLE_ARGUMENT],
        },
      },
      { auxiliary: true },
    );

    if (yield* Ref.get(desktopState.quitting)) {
      yield* electronWindow.destroyAll;
      return Option.none();
    }

    pendingReveals.set(window, Effect.void);
    yield* rendererHistory.register(window.webContents, { surface: "wagent" });
    if (environment.platform === "darwin") {
      window.setAutoHideCursor(false);
    }

    let boundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let pendingBoundsPersistFiber: Fiber.Fiber<void, never> | undefined;
    let boundsPersistenceEnabled = persistedBounds === null || restoredPersistedBounds;
    let lastPersistableState: {
      readonly bounds: DesktopAppSettings.DesktopWindowBounds;
      readonly isMaximized: boolean;
    } | null = null;

    const readPersistableState = () => {
      if (window.isDestroyed()) return null;
      if (window.isMinimized()) return lastPersistableState;
      const isMaximized = window.isMaximized();
      const bounds =
        window.isFullScreen() || isMaximized
          ? normalBoundsOnWindowDisplay(
              window.getNormalBounds(),
              window.getBounds(),
              readDisplayBoundsOrEmpty(),
            )
          : window.getBounds();
      const persistableBounds = DesktopAppSettings.normalizeMainWindowBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
      lastPersistableState =
        persistableBounds === null ? null : { bounds: persistableBounds, isMaximized };
      return lastPersistableState;
    };

    const fallbackWindowBounds = boundsPersistenceEnabled
      ? null
      : (readPersistableState()?.bounds ?? null);
    const fallbackWindowMaximized = persistedSettings.wagentWindowMaximized === true;

    const persistCurrentBounds = (): Fiber.Fiber<void, never> | undefined => {
      if (!boundsPersistenceEnabled || desktopSettings.setWagentWindowBounds === undefined) {
        return pendingBoundsPersistFiber;
      }
      const state = readPersistableState();
      if (state === null) return pendingBoundsPersistFiber;
      pendingBoundsPersistFiber = runFork(
        desktopSettings.setWagentWindowBounds(state.bounds, state.isMaximized).pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            logWagentWindowWarning("failed to persist Wagent window bounds", {
              message: error.message,
            }),
          ),
        ),
      );
      return pendingBoundsPersistFiber;
    };

    const scheduleBoundsPersist = () => {
      const state = readPersistableState();
      if (
        !boundsPersistenceEnabled &&
        (state === null ||
          (fallbackWindowBounds !== null &&
            windowBoundsEqual(state.bounds, fallbackWindowBounds) &&
            state.isMaximized === fallbackWindowMaximized))
      ) {
        return;
      }
      boundsPersistenceEnabled = true;
      if (boundsPersistFiber !== undefined) {
        const fiber = boundsPersistFiber;
        boundsPersistFiber = undefined;
        runFork(Fiber.interrupt(fiber));
      }
      boundsPersistFiber = runFork(
        Effect.sleep(MAIN_WINDOW_BOUNDS_PERSIST_DEBOUNCE_MS).pipe(
          Effect.andThen(
            Effect.sync(() => {
              boundsPersistFiber = undefined;
              void persistCurrentBounds();
            }),
          ),
        ),
      );
    };

    const clearBoundsPersist = () => {
      if (boundsPersistFiber === undefined) return;
      const fiber = boundsPersistFiber;
      boundsPersistFiber = undefined;
      runFork(Fiber.interrupt(fiber));
    };

    const flushBoundsPersist = Effect.sync(() => {
      clearBoundsPersist();
      return persistCurrentBounds();
    }).pipe(
      Effect.flatMap((fiber) =>
        fiber === undefined ? Effect.void : Fiber.join(fiber).pipe(Effect.asVoid),
      ),
    );
    flushWagentBounds = flushBoundsPersist;

    window.webContents.on("context-menu", (event, params) => {
      event.preventDefault();
      if (window.isDestroyed() || window.webContents.isDestroyed()) return;
      window.webContents.focus();
      const menuTemplate: Electron.MenuItemConstructorOptions[] = [];
      if (Option.isSome(ElectronShell.parseSafeExternalUrl(params.linkURL))) {
        menuTemplate.push(
          {
            label: m(msg("Copy Link")),
            click: () => {
              void runPromise(electronShell.copyText(params.linkURL));
            },
          },
          { type: "separator" },
        );
      }
      menuTemplate.push(
        {
          role: "cut",
          label: m(msg("Cut", { $context: "Edit menu item" })),
          enabled: params.editFlags.canCut,
        },
        {
          role: "copy",
          label: m(msg("Copy", { $context: "Edit menu item" })),
          enabled: params.editFlags.canCopy,
        },
        {
          role: "paste",
          label: m(msg("Paste", { $context: "Edit menu item" })),
          enabled: params.editFlags.canPaste,
        },
        {
          role: "selectAll",
          label: m(msg("Select All", { $context: "Edit menu item" })),
          enabled: params.editFlags.canSelectAll,
        },
      );
      void runPromise(
        electronMenu.popupTemplate({
          window,
          template: menuTemplate,
          ...(params.frame ? { frame: params.frame } : {}),
        }),
      );
    });

    window.webContents.setWindowOpenHandler(({ url }) => {
      if (Option.isSome(ElectronShell.parseWebExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
      return { action: "deny" };
    });

    window.webContents.on("will-navigate", (event, url) => {
      if (
        isSameOriginRendererNavigation({
          applicationUrl: applicationBaseUrl,
          navigationUrl: url,
        })
      ) {
        return;
      }
      event.preventDefault();
      if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
        void runPromise(electronShell.openExternal(url));
      }
    });

    const quitShortcutHandler = makeQuitShortcutHandler({
      platform: environment.platform,
      getMode: () =>
        runPromise(
          Effect.map(
            clientSettings.get,
            Option.match({
              onNone: () => DEFAULT_CLIENT_SETTINGS.confirmQuit,
              onSome: (settings) => settings.confirmQuit,
            }),
          ),
        ),
      notify: (hint) => {
        if (!window.isDestroyed()) {
          window.webContents.send(QUIT_SHORTCUT_CHANNEL, hint);
        }
      },
      concealWindow: () => concealPendingQuitWindow(window),
      quit: () => {
        void runPromise(electronApp.quit);
      },
    });

    window.webContents.on("before-input-event", (event, input) => {
      quitShortcutHandler(event, input);
    });

    window.webContents.on("input-event", (_event, input) => {
      if (window.isDestroyed()) return;
      if (input.type === "gestureScrollBegin") {
        window.webContents.send(TRACKPAD_SCROLL_BEGIN_CHANNEL);
      } else if (input.type === "gestureScrollEnd") {
        window.webContents.send(TRACKPAD_SCROLL_END_CHANNEL);
      }
    });

    window.webContents.on("zoom-changed", (_event, direction) => {
      if (window.isDestroyed()) return;
      const webContents = window.webContents;
      webContents.setZoomLevel(webContents.getZoomLevel() + (direction === "in" ? 0.5 : -0.5));
      if (environment.platform === "darwin") syncMacosWindowButtons(window);
    });

    window.on("page-title-updated", (event, title) => {
      if (title.trim() !== "") return;
      event.preventDefault();
      window.setTitle("Wagent");
    });
    window.on("resize", scheduleBoundsPersist);
    window.on("move", scheduleBoundsPersist);
    window.on("maximize", scheduleBoundsPersist);
    window.on("unmaximize", scheduleBoundsPersist);
    window.on("close", () => {
      runFork(flushBoundsPersist);
    });

    if (environment.platform === "darwin") {
      window.on("swipe", (_event, direction) => {
        const history = window.webContents.navigationHistory;
        if (direction === "left" && history.canGoBack()) history.goBack();
        else if (direction === "right" && history.canGoForward()) history.goForward();
      });
      window.on("enter-full-screen", () => {
        window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, true);
      });
      window.on("leave-full-screen", () => {
        syncMacosWindowButtons(window);
        window.webContents.send(WINDOW_FULLSCREEN_STATE_CHANNEL, false);
      });
    }

    let developmentLoadRetryIndex = 0;
    let developmentLoadRetryFiber: Fiber.Fiber<void, never> | undefined;
    let rendererRecoveryTimestamps: number[] = [];
    const clearDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber === undefined) return;
      const retryFiber = developmentLoadRetryFiber;
      developmentLoadRetryFiber = undefined;
      runFork(Fiber.interrupt(retryFiber));
    };
    const loadApplication = () => {
      if (window.isDestroyed()) return;
      void window.loadURL(buildTargetUrl(currentTargetRoute)).catch(() => undefined);
    };
    const scheduleDevelopmentLoadRetry = () => {
      if (developmentLoadRetryFiber !== undefined || window.isDestroyed()) return undefined;
      const retryIndex = Math.min(
        developmentLoadRetryIndex,
        DEVELOPMENT_LOAD_RETRY_DELAYS_MS.length - 1,
      );
      const retryInMs = DEVELOPMENT_LOAD_RETRY_DELAYS_MS[retryIndex] ?? 2_000;
      developmentLoadRetryIndex += 1;
      developmentLoadRetryFiber = runFork(
        Effect.sleep(retryInMs).pipe(
          Effect.andThen(
            Effect.sync(() => {
              developmentLoadRetryFiber = undefined;
              if (!window.isDestroyed()) loadApplication();
            }),
          ),
        ),
      );
      return retryInMs;
    };

    window.webContents.on("did-finish-load", () => {
      if (
        environment.isDevelopment &&
        !isSameOriginRendererNavigation({
          applicationUrl: applicationBaseUrl,
          navigationUrl: window.webContents.getURL(),
        })
      ) {
        return;
      }
      clearDevelopmentLoadRetry();
      developmentLoadRetryIndex = 0;
      if (environment.platform === "darwin") syncMacosWindowButtons(window);
    });

    window.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) return;
        const retryInMs =
          environment.isDevelopment &&
          isRetryableDevelopmentRendererLoadFailure({
            applicationUrl: applicationBaseUrl,
            errorCode,
            isMainFrame,
            validatedUrl: validatedURL,
          })
            ? scheduleDevelopmentLoadRetry()
            : undefined;
        void runPromise(
          logWagentWindowWarning("Wagent window failed to load", {
            errorCode,
            errorDescription,
            url: validatedURL,
            ...(retryInMs === undefined ? {} : { retryInMs }),
          }),
        );
      },
    );

    window.webContents.on("render-process-gone", (_event, details) => {
      const recoverable =
        details.reason === "crashed" ||
        details.reason === "oom" ||
        details.reason === "killed" ||
        details.reason === "abnormal-exit";
      runFork(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          rendererRecoveryTimestamps = rendererRecoveryTimestamps.filter(
            (timestamp) => now - timestamp < RENDERER_RECOVERY_WINDOW_MS,
          );
          const shouldRecover = recoverable && !window.isDestroyed();
          const oldestAttempt =
            rendererRecoveryTimestamps.length >= RENDERER_RECOVERY_MAX_ATTEMPTS
              ? rendererRecoveryTimestamps[
                  rendererRecoveryTimestamps.length - RENDERER_RECOVERY_MAX_ATTEMPTS
                ]
              : undefined;
          const reloadInMs =
            oldestAttempt === undefined
              ? RENDERER_RECOVERY_RELOAD_DELAY_MS
              : Math.max(
                  RENDERER_RECOVERY_RELOAD_DELAY_MS,
                  oldestAttempt + RENDERER_RECOVERY_WINDOW_MS - now,
                );
          yield* logWagentWindowWarning("Wagent window render process gone", {
            reason: details.reason,
            exitCode: details.exitCode,
            recovering: shouldRecover,
          });
          if (!shouldRecover) return;
          rendererRecoveryTimestamps.push(now + reloadInMs);
          yield* Effect.sleep(reloadInMs);
          if (!window.isDestroyed()) loadApplication();
        }),
      );
    });

    let rendererReady = false;
    let firstRevealComplete = false;
    const revealWhenReady = Effect.gen(function* () {
      if (
        !rendererReady ||
        firstRevealComplete ||
        window.isDestroyed() ||
        (yield* Ref.get(desktopState.quitting))
      ) {
        return;
      }
      firstRevealComplete = true;
      pendingReveals.delete(window);
      window.webContents.setBackgroundThrottling(true);
      if (persistedSettings.wagentWindowMaximized === true) window.maximize();
      yield* electronWindow.reveal(window);
    });
    pendingReveals.set(window, revealWhenReady);

    const onReady = () => {
      if (rendererReady) return;
      rendererReady = true;
      void runPromise(revealWhenReady);
    };
    window.once("ready-to-show", onReady);
    if (environment.platform === "linux") {
      window.webContents.once("did-finish-load", onReady);
    }

    if (electronWindow.setWagent !== undefined) {
      yield* electronWindow.setWagent(window);
    }
    const detachRemoteRequestHeaders = registerTrustedWindowRemoteRequestHeaders(
      window.webContents.session,
      {
        desktopOrigin: getDesktopOrigin(environment.isDevelopment),
        mainWebContentsId: window.webContents.id,
        clerkFrontendApiHostname: DesktopClerk.desktopClerkFrontendApiHostname,
        devServerOrigin: Option.getOrUndefined(
          Option.map(environment.devServerUrl, (url) => url.origin),
        ),
        isDevelopment: environment.isDevelopment,
      },
    );

    loadApplication();

    window.on("closed", () => {
      clearDevelopmentLoadRetry();
      clearBoundsPersist();
      detachRemoteRequestHeaders();
      if (electronWindow.clearWagent !== undefined) {
        void runPromise(electronWindow.clearWagent(Option.some(window)));
      }
    });

    yield* logWagentWindowInfo("Wagent window created", { route: currentTargetRoute });
    return Option.some(window);
  });

  const open = Effect.fn("desktop.wagentWindow.open")(function* (path?: string) {
    return yield* Effect.gen(function* () {
      if (yield* Ref.get(desktopState.quitting)) {
        return Option.none<Electron.BrowserWindow>();
      }
      const existing = yield* readLiveWagent;
      if (Option.isSome(existing)) {
        if (path !== undefined && path.trim() !== "") {
          yield* dispatchNavigate(existing.value, normalizeWagentWindowRoute(path));
        }
        yield* revealWagent(existing.value);
        return existing;
      }
      return yield* createWagentWindow(normalizeWagentWindowRoute(path));
    }).pipe(mutex.withPermits(1));
  });

  return WagentWindow.of({
    open,
    flushBounds: Effect.suspend(() => flushWagentBounds).pipe(
      Effect.withSpan("desktop.wagentWindow.flushBounds"),
    ),
  });
});

export const layer = Layer.effect(WagentWindow, make);
