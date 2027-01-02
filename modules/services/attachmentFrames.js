'use strict';

// 附件读成 base64 帧：图片缩到 800px 并重编码为 JPEG，动图按 0.5 秒取帧，其余文件原样。
// 窗口的 get-file-as-base64 与聊天核心的按需取材（chatCoreMaterials.js）共用这一份。
const fs = require('fs-extra');
const path = require('path');

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff', '.svg']);
// 非图片二进制内联上限 4.5 MiB（Base64 约 6 MiB）：超限时免读内存，交由上下文层优雅降级为本地路径文本供工具按需读取。
const MAX_INLINE_NON_IMAGE_BYTES = Math.floor(4.5 * 1024 * 1024);

async function readFileAsBase64Frames(filePath) {
    try {
        console.log(`[Main - get-file-as-base64] ===== REQUEST START ===== Received raw filePath: "${filePath}"`);
        if (!filePath || typeof filePath !== 'string') {
            console.error('[Main - get-file-as-base64] Invalid file path received:', filePath);
            return { success: false, error: 'Invalid file path provided.' };
        }

        const cleanPath = filePath.startsWith('file://') ? decodeURIComponent(filePath.substring(7)) : decodeURIComponent(filePath);
        console.log(`[Main - get-file-as-base64] Cleaned path: "${cleanPath}"`);

        if (!await fs.pathExists(cleanPath)) {
            console.error(`[Main - get-file-as-base64] File not found at path: ${cleanPath}`);
            return { success: false, error: `File not found at path: ${cleanPath}` };
        }

        const fileExtension = path.extname(cleanPath).toLowerCase();
        const isImage = IMAGE_EXTENSIONS.has(fileExtension);
        if (!isImage) {
            const stat = await fs.stat(cleanPath);
            if (stat.size > MAX_INLINE_NON_IMAGE_BYTES) {
                console.warn(`[Main - get-file-as-base64] Non-image file exceeds inline limit (${stat.size} > ${MAX_INLINE_NON_IMAGE_BYTES} bytes): ${cleanPath}`);
                return {
                    success: false,
                    oversize: true,
                    byteLength: stat.size,
                    maxBytes: MAX_INLINE_NON_IMAGE_BYTES,
                    error: `oversize_inline_media: File size (${stat.size} bytes) exceeds inline limit (${MAX_INLINE_NON_IMAGE_BYTES} bytes)`,
                };
            }
        }

        let originalFileBuffer = await fs.readFile(cleanPath);

        if (isImage) {
            const MAX_DIMENSION = 800;
            const JPEG_QUALITY = 70;

            // Special handling for GIFs
            if (fileExtension === '.gif') {
                console.log('[Main Sharp] GIF detected. Starting frame extraction.');
                try {
                    const sharp = require('sharp'); // Lazy load
                    const image = sharp(originalFileBuffer, { animated: true });
                    const metadata = await image.metadata();
                    const frameDelays = metadata.delay || [];
                    const totalFrames = metadata.pages || 1;
                    
                    console.log(`[Main Sharp] GIF Info: ${totalFrames} frames, delays available: ${frameDelays.length > 0}`);

                    const frameBase64s = [];
                    let accumulatedDelay = 0;
                    const targetInterval = 500; // 0.5 seconds in ms

                    for (let i = 0; i < totalFrames; i++) {
                        if (i === 0 || accumulatedDelay >= targetInterval) {
                            console.log(`[Main Sharp] Extracting frame ${i} (Accumulated delay: ${accumulatedDelay}ms)`);
                            
                            const sharp = require('sharp'); // Lazy load
                            const frameBuffer = await sharp(originalFileBuffer, { page: i })
                                .resize({
                                    width: MAX_DIMENSION,
                                    height: MAX_DIMENSION,
                                    fit: sharp.fit.inside,
                                    withoutEnlargement: true
                                })
                                .jpeg({ quality: JPEG_QUALITY })
                                .toBuffer();
                            
                            frameBase64s.push(frameBuffer.toString('base64'));
                            accumulatedDelay = 0; // Reset delay
                        }
                        
                        if (frameDelays[i] !== undefined) {
                            accumulatedDelay += (frameDelays[i] > 0 ? frameDelays[i] : 100);
                        } else if (totalFrames > 1) {
                            accumulatedDelay += 100; // Default delay
                        }
                    }
                    
                    if (frameBase64s.length === 0 && totalFrames > 0) {
                         const sharp = require('sharp'); // Lazy load
                         const frameBuffer = await sharp(originalFileBuffer, { page: 0 })
                            .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: sharp.fit.inside, withoutEnlargement: true })
                            .jpeg({ quality: JPEG_QUALITY })
                            .toBuffer();
                        frameBase64s.push(frameBuffer.toString('base64'));
                    }

                    console.log(`[Main Sharp] Extracted ${frameBase64s.length} frames from GIF.`);
                    console.log(`[Main - get-file-as-base64] ===== REQUEST END (SUCCESS - GIF) =====`);
                    return { success: true, base64Frames: frameBase64s, isGif: true };

                } catch (sharpError) {
                    console.error(`[Main Sharp] Error processing animated GIF: ${sharpError.message}. Falling back to single frame.`, sharpError);
                    const sharp = require('sharp'); // Lazy load
                    const fallbackBuffer = await sharp(originalFileBuffer)
                        .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: sharp.fit.inside, withoutEnlargement: true })
                        .jpeg({ quality: JPEG_QUALITY }).toBuffer();
                    return { success: true, base64Frames: [fallbackBuffer.toString('base64')], isGif: false };
                }
            } else { // For other images (PNG, JPG, etc.)
                try {
                    const sharp = require('sharp'); // Lazy load
                    const processedBuffer = await sharp(originalFileBuffer)
                        .resize({
                            width: MAX_DIMENSION,
                            height: MAX_DIMENSION,
                            fit: sharp.fit.inside,
                            withoutEnlargement: true
                        })
                        .jpeg({ quality: JPEG_QUALITY })
                        .toBuffer();
                    
                    console.log(`[Main Sharp] Processed static image. Final buffer length: ${processedBuffer.length} bytes`);
                    return { success: true, base64Frames: [processedBuffer.toString('base64')], isGif: false };

                } catch (sharpError) {
                    console.error(`[Main Sharp] Error processing static image: ${sharpError.message}. Using original buffer.`, sharpError);
                    return { success: true, base64Frames: [originalFileBuffer.toString('base64')], isGif: false };
                }
            }
        } else { // Non-image file
            console.log(`[Main - get-file-as-base64] Non-image file. Buffer length: ${originalFileBuffer.length}`);
            const base64String = originalFileBuffer.toString('base64');
            // This path is not expected to be hit for VCP messages, but we return a compatible format for robustness.
            return { success: true, base64Frames: [base64String], isGif: false };
        }

    } catch (error) {
        console.error(`[Main - get-file-as-base64] Outer catch: Error processing path "${filePath}":`, error.message, error.stack);
        console.log(`[Main - get-file-as-base64] ===== REQUEST END (ERROR) =====`);
        return { success: false, error: `获取/处理文件Base64失败: ${error.message}` };
    }
}

module.exports = { readFileAsBase64Frames, MAX_INLINE_NON_IMAGE_BYTES };
