'use strict';
const { vcpChatUrl } = require('../utils/vcpServerRoutes');
const contract = require('../utils/translationContract');
const languages = { 'zh-CN': '简体中文', en: '英语', ja: '日语' };
function createTranslation({ getSettings, getTranslatorSettings, getQuality = () => 'balanced', fetcher = fetch }) {
    return async ({ text, language, profile = 'block' }) => {
        if (!Object.hasOwn(languages, language)) throw new Error('不支持的翻译语言');
        const quality = getQuality();
        const extraRequirements = '保留学术术语、数字和换行结构。KEEP_ 开头的占位符必须原样保留，各出现一次且顺序不变。' +
            (profile === 'tex' ? '这是 LaTeX 源码中的单段文本。只翻译自然语言；不得增加命令、环境、数学分隔符或空行。返回可回填的片段。' : '仅翻译当前阅读块，不添加标题或编号。');
        const [settings, translator] = await Promise.all([getSettings(), getTranslatorSettings()]);
        if (!settings?.vcpServerUrl || !settings?.vcpApiKey) throw new Error('请先配置 V 翻译使用的 VCP 连接');
        const model = contract.resolveModel(translator, quality);
        const response = await fetcher(vcpChatUrl(settings.vcpServerUrl), {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.vcpApiKey}` },
            body: JSON.stringify({ model, temperature: 0.2, stream: false, max_tokens: 8192,
                messages: contract.messages({ text, language: languages[language], extraRequirements }) })
        });
        if (!response.ok) { await response.body?.cancel(); throw new Error(`V 翻译请求失败 (${response.status})`); }
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
            size += chunk.length;
            if (size > 256 * 1024) throw new Error('V 翻译响应过大');
            chunks.push(chunk);
        }
        const choice = JSON.parse(Buffer.concat(chunks)).choices?.[0];
        const translated = choice?.message?.content;
        if (choice?.finish_reason === 'length' || typeof translated !== 'string' || !translated.trim() || translated.length > 24000) throw new Error('V 翻译未返回完整正文');
        return { text: translated.trim(), model, quality };
    };
}
module.exports = { createTranslation };
