/**
 * The pure CLA evaluation kernel. Zero I/O: everything comes in as
 * plain data and everything goes out as plain verdicts. Transport and
 * SQL live strictly above/below this package (docs/design.md §5).
 *
 * Issue #2 fills the evaluation logic; the types below are the seam
 * the rest of the system is already written against.
 */

import kernelPkg from "../package.json";

/** The kernel's version IS its package version — one source of truth.
 *  (It was a hand-written constant that stayed "0.1.0" after the v1.0.0
 *  release bump; /healthz kept reporting the stale number.) */
export const KERNEL_VERSION: string = kernelPkg.version;

/** Content-addressed edition identity (docs/design.md §3.6). */
export type ClaEdition = {
  kind: "icla" | "ocla";
  version: string;
  textSha256: string;
};

export {
  evaluate,
  type AgreementRef,
  type Committer,
  type CommitterVerdict,
  type Config,
  type Editions,
  type IclaRecord,
  type OclaCoveredRow,
  type OclaRecord,
  type PrInput,
  type PrVerdict,
  type StoreSnapshot,
} from "./evaluate";

export const kernelVersion = (): string => KERNEL_VERSION;
