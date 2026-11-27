import { AdapterError } from "../core/errors.js";
import { UniversalAdapter } from "./universal.js";
import { AsideAdapter } from "./aside.js";
import { CometAdapter } from "./comet.js";
import { TryCuaAdapter } from "./trycua.js";
import { DiaAdapter } from "./dia.js";

export const ADAPTERS = {
  universal: UniversalAdapter,
  aside: AsideAdapter,
  comet: CometAdapter,
  trycua: TryCuaAdapter,
  trikuwa: TryCuaAdapter,
  "tri-kuwa": TryCuaAdapter,
  dia: DiaAdapter,
};

export function resolveAdapter(product = "trycua", options = {}) {
  const key = String(product ?? "trycua").trim().toLowerCase();
  const AdapterClass = ADAPTERS[key];
  if (!AdapterClass) {
    throw new AdapterError(
      `Unknown product adapter "${product}". Expected one of: universal, aside, comet, trycua (alias trikuwa), dia`,
      product,
    );
  }
  return new AdapterClass(options);
}

export function listAdapters() {
  const unique = [UniversalAdapter, AsideAdapter, CometAdapter, TryCuaAdapter, DiaAdapter];
  const noopDriver = {};
  return unique.map((Ctor) => new Ctor({ driver: noopDriver }).identity());
}

export { UniversalAdapter, AsideAdapter, CometAdapter, TryCuaAdapter, DiaAdapter };
