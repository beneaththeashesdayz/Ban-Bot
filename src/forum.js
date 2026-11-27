import { AttachmentBuilder, ChannelType } from "discord.js";
import { IDS } from "./config.js";

const ts = (ms) => `<t:${Math.floor(ms / 1000)}:F>`;

/* ---------- Template 1: Player Infraction Log ---------- */
export function buildInfractionLog(o) {
  const lines = [
    "**Player Information:**",
    `- In-Game Name: ${o.displayName ?? "N/A"}`,
    `- Discord Name: ${o.user.username} (<@${o.user.id}>)`,
    `- Steam ID: ${o.steamId || "Not provided"}`,
    "",
    "**Violation Details:**",
    `- Rule Broken: ${o.reason.slice(0, 150)}`,
    `- Date & Time: ${ts(o.bannedAt)}`,
    "- Location: Discord",
    `- Description: ${o.reason}`,
    "",
    "**Action Taken:**",
    `- Punishment: ${o.punishment}`,
    `- Issued By: <@${o.issuedById}>`,
    "- Offense Number: N/A",
  ];
  if (o.unbannedById) {
    lines.push(
      `- Unbanned By: <@${o.unbannedById}>`,
      `- Unban Reason: ${o.unbanReason}`,
      `- Unban Date & Time: ${ts(o.unbannedAt)}`
    );
  }
  lines.push(
    "",
    "**Evidence:**",
    `- Appeal Chat (Discord): ${o.appealLog}`,
    "- Server Logs: N/A",
    "",
    "**Additional Notes:**",
    o.notes ?? "N/A",
    "",
    `**Status:** ${o.status}`
  );
  return lines.join("\n");
}

function chunk(text, size = 1900) {
  const out = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size / 2) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest.trim()) out.push(rest);
  return out;
}

/* ---------- Appeal-channel transcript ---------- */
export async function fetchTranscript(channel, afterMessageId) {
  if (!afterMessageId) return [];
  const msgs = [];
  let after = afterMessageId;
  while (msgs.length < 1000) {
    const batch = await channel.messages.fetch({ after, limit: 100 });
    if (!batch.size) break;
    const sorted = [...batch.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    msgs.push(...sorted);
    after = sorted[sorted.length - 1].id;
    if (batch.size < 100) break;
  }
  return msgs;
}

export function formatTranscript(msgs) {
  return msgs
    .map((m) => {
      const t = m.createdAt.toISOString().replace("T", " ").slice(0, 16);
      const att = [...m.attachments.values()].map((a) => a.url).join(" ");
      const body = [m.cleanContent, att].filter(Boolean).join(" ") || "(embed / no text)";
      return `[${t} UTC] ${m.member?.displayName ?? m.author.username}: ${body}`;
    })
    .join("\n");
}

export function transcriptSnippet(transcript, max = 700) {
  if (!transcript) return "No messages were sent in the appeal channel.";
  const safe = transcript.replace(/```/g, "'''");
  const body = safe.length > max ? safe.slice(0, max) + "\n... (full transcript attached)" : safe + "\n(full transcript attached)";
  return "\n```\n" + body + "\n```";
}

/* ---------- Purge the appeal channel (skips pinned messages) ---------- */
export async function purgeChannel(channel) {
  let deleted = 0;
  const cutoff = Date.now() - 13.5 * 24 * 60 * 60 * 1000; // bulkDelete only works on < 14 day old messages
  for (;;) {
    const batch = await channel.messages.fetch({ limit: 100 });
    const msgs = [...batch.values()].filter((m) => !m.pinned);
    if (!msgs.length) break;
    let progress = 0;
    const young = msgs.filter((m) => m.createdTimestamp > cutoff);
    const old = msgs.filter((m) => m.createdTimestamp <= cutoff);
    if (young.length > 1) progress += (await channel.bulkDelete(young, true)).size;
    else if (young.length === 1) {
      await young[0].delete().then(() => progress++).catch(() => {});
    }
    for (const m of old) await m.delete().then(() => progress++).catch(() => {});
    deleted += progress;
    if (!progress) break;
  }
  return deleted;
}

/* ---------- Create the forum post ---------- */
export async function createForumPost(client, { title, tag, content, transcript }) {
  const forum = await client.channels.fetch(IDS.forum);
  if (!forum || forum.type !== ChannelType.GuildForum) {
    throw new Error("The configured forum channel is not a forum channel.");
  }

  const found = forum.availableTags.find((t) => t.name.toLowerCase() === tag.toLowerCase());
  let appliedTags = found ? [found.id] : [];
  if (!appliedTags.length && forum.requireTag && forum.availableTags.length) appliedTags = [forum.availableTags[0].id];

  const [first, ...rest] = chunk(content);
  const files = transcript ? [new AttachmentBuilder(Buffer.from(transcript, "utf8"), { name: "appeal-transcript.txt" })] : [];

  const thread = await forum.threads.create({
    name: title.slice(0, 100),
    appliedTags,
    message: { content: first, files, allowedMentions: { parse: [] } },
  });
  for (const c of rest) await thread.send({ content: c, allowedMentions: { parse: [] } });
  return thread;
}
