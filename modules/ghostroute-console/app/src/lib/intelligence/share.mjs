const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
const precise = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 2 });

/** Keep 0% and 100% reserved for exact measurements. */
export function share(ratio) {
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return "—";
  if (ratio > 0 && ratio < 0.0001) return "<0.01%";
  if (ratio < 1 && ratio > 0.9999) return ">99.99%";
  return (ratio < 0.001 || ratio > 0.999 ? precise : percent).format(ratio);
}
