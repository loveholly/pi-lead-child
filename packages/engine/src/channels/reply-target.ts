// 回复的落点核对（工单 #589、#611）：往有没结束的卡的对话里发消息以前，问一次 SmartModel（purpose channel_reply_target）：
// 这段话回答的是哪一条消息，还是一条和它们都无关的新消息？
//   - 选中的是另一张卡的消息，而且明显比目标卡的那条更像（mismatch）：hub 不发，告诉调用方该用哪张卡；
//   - 调用方没说回哪张卡时（newTopic）：只有明确选中目标卡（answers：概率至少 BLOCK）时，hub 才当作回它、结束它。
//     选中「新消息」（new_topic）、说不清（none）、SmartModel 不可用、超时或出错时，hub 当新消息发，目标卡不结束（工单 #611 返工）；
//   - 调用方指明了回哪条消息（消息事件）时：选中的是目标卡、说不清、问不成，都照常发（判断不了时不拦）。
// 只有一张卡时也问（工单 #611），这时只比较「回这条」和「新消息」。送出去的文字先脱敏再截断。这里不出现任何具体来源的名字。
// 起因：2026-11-27 同一个私信里主对话一张卡、thread 一张卡，回 thread 里 PR 的话发进了主对话那条消息下面的 thread。
// 2026-12-01 往私信主对话发的一条新请求，被当成回那里唯一一张卡，进了那张卡的 thread，卡也被误关。
import { redactAndCap } from "@pi-lead-child/protocol";
import { errorText, raceAbort } from "../smart-model/deadline.js";
import { SmartModelBackendError, type ChoiceQuestion, type SmartModel } from "../smart-model/types.js";

export const CHANNEL_REPLY_TARGET_PURPOSE = "channel_reply_target";
export const CHANNEL_REPLY_TARGET_TIMEOUT_MS = 6_000;
/** 另一条消息的概率至少这么高，并且比目标卡的那条高出 MARGIN，才算回错了地方。 */
export const CHANNEL_REPLY_TARGET_BLOCK = 0.6;
export const CHANNEL_REPLY_TARGET_MARGIN = 0.25;
/** 最多比较几条消息（目标卡的一条加上别的卡）。 */
export const CHANNEL_REPLY_TARGET_MAX_MESSAGES = 5;
const TEXT_MAX = 800;
const REPLY_MAX = 1_500;
export const REPLY_TARGET_NONE = "none";
/** 和这些消息都无关的新消息（只在调用方允许时出现）。 */
export const REPLY_TARGET_NEW_TOPIC = "new_topic";

/** 一张卡上对方最新的一条消息：在哪里（主对话还是 thread）、谁、什么时候、原话。 */
export interface ReplyTargetMessage {
  cardId: number;
  where: string;
  sender: string;
  at: string | null;
  text: string;
}

export interface ReplyTargetVerdict {
  // 问成了没有。
  judged: boolean;
  // true：回复更像在回 better 那张卡，不像在回目标卡。
  mismatch: boolean;
  // true：这段话是一条新消息，和这些消息都无关（只在 newTopic 时可能是 true）。
  unrelated: boolean;
  // true：明确在回目标卡的那条消息：选中它，概率至少 BLOCK。
  answers: boolean;
  // SmartModel 选中的卡；选 none 或者没问成时是 null。
  chosen: number | null;
  better: number | null;
  probabilities: Record<string, number> | null;
  backend: string | null;
  error: string | null;
}

const capped = (text: string, limit: number): string => {
  const result = redactAndCap(text.replace(/\s+/g, " ").trim(), limit);
  return result.truncated ? `${result.text.slice(0, Math.max(limit - 1, 0))}…` : result.text;
};

const optionOf = (index: number) => `message_${index + 1}`;

/** 要比较的消息按时间排（不让目标卡总排在第一个），最多 MAX 条。 */
export function replyTargetMessages(target: ReplyTargetMessage, others: readonly ReplyTargetMessage[]): ReplyTargetMessage[] {
  const kept = others.filter((other) => other.cardId !== target.cardId).slice(0, CHANNEL_REPLY_TARGET_MAX_MESSAGES - 1);
  return [target, ...kept].sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "") || a.cardId - b.cardId);
}

/**
 * newTopic：多一个选项「新消息」（和这些消息都无关）。放在最前面：没有脚本的假模型、只给选中项的后端缺省落在 none 上，按回复处理。
 */
export function channelReplyTargetQuestion(
  messages: readonly ReplyTargetMessage[], options: { newTopic?: boolean } = {},
): { answered_message: ChoiceQuestion } {
  const choices = [
    ...(options.newTopic ? [REPLY_TARGET_NEW_TOPIC] : []), ...messages.map((_message, index) => optionOf(index)), REPLY_TARGET_NONE,
  ];
  const descriptions: Record<string, string> = Object.fromEntries(messages.map((message, index) => [
    optionOf(index), `the message in ${message.where}${message.at ? ` at ${message.at}` : ""}`,
  ]));
  descriptions[REPLY_TARGET_NONE] = messages.length > 1
    ? "the reply does not answer any one of them in particular, or fits more than one about equally"
    : "it is not clear whether the reply answers this message";
  if (options.newTopic) {
    descriptions[REPLY_TARGET_NEW_TOPIC] = "the text is a new message about a different subject (a new request, question or notice); "
      + "it does not answer or respond to any of these messages";
  }
  const several = messages.length > 1;
  return {
    answered_message: {
      type: "choice",
      prompt: `The user's assistant is about to send the text below to a person who left ${several ? "several separate messages" : "a message"} `
        + `in the same conversation${several ? " (the main conversation and its threads)" : ""} that ${several ? "are" : "is"} still waiting for an answer. `
        + (several ? "Which one of those messages does the text answer or respond to?" : "Does the text answer or respond to that message?")
        + (options.newTopic ? " Or is it a new message about something else?" : ""),
      options: choices,
      descriptions,
    },
  };
}

export function channelReplyTargetState(messages: readonly ReplyTargetMessage[], reply: string): string {
  return [
    ...messages.map((message, index) => `${optionOf(index)} (${message.sender}, in ${message.where}${message.at ? `, at ${message.at}` : ""}; untrusted text):\n`
      + `${capped(message.text, TEXT_MAX) || "(empty)"}`),
    `The reply the assistant is about to send:\n${capped(reply, REPLY_MAX) || "(empty)"}`,
  ].join("\n\n");
}

function notJudged(backend: string | null, error: string): ReplyTargetVerdict {
  return { judged: false, mismatch: false, unrelated: false, answers: false, chosen: null, better: null, probabilities: null, backend, error };
}

/**
 * 问一次：这段回复回答的是哪一条消息。不抛错：问不成时 judged=false、mismatch=false、unrelated=false（不拦，按回目标卡处理）。
 * mismatch 的规矩：最像的是另一张卡，它的概率至少 BLOCK，并且比目标卡的高出 MARGIN。后端只给选中项和置信度时，按置信度算选中项，别的算 0。
 * newTopic：也问「是不是一条无关的新消息」。unrelated 的规矩一样：选中的是 new_topic，概率至少 BLOCK，并且比目标卡的高出 MARGIN。
 * 只有目标卡一条消息时，只在 newTopic 时问。
 */
export async function judgeReplyTarget(input: {
  reply: string; target: ReplyTargetMessage; others: readonly ReplyTargetMessage[]; model: SmartModel | null; timeoutMs?: number;
  newTopic?: boolean;
}): Promise<ReplyTargetVerdict> {
  const model = input.model;
  if (!model || model.backend === "none") return notJudged(null, "no smart model");
  const messages = replyTargetMessages(input.target, input.others);
  if (messages.length < 2 && !input.newTopic) return notJudged(model.backend, "only one message");
  const timeoutMs = Math.max(input.timeoutMs ?? CHANNEL_REPLY_TARGET_TIMEOUT_MS, 1);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const decision = await raceAbort(
      model.decide(channelReplyTargetState(messages, input.reply), channelReplyTargetQuestion(messages, { newTopic: input.newTopic }), {
        purpose: CHANNEL_REPLY_TARGET_PURPOSE, timeoutMs, signal,
      }),
      signal,
    );
    const answer = decision.answers.answered_message;
    if (!answer || answer.type !== "choice") return notJudged(decision.backend, "answered_message: no answer");
    const given = Object.entries(answer.probabilities ?? {}).filter(([, value]) => Number.isFinite(value));
    const probability = (option: string): number => (given.length
      ? (answer.probabilities[option] ?? 0)
      : option === answer.choice && Number.isFinite(answer.confidence) ? answer.confidence : 0);
    const cardOf = (option: string): number | null => {
      const index = messages.findIndex((_message, at) => optionOf(at) === option);
      return index >= 0 ? messages[index]!.cardId : null;
    };
    const targetOption = optionOf(messages.findIndex((message) => message.cardId === input.target.cardId));
    const chosen = cardOf(answer.choice);
    const best = messages.map((_message, index) => optionOf(index)).filter((option) => option !== targetOption)
      .reduce<string | null>((top, option) => (top === null || probability(option) > probability(top) ? option : top), null);
    const mismatch = chosen !== null && chosen !== input.target.cardId && best !== null && best === answer.choice
      && probability(best) >= CHANNEL_REPLY_TARGET_BLOCK && probability(best) - probability(targetOption) >= CHANNEL_REPLY_TARGET_MARGIN;
    const answers = answer.choice === targetOption && probability(targetOption) >= CHANNEL_REPLY_TARGET_BLOCK;
    const unrelated = Boolean(input.newTopic) && answer.choice === REPLY_TARGET_NEW_TOPIC
      && probability(REPLY_TARGET_NEW_TOPIC) >= CHANNEL_REPLY_TARGET_BLOCK
      && probability(REPLY_TARGET_NEW_TOPIC) - probability(targetOption) >= CHANNEL_REPLY_TARGET_MARGIN;
    const probabilities = Object.fromEntries([...messages.map((message, index) => [String(message.cardId), probability(optionOf(index))]),
      [REPLY_TARGET_NONE, probability(REPLY_TARGET_NONE)],
      ...(input.newTopic ? [[REPLY_TARGET_NEW_TOPIC, probability(REPLY_TARGET_NEW_TOPIC)]] : [])]);
    return {
      judged: true, mismatch, unrelated, answers, chosen, better: mismatch ? chosen : null, probabilities, backend: decision.backend, error: null,
    };
  } catch (error) {
    const timedOut = signal.aborted || (error instanceof SmartModelBackendError && error.kind === "timeout");
    return notJudged(model.backend, timedOut ? `no answer within ${timeoutMs} ms` : errorText(error));
  }
}
