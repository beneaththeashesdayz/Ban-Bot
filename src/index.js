import "dotenv/config";
import {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  MessageFlags,
  Events,
} from "discord.js";
import { IDS } from "./config.js";
import { getBan, setBan, deleteBan, listBans } from "./store.js";
import { createForumPost, buildInfractionLog, purgeChannel, fetchTranscript, formatTranscript, transcriptSnippet } from "./forum.js";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers, // privileged
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // privileged - needed to read the appeal chat
  ],
});

/* ---------- Commands ---------- */
const commands = [
  new SlashCommandBuilder()
    .setName("dban")
    .setDescription("Strip roles and restrict a member to the appeal channel")
    .addUserOption((o) => o.setName("member").setDescription("Member to dban").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for the ban").setRequired(true).setMaxLength(1000))
    .addStringOption((o) => o.setName("steam_id").setDescription("Steam64 ID (optional)").setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName("dunban")
    .setDescription("Restore a dbanned member's previous roles")
    .addUserOption((o) => o.setName("member").setDescription("Member to unban").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for the unban").setRequired(true).setMaxLength(1000))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName("permaban")
    .setDescription("Permanently ban a member from the server")
    .addUserOption((o) => o.setName("member").setDescription("Member to permaban").setRequired(true))
    .addStringOption((o) => o.setName("reason").setDescription("Reason for the ban").setRequired(true).setMaxLength(1000))
    .addStringOption((o) => o.setName("steam_id").setDescription("Steam64 ID (optional)").setRequired(false))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName("dbansetup")
    .setDescription("One-time setup: hide every channel from @Banned except the appeal channel")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .setDMPermission(false),
];

/* ---------- Helpers ---------- */
const ts = (ms) => `<t:${Math.floor(ms / 1000)}:F>`;
const linkTo = (guild, id) => `https://discord.com/channels/${guild.id}/${id}`;

function checkHierarchy(i, target) {
  const { guild } = i;
  if (target.id === guild.ownerId) return "You can't do that to the server owner.";
  if (i.user.id !== guild.ownerId && target.roles.highest.position >= i.member.roles.highest.position)
    return "That member's highest role is equal to or above yours.";
  if (!target.manageable) return "My role is below that member's highest role. Move my role higher in Server Settings > Roles.";
  return null;
}

/* ---------- /dban ---------- */
async function handleDban(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild } = i;
  const target = i.options.getMember("member");
  const reason = i.options.getString("reason", true);
  const steamId = i.options.getString("steam_id");

  if (!target) return i.editReply("That user isn't in this server.");
  if (target.user.bot) return i.editReply("I won't dban a bot.");
  if (target.id === i.user.id) return i.editReply("You can't dban yourself.");
  const problem = checkHierarchy(i, target);
  if (problem) return i.editReply(problem);
  if (getBan(target.id) || target.roles.cache.has(IDS.bannedRole)) return i.editReply("That member is already dbanned.");

  const bannedRole = await guild.roles.fetch(IDS.bannedRole);
  if (!bannedRole) return i.editReply("I can't find the @Banned role. Check BANNED_ROLE_ID.");
  if (!bannedRole.editable) return i.editReply("My highest role must be above the @Banned role.");
  const appealChannel = await guild.channels.fetch(IDS.appealChannel);
  if (!appealChannel) return i.editReply("I can't find the appeal channel.");

  const current = target.roles.cache.filter((r) => r.id !== guild.id);
  const restorable = current.filter((r) => !r.managed && r.editable);
  const stuck = current.filter((r) => r.managed || !r.editable); // boosters/integration roles etc.
  const bannedAt = Date.now();

  // Save BEFORE touching roles so nothing is lost if a later step fails.
  setBan(target.id, {
    roles: [...restorable.keys()],
    reason,
    bannedById: i.user.id,
    bannedAt,
    steamId,
    appealMessageId: null,
    forumThreadId: null,
  });

  try {
    await target.roles.set([IDS.bannedRole, ...stuck.keys()], `dban by ${i.user.username}: ${reason}`.slice(0, 500));
  } catch (err) {
    deleteBan(target.id);
    throw err;
  }

  const embed = new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle("You have been banned")
    .addFields(
      { name: "Reason", value: reason.slice(0, 1024) },
      { name: "Banned by", value: `<@${i.user.id}>` }
    )
    .setDescription(
      "You can **appeal this ban right here in this chat**. A staff member will respond as soon as they can. " +
        "Please be honest and respectful in your appeal."
    )
    .setTimestamp(bannedAt);

  const appealMsg = await appealChannel.send({
    content: `<@${target.id}>`,
    embeds: [embed],
    allowedMentions: { users: [target.id] },
  });

  const record = getBan(target.id);
  record.appealMessageId = appealMsg.id;

  let forumLine = "";
  try {
    const content = buildInfractionLog({
      user: target.user,
      displayName: target.displayName,
      steamId,
      reason,
      bannedAt,
      punishment: "Temp Ban (dban - pending appeal)",
      issuedById: i.user.id,
      appealLog: "N/A (ban just issued - see the appeal channel)",
      status: "Under Appeal",
    });
    const thread = await createForumPost(client, { title: `Temp-Ban | ${target.user.username}`, tag: "Temp-Ban", content });
    record.forumThreadId = thread.id;
    forumLine = `\nForum post: ${linkTo(guild, thread.id)}`;
  } catch (err) {
    console.error("Forum post failed:", err);
    forumLine = `\n⚠️ Ban applied, but the forum post failed: ${err.message}`;
  }
  setBan(target.id, record);

  const note = stuck.size ? `\n⚠️ I couldn't remove ${stuck.size} role(s) (managed or above me): ${stuck.map((r) => r.name).join(", ")}` : "";
  await i.editReply(`✅ <@${target.id}> has been dbanned. Appeal message: ${linkTo(guild, appealChannel.id)}/${appealMsg.id}${forumLine}${note}`);
}

/* ---------- /dunban ---------- */
async function handleDunban(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild } = i;
  const target = i.options.getMember("member");
  const reason = i.options.getString("reason", true);

  if (!target) return i.editReply("That user isn't in this server.");
  const record = getBan(target.id);
  const hasRole = target.roles.cache.has(IDS.bannedRole);
  if (!record && !hasRole) return i.editReply("That member isn't dbanned.");
  const problem = checkHierarchy(i, target);
  if (problem) return i.editReply(problem);

  const keep = target.roles.cache.filter((r) => r.id !== guild.id && r.id !== IDS.bannedRole);
  const restoreIds = (record?.roles ?? []).filter((id) => {
    const r = guild.roles.cache.get(id);
    return r && !r.managed && r.editable;
  });
  const missing = (record?.roles ?? []).length - restoreIds.length;
  const finalRoles = [...new Set([...keep.keys(), ...restoreIds])];

  await target.roles.set(finalRoles, `dunban by ${i.user.username}: ${reason}`.slice(0, 500));

  // What was written in the appeal channel since the ban
  let transcript = "";
  try {
    const appealChannel = await guild.channels.fetch(IDS.appealChannel);
    transcript = formatTranscript(await fetchTranscript(appealChannel, record?.appealMessageId));
  } catch (err) {
    console.warn("Transcript failed:", err.message);
  }

  const unbannedAt = Date.now();
  let forumLine = "";
  let forumOk = false;
  try {
    const content = buildInfractionLog({
      user: target.user,
      displayName: target.displayName,
      steamId: record?.steamId,
      reason: record?.reason ?? "Unknown (no record found)",
      bannedAt: record?.bannedAt ?? unbannedAt,
      punishment: "Unban (previously Temp Ban)",
      issuedById: record?.bannedById ?? i.user.id,
      unbannedById: i.user.id,
      unbanReason: reason,
      unbannedAt,
      appealLog: transcriptSnippet(transcript),
      status: "Resolved",
    });
    const thread = await createForumPost(client, {
      title: `Unban | ${target.user.username}`,
      tag: "Unban",
      content,
      transcript: transcript || null,
    });
    forumOk = true;
    forumLine = `\nForum post: ${linkTo(guild, thread.id)}`;
  } catch (err) {
    console.error("Forum post failed:", err);
    forumLine = `\n⚠️ Roles restored, but the forum post failed: ${err.message}`;
  }

  // Purge the appeal channel - only if the log was saved and nobody else is mid-appeal
  let purgeLine = "";
  const othersActive = listBans().filter((id) => id !== target.id).length;
  if (!forumOk) {
    purgeLine = "\n⚠️ Appeal channel NOT purged because the forum post failed (so the chat isn't lost).";
  } else if (othersActive) {
    purgeLine = `\n⚠️ Appeal channel NOT purged: ${othersActive} other member(s) are still dbanned.`;
  } else {
    try {
      const ch = await guild.channels.fetch(IDS.appealChannel);
      const n = await purgeChannel(ch);
      purgeLine = `\n🧹 Purged ${n} message(s) from the appeal channel (pinned messages kept).`;
    } catch (err) {
      console.error("Purge failed:", err);
      purgeLine = `\n⚠️ Couldn't purge the appeal channel: ${err.message} (needs Manage Messages).`;
    }
  }

  deleteBan(target.id);
  const note = !record
    ? "\n⚠️ No saved role record was found, so I only removed @Banned."
    : missing > 0
      ? `\n⚠️ ${missing} previous role(s) couldn't be restored (deleted or above my role).`
      : "";
  await i.editReply(`✅ <@${target.id}> has been unbanned and their roles restored.${forumLine}${purgeLine}${note}`);
}

/* ---------- /permaban ---------- */
async function handlePermaban(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild } = i;
  const user = i.options.getUser("member", true);
  const reason = i.options.getString("reason", true);
  const steamId = i.options.getString("steam_id") ?? getBan(user.id)?.steamId;
  const member = await guild.members.fetch(user.id).catch(() => null);

  if (user.id === i.user.id) return i.editReply("You can't permaban yourself.");
  if (user.id === client.user.id) return i.editReply("Nice try.");
  if (member) {
    const problem = checkHierarchy(i, member);
    if (problem) return i.editReply(problem);
    if (!member.bannable) return i.editReply("I can't ban that member.");
  }

  // Grab appeal chat first if they were dbanned before
  const record = getBan(user.id);
  let transcript = "";
  if (record?.appealMessageId) {
    try {
      const ch = await guild.channels.fetch(IDS.appealChannel);
      transcript = formatTranscript(await fetchTranscript(ch, record.appealMessageId));
    } catch {}
  }

  // DM them the reason (they can't see anything once banned)
  let dmOk = true;
  try {
    await user.send({
      embeds: [
        new EmbedBuilder()
          .setColor(0x8b0000)
          .setTitle(`You have been permanently banned from ${guild.name}`)
          .addFields({ name: "Reason", value: reason.slice(0, 1024) })
          .setTimestamp(),
      ],
    });
  } catch {
    dmOk = false;
  }

  const bannedAt = Date.now();
  await guild.members.ban(user, { reason: `Permaban by ${i.user.username}: ${reason}`.slice(0, 500) });
  deleteBan(user.id);

  let forumLine = "";
  try {
    const content = buildInfractionLog({
      user,
      displayName: member?.displayName ?? user.username,
      steamId,
      reason,
      bannedAt,
      punishment: "Perm Ban",
      issuedById: i.user.id,
      appealLog: record ? transcriptSnippet(transcript) : "N/A",
      status: "Resolved",
    });
    const thread = await createForumPost(client, {
      title: `Perm-Ban | ${user.username}`,
      tag: "Perm-Ban",
      content,
      transcript: transcript || null,
    });
    forumLine = `\nForum post: ${linkTo(guild, thread.id)}`;
  } catch (err) {
    console.error("Forum post failed:", err);
    forumLine = `\n⚠️ Banned, but the forum post failed: ${err.message}`;
  }

  await i.editReply(`🔨 **${user.username}** has been permanently banned.${dmOk ? "" : "\n(Couldn't DM them - DMs closed.)"}${forumLine}`);
}

/* ---------- /dbansetup ---------- */
async function handleSetup(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild } = i;
  const role = await guild.roles.fetch(IDS.bannedRole);
  if (!role) return i.editReply("@Banned role not found.");

  let ok = 0;
  const failed = [];
  for (const ch of (await guild.channels.fetch()).values()) {
    if (!ch || ch.isThread() || !ch.permissionOverwrites) continue;
    try {
      if (ch.id === IDS.appealChannel) {
        await ch.permissionOverwrites.edit(role, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true,
          AttachFiles: true,
          EmbedLinks: true,
        });
      } else {
        await ch.permissionOverwrites.edit(role, { ViewChannel: false });
      }
      ok++;
    } catch {
      failed.push(ch.name);
    }
  }
  await i.editReply(
    `✅ Updated ${ok} channels.` + (failed.length ? `\n⚠️ Couldn't edit: ${failed.join(", ")} (give me Manage Channels there).` : "")
  );
}

/* ---------- Wiring ---------- */
client.once(Events.ClientReady, async (c) => {
  const guild = await c.guilds.fetch(process.env.GUILD_ID);
  await guild.commands.set(commands.map((x) => x.toJSON()));
  console.log(`Logged in as ${c.user.tag}; commands registered in ${guild.name}`);
});

// If a dbanned member leaves and rejoins, put @Banned straight back on them.
client.on(Events.GuildMemberAdd, async (member) => {
  if (getBan(member.id)) {
    await member.roles.add(IDS.bannedRole, "Rejoined while dbanned").catch(console.error);
  }
});

client.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand()) return;
  const handlers = { dban: handleDban, dunban: handleDunban, permaban: handlePermaban, dbansetup: handleSetup };
  const fn = handlers[i.commandName];
  if (!fn) return;
  try {
    await fn(i);
  } catch (err) {
    console.error(err);
    const msg = `❌ Something went wrong: ${err.message}`;
    if (i.deferred || i.replied) await i.editReply(msg).catch(() => {});
    else await i.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
});

client.login(process.env.DISCORD_TOKEN);
