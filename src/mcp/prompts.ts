// Ported from src/lib/mcp/prompts.ts of the website, unchanged.
import { z } from "zod";

/**
 * The prompts our MCP server offers (`server.ts` registers them, the server
 * card lists them): ready made requests a client can show a person as
 * starting points. Each one only tells the model which tools to call and in
 * what order; nothing here is a claim about the data.
 */
export const MCP_PROMPTS = {
  audit_my_site: {
    title: "Audit my site and propose fixes",
    description: "Runs the free audit of a website and turns the result into a short, ordered list of fixes.",
    args: { url: z.string().min(1).max(2048).describe("The website to audit, e.g. example.com") },
    text: ({ url }: { url: string }) =>
      `Audit ${url} with the NFW Web Studio tools: call start_audit, follow it with get_audit until it has finished, then give me the four Lighthouse scores, the AI Crawlability Score (today's rules) and the top fixes in order, in plain language. Link the full report, and only then offer the next step the answer's contact block gives.`,
  },
  explain_a_city_report: {
    title: "Explain a city's State of the Web report",
    description: "Reads a city's latest report with its methodology and says what it does and does not show.",
    args: { place: z.string().min(1).max(200).describe("The city, e.g. Verona") },
    text: ({ place }: { place: string }) =>
      `Read the latest State of the Web scan of ${place}: call get_methodology with place set to ${place}, then get_scan with compareToCountry set to true. Summarize where the city stands against its country, say which scanner version and AI Crawlability Score rules the figures use, and state the limits (home page only, working sites only, an Overture Maps sample) before any conclusion. Cite the methodology's citation line.`,
  },
  pitch_a_sector: {
    title: "Pitch a sector in a city",
    description: "Finds where a business sector in a city is weakest and frames it as an opportunity, without overclaiming.",
    args: {
      place: z.string().min(1).max(200).describe("The city, e.g. Verona"),
      sector: z.string().min(1).max(100).describe("The business sector, e.g. dentists or restaurants"),
    },
    text: ({ place, sector }: { place: string; sector: string }) =>
      `Using get_scan_breakdown with kind layers for ${place}, compare ${sector} with the other sectors on Lighthouse and AI Crawlability Score, and add the technologies and consent breakdowns if they explain the gap. Write three honest sentences a web studio could say to a ${sector} business in ${place}, naming the sample size of the sector and that only home pages are measured. Do not present a sector figure as every business's result.`,
  },
  compare_two_places: {
    title: "Compare two places",
    description: "Compares two cities on one scanner version and says who is ahead, with the caveats.",
    args: {
      placeA: z.string().min(1).max(200).describe("The first city"),
      placeB: z.string().min(1).max(200).describe("The second city"),
    },
    text: ({ placeA, placeB }: { placeA: string; placeB: string }) =>
      `Call compare_places for ${placeA} and ${placeB} and report the verdict and the figures behind it. If they are not comparable (different scanner versions), say so instead of comparing. Mention that the figures describe an Overture Maps sample of business websites, not the quality of the places.`,
  },
  how_far_can_i_trust_this: {
    title: "How far can I trust this data",
    description: "Explains the source, method and limits of the State of the Web in plain words.",
    args: {},
    text: () =>
      "Call get_methodology (topics source, limits and ai_crawlability_score) and explain in plain words where the data comes from, how it is measured, what it does not measure, and why the AI Crawlability Score is NFW Web Studio's own measure and not an industry standard. Cite the attribution line.",
  },
} as const;

export type McpPromptName = keyof typeof MCP_PROMPTS;
export const MCP_PROMPT_NAMES = Object.keys(MCP_PROMPTS) as McpPromptName[];
