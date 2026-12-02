const WAGENT_WINDOW_ROOT_PATH = "/wagent-window";
export const WAGENT_DEFAULT_SUBPATH = "/wagent-window/intel";

export function isWagentWindowPathname(pathname: string): boolean {
  return pathname === WAGENT_WINDOW_ROOT_PATH || pathname.startsWith(`${WAGENT_WINDOW_ROOT_PATH}/`);
}

export function isStandaloneWagentWindow(): boolean {
  if (typeof window === "undefined") return false;
  if (window.desktopBridge?.getWindowRole?.() === "wagent") {
    return true;
  }
  const hashPath = window.location.hash.replace(/^#/u, "").split("?")[0] ?? "";
  return isWagentWindowPathname(window.location.pathname) || isWagentWindowPathname(hashPath);
}

export function normalizeWagentWindowPath(rawPath?: string | null): string {
  const trimmed = rawPath?.trim() ?? "";
  if (!trimmed || trimmed === "/" || trimmed === WAGENT_WINDOW_ROOT_PATH) {
    return WAGENT_DEFAULT_SUBPATH;
  }
  if (trimmed.startsWith("?")) {
    return `${WAGENT_DEFAULT_SUBPATH}${trimmed}`;
  }
  if (
    trimmed.startsWith(`${WAGENT_WINDOW_ROOT_PATH}/`) ||
    trimmed.startsWith(`${WAGENT_WINDOW_ROOT_PATH}?`)
  ) {
    return trimmed;
  }
  const cleanRel = trimmed.replace(/^\/+/u, "");
  return `${WAGENT_WINDOW_ROOT_PATH}/${cleanRel}`;
}

export async function openWagentWindow(options?: {
  readonly path?: string | undefined;
}): Promise<{ readonly opened: boolean }> {
  const normalizedPath = normalizeWagentWindowPath(options?.path);
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;

  if (bridge?.openWagentWindow) {
    await bridge.openWagentWindow({ path: normalizedPath });
    return { opened: true };
  }

  if (typeof window !== "undefined") {
    if (isWagentWindowPathname(window.location.pathname)) {
      window.location.assign(normalizedPath);
      return { opened: true };
    }
    const popup = window.open(
      normalizedPath,
      "wagent",
      "popup=yes,width=1040,height=880,resizable=yes,scrollbars=yes",
    );
    if (popup) {
      popup.focus();
      return { opened: true };
    }
  }

  return { opened: false };
}
