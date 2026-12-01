import { installedDesktop } from "./desktop.js";
export { desktopName, desktopPlan } from "./desktop.js";
export type { DesktopInstallation } from "./desktop.js";

const qualifiedBuilds: ReadonlySet<string> = new Set(["arm64/27.2.0/25679/0.162.1", "arm64/27.2.0/26605/0.162.1"]);

export function qualifiedDesktop(cliVersion: string, explain?: (reason: string) => void) {
  return installedDesktop("/Applications/ChatGPT.app", "ChatGPT", cliVersion, qualifiedBuilds, explain);
}
