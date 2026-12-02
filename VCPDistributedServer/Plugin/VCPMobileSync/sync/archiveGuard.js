"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createSyncError } = require("../error-contract");

const validId = value => typeof value === "string" && /^[a-z0-9_-]+$/i.test(value)
  && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value);

async function optional(read) {
  try { return await read(); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// This admission check is not a replacement for the archive transaction's
// writer-exclusion gate: a request already admitted may still be in flight.
async function assertTopicNotArchived(appDataPath, { ownerType, ownerId, topicId }, stage) {
  const context = { stage, failedTopicIds: validId(topicId) ? [topicId] : [] };
  if (!["agent", "group"].includes(ownerType) || !validId(ownerId) || !validId(topicId)) {
    throw createSyncError("SYNC_REQUEST_INVALID", "Invalid topic owner identity", context);
  }
  const userDir = path.join(appDataPath, "UserData", ownerId);
  const configPath = path.join(appDataPath, ownerType === "agent" ? "Agents" : "AgentGroups", ownerId, "config.json");
  const [tombstone, intent, archive, configText] = await Promise.all([
    optional(() => fs.lstat(path.join(userDir, "topic-archive-tombstones", `${topicId}.json`))),
    optional(() => fs.lstat(path.join(userDir, "topic-archive-intents", `${topicId}.json`))),
    optional(() => fs.lstat(path.join(userDir, "archived-topics", topicId))),
    optional(() => fs.readFile(configPath, "utf8")),
  ]);
  if (intent) throw createSyncError("TOPIC_ARCHIVE_PENDING", "Topic archive transition is pending", { ...context, kind: "data" });
  if (tombstone) throw createSyncError("TOPIC_DELETED", "Topic was permanently deleted on desktop", { ...context, kind: "data" });
  if (archive || (configText && JSON.parse(configText).archivedTopics?.some?.(row => row?.id === topicId))) {
    throw createSyncError("TOPIC_ARCHIVED", "Topic is archived; restore it from desktop first", { ...context, kind: "data" });
  }
}

async function readArchiveProtection(appDataPath, ownerId, config) {
  if (!validId(ownerId)) return { archivedIds: new Set(), pendingIds: new Set() };
  const userDir = path.join(appDataPath, "UserData", ownerId);
  const list = name => optional(() => fs.readdir(path.join(userDir, name), { withFileTypes: true }));
  const [archives, intents] = await Promise.all([list("archived-topics"), list("topic-archive-intents")]);
  const archivedIds = new Set((archives ?? []).filter(entry => entry.isDirectory() && validId(entry.name)).map(entry => entry.name));
  for (const row of Array.isArray(config?.archivedTopics) ? config.archivedTopics : []) {
    if (validId(row?.id)) archivedIds.add(row.id);
  }
  const pendingIds = new Set((intents ?? []).filter(entry => entry.isFile() && entry.name.endsWith(".json"))
    .map(entry => entry.name.slice(0, -5)).filter(validId));
  return { archivedIds, pendingIds };
}

module.exports = { assertTopicNotArchived, readArchiveProtection };
