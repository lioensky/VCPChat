const { expandHostedHistoryMessage } = require('../modules/chat/hostedToolHistory.js');

// Return one floor (possibly a message array) until Tavern has applied floor depth.
function projectGroupFloor(msg, parts, speaker, augmentedText, stamp) {
    const ordinary = () => stamp({ role: msg.role, content: parts }, msg);
    if (msg.role !== 'assistant' || !Array.isArray(msg.assistantSegments) || typeof msg.content !== 'string') return ordinary();
    const turns = expandHostedHistoryMessage(msg);
    if (turns.length === 1 && turns[0].role === 'assistant' && turns[0].content === msg.content) return ordinary();
    const suffix = augmentedText.slice(msg.content.length);
    let first = true;
    return turns.map(turn => {
        if (turn.role !== 'assistant') return turn;
        const prose = turn.content + (first ? suffix : '');
        const media = first ? parts.slice(1) : [];
        first = false;
        const prefix = `[${speaker}的发言]`;
        const content = prose || media.length ? [{ type: 'text', text: prose.startsWith(prefix) ? prose : `${prefix}: ${prose}` }, ...media] : null;
        return stamp({ role: 'assistant', content }, msg);
    });
}
module.exports = { projectGroupFloor };
