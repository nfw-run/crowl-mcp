// Ported from src/lib/mcp/server.ts of the website. What differs: the import
// paths, the methodology resources read their document (async), and a tool
// whose content cannot be had answers "temporarily unavailable" (`ContentUnavailable`).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ContentUnavailable, content } from "../content/index.js";
import {
  MCP_DATA_POLICY,
  MCP_DATA_POLICY_TOOLS,
  MCP_SERVER_ABOUT,
  MCP_SERVER_GUIDANCE,
  MCP_SERVER_NAME,
  MCP_SERVER_TITLE,
  GET_CHECK_INPUT,
  MCP_SERVER_VERSION,
  MCP_TOOLS,
  toolAnnotations,
  type McpToolName,
} from "./definitions.js";
import {
  findAudit,
  findScan,
  getAiCrawlabilityScoreRules,
  comparePlaces,
  checkDomain,
  getAudit,
  getVulnerabilities,
  getSecurityReport,
  getSecurityScoreRules,
  listDomains,
  planInfrastructureScan,
  startInfrastructureScan,
  getInfrastructureScan,
  getNotifications,
  updateNotifications,
  connectTelegram,
  disconnectTelegram,
  sendTestNotification,
  scheduleAudit,
  unscheduleAudit,
  lookupCve,
  verifyDomain,
  getAuditScreenshot,
  getCheck,
  getMethodology,
  getScanBreakdown,
  getTrend,
  rankPlaces,
  runCheck,
  getPrices,
  getScan,
  requestQuote,
  searchDivisions,
  startAudit,
  withToolContext,
  type ToolContext,
} from "./tools.js";
import { instrumentServer } from "./analytics.js";
import { METHODOLOGY_RESOURCES, resourceMarkdown } from "./methodologyMarkdown.js";
import { MCP_PROMPTS, MCP_PROMPT_NAMES } from "./prompts.js";

/**
 * The answer of a tool that needs a content document of the website, when none
 * could be fetched and none was held (`ContentUnavailable`).
 */
export const CONTENT_UNAVAILABLE = {
  ok: false as const,
  status: 503,
  error: "This server could not load NFW Web Studio's published content right now. Try again shortly.",
};

/**
 * A fresh MCP server for one request: the route is stateless, so every POST
 * builds its server, answers and drops it. Each tool's answer is returned as
 * JSON text and as `structuredContent`; a refusal (`ok: false`) is an error
 * result the model reads, not a protocol error.
 */
export function createMcpServer(context: ToolContext): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, title: MCP_SERVER_TITLE, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: `${MCP_SERVER_ABOUT} ${MCP_SERVER_GUIDANCE} ${MCP_DATA_POLICY.en}` },
  );

  // PostHog's MCP analytics (`analytics.ts`), on this request's server: it also covers the tools registered below.
  instrumentServer(server);

  const register = <A extends Record<string, unknown>>(
    name: McpToolName,
    run: (args: A) => Promise<Record<string, unknown> & { ok: boolean }> | (Record<string, unknown> & { ok: boolean }),
  ) => {
    const tool = MCP_TOOLS[name];
    server.registerTool(
      name,
      { title: tool.title, description: tool.description, inputSchema: name === "get_check" ? GET_CHECK_INPUT : tool.input, annotations: toolAnnotations(name) },
      async (args: Record<string, unknown>) => {
        let answer: Awaited<ReturnType<typeof run>>;
        try {
          answer = await withToolContext(context, () => run(args as A));
        } catch (err) {
          if (err instanceof ContentUnavailable) {
            // The website's content could not be had and none was held: say so, never invent it.
            answer = CONTENT_UNAVAILABLE;
          } else {
            // A tool that throws is still a call, and the SDK's analytics count it: let the SDK answer with its error.
            throw err;
          }
        }
        if (MCP_DATA_POLICY_TOOLS.includes(name)) {
          const locale = (args as { locale?: "en" | "it" }).locale === "it" ? "it" : "en";
          answer = { ...answer, dataPolicy: MCP_DATA_POLICY[locale] };
        }
        // A tool that returns images (`get_audit_screenshot`) hands them over as `images`: they become
        // image content blocks, and are left out of the JSON text and the structured content.
        const { images, ...json } = answer as typeof answer & { images?: { data: string; mimeType: string }[] };
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(json, null, 2) },
            ...(images ?? []).map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
          ],
          structuredContent: json,
          isError: !answer.ok,
        };
      },
    );
  };

  register<{ url: string; locale?: "en" | "it" }>("start_audit", (args) => startAudit(args, context));
  register<{ requestId: string; locale?: "en" | "it" }>("get_audit", (args) => getAudit(args, context));
  register<Parameters<typeof getAuditScreenshot>[0]>("get_audit_screenshot", (args) => getAuditScreenshot(args, context));
  register<Parameters<typeof runCheck>[0]>("run_check", (args) => runCheck(args, context));
  register<Parameters<typeof getCheck>[0]>("get_check", (args) => getCheck(args, context));
  register<{ host: string; locale?: "en" | "it" }>("find_audit", (args) => findAudit(args));
  register<Parameters<typeof searchDivisions>[0]>("search_divisions", (args) => searchDivisions(args));
  register<Parameters<typeof findScan>[0]>("find_scan", (args) => findScan(args));
  register<Parameters<typeof getScan>[0]>("get_scan", (args) => getScan(args));
  register<{ locale?: "en" | "it" }>("get_ai_crawlability_score_rules", (args) => getAiCrawlabilityScoreRules(args, context));
  register<Parameters<typeof getScanBreakdown>[0]>("get_scan_breakdown", (args) => getScanBreakdown(args));
  register<Parameters<typeof rankPlaces>[0]>("rank_places", (args) => rankPlaces(args));
  register<Parameters<typeof comparePlaces>[0]>("compare_places", (args) => comparePlaces(args));
  register<Parameters<typeof getTrend>[0]>("get_trend", (args) => getTrend(args));
  register<Parameters<typeof getMethodology>[0]>("get_methodology", (args) => getMethodology(args));
  register<{ locale?: "en" | "it" }>("get_prices", (args) => getPrices(args));
  register<Parameters<typeof requestQuote>[0]>("request_quote", (args) => requestQuote(args));
  register<Parameters<typeof verifyDomain>[0]>("verify_domain", (args) => verifyDomain(args, context));
  register<Parameters<typeof checkDomain>[0]>("check_domain", (args) => checkDomain(args, context));
  register<Record<string, never>>("list_domains", (args) => listDomains(args, context));
  register<Parameters<typeof planInfrastructureScan>[0]>("plan_infrastructure_scan", (args) => planInfrastructureScan(args, context));
  register<Parameters<typeof startInfrastructureScan>[0]>("start_infrastructure_scan", (args) => startInfrastructureScan(args, context));
  register<Parameters<typeof getInfrastructureScan>[0]>("get_infrastructure_scan", (args) => getInfrastructureScan(args, context));
  register<Parameters<typeof getVulnerabilities>[0]>("get_vulnerabilities", (args) => getVulnerabilities(args, context));
  register<Parameters<typeof getSecurityReport>[0]>("get_security_report", (args) => getSecurityReport(args, context));
  register<{ locale?: "en" | "it" }>("get_security_score_rules", (args) => getSecurityScoreRules(args));
  register<Parameters<typeof lookupCve>[0]>("lookup_cve", (args) => lookupCve(args, context));
  register<Record<string, never>>("get_notifications", (args) => getNotifications(args, context));
  register<Parameters<typeof updateNotifications>[0]>("update_notifications", (args) => updateNotifications(args, context));
  register<Record<string, never>>("connect_telegram", (args) => connectTelegram(args, context));
  register<Record<string, never>>("disconnect_telegram", (args) => disconnectTelegram(args, context));
  register<Parameters<typeof sendTestNotification>[0]>("send_test_notification", (args) => sendTestNotification(args, context));
  register<Parameters<typeof scheduleAudit>[0]>("schedule_audit", (args) => scheduleAudit(args, context));
  register<Parameters<typeof unscheduleAudit>[0]>("unschedule_audit", (args) => unscheduleAudit(args, context));

  // The methodology as resources: the same documents `get_methodology` answers with,
  // for a client that attaches them as context without a tool call.
  for (const resource of METHODOLOGY_RESOURCES) {
    server.registerResource(
      resource.name,
      resource.uri,
      { title: resource.title, description: resource.description, mimeType: "text/markdown" },
      async (uri) => {
        let methodology: Awaited<ReturnType<typeof content.get<"methodology">>>;
        try {
          // Inside the request's context, so the wait ends with the request.
          methodology = await withToolContext(context, () => content.get("methodology"));
        } catch (err) {
          // The same words a tool answers with, not an opaque internal error that names the document.
          if (err instanceof ContentUnavailable) throw new McpError(ErrorCode.InternalError, CONTENT_UNAVAILABLE.error);
          throw err;
        }
        return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: resourceMarkdown(methodology, resource.topic) }] };
      },
    );
  }

  // Prompts: starting points a client can show a person, each naming the tools to call.
  for (const name of MCP_PROMPT_NAMES) {
    const prompt = MCP_PROMPTS[name];
    const text = prompt.text as (args: never) => string;
    server.registerPrompt(
      name,
      { title: prompt.title, description: prompt.description, argsSchema: prompt.args },
      (args: unknown) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: text(args as never) } }] }),
    );
  }

  return server;
}
