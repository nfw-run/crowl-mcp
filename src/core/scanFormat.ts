/**
 * Ported from src/lib/scanCharts.ts (`tag`, `num`, `ValueFormat`, `formatValue`)
 * and src/lib/scanReportPage.ts (`GOOD_THRESHOLDS`, `POOR_THRESHOLDS`, `VitalKey`,
 * `COMPARISON_TOLERANCE`) of the website: how a figure is written in a language,
 * and the limits the fixes and the place comparison read.
 */

export const tag = (locale: string) => (locale === "en" ? "en-US" : "it-IT");

// Grouping always on, so a count reads "2.304" on the Italian page, not "2304".
export const num = (locale: string, value: number, digits = 0) =>
  value.toLocaleString(tag(locale), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: "always",
  } as Intl.NumberFormatOptions);

/** How a chart writes its values. A key, not a function: it crosses from the server page. */
export type ValueFormat = "pct" | "score" | "ms" | "bytes" | "cls";

export function formatValue(format: ValueFormat, value: number, locale: string): string {
  switch (format) {
    case "pct":
      return `${num(locale, value, value % 1 === 0 ? 0 : 1)}%`;
    case "score":
      return num(locale, value, value % 1 === 0 ? 0 : 1);
    case "ms":
      return value < 1000 ? `${num(locale, value)} ms` : `${num(locale, value / 1000, 1)} s`;
    case "bytes":
      if (value < 1000) return `${num(locale, value)} B`;
      if (value < 1_000_000) return `${num(locale, value / 1000)} kB`;
      return `${num(locale, value / 1_000_000, 1)} MB`;
    case "cls":
      return num(locale, value, value === 0 ? 0 : 2);
  }
}

/**
 * Google's limits for the load times the scan measures: "good" up to, "poor"
 * above. The Core Web Vitals take the thresholds Google publishes for them;
 * Speed Index and Total Blocking Time, which are not Core Web Vitals, take
 * the mobile bands Lighthouse scores them on (the value that scores 90, and
 * the one that scores 50), Speed Index's rounded to a tenth of a second.
 */
export const GOOD_THRESHOLDS = {
  fcpMs: 1800,
  lcpMs: 2500,
  ttfbMs: 800,
  speedIndexMs: 3400,
  tbtMs: 200,
  cls: 0.1,
} as const;

export const POOR_THRESHOLDS = {
  fcpMs: 3000,
  lcpMs: 4000,
  ttfbMs: 1800,
  speedIndexMs: 5800,
  tbtMs: 600,
  cls: 0.25,
} as const;

export type VitalKey = keyof typeof GOOD_THRESHOLDS;

/**
 * How far from the national value a figure may sit and still read as "in
 * line": 5% of the national value, for every figure on the page, so a share,
 * a score and a time in seconds are all judged the same way.
 */
export const COMPARISON_TOLERANCE = 0.05;
