import { attentionMentionsFromText } from "@t3tools/contracts";

export function founderMentions(message: {
  readonly role: string;
  readonly text: string;
  readonly humanNote?: boolean | undefined;
}) {
  // Incoming messages and agent digests relay text; only replies and human notes can ping.
  return message.role === "assistant" || message.humanNote === true
    ? (attentionMentionsFromText(message.text) ?? [])
    : [];
}
