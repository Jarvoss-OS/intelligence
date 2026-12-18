import { createHash } from "node:crypto";
export const sha256 = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
