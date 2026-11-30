import type { Locale } from "./locale.js";
import type { PercentileMetric, PublicScanLighthouse } from "./dashboardApi.js";
import {
  BLOCKING_GOOD_MS,
  performanceBreakdownOf,
  type ScoreFinding,
  type ScoreKey,
  type SiteCheck,
  type SiteCheckKey,
} from "./auditScore.js";
import { GOOD_THRESHOLDS, formatValue } from "./scanFormat.js";

/**
 * Ported from src/lib/auditCommentary.ts of the website: the fixes an audit
 * lists (`topFixes`) and the words of a Lighthouse score fix (`scoreFixCopy`).
 * The comparison charts' sentences of the pages are left out.
 */

export const METRIC_LABELS: Record<Locale, Record<PercentileMetric, string>> = {
  it: {
    aiScore: "Punteggio di leggibilità AI",
    performance: "Performance",
    accessibility: "Accessibilità",
    bestPractices: "Best practice",
    seo: "SEO",
    fcpMs: "First Contentful Paint",
    lcpMs: "Largest Contentful Paint",
    ttfbMs: "Tempo di risposta del server",
    speedIndexMs: "Speed Index",
    tbtMs: "Total Blocking Time",
    cls: "Stabilità del layout (CLS)",
    totalJsBytes: "Peso del JavaScript",
  },
  en: {
    aiScore: "AI Crawlability Score",
    performance: "Performance",
    accessibility: "Accessibility",
    bestPractices: "Best practices",
    seo: "SEO",
    fcpMs: "First Contentful Paint",
    lcpMs: "Largest Contentful Paint",
    ttfbMs: "Server response time",
    speedIndexMs: "Speed Index",
    tbtMs: "Total Blocking Time",
    cls: "Layout stability (CLS)",
    totalJsBytes: "JavaScript weight",
  },
};

/**
 * The order fixes are suggested in: what keeps a site out of search or
 * breaks it for visitors first, polish last. The Lighthouse scores sit where
 * their impact does: speed and accessibility right after the checks that
 * decide whether the site is found at all, the SEO and best practice scores
 * among the finishing touches.
 */
const FIX_PRIORITY: (SiteCheckKey | ScoreKey)[] = [
  "https",
  "blacklist",
  "brokenPages",
  "serverRendered",
  "title",
  "sitemap",
  "robotsTxt",
  "robotsAllowsAi",
  "performance",
  "accessibility",
  "metaDescription",
  "httpRedirect",
  "canonical",
  "jsonLd",
  "seo",
  "soft404",
  "headings",
  "bestPractices",
  "wwwConsistent",
  "ogTags",
  "llmsTxt",
  "ardManifest",
];

/** One suggested fix: a failing check, or a Lighthouse score below 90. */
export type Fix = (SiteCheck & { kind: "check" }) | (ScoreFinding & { kind: "score" });

/**
 * The few things most worth fixing, checks and scores together: errors
 * before warnings, then by `FIX_PRIORITY`.
 */
export function topFixes(checks: SiteCheck[], scores: ScoreFinding[] = [], limit = 3): Fix[] {
  const rank = (key: SiteCheckKey | ScoreKey) => {
    const i = FIX_PRIORITY.indexOf(key);
    return i === -1 ? FIX_PRIORITY.length : i;
  };
  const candidates: Fix[] = [
    ...checks.filter((c) => c.status === "bad" || c.status === "warn").map((c) => ({ ...c, kind: "check" as const })),
    ...scores.map((f) => ({ ...f, kind: "score" as const })),
  ];
  return candidates
    .sort((a, b) => (a.status === b.status ? 0 : a.status === "bad" ? -1 : 1) || rank(a.key) - rank(b.key))
    .slice(0, limit);
}

/** What a slow page is most over on, the metric its performance fix names. */
type PerformanceCause = "lcpMs" | "blocking" | "cls" | "fcpMs" | "speedIndex" | "ttfbMs";

/**
 * The measure that costs the score the most points (`performanceBreakdownOf`),
 * so a 3.1 s LCP (about 6 of 25 points lost) gives way to 650 ms of blocking
 * (about 16 of 30). A measure costing under one point is not worth naming.
 * The server response time is not part of the score, but it delays every
 * paint: it is named when it is past its line and no scored measure is.
 * Null when nothing stands out, or nothing was recorded.
 */
function performanceCause(
  lighthouse: PublicScanLighthouse | null,
): { cause: PerformanceCause; value: number; estimated: boolean } | null {
  if (!lighthouse) return null;
  let worst: { cause: PerformanceCause; value: number; lost: number; estimated: boolean } | null = null;
  for (const row of performanceBreakdownOf(lighthouse)) {
    if (row.value === null || row.lost === null || row.lost < 1) continue;
    if (!worst || row.lost > worst.lost)
      worst = { cause: row.part, value: row.value, lost: row.lost, estimated: row.estimated };
  }
  if (worst) return { cause: worst.cause, value: worst.value, estimated: worst.estimated };
  const ttfb = lighthouse.ttfbMs;
  return ttfb !== null && ttfb > GOOD_THRESHOLDS.ttfbMs ? { cause: "ttfbMs", value: ttfb, estimated: false } : null;
}

/** The label, the advice and the one line reading of a score fix. */
export type ScoreFixCopy = { label: string; fix: string; detail: string };

export function scoreFixCopy(
  finding: ScoreFinding,
  lighthouse: PublicScanLighthouse | null,
  locale: Locale,
): ScoreFixCopy {
  const ms = (value: number) => formatValue("ms", value, locale);
  const label = METRIC_LABELS[locale][finding.key];
  const detail =
    locale === "en"
      ? `Lighthouse score ${finding.score} out of 100: 90 and up is good.`
      : `Punteggio Lighthouse ${finding.score} su 100: da 90 in su è buono.`;

  if (finding.key !== "performance") {
    const fix = {
      it: {
        accessibility:
          "Alcune parti della home sono difficili da usare per chi naviga con uno screen reader, con la tastiera o vede poco: di solito contrasto dei colori, testi alternativi delle immagini, etichette di pulsanti e link, ordine dei titoli.",
        bestPractices:
          "Lighthouse trova problemi tecnici nella home: di solito errori nella console del browser, risorse caricate senza HTTPS, immagini deformate o librerie con vulnerabilità note.",
        seo: "Lighthouse trova problemi SEO nella home che i controlli qui sotto non coprono: di solito link senza un testo che dica dove portano, pagine escluse dall'indicizzazione o elementi troppo piccoli da toccare su telefono.",
      },
      en: {
        accessibility:
          "Parts of the homepage are hard to use with a screen reader, a keyboard or low vision: usually color contrast, image alt text, labels on buttons and links, or the order of the headings.",
        bestPractices:
          "Lighthouse finds technical problems on the homepage: usually errors in the browser console, resources loaded without HTTPS, distorted images or libraries with known vulnerabilities.",
        seo: "Lighthouse finds SEO problems on the homepage that the checks below do not cover: usually links without text saying where they lead, pages kept out of the index or elements too small to tap on a phone.",
      },
    }[locale][finding.key];
    return { label, fix, detail };
  }

  const found = performanceCause(lighthouse);
  const good = {
    lcpMs: ms(GOOD_THRESHOLDS.lcpMs),
    fcpMs: ms(GOOD_THRESHOLDS.fcpMs),
    speedIndex: ms(GOOD_THRESHOLDS.speedIndexMs),
    ttfbMs: ms(GOOD_THRESHOLDS.ttfbMs),
    blocking: ms(BLOCKING_GOOD_MS),
    cls: formatValue("cls", GOOD_THRESHOLDS.cls, locale),
  };
  const value = found && (found.cause === "cls" ? formatValue("cls", found.value, locale) : ms(found.value));
  // An older audit's blocking time is an estimate from its long tasks.
  const about = found?.estimated ? { it: "circa ", en: "about " }[locale] : "";
  const fix = !found
    ? {
        it: "Nessuna misura è fuori soglia da sola, ma la somma pesa: conviene guardare quanto JavaScript e quante immagini carica la home.",
        en: "No single measure is over its line, but together they add up: look at how much JavaScript and how many images the homepage loads.",
      }[locale]
    : {
        it: {
          lcpMs: `Il contenuto principale della home compare tardi: Largest Contentful Paint ${value}, mentre per Google è buono entro ${good.lcpMs}. Alleggerisci quello che si carica per primo: immagini, font e JavaScript.`,
          blocking: `Il telefono resta bloccato a eseguire JavaScript: ${about}${value} di blocco, contro i ${good.blocking} che Lighthouse considera buoni. Togli o rimanda gli script che non servono subito, a partire da quelli di terze parti.`,
          cls: `Gli elementi della home si spostano mentre si carica: CLS ${value}, mentre per Google è buono entro ${good.cls}. Dai dimensioni fisse a immagini, video e banner.`,
          fcpMs: `La home resta bianca troppo a lungo: il primo contenuto compare dopo ${value}, mentre è buono entro ${good.fcpMs}. Riduci quello che blocca il primo disegno: fogli di stile, font e script caricati in testa.`,
          speedIndex: `La home si riempie lentamente: Speed Index ${value}, mentre Lighthouse lo considera buono entro ${good.speedIndex}. La pagina si disegna a pezzi: carica prima quello che si vede subito e rimanda il resto.`,
          ttfbMs: `Il server risponde lentamente: ${value} prima del primo byte, mentre è buono entro ${good.ttfbMs}. Di solito basta una cache o una CDN davanti al sito.`,
        },
        en: {
          lcpMs: `The homepage's main content shows up late: Largest Contentful Paint ${value}, while Google counts it as good within ${good.lcpMs}. Lighten what loads first: images, fonts and JavaScript.`,
          blocking: `The phone stays busy running JavaScript: ${about}${value} of blocking, against the ${good.blocking} Lighthouse counts as good. Remove or defer the scripts that are not needed right away, starting with third party ones.`,
          cls: `Elements of the homepage move while it loads: CLS ${value}, while Google counts it as good within ${good.cls}. Give images, videos and banners fixed dimensions.`,
          fcpMs: `The homepage stays blank too long: the first content shows after ${value}, while good is within ${good.fcpMs}. Cut what blocks the first paint: stylesheets, fonts and scripts loaded in the head.`,
          speedIndex: `The homepage fills in slowly: Speed Index ${value}, while Lighthouse counts it as good within ${good.speedIndex}. The page draws in pieces: load what shows first right away and defer the rest.`,
          ttfbMs: `The server answers slowly: ${value} before the first byte, while good is within ${good.ttfbMs}. A cache or a CDN in front of the site usually fixes it.`,
        },
      }[locale][found.cause];
  return { label, fix, detail };
}
