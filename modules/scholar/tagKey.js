'use strict';

const tagKey = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
module.exports = { tagKey };
