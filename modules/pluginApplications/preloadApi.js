'use strict';
const { invoke, onSignal } = require('../../preloads/core/define');
module.exports = {
    handlers: ['modules/pluginApplications/index.js'],
    roles: ['chat'],
    api: {
        listPluginApplications: invoke('plugin-apps:list'),
        openPluginApplication: invoke('plugin-apps:open', 'id'),
        onPluginApplicationsChanged: onSignal('plugin-apps:changed'),
    },
};
