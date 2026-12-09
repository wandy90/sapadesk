'use strict';

/**
 * Call record store: in-memory array with optional JSON file persistence
 * (DATA_FILE env). A record is created when a call/chat session ends and
 * carries the transcript, detected intents, any booking / message taken,
 * handoff flag, and a short summary for the dashboard.
 */
const fs = require('fs');
const config = require('./config');

const records = [];
let loaded = false;

function load() {
  if (loaded) return;
  loaded = true;
  if (!config.dataFile) return;
  try {
    const raw = fs.readFileSync(config.dataFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) records.push(...parsed);
  } catch {
    // missing or unreadable file → start empty
  }
}

function persist() {
  if (!config.dataFile) return;
  try {
    fs.writeFileSync(config.dataFile, JSON.stringify(records, null, 2) + '\n');
  } catch (err) {
    console.error('[store] failed to persist call records:', err.message);
  }
}

function addRecord(record) {
  load();
  records.unshift(record);
  if (records.length > 500) records.length = 500;
  persist();
  return record;
}

function listRecords() {
  load();
  return records;
}

function clearRecords() {
  load();
  records.length = 0;
  persist();
}

module.exports = { addRecord, listRecords, clearRecords };
