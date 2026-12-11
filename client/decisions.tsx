import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, usePaseo, useTabState, type PluginAgentPanelProps, type PluginClientContext, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { ScrollView, useToast } from "@getpaseo/plugin/client/react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import { decisionsItemSchema, decisionsProblem, decisionsReply, decisionsSchema, isDecisionsTool, type DecisionsItem } from "../shared/decisions.ts";
import { useT } from "./i18n";
import { Icon } from "./icons";

export const DECISIONS_PANEL = "decisions";

/** The form a finished ask_decisions call put up, read from the call's input; failed calls (the tool rejected the form) stay tool rows. */
export function decisionsData(item: AgentTimelineItem): DecisionsItem | undefined {
  if (item.type !== "tool_call" || item.status !== "completed" || !isDecisionsTool(item.name)) return undefined;
  const { detail } = item;
  const input = "input" in detail ? detail.input : undefined;
  const output = ("output" in detail ? detail.output : undefined) as { isError?: unknown } | null | undefined;
  if (output?.isError === true || decisionsProblem(input)) return undefined;
  return { ...decisionsSchema.parse(input), id: item.callId };
}

// ---- Row → panel: the chat's row hands its form to the panel of its agent ----

// The newest form each agent's rows have shown, by the time of its call. Rows mount in any order as the chat scrolls, so an older one never
// replaces a newer one. The panel copies the form into its tab's state, so it survives a reload before its row mounts again.
const latest = new Map<string, { form: DecisionsItem; at: number }>();
const listeners = new Set<() => void>();
function offer(agentId: string, form: DecisionsItem, at: number) {
  const known = latest.get(agentId);
  if (known && (known.form.id === form.id || known.at > at)) return;
  latest.set(agentId, { form, at });
  listeners.forEach((l) => l());
}
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
const useLatest = (agentId: string) => useSyncExternalStore(subscribe, () => latest.get(agentId)?.form);

// The plugin's client, for opening the panel from a row; set when the plugin starts.
let host: PluginClientContext | undefined;
export const setDecisionsHost = (client: PluginClientContext | undefined) => void (host = client);

// Paseo 0.19+ (workspaceLayout); typed here since the plugin builds against an older SDK.
interface Layout {
  open(target: { panelId: string; params: { agentId: string } }, options: { placement: { type: "explorer" }; intent: "reveal" }): unknown;
  explorer: { show(): void };
}

/** Shows the agent's Decisions tab in the Explorer, opening the Explorer if it's hidden. */
function openPanel(workspaceId: string, agentId: string) {
  const layout = (host as unknown as { workspaceLayout?: (id: string) => Layout } | undefined)?.workspaceLayout?.(workspaceId);
  try {
    if (layout) {
      layout.open({ panelId: DECISIONS_PANEL, params: { agentId } }, { placement: { type: "explorer" }, intent: "reveal" });
      layout.explorer.show();
    } else host?.openPanel(DECISIONS_PANEL, { workspaceId, agentId, location: "explorer" });
  } catch (error) {
    console.warn("[chat-polish] Opening the decisions panel failed", error);
  }
}

// Forms whose panel opened on its own this session: a row mounted again (scrolling, a new tab) doesn't pull the panel back after the user closed it.
const opened = new Set<string>();
// Only a form put up a moment ago opens on its own; an old one met while scrolling waits for its button.
const FRESH_MS = 10 * 60 * 1000;

/** The form's row in the chat: what it asks, and a button to bring the panel back. On desktop a new form opens the panel itself. */
export function DecisionsItemRow({ item, theme, agentId, layout, timestamp }: PluginTimelineItemProps<DecisionsItem>) {
  const t = useT();
  const c = theme.colors;
  const form = item.data;
  const workspaceId = useAgent(agentId, (a) => a.workspaceId);
  const at = timestamp.getTime();
  useEffect(() => offer(agentId, form, at), [agentId, form, at]);
  useEffect(() => {
    if (!workspaceId || layout.compact || opened.has(form.id) || Date.now() - at > FRESH_MS) return;
    opened.add(form.id);
    openPanel(workspaceId, agentId);
  }, [workspaceId, form.id]);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
      <Icon name="ListChecks" size={14} color={c.foregroundMuted} />
      <Text style={{ flex: 1, color: c.foreground, fontSize: 13 }} numberOfLines={1}>
        {form.title}
        <Text style={{ color: c.foregroundMuted }}>{` · ${t("decisions.count", { n: form.questions.length })}`}</Text>
      </Text>
      {workspaceId ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => openPanel(workspaceId, agentId)}
          style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({ paddingVertical: 3, paddingHorizontal: 10, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: hovered || pressed ? c.surface2 : c.surface0 })}
        >
          <Text style={{ color: c.foreground, fontSize: 12 }}>{t("decisions.open")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// ---- The panel ----

const stateSchema = z.object({
  form: decisionsItemSchema.nullable(),
  answers: z.record(z.string(), z.string()),
  sent: z.boolean(),
});
type PanelState = z.output<typeof stateSchema>;
const EMPTY: PanelState = { form: null, answers: {}, sent: false };
const preselected = (form: DecisionsItem) => Object.fromEntries(form.questions.flatMap((q) => (q.recommended ? [[q.label, q.recommended]] : [])));

/** The agent's latest form: a choice per question, then one message with every answer. */
export function DecisionsPanel({ theme, params, tab }: PluginAgentPanelProps) {
  const t = useT();
  const c = theme.colors;
  const paseo = usePaseo();
  const toast = useToast();
  const [state, setState] = useTabState(tab, stateSchema, EMPTY);
  const offered = useLatest(params.agentId);
  const [sending, setSending] = useState(false);
  // A newer form replaces the one shown, answered or not.
  useEffect(() => {
    if (offered && offered.id !== state.form?.id) setState({ form: offered, answers: preselected(offered), sent: false });
  }, [offered?.id]);
  const form = state.form;
  if (!form) {
    return (
      <View style={{ flex: 1, padding: 16, backgroundColor: c.surface0 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("decisions.empty")}</Text>
      </View>
    );
  }
  const answered = form.questions.filter((q) => state.answers[q.label] !== undefined).length;
  const locked = state.sent || sending;
  const send = () => {
    if (locked || answered < form.questions.length) return;
    setSending(true);
    paseo.agents
      .ref(params.agentId)
      .send(decisionsReply(form.questions, state.answers))
      .then(
        () => setState({ ...state, sent: true }),
        (error: unknown) => {
          console.warn("[chat-polish] Sending the decisions failed", error);
          toast.error(t("chat.toast.replyFailed"));
        },
      )
      .finally(() => setSending(false));
  };
  return (
    <View style={{ flex: 1, backgroundColor: c.surface0 }}>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }}>
        <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "600" }}>{form.title}</Text>
        {form.questions.map((q) => (
          <Question key={q.label} theme={theme} question={q} answer={state.answers[q.label]} locked={locked} recommendedLabel={t("decisions.recommended")} onAnswer={(choice) => setState({ ...state, answers: { ...state.answers, [q.label]: choice } })} />
        ))}
      </ScrollView>
      <View style={{ padding: 12, borderTopWidth: 1, borderTopColor: c.border, gap: 6 }}>
        <Pressable
          accessibilityRole="button"
          disabled={locked || answered < form.questions.length}
          onPress={send}
          style={{ alignItems: "center", paddingVertical: 7, borderRadius: 6, backgroundColor: c.accent, opacity: locked || answered < form.questions.length ? 0.5 : 1 }}
        >
          <Text style={{ color: c.accentForeground, fontSize: 13, fontWeight: "500" }}>{state.sent ? t("decisions.sent") : t("decisions.send", { n: answered, total: form.questions.length })}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function Question({
  theme,
  question,
  answer,
  locked,
  recommendedLabel,
  onAnswer,
}: {
  theme: PluginTheme;
  question: DecisionsItem["questions"][number];
  answer: string | undefined;
  locked: boolean;
  recommendedLabel: string;
  onAnswer(choice: string): void;
}) {
  const c = theme.colors;
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "500" }}>{question.label}</Text>
      {question.note ? <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{question.note}</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {question.choices.map((choice) => {
          const on = choice === answer;
          return (
            <Pressable
              key={choice}
              accessibilityRole="radio"
              accessibilityState={{ selected: on, disabled: locked }}
              disabled={locked}
              onPress={() => onAnswer(choice)}
              style={({ hovered }: { hovered?: boolean; pressed: boolean }) => ({
                paddingVertical: 4,
                paddingHorizontal: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: on ? c.accent : hovered && !locked ? c.foregroundMuted : c.border,
                backgroundColor: on ? c.accent : c.surface1,
                opacity: locked && !on ? 0.5 : 1,
              })}
            >
              <Text style={{ color: on ? c.accentForeground : c.foreground, fontSize: 12 }}>
                {choice}
                {choice === question.recommended ? <Text style={{ color: on ? c.accentForeground : c.foregroundMuted }}>{` · ${recommendedLabel}`}</Text> : null}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
