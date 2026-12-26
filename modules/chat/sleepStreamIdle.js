'use strict';

const CHAT_STREAM_TIMEOUT_MS = 500_000;

let chatDispatchers;
function getChatStreamDispatcher({ hasBodyWatchdog = true } = {}) {
    if (!chatDispatchers) {
        const { Agent } = require('undici');
        const agent = new Agent();
        // Fetch supplies its own timeouts per dispatch. Override the header budget
        // and let the application watchdog handle streaming body timeouts and extensions.
        const makeDispatcher = overrides => ({
            dispatch(options, handler) {
                return agent.dispatch({ ...options, headersTimeout: CHAT_STREAM_TIMEOUT_MS, ...overrides }, handler);
            },
        });
        chatDispatchers = {
            stream: makeDispatcher({ bodyTimeout: 0 }),
            nonStream: makeDispatcher({}),
        };
    }
    return hasBodyWatchdog ? chatDispatchers.stream : chatDispatchers.nonStream;
}

module.exports = { getChatStreamDispatcher, CHAT_STREAM_TIMEOUT_MS };
