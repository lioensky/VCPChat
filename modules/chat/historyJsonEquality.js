// History records are JSON data. Compare string leaves directly rather than
// materializing two new strings containing all PDF page frames and text.
export function equalHistoryJson(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left)) {
        if (!Array.isArray(right) || left.length !== right.length) return false;
        for (let i = 0; i < left.length; i++) {
            if (!equalHistoryJson(left[i], right[i])) return false;
        }
        return true;
    }
    if (Array.isArray(right)) return false;
    const keys = Object.keys(left);
    let count = 0;
    for (const key of Object.keys(right)) {
        if (!Object.hasOwn(left, key) || !equalHistoryJson(left[key], right[key])) return false;
        count++;
    }
    return keys.length === count;
}
