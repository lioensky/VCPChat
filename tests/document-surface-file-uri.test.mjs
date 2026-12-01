import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/document-content-fixture.mjs';

test('documentContentSurface 保留本地 file:// 与 data:image/ 图片并过滤危险链接协议', t => {
    const { root, surface, close } = fixture();
    t.after(close);

    const markdown = [
        '![本地附件](file:///home/spike/attachments/demo.png)',
        '',
        '![内联图片](data:image/png;base64,AAAA)',
        '',
        '[正常链接](https://example.com)',
        '',
        '[危险JS](javascript:alert(1))',
        '',
        '[危险Data](data:text/html,<script>alert(1)</script>)',
    ].join('\n');

    surface.mount(markdown);

    const imgs = root.querySelectorAll('img');
    assert.equal(imgs.length, 2);
    assert.equal(imgs[0].getAttribute('src'), 'file:///home/spike/attachments/demo.png');
    assert.equal(imgs[1].getAttribute('src'), 'data:image/png;base64,AAAA');

    const anchors = root.querySelectorAll('a');
    assert.equal(anchors.length, 3);
    assert.equal(anchors[0].getAttribute('href'), 'https://example.com');
    assert.equal(anchors[1].getAttribute('href'), null);
    assert.equal(anchors[2].getAttribute('href'), null);
});
