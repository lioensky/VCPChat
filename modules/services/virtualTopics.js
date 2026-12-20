'use strict';
const { randomUUID } = require('node:crypto');
const boxes = new Map();
const ttl = 86400000;
function sweep() {
    for (const [id,box] of boxes) if (box.expires <= Date.now()) boxes.delete(id);
}
function get(id) {
    sweep();
    const box = boxes.get(id);
    if (!box) throw new Error('虚拟话题不存在或已过期');
    return box;
}
function control({command, topic_id, actor, message_id}) {
    sweep();
    if (command === 'ListVirtualTopics') return { topics: [...boxes.values()].map(({messages,...info}) => ({...info, unread: messages.length})) };
    if (command === 'RegisterVirtualTopic') {
        if (boxes.size >= 128 || typeof actor !== 'string' || !actor.trim() || actor.length > 100 || /[\r\n]/.test(actor)) throw new Error('虚拟话题已满或 actor 无效');
        const id = `vtopic_${randomUUID()}`;
        const box = { topic_id:id, actor:actor.trim(), expires:Date.now()+ttl };
        boxes.set(id,{...box,messages:[]});
        return box;
    }
    const box = get(topic_id);
    if (command === 'UnregisterVirtualTopic') return { removed: boxes.delete(topic_id) };
    if (command === 'ReadInbox') { box.expires = Date.now()+ttl; return { topic_id, messages:box.messages.slice(0,10) }; }
    if (command === 'AckInbox') {
        const index = box.messages.findIndex(m => m.message_id === message_id);
        if (index >= 0) box.messages.splice(index,1);
        return { acknowledged:index >= 0 };
    }
    throw new Error('Unknown virtual topic command');
}
function deliver(id,speaker,source,body) {
    const box = get(id);
    if (box.messages.length >= 64 || body.length > 32768 || [...boxes.values()].reduce((n,b)=>n+b.messages.length,0) >= 512) throw new Error('虚拟收件箱已满或消息过长');
    const message_id = `msg_${randomUUID()}`;
    box.messages.push({ message_id, sender:speaker.name, source_topic_id:source, message:body, timestamp:Date.now() });
    return { topic_id:id, message_id, sender:speaker.name, queued:true };
}
module.exports = { control, get, deliver };