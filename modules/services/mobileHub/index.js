'use strict';

const EventEmitter = require('events');
const path = require('path');
const {
    MobileHubLifecycle,
    MobileHubError,
    PROTOCOL_VERSION,
    resolveRuntimeTarget,
    resolveDefaultBinaryPath,
} = require('./lifecycle');
const { createHostActionHandler, hostError } = require('./hostActions');

const HOST_READY_WAIT_MS = 5000;

class MobileHubFacade extends EventEmitter {
    constructor(options = {}) {
        super();
        this.settingsManager = options.settingsManager || null;
        this.getChatDataService = typeof options.getChatDataService === 'function'
            ? options.getChatDataService
            : () => options.chatDataService || null;
        this.logger = options.logger || console;
        this._hostCallHandler = typeof options.onHostCall === 'function'
            ? options.onHostCall
            : (options.hostActionDeps ? createHostActionHandler({ ...options.hostActionDeps, logger: this.logger }) : null);
        this._resolveHostReady = null;
        this._hostReadyPromise = this._hostCallHandler
            ? Promise.resolve()
            : new Promise(resolve => { this._resolveHostReady = resolve; });
        this.lifecycle = new MobileHubLifecycle({
            binaryPath: options.binaryPath,
            profileDir: options.profileDir || (options.userDataDir ? path.join(options.userDataDir, 'mobile_profile') : null),
            spawn: options.spawn,
            logger: this.logger,
            onHostCall: frame => this._handleHostCall(frame),
        });

        this.enabled = false;
        this.cdsReady = false;
        this.disposed = false;
        this._tokenRepairAttempted = false;
        this._syncChain = Promise.resolve();
        this._cdsFacade = null;
        this._onCdsReady = null;
        this._onCdsState = null;
        this._onSettingsUpdated = null;
        this._onSettingsExternalUpdated = null;
        this._lastStatusSignature = '';

        this.lifecycle.on('state', () => this._emitStatusChanged());
        this.lifecycle.on('ready', () => this._emitStatusChanged());
    }

    _emitStatusChanged() {
        const snapshot = this.getStatus();
        const signature = JSON.stringify(snapshot);
        if (signature === this._lastStatusSignature) return;
        this._lastStatusSignature = signature;
        this.emit('status-changed', snapshot);
    }

    setHostCallHandler(handler) {
        this._hostCallHandler = typeof handler === 'function' ? handler : null;
        if (this._hostCallHandler && this._resolveHostReady) {
            const resolve = this._resolveHostReady;
            this._resolveHostReady = null;
            resolve();
        }
    }

    setHostActions(deps) {
        this.setHostCallHandler(createHostActionHandler({ ...deps, logger: this.logger }));
    }

    async _handleHostCall(frame) {
        if (!this._hostCallHandler && !this.disposed) {
            let timer;
            await Promise.race([
                this._hostReadyPromise,
                new Promise(resolve => { timer = setTimeout(resolve, HOST_READY_WAIT_MS); }),
            ]);
            if (timer) clearTimeout(timer);
        }
        if (this.disposed || typeof this._hostCallHandler !== 'function') {
            throw hostError(503, 'host_not_ready', 'Desktop host action handlers are not initialized.');
        }
        return this._hostCallHandler(frame);
    }

    get state() {
        return this.lifecycle.state;
    }

    get isAvailable() {
        return this.lifecycle.isReady;
    }

    get handshake() {
        return this.lifecycle.handshake;
    }

    getStatus() {
        return {
            enabled: this.enabled,
            cdsReady: this.cdsReady,
            host: this.lifecycle.host,
            port: this.lifecycle.handshake?.port ?? this.lifecycle.port,
            state: this.lifecycle.state,
        };
    }

    attachChatDataService(cdsFacade) {
        this._detachChatDataService();
        if (!cdsFacade?.lifecycle) return;

        this._cdsFacade = cdsFacade;
        this._onCdsReady = handshake => this._handleCdsReady(handshake);
        this._onCdsState = state => this._handleCdsState(state);

        cdsFacade.lifecycle.on('ready', this._onCdsReady);
        cdsFacade.lifecycle.on('state', this._onCdsState);

        // Immediately sync current state if CDS became ready before MobileHub attached.
        if (cdsFacade.isAvailable && cdsFacade.lifecycle.handshake) {
            this._handleCdsReady(cdsFacade.lifecycle.handshake);
        } else {
            this._handleCdsState(cdsFacade.state);
        }
    }

    _detachChatDataService() {
        if (!this._cdsFacade?.lifecycle) return;
        if (this._onCdsReady) {
            this._cdsFacade.lifecycle.removeListener('ready', this._onCdsReady);
        }
        if (this._onCdsState) {
            this._cdsFacade.lifecycle.removeListener('state', this._onCdsState);
        }
        this._cdsFacade = null;
        this._onCdsReady = null;
        this._onCdsState = null;
    }

    _handleCdsReady(handshake) {
        if (!handshake || !Number.isInteger(handshake.port)) return;
        const capabilities = Array.isArray(handshake.capabilities) ? handshake.capabilities : [];
        if (!capabilities.includes('hub.feed.v1')) {
            this.logger.error?.(
                '[MobileHub] VCP-CDS handshake lacks required capability "hub.feed.v1"; refusing to attach.'
            );
            this.cdsReady = false;
            this.lifecycle.pushCdsState({ ready: false });
            this._emitStatusChanged();
            return;
        }
        this.cdsReady = true;
        this.lifecycle.pushCdsState({
            ready: true,
            host: '127.0.0.1',
            port: handshake.port,
            authToken: handshake.authToken,
            viewToken: handshake.viewToken,
            instanceId: handshake.instanceId,
        });
        this._emitStatusChanged();
    }

    _handleCdsState(state) {
        if (!state) return;
        if (state.status === 'ready') {
            const cds = this._cdsFacade || this.getChatDataService();
            if (cds?.lifecycle?.handshake) {
                this._handleCdsReady(cds.lifecycle.handshake);
            }
            return;
        }
        if (this.cdsReady || this.lifecycle.lastCdsState?.ready) {
            this.cdsReady = false;
            this.lifecycle.pushCdsState({ ready: false });
            this._emitStatusChanged();
        }
    }

    _attachSettingsListeners() {
        if (!this.settingsManager || this._onSettingsUpdated) return;
        this._onSettingsUpdated = settings => {
            this._enqueueSettingsSync(settings);
        };
        this._onSettingsExternalUpdated = payload => {
            if (payload?.settings) {
                this._enqueueSettingsSync(payload.settings);
            }
        };
        this.settingsManager.on('settings-updated', this._onSettingsUpdated);
        this.settingsManager.on('settings-external-updated', this._onSettingsExternalUpdated);
    }

    _detachSettingsListeners() {
        if (!this.settingsManager) return;
        if (this._onSettingsUpdated) {
            this.settingsManager.removeListener('settings-updated', this._onSettingsUpdated);
        }
        if (this._onSettingsExternalUpdated) {
            this.settingsManager.removeListener('settings-external-updated', this._onSettingsExternalUpdated);
        }
        this._onSettingsUpdated = null;
        this._onSettingsExternalUpdated = null;
    }

    _enqueueSettingsSync(settings) {
        if (this.disposed) return this._syncChain;
        this._syncChain = this._syncChain
            .then(() => this.applySettings(settings))
            .catch(error => {
                this.logger.error?.('[MobileHub] Failed to apply settings:', error?.message || error);
            });
        return this._syncChain;
    }

    async applySettings(settings) {
        if (this.disposed) return null;
        const enabled = settings?.mobileHubEnabled === true;
        this.enabled = enabled;
        this._emitStatusChanged();

        if (!enabled) {
            this._tokenRepairAttempted = false;
            await this.lifecycle.stop();
            this._emitStatusChanged();
            return null;
        }

        let token = typeof settings?.mobileHubToken === 'string'
            ? settings.mobileHubToken.trim()
            : '';
        if (!token) {
            if (!this._tokenRepairAttempted && (this.settingsManager?.ensureMobileHubToken || this.settingsManager?.updateSettings)) {
                this._tokenRepairAttempted = true;
                try {
                    const ensured = this.settingsManager.ensureMobileHubToken
                        ? await this.settingsManager.ensureMobileHubToken()
                        : (await this.settingsManager.updateSettings(current => current))?.settings?.mobileHubToken;
                    if (this.disposed) return null;
                    // When settings listeners are attached, the write above already emitted
                    // 'settings-updated' and queued a single applySettings with the persisted token.
                    if (this._onSettingsUpdated) {
                        return null;
                    }
                    token = typeof ensured === 'string' ? ensured.trim() : '';
                } catch (error) {
                    this.logger.warn?.('[MobileHub] Failed to ensure mobileHubToken via SettingsManager:', error?.message || error);
                }
            }
            if (!token) {
                this.logger.error?.('[MobileHub] Cannot start gateway: mobileHubToken is empty.');
                return null;
            }
        }
        this._tokenRepairAttempted = false;

        const host = typeof settings?.mobileHubBindHost === 'string' && settings.mobileHubBindHost.trim()
            ? settings.mobileHubBindHost.trim()
            : '0.0.0.0';
        const rawPort = Number(settings?.mobileHubPort);
        const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
            ? rawPort
            : 5976;

        // Re-check current CDS availability in case CDS became ready before start().
        const cds = this._cdsFacade || this.getChatDataService();
        if (cds?.isAvailable && cds.lifecycle?.handshake) {
            this._handleCdsReady(cds.lifecycle.handshake);
        }

        try {
            const handshake = await this.lifecycle.reconfigure({ host, port, token });
            this._emitStatusChanged();
            return handshake;
        } catch (error) {
            this.logger.error?.('[MobileHub] Gateway failed to start:', error?.message || error);
            this._emitStatusChanged();
            return null;
        }
    }

    async start() {
        this.disposed = false;
        this._attachSettingsListeners();
        if (!this._cdsFacade) {
            const cds = this.getChatDataService();
            if (cds) this.attachChatDataService(cds);
        }
        const settings = this.settingsManager
            ? await this.settingsManager.readSettings().catch(() => ({}))
            : {};
        await this._enqueueSettingsSync(settings);
        return this._syncChain;
    }

    async stop() {
        this.disposed = true;
        if (this._resolveHostReady) {
            const resolve = this._resolveHostReady;
            this._resolveHostReady = null;
            resolve();
        }
        this._detachSettingsListeners();
        this._detachChatDataService();
        await this._syncChain.catch(() => {});
        await this.lifecycle.stop();
    }
}

module.exports = {
    MobileHubFacade,
    MobileHubLifecycle,
    MobileHubError,
    PROTOCOL_VERSION,
    resolveRuntimeTarget,
    resolveDefaultBinaryPath,
    createHostActionHandler,
};
