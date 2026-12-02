import { AdapterError } from "../core/errors.js";
import { UniversalAdapter } from "./universal.js";
import { AsideAdapter } from "./aside.js";
import { CometAdapter } from "./comet.js";
import { AgateAdapter } from "./agate.js";
import { DiaAdapter } from "./dia.js";

export const ADAPTERS = {
  universal: UniversalAdapter,
  aside: AsideAdapter,
  comet: CometAdapter,
  agate: AgateAdapter,
  // Older names for the same adapter.
  trycua: AgateAdapter,
  trikuwa: AgateAdapter,
  "tri-kuwa": AgateAdapter,
  dia: DiaAdapter,
};

export function resolveAdapter(product = "agate", options = {}) {
  const key = String(product ?? "agate").trim().toLowerCase();
  const AdapterClass = ADAPTERS[key];
  if (!AdapterClass) {
    throw new AdapterError(
      `Unknown product adapter "${product}". Expected one of: agate (default), universal, aside, comet, dia`,
      product,
    );
  }
  return new AdapterClass(options);
}

export function listAdapters() {
  const unique = [AgateAdapter, UniversalAdapter, AsideAdapter, CometAdapter, DiaAdapter];
  const noopDriver = {};
  return unique.map((Ctor) => new Ctor({ driver: noopDriver }).identity());
}

export { AgateAdapter, UniversalAdapter, AsideAdapter, CometAdapter, DiaAdapter };
