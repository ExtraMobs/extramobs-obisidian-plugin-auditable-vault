export interface DeviceNameProbeEnv {
  requireFn?: (id: string) => unknown;
  navigatorObj?: {
    userAgent?: string;
    userAgentData?: {
      model?: string;
      getHighEntropyValues?: (hints: string[]) => Promise<{ model?: string }>;
    };
  };
}

function cleanSingleLine(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n]+/g, " ").trim();
}

function parseMobileModelFromUserAgent(ua: string): string {
  if (!ua) return "";

  const androidBuildMatch = ua.match(/Android\s+[^;]+;\s*([^;)]+?)\s+Build\//i);
  if (androidBuildMatch?.[1]) {
    const model = cleanSingleLine(androidBuildMatch[1]);
    if (model && model.toUpperCase() !== "K") {
      return model;
    }
  }

  const androidParenMatch = ua.match(/Android\s+[^;]+;\s*([^;)]+)\)/i);
  if (androidParenMatch?.[1]) {
    const model = cleanSingleLine(androidParenMatch[1]);
    if (model && model.toUpperCase() !== "K") {
      return model;
    }
  }

  if (/\biPad\b/i.test(ua)) return "iPad";
  if (/\biPhone\b/i.test(ua)) return "iPhone";
  return "";
}

/**
 * Detecta automaticamente o nome padrão do dispositivo:
 * - Desktop (Electron): `os.hostname()` via require dinâmico (sem import `node:os` estático)
 * - Mobile (Android/iOS): `navigator.userAgentData.getHighEntropyValues(["model"])` ou `userAgent`
 * - Fallback: `"Obsidian"`
 */
export async function detectDefaultDeviceName(env?: DeviceNameProbeEnv): Promise<string> {
  const reqFn =
    env?.requireFn ?? (globalThis as { require?: (id: string) => unknown }).require;
  if (typeof reqFn === "function") {
    try {
      const osMod = reqFn("os") as { hostname?: () => string } | undefined;
      const host = cleanSingleLine(osMod?.hostname?.());
      if (host) return host;
    } catch {
      // Mobile ou ambiente sem módulo `os`
    }
  }

  const nav =
    env?.navigatorObj ??
    (typeof navigator !== "undefined"
      ? (navigator as unknown as DeviceNameProbeEnv["navigatorObj"])
      : undefined);

  if (nav?.userAgentData) {
    const directModel = cleanSingleLine(nav.userAgentData.model);
    if (directModel) return directModel;

    if (typeof nav.userAgentData.getHighEntropyValues === "function") {
      try {
        const hints = await nav.userAgentData.getHighEntropyValues(["model"]);
        const hintedModel = cleanSingleLine(hints?.model);
        if (hintedModel) return hintedModel;
      } catch {
        // Ignora bloqueio de Client Hints
      }
    }
  }

  const uaModel = parseMobileModelFromUserAgent(cleanSingleLine(nav?.userAgent));
  if (uaModel) return uaModel;

  return "Obsidian";
}
