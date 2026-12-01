function replaceCallArray(message, index, source) {
    const segments = message?.assistantSegments;
    if (message?.role !== 'assistant' || !Array.isArray(segments) || !Array.isArray(segments[index]?.tool_calls)) {
        throw new Error('Tool call segment not found.');
    }
    const calls = JSON.parse(source);
    if (!Array.isArray(calls)) throw new Error('Expected a JSON array.');
    const ids = new Set(segments.flatMap((segment, i) => i !== index && Array.isArray(segment?.tool_calls)
        ? segment.tool_calls.map(call => call?.id) : []));
    for (const call of calls) {
        if (typeof call?.id !== 'string' || !call.id.trim() || ids.has(call.id)
            || call.type !== 'function' || typeof call.function?.name !== 'string' || !call.function.name.trim()
            || typeof call.function.arguments !== 'string') {
            throw new Error('Each call needs a unique id, type function, a name and an arguments string.');
        }
        ids.add(call.id);
    }
    const previous = segments[index];
    const next = segments.slice();
    if (calls.length) next[index] = { ...previous, tool_calls: calls };
    else {
        const rest = { ...previous };
        delete rest.tool_calls;
        if (Object.keys(rest).length) next[index] = rest;
        else next.splice(index, 1);
    }
    return { ...message, assistantSegments: next };
}

module.exports = { replaceCallArray };
