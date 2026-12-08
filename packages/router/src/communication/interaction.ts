import type { HostCall } from "../execution/host.js";
export type ApprovalOutcome = "approved" | "rejected" | "answered";
export interface InteractionChoice { label: string; result: unknown; choiceId?: string; outcome?: ApprovalOutcome }
export interface InteractionView {
  text: string; choices: InteractionChoice[]; sensitive?: boolean;
  /** A permission or approval decision: answered only by one of `choices` (a button or the card answer route), never by text. */
  approval?: boolean;
  answer(text: string): unknown;
}
/** What a channel message of an approval says below the request, with and without buttons. */
export const APPROVAL_BY_BUTTON = "请点击按钮选择；文字回复不会被当作批准。", APPROVAL_ELSEWHERE = "这个渠道不能批准，请到网页控制台操作。";
const byChoice = () => { throw new Error("approval_requires_choice"); };
const object = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};

/** Translate chat gestures to the exact native response; keep each kernel's semantics. */
export function interaction(call: HostCall): InteractionView {
  const p = object(call.input), questions = p.questions ?? p.input?.questions;
  if (call.name === "claude/refusal_fallback_prompt") return {
    text: [p.servedNotice?.text, p.guidanceText, `使用 ${p.fallbackModel} 重试？`].filter(s => typeof s === "string").join("\n"),
    approval: true, answer: byChoice, choices: [
      { label: "换模型重试", outcome: "approved", result: { behavior: "completed", result: "retry_fallback" } },
      { label: "编辑提示", outcome: "rejected", result: { behavior: "completed", result: "edit_prompt" } },
      { label: "取消", outcome: "rejected", result: { behavior: "cancelled" } },
    ],
  };
  let questionText = Array.isArray(questions) ? questions.map((q: any) => [`${q.id ?? q.qid ?? q.question ?? q.header}: ${q.question ?? q.header}`, ...(q.options ?? []).map((o: any, i: number) => `${i + 1}. ${o.label}${o.description ? `：${o.description}` : ""}`)].join("\n")).join("\n\n") :
    p.question ?? p.prompt ?? p.message ?? p.reason ?? p.description ?? p.toolCall?.title ?? p.command ?? p.name ?? call.name;
  const details = [p.command, p.toolCall?.rawInput, p.input, p.permissions, p.changes].filter((value) => value !== undefined);
  if (details.length && (call.name === "permission" || /requestApproval$/.test(call.name) || call.name === "session/request_permission" || call.name === "approval")) questionText += "\n" + details.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join("\n");
  if (call.name === "session/request_permission") {
    const choices = (p.options ?? []).map((option: any) => ({ label: option.name ?? option.kind, outcome: String(option.kind).startsWith("allow") ? "approved" : String(option.kind).startsWith("reject") ? "rejected" : "answered", result: { outcome: { outcome: "selected", optionId: option.optionId } } }));
    return { text: String(questionText), choices, approval: true, answer: byChoice };
  }
  if (call.name === "approval") {
    const offered = Array.isArray(p.choices) ? p.choices : ["once", "deny"];
    const choices = [
      { id: "once", choiceId: "0", label: "允许一次", outcome: "approved" },
      { id: "deny", choiceId: "1", label: "拒绝", outcome: "rejected" },
      { id: "session", choiceId: "session", label: "本次会话允许", outcome: "approved" },
      { id: "always", choiceId: "always", label: "始终允许", outcome: "approved" },
    ] as const;
    return { text: String(questionText), approval: true, answer: byChoice,
      choices: choices.filter(({ id }) => offered.includes(id)).map(({ id, ...choice }) => ({ ...choice, result: { choice: id } })) };
  }
  if (call.name === "item/permissions/requestApproval") {
    const permissions = p.permissions ?? {};
    return { text: String(questionText), approval: true, answer: byChoice, choices: [
      { choiceId: "0", label: "本轮允许", outcome: "approved", result: { permissions, scope: "turn" } },
      { choiceId: "1", label: "拒绝", outcome: "rejected", result: { permissions: {}, scope: "turn" } },
      { choiceId: "session", label: "本次会话允许", outcome: "approved", result: { permissions, scope: "session" } },
    ] };
  }
  if (call.name === "item/commandExecution/requestApproval" || call.name === "item/fileChange/requestApproval") {
    const offered = Array.isArray(p.availableDecisions) ? p.availableDecisions : ["accept", "decline", "acceptForSession", "cancel"];
    const choices = [
      { decision: "accept", choiceId: "0", label: "同意", outcome: "approved" },
      { decision: "decline", choiceId: "1", label: "拒绝", outcome: "rejected" },
      { decision: "acceptForSession", choiceId: "session", label: "本次会话允许", outcome: "approved" },
      { decision: "cancel", choiceId: "cancel", label: "取消", outcome: "rejected" },
    ] as const;
    return { text: String(questionText), approval: true, answer: byChoice,
      choices: choices.filter(({ decision }) => offered.includes(decision)).map(({ decision, ...choice }) => ({ ...choice, result: { decision } })) };
  }
  if (call.name === "permission" || /requestApproval$/.test(call.name)) {
    const allow = call.name === "permission" ? { behavior: "allow", updatedInput: p.input ?? {}, toolUseID: p.toolUseID } : { decision: "accept" };
    const deny = call.name === "permission" ? { behavior: "deny", message: "User declined", toolUseID: p.toolUseID } : { decision: "decline" };
    return { text: String(questionText), approval: true, answer: byChoice,
      choices: [{ label: "同意", result: allow }, { label: "拒绝", result: deny }] };
  }
  if (call.name === "clarify") return { text: questionText, choices: [], answer: (text) => {
    if (Array.isArray(questions)) {
      let answers; try { answers = JSON.parse(text); } catch { if (questions.length !== 1) throw new Error("structured_answers_required"); answers = { [questions[0].id ?? questions[0].qid]: text }; }
      return { answers };
    }
    return { answer: text };
  } };
  if (["sudo", "secret", "vault.code", "vault.password", "vault.unlock_prompt"].includes(call.name)) return { text: "执行内核需要敏感输入。请通过 Host 原生交互入口完成，不要在聊天中发送密码或令牌。", choices: [], sensitive: true, answer: () => { throw new Error("sensitive_input_requires_native_entry"); } };
  if (Array.isArray(questions)) {
    const answer = (text: string) => {
      let values: Record<string, unknown>;
      try { values = object(JSON.parse(text)); } catch { if (questions.length !== 1) throw new Error("structured_answers_required"); const option = questions[0].options?.[Number(text.trim()) - 1]; values = { [questions[0].id ?? questions[0].question]: option?.label ?? text }; }
      if (call.name === "AskUserQuestion") return { behavior: "allow", updatedInput: { ...p.input, answers: values } };
      return { answers: Object.fromEntries(questions.map((q: any) => {
        const value = values[q.id ?? q.question]; if (value === undefined) throw new Error("question_answer_missing");
        return [q.id, { answers: Array.isArray(value) ? value : [String(value)] }];
      })) };
    };
    const choices = questions.length === 1 ? (questions[0].options ?? []).map((o: any) => ({ label: o.label, result: answer(o.label) })) : [];
    return { text: questionText, choices, answer };
  }
  if (["elicitation/create", "mcpServer/elicitation/request"].includes(call.name)) {
    const schema = object(p.requestedSchema), properties = object(schema.properties);
    const fields = Object.keys(properties);
    return { text: `${questionText}${fields.length > 1 ? `\n请填写 JSON：${fields.join("、")}` : ""}`, choices: [], answer: (text) => {
      let content: unknown; try { content = JSON.parse(text); } catch { if (fields.length !== 1) throw new Error("structured_answers_required"); content = { [fields[0]!]: text }; }
      if (fields.length === 1 && (typeof content !== "object" || content === null)) content = { [fields[0]!]: content };
      return { action: "accept", content };
    } };
  }
  return { text: `${questionText}\n请使用 /answer 后跟原生响应 JSON。`, choices: [], answer: (text) => JSON.parse(text) };
}
