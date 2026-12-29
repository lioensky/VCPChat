import { getDominantAvatarColor } from './colorUtils.js';

export function createMessageAvatarPresenter() {
    const colorExtractionPromises = new Map();
    const persistedAvatarColorKeys = new Set();
    let currentGeneration = 0;

    function getDominantAvatarColorCached(url) {
        if (!colorExtractionPromises.has(url)) {
            const pending = getDominantAvatarColor(url).finally(() => {
                if (colorExtractionPromises.get(url) === pending) colorExtractionPromises.delete(url);
            });
            colorExtractionPromises.set(url, pending);
        }
        return colorExtractionPromises.get(url);
    }

    function prepare({ message, messageItem, avatarImg, senderNameDiv, globalSettings,
        currentSelectedItem, mainRendererReferences, electronAPI }) {
        const generation = currentGeneration;
        // 先确定颜色值（但不应用）
        let avatarColorToUse;
        let avatarUrlToUse; // This was the missing variable
        let customBorderColor = null; // 自定义边框颜色
        let customNameColor = null; // 自定义名称颜色
        let shouldApplyColorToName = false; // 是否应该将头像颜色也应用到名称
        let useThemeColors = false; // 是否使用主题颜色

        if (message.role === 'user') {
            avatarColorToUse = globalSettings.userAvatarCalculatedColor;
            avatarUrlToUse = globalSettings.userAvatarUrl;
            // 检查用户是否启用了"会话中使用主题颜色"
            useThemeColors = globalSettings.userUseThemeColorsInChat || false;

            if (!useThemeColors) {
                // 用户消息：获取自定义颜色（仅在未启用主题颜色时应用）
                customBorderColor = globalSettings.userAvatarBorderColor;
                customNameColor = globalSettings.userNameTextColor;
            }
            // 用户消息：头像颜色也应用到名称
            shouldApplyColorToName = true;
        } else if (message.role === 'assistant') {
            if (message.isGroupMessage) {
                avatarColorToUse = message.avatarColor || null;
                avatarUrlToUse = message.avatarUrl || null;

                // 群组消息中的 Agent：从全局已加载列表或兼容配置中动态解析真实头像、计算主色与自定义边框/名称色
                const ownerWindow = mainRendererReferences.window || mainRendererReferences.document?.defaultView;
                const loadedItems = typeof ownerWindow?.itemListManager?.getLoadedItems === 'function'
                    ? ownerWindow.itemListManager.getLoadedItems()
                    : (typeof window !== 'undefined' && typeof window.itemListManager?.getLoadedItems === 'function'
                        ? window.itemListManager.getLoadedItems()
                        : []);
                const senderLower = message.name ? String(message.name).toLowerCase() : '';
                const matchedItem = loadedItems.find(it => {
                    if (!it || it.type !== 'agent') return false;
                    if (message.agentId && it.id === message.agentId) return true;
                    return !message.agentId && senderLower && String(it.name || '').toLowerCase() === senderLower;
                });
                const agentConfig = matchedItem?.config
                    || matchedItem
                    || currentSelectedItem?.config?.agents?.find(a => a.id === message.agentId)
                    || null;

                const isMissingOrGroupAvatar = !avatarUrlToUse
                    || /^assets\/default_avatar(?:_\d)?\.png$/.test(avatarUrlToUse)
                    || (currentSelectedItem?.avatarUrl && avatarUrlToUse === currentSelectedItem.avatarUrl);
                if (isMissingOrGroupAvatar && matchedItem?.avatarUrl) {
                    avatarUrlToUse = matchedItem.avatarUrl;
                    if (avatarImg) {
                        avatarImg.src = avatarUrlToUse;
                    }
                }
                if (!avatarColorToUse && matchedItem) {
                    avatarColorToUse = matchedItem.avatarColor
                        || matchedItem.avatarCalculatedColor
                        || matchedItem.config?.avatarCalculatedColor
                        || matchedItem.config?.avatarColor
                        || null;
                }
                if (agentConfig) {
                    useThemeColors = agentConfig.useThemeColorsInChat || false;
                    if (!useThemeColors) {
                        customBorderColor = agentConfig.avatarBorderColor || null;
                        customNameColor = agentConfig.nameTextColor || null;
                    }
                }
            } else if (currentSelectedItem) {
                const hostName = currentSelectedItem.name || currentSelectedItem.config?.name || '';
                const senderName = message.name || message._metadata?.sender_name || '';
                const isCrossAgentMessage = message._metadata?.isPluginReply === true
                    || (Boolean(message.agentId) && message.agentId !== currentSelectedItem.id)
                    || (Boolean(senderName) && Boolean(hostName) && senderName !== hostName);

                if (isCrossAgentMessage) {
                    // 跨 Agent 发言：基础采用消息自带的属性
                    avatarColorToUse = message.avatarColor || null;
                    avatarUrlToUse = message.avatarUrl || null;

                    // 历史旧错/空头像动态自愈机制 (三级降级防线)
                    const isBadAvatar = !avatarUrlToUse || (typeof avatarUrlToUse === 'string' && avatarUrlToUse.includes(currentSelectedItem.id));
                    if (isBadAvatar && senderName && senderName !== hostName) {
                        const senderLower = senderName.toLowerCase();
                        // 防线 1: 从 window.itemListManager 的缓存快照自愈查表 (三级匹配: 精确 > 前缀 > 双向包含)
                        const loadedItems = typeof window !== 'undefined' && window.itemListManager?.getLoadedItems
                            ? window.itemListManager.getLoadedItems()
                            : [];

                        const matchedItem = loadedItems.find(it => {
                            if (it.type !== 'agent' || !it.name) return false;
                            const itLower = it.name.toLowerCase();
                            return message.agentId && message.agentId !== currentSelectedItem.id
                                ? it.id === message.agentId
                                : itLower === senderLower;
                        });

                        if (matchedItem && matchedItem.avatarUrl) {
                            avatarUrlToUse = matchedItem.avatarUrl;
                            avatarColorToUse = matchedItem.avatarColor || matchedItem.avatarCalculatedColor || avatarColorToUse;
                        }
                    }

                    // 无法解析的发送者保留中性占位，绝不冒用话题主人的头像。
                    avatarColorToUse ||= 'rgb(96,106,116)';
                } else {
                    avatarColorToUse = currentSelectedItem.config?.avatarCalculatedColor
                        || currentSelectedItem.avatarCalculatedColor
                        || currentSelectedItem.config?.avatarColor
                        || currentSelectedItem.avatarColor
                        || message.avatarColor;
                    avatarUrlToUse = message.avatarUrl || currentSelectedItem.avatarUrl;
                }

                // 非群组消息，获取当前Agent的设置
                const agentConfig = currentSelectedItem.config || currentSelectedItem;
                if (agentConfig) {
                    useThemeColors = agentConfig.useThemeColorsInChat || false;
                    if (!useThemeColors) {
                        customBorderColor = agentConfig.avatarBorderColor;
                        customNameColor = agentConfig.nameTextColor;
                    }
                }
            }
        }

        return function applyAvatar() {
            if (generation !== currentGeneration) return;
            if ((message.role === 'user' || message.role === 'assistant') && avatarImg && senderNameDiv) {
                const applyColorToElements = (colorStr) => {
                    if (colorStr) {
                        console.debug(`[DEBUG] Applying color ${colorStr} to message item ${messageItem.dataset.messageId}`);
                        messageItem.style.setProperty('--dynamic-avatar-color', colorStr);

                        // 后备方案：直接应用到avatarImg
                        if (avatarImg) {
                            avatarImg.style.borderColor = colorStr;
                            avatarImg.style.borderWidth = '2px';
                            avatarImg.style.borderStyle = 'solid';
                        }

                        // 如果需要，也应用到名称
                        if (shouldApplyColorToName && senderNameDiv) {
                            senderNameDiv.style.color = colorStr;
                        }
                    } else {
                        console.debug(`[DEBUG] No color to apply, using default`);
                        messageItem.style.removeProperty('--dynamic-avatar-color');
                    }
                };

                // 如果启用了主题颜色模式，不应用任何自定义颜色，让CSS主题接管
                if (useThemeColors) {
                    console.debug(`[DEBUG] Using theme colors for message ${messageItem.dataset.messageId}`);
                    messageItem.style.removeProperty('--dynamic-avatar-color');
                    if (avatarImg) {
                        avatarImg.style.removeProperty('border-color');
                    }
                    if (senderNameDiv) {
                        senderNameDiv.style.removeProperty('color');
                    }
                } else if (customBorderColor && avatarImg) {
                    // 优先应用自定义颜色（如果启用且未启用主题颜色）
                    console.debug(`[DEBUG] Applying custom border color ${customBorderColor} to avatar`);
                    avatarImg.style.borderColor = customBorderColor;
                    avatarImg.style.borderWidth = '2px';
                    avatarImg.style.borderStyle = 'solid';
                    if (customNameColor && senderNameDiv) {
                        senderNameDiv.style.color = customNameColor;
                    }
                } else if (avatarColorToUse) {
                    // 没有自定义颜色或禁用时，使用计算的颜色
                    applyColorToElements(avatarColorToUse);
                    if (customNameColor && senderNameDiv) {
                        senderNameDiv.style.color = customNameColor;
                    }
                } else if (customNameColor && senderNameDiv) {
                    senderNameDiv.style.color = customNameColor;
                } else if (avatarUrlToUse && !avatarUrlToUse.includes('default_')) { // No persisted color, try to extract
                    // 🟢 Non-blocking color calculation
                    // Immediately apply a default border, which will be overridden if color extraction succeeds.
                    if (avatarImg) {
                        avatarImg.style.borderColor = 'var(--border-color)';
                    }

                    getDominantAvatarColorCached(avatarUrlToUse).then(dominantColor => {
                        if (dominantColor && messageItem.isConnected && generation === currentGeneration) {
                            // 只有在没有自定义边框颜色时才应用提取的颜色到边框
                            if (!customBorderColor) {
                                applyColorToElements(dominantColor);
                            } else if (shouldApplyColorToName && senderNameDiv) {
                                // 如果有自定义边框颜色但需要应用颜色到名称，单独处理
                                senderNameDiv.style.color = dominantColor;
                            }

                            // Persist the extracted color
                            let typeToSave, idToSaveFor;
                            if (message.role === 'user') {
                                typeToSave = 'user'; idToSaveFor = 'user_global';
                            } else if (message.agentId) {
                                typeToSave = 'agent'; idToSaveFor = message.agentId;
                            } else if (currentSelectedItem && currentSelectedItem.type === 'agent') {
                                typeToSave = 'agent'; idToSaveFor = currentSelectedItem.id;
                            }

                            const persistKey = `${typeToSave}:${idToSaveFor}:${avatarUrlToUse}:${dominantColor}`;
                            if (typeToSave && idToSaveFor && !persistedAvatarColorKeys.has(persistKey)) {
                                persistedAvatarColorKeys.add(persistKey);
                                electronAPI.saveAvatarColor({ type: typeToSave, id: idToSaveFor, color: dominantColor })
                                    .then(result => {
                                        if (generation !== currentGeneration) return;
                                        if (result.success) {
                                            if (typeToSave === 'user') {
                                                const latestSettings = mainRendererReferences.globalSettingsRef.get();
                                                if (latestSettings.userAvatarUrl !== avatarUrlToUse) return;
                                                mainRendererReferences.globalSettingsRef.set({ ...latestSettings, userAvatarCalculatedColor: dominantColor });
                                            } else if (typeToSave === 'agent') {
                                                const liveSelectedItem = mainRendererReferences.currentSelectedItemRef.get();
                                                if (liveSelectedItem?.id !== idToSaveFor || liveSelectedItem.type !== 'agent') return;
                                                const nextSelectedItem = liveSelectedItem.config
                                                    ? { ...liveSelectedItem, config: { ...liveSelectedItem.config, avatarCalculatedColor: dominantColor } }
                                                    : { ...liveSelectedItem, avatarCalculatedColor: dominantColor };
                                                mainRendererReferences.currentSelectedItemRef.set(nextSelectedItem);
                                            }
                                        } else {
                                            persistedAvatarColorKeys.delete(persistKey);
                                        }
                                    }).catch(error => {
                                        persistedAvatarColorKeys.delete(persistKey);
                                        console.warn('[Color] Failed to persist avatar color:', error);
                                    });
                            }
                        }
                    }).catch(err => {
                        console.warn(`[Color] Failed to extract dominant color for ${avatarUrlToUse}:`, err);
                        // The default border is already applied, so no further action is needed on error.
                    });
                } else if (!customBorderColor) { // Default avatar or no URL, reset to theme defaults (only if no custom color)
                    // Remove the custom property. The CSS will automatically use its fallback values.
                    messageItem.style.removeProperty('--dynamic-avatar-color');
                }

                // 应用自定义名称文字颜色
                if (customNameColor && senderNameDiv) {
                    console.debug(`[DEBUG] Applying custom name color ${customNameColor} to sender name`);
                    senderNameDiv.style.color = customNameColor;
                }
            }
        };
    }

    function dispose() {
        currentGeneration++;
        colorExtractionPromises.clear();
        persistedAvatarColorKeys.clear();
    }

    return { prepare, dispose };
}
