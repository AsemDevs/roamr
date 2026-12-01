import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RoamrError } from "./context.js";

/** The installed roamr version, read from the nearest package.json above this file (dist/ in the package, build-test/src/ under test). */
export function version(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const file = join(dir, "package.json");
    if (existsSync(file)) {
      const pkg: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (typeof pkg === "object" && pkg !== null && "version" in pkg && typeof pkg.version === "string") return pkg.version;
      throw new RoamrError(`${file} has no version`);
    }
    const parent = dirname(dir);
    if (parent === dir) throw new RoamrError("package.json not found above " + dirname(fileURLToPath(import.meta.url)));
    dir = parent;
  }
}
