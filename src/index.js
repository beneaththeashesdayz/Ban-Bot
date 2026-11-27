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
import { getBan, setBan, deleteBan } from "./store.js";
import { createForumPost, fetchTranscript, formatTranscript, transcriptSnippet } from "./forum.js";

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

function makeVars(o) {
  return {
    type: o.type,
    member: `<@${o.user.id}> (${o.user.username})`,
    member_id: o.user.id,
    reason: o.reason,
    banned_by: `<@${o.bannedById}>`,
    ban_date: ts(o.bannedAt),
    unban_reason: o.unbanReason ?? "N/A",
    unbanned_by: o.unbannedById ? `<@${o.unbannedById}>` : "N/A",
    unban_date: o.unbannedAt ? ts(o.unbannedAt) : "N/A",
    appeal_log: o.appealLog,
  };
}

/* ---------- /dban ---------- */
async function handleDban(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild } = i;
  const target = i.options.getMember("member");
  const reason = i.options.getString("reason", true);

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
    const vars = makeVars({
      type: "Ban",
      user: target.user,
      reason,
      bannedById: i.user.id,
      bannedAt,
      unbanReason: "N/A (not unbanned yet)",
      appealLog: "N/A (ban just issued - see the appeal channel)",
    });
    const thread = await createForumPost(client, vars, `Ban - ${target.user.username} (${target.id})`, null);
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
  try {
    const vars = makeVars({
      type: "Unban",
      user: target.user,
      reason: record?.reason ?? "Unknown (no record found)",
      bannedById: record?.bannedById ?? i.user.id,
      bannedAt: record?.bannedAt ?? unbannedAt,
      unbanReason: reason,
      unbannedById: i.user.id,
      unbannedAt,
      appealLog: transcriptSnippet(transcript),
    });
    const thread = await createForumPost(client, vars, `Unban - ${target.user.username} (${target.id})`, transcript);
    forumLine = `\nForum post: ${linkTo(guild, thread.id)}`;
  } catch (err) {
    console.error("Forum post failed:", err);
    forumLine = `\n⚠️ Roles restored, but the forum post failed: ${err.message}`;
  }

  deleteBan(target.id);
  const note = !record
    ? "\n⚠️ No saved role record was found, so I only removed @Banned."
    : missing > 0
      ? `\n⚠️ ${missing} previous role(s) couldn't be restored (deleted or above my role).`
      : "";
  await i.editReply(`✅ <@${target.id}> has been unbanned and their roles restored.${forumLine}${note}`);
}

/* ---------- /permaban ---------- */
async function handlePermaban(i) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const { guild } = i;
  const user = i.options.getUser("member", true);
  const reason = i.options.getString("reason", true);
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
    const vars = makeVars({
      type: "Permanent Ban",
      user,
      reason,
      bannedById: i.user.id,
      bannedAt,
      unbanReason: "N/A (permanent ban)",
      appealLog: record ? transcriptSnippet(transcript) : "N/A",
    });
    const thread = await createForumPost(client, vars, `Permaban - ${user.username} (${user.id})`, transcript || null);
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
