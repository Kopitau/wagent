import {
  DesktopMainActiveContextSchema,
  DesktopOpenWagentWindowInputSchema,
  DesktopWagentHandoffAckSchema,
  DesktopWagentHandoffRequestSchema,
  DesktopWagentStatusPayloadSchema,
  type DesktopMainActiveContext,
  type DesktopWagentHandoffAck,
  type DesktopWagentHandoffRequest,
  type DesktopWagentStatusPayload,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import type * as Electron from "electron";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as WagentWindow from "../../window/WagentWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const HANDOFF_ACK_TIMEOUT = Duration.seconds(15);

interface PendingHandoffEntry {
  readonly request: DesktopWagentHandoffRequest;
  readonly deferred: Deferred.Deferred<DesktopWagentHandoffAck>;
  dispatched: boolean;
}

export class WagentBridgeCoordinator extends Context.Service<
  WagentBridgeCoordinator,
  {
    readonly broadcastStatus: (status: DesktopWagentStatusPayload) => Effect.Effect<void>;
    readonly getStatus: Effect.Effect<DesktopWagentStatusPayload | null>;
    readonly setMainActiveContext: (
      context: DesktopMainActiveContext | null,
      event?: DesktopIpc.DesktopIpcInvokeEvent,
    ) => Effect.Effect<void>;
    readonly getMainActiveContext: Effect.Effect<DesktopMainActiveContext | null>;
    readonly setMainHandoffReady: (
      ready: boolean,
      event?: DesktopIpc.DesktopIpcInvokeEvent,
    ) => Effect.Effect<void>;
    readonly handoffToMain: (
      request: DesktopWagentHandoffRequest,
    ) => Effect.Effect<DesktopWagentHandoffAck, DesktopWindow.DesktopWindowError>;
    readonly ackHandoff: (
      ack: DesktopWagentHandoffAck,
      event?: DesktopIpc.DesktopIpcInvokeEvent,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/ipc/methods/wagentWindow/WagentBridgeCoordinator") {}

const makeWagentBridgeCoordinator = Effect.gen(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const statusRef = yield* Ref.make<DesktopWagentStatusPayload | null>(null);
  const mainActiveContextRef = yield* Ref.make<DesktopMainActiveContext | null>(null);
  const pendingHandoffs = new Map<string, PendingHandoffEntry>();

  let listeningMainWebContents: Electron.WebContents | null = null;
  let detachMainListeners: (() => void) | null = null;

  const stopMainListening = () => {
    detachMainListeners?.();
    detachMainListeners = null;
    listeningMainWebContents = null;
  };

  const isMainSender = Effect.fn("desktop.wagent.isMainSender")(function* (
    event?: DesktopIpc.DesktopIpcInvokeEvent,
  ) {
    if (event === undefined) return false;
    const main = yield* electronWindow.main;
    return Option.isSome(main) && main.value.webContents.id === event.sender.id;
  });

  const flushPendingHandoffs = Effect.sync(() => {
    if (listeningMainWebContents === null) return;
    if (listeningMainWebContents.isDestroyed()) {
      stopMainListening();
      return;
    }
    for (const entry of pendingHandoffs.values()) {
      if (entry.dispatched) continue;
      entry.dispatched = true;
      listeningMainWebContents.send(IpcChannels.HANDOFF_CHANNEL, entry.request);
    }
  });

  const startMainListening = Effect.gen(function* () {
    const main = yield* electronWindow.main;
    if (Option.isNone(main) || main.value.webContents.isDestroyed()) return;
    const webContents = main.value.webContents;
    if (listeningMainWebContents === webContents) return;
    stopMainListening();
    listeningMainWebContents = webContents;
    const onNavigation = (
      event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ) => {
      if (event.isMainFrame && !event.isSameDocument) stopMainListening();
    };
    webContents.on("did-start-navigation", onNavigation);
    webContents.on("render-process-gone", stopMainListening);
    webContents.once("destroyed", stopMainListening);
    detachMainListeners = () => {
      webContents.removeListener("did-start-navigation", onNavigation);
      webContents.removeListener("render-process-gone", stopMainListening);
      webContents.removeListener("destroyed", stopMainListening);
    };
  });

  return WagentBridgeCoordinator.of({
    broadcastStatus: Effect.fn("desktop.wagent.broadcastStatus")(function* (status) {
      yield* Ref.set(statusRef, status);
      yield* electronWindow.sendAll(IpcChannels.WAGENT_STATUS_BROADCAST_CHANNEL, status);
    }),
    getStatus: Ref.get(statusRef),
    setMainActiveContext: Effect.fn("desktop.wagent.setMainActiveContext")(
      function* (context, event) {
        if (!(yield* isMainSender(event))) return;
        yield* Ref.set(mainActiveContextRef, context);
        const wagent = yield* ElectronWindow.readWagentWindow(electronWindow);
        if (Option.isSome(wagent) && !wagent.value.isDestroyed()) {
          wagent.value.webContents.send(IpcChannels.MAIN_ACTIVE_CONTEXT_CHANNEL, context);
        }
      },
    ),
    getMainActiveContext: Ref.get(mainActiveContextRef),
    setMainHandoffReady: Effect.fn("desktop.wagent.setMainHandoffReady")(function* (ready, event) {
      if (!(yield* isMainSender(event))) return;
      if (ready) {
        yield* startMainListening;
        yield* flushPendingHandoffs;
      } else {
        stopMainListening();
      }
    }),
    handoffToMain: Effect.fn("desktop.wagent.handoffToMain")(function* (request) {
      const deferred = yield* Deferred.make<DesktopWagentHandoffAck>();
      pendingHandoffs.set(request.handoffId, {
        request,
        deferred,
        dispatched: false,
      });

      const mainWindow = request.focus
        ? yield* desktopWindow.revealOrCreateMain
        : yield* desktopWindow.ensureMain;

      yield* flushPendingHandoffs;

      const ack = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(HANDOFF_ACK_TIMEOUT),
        Effect.map(
          Option.getOrElse((): DesktopWagentHandoffAck => ({
            handoffId: request.handoffId,
            ok: false,
            error: "Timed out waiting for T3 Code main window to accept the draft.",
          })),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            pendingHandoffs.delete(request.handoffId);
          }),
        ),
      );

      if (ack.ok && request.focus && !mainWindow.isDestroyed()) {
        yield* electronWindow.reveal(mainWindow).pipe(Effect.ignoreCause);
      }

      return ack;
    }),
    ackHandoff: Effect.fn("desktop.wagent.ackHandoff")(function* (ack, event) {
      if (!(yield* isMainSender(event))) return;
      const pending = pendingHandoffs.get(ack.handoffId);
      if (pending === undefined) return;
      pendingHandoffs.delete(ack.handoffId);
      yield* Deferred.succeed(pending.deferred, ack).pipe(Effect.asVoid);
    }),
  });
});

export const layer = Layer.effect(WagentBridgeCoordinator, makeWagentBridgeCoordinator);

export const openWagentWindow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_WAGENT_WINDOW_CHANNEL,
  payload: DesktopOpenWagentWindowInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.wagent.openWindow")(function* (input) {
    const wagentWindow = yield* Effect.serviceOption(WagentWindow.WagentWindow);
    if (Option.isSome(wagentWindow)) {
      yield* wagentWindow.value.open(input?.path);
    }
  }),
});

export const broadcastWagentStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.WAGENT_STATUS_BROADCAST_CHANNEL,
  payload: DesktopWagentStatusPayloadSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.wagent.broadcastStatus")(function* (status) {
    const coordinator = yield* Effect.serviceOption(WagentBridgeCoordinator);
    if (Option.isSome(coordinator)) {
      yield* coordinator.value.broadcastStatus(status);
    }
  }),
});

export const getWagentStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_WAGENT_STATUS_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.NullOr(DesktopWagentStatusPayloadSchema),
  handler: Effect.fn("desktop.ipc.wagent.getStatus")(function* () {
    const coordinator = yield* Effect.serviceOption(WagentBridgeCoordinator);
    return Option.isSome(coordinator) ? yield* coordinator.value.getStatus : null;
  }),
});

export const reportMainActiveContext = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.MAIN_ACTIVE_CONTEXT_CHANNEL,
  payload: Schema.NullOr(DesktopMainActiveContextSchema),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.wagent.reportMainActiveContext")(function* (context, event) {
    const coordinator = yield* Effect.serviceOption(WagentBridgeCoordinator);
    if (Option.isSome(coordinator)) {
      yield* coordinator.value.setMainActiveContext(context, event);
    }
  }),
});

export const getMainActiveContext = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_MAIN_ACTIVE_CONTEXT_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.NullOr(DesktopMainActiveContextSchema),
  handler: Effect.fn("desktop.ipc.wagent.getMainActiveContext")(function* () {
    const coordinator = yield* Effect.serviceOption(WagentBridgeCoordinator);
    return Option.isSome(coordinator) ? yield* coordinator.value.getMainActiveContext : null;
  }),
});

export const setHandoffReady = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HANDOFF_READY_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.wagent.setHandoffReady")(function* (ready, event) {
    const coordinator = yield* Effect.serviceOption(WagentBridgeCoordinator);
    if (Option.isSome(coordinator)) {
      yield* coordinator.value.setMainHandoffReady(ready, event);
    }
  }),
});

export const handoffToMain = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HANDOFF_TO_MAIN_CHANNEL,
  payload: DesktopWagentHandoffRequestSchema,
  result: DesktopWagentHandoffAckSchema,
  handler: Effect.fn("desktop.ipc.wagent.handoffToMain")(function* (request) {
    const coordinator = yield* Effect.serviceOption(WagentBridgeCoordinator);
    if (Option.isNone(coordinator)) {
      return {
        handoffId: request.handoffId,
        ok: false,
        error: "Wagent handoff coordinator is unavailable.",
      };
    }
    return yield* coordinator.value.handoffToMain(request);
  }),
});

export const ackHandoff = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.HANDOFF_ACK_CHANNEL,
  payload: DesktopWagentHandoffAckSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.wagent.ackHandoff")(function* (ack, event) {
    const coordinator = yield* Effect.serviceOption(WagentBridgeCoordinator);
    if (Option.isSome(coordinator)) {
      yield* coordinator.value.ackHandoff(ack, event);
    }
  }),
});
