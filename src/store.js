import fs from "node:fs";
import path from "node:path";

const dir = process.env.DATA_DIR || "./data";
const file = path.join(dir, "bans.json");
fs.mkdirSync(dir, { recursive: true });

let data = {};
try {
  data = JSON.parse(fs.readFileSync(file, "utf8"));
} catch {
  data = {};
}

function save() {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export const getBan = (userId) => data[userId];
export function setBan(userId, record) {
  data[userId] = record;
  save();
}
export function deleteBan(userId) {
  delete data[userId];
  save();
}

export const listBans = () => Object.keys(data);
