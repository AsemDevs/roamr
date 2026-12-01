import type { Change } from "./changes.js";
import type { Inheritance } from "./claude-instructions.js";
import { RoamrError, type Ctx } from "./context.js";

/** The native login process exited non-zero; the exit code is passed through. */
export class LoginExitError extends RoamrError {
  constructor(runtime: string, readonly profile: string, code: number) {
    super(`${runtime} login for '${profile}' exited ${code}`, code);
  }
}

export interface ReuseItem {
  source: string;
  cwd?: string;
  flag: "session" | "copy-setting";
  value: string;
  label: string;
}

/** The chosen inheritance for a Claude profile; `removeSync` drops roamr's sync keys when sync is on. */
export interface InheritPlan {
  choice: Inheritance;
  removeSync: boolean;
}

export interface ProfileSetup {
  changes: Change[];
  retainedPaths?: string[];
  details: string[];
  /** Verify or perform native login; return false when interactive work is pending. */
  signedIn?(): Promise<boolean>;
  signIn(): Promise<boolean | "desktop-pending">;
  /** Commit the transfer and return the native launch, or false when still pending. */
  finish?(): Promise<false | (() => Promise<void>)>;
}

export interface RuntimeAdapter {
  id: string;
  label: string;
  detect(ctx: Ctx): Promise<string | null>;
  desktopName?(name: string): string;
  desktop(ctx: Ctx, explain?: (reason: string) => void): boolean;
  home(ctx: Ctx, name: string): string;
  launcher(ctx: Ctx, name: string): string;
  previousLaunchers?(ctx: Ctx, name: string): string[];
  validateName(name: string): string | undefined;
  reuse(ctx: Ctx, name: string): Promise<ReuseItem[]>;
  /** Why reuse(ctx, name) returns nothing for reasons other than an empty source, if known. */
  reuseUnavailable?(ctx: Ctx, name: string): string | undefined;
  plan(ctx: Ctx, name: string, item: ReuseItem | null, desktop: boolean, enrolled: boolean, previousDesktop?: boolean, inherit?: InheritPlan): Promise<ProfileSetup>;
}
