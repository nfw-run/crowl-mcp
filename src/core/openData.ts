import type { ScanFields } from "./dashboardApi.js";
import { scanSlug, type ScanRef } from "./scans.js";

/**
 * Ported from src/lib/openData.ts of the website: where a frozen scan is
 * archived (Zenodo, Hugging Face, Kaggle).
 */

export const ZENODO_COMMUNITY_URL = "https://zenodo.org/communities/state-of-the-web";

export const HUGGING_FACE_DATASET_URL = "https://huggingface.co/datasets/nfw-web-studio/state-of-the-web";

export const KAGGLE_DATASET_URL = "https://www.kaggle.com/datasets/nfwwebstudio/state-of-the-web";

/** Zenodo's own DOI prefix: a sandbox deposit uses another one and must never reach a page. */
const ZENODO_DOI_PREFIX = "10.5281/";

/** What a scan needs for its archive: the deposit, and the freeze it comes from. */
export type ScanArchiveInput = ScanRef & Pick<ScanFields, "zenodo" | "frozenAt">;

export type ScanArchive = {
  /** The version DOI of this scan's deposit. */
  doi: string;
  doiUrl: `https://${string}`;
  /** The Zenodo record page, from the DOI's number. */
  recordUrl: string;
  /** The files of the deposit, addressed by record: the full report and its metrics. */
  reportJsonUrl: string;
  metricsCsvUrl: string;
  /** The concept DOI every edition of the city shares, when the record has one. */
  conceptDoi: string | null;
  conceptDoiUrl: `https://${string}` | null;
  frozenAt: string | null;
  /** The scan's own folder on Hugging Face: the exact files of its Zenodo deposit. */
  huggingFaceUrl: string;
  /** The Kaggle dataset: one dataset for every city, with no address per scan. */
  kaggleUrl: string;
};

const doiUrl = (doi: string): `https://${string}` => `https://doi.org/${doi}`;

/**
 * The scan's archive, or `null` when it has none: no deposit, no DOI yet, or a
 * DOI that is not Zenodo's (a sandbox one). Two scans were never deposited, so
 * callers render without it.
 */
export function scanArchive(scan: ScanArchiveInput): ScanArchive | null {
  const doi = scan.zenodo?.doi;
  if (!doi || !doi.startsWith(ZENODO_DOI_PREFIX)) return null;
  const recordId = doi.split(".").pop();
  if (!recordId || !/^\d+$/.test(recordId)) return null;
  const recordUrl = `https://zenodo.org/records/${recordId}`;
  const concept = scan.zenodo?.conceptDoi;
  const conceptDoi = concept && concept.startsWith(ZENODO_DOI_PREFIX) ? concept : null;
  return {
    doi,
    doiUrl: doiUrl(doi),
    recordUrl,
    reportJsonUrl: `${recordUrl}/files/report.json`,
    metricsCsvUrl: `${recordUrl}/files/metrics.csv`,
    conceptDoi,
    conceptDoiUrl: conceptDoi ? doiUrl(conceptDoi) : null,
    frozenAt: scan.frozenAt ?? null,
    huggingFaceUrl: `${HUGGING_FACE_DATASET_URL}/tree/main/scans/${scanSlug(scan)}`,
    kaggleUrl: KAGGLE_DATASET_URL,
  };
}
