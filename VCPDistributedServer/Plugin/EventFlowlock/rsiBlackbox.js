'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
class RsiBlackbox {
  constructor({ directory = path.join(__dirname, 'ledger') } = {}) { this.directory = directory; }
  async append(record = {}) {
    await fs.mkdir(this.directory, { recursive: true });
    const d = new Date(record.timestamp || Date.now());
    const day = Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0,10) : d.toISOString().slice(0,10);
    const defaults = { taskId:null, taskType:null, createdAt:null, timestamp:new Date().toISOString(), stepSeq:0, fromAgent:null, toAgent:null, eventType:'unknown', stateTag:null, status:null, queueMs:0, executionMs:0, totalElapsedMs:0, timedOut:false, retryCount:0, rejectRound:0, rejectReason:null, fused:false, fuseReason:null, totalTurns:0, firstPassReview:null, userRejected:false, userRejectNote:null, finalOutcome:null, jevDecisionMs:null, routingMode:null, decisionSource:null, humanIntervention:null };
    const entry = { ...defaults, ...record };
    await fs.appendFile(path.join(this.directory, `blackbox-${day}.jsonl`), `${JSON.stringify(entry)}\n`, { encoding:'utf8', flag:'a' });
    return entry;
  }
}
module.exports = { RsiBlackbox };
