import { z } from "zod";
import { HTML_SERVER } from "./html.ts";

/**
 * ask_decisions, on the same MCP server as html_render: the agent explains each decision in its reply, then calls it with the short form.
 * The chat shows a row for the call and the form opens in the Explorer beside the chat, so the user reads the reasons and answers side by side.
 */
export const DECISIONS_TOOL = "ask_decisions";

export const decisionsSchema = z.object({
  title: z.string().trim().min(1).max(120),
  questions: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(120),
        note: z.string().trim().max(200).optional(),
        choices: z.array(z.string().trim().min(1).max(60)).min(2).max(6),
        recommended: z.string().trim().optional(),
      }),
    )
    .min(1)
    .max(30),
});
export type Decisions = z.output<typeof decisionsSchema>;

/** The timeline row's data: the form, and the call it came from, which names it across the row, the panel and reloads. */
export const decisionsItemSchema = decisionsSchema.extend({ id: z.string() });
export type DecisionsItem = z.output<typeof decisionsItemSchema>;

/** Why the agent's input can't be a form, or undefined. Labels name the lines of the reply, so two alike would read as one answer. */
export function decisionsProblem(input: unknown): string | undefined {
  const parsed = decisionsSchema.safeParse(input);
  if (!parsed.success) return `The form doesn't fit ${DECISIONS_TOOL}'s input: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}.`;
  const labels = parsed.data.questions.map((q) => q.label);
  const twice = labels.find((label, i) => labels.indexOf(label) !== i);
  if (twice) return `Two questions are labeled "${twice}". Give each its own label.`;
  const stray = parsed.data.questions.find((q) => q.recommended !== undefined && !q.choices.includes(q.recommended));
  if (stray) return `"${stray.label}" recommends "${stray.recommended}", which isn't one of its choices.`;
  return undefined;
}

/** The message the panel sends: a line per question, as html_render's data-question pages do. */
export const decisionsReply = (questions: Decisions["questions"], answers: Readonly<Record<string, string>>) => questions.map((q) => `${q.label} → ${answers[q.label]}`).join("\n");

/** The tool's words, as in isHtmlTool: "mcp__chat_polish__ask_decisions", "chat_polish.ask_decisions", a bridge alias or a label. */
export const isDecisionsTool = (name: string) => {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .replace(/^mcpx?_/u, "");
  const target = `${HTML_SERVER}_${DECISIONS_TOOL}`;
  return words === target || words.replace(/_[a-z0-9]*\d[a-z0-9]*$/u, "") === target;
};
