import { AttachmentBuilder, ChannelType } from "discord.js";
import { IDS } from "./config.js";

/* ---------- Template filling ----------
 * Supports two styles in the template thread's first post:
 *  1) Placeholders:  {{reason}}  {{member}}  {{unban_reason}} ...
 *  2) Labelled lines: "Reason:", "Unbanned By:", "Unban Reason:" ...
 */
const FIELDS = {
  type: ["type", "action", "ban type"],
  member: ["member", "user", "player", "username", "discord member", "banned user"],
  member_id: ["member id", "user id", "discord id"],
  reason: ["reason", "ban reason", "reason for ban"],
  banned_by: ["banned by", "moderator", "staff", "staff member", "issued by"],
  ban_date: ["date", "ban date", "date banned", "banned on"],
  unban_reason: ["unban reason", "reason for unban", "unbanned reason"],
  unbanned_by: ["unbanned by", "unban moderator", "unbanned by staff"],
  unban_date: ["unban date", "date unbanned", "unbanned on"],
  appeal_log: ["appeal", "appeal log", "appeal chat", "chat log", "appeal transcript", "conversation", "channel messages"],
};

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9 _]/g, " ").replace(/[_\s]+/g, " ").trim();
const ALIAS = new Map();
for (const [key, aliases] of Object.entries(FIELDS)) {
  ALIAS.set(norm(key), key);
  aliases.forEach((a) => ALIAS.set(norm(a), key));
}

const TOKEN = /\{\{\s*([^{}]+?)\s*\}\}|\{\s*([^{}]+?)\s*\}/g;

function fillText(text, vars) {
  let replaced = false;
  let out = text.replace(TOKEN, (m, a, b) => {
    const key = ALIAS.get(norm(a ?? b));
    if (!key) return m;
    replaced = true;
    return vars[key];
  });
  if (replaced) return { text: out, matched: true };

  let matched = false;
  out = text
    .split("\n")
    .map((line) => {
      const idx = line.indexOf(":");
      if (idx < 1 || idx > 40) return line;
      const key = ALIAS.get(norm(line.slice(0, idx)));
      if (!key) return line;
      matched = true;
      const lead = line.slice(idx + 1).match(/^[\s*_]*/)[0];
      return line.slice(0, idx + 1) + (lead.includes(" ") ? lead : lead + " ") + vars[key];
    })
    .join("\n");
  return { text: out, matched };
}

function fillEmbed(embed, vars) {
  let matched = false;
  const e = { ...embed };
  for (const f of ["title", "description"]) {
    if (e[f]) {
      const r = fillText(e[f], vars);
      e[f] = r.text;
      matched ||= r.matched;
    }
  }
  if (e.description) e.description = e.description.slice(0, 4096);
  if (e.fields) {
    e.fields = e.fields.map((f) => {
      const r = fillText(f.value, vars);
      let value = r.text;
      matched ||= r.matched;
      if (!r.matched) {
        const key = ALIAS.get(norm(f.name));
        if (key) {
          value = vars[key];
          matched = true;
        }
      }
      return { ...f, name: fillText(f.name, vars).text.slice(0, 256), value: value.slice(0, 1024) || "\u200b" };
    });
  }
  return { embed: e, matched };
}

function fallbackBlock(v) {
  return [
    `**Type:** ${v.type}`,
    `**Member:** ${v.member}`,
    `**Member ID:** ${v.member_id}`,
    `**Reason:** ${v.reason}`,
    `**Banned By:** ${v.banned_by}`,
    `**Ban Date:** ${v.ban_date}`,
    `**Unban Reason:** ${v.unban_reason}`,
    `**Unbanned By:** ${v.unbanned_by}`,
    `**Unban Date:** ${v.unban_date}`,
    `**Appeal Chat:** ${v.appeal_log}`,
  ].join("\n");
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
  const body = safe.length > max ? safe.slice(0, max) + "\n... (full transcript attached)" : safe;
  return "\n```\n" + body + "\n```";
}

/* ---------- Create the forum post ---------- */
export async function createForumPost(client, vars, title, transcript) {
  const forum = await client.channels.fetch(IDS.forum);
  if (!forum || forum.type !== ChannelType.GuildForum) {
    throw new Error("The configured forum channel is not a forum channel.");
  }

  let content = "";
  let embeds = [];
  let matched = false;
  let tagIds = [];

  try {
    const tpl = await client.channels.fetch(IDS.templateThread);
    const starter = await tpl.fetchStarterMessage();
    if (starter) {
      const r = fillText(starter.content ?? "", vars);
      content = r.text;
      matched ||= r.matched;
      for (const emb of starter.embeds) {
        const er = fillEmbed(emb.toJSON(), vars);
        embeds.push(er.embed);
        matched ||= er.matched;
      }
    }
    tagIds = (tpl.appliedTags ?? []).filter((id) => forum.availableTags.some((t) => t.id === id));
  } catch (err) {
    console.warn("Could not read template thread, using default layout:", err.message);
  }

  if (!matched) content = (content ? content + "\n\n" : "") + fallbackBlock(vars);
  if (forum.requireTag && !tagIds.length && forum.availableTags.length) tagIds = [forum.availableTags[0].id];

  const [first = "", ...rest] = chunk(content);
  const files = transcript ? [new AttachmentBuilder(Buffer.from(transcript, "utf8"), { name: "appeal-transcript.txt" })] : [];

  const thread = await forum.threads.create({
    name: title.slice(0, 100),
    appliedTags: tagIds,
    message: {
      content: first || undefined,
      embeds: embeds.slice(0, 10),
      files,
      allowedMentions: { parse: [] },
    },
  });

  for (const c of rest) await thread.send({ content: c, allowedMentions: { parse: [] } });
  return thread;
}
