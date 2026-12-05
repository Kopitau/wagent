import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IntelVpsSyncMode, IntelVpsSyncTestResult } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  CheckCircle2Icon,
  CloudIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  WifiOffIcon,
} from "lucide-react";
import { useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { toastManager } from "~/components/ui/toast";
import { intelEnvironment, useIntelVpsSyncStatus } from "~/state/intel";
import { libraryEnvironment } from "~/state/library";
import { useAtomCommand } from "~/state/use-atom-command";
import { appAtomRegistry } from "~/rpc/atomRegistry";

export function VpsSyncDialog({
  open,
  onOpenChange,
  environmentId,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const statusQuery = useIntelVpsSyncStatus(environmentId, open && environmentId !== null);
  const updateCmd = useAtomCommand(intelEnvironment.vpsSyncUpdateConfig, { reportFailure: false });
  const testCmd = useAtomCommand(intelEnvironment.vpsSyncTest, { reportFailure: false });
  const syncNowCmd = useAtomCommand(intelEnvironment.vpsSyncRunNow, { reportFailure: false });

  const statusData = statusQuery.data;
  const loadedKey = statusData
    ? `${statusData.config.vpsUrl}|${statusData.config.workerId}|${statusData.config.syncMode}|${statusData.config.enabled}|${statusData.config.syncIntel}|${statusData.config.syncLibrary}|${statusData.config.wkbMcpUrl}|${statusData.config.hasDeviceToken}`
    : "";

  const [syncedFormKey, setSyncedFormKey] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [vpsUrl, setVpsUrl] = useState("");
  const [deviceToken, setDeviceToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [workerId, setWorkerId] = useState("desktop-wagent");
  const [syncMode, setSyncMode] = useState<IntelVpsSyncMode>("push_and_pull");
  const [syncIntel, setSyncIntel] = useState(true);
  const [syncLibrary, setSyncLibrary] = useState(true);
  const [wkbMcpUrl, setWkbMcpUrl] = useState("");
  const [testResult, setTestResult] = useState<IntelVpsSyncTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);

  if (statusData && loadedKey !== syncedFormKey) {
    setSyncedFormKey(loadedKey);
    setEnabled(statusData.config.enabled || !statusData.config.vpsUrl);
    setVpsUrl(statusData.config.vpsUrl);
    setWorkerId(statusData.config.workerId);
    setSyncMode(statusData.config.syncMode);
    setSyncIntel(statusData.config.syncIntel);
    setSyncLibrary(statusData.config.syncLibrary);
    setWkbMcpUrl(statusData.config.wkbMcpUrl);
    setDeviceToken("");
    setClearToken(false);
  }

  const busy = saving || testing || syncing;

  const handleSave = async () => {
    if (!environmentId) return;
    setSaving(true);
    try {
      const res = await updateCmd({
        environmentId,
        input: {
          enabled,
          vpsUrl: vpsUrl.trim(),
          ...(deviceToken.trim() ? { deviceToken: deviceToken.trim() } : {}),
          ...(clearToken ? { clearDeviceToken: true } : {}),
          workerId: workerId.trim() || "desktop-wagent",
          syncMode,
          syncIntel,
          syncLibrary,
          wkbMcpUrl: wkbMcpUrl.trim(),
        },
      });
      if (res._tag === "Success") {
        setDeviceToken("");
        setClearToken(false);
        toastManager.add({
          type: "success",
          title: gt("VPS sync settings saved"),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("Failed to save VPS sync settings"),
          description: errorDisplayMessage(squashAtomCommandFailure(res)),
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!environmentId) return;
    setTesting(true);
    try {
      const res = await testCmd({
        environmentId,
        input: {
          ...(vpsUrl.trim() ? { vpsUrl: vpsUrl.trim() } : {}),
          ...(deviceToken.trim() ? { deviceToken: deviceToken.trim() } : {}),
        },
      });
      if (res._tag === "Success") {
        setTestResult(res.value);
      } else {
        toastManager.add({
          type: "error",
          title: gt("VPS connection test failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(res)),
        });
      }
    } finally {
      setTesting(false);
    }
  };

  const handleSyncNow = async () => {
    if (!environmentId) return;
    setSyncing(true);
    try {
      const res = await syncNowCmd({
        environmentId,
        input: undefined,
      });
      if (res._tag === "Success") {
        const result = res.value;
        libraryEnvironment.invalidate(appAtomRegistry, environmentId);
        toastManager.add({
          type: result.ok ? "success" : "warning",
          title: result.ok ? gt("VPS sync completed") : gt("VPS sync finished with warnings"),
          description:
            result.warnings.length > 0
              ? result.warnings.join(" / ")
              : gt(
                  "Intel pushed {pushed}, pulled {pulled}; books pulled {books}, notes synced {notes}.",
                  {
                    pushed: result.intelPushed,
                    pulled: result.intelPulled,
                    books: result.libraryPulled,
                    notes: result.notesPulled,
                  },
                ),
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt("VPS sync failed"),
          description: errorDisplayMessage(squashAtomCommandFailure(res)),
        });
      }
    } finally {
      setSyncing(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <CloudIcon className="size-4 text-primary" />
              <T>Connect VPS Sync</T>
              {statusData?.connected ? (
                <Badge variant="success" size="sm">
                  <T>Connected</T>
                </Badge>
              ) : statusData?.config.vpsUrl ? (
                <Badge variant="outline" size="sm">
                  <T>Configured</T>
                </Badge>
              ) : (
                <Badge variant="secondary" size="sm">
                  <T>Not configured</T>
                </Badge>
              )}
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Configure your own self-hosted VPS endpoint locally to sync Timely Intel briefings,
              books, and reading notes across desktop computers and mobile devices. Credentials are
              stored locally only and never committed to the repository.
            </T>
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <div className="flex items-center justify-between rounded-lg border border-border/70 bg-muted/35 px-3 py-2">
              <div className="flex items-center gap-2 text-xs">
                <Checkbox
                  id="vps-sync-enabled"
                  checked={enabled}
                  onCheckedChange={(checked) => setEnabled(checked === true)}
                />
                <Label htmlFor="vps-sync-enabled" className="cursor-pointer">
                  <T>Enable automatic background VPS sync</T>
                </Label>
              </div>
              {statusData?.deviceRole ? (
                <Badge variant="outline" size="sm">
                  <ShieldCheckIcon className="mr-1 size-3" />
                  <T>
                    Role: <Var>{statusData.deviceRole}</Var>
                  </T>
                </Badge>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="vps-url-input">
                <T>VPS Server URL</T>
              </Label>
              <Input
                id="vps-url-input"
                type="url"
                value={vpsUrl}
                onChange={(e) => setVpsUrl(e.target.value)}
                placeholder="https://your-vps.example.com:8443"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="vps-token-input">
                  <T>Device Token</T>
                </Label>
                {statusData?.config.hasDeviceToken && !clearToken ? (
                  <div className="flex items-center gap-2">
                    <Badge variant="success" size="sm">
                      <T>Token saved</T>
                    </Badge>
                    <button
                      type="button"
                      className="text-xs text-muted-foreground underline hover:text-foreground"
                      onClick={() => setClearToken(true)}
                    >
                      <T>Clear</T>
                    </button>
                  </div>
                ) : null}
              </div>
              <Input
                id="vps-token-input"
                type="password"
                value={deviceToken}
                onChange={(e) => {
                  setDeviceToken(e.target.value);
                  if (clearToken) setClearToken(false);
                }}
                placeholder={
                  statusData?.config.hasDeviceToken && !clearToken
                    ? gt("Leave blank to keep saved token")
                    : gt("Paste paired desktop device token")
                }
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="vps-worker-id">
                  <T>Device Name / Worker ID</T>
                </Label>
                <Input
                  id="vps-worker-id"
                  value={workerId}
                  onChange={(e) => setWorkerId(e.target.value)}
                  placeholder="mac-studio"
                />
              </div>

              <div className="space-y-1.5">
                <Label>
                  <T>Sync Direction</T>
                </Label>
                <Select
                  value={syncMode}
                  onValueChange={(value) => {
                    if (
                      value === "push_and_pull" ||
                      value === "pull_only" ||
                      value === "push_only"
                    ) {
                      setSyncMode(value);
                    }
                  }}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="push_and_pull">
                      <T>Push & Pull (Two-Way)</T>
                    </SelectItem>
                    <SelectItem value="pull_only">
                      <T>Pull Only (Secondary PC)</T>
                    </SelectItem>
                    <SelectItem value="push_only">
                      <T>Push Only (Collector)</T>
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 rounded-lg border border-border/60 px-3 py-2 text-xs">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={syncIntel}
                  onCheckedChange={(checked) => setSyncIntel(checked === true)}
                />
                <T>Sync Timely Intel briefings & items</T>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={syncLibrary}
                  onCheckedChange={(checked) => setSyncLibrary(checked === true)}
                />
                <T>Sync VPS books & mobile reading notes</T>
              </label>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="vps-wkb-mcp-url">
                <T>Remote Knowledge Base MCP URL (Optional)</T>
              </Label>
              <Input
                id="vps-wkb-mcp-url"
                type="url"
                value={wkbMcpUrl}
                onChange={(e) => setWkbMcpUrl(e.target.value)}
                placeholder="https://your-vps.example.com/kb/mcp"
              />
              <p className="text-2xs text-muted-foreground">
                <T>
                  Desktop computers can push books, learning materials, and notes via MCP or sync;
                  mobile devices stay read-only for intel/books and only upload reading progress and
                  notes.
                </T>
              </p>
            </div>

            {testResult ? (
              <Alert variant={testResult.ok ? "default" : "error"}>
                {testResult.ok ? (
                  <CheckCircle2Icon className="size-4" />
                ) : (
                  <WifiOffIcon className="size-4" />
                )}
                <AlertTitle>
                  {testResult.ok ? <T>Connection Verified</T> : <T>Connection Check Failed</T>}
                </AlertTitle>
                <AlertDescription>{testResult.message}</AlertDescription>
              </Alert>
            ) : null}

            {statusData?.lastSyncAt || statusData?.lastError ? (
              <div className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
                {statusData.lastSyncAt ? (
                  <div>
                    <T>
                      Last sync: <Var>{new Date(statusData.lastSyncAt).toLocaleString()}</Var> ·
                      Intel pushed <Var>{statusData.lastIntelPushedCount}</Var>, pulled{" "}
                      <Var>{statusData.lastIntelPulledCount}</Var> · Books pulled{" "}
                      <Var>{statusData.lastLibraryPulledCount}</Var>, notes{" "}
                      <Var>{statusData.lastNotesPulledCount}</Var>
                    </T>
                  </div>
                ) : null}
                {statusData.lastError ? (
                  <div className="mt-1 text-destructive">{statusData.lastError}</div>
                ) : null}
              </div>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter className="flex flex-wrap items-center justify-between">
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !environmentId}
              onClick={() => void handleTest()}
            >
              <T>Test Connection</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !environmentId || !statusData?.config.vpsUrl}
              onClick={() => void handleSyncNow()}
            >
              <RefreshCwIcon className={syncing ? "size-3.5 animate-spin" : "size-3.5"} />
              <T>Sync Now</T>
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <DialogClose render={<Button size="sm" variant="ghost" />}>
              <T>Close</T>
            </DialogClose>
            <Button size="sm" disabled={busy || !environmentId} onClick={() => void handleSave()}>
              <T>Save Settings</T>
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
