# VCPChat 项目文件目录结构

> 自动生成于：2026-12-31 01:49:53  

> 项目根目录：`H:\VCP\VCPMain\VCPChat`  

> 筛选文件类型：`.bash`、`.bat`、`.c`、`.cc`、`.cfg`、`.cjs`、`.cmd`、`.conf`、`.cpp`、`.cs`、`.css`、`.cxx`、`.example`、`.go`、`.h`、`.hpp`、`.htm`、`.html`、`.hxx`、`.ini`、`.ipynb`、`.java`、`.js`、`.json`、`.json5`、`.jsonc`、`.jsx`、`.kt`、`.kts`、`.less`、`.lock`、`.lua`、`.md`、`.mjs`、`.php`、`.properties`、`.ps1`、`.psd1`、`.psm1`、`.py`、`.pyi`、`.r`、`.rb`、`.rs`、`.rst`、`.sass`、`.scss`、`.sh`、`.sql`、`.svelte`、`.swift`、`.toml`、`.ts`、`.tsx`、`.txt`、`.vbs`、`.vue`、`.xml`、`.yaml`、`.yml`、`.zsh`  

> 扫描说明：已自动跳过版本控制、编译产物、依赖包、Python虚拟环境与运行时、构建与Web生成目录、AppData/用户数据等。

## 文件统计

- **总目录数**：283
- **总文件数**：2386
- **文件类型数**：23

| 类型 | 扩展名 | 数量 |
| :--- | :--- | ---: |
| JavaScript | `.js` | 1487 |
| CSS | `.css` | 217 |
| Rust | `.rs` | 206 |
| JSON | `.json` | 168 |
| Markdown | `.md` | 74 |
| HTML | `.html` | 63 |
| JavaScript (CommonJS) | `.cjs` | 38 |
| Python | `.py` | 38 |
| JavaScript (ESM) | `.mjs` | 20 |
| .example | `.example` | 20 |
| TOML | `.toml` | 10 |
| Plain Text | `.txt` | 8 |
| Batch Script | `.bat` | 8 |
| YAML | `.yml` | 6 |
| VBScript | `.vbs` | 6 |
| .ini | `.ini` | 4 |
| TypeScript | `.ts` | 3 |
| PowerShell | `.ps1` | 3 |
| TypeScript (React) | `.tsx` | 2 |
| Shell Script | `.sh` | 2 |
| C# | `.cs` | 1 |
| SQL | `.sql` | 1 |
| .lock | `.lock` | 1 |
| **合计** | - | **2386** |

## 目录结构树

```text
VCPChat/
├── .github/
│   └── workflows/
│       ├── chat_kernel_ui.yml
│       ├── mobile_sync.yml
│       ├── rust_assistant_engine_build.yml
│       ├── side_pane_e2e.yml
│       ├── side_pane_windows.yml
│       └── vcpchat-installer.yml
├── .snow/
│   └── settings.json
├── Agenttaskmodules/
│   ├── task.css
│   ├── task.html
│   └── task.js
├── apps/
│   └── bootstrap-installer/
│       ├── src/
│       │   ├── app.tsx
│       │   ├── main.tsx
│       │   ├── store.ts
│       │   ├── styles.css
│       │   └── theme.ts
│       ├── src-tauri/
│       │   ├── capabilities/
│       │   │   └── default.json
│       │   ├── src/
│       │   │   ├── lib.rs
│       │   │   ├── main.rs
│       │   │   ├── manifest.rs
│       │   │   ├── process.rs
│       │   │   ├── source.rs
│       │   │   └── storage.rs
│       │   ├── build.rs
│       │   ├── Cargo.toml
│       │   └── tauri.conf.json
│       ├── index.html
│       ├── package-lock.json
│       ├── package.json
│       ├── README.md
│       ├── THIRD_PARTY_NOTICES.md
│       ├── tsconfig.app.json
│       ├── tsconfig.json
│       ├── tsconfig.node.json
│       └── vite.config.ts
├── assets/
│   ├── deskpet/
│   │   ├── codex/
│   │   │   ├── keqing/
│   │   │   │   ├── outfit.json
│   │   │   │   └── pet.json
│   │   │   ├── rana/
│   │   │   │   ├── outfit.json
│   │   │   │   └── pet.json
│   │   │   └── README.md
│   │   └── nova/
│   │       ├── chibi/
│   │       │   ├── expressions/
│   │       │   │   ├── Angry.exp3.json
│   │       │   │   ├── Happy.exp3.json
│   │       │   │   ├── Neutral.exp3.json
│   │       │   │   ├── Sad.exp3.json
│   │       │   │   ├── Shy.exp3.json
│   │       │   │   ├── Smug.exp3.json
│   │       │   │   ├── Speechless.exp3.json
│   │       │   │   ├── Stars.exp3.json
│   │       │   │   ├── Surprised.exp3.json
│   │       │   │   ├── Tired.exp3.json
│   │       │   │   └── Wink.exp3.json
│   │       │   ├── deskpet.json
│   │       │   ├── NovaChibi.akimbo.motion3.json
│   │       │   ├── NovaChibi.blink.motion3.json
│   │       │   ├── NovaChibi.cdi3.json
│   │       │   ├── NovaChibi.cheer.motion3.json
│   │       │   ├── NovaChibi.heart.motion3.json
│   │       │   ├── NovaChibi.idle.motion3.json
│   │       │   ├── NovaChibi.model3.json
│   │       │   ├── NovaChibi.nod.motion3.json
│   │       │   ├── NovaChibi.physics3.json
│   │       │   ├── NovaChibi.salute.motion3.json
│   │       │   ├── NovaChibi.shake.motion3.json
│   │       │   ├── NovaChibi.shrug.motion3.json
│   │       │   ├── NovaChibi.tea.motion3.json
│   │       │   ├── NovaChibi.typing.motion3.json
│   │       │   ├── NovaChibi.wave.motion3.json
│   │       │   └── outfit.json
│   │       ├── maid/
│   │       │   ├── expressions/
│   │       │   │   ├── Affectionate.exp3.json
│   │       │   │   ├── Angry.exp3.json
│   │       │   │   ├── Calm.exp3.json
│   │       │   │   ├── Concerned.exp3.json
│   │       │   │   ├── Curious.exp3.json
│   │       │   │   ├── Excited.exp3.json
│   │       │   │   ├── Happy.exp3.json
│   │       │   │   ├── Neutral.exp3.json
│   │       │   │   ├── Sad.exp3.json
│   │       │   │   ├── Shy.exp3.json
│   │       │   │   ├── Surprised.exp3.json
│   │       │   │   └── Tired.exp3.json
│   │       │   ├── deskpet.json
│   │       │   ├── native-source-map.json
│   │       │   ├── nova_maid.blink.motion3.json
│   │       │   ├── nova_maid.cdi3.json
│   │       │   ├── nova_maid.idle.motion3.json
│   │       │   ├── nova_maid.nod.motion3.json
│   │       │   ├── nova_maid.physics3.json
│   │       │   ├── nova_maid.shake.motion3.json
│   │       │   ├── NovaMaid.model3.json
│   │       │   └── outfit.json
│   │       └── README.md
│   ├── font/
│   │   └── vcp-ui/
│   │       └── noto-sans-sc.css
│   ├── iconset/
│   │   └── VChatOfficial/
│   │       └── README.md
│   └── Assistantmodules__Groupmodules__Musicmodules__Not....md
├── audio_engine/
│   └── IRPreset/
│       └── 音频IR脉冲预设放在这.txt
├── bootstrap/
│   ├── recovery-main.cjs
│   ├── recovery-preload.cjs
│   ├── recovery-renderer.js
│   ├── recovery.css
│   └── recovery.html
├── Canvasmodules/
│   ├── canvas.css
│   ├── canvas.html
│   └── canvas.js
├── Chartmodules/
│   ├── chart-runtime.js
│   ├── chart-sandbox.html
│   ├── chart-sandbox.js
│   ├── chart.css
│   ├── chart.html
│   ├── chart.js
│   └── README.md
├── DeskPetmodules/
│   ├── mainWindow/
│   │   ├── settings/
│   │   │   ├── accelerators.js
│   │   │   ├── catalog.js
│   │   │   ├── cubismCore.js
│   │   │   ├── dock.js
│   │   │   ├── dom.js
│   │   │   ├── expressionMapping.js
│   │   │   ├── options.js
│   │   │   ├── shortcuts.js
│   │   │   ├── stage.js
│   │   │   └── wake.js
│   │   ├── bridge.js
│   │   ├── index.js
│   │   ├── sendBridge.js
│   │   ├── settings.css
│   │   ├── settingsPanel.js
│   │   └── settingsSection.js
│   ├── approvals.js
│   ├── attachments.js
│   ├── bubbleText.js
│   ├── core-probe.html
│   ├── core-probe.js
│   ├── danceProfile.js
│   ├── deskpet.css
│   ├── deskpet.html
│   ├── deskpet.js
│   ├── dictation.js
│   ├── dock.css
│   ├── dockHitArea.js
│   ├── dockVisibility.js
│   ├── emotionLook.js
│   ├── expressionMap.js
│   ├── figure.js
│   ├── gaze.js
│   ├── gestures.js
│   ├── headPoseLimits.js
│   ├── hitAreas.js
│   ├── imageBackend.js
│   ├── lifeFx.js
│   ├── lifeMotion.js
│   ├── live2dBackend.js
│   ├── live2dWardrobe.js
│   ├── missedReply.js
│   ├── modelControls.js
│   ├── moodOrder.js
│   ├── musicGroove.js
│   ├── petApprovals.js
│   ├── petBackendPick.js
│   ├── petBubble.js
│   ├── petComposer.js
│   ├── petFiles.js
│   ├── petHit.js
│   ├── petLife.js
│   ├── petMusic.js
│   ├── petPrefs.js
│   ├── petReactions.js
│   ├── petSpeech.js
│   ├── petStage.js
│   ├── petStream.js
│   ├── petWander.js
│   ├── pointerGestures.js
│   ├── preload.js
│   ├── puppet.js
│   ├── puppetBackend.js
│   ├── README.md
│   ├── sessionCard.js
│   ├── speechText.js
│   ├── spriteAnimation.js
│   ├── spriteBackend.js
│   ├── toolActivity.js
│   ├── toolCard.js
│   ├── voice.js
│   ├── wake-capture.html
│   ├── wake-capture.js
│   └── wake-preload.js
├── Desktopmodules/
│   ├── api/
│   │   ├── desktopMetrics.js
│   │   ├── ipcBridge.js
│   │   └── vcpProxy.js
│   ├── builtinWidgets/
│   │   ├── appTrayWidget.js
│   │   ├── musicWidget.js
│   │   ├── newsWidget.js
│   │   ├── performanceMonitorWidget.js
│   │   ├── systemMonitorWidget.js
│   │   ├── translateWidget.js
│   │   ├── vchatApps.js
│   │   └── weatherWidget.js
│   ├── core/
│   │   ├── dragSystem.js
│   │   ├── performanceManager.js
│   │   ├── residency.js
│   │   ├── state.js
│   │   ├── statusIndicator.js
│   │   ├── styleAutomation.js
│   │   ├── theme.js
│   │   ├── visibilityFreezer.js
│   │   ├── wallpaperManager.js
│   │   ├── widgetManager.js
│   │   └── zIndexManager.js
│   ├── css/
│   │   ├── base.css
│   │   ├── dock.css
│   │   ├── icon-picker.css
│   │   ├── living-icons.css
│   │   ├── settings.css
│   │   ├── shortcuts.css
│   │   ├── sidebar.css
│   │   ├── theme-overrides.css
│   │   ├── ui-components.css
│   │   └── widgets.css
│   ├── favorites/
│   │   ├── favoritesManager.js
│   │   └── thumbnail.js
│   ├── ui/
│   │   ├── contextMenu.js
│   │   ├── dock.js
│   │   ├── globalSettings.js
│   │   ├── iconPicker.js
│   │   ├── livingIcons.js
│   │   ├── saveModal.js
│   │   └── sidebar.js
│   ├── desktop.css
│   ├── desktop.html
│   ├── desktop.js
│   ├── README.md
│   ├── VCPdesktop介绍文档.md
│   ├── 挂件运行时与远控参考.md
│   ├── 提示词示例.md
│   └── 桌面图标与启动API指南.md
├── Dicemodules/
│   ├── assets/
│   │   └── dice-box/
│   │       └── themes/
│   │           ├── blueGreenMetal/
│   │           │   ├── package.json
│   │           │   ├── smoothDice.json
│   │           │   └── theme.config.json
│   │           ├── default/
│   │           │   ├── default.json
│   │           │   ├── package.json
│   │           │   └── theme.config.json
│   │           ├── default-extras/
│   │           │   ├── default-extras.json
│   │           │   ├── package.json
│   │           │   └── theme.config.json
│   │           ├── diceOfRolling/
│   │           │   ├── package.json
│   │           │   ├── smoothDice.json
│   │           │   └── theme.config.json
│   │           ├── diceOfRolling-fate/
│   │           │   ├── fate-die.json
│   │           │   ├── package.json
│   │           │   └── theme.config.json
│   │           ├── gemstone/
│   │           │   ├── gemstone.json
│   │           │   ├── package.json
│   │           │   └── theme.config.json
│   │           ├── gemstoneMarble/
│   │           │   ├── gemstone.json
│   │           │   ├── package.json
│   │           │   └── theme.config.json
│   │           ├── genesys/
│   │           │   ├── genesys.json
│   │           │   ├── package.json
│   │           │   └── theme.config.json
│   │           ├── rock/
│   │           │   ├── package.json
│   │           │   ├── smoothDice.json
│   │           │   └── theme.config.json
│   │           ├── rust/
│   │           │   ├── package.json
│   │           │   └── theme.config.json
│   │           ├── smooth/
│   │           │   ├── package.json
│   │           │   ├── smoothDice.json
│   │           │   └── theme.config.json
│   │           ├── smooth-pip/
│   │           │   ├── package.json
│   │           │   ├── smooth-pip.json
│   │           │   └── theme.config.json
│   │           └── wooden/
│   │               ├── package.json
│   │               ├── smoothDice.json
│   │               └── theme.config.json
│   ├── dice-soundscape.js
│   ├── dice.css
│   ├── dice.html
│   └── dice.js
├── Flowlockmodules/
│   ├── flowlock-integration.js
│   ├── flowlock-protocol.js
│   ├── flowlock.css
│   ├── flowlock.js
│   └── README.md
├── Forummodules/
│   ├── forum.css
│   ├── forum.html
│   ├── forum.js
│   └── README.md
├── Gamemodules/
│   ├── doudizhu/
│   │   ├── index.html
│   │   ├── style.css
│   │   └── ui.js
│   ├── forge-tax/
│   │   ├── audio.js
│   │   ├── engine.js
│   │   ├── index.html
│   │   ├── preload.cjs
│   │   ├── README.md
│   │   ├── service.cjs
│   │   ├── session-store.cjs
│   │   ├── style.css
│   │   ├── tool-result.cjs
│   │   └── ui.js
│   ├── magic-dice-duel/
│   │   ├── six/
│   │   │   ├── content.cjs
│   │   │   ├── match.cjs
│   │   │   ├── panel.js
│   │   │   ├── README.md
│   │   │   ├── rules.cjs
│   │   │   ├── session.cjs
│   │   │   └── table.json
│   │   ├── arena.css
│   │   ├── arena.js
│   │   ├── art.js
│   │   ├── catalog.cjs
│   │   ├── engine.cjs
│   │   ├── index.html
│   │   ├── ladder.cjs
│   │   ├── matches.cjs
│   │   ├── physics.cjs
│   │   ├── preload.cjs
│   │   ├── presets.json
│   │   ├── profiles.cjs
│   │   ├── scoring.cjs
│   │   ├── service.cjs
│   │   ├── solo.cjs
│   │   ├── ui.js
│   │   └── workshop.js
│   ├── srpg/
│   │   ├── src/
│   │   │   ├── ui/
│   │   │   │   ├── action-process.js
│   │   │   │   ├── battle.js
│   │   │   │   ├── chat-messages.js
│   │   │   │   ├── designer-tab.js
│   │   │   │   ├── dom.js
│   │   │   │   ├── editors.js
│   │   │   │   ├── files.js
│   │   │   │   ├── llm-flow.js
│   │   │   │   ├── panel.js
│   │   │   │   ├── profiles-tab.js
│   │   │   │   ├── settings.js
│   │   │   │   └── story-flow.js
│   │   │   ├── ai-api.js
│   │   │   ├── commander.js
│   │   │   ├── commands.js
│   │   │   ├── context.js
│   │   │   ├── defaults.js
│   │   │   ├── designer.js
│   │   │   ├── engine.js
│   │   │   ├── exchange.js
│   │   │   ├── history.js
│   │   │   ├── llm.js
│   │   │   ├── manual.js
│   │   │   ├── narrator.js
│   │   │   ├── profiles.js
│   │   │   ├── st.js
│   │   │   ├── story.js
│   │   │   └── unit-lore.js
│   │   ├── index.html
│   │   ├── package.json
│   │   ├── preload.cjs
│   │   ├── README.md
│   │   ├── service.cjs
│   │   ├── session-store.cjs
│   │   ├── style.css
│   │   ├── tool-result.cjs
│   │   ├── ui.js
│   │   ├── upstream-manifest.json
│   │   └── UPSTREAM_README.md
│   ├── vcp-neon-game/
│   │   ├── js/
│   │   │   ├── audio.js
│   │   │   ├── config.js
│   │   │   ├── entities.js
│   │   │   ├── game.js
│   │   │   ├── main.js
│   │   │   ├── utils.js
│   │   │   └── weapons.js
│   │   ├── DEVLOG.md
│   │   ├── index.html
│   │   └── styles.css
│   ├── game.css
│   ├── game.html
│   └── game.js
├── Groupmodules/
│   ├── modes/
│   │   ├── gamePrompts.js
│   │   └── jevDecisionMode.js
│   ├── gameSessionOrchestrator.js
│   ├── groupchat.js
│   ├── groupChatUrl.js
│   ├── groupContextWindow.js
│   ├── groupHostedHistory.js
│   ├── grouprenderer.js
│   ├── groupRequest.js
│   ├── streamWatchdog.js
│   └── topicTitleManager.js
├── launchers/
│   ├── VCPChat-Launcher.sh
│   └── VCPChat-Launcher.vbs
├── Logmodules/
│   ├── log.css
│   ├── log.html
│   └── log.js
├── Loommodules/
│   ├── bookmark.html
│   ├── browser.html
│   ├── browser.js
│   ├── device-menu.html
│   ├── manager.html
│   ├── shell.html
│   ├── shield.html
│   └── shield.js
├── Memomodules/
│   ├── memo-graph.js
│   ├── memo-lab.css
│   ├── memo-lab.js
│   ├── memo-link-lab.js
│   ├── memo-maintenance.js
│   ├── memo-riverfix.css
│   ├── memo-riverfix.js
│   ├── memo-thread.css
│   ├── memo-thread.js
│   ├── memo-workbench.js
│   ├── memo.css
│   ├── memo.html
│   └── memo.js
├── migration/
│   ├── migrateAvatars.js
│   └── 头像迁移脚本readme.md
├── Mijiamodules/
│   ├── capabilities.json
│   ├── device-art.js
│   ├── device-controls.js
│   ├── mijia.css
│   ├── mijia.html
│   ├── mijia_bridge.py
│   ├── panel.js
│   └── window.js
├── modules/
│   ├── assistant/
│   │   └── assistant-rust-adapter.js
│   ├── bootstrap/
│   │   ├── bootstrap-marker.js
│   │   ├── command-invocation.js
│   │   ├── contracts.js
│   │   ├── diagnostic-report.js
│   │   ├── environment-doctor.js
│   │   ├── launch-protocol.js
│   │   ├── packed-runtime.js
│   │   ├── platform-process.js
│   │   ├── process-runner.js
│   │   ├── progress-protocol.js
│   │   ├── repair-manifest.js
│   │   ├── repair-planner.js
│   │   ├── runtime-closure.js
│   │   ├── update-downloader.js
│   │   └── update-manager.js
│   ├── chat/
│   │   ├── chartEmbedTransform.js
│   │   ├── chatContext.js
│   │   ├── chatContextPipeline.js
│   │   ├── chatDomRenderer.js
│   │   ├── chatHistoryMutationAuthority.js
│   │   ├── chatOperation.js
│   │   ├── chatPluginManifest.js
│   │   ├── chatPresentationSkin.js
│   │   ├── chatPresentationState.js
│   │   ├── chatRepository.js
│   │   ├── chatRequestBody.js
│   │   ├── chatSurface.js
│   │   ├── chatSurfaceSlots.js
│   │   ├── chatThemePlugin.js
│   │   ├── contentModes.js
│   │   ├── contentRuntime.js
│   │   ├── contentTransforms.js
│   │   ├── contextCompactionContinuity.js
│   │   ├── contextCompactionFidelity.js
│   │   ├── contextCompactionPrompts.js
│   │   ├── contextCompactionService.js
│   │   ├── contextCompactionState.js
│   │   ├── contextCompactionStream.js
│   │   ├── coreReplyRequest.js
│   │   ├── dailyNoteBody.js
│   │   ├── historyJsonEquality.js
│   │   ├── hostedNativeFc.js
│   │   ├── hostedToolFields.js
│   │   ├── hostedToolHistory.js
│   │   ├── mainChatStateAuthority.js
│   │   ├── outgoingUserMessage.js
│   │   ├── readingPositions.js
│   │   ├── sideChatSessionService.js
│   │   ├── singleChatRequestOrchestrator.js
│   │   ├── sleepStreamIdle.js
│   │   ├── streamTransientHistory.js
│   │   └── surfaceConversation.js
│   ├── deskpet/
│   │   ├── wake/
│   │   │   ├── assets.json
│   │   │   ├── coordinator.js
│   │   │   ├── keywords.js
│   │   │   ├── kwsWorker.js
│   │   │   ├── modelManager.js
│   │   │   ├── store.js
│   │   │   └── workerClient.js
│   │   ├── codexPet.js
│   │   ├── cubismCore.js
│   │   ├── edgeSnap.js
│   │   ├── expressionProfile.js
│   │   ├── feature.json
│   │   ├── fullscreenWatch.js
│   │   ├── idleChat.js
│   │   ├── idleRunner.js
│   │   ├── index.js
│   │   ├── live2dCapabilities.js
│   │   ├── live2dTextureOptimizer.js
│   │   ├── live2dWardrobe.js
│   │   ├── outfits.js
│   │   ├── petAssets.js
│   │   ├── petCommands.js
│   │   ├── petContext.js
│   │   ├── petControls.js
│   │   ├── petDisplays.js
│   │   ├── petGeometry.js
│   │   ├── petHandlers.js
│   │   ├── petIpc.js
│   │   ├── petMainBridge.js
│   │   ├── petMenus.js
│   │   ├── petMotion.js
│   │   ├── petPrefs.js
│   │   ├── petPreviews.js
│   │   ├── petProactive.js
│   │   ├── petSizing.js
│   │   ├── petState.js
│   │   ├── petStream.js
│   │   ├── petTray.js
│   │   ├── petVoice.js
│   │   ├── petWindow.js
│   │   ├── preloadApi.js
│   │   ├── sessionActivity.js
│   │   ├── settingsPage.js
│   │   ├── throwMotion.js
│   │   ├── wander.js
│   │   └── zipImport.js
│   ├── diagnostics/
│   │   └── bootProfile.js
│   ├── emotion/
│   │   ├── emotionDirector.js
│   │   ├── emotionPrompt.js
│   │   ├── emotionRules.js
│   │   ├── emotionTags.js
│   │   ├── emotionVocabulary.js
│   │   ├── moodState.js
│   │   └── portraitVariants.js
│   ├── game/
│   │   ├── doudizhu/
│   │   │   ├── cards.js
│   │   │   ├── decisionData.js
│   │   │   └── rules.js
│   │   ├── vtrade/
│   │   │   ├── client.js
│   │   │   ├── orchestrator.js
│   │   │   └── window.js
│   │   ├── gameResourceManager.js
│   │   ├── gameRuntime.js
│   │   ├── gameSeatResolver.js
│   │   └── gameToolAdapter.js
│   ├── ipc/
│   │   ├── dotnet/
│   │   │   └── LibreHardwareMonitorBridge/
│   │   │       └── Startup.cs
│   │   ├── agentHandlers.js
│   │   ├── applicationSender.js
│   │   ├── assistantHandlers.js
│   │   ├── browserHandlers.js
│   │   ├── canvasHandlers.js
│   │   ├── chartHandlers.js
│   │   ├── chatHandlers.js
│   │   ├── deepWikiHandlers.js
│   │   ├── desktopHandlers.js
│   │   ├── desktopMetrics.js
│   │   ├── desktopRemoteHandlers.js
│   │   ├── diceHandlers.js
│   │   ├── docxHandlers.js
│   │   ├── domainActivator.js
│   │   ├── embeddedAppHandlers.js
│   │   ├── emoticonHandlers.js
│   │   ├── fileDialogHandlers.js
│   │   ├── flowlockHandlers.js
│   │   ├── forumHandlers.js
│   │   ├── gameHandlers.js
│   │   ├── gitHandlers.js
│   │   ├── groupChatHandlers.js
│   │   ├── humanToolboxHandlers.js
│   │   ├── ipcContracts.js
│   │   ├── lazyDocxHandlers.js
│   │   ├── libreHardwareMonitorBridge.js
│   │   ├── localSttHandlers.js
│   │   ├── mainChatVoiceCoordinator.js
│   │   ├── memoHandlers.js
│   │   ├── mijiaHandlers.js
│   │   ├── modelCatalogHandlers.js
│   │   ├── modelTrajectoryHandlers.js
│   │   ├── musicDesktopLyrics.js
│   │   ├── musicEngineHandlers.js
│   │   ├── musicHandlers.js
│   │   ├── musicLyricsHandlers.js
│   │   ├── musicM3u.js
│   │   ├── musicWebdavHandlers.js
│   │   ├── notesHandlers.js
│   │   ├── projectForgeHandlers.js
│   │   ├── promptHandlers.js
│   │   ├── ragHandlers.js
│   │   ├── regexHandlers.js
│   │   ├── scholarHandlers.js
│   │   ├── senderLifetime.js
│   │   ├── settingsHandlers.js
│   │   ├── sideChatHandlers.js
│   │   ├── sidePaneIpcPolicy.js
│   │   ├── sourceHandlers.js
│   │   ├── sovitsHandlers.js
│   │   ├── stateSubscriptions.js
│   │   ├── tavernHandlers.js
│   │   ├── terminalHandlers.js
│   │   ├── textViewerPython.js
│   │   ├── themeHandlers.js
│   │   ├── topicLibraryHandlers.js
│   │   ├── topicMarkdownExport.js
│   │   ├── translatorHandlers.js
│   │   ├── voiceHandlers.js
│   │   ├── windowHandlers.js
│   │   └── workspaceHandlers.js
│   ├── loom/
│   │   ├── shield/
│   │   │   ├── index.js
│   │   │   ├── page.js
│   │   │   └── rules.js
│   │   ├── webcore/
│   │   │   ├── adapter-contract.js
│   │   │   ├── chrome-adapter.js
│   │   │   ├── comfyui-main-world-bridge.js
│   │   │   ├── comfyui-page-adapter.js
│   │   │   ├── electron-adapter.js
│   │   │   ├── index.js
│   │   │   ├── web-agent-entity-arbiter.js
│   │   │   ├── web-agent-page-core.js
│   │   │   ├── web-agent-page-runtime-core.js
│   │   │   ├── web-agent-protocol.js
│   │   │   └── web-agent-runtime-core.js
│   │   ├── browserCore.js
│   │   ├── browserProfile.js
│   │   ├── browserTransfer.js
│   │   ├── sideBrowserService.js
│   │   └── VCPLoomManager.js
│   ├── lyrics/
│   │   ├── decodeLyricText.js
│   │   ├── krcDecrypt.js
│   │   ├── lyricFetcherUnified.js
│   │   ├── lyricsMarkdown.js
│   │   ├── matchScore.js
│   │   ├── parserCore.js
│   │   ├── qrcDecrypt.js
│   │   └── sidecarLyrics.js
│   ├── messageImage/
│   │   ├── renderer/
│   │   │   ├── exportMath.js
│   │   │   ├── index.js
│   │   │   ├── layout.js
│   │   │   ├── livePreview.js
│   │   │   ├── pageFormats.js
│   │   │   ├── preview.css
│   │   │   ├── preview.js
│   │   │   └── shareImage.css
│   │   ├── captureDocument.mjs
│   │   ├── captureEngine.js
│   │   ├── captureHost.html
│   │   ├── captureSession.js
│   │   ├── cardBlocks.mjs
│   │   ├── feature.json
│   │   ├── index.js
│   │   ├── pagePlan.js
│   │   ├── preloadApi.js
│   │   └── stitch.js
│   ├── renderer/
│   │   ├── side-chat/
│   │   │   ├── attachments.js
│   │   │   ├── branch-rail.js
│   │   │   ├── branch-tree.js
│   │   │   ├── composer-state.js
│   │   │   ├── core-session.js
│   │   │   ├── draft-cache.js
│   │   │   ├── draft-store.js
│   │   │   ├── message-actions.js
│   │   │   ├── message-edit.js
│   │   │   ├── model-picker.js
│   │   │   ├── note-exporter.js
│   │   │   ├── persistence.js
│   │   │   ├── references.js
│   │   │   ├── scrolling.js
│   │   │   ├── shell.js
│   │   │   └── thought-map-modal.js
│   │   ├── agentEmotionFeed.js
│   │   ├── animation.js
│   │   ├── animationMountController.js
│   │   ├── appFeatures.js
│   │   ├── attachmentIngestPipeline.js
│   │   ├── attachmentModelAdapter.js
│   │   ├── attachmentSortable.js
│   │   ├── attachmentTransferCoordinator.js
│   │   ├── audioPlayer.js
│   │   ├── auxChatSession.js
│   │   ├── chartEmbedHost.js
│   │   ├── chat-header-style.js
│   │   ├── chatCoreClient.js
│   │   ├── chatCoreFinishEffects.js
│   │   ├── chatCoreStatus.js
│   │   ├── colorUtils.js
│   │   ├── composerCommands.js
│   │   ├── composerContextPressure.js
│   │   ├── composerModelSelect.js
│   │   ├── contentPipeline.js
│   │   ├── contentProcessor.js
│   │   ├── contextPressureReport.js
│   │   ├── dailyNoteCard.js
│   │   ├── desktopPushConsumer.js
│   │   ├── divIslandTagLiteral.js
│   │   ├── documentAnimationIslands.js
│   │   ├── documentContentSurface.js
│   │   ├── domBuilder.js
│   │   ├── domListenerOwner.js
│   │   ├── emoticonUrlFixer.js
│   │   ├── enhancedColorUtils.js
│   │   ├── fcDraft.js
│   │   ├── floatingSelectionButton.js
│   │   ├── floorProjection.js
│   │   ├── forwardMessageOwner.js
│   │   ├── historyRenderScheduler.js
│   │   ├── hljsMarkdownLanguage.js
│   │   ├── hostedToolCallRendering.js
│   │   ├── hostedToolSummary.js
│   │   ├── htmlThemeAdapter.js
│   │   ├── imageHandler.js
│   │   ├── inlineCodeTagGuard.js
│   │   ├── inlineDollarMath.js
│   │   ├── inputOptimization.js
│   │   ├── internalChatRenderer.js
│   │   ├── jevToolUse.js
│   │   ├── lazyToolRegistry.js
│   │   ├── liveFcCards.js
│   │   ├── mainAttachmentInteractions.js
│   │   ├── mainChatAttachmentOwner.js
│   │   ├── mainChatAuxiliaryEventOwner.js
│   │   ├── mainChatComposition.js
│   │   ├── mainChatCoreSubscription.js
│   │   ├── mainChatDomBindings.js
│   │   ├── mainChatDraftOwner.js
│   │   ├── mainChatFlowlockOwner.js
│   │   ├── mainChatPreview.js
│   │   ├── mainChatSendOwner.js
│   │   ├── mainChatSettingsOwner.js
│   │   ├── mainChatSettingsPresentationOwner.js
│   │   ├── mainChatThemeOwner.js
│   │   ├── markdownCodeDomainScanner.js
│   │   ├── markdownPolicy.js
│   │   ├── mathRenderer.js
│   │   ├── mediaLifecycle.js
│   │   ├── mentionAutocomplete.js
│   │   ├── messageAnimationIslands.js
│   │   ├── messageAttachmentDropZone.js
│   │   ├── messageAttachmentRenderer.js
│   │   ├── messageAttachmentTransfer.js
│   │   ├── messageAvatarPresenter.js
│   │   ├── messageContextMenu.js
│   │   ├── messageContextVisibility.js
│   │   ├── messageEditAttachmentBar.js
│   │   ├── messageInteraction.js
│   │   ├── messageLayoutCache.js
│   │   ├── messagePreviewText.js
│   │   ├── messageScopedStyles.js
│   │   ├── messageSummaryViewer.js
│   │   ├── messageTextPolicy.js
│   │   ├── messageVisibilityTransaction.js
│   │   ├── messenger-presentation.js
│   │   ├── middleClickHandler.js
│   │   ├── model-picker-popup.js
│   │   ├── offscreenDomWindow.js
│   │   ├── ownedPreloadSubscription.js
│   │   ├── peleDiagramRenderer.js
│   │   ├── peleDiagramViewer.js
│   │   ├── peleRepair.js
│   │   ├── pretext-bridge.js
│   │   ├── pretext.bundle.js
│   │   ├── pretext.esm.js
│   │   ├── pretextEstimateQueue.js
│   │   ├── projectForgeTopicSurface.js
│   │   ├── proseLinks.js
│   │   ├── renderDependencies.js
│   │   ├── renderSessionAuthority.js
│   │   ├── renderTemplateCache.js
│   │   ├── renderTemplateCompiler.js
│   │   ├── renderWorker.js
│   │   ├── renderWorkerClient.js
│   │   ├── renderWorkerRuntime.js
│   │   ├── sideChatSurfaceOwner.js
│   │   ├── sideChatWiring.js
│   │   ├── sidePaneCommands.js
│   │   ├── sidePaneHostBindings.js
│   │   ├── sidePaneLauncherWiring.js
│   │   ├── sidePaneWiring.js
│   │   ├── sidePaneWorkspaceServices.js
│   │   ├── streamBudget.js
│   │   ├── streamIslandGate.js
│   │   ├── streamManager.js
│   │   ├── streamProjectionRuntime.js
│   │   ├── streamSpeech.js
│   │   ├── streamSpeechOwner.js
│   │   ├── streamStableBoundary.js
│   │   ├── streamTailRenderer.js
│   │   ├── strictAnimationIsland.js
│   │   ├── surfaceTaskOwner.js
│   │   ├── toolBatchDomains.js
│   │   ├── toolBatchRegions.js
│   │   ├── toolCallSummaryExtractor.js
│   │   ├── toolCardHistoryEdit.js
│   │   ├── toolDataHtml.js
│   │   ├── toolPayloadViewerCore.js
│   │   ├── toolPresentation.js
│   │   ├── toolRequestMarkers.js
│   │   ├── toolRequestScanner.js
│   │   ├── toolResultRegions.js
│   │   ├── topicAdmissionQueueView.js
│   │   ├── topicSelectionReadiness.js
│   │   ├── ttsSurfaceOwner.js
│   │   ├── unconfirmedSubmits.js
│   │   ├── vcpDocumentScanner.js
│   │   ├── vcpParseContext.js
│   │   └── visibilityOptimizer.js
│   ├── scholar/
│   │   ├── agent.js
│   │   ├── index.html
│   │   ├── indexReview.mjs
│   │   ├── library.js
│   │   ├── mineru.js
│   │   ├── pandoc.js
│   │   ├── paperFind.mjs
│   │   ├── paperStore.js
│   │   ├── scholar.css
│   │   ├── scholar.mjs
│   │   ├── semanticIndex.js
│   │   ├── sources.js
│   │   ├── tagKey.js
│   │   ├── taskApi.js
│   │   ├── taskDispatch.js
│   │   ├── tasks.js
│   │   ├── translate.js
│   │   └── withdraw.js
│   ├── scriptorium/
│   │   ├── fileAccess/
│   │   │   └── index.js
│   │   ├── markdownFiles/
│   │   │   └── index.js
│   │   ├── pdfFiles/
│   │   │   ├── edit.js
│   │   │   ├── fonts.js
│   │   │   └── index.js
│   │   ├── sheetFiles/
│   │   │   └── index.js
│   │   ├── viewFiles/
│   │   │   └── index.js
│   │   ├── webPages/
│   │   │   └── index.js
│   │   ├── atomicReplace.js
│   │   ├── dropOpen.js
│   │   ├── externalLibrary.js
│   │   ├── fileTypes.js
│   │   ├── fileViews.js
│   │   ├── libraryFileOps.js
│   │   ├── remotePaths.js
│   │   ├── textEncoding.js
│   │   └── viewerAppearance.js
│   ├── services/
│   │   ├── chatDataService/
│   │   │   ├── client.js
│   │   │   ├── index.js
│   │   │   └── lifecycle.js
│   │   ├── agentPortraitImages.js
│   │   ├── agentTopicTitle.js
│   │   ├── applicationMenus.js
│   │   ├── asyncResultDelivery.js
│   │   ├── attachmentDialogState.js
│   │   ├── attachmentEditSessionManager.js
│   │   ├── attachmentFrames.js
│   │   ├── attachmentReferenceIndex.js
│   │   ├── audioEngineEndpoint.js
│   │   ├── audioEngineLauncher.js
│   │   ├── audioEngineOrphan.js
│   │   ├── audioEngineSupervisor.js
│   │   ├── chartDataSourceService.js
│   │   ├── chartEmbedProtocol.js
│   │   ├── chartService.js
│   │   ├── chatCoreEffects.js
│   │   ├── chatCoreGroup.js
│   │   ├── chatCoreHost.js
│   │   ├── chatCoreMaterials.js
│   │   ├── chatCoreRuntime.js
│   │   ├── chatReplyFinish.js
│   │   ├── childWindowSupport.js
│   │   ├── composerDraftStore.js
│   │   ├── conversationContext.js
│   │   ├── conversationOverrides.js
│   │   ├── coreHistoryWriter.js
│   │   ├── deepWikiService.js
│   │   ├── desktopTaskNotification.js
│   │   ├── desktopVisibility.js
│   │   ├── dotGitPath.js
│   │   ├── embeddedAppSessionManager.js
│   │   ├── flowlockClaims.js
│   │   ├── flowlockService.js
│   │   ├── gameService.js
│   │   ├── gitService.js
│   │   ├── gitWatcher.js
│   │   ├── globalJevService.js
│   │   ├── groupchatCast.js
│   │   ├── historyMutationQueue.js
│   │   ├── jevClient.js
│   │   ├── legacyQueueImport.js
│   │   ├── mainLifecycle.js
│   │   ├── musicGrooveBus.js
│   │   ├── networkNotesCacheStore.js
│   │   ├── newsFeed.js
│   │   ├── pdfAttachmentService.js
│   │   ├── pdfRasterizer.js
│   │   ├── pdfRegionLayout.mjs
│   │   ├── pluginAgentOperationService.js
│   │   ├── portraitOptimizer.js
│   │   ├── preloadPaths.js
│   │   ├── replyEffectsLedger.js
│   │   ├── scriptoriumAgentControlService.js
│   │   ├── scriptoriumFontCacheService.js
│   │   ├── scriptoriumImportService.js
│   │   ├── scriptoriumPptxImportService.js
│   │   ├── senderTaskRegistry.js
│   │   ├── sourceService.js
│   │   ├── textViewerRestoreStore.js
│   │   ├── textViewerSession.js
│   │   ├── themePreviewVariables.js
│   │   ├── topicArchiveHost.js
│   │   ├── topicArchiveLocation.js
│   │   ├── topicArchiveTransaction.js
│   │   ├── topicAutoTitle.js
│   │   ├── topicCategories.js
│   │   ├── topicClassificationBatch.js
│   │   ├── topicClassificationProjection.js
│   │   ├── topicConversationResolver.js
│   │   ├── topicHistoryCache.js
│   │   ├── topicLibraryQuery.js
│   │   ├── topicMarkerMigration.js
│   │   ├── topicMarkerStore.js
│   │   ├── topicMessageAdmissionStore.js
│   │   ├── topicOutline.js
│   │   ├── topicOutlineBatch.js
│   │   ├── topicRiverQuote.js
│   │   ├── topicSponsorDelivery.js
│   │   ├── topicSubmission.js
│   │   ├── turnBookmarks.js
│   │   ├── vcpComplete.js
│   │   ├── vcpLogConnection.js
│   │   ├── virtualTopics.js
│   │   ├── windowAppIds.js
│   │   ├── windowPinService.js
│   │   ├── windowService.js
│   │   ├── windowStateService.js
│   │   ├── workspaceIndex.js
│   │   └── workspacePromptPlaceholders.js
│   ├── settings/
│   │   ├── render/
│   │   │   ├── canonical-row.js
│   │   │   ├── field-renderer.js
│   │   │   ├── shared.js
│   │   │   └── widgets.js
│   │   ├── schema/
│   │   │   ├── advanced-features.js
│   │   │   ├── appearance-settings.js
│   │   │   ├── jev-service.js
│   │   │   ├── kernel.js
│   │   │   ├── local-stt-panel.js
│   │   │   ├── quick-actions.js
│   │   │   ├── render-settings.js
│   │   │   ├── selection-assistant.js
│   │   │   ├── server-connection.js
│   │   │   ├── sidebar-surfaces.js
│   │   │   ├── tts-cache-panel.js
│   │   │   ├── user-identity.js
│   │   │   ├── voice-settings.js
│   │   │   └── workspace-management.js
│   │   ├── extensions.js
│   │   ├── schema-surface.js
│   │   ├── store.js
│   │   └── value-semantics.js
│   ├── shared/
│   │   ├── attachment-edit-modal.js
│   │   ├── brace-path-mentions.js
│   │   ├── chatFontPresets.js
│   │   ├── close-confirm-modal.js
│   │   ├── code-context-format.js
│   │   ├── defaultAvatar.js
│   │   ├── embeddedAppAllowlist.js
│   │   ├── messagePlainText.js
│   │   ├── messagePlainText.mjs
│   │   ├── modal-shell.js
│   │   ├── oversize-file-modal.js
│   │   ├── source-link-helper.js
│   │   ├── text-zoom-modal.js
│   │   ├── topicOrder.js
│   │   ├── topicTitleInput.js
│   │   └── topicUnread.js
│   ├── ui-system/
│   │   ├── conversation-status-panel/
│   │   │   ├── branch-dialogs.js
│   │   │   ├── commit-dialog.js
│   │   │   ├── dom.js
│   │   │   ├── floating.js
│   │   │   ├── git-actions.js
│   │   │   ├── git-graph.js
│   │   │   ├── helpers.js
│   │   │   ├── push-dialog.js
│   │   │   └── sections.js
│   │   ├── next-shell/
│   │   │   ├── account-menu-controller.js
│   │   │   ├── app-tab-host.js
│   │   │   ├── assistant-search-controller.js
│   │   │   ├── creation-controller.js
│   │   │   ├── embedded-app-controller.js
│   │   │   ├── escape-dispatcher.js
│   │   │   ├── launchpad-controller.js
│   │   │   ├── launchpad-icon-art.js
│   │   │   ├── launchpad-icons.js
│   │   │   ├── next-shell-controller.js
│   │   │   ├── notification-menu-controller.js
│   │   │   ├── overlay-coordinator.js
│   │   │   └── topbar-weather.js
│   │   ├── settings/
│   │   │   ├── agent-disclosures.js
│   │   │   ├── agent-model-picker-directory.js
│   │   │   ├── agent-model-picker.js
│   │   │   ├── appearance-ranges.js
│   │   │   ├── appearance-toggles.js
│   │   │   ├── autosave.js
│   │   │   ├── bridge-shared.js
│   │   │   ├── dependent-rows.js
│   │   │   ├── field-registry.js
│   │   │   ├── forum-controls.js
│   │   │   ├── global-input-upgrades.js
│   │   │   ├── global-language-rows.js
│   │   │   ├── group-slots.js
│   │   │   ├── home-controls.js
│   │   │   ├── identity-controls.js
│   │   │   ├── input-cadence.js
│   │   │   ├── marker-registry.js
│   │   │   ├── pipeline.js
│   │   │   ├── render-visibility.js
│   │   │   ├── save-coordinator.js
│   │   │   ├── section-ownership.js
│   │   │   ├── select-projection.js
│   │   │   ├── settings-sidebar-runtime.js
│   │   │   ├── settings-sidebar-slots.js
│   │   │   └── settings-sidebar-surface.js
│   │   ├── side-pane/
│   │   │   ├── code-viewer/
│   │   │   │   ├── diff-view.js
│   │   │   │   ├── editor.js
│   │   │   │   ├── file-read.js
│   │   │   │   ├── helpers.js
│   │   │   │   └── picker.js
│   │   │   ├── git/
│   │   │   │   ├── cards.js
│   │   │   │   ├── context-menu.js
│   │   │   │   ├── diff-model.js
│   │   │   │   └── git-view.js
│   │   │   ├── plan-detail/
│   │   │   │   ├── node-view.js
│   │   │   │   ├── page-navigation.js
│   │   │   │   ├── project-picker.js
│   │   │   │   └── topic-activity.js
│   │   │   ├── tab-types/
│   │   │   │   ├── appearance.js
│   │   │   │   ├── browser.js
│   │   │   │   ├── chat.js
│   │   │   │   ├── code-viewer.js
│   │   │   │   ├── lazy-provider.js
│   │   │   │   ├── model-trajectory.js
│   │   │   │   ├── notifications.js
│   │   │   │   ├── plan-detail.js
│   │   │   │   ├── terminal.js
│   │   │   │   └── tool-output.js
│   │   │   ├── appearanceSideProvider.js
│   │   │   ├── browserLibrary.js
│   │   │   ├── browserNative.js
│   │   │   ├── browserSideProvider.js
│   │   │   ├── codeViewerSideProvider.js
│   │   │   ├── menu-position.js
│   │   │   ├── modelTrajectoryModel.js
│   │   │   ├── modelTrajectorySideProvider.js
│   │   │   ├── planDetailSideProvider.js
│   │   │   ├── portrait-display.js
│   │   │   ├── portrait-features.js
│   │   │   ├── portrait-media.js
│   │   │   ├── selection-reference.js
│   │   │   ├── side-pane-controller.js
│   │   │   ├── side-pane-dormancy.js
│   │   │   ├── side-pane-entries.js
│   │   │   ├── side-pane-focus.js
│   │   │   ├── side-pane-launcher-portrait.js
│   │   │   ├── side-pane-launcher.js
│   │   │   ├── side-pane-occurrence.js
│   │   │   ├── side-pane-persistence.js
│   │   │   ├── side-pane-resizer-owner.js
│   │   │   ├── side-pane-shortcuts.js
│   │   │   ├── side-pane-state.js
│   │   │   ├── side-pane-tab-close-owner.js
│   │   │   ├── side-pane-tab-dnd.js
│   │   │   ├── side-pane-tab-menu.js
│   │   │   ├── side-pane-tab-overview.js
│   │   │   ├── side-pane-tab-registry.js
│   │   │   ├── side-pane-tab-strip.js
│   │   │   ├── side-pane-tab-utils.js
│   │   │   ├── side-pane-types.js
│   │   │   ├── side-pane-visibility.js
│   │   │   ├── terminalAppearance.js
│   │   │   ├── terminalDataTransform.js
│   │   │   ├── terminalLinks.js
│   │   │   ├── terminalPanel.js
│   │   │   ├── terminalPixelScroll.js
│   │   │   ├── terminalPoolEntries.js
│   │   │   ├── terminalPromptLine.js
│   │   │   ├── terminalSearchHighlights.js
│   │   │   ├── terminalSideProvider.js
│   │   │   ├── terminalTabIds.js
│   │   │   ├── terminalTheme.js
│   │   │   └── toolOutputSideProvider.js
│   │   ├── sources/
│   │   │   ├── conversation-current.js
│   │   │   ├── git-changes.js
│   │   │   ├── git-workspace.js
│   │   │   ├── projectforge-changes.js
│   │   │   └── terminal-command-runs.js
│   │   ├── agent-portrait-settings.js
│   │   ├── appearance-engine.js
│   │   ├── appearance-profile-runtime.js
│   │   ├── appearance-studio.js
│   │   ├── ask-nova-modal.js
│   │   ├── avatar-picker.js
│   │   ├── chat-back-to-bottom.js
│   │   ├── chat-composer-inset.js
│   │   ├── chat-navigation-idle.js
│   │   ├── component-manifest.js
│   │   ├── component-showcase.html
│   │   ├── component-showcase.js
│   │   ├── contribution-registry.js
│   │   ├── conversation-scope.js
│   │   ├── conversation-status-panel.js
│   │   ├── conversation-turn-navigator.js
│   │   ├── floating-window.js
│   │   ├── git-file-diff.js
│   │   ├── git-graph-layout.js
│   │   ├── interactive-chat-app.js
│   │   ├── lifecycle-inspector.js
│   │   ├── lifecycle-scope.js
│   │   ├── line-diff.js
│   │   ├── lucide-adapter.js
│   │   ├── material-runtime.js
│   │   ├── message-file-changes.js
│   │   ├── music-capsule.js
│   │   ├── next-ui-apps.js
│   │   ├── performance-recorder.js
│   │   ├── project-plan-model.js
│   │   ├── settings-bridge.js
│   │   ├── settlement.js
│   │   ├── shared-source.js
│   │   ├── showcase-settings.js
│   │   ├── sidebar-resizer.js
│   │   ├── standalone-chat-app.js
│   │   ├── startup-theme-gate.js
│   │   ├── state-channel.js
│   │   ├── surface-controller.js
│   │   ├── task-handle.js
│   │   ├── text-escape.js
│   │   ├── theme-runtime.js
│   │   ├── tool-record-viewer-modal.js
│   │   ├── turn-bookmarks.js
│   │   ├── typed-field-owners.js
│   │   ├── ui-surface-policy.js
│   │   ├── vcp-main-ui-runtime.js
│   │   ├── vcp-ui.js
│   │   ├── webawesome-adapter.js
│   │   ├── webawesome-comparison.js
│   │   └── webawesome-runtime-manifest.js
│   ├── uiux/
│   │   ├── generated/
│   │   │   ├── adapters/
│   │   │   │   ├── assistant-runtime.js
│   │   │   │   ├── forum-config.js
│   │   │   │   ├── rust-assistant.js
│   │   │   │   └── settings.js
│   │   │   ├── lab/
│   │   │   │   └── primitive-lab.js
│   │   │   ├── primitives/
│   │   │   │   ├── agent-model-picker.js
│   │   │   │   ├── agent-preset-row.js
│   │   │   │   ├── agent-preset-seat.js
│   │   │   │   ├── button.js
│   │   │   │   ├── choice.js
│   │   │   │   ├── color-pair.js
│   │   │   │   ├── connection-banner.js
│   │   │   │   ├── diff-block.js
│   │   │   │   ├── directory-browser.js
│   │   │   │   ├── disclosure-row.js
│   │   │   │   ├── field.js
│   │   │   │   ├── font-size-row.js
│   │   │   │   ├── hover-card.js
│   │   │   │   ├── input.js
│   │   │   │   ├── language-row.js
│   │   │   │   ├── menu.js
│   │   │   │   ├── modal.js
│   │   │   │   ├── numeric-stepper-row.js
│   │   │   │   ├── onboarding-surface.js
│   │   │   │   ├── pill.js
│   │   │   │   ├── popup-select.js
│   │   │   │   ├── range.js
│   │   │   │   ├── risk-confirmation.js
│   │   │   │   ├── select.js
│   │   │   │   ├── semantic-icon.js
│   │   │   │   ├── state-dot.js
│   │   │   │   ├── toast.js
│   │   │   │   ├── toggle.js
│   │   │   │   └── tooltip.js
│   │   │   ├── providers/
│   │   │   │   └── theme.js
│   │   │   ├── runtime/
│   │   │   │   ├── dom-renderer.js
│   │   │   │   ├── scope.js
│   │   │   │   └── service-registry.js
│   │   │   ├── browser-entry.js
│   │   │   ├── contracts.js
│   │   │   └── index.js
│   │   └── runtime/
│   │       └── dom-renderer.js
│   ├── utils/
│   │   ├── agentConfigManager.js
│   │   ├── appSettingsManager.js
│   │   ├── atomicReplace.js
│   │   ├── speakerIdentity.js
│   │   ├── translationContract.js
│   │   ├── vcpServerRoutes.js
│   │   └── vcpServerRoutes.mjs
│   ├── voice/
│   │   ├── localStt/
│   │   │   ├── assets.json
│   │   │   ├── localSttService.js
│   │   │   ├── modelManager.js
│   │   │   └── sttWorker.js
│   │   ├── audioRecorder.js
│   │   ├── chatVoiceComposer.js
│   │   ├── gsvPresets.js
│   │   ├── passiveVoiceSentinel.js
│   │   ├── speechDirectiveMatcher.js
│   │   ├── voice-input-engine-adapter.js
│   │   ├── voiceChatSessions.js
│   │   ├── voiceComposerView.js
│   │   ├── voiceWaveform.js
│   │   └── wavAudioEncoder.js
│   ├── warpedFieldAtlas/
│   │   ├── renderer/
│   │   │   ├── atlas-3d.mjs
│   │   │   ├── atlas-app.js
│   │   │   ├── atlas.css
│   │   │   ├── explore-3d.mjs
│   │   │   ├── flight-3d.mjs
│   │   │   ├── hud-3d.mjs
│   │   │   ├── index.js
│   │   │   ├── layout-3d.mjs
│   │   │   ├── metric-slice.mjs
│   │   │   ├── replay-measures.mjs
│   │   │   ├── replay-player.mjs
│   │   │   ├── replay-record.mjs
│   │   │   ├── replay-show.mjs
│   │   │   ├── replay-stages.mjs
│   │   │   ├── replay.css
│   │   │   ├── window-controller.mjs
│   │   │   ├── window.html
│   │   │   └── window.js
│   │   ├── feature.json
│   │   ├── index.js
│   │   └── preloadApi.js
│   ├── agentMood.js
│   ├── appFeatures.js
│   ├── chatManager.js
│   ├── chatRequestError.js
│   ├── contextSanitizer.js
│   ├── DASP.txt
│   ├── diagnosticsSnapshot.js
│   ├── emoticonManager.js
│   ├── event-listeners.js
│   ├── fileManager.js
│   ├── filterManager.js
│   ├── global-settings-manager.js
│   ├── hostHooks.js
│   ├── image-viewer.css
│   ├── image-viewer.html
│   ├── image-viewer.js
│   ├── inputEnhancer.js
│   ├── interruptHandler.js
│   ├── itemListManager.js
│   ├── launchMarks.js
│   ├── lyricFetcher.js
│   ├── mainChatCommands.js
│   ├── messageRenderer.js
│   ├── modelTrajectory.js
│   ├── modelUsageTracker.js
│   ├── musicLibraryScanner.js
│   ├── musicLibraryWatch.js
│   ├── musicLyricsTranslate.js
│   ├── musicPlaylistPrompt.js
│   ├── musicScannerWorker.js
│   ├── musicTagText.js
│   ├── musicThumbar.js
│   ├── musicTrackMatch.js
│   ├── musicWindowBounds.js
│   ├── notificationCenter.js
│   ├── notificationRenderer.js
│   ├── searchManager.js
│   ├── settingsManager.js
│   ├── SovitsTTS.js
│   ├── speechRecognizer.js
│   ├── stabilityLog.js
│   ├── tavernRulesEngine.js
│   ├── text-viewer.html
│   ├── text-viewer.js
│   ├── toolRecordReader.js
│   ├── topicListManager.js
│   ├── topicMarkerModal.js
│   ├── topicSummarizer.js
│   ├── topTabManager.js
│   ├── trayManager.js
│   ├── ui-helpers.js
│   ├── uiManager.js
│   ├── weatherService.js
│   └── webdavManager.js
├── Musicmodules/
│   ├── desktop-lyrics/
│   │   ├── desktop-lyrics.css
│   │   ├── desktop-lyrics.html
│   │   └── desktop-lyrics.js
│   ├── music-archive/
│   │   ├── AGENTS.md
│   │   ├── archive-caption.js
│   │   ├── archive-grid.js
│   │   ├── archive-index.js
│   │   ├── archive-list.css
│   │   ├── archive-list.js
│   │   ├── archive-lyrics.css
│   │   ├── archive-lyrics.js
│   │   ├── archive-model.js
│   │   ├── archive-scene.js
│   │   ├── archive-tuning.css
│   │   ├── archive-view.js
│   │   ├── archive-wall.css
│   │   ├── archive-wall.js
│   │   ├── archive.css
│   │   ├── prism-mirror-actions.js
│   │   ├── prism-mirror-crystal.js
│   │   ├── prism-mirror-detail.css
│   │   ├── prism-mirror-home.css
│   │   ├── prism-mirror-markup.js
│   │   ├── prism-mirror-sprites.js
│   │   ├── prism-mirror-subviews.js
│   │   ├── prism-mirror-view.js
│   │   ├── prism-mirror-webgl.js
│   │   └── prism-mirror.css
│   ├── music-dock/
│   │   ├── AGENTS.md
│   │   ├── music-dialog.js
│   │   ├── music-dock-drawer-width.js
│   │   ├── music-dock-drawer.css
│   │   ├── music-dock-fluid.js
│   │   ├── music-dock-icons.js
│   │   ├── music-dock-palette.js
│   │   ├── music-dock-panel.css
│   │   ├── music-dock-queue.js
│   │   ├── music-dock-stage-settings.js
│   │   ├── music-dock.css
│   │   ├── music-dock.js
│   │   ├── music-fluid-kit.css
│   │   ├── music-fluid-kit.js
│   │   ├── music-fluid-marker.js
│   │   ├── music-fluid-select.js
│   │   ├── music-fluid-surfaces.css
│   │   ├── music-playlist-picker.css
│   │   ├── music-playlist-picker.js
│   │   └── music-toast.js
│   ├── music-intro/
│   │   ├── music-intro.css
│   │   └── music-intro.js
│   ├── music-stage/
│   │   ├── assets/
│   │   │   ├── coast-rock.js
│   │   │   └── CREDITS.md
│   │   ├── modes/
│   │   │   ├── cadenza-manager.js
│   │   │   ├── clockwork-manager.js
│   │   │   ├── clockwork.css
│   │   │   ├── diorama-camera.js
│   │   │   ├── diorama-director.js
│   │   │   ├── diorama-events.js
│   │   │   ├── diorama-lyrics.js
│   │   │   ├── diorama-manager.js
│   │   │   ├── diorama-optics.js
│   │   │   ├── diorama-world.js
│   │   │   ├── fogpane-manager.js
│   │   │   ├── fogpane.css
│   │   │   ├── fume-manager.js
│   │   │   ├── groupchat-manager.js
│   │   │   ├── groupchat.css
│   │   │   ├── hanabi-manager.js
│   │   │   ├── hanabi.css
│   │   │   ├── impression-manager.js
│   │   │   ├── impression.css
│   │   │   ├── inkdraft-figures.js
│   │   │   ├── inkdraft-manager.js
│   │   │   ├── inkdraft-pixi.js
│   │   │   ├── inkdraft.css
│   │   │   ├── kowloon-alley.js
│   │   │   ├── kowloon-city.js
│   │   │   ├── kowloon-layout.js
│   │   │   ├── kowloon-manager.js
│   │   │   ├── kowloon-sandbox.js
│   │   │   ├── kowloon-shared.js
│   │   │   ├── kowloon-signs.js
│   │   │   ├── kowloon-skyline.js
│   │   │   ├── lumiere-manager.js
│   │   │   ├── lumiere.css
│   │   │   ├── luminous-manager.js
│   │   │   ├── mv-atmos.js
│   │   │   ├── mv-board.js
│   │   │   ├── mv-director.js
│   │   │   ├── mv-engine.js
│   │   │   ├── mv-manager.js
│   │   │   ├── mv-motifs.js
│   │   │   ├── mv-plates-3d.js
│   │   │   ├── mv-plates-corridor.js
│   │   │   ├── mv-plates-credits.js
│   │   │   ├── mv-plates-extra.js
│   │   │   ├── mv-plates-film.js
│   │   │   ├── mv-plates-form.js
│   │   │   ├── mv-plates-more.js
│   │   │   ├── mv-plates-window.js
│   │   │   ├── mv-plates.js
│   │   │   ├── mv.css
│   │   │   ├── orbit-manager.js
│   │   │   ├── orbit.css
│   │   │   ├── partita-manager.js
│   │   │   ├── poster-plates-more.js
│   │   │   ├── poster-plates.js
│   │   │   ├── signal-manager.js
│   │   │   ├── signal.css
│   │   │   ├── sonnet-manager.js
│   │   │   ├── sonnet-pixi-core.js
│   │   │   ├── stage-lyric-decor.js
│   │   │   ├── stage-lyric-layout.js
│   │   │   ├── stage-lyric-performance.css
│   │   │   ├── stage-lyric-performance.js
│   │   │   ├── stage-mode-utils.js
│   │   │   ├── stage-pixi-effects.js
│   │   │   ├── stage-starbloom.js
│   │   │   ├── tempera-manager.js
│   │   │   ├── tempera-pixi-core.js
│   │   │   ├── tunnel-manager.js
│   │   │   └── tunnel.css
│   │   ├── AGENTS.md
│   │   ├── DIORAMA-DIRECTION.md
│   │   ├── LYRIC-PERFORMANCE-PORT.md
│   │   ├── music-stage-advanced-modes.js
│   │   ├── music-stage-config.js
│   │   ├── music-stage-core-modes.css
│   │   ├── music-stage-edge.js
│   │   ├── music-stage-host.js
│   │   ├── music-stage-modes.js
│   │   ├── music-stage-pixi-3d.css
│   │   ├── music-stage-runtime.js
│   │   ├── music-stage-settings.css
│   │   ├── music-stage.css
│   │   └── OPTICAL-PORT.md
│   ├── music-theme/
│   │   ├── music-classic-list.js
│   │   ├── music-motion.js
│   │   ├── music-prism-skin.css
│   │   ├── music-prism-skin.js
│   │   ├── music-prism-tokens.css
│   │   ├── music-skin.css
│   │   ├── music-skin.js
│   │   ├── music-stage-skin.css
│   │   └── music-tokens.css
│   ├── AGENTS.md
│   ├── architecture.json
│   ├── music-ambient-pixi.js
│   ├── music-app-hooks.js
│   ├── music-channels.js
│   ├── music-desktop-lyrics.js
│   ├── music-device-sound.js
│   ├── music-dupes.js
│   ├── music-effects.js
│   ├── music-eq-presets.js
│   ├── music-error-text.js
│   ├── music-folders.js
│   ├── music-goto.js
│   ├── music-likes.js
│   ├── music-lyrics-ai.js
│   ├── music-lyrics.js
│   ├── music-m3u.js
│   ├── music-menu-order.js
│   ├── music-modal-focus.js
│   ├── music-output.js
│   ├── music-player.js
│   ├── music-queue-undo.js
│   ├── music-radio.js
│   ├── music-sidebar.js
│   ├── music-sleep.js
│   ├── music-smart.js
│   ├── music-spectrum.js
│   ├── music-stats-view.css
│   ├── music-stats-view.js
│   ├── music-stats.js
│   ├── music-track-file.js
│   ├── music-track-order.js
│   ├── music-ui.js
│   ├── music-utils.js
│   ├── music-visualizer.js
│   ├── music-webdav.js
│   ├── music-window-title.js
│   ├── music-window-visibility.js
│   ├── music.css
│   ├── music.html
│   ├── music.js
│   ├── README.md
│   ├── socket.io.min.js
│   └── STAGE_UPDATE_NOTES.md
├── NativeSpalash/
│   ├── src/
│   │   └── main.rs
│   ├── build.rs
│   ├── build_and_deploy.bat
│   └── Cargo.toml
├── Newsmodules/
│   ├── news.css
│   ├── news.html
│   ├── panel.js
│   └── window.js
├── Notemodules/
│   ├── notemini.css
│   ├── notemini.html
│   ├── notemini.js
│   ├── notes.css
│   ├── notes.html
│   └── notes.js
├── PluginManagerModules/
│   ├── plugin-manager.css
│   ├── plugin-manager.html
│   └── plugin-manager.js
├── preloads/
│   ├── api/
│   │   ├── agents.js
│   │   ├── askNova.js
│   │   ├── assistant.js
│   │   ├── browser.js
│   │   ├── canvas.js
│   │   ├── chartEmbed.js
│   │   ├── chat.js
│   │   ├── desktop.js
│   │   ├── dice.js
│   │   ├── embeddedApps.js
│   │   ├── emoticons.js
│   │   ├── features.js
│   │   ├── files.js
│   │   ├── flowlock.js
│   │   ├── forum.js
│   │   ├── game.js
│   │   ├── groupChat.js
│   │   ├── humanToolbox.js
│   │   ├── localStt.js
│   │   ├── loom.js
│   │   ├── memo.js
│   │   ├── mijia.js
│   │   ├── modelTrajectory.js
│   │   ├── music.js
│   │   ├── notes.js
│   │   ├── plugins.js
│   │   ├── projectForge.js
│   │   ├── prompts.js
│   │   ├── rag.js
│   │   ├── settings.js
│   │   ├── sideChat.js
│   │   ├── state.js
│   │   ├── tavern.js
│   │   ├── terminal.js
│   │   ├── theme.js
│   │   ├── vcpLog.js
│   │   ├── voice.js
│   │   ├── window.js
│   │   └── workspaces.js
│   ├── behaviors/
│   │   ├── embeddedSurface.js
│   │   └── pinButton.js
│   ├── core/
│   │   ├── define.js
│   │   ├── expose.js
│   │   └── registry.js
│   ├── chart.js
│   ├── chat.js
│   ├── desktop.js
│   ├── docx.js
│   ├── loom-page.js
│   ├── loom.js
│   ├── loomBookmark.js
│   ├── loomBrowser.js
│   ├── README.md
│   ├── scholar.js
│   ├── shield.js
│   ├── topic-library.js
│   ├── utility.js
│   └── voice-input-capture.js
├── ProjectForgemodules/
│   ├── projectforge-blueprint.js
│   ├── projectforge-git.js
│   ├── projectforge-layout.js
│   ├── projectforge-plan.css
│   ├── projectforge-plan.js
│   ├── projectforge-sidetabs.js
│   ├── projectforge-source.js
│   ├── projectforge.css
│   ├── projectforge.html
│   └── projectforge.js
├── Promptmodules/
│   ├── IMPROVEMENTS.md
│   ├── modular-prompt-module.js
│   ├── original-prompt-module.js
│   ├── preset-prompt-module.js
│   ├── prompt-manager.js
│   ├── prompt-modules.css
│   └── README.md
├── public/
│   └── assets/
│       └── themes/
│           └── default/
│               ├── default.json
│               └── theme.config.json
├── RAGmodules/
│   ├── rag-observer-config.js
│   ├── RAG_Observer.css
│   ├── RAG_Observer.html
│   ├── RAG_Observer.js
│   └── RAG_Overlay.html
├── RMMusic/
│   └── NORD/
│       ├── Music Player/
│       │   └── NORD Dark Music Player.ini
│       ├── Volume Control/
│       │   ├── Bright Volume Control.ini
│       │   └── Dark Volume Control.ini
│       └── Config.ini
├── rust_assistant_engine/
│   ├── src/
│   │   ├── capture.rs
│   │   ├── capture_linux_wayland.rs
│   │   ├── capture_linux_x11.rs
│   │   ├── capture_linux_x11_event.rs
│   │   ├── capture_macos.rs
│   │   ├── linux_platform.rs
│   │   ├── main.rs
│   │   ├── metrics.rs
│   │   ├── uia_selection_provider.rs
│   │   └── windows_event_source.rs
│   ├── ui/
│   │   ├── assistant-bar.html
│   │   ├── assistant-bar.js
│   │   ├── assistant.css
│   │   ├── assistant.html
│   │   └── assistant.js
│   └── Cargo.toml
├── rust_audio_engine/
│   ├── src/
│   │   ├── player/
│   │   │   ├── audio_thread.rs
│   │   │   ├── callback.rs
│   │   │   ├── gapless.rs
│   │   │   ├── mod.rs
│   │   │   ├── spectrum.rs
│   │   │   ├── state.rs
│   │   │   ├── stream_decode.rs
│   │   │   └── track_buffer.rs
│   │   ├── processor/
│   │   │   ├── adapters/
│   │   │   │   ├── convolver/
│   │   │   │   │   ├── control.rs
│   │   │   │   │   ├── handoff.rs
│   │   │   │   │   └── tests.rs
│   │   │   │   ├── convolver.rs
│   │   │   │   └── tests.rs
│   │   │   ├── convolver/
│   │   │   │   └── tests.rs
│   │   │   ├── dsp_chain/
│   │   │   │   └── tests.rs
│   │   │   ├── dynamic_loudness/
│   │   │   │   └── tests.rs
│   │   │   ├── loudness/
│   │   │   │   ├── atomic_state.rs
│   │   │   │   ├── info.rs
│   │   │   │   ├── limiter.rs
│   │   │   │   ├── meter.rs
│   │   │   │   └── normalizer.rs
│   │   │   ├── output_chain/
│   │   │   │   └── tests.rs
│   │   │   ├── resampler/
│   │   │   │   ├── contiguous_polyphase_backend.rs
│   │   │   │   ├── halfband_backend.rs
│   │   │   │   ├── mod.rs
│   │   │   │   ├── polyphase_backend.rs
│   │   │   │   ├── rubato_backend.rs
│   │   │   │   └── spectral_backend.rs
│   │   │   ├── saturation/
│   │   │   │   └── tests.rs
│   │   │   ├── traits/
│   │   │   │   └── tests.rs
│   │   │   ├── adapters.rs
│   │   │   ├── atomic_f64.rs
│   │   │   ├── convolver.rs
│   │   │   ├── crossfeed.rs
│   │   │   ├── dsp.rs
│   │   │   ├── dsp_chain.rs
│   │   │   ├── dynamic_loudness.rs
│   │   │   ├── eq.rs
│   │   │   ├── fir_design.rs
│   │   │   ├── fir_eq.rs
│   │   │   ├── lockfree_params.rs
│   │   │   ├── loudness.rs
│   │   │   ├── loudness_db.rs
│   │   │   ├── mod.rs
│   │   │   ├── output_chain.rs
│   │   │   ├── saturation.rs
│   │   │   ├── spectrum.rs
│   │   │   └── traits.rs
│   │   ├── server/
│   │   │   ├── effects.rs
│   │   │   ├── playback.rs
│   │   │   ├── settings_handlers.rs
│   │   │   ├── webdav_handlers.rs
│   │   │   └── ws_handlers.rs
│   │   ├── channel_layout.rs
│   │   ├── config.rs
│   │   ├── decoder.rs
│   │   ├── lib.rs
│   │   ├── main.rs
│   │   ├── mp4_gapless.rs
│   │   ├── runtime.rs
│   │   ├── server.rs
│   │   ├── settings.rs
│   │   ├── wasapi_output.rs
│   │   └── webdav.rs
│   ├── build-runtime.js
│   ├── build.rs
│   ├── Cargo.toml
│   └── README - 副本.md
├── rust_chat_data_service/
│   ├── src/
│   │   ├── core/
│   │   │   ├── context/
│   │   │   │   ├── group/
│   │   │   │   │   ├── cases.json
│   │   │   │   │   └── tests.rs
│   │   │   │   ├── body.rs
│   │   │   │   ├── content.rs
│   │   │   │   ├── estimate.cases.json
│   │   │   │   ├── estimate.rs
│   │   │   │   ├── group.rs
│   │   │   │   ├── inputs.rs
│   │   │   │   ├── jsx.rs
│   │   │   │   ├── mod.rs
│   │   │   │   ├── regex_rules.cases.json
│   │   │   │   ├── regex_rules.rs
│   │   │   │   ├── rules.rs
│   │   │   │   ├── select.rs
│   │   │   │   ├── system.rs
│   │   │   │   ├── tests.rs
│   │   │   │   ├── turns.rs
│   │   │   │   └── wire.rs
│   │   │   ├── group/
│   │   │   │   ├── config.rs
│   │   │   │   ├── mod.rs
│   │   │   │   └── schedule.rs
│   │   │   ├── reply/
│   │   │   │   ├── fc.rs
│   │   │   │   ├── js.rs
│   │   │   │   ├── meter.rs
│   │   │   │   ├── mod.rs
│   │   │   │   ├── regions.rs
│   │   │   │   ├── relay.rs
│   │   │   │   ├── segments.rs
│   │   │   │   ├── sse.rs
│   │   │   │   ├── tests.rs
│   │   │   │   └── usage.rs
│   │   │   ├── topic/
│   │   │   │   ├── assembly.rs
│   │   │   │   └── attachment_text.rs
│   │   │   ├── attachments.rs
│   │   │   ├── history.rs
│   │   │   ├── mod.rs
│   │   │   ├── store.rs
│   │   │   ├── tests.rs
│   │   │   ├── topic.rs
│   │   │   ├── upstream.rs
│   │   │   └── view.rs
│   │   ├── config.rs
│   │   ├── domain.rs
│   │   ├── error.rs
│   │   ├── identity.rs
│   │   ├── ingest.rs
│   │   ├── main.rs
│   │   ├── protocol.rs
│   │   ├── search.rs
│   │   ├── startup.rs
│   │   ├── storage.rs
│   │   ├── sync.rs
│   │   ├── sync_wire.rs
│   │   └── watcher.rs
│   ├── build-runtime.js
│   ├── Cargo.toml
│   └── README.md
├── rust_loom_shield/
│   ├── src/
│   │   └── lib.rs
│   ├── build-runtime.js
│   ├── build.rs
│   └── Cargo.toml
├── rust_projectforge_indexer/
│   ├── src/
│   │   ├── binary/
│   │   │   ├── demangle.rs
│   │   │   ├── elf.rs
│   │   │   ├── entropy.rs
│   │   │   ├── mod.rs
│   │   │   ├── pe.rs
│   │   │   └── wasm.rs
│   │   ├── code_unit/
│   │   │   ├── cache.rs
│   │   │   ├── callers.rs
│   │   │   ├── js_ts.rs
│   │   │   ├── mod.rs
│   │   │   ├── python.rs
│   │   │   ├── resolve.rs
│   │   │   └── rust_lang.rs
│   │   ├── facts/
│   │   │   ├── c_cpp.rs
│   │   │   ├── csharp_lua.rs
│   │   │   ├── go.rs
│   │   │   ├── java.rs
│   │   │   ├── js_html.rs
│   │   │   ├── mod.rs
│   │   │   ├── python.rs
│   │   │   ├── rust_lang.rs
│   │   │   └── types.rs
│   │   ├── field_slice/
│   │   │   ├── binding.rs
│   │   │   ├── bridge.rs
│   │   │   ├── guard.rs
│   │   │   ├── mod.rs
│   │   │   ├── solve.rs
│   │   │   └── tests.rs
│   │   ├── ast_util.rs
│   │   ├── commit_coordinator.rs
│   │   ├── commit_journal.rs
│   │   ├── component.rs
│   │   ├── contract_check.rs
│   │   ├── diff_symbols.rs
│   │   ├── edit.rs
│   │   ├── edit_pipeline.rs
│   │   ├── edit_service.rs
│   │   ├── edit_tickets.rs
│   │   ├── elision.rs
│   │   ├── federated_graph.rs
│   │   ├── file_commit.rs
│   │   ├── file_replace.rs
│   │   ├── file_service.rs
│   │   ├── geo.rs
│   │   ├── lang.rs
│   │   ├── lean.rs
│   │   ├── line_diff.rs
│   │   ├── main.rs
│   │   ├── native_graph.rs
│   │   ├── native_refs.rs
│   │   ├── native_search.rs
│   │   ├── path_util.rs
│   │   ├── persist_index.rs
│   │   ├── project_path.rs
│   │   ├── scan.rs
│   │   ├── service.rs
│   │   ├── service_config.rs
│   │   ├── sfc.rs
│   │   ├── storage.rs
│   │   ├── storage_schema.sql
│   │   ├── symbol_address.rs
│   │   ├── symbols.rs
│   │   ├── text_snapshot.rs
│   │   ├── todo_refs.rs
│   │   ├── transport.rs
│   │   ├── validation.rs
│   │   ├── validation_process.rs
│   │   └── watcher.rs
│   ├── bench.js
│   ├── build-runtime.js
│   └── Cargo.toml
├── rust_visibility/
│   ├── src/
│   │   └── main.rs
│   ├── build-runtime.js
│   └── Cargo.toml
├── rust_voice_input_engine/
│   ├── src/
│   │   └── main.rs
│   ├── build-runtime.js
│   ├── Cargo.toml
│   └── test-right-alt.ps1
├── ScriptoriumModules/
│   ├── font-font-test.html
│   ├── font-name-diagnostics.json
│   ├── founder-font-conversion-check.json
│   ├── founder-font-summary.json
│   ├── README.md
│   ├── scriptorium-agent-port.js
│   ├── scriptorium-async.js
│   ├── scriptorium-board-html.js
│   ├── scriptorium-board-lineage.js
│   ├── scriptorium-board-model.js
│   ├── scriptorium-board.js
│   ├── scriptorium-bubble-bridge.js
│   ├── scriptorium-deck-adapter.js
│   ├── scriptorium-deck-editor.js
│   ├── scriptorium-deck-export.js
│   ├── scriptorium-deck-renderer.js
│   ├── scriptorium-document-store.js
│   ├── scriptorium-dom-selection.js
│   ├── scriptorium-dropdowns.js
│   ├── scriptorium-edit-history.js
│   ├── scriptorium-export-resources.js
│   ├── scriptorium-export.js
│   ├── scriptorium-file-agent.js
│   ├── scriptorium-file-views.css
│   ├── scriptorium-file-views.js
│   ├── scriptorium-find.js
│   ├── scriptorium-flow-adapter.js
│   ├── scriptorium-flow-editor.js
│   ├── scriptorium-flow-export.js
│   ├── scriptorium-flow-renderer.js
│   ├── scriptorium-formatting.js
│   ├── scriptorium-image-view.js
│   ├── scriptorium-input-sync.js
│   ├── scriptorium-library.js
│   ├── scriptorium-lineage-store.js
│   ├── scriptorium-lineage-ui.js
│   ├── scriptorium-markdown-file.js
│   ├── scriptorium-media.js
│   ├── scriptorium-navigation.js
│   ├── scriptorium-network-fonts.js
│   ├── scriptorium-objects.js
│   ├── scriptorium-pagination.js
│   ├── scriptorium-pdf-view.css
│   ├── scriptorium-pdf-view.js
│   ├── scriptorium-pr-diff.js
│   ├── scriptorium-pretext-bridge.js
│   ├── scriptorium-programmable-content.js
│   ├── scriptorium-render-coordinator.js
│   ├── scriptorium-render-primitives.js
│   ├── scriptorium-rendered-text.js
│   ├── scriptorium-runtime.js
│   ├── scriptorium-runtime.origin.js
│   ├── scriptorium-session.js
│   ├── scriptorium-settings-dialog.js
│   ├── scriptorium-settings.js
│   ├── scriptorium-shell.js
│   ├── scriptorium-source-editor.js
│   ├── scriptorium-style-ui.js
│   ├── scriptorium-svg-assets.js
│   ├── scriptorium-table-view.css
│   ├── scriptorium-table-view.js
│   ├── scriptorium-text-fragment.js
│   ├── scriptorium-text-view.js
│   ├── scriptorium-theme-boot.js
│   ├── scriptorium-visibility.js
│   ├── scriptorium-web-page.js
│   ├── scriptorium.css
│   ├── scriptorium.html
│   ├── scriptorium.js
│   ├── test-style-pack.vstyle.json
│   ├── vdoc-container.js
│   ├── vdoc-core.js
│   ├── vdoc-hybrid-compiler.js
│   ├── vdoc-style-library.js
│   └── vdoc-svg-asset-library.js
├── sovits5cppmanager/
│   ├── app.js
│   ├── index.html
│   ├── README.md
│   ├── server.js
│   └── start.bat
├── SovitsTest/
│   ├── get_models.py
│   ├── GSVI.py
│   ├── my_infer.py
│   ├── README.md
│   └── test_sovits_api.py
├── styles/
│   ├── components/
│   │   ├── text-zoom-modal.css
│   │   └── topic-marker-modal.css
│   ├── setting/
│   │   ├── settings-model-select.css
│   │   ├── settings-regex.css
│   │   ├── settings-search.css
│   │   ├── settings-sidebar-list.css
│   │   └── settings-sidebar-tabs.css
│   ├── themes/
│   │   ├── themesCodeIDE.css
│   │   ├── themesEva.css
│   │   ├── themes冰火魔歌.css
│   │   ├── themes卡提西亚.css
│   │   ├── themes夜樱猫语.css
│   │   ├── themes星咏与狼嗥.css
│   │   ├── themes星渊雪境.css
│   │   ├── themes月影春信.css
│   │   ├── themes极简Aero.css
│   │   ├── themes熊熊假日.css
│   │   ├── themes瓷与锦.css
│   │   ├── themes童趣梦境.css
│   │   ├── themes第一适格者.css
│   │   ├── themes纸墨与机芯.css
│   │   ├── themes绯红天穹.css
│   │   ├── themes赤与白昼.css
│   │   ├── themes酸性玄武.css
│   │   ├── themes雪境晨昏.css
│   │   ├── themes雷奥奈达.css
│   │   ├── themes霓虹咖啡.css
│   │   ├── themes静谧森岭.css
│   │   ├── themes黑曜与星火.css
│   │   └── themes黑白简约.css
│   ├── ui-system/
│   │   ├── uiux-theme/
│   │   │   ├── semantic.css
│   │   │   └── static-scale.css
│   │   ├── appearance-settings.css
│   │   ├── ask-nova.css
│   │   ├── business-modals.css
│   │   ├── chat-back-to-bottom.css
│   │   ├── chat-composer-inset.css
│   │   ├── chat-input.css
│   │   ├── components.css
│   │   ├── fonts.css
│   │   ├── group-settings.css
│   │   ├── index.css
│   │   ├── message-file-changes.css
│   │   ├── messages.css
│   │   ├── motion.css
│   │   ├── music-capsule.css
│   │   ├── notification-center-cards.css
│   │   ├── notification-center-dock.css
│   │   ├── notification-center-list.css
│   │   ├── notification-center-status.css
│   │   ├── notifications.css
│   │   ├── settings-portal.css
│   │   ├── settings-primitives.css
│   │   ├── settings-shell.css
│   │   ├── settings-sidebar.css
│   │   ├── settings-stream-animation.css
│   │   ├── settings-template.css
│   │   ├── settings.css
│   │   ├── shell.css
│   │   ├── showcase.css
│   │   ├── side-pane-appearance.css
│   │   ├── side-pane-branch-rail.css
│   │   ├── side-pane-browser.css
│   │   ├── side-pane-code-viewer.css
│   │   ├── side-pane-git-extras.css
│   │   ├── side-pane-launcher.css
│   │   ├── side-pane-model-trajectory.css
│   │   ├── side-pane-motion.css
│   │   ├── side-pane-plan.css
│   │   ├── side-pane-shell.css
│   │   ├── side-pane-side-chat-extras.css
│   │   ├── side-pane-side-chat.css
│   │   ├── side-pane-tab-bar.css
│   │   ├── side-pane-tab-overlays.css
│   │   ├── side-pane-tab-overview.css
│   │   ├── side-pane-tabs.css
│   │   ├── side-pane-terminal.css
│   │   ├── side-pane-tool-output.css
│   │   ├── sidebar.css
│   │   ├── status-panel.css
│   │   ├── status-tokens.css
│   │   ├── tokens.css
│   │   ├── tool-presentation.css
│   │   ├── tool-record-viewer.css
│   │   ├── turn-navigator.css
│   │   └── webawesome-adapter.css
│   ├── animations.css
│   ├── appearance-tokens.css
│   ├── appearance.css
│   ├── base.css
│   ├── chat-messenger.css
│   ├── chat.css
│   ├── compact-sidebar.css
│   ├── components.css
│   ├── layout.css
│   ├── messageRenderer.css
│   ├── notifications.css
│   ├── projectforge-topic.css
│   ├── search.css
│   ├── settings.css
│   ├── side-chat-bubbles.css
│   ├── themes.css
│   └── ui-next.css
├── Tavernmodules/
│   ├── tavern-manager.js
│   └── tavern.css
├── Themesmodules/
│   ├── themes-module.css
│   ├── themes.html
│   └── themes.js
├── TopicLibrarymodules/
│   ├── calendar.js
│   ├── index.html
│   ├── library.css
│   └── library.js
├── Translatormodules/
│   ├── translator.css
│   ├── translator.html
│   └── translator.js
├── VchatManager/
│   ├── consistency-checker.js
│   ├── CONSISTENCY_CHECK_README.md
│   ├── fc-edit.cjs
│   ├── FEATURE_SUMMARY.md
│   ├── index.html
│   ├── main.js
│   ├── package.json
│   ├── preload.js
│   ├── run_silent.vbs
│   ├── script.js
│   ├── start.bat
│   └── style.css
├── VCPDistributedServer/
│   ├── Plugin/
│   │   ├── BladeGame/
│   │   │   ├── blade-electron.css
│   │   │   ├── blade-electron.html
│   │   │   ├── blade-electron.js
│   │   │   ├── blade-preload.js
│   │   │   ├── blade-service.js
│   │   │   ├── plugin-manifest.json
│   │   │   └── readme.md
│   │   ├── ChartController/
│   │   │   ├── ChartControllerService.js
│   │   │   └── plugin-manifest.json
│   │   ├── ChatRoomViewer/
│   │   │   ├── ChatRoomViewer.js
│   │   │   └── config.env.example
│   │   ├── ChatTencentcos/
│   │   │   ├── chat_tencentcos.py
│   │   │   ├── config.env.example
│   │   │   ├── plugin-manifest.json
│   │   │   ├── README.md
│   │   │   └── requirements.txt
│   │   ├── CodeSearcher/
│   │   │   ├── CodeSearcher.js
│   │   │   ├── config.env.example
│   │   │   └── plugin-manifest.json
│   │   ├── DeepMemo/
│   │   │   ├── config.env.example
│   │   │   ├── DeepMemo.js
│   │   │   ├── DeepMemoService.js
│   │   │   ├── plugin-manifest.json
│   │   │   └── README.md
│   │   ├── DesktopRemote/
│   │   │   ├── desktop-remote.js
│   │   │   └── plugin-manifest.json
│   │   ├── DistImageServer/
│   │   │   ├── config.env.example
│   │   │   ├── image-server.js
│   │   │   └── plugin-manifest.json
│   │   ├── FileOperator/
│   │   │   ├── .env.example
│   │   │   ├── CodeValidator.js
│   │   │   ├── config.env.example
│   │   │   ├── FileOperator.js
│   │   │   ├── plugin-manifest.json
│   │   │   └── workspace.test.js
│   │   ├── ForgeTax/
│   │   │   ├── AI_GUIDE.md
│   │   │   ├── forge-tax-service.js
│   │   │   ├── plugin-manifest.json
│   │   │   └── README.md
│   │   ├── GameController/
│   │   │   ├── GameControllerService.js
│   │   │   └── plugin-manifest.json
│   │   ├── GuanLanTerminal/
│   │   │   ├── app.js
│   │   │   ├── plugin.css
│   │   │   ├── plugin.js
│   │   │   ├── README.md
│   │   │   ├── styles.css
│   │   │   ├── ui_refresh.js
│   │   │   └── window.html
│   │   ├── LoomController/
│   │   │   ├── LoomControllerService.js
│   │   │   ├── LoomSkillService.js
│   │   │   ├── plugin-manifest.json
│   │   │   ├── README.md
│   │   │   └── receiptBudget.js
│   │   ├── MacPowerShell/
│   │   │   ├── gui/
│   │   │   │   ├── PowerShellViewer.css
│   │   │   │   ├── PowerShellViewer.html
│   │   │   │   ├── PowerShellViewer.js
│   │   │   │   └── preload.js
│   │   │   ├── AdminConfirm.py
│   │   │   ├── command-output-parser.js
│   │   │   ├── commandCapture.js
│   │   │   ├── commandRunStore.js
│   │   │   ├── config.env.example
│   │   │   ├── MacPowerShell.js
│   │   │   ├── nativeHelperPath.js
│   │   │   ├── plugin-manifest.json
│   │   │   ├── terminalOutputSanitizer.js
│   │   │   ├── test_interactive_sequence.js
│   │   │   └── test_security_check.js
│   │   ├── MagicDiceDuel/
│   │   │   ├── duel-service.js
│   │   │   ├── plugin-manifest.json
│   │   │   └── readme.md
│   │   ├── MediaShot/
│   │   │   ├── config.env.example
│   │   │   ├── media_shot.py
│   │   │   ├── plugin-manifest.json
│   │   │   └── requirements.txt
│   │   ├── MusicController/
│   │   │   ├── music-controller.js
│   │   │   └── plugin-manifest.json
│   │   ├── OldPowerShellExecutor/
│   │   │   ├── AdminConfirm.py
│   │   │   ├── plugin-manifest.json
│   │   │   └── PowerShellExecutor.js
│   │   ├── PluginSourceViewer/
│   │   │   ├── plugin-manifest.json
│   │   │   └── PluginSourceViewer.js
│   │   ├── PowerShellExecutor/
│   │   │   ├── gui/
│   │   │   │   ├── PowerShellViewer.css
│   │   │   │   ├── PowerShellViewer.html
│   │   │   │   ├── PowerShellViewer.js
│   │   │   │   └── preload.js
│   │   │   ├── AdminConfirm.py
│   │   │   ├── backgroundTaskStore.js
│   │   │   ├── command-output-parser.js
│   │   │   ├── commandCapture.js
│   │   │   ├── commandRunStore.js
│   │   │   ├── commandSecurityCheck.js
│   │   │   ├── config.env.example
│   │   │   ├── nativeHelperPath.js
│   │   │   ├── plugin-manifest.json
│   │   │   ├── PowerShellExecutor.js
│   │   │   ├── secretRedactor.js
│   │   │   ├── shellEditor.js
│   │   │   ├── terminalOutputSanitizer.js
│   │   │   ├── terminalPool.js
│   │   │   ├── test_approval_order.js
│   │   │   ├── test_ast_idle.js
│   │   │   ├── test_egress_refresh.js
│   │   │   ├── test_interactive_sequence.js
│   │   │   └── test_security_check.js
│   │   ├── ProjectForge/
│   │   │   ├── mcpbridge/
│   │   │   │   ├── bridge.cjs
│   │   │   │   ├── bridge.test.cjs
│   │   │   │   ├── MCPPrompt.md
│   │   │   │   ├── package-lock.json
│   │   │   │   ├── package.json
│   │   │   │   ├── README.md
│   │   │   │   ├── search.cjs
│   │   │   │   ├── search.test.cjs
│   │   │   │   ├── server.cjs
│   │   │   │   ├── tools.cjs
│   │   │   │   └── topic.cjs
│   │   │   ├── args.js
│   │   │   ├── bashRunner.js
│   │   │   ├── config.env.example
│   │   │   ├── draftCalibration.js
│   │   │   ├── draftPatch.js
│   │   │   ├── editCapsule.js
│   │   │   ├── editPlan.js
│   │   │   ├── evalLean.js
│   │   │   ├── evalProcess.js
│   │   │   ├── evalRust.js
│   │   │   ├── evalSymbol.js
│   │   │   ├── evalWorker.cjs
│   │   │   ├── evalWorker.py
│   │   │   ├── experiment.js
│   │   │   ├── exportReport.js
│   │   │   ├── gui-revert-file.js
│   │   │   ├── indexerClient.js
│   │   │   ├── leanBridge.js
│   │   │   ├── leanDaemon.py
│   │   │   ├── linkGraph.js
│   │   │   ├── nativeEdit.js
│   │   │   ├── nativeFiles.js
│   │   │   ├── nativeService.js
│   │   │   ├── observeNode.js
│   │   │   ├── observePoints.js
│   │   │   ├── observeWindow.js
│   │   │   ├── plugin-manifest.json
│   │   │   ├── pluginConfig.js
│   │   │   ├── ProjectForgeService.js
│   │   │   ├── projectHomeStore.js
│   │   │   ├── queryBridge.js
│   │   │   ├── queryForward.js
│   │   │   ├── queryPool.cjs
│   │   │   ├── queryPrimitives.js
│   │   │   ├── queryReceipt.js
│   │   │   ├── queryRunner.js
│   │   │   ├── querySolve.js
│   │   │   ├── queryTruncation.cjs
│   │   │   ├── queryUnit.js
│   │   │   ├── queryViews.js
│   │   │   ├── queryWorker.cjs
│   │   │   ├── references.js
│   │   │   ├── resolvers.js
│   │   │   ├── rustStore.js
│   │   │   ├── serviceClient.js
│   │   │   ├── sessionBinding.js
│   │   │   ├── symbolResolver.js
│   │   │   ├── truthReceipt.js
│   │   │   ├── validationWorker.cjs
│   │   │   ├── workspace.js
│   │   │   └── writeImpact.js
│   │   ├── PromptSponsor/
│   │   │   ├── .env.example
│   │   │   ├── plugin-manifest.json
│   │   │   ├── prompt-sponsor-service.js
│   │   │   ├── prompt-sponsor.js
│   │   │   └── README.md
│   │   ├── PTYShellExecutor/
│   │   │   ├── gui/
│   │   │   │   ├── preload.js
│   │   │   │   ├── ShellThemeRuntime.js
│   │   │   │   ├── ShellViewer.css
│   │   │   │   ├── ShellViewer.html
│   │   │   │   └── ShellViewer.js
│   │   │   ├── AdminConfirm.js
│   │   │   ├── commandCapture.js
│   │   │   ├── commandRunStore.js
│   │   │   ├── config.env.example
│   │   │   ├── plugin-manifest.json
│   │   │   ├── PluginErrorReporter.js
│   │   │   ├── PTYShellExecutor.impl.js
│   │   │   ├── PTYShellExecutor.js
│   │   │   ├── PULL_REQUEST.md
│   │   │   ├── README.md
│   │   │   ├── shellEditor.js
│   │   │   ├── ShellOutputPipeline.js
│   │   │   ├── ShellThemeBridge.js
│   │   │   └── terminalKeyParser.js
│   │   ├── ScholarController/
│   │   │   ├── plugin-manifest.json
│   │   │   └── ScholarControllerService.js
│   │   ├── ScreenPilot/
│   │   │   ├── screenpilot_core/
│   │   │   │   ├── __init__.py
│   │   │   │   ├── capture.py
│   │   │   │   ├── diff.py
│   │   │   │   ├── errors.py
│   │   │   │   ├── geometry.py
│   │   │   │   ├── icons.py
│   │   │   │   ├── image_edit.py
│   │   │   │   ├── interaction.py
│   │   │   │   ├── native.py
│   │   │   │   ├── navigation.py
│   │   │   │   ├── ocr.py
│   │   │   │   ├── uia.py
│   │   │   │   ├── uia_tree.py
│   │   │   │   ├── views.py
│   │   │   │   ├── vision_runtime.py
│   │   │   │   └── windows.py
│   │   │   ├── config.env.example
│   │   │   ├── navigateIntent.js
│   │   │   ├── plugin-manifest.json
│   │   │   ├── README.md
│   │   │   ├── requirements.txt
│   │   │   ├── screen_pilot.py
│   │   │   └── ScreenPilotService.js
│   │   ├── ScriptoriumCollaborator/
│   │   │   ├── plugin-manifest.json
│   │   │   └── ScriptoriumCollaboratorService.js
│   │   ├── TableLampRemote/
│   │   │   ├── main.py
│   │   │   ├── plugin-manifest.json
│   │   │   └── README.md
│   │   ├── TavernSRPG/
│   │   │   ├── plugin-manifest.json
│   │   │   ├── README.md
│   │   │   └── tavern-srpg-service.js
│   │   ├── TimeGrainSideCard/
│   │   │   ├── plugin.css
│   │   │   ├── plugin.js
│   │   │   └── README.md
│   │   ├── TopicBookmark/
│   │   │   ├── plugin-manifest.json
│   │   │   └── TopicBookmark.js
│   │   ├── TopicMemo/
│   │   │   ├── plugin-manifest.json
│   │   │   └── TopicMemo.js
│   │   ├── TopicSponsor/
│   │   │   ├── config.env.example
│   │   │   ├── plugin-manifest.json
│   │   │   ├── README.md
│   │   │   ├── topicsponsor-service.js
│   │   │   └── topicsponsor.js
│   │   ├── VAbility/
│   │   │   ├── plugin-manifest.json
│   │   │   └── v-ability.js
│   │   ├── VChatAutoTTS/
│   │   │   ├── plugin.css
│   │   │   ├── plugin.js
│   │   │   └── README.md
│   │   ├── VChatDynamicWallpaper/
│   │   │   ├── plugin.css
│   │   │   ├── plugin.js
│   │   │   └── README.md
│   │   ├── VCPAlarm/
│   │   │   ├── plugin-manifest.json
│   │   │   ├── requirements.txt
│   │   │   ├── run_alarm.py
│   │   │   └── set_alarm.py
│   │   ├── VCPEverything/
│   │   │   ├── .env.example
│   │   │   ├── local-search-controller-linux.js
│   │   │   ├── local-search-controller-win.js
│   │   │   ├── local-search-controller.js
│   │   │   ├── plugin-manifest.json
│   │   │   └── readme.md
│   │   ├── VCPLeonidaMotion/
│   │   │   ├── plugin-manifest.json
│   │   │   ├── plugin.css
│   │   │   ├── plugin.js
│   │   │   └── README.md
│   │   ├── VCPMobileSync/
│   │   │   ├── config/
│   │   │   │   └── defaults.js
│   │   │   ├── core/
│   │   │   │   ├── db.js
│   │   │   │   ├── hash.js
│   │   │   │   ├── idempotency.js
│   │   │   │   └── logger.js
│   │   │   ├── dto/
│   │   │   │   ├── agent.dto.js
│   │   │   │   ├── group.dto.js
│   │   │   │   ├── index.js
│   │   │   │   └── topic.dto.js
│   │   │   ├── fixtures/
│   │   │   │   ├── message_canonical_contract.json
│   │   │   │   ├── message_diff_matrix.json
│   │   │   │   ├── topic_canonical_contract.json
│   │   │   │   ├── version_handshake_contract.json
│   │   │   │   └── wire_error_contract.json
│   │   │   ├── sync/
│   │   │   │   ├── archiveFence.js
│   │   │   │   ├── archiveGuard.js
│   │   │   │   ├── canonical.js
│   │   │   │   ├── central.js
│   │   │   │   ├── diff.js
│   │   │   │   ├── entity.js
│   │   │   │   ├── manifest.js
│   │   │   │   ├── message.js
│   │   │   │   └── projection.js
│   │   │   ├── transport/
│   │   │   │   ├── ndjson.js
│   │   │   │   ├── routes.js
│   │   │   │   └── websocket.js
│   │   │   ├── utils/
│   │   │   │   ├── lock.js
│   │   │   │   └── mime.js
│   │   │   ├── config.env.example
│   │   │   ├── error-contract.js
│   │   │   ├── index.js
│   │   │   ├── plugin-manifest.json
│   │   │   ├── protocol.js
│   │   │   └── README.md
│   │   ├── VCPSuperDice/
│   │   │   ├── example style.css
│   │   │   ├── example.js
│   │   │   ├── plugin-manifest.json
│   │   │   ├── README.md
│   │   │   └── superdice.js
│   │   ├── VCPWEWallpaper/
│   │   │   ├── lib/
│   │   │   │   ├── inventory.js
│   │   │   │   ├── locate.js
│   │   │   │   ├── media-server.js
│   │   │   │   └── we-api-shim.js
│   │   │   ├── README.md
│   │   │   └── we-wallpaper-service.js
│   │   ├── VCPWEWallpaperUI/
│   │   │   ├── plugin.css
│   │   │   ├── plugin.js
│   │   │   └── README.md
│   │   ├── VirusTotalAnalyzer/
│   │   │   ├── config.env.example
│   │   │   ├── plugin-manifest.json
│   │   │   ├── requirements.txt
│   │   │   └── vt_analyzer.py
│   │   ├── WaitingForUrReply/
│   │   │   ├── config.env.example
│   │   │   ├── dialog_theme.py
│   │   │   ├── linux_dialog.py
│   │   │   ├── plugin-manifest.json
│   │   │   ├── README.md
│   │   │   ├── waiting_for_reply.py
│   │   │   └── windows_dialog.ps1
│   │   └── WindowSensor/
│   │       ├── plugin-manifest.json
│   │       ├── sensor-wrapper.js
│   │       ├── sensor.ps1
│   │       └── sensor.sh
│   ├── shared/
│   │   ├── fileKit/
│   │   │   ├── binaryReader.js
│   │   │   ├── diff.js
│   │   │   ├── index.js
│   │   │   ├── output.js
│   │   │   ├── paths.js
│   │   │   ├── reader.js
│   │   │   ├── text.js
│   │   │   └── validator.js
│   │   ├── envBootstrap.js
│   │   └── memoryProtocolProjection.js
│   ├── config.env.example
│   ├── forgeGateway.js
│   ├── frontend-plugin-loader.js
│   ├── normalize-plugin-examples.js
│   ├── Plugin.js
│   └── VCPDistributedServer.js
├── VCPHumanToolBox/
│   ├── ComfyUImodules/
│   │   ├── comfyui.css
│   │   ├── ComfyUI_StateManager.js
│   │   ├── ComfyUI_UIManager.js
│   │   ├── comfyUIConfig.js
│   │   ├── ComfyUILoader.js
│   │   ├── PathResolver.js
│   │   └── README.md
│   ├── renderer_modules/
│   │   ├── ui/
│   │   │   ├── canvas-editor.js
│   │   │   ├── canvas-handler.js
│   │   │   └── dynamic-image-handler.js
│   │   ├── preferences-store.js
│   │   ├── result-surface.js
│   │   ├── schema-form-builder.js
│   │   ├── workflow-lens.js
│   │   └── workflow-panel.js
│   ├── index.html
│   ├── README.md
│   ├── renderer.js
│   └── style.css
├── Voicechatmodules/
│   ├── recognizer.html
│   ├── voice-input-capture.html
│   ├── voice-input-capture.js
│   ├── voicechat.css
│   ├── voicechat.html
│   └── voicechat.js
├── backup.py
├── check_theme_wallpapers.bat
├── main.html
├── main.js
├── package-lock.json
├── package.json
├── poetry.lock
├── preload.js
├── process_songs.py
├── pyproject.toml
├── README.md
├── renderer.js
├── requirements.txt
├── splash.html
├── start debug.bat
├── start-desktop.vbs
├── start-rag-observer.vbs
├── start.bat
├── style.css
├── stylelint.ui-system.config.cjs
├── test.html
├── vcpchatREADME_en.md
├── vcpchatREADME_jp.md
├── vcpchatREADME_ru.md
├── 启动Vchat.vbs
├── 启动全部.vbs
├── 生成程序目录.bat
└── 编译并部署音频引擎.bat
```

## 排除规则列表

<details>
<summary>点击展开查看已排除的目录与文件规则</summary>

- **默认跳过目录名称**：
  `.astro`, `.cache`, `.docusaurus`, `.git`, `.gradle`, `.hg`, `.hypothesis`, `.idea`, `.ipynb_checkpoints`, `.m2`, `.mypy_cache`, `.next`, `.nox`, `.nuxt`, `.output`, `.parcel-cache`, `.pnpm-store`, `.pyre`, `.pytest_cache`, `.ruff_cache`, `.svelte-kit`, `.svn`, `.temp`, `.tmp`, `.tox`, `.turbo`, `.venv`, `.virtualenv`, `.vite`, `.vs`, `.vscode`, `.webpack`, `.yarn`, `__pycache__`, `__tests__`, `appdata`, `arm64`, `artifacts`, `bin`, `bower_components`, `build`, `carthage`, `checkpoints`, `coverage`, `data_cache`, `debug`, `dist`, `doc`, `docs`, `documentation`, `env`, `example`, `examples`, `htmlcov`, `indexeddb`, `jspm_packages`, `local_storage`, `logs`, `models`, `node_modules`, `obj`, `out`, `output`, `packages`, `pip-wheel-metadata`, `pkg`, `pods`, `pretrained_models`, `project_structure.md`, `python_embedded`, `python_embeded`, `release`, `reports`, `screenshots`, `scripts`, `sessions`, `site-packages`, `storybook-static`, `target`, `temp`, `test`, `test-results`, `tests`, `tmp`, `user_data`, `userdata`, `vendor`, `venv`, `wheelhouse`, `x64`, `x86`, `开发文档`
- **默认通配符排除**：
  `cmake-build-*`, `*.egg-info`, `*.dist-info`, `*.tmp`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `*.pyc`, `*.pyo`, `*.pyd`, `*.o`, `*.obj`, `*.class`, `*.tsbuildinfo`, `*.log`, `*.tmp`, `*.temp`, `*.swp`, `*.swo`, `*.bak`, `*~`, `*.suo`, `*.user`, `scripts`, `开发文档`, `doc`, `docs`, `documentation`, `test`, `tests`, `__tests__`, `example`, `examples`, `artifacts`, `screenshots`, `test-results`, `reports`, `models`, `checkpoints`, `pretrained_models`, `site-packages`, `python_embedded`, `python_embeded`, `PROJECT_STRUCTURE.md`
- **.gitignore 生效规则**：共 74 条规则已并入跳过逻辑
</details>
