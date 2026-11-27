# Discord Ban Bot

Commands: `/dban`, `/dunban`, `/permaban`, `/dbansetup` (one-time).

## 1. Discord Developer Portal
1. Create an application > Bot > copy the **token**.
2. Under **Privileged Gateway Intents** enable **Server Members Intent** and **Message Content Intent**.
3. Invite with scopes `bot` + `applications.commands` and permissions: Manage Roles, Manage Channels, Ban Members, View Channels, Send Messages, Read Message History, Manage Messages, Send Messages in Threads / Create Posts, Attach Files.
4. In Server Settings > Roles, drag the bot's role **above** @Banned and every role it needs to remove/restore.

## 2. GitHub
Push this folder to a repo (`.env` and `data/` are git-ignored).

## 3. Railway
1. New Project > Deploy from GitHub repo.
2. **Variables:** `DISCORD_TOKEN`, `GUILD_ID`, `DATA_DIR=/data`
3. **Volume:** add a Volume mounted at `/data` (otherwise saved roles are wiped on every redeploy!).
4. Start command is `npm start` (auto-detected).

## 4. First run
Run `/dbansetup` once. It denies View Channel for @Banned on every channel and allows it only on the appeal channel.
Keep the appeal channel hidden from @everyone so only staff and banned members can see it.

## Forum posts
Posts follow **Template 1: Player Infraction Log** and are tagged `Temp-Ban` (/dban), `Unban` (/dunban) or `Perm-Ban` (/permaban). The tag names must exist in the forum. The full appeal transcript is attached to unban/permaban posts. `/dban` and `/permaban` take an optional `steam_id`.

## Appeal channel purge
After `/dunban` succeeds and the forum post is saved, the bot deletes all non-pinned messages in the appeal channel. It skips the purge if the forum post failed or if other members are still dbanned. The bot needs **Manage Messages** in that channel.

## Notes
- The IDs are defaults in `src/config.js`; override with env vars `BANNED_ROLE_ID`, `APPEAL_CHANNEL_ID`, `FORUM_CHANNEL_ID`, `TEMPLATE_THREAD_ID`.
- The transcript is everything posted in the appeal channel after the ban message, so it assumes one appeal at a time.
- Managed roles (e.g. Server Booster) and roles above the bot can't be removed; the bot tells you if that happens.
