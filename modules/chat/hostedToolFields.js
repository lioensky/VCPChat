// Only the VCP bridge owns these arguments. A third-party function with the
// same tool_name field is not a VCP call, and JEV text is not a resolved route.
export function readHostedToolFields(call) {
    if (call?.function?.name !== 'vcptools' || typeof call.function.arguments !== 'string') return null;
    try {
        const fields = JSON.parse(call.function.arguments);
        return fields && !Array.isArray(fields) && typeof fields.tool_name === 'string' && fields.tool_name.trim()
            ? fields : null;
    } catch {
        return null;
    }
}

export function hostedToolName(fields) {
    return fields?.tool_name?.trim().toLowerCase() || '';
}
